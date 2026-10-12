"use client";

import { encryptTemplate, type TemplateDef } from "@pm/crypto";
import { clsx } from "clsx";
import { Download, Upload } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Modal } from "@/components/modal";
import { Badge, Button, ErrorText } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import type { Library } from "@/lib/libraries";
import { freeName, parseTemplateFile, toTemplateFile } from "@/lib/template-file";

const msg = (e: unknown) =>
  e instanceof ApiError && e.code === "PERMISSION_DENIED" ? "Your organization does not let you do this. Ask an administrator." : e instanceof ApiError || e instanceof Error ? e.message : "That did not work";
const newest = (lib: Library) => {
  const keyVersion = Math.max(...lib.vault.keys.keys());
  return { keyVersion, key: lib.vault.keys.get(keyVersion)! };
};
const choiceClass = (on: boolean) => clsx("flex cursor-pointer gap-3 rounded-xl p-3 ring-1 transition", on ? "bg-brand-soft ring-brand/40" : "ring-line hover:bg-raised");

/** Download the templates of one library as a file (field layouts only, never values). */
export function ExportTemplatesDialog({ libraries, onClose, onDone }: { libraries: Library[]; onClose: () => void; onDone: (text: string) => void }) {
  const [pick, setPick] = useState(libraries[0]?.scope ?? "personal");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lib = libraries.find((l) => l.scope === pick);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!lib) return;
    const defs = [...lib.templates.values()].map((t) => t.def).sort((a, b) => a.name.localeCompare(b.name));
    setBusy(true);
    setError(null);
    try {
      // The organization's say first (and the record of it); the file is made here, in the browser.
      await api("POST", "/template-transfers", { kind: "export", library: lib.scope, count: defs.length });
      const url = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(toTemplateFile(defs), null, 2))}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = lib.scope === "organization" ? "organization-templates.json" : "my-templates.json";
      a.click();
      onDone(`Exported ${defs.length} ${defs.length === 1 ? "template" : "templates"}.`);
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Export templates" description="A file with the fields of your templates. Nothing typed into an item goes in it." size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <fieldset className="space-y-2">
          <legend className="sr-only">Which templates</legend>
          {libraries.map((l) => (
            <label key={l.scope} className={choiceClass(pick === l.scope)}>
              <input type="radio" name="library" className="mt-1 accent-brand" checked={pick === l.scope} onChange={() => setPick(l.scope)} />
              <span>
                <span className="block text-sm font-semibold">{l.scope === "organization" ? "Organization templates" : "My templates"}</span>
                <span className="block text-xs text-muted">
                  {l.templates.size} {l.templates.size === 1 ? "template" : "templates"}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" icon={Download} loading={busy} disabled={!lib || lib.templates.size === 0}>
            Download file
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Read a template file, see what is in it, and add the templates to a library you can change. */
export function ImportTemplatesDialog({ libraries, onClose, onDone }: { libraries: Library[]; onClose: () => void; onDone: (text: string) => void }) {
  const targets = libraries.filter((l) => l.canManage);
  const [pick, setPick] = useState(targets[0]?.scope ?? "personal");
  const [parsed, setParsed] = useState<{ templates: TemplateDef[]; rejected: { name: string; reason: string }[] } | null>(null);
  const [clash, setClash] = useState<"copy" | "skip">("copy");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lib = targets.find((l) => l.scope === pick);
  const taken = new Set([...(lib?.templates.values() ?? [])].map((t) => t.def.name.toLowerCase()));
  const clashes = (parsed?.templates ?? []).filter((t) => taken.has(t.name.toLowerCase())).length;
  const count = (parsed?.templates.length ?? 0) - (clash === "skip" ? clashes : 0);

  async function read(file: File | undefined) {
    setError(null);
    setParsed(null);
    if (!file) return;
    try {
      setParsed(parseTemplateFile(await file.text()));
    } catch (e) {
      setError(msg(e));
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!lib || !parsed) return;
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/template-transfers", { kind: "import", library: lib.scope, count });
      const { key, keyVersion } = newest(lib);
      const names = new Set(taken);
      let made = 0;
      for (const def of parsed.templates) {
        if (clash === "skip" && taken.has(def.name.toLowerCase())) continue;
        const name = freeName(def.name, names);
        names.add(name.toLowerCase());
        const id = crypto.randomUUID();
        await api("POST", `/vaults/${lib.vault.id}/templates`, { id, definitionCt: await encryptTemplate(key, keyVersion, id, 1, { ...def, name }) });
        made++;
      }
      onDone(`Imported ${made} ${made === 1 ? "template" : "templates"} into ${lib.scope === "organization" ? "the organization's templates" : "your templates"}.`);
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Import templates" description="From a file exported here. Only field layouts are read." onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <label className="block space-y-1.5">
          <span className="text-[13px] font-semibold">Template file</span>
          <input type="file" accept="application/json,.json" onChange={(e) => void read(e.target.files?.[0])} className="block w-full text-sm" />
        </label>
        {parsed && (
          <>
            {targets.length > 1 && (
              <fieldset className="flex flex-wrap gap-2">
                <legend className="mb-1.5 text-[13px] font-semibold">Import into</legend>
                {targets.map((l) => (
                  <label key={l.scope} className={choiceClass(pick === l.scope)}>
                    <input type="radio" name="into" className="mt-1 accent-brand" checked={pick === l.scope} onChange={() => setPick(l.scope)} />
                    <span className="text-sm font-semibold">{l.scope === "organization" ? "Organization templates" : "My templates"}</span>
                  </label>
                ))}
              </fieldset>
            )}
            <ul aria-label="Templates in the file" className="max-h-64 divide-y divide-line overflow-auto rounded-xl bg-raised/60 px-3">
              {parsed.templates.map((t, i) => (
                <li key={i} className="flex items-center gap-2 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate font-medium">{t.name}</span>
                  <span className="text-xs text-muted">
                    {t.fields.length} {t.fields.length === 1 ? "field" : "fields"}
                  </span>
                  {taken.has(t.name.toLowerCase()) && <Badge tone="warn">{clash === "skip" ? "skipped: name in use" : `as "${freeName(t.name, taken)}"`}</Badge>}
                </li>
              ))}
              {parsed.rejected.map((r, i) => (
                <li key={`x${i}`} className="flex items-center gap-2 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate text-muted line-through">{r.name}</span>
                  <Badge tone="danger">{r.reason}</Badge>
                </li>
              ))}
            </ul>
            {clashes > 0 && (
              <fieldset className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                <legend className="mb-1.5 text-[13px] font-semibold">
                  {clashes} {clashes === 1 ? "name is" : "names are"} already used
                </legend>
                <label className="flex items-center gap-2">
                  <input type="radio" name="clash" className="accent-brand" checked={clash === "copy"} onChange={() => setClash("copy")} /> Import as a copy with a new name
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="clash" className="accent-brand" checked={clash === "skip"} onChange={() => setClash("skip")} /> Skip them
                </label>
              </fieldset>
            )}
          </>
        )}
        {!targets.length && <p className="text-sm text-muted">You cannot change any template library.</p>}
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" icon={Upload} loading={busy} disabled={!lib || !parsed || count === 0}>
            {count ? `Import ${count} ${count === 1 ? "template" : "templates"}` : "Import"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
