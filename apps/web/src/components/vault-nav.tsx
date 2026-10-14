"use client";

import { usePathname, useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { useCan } from "@/lib/manifest";
import { Button } from "./ui";
import { VaultDetailsDialog } from "./vault-dialogs";

/** May this person create a vault? `vault.create`, which a Deny rule takes away (ADR-017). */
export const useCanCreateVault = () => useCan("vaults.action.create");

/**
 * "Create a vault", or, for someone whose organization does not let them, a line saying so and what to do instead.
 * `onClick` defaults to the app-wide New vault dialog.
 */
export function CreateVaultButton({ label = "Create a vault", className, onClick }: { label?: string; className?: string; onClick?: () => void }) {
  if (!useCanCreateVault()) return <p className={`${className ?? ""} text-sm text-muted`}>Your organization does not let you create vaults. Ask someone to share a vault with you, or ask an administrator.</p>;
  return (
    <Button icon={Plus} className={className} onClick={onClick ?? (() => window.dispatchEvent(new Event("pm:new-vault")))}>
      {label}
    </Button>
  );
}

/**
 * Hosts the New vault dialog for the whole app. Anything can ask for it with a `pm:new-vault` event: the Vaults page,
 * the first-vault screen, the finder (Ctrl+K). The vaults themselves are listed on the Vaults page, not in the sidebar.
 */
export function NewVaultDialogHost() {
  const router = useRouter();
  const path = usePathname();
  const [creating, setCreating] = useState(false);
  const allowed = useCanCreateVault();
  useEffect(() => {
    const open = () => allowed && setCreating(true);
    window.addEventListener("pm:new-vault", open);
    return () => window.removeEventListener("pm:new-vault", open);
  }, [allowed]);
  return creating ? <VaultDetailsDialog onClose={() => setCreating(false)} onSaved={() => path !== "/vault" && router.push("/vault")} /> : null;
}
