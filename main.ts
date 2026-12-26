import {
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  requestUrl,
} from "obsidian";

import {
  type SkipRule,
} from "./classify";

import { Reader } from "./reader";
import { fullMessage, type Plan, SENT_VERSION, type SentRecord, VaultSender } from "./sender";

export { batchFiles, fingerprint, MAX_BYTES_PER_BATCH, MAX_FILE_BYTES, MAX_FILES_PER_RUN } from "./sender";

/**
 * The Verso plugin for Obsidian.
 *
 * A vault is a folder of plain text on somebody's own computer, which is why
 * this is the first connector: there is no OAuth dance, no third party, and the
 * filtering can happen before anything crosses the network.
 *
 * Three rules this file exists to keep:
 *
 * 1. **Nothing is sent that the user did not agree to.** The default is the
 *    whole vault minus what they excluded, and the server is told that rule in
 *    the same words so it can enforce it again. A plugin is code on a laptop and
 *    cannot be trusted by the thing it talks to.
 * 2. **The classifier runs here, on this machine.** Sharing
 *    `src/lib/services/connectors/classify.ts` with the server is the point of
 *    that file being pure: a file holding a live key or somebody else's
 *    personal details is refused before it is ever uploaded, so the refusal
 *    costs nothing and leaks nothing.
 * 3. **Nothing is ever published.** This sends raw material one way. Verso
 *    writes drafts, and a human decides what goes out.
 */

interface VersoSettings {
  apiBase: string;
  /** `vrs_<sourceId>.<secret>`, from the Connect button in Verso. */
  key: string;
  /**
   * Share the whole vault, minus `exclude`. On by default.
   *
   * The first version of this plugin started at "nothing shared" and made you
   * add folders one at a time. A real vault has hundreds of folders, so that
   * asked for work nobody was ever going to do, and the safe-looking default
   * was really just an unusable one. What makes the opposite default safe is
   * that the classifier still reads every file: a note holding a key or
   * somebody else's personal details is refused whether it is in scope or not.
   */
  shareAll: boolean;
  /** Folders to read when `shareAll` is off. Empty means nothing syncs. */
  folders: string[];
  /** Folders never read, in either mode. An exclusion always wins. */
  exclude: string[];
  /**
   * Send new and changed notes without being asked, a few times a day.
   *
   * The first version only ever sent when somebody pressed the button. Nobody
   * remembers a button like that: a connected vault went from 31 October to
   * 23 December 2026 without sending a note, and nothing anywhere said so.
   *
   * It starts once Verso has accepted the pasted key and the settings page has
   * been closed, so whoever wants a folder kept out can untick it first.
   */
  autoSend: boolean;
  /**
   * The source whose pasted key Verso accepted. Pasting a key used to do
   * nothing at all until somebody found the send button, so Verso went on
   * saying "nothing sent yet" to a person who had done everything it asked
   * (owner and first tester, 25 Dec 2026).
   */
  connected: string;
  /** The folder rules Verso last accepted, so a changed one is sent on its own. */
  scopeSent: string;
}

const DEFAULT_SETTINGS: VersoSettings = {
  apiBase: "https://app.versovoice.com",
  key: "",
  shareAll: true,
  folders: [],
  exclude: [],
  autoSend: true,
  connected: "",
  scopeSent: "",
};

/** How often a vault left open looks for something new to send. */
export const AUTO_SEND_EVERY_MS = 30 * 60 * 1000;

/**
 * What Verso's "Sync now" button opens: `obsidian://versovoice-sync`. Verso
 * cannot reach into a vault, so the button asks the Obsidian on this device to
 * send. Any web page can open this address, so it takes NOTHING from it: it
 * only does what the ribbon button does, with the key and folders already
 * saved here. Never let it accept a key or an address.
 */
export const SYNC_ACTION = "versovoice-sync";

/**
 * What Verso opens to connect: `obsidian://versovoice-connect?invite=...`. Any
 * web page can open this address too, and a stranger's invite would send this
 * vault to a stranger. So nothing happens without Allow, on a popup that names
 * the Verso account the invite belongs to, as Verso itself says it. The one
 * time it does not ask is when Allow was already pressed here a moment ago: the
 * link then carries the `code` made for that press. A key or an address in the
 * link is never taken.
 */
