import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { isPermission } from "@pm/authorization";
import {
  addMemberSchema,
  idSchema,
  pendingShareSchema,
  rotateVaultSchema,
  userLookupQuerySchema,
  type AddMemberRequest,
  type PendingShareRequest,
  type RotateVaultRequest,
  type UserLookupQuery,
} from "@pm/validation";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { notify } from "../notifications/notifications";

import { INVITE_TTL_MS, fingerprintOfKey } from "../auth/key-material";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";
import { RedisService } from "../common/redis.service";
import { b64, unb64 } from "./mappers";
import { kidOf } from "./scopes.service";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

/** Permissions that make sense on a vault grant. Organization-level permissions can never be shared this way. */
const SHAREABLE_PREFIXES = ["vault.", "folder.", "item.", "template.", "custom_field.", "sharing."];

async function lockVault(tx: Prisma.TransactionClient, vaultId: string): Promise<number> {
  const v = await tx.vault.update({ where: { id: vaultId }, data: { revision: { increment: 1 } }, select: { revision: true } });
  return v.revision;
}

function checkPermissions(permissions: string[]): string[] {
  const unique = [...new Set(permissions)];
  for (const p of unique) {
    if (!isPermission(p) || !SHAREABLE_PREFIXES.some((x) => p.startsWith(x))) {
      throw new BadRequestException({ code: "INVALID_PERMISSION", message: `Permission cannot be shared: ${p}` });
    }
  }
  return unique;
}

