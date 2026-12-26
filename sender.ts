import { ignoredByVersoignore, inScope, type SkipRule, shareable } from "./classify";

import { partName, partRef, splitNote } from "./reader";

/**
 * What of a vault goes to Verso, and when. One set of rules for both things
 * that can see a vault: the plugin inside Obsidian, and Verso's own page
 * reading the folder while Obsidian is closed (src/lib/vault-folder).
 */

/** The server takes 200 files a call. */
const MAX_FILES_PER_BATCH = 200;
/**
 * The most one request may carry, in BYTES of the JSON body actually sent.
 *
 * Verso's host refuses any request body over about 4.47 MB before Verso sees
 * it (measured; MAX_UPLOAD_BYTES in the server's upload-guard.ts), with a bare
 * 413. This used to be 4 MiB counted in CHARACTERS of note text, so accented
 * letters, curly quotes, bullets or Chinese and Japanese text (two to four
 * bytes each) plus JSON escaping pushed a full batch over, and every press
 * stopped at the same batch (audit #36). Four million bytes of the real body
 * leaves room under the host's limit.
 */
export const MAX_BYTES_PER_BATCH = 4_000_000;
/**
 * A long note goes in parts (reader.ts), so length alone leaves nothing out.
 * Past this it is a data dump, and reading it would hold up a phone.
 */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The longest path the server takes, less room for " (part 99)". */
const MAX_PATH_CHARS = 380;
/**
 * A ceiling on one press of the button.
 *
 * Whole-vault-by-default means somebody with twelve thousand notes now points
 * all of them at a metered pipeline in one go. Newest first and a cap turns
 * that into several presses instead of one surprising bill.
 *
 * THE CAP APPLIES TO WHAT VERSO DOES NOT HAVE YET (audit #29). It used to apply
 * to everything in scope, and nothing remembered what had already gone, so
 * every press picked the same newest 2000, the server answered "unchanged" to
 * all of them, and the notice promised the rest "next send" forever. Notes
 * Verso already holds at their current version (`SentRecord`) are skipped
 * before the cap now, so each press moves on to the next batch.
 */
export const MAX_FILES_PER_RUN = 2000;

/**
 * What Verso already holds, per note: `fingerprint` of the note when the
 * server last listed it as synced. Kept per source, so a new key (a new
 * connection) starts from nothing rather than trusting another source's record.
 */
export interface SentRecord {
  source: string;
  notes: Record<string, string>;
  /**
   * 2: Verso reads the notes here and keeps no copy. A record from before that
   * says what was COPIED, so every note is sent once more to swap its copy.
   */
  v?: number;
}

export const SENT_VERSION = 2;

/**
 * A note's version, from what Obsidian already knows without reading it. An
 * edit changes the modified time, so an edited note is sent again.
 */
export function fingerprint(stat: { mtime: number; size: number }): string {
  return `${stat.mtime}:${stat.size}`;
}

/** What is remembered of a note Verso holds: its version, and how many parts it went in. */
const remember = (stat: { mtime: number; size: number }, parts: number): string =>
  parts > 1 ? `${fingerprint(stat)}:${parts}` : fingerprint(stat);
const isCurrent = (sent: string | undefined, stat: { mtime: number; size: number }): boolean =>
  sent !== undefined && sent.split(":").slice(0, 2).join(":") === fingerprint(stat);
const partsOf = (sent: string | undefined): number => Number(sent?.split(":")[2] ?? 1);

const utf8 = new TextEncoder();

/**
 * Split files into requests that each fit, measured the way the host measures
 * them: UTF-8 bytes of the exact JSON body, `{"files":[...]}`. A body is the
 * envelope plus each file's own JSON plus a comma between them, so the sum is
 * exact without re-encoding the whole batch for every file added.
 */
