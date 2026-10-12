"use client";

import {
  DEFAULT_GENERATOR,
  DEFAULT_PASSPHRASE,
  entropyBits,
  generatePassphrase,
  generatePassword,
  passphraseEntropyBits,
  poolSize,
  type GeneratorOptions,
  type PassphraseOptions,
} from "@pm/crypto";
import { Dices, Eye, EyeOff, SlidersHorizontal } from "lucide-react";
import { clsx } from "clsx";
import { useEffect, useId, useState } from "react";
import { StrengthMeter } from "@/components/strength-meter";
import { Button, FieldRow, IconButton, hintId, inputClass } from "@/components/ui";

export interface GeneratorSettings {
  mode: "password" | "passphrase";
  password: GeneratorOptions;
  passphrase: PassphraseOptions;
}
type Settings = GeneratorSettings;
export const GENERATOR_DEFAULTS: Settings = { mode: "password", password: DEFAULT_GENERATOR, passphrase: DEFAULT_PASSPHRASE };
const KEY = "pm.generator";

/** The longest password the options allow: 64, or fewer when no character may repeat. */
export const maxLength = (o: GeneratorOptions): number => (o.unique ? Math.min(64, poolSize(o)) : 64);
/** Keeps the length possible after an option changed (fewer characters to choose from without repeats). */
export const fitLength = (o: GeneratorOptions): GeneratorOptions => ({ ...o, length: Math.min(o.length, maxLength(o)) });

/** Generator options remembered on this device. */
export function loadGenerator(): Settings {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw) as Partial<Settings>;
      return { mode: s.mode === "passphrase" ? "passphrase" : "password", password: fitLength({ ...DEFAULT_GENERATOR, ...s.password }), passphrase: { ...DEFAULT_PASSPHRASE, ...s.passphrase } };
    }
  } catch {
    /* storage unavailable: defaults are fine */
  }
  return GENERATOR_DEFAULTS;
}

export function saveGenerator(s: Settings): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

/** A new secret from the options, or why the options cannot make one (never a silent fallback to other options). */
export function makeSecret(s: Settings): { value: string; bits: number; error?: undefined } | { value?: undefined; bits?: undefined; error: string } {
  try {
    return s.mode === "passphrase"
      ? { value: generatePassphrase(s.passphrase), bits: passphraseEntropyBits(s.passphrase) }
      : { value: generatePassword(s.password), bits: entropyBits(s.password) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "These options cannot make a password." };
  }
}

/**
 * A password input with a one-click generator (remembers your options on this device), a passphrase mode, a strength
 * guide and a show/hide toggle. Options never leave the browser. Without `generate` it is only a masked field with its
 * eye (a hidden template field that is not a password).
 */
