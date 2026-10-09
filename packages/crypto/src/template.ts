import { decodePayload, unwrap, wrap } from "./aead";
import { fromUtf8, utf8 } from "./encoding";

/**
 * Item templates: a user-defined list of fields. The whole definition (name included) is encrypted under the vault
 * key, so the server never learns what fields an organization keeps. Items refer to a template by id only.
 */

export const FIELD_KINDS = ["text", "textarea", "password", "url", "email", "number", "date", "select", "checkbox"] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export interface TemplateField {
  /** Stable key for the value inside an item; never reused, so renaming a label does not lose data. */
  id: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  /** Hidden by default, masked in history, never shown in lists, never searched. Always true for password fields. */
  sensitive?: boolean;
  default?: string;
  /** For `select`. */
  options?: string[];
  help?: string;
}

export interface TemplateDef {
  name: string;
  fields: TemplateField[];
}

export const MAX_TEMPLATE_FIELDS = 40;
const FIELD_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Returns the first problem with a definition, or null. The server cannot check this (it cannot read it), so the client must. */
export function validateTemplate(def: TemplateDef): string | null {
  const name = def.name.trim();
  if (name.length < 1 || name.length > 80) return "Give the template a name (up to 80 characters).";
  if (def.fields.length < 1) return "Add at least one field.";
  if (def.fields.length > MAX_TEMPLATE_FIELDS) return `A template can have at most ${MAX_TEMPLATE_FIELDS} fields.`;
  const ids = new Set<string>();
  const labels = new Set<string>();
  for (const f of def.fields) {
    if (!FIELD_ID.test(f.id)) return "A field has an invalid key.";
    if (ids.has(f.id)) return "Two fields share a key.";
    ids.add(f.id);
    const label = f.label.trim();
    if (label.length < 1 || label.length > 60) return "Every field needs a label (up to 60 characters).";
    if (label.toLowerCase() === "title") return 'Every item already has a "Title" field.';
    if (labels.has(label.toLowerCase())) return `The label "${label}" is used twice.`;
    labels.add(label.toLowerCase());
    if (!FIELD_KINDS.includes(f.kind)) return "A field has an unknown type.";
    if (f.kind === "select") {
      const opts = (f.options ?? []).map((o) => o.trim()).filter(Boolean);
      if (opts.length < 1) return `"${label}" needs at least one choice.`;
      if (new Set(opts).size !== opts.length) return `"${label}" has a choice listed twice.`;
      if (f.default && !opts.includes(f.default)) return `The default for "${label}" is not one of its choices.`;
    }
  }
  return null;
}

const kid = (keyVersion: number) => `vk:${keyVersion}`;
const ctx = (id: string, revision: number) => ({ resourceType: "template", resourceId: id, revision });

/** Bound to the template id and revision, like folder names, so a stored definition cannot be moved or replayed. */
export const encryptTemplate = (vaultKey: Uint8Array, keyVersion: number, id: string, revision: number, def: TemplateDef): Promise<string> =>
  wrap(vaultKey, utf8(JSON.stringify(def)), kid(keyVersion), ctx(id, revision));

export async function decryptTemplate(keys: Map<number, Uint8Array>, t: { id: string; revision: number }, definitionCt: string): Promise<TemplateDef> {
  const keyVersion = Number(decodePayload(definitionCt).kid.split(":")[1]);
  const vk = keys.get(keyVersion);
  if (!vk) throw new Error("missing vault key version");
  return JSON.parse(fromUtf8(await unwrap(vk, definitionCt, ctx(t.id, t.revision)))) as TemplateDef;
}

/** Random-looking but short key for a new field. */
export const newFieldId = (): string => "f" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Starting points offered when creating a template. They are copied, never built in: once copied they are ordinary templates. */
export const STARTER_TEMPLATES: { name: string; fields: Omit<TemplateField, "id">[] }[] = [
  {
    name: "Login",
    fields: [
      { label: "Username", kind: "text" },
      { label: "Password", kind: "password", sensitive: true },
      { label: "Website", kind: "url" },
    ],
  },
  { name: "Secure note", fields: [{ label: "Note", kind: "textarea", sensitive: true }] },
  {
    name: "Payment card",
    fields: [
      { label: "Cardholder", kind: "text" },
      { label: "Number", kind: "text", sensitive: true },
      { label: "Expiry", kind: "text" },
      { label: "Security code", kind: "password", sensitive: true },
      { label: "PIN", kind: "password", sensitive: true },
    ],
  },
  {
    name: "Identity",
    fields: [
      { label: "Full name", kind: "text" },
      { label: "Email", kind: "email" },
      { label: "Phone", kind: "text" },
      { label: "Date of birth", kind: "date" },
      { label: "Document number", kind: "text", sensitive: true },
    ],
  },
  {
    name: "Wi-Fi network",
    fields: [
      { label: "Network name", kind: "text" },
      { label: "Password", kind: "password", sensitive: true },
      { label: "Security", kind: "select", options: ["WPA3", "WPA2", "WPA", "Open"], default: "WPA2" },
    ],
  },
  {
    name: "SSH key",
    fields: [
      { label: "Host", kind: "text" },
      { label: "User", kind: "text" },
      { label: "Private key", kind: "textarea", sensitive: true },
      { label: "Passphrase", kind: "password", sensitive: true },
    ],
  },
];
