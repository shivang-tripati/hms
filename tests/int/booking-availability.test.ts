/**
 * Booking availability/conflict contract tests — CURRENT behavior of
 * checkAvailability in src/app/api/bookings/[id]/route.ts.
 *
 * Real rule: conflict = same holding AND status in (CONFIRMED, ACTIVE) AND
 * startDate <= newEnd AND endDate >= newStart (inclusive boundaries).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkAvailability } from "@/app/api/bookings/[id]/route";
import { createOrganization } from "@/lib/tenancy/organization";
import { resolveTenantContext } from "@/lib/tenancy/context";
import { tenantDb } from "@/lib/tenancy/repository";
import { makeTestPrisma } from "../helpers/test-db";
import {
  createBooking,
  createCity,
  createClient,
  createHolding,
  createHoldingType,
  createHsnCode,
} from "../helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let cityId: string;
let holdingTypeId: string;
let hsnCodeId: string;
// Phase 3C: availability is now evaluated through a tenant-scoped client.
let scoped: ReturnType<typeof tenantDb>;
let tenantId: string;


beforeAll(async () => {
  prisma = makeTestPrisma();
  const org = await createOrganization(
    { name: `BA tenant ${Date.now().toString(36)}`, type: "TENANT" },
    prisma,
  );
  const user = await prisma.user.create({
    data: {
      email: `ba-${Date.now().toString(36)}@test.local`,
      name: "ba user",
      password: "x",
      role: "ADMIN",
    },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
  });
  const resolvedCtx = await resolveTenantContext(user.id, prisma);
    scoped = tenantDb(resolvedCtx);
    tenantId = resolvedCtx.organizationId;

  const [city, type, hsn] = await Promise.all([
    createCity(prisma),
    createHoldingType(prisma),
    createHsnCode(prisma),
  ]);
  cityId = city.id;
  holdingTypeId = type.id;
  hsnCodeId = hsn.id;
});

afterAll(async () => {
  await prisma.$disconnect();
});

const JAN1 = new Date("2026-01-01T00:00:00.000Z");
const JAN9 = new Date("2026-01-09T00:00:00.000Z");
const JAN10 = new Date("2026-01-10T00:00:00.000Z");
const JAN11 = new Date("2026-01-11T00:00:00.000Z");
const JAN19 = new Date("2026-01-19T00:00:00.000Z");
const JAN20 = new Date("2026-01-20T00:00:00.000Z");
const JAN21 = new Date("2026-01-21T00:00:00.000Z");
const JAN25 = new Date("2026-01-25T00:00:00.000Z");
const FEB1 = new Date("2026-02-01T00:00:00.000Z");

describe("checkAvailability — CURRENT behavior", () => {
  let availableHoldingId: string;
  let bookedHoldingId: string;
  let bookedBookingId: string;
  let cancelledHoldingId: string;
  let cancelledBookingId: string;

  beforeAll(async () => {
    const clientA = await createClient(scoped as never, "Availability Client A");
    const clientB = await createClient(scoped as never, "Availability Client B");
    const h1 = await createHolding(scoped as never, { cityId, holdingTypeId, hsnCodeId, tenantId });
    const h2 = await createHolding(scoped as never, { cityId, holdingTypeId, hsnCodeId, tenantId });
    const h3 = await createHolding(scoped as never, { cityId, holdingTypeId, hsnCodeId, tenantId });
    availableHoldingId = h2.id;
    bookedHoldingId = h1.id;
    cancelledHoldingId = h3.id;

    const booked = await createBooking(scoped as never, {
      clientId: clientA.id,
      holdingId: bookedHoldingId,
      tenantId,
      startDate: JAN10,
      endDate: JAN20,
    });
    bookedBookingId = booked.id;

    const cancelled = await createBooking(scoped as never, {
      clientId: clientB.id,
      holdingId: cancelledHoldingId,
      tenantId,
      startDate: JAN10,
      endDate: JAN20,
      status: "CANCELLED",
    });
    cancelledBookingId = cancelled.id;
  });

  it("allows a booking on a holding with no other bookings", async () => {
    expect(await checkAvailability(scoped, availableHoldingId, JAN1, JAN10)).toBe(true);
  });

  it("allows a booking on a DIFFERENT holding with the same dates", async () => {
    expect(await checkAvailability(scoped, availableHoldingId, JAN10, JAN20)).toBe(true);
  });

  it("rejects an exact-overlap booking on the SAME holding", async () => {
    expect(await checkAvailability(scoped, bookedHoldingId, JAN10, JAN20)).toBe(false);
  });

  it("rejects partial overlaps (lead-in and tail-out)", async () => {
    expect(await checkAvailability(scoped, bookedHoldingId, JAN1, JAN11)).toBe(false); // overlaps from right
    expect(await checkAvailability(scoped, bookedHoldingId, JAN19, JAN25)).toBe(false); // overlaps from left
    expect(await checkAvailability(scoped, bookedHoldingId, JAN1, JAN25)).toBe(false); // fully contains
    expect(await checkAvailability(scoped, bookedHoldingId, JAN11, JAN19)).toBe(false); // fully contained
  });

  it("boundary TOUCHING dates conflict (inclusive overlap rule)", async () => {
    // new Jan 1-10 vs existing Jan 10-20: existing.startDate <= new.endDate
    // AND existing.endDate >= new.startDate -> single touching day conflicts.
    expect(await checkAvailability(scoped, bookedHoldingId, JAN1, JAN10)).toBe(false);
    expect(await checkAvailability(scoped, bookedHoldingId, JAN20, FEB1)).toBe(false);
  });

  it("adjacent NON-touching dates are allowed", async () => {
    expect(await checkAvailability(scoped, bookedHoldingId, JAN1, JAN9)).toBe(true); // new ends day before existing starts... (existing >= new.startDate bound uses <=, so Jan9 end does not touch Jan10)
    expect(await checkAvailability(scoped, bookedHoldingId, JAN21, JAN25)).toBe(true);
  });

  it("excludes the booking itself on update (excludeBookingId)", async () => {
    expect(await checkAvailability(scoped, bookedHoldingId, JAN10, JAN20, bookedBookingId)).toBe(true);
  });

  it("CANCELLED bookings do not block availability", async () => {
    expect(await checkAvailability(scoped, cancelledHoldingId, JAN10, JAN20)).toBe(true);
    void cancelledBookingId;
  });

  it("COMPLETED bookings do not block availability", async () => {
    const client = await createClient(scoped as never, "Completed Booking Client");
    const h = await createHolding(scoped as never, { cityId, holdingTypeId, hsnCodeId, tenantId });
    await createBooking(scoped as never, {
      clientId: client.id,
      holdingId: h.id,
      tenantId,
      startDate: JAN10,
      endDate: JAN20,
      status: "COMPLETED",
    });
    expect(await checkAvailability(scoped, h.id, JAN10, JAN20)).toBe(true);
  });

  it("ACTIVE bookings block availability (same as CONFIRMED)", async () => {
    const client = await createClient(scoped as never, "Active Booking Client");
    const h = await createHolding(scoped as never, { cityId, holdingTypeId, hsnCodeId, tenantId });
    await createBooking(scoped as never, {
      clientId: client.id,
      holdingId: h.id,
      tenantId,
      startDate: JAN10,
      endDate: JAN20,
      status: "ACTIVE",
    });
    expect(await checkAvailability(scoped, h.id, JAN10, JAN20)).toBe(false);
  });
});
