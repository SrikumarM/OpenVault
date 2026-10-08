import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import helmet from "helmet";
import { AllExceptionsFilter } from "./common/errors";
import { requestId } from "./common/request-id.middleware";

/** Shared by main.ts and tests so tests exercise the real pipeline. */
export function configureApp(app: INestApplication): void {
  // Items may be up to 256 KiB of ciphertext (base64url inflates it), so raise the 100 KB default.
  (app as NestExpressApplication).useBodyParser("json", { limit: "512kb" });
  // Encrypted attachments arrive as raw bytes (5 MiB of plaintext plus the nonce and tag).
  (app as NestExpressApplication).useBodyParser("raw", { type: "application/octet-stream", limit: "6mb" });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.use(requestId);
  app.use(helmet());
  app.setGlobalPrefix("api/v1");
}
