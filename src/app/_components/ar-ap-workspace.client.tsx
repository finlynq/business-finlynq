"use client";

import { SupplierCreditApplicationPanel } from "./supplier-credit-application.client";

import { SourceAttachments } from "./source-attachments";
import { subledgerPaymentStatus } from "@/modules/subledger/register-filter";
import { CompactDisclosure } from "./compact-disclosure.client";
import { browserFilePayload } from "./browser-file-payload";
import { MAX_EVIDENCE_BYTES } from "@/modules/subledger/evidence-model";

import Link from "next/link";
import { resolveSettlementFunding, SETTLEMENT_METHOD_LABELS, type SettlementMethod } from "@/modules/subledger/settlement-funding";
import { useEffect, useMemo, useRef, useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type {
  SubledgerAccountOptionDto,
  SubledgerEntityOptionDto,
  SubledgerPartyAccountOptionDto,
  SubledgerWorkspaceDocumentDto,
  SubledgerWorkspaceDto,
} from "@/modules/subledger/workspace";
import type {
  BusinessDocumentSnapshot,
  SettlementDocumentSnapshot,
} from "@/modules/subledger/document-model";
import type { AccountCombinationFailure } from "@/modules/subledger/validation-errors";
import {
  displayExactMoney,
  exactAllocationTotal,
  isPositiveExactAmount,
  sourceTaxOverridePreview,
} from "@/modules/subledger/client-money";
import {
  applicableOrganizationFxRates,
  suggestedFxEvidence,
  utcFxDateCutoff,
  type OrganizationFxRate,
} from "@/modules/subledger/fx-suggestions";
import {
  subledgerDocumentDate,
  subledgerDocumentDueDate,
  type SubledgerDueFilter,
  type SubledgerRegisterFilter,
} from "@/modules/subledger/register-filter";
import { MutationFeedback } from "./mutation-feedback.client";
import { EmptyState, StatusPill } from "./ui";
import { RegisterPaginationNav } from "./register-pagination";
import styles from "./ar-ap-register.module.css";

export type TaxCategory =
  | "STANDARD"
  | "ZERO_RATED"
  | "EXEMPT"
  | "RESALE"
  | "MARKETPLACE_COLLECTED"
  | "OUT_OF_SCOPE";

export type DocumentLineDraft = Readonly<{
  key: string;
  description: string;
  accountCombinationId: string;
  netAmount: string;
  lineType: "STANDARD" | "ADJUSTMENT";
  category: TaxCategory;
  recoverablePercent: string;
  evidenceReference: string;
  sourceTaxOverrideEnabled: boolean;
  sourceTaxRoundingEnabled: boolean;
  sourceTaxRoundingReviewed: boolean;
  sourceTaxRatePercent: string;
  sourceTaxAmount: string;
  sourceTaxJurisdiction: string;
  sourceTaxComponentKey: string;
  sourceTaxEffectiveFrom: string;
  sourceTaxEffectiveTo: string;
  sourceTaxReason: string;
  sourceTaxEvidenceReference: string;
  sourceTaxReviewedTreatment: "" | "OUTPUT_PAYABLE" | "FULLY_RECOVERABLE" | "PARTIALLY_RECOVERABLE" | "NONRECOVERABLE";
  sourceTaxAdjustmentReason: string;
  sourceTaxAdjustmentEvidenceReference: string;
}>;

type BusinessDraft = Readonly<{
  kind: BusinessDocumentSnapshot["kind"];
  originalInvoiceSourceDocumentId: string;
  editingVersion: number | null;
  sourceNumber: string;
  legalEntityId: string;
  partyAccountId: string;
  periodId: string;
  documentDate: string;
  accountingDate: string;
  dueOn: string;
  currency: string;
  fxMode: "AUTO" | "PRESERVE" | "EXPLICIT";
  fxRate: string;
  fxSource: string;
  fxEffectiveAt: string;
  taxAccountCombinationId: string;
  fxRoundingAccountCombinationId: string;
  description: string;
  lines: readonly DocumentLineDraft[];
  sourceTaxRoundingInvoice?: NonNullable<BusinessDocumentSnapshot["sourceTaxRoundingInvoice"]>;
  sourceTaxRoundingFile?: File;
}>;

type SettlementDraft = Readonly<{
  sourceNumber: string;
  legalEntityId: string;
  partyAccountId: string;
  periodId: string;
  accountingDate: string;
  settlementDate: string;
  currency: string;
  fxMode: "AUTO" | "EXPLICIT";
  fxRate: string;
  fxSource: string;
  fxEffectiveAt: string;
  bankAccountCombinationId: string;
  settlementMethod: SettlementMethod;
  realizedFxGainAccountCombinationId: string;
  realizedFxLossAccountCombinationId: string;
  fxRoundingAccountCombinationId: string;
  description: string;
  allocations: Readonly<Record<string, string>>;
}>;

type VoidDraft = Readonly<{
  document: SubledgerWorkspaceDocumentDto;
  periodId: string;
  accountingDate: string;
  reason: string;
  description: string;
}>;

export function businessDraftFxMutationFields(
  draft: Pick<
    BusinessDraft,
    "editingVersion" | "fxMode" | "fxRate" | "fxSource" | "fxEffectiveAt"
  >,
): Readonly<{
  fx?: Readonly<{
    rate: string;
    source: string;
    effectiveAt: string;
    quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT";
  }>;
  expectedVersion?: number;
  fxResolutionMode?: "RESOLVE" | "PRESERVE" | "EXPLICIT";
}> {
  return {
    ...(draft.fxMode === "EXPLICIT" ? {
      fx: {
        rate: draft.fxRate,
        source: draft.fxSource,
        effectiveAt: draft.fxEffectiveAt,
        quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT" as const,
      },
    } : {}),
    ...(draft.editingVersion !== null ? {
      expectedVersion: draft.editingVersion,
      fxResolutionMode: draft.fxMode === "AUTO" ? "RESOLVE" as const : draft.fxMode,
    } : {}),
  };
}

type ApiError = Readonly<{
  error?: string;
  code?: string;
  remediation?: string;
  lineNumber?: number;
  accountCombinationFailures?: readonly AccountCombinationFailure[];
}>;

export function subledgerMutationErrorMessage(result: ApiError): string {
  const message = result.error ?? "The accounting operation could not be completed";
  const failures = result.accountCombinationFailures?.map((failure) =>
    failure.field + " (" + failure.failureCodes.join(", ") + ")").join("; ");
  return [
    message,
    failures ? "Invalid combinations: " + failures + "." : "",
    result.remediation ?? "",
  ].filter(Boolean).join(" ");
}

class SubledgerMutationError extends Error {
  constructor(readonly details: ApiError) {
    super(subledgerMutationErrorMessage(details));
  }
}

function randomKey(prefix: string): string {
  return `${prefix}:${globalThis.crypto.randomUUID()}`;
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function utcDateTimeInput(timestamp: string): string {
  if (!timestamp) return "";
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.valueOf()) ? "" : parsed.toISOString().slice(0, 16);
}

function utcTimestampFromInput(value: string): string {
  if (!value) return "";
  const parsed = new Date(value + ":00.000Z");
  return Number.isNaN(parsed.valueOf()) ? "" : parsed.toISOString();
}

function suggestedEvidence(
  workspace: SubledgerWorkspaceDto,
  transactionCurrency: string,
  functionalCurrency: string | undefined,
  date: string,
) {
  return suggestedFxEvidence(
    workspace.fxRates ?? [],
    transactionCurrency,
    functionalCurrency ?? transactionCurrency,
    utcFxDateCutoff(date),
  );
}

function matchingPeriod(entity: SubledgerEntityOptionDto | undefined, date: string): string {
  return entity?.periods.find((period) => period.startsOn <= date && period.endsOn >= date)?.id
    ?? entity?.periods[0]?.id
    ?? "";
}

function preferredAccount(
  accounts: readonly SubledgerAccountOptionDto[],
  code: string,
): string {
  return accounts.find((account) => account.code === code)?.combinationId
    ?? accounts[0]?.combinationId
    ?? "";
}

function currentEntity(
  workspace: SubledgerWorkspaceDto,
  legalEntityId: string,
): SubledgerEntityOptionDto | undefined {
  return workspace.entities.find((entity) => entity.id === legalEntityId);
}

function currentParty(
  entity: SubledgerEntityOptionDto | undefined,
  partyAccountId: string,
): SubledgerPartyAccountOptionDto | undefined {
  return entity?.partyAccounts.find((party) => party.id === partyAccountId);
}

export function businessDraftCanPreserveFx(
  workspace: SubledgerWorkspaceDto,
  draft: Pick<
    BusinessDraft,
    "editingVersion" | "sourceNumber" | "legalEntityId" | "currency" | "accountingDate"
  > & { kind?: BusinessDocumentSnapshot["kind"] },
): boolean {
  if (draft.editingVersion === null) return false;
  const document = workspace.documents.find((candidate) => (
    candidate.sourceNumber === draft.sourceNumber
    && candidate.version === draft.editingVersion
    && candidate.snapshot.kind === (draft.kind ?? workspace.businessKind)
  ));
  if (!document || (document.snapshot.kind !== "SALES_INVOICE"
      && document.snapshot.kind !== "SUPPLIER_BILL" && document.snapshot.kind !== "SUPPLIER_CREDIT_NOTE")) return false;
  return document.snapshot.currency === draft.currency
    && document.snapshot.functionalCurrency
      === currentEntity(workspace, draft.legalEntityId)?.functionalCurrency
    && document.snapshot.accountingDate === draft.accountingDate;
}

export function businessDocumentLineDraftsFromSnapshot(
  snapshot: Pick<BusinessDocumentSnapshot, "kind" | "lines" | "documentDate">,
): readonly DocumentLineDraft[] {
  return snapshot.lines.map((line) => ({
    key: line.lineNumber.toString(),
    description: line.description,
    accountCombinationId: line.accountCombinationId,
    netAmount: snapshot.kind === "SUPPLIER_CREDIT_NOTE" ? line.netAmount.replace(/^-/, "") : line.netAmount,
    lineType: line.lineType ?? "STANDARD",
    category: line.tax.category,
    recoverablePercent: snapshot.kind !== "SALES_INVOICE"
      ? line.tax.recoverablePercent ?? "100"
      : "",
    evidenceReference: line.tax.evidenceReference ?? "",
    sourceTaxOverrideEnabled: line.tax.sourceTaxOverride !== undefined,
    sourceTaxRoundingEnabled: line.tax.sourceTaxRounding !== undefined,
    sourceTaxRoundingReviewed: line.tax.sourceTaxRounding?.reviewed ?? false,
    sourceTaxRatePercent: line.tax.sourceTaxOverride?.ratePercent ?? line.tax.sourceTaxRounding?.invoiceLine?.ratePercent ?? "",
    sourceTaxAmount: snapshot.kind === "SUPPLIER_CREDIT_NOTE"
      ? (line.tax.sourceTaxOverride?.amount ?? line.tax.sourceTaxRounding?.amount ?? "").replace(/^-/, "")
      : line.tax.sourceTaxOverride?.amount ?? line.tax.sourceTaxRounding?.amount ?? "",
    sourceTaxJurisdiction: line.tax.sourceTaxOverride?.jurisdiction ?? line.tax.sourceTaxRounding?.invoiceLine?.jurisdiction ?? "",
    sourceTaxComponentKey: line.tax.sourceTaxOverride?.componentKey ?? "HST_SOURCE",
    sourceTaxEffectiveFrom: line.tax.sourceTaxOverride?.effectiveFrom ?? snapshot.documentDate,
    sourceTaxEffectiveTo: line.tax.sourceTaxOverride?.effectiveTo ?? "",
    sourceTaxReason: line.tax.sourceTaxOverride?.reason ?? line.tax.sourceTaxRounding?.reason ?? "",
    sourceTaxEvidenceReference: line.tax.sourceTaxOverride?.evidenceReference ?? line.tax.sourceTaxRounding?.evidenceReference ?? "",
    sourceTaxReviewedTreatment: line.tax.sourceTaxOverride?.reviewedTreatment ?? "",
    sourceTaxAdjustmentReason: line.tax.sourceTaxOverride?.adjustmentReason ?? "",
    sourceTaxAdjustmentEvidenceReference: line.tax.sourceTaxOverride?.adjustmentEvidenceReference ?? "",
  }));
}

export function businessDocumentLineTaxMutationFields(
  line: Pick<DocumentLineDraft,
    | "recoverablePercent" | "evidenceReference" | "sourceTaxOverrideEnabled" | "sourceTaxRoundingEnabled" | "sourceTaxRoundingReviewed"
    | "sourceTaxRatePercent" | "sourceTaxAmount" | "sourceTaxJurisdiction"
    | "sourceTaxComponentKey" | "sourceTaxEffectiveFrom" | "sourceTaxEffectiveTo"
    | "sourceTaxReason" | "sourceTaxEvidenceReference" | "sourceTaxReviewedTreatment"
    | "sourceTaxAdjustmentReason" | "sourceTaxAdjustmentEvidenceReference"
  >,
  ownerModule: "receivables" | "payables",
  useInvoiceRounding = false,
): Readonly<Record<string, unknown>> {
  return {
    ...(line.evidenceReference ? { evidenceReference: line.evidenceReference } : {}),
    ...(ownerModule === "payables" && line.recoverablePercent
      ? { recoverablePercent: line.recoverablePercent }
      : {}),
    ...(line.sourceTaxRoundingEnabled ? { sourceTaxRounding: {
      amount: line.sourceTaxAmount, reason: line.sourceTaxReason, evidenceReference: line.sourceTaxEvidenceReference,
      reviewed: line.sourceTaxRoundingReviewed,
      ...(useInvoiceRounding ? { invoiceLine: { ratePercent: line.sourceTaxRatePercent, jurisdiction: line.sourceTaxJurisdiction } } : {}),
    } } : {}),
    ...(line.sourceTaxOverrideEnabled ? {
      sourceTaxOverride: {
        ratePercent: line.sourceTaxRatePercent,
        amount: line.sourceTaxAmount,
        jurisdiction: line.sourceTaxJurisdiction,
        componentKey: line.sourceTaxComponentKey,
        effectiveFrom: line.sourceTaxEffectiveFrom,
        ...(line.sourceTaxEffectiveTo ? { effectiveTo: line.sourceTaxEffectiveTo } : {}),
        reason: line.sourceTaxReason,
        evidenceReference: line.sourceTaxEvidenceReference,
        ...(line.sourceTaxReviewedTreatment ? { reviewedTreatment: line.sourceTaxReviewedTreatment } : {}),
        ...(line.sourceTaxAdjustmentReason ? { adjustmentReason: line.sourceTaxAdjustmentReason } : {}),
        ...(line.sourceTaxAdjustmentEvidenceReference ? { adjustmentEvidenceReference: line.sourceTaxAdjustmentEvidenceReference } : {}),
      },
    } : {}),
  };
}

function taxEvidenceReferenceRequired(packKey: string, category: TaxCategory): boolean {
  return category === "RESALE"
    || category === "MARKETPLACE_COLLECTED"
    || (packKey === "generic.unsupported" && category !== "STANDARD");
}

function SourceTaxOverridePreview({
  line,
  currency,
}: Readonly<{
  line: DocumentLineDraft;
  currency: string;
}>) {
  const preview = sourceTaxOverridePreview({
    netAmount: line.netAmount,
    ratePercent: line.sourceTaxRatePercent,
    sourceTaxAmount: line.sourceTaxAmount,
    currency,
  });

  if (!preview) {
    return <p className="full-field form-footnote">Enter a valid net amount, source rate, and source tax amount to preview the preserved arithmetic.</p>;
  }

  return (
    <div
      className={`full-field validation-message ${preview.arithmeticMatches ? "validation-success" : "validation-error"}`}
      role="status"
      aria-live="polite"
    >
      <strong>Source arithmetic</strong>
      <p>
        Net {displayExactMoney(currency, line.netAmount)} · Rate-calculated tax {displayExactMoney(currency, preview.calculatedTax)} · Source tax {displayExactMoney(currency, preview.sourceTax)} · Gross {displayExactMoney(currency, preview.gross)}
      </p>
      {!preview.arithmeticMatches && <p>The source tax differs from rate × net. Record both an adjustment reason and adjustment evidence before saving.</p>}
    </div>
  );
}

function defaultDocumentDraft(
  workspace: SubledgerWorkspaceDto,
  document?: SubledgerWorkspaceDocumentDto,
): BusinessDraft {
  if (document && (document.snapshot.kind === "SALES_INVOICE" || document.snapshot.kind === "SUPPLIER_BILL" || document.snapshot.kind === "SUPPLIER_CREDIT_NOTE")) {
    const snapshot = document.snapshot;
    return {
      kind: snapshot.kind,
      originalInvoiceSourceDocumentId: snapshot.originalInvoiceSourceDocumentId ?? "",
      editingVersion: document.version,
      sourceNumber: snapshot.sourceNumber,
      legalEntityId: snapshot.legalEntityId,
      partyAccountId: snapshot.partyAccountId,
      periodId: snapshot.periodId,
      documentDate: snapshot.documentDate,
      accountingDate: snapshot.accountingDate,
      dueOn: snapshot.dueOn,
      currency: snapshot.currency,
      fxMode: "PRESERVE",
      fxRate: snapshot.fx.rate,
      fxSource: snapshot.fx.source,
      fxEffectiveAt: snapshot.fx.effectiveAt,
      taxAccountCombinationId: snapshot.taxAccountCombinationId ?? "",
      fxRoundingAccountCombinationId: snapshot.fxRoundingAccountCombinationId ?? "",
      description: snapshot.description,
      lines: businessDocumentLineDraftsFromSnapshot(snapshot),
      sourceTaxRoundingInvoice: snapshot.sourceTaxRoundingInvoice,
    };
  }

  const preferredEntity = workspace.entities.find((candidate) => candidate.id === workspace.preferredEntityId);
  const entity = (preferredEntity?.periods.length && preferredEntity.partyAccounts.length && preferredEntity.lineAccounts.length
    ? preferredEntity
    : undefined) ?? workspace.entities.find((candidate) =>
    candidate.periods.length > 0 && candidate.partyAccounts.length > 0 && candidate.lineAccounts.length > 0)
    ?? workspace.entities[0];
  const party = entity?.partyAccounts[0];
  const documentDate = entity?.periods.some((period) =>
    period.startsOn <= workspace.currentDate && period.endsOn >= workspace.currentDate)
    ? workspace.currentDate
    : entity?.periods[0]?.startsOn ?? workspace.currentDate;
  const currency = party?.transactionCurrency ?? entity?.functionalCurrency ?? "USD";
  const fxEvidence = suggestedEvidence(
    workspace,
    currency,
    entity?.functionalCurrency,
    documentDate,
  );
  const taxCode = workspace.ownerModule === "receivables"
    ? "2200"
    : entity?.countryCode === "CA" ? "1500" : "6100";
  return {
    kind: workspace.businessKind,
    originalInvoiceSourceDocumentId: "",
    editingVersion: null,
    sourceNumber: "",
    legalEntityId: entity?.id ?? "",
    partyAccountId: party?.id ?? "",
    periodId: matchingPeriod(entity, documentDate),
    documentDate,
    accountingDate: documentDate,
    dueOn: addDays(documentDate, 30),
    currency,
    fxMode: "AUTO",
    fxRate: fxEvidence.rate,
    fxSource: fxEvidence.source,
    fxEffectiveAt: fxEvidence.effectiveAt,
    taxAccountCombinationId: preferredAccount(entity?.taxAccounts ?? [], taxCode),
    fxRoundingAccountCombinationId: preferredAccount(entity?.roundingAccounts ?? [], "7190"),
    description: "",
    lines: [{
      key: randomKey("line"),
      description: "",
      accountCombinationId: preferredAccount(
        entity?.lineAccounts ?? [],
        workspace.ownerModule === "receivables" ? "4100" : "6100",
      ),
      netAmount: "",
      lineType: "STANDARD",
      category: "STANDARD",
      recoverablePercent: workspace.ownerModule === "payables" ? "100" : "",
      evidenceReference: "",
      sourceTaxOverrideEnabled: false,
      sourceTaxRoundingEnabled: false,
      sourceTaxRoundingReviewed: false,
      sourceTaxRatePercent: "",
      sourceTaxAmount: "",
      sourceTaxJurisdiction: `${entity?.tax.destinationCountry ?? ""}-${entity?.tax.destinationRegion ?? ""}`,
      sourceTaxComponentKey: "HST_SOURCE",
      sourceTaxEffectiveFrom: documentDate,
      sourceTaxEffectiveTo: "",
      sourceTaxReason: "",
      sourceTaxEvidenceReference: "",
      sourceTaxReviewedTreatment: "",
      sourceTaxAdjustmentReason: "",
      sourceTaxAdjustmentEvidenceReference: "",
    }],
  };
}

function paymentItems(workspace: SubledgerWorkspaceDto) {
  return workspace.openItems.filter((item) => item.sourceType !== "payables.supplier-credit-note");
}

function defaultSettlementDraft(
  workspace: SubledgerWorkspaceDto,
  requestedPartyAccountId?: string,
  requestedCurrency?: string,
): SettlementDraft {
  const requestedEntity = requestedPartyAccountId
    ? workspace.entities.find((entity) => entity.partyAccounts.some((party) => party.id === requestedPartyAccountId))
    : undefined;
  const entity = requestedEntity
    ?? workspace.entities.find((candidate) => candidate.id === workspace.preferredEntityId)
    ?? workspace.entities.find((candidate) => candidate.partyAccounts.some((party) =>
      paymentItems(workspace).some((item) => item.partyAccountId === party.id)))
    ?? workspace.entities[0];
  const party = entity?.partyAccounts.find((candidate) => candidate.id === requestedPartyAccountId)
    ?? entity?.partyAccounts.find((candidate) =>
      paymentItems(workspace).some((item) => item.partyAccountId === candidate.id))
    ?? entity?.partyAccounts[0];
  const item = paymentItems(workspace).find((candidate) => candidate.partyAccountId === party?.id);
  const date = entity?.periods.some((period) =>
    period.startsOn <= workspace.currentDate && period.endsOn >= workspace.currentDate)
    ? workspace.currentDate
    : entity?.periods[0]?.startsOn ?? workspace.currentDate;
  const currency = party?.transactionCurrency
    ?? requestedCurrency
    ?? item?.currency
    ?? entity?.functionalCurrency
    ?? "USD";
  const fxEvidence = suggestedEvidence(
    workspace,
    currency,
    entity?.functionalCurrency,
    date,
  );
  return {
    sourceNumber: "",
    legalEntityId: entity?.id ?? "",
    partyAccountId: party?.id ?? "",
    periodId: matchingPeriod(entity, date),
    accountingDate: date,
    settlementDate: date,
    currency,
    fxMode: "AUTO",
    fxRate: fxEvidence.rate,
    fxSource: fxEvidence.source,
    fxEffectiveAt: fxEvidence.effectiveAt,
    bankAccountCombinationId: preferredAccount(entity?.bankAccounts ?? [], "1000"),
    settlementMethod: "BANK",
    realizedFxGainAccountCombinationId: preferredAccount(entity?.fxGainAccounts ?? [], "4900"),
    realizedFxLossAccountCombinationId: preferredAccount(entity?.fxLossAccounts ?? [], "7100"),
    fxRoundingAccountCombinationId: preferredAccount(entity?.roundingAccounts ?? [], "7190"),
    description: "",
    allocations: {},
  };
}

function apiBase(workspace: SubledgerWorkspaceDto): Readonly<{
  business: string;
  settlement: string;
}> {
  return workspace.ownerModule === "receivables"
    ? { business: "/api/receivables/invoices", settlement: "/api/receivables/receipts" }
    : { business: "/api/payables/bills", settlement: "/api/payables/payments" };
}

async function mutate<T = void>(url: string, method: "POST" | "PATCH", body: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({})) as ApiError;
  if (!response.ok) throw new SubledgerMutationError(result);
  return result as T;
}

