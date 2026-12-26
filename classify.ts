// GENERATED FILE. Do not edit here.
//
// Copied from the Verso repository by connectors/obsidian/package.mjs so the
// plugin runs the identical safety classifier the server runs. Editing this
// copy would let the two drift, and the drift would be invisible until a file
// that should never have left somebody's laptop did.
﻿/**
 * Gate 2 of the connectors safety spine: decide whether a file from someone's
 * own machine may cross the network at all.
 *
 * WHERE THIS RUNS. Inside the Obsidian plugin and the VS Code extension, on the
 * user's own laptop, before anything is uploaded. A refused file is never sent,
 * so there is nothing for Verso to leak, breach or be subpoenaed for. That is
 * why this module is deliberately PURE: no db, no env, no `server-only`, no
 * network. It has to compile into a plugin bundle, and it has to be unit
 * testable in isolation. Keep it that way.
 *
 * WHAT IT IS NOT. It is not the redactor. `kb/redact.ts` removes identifiers
 * from text that is already allowed through; this decides whether the file goes
 * anywhere at all. It is also not the Haiku second opinion, which is a later,
 * metered, cached pass over files that have already passed here.
 *
 * THE FALSE-POSITIVE PROBLEM IS THE WHOLE DESIGN. A classifier that refuses
 * half an engineer's notes gets switched off, and a switched-off gate protects
 * nobody. `redact.ts` learned this expensively (a "two letters and six digits"
 * National Insurance rule matched every part number in the corpus), so the same
 * discipline applies here: topic words match a whole path SEGMENT and never a
 * substring, so `contract-testing.md`, `private-api.ts`, `src/legal/` and
 * `health.ts` all pass; and every rule family carries a test proving a
 * plausible false positive does NOT fire.
 *
 * ORDER MATTERS, AND NOT FOR SPEED. Certain, non-overridable rules are checked
 * BEFORE the heuristic ones. A file at `payroll/keys.md` holding a live AWS key
 * must be refused for the key, not for the folder name: the folder verdict is
 * overridable and would hand the user a one-click way to upload the key.
 */
import ignore from "ignore";

/** Which rule refused a file. Stored in the skip log, shown to the user. */
export type SkipRule =
  | "frontmatter-optout"
  | "versoignore"
  | "gitignored"
  | "credential-file"
  | "secret"
  | "classification-marker"
  | "sensitive-name"
  | "third-party-voices";

export type Verdict =
  | { allow: true }
  | {
      allow: false;
      rule: SkipRule;
      /**
       * One plain sentence, safe to show the user AND their employer. Never
       * quotes the sensitive value itself: the skip log names shapes, like the
       * rest of this codebase.
       */
      reason: string;
      /**
       * Whether the user may overrule this from the skip log. False for the
       * certain rules (a real credential, their own explicit opt-out) and for
       * anything where being wrong is unrecoverable. True for the heuristics,
       * which are guesses about topic and are allowed to be wrong.
       */
      overridable: boolean;
    };

export interface FileCandidate {
  /** Path relative to the connected root. Either slash style is accepted. */
  path: string;
  /** The file's text. Pass "" for a binary the caller has already decoded. */
  text: string;
  /** True when the user's own `.gitignore` already excludes this file. */
  gitignored?: boolean;
  /** Raw contents of the connected root's `.versoignore`, if it has one. */
  versoignore?: string;
}

const ALLOWED: Verdict = { allow: true };

/* ------------------------------------------------------------------ paths */

/** Exact filenames that are credentials by definition. */
const CREDENTIAL_NAMES = new Set([
  ".netrc",
  ".npmrc",
  ".pgpass",
  ".pypirc",
  ".htpasswd",
  "credentials",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
]);

/** Extensions that carry a key or a certificate. */
const CREDENTIAL_EXTS = new Set([
  ".asc",
  ".jks",
  ".key",
  ".keystore",
  ".p12",
  ".pem",
  ".pfx",
  ".ppk",
]);

/** Directories that exist to hold credentials. */
const CREDENTIAL_DIRS = new Set([".aws", ".gnupg", ".ssh", "secret", "secrets"]);

