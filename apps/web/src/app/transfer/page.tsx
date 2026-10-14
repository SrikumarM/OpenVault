"use client";

import { decryptExport, encryptExport, encryptItem, type EncryptedExport, type OpenedVault } from "@pm/crypto";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeftRight, Plus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CreateVaultButton } from "@/components/vault-nav";
import { Button, Card, EmptyState, ErrorText, Field, Notice, PageHeader, inputClass } from "@/components/ui";
import { VaultDetailsDialog } from "@/components/vault-dialogs";
import { api, ApiError } from "@/lib/api";
import { mapColumns, parseCsv, toCsv } from "@/lib/csv";
import { fromLoginRecord, loadVaultData, toLoginRecord, type LoginRecord } from "@/lib/items";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";

const FIELDS: (keyof LoginRecord)[] = ["title", "username", "password", "url", "notes"];

/** Every live item flattened to the classic columns, so templates export as ordinary logins. */
async function exportRecords(vault: OpenedVault): Promise<LoginRecord[]> {
  const d = await loadVaultData(vault);
  return [...d.items.values()].map((r) => toLoginRecord(r, r.templateId ? (d.templates.get(r.templateId)?.def ?? null) : null));
}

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
  const { status, activeVault, vaults } = useSession();
  // Import into, and export from, the vault picked here (the one open in the vault page to start with).
  const [vaultId, setVaultId] = useState<string | null>(null);
  const vault = vaults.find((v) => v.id === vaultId) ?? activeVault;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const { run: confirmed } = useStepUp();

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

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
      const items = await exportRecords(vault!);
      await api("POST", `/vaults/${vault!.id}/transfers`, { kind: "export_encrypted", count: items.length });
      const file = await encryptExport(pw, { vault: vault!.meta.name, items });
      download("vault-export.pmx.json", "application/json", JSON.stringify(file));
      return `Exported ${items.length} items. Keep the password: without it the file cannot be opened.`;
    });
  };

  const exportPlain = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return run(async () => {
      const items = await exportRecords(vault!);
      // Always "are you sure?"; the account password too when it is due (the server wants a fresh one for this).
      const ok = await confirmed(() => api("POST", `/vaults/${vault!.id}/transfers`, { kind: "export_plaintext", count: items.length }), {
        confirm: true,
        destructive: true,
        title: "Download every password in readable form?",
        message: `${items.length} items from "${vault!.meta.name}" go into a plain CSV file. Anyone who gets the file can read them.`,
        confirmLabel: "Download CSV",
      });
      if (ok === CANCELLED) return "Nothing was exported.";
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
      let records: LoginRecord[];
      if (file.name.endsWith(".json")) {
        const dec = await decryptExport<{ items: LoginRecord[] }>(String(f.get("password")), JSON.parse(text) as EncryptedExport).catch(() => {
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
      // When the vault has a default template, imported logins are spread over its fields.
      const tpl = vault!.templateId ? ((await loadVaultData(vault!)).templates.get(vault!.templateId)?.def ?? null) : null;
      let done = 0;
      let failed = 0;
      for (const rec of records) {
        const id = crypto.randomUUID();
        try {
          const enc = await encryptItem(vk, keyVersion, id, 1, fromLoginRecord(rec, tpl));
          await api("POST", `/vaults/${vault!.id}/items`, { id, type: tpl ? "custom" : "login", folderId: null, templateId: tpl ? vault!.templateId : null, ...enc });
          done++;
        } catch {
          failed++;
        }
      }
      return `Imported ${done} items${failed ? `, ${failed} failed` : ""}.`;
    });
  };

  if (status !== "unlocked") return null;
  // Someone without a vault of their own (and none shared) still gets the page: it says what to do instead of nothing.
  if (!vault)
    return (
      <AppShell>
        <PageHeader title="Import and export" subtitle="Move logins in from another manager, or take an encrypted copy out." />
        <EmptyState icon={ArrowLeftRight} title="You don't have a vault yet">
          <p>Import puts logins into one of your vaults, and export copies one out. Create a vault first.</p>
          <CreateVaultButton className="mt-4" onClick={() => setCreating(true)} />
        </EmptyState>
        {creating && <VaultDetailsDialog onClose={() => setCreating(false)} onSaved={(id) => setVaultId(id)} />}
      </AppShell>
    );
  return (
    <AppShell>
      <PageHeader title="Import and export" subtitle="Move logins in from another manager, or take an encrypted copy out." />
      <label className="flex max-w-md items-center gap-3 text-sm">
        <span className="shrink-0 font-medium">Vault</span>
        <select aria-label="Vault to import into and export from" value={vault.id} onChange={(e) => setVaultId(e.target.value)} className={inputClass}>
          {vaults.map((v) => (
            <option key={v.id} value={v.id}>
              {v.meta.name}
              {v.owner === false ? ` (shared by ${v.ownerEmail ?? "someone else"})` : ""}
            </option>
          ))}
        </select>
      </label>
      <ErrorText error={error} />
      {notice && (
        <Notice tone="ok">{notice}</Notice>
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
          <Field name="password" type="password" label="Export password" required minLength={12} autoComplete="new-password" hint="Separate from your account password. Needed to open the file." />
          <Button type="submit" disabled={busy}>
            Download encrypted file
          </Button>
        </form>
      </Card>

      <Card title="Export (plain CSV)">
        <form onSubmit={exportPlain} className="space-y-3">
          <p className="text-sm text-danger">This file contains every password in readable form. Only use it to move to another tool, then delete it.</p>
          <Button type="submit" variant="danger" disabled={busy}>
            Download unencrypted CSV
          </Button>
        </form>
      </Card>
    </AppShell>
  );
}
