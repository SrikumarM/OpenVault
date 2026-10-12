"use client";

import type { OpenedVault } from "@pm/crypto";
import { LayoutTemplate } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { api, ApiError } from "@/lib/api";
import type { VaultData } from "@/lib/items";
import { templateIdInVault, useLibraries, type LibraryTemplate, type TemplateChoice, type TemplateScope } from "@/lib/libraries";
import { Modal } from "./modal";
import { Button, ErrorText, inputClass } from "./ui";

/** What a picker can hold: a template choice, or "follow the folder above / the vault" (folders only). */
export type PickerValue = TemplateChoice | { kind: "inherit" };

const GROUPS: [TemplateScope, string][] = [
  ["builtin", "Built-in"],
  ["personal", "My templates"],
  ["organization", "Organization"],
];

export const pickerKey = (v: PickerValue): string =>
  v.kind === "inherit" ? "inherit" : v.kind === "login" ? "login" : v.kind === "vault" ? `vault:${v.id}` : `lib:${v.template.libraryId}:${v.template.id}`;

/**
 * The template a vault or folder points at (a copy kept in the vault), shown as the library template it came from
 * when that is still around, so the picker offers the same entry people pick elsewhere.
 */
export function choiceForAssigned(templateId: string | null | undefined, data: VaultData, find: (libraryId: string, id: string) => LibraryTemplate | null): TemplateChoice {
  if (!templateId) return { kind: "login" };
  const copy = data.templates.get(templateId);
  if (!copy) return { kind: "login" };
  const src = copy.def.source;
  const lib = src ? find(src.libraryId, src.templateId) : null;
  return lib ? { kind: "library", template: lib } : { kind: "vault", id: templateId };
}

/** One select for every place a template is chosen: built-in templates, yours, the organization's. */
export function TemplateSelect({
  label,
  value,
  onChange,
  data,
  inherit,
  hint,
}: {
  label: string;
  value: PickerValue;
  onChange: (v: PickerValue) => void;
  /** The vault's own copies, to show one that no longer matches a library template. */
  data?: VaultData;
  /** Offer "follow the parent" with this label (folders). */
  inherit?: string;
  hint?: string;
}) {
  const libs = useLibraries();
  const id = useId();
  const key = pickerKey(value);
  const current = value.kind === "vault" ? data?.templates.get(value.id) : undefined;
  return (
    <div className="space-y-1.5">
      {/* A label pointing at the select (not wrapping it), so the options' text is not part of its name. */}
      <label htmlFor={id} className="block text-[13px] font-semibold text-ink">
        {label}
      </label>
      <select
        id={id}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className={inputClass}
        value={key}
        onChange={(e) => {
          const k = e.target.value;
          if (k === "inherit") return onChange({ kind: "inherit" });
          if (k === "login") return onChange({ kind: "login" });
          if (k.startsWith("vault:")) return onChange({ kind: "vault", id: k.slice(6) });
          const [, libraryId, id] = k.split(":");
          const t = libs.find(libraryId!, id!);
          if (t) onChange({ kind: "library", template: t });
        }}
      >
        {inherit && <option value="inherit">{inherit}</option>}
        <option value="login">Login: username, password, website</option>
        {current && <option value={key}>{current.def.name} (current copy)</option>}
        {GROUPS.map(([scope, title]) => {
          const list = libs.templates.filter((t) => t.scope === scope);
          return list.length ? (
            <optgroup key={scope} label={title}>
              {list.map((t) => (
                <option key={`${t.libraryId}:${t.id}`} value={`lib:${t.libraryId}:${t.id}`}>
                  {t.def.name}: {t.def.fields.slice(0, 3).map((f) => f.label.toLowerCase()).join(", ")}
                </option>
              ))}
            </optgroup>
          ) : null;
        })}
      </select>
      {hint && (
        <span id={`${id}-hint`} className="block text-xs text-muted">
          {hint}
        </span>
      )}
    </div>
  );
}

/** Turns a picker value into what the server stores for a vault or folder: the id of the vault's copy, or nothing. */
export async function assignedTemplateId(v: PickerValue, vault: OpenedVault, data: VaultData): Promise<string | null> {
  if (v.kind === "inherit" || v.kind === "login") return null;
  return templateIdInVault(v, vault, data);
}

/**
 * "Template for new items" of a vault or a folder: what the New button and the item form start with there. Items that
 * exist keep their own fields, so this can change at any time.
 */
export function DefaultTemplateDialog({
  target,
  vault,
  data,
  current,
  inherit,
  onClose,
  onSaved,
}: {
  target: { kind: "vault" } | { kind: "folder"; id: string; name: string };
  vault: OpenedVault;
  data: VaultData;
  current: PickerValue;
  inherit?: string;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const [value, setValue] = useState<PickerValue>(current);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const templateId = await assignedTemplateId(value, vault, data);
      await api("PUT", target.kind === "vault" ? `/vaults/${vault.id}/template` : `/folders/${target.id}/template`, { templateId });
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the template");
      setBusy(false);
    }
  }

  return (
    <Modal
      title={target.kind === "vault" ? "Template for new items" : `Template for new items in "${target.name}"`}
      description={
        target.kind === "vault"
          ? `Offered first when you add an item to ${vault.meta.name}, unless a folder has its own.`
          : "Offered first when you add an item to this folder or a folder inside it that has no template of its own."
      }
      size="sm"
      onClose={onClose}
    >
      <form onSubmit={save} className="space-y-4">
        <TemplateSelect label="Template" value={value} onChange={setValue} data={data} inherit={inherit} />
        <p className="flex items-start gap-2 rounded-xl bg-raised px-3 py-2.5 text-xs text-muted">
          <LayoutTemplate className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          Items already here keep their fields. You can still pick another template for any new item.
        </p>
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy} loading={busy}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}
