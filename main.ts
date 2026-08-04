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
  classifyFile,
  inScope,
  type SkipRule,
} from "./classify";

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
}

const DEFAULT_SETTINGS: VersoSettings = {
  apiBase: "https://app.versovoice.com",
  key: "",
  shareAll: true,
  folders: [],
  exclude: [],
};

/** The server takes 200 files a call; this also caps the payload it will hold. */
const MAX_FILES_PER_BATCH = 200;
const MAX_BYTES_PER_BATCH = 4 * 1024 * 1024;
/** A file this big is a data dump, not a note somebody wrote. */
const MAX_FILE_BYTES = 512 * 1024;
/**
 * A ceiling on one press of the button.
 *
 * Whole-vault-by-default means somebody with twelve thousand notes now points
 * all of them at a metered pipeline in one go. Newest first and a cap turns
 * that into several presses instead of one surprising bill, and the unchanged
 * check means the second press is nearly free.
 */
const MAX_FILES_PER_RUN = 2000;

interface SyncOutcome {
  ingested: number;
  unchanged: number;
  skipped: number;
}

interface Plan {
  send: TFile[];
  /** Refused by the classifier, with the reason, for the preview to show. */
  held: { path: string; rule: SkipRule }[];
  tooBig: number;
  /** How many in-scope files were left for the next press by MAX_FILES_PER_RUN. */
  deferred: number;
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

  async onload() {
    await this.loadSettings();

    this.addRibbonIcon("send", "Send notes to Verso", () => {
      void this.sync();
    });
    this.addCommand({
      id: "verso-sync",
      name: "Send notes to Verso",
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
    this.addSettingTab(new VersoSettingTab(this));
  }

  async loadSettings() {
    const saved = (await this.loadData()) as Partial<VersoSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...saved };
    // An install from before `shareAll` existed chose its folders one at a time
    // and expects only those. Letting the new default apply to it would widen
    // what is shared without anybody asking, on an upgrade nobody noticed.
    if (saved && !("shareAll" in saved)) this.settings.shareAll = false;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  private endpoint(sourceId: string, suffix = ""): string {
    const base = this.settings.apiBase.replace(/\/+$/, "");
    return `${base}/api/connectors/${sourceId}${suffix}`;
  }

  /**
   * Decide what would go, without sending anything.
   *
   * The preview and the send both call this, which is the only reason the
   * preview can be trusted: a preview computed by its own second copy of these
   * rules is a screenshot of a different program.
   */
  async plan(): Promise<Plan> {
    const rules = scopeRules(this.settings);
    const plan: Plan = { send: [], held: [], tooBig: 0, deferred: 0 };

    // Newest first, so a vault over the cap sends the work they did this month
    // rather than whatever happens to sort first.
    const candidates = this.app.vault
      .getMarkdownFiles()
      .filter((file) => inScope(file.path, rules))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);

    for (const file of candidates) {
      if (file.stat.size > MAX_FILE_BYTES) {
        plan.tooBig++;
        continue;
      }
      if (plan.send.length >= MAX_FILES_PER_RUN) {
        plan.deferred++;
        continue;
      }

      const text = await this.app.vault.cachedRead(file);
      // The gate, running on this machine. What it refuses never travels.
      const verdict = classifyFile({ path: file.path, text });
      if (!verdict.allow) {
        plan.held.push({ path: file.path, rule: verdict.rule });
        continue;
      }
      plan.send.push(file);
    }
    return plan;
  }

  async preview(): Promise<void> {
    if (!this.guard()) return;
    new Notice("Verso: checking your notes...");
    new PreviewModal(this, await this.plan()).open();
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

  async sync(): Promise<void> {
    if (!this.guard()) return;
    const sourceId = sourceIdFromKey(this.settings.key)!;

    new Notice("Verso: reading your notes...");
    const plan = await this.plan();

    if (plan.send.length === 0) {
      new Notice(
        `Verso: nothing to send. ${plan.held.length} file(s) held back by the safety filter.`,
      );
      return;
    }

    const batches: { path: string; text: string }[][] = [];
    let batch: { path: string; text: string }[] = [];
    let batchBytes = 0;
    for (const file of plan.send) {
      const text = await this.app.vault.cachedRead(file);
      if (
        batch.length >= MAX_FILES_PER_BATCH ||
        (batch.length > 0 && batchBytes + text.length > MAX_BYTES_PER_BATCH)
      ) {
        batches.push(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push({ path: file.path, text });
      batchBytes += text.length;
    }
    if (batch.length > 0) batches.push(batch);

    const total: SyncOutcome = { ingested: 0, unchanged: 0, skipped: 0 };
    try {
      // Tell Verso the scope in the same words, so the same rule is visible in
      // the web app and the server can enforce it too.
      await this.post(this.endpoint(sourceId), "PATCH", {
        scope: scopeRules(this.settings),
      });

      for (const [index, files] of batches.entries()) {
        if (batches.length > 1) {
          new Notice(`Verso: sending ${index + 1} of ${batches.length}...`);
        }
        const outcome = await this.post<SyncOutcome>(
          this.endpoint(sourceId, "/sync"),
          "POST",
          { files },
        );
        total.ingested += outcome.ingested;
        total.unchanged += outcome.unchanged;
        total.skipped += outcome.skipped;
      }
    } catch (err) {
      new Notice(`Verso: ${err instanceof Error ? err.message : "sync failed"}`);
      return;
    }

    const held = plan.held.length + total.skipped;
    new Notice(
      `Verso: ${total.ingested} new, ${total.unchanged} unchanged, ` +
        `${held} held back${plan.tooBig > 0 ? `, ${plan.tooBig} too large` : ""}` +
        `${plan.deferred > 0 ? `. ${plan.deferred} left for the next send.` : "."}`,
    );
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
      headers: { authorization: `Bearer ${this.settings.key.trim()}` },
      body: JSON.stringify(body),
      // Read the failure rather than letting Obsidian throw a bare status, so
      // the user is told what Verso actually said (out of credit, key revoked).
      throw: false,
    });
    if (res.status >= 400) {
      throw new Error(
        res.text?.trim() ||
          (res.status === 401
            ? "that key is not valid any more. Reconnect in Verso."
            : `the server said ${res.status}.`),
      );
    }
    return res.json as T;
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
    private result: Plan,
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "What Verso would receive" });

    const { send, held, tooBig, deferred } = this.result;
    contentEl.createEl("p", {
      text: `${send.length} note(s) would be sent. ${held.length} held back by the safety filter${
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
  constructor(private plugin: VersoPlugin) {
    super(plugin.app, plugin);
  }

  private async save(): Promise<void> {
    await this.plugin.saveSettings();
    this.display();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const settings = this.plugin.settings;

    new Setting(containerEl)
      .setName("Verso key")
      .setDesc(
        "Press Connect Obsidian in Verso and paste the key here. It is stored " +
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
          "it reads only the folders you add. Either way, notes holding a key, " +
          "a password or somebody else's personal details are refused on this " +
          "computer and never sent.",
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.shareAll).onChange(async (value) => {
          settings.shareAll = value;
          await this.save();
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
        "out of Verso.",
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
