import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { evaluate, PERMISSIONS, type Grant, type Result, type Scope } from "@pm/authorization";
import { PrismaService } from "../common/prisma.service";
import { BASELINE_ROLE_KEY, isContentPermission, isItemCapability, roleAssignable } from "../rbac/system-roles";

const OWNER_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing."];
const OWNER_EXTRA = ["export.execute", "export.encrypted", "export.plaintext"];
const OWNER_PERMISSIONS = [...PERMISSIONS.keys()].filter(
  (k) => OWNER_PREFIXES.some((p) => k.startsWith(p)) || OWNER_EXTRA.includes(k),
);

// Organization owners administer people and settings but are deliberately NOT given access to vault contents.
const ORG_EXCLUDED_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing.", "export."];
// What owners may do with keys (item.*) is theirs too, so they can hand it out in a role; a role still opens no vault (ADR-018).
const ORG_OWNER_PERMISSIONS = [...PERMISSIONS.keys()].filter((k) => !ORG_EXCLUDED_PREFIXES.some((p) => k.startsWith(p)) || k.startsWith("item."));

/** Actions that need a recent re-authentication (docs/AUTHORIZATION.md section 6). */
const STEP_UP_PERMISSIONS = [
  "settings.registration.manage",
  "security.manage",
  "organization.update",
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
  "member.reset_mfa",
  "member.reset_passkeys",
  "member.suspend",
  "member.remove",
  "backup.run",
  "backup.manage",
  "backup.download",
];

/** For actions on a vault that need a recent re-authentication (deleting a vault). */
export function assertRecentStepUp(stepUpAt: Date | null | undefined): void {
  if (!stepUpAt || Date.now() - stepUpAt.getTime() > STEP_UP_WINDOW_SECONDS * 1000) {
    throw new ForbiddenException({ code: "STEP_UP_REQUIRED", message: "Re-enter your password to continue" });
  }
}

export const STEP_UP_WINDOW_SECONDS = 300;

const MAX_FOLDER_DEPTH = 32;

/**
 * The organization's template library has no owner. Everyone in the organization who holds its key may read it; people
 * with `org_template.manage` also edit it and seal its key for newcomers. Nothing in it is an item, so no item rights.
 */
const ORG_LIBRARY_READ = ["vault.read", "template.read", "sharing.read"];
const ORG_LIBRARY_MANAGE = [...ORG_LIBRARY_READ, "vault.update", "template.manage", "sharing.create", "sharing.revoke"];

type VaultRow = { id: string; ownerId: string | null; orgId: string | null; kind: "STANDARD" | "LIBRARY" };
const VAULT_SELECT = { id: true, ownerId: true, orgId: true, kind: true } as const;
const isOrgLibrary = (v: VaultRow) => v.kind === "LIBRARY" && !v.ownerId;
const contentOnly = (permission: string) => permission.startsWith("item.") || permission.startsWith("folder.");

