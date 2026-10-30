import type { IncomingMessage } from "node:http";
import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import helmet from "helmet";
import { AllExceptionsFilter } from "./common/errors";
import { APP_CONFIG, type AppConfig } from "./common/config";
import { requestId } from "./common/request-id.middleware";
import { SettingsService } from "./settings/settings.service";

const RAW_ROUTES = /^\/api\/v1\/(attachments\/[^/?]+\/content|setup\/restore\/uploads\/[^/?]+)(\?|$)/;
const rawBody = (req: IncomingMessage) => /^application\/octet-stream\b/i.test(req.headers["content-type"] ?? "") && RAW_ROUTES.test(req.url ?? "");

/** Shared by main.ts and tests so tests exercise the real pipeline. */
export function configureApp(app: INestApplication): void {
  // Items may be up to 256 KiB of ciphertext (base64url inflates it), so raise the 100 KB default.
  (app as NestExpressApplication).useBodyParser("json", { limit: "512kb" });
  // Encrypted attachments and restore upload pieces arrive as raw bytes (5 MiB plus the nonce and tag). Only on those
  // routes: elsewhere an unauthenticated request must not make the server hold 6 MB before any guard runs.
  (app as NestExpressApplication).useBodyParser("raw", { type: rawBody, limit: "6mb" });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.use(requestId);
  app.use(helmet());
  // CORS only for the origins the organization allowed (Settings → Security); the app itself is same-origin and needs none.
  const config = app.get<AppConfig>(APP_CONFIG);
  const settings = app.get(SettingsService);
  app.enableCors({
    credentials: true,
    origin: (origin, done) => {
      if (!origin || origin === config.WEB_ORIGIN) return done(null, false);
      settings.get<string[]>("security.cors_origins").then((allowed) => done(null, allowed.includes(origin)), () => done(null, false));
    },
  });
  app.setGlobalPrefix("api/v1");
}
