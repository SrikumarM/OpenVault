"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Card } from "@/components/ui";
import { fetchItems, type ItemRow } from "@/lib/items";
import { useSession } from "@/lib/session";

const YEAR_MS = 365 * 24 * 3600 * 1000;

function isWeak(p: string): boolean {
  if (p.length < 12) return true;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  return classes < 3 || /^(.)\1+$/.test(p) || /password|qwerty|123456|letmein/i.test(p);
}

/** Everything here is computed in the browser after decryption; the server learns nothing about password quality. */
export default function Dashboard() {
  const router = useRouter();
  const { status, vaults } = useSession();
  const [rows, setRows] = useState<ItemRow[] | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);
  useEffect(() => {
    if (status !== "unlocked" || vaults.length === 0) return;
    Promise.all(vaults.map(fetchItems)).then((maps) => setRows(maps.flatMap((m) => [...m.values()])));
  }, [status, vaults]);

  if (status !== "unlocked") return null;
  const items = rows ?? [];
  const withPw = items.filter((r) => r.data.password);
  const counts = new Map<string, number>();
  withPw.forEach((r) => counts.set(r.data.password, (counts.get(r.data.password) ?? 0) + 1));
  const weak = withPw.filter((r) => isWeak(r.data.password));
  const reused = withPw.filter((r) => (counts.get(r.data.password) ?? 0) > 1);
  const old = withPw.filter((r) => Date.now() - new Date(r.updatedAt).getTime() > YEAR_MS);
  const noUrl = items.filter((r) => !r.data.url);

  const Block = ({ title, list, hint }: { title: string; list: ItemRow[]; hint: string }) => (
    <Card title={`${title} (${list.length})`}>
      <p className="mb-2 text-sm text-muted">{hint}</p>
      <ul className="space-y-1 text-sm">
        {list.slice(0, 10).map((r) => (
          <li key={r.id}>{r.data.title}</li>
        ))}
        {list.length === 0 && <li className="text-ok">None found.</li>}
        {list.length > 10 && <li className="text-muted">and {list.length - 10} more</li>}
      </ul>
    </Card>
  );

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Security overview</h1>
        <Link href="/vault" className="text-sm underline">
          Back to vault
        </Link>
      </header>
      {rows === null ? (
        <p className="text-sm text-muted">Analysing…</p>
      ) : (
        <>
          <p className="text-sm">{items.length} items checked in {vaults.length} vault(s).</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Block title="Weak passwords" list={weak} hint="Shorter than 12 characters or too simple." />
            <Block title="Reused passwords" list={reused} hint="The same password is used on several items." />
            <Block title="Not changed in a year" list={old} hint="Consider rotating these." />
            <Block title="Missing address" list={noUrl} hint="Items without a URL." />
          </div>
        </>
      )}
    </div>
  );
}
