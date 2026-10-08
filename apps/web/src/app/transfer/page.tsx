"use client";

import { decryptExport, deriveLoginAuthKey, encryptExport, encryptItem, type EncryptedExport, type LoginKeys, type OpenedVault } from "@pm/crypto";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { mapColumns, parseCsv, toCsv } from "@/lib/csv";
import { fetchItems, type LoginData } from "@/lib/items";
import { useSession } from "@/lib/session";

const FIELDS: (keyof LoginData)[] = ["title", "username", "password", "url", "notes"];

function download(name: string, mime: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : "Something went wrong");

export default function Transfer() {
  const router = useRouter();
  const { status, vaults } = useSession();
  const [vault, setVault] = useState<OpenedVault | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  useEffect(() => {
    if (!vault && vaults[0]) setVault(vaults[0]);
  }, [vault, vaults]);

  async function run(fn: () => Promise<string>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }

  const exportEncrypted = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      const pw = String(f.get("password"));
      if (pw.length < 12) throw new Error("Use at least 12 characters for the export password.");
      const items = [...(await fetchItems(vault!)).values()].map((r) => r.data);
      await api("POST", `/vaults/${vault!.id}/transfers`, { kind: "export_encrypted", count: items.length });
      const file = await encryptExport(pw, { vault: vault!.meta.name, items });
      download("vault-export.pmx.json", "application/json", JSON.stringify(file));
      return `Exported ${items.length} items. Keep the password: without it the file cannot be opened.`;
    });
  };

  const exportPlain = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      const keys = await api<LoginKeys>("GET", "/auth/keys");
      await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(String(f.get("password")), keys.kdfSalt, keys.kdfParams) });
      const items = [...(await fetchItems(vault!)).values()].map((r) => r.data);
      await api("POST", `/vaults/${vault!.id}/transfers`, { kind: "export_plaintext", count: items.length });
      download("vault-export.csv", "text/csv", toCsv([FIELDS as string[], ...items.map((i) => FIELDS.map((k) => i[k]))]));
      return `Exported ${items.length} items as UNENCRYPTED CSV. Delete the file when you are done with it.`;
    });
  };

  const importFile = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    return run(async () => {
      const file = f.get("file") as File;
      if (!file || file.size === 0) throw new Error("Choose a file.");
      if (file.size > 20 * 1024 * 1024) throw new Error("File is too large.");
      const text = await file.text();
      let records: LoginData[];
      if (file.name.endsWith(".json")) {
        const dec = await decryptExport<{ items: LoginData[] }>(String(f.get("password")), JSON.parse(text) as EncryptedExport).catch(() => {
          throw new Error("Wrong password or damaged file.");
        });
        records = dec.items;
      } else {
        const [header, ...body] = parseCsv(text);
        const cols = mapColumns(header ?? []);
        if (cols.password === undefined && cols.title === undefined) throw new Error("Could not recognise the columns. Expected title/name, username, password, url, notes.");
        records = body.map((r) => ({
          title: r[cols.title ?? -1] || r[cols.url ?? -1] || "Untitled",
          username: r[cols.username ?? -1] ?? "",
          password: r[cols.password ?? -1] ?? "",
          url: r[cols.url ?? -1] ?? "",
          notes: r[cols.notes ?? -1] ?? "",
        }));
      }
      if (records.length === 0) throw new Error("The file contains no items.");
      if (records.length > 5000) throw new Error("At most 5000 items per import.");
      await api("POST", `/vaults/${vault!.id}/transfers`, { kind: "import", count: records.length });
      const keyVersion = Math.max(...vault!.keys.keys());
      const vk = vault!.keys.get(keyVersion)!;
      let done = 0;
      let failed = 0;
      for (const rec of records) {
        const id = crypto.randomUUID();
        try {
          const enc = await encryptItem(vk, keyVersion, id, 1, { title: rec.title, username: rec.username, password: rec.password, url: rec.url, notes: rec.notes });
          await api("POST", `/vaults/${vault!.id}/items`, { id, type: "login", folderId: null, ...enc });
          done++;
        } catch {
          failed++;
        }
      }
      return `Imported ${done} items${failed ? `, ${failed} failed` : ""}.`;
    });
  };

  if (status !== "unlocked" || !vault) return null;
  return (
    <div className="mx-auto max-w-2xl space-y-4 p-4">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Import and export</h1>
        <Link href="/vault" className="text-sm underline">
          Back to vault
        </Link>
      </header>
      <ErrorText error={error} />
      {notice && (
        <p role="status" className="rounded-md border border-line bg-panel p-3 text-sm">
          {notice}
        </p>
      )}

      <Card title="Import">
        <form onSubmit={importFile} className="space-y-3">
          <p className="text-sm text-muted">CSV from another password manager (title/name, username, password, url, notes) or a file exported here.</p>
          <input name="file" type="file" accept=".csv,.json" required className="text-sm" />
          <Field name="password" type="password" label="Export password (only for .json files)" autoComplete="off" />
          <Button type="submit" disabled={busy}>
            Import
          </Button>
        </form>
      </Card>

      <Card title="Export (encrypted)">
        <form onSubmit={exportEncrypted} className="space-y-3">
          <Field name="password" type="password" label="Export password" required minLength={12} autoComplete="new-password" hint="Separate from your master password. Needed to open the file." />
          <Button type="submit" disabled={busy}>
            Download encrypted file
          </Button>
        </form>
      </Card>

      <Card title="Export (plain CSV)">
        <form onSubmit={exportPlain} className="space-y-3">
          <p className="text-sm text-danger">This file contains every password in readable form. Only use it to move to another tool, then delete it.</p>
          <Field name="password" type="password" label="Master password" required autoComplete="current-password" />
          <Button type="submit" variant="danger" disabled={busy}>
            Download unencrypted CSV
          </Button>
        </form>
      </Card>
    </div>
  );
}