export const CONNECT_ACTION = "versovoice-connect";
/** Long enough to sign in, or sign up, on the way. */
export const CONNECT_WAIT_MS = 30 * 60 * 1000;

/** How long after the last edit a changed note is sent. */
export const AFTER_EDIT_MS = 30 * 1000;
/** The same while its owner is using Verso, and may ask about the note they have just written. */
export const AFTER_EDIT_IN_USE_MS = 5 * 1000;
/**
 * Verso answered, and the answer was no (key replaced, out of credit). Told
 * apart from a laptop with no internet, which a background send says nothing
 * about: that one mends itself.
 */
class RefusedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The whole key, so a half-typed one is never tried against Verso. */
const WHOLE_KEY = /^vrs_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{16,}$/i;

export function isWholeKey(key: string): boolean {
  return WHOLE_KEY.test(key.trim());
}

/** The source id is the first half of the key, so nothing else has to be stored. */
export function sourceIdFromKey(key: string): string | null {
  const match = /^vrs_([0-9a-f-]{36})\./i.exec(key.trim());
  return match ? match[1]! : null;
}

/**
 * The scope, in the words the server understands.
 *
 * Exclusions are sent as `!path` rather than being quietly applied here, so
 * what this plugin will not read is a rule Verso holds and enforces too, and is
 * visible in the web app rather than living only in this vault's settings file.
 */
export function scopeRules(settings: {
  shareAll: boolean;
  folders: string[];
  exclude: string[];
}): string[] {
  const includes = settings.shareAll ? ["*"] : settings.folders;
  return [...includes, ...settings.exclude.map((folder) => `!${folder}`)];
}

export default class VersoPlugin extends Plugin {
  settings: VersoSettings = { ...DEFAULT_SETTINGS };
  // ponytail: entries for notes later deleted from the vault are never pruned;
  // a few dozen bytes each, so prune on save if a vault ever makes it matter.
  sent: SentRecord = { source: "", notes: {}, v: SENT_VERSION };
  /** One send at a time: two would upload the same notes twice. */
  private sending = false;
  /** The last thing a background send complained about, so it says it once. */
  private lastAutoError = "";
  /** A key was just accepted; the first send waits for settings to close. */
  firstSendWaiting = false;
  /** `autoSend` is off only because this vault connected before it existed. */
  private autoSendOffByUpgrade = false;
  /** The Allow press still waiting for Verso to answer. */
  private asked: { code: string; at: number; chooseFolders: boolean } | null = null;
  /** Nothing has ever been saved here: the plugin was just switched on. */
  private justInstalled = false;
  private tab: VersoSettingTab | null = null;
  /** Answers Verso when it wants to read a note. */
  private reader: Reader | null = null;
  private editTimer = 0;
  /** What goes, and what stays. */
  readonly sender = new VaultSender<TFile>({
    files: () => this.app.vault.getMarkdownFiles(),
    file: (path) => this.app.vault.getMarkdownFiles().find((f) => f.path === path),
    read: (file) => this.app.vault.cachedRead(file),
    // Obsidian does not index dot files, so this one is read through the adapter.
    versoignore: async () => {
      const { adapter } = this.app.vault;
      return (await adapter.exists(".versoignore")) ? adapter.read(".versoignore") : undefined;
    },
    rules: () => scopeRules(this.settings),
    sent: () => this.sentNotes(),
    save: () => this.saveSettings(),
    sync: (body) => this.post(this.endpoint(sourceIdFromKey(this.settings.key)!, "/sync"), "POST", body),
  });

