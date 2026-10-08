import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AccessService } from "./access/access.service";
import { MailService } from "./mail/mail.service";
import { AuditForwarder } from "./audit/audit-forwarder";
import { AuditService } from "./audit/audit.service";
import { AuthController } from "./auth/auth.controller";
import { AuthzController } from "./authz/authz.controller";
import { AuditController } from "./audit/audit.controller";
import { MfaController } from "./auth/mfa.controller";
import { PasskeyService, PasskeysController } from "./auth/passkeys";
import { OriginGuard, SessionGuard } from "./auth/guards";
import { SessionService } from "./auth/session.service";
import { APP_CONFIG, loadConfig } from "./common/config";
import { PrismaService } from "./common/prisma.service";
import { RedisService } from "./common/redis.service";
import { NotificationsController } from "./notifications/notifications";
import { HealthController } from "./health/health.controller";
import { EscrowController } from "./auth/escrow.controller";
import { AttachmentsController } from "./vault/attachments.controller";
import { ItemsController } from "./vault/items.controller";
import { SharingController } from "./vault/sharing.controller";
import { TransferController } from "./vault/transfer.controller";
import { VaultsController } from "./vault/vaults.controller";
import { RegistrationController } from "./registration/registration.controller";
import { SetupController } from "./setup/setup.controller";

@Module({
  controllers: [HealthController, AuthzController, AuditController, SetupController, AuthController, MfaController, PasskeysController, EscrowController, VaultsController, ItemsController, AttachmentsController, NotificationsController, SharingController, TransferController, RegistrationController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    { provide: APP_GUARD, useClass: OriginGuard },
    PrismaService,
    RedisService,
    AuditService,
    AuditForwarder,
    MailService,
    PasskeyService,
    AccessService,
    SessionService,
    SessionGuard,
  ],
})
export class AppModule {}
