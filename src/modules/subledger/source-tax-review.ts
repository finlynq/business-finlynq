import { exact } from "@/kernel/money";
import type { z } from "zod";
import type { businessDocumentLineInputSchema } from "./document-model";

type DraftLine = z.infer<typeof businessDocumentLineInputSchema>;

export function purchaseSourceTaxTreatment(recoverablePercent = "0"):
  "NONRECOVERABLE" | "FULLY_RECOVERABLE" | "PARTIALLY_RECOVERABLE" {
  const recovery = exact(recoverablePercent);
  if (recovery.isNegative() || recovery.greaterThan(100)) {
    throw new Error("Recoverable source-tax percentage must be between 0 and 100");
  }
  if (recovery.isZero()) return "NONRECOVERABLE";
  return recovery.equals(100) ? "FULLY_RECOVERABLE" : "PARTIALLY_RECOVERABLE";
}

// An unreviewed source amount may be preserved in a draft. Only an actor with
// the tax-review permission can mark its treatment reviewed or issue the bill.
export function draftRequiresSourceTaxReviewPermission(lines: readonly DraftLine[], hasInvoiceRounding = false): boolean {
  return lines.some((line) => (!hasInvoiceRounding && line.tax.sourceTaxRounding !== undefined)
    || line.tax.sourceTaxOverride?.reviewedTreatment !== undefined);
}
