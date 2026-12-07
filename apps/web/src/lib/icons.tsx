"use client";

import {
  Bell,
  BookOpen,
  Bot,
  Boxes,
  Briefcase,
  Building2,
  Calendar,
  Camera,
  Car,
  Cloud,
  Code,
  Container,
  Cpu,
  CreditCard,
  Database,
  FileText,
  Film,
  Fingerprint,
  Folder,
  Gamepad2,
  Globe,
  GraduationCap,
  HardDrive,
  Heart,
  House,
  Key,
  KeyRound,
  Landmark,
  Laptop,
  Lock,
  Mail,
  Monitor,
  Music,
  Network,
  Package,
  PiggyBank,
  Plane,
  Printer,
  Receipt,
  Router,
  Server,
  Shield,
  ShieldCheck,
  ShoppingCart,
  Smartphone,
  Star,
  Stethoscope,
  Terminal,
  User,
  Users,
  Wallet,
  Wifi,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "./api";
import { withBase } from "./base-path";
import { useSession } from "./session";

/** The icons everyone can pick, built in (imported one by one, so the rest of the icon set is not shipped). */
export const PREDEFINED: Record<string, LucideIcon> = {
  Server,
  Database,
  Cloud,
  Container,
  Cpu,
  HardDrive,
  Network,
  Router,
  Wifi,
  Terminal,
  Code,
  Bot,
  Monitor,
  Laptop,
  Smartphone,
  Printer,
  Camera,
  KeyRound,
  Key,
  Lock,
  Shield,
  ShieldCheck,
  Fingerprint,
  Mail,
  Bell,
  Calendar,
  FileText,
  Globe,
  Landmark,
  CreditCard,
  Wallet,
  PiggyBank,
  Receipt,
  ShoppingCart,
  Building2,
  Briefcase,
  House,
  Users,
  User,
  GraduationCap,
  Stethoscope,
  Heart,
  Star,
  Plane,
  Car,
  Gamepad2,
  Music,
  Film,
  BookOpen,
  Folder,
  Package,
  Boxes,
  Wrench,
  Zap,
};

/** A vault's or an item's icon, from the reference stored in its encrypted metadata. */
export type IconRef = { kind: "lucide"; name: string; Icon: LucideIcon } | { kind: "org"; id: string } | null;

const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** "lucide:Server" or "org:<uuid>"; anything else (or a built-in icon this version does not have) is no icon. */
export function parseIconRef(ref: string | null | undefined): IconRef {
  if (!ref) return null;
  const [kind, value] = [ref.slice(0, ref.indexOf(":")), ref.slice(ref.indexOf(":") + 1)];
  if (kind === "lucide" && Object.hasOwn(PREDEFINED, value)) return { kind, name: value, Icon: PREDEFINED[value]! };
  if (kind === "org" && ORG_ID.test(value)) return { kind, id: value };
  return null;
}

export const iconSrc = (id: string) => withBase(`/api/v1/icons/${id}/image`);

export interface OrgIcon {
  id: string;
  name: string;
  size: number;
  createdAt: string;
}

const Ctx = createContext<{ icons: OrgIcon[]; reload(): Promise<void> } | null>(null);

/** The organization's icons, read once after unlocking (and again after changes in Settings). */
export function IconsProvider({ children }: { children: ReactNode }) {
  const { status } = useSession();
  const [icons, setIcons] = useState<OrgIcon[]>([]);
  const reload = useCallback(async () => {
    try {
      setIcons((await api<{ icons: OrgIcon[] }>("GET", "/icons")).icons);
    } catch {
      setIcons([]);
    }
  }, []);
  useEffect(() => {
    if (status === "unlocked") void reload();
  }, [status, reload]);
  const value = useMemo(() => ({ icons, reload }), [icons, reload]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useOrgIcons = () => useContext(Ctx) ?? { icons: [] as OrgIcon[], reload: async () => undefined };