  async onload() {
    await this.loadSettings();

    this.addRibbonIcon("send", "Sync notes to Verso", () => {
      void this.sync();
    });
    this.addCommand({
      id: "verso-sync",
      name: "Sync notes to Verso",
      callback: () => {
        void this.sync();
      },
    });
    this.addCommand({
      id: "verso-preview",
      name: "Preview what would be sent to Verso",
      callback: () => {
        void this.preview();
      },
    });
    this.tab = new VersoSettingTab(this);
    this.addSettingTab(this.tab);
    // After the layout is ready, because the link may be what opened Obsidian.
    this.registerObsidianProtocolHandler(CONNECT_ACTION, (params) => {
      this.app.workspace.onLayoutReady(() => void this.finishConnect(params));
    });
    if (this.justInstalled) {
      this.app.workspace.onLayoutReady(() => {
        // Saved first, so it is asked once and not every time Obsidian opens.
        void this.saveSettings().then(() => this.askToConnect());
      });
    }
    this.registerObsidianProtocolHandler(SYNC_ACTION, () => {
      this.app.workspace.onLayoutReady(() => void this.sync());
    });

    // After the layout is ready: before that the vault's file list is still
    // being read, and a send would see half of it.
    this.app.workspace.onLayoutReady(() => void this.autoSync());
    this.registerInterval(window.setInterval(() => void this.autoSync(), AUTO_SEND_EVERY_MS));
    this.app.workspace.onLayoutReady(() => this.startReading());
  }

  onunload() {
    this.reader?.stop();
    window.clearTimeout(this.editTimer);
  }

  /** From here Verso can read a note when it needs one, and hears of changes by itself. */
  private startReading(): void {
    this.reader = new Reader({
      ready: () =>
        this.settings.connected !== "" && this.settings.connected === sourceIdFromKey(this.settings.key),
      call: (body) => this.post(this.endpoint(this.settings.connected, "/ask"), "POST", body),
      note: (path, part) => this.sender.note(path, part),
      arrived: () => void this.autoSync(),
    });
    void this.reader.run();

    const changed = () => {
      window.clearTimeout(this.editTimer);
      this.editTimer = window.setTimeout(() => void this.autoSync(), this.reader?.inUse ? AFTER_EDIT_IN_USE_MS : AFTER_EDIT_MS);
    };
    const left = (path: string) => {
      this.sender.left(path);
      changed();
    };
    const { vault } = this.app;
    this.registerEvent(vault.on("modify", changed));
    this.registerEvent(vault.on("create", changed));
    this.registerEvent(vault.on("delete", (file) => left(file.path)));
    this.registerEvent(vault.on("rename", (_file, was) => left(was)));
  }

  async loadSettings() {
    const data = (await this.loadData()) as
      | (Partial<VersoSettings> & { sent?: SentRecord })
      | null;
    this.justInstalled = !data;
    const { sent, ...saved } = data ?? {};
    if (sent) {
      this.sent = sent;
      if (sent.v !== SENT_VERSION) {
        for (const path of Object.keys(sent.notes)) sent.notes[path] = "";
        sent.v = SENT_VERSION;
      }
    }
    this.settings = { ...DEFAULT_SETTINGS, ...saved };
    // An install from before `shareAll` existed chose its folders one at a time
    // and expects only those. Letting the new default apply to it would widen
    // what is shared without anybody asking, on an upgrade nobody noticed.
    if (data && !("shareAll" in saved)) this.settings.shareAll = false;
    // The same rule for sending by itself: whoever connected before it existed
    // agreed to a button, so they turn this on themselves.
    if (data?.key && !("autoSend" in saved)) {
      this.settings.autoSend = false;
      this.autoSendOffByUpgrade = true;
    }
  }

  async saveSettings() {
    await this.saveData({ ...this.settings, sent: this.sent });
  }

  /** The record for this key's source, starting fresh for a different one. */
  private sentNotes(): Record<string, string> {
    const source = sourceIdFromKey(this.settings.key) ?? "";
    if (this.sent.source !== source) this.sent = { source, notes: {}, v: SENT_VERSION };
    return this.sent.notes;
  }

  /** The popup, before Verso is open: whichever account is signed in there. */
  askToConnect(): void {
    new AllowModal(this, null, (choose) => this.beginConnect(choose)).open();
  }

  /** Allowed here first: open Verso, which answers with an invite. */
  beginConnect(chooseFolders = false): void {
    const code = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    this.asked = { code, at: Date.now(), chooseFolders };
    window.open(`${this.base()}/settings/integrations?obsidian=${code}`);
  }