export function batchFiles<T extends { path: string; text: string }>(
  files: T[],
  maxFiles = MAX_FILES_PER_BATCH,
  maxBytes = MAX_BYTES_PER_BATCH,
): T[][] {
  const envelope = utf8.encode('{"files":[]}').length;
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = envelope;
  for (const file of files) {
    const own = utf8.encode(JSON.stringify(file)).length;
    const comma = batch.length > 0 ? 1 : 0;
    if (batch.length > 0 && (batch.length >= maxFiles || bytes + comma + own > maxBytes)) {
      batches.push(batch);
      batch = [];
      bytes = envelope + own;
    } else {
      bytes += comma + own;
    }
    batch.push(file);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export interface SyncOutcome {
  ingested: number;
  unchanged: number;
  skipped: number;
  /** Paths Verso now holds; absent from a server older than audit #29. */
  synced?: string[];
  /** Knowledge has no room left, so sending more would only be refused. */
  full?: boolean;
}

export interface Plan<F> {
  send: F[];
  /** Refused by the classifier, with the reason, for the preview to show. */
  held: { path: string; rule: SkipRule }[];
  /** Long notes that go without some of their sections. */
  partly: { path: string; cut: number }[];
  tooBig: number;
  /** How many in-scope files were left for the next press by MAX_FILES_PER_RUN. */
  deferred: number;
  /** Already in Verso at this version, so not sent again. */
  alreadySent: number;
  /** Notes Verso knows that are not in this vault now. */
  missing: string[];
  /** Notes Verso knows that `.versoignore` now keeps out, so Verso forgets them. */
  excluded: string[];
}

export interface VaultFile {
  path: string;
  stat: { mtime: number; size: number };
}

/** Whatever can see the vault. */
export interface VaultHost<F extends VaultFile> {
  files(): F[] | Promise<F[]>;
  file(path: string): F | undefined | Promise<F | undefined>;
  read(file: F): Promise<string>;
  /**
   * The vault's own exclusion list, `.versoignore`, or undefined when it has none.
   * One that is there but cannot be read throws: sending the notes it excludes
   * would be worse than not sending.
   */
  versoignore(): Promise<string | undefined>;
  /** The folder rules, as the server knows them. */
  rules(): string[];
  /** What Verso already holds, by note. Changed in place, then `save`d. */
  sent(): Record<string, string>;
  save(): Promise<void>;
  sync(body: unknown): Promise<SyncOutcome>;
}

export function fullMessage(leftOut: number): string {
  return (
    `Verso: your Knowledge is full, so ${leftOut} note(s) were left out. ` +
    "Untick folders you do not need in the Versovoice settings, or upgrade in Verso."
  );
}

/** Waited between tries: Verso takes thirty sends a minute, so a big vault meets this. */
const BUSY_WAITS_MS = [5_000, 15_000, 30_000, 60_000];

/**
 * Try again when Verso says it is busy. Without this a vault of thousands of
 * notes stopped part way, and a check-in refused once left the page waiting
 * (26 Dec 2026). A refusal that means no is thrown at once.
 */
export async function whenNotBusy<T>(send: () => Promise<T>, waits: readonly number[] = BUSY_WAITS_MS): Promise<T> {
  for (const wait of waits) {
    try {
      return await send();
    } catch (err) {
      const status = (err as { status?: unknown } | null)?.status;
      if (status !== 429 && status !== 502 && status !== 503 && status !== 504) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return send();
}

export class VaultSender<F extends VaultFile> {
  /** Deleted or renamed while somebody was looking. */
  private deleted = new Set<string>();
  /** Not here at the last send, and nobody saw them go. */
  private missing = new Set<string>();

  constructor(private host: VaultHost<F>) {}

  private sync(body: unknown): Promise<SyncOutcome> {
    return whenNotBusy(() => this.host.sync(body));
  }

  left(path: string): void {
    this.deleted.add(path);
  }

  /**
   * One note, as it is now, because Verso needs it now. The same two rules as a
   * send, judged again: a folder kept out since, or a password written into the
   * note since, and it stays here.
   */
  async note(path: string, part: number): Promise<string | null> {
    if (!inScope(path, this.host.rules())) return null;
    const file = await this.host.file(path);
    if (!file || file.stat.size > MAX_FILE_BYTES) return null;
    const text = await this.host.read(file);
    const { verdict, text: mayGo } = shareable({ path, text, versoignore: await this.host.versoignore() });
    return verdict.allow ? (splitNote(mayGo)[part] ?? null) : null;
  }

  /**
   * Decide what would go, without sending anything.
   *
   * The preview and the send both call this, which is the only reason the
   * preview can be trusted: a preview computed by its own second copy of these
   * rules is a screenshot of a different program.
   */
  async plan(): Promise<Plan<F>> {
    const rules = this.host.rules();
    const plan: Plan<F> = { send: [], held: [], partly: [], tooBig: 0, deferred: 0, alreadySent: 0, missing: [], excluded: [] };
    const versoignore = await this.host.versoignore();
    const sent = this.host.sent();
    // Verso drops what it held from a folder now kept out, so a folder ticked
    // again later has to be sent again.
    for (const path of Object.keys(sent)) if (!inScope(path, rules)) delete sent[path];

    const files = await this.host.files();
    const here = new Set(files.map((file) => file.path));
    plan.missing = Object.keys(sent).filter((path) => !here.has(path));
    const keptOut = (path: string) => versoignore !== undefined && ignoredByVersoignore(path, versoignore);
    plan.excluded = Object.keys(sent).filter((path) => here.has(path) && keptOut(path));

    // Newest first, so a vault over the cap sends the work they did this month
    // rather than whatever happens to sort first.
    const candidates = files
      .filter((file) => inScope(file.path, rules))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);

    for (const file of candidates) {
      if (file.stat.size > MAX_FILE_BYTES || file.path.length > MAX_PATH_CHARS) {
        plan.tooBig++;
        continue;
      }
      if (keptOut(file.path)) {
        plan.held.push({ path: file.path, rule: "versoignore" });
        continue;
      }
      // Before the cap, and before reading it: a note Verso already has at
      // this version must not take a place in this press.
      if (isCurrent(sent[file.path], file.stat)) {
        plan.alreadySent++;
        continue;
      }
      if (plan.send.length >= MAX_FILES_PER_RUN) {
        plan.deferred++;
        continue;
      }

      const text = await this.host.read(file);
      // The gate, running on this machine. What it refuses never travels.
      const { verdict, cut } = shareable({ path: file.path, text, versoignore });
      if (!verdict.allow) {
        plan.held.push({ path: file.path, rule: verdict.rule });
        continue;
      }
      if (cut > 0) plan.partly.push({ path: file.path, cut });
      plan.send.push(file);
    }
    return plan;
  }

  /**
   * Send what is new. Throws when it cannot finish. Returns how
   * many notes were left out because Knowledge in Verso is full.
   */
  async send(say: (message: string) => void = () => {}): Promise<number> {
    const plan = await this.plan();
    const forget = [...this.thrownAway(plan.missing), ...plan.excluded];
    await this.sendGone(forget.flatMap((path) => this.partNames(path, 0)));
    const leftOut = { tooLarge: plan.tooBig, heldBack: plan.held.length };

    if (plan.send.length === 0) {
      // An empty send says "still here, nothing new". Without it Verso cannot
      // tell this vault from one that has stopped sending. It is also what
      // finds a replaced key when there is nothing to upload.
      await this.sync({ files: [], leftOut });
      say(
        `Verso: nothing new to send. ${plan.alreadySent} already in Verso, ` +
          `${plan.held.length} held back by the safety filter.`,
      );
      return 0;
    }

    const files: { path: string; text: string; ref: string; edited?: number }[] = [];
    // Taken before the reading: an edit made since is a newer version, sent next time.
    const stats = new Map(plan.send.map((file) => [file.path, { ...file.stat }]));
    // The note each part belongs to, and how many of its parts are still to land.
    const noteOf = new Map<string, string>();
    const waiting = new Map<string, { parts: number; left: number }>();
    const versoignore = await this.host.versoignore();
    for (const file of plan.send) {
      const now = shareable({ path: file.path, text: await this.host.read(file), versoignore });
      // Changed since the plan was made, and no longer allowed.
      if (!now.verdict.allow) continue;
      const parts = splitNote(now.text);
      waiting.set(file.path, { parts: parts.length, left: parts.length });
      for (const [n, text] of parts.entries()) {
        const path = partName(file.path, n);
        noteOf.set(path, file.path);
        files.push({ path, text, ref: partRef(file.path, n), ...(file.stat.mtime > 0 && { edited: Math.round(file.stat.mtime) }) });
      }
    }
    const batches = batchFiles(files);
    const sent = this.host.sent();

    const total: SyncOutcome = { ingested: 0, unchanged: 0, skipped: 0 };
    let arrived = 0;
    const shrunk: string[] = [];
    let full = false;

    for (const [index, files] of batches.entries()) {
      if (batches.length > 1) say(`Verso: sending ${index + 1} of ${batches.length}...`);
      const outcome = await this.sync({ files, leftOut });
      total.ingested += outcome.ingested;
      total.unchanged += outcome.unchanged;
      total.skipped += outcome.skipped;
      // Remembered batch by batch, so a failure part way keeps what landed.
      // Only what the server says it holds: a refusal or a failed ingest is
      // not in `synced`, so it is tried again next press.
      for (const path of outcome.synced ?? []) {
        const note = noteOf.get(path);
        const progress = note === undefined ? undefined : waiting.get(note);
        if (note === undefined || !progress || --progress.left > 0) continue;
        // Shorter than it was: the parts it no longer has go.
        shrunk.push(...this.partNames(note, progress.parts));
        sent[note] = remember(stats.get(note)!, progress.parts);
        arrived++;
      }
      await this.sendGone(shrunk.splice(0));
      await this.host.save();
      if (outcome.full) {
        full = true;
        break;
      }
    }

    if (full) {
      const leftOut = plan.send.length - arrived + plan.deferred;
      say(fullMessage(leftOut));
      return leftOut;
    }
    const held = plan.held.length + total.skipped;
    say(
      `Verso: ${total.ingested} new, ${total.unchanged + plan.alreadySent} unchanged, ` +
        `${held} held back${plan.tooBig > 0 ? `, ${plan.tooBig} too large` : ""}` +
        `${plan.deferred > 0 ? `. ${plan.deferred} left for the next send.` : "."}`,
    );
    return 0;
  }

  /**
   * Of the notes that are not here, those Verso should forget: deleted in front
   * of us, or a few found missing twice running. Many at once with nobody
   * having seen them go is a vault still being copied to a new device, and is
   * left alone: a note that is not here simply cannot be read.
   */
  private thrownAway(missing: string[]): string[] {
    const known = Object.keys(this.host.sent()).length;
    const unseen = missing.filter((path) => !this.deleted.has(path));
    const few = unseen.length <= Math.max(5, known / 10);
    const gone = missing.filter((path) => this.deleted.has(path) || (few && this.missing.has(path)));
    this.missing = new Set(unseen);
    this.deleted.clear();
    return gone;
  }

  /** The names Verso knows a note's parts by, from part `from` on. */
  private partNames(path: string, from: number): string[] {
    const count = partsOf(this.host.sent()[path]);
    return Array.from({ length: Math.max(0, count - from) }, (_, i) => partName(path, from + i));
  }

  /** Tell Verso to forget notes that are gone, and forget sending them. */
  private async sendGone(names: string[]): Promise<void> {
    const sent = this.host.sent();
    for (let at = 0; at < names.length; at += MAX_FILES_PER_BATCH) {
      const gone = names.slice(at, at + MAX_FILES_PER_BATCH);
      await this.sync({ files: [], gone });
      for (const name of gone) delete sent[name];
    }
    if (names.length > 0) await this.host.save();
  }
}
