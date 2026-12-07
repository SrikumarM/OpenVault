"use client";

import { backupFileName, type BackupSuffix } from "@pm/validation";
import { Copy, Download, KeyRound, Sparkles } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Modal } from "@/components/modal";
import { Badge, Button, ErrorText, Field, Notice, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { WEEKDAYS, fromCron, toCron, type Schedule } from "@/lib/backup-schedule";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { KIND_LABEL, type Destination, type Job, type Key, type Policy, type Run } from "./types";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const intOrNull = (v: string): number | null => (v.trim() === "" ? null : Math.max(0, Math.floor(Number(v))) || null);

function Select({ label, value, onChange, children, hint }: { label: string; value: string; onChange: (v: string) => void; children: ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-[13px] font-semibold text-ink">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={inputClass}>
        {children}
      </select>
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

function Check({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm">
      <input type="checkbox" className="mt-0.5 h-4 w-4 accent-brand" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="font-semibold">{label}</span>
        {hint && <span className="block text-xs text-muted">{hint}</span>}
      </span>
    </label>
  );
}

/** Saves through the password popup when the server asks for it. Returns true when saved. */
function useSave(onDone: () => void) {
  const { run } = useStepUp();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function save(action: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      if ((await run(action)) !== CANCELLED) onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }
  return { error, setError, busy, save };
}

function Footer({ busy, onClose, label }: { busy: boolean; onClose: () => void; label: string }) {
  return (
    <div className="flex justify-end gap-2">
      <Button variant="ghost" type="button" onClick={onClose}>
        Cancel
      </Button>
      <Button type="submit" form="backup-form" loading={busy}>
        {label}
      </Button>
    </div>
  );
}

// ---- Schedule picker ----

const pad = (n: number) => String(n).padStart(2, "0");

function SchedulePicker({ cron, onChange }: { cron: string; onChange: (cron: string) => void }) {
  const s = fromCron(cron);
  const set = (next: Schedule) => onChange(toCron(next));
  const time = "hour" in s ? `${pad(s.hour)}:${pad(s.minute)}` : "02:00";
  const at = (v: string) => {
    const [h, m] = v.split(":").map(Number);
    return { hour: h || 0, minute: m || 0 };
  };
  return (
    <div className="space-y-3">
      <Select
        label="Schedule"
        value={s.kind}
        onChange={(kind) => {
          const t = at(time);
          set(kind === "hourly" ? { kind, minute: 0 } : kind === "daily" ? { kind, ...t } : kind === "weekly" ? { kind, weekday: 0, ...t } : kind === "monthly" ? { kind, day: 1, ...t } : { kind: "custom", cron });
        }}
      >
        <option value="hourly">Every hour</option>
        <option value="daily">Every day</option>
        <option value="weekly">Every week</option>
        <option value="monthly">Every month</option>
        <option value="custom">Custom (cron)</option>
      </Select>
      <div className="grid gap-3 sm:grid-cols-2">
        {s.kind === "hourly" && <Field label="At minute" type="number" min={0} max={59} value={s.minute} onChange={(e) => set({ ...s, minute: Math.min(59, Math.max(0, +e.target.value || 0)) })} />}
        {s.kind === "weekly" && (
          <Select label="On" value={String(s.weekday)} onChange={(v) => set({ ...s, weekday: +v })}>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </Select>
        )}
        {s.kind === "monthly" && <Field label="On day" type="number" min={1} max={28} hint="1 to 28, so it runs every month" value={s.day} onChange={(e) => set({ ...s, day: Math.min(28, Math.max(1, +e.target.value || 1)) })} />}
        {(s.kind === "daily" || s.kind === "weekly" || s.kind === "monthly") && <Field label="At" type="time" required value={time} onChange={(e) => set({ ...s, ...at(e.target.value) })} />}
        {s.kind === "custom" && (
          <Field label="Cron" required value={s.cron} onChange={(e) => onChange(e.target.value)} hint="minute hour day month weekday, e.g. 0 */6 * * * (every 6 hours). At most every 15 minutes." className="font-mono" />
        )}
      </div>
    </div>
  );
}

// ---- Jobs ----

const SUFFIXES: [BackupSuffix, string][] = [
  ["TIMESTAMP", "Date and time"],
  ["UNIQUE", "8 random characters"],
  ["TIMESTAMP_UNIQUE", "Date and time, then 8 random characters"],
];

export function JobForm({ job, destinations, keys, timeZone, onClose, onSaved }: { job: Job | null; destinations: Destination[]; keys: Key[]; timeZone: string; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    name: job?.name ?? "",
    cron: job?.cron ?? "0 2 * * *",
    timeZone: job?.timeZone ?? timeZone,
    destinationId: job?.destinationId ?? destinations[0]?.id ?? "",
    fileName: job?.fileName ?? "keepass-backup",
    suffix: job?.suffix ?? ("TIMESTAMP" as BackupSuffix),
    encrypt: job?.encrypt ?? false,
    keyIds: job?.keyIds ?? [],
    timeoutMinutes: job?.timeoutMinutes ?? 60,
    notifyOnFailure: job?.notifyOnFailure ?? true,
  });
  const { error, setError, busy, save } = useSave(onSaved);
  const active = keys.filter((k) => !k.retiredAt);
  const preview = useMemo(() => backupFileName(f.fileName || "name", f.suffix, new Date(), "k3f9q2xa", f.encrypt), [f.fileName, f.suffix, f.encrypt]);
  const zones = useMemo(() => (typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [f.timeZone]), [f.timeZone]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (f.encrypt && f.keyIds.length === 0) return setError("Choose at least one key to encrypt to, or add one under Encryption keys.");
    void save(() => (job ? api("PATCH", `/backups/jobs/${job.id}`, f) : api("POST", "/backups/jobs", f)));
  }

  return (
    <Modal side size="lg" title={job ? `Edit ${job.name}` : "New backup job"} description="A full backup of the database, on a schedule, to one destination." onClose={onClose} footer={<Footer busy={busy} onClose={onClose} label={job ? "Save job" : "Create job"} />}>
      <form id="backup-form" onSubmit={submit} className="space-y-5">
        <ErrorText error={error} />
        <Field label="Name" required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Nightly to S3" />
        <SchedulePicker cron={f.cron} onChange={(cron) => setF({ ...f, cron })} />
        <Select label="Time zone" value={f.timeZone} onChange={(timeZone) => setF({ ...f, timeZone })} hint="The schedule follows this zone's clock, including daylight saving.">
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </Select>
        <Select label="Destination" value={f.destinationId} onChange={(destinationId) => setF({ ...f, destinationId })}>
          {destinations.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </Select>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="File name" required maxLength={80} pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" title="Letters, digits, dot, dash and underscore" value={f.fileName} onChange={(e) => setF({ ...f, fileName: e.target.value })} />
          <Select label="Added to the name" value={f.suffix} onChange={(v) => setF({ ...f, suffix: v as BackupSuffix })}>
            {SUFFIXES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </div>
        <p className="-mt-2 text-xs text-muted">
          Files are named like <span className="break-all font-mono text-ink">{preview}</span> (time in UTC).
        </p>

        <fieldset className="space-y-3 rounded-xl border border-line p-4">
          <Check label="Encrypt this backup" checked={f.encrypt} onChange={(encrypt) => setF({ ...f, encrypt })} hint="Encrypted with age to the public keys you choose. Only their private keys can open the file; the server keeps none." />
          {f.encrypt &&
            (active.length === 0 ? (
              <Notice tone="warn">There are no active keys yet. Add one under Encryption keys first.</Notice>
            ) : (
              <div className="space-y-2 pl-6">
                {active.map((k) => (
                  <label key={k.id} className="flex cursor-pointer items-center gap-2 text-sm">
                    <input type="checkbox" className="h-4 w-4 accent-brand" checked={f.keyIds.includes(k.id)} onChange={(e) => setF({ ...f, keyIds: e.target.checked ? [...f.keyIds, k.id] : f.keyIds.filter((x) => x !== k.id) })} />
                    <span className="font-medium">{k.name}</span>
                    <span className="font-mono text-[11px] text-muted">{k.fingerprint}</span>
                  </label>
                ))}
                <p className="text-xs text-muted">Choosing two keys (for example yours and an offline one) means either can open every file.</p>
              </div>
            ))}
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Time limit (minutes)" type="number" min={5} max={720} value={f.timeoutMinutes} onChange={(e) => setF({ ...f, timeoutMinutes: +e.target.value || 60 })} hint="A run taking longer is stopped and recorded as failed." />
        </div>
        <Check label="Tell backup managers when it fails" checked={f.notifyOnFailure} onChange={(notifyOnFailure) => setF({ ...f, notifyOnFailure })} hint="In the app, and by email when email is set up. At most once every 6 hours per job." />
      </form>
    </Modal>
  );
}

// ---- Retention ----

export function RetentionForm({ policy, jobs, onClose, onSaved }: { policy: Policy | null; jobs: Job[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    name: policy?.name ?? "",
    jobId: policy?.jobId ?? jobs[0]?.id ?? "",
    cron: policy?.cron ?? "30 3 * * *",
    keepLast: policy?.keepLast?.toString() ?? "",
    keepDays: policy?.keepDays?.toString() ?? "30",
    keepDaily: policy?.keepDaily?.toString() ?? "",
    keepWeekly: policy?.keepWeekly?.toString() ?? "",
    keepMonthly: policy?.keepMonthly?.toString() ?? "",
    minKeep: policy?.minKeep ?? 3,
  });
  const { error, busy, save } = useSave(onSaved);
  const [preview, setPreview] = useState<{ remove: Run[]; keep: Run[]; skipped: string | null } | null>(null);
  const rules = { keepLast: intOrNull(f.keepLast), keepDays: intOrNull(f.keepDays), keepDaily: intOrNull(f.keepDaily), keepWeekly: intOrNull(f.keepWeekly), keepMonthly: intOrNull(f.keepMonthly), minKeep: f.minKeep };
  const [previewError, setPreviewError] = useState<string | null>(null);

  async function showPreview() {
    setPreviewError(null);
    try {
      setPreview(await api("POST", "/backups/retention/preview", { jobId: f.jobId, ...rules }));
    } catch (e) {
      setPreviewError(msg(e));
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const body = { name: f.name, cron: f.cron, ...rules };
    void save(() => (policy ? api("PATCH", `/backups/retention/${policy.id}`, body) : api("POST", "/backups/retention", { ...body, jobId: f.jobId })));
  }
  const num = (label: string, key: "keepLast" | "keepDays" | "keepDaily" | "keepWeekly" | "keepMonthly", hint: string) => (
    <Field label={label} type="number" min={1} value={f[key]} placeholder="Off" hint={hint} onChange={(e) => (setF({ ...f, [key]: e.target.value }), setPreview(null))} />
  );

  return (
    <Modal side size="lg" title={policy ? `Edit ${policy.name}` : "New retention policy"} description="Deletes a job's older backup files from its destination. A file stays when any rule keeps it." onClose={onClose} footer={<Footer busy={busy} onClose={onClose} label={policy ? "Save policy" : "Create policy"} />}>
      <form id="backup-form" onSubmit={submit} className="space-y-5">
        <ErrorText error={error} />
        <Field label="Name" required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Keep 30 days" />
        {policy ? (
          <p className="text-sm">
            For the job <span className="font-semibold">{policy.jobName}</span>
          </p>
        ) : (
          <Select label="Job" value={f.jobId} onChange={(jobId) => (setF({ ...f, jobId }), setPreview(null))} hint="Only files this job made are ever deleted.">
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name}
              </option>
            ))}
          </Select>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {num("Keep the last", "keepLast", "Newest backups, by count")}
          {num("Keep younger than (days)", "keepDays", "Every backup from the last N days")}
          {num("Keep one a day, for (days)", "keepDaily", "The newest of each day")}
          {num("Keep one a week, for (weeks)", "keepWeekly", "The newest of each week")}
          {num("Keep one a month, for (months)", "keepMonthly", "The newest of each month")}
          <Field label="Always keep at least" type="number" min={1} max={1000} required value={f.minKeep} hint="The newest backups that are never deleted" onChange={(e) => (setF({ ...f, minKeep: Math.max(1, +e.target.value || 1) }), setPreview(null))} />
        </div>
        <SchedulePicker cron={f.cron} onChange={(cron) => setF({ ...f, cron })} />
        <p className="text-xs text-muted">If the job's latest backup failed, nothing is deleted until a backup succeeds again.</p>

        <div className="space-y-2 rounded-xl border border-line p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">What would be deleted today</span>
            <Button type="button" variant="soft" size="sm" onClick={() => void showPreview()} disabled={!f.jobId}>
              Preview
            </Button>
          </div>
          <ErrorText error={previewError} />
          {preview &&
            (preview.skipped ? (
              <Notice tone="warn">{preview.skipped}</Notice>
            ) : preview.remove.length === 0 ? (
              <p className="text-sm text-muted">Nothing: all {preview.keep.length} backups are kept.</p>
            ) : (
              <>
                <p className="text-sm">
                  {preview.remove.length} of {preview.remove.length + preview.keep.length} files would be deleted:
                </p>
                <ul className="max-h-48 space-y-0.5 overflow-y-auto font-mono text-xs text-muted">
                  {preview.remove.map((r) => (
                    <li key={r.id} className="truncate">
                      {r.fileName}
                    </li>
                  ))}
                </ul>
              </>
            ))}
        </div>
      </form>
    </Modal>
  );
}

// ---- Destinations ----

/** Asks the API for the provider's sign-in address and goes there; the provider sends the browser back to this page. */
export async function connectDestination(id: string): Promise<void> {
  const { url } = await api<{ url: string }>("POST", `/backups/destinations/${id}/connect`);
  window.location.assign(url);
}

function S3Fields({ f, setF }: { f: S3Form; setF: (f: S3Form) => void }) {
  return (
    <>
      <Field label="Endpoint" value={f.endpoint} onChange={(e) => setF({ ...f, endpoint: e.target.value })} placeholder="https://s3.example.com" hint="Leave empty for Amazon S3. Other services give you an address." />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Region" required value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} />
        <Field label="Bucket" required value={f.bucket} onChange={(e) => setF({ ...f, bucket: e.target.value })} />
      </div>
      <Field label="Folder in the bucket" value={f.prefix} onChange={(e) => setF({ ...f, prefix: e.target.value })} hint="Backups are kept under this folder." />
      <Check label="Path-style addresses" checked={f.forcePathStyle} onChange={(forcePathStyle) => setF({ ...f, forcePathStyle })} hint="Needed by MinIO and some other services. Amazon S3 does not need it." />
    </>
  );
}

interface S3Form {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
}

/** `callbackUrl` is the server's own redirect URI (from WEB_ORIGIN and BASE_PATH), which the app registration must list. */
export function DestinationForm({ destination, callbackUrl, onClose, onSaved }: { destination: Destination | null; callbackUrl: string; onClose: () => void; onSaved: () => void }) {
  const [kind, setKind] = useState<Destination["kind"]>(destination?.kind ?? "S3");
  const s3 = destination?.kind === "S3" ? destination.config : undefined;
  const [f, setF] = useState<S3Form>({ endpoint: s3?.endpoint ?? "", region: s3?.region ?? "us-east-1", bucket: s3?.bucket ?? "", prefix: s3?.prefix ?? "keepass", forcePathStyle: s3?.forcePathStyle ?? false });
  const [name, setName] = useState(destination?.name ?? "");
  const [folderName, setFolderName] = useState(destination?.kind === "GDRIVE" ? destination.config.folderName : "Keepass backups");
  const [tenant, setTenant] = useState(destination?.kind === "ONEDRIVE" ? destination.config.tenant : "common");
  // S3: access key and secret key. Google and Microsoft: the app registration's client id and secret.
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const { error, setError, busy, save } = useSave(onSaved);
  const drive = kind !== "S3";

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const config =
      kind === "S3"
        ? { endpoint: f.endpoint.trim(), region: f.region.trim(), bucket: f.bucket.trim(), prefix: f.prefix.trim(), forcePathStyle: f.forcePathStyle }
        : kind === "GDRIVE"
          ? { folderName: folderName.trim() }
          : { tenant: tenant.trim() || "common" };
    const both = drive ? "the client ID and the client secret" : "the access key and the secret key";
    const typed = id.trim() || secret;
    if (!destination && !typed) return setError(`Enter ${both}.`);
    if (typed && !(id.trim() && secret)) return setError(`Enter both ${both}, or neither to keep the stored ones.`);
    const secrets = typed ? (drive ? { clientId: id.trim(), clientSecret: secret } : { accessKeyId: id.trim(), secretAccessKey: secret }) : undefined;
    void save(async () => {
      if (destination) return api("PATCH", `/backups/destinations/${destination.id}`, { name, config, secrets });
      const created = await api<Destination>("POST", "/backups/destinations", { name, kind, config, secrets });
      // a new drive destination signs in straight away; if that cannot start, its menu has Sign in
      if (drive) await connectDestination(created.id).catch(() => undefined);
    });
  }

  const label = destination ? "Save destination" : drive ? "Save and sign in" : "Test and save";
  return (
    <Modal
      side
      size="lg"
      title={destination ? `Edit ${destination.name}` : "New destination"}
      description={
        kind === "S3"
          ? "Any S3-compatible storage: Amazon S3, MinIO, Cloudflare R2, Wasabi, Backblaze B2, Oracle Cloud. A test file is written, read back and deleted before it is saved."
          : `Backups go to the ${KIND_LABEL[kind]} account you sign in with. The app can reach only ${kind === "GDRIVE" ? "the files it creates" : "its own app folder"}, nothing else in the account.`
      }
      onClose={onClose}
      footer={<Footer busy={busy} onClose={onClose} label={label} />}
    >
      <form id="backup-form" onSubmit={submit} className="space-y-5" autoComplete="off">
        <ErrorText error={error} />
        {!destination && (
          <Select label="Storage" value={kind} onChange={(v) => setKind(v as Destination["kind"])}>
            <option value="S3">{KIND_LABEL.S3}</option>
            <option value="GDRIVE">{KIND_LABEL.GDRIVE}</option>
            <option value="ONEDRIVE">{KIND_LABEL.ONEDRIVE}</option>
          </Select>
        )}
        <Field label="Name" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder={drive ? `Company ${KIND_LABEL[kind]}` : "Company S3"} />
        {kind === "S3" && <S3Fields f={f} setF={setF} />}
        {kind === "GDRIVE" && <Field label="Folder" required maxLength={100} value={folderName} onChange={(e) => setFolderName(e.target.value)} hint="Made at the top of the Drive if it is not there. No slashes or quotes." />}
        {kind === "ONEDRIVE" && (
          <Field label="Directory (tenant)" value={tenant} onChange={(e) => setTenant(e.target.value)} hint="common lets any Microsoft account sign in. For one organization's accounts only, enter its directory ID or domain." />
        )}
        <fieldset className="space-y-3 rounded-xl border border-line p-4">
          <legend className="px-1 text-sm font-semibold">{drive ? "App registration" : "Credentials"}</legend>
          {destination?.hasSecrets && <p className="text-xs text-muted">Stored and never shown again. Leave both empty to keep them.{drive && " Changing them needs a new sign-in."}</p>}
          <Field label={drive ? "Client ID" : "Access key"} value={id} onChange={(e) => setId(e.target.value)} placeholder={destination?.hasSecrets ? "••••••••" : undefined} />
          <Field label={drive ? "Client secret" : "Secret key"} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={destination?.hasSecrets ? "••••••••" : undefined} autoComplete="new-password" />
          {drive ? (
            <div className="space-y-1.5 text-xs text-muted">
              <p>
                Register an app in {kind === "GDRIVE" ? "Google Cloud (Drive API, OAuth client of type Web application)" : "Microsoft Entra (App registrations, Web platform, permission Files.ReadWrite.AppFolder)"} and add this redirect URI:
              </p>
              <CopyText value={callbackUrl} />
            </div>
          ) : (
            <p className="text-xs text-muted">Give these credentials access to this bucket only: read, write, list and delete.</p>
          )}
        </fieldset>
      </form>
    </Modal>
  );
}

function CopyText({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-lg bg-raised px-2 py-1.5 font-mono text-ink">{value}</code>
      <Button
        type="button"
        size="sm"
        variant="soft"
        icon={Copy}
        onClick={() =>
          void navigator.clipboard.writeText(value).then(
            () => setCopied(true),
            () => undefined,
          )
        }
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

// ---- Encryption keys ----

/**
 * A new age key pair made in this browser: the private key is shown once, to be downloaded or copied, and only the
 * public key is sent. Or a public key made elsewhere with `age-keygen`, which never touches a browser.
 */
export function KeyForm({ mode, onClose, onSaved }: { mode: "generate" | "paste"; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState("");
  const [recipient, setRecipient] = useState("");
  const [identity, setIdentity] = useState<string | null>(null);
  const [stored, setStored] = useState(false);
  const [copied, setCopied] = useState(false);
  const { error, setError, busy, save } = useSave(onSaved);

  async function generate() {
    const age = await import("age-encryption");
    const id = await age.generateIdentity();
    setIdentity(id);
    setRecipient(await age.identityToRecipient(id));
  }
  const keyFile = () => `# Keepass backup key "${name || "backup key"}", created ${new Date().toISOString()}\n# public key: ${recipient}\n${identity}\n`;
  function download() {
    const url = URL.createObjectURL(new Blob([keyFile()], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `${(name || "backup-key").replace(/[^A-Za-z0-9._-]+/g, "-")}.age-key.txt` });
    a.click();
    URL.revokeObjectURL(url);
    setStored(true);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (mode === "generate" && !stored) return setError("Download or copy the private key and tick the box first. Without it, encrypted backups cannot be opened.");
    void save(() => api("POST", "/backups/keys", { name, recipient: recipient.trim() }));
  }

  return (
    <Modal side size="lg" title={mode === "generate" ? "Generate a key" : "Add a public key"} onClose={onClose} footer={<Footer busy={busy} onClose={onClose} label="Save key" />}>
      <form id="backup-form" onSubmit={submit} className="space-y-5">
        <ErrorText error={error} />
        <Field label="Name" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Operations key" />
        {mode === "paste" ? (
          <Field
            label="Public key"
            required
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            placeholder="age1…"
            className="font-mono"
            hint="Make it on a trusted machine with age-keygen -o key.txt and paste the age1… line it prints. The private key never leaves that machine."
          />
        ) : !identity ? (
          <div className="space-y-3">
            <p className="text-sm text-muted">The key pair is made in this browser. You get the private key once; the server only ever receives the public key.</p>
            <Button type="button" variant="soft" icon={Sparkles} onClick={() => void generate()}>
              Generate key pair
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <Notice tone="warn">
              This is the only time the private key is shown. Keep it apart from the backups, with this server's AUDIT_HMAC_KEY. Anyone with it can read backups made with it.
            </Notice>
            <div className="space-y-1.5">
              <span className="text-[13px] font-semibold">Private key</span>
              <p className="break-all rounded-xl bg-raised p-3 font-mono text-xs">{identity}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" icon={Download} onClick={download}>
                  Download key file
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  icon={Copy}
                  onClick={() => void navigator.clipboard.writeText(identity).then(() => (setCopied(true), setStored(true)))}
                >
                  {copied ? "Copied" : "Copy"}
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <span className="text-[13px] font-semibold">Public key (saved on the server)</span>
              <p className="break-all font-mono text-xs text-muted">{recipient}</p>
            </div>
            <Check label="I stored the private key somewhere safe" checked={stored} onChange={setStored} />
          </div>
        )}
        <p className="flex items-start gap-2 text-xs text-muted">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>
            Files open with the official <Badge>age</Badge> tool too: <span className="font-mono">age -d -i key.txt file.dump.age &gt; file.dump</span>
          </span>
        </p>
      </form>
    </Modal>
  );
}