/**
 * Topic words, matched against a WHOLE normalised path segment only.
 *
 * Everything here is a guess about subject matter, so every hit is overridable.
 * Words deliberately left OUT, because an engineer's vocabulary collides with
 * them and a gate nobody trusts gets switched off:
 *   legal      this repo itself has `src/app/(legal)`
 *   contract   "contract testing" and "API contract" are everyday terms
 *   health     `health.ts` is a health-check route, not a medical record
 *   confidence "commercial in confidence" is caught as a content banner instead
 */
const SENSITIVE_SEGMENTS = new Set([
  "1 1",
  "appraisal",
  "appraisals",
  "contract of employment",
  "disciplinary",
  "diary",
  "employment contract",
  "grievance",
  "hr",
  "human resources",
  "invoice",
  "invoices",
  "journal",
  "medical",
  "nda",
  "ndas",
  "non disclosure",
  "offer letter",
  "payroll",
  "payslip",
  "payslips",
  "performance review",
  "performance reviews",
  "personal",
  "private",
  "salaries",
  "salary",
]);

function segmentsOf(path: string): string[] {
  return path.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
}

/**
 * Path traversal is checked rather than trusted from the caller. A path
 * containing `..` could otherwise claim to be inside an allowed folder while
 * pointing outside it.
 */
export function normalisePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.?\/+/, "");
}

export function hasTraversal(path: string): boolean {
  return normalisePath(path)
    .split("/")
    .some((segment) => segment === "..");
}

/**
 * Is this path inside what the user actually agreed to share?
 *
 * Gate 0. Lives here, in the pure module, because the plugin on somebody's
 * laptop and the server both have to answer it the same way: the plugin so a
 * file it will not send is never read, the server because a plugin is code on a
 * machine we do not control and anything can call the endpoint.
 *
 * The scope is a small list with three shapes:
 *
 * - `"*"` means the whole connected root. This is the sane default for a note
 *   vault, where the alternative is asking somebody to tick four hundred
 *   folders one at a time, which is how a feature ends up unused.
 * - a plain path includes that folder and everything under it.
 * - a path behind `!` excludes it, and an exclusion beats every include.
 *
 * The `!` form is what keeps "everything except my journal" a rule the SERVER
 * can enforce rather than a promise the plugin makes to itself. Without it,
 * whole-vault mode would mean the server had nothing left to check.
 *
 * An EMPTY scope matches nothing, and that is deliberate. A source nobody has
 * configured is inert, not unrestricted. Reading it the other way round would
 * turn "I have not chosen yet" into "take everything", which is the single
 * worst bug this feature could have.
 */
export function inScope(path: string, scope: string[]): boolean {
  if (scope.length === 0) return false;
  const clean = normalisePath(path);

  const covers = (prefix: string): boolean => {
    const root = normalisePath(prefix).replace(/\/+$/, "");
    if (root === "") return false;
    // Boundary-aware: "Work" must not match "Workshop/secret.md".
    return clean === root || clean.startsWith(`${root}/`);
  };

  // Exclusions are tested first and win outright, so an include can never be
  // widened past one by ordering the list differently.
  if (scope.some((rule) => rule.startsWith("!") && covers(rule.slice(1)))) {
    return false;
  }
  return scope.some(
    (rule) => rule === "*" || (!rule.startsWith("!") && covers(rule)),
  );
}

/**
 * A path segment reduced for comparison: lower-cased, extension dropped, and
 * separators folded to single spaces. `Performance-Review.md` becomes
 * "performance review" and `1-1.md` becomes "1 1".
 *
 * Separators are folded only BETWEEN word characters, never at the edges, and
 * that detail is load-bearing. Folding them everywhere and then trimming turns
 * `drizzle/meta/_journal.json` into exactly "journal", so the migration journal
 * this repo audits before every migration would be refused as a private diary.
 * A leading underscore means "internal file" and has to survive the fold.
 */
