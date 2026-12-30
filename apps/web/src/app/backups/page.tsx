"use client";

import { Archive, CalendarClock, Cloud, DatabaseBackup, Download, HardDriveDownload, History, KeyRound, LogIn, Lock, Pause, Pencil, Play, Plus, ShieldCheck, Sparkles, Trash2, Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { MenuButton, type MenuEntry } from "@/components/menu-button";
import { SectionLayout, SectionPanel, type SectionItem } from "@/components/section-list";
import { When } from "@/components/time-zone";
import { Badge, Button, EmptyState, ErrorText, Notice, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { describe } from "@/lib/backup-schedule";
import { useBranding } from "@/lib/branding";
import { useCan } from "@/lib/manifest";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { connectDestination, DestinationForm, JobForm, KeyForm, RetentionForm } from "./forms";
import { OfflineBackup } from "./offline";
import { withBase } from "@/lib/base-path";
import { KIND_LABEL, type Destination, type Job, type Key, type Policy, type Run, type RunStatus } from "./types";

type Section = "jobs" | "retention" | "destinations" | "keys" | "history" | "offline";
type Editing =
  | { kind: "job"; job: Job | null }
  | { kind: "retention"; policy: Policy | null }
  | { kind: "destination"; destination: Destination | null }
  | { kind: "key"; mode: "generate" | "paste" }
  | null;

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const size = (n: number | null) => (n === null ? "" : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
const STATUS: Record<RunStatus, { tone: "ok" | "danger" | "info"; label: string }> = {
  SUCCESS: { tone: "ok", label: "Succeeded" },
  FAILED: { tone: "danger", label: "Failed" },
  RUNNING: { tone: "info", label: "Running" },
};
const TRIGGER: Record<Run["trigger"], string> = { SCHEDULE: "Scheduled", MANUAL: "Run now", PRE_RESTORE: "Before a restore" };

function rules(p: Policy): string {
  const parts = [
    p.keepLast && `last ${p.keepLast}`,
    p.keepDays && `${p.keepDays} days`,
    p.keepDaily && `${p.keepDaily} daily`,
    p.keepWeekly && `${p.keepWeekly} weekly`,
    p.keepMonthly && `${p.keepMonthly} monthly`,
  ].filter(Boolean);
  return `Keep ${parts.join(", ")}; never fewer than ${p.minKeep}`;
}

/** A table that scrolls sideways on a phone, in the style of Users and Roles. */
function Table({ label, head, children }: { label: string; head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table aria-label={label} className="w-full min-w-[44rem] text-left text-sm">
        <thead className="text-xs text-muted">
          <tr className="border-b border-line bg-raised/60">
            {head.map((h, i) => (
              <th key={h || i} scope="col" className={i === 0 ? "px-5 py-3 font-semibold" : "px-3 py-3 font-semibold"}>
                {h || <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="px-5 py-6 text-sm text-muted sm:px-6">{children}</p>;

/**
 * Database backups (ADR-019): scheduled jobs to S3-compatible storage, Google Drive or OneDrive, retention that deletes a job's older files,
 * age encryption keys and the history of runs. Restoring is on the setup page of a new server, or from the command line.
 */
export default function Backups() {
  const router = useRouter();
  const { status } = useSession();
  const { timeZone } = useBranding();
  const canRead = useCan("admin.backups.action.read");
  const canRun = useCan("admin.backups.action.run");
  const canManage = useCan("admin.backups.action.manage");
  const canDownload = useCan("admin.backups.action.download");
  const { run, ensure } = useStepUp();

  const [section, setSection] = useState<Section>("jobs");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [destinations, setDestinations] = useState<Destination[]>([]);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [keys, setKeys] = useState<Key[]>([]);
  const [runs, setRuns] = useState<{ runs: Run[]; total: number; page: number; pageSize: number }>({ runs: [], total: 0, page: 1, pageSize: 25 });
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  // Back from signing in to Google Drive or OneDrive (the API's callback sends the browser here)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const connected = q.get("connected");
    const failed = q.get("connectError");
    if (!connected && !failed) return;
    setSection("destinations");
    if (connected) setNotice(`Signed in. "${connected}" works: the test file was written, read back and deleted.`);
    if (failed) setError(failed);
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const loadRuns = useCallback(async (page: number) => setRuns(await api("GET", `/backups/runs?page=${page}`)), []);
  const load = useCallback(async () => {
    try {
      const [j, p, d, k] = await Promise.all([
        api<{ jobs: Job[] }>("GET", "/backups/jobs"),
        api<{ policies: Policy[] }>("GET", "/backups/retention"),
        api<{ destinations: Destination[]; callbackUrl: string }>("GET", "/backups/destinations"),
        api<{ keys: Key[] }>("GET", "/backups/keys"),
      ]);
      setJobs(j.jobs);
      setPolicies(p.policies);
      setDestinations(d.destinations);
      setCallbackUrl(d.callbackUrl);
      setKeys(k.keys);
      await loadRuns(1);
    } catch (e) {
      setError(msg(e));
    } finally {
      setLoaded(true);
    }
  }, [loadRuns]);
  useEffect(() => {
    if (status === "unlocked" && canRead) void load();
  }, [status, canRead, load]);

  // A run started from here finishes in the background: look again while one is going.
  const running = runs.runs.some((r) => r.status === "RUNNING");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [running, load]);

  /** Runs a change through the password popup; `sure` asks first, for what cannot be undone. */
  async function change(action: () => Promise<unknown>, done: string, sure?: { title: string; message: string; confirmLabel: string }) {
    setError(null);
    setNotice(null);
    try {
      if ((await run(action, sure ? { ...sure, confirm: true, destructive: true } : {})) === CANCELLED) return;
      setNotice(done);
      await load();
    } catch (e) {
      setError(msg(e));
    }
  }
  const saved = (done: string) => () => {
    setEditing(null);
    setNotice(done);
    void load();
  };

  async function download(r: Run) {
    setError(null);
    if (!(await ensure({ title: "Download a backup", message: "Backup files hold the whole database. Enter your account password to download this one." }))) return;
    const a = Object.assign(document.createElement("a"), { href: withBase(`/api/v1/backups/runs/${r.id}/download`), download: r.fileName ?? "backup.dump" });
    a.click();
  }

  if (status !== "unlocked") return null;

  const items: SectionItem<Section>[] = [
    { key: "jobs", label: "Jobs", icon: CalendarClock, count: jobs.length },
    { key: "retention", label: "Retention", icon: Trash2, count: policies.length },
    { key: "destinations", label: "Destinations", icon: Cloud, count: destinations.length },
    { key: "keys", label: "Encryption keys", icon: KeyRound, count: keys.filter((k) => !k.retiredAt).length },
    { key: "history", label: "History", icon: History, count: runs.total },
    ...(canDownload ? [{ key: "offline" as const, label: "Offline backup", icon: HardDriveDownload }] : []),
  ];
  const pages = Math.max(1, Math.ceil(runs.total / runs.pageSize));
  const staleKeys = jobs.filter((j) => j.encrypt && !j.keyIds.some((id) => keys.find((k) => k.id === id && !k.retiredAt)));

  return (
    <AppShell>
      <PageHeader title="Backups" subtitle="Full backups of the database on a schedule, kept off this server and encrypted with your own keys." />
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}

      {!canRead ? (
        <EmptyState icon={DatabaseBackup} title="No access to backups">
          Ask an administrator for the backup permissions.
        </EmptyState>
      ) : !loaded ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : (
        <SectionLayout label="Backup sections" items={items} value={section} onChange={setSection}>
          {section === "jobs" && (
            <>
              {staleKeys.length > 0 && (
                <Notice tone="warn">
                  {staleKeys.map((j) => j.name).join(", ")}: every key this job encrypts to is retired, so its backups fail. Edit the job and choose an active key.
                </Notice>
              )}
              <SectionPanel
                title="Jobs"
                meta={
                  canManage && (
                    <Button size="sm" icon={Plus} onClick={() => setEditing({ kind: "job", job: null })} disabled={destinations.length === 0} title={destinations.length === 0 ? "Add a destination first" : undefined}>
                      New job
                    </Button>
                  )
                }
              >
                {jobs.length === 0 ? (
                  <Empty>{destinations.length === 0 ? "Add a destination first, then a job that backs up to it." : "No backup jobs yet."}</Empty>
                ) : (
                  <Table label="Backup jobs" head={["Job", "Schedule", "Last backup", "Next", ""]}>
                    {jobs.map((j) => {
                      const menu: MenuEntry[] = [];
                      if (canRun) menu.push({ label: "Run now", icon: Play, onSelect: () => void change(() => api("POST", `/backups/jobs/${j.id}/run`), `Started "${j.name}". It shows in History when it is done.`) });
                      if (canManage) {
                        menu.push(
                          j.enabled
                            ? { label: "Pause", icon: Pause, onSelect: () => void change(() => api("POST", `/backups/jobs/${j.id}/pause`), `Paused "${j.name}".`) }
                            : { label: "Resume", icon: Play, onSelect: () => void change(() => api("POST", `/backups/jobs/${j.id}/resume`), `Resumed "${j.name}".`) },
                          { label: "Edit", icon: Pencil, onSelect: () => setEditing({ kind: "job", job: j }) },
                          {
                            label: "Delete",
                            icon: Trash2,
                            danger: true,
                            onSelect: () =>
                              void change(() => api("DELETE", `/backups/jobs/${j.id}`), `Deleted "${j.name}".`, {
                                title: `Delete the job "${j.name}"?`,
                                message: "Its retention policies go with it. Backup files it made stay at the destination and in History.",
                                confirmLabel: "Delete job",
                              }),
                          },
                        );
                      }
                      return (
                        <tr key={j.id} aria-label={j.name}>
                          <td className="px-5 py-3">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold">{j.name}</span>
                              {!j.enabled && <Badge tone="warn">Paused</Badge>}
                              {j.encrypt && (
                                <Badge tone="brand">
                                  <Lock className="h-3 w-3" aria-hidden />
                                  Encrypted
                                </Badge>
                              )}
                            </span>
                            <span className="block text-xs text-muted">
                              To {j.destinationName} · <span className="font-mono">{j.fileName}</span>
                            </span>
                          </td>
                          <td className="px-3 py-3">
                            <span className="block">{describe(j.cron)}</span>
                            <span className="block text-xs text-muted">{j.timeZone.replace(/_/g, " ")}</span>
                          </td>
                          <td className="px-3 py-3">
                            {j.lastStatus ? (
                              <span className="flex flex-col items-start gap-1">
                                <Badge tone={STATUS[j.lastStatus].tone}>{STATUS[j.lastStatus].label}</Badge>
                                {j.lastRunAt && <When at={j.lastRunAt} className="text-xs text-muted" />}
                              </span>
                            ) : (
                              <span className="text-xs text-muted">Not run yet</span>
                            )}
                          </td>
                          <td className="px-3 py-3" title={j.upcoming.length ? `Then ${j.upcoming.slice(1).map((d) => new Date(d).toLocaleString()).join(", ")}` : undefined}>
                            {j.nextRunAt ? <When at={j.nextRunAt} className="text-xs" /> : <span className="text-xs text-muted">Paused</span>}
                          </td>
                          <td className="px-5 py-3 text-right">
                            <MenuButton label={`Actions for ${j.name}`} items={menu} />
                          </td>
                        </tr>
                      );
                    })}
                  </Table>
                )}
              </SectionPanel>
            </>
          )}

          {section === "retention" && (
            <SectionPanel
              title="Retention"
              meta={
                canManage && (
                  <Button size="sm" icon={Plus} onClick={() => setEditing({ kind: "retention", policy: null })} disabled={jobs.length === 0} title={jobs.length === 0 ? "Create a job first" : undefined}>
                    New policy
                  </Button>
                )
              }
            >
              {policies.length === 0 ? (
                <Empty>No retention policies. Without one, every backup file stays at its destination.</Empty>
              ) : (
                <Table label="Retention policies" head={["Policy", "Rules", "Last run", "Next", ""]}>
                  {policies.map((p) => {
                    const menu: MenuEntry[] = canManage
                      ? [
                          {
                            label: "Run now",
                            icon: Play,
                            onSelect: () =>
                              void change(async () => {
                                const r = await api<{ deleted: number; skipped: string | null }>("POST", `/backups/retention/${p.id}/run`);
                                if (r.skipped) throw new ApiError(409, "SKIPPED", r.skipped);
                              }, `Applied "${p.name}".`, {
                                title: `Apply "${p.name}" now?`,
                                message: "Older files of its job are deleted from the destination. This cannot be undone.",
                                confirmLabel: "Delete files",
                              }),
                          },
                          p.enabled
                            ? { label: "Pause", icon: Pause, onSelect: () => void change(() => api("POST", `/backups/retention/${p.id}/pause`), `Paused "${p.name}".`) }
                            : { label: "Resume", icon: Play, onSelect: () => void change(() => api("POST", `/backups/retention/${p.id}/resume`), `Resumed "${p.name}".`) },
                          { label: "Edit", icon: Pencil, onSelect: () => setEditing({ kind: "retention", policy: p }) },
                          {
                            label: "Delete",
                            icon: Trash2,
                            danger: true,
                            onSelect: () =>
                              void change(() => api("DELETE", `/backups/retention/${p.id}`), `Deleted "${p.name}".`, { title: `Delete the policy "${p.name}"?`, message: "No more files are deleted for its job. Files already deleted stay deleted.", confirmLabel: "Delete policy" }),
                          },
                        ]
                      : [];
                    return (
                      <tr key={p.id} aria-label={p.name}>
                        <td className="px-5 py-3">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold">{p.name}</span>
                            {!p.enabled && <Badge tone="warn">Paused</Badge>}
                          </span>
                          <span className="block text-xs text-muted">For {p.jobName} · {describe(p.cron).toLowerCase()}</span>
                        </td>
                        <td className="px-3 py-3 text-xs">{rules(p)}</td>
                        <td className="px-3 py-3 text-xs">
                          {p.lastRunAt ? (
                            <span className="flex flex-col gap-0.5">
                              <When at={p.lastRunAt} />
                              <span className="text-muted">{p.lastResult?.skipped ? "Skipped: the latest backup failed" : `${p.lastResult?.deleted ?? 0} deleted, ${p.lastResult?.kept ?? 0} kept`}</span>
                              {!!p.lastResult?.errors.length && <span className="text-danger">{p.lastResult.errors.length} could not be deleted</span>}
                            </span>
                          ) : (
                            <span className="text-muted">Not run yet</span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-xs">{p.nextRunAt ? <When at={p.nextRunAt} /> : <span className="text-muted">Paused</span>}</td>
                        <td className="px-5 py-3 text-right">
                          <MenuButton label={`Actions for ${p.name}`} items={menu} />
                        </td>
                      </tr>
                    );
                  })}
                </Table>
              )}
            </SectionPanel>
          )}

          {section === "destinations" && (
            <SectionPanel
              title="Destinations"
              meta={
                canManage && (
                  <Button size="sm" icon={Plus} onClick={() => setEditing({ kind: "destination", destination: null })}>
                    New destination
                  </Button>
                )
              }
            >
              {destinations.length === 0 ? (
                <Empty>No destinations. Add the S3-compatible storage, Google Drive or OneDrive backups should go to.</Empty>
              ) : (
                <Table label="Destinations" head={["Destination", "Where", "Status", ""]}>
                  {destinations.map((d) => {
                    const menu: MenuEntry[] = canManage
                      ? [
                          {
                            label: "Test",
                            icon: ShieldCheck,
                            onSelect: () =>
                              void change(async () => {
                                const r = await api<{ ok: boolean; error: string | null }>("POST", `/backups/destinations/${d.id}/test`);
                                if (!r.ok) throw new ApiError(400, "TEST_FAILED", `The test failed: ${r.error}`);
                              }, `"${d.name}" works.`),
                          },
                          ...(d.kind === "S3"
                            ? []
                            : [{ label: d.status === "NEEDS_AUTH" ? "Sign in" : "Sign in again", icon: LogIn, onSelect: () => void change(() => connectDestination(d.id), "Opening the sign-in…") }]),
                          { label: "Edit", icon: Pencil, onSelect: () => setEditing({ kind: "destination", destination: d }) },
                          {
                            label: "Delete",
                            icon: Trash2,
                            danger: true,
                            disabled: d.usedBy > 0,
                            hint: d.usedBy > 0 ? "A job uses it" : undefined,
                            onSelect: () =>
                              void change(() => api("DELETE", `/backups/destinations/${d.id}`), `Deleted "${d.name}".`, { title: `Delete the destination "${d.name}"?`, message: "Files already there are not deleted.", confirmLabel: "Delete destination" }),
                          },
                        ]
                      : [];
                    return (
                      <tr key={d.id} aria-label={d.name}>
                        <td className="px-5 py-3">
                          <span className="block font-semibold">{d.name}</span>
                          <span className="block text-xs text-muted">
                            {KIND_LABEL[d.kind]} · used by {d.usedBy === 1 ? "1 job" : `${d.usedBy} jobs`}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-xs">
                          {d.kind === "S3" ? (
                            <>
                              <span className="block font-mono">
                                {d.config.bucket}
                                {d.config.prefix ? `/${d.config.prefix}` : ""}
                              </span>
                              <span className="block text-muted">{d.config.endpoint || `Amazon S3, ${d.config.region}`}</span>
                            </>
                          ) : d.kind === "GDRIVE" ? (
                            <span className="block font-mono">{d.config.folderName}</span>
                          ) : (
                            <>
                              <span className="block">The app&apos;s own folder</span>
                              {d.config.tenant !== "common" && <span className="block text-muted">Directory {d.config.tenant}</span>}
                            </>
                          )}
                        </td>
                        <td className="px-3 py-3 text-xs">
                          <Badge tone={d.status === "READY" ? "ok" : "danger"}>{d.status === "READY" ? "Working" : d.status === "NEEDS_AUTH" ? "Needs sign-in" : "Failing"}</Badge>
                          {d.lastError && <span className="mt-1 block max-w-[18rem] text-danger">{d.lastError}</span>}
                          {d.lastCheckedAt && (
                            <span className="mt-1 block text-muted">
                              Checked <When at={d.lastCheckedAt} tag={false} />
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-3 text-right">
                          <MenuButton label={`Actions for ${d.name}`} items={menu} />
                        </td>
                      </tr>
                    );
                  })}
                </Table>
              )}
            </SectionPanel>
          )}

          {section === "keys" && (
            <SectionPanel
              title="Encryption keys"
              meta={
                canManage && (
                  <span className="flex gap-2">
                    <Button size="sm" variant="soft" icon={Upload} onClick={() => setEditing({ kind: "key", mode: "paste" })}>
                      Add public key
                    </Button>
                    <Button size="sm" icon={Sparkles} onClick={() => setEditing({ kind: "key", mode: "generate" })}>
                      Generate
                    </Button>
                  </span>
                )
              }
            >
              <p className="px-5 py-3 text-xs text-muted sm:px-6">
                Backups are encrypted to public keys; only the matching private keys open them, and the server never has one. Retiring a key stops new backups using it; files already made with it still need its private key.
              </p>
              {keys.length === 0 ? (
                <Empty>No keys yet.</Empty>
              ) : (
                <Table label="Encryption keys" head={["Key", "Fingerprint", "Used by", "Added", ""]}>
                  {keys.map((k) => (
                    <tr key={k.id} aria-label={k.name}>
                      <td className="px-5 py-3">
                        <span className="flex items-center gap-2">
                          <span className="font-semibold">{k.name}</span>
                          {k.retiredAt && <Badge>Retired</Badge>}
                        </span>
                        <span className="block max-w-[22rem] truncate font-mono text-[11px] text-muted" title={k.recipient}>
                          {k.recipient}
                        </span>
                      </td>
                      <td className="px-3 py-3 font-mono text-xs">{k.fingerprint}</td>
                      <td className="px-3 py-3 text-xs">{k.usedBy === 1 ? "1 job" : `${k.usedBy} jobs`}</td>
                      <td className="px-3 py-3 text-xs">
                        <When at={k.createdAt} tag={false} />
                      </td>
                      <td className="px-5 py-3 text-right">
                        <MenuButton
                          label={`Actions for ${k.name}`}
                            items={
                              canManage
                                ? ([
                                    !k.retiredAt && {
                                      label: "Retire",
                                      icon: Archive,
                                      danger: true,
                                      onSelect: () =>
                                        void change(() => api("POST", `/backups/keys/${k.id}/retire`), `Retired "${k.name}".`, {
                                          title: `Retire the key "${k.name}"?`,
                                          message: k.usedBy ? `${k.usedBy === 1 ? "1 job encrypts" : `${k.usedBy} jobs encrypt`} to it. A job whose keys are all retired fails until you choose another key.` : "New backups stop using it.",
                                          confirmLabel: "Retire key",
                                        }),
                                    },
                                    // a key a job encrypts to is changed or retired there first
                                    !k.usedBy && {
                                      label: "Delete",
                                      icon: Trash2,
                                      danger: true,
                                      onSelect: () =>
                                        void change(() => api("DELETE", `/backups/keys/${k.id}`), `Deleted "${k.name}".`, {
                                          title: `Delete the key "${k.name}"?`,
                                          message: `It leaves this list. Backups already made with it still need its private key; the history keeps its fingerprint (${k.fingerprint}) so you can tell which key opens which file.`,
                                          confirmLabel: "Delete key",
                                        }),
                                    },
                                  ].filter(Boolean) as MenuEntry[])
                                : []
                            }
                        />
                      </td>
                    </tr>
                  ))}
                </Table>
              )}
            </SectionPanel>
          )}

          {section === "history" && (
            <SectionPanel title="History" meta={`${runs.total} runs`}>
              {runs.runs.length === 0 ? (
                <Empty>No backups have run yet.</Empty>
              ) : (
                <>
                  <Table label="Backup history" head={["Started", "Job", "File", "Result", ""]}>
                    {runs.runs.map((r) => (
                      <tr key={r.id} aria-label={r.fileName ?? r.id}>
                        <td className="px-5 py-3 text-xs">
                          <When at={r.startedAt} />
                          <span className="block text-muted">{TRIGGER[r.trigger]}</span>
                        </td>
                        <td className="px-3 py-3 text-xs">
                          <span className="block font-semibold">{r.jobName ?? (r.trigger === "PRE_RESTORE" ? "Safety backup" : "Deleted job")}</span>
                          <span className="block text-muted">{r.destinationName ?? "Deleted destination"}</span>
                        </td>
                        <td className="px-3 py-3 text-xs">
                          <span className={r.deletedAt ? "block break-all font-mono text-muted line-through" : "block break-all font-mono"}>{r.fileName}</span>
                          <span className="flex flex-wrap items-center gap-1.5 text-muted">
                            {size(r.sizeBytes)}
                            {r.encrypted && (
                              <span title={`Opens with the key ${r.keyFingerprints.join(" or ")}`} className="inline-flex items-center gap-0.5">
                                <Lock className="h-3 w-3" aria-hidden />
                                {r.keyFingerprints[0]}
                              </span>
                            )}
                            {r.deletedAt && <span>· deleted by {r.deletedBy?.startsWith("retention:") ? "retention" : "a person"}</span>}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-xs">
                          <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>
                          {r.error && <span className="mt-1 block max-w-[20rem] text-danger">{r.error}</span>}
                        </td>
                        <td className="px-5 py-3 text-right">
                          {canDownload && r.status === "SUCCESS" && !r.deletedAt && (
                            <Button size="sm" variant="ghost" icon={Download} onClick={() => void download(r)} aria-label={`Download ${r.fileName}`}>
                              Download
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </Table>
                  {pages > 1 && (
                    <div className="flex items-center justify-between px-5 py-3 text-xs text-muted sm:px-6">
                      <span>
                        Page {runs.page} of {pages}
                      </span>
                      <span className="flex gap-2">
                        <Button size="sm" variant="ghost" disabled={runs.page <= 1} onClick={() => void loadRuns(runs.page - 1)}>
                          Newer
                        </Button>
                        <Button size="sm" variant="ghost" disabled={runs.page >= pages} onClick={() => void loadRuns(runs.page + 1)}>
                          Older
                        </Button>
                      </span>
                    </div>
                  )}
                </>
              )}
              <p className="px-5 py-3 text-xs text-muted sm:px-6">
                To restore: on a new server, choose <span className="font-semibold">Restore from a backup</span> on its setup page and upload a downloaded file. On this server, use the restore command (docs/BACKUP-RECOVERY.md); it makes a safety backup first.
              </p>
            </SectionPanel>
          )}

          {section === "offline" && canDownload && <OfflineBackup keys={keys} />}
        </SectionLayout>
      )}

      {editing?.kind === "job" && <JobForm job={editing.job} destinations={destinations} keys={keys} timeZone={timeZone} onClose={() => setEditing(null)} onSaved={saved(editing.job ? "Saved the job." : "Created the job.")} />}
      {editing?.kind === "retention" && <RetentionForm policy={editing.policy} jobs={jobs} onClose={() => setEditing(null)} onSaved={saved(editing.policy ? "Saved the policy." : "Created the policy.")} />}
      {editing?.kind === "destination" && <DestinationForm destination={editing.destination} callbackUrl={callbackUrl} onClose={() => setEditing(null)} onSaved={saved(editing.destination ? "Saved the destination." : "Added the destination.")} />}
      {editing?.kind === "key" && <KeyForm mode={editing.mode} onClose={() => setEditing(null)} onSaved={saved("Added the key. Choose it in a job to encrypt that job's backups.")} />}
    </AppShell>
  );
}