  /** Verso's link. See CONNECT_ACTION for what is refused, and why. */
  async finishConnect(params: Record<string, string>): Promise<void> {
    const { invite, code } = params;
    if (!invite) return;
    const asked = this.asked;
    if (asked && code === asked.code && Date.now() - asked.at <= CONNECT_WAIT_MS) {
      this.asked = null;
      await this.claim(invite, asked.chooseFolders);
      return;
    }
    try {
      const { account } = await this.post<{ account: string }>(this.claimUrl(), "POST", {
        invite,
        look: true,
      });
      new AllowModal(this, account, (choose) => void this.claim(invite, choose)).open();
    } catch (err) {
      new Notice(`Verso: ${whyNot(err)}`);
    }
  }

  /** Allow was pressed, under the "mine to share" sentence. */
  private async claim(invite: string, chooseFolders: boolean): Promise<void> {
    try {
      const { token, account } = await this.post<{ token: string; account: string }>(
        this.claimUrl(),
        "POST",
        { invite, attested: true },
      );
      this.settings.key = token;
      await this.saveSettings();
      await this.connect();
      new Notice(`Verso: connected to ${account}.`);
    } catch (err) {
      new Notice(`Verso: ${whyNot(err)}`);
      this.tab?.redraw();
      return;
    }
    // Settings on screen are where folders are chosen; closing them sends.
    if (this.tab?.redraw()) return;
    if (chooseFolders) this.openSettings();
    else this.settingsClosed();
  }

  private base(): string {
    return this.settings.apiBase.replace(/\/+$/, "");
  }

  private claimUrl(): string {
    return `${this.base()}/api/connectors/obsidian/claim`;
  }

