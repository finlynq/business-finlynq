import { describe, expect, it } from "vitest";
import {
  approveSupplierBillSourceTaxSnapshot,
  assertSnapshotTaxDecisionsCurrent,
  buildBusinessDocumentSnapshot,
  businessDocumentSnapshotSchema,
  canonicalHash,
  sourceContentHash,
} from "@/modules/subledger/document-model";

const ids = {
  ledger: "10000000-0000-4000-8000-000000000001",
  entity: "10000000-0000-4000-8000-000000000002",
  partyAccount: "10000000-0000-4000-8000-000000000003",
  control: "10000000-0000-4000-8000-000000000004",
  tax: "10000000-0000-4000-8000-000000000005",
  revenue: "10000000-0000-4000-8000-000000000006",
  expense: "10000000-0000-4000-8000-000000000007",
  period: "10000000-0000-4000-8000-000000000008",
};

function baseDocument() {
  return {
    kind: "SALES_INVOICE" as const,
    sourceNumber: "inv-1001",
    ledgerId: ids.ledger,
    legalEntityId: ids.entity,
    partyAccountId: ids.partyAccount,
    controlAccountCombinationId: ids.control,
    taxAccountCombinationId: ids.tax,
    documentDate: "2026-08-27",
    accountingDate: "2026-08-27",
    periodId: ids.period,
    dueOn: "2026-09-26",
    currency: "CAD",
    fx: {
      rate: "1",
      source: "FUNCTIONAL",
      effectiveAt: "2026-08-27T12:00:00.000Z",
      quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT" as const,
    },
    description: "Consulting services",
    lines: [{
      description: "Implementation services",
      accountCombinationId: ids.revenue,
      netAmount: "100.00",
      tax: {
        packKey: "ca.on.hst",
        category: "STANDARD" as const,
        destinationCountry: "CA" as const,
        destinationRegion: "ON",
        registrationId: "registration-reference-1",
      },
    }],
  };
}

function roundedBill(taxAmount = "8.88", grossAmount = "77.28") {
  const input = baseDocument();
  return {
    ...input,
    kind: "SUPPLIER_BILL" as const,
    sourceTaxRoundingInvoice: { evidenceAssetId: ids.expense, netAmount: "68.40", taxAmount, grossAmount },
    lines: [{ ...input.lines[0], netAmount: "68.40", tax: {
      ...input.lines[0].tax, recoverablePercent: "100",
      sourceTaxRounding: { amount: taxAmount, reason: "Invoice rounds at the document level", evidenceReference: "Synthetic invoice",
        reviewed: true, invoiceLine: { ratePercent: "13", jurisdiction: "CA-ON" } },
    } }],
  };
}

