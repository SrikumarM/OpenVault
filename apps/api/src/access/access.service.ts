import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { evaluate, PERMISSIONS, type Grant, type Result, type Scope } from "@pm/authorization";
import { PrismaService } from "../common/prisma.service";

const OWNER_PREFIXES = ["vault.", "folder.", "item.", "custom_field.", "sharing."];
const OWNER_EXTRA = ["export.execute", "export.encrypted", "export.plaintext"];
const OWNER_PERMISSIONS = [...PERMISSIONS.keys()].filter(
  (k) => OWNER_PREFIXES.some((p) => k.startsWith(p)) || OWNER_EXTRA.includes(k),
);

// Organization owners administer people and settings but are deliberately NOT given access to vault contents.
const ORG_EXCLUDED_PREFIXES = ["vault.", "folder.", "item.", "custom_field.", "sharing.", "export."];
const ORG_OWNER_PERMISSIONS = [...PERMISSIONS.keys()].filter((k) => !ORG_EXCLUDED_PREFIXES.some((p) => k.startsWith(p)));

/** Actions that need a recent re-authentication (docs/AUTHORIZATION.md section 6). */
const STEP_UP_PERMISSIONS = [
  "settings.registration.manage",
  "role.create",
  "role.update",
  "role.delete",
  "role.assign",
  "permission.assign",
  "permission.revoke",
  "export.plaintext",
  "logs.manage_retention",
  "logs.manage_storage",
  "escrow.manage",
  "escrow.recover_member",
];
export const STEP_UP_WINDOW_SECONDS = 300;

const MAX_FOLDER_DEPTH = 32;

export interface VaultAccess {
  vaultId: string;
  decision: Result;
}

/** One place that answers "may this user do X to this resource?". Callers never build chains themselves. */
@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Resolves the scope chain, loads grants and evaluates.
   * Not a member -> 404 (existence is not revealed). Member without permission -> 403.
   */
  async require(
    userId: string,
    vaultId: string,
    permission: string,
    target: { folderId?: string | null; itemId?: string } = {},
  ): Promise<void> {
    const vault = await this.prisma.vault.findUnique({
      where: { id: vaultId },
      select: { id: true, ownerId: true, orgId: true },
    });
    const isMember =
      !!vault &&
      (vault.ownerId === userId ||
        (await this.prisma.keyEnvelope.count({ where: { vaultId, userId } })) > 0);
    if (!vault || !isMember) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

    const chain: Scope[] = [];
    if (target.itemId) chain.push({ type: "item", id: target.itemId });
    chain.push(...(await this.folderChain(vaultId, target.folderId ?? null)));
    chain.push({ type: "vault", id: vault.id });
    if (vault.orgId) chain.push({ type: "organization", id: vault.orgId });

    const rows = await this.prisma.grant.findMany({ where: { userId, permission } });
    const grants: Grant[] = rows.map((g) => ({
      id: g.id,
      permission: g.permission,
      effect: g.effect,
      scope: { type: g.scopeType as Scope["type"], id: g.scopeId },
      validFrom: g.validFrom,
      expiresAt: g.expiresAt,
    }));
    if (vault.ownerId === userId && OWNER_PERMISSIONS.includes(permission)) {
      grants.push({ permission, effect: "ALLOW", scope: { type: "vault", id: vault.id } });
    }

    const decision = evaluate({ permission, chain, grants });
    if (decision.decision !== "ALLOWED") {
      throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    }
  }

  /**
   * Organization-level check (people, settings). Returns the organization id.
   * Owners hold all administrative permissions; others need an explicit grant on the organization.
   */
  async requireOrg(userId: string, permission: string, stepUpAt?: Date | null): Promise<string> {
    const membership = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null } });
    if (!membership) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });

    const rows = await this.prisma.grant.findMany({ where: { userId, permission } });
    const grants: Grant[] = rows.map((g) => ({
      id: g.id,
      permission: g.permission,
      effect: g.effect,
      scope: { type: g.scopeType as Scope["type"], id: g.scopeId },
      validFrom: g.validFrom,
      expiresAt: g.expiresAt,
    }));
    if (membership.isOwner && ORG_OWNER_PERMISSIONS.includes(permission)) {
      grants.push({ permission, effect: "ALLOW", scope: { type: "organization", id: membership.orgId } });
    }
    const result = evaluate({
      permission,
      chain: [{ type: "organization", id: membership.orgId }],
      grants,
      policies: { stepUpPermissions: STEP_UP_PERMISSIONS, stepUpWindowSeconds: STEP_UP_WINDOW_SECONDS },
      actor: { stepUpAt },
    });
    if (result.decision === "STEP_UP_REQUIRED") {
      throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
    }
    if (result.decision !== "ALLOWED") throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    return membership.orgId;
  }

  /** Folder and its ancestors, nearest first. Bounded to stop cycles from looping forever. */
  private async folderChain(vaultId: string, folderId: string | null): Promise<Scope[]> {
    const out: Scope[] = [];
    let current = folderId;
    for (let i = 0; current && i < MAX_FOLDER_DEPTH; i++) {
      out.push({ type: "folder", id: current });
      const f: { parentId: string | null } | null = await this.prisma.folder.findFirst({
        where: { id: current, vaultId },
        select: { parentId: true },
      });
      current = f?.parentId ?? null;
    }
    return out;
  }
  /**
   * What would happen if this user tried this? Used by the administration simulator. Never throws for a
   * denial; returns the engine's decision and trace so an admin can see which rule decided.
   */
  async simulate(userId: string, permission: string, vaultId?: string): Promise<Result & { note?: string }> {
    const rows = await this.prisma.grant.findMany({ where: { userId, permission } });
    const grants: Grant[] = rows.map((g) => ({
      id: g.id,
      permission: g.permission,
      effect: g.effect,
      scope: { type: g.scopeType as Scope["type"], id: g.scopeId },
      validFrom: g.validFrom,
      expiresAt: g.expiresAt,
    }));
    const chain: Scope[] = [];
    let note: string | undefined;
    if (vaultId) {
      const vault = await this.prisma.vault.findUnique({ where: { id: vaultId }, select: { id: true, ownerId: true, orgId: true } });
      const member = !!vault && (vault.ownerId === userId || (await this.prisma.keyEnvelope.count({ where: { vaultId, userId } })) > 0);
      if (!vault || !member) return { ...evaluate({ permission, chain: [], grants: [] }), note: "Not a member of this vault: the server answers 404." };
      chain.push({ type: "vault", id: vault.id });
      if (vault.orgId) chain.push({ type: "organization", id: vault.orgId });
      if (vault.ownerId === userId && OWNER_PERMISSIONS.includes(permission)) {
        grants.push({ permission, effect: "ALLOW", scope: { type: "vault", id: vault.id } });
      }
    } else {
      const membership = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null } });
      if (!membership) return { ...evaluate({ permission, chain: [], grants: [] }), note: "Not an active member of the organization." };
      chain.push({ type: "organization", id: membership.orgId });
      if (membership.isOwner && ORG_OWNER_PERMISSIONS.includes(permission)) {
        grants.push({ permission, effect: "ALLOW", scope: { type: "organization", id: membership.orgId } });
      }
    }
    const result = evaluate({ permission, chain, grants, policies: { stepUpPermissions: STEP_UP_PERMISSIONS, stepUpWindowSeconds: STEP_UP_WINDOW_SECONDS }, actor: { stepUpAt: null } });
    return note ? { ...result, note } : result;
  }
}