const emptyInvoiceRounding = { evidenceAssetId: "", netAmount: "", taxAmount: "", grossAmount: "" };

function focusPanel(id = "subledger-composer"): void {
  requestAnimationFrame(() => {
    const panel = document.getElementById(id);
    panel?.focus({ preventScroll: true });
    panel?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  });
}

function journalLinkLabel(prefix: "View entry" | "View journal entry", journalNumber: number | null): string {
  return journalNumber === null ? prefix : `${prefix} #${journalNumber}`;
}

function accountLabel(
  entity: SubledgerEntityOptionDto | undefined,
  combinationId: string | null,
): string {
  if (!combinationId) return "None";
  const account = [
    ...(entity?.lineAccounts ?? []),
    ...(entity?.taxAccounts ?? []),
    ...(entity?.bankAccounts ?? []),
    ...(entity?.liabilitySettlementAccounts ?? []),
    ...(entity?.fxGainAccounts ?? []),
    ...(entity?.fxLossAccounts ?? []),
    ...(entity?.roundingAccounts ?? []),
  ].find((candidate) => candidate.combinationId === combinationId);
  if (account) return `${account.code} · ${account.displayName}`;
  const partyControl = entity?.partyAccounts.find((party) => party.controlAccountCombinationId === combinationId);
  return partyControl ? `Control account for ${partyControl.accountNumber}` : `Combination ${combinationId}`;
}

