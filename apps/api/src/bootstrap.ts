import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import helmet from "helmet";
import { AllExceptionsFilter } from "./common/errors";
import { APP_CONFIG, type AppConfig } from "./common/config";
import { requestId } from "./common/request-id.middleware";
import { SettingsService } from "./settings/settings.service";

/** Shared by main.ts and tests so tests exercise the real pipeline. */
export function configureApp(app: INestApplication): void {
  // Items may be up to 256 KiB of ciphertext (base64url inflates it), so raise the 100 KB default.
  (app as NestExpressApplication).useBodyParser("json", { limit: "512kb" });
  // Encrypted attachments arrive as raw bytes (5 MiB of plaintext plus the nonce and tag).
  (app as NestExpressApplication).useBodyParser("raw", { type: "application/octet-stream", limit: "6mb" });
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
