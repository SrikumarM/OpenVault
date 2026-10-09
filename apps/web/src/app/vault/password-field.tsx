"use client";

import {
  DEFAULT_GENERATOR,
  DEFAULT_PASSPHRASE,
  entropyBits,
  generatePassphrase,
  generatePassword,
  passphraseEntropyBits,
  type GeneratorOptions,
  type PassphraseOptions,
} from "@pm/crypto";
import { Dices, Eye, EyeOff, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { StrengthMeter } from "@/components/strength-meter";
import { Button, inputClass } from "@/components/ui";

export interface GeneratorSettings {
  mode: "password" | "passphrase";
  password: GeneratorOptions;
  passphrase: PassphraseOptions;
}
type Settings = GeneratorSettings;
export const GENERATOR_DEFAULTS: Settings = { mode: "password", password: DEFAULT_GENERATOR, passphrase: DEFAULT_PASSPHRASE };
const KEY = "pm.generator";

/** Generator options remembered on this device. */
export function loadGenerator(): Settings {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw) as Partial<Settings>;
      return { mode: s.mode === "passphrase" ? "passphrase" : "password", password: { ...DEFAULT_GENERATOR, ...s.password }, passphrase: { ...DEFAULT_PASSPHRASE, ...s.passphrase } };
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

export function makeSecret(s: Settings): { value: string; bits: number } {
  try {
    return s.mode === "passphrase"
      ? { value: generatePassphrase(s.passphrase), bits: passphraseEntropyBits(s.passphrase) }
      : { value: generatePassword(s.password), bits: entropyBits(s.password) };
  } catch {
    return { value: generatePassword(DEFAULT_GENERATOR), bits: entropyBits(DEFAULT_GENERATOR) };
  }
}

/**
 * A password input with a one-click generator (remembers your options on this device), a passphrase mode, a strength
 * guide and a show/hide toggle. Options never leave the browser.
 */
export function PasswordField({
  label,
  value,
  onChange,
  required,
  hint,
  masked = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  hint?: string;
  /** Hide the characters until the eye is toggled (used for secret template fields). */
  masked?: boolean;
}) {
  const [settings, setSettings] = useState<Settings>(GENERATOR_DEFAULTS);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(!masked);
  const [bits, setBits] = useState<number | undefined>();
  useEffect(() => setSettings(loadGenerator()), []);

  function save(next: Settings) {
    setSettings(next);
    saveGenerator(next);
  }
  function generate(s = settings) {
    const g = makeSecret(s);
    onChange(g.value);
    setBits(g.bits);
    setShown(true);
  }
  const p = settings.password;
  const pp = settings.passphrase;
  const num = (v: string, min: number, max: number, fallback: number) => Math.min(max, Math.max(min, Number.parseInt(v, 10) || fallback));

  return (
    <div>
      <div className="flex items-end gap-2">
        <label className="block flex-1 space-y-1.5">
          <span className="text-sm font-medium text-ink">{label}</span>
          <input
            type={shown ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            required={required}
            className={inputClass + " font-mono"}
            value={value}
            onChange={(e) => {
              setBits(undefined);
              onChange(e.target.value);
            }}
          />
          {(hint || !value) && <span className="block text-xs text-muted">{hint ?? `Generator: ${settings.mode === "passphrase" ? passphraseEntropyBits(pp) : entropyBits(p)} bits`}</span>}
        </label>
        {masked && (
          <button type="button" aria-label={shown ? `Hide ${label}` : `Show ${label}`} onClick={() => setShown(!shown)} className="mb-px grid h-[38px] w-9 shrink-0 place-items-center rounded-lg border border-line bg-panel text-muted hover:bg-brand-soft hover:text-brand">
            {shown ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
          </button>
        )}
        <Button type="button" variant="soft" icon={Dices} onClick={() => generate()}>
          Generate
        </Button>
        <button
          type="button"
          aria-label={`Generator options for ${label}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={`mb-px grid h-[38px] w-9 shrink-0 place-items-center rounded-lg border transition ${open ? "border-brand bg-brand-soft text-brand" : "border-line bg-panel text-muted hover:bg-brand-soft hover:text-brand"}`}
        >
          <SlidersHorizontal className="h-4 w-4" aria-hidden />
        </button>
      </div>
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
                  max={64}
                  value={p.length}
                  onChange={(e) => {
                    const next = { ...settings, password: { ...p, length: num(e.target.value, 8, 64, 20) } };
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
                  ] as const
                ).map(([k, text]) => (
                  <label key={k} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      className="accent-brand"
                      checked={p[k]}
                      onChange={(e) => {
                        const np = { ...p, [k]: e.target.checked };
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
