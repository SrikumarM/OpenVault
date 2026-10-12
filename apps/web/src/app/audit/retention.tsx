"use client";

import { useState } from "react";
import { Button, Card, ErrorText, Field } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { CANCELLED, useStepUp } from "@/lib/step-up";

interface Retention {
  days: number | null;
  anchorSeq: string;
  forwarding: { enabled: boolean; forwardedSeq: string };
}

/** Retention and forwarding. Purged events are replaced by a chain anchor, so integrity checks keep passing. */
export function RetentionCard() {
  const { run: confirmed } = useStepUp();
  const [state, setState] = useState<Retention | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function run(e: { preventDefault(): void; currentTarget: EventTarget }, action: "show" | "save" | "purge" | "forward") {
    e.preventDefault();
    const target = e.currentTarget as HTMLFormElement & { form?: HTMLFormElement };
    const f = new FormData(target.form ?? target);
    setError(null);
    setNotice(null);
    // The account password is asked in a popup only when the server wants it (once per five minutes).
    try {
      if (action === "save") {
        const raw = String(f.get("days") ?? "").trim();
        if ((await confirmed(() => api("POST", "/audit/retention", { days: raw === "" ? null : Number(raw) }))) === CANCELLED) return;
        setNotice(raw === "" ? "Events are kept forever." : `Events older than ${raw} days will be removed.`);
      } else if (action === "purge") {
        const r = await confirmed(() => api<{ removed: number }>("POST", "/audit/purge"), {
          confirm: true,
          destructive: true,
          title: "Remove old events now?",
          message: "Events older than the retention period are deleted for good. A chain anchor keeps integrity checks passing.",
          confirmLabel: "Purge now",
        });
        if (r === CANCELLED) return;
        setNotice(`${r.removed} old events removed.`);
      } else if (action === "forward") {
        const r = await confirmed(() => api<{ sent: number }>("POST", "/audit/forward"));
        if (r === CANCELLED) return;
        setNotice(`${r.sent} events delivered.`);
      }
      const shown = await confirmed(() => api<Retention>("GET", "/audit/retention"));
      if (shown !== CANCELLED) setState(shown);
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
