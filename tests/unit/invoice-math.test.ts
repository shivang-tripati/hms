import { describe, expect, it } from "vitest";
import {
  round2,
  effectiveGstPercent,
  computeLineAmount,
  computeLineTaxAndTotal,
  computeInvoiceHeaderTotals,
  buildPersistedLineItems,
} from "@/lib/invoice-service";

const RATES = { cgstRate: 9, sgstRate: 9, igstRate: 0 };

describe("invoice-service (real production math)", () => {
  it("round2 rounds to 2 decimals (JS float semantics, documented)", () => {
    expect(round2(10.005)).toBe(10.01);
    expect(round2(1.004999)).toBe(1);
    // CURRENT: -2.675 * 100 = -267.49999999999997 in float -> Math.round -> -267.
    // This documents actual JS rounding behavior; do not "fix" silently.
    expect(round2(-2.675)).toBe(-2.67);
    expect(round2(-2.676)).toBe(-2.68);
  });

  it("effectiveGstPercent sums header rates", () => {
    expect(effectiveGstPercent(RATES)).toBe(18);
    expect(effectiveGstPercent({ cgstRate: 0, sgstRate: 0, igstRate: 18 })).toBe(18);
    expect(effectiveGstPercent({ cgstRate: 0, sgstRate: 0, igstRate: 0 })).toBe(0);
  });

  it("computeLineAmount = round2(quantity * rate)", () => {
    expect(computeLineAmount(3, 333.33)).toBe(999.99);
    expect(computeLineAmount(0, 100)).toBe(0);
    expect(computeLineAmount(2, 50.125)).toBe(100.25);
  });

  it("computeLineTaxAndTotal applies effective rate to the line amount", () => {
    const r = computeLineTaxAndTotal(1000, RATES);
    expect(r).toEqual({ gstRate: 18, gstAmount: 180, total: 1180 });
    const zero = computeLineTaxAndTotal(1000, { cgstRate: 0, sgstRate: 0, igstRate: 0 });
    expect(zero).toEqual({ gstRate: 0, gstAmount: 0, total: 1000 });
  });

  it("computeInvoiceHeaderTotals applies header rates to the TAXABLE SUBTOTAL (sum of line amounts), not line totals", () => {
    const totals = computeInvoiceHeaderTotals([1000, 2000], RATES);
    expect(totals.subtotal).toBe(3000);
    expect(totals.cgstAmount).toBe(270);
    expect(totals.sgstAmount).toBe(270);
    expect(totals.igstAmount).toBe(0);
    expect(totals.totalAmount).toBe(3540);
  });

  it("header totals with IGST-only pricing", () => {
    const totals = computeInvoiceHeaderTotals([500], { cgstRate: 0, sgstRate: 0, igstRate: 18 });
    expect(totals).toMatchObject({ subtotal: 500, cgstAmount: 0, sgstAmount: 0, igstAmount: 90, totalAmount: 590 });
  });

  it("empty invoice has zero totals", () => {
    const totals = computeInvoiceHeaderTotals([], RATES);
    expect(totals.totalAmount).toBe(0);
  });

  it("buildPersistedLineItems recomputes amount/gst/total per line and preserves bookingId", () => {
    const persisted = buildPersistedLineItems(
      [
        { description: "Board A", hsnCodeId: "hsn1", quantity: 2, rate: 500, bookingId: "bk1" },
        { description: "Board B", hsnCodeId: "hsn1", quantity: 1, rate: 500 },
      ],
      RATES,
    );
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toMatchObject({
      bookingId: "bk1",
      amount: 1000,
      gstRate: 18,
      gstAmount: 180,
      total: 1180,
    });
    expect(persisted[1].bookingId).toBeUndefined();
    expect(persisted[1]).toMatchObject({ amount: 500, gstAmount: 90, total: 590 });
  });

  it("line totals are internally consistent with the header math", () => {
    const inputs = [
      { description: "A", hsnCodeId: "h", quantity: 3, rate: 250.5 },
      { description: "B", hsnCodeId: "h", quantity: 1, rate: 999.99 },
    ];
    const lines = buildPersistedLineItems(inputs, RATES);
    const header = computeInvoiceHeaderTotals(lines.map((l) => l.amount), RATES);
    // subtotal == sum of line amounts
    expect(header.subtotal).toBe(round2(lines.reduce((s, l) => s + l.amount, 0)));
    // total == subtotal + header taxes
    expect(header.totalAmount).toBe(header.subtotal + header.cgstAmount + header.sgstAmount + header.igstAmount);
  });
});
