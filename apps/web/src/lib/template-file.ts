import { FIELD_KINDS, validateTemplate, type TemplateDef, type TemplateField } from "@pm/crypto";

/** A file of templates: field layouts only, never anything typed into an item. */
export interface TemplateFile {
  format: "open-vault-templates";
  version: 1;
  exportedAt: string;
  templates: { name: string; fields: TemplateField[] }[];
}

export const MAX_TEMPLATES_PER_FILE = 200;
export const MAX_TEMPLATE_FILE_BYTES = 1024 * 1024;

/** What goes into the file: the name and the fields. Where a template came from (its library, a vault copy) stays out. */
export function toTemplateFile(defs: TemplateDef[]): TemplateFile {
  return { format: "open-vault-templates", version: 1, exportedAt: new Date().toISOString(), templates: defs.map((d) => ({ name: d.name, fields: d.fields.map(cleanField) })) };
}

/** Only the known parts of a field, with the right types; anything else in a file is dropped. */
function cleanField(f: TemplateField): TemplateField {
  const out: TemplateField = { id: String(f.id), label: String(f.label), kind: f.kind };
  if (f.required) out.required = true;
  if (f.sensitive || f.kind === "password") out.sensitive = true;
  if (f.generator && f.kind === "text") out.generator = true;
  if (typeof f.default === "string" && f.default) out.default = f.default;
  if (f.kind === "select" && Array.isArray(f.options)) out.options = f.options.filter((o): o is string => typeof o === "string");
  if (typeof f.help === "string" && f.help) out.help = f.help;
  return out;
}

/** Reads a template file. Templates that are not valid are listed with the reason, the rest can be imported. */
export function parseTemplateFile(text: string): { templates: TemplateDef[]; rejected: { name: string; reason: string }[] } {
  if (text.length > MAX_TEMPLATE_FILE_BYTES) throw new Error("The file is too large for a template file.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("This is not a template file (it is not JSON).");
  }
  const file = raw as Partial<TemplateFile>;
  if (!file || file.format !== "open-vault-templates" || file.version !== 1 || !Array.isArray(file.templates)) throw new Error("This is not a template file exported from Open Vault.");
  if (file.templates.length > MAX_TEMPLATES_PER_FILE) throw new Error(`A file can hold at most ${MAX_TEMPLATES_PER_FILE} templates.`);
  const templates: TemplateDef[] = [];
  const rejected: { name: string; reason: string }[] = [];
  for (const t of file.templates as unknown[]) {
    const name = t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string" ? (t as { name: string }).name : "(no name)";
    const fields = t && typeof t === "object" && Array.isArray((t as { fields?: unknown }).fields) ? ((t as { fields: unknown[] }).fields as TemplateField[]) : null;
    if (!fields || !fields.every((f) => f && typeof f === "object" && typeof f.id === "string" && typeof f.label === "string" && FIELD_KINDS.includes(f.kind))) {
      rejected.push({ name, reason: "Its fields cannot be read." });
      continue;
    }
    const def: TemplateDef = { name: name.trim(), fields: fields.map(cleanField) };
    const problem = validateTemplate(def);
    if (problem) rejected.push({ name, reason: problem });
    else templates.push(def);
  }
  return { templates, rejected };
}

/** "Server" is taken: "Server (2)", then "Server (3)"… */
export function freeName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) {
    const next = `${name} (${i})`;
    if (!taken.has(next.toLowerCase())) return next;
  }
}