describe("evidenced CAD supplier-invoice rounding", () => {
  it.each([
    ["8.79", "77.19", "-0.10"], ["8.88", "77.28", "-0.01"],
    ["8.90", "77.30", "0.01"], ["8.99", "77.39", "0.10"],
  ])("preserves source tax %s and gross %s through issue validation", (taxAmount, grossAmount, difference) => {
    const snapshot = buildBusinessDocumentSnapshot(roundedBill(taxAmount, grossAmount), "CAD");
    expect(snapshot).toMatchObject({ subtotal: "68.40", taxTotal: taxAmount, grossTotal: grossAmount });
    expect(snapshot.lines[0].taxDecision).toMatchObject({
      status: "APPLIED", ruleKey: "cad-invoice-rounding-v1",
      sourceOverride: { calculatedAmount: "8.89", sourceAmount: taxAmount, adjustmentAmount: difference, evidenceReference: ids.expense },
    });
    expect(() => assertSnapshotTaxDecisionsCurrent(snapshot)).not.toThrow();
  });

  it("uses the ordinary decision when the original amounts agree", () => {
    const snapshot = buildBusinessDocumentSnapshot(roundedBill("8.89", "77.29"), "CAD");
    expect(snapshot.lines[0].taxDecision).toMatchObject({ ruleKey: "on-hst-input-standard", totalTax: "8.89" });
    expect(snapshot.lines[0].taxDecision.sourceOverride).toBeUndefined();
  });

  it.each([["8.78", "77.18"], ["9.00", "77.40"]])("requires review for tax %s beyond ten cents", (tax, gross) => {
    expect(() => buildBusinessDocumentSnapshot(roundedBill(tax, gross), "CAD")).toThrow(/CAD 0.10 per invoice/);
  });

  it("sums absolute component adjustments across lines even when signed differences cancel", () => {
    const input = roundedBill();
    const lines = ["8.83", "8.95"].map((amount) => ({ ...input.lines[0], tax: { ...input.lines[0].tax,
      sourceTaxRounding: { ...input.lines[0].tax.sourceTaxRounding, amount },
    } }));
    expect(() => buildBusinessDocumentSnapshot({
      ...input, lines, sourceTaxRoundingInvoice: { evidenceAssetId: ids.expense, netAmount: "136.80", taxAmount: "17.78", grossAmount: "154.58" },
    }, "CAD")).toThrow(/sum of absolute tax rounding adjustments/);
  });

  it("rejects inconsistent totals, missing evidence, and a change in rate or jurisdiction", () => {
    const input = roundedBill();
    expect(() => buildBusinessDocumentSnapshot(roundedBill("8.88", "77.29"), "CAD")).toThrow(/match the original invoice/);
    expect(() => buildBusinessDocumentSnapshot({ ...input,
      sourceTaxRoundingInvoice: { ...input.sourceTaxRoundingInvoice, evidenceAssetId: undefined },
    }, "CAD")).toThrow(/original invoice evidence/);
    for (const invoiceLine of [{ ratePercent: "15", jurisdiction: "CA-ON" }, { ratePercent: "13", jurisdiction: "CA-NB" }]) {
      const [line] = input.lines;
      expect(() => buildBusinessDocumentSnapshot({ ...input, lines: [{ ...line,
        tax: { ...line.tax, sourceTaxRounding: { ...line.tax.sourceTaxRounding, invoiceLine } },
      }] }, "CAD")).toThrow(/same supported Canadian tax rate, jurisdiction and treatment/);
    }
    expect(() => buildBusinessDocumentSnapshot({ ...input, currency: "USD" }, "CAD")).toThrow(/CAD supplier bill/);
  });
});

