import type { z } from "zod";
import type { businessDocumentLineInputSchema } from "./document-model";

type DraftLine = z.infer<typeof businessDocumentLineInputSchema>;

// An unreviewed source amount may be preserved in a draft. Only an actor with
// the tax-review permission can mark its treatment reviewed or issue the bill.
export function draftRequiresSourceTaxReviewPermission(lines: readonly DraftLine[], hasInvoiceRounding = false): boolean {
  return lines.some((line) => (!hasInvoiceRounding && line.tax.sourceTaxRounding !== undefined)
    || line.tax.sourceTaxOverride?.reviewedTreatment !== undefined);
}
