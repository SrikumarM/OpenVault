/** Minimal RFC 4180 reader/writer. Quoted fields may contain commas, quotes and line breaks. */

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

export const toCsv = (rows: string[][]): string =>
  rows.map((r) => r.map((v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(",")).join("\r\n");

const ALIASES: Record<string, string[]> = {
  title: ["title", "name", "login_name", "account"],
  username: ["username", "login_username", "user", "login", "email"],
  password: ["password", "login_password", "pass"],
  url: ["url", "login_uri", "website", "web site", "uri"],
  notes: ["notes", "note", "extra", "comments"],
};

/** Maps a header row from common password-manager exports (Bitwarden, Chrome, KeePass, 1Password CSV) to our fields. */
export function mapColumns(header: string[]): Record<string, number> {
  const lower = header.map((h) => h.trim().toLowerCase());
  const out: Record<string, number> = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    const at = lower.findIndex((h) => names.includes(h));
    if (at >= 0) out[field] = at;
  }
  return out;
}