describe("AR/AP immutable source snapshots", () => {
  it("builds an exact Ontario sales-invoice tax and FX snapshot", () => {
    const snapshot = buildBusinessDocumentSnapshot(baseDocument(), "CAD");

    expect(snapshot.sourceNumber).toBe("INV-1001");
    expect(snapshot.ownerModule).toBe("receivables");
    expect(snapshot.subtotal).toBe("100.00");
    expect(snapshot.taxTotal).toBe("13.00");
    expect(snapshot.grossTotal).toBe("113.00");
    expect(snapshot.grossFunctional).toBe("113.00");
    expect(snapshot.lines[0]?.taxDecision).toMatchObject({
      status: "APPLIED",
      packKey: "ca.on.hst",
      totalTax: "13.00",
    });
    expect(() => assertSnapshotTaxDecisionsCurrent(snapshot)).not.toThrow();
  });

  it("separates recoverable and nonrecoverable purchase tax deterministically", () => {
    const input = baseDocument();
    const snapshot = buildBusinessDocumentSnapshot({
      ...input,
      kind: "SUPPLIER_BILL",
      sourceNumber: "bill-1001",
      description: "Professional services bill",
      lines: [{
        ...input.lines[0],
        accountCombinationId: ids.expense,
        tax: {
          ...input.lines[0].tax,
          recoverablePercent: "50",
        },
      }],
    }, "CAD");

    expect(snapshot.ownerModule).toBe("payables");
    expect(snapshot.taxTotal).toBe("13.00");
    expect(snapshot.lines[0]?.taxDecision.components).toEqual([
      expect.objectContaining({ treatment: "RECOVERABLE", amount: "6.50" }),
      expect.objectContaining({ treatment: "NONRECOVERABLE", amount: "6.50" }),
    ]);
  });

  it("preserves an exact CAD 1.80 source tax on CAD 12 and blocks posting until recoverability review", () => {
    const input = baseDocument();
    const draft = buildBusinessDocumentSnapshot({
      ...input,
      kind: "SUPPLIER_BILL",
      sourceNumber: "source-tax-override-1",
      documentDate: "2025-01-03",
      accountingDate: "2025-01-03",
      dueOn: "2025-02-02",
      lines: [{
        ...input.lines[0],
        accountCombinationId: ids.expense,
        netAmount: "12.00",
        tax: {
          ...input.lines[0].tax,
          destinationRegion: "ON",
          recoverablePercent: "100",
          sourceTaxOverride: {
            ratePercent: "15",
            amount: "1.80",
            jurisdiction: "CA-NB",
            componentKey: "HST_SOURCE",
            effectiveFrom: "2025-01-01",
            reason: "Supplier invoice states HST at 15 percent",
            evidenceReference: "inbox:8f109c50-b12b-4158-997b-24a3513c829f",
          },
        },
      }],
    }, "CAD");

    expect(draft).toMatchObject({ subtotal: "12.00", taxTotal: "1.80", grossTotal: "13.80" });
    expect(draft.lines[0]?.taxDecision).toMatchObject({
      status: "MANUAL_REVIEW_REQUIRED",
      totalTax: "1.80",
      sourceOverride: {
        state: "PENDING_REVIEW",
        calculatedAmount: "1.80",
        adjustmentAmount: "0.00",
        automatedRatePercent: "13",
        automatedAmount: "1.56",
      },
    });
    expect(() => assertSnapshotTaxDecisionsCurrent(draft)).toThrow("manual review");

    const reviewed = buildBusinessDocumentSnapshot({
      ...input,
      kind: "SUPPLIER_BILL",
      sourceNumber: "source-tax-override-2",
      documentDate: "2025-01-03",
      accountingDate: "2025-01-03",
      dueOn: "2025-02-02",
      lines: [{
        ...input.lines[0],
        accountCombinationId: ids.expense,
        netAmount: "12.00",
        tax: {
          ...input.lines[0].tax,
          recoverablePercent: "100",
          sourceTaxOverride: {
            ratePercent: "15",
            amount: "1.80",
            jurisdiction: "CA-NB",
            componentKey: "HST_SOURCE",
            effectiveFrom: "2025-01-01",
            reason: "Supplier invoice states HST at 15 percent",
            evidenceReference: "inbox:8f109c50-b12b-4158-997b-24a3513c829f",
            reviewedTreatment: "FULLY_RECOVERABLE",
          },
        },
      }],
    }, "CAD");
    expect(reviewed.lines[0]?.taxDecision.components).toEqual([
      expect.objectContaining({ amount: "1.80", treatment: "RECOVERABLE" }),
    ]);
    expect(() => assertSnapshotTaxDecisionsCurrent(reviewed)).not.toThrow();
  });

  it("preserves Ontario insurance RST as cost with no GST/HST credit after review", () => {
    const input = baseDocument();
    const sourceOverride = {
      ratePercent: "8", amount: "8.00", jurisdiction: "CA-ON", componentKey: "ON_INSURANCE_RST",
      effectiveFrom: "2026-01-01", reason: "Printed insurance premium retail sales tax",
      evidenceReference: "synthetic-insurance-invoice",
    };
    const bill = (reviewedTreatment?: "NONRECOVERABLE") => buildBusinessDocumentSnapshot({
      ...input, kind: "SUPPLIER_BILL", sourceNumber: "insurance-rst-1",
      lines: [{ ...input.lines[0], accountCombinationId: ids.expense, netAmount: "100.00",
        tax: { ...input.lines[0].tax, category: "EXEMPT", recoverablePercent: "0",
          sourceTaxOverride: { ...sourceOverride, ...(reviewedTreatment ? { reviewedTreatment } : {}) } } }],
    }, "CAD");
    const pending = bill();
    expect(pending).toMatchObject({ subtotal: "100.00", taxTotal: "8.00", grossTotal: "108.00" });
    expect(pending.lines[0]?.taxDecision.sourceOverride?.state).toBe("PENDING_REVIEW");
    expect(() => assertSnapshotTaxDecisionsCurrent(pending)).toThrow("manual review");

    const reviewed = approveSupplierBillSourceTaxSnapshot(pending, [1]);
    expect(reviewed).toEqual(bill("NONRECOVERABLE"));
    expect(() => approveSupplierBillSourceTaxSnapshot(pending, [1, 2])).toThrow("exact pending lines");
    expect(() => approveSupplierBillSourceTaxSnapshot(reviewed, [1])).toThrow("no longer pending");
    expect(reviewed.lines[0]?.taxDecision.components).toEqual([
      expect.objectContaining({ key: "ON_INSURANCE_RST_NONRECOVERABLE", amount: "8.00", treatment: "NONRECOVERABLE" }),
    ]);
    expect(() => assertSnapshotTaxDecisionsCurrent(reviewed)).not.toThrow();
    expect(() => buildBusinessDocumentSnapshot({ ...input, kind: "SUPPLIER_BILL",
      lines: [{ ...input.lines[0], accountCombinationId: ids.expense,
        tax: { ...input.lines[0].tax, category: "EXEMPT", recoverablePercent: "100",
          sourceTaxOverride: { ...sourceOverride, reviewedTreatment: "NONRECOVERABLE" } } }],
    }, "CAD")).toThrow("cannot create a GST/HST credit");
  });

  it("requires adjustment evidence when a source tax amount differs from rate times net", () => {
    const input = baseDocument();
    expect(() => buildBusinessDocumentSnapshot({
      ...input,
      kind: "SUPPLIER_BILL",
      lines: [{ ...input.lines[0], tax: {
        ...input.lines[0].tax,
        recoverablePercent: "0",
        sourceTaxOverride: {
          ratePercent: "15",
          amount: "14.99",
          jurisdiction: "CA-NB",
          componentKey: "HST_SOURCE",
          effectiveFrom: "2026-01-01",
          reason: "Preserve supplier source tax amount",
          evidenceReference: "supplier-invoice-line-1",
        },
      } }],
    }, "CAD")).toThrow("adjustment reason");
  });

  it("excludes Washington consumer use tax from the supplier open-item gross", () => {
    const input = baseDocument();
    const snapshot = buildBusinessDocumentSnapshot({
      ...input,
      kind: "SUPPLIER_BILL",
      sourceNumber: "bill-wa-1001",
      currency: "USD",
      description: "Washington services bill",
      lines: [{
        ...input.lines[0],
        accountCombinationId: ids.expense,
        tax: {
          packKey: "us.wa.sales-use",
          category: "STANDARD",
          destinationCountry: "US",
          destinationRegion: "WA",
          destinationCity: "Seattle",
          locationCode: "1726",
        },
      }],
    }, "USD");

    expect(snapshot.taxTotal).toBe("10.55");
    expect(snapshot.grossTotal).toBe("100.00");
    expect(snapshot.grossFunctional).toBe("100.00");
    expect(snapshot.lines[0]?.taxDecision.components.every(
      (component) => component.treatment === "SELF_ASSESSED_PAYABLE",
    )).toBe(true);
  });

  it("blocks issuing a draft whose deterministic tax pack requires review", () => {
    const input = baseDocument();
    const snapshot = buildBusinessDocumentSnapshot({
      ...input,
      lines: [{
        ...input.lines[0],
        tax: { ...input.lines[0].tax, registrationId: undefined },
      }],
    }, "CAD");

    expect(snapshot.lines[0]?.taxDecision.status).toBe("MANUAL_REVIEW_REQUIRED");
    expect(() => assertSnapshotTaxDecisionsCurrent(snapshot)).toThrow("manual review");
  });

  it("uses canonical hashes independent of object key insertion order", () => {
    expect(canonicalHash({ b: 2, a: { d: 4, c: 3 } })).toBe(
      canonicalHash({ a: { c: 3, d: 4 }, b: 2 }),
    );
    const snapshot = buildBusinessDocumentSnapshot(baseDocument(), "CAD");
    expect(sourceContentHash(snapshot)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects non-quantized source amounts before persistence", () => {
    const input = baseDocument();
    expect(() => buildBusinessDocumentSnapshot({
      ...input,
      lines: [{ ...input.lines[0], netAmount: "100.001" }],
    }, "CAD")).toThrow("exceeds CAD precision");
  });

  it("rejects zero source amounts and zero FX rates", () => {
    const input = baseDocument();
    expect(() => buildBusinessDocumentSnapshot({
      ...input,
      lines: [{ ...input.lines[0], netAmount: "0.00" }],
    }, "CAD")).toThrow();
    expect(() => buildBusinessDocumentSnapshot({
      ...input,
      fx: { ...input.fx, rate: "0" },
    }, "CAD")).toThrow();
  });

  it("ties FX provenance as-of date to the invoice accounting date", () => {
    const input = baseDocument();
    const historical = buildBusinessDocumentSnapshot({
      ...input,
      currency: "USD",
      fx: {
        rate: "1.35",
        source: "Bank of Canada Valet API daily exchange rates",
        effectiveAt: "2026-08-26T00:00:00.000Z",
        quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT",
      },
    }, "CAD");
    const providerSnapshot = {
      ...historical,
      fx: {
        ...historical.fx,
        provenance: {
          mode: "PROVIDER_RATE" as const,
          asOfDate: "2026-08-27",
          resolvedAt: "2026-08-27T13:00:00.000Z",
          policyKey: "BANK_OF_CANADA_DAILY_REFERENCE_RATE",
          policyVersion: 2,
          providerKey: "BANK_OF_CANADA" as const,
          providerSymbol: "FXUSDCAD",
          providerSourceCurrency: "USD",
          providerTargetCurrency: "CAD",
          providerObservedAt: "2026-08-26T00:00:00.000Z",
          providerRetrievedAt: "2026-08-27T12:00:00.000Z",
          providerResponseSha256: "c".repeat(64),
          providerMaxLookbackDays: 7,
          providerCalculation: "DIRECT_TO_CAD" as const,
          providerFormula: "CAD_PER_SOURCE_UNIT" as const,
          providerLegs: [{
            currency: "USD",
            rate: "1.35",
            rateConvention: "CAD_PER_CURRENCY_UNIT" as const,
            observedDate: "2026-08-26",
            seriesKey: "FXUSDCAD",
          }],
        },
      },
    };
    expect(businessDocumentSnapshotSchema.parse(providerSnapshot)).toEqual(providerSnapshot);
    expect(() => businessDocumentSnapshotSchema.parse({
      ...providerSnapshot,
      fx: {
        ...providerSnapshot.fx,
        provenance: { ...providerSnapshot.fx.provenance, asOfDate: "2026-08-26" },
      },
    })).toThrow(/as-of date must match/);
  });

  it("ties provider currency-pair evidence to the document and functional currencies", () => {
    const input = baseDocument();
    expect(() => buildBusinessDocumentSnapshot({
      ...input,
      currency: "USD",
      fx: {
        rate: "0.9",
        source: "Bank of Canada Valet API daily exchange rates",
        effectiveAt: "2026-08-26T00:00:00.000Z",
        quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT",
        provenance: {
          mode: "PROVIDER_RATE",
          asOfDate: "2026-08-27",
          resolvedAt: "2026-08-27T12:00:00.000Z",
          policyKey: "BANK_OF_CANADA_DAILY_REFERENCE_RATE",
          policyVersion: 2,
          providerKey: "BANK_OF_CANADA",
          providerSymbol: "FXUSDCAD+FXEURCAD",
          providerSourceCurrency: "USD",
          providerTargetCurrency: "EUR",
          providerObservedAt: "2026-08-26T00:00:00.000Z",
          providerRetrievedAt: "2026-08-27T12:00:00.000Z",
          providerResponseSha256: "b".repeat(64),
          providerMaxLookbackDays: 7,
          providerCalculation: "CROSS_VIA_CAD",
          providerFormula: "CAD_PER_SOURCE_UNIT / CAD_PER_TARGET_UNIT",
          providerLegs: [
            {
              currency: "USD",
              rate: "1.35",
              rateConvention: "CAD_PER_CURRENCY_UNIT",
              observedDate: "2026-08-26",
              seriesKey: "FXUSDCAD",
            },
            {
              currency: "EUR",
              rate: "1.5",
              rateConvention: "CAD_PER_CURRENCY_UNIT",
              observedDate: "2026-08-26",
              seriesKey: "FXEURCAD",
            },
          ],
        },
      },
    }, "CAD")).toThrow(/must match the document currencies/);
  });

});
