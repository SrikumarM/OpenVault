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
import { FirstSignInService } from "./auth/first-sign-in";
import { MfaEnrollmentService } from "./auth/mfa-enrollment";
import { AccountController } from "./admin/account.controller";
import { IconsController } from "./admin/icons.controller";
import { OverviewController } from "./admin/overview.controller";
import { ShareRulesController } from "./vault/share-rules.controller";
import { UsersController } from "./admin/users.controller";
import { OriginGuard, SessionGuard } from "./auth/guards";
import { SessionService } from "./auth/session.service";
import { SignInLimits } from "./auth/sign-in-limits";
import { TrustedBrowsers } from "./auth/trusted-browsers";
import { SessionsController } from "./auth/sessions.controller";
import { APP_CONFIG, loadConfig } from "./common/config";
import { PrismaService } from "./common/prisma.service";
import { RedisService } from "./common/redis.service";
import { NotificationsController } from "./notifications/notifications";
import { HealthController } from "./health/health.controller";
import { EscrowController } from "./auth/escrow.controller";
import { AttachmentsController } from "./vault/attachments.controller";
import { MeController } from "./rbac/me.controller";
import { RbacService } from "./rbac/rbac.service";
import { ResourceGuard } from "./rbac/resource.guard";
import { RolesController } from "./rbac/roles.controller";
import { HistoryController } from "./vault/history.controller";
import { ItemsController } from "./vault/items.controller";
import { ScopesController } from "./vault/scopes.controller";
import { ScopeService } from "./vault/scopes.service";
import { TemplatesController } from "./vault/templates.controller";
import { TrashService } from "./vault/trash.service";
import { SharingController } from "./vault/sharing.controller";
import { TransferController } from "./vault/transfer.controller";
import { VaultsController } from "./vault/vaults.controller";
import { RegistrationController } from "./registration/registration.controller";
import { SetupController } from "./setup/setup.controller";
import { SettingsController } from "./settings/settings.controller";
import { SettingsService } from "./settings/settings.service";
import { IpAllowlistGuard } from "./common/ip-allowlist.guard";
import { BackupScheduler } from "./backups/backup-scheduler";
import { BackupService } from "./backups/backup.service";
import { BackupOAuthController, BackupsController } from "./backups/backups.controller";

@Module({
  controllers: [UsersController, AccountController, OverviewController, IconsController, ShareRulesController, HealthController, AuthzController, AuditController, SetupController, AuthController, MfaController, PasskeysController, EscrowController, SessionsController, RolesController, MeController, VaultsController, ItemsController, HistoryController, TemplatesController, AttachmentsController, NotificationsController, SharingController, ScopesController, TransferController, RegistrationController, SettingsController, BackupsController, BackupOAuthController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    // the address allowlist first, so a refused network learns nothing else
    { provide: APP_GUARD, useClass: IpAllowlistGuard },
    { provide: APP_GUARD, useClass: OriginGuard },
    PrismaService,
    SettingsService,
    ScopeService,
    RedisService,
    AuditService,
    AuditForwarder,
    BackupService,
    BackupScheduler,
    MailService,
    TrashService,
    RbacService,
    ResourceGuard,
    PasskeyService,
    MfaEnrollmentService,
    FirstSignInService,
    AccessService,
    SessionService,
    SignInLimits,
    TrustedBrowsers,
    SessionGuard,
  ],
})
export class AppModule {}
