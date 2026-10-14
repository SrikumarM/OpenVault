import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Put, Req, Res, UseGuards } from "@nestjs/common";
import { SETTINGS, settingDef, settingUpdateSchema, type SettingDef, SECTION_VIEW } from "@pm/validation";
import { Prisma } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { AccessService } from "../access/access.service";
import { pngSize } from "../admin/icons.controller";
import { AuditService } from "../audit/audit.service";
import { AuthedRequest, SessionGuard } from "../auth/guards";
import { ZodPipe } from "../common/errors";
import { ipAllowed } from "../common/ip-allowlist";
import { PrismaService } from "../common/prisma.service";
import { SettingsService } from "./settings.service";

/** A logo may be a little larger than an icon (it is shown bigger on the sign-in page). */
export const LOGO_MAX_BYTES = 64 * 1024;
export const LOGO_MAX_SIDE = 256;
const logoUploadSchema = z.object({ data: z.string().regex(/^[A-Za-z0-9_-]+$/).max(Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 4) }).strict();

const unknownSetting = () => new NotFoundException({ code: "NOT_FOUND", message: "No such setting" });
const invalid = (message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message });

/**
 * Registered after the other controllers: `PUT /settings/registration` and `/settings/security` (older, their own bodies)
 * must match before `PUT /settings/:key`.
 */
@Controller()
export class SettingsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // ---- public ----

  /** What every page needs before anyone signs in: name, logo, look, formats and password length. Nothing secret. */
  @Get("settings/public")
  async publicSettings() {
    return this.settings.publicSettings();
  }

  /** The logo picture (an uploaded one, or the organization icon chosen for it). */
  @Get("branding/logo")
  async logo(@Res() res: Response) {
    const ref = await this.settings.get<string | null>("ui.logo");
    let data: Uint8Array | null = null;
    if (ref === "upload") data = (await this.prisma.instanceSettings.findUnique({ where: { id: 1 }, select: { logo: true } }))?.logo ?? null;
    else if (ref?.startsWith("org:")) data = (await this.prisma.orgIcon.findUnique({ where: { id: ref.slice(4) }, select: { data: true } }))?.data ?? null;
    if (!data) throw new NotFoundException({ code: "NOT_FOUND", message: "No logo" });
    res.set({
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=60",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
    res.send(Buffer.from(data));
  }

  // ---- signed in ----

  /** Every setting with its value and default, and whether you may change it (per its permission). */
  @Get("settings")
  @UseGuards(SessionGuard)
  async list(@Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "settings.menu.view");
    const { permissions: held } = await this.access.orgPermissions(req.session.userId);
    const rows = await this.settings.all();
    return {
      settings: rows
        .map((r) => ({ ...r, canEdit: held.has(settingDef(r.key)!.permission) }))
        // a section's "see" permission shows its settings read-only (ADR-018); nothing else is sent
        .filter((r) => r.canEdit || held.has(SECTION_VIEW[settingDef(r.key)!.section]) || settingDef(r.key)!.public),
      yourIp: req.ip ?? null,
    };
  }

  @Put("settings/:key")
  @UseGuards(SessionGuard)
  async update(@Param("key") key: string, @Body(new ZodPipe(settingUpdateSchema)) body: { value: unknown }, @Req() req: AuthedRequest) {
    const def = settingDef(key);
    if (!def) throw unknownSetting();
    await this.access.requireOrg(req.session.userId, def.permission, req.session.stepUpAt);
    const parsed = def.schema.safeParse(body.value);
    if (!parsed.success) throw invalid(parsed.error.issues[0]?.message ?? "Not a valid value");
    const value = parsed.data;
    if (key === "security.ip_allowlist" && !ipAllowed(value as string[], req.ip)) {
      throw new ConflictException({ code: "WOULD_LOCK_OUT", message: `Your own address (${req.ip ?? "unknown"}) is not in the list, so saving it would lock you out.` });
    }
    if (key === "ui.logo") await this.checkLogo(value as string | null);
    const before = await this.prisma.$transaction(async (tx) => {
      const old = await this.settings.write(key, value, tx);
      await this.audit.append({ actorId: req.session.userId, action: "settings.update", resource: `setting:${key}`, outcome: "success", ip: req.ip, detail: { key, from: old, to: value } as Prisma.InputJsonObject }, tx);
      return old;
    });
    this.settings.invalidate();
    return { key, value, previous: before };
  }

  /** Back to the default. */
  @Delete("settings/:key")
  @UseGuards(SessionGuard)
  @HttpCode(200)
  async reset(@Param("key") key: string, @Req() req: AuthedRequest) {
    const def = settingDef(key);
    if (!def) throw unknownSetting();
    await this.access.requireOrg(req.session.userId, def.permission, req.session.stepUpAt);
    const fallback = this.settings.fallbackOf(def);
    if (key === "security.ip_allowlist" && !ipAllowed(fallback as string[], req.ip)) throw new ConflictException({ code: "WOULD_LOCK_OUT", message: "Resetting would lock you out." });
    await this.prisma.$transaction(async (tx) => {
      const old = await this.settings.write(key, undefined, tx);
      if (key === "ui.logo") await tx.instanceSettings.update({ where: { id: 1 }, data: { logo: null } });
      await this.audit.append({ actorId: req.session.userId, action: "settings.reset", resource: `setting:${key}`, outcome: "success", ip: req.ip, detail: { key, from: old, to: fallback } as Prisma.InputJsonObject }, tx);
    });
    return { key, value: fallback };
  }

  /** Uploads a logo picture (PNG; the browser redraws any picture first) and uses it. */
  @Post("settings/logo")
  @UseGuards(SessionGuard)
  async uploadLogo(@Body(new ZodPipe(logoUploadSchema)) body: { data: string }, @Req() req: AuthedRequest) {
    await this.access.requireOrg(req.session.userId, "settings.branding.manage", req.session.stepUpAt);
    const data = Buffer.from(body.data, "base64url");
    const size = pngSize(data);
    if (!size) throw new BadRequestException({ code: "INVALID_IMAGE", message: "Only PNG pictures can be stored" });
    if (data.length > LOGO_MAX_BYTES) throw new BadRequestException({ code: "INVALID_IMAGE", message: "The picture is too large" });
    if (size.width > LOGO_MAX_SIDE || size.height > LOGO_MAX_SIDE || !size.width || !size.height) throw new BadRequestException({ code: "INVALID_IMAGE", message: `At most ${LOGO_MAX_SIDE}×${LOGO_MAX_SIDE} pixels` });
    await this.prisma.$transaction(async (tx) => {
      await tx.instanceSettings.upsert({ where: { id: 1 }, create: { id: 1, logo: data }, update: { logo: data } });
      const old = await this.settings.write("ui.logo", "upload", tx);
      await this.audit.append({ actorId: req.session.userId, action: "settings.update", resource: "setting:ui.logo", outcome: "success", ip: req.ip, detail: { key: "ui.logo", from: old, to: "upload", size: data.length } as Prisma.InputJsonObject }, tx);
    });
    return { value: "upload" };
  }

  private async checkLogo(ref: string | null) {
    if (ref === "upload") {
      const row = await this.prisma.instanceSettings.findUnique({ where: { id: 1 }, select: { logo: true } });
      if (!row?.logo) throw invalid("Upload a picture first");
    } else if (ref?.startsWith("org:")) {
      if (!(await this.prisma.orgIcon.findUnique({ where: { id: ref.slice(4) }, select: { id: true } }))) throw invalid("That icon is not in the library");
    }
  }
}

