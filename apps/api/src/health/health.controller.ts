import { Controller, Get } from "@nestjs/common";

@Controller("health")
export class HealthController {
  /** Liveness only. Exposes no version, config or dependency detail. */
  @Get()
  live(): { status: "ok" } {
    return { status: "ok" };
  }
}
