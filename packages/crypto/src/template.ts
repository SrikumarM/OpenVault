import { decodePayload, unwrap, wrap } from "./aead";
import { fromUtf8, utf8 } from "./encoding";

/**
 * Item templates: a user-defined list of fields. The whole definition (name included) is encrypted under the vault
 * key, so the server never learns what fields an organization keeps. Items refer to a template by id only.
 *
 * People keep templates in template libraries (vaults of their own: a personal one and the organization's). Using one
 * in a vault stores a copy there, under that vault's key, so everyone who opens the vault can read its items' fields.
 * The copy remembers where it came from (`source`), so the next item reuses it until the library template changes.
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
  /**
   * Offer the password generator on this field. Password fields always have it; for a text field it is a choice of its
   * own, apart from being hidden.
   */
  generator?: boolean;
  default?: string;
  /** For `select`. */
  options?: string[];
  help?: string;
}

/** Where a copy in a vault came from: a library, a template in it, and that template's revision. */
export interface TemplateSource {
  libraryId: string;
  templateId: string;
  revision: number;
}

export interface TemplateDef {
  name: string;
  fields: TemplateField[];
  /** Set on copies kept in a vault. */
  source?: TemplateSource;
  /** Set on library templates brought over from a vault's own templates (before libraries existed). */
  origin?: string;
}

export const MAX_TEMPLATE_FIELDS = 40;

/** Whether a field offers the password generator: always for password fields, by choice for text fields. */
export const hasGenerator = (f: TemplateField): boolean => f.kind === "password" || (f.kind === "text" && !!f.generator);
const FIELD_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Returns the first problem with a definition, or null. The server cannot check this (it cannot read it), so the client must. */
export function validateTemplate(def: TemplateDef): string | null {
  const name = def.name.trim();
  if (name.length < 1 || name.length > 80) return "Give the template a name (up to 80 characters).";
  if (def.fields.length < 1) return "Add at least one field.";
  if (def.fields.length > MAX_TEMPLATE_FIELDS) return `A template can have at most ${MAX_TEMPLATE_FIELDS} fields.`;
  if (def.source && (typeof def.source.libraryId !== "string" || typeof def.source.templateId !== "string" || !Number.isInteger(def.source.revision))) return "The template copy is damaged.";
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
    if (f.generator !== undefined && typeof f.generator !== "boolean") return `"${label}" has an invalid generator setting.`;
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

/** The copy of a library template for use in a vault: same fields, plus where it came from. */
export const snapshotTemplate = (def: TemplateDef, source: TemplateSource): TemplateDef => ({ name: def.name, fields: def.fields, source });

/** The vault's copy of this library template at this revision, if one was made already. */
export function findSnapshot<T extends { id: string; def: TemplateDef }>(vaultTemplates: Iterable<T>, source: TemplateSource): T | null {
  for (const t of vaultTemplates) {
    const s = t.def.source;
    if (s && s.libraryId === source.libraryId && s.templateId === source.templateId && s.revision === source.revision) return t;
  }
  return null;
}

/** Random-looking but short key for a new field. */
export const newFieldId = (): string => "f" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Templates that come with the app, ready to use in any vault without creating anything. Field keys are fixed, so
 * copies made in vaults line up; bump `revision` when one changes, so new items get the new copy and old items keep
 * theirs. They live in the code, not in a library: nobody can edit them, but they can be duplicated and changed.
 */
export interface BuiltinTemplate {
  id: string;
  revision: number;
  def: TemplateDef;
}

const f = (id: string, label: string, kind: FieldKind, extra: Partial<TemplateField> = {}): TemplateField => ({ id, label, kind, ...(kind === "password" ? { sensitive: true } : {}), ...extra });

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    id: "server",
    revision: 1,
    def: { name: "Server", fields: [f("hostname", "Hostname", "text"), f("ip", "IP address", "text"), f("os", "Operating system", "text"), f("username", "Username", "text"), f("password", "Password", "password"), f("url", "Admin URL", "url")] },
  },
  {
    id: "database",
    revision: 1,
    def: {
      name: "Database",
      fields: [
        f("type", "Database type", "select", { options: ["PostgreSQL", "MySQL", "SQL Server", "Oracle", "MongoDB", "Redis", "Other"], default: "PostgreSQL" }),
        f("host", "Host", "text"),
        f("port", "Port", "number"),
        f("database", "Database", "text"),
        f("username", "Username", "text"),
        f("password", "Password", "password"),
      ],
    },
  },
  {
    id: "ssh-key",
    revision: 1,
    def: { name: "SSH key", fields: [f("host", "Host", "text"), f("username", "Username", "text"), f("public", "Public key", "textarea"), f("private", "Private key", "textarea", { sensitive: true }), f("passphrase", "Passphrase", "password")] },
  },
  {
    id: "api-key",
    revision: 1,
    def: { name: "API key", fields: [f("service", "Service URL", "url"), f("keyid", "Key ID", "text"), f("secret", "Secret", "password"), f("scopes", "Scopes", "text")] },
  },
  { id: "secure-note", revision: 1, def: { name: "Secure note", fields: [f("note", "Note", "textarea", { sensitive: true })] } },
  {
    id: "payment-card",
    revision: 1,
    def: {
      name: "Payment card",
      fields: [f("holder", "Cardholder", "text"), f("number", "Card number", "text", { sensitive: true }), f("expiry", "Expiry (MM/YY)", "text"), f("cvc", "Security code", "password"), f("pin", "PIN", "password")],
    },
  },
  {
    id: "identity",
    revision: 1,
    def: { name: "Identity", fields: [f("name", "Full name", "text"), f("email", "Email", "email"), f("phone", "Phone", "text"), f("birth", "Date of birth", "date"), f("document", "Document number", "text", { sensitive: true })] },
  },
  {
    id: "wifi",
    revision: 1,
    def: { name: "Wi-Fi network", fields: [f("ssid", "Network name", "text"), f("password", "Password", "password"), f("security", "Security", "select", { options: ["WPA3", "WPA2", "WPA", "Open"], default: "WPA2" })] },
  },
  {
    id: "license",
    revision: 1,
    def: { name: "Software licence", fields: [f("product", "Product", "text"), f("key", "Licence key", "text", { sensitive: true }), f("licensee", "Licensed to", "text"), f("email", "Registered email", "email")] },
  },
];

/** The library id under which built-in templates are referred to (they have no vault). */
export const BUILTIN_LIBRARY_ID = "builtin";

/** Starting points: the built-in templates, as field lists to copy into a new template. */
export const STARTER_TEMPLATES: { name: string; fields: Omit<TemplateField, "id">[] }[] = BUILTIN_TEMPLATES.map((t) => ({ name: t.def.name, fields: t.def.fields.map(({ id: _id, ...rest }) => rest) }));
