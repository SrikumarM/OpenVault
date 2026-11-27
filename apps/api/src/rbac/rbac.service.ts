import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from "@nestjs/common";
import { PERMISSIONS } from "@pm/authorization";
import type { Prisma, Resource } from "@prisma/client";
import { AccessService } from "../access/access.service";
import { PrismaService } from "../common/prisma.service";
import { RESOURCE_TREE } from "./resource-tree";
import { BASELINE_ROLE_KEY, editableIn, roleAssignable, SYSTEM_ROLES } from "./system-roles";

type Db = Prisma.TransactionClient | PrismaService;

/** A role about to be given to someone, with what it contains. */
export interface GivenRole {
  id: string;
  name: string;
  permissions: string[];
}

/**
 * Nodes the browser decides (the server never sees a password, so it cannot stop it being shown or copied): they need
 * `item.read`, and disappear when the person is denied the stricter permission named here (ADR-017).
 */
const DENIED_HIDES: Record<string, string> = {
  "vault.items.action.view_decrypted": "item.reveal",
  "vault.items.action.copy": "item.copy",
};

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

  /**
   * Creates the system roles of an organization and makes their permissions match the code. The one exception is the
   * part of a role the organization may change (the Member role's self-service permissions): a default is put in once,
   * and after that the organization's choice stands, so taking one out is not undone at the next start.
   */
  async ensureOrgRoles(orgId: string, db: Db = this.prisma): Promise<void> {
    for (const def of SYSTEM_ROLES) {
      const role = await db.role.upsert({
        where: { orgId_key: { orgId, key: def.key } },
        create: { orgId, key: def.key, name: def.name, description: def.description, system: true },
        update: { name: def.name, description: def.description, system: true },
      });
      const editable = editableIn(def.key);
      const have = new Set((await db.rolePermission.findMany({ where: { roleId: role.id }, select: { permission: true } })).map((r) => r.permission));
      const seeded = new Set(role.seededPermissions);
      const want = new Set(def.permissions.filter((p) => !editable(p) || have.has(p) || !seeded.has(p)));
      const extra = [...have].filter((p) => !want.has(p));
      const missing = [...want].filter((p) => !have.has(p));
      if (extra.length) await db.rolePermission.deleteMany({ where: { roleId: role.id, permission: { in: extra } } });
      if (missing.length) await db.rolePermission.createMany({ data: missing.map((permission) => ({ roleId: role.id, permission })) });
      const defaults = def.permissions.filter(editable);
      if (defaults.some((p) => !seeded.has(p))) await db.role.update({ where: { id: role.id }, data: { seededPermissions: [...new Set([...seeded, ...defaults])] } });
    }
    // Permissions the code no longer knows (renamed or retired) leave every role, custom ones included.
    await db.rolePermission.deleteMany({ where: { role: { orgId }, permission: { notIn: [...PERMISSIONS.keys()] } } });
  }

  /** Rejects permissions that cannot be in a role, and ones the giver does not hold: nobody hands out more than they have. */
  async checkGivable(userId: string, permissions: string[]): Promise<void> {
    const bad = permissions.filter((p) => !roleAssignable(p));
    if (bad.length) {
      throw new BadRequestException({ code: "NOT_ASSIGNABLE", message: "Access to vault contents comes from sharing a vault, not from a role", details: { permissions: bad } });
    }
    const { permissions: held } = await this.access.orgPermissions(userId);
    const over = permissions.filter((p) => !held.has(p));
    if (over.length) {
      throw new ForbiddenException({ code: "ESCALATION", message: "You can only give permissions you hold yourself", details: { permissions: over } });
    }
  }

  /**
   * The roles `me` may give someone they are adding, checked before anything is created: giving roles needs
   * `role.assign` with a recently confirmed password, the roles must be this organization's (the Member role is already
   * everyone's), and nothing in them may be more than the giver holds.
   */
  async rolesToGive(me: string, orgId: string, roleIds: string[] | undefined, stepUpAt: Date | null): Promise<GivenRole[]> {
    const wanted = [...new Set(roleIds ?? [])];
    if (!wanted.length) return [];
    await this.access.requireOrg(me, "role.assign", stepUpAt);
    const roles = await this.prisma.role.findMany({ where: { orgId, id: { in: wanted } }, include: { permissions: true } });
    if (roles.length !== wanted.length) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    if (roles.some((r) => r.key === BASELINE_ROLE_KEY)) throw new BadRequestException({ code: "BASELINE_ROLE", message: "Everyone has the Member role already" });
    const given = roles.map((r) => ({ id: r.id, name: r.name, permissions: r.permissions.map((p) => p.permission) }));
    await this.checkGivable(me, [...new Set(given.flatMap((r) => r.permissions))]);
    return given;
  }

  /**
   * The roles an invitation still gives when it is accepted: those that still exist, and that whoever invited could still
   * give now. Someone who lost the right to assign roles (or left) since inviting hands out none, quietly: the person
   * joins with the Member role and an administrator can add roles later.
   */
  async rolesStillGivable(inviter: string, orgId: string, roleIds: string[], db: Db = this.prisma): Promise<GivenRole[]> {
    if (!roleIds.length) return [];
    const { orgId: inviterOrg, permissions: held } = await this.access.orgPermissions(inviter);
    if (inviterOrg !== orgId || !held.has("role.assign")) return [];
    const roles = await db.role.findMany({ where: { orgId, id: { in: roleIds }, OR: [{ key: null }, { key: { not: BASELINE_ROLE_KEY } }] }, include: { permissions: true } });
    return roles
      .map((r) => ({ id: r.id, name: r.name, permissions: r.permissions.map((p) => p.permission) }))
      .filter((r) => r.permissions.every((p) => roleAssignable(p) && held.has(p)));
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
    const denied = await this.access.orgDenied(userId, [...new Set(Object.values(DENIED_HIDES))]);
    const caps = await this.access.itemCapabilities(userId);

    const allowedByPermission = (r: Resource): boolean => {
      const stricter = DENIED_HIDES[r.key];
      if (stricter && (denied.has(stricter) || (caps && !caps.has(stricter)))) return false;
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
