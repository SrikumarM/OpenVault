"use client";

import {
  encryptTemplate,
  FIELD_KINDS,
  MAX_TEMPLATE_FIELDS,
  newFieldId,
  validateTemplate,
  type FieldKind,
  type TemplateDef,
  type TemplateField,
} from "@pm/crypto";
import { clsx } from "clsx";
import { ArrowDown, ArrowUp, Building2, Copy, Download, GripVertical, LayoutTemplate, Lock, Package, Plus, Search, Trash2, Upload, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type KeyboardEvent } from "react";
import { AppShell } from "@/components/app-shell";
import { useDialogs } from "@/components/dialogs";
import { MenuButton } from "@/components/menu-button";
import { Badge, Button, ErrorText, Field, Notice, PageHeader, Spinner, TabStrip, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { BUILTIN, useLibraries, type Library, type LibraryTemplate } from "@/lib/libraries";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { TemplatePreview } from "../vault/item-form";
import { ExportTemplatesDialog, ImportTemplatesDialog } from "./transfer";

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

/** What the editor holds: a template being made (no id yet) or changed, and the library it belongs to. */
interface Draft {
  /** The library it is kept in; null for a built-in template (read only: duplicate it to change it). */
  library: Library | null;
  id: string | null;
  revision: number;
  def: TemplateDef;
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const clone = (d: TemplateDef): TemplateDef => ({ name: d.name, fields: d.fields.map((f) => ({ ...f, options: f.options ? [...f.options] : undefined })) });
const blankField = (): TemplateField => ({ id: newFieldId(), label: "", kind: "text" });
const newest = (lib: Library) => {
  const keyVersion = Math.max(...lib.vault.keys.keys());
  return { keyVersion, key: lib.vault.keys.get(keyVersion)! };
};

/** Trims and normalises a definition before it is checked and encrypted. */
function tidy(def: TemplateDef): TemplateDef {
  return {
    name: def.name.trim(),
    fields: def.fields.map((f) => ({
      ...f,
      label: f.label.trim(),
      sensitive: f.kind === "password" ? true : !!f.sensitive,
      // only text fields choose; password fields always have it
      generator: f.kind === "text" && f.generator ? true : undefined,
      required: !!f.required,
      options: f.kind === "select" ? (f.options ?? []).map((o) => o.trim()).filter(Boolean) : undefined,
      default: f.default?.trim() || undefined,
      help: f.help?.trim() || undefined,
    })),
  };
}

/**
 * Templates, outside any vault: yours, and the organization's. Every vault can use them; using one stores a copy in the
 * vault, so changing a template here never changes items that already exist.
 */
export default function TemplatesPage() {
  const router = useRouter();
  const { status } = useSession();
  const { loaded, personal, organization, organizationWaiting, reload } = useLibraries();
  const { confirm, toast } = useDialogs();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pane, setPane] = useState<"fields" | "preview">("fields");
  const [q, setQ] = useState("");
  // Template files: the organization decides (roles, the Member role, a person's own rules).
  const canExport = useCan("templates.action.export");
  const canImport = useCan("templates.action.import");
  const [transfer, setTransfer] = useState<"export" | "import" | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  // Open the first template once the libraries are there, so the page never starts empty.
  useEffect(() => {
    if (draft || !loaded) return;
    const first = personal && [...personal.templates.values()].sort((a, b) => a.def.name.localeCompare(b.def.name))[0];
    if (personal && first) setDraft({ library: personal, id: first.id, revision: first.revision, def: clone(first.def) });
    else if (BUILTIN[0]) setDraft({ library: null, id: BUILTIN[0].id, revision: BUILTIN[0].revision, def: clone(BUILTIN[0].def) });
  }, [loaded, personal, draft]);
  if (status !== "unlocked") return null;

  const editable = !!draft?.library && draft.library.canManage;
  const needle = q.trim().toLowerCase();
  const matches = (def: TemplateDef) => !needle || def.name.toLowerCase().includes(needle) || def.fields.some((x) => x.label.toLowerCase().includes(needle));
  const select = (lib: Library, t: { id: string; revision: number; def: TemplateDef }) => {
    setError(null);
    setDraft({ library: lib, id: t.id, revision: t.revision, def: clone(t.def) });
  };
  const startNew = (lib: Library, def: TemplateDef) => {
    setError(null);
    setDraft({ library: lib, id: null, revision: 0, def: clone(def) });
  };

  async function save() {
    if (!draft?.library) return;
    const library = draft.library;
    const def = tidy(draft.def);
    const problem = validateTemplate(def);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      const { key, keyVersion } = newest(library);
      if (draft.id === null) {
        const id = crypto.randomUUID();
        await api("POST", `/vaults/${library.vault.id}/templates`, { id, definitionCt: await encryptTemplate(key, keyVersion, id, 1, def) });
        setDraft({ ...draft, id, revision: 1, def });
      } else {
        await api("PUT", `/templates/${draft.id}`, { baseRevision: draft.revision, definitionCt: await encryptTemplate(key, keyVersion, draft.id, draft.revision + 1, def) });
        setDraft({ ...draft, revision: draft.revision + 1, def });
      }
      await reload();
      toast(`Saved "${def.name}".`);
    } catch (e) {
      setError(e instanceof ApiError && e.code === "REVISION_CONFLICT" ? "Someone changed this template meanwhile. Open it again to see their version." : msg(e));
    } finally {
      setBusy(false);
    }
  }

  async function copyTo(lib: Library, t: TemplateDef, name = t.name) {
    try {
      const { key, keyVersion } = newest(lib);
      const id = crypto.randomUUID();
      const def = { ...tidy(clone(t)), name };
      await api("POST", `/vaults/${lib.vault.id}/templates`, { id, definitionCt: await encryptTemplate(key, keyVersion, id, 1, def) });
      await reload();
      setDraft({ library: lib, id, revision: 1, def });
      toast(lib.scope === "organization" ? `Copied "${name}" to the organization's templates.` : `Copied "${name}" to your templates.`);
    } catch (e) {
      setError(msg(e));
    }
  }

  async function remove() {
    if (!draft?.id) return;
    const ok = await confirm({
      title: `Delete the template "${draft.def.name}"?`,
      message: "Items already made from it keep their fields. It is no longer offered for new items.",
      confirmLabel: "Delete template",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api("DELETE", `/templates/${draft.id}`, { baseRevision: draft.revision });
      await reload();
      setDraft(null);
      toast(`Deleted "${draft.def.name}".`);
    } catch (e) {
      setError(msg(e));
    }
  }

  return (
    <AppShell>
      <PageHeader
        title="Templates"
        subtitle="The fields an item has, for example a server login with host, port and key. Every vault can use these."
        actions={
          (canImport || canExport) &&
          loaded && (
            <span className="flex flex-wrap gap-2">
              {canImport && (
                <Button variant="ghost" icon={Upload} onClick={() => setTransfer("import")}>
                  Import
                </Button>
              )}
              {canExport && (
                <Button variant="ghost" icon={Download} onClick={() => setTransfer("export")}>
                  Export
                </Button>
              )}
            </span>
          )
        }
      />
      {transfer === "export" && (
        <ExportTemplatesDialog
          libraries={[personal, organization].filter((l): l is Library => !!l)}
          onClose={() => setTransfer(null)}
          onDone={(text) => {
            setTransfer(null);
            toast(text);
          }}
        />
      )}
      {transfer === "import" && (
        <ImportTemplatesDialog
          libraries={[personal, organization].filter((l): l is Library => !!l)}
          onClose={() => setTransfer(null)}
          onDone={async (text) => {
            setTransfer(null);
            await reload();
            toast(text);
          }}
        />
      )}
      {!loaded ? (
        <div className="grid place-items-center py-16">
          <Spinner />
        </div>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[17rem_minmax(0,1fr)]">
          <nav aria-label="Template libraries" className="space-y-5 lg:sticky lg:top-24 lg:self-start">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
              <input aria-label="Search templates" placeholder="Search templates or fields" value={q} onChange={(e) => setQ(e.target.value)} className={inputClass + " pl-9"} />
            </div>
            {personal && <LibraryList title="My templates" icon={UserRound} lib={personal} current={draft} matches={matches} onSelect={select} onNew={() => startNew(personal, { name: "", fields: [blankField()] })} />}
            {organization ? (
              <LibraryList title="Organization" icon={Building2} lib={organization} current={draft} matches={matches} onSelect={select} onNew={organization.canManage ? () => startNew(organization, { name: "", fields: [blankField()] }) : undefined} />
            ) : (
              organizationWaiting && (
                <section>
                  <h2 className="flex items-center gap-2 px-1 text-[13px] font-semibold text-muted">
                    <Building2 className="h-4 w-4" aria-hidden /> Organization
                  </h2>
                  <p className="mt-1 px-1 text-xs text-muted">An administrator has to give you access. It happens the next time one of them signs in.</p>
                </section>
              )
            )}
            <section>
              <h2 className="flex items-center gap-2 px-1 text-[13px] font-semibold text-muted">
                <Package className="h-4 w-4" aria-hidden /> Built-in
                <span className="font-normal">(read only)</span>
              </h2>
              <ul className="mt-1 space-y-px">
                {BUILTIN.filter((t) => matches(t.def)).map((t) => {
                  const on = !!draft && !draft.library && draft.id === t.id;
                  return (
                    <li key={t.id}>
                      <button
                        type="button"
                        aria-current={on ? "true" : undefined}
                        onClick={() => {
                          setError(null);
                          setDraft({ library: null, id: t.id, revision: t.revision, def: clone(t.def) });
                        }}
                        className={clsx("relative w-full rounded-md px-3 py-1.5 text-left transition", on ? "bg-brand-soft" : "hover:bg-raised")}
                      >
                        {on && <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-brand" aria-hidden />}
                        <span className={clsx("block truncate text-[13.5px]", on && "font-semibold")}>{t.def.name}</span>
                        <span className="block truncate text-xs text-muted">{t.def.fields.slice(0, 3).map((f) => f.label).join(", ")}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          </nav>

          <section aria-label="Template editor" className="min-w-0 rounded-lg border border-line bg-panel">
            {!draft ? (
              <div className="grid place-items-center gap-2 px-6 py-16 text-center">
                <LayoutTemplate className="h-6 w-6 text-muted" aria-hidden />
                <p className="font-semibold">No template open</p>
                <p className="max-w-sm text-sm text-muted">Pick one on the left, or make a new one with the + next to My templates.</p>
              </div>
            ) : (
              <>
                <header className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate text-lg font-bold">{draft.def.name.trim() || "New template"}</h2>
                    <p className="flex items-center gap-1.5 text-xs text-muted">
                      {!draft.library ? "Built-in template" : draft.library.scope === "organization" ? "Organization template" : "Your template"}
                      {!editable && (
                        <Badge tone="neutral">
                          <Lock className="h-3 w-3" aria-hidden /> Read only
                        </Badge>
                      )}
                      {draft.id === null && <Badge tone="warn">Not saved yet</Badge>}
                    </p>
                  </div>
                  {editable && (
                    <Button onClick={() => void save()} disabled={busy}>
                      {draft.id === null ? "Create template" : "Save"}
                    </Button>
                  )}
                  {!draft.library && personal && (
                    <Button icon={Copy} onClick={() => void copyTo(personal, draft.def, `${draft.def.name} (custom)`)}>
                      Duplicate to my templates
                    </Button>
                  )}
                  {draft.id && draft.library && (
                    <MenuButton
                      label={`More actions for ${draft.def.name}`}
                      items={[
                        ...(personal ? [{ label: draft.library.scope === "personal" ? "Duplicate" : "Copy to my templates", icon: Copy, onSelect: () => void copyTo(personal, draft.def, draft.library!.scope === "personal" ? `${draft.def.name} (copy)` : draft.def.name) }] : []),
                        ...(organization?.canManage && draft.library.scope === "personal" ? [{ label: "Copy to organization", icon: Building2, onSelect: () => void copyTo(organization, draft.def) }] : []),
                        ...(editable ? [{ label: "Delete template", icon: Trash2, danger: true, onSelect: () => void remove() }] : []),
                      ]}
                    />
                  )}
                </header>
                <div className="p-4">
                  <ErrorText error={error} />
                  <div className="mb-3 2xl:hidden">
                    <TabStrip label="Editor view" tabs={[["fields", "Fields", LayoutTemplate], ["preview", "Preview", LayoutTemplate]] as const} value={pane} onChange={setPane} />
                  </div>
                  <div className="grid gap-6 2xl:grid-cols-[minmax(0,1fr)_24rem]">
                    <div className={clsx(pane === "preview" && "hidden 2xl:block")}>
                      <Editor draft={draft} editable={editable} onChange={(def) => setDraft({ ...draft, def })} />
                    </div>
                    <div className={clsx("max-w-xl 2xl:border-l 2xl:border-line 2xl:pl-6", pane === "fields" && "hidden 2xl:block")}>
                      <h3 className="mb-3 text-sm font-semibold">Preview</h3>
                      <p className="mb-4 text-xs text-muted">What people fill in when they make an item from this template. Folder, tags, expiry and favorite are on every item.</p>
                      <TemplatePreview template={draft.def} />
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      )}
      {loaded && !personal && <Notice tone="warn">Your template library could not be opened. Reload the page to try again.</Notice>}
    </AppShell>
  );
}

function LibraryList({
  title,
  icon: Icon,
  lib,
  current,
  matches,
  onSelect,
  onNew,
}: {
  title: string;
  icon: typeof UserRound;
  lib: Library;
  current: Draft | null;
  matches: (def: TemplateDef) => boolean;
  onSelect: (lib: Library, t: LibraryTemplate | { id: string; revision: number; def: TemplateDef }) => void;
  onNew?: () => void;
}) {
  const list = [...lib.templates.values()].filter((t) => matches(t.def)).sort((a, b) => a.def.name.localeCompare(b.def.name));
  return (
    <section>
      <div className="flex items-center gap-1">
        <h2 className="flex flex-1 items-center gap-2 px-1 text-[13px] font-semibold text-muted">
          <Icon className="h-4 w-4" aria-hidden /> {title}
          {!lib.canManage && <span className="font-normal">(read only)</span>}
        </h2>
        {onNew && (
          <button type="button" aria-label={`New template in ${title}`} title="New template" onClick={onNew} className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-raised hover:text-brand">
            <Plus className="h-4 w-4" aria-hidden />
          </button>
        )}
      </div>
      {list.length === 0 ? (
        <p className="mt-1 px-1 text-xs text-muted">{lib.templates.size > 0 ? "No match." : lib.canManage ? "None yet. Start from a built-in one, or with +." : "None yet. Administrators add them."}</p>
      ) : (
        <ul className="mt-1 space-y-px">
          {list.map((t) => {
            const on = current?.library?.vault.id === lib.vault.id && current.id === t.id;
            return (
              <li key={t.id}>
                <button
                  type="button"
                  aria-current={on ? "true" : undefined}
                  onClick={() => onSelect(lib, t)}
                  className={clsx("relative w-full rounded-md px-3 py-1.5 text-left transition", on ? "bg-brand-soft" : "hover:bg-raised")}
                >
                  {on && <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-brand" aria-hidden />}
                  <span className={clsx("block truncate text-[13.5px]", on && "font-semibold")}>{t.def.name}</span>
                  <span className="block truncate text-xs text-muted">{t.def.fields.slice(0, 3).map((f) => f.label).join(", ")}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The field list: label, type and options per field, reordered with the arrows or Alt+Up/Down. */
function Editor({ draft, editable, onChange }: { draft: Draft; editable: boolean; onChange: (def: TemplateDef) => void }) {
  const def = draft.def;
  const setField = (i: number, patch: Partial<TemplateField>) => onChange({ ...def, fields: def.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= def.fields.length) return;
    const fields = [...def.fields];
    [fields[i], fields[j]] = [fields[j]!, fields[i]!];
    onChange({ ...def, fields });
    requestAnimationFrame(() => document.getElementById(`field-${fields[j]!.id}`)?.focus());
  };
  const keys = (i: number) => (e: KeyboardEvent) => {
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      move(i, e.key === "ArrowUp" ? -1 : 1);
    }
  };
  const iconBtn = "grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-raised hover:text-ink disabled:opacity-30";

  return (
    <fieldset disabled={!editable} className="space-y-4">
      <Field label="Template name" required maxLength={80} value={def.name} onChange={(e) => onChange({ ...def, name: e.target.value })} />
      <div>
        <h3 className="text-sm font-semibold">Fields</h3>
        <p className="text-xs text-muted">Every item also has a title and notes. Alt+Up and Alt+Down move a field.</p>
      </div>
      <ol className="divide-y divide-line rounded-lg border border-line">
        {def.fields.map((f, i) => (
          <li key={f.id} id={`field-${f.id}`} tabIndex={-1} onKeyDown={keys(i)} className="p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand">
            <div className="flex items-start gap-2">
              <GripVertical className="mt-8 h-4 w-4 shrink-0 text-line" aria-hidden />
              <div className="grid min-w-0 flex-1 gap-3 sm:grid-cols-[1fr_10rem]">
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
                      setField(i, {
                        kind,
                        sensitive: kind === "password" ? true : f.sensitive,
                        generator: kind === "text" ? f.generator : undefined,
                        options: kind === "select" ? (f.options?.length ? f.options : ["Option 1"]) : undefined,
                      });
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
            </div>
            {f.kind === "select" && (
              <label className="ml-6 mt-3 block space-y-1">
                <span className="text-xs font-medium text-muted">Choices (one per line)</span>
                <textarea aria-label={`Choices of field ${i + 1}`} className={inputClass} rows={3} value={(f.options ?? []).join("\n")} onChange={(e) => setField(i, { options: e.target.value.split("\n") })} />
              </label>
            )}
            <div className="ml-6 mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-brand" checked={!!f.required} onChange={(e) => setField(i, { required: e.target.checked })} />
                <span>
                  Required<span className="sr-only"> (field {i + 1})</span>
                </span>
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-brand" checked={f.kind === "password" || !!f.sensitive} disabled={f.kind === "password"} onChange={(e) => setField(i, { sensitive: e.target.checked })} />
                <span>
                  Hidden by default<span className="sr-only"> (field {i + 1})</span>
                </span>
              </label>
              {(f.kind === "text" || f.kind === "password") && (
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    className="accent-brand"
                    checked={f.kind === "password" || !!f.generator}
                    disabled={f.kind === "password"}
                    onChange={(e) => setField(i, { generator: e.target.checked || undefined })}
                  />
                  <span>
                    Password generator<span className="sr-only"> (field {i + 1})</span>
                  </span>
                </label>
              )}
              {editable && (
                <span className="ml-auto flex items-center gap-0.5">
                  <button type="button" aria-label={`Move field ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)} className={iconBtn}>
                    <ArrowUp className="h-4 w-4" aria-hidden />
                  </button>
                  <button type="button" aria-label={`Move field ${i + 1} down`} disabled={i === def.fields.length - 1} onClick={() => move(i, 1)} className={iconBtn}>
                    <ArrowDown className="h-4 w-4" aria-hidden />
                  </button>
                  <button type="button" aria-label={`Remove field ${i + 1}`} onClick={() => onChange({ ...def, fields: def.fields.filter((_, j) => j !== i) })} className={iconBtn + " hover:text-danger"}>
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </span>
              )}
            </div>
          </li>
        ))}
      </ol>
      {editable && (
        <Button type="button" variant="soft" icon={Plus} disabled={def.fields.length >= MAX_TEMPLATE_FIELDS} onClick={() => onChange({ ...def, fields: [...def.fields, blankField()] })}>
          Add field
        </Button>
      )}
    </fieldset>
  );
}