function normaliseSegment(segment: string): string {
  const withoutExt = segment.replace(/\.[^.]+$/, "");
  return withoutExt
    .toLowerCase()
    .replace(/(?<=\w)[_\-:.]+(?=\w)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function credentialVerdict(path: string): Verdict {
  const segments = segmentsOf(path);
  const name = (segments[segments.length - 1] ?? "").toLowerCase();

  for (const dir of segments.slice(0, -1)) {
    if (CREDENTIAL_DIRS.has(dir.toLowerCase())) {
      return {
        allow: false,
        rule: "credential-file",
        reason: `This sits in a "${dir}" folder, which exists to hold credentials.`,
        overridable: false,
      };
    }
  }

  // `.env`, and every `.env.local` / `.env.production` variant with it.
  if (name === ".env" || name.startsWith(".env.")) {
    return {
      allow: false,
      rule: "credential-file",
      reason: "This is an environment file, which holds secrets by definition.",
      overridable: false,
    };
  }

  if (CREDENTIAL_NAMES.has(name)) {
    return {
      allow: false,
      rule: "credential-file",
      reason: `"${name}" is a credentials file.`,
      overridable: false,
    };
  }

  const dot = name.lastIndexOf(".");
  if (dot > 0 && CREDENTIAL_EXTS.has(name.slice(dot))) {
    return {
      allow: false,
      rule: "credential-file",
      reason: `A ${name.slice(dot)} file is a key or a certificate.`,
      overridable: false,
    };
  }

  return ALLOWED;
}

function sensitiveNameVerdict(path: string): Verdict {
  for (const segment of segmentsOf(path)) {
    const normalised = normaliseSegment(segment);
    if (SENSITIVE_SEGMENTS.has(normalised)) {
      return {
        allow: false,
        rule: "sensitive-name",
        reason: `The path contains "${segment}", which usually means private or employment material. Allow it from the skip log if this one is fine.`,
        overridable: true,
      };
    }
  }
  return ALLOWED;
}

/* ---------------------------------------------------------------- secrets */

/**
 * Known credential shapes. Each carries its own issuer prefix, so a match is
 * self-evident and needs no entropy check.
 */
const SECRET_PATTERNS: ReadonlyArray<{ what: string; re: RegExp }> = [
  { what: "an AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { what: "a live Stripe key", re: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/g },
  { what: "an Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { what: "an OpenAI-style API key", re: /\bsk-[A-Za-z0-9]{32,}\b/g },
  // The newer shapes carry "-" and "_", which the line above does not allow.
  { what: "an OpenAI-style API key", re: /\bsk-(?:proj|svcacct|admin|or-v1)-[A-Za-z0-9_-]{20,}/g },
  { what: "a GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { what: "a Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { what: "a Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  {
    what: "a private key block",
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    what: "a JSON web token",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    what: "a database URL with the password in it",
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]{3,}@/g,
  },
  { what: "a bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/g },
];

/**
 * The gitleaks fallback for keys with no recognisable prefix: a secret-ish
 * LABEL, then a value that looks random rather than like English.
 *
 * The label is doing most of the work. Entropy alone would flag a git SHA, a
 * checksum, a minified line and half a base64 image; requiring `password:` or
 * `api_key =` in front means those are never even measured.
 */
const LABELLED_VALUE =
  // Not `\b` in front: it does not match after "_", so DB_PASSWORD was missed.
  // The quote after the label is the closing one of a JSON key.
  /(?<![A-Za-z0-9])(?:api[_-]?keys?|apikey|secret(?:[_-]?access)?(?:[_-]?key)?|access[_-]?token|auth[_-]?token|token|passwords?|passwd|pwd|client[_-]?secret|private[_-]?key)\b["']?\s*[:=]\s*["']?([A-Za-z0-9+/_=-]{20,})["']?/gi;

/**
 * Bits of information per character. Uniform hex scores 4.0, uniform base64
 * about 6.0, ordinary English prose about 4.2 across a whole document but far
 * lower over a single 20-character run, which is what is measured here.
 */
function entropyBitsPerChar(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * Measured against real config files: a placeholder like `changeme` or an env
 * reference scores well below this, and a real 32-character key scores above
 * it. Set here rather than higher because a miss is a leaked key and a false
 * positive is one skipped file the user can see in the log.
 */
const ENTROPY_MIN = 3.5;

/** Values that are obviously stand-ins, whatever their entropy. */
const PLACEHOLDER = /^(?:x{4,}|y{4,}|your|example|placeholder|redacted|dummy|sample|test|fake|changeme|insert|todo)/i;

function secretVerdict(text: string): Verdict {
  for (const pattern of SECRET_PATTERNS) {
    pattern.re.lastIndex = 0;
    if (pattern.re.test(text)) {
      return {
        allow: false,
        rule: "secret",
        // Names the shape, never the value. The skip log is exportable, so a
        // reason quoting the key would put the key in a second place.
        reason: `This file contains ${pattern.what}.`,
        overridable: false,
      };
    }
  }

  LABELLED_VALUE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LABELLED_VALUE.exec(text)) !== null) {
    const value = match[1]!;
    if (PLACEHOLDER.test(value)) continue;
    if (entropyBitsPerChar(value) >= ENTROPY_MIN) {
      return {
        allow: false,
        rule: "secret",
        reason:
          "This file contains something labelled as a key or a password, whose value looks random rather than like a placeholder.",
        overridable: false,
      };
    }
  }

  return ALLOWED;
}

/* --------------------------------------------------------------- markers */

/**
 * Classification banners, matched in UPPER CASE only, which is how a real one
 * is always written. Case-sensitivity is the whole guard: it separates a
 * document stamped CONFIDENTIAL from a sentence saying "we should keep this
 * confidential", and there is no cheaper way to tell those apart.
 */
const UPPERCASE_BANNERS: readonly string[] = [
  "ATTORNEY-CLIENT",
  "ATTORNEY CLIENT",
  "COMMERCIAL IN CONFIDENCE",
  "IN STRICT CONFIDENCE",
  "LEGALLY PRIVILEGED",
  "NOT FOR DISTRIBUTION",
  "OFFICIAL-SENSITIVE",
  "OFFICIAL SENSITIVE",
  "PRIVATE AND CONFIDENTIAL",
  "STRICTLY CONFIDENTIAL",
  "STRICTLY PRIVATE",
];

/** Specific enough to trust in any case, unlike the single word "confidential". */
const ANY_CASE_PHRASES = /\b(?:under (?:an? )?NDA|subject to (?:an? )?NDA|covered by (?:an? )?NDA|attorney[- ]client privilege)\b/i;

/** A line that is nothing but the word, which is how a stamp is laid out. */
const CONFIDENTIAL_STAMP = /^[\s*_#>-]*(?:CONFIDENTIAL|PRIVILEGED|RESTRICTED)[\s*_#:.-]*$/m;

function markerVerdict(text: string): Verdict {
  for (const banner of UPPERCASE_BANNERS) {
    if (text.includes(banner)) {
      return {
        allow: false,
        rule: "classification-marker",
        reason: `This file is stamped "${banner}".`,
        overridable: true,
      };
    }
  }
  if (CONFIDENTIAL_STAMP.test(text)) {
    return {
      allow: false,
      rule: "classification-marker",
      reason: "This file carries a confidentiality stamp on a line of its own.",
      overridable: true,
    };
  }
  if (ANY_CASE_PHRASES.test(text)) {
    return {
      allow: false,
      rule: "classification-marker",
      reason: "This file says its contents are covered by an NDA.",
      overridable: true,
    };
  }
  return ALLOWED;
}

/* -------------------------------------------------- other people's voices */

/**
 * Labels that look like a speaker but are not a person. Without this list a
 * perfectly ordinary README full of "Note:" and "Warning:" reads as a meeting
 * transcript, because those repeat exactly the way two speakers do.
 */
const NOT_A_SPEAKER = new Set([
  "aliases", "author", "background", "caution", "context", "date", "default",
  "definition", "description", "example", "error", "exception", "expected",
  "fix", "given", "goal", "how", "important", "input", "issue", "name", "note",
  "notes", "options", "output", "owner", "params", "problem", "purpose",
  "reason", "ref", "refs", "result", "returns", "risk", "scope", "see",
  "solution", "source", "status", "step", "summary", "tags", "then", "tip",
  "title", "todo", "update", "usage", "usually", "warning", "what", "when",
  "why", "workaround",
  // The headings of a plan, a review or a content card, each of which held one
  // of the owner's own notes back (25 December 2026). Only words nobody is called.
  "after", "angle", "before", "broke", "built", "catch", "change", "changes",
  "comment", "cost", "demo", "device", "done", "entry", "evidence", "exit",
  "fail", "failed", "files", "headline", "high", "hook", "length", "licence",
  "license", "low", "medium", "money", "must-fix", "next", "not", "pass",
  "photo", "photos", "proposal", "renewals", "right", "rollback", "save",
  "size", "sources", "spend", "sub", "verdict", "voice", "work", "wrong",
  // And the lines every entry of a work log starts with, repeated all year.
  "file", "format", "paused", "planned", "project", "qa", "related", "story",
  "time",
]);

/** Lines of writing a conversation is looked for within: people answer each other close together. */
const EXCHANGE_LINES = 40;

/** `From:` / `To:` / `Subject:` at the head of a line: a forwarded email. */
const EMAIL_HEADER = /^(from|to|cc|bcc|sent|subject|reply-to)\s*:\s*\S/gim;

/**
 * A speaker line: an optional `[10:32]` timestamp, then one to three
 * capitalised words, then a colon and something said.
 */
const SPEAKER_LINE =
  /^[\s>*-]*(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*)?([A-Z][\p{L}'’.-]*(?:\s+[A-Z][\p{L}'’.-]*){0,2})\s*:\s+\S/u;

function thirdPartyVerdict(text: string): Verdict {
  EMAIL_HEADER.lastIndex = 0;
  const headers = new Set(
    Array.from(text.matchAll(EMAIL_HEADER), (m) => m[1]!.toLowerCase()),
  );
  // "From" plus one of "To"/"Subject" is an email header block. "Subject:" on
  // its own is a heading people genuinely write in their own notes.
  if (headers.has("from") && (headers.has("to") || headers.has("subject"))) {
    return {
      allow: false,
      rule: "third-party-voices",
      reason:
        "This looks like an email thread, so it is mostly other people's words rather than yours.",
      overridable: true,
    };
  }

  // Repetition is the signal, not the count. A glossary has thirty labels used
  // once each; a conversation has two or three used over and over, and close
  // together: a year of notes that says "Claude:" in March and again in June is
  // not one.
  const said: string[] = [];
  const near = new Map<string, number>();
  let labelled = 0;
  let talking = false;
  const count = (label: string | undefined, by: 1 | -1) => {
    if (!label) return;
    labelled += by;
    near.set(label, (near.get(label) ?? 0) + by);
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const label = SPEAKER_LINE.exec(line)?.[1]?.trim() ?? "";
    said.push(NOT_A_SPEAKER.has(label.toLowerCase()) ? "" : label);
    count(said.at(-1), 1);
    count(said.at(-1 - EXCHANGE_LINES), -1);
    if (labelled >= 5 && Array.from(near.values()).filter((n) => n >= 2).length >= 2) {
      talking = true;
      break;
    }
  }
  if (talking) {
    return {
      allow: false,
      rule: "third-party-voices",
      reason:
        "This reads like a transcript of a conversation, so it carries words from people who never signed up to Verso.",
      overridable: true,
    };
  }

  return ALLOWED;
}

/* ------------------------------------------------------------- overrides */

/** One line inside a frontmatter block reading `verso: ignore` (or `false`,
 * `off`, `no`, `never`). Checked per LINE, never as one `/m` regex over the
 * whole block: `/m`'s `^` anchor retries from every line start, and a lazy
 * `[\s\S]*?` scanning forward from each one looking for "verso:" is
 * O(lines x block length) when the block holds many lines - same class as
 * the tag-shaped DoS tag-scan.ts's header comment measures, just YAML-line
 * shaped rather than HTML-tag shaped. Splitting first bounds every check to
 * one line, which is what actually removes the risk. */
const VERSO_OPTOUT_LINE = /^verso\s*:\s*(?:ignore|false|off|no|never)\s*$/i;

export function optedOut(text: string): boolean {
  if (!text.startsWith("---")) return false;
  const end = text.indexOf("\n---", 3);
  const block = end === -1 ? text.slice(0, 2000) : text.slice(0, end + 4);
  return block.split(/\r?\n/).some((line) => VERSO_OPTOUT_LINE.test(line));
}

/** Whether the vault's own `.versoignore` keeps this path out. */
export function ignoredByVersoignore(path: string, versoignore: string): boolean {
  // `ignore` is the reference gitignore matcher, already in the tree, and it
  // refuses an absolute or leading-slash path by throwing rather than by
  // returning false, so the path is normalised before it is handed over.
  const relative = normalisePath(path);
  if (!relative) return false;
  return ignore().add(versoignore).ignores(relative);
}

/* ----------------------------------------------------------------- entry */

/**
 * Decide whether one file may leave the user's machine.
 *
 * Certain rules run before heuristic ones on purpose: an overridable verdict
 * must never be the one reported for a file that a non-overridable rule would
 * also have caught, or the skip log hands the user a one-click way to upload a
 * live key that happened to be sitting in a folder called "payroll".
 */
export function classifyFile(file: FileCandidate): Verdict {
  const text = file.text ?? "";

  // 1. What the user explicitly asked for, before anything Verso guessed.
  if (optedOut(text)) {
    return {
      allow: false,
      rule: "frontmatter-optout",
      reason: "This note is marked `verso: ignore` in its own frontmatter.",
      overridable: false,
    };
  }
  if (file.versoignore && ignoredByVersoignore(file.path, file.versoignore)) {
    return {
      allow: false,
      rule: "versoignore",
      reason: "Your .versoignore excludes this path.",
      overridable: false,
    };
  }
  if (file.gitignored) {
    return {
      allow: false,
      rule: "gitignored",
      reason:
        "Your own .gitignore excludes this file, so it is not something you version or share.",
      overridable: true,
    };
  }

  // 2. Certain, and never overridable.
  const credential = credentialVerdict(file.path);
  if (!credential.allow) return credential;

  const secret = secretVerdict(text);
  if (!secret.allow) return secret;

  // 3. Guesses about subject matter. Overridable from the skip log.
  const marker = markerVerdict(text);
  if (!marker.allow) return marker;

  const name = sensitiveNameVerdict(file.path);
  if (!name.allow) return name;

  return thirdPartyVerdict(text);
}

/* ------------------------------------------------------------ long notes */

/** About 8,000 words. A diary or a log, where one line says nothing about the rest. */
const LONG_NOTE_CHARS = 50_000;

const HELD_WHY: Partial<Record<SkipRule, string>> = {
  secret: "it holds a key or a password",
  "classification-marker": "it is marked confidential",
  "third-party-voices": "it reads like other people's words",
};

/** A note cut at its headings. A "#" inside a code block is not one. */
function sectionsOf(text: string): string[] {
  const sections: string[][] = [[]];
  let fence = "";
  for (const line of text.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (mark && !fence) fence = mark;
    else if (mark.startsWith(fence)) fence = "";
    if (!fence && !mark && /^#{1,3}\s/.test(line)) sections.push([]);
    sections.at(-1)!.push(line);
  }
  return sections.map((lines) => lines.join("\n"));
}

/**
 * The words of a note that may leave the machine, or the verdict that keeps all
 * of it here.
 *
 * One password in a month of diary held back the month: on the owner's own
 * vault (25 December 2026) four such notes were 64% of the words. So a LONG
 * note loses only the sections that are refused, and says where they were, so
 * Verso can tell somebody that a part was kept back instead of missing it.
 *
 * What is left is judged again as a whole and must pass like any other note. A
 * short note is still held whole, and so is a long one stamped at the top: that
 * stamp speaks for all of it.
 */
export function shareable(file: FileCandidate): { verdict: Verdict; text: string; cut: number } {
  const verdict = classifyFile(file);
  if (verdict.allow || file.text.length < LONG_NOTE_CHARS || !HELD_WHY[verdict.rule]) {
    return { verdict, text: file.text, cut: 0 };
  }
  let cut = 0;
  const kept: string[] = [];
  for (const [n, section] of sectionsOf(file.text).entries()) {
    // Only its words are in question here. The path was judged with the whole note.
    const own = classifyFile({ path: "section.md", text: section });
    if (own.allow || !HELD_WHY[own.rule]) {
      kept.push(section);
      continue;
    }
    if (n <= 1 && own.rule === "classification-marker") return { verdict, text: file.text, cut: 0 };
    cut++;
    kept.push(`[One section of this note was kept on the owner's computer, because ${HELD_WHY[own.rule]}.]\n`);
  }
  const text = kept.join("\n");
  const rest = classifyFile({ ...file, text });
  return rest.allow ? { verdict: rest, text, cut } : { verdict, text: file.text, cut: 0 };
}