  /** The plugin's own settings page. Not in Obsidian's typed API. */
  openSettings(): void {
    const { setting } = this.app as unknown as {
      setting?: { open(): void; openTabById(id: string): void };
    };
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  /**
   * Tell Verso this vault is here, the moment its key is pasted. Sends the
   * folder rules and an empty check-in, and not one note. Throws when Verso
   * says no or cannot be reached.
   */
  async connect(): Promise<void> {
    const key = this.settings.key;
    const sourceId = sourceIdFromKey(key)!;
    await this.sendScope(sourceId);
    await this.post(this.endpoint(sourceId, "/sync"), "POST", { files: [] });
    // Another key was pasted while this one was being checked.
    if (this.settings.key !== key) return;
    this.settings.connected = sourceId;
    // Connecting now is a new yes, to a page that says notes sync by themselves.
    if (this.autoSendOffByUpgrade) this.settings.autoSend = true;
    this.autoSendOffByUpgrade = false;
    this.firstSendWaiting = this.settings.autoSend;
    this.lastAutoError = "";
    await this.saveSettings();
    this.reader?.nudge();
  }

  /** Settings closed: the folders are as they want them, so send, out loud. */
  settingsClosed(): void {
    const { settings } = this;
    // A folder ticked or unticked since is a change Verso should hear about now.
    const changed =
      settings.connected !== "" &&
      settings.connected === sourceIdFromKey(settings.key) &&
      settings.scopeSent !== this.scopeKey(settings.connected);
    if (!this.firstSendWaiting && !changed) return;
    this.firstSendWaiting = false;
    if (settings.autoSend) void this.sync();
  }

  private scopeKey(sourceId: string): string {
    return JSON.stringify([sourceId, ...scopeRules(this.settings)]);
  }

  /**
   * Tell Verso the folder rules, in the same words, so the same rule is visible
   * in the web app and the server enforces it too. `forget` also removes what
   * was already sent from a folder now kept out, which the settings page says.
   */
  private async sendScope(sourceId: string): Promise<void> {
    const key = this.scopeKey(sourceId);
    await this.post(this.endpoint(sourceId), "PATCH", {
      scope: scopeRules(this.settings),
      forget: true,
    });
    this.settings.scopeSent = key;
    await this.saveSettings();
  }

  private endpoint(sourceId: string, suffix = ""): string {
    return `${this.base()}/api/connectors/${sourceId}${suffix}`;
  }

  async preview(): Promise<void> {
    if (!this.guard()) return;
    new Notice("Verso: checking your notes...");
    new PreviewModal(this, await this.sender.plan()).open();
  }

  /** The two things that make a send impossible, said once. */
  private guard(): boolean {
    if (!sourceIdFromKey(this.settings.key)) {
      new Notice("Verso: paste your key in the plugin settings first.");
      return false;
    }
    if (!this.settings.shareAll && this.settings.folders.length === 0) {
      // Not an error. Nothing chosen genuinely means nothing to send, and the
      // opposite reading of an empty list is the whole vault.
      new Notice("Verso: choose at least one folder in the plugin settings.");
      return false;
    }
    return true;
  }

  /** The button. Says what it is doing and what happened. */
  async sync(): Promise<void> {
    if (!this.guard()) return;
    this.firstSendWaiting = false;
    if (this.sending) {
      new Notice("Verso: already sending your notes.");
      return;
    }
    this.sending = true;
    try {
      await this.send((message) => new Notice(message));
      this.lastAutoError = "";
      const sourceId = sourceIdFromKey(this.settings.key)!;
      if (this.settings.connected !== sourceId) {
        this.settings.connected = sourceId;
        await this.saveSettings();
      }
    } catch (err) {
      new Notice(`Verso: ${err instanceof Error ? err.message : "sync failed"}`);
    } finally {
      this.sending = false;
    }
  }

  /**
   * The same send with nobody watching: silent unless Verso refuses it, and
   * then said once rather than every few hours.
   */
  async autoSync(): Promise<void> {
    const sourceId = sourceIdFromKey(this.settings.key);
    if (!this.settings.autoSend || !sourceId || this.sending) return;
    if (!this.settings.shareAll && this.settings.folders.length === 0) return;
    // They are still choosing folders (`settingsClosed` sends).
    if (this.firstSendWaiting) return;
    // Only a connection Verso has accepted, or one already sent to by hand.
    const sentBefore =
      this.sent.source === sourceId && Object.keys(this.sent.notes).length > 0;
    if (this.settings.connected !== sourceId && !sentBefore) return;

    this.sending = true;
    try {
      const leftOut = await this.send(() => {});
      const full = leftOut > 0 ? fullMessage(leftOut) : "";
      // Said once, not every half hour, until there has been room again.
      if (full && !this.lastAutoError) new Notice(full);
      this.lastAutoError = full;
    } catch (err) {
      if (err instanceof RefusedError && err.message !== this.lastAutoError) {
        this.lastAutoError = err.message;
        new Notice(`Verso could not send your notes: ${err.message}`);
      }
    } finally {
      this.sending = false;
    }
  }

  /** The one send both of them use. */
  private async send(say: (message: string) => void): Promise<number> {
    const sourceId = sourceIdFromKey(this.settings.key)!;
    say("Verso: reading your notes...");
    // First, so a folder just kept out makes room before the notes arrive.
    if (this.settings.scopeSent !== this.scopeKey(sourceId)) await this.sendScope(sourceId);
    return this.sender.send(say);
  }

  /**
   * `requestUrl` rather than `fetch`: a plugin runs inside a page whose origin
   * is not ours, so a browser `fetch` to the API is blocked by CORS before it
   * is ever sent. Obsidian's own request goes out from the desktop process.
   */
  private async post<T = unknown>(
    url: string,
    method: "POST" | "PATCH",
    body: unknown,
  ): Promise<T> {
    const res = await requestUrl({
      url,
      method,
      contentType: "application/json",
      // Connecting has no key yet, and an old one is nobody's business there.
      headers: url === this.claimUrl() ? {} : { authorization: `Bearer ${this.settings.key.trim()}` },
      body: JSON.stringify(body),
      // Read the failure rather than letting Obsidian throw a bare status, so
      // the user is told what Verso actually said (out of credit, key revoked).
      throw: false,
    });
    if (res.status >= 400) {
      // Not the server's own word for this, which is "Unauthorized".
      if (res.status === 401) {
        // Nothing here may go on calling itself connected.
        this.settings.connected = "";
        throw new RefusedError(
          "that key does not work. In Verso press New key and paste the new one here.",
          401,
        );
      }
      throw new RefusedError(res.text?.trim() || `the server said ${res.status}.`, res.status);
    }
    return res.json as T;
  }
}

/** Why a connection did not work, said to a person. */
function whyNot(err: unknown): string {
  return err instanceof RefusedError
    ? err.message
    : "Verso could not be reached. Check your internet, then press Sync now.";
}

/**
 * ATTESTATION_TEXT in the server's upload-guard.ts, word for word (sync.test.ts
 * holds them together). Not imported: the public copy of this plugin is built
 * from this file and the classifier alone.
 */
export const MINE_TO_SHARE = "This is mine to share. It is not my employer's confidential material.";

/**
 * The one yes. Shown when Verso asks to connect, and once by itself as the
 * plugin is switched on. The "mine to share" sentence is the one every upload
 * in Verso asks, and Allow is the answer to it, so it stays word for word.
 */
class AllowModal extends Modal {
  constructor(
    private plugin: VersoPlugin,
    /** Whose Verso, when Verso asked first. */
    private account: string | null,
    private allow: (chooseFolders: boolean) => void,
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "Allow Verso to read this vault?" });
    contentEl.createEl("p", {
      text: this.account
        ? `Verso account: ${this.account}. If this is not your account, select Cancel.`
        : "Your browser opens Verso briefly to confirm your account, then returns you here.",
    });
    contentEl.createEl("p", {
      text: "Verso reads your notes while Obsidian is open, and keeps no copy of them.",
    });
    contentEl.createEl("p", {
      text:
        "Notes holding a key, a password or somebody else's personal details " +
        "stay on this computer. In a long note, only that section stays.",
    });
    contentEl.createEl("p", { text: `By selecting Allow you confirm: ${MINE_TO_SHARE}` });
    const answer = (choose: boolean) => () => {
      this.close();
      this.allow(choose);
    };
    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Allow").setCta().onClick(answer(false)))
      .addButton((button) =>
        button.setButtonText("Allow and choose folders").onClick(answer(true)),
      )
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Why each refusal happened, in the user's words rather than the rule name. */
const RULE_COPY: Record<SkipRule, string> = {
  "frontmatter-optout": "the note asks to be left out",
  versoignore: "a .versoignore rule",
  gitignored: "git already ignores it",
  "credential-file": "it looks like a credentials file",
  secret: "it looks like it holds a live key or password",
  "classification-marker": "it is marked confidential",
  "sensitive-name": "the folder name suggests private material",
  "third-party-voices": "it reads like someone else's words",
};

/**
 * What would be sent, before anything is.
 *
 * This is what makes sharing the whole vault by default a fair offer rather
 * than a hopeful one. The counts and the list of refusals both come from the
 * same pass the send itself uses.
 */
class PreviewModal extends Modal {
  constructor(
    private plugin: VersoPlugin,
    private result: Plan<TFile>,
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "What Verso would receive" });

