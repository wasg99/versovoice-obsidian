# Versovoice

Turns the work already in your vault into LinkedIn posts, so you write from things
you actually did instead of from an empty box.

Your notes are checked **on this machine** before anything is sent. Anything holding
a key, a password, a confidentiality marker or somebody else's personal details is
refused, and a refused file never travels. A long note loses only the section that holds it.

You need a [Verso](https://versovoice.com) account. Verso writes drafts; a person
decides what gets published.

## Install

**From Obsidian.** Settings, Community plugins, Browse, search for *Versovoice*, Install, Enable.

**By hand.** Download `main.js` and `manifest.json` from the latest release into
`<your vault>/.obsidian/plugins/versovoice/`, then restart Obsidian.

## Connect it

**The quick way.** In Verso, open **Settings, Integrations** and, on the
Obsidian card, press **Connect in Obsidian** under **Connect with the plugin** (in Safari
and Firefox, just **Connect Obsidian**). Obsidian opens and asks once, naming your Verso account: press **Allow**, or
**Allow and choose folders** to keep some out first. Switching the plugin on asks the
same thing by itself. There is no key to copy.

**With a key instead.**

1. In Verso, open **Settings, Integrations**, open **Connect with the
   plugin** on the Obsidian card, press **Connect in Obsidian**, then **Connect with a key**. You get
   a key that looks like `vrs_...`. It is shown once.
2. Paste it into this plugin's settings. It connects at once, and Verso says
   **Connected** too.
3. Untick any folder you want kept out. **Preview** shows exactly what would be
   sent, and what is held back and why.
4. Close the settings. Your notes start syncing.

After that it looks after itself. Verso keeps each note's title, one line and a search
index, **not the words**: when a post needs a note, Verso asks this plugin for it and
reads it here, in your vault, as it is at that moment. So Obsidian has to be open, unless you
also choose your vault folder in Verso, which then reads it with Obsidian closed. New,
changed and deleted notes are noticed by themselves too, within a few minutes. To sync right away, press **Sync now** in Verso or in
this plugin's settings, or the send icon in the ribbon. Turn **Sync automatically** off
to look for changes only when you press. If you connected before version 1.1.0, it starts off, and
you turn it on there or by pasting a new key.

Lost the key? Press New key in Verso. That mints a new one and stops the old
one working.

## What it shares

**Your whole vault, minus the folders you untick.** The settings tab lists your top
level folders with a note count on each. Untick one to keep it, and everything inside
it, out of Verso.

Prefer to name the folders yourself? Turn **Share the whole vault** off and it reads
only the folders you add. Nothing chosen in that mode means nothing is sent.

Either way, unticking `Work` does not also drop `Workshop`, and Verso is told what you
excluded, so it enforces the same rule at its end rather than trusting this plugin to
keep its word.

## What it will and will not do

- **Preview first.** It counts what would go and lists what is held back and why,
  before a single file leaves. The preview and the send run the same pass, so it
  cannot tell you one thing and do another.
- Every file is checked on your machine by [`classify.ts`](classify.ts), which is the
  same code Verso's server runs on arrival. Read it: it is the whole safety rule, in
  one file.
- A note with `verso: ignore` in its frontmatter is never sent. A `.versoignore` file
  at the top of the vault works like `.gitignore`, and a note you add to it later leaves Verso.
- A long note is read in parts, all of it. Only a file over 25MB is skipped.
- A big vault is sent 2000 notes at a time, newest first, so one press cannot eat your
  whole month's allowance. Press again for the rest. Notes that have not changed since
  last time are recognised and not re-sent: the plugin keeps a list of which notes
  Verso already has, and when each last changed, in its own data file in this vault,
  so each press moves on to the notes not sent yet.
- It only ever sends. It never reads your posts back, never publishes, and never
  deletes anything in your vault.
- The key can do two things, and only to this one vault: push files, and record which
  folders it is reading. It cannot read your posts, touch billing, or see any other
  source. Disconnecting in Verso deletes the source, the key, and every document that
  came from it.

The key lives in this vault's plugin data as plain text, like every Obsidian plugin
setting, because Obsidian has no secret store for plugins. If you sync your
`.obsidian` folder between machines, the key goes with it, so treat it the way you
would treat any other password sitting in that folder.

## Build it yourself

```bash
npm install
npm run build
```

Writes `main.js` beside the source. `obsidian` is external: the app provides it at
runtime.

## Licence

MIT. See [LICENSE](LICENSE).
