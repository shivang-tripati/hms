import { describe, expect, it } from "vitest";
import { validateJournalEntry } from "@/lib/accounting";

describe("validateJournalEntry (real production rules)", () => {
  it("requires at least 2 lines", () => {
    expect(validateJournalEntry([]).valid).toBe(false);
    expect(validateJournalEntry([{ ledgerId: "l", debit: 100 }]).valid).toBe(false);
  });

  it("each line must have debit OR credit, not both, not neither", () => {
    expect(
      validateJournalEntry([
        { ledgerId: "l1", debit: 100, credit: 100 },
        { ledgerId: "l2", debit: null, credit: 100 },
      ]).valid,
    ).toBe(false);

    expect(
      validateJournalEntry([
        { ledgerId: "l1", debit: 0, credit: null },
        { ledgerId: "l2", debit: 50, credit: null },
      ]).valid,
    ).toBe(false);
  });

  it("balanced entries within 0.01 tolerance pass", () => {
    expect(
      validateJournalEntry([
        { ledgerId: "l1", debit: 100 },
        { ledgerId: "l2", debit: null, credit: 100 },
      ]).valid,
    ).toBe(true);

    const batch = validateJournalEntry([
      { ledgerId: "l1", debit: 100.005 },
      { ledgerId: "l2", debit: null, credit: 100.01 },
    ]);
    // |100.005 - 100.01| = 0.005 <= 0.01 tolerance
    expect(batch.valid).toBe(true);
  });

  it("entries off by more than 0.01 fail with an explanatory error", () => {
    const r = validateJournalEntry([
      { ledgerId: "l1", debit: 100 },
      { ledgerId: "l2", debit: null, credit: 90 },
    ]);
    expect(r.valid).toBe(false);
    expect(r.error).toContain("Debit total (100.00) ≠ Credit total (90.00)");
  });

  it("multi-line entries (invoice shape: 1 debit, 3 credits) pass when balanced", () => {
    expect(
      validateJournalEntry([
        { ledgerId: "ar", debit: 1180 },
        { ledgerId: "sales", debit: null, credit: 1000 },
        { ledgerId: "cgst", debit: null, credit: 90 },
        { ledgerId: "sgst", debit: null, credit: 90 },
      ]).valid,
    ).toBe(true);
  });
});