export function DocumentDetails({
  workspace,
  document,
  onClose,
  onEdit,
}: Readonly<{
  workspace: SubledgerWorkspaceDto;
  document: SubledgerWorkspaceDocumentDto;
  onClose: () => void;
  onEdit: () => void;
}>) {
  const snapshot = document.snapshot;
  const entity = currentEntity(workspace, snapshot.legalEntityId);
  const businessSnapshot = snapshot.kind === "SALES_INVOICE" || snapshot.kind === "SUPPLIER_BILL" || snapshot.kind === "SUPPLIER_CREDIT_NOTE"
    ? snapshot
    : null;
  const settlementSnapshot: SettlementDocumentSnapshot | null = businessSnapshot
    ? null
    : snapshot as SettlementDocumentSnapshot;
  const documentLabel = businessSnapshot
    ? snapshot.kind === "SUPPLIER_CREDIT_NOTE" ? "Credit note" : workspace.ownerModule === "receivables" ? "Invoice" : "Bill"
    : workspace.ownerModule === "receivables" ? "Receipt" : "Settlement";

  return (
    <section className={`panel form-panel ${styles.detailPanel}`} id="subledger-detail" aria-labelledby="subledger-detail-title" tabIndex={-1}>
      <div className="panel-heading">
        <div>
          <p className="eyebrow">Read-only source detail · immutable version {document.version}</p>
          <h2 id="subledger-detail-title">{documentLabel} {document.sourceNumber}</h2>
        </div>
        <StatusPill status={document.status} />
      </div>
      <div className={styles.detailGrid}>
        <div><span>Party</span><strong>{document.partyName}</strong></div>
        <div><span>Legal entity</span><strong>{document.entityCode} · {entity?.displayName ?? "Unknown"}</strong></div>
        <div><span>Currency</span><strong>{snapshot.currency}</strong></div>
        <div><span>Functional currency</span><strong>{snapshot.functionalCurrency}</strong></div>
        <div><span>Accounting date</span><strong>{snapshot.accountingDate}</strong></div>
        <div><span>Journal entry</span><strong>{document.journalId ? <Link href={`/app/journals/${document.journalId}`}>{journalLinkLabel("View journal entry", document.journalNumber)}</Link> : "Not posted"}</strong></div>
      </div>
      <p className={styles.detailNarrative}>{snapshot.description}</p>
      <p><Link href={`/app/reports/booking-batches?sourceDocumentId=${document.id}`}>Booking review and posting reports</Link></p>
      {businessSnapshot && (
        <section aria-label="Source document attachments">
          <h3>Source documents</h3>
          <SourceAttachments attachments={document.attachments} />
        </section>
      )}

      {settlementSnapshot && <section aria-label="Allocated invoice attachments"><h3>Applied invoice files</h3>
        {settlementSnapshot.allocations.map((allocation) => {
          const source = document.allocationSources?.find((candidate) => candidate.openItemId === allocation.openItemId);
          return <section key={allocation.openItemId}><h4>{source ? `${workspace.businessKind === "SUPPLIER_BILL" ? "Bill" : "Invoice"} ${source.sourceNumber}` : "Allocated invoice unavailable"}</h4>
            <p>Files belong to the allocated invoice{source ? `, source version ${source.sourceVersion}` : ""}.</p>
            <SourceAttachments attachments={source?.attachments} /></section>;
        })}
      </section>}
      {businessSnapshot ? (
        <>
          <div className={styles.detailGrid}>
            <div><span>Document date</span><strong>{businessSnapshot.documentDate}</strong></div>
            <div><span>Due date</span><strong>{businessSnapshot.dueOn}</strong></div>
            <div><span>Subtotal</span><strong>{displayExactMoney(businessSnapshot.currency, businessSnapshot.subtotal)}</strong></div>
            <div><span>Tax</span><strong>{displayExactMoney(businessSnapshot.currency, businessSnapshot.taxTotal)}</strong></div>
            <div><span>Total</span><strong>{displayExactMoney(businessSnapshot.currency, businessSnapshot.grossTotal)}</strong></div>
            <div><span>Open amount</span><strong>{document.openAmount === null ? "Not issued" : displayExactMoney(businessSnapshot.currency, document.openAmount)}</strong></div>
          </div>
          <div className="table-scroll" tabIndex={0}>
            <table className={styles.detailTable}>
              <caption className="sr-only">{documentLabel} accounting and tax lines</caption>
              <thead><tr><th scope="col">Line</th><th scope="col">Type</th><th scope="col">Description</th><th scope="col">Account</th><th scope="col">Tax treatment</th><th scope="col">Net</th><th scope="col">Tax</th></tr></thead>
              <tbody>{businessSnapshot.lines.map((line) => (
                <tr key={line.lineNumber}>
                  <td>{line.lineNumber}</td>
                  <td>{line.lineType === "ADJUSTMENT" ? "Adjustment / credit" : "Standard"}</td>
                  <td>{line.description}</td>
                  <td>{accountLabel(entity, line.accountCombinationId)}</td>
                  <td>
                    {line.tax.category.replaceAll("_", " ")}
                    <small className="block-note">
                      {line.taxDecision.sourceOverride
                        ? `Automatic ${line.taxDecision.sourceOverride.automatedRatePercent ?? "unresolved"}% / ${displayExactMoney(businessSnapshot.currency, line.taxDecision.sourceOverride.automatedAmount ?? "0")} · Source override ${line.taxDecision.sourceOverride.ratePercent}% / ${displayExactMoney(businessSnapshot.currency, line.taxDecision.sourceOverride.sourceAmount)} · ${line.taxDecision.sourceOverride.state.replaceAll("_", " ").toLowerCase()}`
                        : `Automatic · ${line.taxDecision.packKey}`}
                    </small>
                    {line.taxDecision.sourceOverride && <small className="block-note">Evidence: {line.taxDecision.sourceOverride.evidenceReference} · Reason: {line.taxDecision.sourceOverride.reason} · Treatment: {line.taxDecision.sourceOverride.reviewedTreatment?.replaceAll("_", " ") ?? "review required"}</small>}
                  </td>
                  <td className={styles.amountCell}>{displayExactMoney(businessSnapshot.currency, line.netAmount)}</td>
                  <td className={styles.amountCell}>{displayExactMoney(businessSnapshot.currency, line.taxDecision.totalTax)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <details className="mapping-details">
            <summary>Accounting and FX evidence</summary>
            <div className={styles.detailGrid}>
              <div><span>Control account</span><strong>{accountLabel(entity, businessSnapshot.controlAccountCombinationId)}</strong></div>
              <div><span>Tax account</span><strong>{accountLabel(entity, businessSnapshot.taxAccountCombinationId)}</strong></div>
              <div><span>FX rate</span><strong>{businessSnapshot.fx.rate} {businessSnapshot.functionalCurrency}/{businessSnapshot.currency}</strong></div>
              <div><span>FX source</span><strong>{businessSnapshot.fx.source}</strong></div>
              <div><span>FX effective time</span><strong>{businessSnapshot.fx.effectiveAt}</strong></div>
              {businessSnapshot.fx.provenance?.providerCalculation && (
                <>
                  <div><span>FinLynQ calculation over provider source legs</span><strong>{businessSnapshot.fx.provenance.providerCalculation.replaceAll("_", " ")}</strong></div>
                  <div><span>FX formula</span><strong><code>{businessSnapshot.fx.provenance.providerFormula}</code></strong></div>
                  <div><span>FX source legs</span><strong>{businessSnapshot.fx.provenance.providerLegs?.map((leg) => (
                    `${leg.seriesKey}: ${leg.rate} ${leg.rateConvention.replaceAll("_", " ")} on ${leg.observedDate}`
                  )).join(" · ")}</strong></div>
                  <div><span>Provider response SHA-256</span><strong><code>{businessSnapshot.fx.provenance.providerResponseSha256}</code></strong></div>
                </>
              )}
              <div><span>Functional total</span><strong>{displayExactMoney(businessSnapshot.functionalCurrency, businessSnapshot.grossFunctional)}</strong></div>
            </div>
          </details>
        </>
      ) : settlementSnapshot ? (
        <>
          <div className={styles.detailGrid}>
            <div><span>Settlement date</span><strong>{settlementSnapshot.settlementDate}</strong></div>
            <div><span>Amount</span><strong>{displayExactMoney(settlementSnapshot.currency, settlementSnapshot.amount)}</strong></div>
            <div><span>Functional amount</span><strong>{displayExactMoney(settlementSnapshot.functionalCurrency, settlementSnapshot.settlementFunctionalAmount)}</strong></div>
            <div><span>Settlement funding account</span><strong>{settlementSnapshot.kind === "SUPPLIER_CREDIT_APPLICATION" ? "Supplier credit" : accountLabel(entity, resolveSettlementFunding(settlementSnapshot).accountCombinationId)}</strong></div>
            <div><span>Settlement method</span><strong>{settlementSnapshot.kind === "SUPPLIER_CREDIT_APPLICATION" ? "Credit applied to bill" : SETTLEMENT_METHOD_LABELS[resolveSettlementFunding(settlementSnapshot).method]}</strong></div>
            <div><span>FX rate</span><strong>{settlementSnapshot.fx.rate} {settlementSnapshot.functionalCurrency}/{settlementSnapshot.currency}</strong></div>
            <div><span>FX source</span><strong>{settlementSnapshot.fx.source}</strong></div>
            <div><span>FX effective time</span><strong>{settlementSnapshot.fx.effectiveAt}</strong></div>
            {settlementSnapshot.fx.provenance?.providerCalculation && (
              <>
                <div><span>FinLynQ calculation over provider source legs</span><strong>{settlementSnapshot.fx.provenance.providerCalculation.replaceAll("_", " ")}</strong></div>
                <div><span>FX formula</span><strong><code>{settlementSnapshot.fx.provenance.providerFormula}</code></strong></div>
                <div><span>FX source legs</span><strong>{settlementSnapshot.fx.provenance.providerLegs?.map((leg) => (
                  `${leg.seriesKey}: ${leg.rate} ${leg.rateConvention.replaceAll("_", " ")} on ${leg.observedDate}`
                )).join(" · ")}</strong></div>
                <div><span>Provider response SHA-256</span><strong><code>{settlementSnapshot.fx.provenance.providerResponseSha256}</code></strong></div>
              </>
            )}
          </div>
          <div className="table-scroll" tabIndex={0}>
            <table className={styles.detailTable}>
              <caption className="sr-only">Open-item allocations</caption>
              <thead><tr><th scope="col">Allocated source</th><th scope="col">Transaction amount</th><th scope="col">Functional amount</th><th scope="col">Realized FX</th></tr></thead>
              <tbody>{settlementSnapshot.allocations.map((allocation) => {
                const item = document.allocationSources?.find((candidate) => candidate.openItemId === allocation.openItemId) ?? paymentItems(workspace).find((candidate) => candidate.id === allocation.openItemId);
                const sourceDocument = workspace.documents.find((candidate) => candidate.openItemId === allocation.openItemId);
                return <tr key={allocation.openItemId}><td>{item?.sourceNumber ?? sourceDocument?.sourceNumber ?? allocation.openItemId}</td><td className={styles.amountCell}>{displayExactMoney(settlementSnapshot.currency, allocation.transactionAmount)}</td><td className={styles.amountCell}>{displayExactMoney(settlementSnapshot.functionalCurrency, allocation.settlementFunctionalAmount)}</td><td className={styles.amountCell}>{displayExactMoney(settlementSnapshot.functionalCurrency, allocation.realizedFxFunctional)}</td></tr>;
              })}</tbody>
            </table>
          </div>
        </>
      ) : null}

      {document.status !== "DRAFT" && <p className="currency-warning"><span aria-hidden="true">i</span><span>Posted and voided source documents are immutable. Correct posted records through the source module with a void and reversing entry; the general ledger remains read-only.</span></p>}
      <div className={`form-actions ${styles.detailActions}`}>
        {businessSnapshot && document.status === "DRAFT" && workspace.canManage && <button className="primary-button" type="button" onClick={onEdit}>Edit draft</button>}
        {document.journalId && <Link className="secondary-button" href={`/app/journals/${document.journalId}`}>View debit and credit lines</Link>}
        <button className="secondary-button" type="button" onClick={onClose}>Close details</button>
      </div>
    </section>
  );
}

function AccountSelect({
  label,
  value,
  accounts,
  onChange,
  required = true,
}: Readonly<{
  label: string;
  value: string;
  accounts: readonly SubledgerAccountOptionDto[];
  onChange: (value: string) => void;
  required?: boolean;
}>) {
  return (
    <label className="full-field">
      <span>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)} required={required}>
        {!required && <option value="">None</option>}
        {accounts.map((account) => (
          <option key={account.combinationId} value={account.combinationId}>
            {account.code} · {account.displayName}
          </option>
        ))}
      </select>
    </label>
  );
}

function FxRateSuggestionSelect({
  rates,
  transactionCurrency,
  functionalCurrency,
  asOfDate,
  current,
  onSelect,
}: Readonly<{
  rates: readonly OrganizationFxRate[];
  transactionCurrency: string;
  functionalCurrency: string;
  asOfDate: string;
  current: Readonly<{ rate: string; source: string; effectiveAt: string }>;
  onSelect: (rate: OrganizationFxRate) => void;
}>) {
  if (transactionCurrency === functionalCurrency) return null;
  const suggestions = applicableOrganizationFxRates(
    rates,
    transactionCurrency,
    functionalCurrency,
    utcFxDateCutoff(asOfDate),
  );
  const selected = suggestions.find((suggestion) => (
    suggestion.rate === current.rate &&
    suggestion.source === current.source &&
    suggestion.effectiveAt === current.effectiveAt
  ));
  return (
    <label className="full-field">
      <span>Saved FX-rate suggestion</span>
      <select
        value={selected?.id ?? ""}
        onChange={(event) => {
          const suggestion = suggestions.find((candidate) => candidate.id === event.target.value);
          if (suggestion) onSelect(suggestion);
        }}
      >
        <option value="">Keep the evidence entered below</option>
        {suggestions.map((suggestion, index) => (
          <option key={suggestion.id} value={suggestion.id}>
            {index === 0 ? "Latest · " : ""}{suggestion.rate} {functionalCurrency}/{transactionCurrency} · {suggestion.source} · effective {suggestion.effectiveAt}
          </option>
        ))}
      </select>
      <small>
        {suggestions.length
          ? "Selecting a saved rate copies its value, source, and effective time into the immutable document evidence. Manual edits are preserved until you explicitly choose another suggestion or change the entity/currency."
          : `No saved ${transactionCurrency}/${functionalCurrency} rate is effective by ${asOfDate}. Automatic mode may use the configured provider; explicit mode requires identified evidence.`}
      </small>
    </label>
  );
}

export function ArApWorkspace({
  workspace,
  initialTaxReview,
}: Readonly<{
  workspace: SubledgerWorkspaceDto;
  initialTaxReview?: Readonly<{ document: SubledgerWorkspaceDocumentDto; lineNumber: number }>;
}>) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const panelOpener = useRef<HTMLElement | null>(null);
  function rememberOpener() { if (window.document.activeElement instanceof HTMLElement) panelOpener.current = window.document.activeElement; }
  function closePanel() {
    setComposer(null); setDetailDocument(null); setVoidDraft(null);
    requestAnimationFrame(() => { if (panelOpener.current?.isConnected) panelOpener.current.focus(); });
  }
  const [busy, setBusy] = useState(false);
  const [composer, setComposer] = useState<"DOCUMENT" | "SETTLEMENT" | null>(initialTaxReview ? "DOCUMENT" : null);
  const [documentDraft, setDocumentDraft] = useState<BusinessDraft>(() => defaultDocumentDraft(workspace, initialTaxReview?.document));
  const [draftSaveError, setDraftSaveError] = useState<Readonly<{ message: string; lineNumber?: number; accessDenied: boolean }> | null>(null);
  const draftRequest = useRef<{ fingerprint: string; key: string } | null>(null);
  const [settlementDraft, setSettlementDraft] = useState<SettlementDraft>(() => defaultSettlementDraft(workspace));
  const [voidDraft, setVoidDraft] = useState<VoidDraft | null>(null);
  const [detailDocument, setDetailDocument] = useState<SubledgerWorkspaceDocumentDto | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registerFilter, setRegisterFilter] = useState<SubledgerRegisterFilter>(() => workspace.registerFilter ?? ({
    search: "", entityCode: "", status: "", currency: "", dateFrom: "", dateTo: "", due: "ALL",
  }));
  const base = apiBase(workspace);
  const initialTaxReviewLine = initialTaxReview?.lineNumber;
  const canReviewSourceTax = workspace.sourceTaxReview?.canReview ?? false;
  useEffect(() => {
    if (initialTaxReviewLine) focusPanel(`source-tax-review-${initialTaxReviewLine}`);
  }, [initialTaxReviewLine]);

  const documentEntity = currentEntity(workspace, documentDraft.legalEntityId);
  const editingDocument = workspace.documents.find((document) => document.sourceNumber === documentDraft.sourceNumber
    && document.status === "DRAFT" && document.version === documentDraft.editingVersion
    && document.snapshot.kind === documentDraft.kind);
  const canUseInvoiceRounding = documentDraft.kind === "SUPPLIER_BILL" && documentDraft.currency === "CAD"
    && documentEntity?.tax.destinationCountry === "CA";
  const invoiceRounding = canUseInvoiceRounding && documentDraft.lines.some((line) => line.sourceTaxRoundingEnabled)
    ? documentDraft.sourceTaxRoundingInvoice : undefined;
  const documentParty = currentParty(documentEntity, documentDraft.partyAccountId);
  const postingFields = documentEntity && <>
    <div className="form-grid form-grid-three">
      <AccountSelect label={workspace.ownerModule === "receivables" ? "Tax payable account" : "Recoverable, expense, or use-tax payable account"} value={documentDraft.taxAccountCombinationId} accounts={documentEntity.taxAccounts} onChange={(value) => setDocumentDraft((draft) => ({ ...draft, taxAccountCombinationId: value }))} />
      <AccountSelect label="FX rounding account" value={documentDraft.fxRoundingAccountCombinationId} accounts={documentEntity.roundingAccounts} onChange={(value) => setDocumentDraft((draft) => ({ ...draft, fxRoundingAccountCombinationId: value }))} required={false} />
      <dl className="field"><dt>Tax jurisdiction</dt><dd>{documentEntity.tax.destinationCountry}-{documentEntity.tax.destinationRegion} · {documentEntity.tax.packKey}</dd></dl>
    </div>
    {documentEntity.tax.packKey === "generic.unsupported" && <p className="form-footnote">Standard transactions require tax review until a jurisdiction pack is installed.</p>}
  </>;
  const preserveFxEligible = businessDraftCanPreserveFx(workspace, documentDraft);
  const settlementEntity = currentEntity(workspace, settlementDraft.legalEntityId);
  const settlementParty = currentParty(settlementEntity, settlementDraft.partyAccountId);
  const settlementItems = paymentItems(workspace).filter((item) =>
    item.sourceType !== "payables.supplier-credit-note" && item.partyAccountId === settlementDraft.partyAccountId && item.currency === settlementDraft.currency);
  const settlementTotal = useMemo(
    () => exactAllocationTotal(settlementDraft.allocations, settlementDraft.currency),
    [settlementDraft.allocations, settlementDraft.currency],
  );
  const businessLabel = workspace.ownerModule === "receivables" ? "invoice" : "bill";
  const draftLabel = documentDraft.kind === "SUPPLIER_CREDIT_NOTE" ? "credit note" : businessLabel;
  const settlementLabel = workspace.ownerModule === "receivables" ? "receipt" : "settlement";
  const counterpartyLabel = workspace.ownerModule === "receivables" ? "customer" : "supplier";
  const hasRegisterCriteria = Boolean(
    workspace.registerFilter && (
      workspace.registerFilter.search || workspace.registerFilter.entityCode ||
      workspace.registerFilter.status || workspace.registerFilter.currency ||
      workspace.registerFilter.dateFrom || workspace.registerFilter.dateTo ||
      workspace.registerFilter.due !== "ALL" || (workspace.registerFilter.paymentStatus ?? "ALL") !== "ALL"
    ),
  ) || (workspace.pagination?.page ?? 1) > 1;

  function updateRegisterFilter(patch: Partial<SubledgerRegisterFilter>): void {
    setRegisterFilter((current) => ({ ...current, ...patch }));
  }

  function registerHref(filter: SubledgerRegisterFilter): string {
    const parameters = new URLSearchParams();
    if (filter.search.trim()) parameters.set("q", filter.search.trim());
    parameters.set("entity", filter.entityCode);
    if (filter.status) parameters.set("status", filter.status);
    if (filter.paymentStatus && filter.paymentStatus !== "ALL") parameters.set("paymentStatus", filter.paymentStatus);
    if (filter.currency) parameters.set("currency", filter.currency);
    if (filter.dateFrom) parameters.set("dateFrom", filter.dateFrom);
    if (filter.dateTo) parameters.set("dateTo", filter.dateTo);
    if (filter.due !== "ALL") parameters.set("due", filter.due);
    const path = workspace.ownerModule === "receivables"
      ? "/app/receivables/invoices"
      : "/app/payables/bills";
    return `${path}?${parameters.toString()}`;
  }

  function applyRegisterFilters(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    startTransition(() => router.push(registerHref(registerFilter)));
  }

  function resetRegisterFilter(): void {
    const cleared: SubledgerRegisterFilter = {
      search: "",
      entityCode: "",
      status: "",
      currency: "",
      dateFrom: "",
      dateTo: "",
      due: "ALL",
      paymentStatus: "ALL",
    };
    setRegisterFilter(cleared);
    startTransition(() => router.push(registerHref(cleared)));
  }

  function finish(messageText: string): void {
    setError(null);
    setMessage(messageText);
    setComposer(null);
    setVoidDraft(null);
    setDetailDocument(null);
    startTransition(() => router.refresh());
  }

  function openDocument(document?: SubledgerWorkspaceDocumentDto, credit = false): void {
    rememberOpener();
    draftRequest.current = null;
    setDraftSaveError(null);
    setDocumentDraft({ ...defaultDocumentDraft(workspace, document), ...(credit ? { kind: "SUPPLIER_CREDIT_NOTE" as const } : {}) });
    setComposer("DOCUMENT");
    setVoidDraft(null);
    setDetailDocument(null);
    setError(null);
    setMessage(null);
    focusPanel();
  }

  function openSettlement(partyAccountId?: string, currency?: string): void {
    rememberOpener();
    setSettlementDraft(defaultSettlementDraft(workspace, partyAccountId, currency));
    setComposer("SETTLEMENT");
    setVoidDraft(null);
    setDetailDocument(null);
    setError(null);
    setMessage(null);
    focusPanel();
  }

  function viewDocument(document: SubledgerWorkspaceDocumentDto): void {
    rememberOpener();
    setDetailDocument(document);
    setComposer(null);
    setVoidDraft(null);
    setError(null);
    setMessage(null);
    focusPanel("subledger-detail");
  }

  function chooseDocumentEntity(legalEntityId: string): void {
    const entity = currentEntity(workspace, legalEntityId);
    const party = entity?.partyAccounts[0];
    const date = entity?.periods.some((period) =>
      period.startsOn <= workspace.currentDate && period.endsOn >= workspace.currentDate)
      ? workspace.currentDate
      : entity?.periods[0]?.startsOn ?? workspace.currentDate;
    const currency = party?.transactionCurrency ?? entity?.functionalCurrency ?? "USD";
    const fxEvidence = suggestedEvidence(
      workspace,
      currency,
      entity?.functionalCurrency,
      date,
    );
    const taxCode = workspace.ownerModule === "receivables"
      ? "2200"
      : entity?.countryCode === "CA" ? "1500" : "6100";
    setDocumentDraft((draft) => ({
      ...draft,
      legalEntityId,
      partyAccountId: party?.id ?? "",
      periodId: matchingPeriod(entity, date),
      documentDate: date,
      accountingDate: date,
      dueOn: addDays(date, 30),
      currency,
      fxMode: "AUTO",
      fxRate: fxEvidence.rate,
      fxSource: fxEvidence.source,
      fxEffectiveAt: fxEvidence.effectiveAt,
      taxAccountCombinationId: preferredAccount(entity?.taxAccounts ?? [], taxCode),
      fxRoundingAccountCombinationId: preferredAccount(entity?.roundingAccounts ?? [], "7190"),
      lines: draft.lines.map((line) => ({
        ...line,
        sourceTaxRoundingReviewed: false,
        accountCombinationId: preferredAccount(
          entity?.lineAccounts ?? [],
          workspace.ownerModule === "receivables" ? "4100" : "6100",
        ),
      })),
    }));
  }

  function chooseDocumentParty(partyAccountId: string): void {
    const party = currentParty(documentEntity, partyAccountId);
    setDocumentDraft((draft) => {
      const currency = party?.transactionCurrency ?? draft.currency;
      if (currency === draft.currency) return { ...draft, partyAccountId, lines: draft.lines.map((line) => ({ ...line, sourceTaxRoundingReviewed: false })) };
      const fxEvidence = suggestedEvidence(
        workspace,
        currency,
        documentEntity?.functionalCurrency,
        draft.accountingDate,
      );
      return {
        ...draft,
        partyAccountId,
        currency,
        lines: draft.lines.map((line) => ({ ...line, sourceTaxRoundingReviewed: false })),
        fxMode: "AUTO",
        fxRate: fxEvidence.rate,
        fxSource: fxEvidence.source,
        fxEffectiveAt: fxEvidence.effectiveAt,
      };
    });
  }

  function chooseDocumentCurrency(currency: string): void {
    setDocumentDraft((draft) => {
      if (currency === draft.currency) return draft;
      const fxEvidence = suggestedEvidence(
        workspace,
        currency,
        documentEntity?.functionalCurrency,
        draft.accountingDate,
      );
      return {
        ...draft,
        currency,
        lines: draft.lines.map((line) => ({ ...line, sourceTaxRoundingReviewed: false })),
        fxMode: "AUTO",
        fxRate: fxEvidence.rate,
        fxSource: fxEvidence.source,
        fxEffectiveAt: fxEvidence.effectiveAt,
      };
    });
  }

  function chooseDocumentAccountingDate(accountingDate: string): void {
    setDocumentDraft((draft) => {
      if (draft.fxMode === "EXPLICIT") return { ...draft, accountingDate, lines: draft.lines.map((line) => ({ ...line, sourceTaxRoundingReviewed: false })) };
      const fxEvidence = suggestedEvidence(
        workspace,
        draft.currency,
        documentEntity?.functionalCurrency,
        accountingDate,
      );
      return {
        ...draft,
        accountingDate,
        lines: draft.lines.map((line) => ({ ...line, sourceTaxRoundingReviewed: false })),
        fxMode: "AUTO",
        fxRate: fxEvidence.rate,
        fxSource: fxEvidence.source,
        fxEffectiveAt: fxEvidence.effectiveAt,
      };
    });
  }

  function updateLine(key: string, patch: Partial<DocumentLineDraft>): void {
    setDocumentDraft((draft) => ({
      ...draft,
      lines: draft.lines.map((line) => line.key === key ? { ...line, sourceTaxRoundingReviewed: false, ...patch } : line),
    }));
  }

  async function saveDocument(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!documentEntity || !documentParty) return setError(`Select an active ${counterpartyLabel} account`);
    setError(null);
    setDraftSaveError(null);
    setMessage(null);
    setBusy(true);
    const tax = documentEntity.tax;
    const payload = {
      kind: documentDraft.kind,
      ...(documentDraft.originalInvoiceSourceDocumentId ? { originalInvoiceSourceDocumentId: documentDraft.originalInvoiceSourceDocumentId } : {}),
      sourceNumber: documentDraft.sourceNumber,
      ledgerId: documentEntity.ledgerId,
      legalEntityId: documentEntity.id,
      partyAccountId: documentParty.id,
      controlAccountCombinationId: documentParty.controlAccountCombinationId,
      ...(documentDraft.taxAccountCombinationId
        ? { taxAccountCombinationId: documentDraft.taxAccountCombinationId }
        : {}),
      ...(documentDraft.fxRoundingAccountCombinationId
        ? { fxRoundingAccountCombinationId: documentDraft.fxRoundingAccountCombinationId }
        : {}),
      documentDate: documentDraft.documentDate,
      accountingDate: documentDraft.accountingDate,
      periodId: documentDraft.periodId,
      dueOn: documentDraft.dueOn,
      currency: documentDraft.currency,
      ...businessDraftFxMutationFields(documentDraft),
      description: documentDraft.description,
      lines: documentDraft.lines.map((line) => ({
        description: line.description,
        accountCombinationId: line.accountCombinationId,
        netAmount: line.netAmount,
        lineType: line.lineType,
        tax: {
          packKey: tax.packKey,
          category: line.category,
          destinationCountry: tax.destinationCountry,
          destinationRegion: tax.destinationRegion,
          ...(tax.destinationCity ? { destinationCity: tax.destinationCity } : {}),
          ...(tax.locationCode ? { locationCode: tax.locationCode } : {}),
          ...(tax.registrationReference ? { registrationId: tax.registrationReference } : {}),
          ...businessDocumentLineTaxMutationFields(line, workspace.ownerModule, Boolean(invoiceRounding)),
        },
      })),
    };
    try {
      let invoiceEvidenceAssetId = invoiceRounding?.evidenceAssetId;
      const invoiceFile = documentDraft.sourceTaxRoundingFile;
      if (invoiceRounding && invoiceFile) {
        if (!invoiceFile.size || invoiceFile.size > MAX_EVIDENCE_BYTES) throw new Error("Choose a non-empty invoice file up to 2 MiB.");
        const extension = invoiceFile.name.toLowerCase().split(".").pop() ?? "";
        const fallbackTypes: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
        const { asset } = await mutate<{ asset: { assetId: string } }>("/api/document-evidence", "POST", {
          module: "payables", mimeType: invoiceFile.type || fallbackTypes[extension], ...await browserFilePayload(invoiceFile),
        });
        invoiceEvidenceAssetId = asset.assetId;
      }
      if (invoiceRounding && !invoiceEvidenceAssetId) throw new Error("Attach the original invoice before saving invoice rounding.");
      const command = {
        ...payload,
        ...(invoiceRounding ? { sourceTaxRoundingInvoice: { ...invoiceRounding, evidenceAssetId: invoiceEvidenceAssetId } } : {}),
      };
      const fingerprint = JSON.stringify(command);
      if (draftRequest.current?.fingerprint !== fingerprint) {
        draftRequest.current = { fingerprint, key: globalThis.crypto.randomUUID() };
      }
      await mutate(documentDraft.kind === "SUPPLIER_CREDIT_NOTE" ? "/api/payables/credits" : base.business,
        documentDraft.editingVersion ? "PATCH" : "POST", { ...command, idempotencyKey: draftRequest.current.key });
      finish(`${draftLabel[0]?.toUpperCase()}${draftLabel.slice(1)} draft ${documentDraft.editingVersion ? "updated" : "created"}.`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : `Unable to save the ${draftLabel}`;
      setError(message);
      setDraftSaveError({ message, lineNumber: cause instanceof SubledgerMutationError ? cause.details.lineNumber : undefined,
        accessDenied: cause instanceof SubledgerMutationError && cause.details.code === "SOURCE_TAX_AUTHORIZATION_REQUIRED" });
    } finally {
      setBusy(false);
    }
  }

  async function issueDocument(document: SubledgerWorkspaceDocumentDto): Promise<void> {
    if (!("grossTotal" in document.snapshot)) return;
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await mutate(`${document.snapshot.kind === "SUPPLIER_CREDIT_NOTE" ? "/api/payables/credits" : base.business}/issue`, "POST", {
        kind: document.snapshot.kind,
        sourceNumber: document.sourceNumber,
        expectedVersion: document.version,
        idempotencyKey: globalThis.crypto.randomUUID(),
      });
      finish(`${businessLabel[0]?.toUpperCase()}${businessLabel.slice(1)} ${document.sourceNumber} issued and posted.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Unable to issue the ${businessLabel}`);
    } finally {
      setBusy(false);
    }
  }

  function chooseSettlementEntity(legalEntityId: string): void {
    const entity = currentEntity(workspace, legalEntityId);
    const party = entity?.partyAccounts.find((candidate) =>
      paymentItems(workspace).some((item) => item.partyAccountId === candidate.id))
      ?? entity?.partyAccounts[0];
    const item = paymentItems(workspace).find((candidate) => candidate.partyAccountId === party?.id);
    const date = entity?.periods.some((period) =>
      period.startsOn <= workspace.currentDate && period.endsOn >= workspace.currentDate)
      ? workspace.currentDate
      : entity?.periods[0]?.startsOn ?? workspace.currentDate;
    const currency = party?.transactionCurrency ?? item?.currency ?? entity?.functionalCurrency ?? "USD";
    const fxEvidence = suggestedEvidence(
      workspace,
      currency,
      entity?.functionalCurrency,
      date,
    );
    setSettlementDraft((draft) => ({
      ...draft,
      legalEntityId,
      partyAccountId: party?.id ?? "",
      periodId: matchingPeriod(entity, date),
      accountingDate: date,
      settlementDate: date,
      currency,
      fxMode: "AUTO",
      fxRate: fxEvidence.rate,
      fxSource: fxEvidence.source,
      fxEffectiveAt: fxEvidence.effectiveAt,
      bankAccountCombinationId: preferredAccount(entity?.bankAccounts ?? [], "1000"),
    settlementMethod: "BANK",
      realizedFxGainAccountCombinationId: preferredAccount(entity?.fxGainAccounts ?? [], "4900"),
      realizedFxLossAccountCombinationId: preferredAccount(entity?.fxLossAccounts ?? [], "7100"),
      fxRoundingAccountCombinationId: preferredAccount(entity?.roundingAccounts ?? [], "7190"),
      allocations: {},
    }));
  }

  function chooseSettlementParty(partyAccountId: string): void {
    const party = currentParty(settlementEntity, partyAccountId);
    const item = paymentItems(workspace).find((candidate) => candidate.partyAccountId === partyAccountId);
    setSettlementDraft((draft) => {
      const currency = party?.transactionCurrency ?? item?.currency ?? settlementEntity?.functionalCurrency ?? "USD";
      if (currency === draft.currency) return { ...draft, partyAccountId, allocations: {} };
      const fxEvidence = suggestedEvidence(
        workspace,
        currency,
        settlementEntity?.functionalCurrency,
        draft.settlementDate,
      );
      return {
        ...draft,
        partyAccountId,
        currency,
        fxMode: "AUTO",
        fxRate: fxEvidence.rate,
        fxSource: fxEvidence.source,
        fxEffectiveAt: fxEvidence.effectiveAt,
        allocations: {},
      };
    });
  }

  function chooseSettlementCurrency(currency: string): void {
    setSettlementDraft((draft) => {
      if (currency === draft.currency) return draft;
      const fxEvidence = suggestedEvidence(
        workspace,
        currency,
        settlementEntity?.functionalCurrency,
        draft.settlementDate,
      );
      return {
        ...draft,
        currency,
        fxMode: "AUTO",
        fxRate: fxEvidence.rate,
        fxSource: fxEvidence.source,
        fxEffectiveAt: fxEvidence.effectiveAt,
        allocations: {},
      };
    });
  }

  function chooseSettlementDate(settlementDate: string): void {
    setSettlementDraft((draft) => {
      if (draft.fxMode !== "AUTO") return { ...draft, settlementDate };
      const fxEvidence = suggestedEvidence(
        workspace,
        draft.currency,
        settlementEntity?.functionalCurrency,
        settlementDate,
      );
      return {
        ...draft,
        settlementDate,
        fxRate: fxEvidence.rate,
        fxSource: fxEvidence.source,
        fxEffectiveAt: fxEvidence.effectiveAt,
      };
    });
  }

  async function saveSettlement(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!settlementEntity || !settlementParty) return setError(`Select an active ${counterpartyLabel} account`);
    const allocations = Object.entries(settlementDraft.allocations)
      .filter(([, amount]) => isPositiveExactAmount(amount))
      .map(([openItemId, transactionAmount]) => ({ openItemId, transactionAmount }));
    if (allocations.length === 0) return setError("Enter at least one allocation amount");
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await mutate(base.settlement, "POST", {
        kind: workspace.settlementKind,
        sourceNumber: settlementDraft.sourceNumber,
        ledgerId: settlementEntity.ledgerId,
        legalEntityId: settlementEntity.id,
        partyAccountId: settlementParty.id,
        controlAccountCombinationId: settlementParty.controlAccountCombinationId,
        periodId: settlementDraft.periodId,
        accountingDate: settlementDraft.accountingDate,
        settlementDate: settlementDraft.settlementDate,
        currency: settlementDraft.currency,
        amount: settlementTotal,
        ...(settlementDraft.fxMode === "EXPLICIT" ? {
          fx: {
            rate: settlementDraft.fxRate,
            source: settlementDraft.fxSource,
            effectiveAt: settlementDraft.fxEffectiveAt,
            quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT",
          },
        } : {}),
        settlementAccountCombinationId: settlementDraft.bankAccountCombinationId,
        settlementMethod: settlementDraft.settlementMethod,
        realizedFxGainAccountCombinationId: settlementDraft.realizedFxGainAccountCombinationId,
        realizedFxLossAccountCombinationId: settlementDraft.realizedFxLossAccountCombinationId,
        ...(settlementDraft.fxRoundingAccountCombinationId
          ? { fxRoundingAccountCombinationId: settlementDraft.fxRoundingAccountCombinationId }
          : {}),
        description: settlementDraft.description,
        allocations,
        idempotencyKey: globalThis.crypto.randomUUID(),
      });
      finish(`${settlementLabel[0]?.toUpperCase()}${settlementLabel.slice(1)} recorded, allocated, and posted.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Unable to record the ${settlementLabel}`);
    } finally {
      setBusy(false);
    }
  }

  function prepareVoid(document: SubledgerWorkspaceDocumentDto): void {
    const entity = currentEntity(workspace, document.snapshot.legalEntityId);
    const date = entity?.periods.some((period) =>
      period.startsOn <= workspace.currentDate && period.endsOn >= workspace.currentDate)
      ? workspace.currentDate
      : entity?.periods[0]?.startsOn ?? workspace.currentDate;
    setVoidDraft({
      document,
      periodId: matchingPeriod(entity, date),
      accountingDate: date,
      reason: "",
      description: `Void ${document.sourceNumber}`,
    });
    setComposer(null);
    setDetailDocument(null);
    setError(null);
    setMessage(null);
    setBusy(false);
    focusPanel();
  }

  async function submitVoid(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!voidDraft) return;
    const business = voidDraft.document.snapshot.kind === "SALES_INVOICE"
      || voidDraft.document.snapshot.kind === "SUPPLIER_BILL" || voidDraft.document.snapshot.kind === "SUPPLIER_CREDIT_NOTE";
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await mutate(`${voidDraft.document.snapshot.kind === "SUPPLIER_CREDIT_APPLICATION" ? "/api/payables/credit-applications" : voidDraft.document.snapshot.kind === "SUPPLIER_CREDIT_NOTE" ? "/api/payables/credits" : business ? base.business : base.settlement}/void`, "POST", {
        kind: voidDraft.document.snapshot.kind,
        sourceNumber: voidDraft.document.sourceNumber,
        expectedVersion: voidDraft.document.version,
        periodId: voidDraft.periodId,
        accountingDate: voidDraft.accountingDate,
        reason: voidDraft.reason,
        description: voidDraft.description,
        idempotencyKey: globalThis.crypto.randomUUID(),
      });
      finish(`${voidDraft.document.sourceNumber} voided with an immutable reversing entry.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to void the transaction");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {workspace.ownerModule === "payables" && workspace.canSettle && <SupplierCreditApplicationPanel workspace={workspace} />}
      {(workspace.canManage || workspace.canSettle) && (
        <div className="subledger-toolbar" aria-label={`${businessLabel} actions`}>
          {workspace.ownerModule === "payables" && workspace.canManage && <button className="secondary-button" type="button" onClick={() => openDocument(undefined, true)} disabled={busy || pending}>＋ New credit note</button>}
          {workspace.canManage && (
            <button className="primary-button" type="button" onClick={() => openDocument()} disabled={busy || pending}>
              ＋ New {workspace.ownerModule === "receivables" ? "invoice" : "bill"}
            </button>
          )}
          {workspace.canSettle && (
            <button className="secondary-button" type="button" onClick={() => openSettlement()} disabled={busy || pending || !paymentItems(workspace).length}>
              Record {settlementLabel}
            </button>
          )}
          {!paymentItems(workspace).length && workspace.canSettle && (
            <span className="subtle-label">Issue a {businessLabel} before recording a {settlementLabel}.</span>
          )}
        </div>
      )}

      {error
        ? <MutationFeedback kind="error" message={error} onDismiss={() => setError(null)} />
        : message
          ? <MutationFeedback kind="success" message={message} onDismiss={() => setMessage(null)} />
          : pending
            ? <MutationFeedback kind="info" message="Refreshing the tenant register…" />
            : null}

      {detailDocument && (
        <DocumentDetails
          workspace={workspace}
          document={detailDocument}
          onClose={closePanel}
          onEdit={() => openDocument(detailDocument)}
        />
      )}

      {composer === "DOCUMENT" && documentEntity && (
        <section className="panel form-panel" id="subledger-composer" tabIndex={-1} aria-labelledby="document-composer-title">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">{documentDraft.editingVersion ? `Draft version ${documentDraft.editingVersion}` : "New source document"}</p>
              <h2 id="document-composer-title">{documentDraft.editingVersion ? "Edit" : "Create"} {draftLabel}</h2>
            </div>
            <button className="secondary-button compact-button" type="button" onClick={closePanel}>Cancel</button>
          </div>
          <form className="journal-form subledger-form" onSubmit={(event) => { void saveDocument(event); }}>
            {editingDocument && documentDraft.lines.some((line) => line.sourceTaxOverrideEnabled)
              && (editingDocument.snapshot.kind === "SUPPLIER_BILL" || editingDocument.snapshot.kind === "SALES_INVOICE"
                || editingDocument.snapshot.kind === "SUPPLIER_CREDIT_NOTE") && <div className="source-tax-original">
                <p>Saved draft totals · Net {displayExactMoney(editingDocument.snapshot.currency, editingDocument.snapshot.subtotal)}
                  {" · Tax "}{displayExactMoney(editingDocument.snapshot.currency, editingDocument.snapshot.taxTotal)}
                  {" · Gross "}{displayExactMoney(editingDocument.snapshot.currency, editingDocument.snapshot.grossTotal)}</p>
                <SourceAttachments attachments={editingDocument.attachments} />
              </div>}
            <div className="form-grid form-grid-three">
              {documentDraft.kind === "SUPPLIER_CREDIT_NOTE" && <label className="field"><span>Original bill (optional)</span>
                <select value={documentDraft.originalInvoiceSourceDocumentId} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, originalInvoiceSourceDocumentId: event.target.value }))}>
                  <option value="">Standalone supplier credit</option>
                  {workspace.documents.filter((item) => item.snapshot.kind === "SUPPLIER_BILL" && item.status === "POSTED" && item.snapshot.partyAccountId === documentDraft.partyAccountId && item.snapshot.currency === documentDraft.currency).map((item) => <option key={item.id} value={item.id}>{item.sourceNumber}</option>)}
                </select><small>Enter positive credit amounts. Posting reverses the purchase and related tax.</small></label>}
              <label className="full-field">
                <span>{draftLabel[0]?.toUpperCase()}{draftLabel.slice(1)} number</span>
                <input value={documentDraft.sourceNumber} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, sourceNumber: event.target.value.toUpperCase() }))} pattern="[A-Z0-9](?:[A-Z0-9._]|-|/)*" maxLength={50} disabled={documentDraft.editingVersion !== null} required />
              </label>
              <label className="full-field">
                <span>Legal entity</span>
                <select value={documentDraft.legalEntityId} onChange={(event) => chooseDocumentEntity(event.target.value)} disabled={documentDraft.editingVersion !== null} required>
                  {workspace.entities.map((entity) => <option key={entity.id} value={entity.id}>{entity.code} · {entity.displayName}</option>)}
                </select>
              </label>
              <label className="full-field">
                <span>{counterpartyLabel[0]?.toUpperCase()}{counterpartyLabel.slice(1)} account</span>
                <select value={documentDraft.partyAccountId} onChange={(event) => chooseDocumentParty(event.target.value)} disabled={documentDraft.editingVersion !== null} required>
                  {documentEntity.partyAccounts.map((party) => <option key={party.id} value={party.id}>{party.accountNumber} · {party.partyName}</option>)}
                </select>
              </label>
              <label className="full-field">
                <span>Document date</span>
                <input type="date" value={documentDraft.documentDate} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, documentDate: event.target.value, dueOn: addDays(event.target.value, 30), lines: draft.lines.map((line) => ({ ...line, sourceTaxRoundingReviewed: false })) }))} required />
              </label>
              <label className="full-field">
                <span>Accounting period</span>
                <select value={documentDraft.periodId} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, periodId: event.target.value }))} required>
                  {documentEntity.periods.map((period) => <option key={period.id} value={period.id}>{period.label} · {period.startsOn}–{period.endsOn}</option>)}
                </select>
              </label>
              <label className="full-field">
                <span>Accounting date</span>
                <input type="date" value={documentDraft.accountingDate} onChange={(event) => chooseDocumentAccountingDate(event.target.value)} required />
              </label>
              <label className="full-field">
                <span>Due date</span>
                <input type="date" min={documentDraft.documentDate} value={documentDraft.dueOn} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, dueOn: event.target.value }))} required />
              </label>
              <label className="full-field">
                <span>Transaction currency</span>
                <select value={documentDraft.currency} onChange={(event) => chooseDocumentCurrency(event.target.value)} disabled={Boolean(documentParty?.transactionCurrency)} required>
                  {workspace.currencies.map((currency) => <option key={currency.code} value={currency.code}>{currency.code}</option>)}
                </select>
              </label>
              {documentDraft.currency !== documentEntity.functionalCurrency && (
                <label className="full-field">
                  <span>FX handling</span>
                  <select
                    value={documentDraft.fxMode}
                    onChange={(event) => setDocumentDraft((draft) => ({
                      ...draft,
                      fxMode: event.target.value as "AUTO" | "PRESERVE" | "EXPLICIT",
                    }))}
                  >
                    {preserveFxEligible && (
                      <option value="PRESERVE">Keep current frozen evidence</option>
                    )}
                    <option value="AUTO">Resolve again with organization policy</option>
                    <option value="EXPLICIT">Choose or enter rate evidence</option>
                  </select>
                  <small>
                    Keeping current evidence is available only while currency and accounting
                    date remain unchanged, and carries its full provenance into the new version.
                    Resolving again uses the organization policy. Choose explicit evidence to
                    override it; the entered rate, source, and effective time are frozen.
                  </small>
                </label>
              )}
              {(documentDraft.kind !== "SUPPLIER_BILL" || documentDraft.currency !== documentEntity.functionalCurrency) && <>
                <FxRateSuggestionSelect
                  rates={workspace.fxRates ?? []}
                  transactionCurrency={documentDraft.currency}
                  functionalCurrency={documentEntity.functionalCurrency}
                  asOfDate={documentDraft.accountingDate}
                  current={{
                    rate: documentDraft.fxRate,
                    source: documentDraft.fxSource,
                    effectiveAt: documentDraft.fxEffectiveAt,
                  }}
                  onSelect={(suggestion) => setDocumentDraft((draft) => ({
                    ...draft,
                    fxMode: "EXPLICIT",
                    fxRate: suggestion.rate,
                    fxSource: suggestion.source,
                    fxEffectiveAt: suggestion.effectiveAt,
                  }))}
                />
                <label className="full-field">
                  <span>FX rate</span>
                  <input inputMode="decimal" value={documentDraft.fxRate} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, fxRate: event.target.value }))} disabled={documentDraft.currency === documentEntity.functionalCurrency || documentDraft.fxMode !== "EXPLICIT"} required={documentDraft.fxMode === "EXPLICIT"} />
                  <small>{documentEntity.functionalCurrency} per {documentDraft.currency}; immutable when saved.</small>
                </label>
                <label className="full-field">
                  <span>FX source</span>
                  <input value={documentDraft.fxSource} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, fxSource: event.target.value }))} maxLength={100} disabled={documentDraft.fxMode !== "EXPLICIT"} required={documentDraft.fxMode === "EXPLICIT"} />
                </label>
                <label className="full-field">
                  <span>FX effective time</span>
                  {documentDraft.fxMode !== "EXPLICIT"
                    ? <input value={documentDraft.fxMode === "PRESERVE"
                        ? "Current frozen evidence"
                        : "Resolved when saved"} readOnly />
                    : <input
                        type="datetime-local"
                        value={utcDateTimeInput(documentDraft.fxEffectiveAt)}
                        onChange={(event) => setDocumentDraft((draft) => ({
                          ...draft,
                          fxEffectiveAt: utcTimestampFromInput(event.target.value),
                        }))}
                        required
                      />}
                  <small>UTC evidence time; it cannot be after the accounting date.</small>
                </label>
              </>}
            </div>

            <label className="full-field">
              <span>Description</span>
              <input value={documentDraft.description} onChange={(event) => setDocumentDraft((draft) => ({ ...draft, description: event.target.value }))} maxLength={500} required />
            </label>

            <div className="journal-lines-heading">
              <div><p className="eyebrow">Service lines</p><h2>Amounts and tax facts</h2></div>
              <button className="secondary-button compact-button" type="button" onClick={() => setDocumentDraft((draft) => ({
                ...draft,
                lines: [...draft.lines, {
                  key: randomKey("line"),
                  description: "",
                  accountCombinationId: draft.lines[0]?.accountCombinationId ?? documentEntity.lineAccounts[0]?.combinationId ?? "",
                  netAmount: "",
                  lineType: "STANDARD",
                  category: "STANDARD",
                  recoverablePercent: workspace.ownerModule === "payables"
                    ? draft.lines.at(-1)?.recoverablePercent ?? "100"
                    : "",
                  evidenceReference: "",
                  sourceTaxOverrideEnabled: false,
                  sourceTaxRoundingEnabled: false,
                  sourceTaxRoundingReviewed: false,
                  sourceTaxRatePercent: "",
                  sourceTaxAmount: "",
                  sourceTaxJurisdiction: `${documentEntity.tax.destinationCountry}-${documentEntity.tax.destinationRegion}`,
                  sourceTaxComponentKey: "HST_SOURCE",
                  sourceTaxEffectiveFrom: draft.documentDate,
                  sourceTaxEffectiveTo: "",
                  sourceTaxReason: "",
                  sourceTaxEvidenceReference: "",
                  sourceTaxReviewedTreatment: "",
                  sourceTaxAdjustmentReason: "",
                  sourceTaxAdjustmentEvidenceReference: "",
                }],
              }))}>＋ Add line</button>
            </div>
            <div className="subledger-lines">
              {documentDraft.lines.map((line, index) => {
                const taxDetails = <>
                  <label className="full-field">
                    <span>Tax treatment</span>
                    <select value={line.category} onChange={(event) => updateLine(line.key, { category: event.target.value as TaxCategory })}>
                      <option value="STANDARD">Standard</option>
                      {documentEntity.countryCode === "CA" ? <><option value="ZERO_RATED">Zero-rated</option><option value="EXEMPT">Exempt</option></> : documentEntity.countryCode === "US" ? <><option value="RESALE">Resale</option><option value="MARKETPLACE_COLLECTED">Marketplace collected</option></> : null}
                      <option value="OUT_OF_SCOPE">Out of scope</option>
                    </select>
                  </label>
                  {workspace.ownerModule === "payables" && (
                    <label className="full-field">
                      <span>Recoverable tax %</span>
                      <input inputMode="decimal" value={line.recoverablePercent} onChange={(event) => updateLine(line.key, { recoverablePercent: event.target.value })} />
                    </label>
                  )}
                  <label className="full-field">
                    <span>Tax evidence reference</span>
                    <input value={line.evidenceReference} onChange={(event) => updateLine(line.key, { evidenceReference: event.target.value })} maxLength={200} required={taxEvidenceReferenceRequired(documentEntity.tax.packKey, line.category)} />
                    <small>Optional line-specific invoice, exemption, resale, or marketplace evidence reference.</small>
                  </label>
                  {workspace.ownerModule === "payables" && <>
                    <label className="full-field checkbox-field source-tax-toggle">
                      <input type="checkbox" checked={line.sourceTaxRoundingEnabled} onChange={(event) => {
                        const checked = event.target.checked;
                        if (checked && canUseInvoiceRounding) {
                          setDocumentDraft((draft) => ({ ...draft, sourceTaxRoundingInvoice: draft.sourceTaxRoundingInvoice ?? emptyInvoiceRounding }));
                        }
                        updateLine(line.key, {
                          sourceTaxRoundingEnabled: checked, sourceTaxOverrideEnabled: false, sourceTaxRoundingReviewed: false,
                          sourceTaxJurisdiction: line.sourceTaxJurisdiction || `${documentEntity.tax.destinationCountry}-${documentEntity.tax.destinationRegion}`,
                        });
                      }} />
                      <span>Match verified invoice tax rounding</span>
                      {line.sourceTaxRoundingEnabled && <small>{invoiceRounding ? "Attach the original invoice. Total rounding adjustments can be up to CAD $0.10."
                        : "Rounding review allows one currency minor unit per line and requires tax-review permission."}</small>}
                    </label>
                    {line.sourceTaxRoundingEnabled && <div className="source-tax-fields">
                      <label><span>Printed line tax amount</span><input inputMode="decimal" value={line.sourceTaxAmount} onChange={(event) => updateLine(line.key, { sourceTaxAmount: event.target.value, sourceTaxRoundingReviewed: false })} required /></label>
                      {invoiceRounding && <>
                        <label><span>Printed tax rate %</span><input inputMode="decimal" value={line.sourceTaxRatePercent} onChange={(event) => updateLine(line.key, { sourceTaxRatePercent: event.target.value })} required /></label>
                        <label><span>Tax jurisdiction</span><input value={line.sourceTaxJurisdiction} onChange={(event) => updateLine(line.key, { sourceTaxJurisdiction: event.target.value.toUpperCase() })} required /></label>
                      </>}
                      <label><span>Rounding evidence reference</span><input value={line.sourceTaxEvidenceReference} maxLength={200} onChange={(event) => updateLine(line.key, { sourceTaxEvidenceReference: event.target.value, sourceTaxRoundingReviewed: false })} required /></label>
                      <label><span>Rounding reason</span><input value={line.sourceTaxReason} minLength={8} maxLength={500} onChange={(event) => updateLine(line.key, { sourceTaxReason: event.target.value, sourceTaxRoundingReviewed: false })} required /></label>
                      <label className="checkbox-field"><input type="checkbox" required={Boolean(invoiceRounding)} checked={line.sourceTaxRoundingReviewed} onChange={(event) => updateLine(line.key, { sourceTaxRoundingReviewed: event.target.checked })} /><span>I verified the original invoice and this rounding difference.</span></label>
                    </div>}
                  </>}
                  <label className="full-field checkbox-field source-tax-toggle">
                    <input
                      type="checkbox"
                      checked={line.sourceTaxOverrideEnabled}
                      onChange={(event) => updateLine(line.key, {
                        sourceTaxOverrideEnabled: event.target.checked,
                        sourceTaxRoundingEnabled: false,
                        sourceTaxEffectiveFrom: line.sourceTaxEffectiveFrom || documentDraft.documentDate,
                      })}
                    />
                    <span>Preserve tax stated on source document</span>
                    {line.sourceTaxOverrideEnabled && <small>Approval is required before posting.</small>}
                  </label>
                  {line.sourceTaxOverrideEnabled && (
                    <div className="source-tax-fields">
                      <label><span>Source tax rate %</span><input inputMode="decimal" value={line.sourceTaxRatePercent} onChange={(event) => updateLine(line.key, { sourceTaxRatePercent: event.target.value })} required /></label>
                      <label><span>Source tax amount</span><input inputMode="decimal" value={line.sourceTaxAmount} onChange={(event) => updateLine(line.key, { sourceTaxAmount: event.target.value })} required /></label>
                      <label><span>Jurisdiction</span><input value={line.sourceTaxJurisdiction} onChange={(event) => updateLine(line.key, { sourceTaxJurisdiction: event.target.value.toUpperCase() })} placeholder="CA-NB" required /></label>
                      <SourceTaxOverridePreview line={line} currency={documentDraft.currency} />
                      <label><span>Component key</span><input value={line.sourceTaxComponentKey} onChange={(event) => updateLine(line.key, { sourceTaxComponentKey: event.target.value.toUpperCase() })} required /></label>
                      <label><span>Effective from</span><input type="date" value={line.sourceTaxEffectiveFrom} onChange={(event) => updateLine(line.key, { sourceTaxEffectiveFrom: event.target.value })} required /></label>
                      <label><span>Effective to</span><input type="date" value={line.sourceTaxEffectiveTo} onChange={(event) => updateLine(line.key, { sourceTaxEffectiveTo: event.target.value })} /></label>
                      <label className="full-field"><span>Override reason</span><input value={line.sourceTaxReason} onChange={(event) => updateLine(line.key, { sourceTaxReason: event.target.value })} minLength={8} maxLength={500} required /></label>
                      <label className="full-field"><span>Source evidence reference</span><input value={line.sourceTaxEvidenceReference} onChange={(event) => updateLine(line.key, { sourceTaxEvidenceReference: event.target.value })} maxLength={200} required /></label>
                      <div className="source-tax-treatment" id={`source-tax-review-${index + 1}`} tabIndex={-1}>
                        <label className="full-field">
                          <span>Authorized posting treatment</span>
                          <select disabled={!canReviewSourceTax || draftSaveError?.accessDenied === true}
                            aria-describedby={`source-tax-status-${index + 1}`}
                            value={line.sourceTaxReviewedTreatment} onChange={(event) => updateLine(line.key, { sourceTaxReviewedTreatment: event.target.value as DocumentLineDraft["sourceTaxReviewedTreatment"] })}>
                          <option value="">Pending review — save draft only</option>
                          {workspace.ownerModule === "receivables"
                            ? <option value="OUTPUT_PAYABLE">Output tax payable</option>
                            : <><option value="FULLY_RECOVERABLE">Fully recoverable</option><option value="PARTIALLY_RECOVERABLE">Partially recoverable</option><option value="NONRECOVERABLE">Nonrecoverable</option></>}
                          </select>
                        </label>
                        <p id={`source-tax-status-${index + 1}`} className="form-footnote">
                          {line.sourceTaxReviewedTreatment ? "Treatment selected. Save draft to record it." : "Pending review. Saving the pending draft leaves it available for an authorized reviewer."}
                        </p>
                        {(!canReviewSourceTax || draftSaveError?.accessDenied) && workspace.sourceTaxReview && <p className="form-footnote">
                          The active role {workspace.sourceTaxReview.roleLabel} in {workspace.sourceTaxReview.organizationName} needs source-tax review access to save an authorized treatment.
                          {" "}Ask an organization owner to check <Link href="/app/settings#member-access-title">Members &amp; fixed roles</Link>, or share the bill number with an authorized reviewer.
                        </p>}
                        {draftSaveError && (draftSaveError.lineNumber === undefined || draftSaveError.lineNumber === index + 1) && (
                          <p className="validation-message validation-error" role="alert">{draftSaveError.message}</p>
                        )}
                      </div>
                      <label className="full-field"><span>Amount-adjustment reason (only if source amount differs from rate × net)</span><input value={line.sourceTaxAdjustmentReason} onChange={(event) => updateLine(line.key, { sourceTaxAdjustmentReason: event.target.value })} maxLength={500} /></label>
                      <label className="full-field"><span>Amount-adjustment evidence</span><input value={line.sourceTaxAdjustmentEvidenceReference} onChange={(event) => updateLine(line.key, { sourceTaxAdjustmentEvidenceReference: event.target.value })} maxLength={200} /></label>
                    </div>
                  )}
                </>;
                return (
                  <fieldset className="subledger-line" key={line.key}>
                    <legend>Line {index + 1}</legend>
                    <label className="full-field subledger-description-field">
                      <span>Description</span>
                      <input value={line.description} onChange={(event) => updateLine(line.key, { description: event.target.value })} maxLength={500} required />
                    </label>
                    <AccountSelect label={workspace.ownerModule === "receivables" ? "Revenue account" : "Expense / asset account"} value={line.accountCombinationId} accounts={documentEntity.lineAccounts} onChange={(value) => updateLine(line.key, { accountCombinationId: value })} />
                    {workspace.ownerModule === "payables" && (
                      <label className="full-field">
                        <span>Line type</span>
                        <select value={line.lineType} onChange={(event) => updateLine(line.key, { lineType: event.target.value as "STANDARD" | "ADJUSTMENT" })}>
                          <option value="STANDARD">Standard charge</option>
                          <option value="ADJUSTMENT">Adjustment / credit</option>
                        </select>
                        <small>Negative amounts require Adjustment / credit and reverse their own tax.</small>
                      </label>
                    )}
                    <label className="full-field">
                      <span>Net amount</span>
                      <input inputMode="decimal" value={line.netAmount} onChange={(event) => updateLine(line.key, { netAmount: event.target.value })} placeholder="0.00" required />
                    </label>
                    {documentDraft.kind === "SUPPLIER_BILL" ? (
                      <CompactDisclosure summary="Tax details" className="subledger-tax-disclosure"
                        defaultOpen={initialTaxReview?.document.id === editingDocument?.id && initialTaxReviewLine === index + 1}>
                        <div className="subledger-line-tax-grid">{taxDetails}</div>
                      </CompactDisclosure>
                    ) : taxDetails}
                    <button className="icon-button remove-line" type="button" aria-label={`Remove line ${index + 1}`} onClick={() => setDocumentDraft((draft) => ({ ...draft, lines: draft.lines.filter((candidate) => candidate.key !== line.key) }))} disabled={documentDraft.lines.length === 1}>×</button>
                  </fieldset>
                );
              })}
            </div>

            {invoiceRounding && <fieldset className="source-tax-fields">
              <legend>Original invoice for tax rounding</legend>
              {([
                ["netAmount", "Printed invoice net"],
                ["taxAmount", "Printed invoice tax"],
                ["grossAmount", "Printed invoice gross"],
              ] as const).map(([field, label]) => <label key={field}>
                <span>{label}</span>
                <input inputMode="decimal" value={invoiceRounding[field]} required onChange={(event) => {
                  const value = event.target.value;
                  setDocumentDraft((draft) => ({ ...draft, sourceTaxRoundingInvoice: { ...invoiceRounding, [field]: value } }));
                }} />
              </label>)}
              {!!editingDocument?.attachments?.length && <label className="full-field">
                <span>Use an attached invoice</span>
                <select value={invoiceRounding.evidenceAssetId} onChange={(event) => {
                  const evidenceAssetId = event.target.value;
                  setDocumentDraft((draft) => ({ ...draft, sourceTaxRoundingInvoice: { ...invoiceRounding, evidenceAssetId } }));
                }}>
                  <option value="">Select an attachment</option>
                  {editingDocument.attachments.map((attachment) => <option key={attachment.assetId} value={attachment.assetId}>{attachment.filename}</option>)}
                </select>
              </label>}
              <label className="full-field"><span>Upload original invoice</span>
                <input type="file" accept="application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg" onChange={(event) => {
                  const file = event.target.files?.[0];
                  setDocumentDraft((draft) => ({ ...draft, sourceTaxRoundingFile: file }));
                }} />
                <small>PDF, PNG or JPEG, up to 2 MiB. A new file replaces the selected attachment for rounding evidence.</small>
              </label>
            </fieldset>}

            {documentDraft.kind === "SUPPLIER_BILL"
              ? <CompactDisclosure summary="Posting details" className="subledger-tax-disclosure">{postingFields}</CompactDisclosure>
              : postingFields}
            <div className="form-actions">
              <button className="primary-button" type="submit" disabled={busy || pending}>Save draft</button>
              <button className="secondary-button" type="button" onClick={closePanel}>Cancel</button>
            </div>
          </form>
        </section>
      )}

      {composer === "SETTLEMENT" && settlementEntity && (
        <section className="panel form-panel" id="subledger-composer" tabIndex={-1} aria-labelledby="settlement-composer-title">
          <div className="panel-heading">
            <div><p className="eyebrow">Settlement funding</p><h2 id="settlement-composer-title">Record {settlementLabel}</h2></div>
            <button className="secondary-button compact-button" type="button" onClick={closePanel}>Cancel</button>
          </div>
          <form className="journal-form subledger-form" onSubmit={(event) => { void saveSettlement(event); }}>
            {workspace.ownerModule === "payables" && <label className="full-field">
              <span>Settlement method</span>
              <select value={settlementDraft.settlementMethod} onChange={(event) => {
                const method = event.target.value as SettlementMethod;
                setSettlementDraft((draft) => ({ ...draft, settlementMethod: method,
                  bankAccountCombinationId: preferredAccount(method === "BANK" ? settlementEntity.bankAccounts : settlementEntity.liabilitySettlementAccounts, method === "BANK" ? "1000" : "2400") }));
              }}>
                {Object.entries(SETTLEMENT_METHOD_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <small>Non-cash methods credit a liability account. No corporate bank balance is affected.</small>
            </label>}
            <div className="form-grid form-grid-three">
              <label className="full-field">
                <span>{settlementLabel[0]?.toUpperCase()}{settlementLabel.slice(1)} number</span>
                <input value={settlementDraft.sourceNumber} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, sourceNumber: event.target.value.toUpperCase() }))} pattern="[A-Z0-9](?:[A-Z0-9._]|-|/)*" maxLength={50} required />
              </label>
              <label className="full-field">
                <span>Legal entity</span>
                <select value={settlementDraft.legalEntityId} onChange={(event) => chooseSettlementEntity(event.target.value)} required>
                  {workspace.entities.map((entity) => <option key={entity.id} value={entity.id}>{entity.code} · {entity.displayName}</option>)}
                </select>
              </label>
              <label className="full-field">
                <span>{counterpartyLabel[0]?.toUpperCase()}{counterpartyLabel.slice(1)} account</span>
                <select value={settlementDraft.partyAccountId} onChange={(event) => chooseSettlementParty(event.target.value)} required>
                  {settlementEntity.partyAccounts.map((party) => <option key={party.id} value={party.id}>{party.accountNumber} · {party.partyName}</option>)}
                </select>
              </label>
              <label className="full-field">
                <span>Accounting period</span>
                <select value={settlementDraft.periodId} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, periodId: event.target.value }))} required>
                  {settlementEntity.periods.map((period) => <option key={period.id} value={period.id}>{period.label}</option>)}
                </select>
              </label>
              <label className="full-field"><span>Accounting date</span><input type="date" value={settlementDraft.accountingDate} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, accountingDate: event.target.value }))} required /></label>
              <label className="full-field"><span>Settlement date</span><input type="date" value={settlementDraft.settlementDate} onChange={(event) => chooseSettlementDate(event.target.value)} required /></label>
              <label className="full-field">
                <span>Currency</span>
                <select value={settlementDraft.currency} onChange={(event) => chooseSettlementCurrency(event.target.value)} disabled={Boolean(settlementParty?.transactionCurrency)} required>
                  {workspace.currencies.map((currency) => <option key={currency.code} value={currency.code}>{currency.code}</option>)}
                </select>
              </label>
              {settlementDraft.currency !== settlementEntity.functionalCurrency && (
                <label className="full-field">
                  <span>FX handling</span>
                  <select
                    value={settlementDraft.fxMode}
                    onChange={(event) => setSettlementDraft((draft) => ({
                      ...draft,
                      fxMode: event.target.value as "AUTO" | "EXPLICIT",
                    }))}
                  >
                    <option value="AUTO">Automatic organization policy</option>
                    <option value="EXPLICIT">Choose or enter rate evidence</option>
                  </select>
                  <small>
                    Automatic mode resolves the organization-approved observation for the
                    settlement date. Choose explicit evidence to override it; the entered rate,
                    source, and effective time are frozen before the posting is created.
                  </small>
                </label>
              )}
              <FxRateSuggestionSelect
                rates={workspace.fxRates ?? []}
                transactionCurrency={settlementDraft.currency}
                functionalCurrency={settlementEntity.functionalCurrency}
                asOfDate={settlementDraft.settlementDate}
                current={{
                  rate: settlementDraft.fxRate,
                  source: settlementDraft.fxSource,
                  effectiveAt: settlementDraft.fxEffectiveAt,
                }}
                onSelect={(suggestion) => setSettlementDraft((draft) => ({
                  ...draft,
                  fxMode: "EXPLICIT",
                  fxRate: suggestion.rate,
                  fxSource: suggestion.source,
                  fxEffectiveAt: suggestion.effectiveAt,
                }))}
              />
              <label className="full-field">
                <span>FX rate</span>
                <input inputMode="decimal" value={settlementDraft.fxRate} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, fxRate: event.target.value }))} disabled={settlementDraft.currency === settlementEntity.functionalCurrency || settlementDraft.fxMode === "AUTO"} required={settlementDraft.fxMode === "EXPLICIT"} />
                <small>{settlementEntity.functionalCurrency} per {settlementDraft.currency}.</small>
              </label>
              <label className="full-field"><span>FX source</span><input value={settlementDraft.fxSource} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, fxSource: event.target.value }))} maxLength={100} disabled={settlementDraft.fxMode === "AUTO"} required={settlementDraft.fxMode === "EXPLICIT"} /></label>
              <label className="full-field">
                <span>FX effective time</span>
                {settlementDraft.fxMode === "AUTO"
                  ? <input value="Resolved when saved" readOnly />
                  : <input
                      type="datetime-local"
                      value={utcDateTimeInput(settlementDraft.fxEffectiveAt)}
                      onChange={(event) => setSettlementDraft((draft) => ({
                        ...draft,
                        fxEffectiveAt: utcTimestampFromInput(event.target.value),
                      }))}
                      required
                    />}
                <small>UTC evidence time; it cannot be after the settlement date.</small>
              </label>
              <label className="full-field"><span>Total allocated</span><input value={displayExactMoney(settlementDraft.currency, settlementTotal)} readOnly /></label>
            </div>
            <label className="full-field"><span>Description</span><input value={settlementDraft.description} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, description: event.target.value }))} maxLength={500} required /></label>

            <div className="journal-lines-heading"><div><p className="eyebrow">Open items</p><h2>Exact allocations</h2></div></div>
            {settlementItems.length ? (
              <div className="table-scroll allocation-table" tabIndex={0}>
                <table>
                  <caption className="sr-only">Open items available for allocation</caption>
                  <thead><tr><th scope="col">Source</th><th scope="col">Due</th><th scope="col">Open</th><th scope="col">Allocate</th></tr></thead>
                  <tbody>{settlementItems.map((item) => (
                    <tr key={item.id}>
                      <td><strong>{item.sourceNumber}</strong><small>{item.status}</small></td>
                      <td>{item.dueOn ?? "No due date"}</td>
                      <td className="amount-cell">{displayExactMoney(item.currency, item.openAmount)}</td>
                      <td><label className="allocation-input"><span className="sr-only">Allocation for {item.sourceNumber}</span><input inputMode="decimal" placeholder="0.00" value={settlementDraft.allocations[item.id] ?? ""} onChange={(event) => setSettlementDraft((draft) => ({ ...draft, allocations: { ...draft.allocations, [item.id]: event.target.value } }))} /></label></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            ) : <EmptyState title="No matching open items">Choose a {counterpartyLabel} and currency with an issued open {businessLabel}.</EmptyState>}

            <details className="mapping-details">
              <summary>Accounting mappings</summary>
              <div className="form-grid form-grid-three">
                <AccountSelect label={settlementDraft.settlementMethod === "BANK" ? "Bank / cash account" : "Settlement liability account"} value={settlementDraft.bankAccountCombinationId} accounts={settlementDraft.settlementMethod === "BANK" ? settlementEntity.bankAccounts : settlementEntity.liabilitySettlementAccounts} onChange={(value) => setSettlementDraft((draft) => ({ ...draft, bankAccountCombinationId: value }))} />
                <AccountSelect label="Realized FX gain" value={settlementDraft.realizedFxGainAccountCombinationId} accounts={settlementEntity.fxGainAccounts} onChange={(value) => setSettlementDraft((draft) => ({ ...draft, realizedFxGainAccountCombinationId: value }))} />
                <AccountSelect label="Realized FX loss" value={settlementDraft.realizedFxLossAccountCombinationId} accounts={settlementEntity.fxLossAccounts} onChange={(value) => setSettlementDraft((draft) => ({ ...draft, realizedFxLossAccountCombinationId: value }))} />
                <AccountSelect label="FX rounding" value={settlementDraft.fxRoundingAccountCombinationId} accounts={settlementEntity.roundingAccounts} onChange={(value) => setSettlementDraft((draft) => ({ ...draft, fxRoundingAccountCombinationId: value }))} required={false} />
              </div>
            </details>
            <p className="form-footnote">The {settlementLabel} is fully allocated in one transaction. Any realized FX difference is posted automatically from the immutable invoice carrying rate.</p>
            <div className="form-actions">
              <button className="primary-button" type="submit" disabled={busy || pending || !settlementItems.length || !isPositiveExactAmount(settlementTotal)}>Record and post {settlementLabel}</button>
              <button className="secondary-button" type="button" onClick={closePanel}>Cancel</button>
            </div>
          </form>
        </section>
      )}

      {voidDraft && (() => {
        const entity = currentEntity(workspace, voidDraft.document.snapshot.legalEntityId);
        return entity ? (
          <section className="panel form-panel void-panel" id="subledger-composer" tabIndex={-1} aria-labelledby="void-title">
            <div className="panel-heading"><div><p className="eyebrow">Append-only correction</p><h2 id="void-title">Void {voidDraft.document.sourceNumber}</h2></div><StatusPill status={voidDraft.document.status} /></div>
            <form className="journal-form" onSubmit={(event) => { void submitVoid(event); }}>
              <p className="currency-warning"><span aria-hidden="true">!</span><span>Voiding never deletes history. The system appends a VOIDED version, a reversing journal, and exact allocation reversals where applicable.</span></p>
              <div className="form-grid form-grid-three">
                <label className="full-field"><span>Reversal period</span><select value={voidDraft.periodId} onChange={(event) => setVoidDraft((draft) => draft ? { ...draft, periodId: event.target.value } : draft)} required>{entity.periods.map((period) => <option key={period.id} value={period.id}>{period.label}</option>)}</select></label>
                <label className="full-field"><span>Accounting date</span><input type="date" value={voidDraft.accountingDate} onChange={(event) => setVoidDraft((draft) => draft ? { ...draft, accountingDate: event.target.value } : draft)} required /></label>
                <label className="full-field"><span>Reversal description</span><input value={voidDraft.description} onChange={(event) => setVoidDraft((draft) => draft ? { ...draft, description: event.target.value } : draft)} maxLength={500} required /></label>
              </div>
              <label className="full-field"><span>Mandatory reason</span><textarea rows={3} minLength={5} maxLength={500} value={voidDraft.reason} onChange={(event) => setVoidDraft((draft) => draft ? { ...draft, reason: event.target.value } : draft)} required /></label>
              <div className="form-actions"><button className="primary-button danger-button" type="submit" disabled={busy || pending}>Void and reverse</button><button className="secondary-button" type="button" onClick={closePanel}>Cancel</button></div>
            </form>
          </section>
        ) : null;
      })()}

      {workspace.documents.length || hasRegisterCriteria ? (
        <>
          <section className={styles.filterPanel} aria-labelledby="subledger-register-filter-title">
            <div className={styles.filterHeading}>
              <h2 id="subledger-register-filter-title">Transaction register</h2>
              <span className={styles.resultCount} aria-live="polite">
                {workspace.documents.length} of {workspace.registerTotalCount ?? workspace.documents.length} transactions on page {workspace.pagination?.page ?? 1}
              </span>
            </div>
            <form onSubmit={applyRegisterFilters}>
              <div className={styles.filters}>
              <label>
                <span>Number or {counterpartyLabel}</span>
                <input
                  type="search"
                  value={registerFilter.search}
                  onChange={(event) => updateRegisterFilter({ search: event.target.value })}
                  placeholder={`Search ${businessLabel}s and ${settlementLabel}s`}
                />
              </label>
              <label>
                <span>Legal entity</span>
                <select value={registerFilter.entityCode} onChange={(event) => updateRegisterFilter({ entityCode: event.target.value })}>
                  <option value="">All entities</option>
                  {workspace.entities.map((entity) => <option key={entity.id} value={entity.code}>{entity.code} · {entity.displayName}</option>)}
                </select>
              </label>
              <label>
                <span>Document status</span>
                <select value={registerFilter.status} onChange={(event) => updateRegisterFilter({ status: event.target.value })}>
                  <option value="">All statuses</option>
                  <option value="DRAFT">Draft</option>
                  <option value="POSTED">Posted</option>
                  <option value="VOIDED">Voided</option>
                </select>
              </label>
              <label><span>Payment status</span><select value={registerFilter.paymentStatus ?? "ALL"} onChange={(event) => updateRegisterFilter({ paymentStatus: event.target.value as "ALL" | "OPEN" | "PAID" })}>
                <option value="ALL">All</option><option value="OPEN">Open</option><option value="PAID">Paid</option>
              </select></label>
              <label>
                <span>Due state</span>
                <select value={registerFilter.due} onChange={(event) => updateRegisterFilter({ due: event.target.value as SubledgerDueFilter })}>
                  <option value="ALL">All due states</option>
                  <option value="OVERDUE">Overdue open items</option>
                  <option value="DUE_TODAY">Due today</option>
                  <option value="DUE_LATER">Due later</option>
                  <option value="SETTLED">Settled / no balance</option>
                  <option value="NOT_APPLICABLE">Drafts and settlements</option>
                </select>
              </label>
              </div>
              <div className={styles.filterActions}>
                <button className="primary-button" type="submit" disabled={pending}>Apply filters</button>
                <button className="secondary-button" type="button" onClick={resetRegisterFilter} disabled={pending}>Clear filters</button>
              </div>
              <CompactDisclosure className={styles.secondaryFilters} summary={`Date and currency filters${registerFilter.dateFrom || registerFilter.dateTo || registerFilter.currency ? ` · ${registerFilter.dateFrom || "Any start"} – ${registerFilter.dateTo || "Any end"} · ${registerFilter.currency || "All currencies"}` : ""}`} defaultOpen={Boolean(registerFilter.dateFrom || registerFilter.dateTo || registerFilter.currency)}>
                <div className={styles.dateFilters}>
              <label>
                <span>Date from</span>
                <input type="date" value={registerFilter.dateFrom} onChange={(event) => updateRegisterFilter({ dateFrom: event.target.value })} />
              </label>
              <label>
                <span>Date to</span>
                <input type="date" value={registerFilter.dateTo} onChange={(event) => updateRegisterFilter({ dateTo: event.target.value })} />
              </label>

              <label>
                <span>Currency</span>
                <select value={registerFilter.currency} onChange={(event) => updateRegisterFilter({ currency: event.target.value })}>
                  <option value="">All currencies</option>
                  {workspace.currencies.map((currency) => <option key={currency.code} value={currency.code}>{currency.code}</option>)}
                </select>
              </label></div>
              </CompactDisclosure>
            </form>
          </section>

          {workspace.documents.length ? (
            <section className={styles.registerPanel} aria-label={`${businessLabel} and ${settlementLabel} register`}>
              <div className="table-scroll" tabIndex={0}>
                <table>
                  <caption className="sr-only">Filtered {businessLabel} and {settlementLabel} transactions</caption>
                  <thead>
                    <tr>
                      <th scope="col">Number / type</th>
                      <th scope="col">{counterpartyLabel}</th>
                      <th scope="col">Entity</th>
                      <th scope="col">Document / due</th>
                      <th scope="col">Status</th>
                      <th scope="col">Amount / open</th>
                      <th scope="col">Journal</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {workspace.documents.map((document) => {
                      const businessSnapshot = "grossTotal" in document.snapshot ? document.snapshot : null;
                      const settlementSnapshot = "amount" in document.snapshot ? document.snapshot : null;
                      const business = businessSnapshot !== null;
                      const amount = businessSnapshot?.grossTotal ?? settlementSnapshot?.amount ?? "0";
                      const documentDate = subledgerDocumentDate(document);
                      const dueOn = subledgerDocumentDueDate(document);
                      const partiallySettled = document.openStatus === "PARTIALLY_SETTLED" || document.openStatus === "SETTLED";
                      const taxReviewRequired = businessSnapshot?.lines?.some((line) => line.taxDecision.status === "MANUAL_REVIEW_REQUIRED") ?? false;
                      return (
                        <tr id={`source-${document.id}`} key={document.id}>
                          <td className={styles.numberCell}>
                            <strong>{document.sourceNumber}</strong>
                            <small>{document.snapshot.kind.replaceAll("_", " ")} · immutable v{document.version}</small>
                            {document.voidReason && <small>{document.voidReason}</small>}
                          </td>
                          <td className={styles.partyCell}><strong>{document.partyName}</strong></td>
                          <td><span className="code-chip">{document.entityCode}</span></td>
                          <td className={styles.dateCell}>
                            <strong>{documentDate}</strong>
                            <small>{dueOn ? `Due ${dueOn}` : "No due date"}</small>
                          </td>
                          <td className={styles.statusCell}>
                            <StatusPill status={document.status} />
                            {subledgerPaymentStatus(document) && <small>{subledgerPaymentStatus(document)}</small>}
                          </td>
                          <td className={styles.amountCell}>
                            <strong>{displayExactMoney(document.snapshot.currency, amount)}</strong>
                            {businessSnapshot && (
                              <small>
                                Outstanding {document.openAmount === null ? "Not issued" : displayExactMoney(document.snapshot.currency, document.openAmount)} · Tax {displayExactMoney(businessSnapshot.currency, businessSnapshot.taxTotal)}
                              </small>
                            )}
                            {settlementSnapshot && <small>Applied to {settlementSnapshot.allocations.length} {businessLabel}{settlementSnapshot.allocations.length === 1 ? "" : "s"}</small>}
                          </td>
                          <td className={styles.journalCell}>
                            {document.journalId
                              ? <Link href={`/app/journals/${document.journalId}`}>{journalLinkLabel("View entry", document.journalNumber)}</Link>
                              : "Not posted"}
                          </td>
                          <td className={styles.actionsCell}>
                            <div className={styles.rowActions}>
                              <button className="secondary-button compact-button" type="button" onClick={() => viewDocument(document)} disabled={busy || pending}>View details</button>
                              {business && document.status === "DRAFT" && workspace.canManage && <button className="secondary-button compact-button" type="button" onClick={() => openDocument(document)} disabled={busy || pending}>Edit draft</button>}
                              {business && document.status === "DRAFT" && workspace.canPost && !taxReviewRequired && <button className="primary-button compact-button" type="button" onClick={() => void issueDocument(document)} disabled={busy || pending}>Issue</button>}
                              {business && document.status === "DRAFT" && taxReviewRequired && <small>Tax review required before issue</small>}
                              {business && document.snapshot.kind !== "SUPPLIER_CREDIT_NOTE" && document.status === "POSTED" && workspace.canSettle && document.openAmount && isPositiveExactAmount(document.openAmount) && <button className="secondary-button compact-button" type="button" onClick={() => openSettlement(document.snapshot.partyAccountId, document.snapshot.currency)} disabled={busy || pending}>Record {settlementLabel}</button>}
                              {document.status === "POSTED" && workspace.canVoid && <button className="text-danger-button" type="button" onClick={() => prepareVoid(document)} disabled={busy || pending || (business && partiallySettled)}>{business && partiallySettled ? `Reverse ${settlementLabel} first` : "Void"}</button>}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <RegisterPaginationNav
                basePath={workspace.ownerModule === "receivables" ? "/app/receivables/invoices" : "/app/payables/bills"}
                pagination={workspace.pagination}
                parameters={{
                  q: workspace.registerFilter?.search || undefined,
                  entity: workspace.registerFilter?.entityCode ?? "",
                  status: workspace.registerFilter?.status || undefined,
                  paymentStatus: workspace.registerFilter?.paymentStatus === "ALL" ? undefined : workspace.registerFilter?.paymentStatus,
                  currency: workspace.registerFilter?.currency || undefined,
                  dateFrom: workspace.registerFilter?.dateFrom || undefined,
                  dateTo: workspace.registerFilter?.dateTo || undefined,
                  due: workspace.registerFilter?.due === "ALL" ? undefined : workspace.registerFilter?.due,
                }}
              />
            </section>
          ) : (
            <div className={styles.emptyFilter}>
              <EmptyState title="No transactions match these filters">
                Clear or broaden the entity, status, currency, date, due-state, or text filters.
              </EmptyState>
            </div>
          )}
        </>
      ) : (
        <EmptyState title={`No ${businessLabel}s or ${settlementLabel}s found`}>
          {workspace.canManage ? `Create the first ${businessLabel} draft for this organization.` : "No current source documents match the search."}
        </EmptyState>
      )}
    </>
  );
}
