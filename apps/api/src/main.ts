import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { configureApp } from "./bootstrap";
import { loadConfig } from "./common/config";

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Set TRUST_PROXY_HOPS behind a reverse proxy so req.ip (rate limits, audit) is the real client.
  if (config.TRUST_PROXY_HOPS !== undefined) app.set("trust proxy", config.TRUST_PROXY_HOPS);
  // SIGTERM (docker stop) runs the shutdown hooks: the backup scheduler stops and connections close cleanly
  app.enableShutdownHooks();
  configureApp(app);
  await app.listen(config.PORT);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "startup failed");
  process.exit(1);
});
