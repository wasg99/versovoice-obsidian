/**
 * How Verso reads a note without keeping a copy of it: the plugin asks what is
 * wanted, and sends back that one note, for as long as Obsidian is open.
 */

/** One part of a long note. Small enough to send in a moment, large enough that most notes are one. */
export const PART_CHARS = 400_000;

/**
 * A long note in parts, each ending where a paragraph does. Cut from the top, so
 * writing at the end of a log changes its last part and no other.
 */
export function splitNote(text: string, size = PART_CHARS): string[] {
  const parts: string[] = [];
  let at = 0;
  while (text.length - at > size) {
    const gap = text.lastIndexOf("\n\n", at + size - 2);
    let end = gap > at + size / 2 ? gap + 2 : at + size;
    // Never through the middle of an emoji.
    if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    parts.push(text.slice(at, end));
    at = end;
  }
  parts.push(text.slice(at));
  return parts;
}

/** What part `n` (from 0) is called in Verso: the first keeps the note's own name. */
export function partName(path: string, n: number): string {
  return n === 0 ? path : `${path.replace(/\.md$/i, "")} (part ${n + 1}).md`;
}

/** Which note and part, as Verso hands it back when it wants to read it. */
export const partRef = (path: string, n: number): string => JSON.stringify([path, n]);

export function readRef(ref: string): { path: string; part: number } | null {
  try {
    const [path, part] = JSON.parse(ref) as unknown[];
    return typeof path === "string" && Number.isInteger(part) ? { path, part: part as number } : null;
  } catch {
    return null;
  }
}

export interface Asked {
  asks: { id: string; ref: string }[];
  waitMs: number;
  /** Its owner is using Verso now. */
  inUse: boolean;
}

export interface ReaderHost {
  /** Connected, and there is something to answer with. */
  ready(): boolean;
  call(body: unknown): Promise<unknown>;
  /** The words, or null for a note that is gone, kept out or held back. */
  note(path: string, part: number): Promise<string | null>;
  /** They have just come to Verso. */
  arrived(): void;
}

/** Between looks while not connected, and after an answer that was no answer. */
const RETRY_MS = 30_000;

export class Reader {
  private stopped = false;
  /** Its owner is using Verso now, as far as Verso last said. */
  inUse = false;
  private busy = new Set<string>();
  private wake: () => void = () => {};
  private clock: Worker | null = null;
  private naps = 0;

  constructor(private host: ReaderHost) {}

  async run(): Promise<void> {
    while (!this.stopped) {
      if (!this.host.ready()) {
        await this.sleep(RETRY_MS);
        continue;
      }
      try {
        const { asks, waitMs, inUse } = (await this.host.call({ busy: [...this.busy] })) as Asked;
        for (const ask of asks) void this.answer(ask);
        if (inUse && !this.inUse) this.host.arrived();
        this.inUse = inUse;
        if (waitMs > 0) await this.sleep(waitMs);
      } catch {
        // No internet, or Verso is busy. It mends itself, so nobody is told.
        await this.sleep(RETRY_MS);
      }
    }
  }

  /** Look again now: a key was just accepted. */
  nudge(): void {
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    this.wake();
    this.clock?.terminate();
  }

  private async answer({ id, ref }: { id: string; ref: string }): Promise<void> {
    this.busy.add(id);
    try {
      const wanted = readRef(ref);
      const text = wanted && (await this.host.note(wanted.path, wanted.part).catch(() => null));
      await this.host.call({ answer: { id, text } });
    } catch {
      // Not delivered: Verso says it could not open the note.
    } finally {
      this.busy.delete(id);
    }
  }

  /**
   * A pause that is kept while Obsidian is behind another window, which is
   * exactly when somebody is using Verso. There a page's own timers may be held
   * to one a minute; a worker's are not.
   */
  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const nap = ++this.naps;
    return new Promise((resolve) => {
      let timer = 0;
      const done = () => {
        window.clearTimeout(timer);
        this.wake = () => {};
        resolve();
      };
      this.wake = done;
      timer = window.setTimeout(done, ms);
      try {
        this.clock ??= new Worker(
          URL.createObjectURL(
            new Blob(["onmessage = (e) => setTimeout(() => postMessage(e.data[0]), e.data[1])"], { type: "text/javascript" }),
          ),
        );
        // Only its own: the bell of a pause already over must not cut this one short.
        this.clock.onmessage = (e) => e.data === nap && done();
        this.clock.postMessage([nap, ms]);
      } catch {
        // No workers here: the page's own timer has it.
      }
    });
  }
}