@Controller()
@UseGuards(SessionGuard)
export class SharingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Public key of a colleague, so the client can seal a vault key to it. Limited to people in the
   * caller's organization and rate limited, so it cannot be used to enumerate accounts.
   */
  @Get("users/lookup")
  async lookup(@Query(new ZodPipe(userLookupQuerySchema)) q: UserLookupQuery, @Req() req: AuthedRequest) {
    if (!(await this.redis.allow(`lookup:${req.session.userId}`, 30, 60))) {
      throw new HttpException({ code: "RATE_LIMITED", message: "Too many requests" }, 429);
    }
    const mine = await this.prisma.membership.findFirst({ where: { userId: req.session.userId, suspendedAt: null } });
    const user = mine
      ? await this.prisma.user.findFirst({
          where: { email: q.email, status: "ACTIVE", publicKey: { not: null }, memberships: { some: { orgId: mine.orgId, suspendedAt: null } } },
        })
      : null;
    if (!user?.publicKey) throw notFound();
    return { userId: user.id, email: user.email, publicKey: b64(user.publicKey), publicKeyFingerprint: user.publicKeyFingerprint };
  }

  @Get("vaults/:id/members")
  async members(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, id, "sharing.read");
    const vault = await this.prisma.vault.findUniqueOrThrow({ where: { id }, select: { ownerId: true } });
    const envelopes = await this.prisma.keyEnvelope.findMany({
      where: { vaultId: id },
      distinct: ["userId"],
      include: { user: { select: { email: true, publicKey: true, publicKeyFingerprint: true } } },
    });
    const grants = await this.prisma.grant.findMany({ where: { scopeType: "vault", scopeId: id } });
    return {
      members: envelopes.map((e) => ({
        userId: e.userId,
        email: e.user.email,
        publicKey: e.user.publicKey ? b64(e.user.publicKey) : null,
        publicKeyFingerprint: e.user.publicKeyFingerprint,
        owner: e.userId === vault.ownerId,
        grants: grants
          .filter((g) => g.userId === e.userId)
          .map((g) => ({ permission: g.permission, expiresAt: g.expiresAt?.toISOString() ?? null })),
      })),
    };
  }

  @Post("vaults/:id/members")
  @HttpCode(201)
  async addMember(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(addMemberSchema)) body: AddMemberRequest,
    @Req() req: AuthedRequest,
  ) {
    const me = req.session.userId;
    await this.access.require(me, id, "sharing.create");
    const permissions = checkPermissions(body.permissions);
    // No escalation: a sharer can only hand out what they hold themselves.
    for (const p of permissions) await this.access.require(me, id, p);
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({ code: "INVALID_EXPIRY", message: "Expiry must be in the future" });
    }

    const [mine, target] = await Promise.all([
      this.prisma.membership.findFirst({ where: { userId: me, suspendedAt: null } }),
      this.prisma.user.findUnique({ where: { id: body.userId }, include: { memberships: true } }),
    ]);
    const sameOrg = !!mine && !!target?.memberships.some((m) => m.orgId === mine.orgId && !m.suspendedAt);
    if (!target || target.status !== "ACTIVE" || !target.publicKey || !sameOrg) throw notFound();
    // Against the key itself: the stored label is only what the server says it is.
    if (fingerprintOfKey(target.publicKey) !== body.publicKeyFingerprint) {
      throw new ConflictException({ code: "KEY_CHANGED", message: "The recipient's key changed; verify it again" });
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        // Under the vault lock: a rotation finishing meanwhile would leave this envelope on a key nobody uses any more.
        await lockVault(tx, id);
        const current = await tx.keyEnvelope.aggregate({ where: { vaultId: id }, _max: { keyVersion: true } });
        if (body.keyVersion !== current._max.keyVersion) {
          throw new ConflictException({ code: "KEY_VERSION_STALE", message: "The vault key was rotated; reload and retry" });
        }
        await tx.keyEnvelope.create({ data: { vaultId: id, userId: target.id, keyVersion: body.keyVersion, envelope: unb64(body.envelope) } });
        await tx.grant.createMany({
          data: permissions.map((permission) => ({
            userId: target.id,
            permission,
            effect: "ALLOW" as const,
            scopeType: "vault",
            scopeId: id,
            expiresAt,
          })),
        });
        // A pending share for this address is now fulfilled.
        await tx.invitation.updateMany({
          where: { kind: "SHARE", email: target.email, usedAt: null, payload: { path: ["vaultId"], equals: id } },
          data: { usedAt: new Date() },
        });
        // Getting the organization's template library is routine, not news.
        if ((await tx.vault.findUniqueOrThrow({ where: { id }, select: { kind: true } })).kind === "STANDARD") await notify(tx, target.id, "share.received", { vaultId: id });
        await this.audit.append(
          { actorId: me, action: "sharing.create", resource: `vault:${id}`, outcome: "success", ip: req.ip, detail: { target: target.id, permissions, expiresAt: expiresAt?.toISOString() ?? null } },
          tx,
        );
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException({ code: "ALREADY_MEMBER", message: "Already shared with this user" });
      }
      throw e;
    }
    return { userId: target.id };
  }

  /** Removes access at once. The client must then rotate the vault key (POST /vaults/:id/rotate). */
  @Delete("vaults/:id/members/:userId")
  @HttpCode(200)
  async removeMember(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Param("userId", new ZodPipe(idSchema)) userId: string,
    @Req() req: AuthedRequest,
  ) {
    const me = req.session.userId;
    await this.access.require(me, id, "sharing.revoke");
    const vault = await this.prisma.vault.findUniqueOrThrow({ where: { id }, select: { ownerId: true } });
    if (userId === vault.ownerId) {
      throw new BadRequestException({ code: "CANNOT_REMOVE_OWNER", message: "The owner cannot be removed" });
    }
    const removed = await this.prisma.$transaction(async (tx) => {
      const envelopes = await tx.keyEnvelope.deleteMany({ where: { vaultId: id, userId } });
      if (envelopes.count === 0) return false;
      const folderIds = (await tx.folder.findMany({ where: { vaultId: id }, select: { id: true } })).map((f) => f.id);
      const itemIds = (await tx.item.findMany({ where: { vaultId: id }, select: { id: true } })).map((i) => i.id);
      await tx.grant.deleteMany({
        where: {
          userId,
          OR: [
            { scopeType: "vault", scopeId: id },
            { scopeType: "folder", scopeId: { in: folderIds } },
            { scopeType: "item", scopeId: { in: itemIds } },
          ],
        },
      });
      await notify(tx, userId, "share.removed", { vaultId: id });
      await this.audit.append({ actorId: me, action: "sharing.revoke", resource: `vault:${id}`, outcome: "success", ip: req.ip, detail: { target: userId } }, tx);
      return true;
    });
    if (!removed) throw notFound();
    return { rotationRequired: true };
  }

  /** Share with someone who has no account yet. No key is involved; the sharer finishes the share after activation. */
  @Post("vaults/:id/pending-shares")
  @HttpCode(201)
  async pendingShare(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(pendingShareSchema)) body: PendingShareRequest,
    @Req() req: AuthedRequest,
  ) {
    const me = req.session.userId;
    await this.access.require(me, id, "sharing.create");
    const permissions = checkPermissions(body.permissions);
    for (const p of permissions) await this.access.require(me, id, p);
    await this.prisma.$transaction(async (tx) => {
      await tx.invitation.create({
        data: {
          kind: "SHARE",
          email: body.email,
          // No token is ever issued for a share; the hash only satisfies the unique column.
          tokenHash: createHash("sha256").update(`share:${id}:${body.email}:${Date.now()}:${Math.random()}`).digest("hex"),
          payload: { vaultId: id, permissions, expiresAt: body.expiresAt ?? null },
          createdBy: me,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS * 10),
        },
      });
      await this.audit.append({ actorId: me, action: "sharing.pending", resource: `vault:${id}`, outcome: "success", ip: req.ip }, tx);
    });
    return { status: "pending" };
  }

  /** Pending shares, flagged `ready` once the recipient has an active account and a public key. */
  @Get("vaults/:id/pending-shares")
  async listPending(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest) {
    await this.access.require(req.session.userId, id, "sharing.read");
    const rows = await this.prisma.invitation.findMany({
      where: { kind: "SHARE", usedAt: null, expiresAt: { gt: new Date() }, payload: { path: ["vaultId"], equals: id } },
    });
    const users = await this.prisma.user.findMany({
      where: { email: { in: rows.map((r) => r.email) }, status: "ACTIVE", publicKey: { not: null } },
      select: { id: true, email: true },
    });
    const byEmail = new Map(users.map((u) => [u.email, u.id]));
    return {
      pending: rows.map((r) => ({
        email: r.email,
        ready: byEmail.has(r.email),
        userId: byEmail.get(r.email) ?? null,
        permissions: (r.payload as { permissions: string[] }).permissions,
        expiresAt: (r.payload as { expiresAt: string | null }).expiresAt,
      })),
    };
  }

  /**
   * Replaces the vault key. The client re-wraps every item key and folder name and seals the new key to
   * each remaining member. The server only verifies that coverage is complete and nothing changed meanwhile.
   */
  @Post("vaults/:id/rotate")
  @HttpCode(200)
  async rotate(
    @Param("id", new ZodPipe(idSchema)) id: string,
    @Body(new ZodPipe(rotateVaultSchema)) body: RotateVaultRequest,
    @Req() req: AuthedRequest,
  ) {
    await this.access.require(req.session.userId, id, "sharing.revoke");

    const result = await this.prisma.$transaction(
      async (tx) => {
        let seq = await lockVault(tx, id);
        const max = await tx.keyEnvelope.aggregate({ where: { vaultId: id }, _max: { keyVersion: true } });
        const oldVersion = max._max.keyVersion ?? 0;
        if (body.newKeyVersion !== oldVersion + 1) {
          throw new ConflictException({ code: "KEY_VERSION_STALE", message: "Unexpected key version", details: { current: oldVersion } });
        }

        const members = (await tx.keyEnvelope.findMany({ where: { vaultId: id, keyVersion: oldVersion }, select: { userId: true } })).map((m) => m.userId);
        const given = body.envelopes.map((e) => e.userId);
        if (new Set(given).size !== given.length || given.length !== members.length || !members.every((m) => given.includes(m))) {
          throw new BadRequestException({ code: "ENVELOPES_MISMATCH", message: "Envelopes must cover exactly the current members" });
        }

        // Shared folders and items have keys of their own: what is under those stays as it is, only their keys
        // (wrapped by the vault key) are re-wrapped. Everything else moves to the new vault key.
        const underVault = <T extends { ct: Buffer }>(rows: T[]) => rows.filter((r) => !kidOf(r.ct)?.startsWith("sk:"));
        const items = underVault((await tx.item.findMany({ where: { vaultId: id, deletedAt: null }, select: { id: true, revision: true, wrappedDek: true } })).map((r) => ({ ...r, ct: r.wrappedDek })));
        // Folders in the recycle bin still hold an encrypted name under the old key, so they are re-wrapped too.
        const folders = underVault((await tx.folder.findMany({ where: { vaultId: id, OR: [{ deletedAt: null }, { binned: true }] }, select: { id: true, revision: true, nameCt: true } })).map((r) => ({ ...r, ct: r.nameCt })));
        const templates = await tx.template.findMany({ where: { vaultId: id, deletedAt: null }, select: { id: true, revision: true } });
        const versions = underVault((await tx.itemVersion.findMany({ where: { vaultId: id }, select: { id: true, wrappedDek: true } })).map((r) => ({ ...r, ct: r.wrappedDek })));
        const topScopes = (await tx.scopeKey.findMany({ where: { vaultId: id }, select: { id: true, parentWrap: true } })).filter((sk) => kidOf(sk.parentWrap)?.startsWith("vk:"));
        const sentScopes = body.scopeKeys.map((x) => x.id);
        if (new Set(sentScopes).size !== sentScopes.length || sentScopes.length !== topScopes.length || !topScopes.every((x) => sentScopes.includes(x.id))) {
          throw new ConflictException({ code: "REVISION_CONFLICT", message: "Shared folders changed during rotation; retry" });
        }
        const sentVersions = body.versions.map((v) => v.id);
        if (new Set(sentVersions).size !== sentVersions.length || sentVersions.length !== versions.length || !versions.every((v) => sentVersions.includes(v.id))) {
          throw new ConflictException({ code: "REVISION_CONFLICT", message: "Item history changed during rotation; retry" });
        }
        const covers = (live: { id: string; revision: number }[], sent: { id: string; baseRevision: number }[]) => {
          if (live.length !== sent.length) return false;
          const rev = new Map(live.map((l) => [l.id, l.revision]));
          return sent.every((s) => rev.get(s.id) === s.baseRevision) && new Set(sent.map((s) => s.id)).size === sent.length;
        };
        const attachments = underVault((await tx.attachment.findMany({ where: { vaultId: id, deletedAt: null }, select: { id: true, wrappedKey: true } })).map((r) => ({ ...r, ct: r.wrappedKey })));
        const sentAtt = body.attachments.map((a) => a.id);
        if (new Set(sentAtt).size !== sentAtt.length || sentAtt.length !== attachments.length || !attachments.every((a) => sentAtt.includes(a.id))) {
          throw new ConflictException({ code: "REVISION_CONFLICT", message: "Attachments changed during rotation; retry" });
        }
        if (!covers(items, body.items) || !covers(folders, body.folders) || !covers(templates, body.templates)) {
          throw new ConflictException({ code: "REVISION_CONFLICT", message: "The vault changed during rotation; retry" });
        }

        for (const i of body.items) {
          seq = await lockVault(tx, id);
          await tx.item.update({ where: { id: i.id }, data: { wrappedDek: unb64(i.wrappedDek), keyVersion: body.newKeyVersion, seq } });
        }
        for (const f of body.folders) {
          seq = await lockVault(tx, id);
          await tx.folder.update({ where: { id: f.id }, data: { nameCt: unb64(f.nameCt), seq } });
        }
        for (const t of body.templates) {
          seq = await lockVault(tx, id);
          await tx.template.update({ where: { id: t.id }, data: { definitionCt: unb64(t.definitionCt), seq } });
        }
        for (const v of body.versions) {
          await tx.itemVersion.update({ where: { id: v.id }, data: { wrappedDek: unb64(v.wrappedDek), keyVersion: body.newKeyVersion } });
        }
        for (const a of body.attachments) {
          await tx.attachment.update({ where: { id: a.id }, data: { wrappedKey: unb64(a.wrappedKey), keyVersion: body.newKeyVersion } });
        }
        for (const x of body.scopeKeys) {
          await tx.scopeKey.update({ where: { id: x.id }, data: { parentWrap: unb64(x.parentWrap) } });
        }
        await tx.vault.update({ where: { id }, data: { metaCt: unb64(body.metaCt) } });
        await tx.keyEnvelope.deleteMany({ where: { vaultId: id } });
        await tx.keyEnvelope.createMany({
          data: body.envelopes.map((e) => ({ vaultId: id, userId: e.userId, keyVersion: body.newKeyVersion, envelope: unb64(e.envelope) })),
        });
        await this.audit.append(
          { actorId: req.session.userId, action: "vault.rotate_key", resource: `vault:${id}`, outcome: "success", ip: req.ip, detail: { keyVersion: body.newKeyVersion } },
          tx,
        );
        return { keyVersion: body.newKeyVersion };
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    return result;
  }
}
