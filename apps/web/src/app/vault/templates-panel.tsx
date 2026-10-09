"use client";

import {
  encryptTemplate,
  FIELD_KINDS,
  MAX_TEMPLATE_FIELDS,
  newFieldId,
  STARTER_TEMPLATES,
  validateTemplate,
  type FieldKind,
  type OpenedVault,
  type TemplateDef,
  type TemplateField,
} from "@pm/crypto";
import { ArrowDown, ArrowUp, Copy, Lock, Pencil, Plus, Trash2, LayoutTemplate } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorText, Field, Notice, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useDialogs } from "@/components/dialogs";
import type { FolderRow, ItemRow, TemplateRow } from "@/lib/items";

const KIND_LABEL: Record<FieldKind, string> = {
  text: "Text",
  textarea: "Long text",
  password: "Password",
  url: "Web address",
  email: "Email",
  number: "Number",
  date: "Date",
  select: "Choice list",
  checkbox: "Yes / no",
};

interface Draft {
  id: string | null;
  revision: number;
  def: TemplateDef;
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const clone = (d: TemplateDef): TemplateDef => ({ name: d.name, fields: d.fields.map((f) => ({ ...f, options: f.options ? [...f.options] : undefined })) });
const blankField = (): TemplateField => ({ id: newFieldId(), label: "", kind: "text" });

/** A disabled-looking stand-in for a field, so the preview shows the shape of the form without real inputs. */
function MockField({ f }: { f: TemplateField }) {
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">
        {f.label || "Untitled field"}
        {f.required ? " *" : ""}
        {f.kind === "password" || f.sensitive ? <span className="ml-1.5 text-xs font-normal text-muted">(hidden)</span> : null}
      </p>
      <div className="flex h-9 items-center rounded-lg border border-line bg-raised px-3 text-xs text-muted">
        {f.kind === "checkbox" ? "☐" : f.kind === "select" ? (f.options?.[0] ? `${f.options[0]} ▾` : "Choose ▾") : f.kind === "password" || f.sensitive ? "••••••••" : KIND_LABEL[f.kind]}
      </div>
    </div>
  );
}

/**
 * Designer and library for item templates. A template is a list of typed fields; assign one to a vault or a folder
 * and every new item there shows exactly those fields. A template can be changed only while no item uses it.
 */
