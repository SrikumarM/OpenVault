import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const REQUEST_ID_HEADER = "x-request-id";

/** Always generates a server-side id; a client-supplied id is never trusted. */
export function requestId(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader(REQUEST_ID_HEADER, randomUUID());
  next();
}
