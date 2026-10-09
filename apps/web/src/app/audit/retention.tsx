"use client";

import { deriveLoginAuthKey, type LoginKeys } from "@pm/crypto";
import { useState } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";

interface Retention {
  days: number | null;
  anchorSeq: string;
  forwarding: { enabled: boolean; forwardedSeq: string };
}

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}

/** Retention and forwarding. Purged events are replaced by a chain anchor, so integrity checks keep passing. */
export function RetentionCard() {
  const [state, setState] = useState<Retention | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function run(e: { preventDefault(): void; currentTarget: EventTarget }, action: "show" | "save" | "purge" | "forward") {
    e.preventDefault();
    const target = e.currentTarget as HTMLFormElement & { form?: HTMLFormElement };
    const f = new FormData(target.form ?? target);
    setError(null);
    setNotice(null);
    try {
      await stepUp(String(f.get("password")));
      if (action === "save") {
        const raw = String(f.get("days") ?? "").trim();
        await api("POST", "/audit/retention", { days: raw === "" ? null : Number(raw) });
        setNotice(raw === "" ? "Events are kept forever." : `Events older than ${raw} days will be removed.`);
      } else if (action === "purge") {
        const r = await api<{ removed: number }>("POST", "/audit/purge");
        setNotice(`${r.removed} old events removed.`);
      } else if (action === "forward") {
        const r = await api<{ sent: number }>("POST", "/audit/forward");
        setNotice(`${r.sent} events delivered.`);
      }
      setState(await api<Retention>("GET", "/audit/retention"));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong");
    }
  }

  return (
    <Card title="Retention and forwarding">
      <ErrorText error={error} />
      {notice && (
        <p role="status" className="mb-2 text-sm">
          {notice}
        </p>
      )}
      {state && (
        <p className="mb-3 text-sm text-muted">
          {state.days ? `Keeping ${state.days} days.` : "Keeping everything."} Forwarding is {state.forwarding.enabled ? `on (delivered up to event ${state.forwarding.forwardedSeq})` : "off"}.
        </p>
      )}
      <form className="space-y-3" onSubmit={(e) => run(e, "show")}>
        <Field name="days" type="number" min={30} max={3650} label="Keep events for (days, empty = forever)" placeholder="365" defaultValue={state?.days ?? ""} />
        <Field name="password" type="password" label="Confirm with account password" required autoComplete="current-password" />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="ghost">
            Show settings
          </Button>
          <Button type="button" onClick={(e) => run(e, "save")}>
            Save
          </Button>
          <Button type="button" variant="ghost" onClick={(e) => run(e, "purge")}>
            Purge now
          </Button>
          {state?.forwarding.enabled && (
            <Button type="button" variant="ghost" onClick={(e) => run(e, "forward")}>
              Send pending events
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}
