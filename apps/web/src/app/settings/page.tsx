"use client";

import { FONTS, REGISTRATION_METHODS, SETTINGS, type SettingDef, type SettingSection } from "@pm/validation";
import { Building2, CircleUserRound, Database, House, Palette, Shapes, Shield, SlidersHorizontal, UserPlus, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "@/components/app-shell";
import { SectionLayout, SectionPanel } from "@/components/section-list";
import { Button, Card, ErrorText, Notice, PageHeader, inputClass } from "@/components/ui";
import { RetentionCard } from "@/app/audit/retention";
import { api, ApiError } from "@/lib/api";
import { applyLook, chooseDensity, chooseFont, currentBranding, readDensity, readFont, readThemeChoice, THEME_KEY, type Density, type ThemeChoice } from "@/lib/branding";
import { Picker } from "@/components/picker";
import { Scoped } from "./scope";
import { DEFAULT_LANDING, chooseLanding, readLanding } from "@/lib/landing";
import { useCan, useManifest, type ManifestNode } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { AutoLockCard, AutoLockLimit, BackgroundLockPolicy } from "./autolock";
import { EscrowAdminCard } from "./escrow";
import { IconsCard } from "./icons";
import { SettingRow, type SettingState } from "./setting-row";

const LABELS: Record<string, string> = {
  admin_created: "Admin-created accounts",
  invite: "Invitations",
  open: "Open self-registration",
};

type Section = "preferences" | SettingSection | "icons";
/** `tag`: who the section's settings apply to (only Preferences is yours alone). */
const SECTIONS: { key: Section; label: string; icon: LucideIcon; tag: string }[] = [
  { key: "preferences", label: "Preferences", icon: SlidersHorizontal, tag: "You" },
  { key: "organization", label: "Organization", icon: Building2, tag: "Org" },
  { key: "branding", label: "Branding and display", icon: Palette, tag: "Org" },
  { key: "security", label: "Security", icon: Shield, tag: "Org" },
  { key: "retention", label: "Data retention", icon: Database, tag: "Org" },
  { key: "icons", label: "Icons", icon: Shapes, tag: "Org" },
];
/** Old ?tab= links: these moved to Your account; "organization" and "icons" are sections here. */
const MOVED = ["security", "sessions", "recovery"];
/** Words that find the cards that are not registry settings. */
const CARD_WORDS: Record<string, [Section, string]> = {
  "auto-lock lock idle timeout": ["preferences", "autolock"],
  "theme light dark font typeface density compact appearance": ["preferences", "theme"],
  "start page landing home first page overview open on": ["preferences", "landing"],
  "register registration invitation join sign-up": ["organization", "registration"],
  "escrow recovery": ["organization", "escrow"],
  "auto-lock limit": ["security", "autolock-limit"],
  "background lock tab hidden away minimized": ["security", "background-lock"],
  "audit log retention purge forwarding events": ["retention", "audit"],
  "icons pictures library": ["icons", "icons"],
};

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

/**
 * Settings, as a list of sections: your own preferences for this browser, and the organization's settings for those
 * allowed to change them (each section follows its permission, through a role or a person's own rules). Your sign-in
 * security (passkeys, two-step verification, sessions, password, recovery) is in Your account.
 */
export default function Settings() {
  const router = useRouter();
  const { status } = useSession();
  const can = {
    organization: useCan("settings.action.organization"),
    registration: useCan("settings.action.registration"),
    escrow: useCan("settings.action.escrow"),
    branding: useCan("settings.action.branding"),
    security: useCan("settings.action.security"),
    retention: useCan("settings.action.retention"),
    icons: useCan("settings.action.icons"),
  };
  // Seeing a section without changing it (ADR-018): its rows show read-only.
  const sees = {
    organization: useCan("settings.action.view_organization"),
    branding: useCan("settings.action.view_branding"),
    security: useCan("settings.action.view_security"),
    retention: useCan("settings.action.view_retention"),
    icons: useCan("settings.action.view_icons"),
  };
  const [section, setSection] = useState<Section>("preferences");
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Map<string, SettingState>>(new Map());
  const [yourIp, setYourIp] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const visible = useMemo(
    () =>
      SECTIONS.filter((s) => {
        if (s.key === "preferences") return true;
        if (s.key === "organization") return can.organization || can.registration || can.escrow || sees.organization;
        return can[s.key] || sees[s.key];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [can.organization, can.registration, can.escrow, can.branding, can.security, can.retention, can.icons, sees.organization, sees.branding, sees.security, sees.retention, sees.icons],
  );

  // A link can ask for a section (?section=, or an old ?tab=); otherwise the last one used in this browser tab.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    let s: string | null = q.get("section") ?? q.get("tab");
    if (s && MOVED.includes(s) && !q.get("section")) return router.replace("/account");
    try {
      s ??= window.sessionStorage.getItem("pm.settings.section");
    } catch {
      /* no storage */
    }
    if (s && SECTIONS.some((x) => x.key === s)) setSection(s as Section);
  }, [router]);
  const choose = (s: Section) => {
    setSection(s);
    setQuery("");
    try {
      window.sessionStorage.setItem("pm.settings.section", s);
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ settings: SettingState[]; yourIp: string | null }>("GET", "/settings");
      setRows(new Map(r.settings.map((s) => [s.key, s])));
      setYourIp(r.yourIp);
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  if (status !== "unlocked") return null;

  const shown: Section = visible.some((s) => s.key === section) ? section : "preferences";
  const q = query.trim().toLowerCase();
  const defs = SETTINGS as readonly SettingDef[];
  const matches = (d: SettingDef) => !q || `${d.key} ${d.label} ${d.help}`.toLowerCase().includes(q);
  // settings that have a card of their own instead of a plain row
  const ownCard = new Set(["security.background_lock_minutes"]);
  const inSection = (s: Section) => defs.filter((d) => d.section === s && rows.has(d.key) && !ownCard.has(d.key) && matches(d));
  const cardShown = (id: string, s: Section) => (q ? Object.entries(CARD_WORDS).some(([words, [sec, card]]) => card === id && sec === s && (words.includes(q) || q.split(/\s+/).every((w) => words.includes(w)))) : shown === s);
  const sectionsToShow = q ? visible.map((s) => s.key) : [shown];

  const settingRows = (s: Section) =>
    inSection(s).map((d) => (
      <SettingRow key={d.key} def={d} state={rows.get(d.key)!} yourIp={yourIp} onSaved={(next) => setRows((m) => new Map(m).set(d.key, next))} />
    ));

  const results = sectionsToShow.map((s) => {
    const meta = SECTIONS.find((x) => x.key === s)!;
    const list = settingRows(s);
    const cards = [
      s === "preferences" && cardShown("theme", s) && (
        <Scoped key="theme" scope="you">
          <AppearancePreference />
        </Scoped>
      ),
      s === "preferences" && cardShown("landing", s) && (
        <Scoped key="landing" scope="you">
          <LandingPreference />
        </Scoped>
      ),
      s === "preferences" && cardShown("autolock", s) && (
        <Scoped key="autolock" scope="you">
          <AutoLockCard />
        </Scoped>
      ),
      s === "organization" && can.registration && cardShown("registration", s) && (
        <Scoped key="registration" scope="org">
          <RegistrationCard />
        </Scoped>
      ),
      s === "organization" && can.escrow && cardShown("escrow", s) && (
        <Scoped key="escrow" scope="org">
          <EscrowAdminCard />
        </Scoped>
      ),
      s === "security" && can.security && cardShown("autolock-limit", s) && (
        <Scoped key="autolock-limit" scope="org">
          <AutoLockLimit />
        </Scoped>
      ),
      s === "security" && can.security && cardShown("background-lock", s) && (
        <Scoped key="background-lock" scope="org">
          <BackgroundLockPolicy />
        </Scoped>
      ),
      s === "retention" && can.retention && cardShown("audit", s) && (
        <Scoped key="audit" scope="org">
          <RetentionCard />
        </Scoped>
      ),
      s === "icons" && cardShown("icons", s) && (
        <Scoped key="icons" scope="org">
          <IconsCard canManage={can.icons} />
        </Scoped>
      ),
    ].filter(Boolean);
    if (q && !list.length && !cards.length) return null;
    return (
      <div key={s} className="space-y-5">
        {list.length > 0 && (
          <SectionPanel title={meta.label} meta={`${list.length} ${list.length === 1 ? "setting" : "settings"}`}>
            {list}
          </SectionPanel>
        )}
        {cards}
      </div>
    );
  });
  const nothing = q && results.every((r) => r === null);

  return (
    <AppShell>
      <PageHeader title="Settings" subtitle="Your own preferences for this browser and, for those allowed, the organization's settings. Changes apply within seconds and are recorded in the audit log." />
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
      <ErrorText error={error} />
      <SectionLayout label="Settings sections" items={visible} value={q ? null : shown} onChange={choose} search={{ value: query, onChange: setQuery, placeholder: "Search settings" }}>
        {q && <p className="text-sm text-muted">Results for &ldquo;{query.trim()}&rdquo;</p>}
        {results}
        {nothing && <p className="surface p-6 text-sm text-muted">No setting matches. Try another word, like &ldquo;time zone&rdquo; or &ldquo;password&rdquo;.</p>}
      </SectionLayout>
    </AppShell>
  );
}

/** How the app looks for you, in this browser: theme (over the organization's default), font and density. */
function AppearancePreference() {
  const [choice, setChoice] = useState<ThemeChoice>("");
  const [font, setFont] = useState("atkinson");
  const [density, setDensity] = useState<Density>("comfortable");
  useEffect(() => {
    setChoice(readThemeChoice());
    setFont(readFont());
    setDensity(readDensity());
  }, []);
  const org = currentBranding().theme;
  const orgLabel = org === "auto" ? "Automatic" : org === "dark" ? "Dark" : "Light";
  function pick(v: ThemeChoice) {
    setChoice(v);
    try {
      if (v) window.localStorage.setItem(THEME_KEY, v);
      else window.localStorage.removeItem(THEME_KEY);
    } catch {
      /* applied, not remembered */
    }
    applyLook(currentBranding(), v);
  }
  return (
    <Card title="Appearance" icon={Palette}>
      <p className="-mt-2 mb-4 text-sm text-muted">Only for you, in this browser. Nobody else sees these changes.</p>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Theme in this browser</span>
          <select value={choice} onChange={(e) => pick(e.target.value as ThemeChoice)} className={inputClass}>
            <option value="">The organization&apos;s default ({orgLabel})</option>
            <option value="auto">Automatic (follows this device)</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Interface font</span>
          <Picker
            label="Interface font"
            searchPlaceholder="Search fonts"
            options={FONTS.map(([k, name, about]) => ({ value: k, label: name, hint: about, style: { fontFamily: k === "system" ? 'ui-sans-serif, system-ui, "Segoe UI", Roboto, Arial, sans-serif' : `var(--font-${k})`, fontSize: "15px" } }))}
            value={[font]}
            onChange={([k]) => {
              if (!k) return;
              setFont(k);
              chooseFont(k);
            }}
          />
        </div>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Density</span>
          <select
            value={density}
            onChange={(e) => {
              const d = e.target.value as Density;
              setDensity(d);
              chooseDensity(d);
            }}
            className={inputClass}
          >
            <option value="comfortable">Comfortable</option>
            <option value="compact">Compact (smaller fields, buttons and rows)</option>
          </select>
        </label>
      </div>
    </Card>
  );
}

/** The pages in the person's menu, in menu order, with the group they sit in. */
function menuPages(nodes: ManifestNode[], group = ""): { route: string; label: string }[] {
  return nodes.flatMap((n) => {
    if (n.type !== "MENU" && n.type !== "SUBMENU") return [];
    // "Vault" is the vault opened last; Your account is reached from who you are
    const own = n.route && n.key !== "account" ? [{ route: n.route, label: n.key === "vault" ? "The vault you opened last" : group ? `${group} › ${n.label}` : n.label }] : [];
    return [...own, ...menuPages(n.children, n.route ? group : n.label)];
  });
}

/** The page the app opens on after sign-in and unlock, in this browser. */
function LandingPreference() {
  const { nodes } = useManifest();
  const [route, setRoute] = useState(DEFAULT_LANDING);
  useEffect(() => setRoute(readLanding()), []);
  const pages = menuPages(nodes);
  const known = pages.some((p) => p.route === route);
  return (
    <Card title="Start page" icon={House}>
      <p className="-mt-2 mb-4 text-sm text-muted">Where the app opens after you sign in or unlock, in this browser. Overview unless you pick another.</p>
      <label className="block max-w-sm space-y-1.5">
        <span className="text-sm font-medium">Open on</span>
        <select
          value={route}
          onChange={(e) => {
            setRoute(e.target.value);
            chooseLanding(e.target.value);
          }}
          className={inputClass}
        >
          {!known && <option value={route}>{route === DEFAULT_LANDING ? "Overview" : route}</option>}
          {pages.map((p) => (
            <option key={p.route} value={p.route}>
              {p.label}
              {p.route === DEFAULT_LANDING ? " (default)" : ""}
            </option>
          ))}
        </select>
      </label>
    </Card>
  );
}

/** Who can join the organization, and how. */
function RegistrationCard() {
  const { run } = useStepUp();
  const [methods, setMethods] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    api<{ methods: string[] }>("GET", "/settings/registration")
      .then((r) => setMethods(r.methods))
      .catch((e) => setError(errMsg(e)));
  }, []);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
    try {
      const next = REGISTRATION_METHODS.filter((m) => f.get(m));
      if ((await run(() => api("PUT", "/settings/registration", { methods: next }))) === CANCELLED) return;
      setMethods(next);
      setNotice("Registration methods saved.");
    } catch (err) {
      setError(errMsg(err));
    }
  }
  return (
    <Card title="Who can register" icon={UserPlus}>
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}
      {methods && (
        <form onSubmit={save} className="space-y-3">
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
      )}
    </Card>
  );
}
