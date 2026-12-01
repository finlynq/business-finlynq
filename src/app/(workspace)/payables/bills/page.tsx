import Link from "next/link";
import { ArApWorkspace } from "@/app/_components/ar-ap-workspace.client";
import { DemoNotice, EmptyState, PageHeader } from "@/app/_components/ui";
import { loadSubledgerWorkspace } from "@/modules/subledger/workspace";
import type { SubledgerDueFilter } from "@/modules/subledger/register-filter";
import { requireWorkspacePrincipal } from "@/modules/workspace/access";
import { currentWorkspaceEntityContext } from "@/modules/workspace/entity-context";
import { TenantModuleUnavailable } from "../../../_components/tenant-module-unavailable";

export default async function BillsPage({
  searchParams,
}: Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  const principal = await requireWorkspacePrincipal("/app/payables/bills");
  const parameters = await searchParams;
  const scalar = (key: string) => typeof parameters[key] === "string" ? parameters[key] : undefined;
  const review = scalar("review")?.trim().toUpperCase();
  const reviewBill = review && /^[A-Z0-9][A-Z0-9._/-]{0,49}$/.test(review) ? review : undefined;
  const reviewLine = Number(scalar("line"));
  const reviewDraft = scalar("draft");
  const entityContext = await currentWorkspaceEntityContext(principal);
  const entityParameter = scalar("entity");
  const workspace = await loadSubledgerWorkspace(principal, "payables", reviewBill ? { reviewBill } : {
    search: scalar("q"),
    entityCode: entityParameter === undefined ? entityContext.selectedEntity?.code ?? "" : entityParameter,
    status: scalar("status"),
    paymentStatus: scalar("paymentStatus") as "ALL" | "OPEN" | "PAID" | undefined,
    currency: scalar("currency"),
    dateFrom: scalar("dateFrom"),
    dateTo: scalar("dateTo"),
    due: scalar("due") as SubledgerDueFilter | undefined,
    page: scalar("page") ? Number(scalar("page")) : undefined,
  }, entityContext.selectedEntity?.id ?? null);
  if (!workspace.canRead) return <TenantModuleUnavailable moduleName="Accounts payable" />;
  const target = reviewBill && workspace.documents.find((document) => document.sourceNumber === reviewBill
    && (!reviewDraft || document.id === reviewDraft)
    && document.status === "DRAFT" && document.snapshot.kind === "SUPPLIER_BILL"
    && document.snapshot.lines.some((line) => line.lineNumber === reviewLine && line.tax.sourceTaxOverride
      && line.taxDecision.status === "MANUAL_REVIEW_REQUIRED"));
  const initialTaxReview = target && workspace.canManage ? { document: target, lineNumber: reviewLine } : undefined;
  const ready = workspace.entities.some((entity) =>
    entity.periods.length > 0 && entity.partyAccounts.length > 0 &&
    entity.lineAccounts.length > 0 && entity.taxAccounts.length > 0);

  return (
    <div className="page-content">
      <PageHeader
        eyebrow="Accounts payable"
        title="Supplier bills, credits & payments"
        description="Record supplier bills and credit notes, apply credits, review due dates and track settlements. Open a document to review its lines, tax and supporting evidence."
        actions={<Link className="secondary-button" href="/app/parties">Manage suppliers</Link>}
      />
      {workspace.demoOnly && (
        <DemoNotice>
          This is one shared writable demo company. Every visitor can see changes until the seeded company is restored nightly. Use synthetic information only.
        </DemoNotice>
      )}
      {review !== undefined && !initialTaxReview && (
        <p role="status">{workspace.canManage ? "This bill line is no longer available for source-tax review." : "Payables draft access is required to open this review."} <Link href="/app/tax?status=review">Back to tax exceptions</Link></p>
      )}
      {!ready ? (
        <EmptyState title="Payables setup is incomplete">
          Add an active legal entity, primary ledger, open fiscal period, supplier party account, chart combinations, and tax registration before entering bills.
        </EmptyState>
      ) : (
        <ArApWorkspace key={JSON.stringify([workspace.registerFilter, workspace.pagination.page, reviewBill, reviewDraft, scalar("line")])}
          workspace={workspace} initialTaxReview={initialTaxReview} />
      )}
    </div>
  );
}
export const metadata = { title: "Supplier bills, credits & payments" };
