import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import type { MembershipRole } from "./tenancy/context";
import { requireActiveTenant } from "./tenancy/route";
import logger from "./logger";
import { UserError } from "./error-interceptor";

type Handler = (req: NextRequest, ...args: any[]) => Promise<NextResponse> | NextResponse;

function getFriendlyMessage(error: any): string {
  if (error instanceof UserError) return error.userMessage;
  return error?.message || "An unexpected error occurred. Please try again later.";
}

function getStatusCode(error: any): number {
  if (error instanceof UserError) return error.statusCode;
  // Phase 3B: tenant/authorization failures must surface as their real status,
  // not as a 500. Otherwise "no membership" would look like a server fault.
  if (typeof error?.status === "number" && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  if (error?.name === "ZodError" || error?.name === "ValidationError") return 400;
  if (error?.message?.toLowerCase().includes("not found")) return 404;
  return 500;
}

export function withErrorHandling(
  handler: Handler,
  options: { allowedTenantRoles?: readonly MembershipRole[] } = {},
) {
  return async (req: NextRequest, ...args: any[]) => {
    const requestId = crypto.randomUUID();

    try {
      const session = await auth();
      if (!session) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }

      if (options.allowedTenantRoles) {
        const ctx = await requireActiveTenant();
        if (!options.allowedTenantRoles.includes(ctx.role)) {
          logger.warn("Forbidden API access attempt", {
            userId: session.user.id,
            role: ctx.role,
            path: req.nextUrl.pathname,
          });
          return NextResponse.json(
            { error: "Forbidden: Insufficient permissions" },
            { status: 403 },
          );
        }
        (req as any).tenant = ctx;
      }

      (req as any).session = session;
      const response = await handler(req, ...args);
      return response;
    } catch (error: any) {
      const statusCode = getStatusCode(error);
      const friendlyMessage = getFriendlyMessage(error);

      logger.error("API Error", {
        requestId,
        path: req.nextUrl.pathname,
        method: req.method,
        error: error.message,
        stack: error.stack,
        statusCode,
      });

      return NextResponse.json(
        {
          error: friendlyMessage,
          requestId,
        },
        { status: statusCode }
      );
    }
  };
}
