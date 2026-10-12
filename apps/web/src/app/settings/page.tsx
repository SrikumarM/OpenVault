"use client";

import { REGISTRATION_METHODS } from "@pm/validation";
import { Building2, CircleUserRound, Shapes, SlidersHorizontal, UserPlus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AppShell } from "@/components/app-shell";
import { Button, Card, ErrorText, Notice, PageHeader, TabStrip } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { useCan } from "@/lib/manifest";
import { AutoLockCard } from "./autolock";
import { IconsCard } from "./icons";
import { EscrowAdminCard } from "./escrow";

const LABELS: Record<string, string> = {
  admin_created: "Admin-created accounts",
  invite: "Invitations",
  open: "Open self-registration",
};

type Tab = "preferences" | "organization" | "icons";
/** Tabs this page used to have, now in Your account. Old links still land in the right place. */
const MOVED = ["security", "sessions", "recovery"];

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

/**
 * Settings: this browser's preferences and, for administrators, the organization's policy. Your own sign-in security
 * (passkeys, two-step verification, sessions, password, recovery) is in Your account, the own-scope page.
 */
export default function Settings() {
  const router = useRouter();
  const { status } = useSession();
  const { run } = useStepUp();
  const [methods, setMethods] = useState<string[]>([]);
  const [canAdmin, setCanAdmin] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("preferences");
  const canIcons = useCan("settings.action.icons");
  // A link can ask for a tab (?tab=); otherwise the last one used in this browser tab comes back.
  useEffect(() => {
    let t: string | null = new URLSearchParams(window.location.search).get("tab");
    if (t && MOVED.includes(t)) return router.replace("/account");
    try {
      t ??= window.sessionStorage.getItem("pm.settings.tab");
    } catch {
      /* no storage */
    }
    if (t === "preferences" || t === "organization" || t === "icons") setTab(t);
  }, [router]);
  const choose = (t: Tab) => {
    setTab(t);
    try {
      window.sessionStorage.setItem("pm.settings.tab", t);
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  useEffect(() => {
    if (status !== "unlocked") return;
    api<{ methods: string[] }>("GET", "/settings/registration")
      .then((r) => setMethods(r.methods))
      .catch(() => setCanAdmin(false));
  }, [status]);

  async function saveMethods(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      const next = REGISTRATION_METHODS.filter((m) => f.get(m));
      if ((await run(() => api("PUT", "/settings/registration", { methods: next }))) === CANCELLED) return;
      setMethods(next);
      setNotice("Registration methods saved.");
    } catch (err) {
      setError(errMsg(err));
    }
  }

  if (status !== "unlocked") return null;

  const shown: Tab = (tab === "organization" && !canAdmin) || (tab === "icons" && !canIcons) ? "preferences" : tab;
  const tabs: (readonly [Tab, string, typeof Building2])[] = [["preferences", "Preferences", SlidersHorizontal]];
  if (canAdmin) tabs.push(["organization", "Organization", Building2]);
  if (canIcons) tabs.push(["icons", "Icons", Shapes]);

  return (
    <AppShell>
      <PageHeader title="Settings" subtitle="Preferences for this browser and, for administrators, the organization's policy." />
      <div className="surface flex flex-wrap items-center gap-3 p-4">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-brand-soft text-brand">
          <CircleUserRound className="h-[18px] w-[18px]" aria-hidden />
        </span>
        <p className="min-w-0 flex-1 text-sm">
          <span className="block font-semibold">Passkeys, two-step verification, sessions, password and recovery</span>
          <span className="block text-muted">They are about you, so they are in Your account.</span>
        </p>
        <Link href="/account" className="inline-flex h-10 items-center rounded-xl bg-panel px-4 text-sm font-semibold ring-1 ring-line transition hover:bg-raised">
          Open Your account
        </Link>
      </div>
      {tabs.length > 1 && <TabStrip label="Settings sections" tabs={tabs} value={shown} onChange={choose} />}
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}

      <div className="max-w-3xl space-y-5">
        <div hidden={shown !== "preferences"} className="space-y-5">
          <AutoLockCard canAdmin={canAdmin} />
        </div>

        {canAdmin && (
          <div hidden={shown !== "organization"} className="space-y-5">
            <Card title="Who can register">
              <form onSubmit={saveMethods} className="space-y-3">
                {REGISTRATION_METHODS.map((m) => (
                  <label key={m} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" name={m} defaultChecked={methods.includes(m)} key={methods.join() + m} /> {LABELS[m]}
                  </label>
                ))}
                <div className="flex flex-wrap items-center gap-3">
                  <Button type="submit">Save</Button>
                  <Link href="/access/users" className="inline-flex items-center gap-1.5 text-sm font-semibold text-brand hover:underline">
                    <UserPlus className="h-4 w-4" aria-hidden /> Add people in Users
                  </Link>
                </div>
              </form>
            </Card>
            <EscrowAdminCard />
          </div>
        )}

        {canIcons && (
          <div hidden={shown !== "icons"} className="space-y-5">
            <IconsCard />
          </div>
        )}
      </div>
    </AppShell>
  );
}
