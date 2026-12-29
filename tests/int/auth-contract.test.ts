/**
 * Authentication contract tests — CURRENT behavior of src/auth.ts.
 * Uses the extracted authorizeCredentials + authCallbacks (behavior-identical
 * to the inline provider). These pin current contracts for Phase 0 hardening.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { authCallbacks, authorizeCredentials } from "@/auth";
import { authConfig } from "@/auth.config";
import { makeTestPrisma } from "../helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;

beforeAll(async () => {
  prisma = makeTestPrisma();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("credentials authorize() — CURRENT behavior", () => {
  it("valid credentials return {id, email, name, role}", async () => {
    const result = await authorizeCredentials({
      email: "admin@test.local",
      password: "admin-password-123",
    });
    expect(result).toMatchObject({
      email: "admin@test.local",
      role: "ADMIN",
    });
    expect(result?.id).toBeTruthy();
  });

  it("valid STAFF credentials return role STAFF", async () => {
    const result = await authorizeCredentials({
      email: "staff@test.local",
      password: "staff-password-123",
    });
    expect(result).toMatchObject({ role: "STAFF" });
  });

  it("wrong password returns null", async () => {
    expect(
      await authorizeCredentials({ email: "admin@test.local", password: "wrong-password" }),
    ).toBeNull();
  });

  it("unknown email returns null (no user enumeration error)", async () => {
    expect(
      await authorizeCredentials({ email: "nobody@nowhere.test", password: "whatever-password" }),
    ).toBeNull();
  });

  it("password shorter than 6 chars fails zod parsing and returns null without hitting the DB", async () => {
    expect(await authorizeCredentials({ email: "admin@test.local", password: "abc" })).toBeNull();
  });

  it("inactive users throw AccountDisabled (surface via error.name/message)", async () => {
    await prisma.user.create({
      data: {
        email: "inactive@test.local",
        name: "Inactive User",
        password: await bcrypt.hash("inactive-password", 10),
        isActive: false,
        role: "STAFF",
      },
    });

    await expect(
      authorizeCredentials({ email: "inactive@test.local", password: "inactive-password" }),
    ).rejects.toThrow("AccountDisabled");
  });

  it("malformed credentials (missing fields) return null", async () => {
    expect(await authorizeCredentials({ email: "admin@test.local" })).toBeNull();
    expect(await authorizeCredentials(undefined)).toBeNull();
  });
});

describe("JWT / session callbacks — CURRENT behavior", () => {
  it("jwt callback embeds id + role (+name/email) into the token on sign-in", async () => {
    const token: Record<string, unknown> = { sub: "sub123" };
    const result = await authCallbacks.jwt({
      token: token as never,
      user: { id: "user-1", name: "Admin", email: "admin@test.local", role: "ADMIN" },
    });
    expect(result).toMatchObject({ sub: "sub123", id: "user-1", role: "ADMIN" });
  });

  it("jwt callback refreshes account fields on token use", async () => {
    const user = await prisma.user.findUniqueOrThrow({
      where: { email: "admin@test.local" },
    });
    const token = { sub: "sub123", id: user.id, role: "STAFF" as const };
    const result = await authCallbacks.jwt({ token: token as never, user: undefined as never });
    expect(result).toMatchObject({
      sub: "sub123",
      id: user.id,
      role: "ADMIN",
      email: "admin@test.local",
    });
  });

  it("jwt callback invalidates a token whose account is inactive", async () => {
    const user = await prisma.user.create({
      data: {
        email: `revoked-${Date.now().toString(36)}@test.local`,
        password: "x",
        isActive: false,
        role: "STAFF",
      },
    });

    const result = await authCallbacks.jwt({
      token: { sub: "sub123", id: user.id, role: "STAFF" } as never,
      user: undefined as never,
    });
    expect(result).toBeNull();
  });

  it("session callback maps token.id/token.role onto session.user", async () => {
    const session = { user: {} as Record<string, unknown>, expires: "" };
    const result = await authCallbacks.session({
      session,
      token: { sub: "sub123", id: "user-1", role: "ADMIN", name: "Admin", email: "admin@test.local" } as never,
    });
    expect(result.user).toMatchObject({
      id: "user-1",
      role: "ADMIN",
      name: "Admin",
      email: "admin@test.local",
    });
  });
});

describe("session configuration — CURRENT behavior (documents a known quirk)", () => {
  it("session strategy is jwt", () => {
    expect(authConfig.session?.strategy).toBe("jwt");
  });

  it("maxAge is 30 minutes in NextAuth's seconds-based API", () => {
    expect(authConfig.session?.maxAge).toBe(30 * 60);
    expect((authConfig.jwt as { maxAge?: number })?.maxAge).toBe(30 * 60);
  });
});
