"use client";

import { ICON_MAX_BYTES } from "@pm/validation";
import { ImagePlus, Pencil, Trash2 } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";
import { useDialogs } from "@/components/dialogs";
import { Button, Card, EmptyState, ErrorText } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { PREDEFINED, iconSrc, useOrgIcons } from "@/lib/icons";

const SIDE = 64;

/**
 * Draws a picture (PNG, JPEG or SVG) onto a small square canvas and returns it as PNG. Redrawing keeps only pixels:
 * whatever else a file carried (scripts in an SVG, metadata) is left behind.
 */
export async function toIconPng(file: File, SIDE = 64): Promise<Uint8Array> {
  // Read as a data: address (the page only shows pictures from itself or data: addresses, never blob:).
  const url = await new Promise<string>((done, fail) => {
    const r = new FileReader();
    r.onload = () => done(String(r.result));
    r.onerror = () => fail(new Error("That file could not be read"));
    r.readAsDataURL(file);
  });
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = SIDE;
    canvas.height = SIDE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser cannot prepare pictures");
    const w = img.naturalWidth || SIDE;
    const h = img.naturalHeight || SIDE;
    const scale = Math.min(SIDE / w, SIDE / h);
    ctx.drawImage(img, (SIDE - w * scale) / 2, (SIDE - h * scale) / 2, w * scale, h * scale);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
    if (!blob) throw new Error("The picture could not be prepared");
    return new Uint8Array(await blob.arrayBuffer());
  } catch (e) {
    throw e instanceof Error && e.message.startsWith("The ") ? e : new Error("That file is not a picture this browser can read");
  }
}

export const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "That did not work");

/**
 * The organization's icons, for vaults and items. Built-in ones are always there; administrators add the
 * organization's own (a logo, a customer, a system), which everyone can then pick.
 */
export function IconsCard({ canManage = true }: { canManage?: boolean }) {
  const { icons, reload } = useOrgIcons();
  const { prompt, confirm, toast } = useDialogs();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const png = await toIconPng(file);
      if (png.length > ICON_MAX_BYTES) throw new Error("That picture is too detailed to keep as an icon. Try a simpler one.");
      const name = await prompt({ title: "Name this icon", label: "Name", confirmLabel: "Add icon", message: "People see the name when they pick it." });
      if (!name) return;
      await api("POST", "/icons", { name: name.trim().slice(0, 40), data: b64u(png) });
      await reload();
      toast(`Added the icon "${name.trim()}".`);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  async function rename(id: string, current: string) {
    const name = await prompt({ title: `Rename "${current}"`, label: "Name", confirmLabel: "Rename" });
    if (!name) return;
    setError(null);
    try {
      await api("PATCH", `/icons/${id}`, { name: name.trim() });
      await reload();
    } catch (err) {
      setError(msg(err));
    }
  }

  async function remove(id: string, name: string) {
    if (!(await confirm({ title: `Delete the icon "${name}"?`, message: "Vaults and items that use it show their first letter instead.", confirmLabel: "Delete icon", destructive: true }))) return;
    setError(null);
    try {
      await api("DELETE", `/icons/${id}`);
      await reload();
      toast(`Deleted the icon "${name}".`);
    } catch (err) {
      setError(msg(err));
    }
  }

  return (
    <>
      <Card title="Your organization's icons">
        <p className="mb-4 text-sm text-muted">
          Everyone can pick these for a vault or an item. Upload a PNG, JPEG or SVG: it is redrawn as a small {SIDE}×{SIDE} picture, so only the image itself is kept.
        </p>
        <ErrorText error={error} />
        <input ref={input} type="file" accept="image/png,image/jpeg,image/svg+xml" className="sr-only" aria-label="Picture for a new icon" onChange={(e) => void upload(e)} />
        {canManage ? (
          <Button icon={ImagePlus} loading={busy} onClick={() => input.current?.click()}>
            Add an icon
          </Button>
        ) : (
          <p className="text-xs text-muted">You can see these icons but not change them.</p>
        )}
        {icons.length === 0 ? (
          <div className="mt-4">
            <EmptyState icon={ImagePlus} title="No icons of your own yet">
              Add your organization&apos;s logo, or the logos of systems you keep keys for.
            </EmptyState>
          </div>
        ) : (
          <ul aria-label="Organization icons" className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-3">
            {icons.map((i) => (
              <li key={i.id} className="flex items-center gap-2 rounded-xl bg-raised/60 p-2.5 ring-1 ring-line">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-panel ring-1 ring-line">
                  {/* eslint-disable-next-line @next/next/no-img-element -- a small same-origin picture */}
                  <img src={iconSrc(i.id)} alt="" className="h-7 w-7 object-contain" />
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{i.name}</span>
                {canManage && (
                <>
                <button type="button" aria-label={`Rename the icon ${i.name}`} onClick={() => void rename(i.id, i.name)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-line/60 hover:text-ink">
                  <Pencil className="h-4 w-4" aria-hidden />
                </button>
                <button type="button" aria-label={`Delete the icon ${i.name}`} onClick={() => void remove(i.id, i.name)} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger">
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
                </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Built in">
        <p className="mb-4 text-sm text-muted">Always available to everyone.</p>
        <ul aria-label="Built-in icons" className="grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-2">
          {Object.entries(PREDEFINED).map(([key, Icon]) => (
            <li key={key} title={key} className="grid h-11 w-11 place-items-center rounded-xl bg-raised/60 text-ink ring-1 ring-line">
              <Icon className="h-5 w-5" aria-label={key} />
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
