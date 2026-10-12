import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, Patch, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ICON_MAX_BYTES, ICON_MAX_SIDE, iconCreateSchema, iconRenameSchema, idSchema, type IconCreateRequest, type IconRenameRequest } from "@pm/validation";
import { Prisma } from "@prisma/client";
import type { Response } from "express";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { PrismaService } from "../common/prisma.service";

export const MAX_ICONS = 200;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const badImage = (message: string) => new BadRequestException({ code: "INVALID_IMAGE", message });

/** Width and height from a PNG's first chunk (IHDR), or null when the bytes are not a PNG. */
export function pngSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 24 || !data.subarray(0, 8).equals(PNG) || data.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

/**
 * The organization's icons for vaults and items. Pictures are not secret, so they are stored as they are; which icon a
 * vault or an item uses is kept inside its encrypted metadata, so the server does not learn that. Only small PNGs: the
 * browser draws any upload (PNG, JPEG, SVG) onto a small canvas first, which also leaves any script in an SVG behind,
 * and they are only ever shown as images.
 */
@Controller("icons")
@UseGuards(SessionGuard)
export class IconsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  private async orgOf(userId: string): Promise<string> {
    const m = await this.prisma.membership.findFirst({ where: { userId, suspendedAt: null }, select: { orgId: true } });
    if (!m) throw new ForbiddenException({ code: "PERMISSION_DENIED", message: "Permission denied" });
    return m.orgId;
  }

  @Get()
  async list(@Req() req: AuthedRequest) {
    const orgId = await this.orgOf(req.session.userId);
    const icons = await this.prisma.orgIcon.findMany({ where: { orgId }, select: { id: true, name: true, size: true, createdAt: true, updatedAt: true }, orderBy: { name: "asc" } });
    return { icons: icons.map((i) => ({ ...i, createdAt: i.createdAt.toISOString(), updatedAt: i.updatedAt.toISOString() })) };
  }

  /** The picture. It never changes once uploaded (a new picture is a new icon), so browsers may keep it. */
  @Get(":id/image")
  async image(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest, @Res() res: Response) {
    const orgId = await this.orgOf(req.session.userId);
    const icon = await this.prisma.orgIcon.findFirst({ where: { id, orgId }, select: { data: true } });
    if (!icon) throw notFound();
    res.set({
      "Content-Type": "image/png",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
    res.send(Buffer.from(icon.data));
  }

  @Post()
  @HttpCode(201)
  async create(@Body(new ZodPipe(iconCreateSchema)) body: IconCreateRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "org_icon.manage");
    const data = Buffer.from(body.data, "base64url");
    if (data.length > ICON_MAX_BYTES) throw badImage("The picture is too large");
    const size = pngSize(data);
    if (!size) throw badImage("Only PNG pictures can be stored");
    if (!size.width || !size.height || size.width > ICON_MAX_SIDE || size.height > ICON_MAX_SIDE) throw badImage(`At most ${ICON_MAX_SIDE}×${ICON_MAX_SIDE} pixels`);
    if ((await this.prisma.orgIcon.count({ where: { orgId } })) >= MAX_ICONS) throw new ConflictException({ code: "TOO_MANY", message: `An organization can keep at most ${MAX_ICONS} icons` });
    try {
      const icon = await this.prisma.$transaction(async (tx) => {
        const made = await tx.orgIcon.create({ data: { orgId, name: body.name, data, size: data.length, createdBy: me } });
        await this.audit.append({ actorId: me, action: "icon.create", resource: `icon:${made.id}`, outcome: "success", ip: req.ip, detail: { name: body.name, size: data.length } }, tx);
        return made;
      });
      return { id: icon.id, name: icon.name };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException({ code: "NAME_TAKEN", message: "An icon with that name already exists" });
      throw e;
    }
  }

  @Patch(":id")
  async rename(@Param("id", new ZodPipe(idSchema)) id: string, @Body(new ZodPipe(iconRenameSchema)) body: IconRenameRequest, @Req() req: AuthedRequest) {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "org_icon.manage");
    if (!(await this.prisma.orgIcon.findFirst({ where: { id, orgId }, select: { id: true } }))) throw notFound();
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.orgIcon.update({ where: { id }, data: { name: body.name } });
        await this.audit.append({ actorId: me, action: "icon.rename", resource: `icon:${id}`, outcome: "success", ip: req.ip, detail: { name: body.name } }, tx);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException({ code: "NAME_TAKEN", message: "An icon with that name already exists" });
      throw e;
    }
    return { id, name: body.name };
  }

  /** Vaults and items that used it show their letter instead (their encrypted metadata still names the icon). */
  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id", new ZodPipe(idSchema)) id: string, @Req() req: AuthedRequest): Promise<void> {
    const me = req.session.userId;
    const orgId = await this.access.requireOrg(me, "org_icon.manage");
    const icon = await this.prisma.orgIcon.findFirst({ where: { id, orgId }, select: { name: true } });
    if (!icon) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      await tx.orgIcon.delete({ where: { id } });
      await this.audit.append({ actorId: me, action: "icon.delete", resource: `icon:${id}`, outcome: "success", ip: req.ip, detail: { name: icon.name } }, tx);
    });
  }
}
