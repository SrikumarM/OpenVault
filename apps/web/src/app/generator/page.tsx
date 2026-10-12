"use client";

import { clsx } from "clsx";
import { Check, Copy, Dices, KeyRound, RefreshCw, Type } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { StrengthMeter } from "@/components/strength-meter";
import { Button, PageHeader, copySecret } from "@/components/ui";
import { GENERATOR_DEFAULTS, fitLength, loadGenerator, makeSecret, maxLength, saveGenerator, type GeneratorSettings } from "../vault/password-field";
import { useSession } from "@/lib/session";

const CLASSES = [
  ["upper", "Uppercase", "A–Z"],
  ["lower", "Lowercase", "a–z"],
  ["digits", "Digits", "0–9"],
  ["symbols", "Symbols", "!@#$…"],
  ["excludeAmbiguous", "No look-alikes", "skip 0 O 1 l I"],
  ["unique", "No repeats", "each character once"],
] as const;

/** What the page shows: the secret, or why the options cannot make one. */
type Out = { value: string; bits: number; error?: string };
const made = (s: GeneratorSettings): Out => {
  const r = makeSecret(s);
  return r.error !== undefined ? { value: "", bits: 0, error: r.error } : r;
};

/** A password and passphrase generator on its own page. Nothing here is saved or sent anywhere. */
export default function GeneratorPage() {
  const router = useRouter();
  const { status } = useSession();
  const [s, setS] = useState<GeneratorSettings>(GENERATOR_DEFAULTS);
  const [out, setOut] = useState<Out>({ value: "", bits: 0 });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  useEffect(() => {
    const loaded = loadGenerator();
    setS(loaded);
    setOut(made(loaded));
  }, []);

  const change = useCallback((next: GeneratorSettings) => {
    setS(next);
    saveGenerator(next);
    setOut(made(next));
    setCopied(false);
  }, []);

  if (status !== "unlocked") return null;
  const p = s.password;
  const pp = s.passphrase;

  return (
    <AppShell>
      <PageHeader title="Password generator" subtitle="Made in your browser with a secure random source. Your choices are remembered on this device only." />

      <section className="overflow-hidden surface">
        <div className="space-y-3 border-b border-line bg-brand-soft p-5">
          <div className="flex items-center gap-2 rounded-xl border border-line bg-panel p-2 pl-4 shadow-sm">
            <output aria-label="Generated secret" aria-live="polite" className="min-w-0 flex-1 break-all py-2 font-mono text-lg tracking-wide">
              {out.error ? <span className="text-sm text-danger">{out.error}</span> : out.value}
            </output>
            <button
              type="button"
              aria-label="Copy the generated secret"
              title="Copy"
              onClick={async () => {
                await copySecret(out.value);
                setCopied(true);
              }}
              className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand"
            >
              {copied ? <Check className="h-5 w-5 text-ok" aria-hidden /> : <Copy className="h-5 w-5" aria-hidden />}
            </button>
            <Button icon={RefreshCw} onClick={() => change(s)}>
              Generate
            </Button>
          </div>
          <StrengthMeter password={out.value} bits={out.bits} />
          {copied && <p className="text-xs text-ok">Copied. The clipboard is cleared in 30 seconds.</p>}
        </div>

        <div className="grid gap-6 p-5 lg:grid-cols-[14rem_1fr]">
          <fieldset>
            <legend className="mb-2 text-[11px] font-semibold text-muted">Kind</legend>
            <div className="grid gap-2">
              {(
                [
                  ["password", "Password", "Random characters. Best for logins.", KeyRound],
                  ["passphrase", "Passphrase", "Random words. Easier to type and remember.", Type],
                ] as const
              ).map(([m, title, text, Icon]) => (
                <label key={m} className={clsx("flex cursor-pointer gap-3 rounded-xl border p-3 transition", s.mode === m ? "border-brand bg-brand-soft ring-4 ring-brand/10" : "border-line hover:border-brand/40")}>
                  <input type="radio" name="mode" className="sr-only" checked={s.mode === m} onChange={() => change({ ...s, mode: m })} />
                  <Icon className="mt-0.5 h-4 w-4 shrink-0 text-brand" aria-hidden />
                  <span>
                    <span className="block text-sm font-semibold">{title}</span>
                    <span className="block text-xs text-muted">{text}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {s.mode === "password" ? (
            <div className="space-y-5">
              <label className="block">
                <span className="mb-2 flex items-center justify-between text-sm font-medium">
                  Length <span className="rounded-md bg-raised px-2 py-0.5 font-mono text-xs">{p.length}</span>
                </span>
                <input type="range" min={8} max={maxLength(p)} value={p.length} aria-label="Length" onChange={(e) => change({ ...s, password: { ...p, length: Number(e.target.value) } })} className="w-full accent-brand" />
              </label>
              <div className="grid gap-2 sm:grid-cols-2">
                {CLASSES.map(([k, title, sample]) => (
                  <label key={k} className={clsx("flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition", p[k] ? "border-brand/40 bg-brand-soft/60" : "border-line hover:border-brand/40")}>
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-brand"
                      checked={p[k]}
                      onChange={(e) => {
                        // fewer characters to choose from can shorten the longest possible password
                        const np = fitLength({ ...p, [k]: e.target.checked });
                        if (!np.lower && !np.upper && !np.digits && !np.symbols) return; // keep at least one class
                        change({ ...s, password: np });
                      }}
                    />
                    <span className="flex-1 text-sm font-medium">{title}</span>
                    <span className="font-mono text-xs text-muted">{sample}</span>
                  </label>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <label className="block">
                <span className="mb-2 flex items-center justify-between text-sm font-medium">
                  Words <span className="rounded-md bg-raised px-2 py-0.5 font-mono text-xs">{pp.words}</span>
                </span>
                <input type="range" min={3} max={10} value={pp.words} aria-label="Words" onChange={(e) => change({ ...s, passphrase: { ...pp, words: Number(e.target.value) } })} className="w-full accent-brand" />
              </label>
              <div className="grid gap-2 sm:grid-cols-3">
                <label className="flex items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-sm font-medium">
                  Separator
                  <select aria-label="Word separator" value={pp.separator} onChange={(e) => change({ ...s, passphrase: { ...pp, separator: e.target.value } })} className="ml-auto rounded-md border border-line bg-panel px-2 py-1 text-sm">
                    <option value="-">hyphen -</option>
                    <option value=" ">space</option>
                    <option value=".">dot .</option>
                    <option value="_">underscore _</option>
                    <option value="">none</option>
                  </select>
                </label>
                {(
                  [
                    ["capitalize", "Capitalize"],
                    ["includeNumber", "Add a number"],
                  ] as const
                ).map(([k, title]) => (
                  <label key={k} className={clsx("flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-sm font-medium transition", pp[k] ? "border-brand/40 bg-brand-soft/60" : "border-line")}>
                    <input type="checkbox" className="h-4 w-4 accent-brand" checked={pp[k]} onChange={(e) => change({ ...s, passphrase: { ...pp, [k]: e.target.checked } })} />
                    {title}
                  </label>
                ))}
              </div>
              <p className="flex items-center gap-1.5 text-xs text-muted">
                <Dices className="h-3.5 w-3.5" aria-hidden /> Words come from the EFF short word list (1,296 words).
              </p>
            </div>
          )}
        </div>
      </section>
    </AppShell>
  );
}
