"use client";

import { passwordProblem } from "@pm/validation";
import { clsx } from "clsx";
import { Lock } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FlowSteps } from "@/components/mfa-enroll";
import { Modal } from "@/components/modal";
import { DEFAULT_TEMPORARY, SignInDetails, TemporaryPasswordFields, prepareTemporary, type IssuedPassword, type TemporaryChoice } from "@/components/temporary-password";
import { Badge, Button, ErrorText, Field, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useCan } from "@/lib/manifest";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { currentBranding } from "@/lib/branding";

type How = "password" | "link" | "invite";
const METHOD_OF = { password: "admin_created", link: "admin_created", invite: "invite" } as const;
const HOW: Record<How, { title: string; text: string; submit: string }> = {
  password: { title: "Set a temporary password", text: "The account exists now. You give them the password; their account is set up when they first sign in.", submit: "Create user" },
  link: { title: "Send an activation link", text: "The account exists now. They choose their own password with a one-time link.", submit: "Create user and link" },
  invite: { title: "Send an invitation", text: "They open the link and create their account themselves.", submit: "Create invitation" },
};
const STEPS = ["User details", "Permissions", "Review"];

interface Role {
  id: string;
  key: string | null;
  name: string;
  description: string | null;
  permissions: string[];
}

/** What the page does after a link or an invitation was made (a temporary password is shown in the dialog itself). */
export interface Added {
  email: string;
  token?: string;
  kind: "activation" | "invite";
  roles: string[];
}

/** Permission keys by the area they belong to ("member.invite" under "member"), so a long role reads at a glance. */
function grouped(keys: string[]): [string, string[]][] {
  const by = new Map<string, string[]>();
  for (const k of [...keys].sort()) {
    const [area, ...rest] = k.split(".");
    by.set(area!, [...(by.get(area!) ?? []), rest.join(".")]);
  }
  return [...by.entries()];
}

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "That did not work");

/**
 * Add someone in three steps, the way cloud consoles create users: who they are and how they get in, what they may do
 * (roles on top of the Member role everyone has), then a review before anything is created.
 *
 * Ways in: a temporary password (the account exists at once and gets its keys at its first sign-in, usually with a
 * password of the person's own), a one-time activation link, or an invitation. Each belongs to a registration method the
 * organization can turn off; one that is off says so, and an owner can turn it on right here. Giving roles needs the
 * right to assign roles and your password, like Change roles; without that right the person starts as a Member.
 */
