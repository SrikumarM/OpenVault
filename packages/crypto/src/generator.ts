import { EFF_SHORT_WORDLIST } from "./wordlist";

export interface GeneratorOptions {
  length: number;
  lower: boolean;
  upper: boolean;
  digits: boolean;
  symbols: boolean;
  /** Drop look-alike characters such as 0/O and 1/l/I. */
  excludeAmbiguous: boolean;
  /** No character appears twice. Limits the length to the number of characters available. */
  unique: boolean;
}

export const DEFAULT_GENERATOR: GeneratorOptions = {
  length: 20,
  lower: true,
  upper: true,
  digits: true,
  symbols: true,
  excludeAmbiguous: false,
  unique: false,
};

const SETS = {
  lower: "abcdefghijklmnopqrstuvwxyz",
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  digits: "0123456789",
  symbols: "!@#$%^&*()-_=+[]{};:,.?",
} as const;
const AMBIGUOUS = new Set("0O1lI|`'\"");

/** Uniform integer in [0, max) using rejection sampling, so there is no modulo bias. */
export function randomInt(max: number): number {
  if (!Number.isInteger(max) || max <= 0 || max > 2 ** 32) throw new Error("invalid range");
  const limit = Math.floor(2 ** 32 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return buf[0]! % max;
  }
}

function activeSets(o: GeneratorOptions): string[] {
  const chosen = (["lower", "upper", "digits", "symbols"] as const).filter((k) => o[k]).map((k) => SETS[k]);
  return chosen
    .map((s) => (o.excludeAmbiguous ? [...s].filter((c) => !AMBIGUOUS.has(c)).join("") : s))
    .filter((s) => s.length > 0);
}

/** How many different characters the options allow (with `unique`, also the longest possible password). */
export function poolSize(options: Partial<GeneratorOptions> = {}): number {
  return activeSets({ ...DEFAULT_GENERATOR, ...options }).join("").length;
}

/** Random password with at least one character from every selected class; with `unique`, no character twice. */
export function generatePassword(options: Partial<GeneratorOptions> = {}): string {
  const o = { ...DEFAULT_GENERATOR, ...options };
  const sets = activeSets(o);
  if (sets.length === 0) throw new Error("select at least one character set");
  if (!Number.isInteger(o.length) || o.length < sets.length || o.length > 256) throw new Error("invalid length");

  const all = sets.join("");
  if (o.unique && o.length > all.length) throw new Error(`At most ${all.length} characters without repeats with these options`);
  const chars: string[] = sets.map((s) => s[randomInt(s.length)]!);
  if (o.unique) {
    // The sets do not overlap, so the per-class picks are already distinct; draw the rest without replacement.
    const left = [...all].filter((c) => !chars.includes(c));
    while (chars.length < o.length) chars.push(left.splice(randomInt(left.length), 1)[0]!);
  } else {
    while (chars.length < o.length) chars.push(all[randomInt(all.length)]!);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

/**
 * Entropy of a password drawn by generatePassword, ignoring the (tiny) class-guarantee correction. Without repeats each
 * character has one choice fewer than the one before: the sum of log2(pool - i).
 */
export function entropyBits(options: Partial<GeneratorOptions> = {}): number {
  const o = { ...DEFAULT_GENERATOR, ...options };
  const size = activeSets(o).join("").length;
  if (size === 0) return 0;
  if (!o.unique) return Math.round(o.length * Math.log2(size) * 10) / 10;
  let bits = 0;
  for (let i = 0; i < Math.min(o.length, size); i++) bits += Math.log2(size - i);
  return Math.round(bits * 10) / 10;
}

// ---- passphrases ----

export interface PassphraseOptions {
  /** Number of words, 3 to 12. */
  words: number;
  separator: string;
  capitalize: boolean;
  /** Append one random digit to one random word. */
  includeNumber: boolean;
}

export const DEFAULT_PASSPHRASE: PassphraseOptions = { words: 5, separator: "-", capitalize: false, includeNumber: false };

function passphraseOptions(options: Partial<PassphraseOptions>): PassphraseOptions {
  const o = { ...DEFAULT_PASSPHRASE, ...options };
  if (!Number.isInteger(o.words) || o.words < 3 || o.words > 12) throw new Error("invalid word count");
  if (o.separator.length > 3) throw new Error("separator too long");
  return o;
}

/** Words drawn uniformly (rejection sampling) from the EFF short list, 10.3 bits each. */
export function generatePassphrase(options: Partial<PassphraseOptions> = {}): string {
  const o = passphraseOptions(options);
  const words = Array.from({ length: o.words }, () => EFF_SHORT_WORDLIST[randomInt(EFF_SHORT_WORDLIST.length)]!);
  if (o.capitalize) for (let i = 0; i < words.length; i++) words[i] = words[i]!.charAt(0).toUpperCase() + words[i]!.slice(1);
  if (o.includeNumber) {
    const at = randomInt(words.length);
    words[at] = words[at]! + String(randomInt(10));
  }
  return words.join(o.separator);
}

/** Capitalising and the separator are known to an attacker, so only the draws count. */
export function passphraseEntropyBits(options: Partial<PassphraseOptions> = {}): number {
  const o = passphraseOptions(options);
  const bits = o.words * Math.log2(EFF_SHORT_WORDLIST.length) + (o.includeNumber ? Math.log2(o.words * 10) : 0);
  return Math.round(bits * 10) / 10;
}

// ---- strength of a password someone typed ----

export type Strength = "very weak" | "weak" | "fair" | "strong" | "excellent";

/**
 * A rough upper bound for a typed password: the size of the character pool it draws on, times its length, with repeated
 * characters counting for little. It cannot see dictionary words, so treat it as a guide, never as a guarantee.
 */
export function estimateEntropyBits(password: string): number {
  if (!password) return 0;
  const has = (re: RegExp) => re.test(password);
  const pool = (has(/[a-z]/) ? 26 : 0) + (has(/[A-Z]/) ? 26 : 0) + (has(/[0-9]/) ? 10 : 0) + (has(/[ -/:-@[-`{-~]/) ? 33 : 0) + (has(/[^\x00-\x7f]/) ? 100 : 0);
  const chars = [...password];
  const unique = new Set(chars).size;
  const effective = unique + (chars.length - unique) * 0.25;
  return Math.round(effective * Math.log2(Math.max(pool, 2)) * 10) / 10;
}

export function strengthOf(bits: number): Strength {
  if (bits < 28) return "very weak";
  if (bits < 45) return "weak";
  if (bits < 64) return "fair";
  if (bits < 90) return "strong";
  return "excellent";
}
