"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { VaultDetailsDialog } from "./vault-dialogs";

/**
 * Hosts the New vault dialog for the whole app. Anything can ask for it with a `pm:new-vault` event: the Vaults page,
 * the first-vault screen, the finder (Ctrl+K). The vaults themselves are listed on the Vaults page, not in the sidebar.
 */
export function NewVaultDialogHost() {
  const router = useRouter();
  const path = usePathname();
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const open = () => setCreating(true);
    window.addEventListener("pm:new-vault", open);
    return () => window.removeEventListener("pm:new-vault", open);
  }, []);
  return creating ? <VaultDetailsDialog onClose={() => setCreating(false)} onSaved={() => path !== "/vault" && router.push("/vault")} /> : null;
}
