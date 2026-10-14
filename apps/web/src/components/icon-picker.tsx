"use client";

import type { VaultColor } from "@pm/crypto";
import { clsx } from "clsx";
import { Building2, Shapes } from "lucide-react";
import { useState } from "react";
import { PREDEFINED, iconSrc, parseIconRef, useOrgIcons } from "@/lib/icons";
import { EntityIcon } from "./entity-icon";
import { Modal } from "./modal";
import { Button, TabStrip } from "./ui";

/**
 * Choose an icon for a vault or an item: one built in, or one from the organization's library. The choice is stored
 * inside the vault's or item's encrypted metadata.
 */
export function IconPicker({ value, onChange, name, tint }: { value?: string; onChange: (v: string | undefined) => void; name: string; tint?: VaultColor }) {
  const [open, setOpen] = useState(false);
  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
  };
  return (
    <div className="space-y-1.5">
      <span className="block text-[13px] font-semibold">Icon</span>
      <div className="flex flex-wrap items-center gap-2">
        <EntityIcon icon={value} name={name || "?"} tint={tint} />
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>
          {value ? "Change icon" : "Choose an icon"}
        </Button>
        {value && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(undefined)}>
            Use the first letter
          </Button>
        )}
      </div>
      {open && <IconPickerDialog value={value} onPick={pick} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** The icon choice itself, built in or from the organization's library, in a dialog. */
export function IconPickerDialog({
  value,
  onPick,
  onClose,
  title = "Choose an icon",
  description = "Shown next to the name. Stored encrypted with it.",
}: {
  value?: string | null;
  onPick: (v: string) => void;
  onClose: () => void;
  title?: string;
  description?: string;
}) {
  const { icons } = useOrgIcons();
  const ref = parseIconRef(value);
  const [tab, setTab] = useState<"builtin" | "org">(ref?.kind === "org" ? "org" : "builtin");
  const pick = onPick;
  const cell = (selected: boolean) =>
    clsx("grid h-11 w-11 place-items-center rounded-xl ring-1 transition", selected ? "bg-brand-soft text-brand ring-brand" : "bg-panel text-ink ring-line hover:bg-raised hover:ring-brand/40");
  return (
    <Modal title={title} description={description} onClose={onClose}>
      <div className="space-y-4">
        <TabStrip
          label="Icon set"
          tabs={
            [
              ["builtin", "Built in", Shapes],
              ["org", "Organization", Building2],
            ] as const
          }
          value={tab}
          onChange={setTab}
        />
        {tab === "builtin" ? (
          <ul aria-label="Built-in icons" className="grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-2">
            {Object.entries(PREDEFINED).map(([key, Icon]) => {
              const v = `lucide:${key}`;
              return (
                <li key={key}>
                  <button type="button" aria-label={key} aria-pressed={value === v} title={key} onClick={() => pick(v)} className={cell(value === v)}>
                    <Icon className="h-5 w-5" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : icons.length === 0 ? (
          <p className="rounded-xl bg-raised/60 p-4 text-sm text-muted">Your organization has no icons of its own yet. Administrators add them in Settings → Icons.</p>
        ) : (
          <ul aria-label="Organization icons" className="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-2">
            {icons.map((i) => {
              const v = `org:${i.id}`;
              return (
                <li key={i.id}>
                  <button type="button" aria-label={i.name} aria-pressed={value === v} onClick={() => pick(v)} className={clsx(cell(value === v), "h-auto w-full gap-1 p-2")}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- a small same-origin picture */}
                    <img src={iconSrc(i.id)} alt="" className="h-7 w-7 object-contain" />
                    <span className="w-full truncate text-[11px] text-muted">{i.name}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
