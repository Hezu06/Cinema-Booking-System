import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

function secretsMatch(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

/** Protects operational details even when the general Gatekeeper is disabled locally. */
export function internalHealthGuard(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const expected =
    process.env.HEALTH_DETAILS_TOKEN?.trim() ||
    process.env.GATEKEEPER_SECRET?.trim();
  if (!expected) {
    response.status(503).json({
      success: false,
      errorCode: "INTERNAL_HEALTH_NOT_CONFIGURED",
      message: "Detailed dependency health is disabled until an access token is configured.",
    });
    return;
  }

  const bearer = request.header("authorization")?.replace(/^Bearer\s+/i, "").trim();
  const supplied =
    request.header("x-health-token")?.trim() ||
    request.header("x-gatekeeper-secret")?.trim() ||
    bearer;
  if (!supplied || !secretsMatch(supplied, expected)) {
    response.status(403).json({
      success: false,
      errorCode: "INTERNAL_HEALTH_ACCESS_DENIED",
      message: "Dependency health details require an internal access token.",
    });
    return;
  }

  next();
}

