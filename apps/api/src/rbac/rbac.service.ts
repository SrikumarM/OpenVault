import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Prisma, Resource } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { PrismaService } from "../common/prisma.service";
import { RESOURCE_TREE } from "./resource-tree";
import { SYSTEM_ROLES } from "./system-roles";

type Db = Prisma.TransactionClient | PrismaService;

export interface ManifestNode {
  key: string;
  type: "MENU" | "SUBMENU" | "TAB" | "ACTION";
  label: string;
  route: string | null;
  icon: string | null;
  access: "VIEW" | "MANAGE";
  children: ManifestNode[];
}

export interface Manifest {
  /** Changes when the person's roles or grants change; the app reloads the menu when it sees a new one. */
  permVersion: number;
  nodes: ManifestNode[];
  /** Keys of every node (menu, tab or action) the person may use, flat, for quick checks in the UI. */
  allowed: string[];
}

/** Keeps the roles and the menu tree in the database in step with the code, and builds a person's menu from them. */
@Injectable()
export class RbacService implements OnModuleInit {
  private readonly log = new Logger(RbacService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.syncResources();
      for (const org of await this.prisma.organization.findMany({ select: { id: true } })) await this.ensureOrgRoles(org.id);
    } catch (e) {
      // A missing table means migrations have not run yet; the real error shows when the app first touches the database.
      this.log.warn(`could not sync roles and menu: ${e instanceof Error ? e.message : "error"}`);
    }
  }

  /** Upserts every node, parents first, and switches off nodes that are no longer in the tree. */
  async syncResources(): Promise<void> {
    const ids = new Map<string, string>();
    let order = 0;
    for (const def of RESOURCE_TREE) {
      const parentId = def.parent ? ids.get(def.parent) : undefined;
      if (def.parent && !parentId) throw new Error(`resource ${def.key}: unknown parent ${def.parent}`);
      const data = {
        parentId: parentId ?? null,
        type: def.type,
        label: def.label,
        route: def.route ?? null,
        icon: def.icon ?? null,
        sortOrder: order++,
        permission: def.permission ?? null,
        access: def.access ?? "VIEW",
        scope: def.scope ?? "ORG",
        active: true,
      } as const;
      const row = await this.prisma.resource.upsert({ where: { key: def.key }, create: { key: def.key, ...data }, update: data });
      ids.set(def.key, row.id);
    }
    await this.prisma.resource.updateMany({ where: { key: { notIn: [...ids.keys()] } }, data: { active: false } });
  }

  /** Creates the system roles of an organization and makes their permissions match the code. */
  async ensureOrgRoles(orgId: string, db: Db = this.prisma): Promise<void> {
    for (const def of SYSTEM_ROLES) {
      const role = await db.role.upsert({
        where: { orgId_key: { orgId, key: def.key } },
        create: { orgId, key: def.key, name: def.name, description: def.description, system: true },
        update: { name: def.name, description: def.description, system: true },
      });
      const have = new Set((await db.rolePermission.findMany({ where: { roleId: role.id }, select: { permission: true } })).map((r) => r.permission));
      const want = new Set(def.permissions);
      const extra = [...have].filter((p) => !want.has(p));
      const missing = [...want].filter((p) => !have.has(p));
      if (extra.length) await db.rolePermission.deleteMany({ where: { roleId: role.id, permission: { in: extra } } });
      if (missing.length) await db.rolePermission.createMany({ data: missing.map((permission) => ({ roleId: role.id, permission })) });
    }
  }

  /** The menu this person may see. `vaultId` is the vault they are working in, which decides the vault-level nodes. */
  async manifest(userId: string, vaultId?: string): Promise<Manifest> {
    const [{ permissions: org }, user, rows] = await Promise.all([
      this.access.orgPermissions(userId),
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { permVersion: true } }),
      this.prisma.resource.findMany({ where: { active: true }, orderBy: { sortOrder: "asc" } }),
    ]);
    const vaultNeeded = [...new Set(rows.filter((r) => r.scope === "VAULT" && r.permission && !r.permission.endsWith(".menu.view")).map((r) => r.permission!))];
    const inVault = vaultId ? await this.access.vaultPermissions(userId, vaultId, vaultNeeded) : new Set<string>();

    const allowedByPermission = (r: Resource): boolean => {
      if (!r.permission) return true;
      if (r.scope === "VAULT" && !r.permission.endsWith(".menu.view")) return inVault.has(r.permission);
      return org.has(r.permission);
    };

    const children = new Map<string | null, Resource[]>();
    for (const r of rows) children.set(r.parentId, [...(children.get(r.parentId) ?? []), r]);
    const allowed: string[] = [];
    const build = (parent: string | null): ManifestNode[] => {
      const out: ManifestNode[] = [];
      for (const r of children.get(parent) ?? []) {
        if (!allowedByPermission(r)) continue;
        const kids = build(r.id);
        // A heading with nothing under it (no page of its own, nothing the person may use) is not worth showing.
        if (!r.route && r.type !== "ACTION" && r.type !== "TAB" && kids.length === 0) continue;
        allowed.push(r.key);
        out.push({ key: r.key, type: r.type, label: r.label, route: r.route, icon: r.icon, access: r.access, children: kids });
      }
      return out;
    };
    return { permVersion: user.permVersion, nodes: build(null), allowed };
  }
}