export function AddUserDialog({ onClose, onDone }: { onClose: () => void; onDone: (r?: Added) => void }) {
  const { run } = useStepUp();
  const canGiveRoles = useCan("admin.roles.action.assign");
  const [step, setStep] = useState(0);
  const [email, setEmail] = useState("");
  const [how, setHow] = useState<How>("password");
  const [choice, setChoice] = useState<TemporaryChoice>(DEFAULT_TEMPORARY);
  // undefined while loading; null when the settings cannot be read (the server decides then)
  const [methods, setMethods] = useState<string[] | null | undefined>(undefined);
  // null while loading; "none" when you cannot give roles (or cannot see them)
  const [roles, setRoles] = useState<{ member: Role | null; others: Role[]; held: Set<string> } | "none" | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [issued, setIssued] = useState<IssuedPassword | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  useEffect(() => {
    api<{ methods: string[] }>("GET", "/settings/registration").then(
      (r) => {
        setMethods(r.methods);
        if (!r.methods.includes("admin_created") && r.methods.includes("invite")) setHow("invite");
      },
      () => setMethods(null), // cannot read the settings: let the server decide
    );
  }, []);
  useEffect(() => {
    if (!canGiveRoles) return setRoles("none");
    api<{ roles: Role[]; catalog: { key: string; held: boolean }[] }>("GET", "/roles").then(
      (r) => setRoles({ member: r.roles.find((x) => x.key === "member") ?? null, others: r.roles.filter((x) => x.key !== "member"), held: new Set(r.catalog.filter((c) => c.held).map((c) => c.key)) }),
      () => setRoles("none"),
    );
  }, [canGiveRoles]);
  // Each step starts at its heading, so a screen reader hears where it is (not on first open: the email field has focus).
  useEffect(() => {
    if (moved.current) heading.current?.focus();
    moved.current = true;
  }, [step]);

  const loaded = methods !== undefined;
  const enabled = (k: How) => methods == null || methods.includes(METHOD_OF[k]);
  const to = email.trim().toLowerCase();
  const chosen = roles && roles !== "none" ? roles.others.filter((r) => picked.has(r.id)) : [];

  async function turnOn(k: How) {
    setError(null);
    try {
      const next = [...new Set([...(methods ?? []), METHOD_OF[k]])];
      const done = await run(() => api("PUT", "/settings/registration", { methods: next }), {
        confirm: true,
        title: k === "invite" ? "Allow invitations?" : "Allow creating accounts?",
        message: "Administrators can then add people this way. You can turn it off again in Settings → Organization.",
        confirmLabel: "Turn on",
      });
      if (done === CANCELLED) return;
      setMethods(next);
      setHow(k);
    } catch (e) {
      setError(e instanceof ApiError && e.code === "PERMISSION_DENIED" ? "Only an owner can turn this on (Settings → Organization)." : msg(e));
    }
  }

  function next(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    if (step === 0 && how === "password" && choice.mode === "custom") {
      const problem = passwordProblem(choice.custom, to, currentBranding().passwordMinLength);
      if (problem) return setError(problem);
    }
    setStep(step + 1);
  }

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const roleIds = chosen.map((r) => r.id);
    const names = chosen.map((r) => r.name);
    try {
      // Giving roles needs the account password: asked in a popup only when the server wants it. The temporary password
      // is made before, so a retry after the popup sends the same one.
      const extra = roleIds.length ? { roleIds } : {};
      if (how === "password") {
        const { password: temporary, payload } = await prepareTemporary(choice, to);
        const r = await run(() => api<{ temporaryPassword: { expiresAt: string; mustChange: boolean } }>("POST", "/users", { email: to, temporaryPassword: payload, ...extra }));
        if (r === CANCELLED) return;
        setIssued({ email: to, password: temporary, roles: names, ...r.temporaryPassword });
        return;
      }
      const r = await run((): Promise<{ token?: string; kind: "activation" | "invite" }> =>
        how === "link"
          ? api<{ activationToken?: string }>("POST", "/users", { email: to, ...extra }).then((x) => ({ token: x.activationToken, kind: "activation" as const }))
          : api<{ inviteToken?: string }>("POST", "/invitations", { email: to, ...extra }).then((x) => ({ token: x.inviteToken, kind: "invite" as const })),
      );
      if (r === CANCELLED) return;
      onDone({ email: to, roles: names, ...r });
    } catch (err) {
      setError(
        !(err instanceof ApiError)
          ? msg(err)
          : err.code === "REGISTRATION_DISABLED"
            ? "This way of adding people is turned off for your organization. Go back to turn it on, or choose another way."
            : err.code === "ESCALATION"
              ? "You can only give roles whose permissions you hold. Go back and choose others."
              : err.code === "PERMISSION_DENIED" && roleIds.length
                ? "You cannot give roles. Go back and clear them; an owner can add roles later."
                : err.message,
      );
    } finally {
      setBusy(false);
    }
  }

  if (issued) {
    return (
      <Modal title="User created" onClose={() => onDone()}>
        <SignInDetails issued={issued} onDone={() => onDone()} />
      </Modal>
    );
  }

  const title = (text: string) => (
    <h3 ref={heading} tabIndex={-1} className="text-[15px] font-bold outline-none">
      {text}
    </h3>
  );
  const footer = (primary: ReactNode) => (
    <div className="flex justify-end gap-2 border-t border-line pt-4">
      {step === 0 ? (
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      ) : (
        <Button type="button" variant="ghost" onClick={() => (setError(null), setStep(step - 1))}>
          Back
        </Button>
      )}
      {primary}
    </div>
  );

  return (
    <Modal title="Add user" description={step === 0 ? "Their vault is protected by a password only they know: with a temporary password, they choose their own at first sign-in." : undefined} onClose={onClose}>
      <FlowSteps steps={STEPS} current={step} />

      {step === 0 && (
        <form onSubmit={next} className="space-y-5">
          <Field name="email" type="email" label="Email" required autoFocus autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
          <fieldset className="space-y-2">
            <legend className="mb-1 text-[13px] font-semibold">How they get in</legend>
            {(Object.keys(HOW) as How[]).map((k) => {
              const on = enabled(k);
              return (
                <div key={k} className={clsx("rounded-xl p-3 ring-1 transition", !on ? "bg-raised/60 ring-line" : how === k ? "bg-brand-soft ring-brand/40" : "ring-line hover:bg-raised")}>
                  <label className={clsx("flex gap-3", on ? "cursor-pointer" : "cursor-not-allowed opacity-70")}>
                    <input type="radio" name="how" className="mt-1 accent-brand" checked={on && how === k} disabled={!on} onChange={() => setHow(k)} />
                    <span>
                      <span className="block text-sm font-semibold">{HOW[k].title}</span>
                      <span className="block text-xs text-muted">{on ? HOW[k].text : "Turned off for your organization."}</span>
                    </span>
                  </label>
                  {!on && (
                    <Button type="button" size="sm" variant="ghost" className="ml-7 mt-2" onClick={() => void turnOn(k)}>
                      Turn on
                    </Button>
                  )}
                </div>
              );
            })}
          </fieldset>
          {loaded && how === "password" && enabled("password") && <TemporaryPasswordFields value={choice} onChange={setChoice} email={to} />}
          <ErrorText error={error} />
          {footer(
            <Button type="submit" disabled={!loaded || !enabled(how)}>
              Next
            </Button>,
          )}
        </form>
      )}

      {step === 1 && (
        <form onSubmit={next} className="space-y-4">
          {title(`What ${to} can do`)}
          <p className="text-sm text-muted">Roles add to the Member role everyone has. They never give access to vault contents: that comes from sharing.</p>
          {roles === null ? (
            <p className="text-sm text-muted">Loading roles…</p>
          ) : (
            <ul aria-label="Roles" className="space-y-2">
              <li className="flex gap-3 rounded-xl bg-raised/60 p-3 ring-1 ring-line">
                <input type="checkbox" checked disabled aria-label="Member" className="mt-1 h-4 w-4 accent-brand" />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                    Member <Badge tone="neutral">Everyone</Badge>
                  </span>
                  <span className="block text-xs text-muted">
                    Their own vaults, sharing, the generator and their own sign-in
                    {roles !== "none" && roles.member ? ` · ${roles.member.permissions.length} permissions` : ""}.
                  </span>
                </span>
              </li>
              {roles !== "none" &&
                roles.others.map((r) => {
                  const missing = r.permissions.filter((p) => !roles.held.has(p));
                  const on = picked.has(r.id);
                  return (
                    <li key={r.id} className={clsx("rounded-xl p-3 ring-1 transition", missing.length ? "bg-raised/60 ring-line" : on ? "bg-brand-soft ring-brand/40" : "ring-line hover:bg-raised")}>
                      <label className={clsx("flex gap-3", missing.length ? "cursor-not-allowed" : "cursor-pointer")}>
                        <input
                          type="checkbox"
                          className="mt-1 h-4 w-4 accent-brand"
                          checked={on}
                          disabled={missing.length > 0}
                          onChange={(e) => {
                            const n = new Set(picked);
                            if (e.target.checked) n.add(r.id);
                            else n.delete(r.id);
                            setPicked(n);
                          }}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-semibold">{r.name}</span>
                          <span className="block text-xs text-muted">
                            {r.description ? `${r.description} · ` : ""}
                            {r.permissions.length} {r.permissions.length === 1 ? "permission" : "permissions"}
                          </span>
                          {missing.length > 0 && (
                            <span className="mt-1 flex items-center gap-1.5 text-xs text-warn">
                              <Lock className="h-3.5 w-3.5" aria-hidden />
                              Includes {missing.length === 1 ? "a permission" : `${missing.length} permissions`} you don&apos;t have
                            </span>
                          )}
                        </span>
                      </label>
                      <details className="ml-7 mt-1.5 text-xs">
                        <summary className="cursor-pointer font-semibold text-muted hover:text-ink">Show permissions</summary>
                        <dl className="mt-1.5 space-y-1">
                          {grouped(r.permissions).map(([area, names]) => (
                            <div key={area} className="flex gap-3">
                              <dt className="w-24 shrink-0 font-semibold text-muted">{area}</dt>
                              <dd className="min-w-0 flex-1 break-words font-mono leading-relaxed text-muted">{names.join(", ")}</dd>
                            </div>
                          ))}
                        </dl>
                      </details>
                    </li>
                  );
                })}
            </ul>
          )}
          {roles === "none" && <Notice>They start with the Member role. Only people who can assign roles (owners, by default) can add more, from their row in Users.</Notice>}
          <ErrorText error={error} />
          {footer(<Button type="submit">Next</Button>)}
        </form>
      )}

      {step === 2 && (
        <form onSubmit={create} className="space-y-4">
          {title("Review and create")}
          <dl aria-label="Review" className="divide-y divide-line rounded-xl bg-raised/60 px-4 text-sm">
            {(
              [
                ["Email", to],
                [
                  "How they get in",
                  how === "password"
                    ? `Temporary password (${choice.mode === "auto" ? "autogenerated" : "custom"}); ${choice.mustChange ? "they create a new one at first sign-in" : "they may keep it"}`
                    : HOW[how].title,
                ],
                ["Roles", ["Member", ...chosen.map((r) => r.name)].join(", ")],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="flex gap-3 py-2.5">
                <dt className="w-32 shrink-0 text-xs font-semibold text-muted">{k}</dt>
                <dd className="min-w-0 flex-1 break-words">{v}</dd>
              </div>
            ))}
          </dl>
          {chosen.length > 0 && <p className="text-xs text-muted">Giving roles asks for your account password, unless you confirmed it in the last 5 minutes.</p>}
          <ErrorText error={error} />
          {footer(
            <Button type="submit" disabled={busy || !enabled(how)} loading={busy}>
              {HOW[how].submit}
            </Button>,
          )}
        </form>
      )}
    </Modal>
  );
}