    const { send, held, partly, tooBig, deferred, alreadySent } = this.result;
    contentEl.createEl("p", {
      text: `${send.length} note(s) would be sent. ${alreadySent} already in Verso, ${held.length} held back by the safety filter${
        tooBig > 0 ? `, ${tooBig} too large` : ""
      }${deferred > 0 ? `, ${deferred} left for a second send` : ""}.`,
    });

    if (held.length > 0) {
      contentEl.createEl("p", {
        text: "Held back, and why. These never leave this computer:",
      });
      const list = contentEl.createEl("ul");
      // A vault can refuse hundreds. Showing every one turns the answer into a
      // wall nobody reads, so the rest are counted instead.
      for (const row of held.slice(0, 50)) {
        list.createEl("li", { text: `${row.path}: ${RULE_COPY[row.rule]}` });
      }
      if (held.length > 50) {
        contentEl.createEl("p", { text: `...and ${held.length - 50} more.` });
      }
    }

    if (partly.length > 0) {
      contentEl.createEl("p", { text: "Read without the sections the safety filter held back:" });
      const list = contentEl.createEl("ul");
      for (const { path, cut } of partly.slice(0, 50)) {
        list.createEl("li", { text: `${path}: ${cut} section${cut === 1 ? "" : "s"} held back` });
      }
    }

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText("Send now")
          .setCta()
          .onClick(() => {
            this.close();
            void this.plugin.sync();
          }),
      )
      .addButton((button) =>
        button.setButtonText("Close").onClick(() => this.close()),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Top level folders only, with how many notes each holds. */
function topLevelFolders(
  plugin: VersoPlugin,
): { path: string; notes: number }[] {
  const counts = new Map<string, number>();
  for (const file of plugin.app.vault.getMarkdownFiles()) {
    const top = file.path.split("/")[0]!;
    // A note sitting loose in the vault root has no folder to tick.
    if (top === file.path) continue;
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([path, notes]) => ({ path, notes }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

class VersoSettingTab extends PluginSettingTab {
  private checking = 0;
  private open = false;

  constructor(private plugin: VersoPlugin) {
    super(plugin.app, plugin);
  }

  /** Draw again if it is on screen; false when it is not. */
  redraw(): boolean {
    if (this.open) this.display();
    return this.open;
  }

  hide(): void {
    super.hide();
    this.open = false;
    // A key pasted a moment before closing still has to be checked.
    if (this.checking) {
      window.clearTimeout(this.checking);
      this.checking = 0;
      void this.check(() => {}).then(() => this.plugin.settingsClosed());
      return;
    }
    this.plugin.settingsClosed();
  }

  /** What the line under the key says when nothing is being checked. */
  private statusText(): string {
    const settings = this.plugin.settings;
    const sourceId = sourceIdFromKey(settings.key);
    if (!sourceId) return "Not connected yet.";
    if (settings.connected !== sourceId) return "Press Sync now to connect.";
    if (this.plugin.firstSendWaiting) {
      return (
        "Connected to Verso. Your notes start syncing when you close these " +
        "settings. Untick any folder you want kept out first."
      );
    }
    return settings.autoSend
      ? "Connected to Verso. New and changed notes sync automatically."
      : "Connected to Verso. Notes only sync when you press Sync now.";
  }

  /** Try the pasted key, and say what Verso answered. */
  private async check(say: (text: string) => void): Promise<void> {
    say("Connecting to Verso...");
    try {
      await this.plugin.connect();
      new Notice("Verso: connected.");
      say(this.statusText());
    } catch (err) {
      const why = whyNot(err);
      new Notice(`Verso: ${why}`);
      say(`Not connected: ${why}`);
    }
  }

  private async save(): Promise<void> {
    await this.plugin.saveSettings();
    this.display();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.open = true;
    const settings = this.plugin.settings;

    const status = new Setting(containerEl)
      .setName("Connection")
      .setDesc(this.statusText());
    const say = (text: string) => void status.setDesc(text);
    // One button: connect until there is a key, sync after that.
    status.addButton((button) =>
      sourceIdFromKey(settings.key)
        ? button
            .setButtonText("Sync now")
            .setCta()
            .onClick(async () => {
              await this.plugin.sync();
              say(this.statusText());
            })
        : button
            .setButtonText("Connect to Verso")
            .setCta()
            .onClick(() => this.plugin.askToConnect()),
    );

    new Setting(containerEl)
      .setName("Verso key")
      .setDesc(
        "Filled in for you when you connect. You can also paste one from Verso. It is stored " +
          "in this vault's plugin data, in plain text, like every Obsidian " +
          "plugin setting. It can only send files to this one source and can " +
          "do nothing else to your account.",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("vrs_...")
          .setValue(settings.key)
          .onChange(async (value) => {
            settings.key = value;
            window.clearTimeout(this.checking);
            this.checking = 0;
            say(this.statusText());
            if (isWholeKey(value)) {
              this.checking = window.setTimeout(() => {
                this.checking = 0;
                // Drawn again, so a switch the connection turned on shows.
                void this.check(say).then(() => {
                  if (settings.connected === sourceIdFromKey(settings.key)) this.display();
                });
              }, 600);
            }
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Verso address")
      .setDesc("Leave this alone unless you were told otherwise.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.apiBase)
          .setValue(settings.apiBase)
          .onChange(async (value) => {
            settings.apiBase = value || DEFAULT_SETTINGS.apiBase;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl).setName("What Verso reads").setHeading();

    new Setting(containerEl)
      .setName("Share the whole vault")
      .setDesc(
        "On, Verso reads everything except the folders you untick below. Off, " +
          "it reads only the folders you add. Verso keeps each note's title, one line " +
          "and a search index, not its words, and reads the note here when a post " +
          "needs it, so Obsidian has to be open. Either way, notes holding a key, " +
          "a password or somebody else's personal details are refused on this " +
          "computer and never sent. In a long note, only that section is held back.",
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.shareAll).onChange(async (value) => {
          settings.shareAll = value;
          await this.save();
        }),
      );

    new Setting(containerEl)
      .setName("Sync automatically")
      .setDesc(
        "On, Verso hears about new, changed and deleted notes by itself while " +
          "Obsidian is open. Off, only when you press Sync now.",
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.autoSend).onChange(async (value) => {
          settings.autoSend = value;
          await this.save();
          if (value) void this.plugin.autoSync();
        }),
      );

    new Setting(containerEl)
      .setName("Preview")
      .setDesc("See exactly what would be sent, and what is held back, first.")
      .addButton((button) =>
        button
          .setButtonText("Preview")
          .onClick(() => void this.plugin.preview()),
      );

    if (settings.shareAll) {
      this.renderExcludes(containerEl);
    } else {
      this.renderIncludes(containerEl);
    }
  }

  /** Whole-vault mode: untick a top level folder to keep it out. */
  private renderExcludes(containerEl: HTMLElement): void {
    const settings = this.plugin.settings;
    const folders = topLevelFolders(this.plugin);

    if (folders.length === 0) {
      containerEl.createEl("p", {
        text: "This vault has no folders yet, so everything in it is shared.",
      });
      return;
    }

    containerEl.createEl("p", {
      text:
        "Top level folders. Untick one to keep it, and everything inside it, " +
        "out of Verso. Notes already sent from it are removed from Verso, not " +
        "from this vault.",
    });

    for (const folder of folders) {
      new Setting(containerEl)
        .setName(folder.path)
        .setDesc(`${folder.notes} note(s)`)
        .addToggle((toggle) =>
          toggle
            .setValue(!settings.exclude.includes(folder.path))
            .onChange(async (shared) => {
              settings.exclude = shared
                ? settings.exclude.filter((f) => f !== folder.path)
                : [...settings.exclude, folder.path];
              await this.plugin.saveSettings();
            }),
        );
    }

    // A folder excluded before it was renamed or deleted would otherwise be
    // invisible here and silently keep excluding nothing.
    const orphans = settings.exclude.filter(
      (path) => !folders.some((f) => f.path === path),
    );
    for (const path of orphans) {
      new Setting(containerEl)
        .setName(path)
        .setDesc("Kept out, but no such folder exists any more.")
        .addButton((button) =>
          button.setButtonText("Forget").onClick(async () => {
            settings.exclude = settings.exclude.filter((f) => f !== path);
            await this.save();
          }),
        );
    }
  }

  /** Chosen-folders mode: the old opt-in list, for anybody who wants it. */
  private renderIncludes(containerEl: HTMLElement): void {
    const settings = this.plugin.settings;
    const chosen = settings.folders;

    for (const folder of chosen) {
      new Setting(containerEl).setName(folder).addButton((button) =>
        button
          .setButtonText("Remove")
          .setWarning()
          .onClick(async () => {
            settings.folders = chosen.filter((f) => f !== folder);
            await this.save();
          }),
      );
    }
    if (chosen.length === 0) {
      containerEl.createEl("p", {
        text: "No folders chosen yet, so nothing will be sent.",
      });
    }

    const available = this.plugin.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder)
      .map((f) => f.path)
      .filter((path) => path !== "/" && !chosen.includes(path))
      .sort();

    if (available.length > 0) {
      let picked = available[0]!;
      new Setting(containerEl)
        .setName("Add a folder")
        .addDropdown((drop) => {
          for (const path of available) drop.addOption(path, path);
          drop.setValue(picked).onChange((value) => {
            picked = value;
          });
        })
        .addButton((button) =>
          button
            .setButtonText("Add")
            .setCta()
            .onClick(async () => {
              settings.folders = [...chosen, picked];
              await this.save();
            }),
        );
    }
  }
}
