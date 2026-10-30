import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
  PipeTransform,
} from "@nestjs/common";
import type { Response } from "express";
import type { ZodTypeAny } from "zod";

const CODES: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  429: "RATE_LIMITED",
};

/** An http-errors error (what body-parser throws) whose message is safe to show, with a 4xx status. */
const clientError = (e: unknown): e is Error & { status: number } => {
  const { expose, status } = (e ?? {}) as { expose?: unknown; status?: unknown };
  return e instanceof Error && expose === true && typeof status === "number" && status >= 400 && status < 500;
};

/** One error shape for every failure: { error: { code, message, requestId } }. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly log = new Logger("Exceptions");

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const requestId = res.getHeader("x-request-id");
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = "INTERNAL_ERROR";
    let message = "Internal server error";
    let details: unknown;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      const obj = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      code = typeof obj.code === "string" ? obj.code : (CODES[status] ?? "ERROR");
      message = typeof obj.message === "string" ? obj.message : exception.message;
      details = obj.details;
    } else if (clientError(exception)) {
      // body-parser's own refusals (too large, wrong charset): the client's mistake, with a message meant for it
      status = exception.status;
      code = CODES[status] ?? "BAD_REQUEST";
      message = exception.message;
    } else {
      // Never leak internals; log the cause (no request bodies) for operators.
      this.log.error(exception instanceof Error ? exception.stack : String(exception));
    }

    res
      .status(status)
      .json({ error: { code, message, requestId: requestId ? String(requestId) : undefined, details } });
  }
}

/** Validates with a shared Zod schema. Reports field paths only, never submitted values. */
export class ZodPipe implements PipeTransform {
  constructor(private readonly schema: ZodTypeAny) {}

  transform(value: unknown): unknown {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.map((i) => i.path.join(".") || "(body)"))];
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: `Invalid request: ${fields.join(", ")}`,
      });
    }
    return result.data;
  }
}
