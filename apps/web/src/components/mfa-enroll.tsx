"use client";

import { clsx } from "clsx";
import { Check, Copy, Download, KeyRound, ScanLine, Smartphone } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { encode } from "uqr";
import { ApiError } from "@/lib/api";
import { Button, ErrorText } from "./ui";
import { currentBranding } from "@/lib/branding";

/** What the server hands over when two-step verification has to be set up at sign-in. */
export interface EnrollDetails {
  ticket: string;
  secret: string;
  otpauthUri: string;
}

/** The QR code of the otpauth:// link, drawn as one SVG path (dark modules on white, with the quiet zone). */
function QrCode({ text }: { text: string }) {
  const qr = useMemo(() => encode(text, { ecc: "M", border: 2 }), [text]);
  const path = useMemo(() => {
    let d = "";
    qr.data.forEach((row, y) => row.forEach((on, x) => on && (d += `M${x} ${y}h1v1h-1z`)));
    return d;
  }, [qr]);
  return (
    <svg viewBox={`0 0 ${qr.size} ${qr.size}`} className="h-44 w-44" shapeRendering="crispEdges" role="img" aria-label="QR code to scan with your authenticator app">
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={path} fill="#0b1117" />
    </svg>
  );
}

const STEPS: [typeof Smartphone, string, string][] = [
  [Smartphone, "Install an authenticator app", "Google Authenticator, Microsoft Authenticator or any app that shows 6-digit codes."],
  [ScanLine, "Scan the QR code", "In the app, add an account and scan this code."],
  [KeyRound, "Enter the 6-digit code", "Type the code the app shows now."],
];

/**
 * Setting up two-step verification on the spot: the steps, the QR code (and the key to type in when scanning is not
 * possible), the first code, then the backup codes, which are shown once. The sequence is real, so the steps are
 * numbered.
 */
