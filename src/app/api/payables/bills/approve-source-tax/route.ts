import { createSubledgerMutationRoute } from "@/app/api/_shared/subledger-mutation-route";
import { approveSupplierBillSourceTax } from "@/modules/subledger/ar-ap-draft-commands";
import { approveSupplierBillSourceTaxSchema } from "@/modules/subledger/document-model";

export const POST = createSubledgerMutationRoute({
  schema: approveSupplierBillSourceTaxSchema,
  operation: "payables.bill.approve-source-tax",
  rateAction: "create",
  maximumBytes: 4096,
  successStatus: 200,
  invalidMessage: "The supplier bill approval is invalid.",
  failureMessage: "Could not approve the saved tax. Refresh the exceptions or open the bill to check its details.",
  auditReason: () => "Approved saved supplier bill source tax",
  invoke: (body, context) => approveSupplierBillSourceTax({ context, ...body }),
});