export function PasswordField({
  label,
  value,
  onChange,
  required,
  hint,
  masked = false,
  generate: canGenerate = true,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  hint?: string;
  /** Hide the characters until the eye is toggled (used for secret template fields). */
  masked?: boolean;
  /** Offer the generator (on by default). */
  generate?: boolean;
}) {
  const id = useId();
  const [settings, setSettings] = useState<Settings>(GENERATOR_DEFAULTS);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(!masked);
  const [bits, setBits] = useState<number | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => setSettings(loadGenerator()), []);

  function save(next: Settings) {
    setSettings(next);
    saveGenerator(next);
  }
  function generate(s = settings) {
    const g = makeSecret(s);
    if (g.error !== undefined) return setProblem(g.error);
    setProblem(null);
    onChange(g.value);
    setBits(g.bits);
    setShown(true);
  }
  const p = settings.password;
  const pp = settings.passphrase;
  const num = (v: string, min: number, max: number, fallback: number) => Math.min(max, Math.max(min, Number.parseInt(v, 10) || fallback));

  const shownHint = hint ?? (canGenerate && !value ? `Generator: ${settings.mode === "passphrase" ? passphraseEntropyBits(pp) : entropyBits(p)} bits` : undefined);

  return (
    <div>
      {/* label on top, then the input and its buttons on one centred row, then the hint: nothing below the input can push
          the buttons out of line with it */}
      <FieldRow id={id} label={label} hint={shownHint}>
        <div className="relative min-w-0 flex-1">
          <input
            id={id}
            type={shown ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            required={required}
            aria-describedby={shownHint ? hintId(id) : undefined}
            className={clsx(inputClass, "font-mono", masked && "pr-11")}
            value={value}
            onChange={(e) => {
              setBits(undefined);
              onChange(e.target.value);
            }}
          />
          {masked && (
            <button
              type="button"
              aria-label={shown ? `Hide ${label}` : `Show ${label}`}
              onClick={() => setShown(!shown)}
              className="absolute right-1.5 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-lg text-muted transition hover:bg-line/60 hover:text-ink"
            >
              {shown ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
            </button>
          )}
        </div>
        {canGenerate && (
          <>
            <Button type="button" variant="soft" icon={Dices} onClick={() => generate()}>
              Generate
            </Button>
            <IconButton label={`Generator options for ${label}`} icon={SlidersHorizontal} active={open} aria-expanded={open} onClick={() => setOpen(!open)} />
          </>
        )}
      </FieldRow>
      {problem && (
        <p role="alert" className="mt-1.5 text-xs text-danger">
          {problem}
        </p>
      )}
      <StrengthMeter password={value} bits={bits} />

      {open && (
        <div className="mt-3 space-y-3 rounded-xl border border-line bg-raised p-3 text-sm animate-pop-in">
          <div role="tablist" aria-label="Generator type" className="inline-flex rounded-lg border border-line bg-panel p-0.5">
            {(["password", "passphrase"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={settings.mode === m}
                onClick={() => {
                  const next = { ...settings, mode: m };
                  save(next);
                  generate(next);
                }}
                className={`rounded-md px-3 py-1 text-xs font-medium capitalize transition ${settings.mode === m ? "bg-brand text-on-brand" : "text-muted hover:text-brand"}`}
              >
                {m}
              </button>
            ))}
          </div>

          {settings.mode === "password" ? (
            <div className="space-y-3">
              <label className="flex items-center gap-3">
                <span className="w-16 shrink-0 text-muted">Length</span>
                <input
                  type="range"
                  aria-label="Generated length"
                  min={8}
                  max={maxLength(p)}
                  value={p.length}
                  onChange={(e) => {
                    const next = { ...settings, password: { ...p, length: num(e.target.value, 8, maxLength(p), 20) } };
                    save(next);
                    generate(next);
                  }}
                  className="flex-1 accent-brand"
                />
                <span className="w-8 text-right font-mono">{p.length}</span>
              </label>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {(
                  [
                    ["lower", "a-z"],
                    ["upper", "A-Z"],
                    ["digits", "0-9"],
                    ["symbols", "!@#"],
                    ["excludeAmbiguous", "No look-alikes"],
                    ["unique", "No repeated characters"],
                  ] as const
                ).map(([k, text]) => (
                  <label key={k} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      className="accent-brand"
                      checked={p[k]}
                      onChange={(e) => {
                        // fewer characters to choose from can shorten the longest possible password
                        const np = fitLength({ ...p, [k]: e.target.checked });
                        // keep at least one character class selected
                        if (!np.lower && !np.upper && !np.digits && !np.symbols) return;
                        const next = { ...settings, password: np };
                        save(next);
                        generate(next);
                      }}
                    />
                    {text}
                  </label>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <label className="flex items-center gap-3">
                <span className="w-16 shrink-0 text-muted">Words</span>
                <input
                  type="range"
                  aria-label="Number of words"
                  min={3}
                  max={10}
                  value={pp.words}
                  onChange={(e) => {
                    const next = { ...settings, passphrase: { ...pp, words: num(e.target.value, 3, 10, 5) } };
                    save(next);
                    generate(next);
                  }}
                  className="flex-1 accent-brand"
                />
                <span className="w-8 text-right font-mono">{pp.words}</span>
              </label>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <label className="flex items-center gap-1.5">
                  Separator
                  <select
                    aria-label="Word separator"
                    value={pp.separator}
                    onChange={(e) => {
                      const next = { ...settings, passphrase: { ...pp, separator: e.target.value } };
                      save(next);
                      generate(next);
                    }}
                    className="rounded-md border border-line bg-panel px-2 py-1"
                  >
                    <option value="-">hyphen -</option>
                    <option value=" ">space</option>
                    <option value=".">dot .</option>
                    <option value="_">underscore _</option>
                    <option value="">none</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    className="accent-brand"
                    checked={pp.capitalize}
                    onChange={(e) => {
                      const next = { ...settings, passphrase: { ...pp, capitalize: e.target.checked } };
                      save(next);
                      generate(next);
                    }}
                  />
                  Capitalize
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    className="accent-brand"
                    checked={pp.includeNumber}
                    onChange={(e) => {
                      const next = { ...settings, passphrase: { ...pp, includeNumber: e.target.checked } };
                      save(next);
                      generate(next);
                    }}
                  />
                  Add a number
                </label>
              </div>
            </div>
          )}
          <p className="text-xs text-muted">Changing an option makes a new one right away. Your choices are remembered on this device only.</p>
        </div>
      )}
    </div>
  );
}