export function MfaEnroll({
  email,
  details,
  onVerify,
  onDone,
  restart,
  intro,
}: {
  email: string;
  details: Pick<EnrollDetails, "secret" | "otpauthUri">;
  onVerify: (code: string) => Promise<string[]>;
  onDone: () => void;
  restart?: () => void;
  /** In place of the sign-in wording, when set up from inside the app. */
  intro?: string;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [copied, setCopied] = useState<"key" | "codes" | null>(null);
  const [backup, setBackup] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const grouped = details.secret.replace(/(.{4})/g, "$1 ").trim();

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setBackup(await onVerify(code));
    } catch (err) {
      if (err instanceof ApiError && err.code === "ENROLLMENT_EXPIRED") setExpired(true);
      setError(err instanceof ApiError ? err.message : "That did not work. Try again.");
      setCode("");
    } finally {
      setBusy(false);
    }
  }
  const copy = async (what: "key" | "codes", text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(what);
    setTimeout(() => setCopied(null), 2000);
  };

  if (backup) {
    const text = `${currentBranding().appName} backup codes for ${email}\nEach code works once, instead of a code from the app.\n\n${backup.join("\n")}\n`;
    return (
      <div className="space-y-5">
        <div>
          <p className="flex items-center gap-2 text-sm font-semibold text-ok">
            <Check className="h-4 w-4" aria-hidden /> Two-step verification is on
          </p>
          <h2 className="mt-2 text-xl font-extrabold">Save your backup codes</h2>
          <p className="mt-1 text-sm text-muted">If you lose your phone, each of these signs you in once instead of a code from the app. They are shown only now.</p>
        </div>
        <ul aria-label="Backup codes" className="grid grid-cols-2 gap-2 rounded-2xl bg-raised p-4 font-mono text-[15px] font-semibold tracking-wide">
          {backup.map((c) => (
            <li key={c} className="rounded-lg bg-panel px-3 py-2 text-center ring-1 ring-line/70">
              {c}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" icon={copied === "codes" ? Check : Copy} onClick={() => void copy("codes", backup.join("\n"))}>
            {copied === "codes" ? "Copied" : "Copy codes"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            icon={Download}
            onClick={() => {
              const a = document.createElement("a");
              a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
              a.download = "open-vault-backup-codes.txt";
              a.click();
              URL.revokeObjectURL(a.href);
            }}
          >
            Download
          </Button>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4 accent-brand" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have saved my backup codes
        </label>
        <Button className="w-full" disabled={!saved} onClick={onDone}>
          Continue
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={verify} className="space-y-5">
      <div>
        <h2 className="text-xl font-extrabold">Set up two-step verification</h2>
        <p className="mt-1 text-sm text-muted">
          {intro ?? "Your organization asks for a code from your phone each time you sign in, on top of your password."} Signed in as{" "}
          <strong className="font-semibold text-ink">{email}</strong>.
        </p>
      </div>
      <ol className="space-y-4">
        {STEPS.map(([Icon, title, text], i) => (
          <li key={title} className="flex gap-3">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-brand-soft text-sm font-bold text-brand" aria-hidden>
              {i + 1}
            </span>
            <div className="min-w-0 flex-1 pt-1">
              <p className="flex items-center gap-1.5 text-sm font-semibold">
                <Icon className="h-4 w-4 text-muted" aria-hidden /> {title}
              </p>
              <p className="text-[13px] text-muted">{text}</p>
              {i === 1 && (
                <div className="mt-3 flex flex-col items-start gap-3 sm:flex-row sm:items-center">
                  <div className="rounded-2xl bg-white p-2 shadow-card ring-1 ring-line/70">
                    <QrCode text={details.otpauthUri} />
                  </div>
                  <div className="min-w-0 space-y-2 text-[13px]">
                    <a href={details.otpauthUri} className="font-semibold text-brand hover:underline sm:hidden">
                      Open in the authenticator app on this phone
                    </a>
                    <button type="button" onClick={() => setShowKey(!showKey)} className="block font-semibold text-brand hover:underline" aria-expanded={showKey}>
                      {showKey ? "Hide the key" : "Can't scan it? Enter a key instead"}
                    </button>
                    {showKey && (
                      <div className="space-y-1.5">
                        <code aria-label="Setup key" className="block break-all rounded-lg bg-raised px-3 py-2 font-mono text-[13px] font-semibold tracking-wider ring-1 ring-line">
                          {grouped}
                        </code>
                        <button type="button" onClick={() => void copy("key", details.secret)} className="inline-flex items-center gap-1 text-xs font-semibold text-muted hover:text-ink">
                          {copied === "key" ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />} {copied === "key" ? "Copied" : "Copy key"}
                        </button>
                        <p className="text-xs text-muted">Type: time based, 6 digits, every 30 seconds.</p>
                      </div>
                    )}
                  </div>
                </div>
              )}
              {i === 2 && (
                <input
                  name="code"
                  aria-label="6-digit code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  autoFocus
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="000000"
                  className={clsx(
                    "mt-3 h-14 w-full max-w-[15rem] rounded-xl border border-transparent bg-raised text-center font-mono text-2xl font-bold tracking-[0.5em] text-ink placeholder:text-muted/40",
                    "focus:border-brand/50 focus:bg-panel focus:outline-none focus:ring-4 focus:ring-brand/15",
                  )}
                />
              )}
            </div>
          </li>
        ))}
      </ol>
      <ErrorText error={error} />
      {expired && restart ? (
        <Button type="button" className="w-full" onClick={restart}>
          Sign in again
        </Button>
      ) : (
        <Button type="submit" className="w-full" disabled={busy || code.length !== 6} loading={busy}>
          Verify and continue
        </Button>
      )}
    </form>
  );
}

/** Where someone is in a sign-up that has several steps (a real sequence, so the steps are numbered). */
export function FlowSteps({ steps, current }: { steps: string[]; current: number }) {
  return (
    <ol aria-label="Progress" className="mb-5 flex items-center gap-2">
      {steps.map((s, i) => (
        <li key={s} aria-current={i === current ? "step" : undefined} className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={clsx(
              "grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-bold",
              i < current ? "bg-brand text-on-brand" : i === current ? "bg-brand-soft text-brand ring-2 ring-brand/40" : "bg-raised text-muted ring-1 ring-line",
            )}
          >
            {i < current ? <Check className="h-3.5 w-3.5" aria-hidden /> : i + 1}
          </span>
          <span className={clsx("truncate text-xs font-semibold", i === current ? "text-ink" : "text-muted")}>{s}</span>
          {i < steps.length - 1 && <span aria-hidden className={clsx("h-px flex-1", i < current ? "bg-brand" : "bg-line")} />}
        </li>
      ))}
    </ol>
  );
}
