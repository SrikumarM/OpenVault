"use client";

import { FONTS, parseIpRange, parseOrigin, type SettingDef } from "@pm/validation";
import { clsx } from "clsx";
import { Check, Globe2, ImagePlus, Plus, RotateCcw, Shapes, Undo2, X } from "lucide-react";
import { useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { BrandMark } from "@/components/auth-layout";
import { IconPickerDialog } from "@/components/icon-picker";
import { Badge, Button, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { BRANDING_CHANGED } from "@/lib/branding";
import { parseIconRef, useOrgIcons } from "@/lib/icons";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { b64u, toIconPng } from "./icons";
import { ScopeBadge } from "./scope";

export interface SettingState {
  key: string;
  value: unknown;
  fallback: unknown;
  changed: boolean;
  canEdit: boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "That did not work");

/** How a value reads in a sentence ("30 seconds", "Never clear", "Comfortable", "2 entries"). */
export function describeValue(def: SettingDef, v: unknown): string {
  const input = def.input;
  if (input.kind === "select") return input.options.find(([k]) => k === v)?.[1] ?? String(v);
  if (input.kind === "number") return v === 0 && input.zeroLabel ? input.zeroLabel : `${String(v)} ${input.unit}`;
  if (input.kind === "list") return Array.isArray(v) && v.length ? v.join(", ") : "None";
  if (input.kind === "logo") return v ? (v === "upload" ? "Uploaded picture" : String(v).startsWith("org:") ? "An icon from the library" : "A built-in icon") : "The default mark";
  if (input.kind === "font") return FONTS.find(([k]) => k === v)?.[1] ?? String(v);
  return String(v);
}

/**
 * One setting: what it does on the left; its value on the right. Save, Undo and Reset appear only when there is
 * something to do. Changes are recorded in the audit log (settings.update); the password is asked when it is due.
 */
export function SettingRow({ def, state, onSaved, yourIp }: { def: SettingDef; state: SettingState; onSaved: (next: SettingState) => void; yourIp?: string | null }) {
  const { run } = useStepUp();
  const [draft, setDraft] = useState<unknown>(state.value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const dirty = !same(draft, state.value);
  const id = `setting-${def.key.replace(/\W/g, "-")}`;

  async function save(value: unknown = draft) {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const r = await run(() => api<{ value: unknown }>("PUT", `/settings/${def.key}`, { value }));
      if (r === CANCELLED) return;
      done({ ...state, value: r.value, changed: true });
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }
  async function reset() {
    setBusy(true);
    setError(null);
    try {
      const r = await run(() => api<{ value: unknown }>("DELETE", `/settings/${def.key}`));
      if (r === CANCELLED) return;
      done({ ...state, value: r.value, changed: false });
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }
  function done(next: SettingState) {
    setDraft(next.value);
    setSaved(true);
    onSaved(next);
    window.dispatchEvent(new Event(BRANDING_CHANGED));
  }

  const editor = (() => {
    const input = def.input;
    const disabled = !state.canEdit || busy;
    switch (input.kind) {
      case "select":
        return (
          <select id={id} value={String(draft)} disabled={disabled} onChange={(e) => setDraft(e.target.value)} className={inputClass}>
            {input.options.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        );
      case "number":
        return (
          <div className="flex items-center gap-2">
            <input
              id={id}
              type="number"
              inputMode="numeric"
              min={input.min}
              max={input.max}
              value={String(draft)}
              disabled={disabled}
              onChange={(e) => setDraft(e.target.value === "" ? "" : Number(e.target.value))}
              className={inputClass + " !w-32"}
            />
            <span className="text-sm text-muted">{draft === 0 && input.zeroLabel ? input.zeroLabel : input.unit}</span>
          </div>
        );
      case "text":
        return <input id={id} value={String(draft)} maxLength={input.maxLength} placeholder={input.placeholder} disabled={disabled} onChange={(e) => setDraft(e.target.value)} className={inputClass} />;
      case "list":
        return <ListEditor id={id} def={def} value={(draft as string[]) ?? []} onChange={setDraft} disabled={disabled} yourIp={yourIp} />;
      case "logo":
        return (
          <LogoEditor
            id={id}
            value={(draft as string | null) ?? null}
            canEdit={state.canEdit}
            busy={busy}
            onPick={(v) => void save(v)}
            onUploaded={() => done({ ...state, value: "upload", changed: true })}
            onReset={state.changed ? () => void reset() : undefined}
          />
        );
      case "timezone":
        return <TimeZoneSelect id={id} value={String(draft)} disabled={disabled} onChange={setDraft} />;
      case "font":
        return <FontPicker id={id} value={String(draft)} disabled={disabled} onChange={setDraft} />;
    }
  })();

  const wide = def.input.kind === "list" || def.input.kind === "logo" || def.input.kind === "font";
  return (
    <div className="px-5 py-5 sm:px-6" data-setting={def.key}>
      <div className={clsx("grid gap-3", !wide && "md:grid-cols-[1fr_minmax(16rem,22rem)]")}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={id} className="font-semibold">
              {def.label}
            </label>
            <ScopeBadge scope="org" />
            {state.changed && <Badge tone="brand">Changed</Badge>}
            {dirty && <Badge tone="warn">Not saved</Badge>}
          </div>
          <p className="mt-0.5 max-w-[65ch] text-[13px] leading-relaxed text-muted">{def.help}</p>
          <p className="mt-1.5 text-xs text-muted">
            <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11.5px] ring-1 ring-inset ring-line">{def.key}</code>{" "}
            {state.changed ? `changed from the default (${describeValue(def, state.fallback)})` : "using the default"}
          </p>
        </div>
        <div className="min-w-0 space-y-2">
          {editor}
          {error && (
            <p role="alert" className="text-xs font-medium text-danger">
              {error}
            </p>
          )}
          {saved && !dirty && !error && (
            <p role="status" className="text-xs font-medium text-ok">
              Saved.
            </p>
          )}
          {state.canEdit && def.input.kind !== "logo" && (dirty || state.changed) && (
            <div className="flex flex-wrap gap-2">
              {dirty && (
                <Button size="sm" onClick={() => void save()} loading={busy}>
                  Save
                </Button>
              )}
              {dirty && (
                <Button size="sm" variant="ghost" icon={Undo2} onClick={() => setDraft(state.value)} disabled={busy}>
                  Undo
                </Button>
              )}
              {state.changed && !dirty && (
                <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => void reset()} disabled={busy}>
                  Reset to default
                </Button>
              )}
            </div>
          )}
          {!state.canEdit && <p className="text-xs text-muted">You can see this setting but not change it.</p>}
        </div>
      </div>
    </div>
  );
}

/** A list of origins or addresses, one per chip; each entry is checked as it is added. */
function ListEditor({ id, def, value, onChange, disabled, yourIp }: { id: string; def: SettingDef; value: string[]; onChange: (v: string[]) => void; disabled: boolean; yourIp?: string | null }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const input = def.input as { kind: "list"; placeholder: string; max: number };
  const origins = def.key === "security.cors_origins";
  function add() {
    const raw = text.trim();
    if (!raw) return;
    const entry = origins ? parseOrigin(raw) : parseIpRange(raw) ? raw : null;
    if (!entry) return setProblem(origins ? "Write an origin like https://tools.example.com (no path)." : "Write an address like 203.0.113.7 or a network like 10.0.0.0/8.");
    if (value.includes(entry)) return setProblem("Already in the list.");
    if (value.length >= input.max) return setProblem(`At most ${input.max} entries.`);
    onChange([...value, entry]);
    setText("");
    setProblem(null);
  }
  return (
    <div className="space-y-2">
      {value.length > 0 ? (
        <ul aria-label={def.label} className="flex flex-wrap gap-1.5">
          {value.map((v) => (
            <li key={v} className="inline-flex items-center gap-1 rounded-lg bg-raised py-1 pl-2.5 pr-1 font-mono text-[12.5px] ring-1 ring-line">
              {v}
              <button type="button" aria-label={`Remove ${v}`} disabled={disabled} onClick={() => onChange(value.filter((x) => x !== v))} className="grid h-6 w-6 place-items-center rounded-md text-muted hover:bg-danger-soft hover:text-danger">
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">{origins ? "None: only this app may call the API." : "None: every address may use the app."}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          id={id}
          value={text}
          disabled={disabled}
          placeholder={input.placeholder}
          aria-label={`Add to ${def.label}`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          className={inputClass + " max-w-sm flex-1 font-mono"}
        />
        <Button type="button" variant="ghost" icon={Plus} onClick={add} disabled={disabled || !text.trim()}>
          Add
        </Button>
        {!origins && yourIp && !value.includes(yourIp) && (
          <Button type="button" variant="ghost" onClick={() => onChange([...value, yourIp.replace(/^::ffff:/, "")])} disabled={disabled}>
            Add my address ({yourIp.replace(/^::ffff:/, "")})
          </Button>
        )}
      </div>
      {problem && (
        <p role="alert" className="text-xs font-medium text-danger">
          {problem}
        </p>
      )}
    </div>
  );
}

/** What the logo is now, in words. */
function useLogoLabel(value: string | null): string {
  const { icons } = useOrgIcons();
  const ref = parseIconRef(value);
  if (value === "upload") return "An uploaded picture";
  if (ref?.kind === "org") return `${icons.find((i) => i.id === ref.id)?.name ?? "An icon"} (from the library)`;
  if (ref?.kind === "lucide") return `${ref.name} (built in)`;
  return "The default mark";
}

/**
 * The logo: a preview on the dark menu and on a light page (where it appears), then three ways to change it: upload a
 * picture (or drop one here; it is redrawn as PNG first), pick an icon, or go back to the default mark.
 */
function LogoEditor({
  id,
  value,
  canEdit,
  busy: saving,
  onPick,
  onUploaded,
  onReset,
}: {
  id: string;
  value: string | null;
  canEdit: boolean;
  busy: boolean;
  onPick: (v: string | null) => void;
  onUploaded: () => void;
  onReset?: () => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { run } = useStepUp();
  const label = useLogoLabel(value);

  async function upload(f: File | undefined) {
    if (!f) return;
    setBusy(true);
    setError(null);
    try {
      const png = await toIconPng(f, 128);
      const r = await run(() => api("POST", "/settings/logo", { data: b64u(png) }));
      if (r !== CANCELLED) onUploaded();
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }
  const drop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setOver(false);
    if (canEdit) void upload(e.dataTransfer.files?.[0]);
  };

  return (
    <div
      onDragOver={(e) => {
        if (!canEdit) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
      className={clsx("flex flex-col gap-4 rounded-2xl p-4 ring-1 transition sm:flex-row sm:items-center", over ? "bg-brand-soft/60 ring-brand" : "bg-raised/40 ring-line")}
    >
      <span aria-hidden className="grid h-16 w-16 shrink-0 place-items-center rounded-2xl bg-rail shadow-card">
        <BrandMark className="h-9 w-9" />
      </span>
      <div className="min-w-0 flex-1 space-y-2.5">
        <div>
          <p className="text-sm font-semibold">{label}</p>
          <p className="text-xs text-muted">{canEdit ? "PNG, JPEG or SVG, square works best. Drop it here or upload it; it is redrawn as 128×128." : "Shown in the menu, on the sign-in page and in the browser tab."}</p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <input ref={file} id={id} type="file" accept="image/png,image/jpeg,image/svg+xml" className="sr-only" aria-label="Upload a logo picture" onChange={(e: ChangeEvent<HTMLInputElement>) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              void upload(f);
            }} />
            <Button type="button" size="sm" icon={ImagePlus} loading={busy} onClick={() => file.current?.click()}>
              Upload a picture
            </Button>
            <Button type="button" size="sm" variant="ghost" icon={Shapes} disabled={saving} onClick={() => setPicking(true)}>
              Choose an icon
            </Button>
            {onReset && (
              <Button type="button" size="sm" variant="ghost" icon={RotateCcw} disabled={saving} onClick={onReset}>
                Use the default mark
              </Button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs font-medium text-danger">
            {error}
          </p>
        )}
      </div>
      {picking && (
        <IconPickerDialog
          title="Choose an icon for the logo"
          description="Shown in the menu, on the sign-in page and in the browser tab."
          value={value && value !== "upload" ? value : null}
          onPick={(v) => {
            setPicking(false);
            onPick(v);
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  );
}

/** The browser's offset for a time zone right now ("GMT+8"), or "" when it does not know. */
function offsetOf(tz: string, at: Date): string {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}
const minutesOf = (offset: string) => {
  const m = offset.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) : 0;
};

/** Every time zone this browser knows, by region, each with its offset now; the device's own one first. */
function TimeZoneSelect({ id, value, disabled, onChange }: { id: string; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const now = useMemo(() => new Date(), []);
  const groups = useMemo(() => {
    const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
    const zones = [...new Set(["UTC", ...all, value])];
    const by = new Map<string, { tz: string; label: string; minutes: number }[]>();
    for (const tz of zones) {
      const [region, ...rest] = tz.split("/");
      const group = rest.length ? region! : "Other";
      const offset = offsetOf(tz, now);
      const place = (rest.length ? rest.join(" / ") : tz).replace(/_/g, " ");
      const list = by.get(group) ?? [];
      list.push({ tz, label: `${place} (${offset === "GMT" ? "GMT+0" : offset})`, minutes: minutesOf(offset) });
      by.set(group, list);
    }
    return [...by.entries()].sort(([a], [b]) => (a === "Other" ? -1 : b === "Other" ? 1 : a.localeCompare(b))).map(([g, list]) => [g, list.sort((a, b) => a.label.localeCompare(b.label))] as const);
  }, [now, value]);
  const device = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return "";
    }
  }, []);
  const preview = (() => {
    try {
      return new Intl.DateTimeFormat(undefined, { timeZone: value, weekday: "short", hour: "2-digit", minute: "2-digit" }).format(now);
    } catch {
      return "";
    }
  })();
  return (
    <div className="space-y-1.5">
      <select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={inputClass}>
        {groups.map(([group, list]) => (
          <optgroup key={group} label={group}>
            {list.map((z) => (
              <option key={z.tz} value={z.tz}>
                {z.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        {preview && <span>It is {preview} there now.</span>}
        {device && device !== value && !disabled && (
          <button type="button" onClick={() => onChange(device)} className="inline-flex items-center gap-1 font-semibold text-brand hover:underline">
            <Globe2 className="h-3.5 w-3.5" aria-hidden /> Use this device&apos;s ({device.replace(/_/g, " ")})
          </button>
        )}
      </p>
    </div>
  );
}

/** The fonts as samples, each set in its own font. */
function FontPicker({ id, value, disabled, onChange }: { id: string; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const family = (k: string) => (k === "system" ? 'ui-sans-serif, system-ui, "Segoe UI", Roboto, Arial, sans-serif' : `var(--font-${k})`);
  return (
    <div id={id} role="radiogroup" aria-label="Interface font" className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
      {FONTS.map(([k, name, about]) => {
        const on = value === k;
        return (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled}
            onClick={() => onChange(k)}
            className={clsx("relative flex items-start gap-3 rounded-xl p-3 text-left ring-1 transition disabled:opacity-60", on ? "bg-brand-soft ring-2 ring-brand" : "bg-panel ring-line hover:bg-raised hover:ring-brand/40")}
          >
            <span aria-hidden className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-raised text-2xl font-semibold" style={{ fontFamily: family(k) }}>
              Aa
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-semibold" style={{ fontFamily: family(k) }}>
                {name}
              </span>
              <span className="mt-0.5 block text-xs leading-snug text-muted">{about}</span>
            </span>
            {on && <Check className="h-4 w-4 shrink-0 text-brand" aria-hidden />}
          </button>
        );
      })}
    </div>
  );
}
