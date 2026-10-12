"use client";

import { hasGenerator, type TemplateDef, type TemplateField } from "@pm/crypto";
import { Star, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge, Button, Field, TextArea, inputClass } from "@/components/ui";
import { isSecret, type ItemData } from "@/lib/items";
import { PasswordField } from "./password-field";
import { IconPicker } from "@/components/icon-picker";

/** Renders one template field. Secrets are masked until the eye is toggled. */
function TemplateInput({ f, value, onChange }: { f: TemplateField; value: string; onChange: (v: string) => void }) {
  const req = f.required ? " *" : "";
  const label = `${f.label}${req}`;
  if (f.kind === "password") return <PasswordField label={label} value={value} onChange={onChange} required={f.required} masked />;
  if (f.kind === "textarea")
    return <TextArea label={label} rows={4} required={f.required} value={value} onChange={(e) => onChange(e.target.value)} className={f.sensitive ? "font-mono" : ""} />;
  if (f.kind === "select")
    return (
      <label className="block space-y-1.5">
        <span className="text-sm font-medium">{label}</span>
        <select value={value} required={f.required} onChange={(e) => onChange(e.target.value)} className={inputClass}>
          <option value="">{f.required ? "Choose…" : "(none)"}</option>
          {(f.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        {f.help && <span className="block text-xs text-muted">{f.help}</span>}
      </label>
    );
  if (f.kind === "checkbox")
    return (
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" className="h-4 w-4 accent-brand" checked={value === "true"} onChange={(e) => onChange(e.target.checked ? "true" : "")} />
        {f.label}
      </label>
    );
  // Hidden and "offer the generator" are separate choices: a hidden field gets the eye, the generator only when asked for.
  if (isSecret(f) || hasGenerator(f)) return <PasswordField label={label} value={value} onChange={onChange} required={f.required} hint={f.help} masked={isSecret(f)} generate={hasGenerator(f)} />;
  const type = f.kind === "number" ? "number" : f.kind === "date" ? "date" : f.kind === "email" ? "email" : f.kind === "url" ? "url" : "text";
  return <Field label={label} type={type} required={f.required} autoComplete="off" hint={f.help} value={value} onChange={(e) => onChange(e.target.value)} />;
}

/**
 * The fields of a template exactly as people will fill them in (the same inputs as the item form), with throwaway
 * values: the preview on the Templates page.
 */
export function TemplatePreview({ template }: { template: TemplateDef }) {
  const [values, setValues] = useState<Record<string, string>>({});
  return (
    <div className="space-y-4">
      <Field label="Title *" value={values.__title ?? ""} onChange={(e) => setValues({ ...values, __title: e.target.value })} />
      {template.fields.map((f) => (
        <TemplateInput key={f.id} f={{ ...f, label: f.label || "Untitled field" }} value={values[f.id] ?? f.default ?? ""} onChange={(v) => setValues({ ...values, [f.id]: v })} />
      ))}
      <TextArea label="Notes" rows={2} value={values.__notes ?? ""} onChange={(e) => setValues({ ...values, __notes: e.target.value })} />
    </div>
  );
}

/** Comma-separated tags with removable chips. */
function TagsInput({ tags, onChange }: { tags: string[]; onChange: (t: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = (raw: string) => {
    const next = raw
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t && t.length <= 40 && !tags.some((x) => x.toLowerCase() === t.toLowerCase()));
    if (next.length) onChange([...tags, ...next].slice(0, 20));
    setDraft("");
  };
  return (
    <div className="space-y-1.5">
      <label className="block space-y-1.5">
        <span className="text-sm font-medium">Tags</span>
        <input
          className={inputClass}
          placeholder="Type a tag and press Enter"
          value={draft}
          onChange={(e) => (e.target.value.includes(",") ? add(e.target.value) : setDraft(e.target.value))}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault(); // Enter adds the tag; it must not save the form
              add(draft);
            } else if (e.key === "Backspace" && !draft && tags.length) onChange(tags.slice(0, -1));
          }}
          onBlur={() => draft && add(draft)}
        />
      </label>
      {tags.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {tags.map((t) => (
            <li key={t}>
              <Badge tone="brand">
                {t}
                <button type="button" aria-label={`Remove tag ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))} className="-mr-1 grid h-4 w-4 place-items-center rounded-full hover:bg-brand/20">
                  <X className="h-3 w-3" aria-hidden />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The create/edit form of an item. Without a template it is the classic login form; with one, the fields come from the
 * template. Title, folder, tags, favorite, expiry and notes are common to every item.
 */
export function ItemForm({
  data,
  onChange,
  template,
  folderId,
  onFolderChange,
  folderOptions,
  rootAllowed = true,
  folderLocked,
  onSubmit,
  onCancel,
  extra,
  header,
}: {
  data: ItemData;
  onChange: (d: ItemData) => void;
  template: TemplateDef | null;
  folderId: string | null;
  onFolderChange: (id: string | null) => void;
  folderOptions: { id: string; label: string }[];
  rootAllowed?: boolean;
  /** An existing item can only move to folders that use the same template. */
  folderLocked?: string;
  onSubmit: () => void;
  onCancel: () => void;
  extra?: ReactNode;
  /** Shown above the fields: which template the item is made from. */
  header?: ReactNode;
}) {
  const set = (patch: Partial<ItemData>) => onChange({ ...data, ...patch });
  const setValue = (id: string, v: string) => onChange({ ...data, values: { ...(data.values ?? {}), [id]: v } });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="space-y-4"
    >
      {header}
      <div className={template ? "" : "grid gap-4 sm:grid-cols-2"}>
        <Field label="Title" required value={data.title} onChange={(e) => set({ title: e.target.value })} />
        {!template && <Field label="Username" autoComplete="off" value={data.username} onChange={(e) => set({ username: e.target.value })} />}
      </div>
      <IconPicker value={data.icon} onChange={(icon) => set({ icon })} name={data.title} />

      {template ? (
        <div className="space-y-4">
          {template.fields.map((f) => (
            <TemplateInput key={f.id} f={f} value={data.values?.[f.id] ?? ""} onChange={(v) => setValue(f.id, v)} />
          ))}
        </div>
      ) : (
        <>
          <PasswordField label="Password" value={data.password} onChange={(v) => set({ password: v })} />
          <Field label="URL" type="url" value={data.url} onChange={(e) => set({ url: e.target.value })} />
        </>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Folder</span>
          <select value={folderId ?? ""} onChange={(e) => onFolderChange(e.target.value || null)} className={inputClass}>
            {rootAllowed && <option value="">Vault root</option>}
            {folderOptions.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          {folderLocked && <span className="block text-xs text-muted">{folderLocked}</span>}
        </label>
        <Field label="Expires on" type="date" value={data.expiresAt ?? ""} onChange={(e) => set({ expiresAt: e.target.value })} hint="Optional. You are reminded before it passes." />
      </div>

      <TagsInput tags={data.tags ?? []} onChange={(tags) => set({ tags })} />
      <TextArea label="Notes" rows={3} value={data.notes} onChange={(e) => set({ notes: e.target.value })} />

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="submit">Save</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <button
          type="button"
          aria-pressed={!!data.favorite}
          onClick={() => set({ favorite: !data.favorite })}
          className={`ml-auto inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition ${data.favorite ? "border-warn/50 bg-warn-soft text-warn" : "border-line bg-panel text-muted hover:text-warn"}`}
        >
          <Star className={`h-4 w-4 ${data.favorite ? "fill-current" : ""}`} aria-hidden /> Favorite
        </button>
      </div>
      {extra}
    </form>
  );
}