export function TemplatesPanel({
  vault,
  templates,
  items,
  folders,
  onChanged,
  onVaultChanged,
}: {
  vault: OpenedVault;
  templates: Map<string, TemplateRow>;
  items: Map<string, ItemRow>;
  folders: Map<string, FolderRow>;
  onChanged: () => Promise<void>;
  onVaultChanged: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { confirm: ask } = useDialogs();

  const keyVersion = Math.max(...vault.keys.keys());
  const vk = vault.keys.get(keyVersion)!;
  const usage = (id: string) => [...items.values()].filter((i) => i.templateId === id).length;
  const folderCount = (id: string) => [...folders.values()].filter((f) => f.templateId === id).length;

  async function run(f: () => Promise<unknown>, done?: string) {
    setError(null);
    setNote(null);
    try {
      await f();
      if (done) setNote(done);
      await onChanged();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  }

  function start(d: TemplateDef) {
    setChoosing(false);
    setDraft({ id: null, revision: 0, def: clone(d) });
  }

  async function save() {
    if (!draft) return;
    const def: TemplateDef = {
      name: draft.def.name.trim(),
      fields: draft.def.fields.map((f) => ({
        ...f,
        label: f.label.trim(),
        sensitive: f.kind === "password" ? true : !!f.sensitive,
        required: !!f.required,
        options: f.kind === "select" ? (f.options ?? []).map((o) => o.trim()).filter(Boolean) : undefined,
        default: f.default?.trim() || undefined,
        help: f.help?.trim() || undefined,
      })),
    };
    const problem = validateTemplate(def);
    if (problem) return setError(problem);
    const ok = await run(async () => {
      if (draft.id === null) {
        const id = crypto.randomUUID();
        await api("POST", `/vaults/${vault.id}/templates`, { id, definitionCt: await encryptTemplate(vk, keyVersion, id, 1, def) });
      } else {
        await api("PUT", `/templates/${draft.id}`, { baseRevision: draft.revision, definitionCt: await encryptTemplate(vk, keyVersion, draft.id, draft.revision + 1, def) });
      }
    }, `Saved the template "${def.name}".`);
    if (ok) setDraft(null);
  }

  const duplicate = (t: TemplateRow) =>
    run(async () => {
      const id = crypto.randomUUID();
      const def = { ...clone(t.def), name: `${t.def.name} (copy)` };
      await api("POST", `/vaults/${vault.id}/templates`, { id, definitionCt: await encryptTemplate(vk, keyVersion, id, 1, def) });
    }, `Duplicated "${t.def.name}".`);

  const remove = async (t: TemplateRow) => {
    if (!(await ask({ title: `Delete the template "${t.def.name}"?`, confirmLabel: "Delete", destructive: true }))) return;
    void run(() => api("DELETE", `/templates/${t.id}`, { baseRevision: t.revision }), `Deleted "${t.def.name}".`);
  };

  async function setDefault(templateId: string) {
    setError(null);
    setNote(null);
    try {
      await api("PUT", `/vaults/${vault.id}/template`, { templateId: templateId || null });
      await onVaultChanged();
      setNote(templateId ? "New items in this vault now use that template unless a folder has its own." : "New items in this vault use the classic login form unless a folder has a template.");
    } catch (e) {
      setError(msg(e));
    }
  }

  // ---- designer ----
  if (draft) {
    const used = draft.id ? usage(draft.id) : 0;
    const locked = used > 0;
    const setField = (i: number, patch: Partial<TemplateField>) => setDraft({ ...draft, def: { ...draft.def, fields: draft.def.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) } });
    const move = (i: number, d: -1 | 1) => {
      const fields = [...draft.def.fields];
      const j = i + d;
      if (j < 0 || j >= fields.length) return;
      [fields[i], fields[j]] = [fields[j]!, fields[i]!];
      setDraft({ ...draft, def: { ...draft.def, fields } });
    };
    return (
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <Card title={draft.id ? (locked ? "Template (read only)" : "Edit template") : "New template"} icon={LayoutTemplate}>
          <ErrorText error={error} />
          {locked && (
            <Notice tone="warn" className="mb-4">
              {used} {used === 1 ? "item uses" : "items use"} this template, so it can no longer be changed. Duplicate it to make a new version.
            </Notice>
          )}
          <fieldset disabled={locked} className="space-y-4">
            <Field label="Template name" required maxLength={80} value={draft.def.name} onChange={(e) => setDraft({ ...draft, def: { ...draft.def, name: e.target.value } })} />
            <p className="text-sm text-muted">Every item also has a Title, a Folder, Tags, an expiry date and Notes. Add the fields that make this kind of item different.</p>
            <ol className="space-y-3">
              {draft.def.fields.map((f, i) => (
                <li key={f.id} className="rounded-xl border border-line bg-raised p-3">
                  <div className="grid gap-3 sm:grid-cols-[1fr_11rem]">
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-muted">Label</span>
                      <input aria-label={`Label of field ${i + 1}`} className={inputClass} maxLength={60} value={f.label} onChange={(e) => setField(i, { label: e.target.value })} />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-muted">Type</span>
                      <select
                        aria-label={`Type of field ${i + 1}`}
                        className={inputClass}
                        value={f.kind}
                        onChange={(e) => {
                          const kind = e.target.value as FieldKind;
                          setField(i, { kind, sensitive: kind === "password" ? true : f.sensitive, options: kind === "select" ? (f.options?.length ? f.options : ["Option 1"]) : undefined });
                        }}
                      >
                        {FIELD_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {KIND_LABEL[k]}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {f.kind === "select" && (
                    <label className="mt-3 block space-y-1">
                      <span className="text-xs font-medium text-muted">Choices (one per line)</span>
                      <textarea
                        aria-label={`Choices of field ${i + 1}`}
                        className={inputClass}
                        rows={3}
                        value={(f.options ?? []).join("\n")}
                        onChange={(e) => setField(i, { options: e.target.value.split("\n") })}
                      />
                    </label>
                  )}
                  <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
                    <label className="flex items-center gap-1.5">
                      <input type="checkbox" className="accent-brand" checked={!!f.required} onChange={(e) => setField(i, { required: e.target.checked })} />
                      <span>Required<span className="sr-only"> (field {i + 1})</span></span>
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input type="checkbox" className="accent-brand" checked={f.kind === "password" || !!f.sensitive} disabled={f.kind === "password"} onChange={(e) => setField(i, { sensitive: e.target.checked })} />
                      <span>Hidden by default<span className="sr-only"> (field {i + 1})</span></span>
                    </label>
                    <span className="ml-auto flex items-center gap-1">
                      <button type="button" aria-label={`Move field ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand disabled:opacity-30">
                        <ArrowUp className="h-4 w-4" aria-hidden />
                      </button>
                      <button type="button" aria-label={`Move field ${i + 1} down`} disabled={i === draft.def.fields.length - 1} onClick={() => move(i, 1)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand disabled:opacity-30">
                        <ArrowDown className="h-4 w-4" aria-hidden />
                      </button>
                      <button type="button" aria-label={`Remove field ${i + 1}`} onClick={() => setDraft({ ...draft, def: { ...draft.def, fields: draft.def.fields.filter((_, j) => j !== i) } })} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger">
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </button>
                    </span>
                  </div>
                </li>
              ))}
            </ol>
            <Button type="button" variant="soft" icon={Plus} disabled={draft.def.fields.length >= MAX_TEMPLATE_FIELDS} onClick={() => setDraft({ ...draft, def: { ...draft.def, fields: [...draft.def.fields, blankField()] } })}>
              Add field
            </Button>
          </fieldset>
          <div className="mt-5 flex flex-wrap gap-2">
            {!locked && <Button onClick={() => void save()}>Save template</Button>}
            <Button variant="ghost" onClick={() => (setDraft(null), setError(null))}>
              {locked ? "Back" : "Cancel"}
            </Button>
            {locked && draft.id && (
              <Button
                variant="soft"
                icon={Copy}
                onClick={() => {
                  setError(null);
                  setDraft({ id: null, revision: 0, def: { ...clone(draft.def), name: `${draft.def.name} (copy)` } });
                }}
              >
                Duplicate as new template
              </Button>
            )}
          </div>
        </Card>
        <Card title="Preview">
          <div className="space-y-3" aria-hidden>
            <MockField f={{ id: "t", label: "Title", kind: "text", required: true }} />
            {draft.def.fields.map((f) => (
              <MockField key={f.id} f={f} />
            ))}
            <MockField f={{ id: "n", label: "Notes", kind: "textarea" }} />
          </div>
        </Card>
      </div>
    );
  }

  // ---- library ----
  const list = [...templates.values()].sort((a, b) => a.def.name.localeCompare(b.def.name));
  return (
    <div className="space-y-4">
      <ErrorText error={error} />
      {note && <Notice tone="ok">{note}</Notice>}

      <Card title="Default for this vault" icon={LayoutTemplate}>
        <p className="mb-3 text-sm text-muted">
          Items outside any folder, and in folders without their own template, use this one. It can be changed only while the vault has no items; a folder can have its own template from the folder list.
        </p>
        <label className="block max-w-sm space-y-1.5">
          <span className="text-sm font-medium">Default template</span>
          <select value={vault.templateId ?? ""} onChange={(e) => void setDefault(e.target.value)} className={inputClass}>
            <option value="">None (classic login form)</option>
            {list.map((t) => (
              <option key={t.id} value={t.id}>
                {t.def.name}
              </option>
            ))}
          </select>
        </label>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Templates</h2>
        <Button icon={Plus} onClick={() => setChoosing(!choosing)}>
          New template
        </Button>
      </div>

      {choosing && (
        <Card title="Start from">
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" onClick={() => start({ name: "", fields: [blankField()] })}>
              Blank template
            </Button>
            {STARTER_TEMPLATES.map((s) => (
              <Button key={s.name} variant="soft" onClick={() => start({ name: s.name, fields: s.fields.map((f) => ({ ...f, id: newFieldId() })) })}>
                {s.name}
              </Button>
            ))}
          </div>
          <p className="mt-3 text-xs text-muted">Starting points are copied into your vault and are then ordinary templates you can change.</p>
        </Card>
      )}

      {list.length === 0 ? (
        <EmptyState icon={LayoutTemplate} title="No templates yet">
          A template decides which fields an item has, for example a server login with host, port and key. Create one, then assign it to this vault or to a folder.
        </EmptyState>
      ) : (
        <ul className="space-y-2.5">
          {list.map((t) => {
            const n = usage(t.id);
            const fc = folderCount(t.id);
            return (
              <li key={t.id} className="rounded-2xl border border-line bg-panel p-3.5 shadow-card">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 font-semibold">
                      {t.def.name}
                      {vault.templateId === t.id && <Badge tone="brand">vault default</Badge>}
                      {fc > 0 && <Badge tone="info">{fc} {fc === 1 ? "folder" : "folders"}</Badge>}
                      {n > 0 ? (
                        <Badge tone="warn">
                          <Lock className="h-3 w-3" aria-hidden /> used by {n} {n === 1 ? "item" : "items"}
                        </Badge>
                      ) : (
                        <Badge tone="ok">unused</Badge>
                      )}
                    </p>
                    <p className="truncate text-sm text-muted">{t.def.fields.map((f) => f.label).join(" · ")}</p>
                  </div>
                  <div className="flex shrink-0 gap-1.5">
                    <Button variant="ghost" size="sm" icon={Pencil} onClick={() => setDraft({ id: t.id, revision: t.revision, def: clone(t.def) })}>
                      {n > 0 ? "View" : "Edit"}
                    </Button>
                    <Button variant="ghost" size="sm" icon={Copy} onClick={() => void duplicate(t)}>
                      Duplicate
                    </Button>
                    <Button variant="danger" size="sm" icon={Trash2} disabled={n > 0} title={n > 0 ? "Items use this template" : undefined} onClick={() => remove(t)}>
                      Delete
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
