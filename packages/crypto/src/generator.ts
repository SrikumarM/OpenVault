export interface GeneratorOptions {
  length: number;
  lower: boolean;
  upper: boolean;
  digits: boolean;
  symbols: boolean;
  /** Drop look-alike characters such as 0/O and 1/l/I. */
  excludeAmbiguous: boolean;
}

export const DEFAULT_GENERATOR: GeneratorOptions = {
  length: 20,
  lower: true,
  upper: true,
  digits: true,
  symbols: true,
  excludeAmbiguous: false,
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

/** Random password with at least one character from every selected class. */
export function generatePassword(options: Partial<GeneratorOptions> = {}): string {
  const o = { ...DEFAULT_GENERATOR, ...options };
  const sets = activeSets(o);
  if (sets.length === 0) throw new Error("select at least one character set");
  if (!Number.isInteger(o.length) || o.length < sets.length || o.length > 256) throw new Error("invalid length");

  const all = sets.join("");
  const chars: string[] = sets.map((s) => s[randomInt(s.length)]!);
  while (chars.length < o.length) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

/** Entropy of a password drawn by generatePassword, ignoring the (tiny) class-guarantee correction. */
export function entropyBits(options: Partial<GeneratorOptions> = {}): number {
  const o = { ...DEFAULT_GENERATOR, ...options };
  const size = activeSets(o).join("").length;
  return size === 0 ? 0 : Math.round(o.length * Math.log2(size) * 10) / 10;
}