export const vaultKind = () => new ConflictException({ code: "VAULT_KIND", message: "Template libraries hold templates only" });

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
    const vault = await this.prisma.vault.findUnique({ where: { id: vaultId }, select: VAULT_SELECT });
    if (!vault) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    const chain: Scope[] = [];
    if (target.itemId) chain.push({ type: "item", id: target.itemId });
    chain.push(...(await this.folderChain(vaultId, target.folderId ?? null)));
    const isMember =
      (await this.isVaultMember(userId, vault)) ||
      // Someone a folder or item was shared with reaches that folder or item, and what is inside it.
      (chain.length > 0 && (await this.prisma.scopeEnvelope.count({ where: { userId, scopeKey: { vaultId, scopeId: { in: chain.map((c) => c.id) } } } })) > 0);
    if (!isMember) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    if (vault.kind === "LIBRARY" && contentOnly(permission)) throw vaultKind();
    chain.push({ type: "vault", id: vault.id });
    const org = vault.orgId ?? (await this.personOrg(userId));
    if (org) chain.push({ type: "organization", id: org });

    const rows = await this.prisma.grant.findMany({ where: { userId, permission } });
    const grants: Grant[] = rows.map((g) => ({
      id: g.id,
      permission: g.permission,
      effect: g.effect,
      scope: { type: g.scopeType as Scope["type"], id: g.scopeId },
      validFrom: g.validFrom,
      expiresAt: g.expiresAt,
    }));
    grants.push(...(await this.implicitGrants(userId, vault, [permission])));

    const decision = evaluate({ permission, chain, grants });
    if (decision.decision !== "ALLOWED") {
      throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    }
    // what the person's roles let them do with keys, wherever they hold them (ADR-018)
    if (isItemCapability(permission)) {
      const caps = await this.itemCapabilities(userId);
      if (caps && !caps.has(permission)) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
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
    const fromRole = await this.roleGrant(membership, permission);
    if (fromRole) grants.push(fromRole);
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

  /**
   * Self-service: may this person do this to their own account? The same evaluation as `requireOrg` (roles, grants, an
   * explicit DENY wins), with an answer that says who decides. The routes that call it act on the session's own user and
   * take no user id, so "own" needs no further check: there is nobody else they could reach.
   */
  async requireSelf(userId: string, permission: string): Promise<void> {
    try {
      await this.requireOrg(userId, permission);
    } catch (e) {
      if (e instanceof ForbiddenException) {
        throw new ForbiddenException({ code: "SELF_SERVICE_OFF", message: "Your organization manages this for you. Ask an administrator." });
      }
      throw e;
    }
  }

  /**
   * A role is a bundle of organization permissions. Every active member has the Member role, plus whatever they were
   * given. A role grant is an ordinary ALLOW at the organization scope, so an explicit DENY still beats it.
   */
  private async roleGrant(membership: { id: string; orgId: string }, permission: string): Promise<Grant | null> {
    if (!roleAssignable(permission)) return null; // vault contents never come from a role
    const hit = await this.prisma.rolePermission.findFirst({
      where: { permission, role: { orgId: membership.orgId, OR: [{ key: BASELINE_ROLE_KEY }, { members: { some: { membershipId: membership.id } } }] } },
      select: { roleId: true },
    });
    return hit ? { id: `role:${hit.roleId}`, permission, effect: "ALLOW", scope: { type: "organization", id: membership.orgId } } : null;
  }

  /**
   * Every organization-level permission this person holds right now, ignoring the "recently confirmed" requirement
   * (a menu should show what they can do after confirming). Used to build the menu and to stop role editors from giving
   * away more than they have.
   */
  async orgPermissions(userId: string): Promise<{ orgId: string | null; isOwner: boolean; permissions: Set<string> }> {
    const membership = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null } });
    if (!membership) return { orgId: null, isOwner: false, permissions: new Set() };
    const [rows, roleRows] = await Promise.all([
      this.prisma.grant.findMany({ where: { userId } }),
      this.prisma.rolePermission.findMany({
        where: { role: { orgId: membership.orgId, OR: [{ key: BASELINE_ROLE_KEY }, { members: { some: { membershipId: membership.id } } }] } },
        select: { permission: true },
      }),
    ]);
    const viaRole = new Set(roleRows.map((r) => r.permission));
    const org: Scope = { type: "organization", id: membership.orgId };
    const held = new Set<string>();
    for (const permission of PERMISSIONS.keys()) {
      if (!roleAssignable(permission)) continue;
      const grants: Grant[] = rows
        .filter((g) => g.permission === permission)
        .map((g) => ({ id: g.id, permission: g.permission, effect: g.effect, scope: { type: g.scopeType as Scope["type"], id: g.scopeId }, validFrom: g.validFrom, expiresAt: g.expiresAt }));
      if (membership.isOwner && ORG_OWNER_PERMISSIONS.includes(permission)) grants.push({ permission, effect: "ALLOW", scope: org });
      if (viaRole.has(permission)) grants.push({ permission, effect: "ALLOW", scope: org });
      if (evaluate({ permission, chain: [org], grants }).decision === "ALLOWED") held.add(permission);
    }
    return { orgId: membership.orgId, isOwner: membership.isOwner, permissions: held };
  }

  /** Which of these permissions does the person hold in this vault? Never throws; a stranger holds none. */
  async vaultPermissions(userId: string, vaultId: string, permissions: string[]): Promise<Set<string>> {
    const vault = await this.prisma.vault.findUnique({ where: { id: vaultId }, select: VAULT_SELECT });
    if (!vault || !(await this.isVaultMember(userId, vault))) return new Set();
    const rows = await this.prisma.grant.findMany({ where: { userId, permission: { in: permissions } } });
    const implicit = await this.implicitGrants(userId, vault, permissions);
    const chain: Scope[] = [{ type: "vault", id: vault.id }];
    const org = vault.orgId ?? (await this.personOrg(userId));
    if (org) chain.push({ type: "organization", id: org });
    const held = new Set<string>();
    for (const permission of new Set(permissions)) {
      if (vault.kind === "LIBRARY" && contentOnly(permission)) continue;
      const grants: Grant[] = rows
        .filter((g) => g.permission === permission)
        .map((g) => ({ id: g.id, permission: g.permission, effect: g.effect, scope: { type: g.scopeType as Scope["type"], id: g.scopeId }, validFrom: g.validFrom, expiresAt: g.expiresAt }));
      grants.push(...implicit.filter((g) => g.permission === permission));
      if (evaluate({ permission, chain, grants }).decision === "ALLOWED") held.add(permission);
    }
    if (permissions.some(isItemCapability)) {
      const caps = await this.itemCapabilities(userId);
      if (caps) for (const p of [...held]) if (isItemCapability(p) && !caps.has(p)) held.delete(p);
    }
    return held;
  }

  /**
   * Holds the vault key: the owner, or anyone with an envelope. For the organization's library the person must also still
   * be an active member of that organization, so leaving it cuts access at once (the key is replaced afterwards).
   */
  private async isVaultMember(userId: string, vault: VaultRow): Promise<boolean> {
    if (vault.ownerId === userId) return true;
    if ((await this.prisma.keyEnvelope.count({ where: { vaultId: vault.id, userId } })) === 0) return false;
    if (!isOrgLibrary(vault)) return true;
    return (await this.prisma.membership.count({ where: { userId, orgId: vault.orgId!, suspendedAt: null } })) > 0;
  }

  /** Rights that come with a vault rather than from a grant: the owner's, and those of the organization's library. */
  private async implicitGrants(userId: string, vault: VaultRow, permissions: string[]): Promise<Grant[]> {
    const scope: Scope = { type: "vault", id: vault.id };
    const allow = (list: string[]) => permissions.filter((p) => list.includes(p)).map((permission): Grant => ({ permission, effect: "ALLOW", scope }));
    if (vault.ownerId === userId) return allow(OWNER_PERMISSIONS);
    if (!isOrgLibrary(vault)) return [];
    return allow((await this.holdsOrg(userId, "org_template.manage")) ? ORG_LIBRARY_MANAGE : ORG_LIBRARY_READ);
  }

  /**
   * What this person's roles let them do with keys (`item.*`), or null for someone in no organization (no roles, no
   * limit). Owners may do everything; a Deny rule still applies through the normal check (ADR-018).
   */
  async itemCapabilities(userId: string): Promise<Set<string> | null> {
    const membership = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null } });
    if (!membership) return null;
    const all = [...PERMISSIONS.keys()].filter(isItemCapability);
    if (membership.isOwner) return new Set(all);
    const rows = await this.prisma.rolePermission.findMany({
      where: { permission: { in: all }, role: { orgId: membership.orgId, OR: [{ key: BASELINE_ROLE_KEY }, { members: { some: { membershipId: membership.id } } }] } },
      select: { permission: true },
    });
    return new Set(rows.map((r) => r.permission));
  }

  /**
   * The organization a person belongs to. Their organization rules (a Deny on `item.create`, say) apply in every vault
   * they open, including personal vaults, which belong to no organization themselves (ADR-017).
   */
  async personOrg(userId: string): Promise<string | null> {
    return (await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null }, select: { orgId: true } }))?.orgId ?? null;
  }

  /**
   * Permissions this person is explicitly denied at the organization, now. For what the server cannot enforce (showing
   * and copying a password happen in the browser), so the app can at least stop offering it.
   */
  async orgDenied(userId: string, permissions: string[]): Promise<Set<string>> {
    const org = await this.personOrg(userId);
    if (!org || !permissions.length) return new Set();
    const now = new Date();
    const rows = await this.prisma.grant.findMany({
      where: {
        userId,
        effect: "DENY",
        scopeType: "organization",
        scopeId: org,
        permission: { in: permissions },
        AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
      },
      select: { permission: true },
    });
    return new Set(rows.map((r) => r.permission));
  }

  /**
   * May sign-in details this person saw (a temporary password they set, a link shown to them instead of emailed) open
   * this not-yet-joined account? Always for an account with nothing beyond the Member role. Otherwise only if they could
   * give it everything it holds themselves: its roles, its Allow rules at the organization (scheduled ones too, they start
   * on their own) and being an owner. Else anyone who may add people could take over access someone else gave.
   */
  async mayHandOver(issuerId: string, targetUserId: string): Promise<boolean> {
    const now = new Date();
    const m = await this.prisma.membership.findFirst({ where: { userId: targetUserId }, include: { roles: { include: { role: { include: { permissions: true } } } } } });
    if (!m) return true;
    // filtered here, not in the query: custom roles have no key, and SQL's NOT (key = ...) would drop them
    const roles = m.roles.filter((r) => r.role.key !== BASELINE_ROLE_KEY);
    const grants = await this.prisma.grant.findMany({
      where: { userId: targetUserId, effect: "ALLOW", scopeType: "organization", scopeId: m.orgId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { permission: true },
    });
    if (!m.isOwner && !roles.length && !grants.length) return true;
    const issuer = await this.orgPermissions(issuerId);
    if (issuer.orgId !== m.orgId || (m.isOwner && !issuer.isOwner)) return false;
    const needed = [...roles.flatMap((r) => r.role.permissions.map((p) => p.permission)), ...grants.map((g) => g.permission), ...(roles.length ? ["role.assign"] : [])];
    return needed.every((p) => issuer.permissions.has(p));
  }

  /** Like `requireOrg`, but answers instead of throwing, and ignores the step-up requirement. */
  async holdsOrg(userId: string, permission: string): Promise<boolean> {
    return (await this.orgPermissions(userId)).permissions.has(permission);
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
      const vault = await this.prisma.vault.findUnique({ where: { id: vaultId }, select: VAULT_SELECT });
      if (!vault || !(await this.isVaultMember(userId, vault))) return { ...evaluate({ permission, chain: [], grants: [] }), note: "Not a member of this vault: the server answers 404." };
      chain.push({ type: "vault", id: vault.id });
      const org = vault.orgId ?? (await this.personOrg(userId));
      if (org) chain.push({ type: "organization", id: org });
      grants.push(...(await this.implicitGrants(userId, vault, [permission])));
    } else {
      const membership = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null } });
      if (!membership) return { ...evaluate({ permission, chain: [], grants: [] }), note: "Not an active member of the organization." };
      chain.push({ type: "organization", id: membership.orgId });
      if (membership.isOwner && ORG_OWNER_PERMISSIONS.includes(permission)) {
        grants.push({ permission, effect: "ALLOW", scope: { type: "organization", id: membership.orgId } });
      }
      const fromRole = await this.roleGrant(membership, permission);
      if (fromRole) grants.push(fromRole);
    }
    const result = evaluate({ permission, chain, grants, policies: { stepUpPermissions: STEP_UP_PERMISSIONS, stepUpWindowSeconds: STEP_UP_WINDOW_SECONDS }, actor: { stepUpAt: null } });
    // Vault contents are decided in each vault (by owning or sharing it); at the organization only a Deny says anything,
    // and for keys, whether a role lets the person do it at all (ADR-018).
    if (isContentPermission(permission) || isItemCapability(permission)) {
      const caps = isItemCapability(permission) ? await this.itemCapabilities(userId) : null;
      if (result.decision === "DENIED" && result.trace.matchedDeny.length > 0) note = "Denied in every vault this person opens, their own included: a Deny rule wins over owning or sharing.";
      else if (caps && !caps.has(permission)) {
        note = "None of their roles allow this, so they cannot do it in any vault, even their own.";
        if (result.decision === "ALLOWED") return { ...result, decision: "DENIED", note };
      } else if (!vaultId) note = caps ? "Their roles allow it; each vault decides where, by owning it or by what was shared." : "Decided in each vault, by owning it or by what was shared. No rule here stops it; a Deny rule would, in every vault.";
    }
    return note ? { ...result, note } : result;
  }
}
