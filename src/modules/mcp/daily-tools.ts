import { applySupplierCredit, applySupplierCreditSchema } from "@/modules/subledger/supplier-credit-application";
import { loadCloseChecklistWorkspace, inspectCloseInstance, saveCloseTemplate, saveCloseTemplateSchema, createCloseInstance, createCloseInstanceSchema, commandCloseTask, commandCloseTaskSchema, carryCloseTask, carryCloseTaskSchema, listCloseNotifications, configureCloseNotifications, closeNotificationSchema, acknowledgeCloseNotice, acknowledgeCloseNoticeSchema, closeInstanceQuerySchema } from "@/modules/close/checklist-service";
import { commandProvisionAssumptions, provisionAssumptionCommandSchema, saveProvisionCalculation, provisionCalculationSchema, commandProvisionEvent, provisionEventSchema, previewProvision, provisionPreviewSchema, listProvisions } from "@/modules/tax/provision-service";
import { commandTaxDraft, taxDraftCommandSchema, listTaxDrafts } from "@/modules/tax/draft-service";
import { commandTaxWorkpaperControl, taxWorkpaperControlSchema, previewTaxWorkpaperControl, listDeletedTaxWorkpapers } from "@/modules/tax/workpaper-controls";
import { taxFilingReadinessSchema } from "@/modules/tax/filing-readiness";
import { mcpTaxFilingWorkspace } from "./tax-filing-capabilities";
import "server-only";
import { openItemCursorSchema } from "@/modules/subledger/ar-ap-open-items";
import { BOOKING_MCP_TOOLS } from "./booking-tools";
import { EVIDENCE_MCP_TOOLS } from "./evidence-tools";

import { z } from "zod";
import { validateSettlementFunding } from "@/modules/subledger/settlement-funding";
import { PERMISSIONS } from "@/modules/identity/permissions";
import { actorHasActivePermission } from "@/modules/identity/authorization";
import { withTenantTransaction } from "@/db/transaction";
import { createManualJournal, reversePostedJournal } from "@/modules/ledger/journal-service";
import {
  deleteJournal,
  journalAdministrativeCommandSchema,
  unpostJournal,
} from "@/modules/ledger/journal-administration-service";
import { postJournal } from "@/modules/ledger/posting-service";
import { approveSubmittedJournal, submitJournalForApproval, withdrawSubmittedJournal, rejectSubmittedJournal, recoverJournalSchema } from "@/modules/ledger/journal-workflow-service";
import { journalFilterInputSchema } from "@/modules/ledger/journal-register-filters";
import { JOURNAL_WORKFLOW_TOOL_POLICIES, mcpJournalWorkflow, readMcpJournal, refreshedJournalTransition } from "./journal-workflow";
import {
  loadManualJournalOptions,
  loadTenantJournalWorkspace,
} from "@/modules/ledger/tenant-workspace";
import {
  balanceSheetRows,
  loadAccountInquiry,
  loadAccountingOverview,
  loadReportDimensions,
  loadTaxDeterminations,
  loadTrialBalance,
  profitAndLossRows,
  resolveReportSelection,
} from "@/modules/reporting/tenant-reporting";
import {
  loadMonthlyProfitAndLoss,
  monthlyReportAsOfDate,
  monthlyReportSelectionInput,
} from "@/modules/reporting/monthly-profit-and-loss";
import {
  createBusinessDocumentDraft,
  editBusinessDocumentDraft,
  getCurrentSubledgerDocument,
  issueBusinessDocument,
  listPayableOpenItems,
  listReceivableOpenItems,
  listCurrentSubledgerDocuments,
  recordCustomerReceiptOrSupplierPayment,
  voidIssuedBusinessDocument,
  voidSettlementAndReverseAllocations,
} from "@/modules/subledger/ar-ap-service";
import {
  createBusinessDocumentSchema,
  editBusinessDocumentSchema,
  issueBusinessDocumentSchema,
  validateEditBusinessDocumentFxMode,
  recordSettlementSchema,
  voidBusinessDocumentSchema,
  voidSettlementSchema,
} from "@/modules/subledger/document-model";
import { loadBankingWorkspace } from "@/modules/banking/banking-workspace";
import {
  bankCutoverCommitSchema,
  bankCutoverDeactivationSchema,
  bankCutoverListSchema,
  bankCutoverPreviewSchema,
  bankCutoverRevisionSchema,
  commitBankAccountCutover,
  deactivateBankAccountCutover,
  listBankAccountCutovers,
  previewBankAccountCutover,
  reviseBankAccountCutover,
} from "@/modules/banking/cutover-service";
import {
  commitBankAccountingProposal,
  commitBankAccountingProposalSchema,
  decideBankAccountingProposal,
  decideBankAccountingProposalSchema,
  getBankAccountingProposal,
  getBankAccountingProposalSchema,
  listBankAccountingProposals,
  prepareBankAccountingProposal,
  prepareBankAccountingProposalSchema,
} from "@/modules/banking/proposal-service";
import {
  createTaxFiling,
  createTaxFilingSchema,
  correctTaxFilingConfiguration,
  correctTaxFilingConfigurationSchema,
  previewTaxFilingConfigurationCorrection,
  saveTaxFilingConfiguration,
  saveTaxFilingConfigurationSchema,
  taxFilingConfigurationCorrectionProposalSchema,
  setTaxFilingCanonical,
  setTaxFilingCanonicalSchema,
  transitionTaxFilingLifecycle,
  transitionTaxFilingLifecycleSchema,
} from "@/modules/tax/filing-service";
import { loadTaxFilingWorkspace, previewTaxFilingConfigurationDependencies, previewTaxFilingReadiness } from "@/modules/tax/filing-workspace";
import {
  exportTaxFilingWorkpaper,
  listTaxFilingWorkpapers,
  previewTaxFilingExport,
  taxFilingExportPreviewSchema,
  taxFilingExportSchema,
  taxFilingWorkpaperListSchema,
} from "@/modules/tax/filing-export";
import {
  createBankMatchAllocation,
  createBankReconciliation,
  syncSimpleFin,
  transitionBankReconciliation,
  voidBankMatchAllocation,
} from "@/modules/banking/banking-service";
import { mcpMutationContext } from "./oauth-store";
import { mutationContext } from "@/modules/workspace/write-policy";
import { attemptAutomaticInvoiceDelivery } from "@/modules/email/outbound";
import { defineMcpTool, type McpToolDefinition, type McpToolRuntime } from "./tool-types";

const emptySchema = z.object({}).strict();
const accountingContextSchema = z.object({
  accountingDate: z.iso.date().optional(),
}).strict();
const exactAmountSchema = z.string().trim().regex(/^\d+(?:\.\d{1,9})?$/);
const journalLineSchema = z.object({
  accountCombinationId: z.uuid(),
  debitFunctional: exactAmountSchema,
  creditFunctional: exactAmountSchema,
  transactionCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
  debitTransaction: exactAmountSchema,
  creditTransaction: exactAmountSchema,
  fxRate: z.string().trim().regex(/^\d+(?:\.\d{1,18})?$/),
  fxRateSource: z.string().trim().min(1).max(100),
  fxRateEffectiveAt: z.iso.datetime({ offset: true }),
  memo: z.string().trim().max(500).optional(),
}).strict();
const createJournalSchema = z.object({
  ledgerId: z.uuid(),
  legalEntityId: z.uuid(),
  periodId: z.uuid(),
  accountingDate: z.iso.date(),
  purpose: z.enum(["ROUTINE", "ADJUSTING", "OPENING", "CLOSING", "REVALUATION", "TAX_ADJUSTMENT"]),
  description: z.string().trim().min(1).max(500),
  idempotencyKey: z.string().trim().min(1).max(200),
  lines: z.array(journalLineSchema).min(2).max(200),
}).strict();

const reportSelectionSchema = z.object({
  entityId: z.uuid().optional(),
  basis: z.enum(["period", "date"]).default("period"),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  fromPeriodId: z.uuid().optional(),
  toPeriodId: z.uuid().optional(),
  accountId: z.uuid().optional(),
  accountCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/).optional(),
  segmentFilters: z.record(z.string(), z.string().trim().min(1).max(50)).optional(),
}).strict();

async function reportSelection(args: z.output<typeof reportSelectionSchema>, runtime: McpToolRuntime) {
  const dimensions = await loadReportDimensions(runtime.sessionPrincipal);
  const selection = resolveReportSelection(dimensions, {
    entity: args.entityId,
    basis: args.basis,
    from: args.from,
    to: args.to,
    fromPeriod: args.fromPeriodId,
    toPeriod: args.toPeriodId,
    account: args.accountId,
    accountCode: args.accountCode,
    segmentFilters: args.segmentFilters,
  });
  if (!selection) throw new Error("No active legal entity and primary ledger are available for reporting");
  return selection;
}

const createDocumentInput = createBusinessDocumentSchema.omit({ kind: true });
const editDocumentInput = z.object(editBusinessDocumentSchema.shape)
  .strict()
  .omit({ kind: true })
  .superRefine(validateEditBusinessDocumentFxMode);
const issueDocumentInput = issueBusinessDocumentSchema.omit({ kind: true });
const voidDocumentInput = voidBusinessDocumentSchema.omit({ kind: true });
const settlementInput = z.object(recordSettlementSchema.shape).omit({ kind: true }).strict().superRefine(validateSettlementFunding);
const voidSettlementInput = voidSettlementSchema.omit({ kind: true });

function createDocumentTool(input: Readonly<{
  name: string;
  title: string;
  description: string;
  kind: "SALES_INVOICE" | "SUPPLIER_BILL" | "SUPPLIER_CREDIT_NOTE";
  permission: typeof PERMISSIONS.manageReceivables | typeof PERMISSIONS.managePayables;
}>): McpToolDefinition {
  return defineMcpTool({
    policy: { name: input.name, group: "DAILY", access: "WRITE", permission: input.permission },
    title: input.title,
    description: input.description,
    inputSchema: createDocumentInput,
    invoke: (args, runtime) => createBusinessDocumentDraft({
      context: mcpMutationContext(runtime.principal, runtime.requestId, args.description),
      ...args,
      kind: input.kind,
    }),
  });
}

function editDocumentTool(input: Readonly<{
  name: string;
  title: string;
  description: string;
  kind: "SALES_INVOICE" | "SUPPLIER_BILL" | "SUPPLIER_CREDIT_NOTE";
  permission: typeof PERMISSIONS.manageReceivables | typeof PERMISSIONS.managePayables;
}>): McpToolDefinition {
  return defineMcpTool({
    policy: { name: input.name, group: "DAILY", access: "WRITE", permission: input.permission },
    title: input.title,
    description: input.description,
    inputSchema: editDocumentInput,
    invoke: (args, runtime) => editBusinessDocumentDraft({
      context: mcpMutationContext(runtime.principal, runtime.requestId, args.description),
      ...args,
      kind: input.kind,
    }),
  });
}

function issueDocumentTool(input: Readonly<{
  name: string;
  title: string;
  description: string;
  kind: "SALES_INVOICE" | "SUPPLIER_BILL" | "SUPPLIER_CREDIT_NOTE";
  permission: typeof PERMISSIONS.postReceivables | typeof PERMISSIONS.postPayables;
}>): McpToolDefinition {
  return defineMcpTool({
    policy: { name: input.name, group: "DAILY", access: "WRITE", permission: input.permission },
    title: input.title,
    description: input.description,
    inputSchema: issueDocumentInput,
    invoke: async (args, runtime) => {
      const context = mcpMutationContext(runtime.principal, runtime.requestId, `Issue ${input.kind.toLowerCase()}`);
      const issued = await issueBusinessDocument({ context, ...args, kind: input.kind });
      if (input.kind !== "SALES_INVOICE") return issued;
      const automaticDelivery = await attemptAutomaticInvoiceDelivery(context, issued.document);
      return { ...issued, automaticDelivery };
    },
  });
}

function voidDocumentTool(input: Readonly<{
  name: string;
  title: string;
  description: string;
  kind: "SALES_INVOICE" | "SUPPLIER_BILL" | "SUPPLIER_CREDIT_NOTE";
  permission: typeof PERMISSIONS.voidReceivables | typeof PERMISSIONS.voidPayables;
}>): McpToolDefinition {
  return defineMcpTool({
    policy: { name: input.name, group: "DAILY", access: "WRITE", permission: input.permission },
    title: input.title,
    description: input.description,
    inputSchema: voidDocumentInput,
    destructive: true,
    invoke: (args, runtime) => voidIssuedBusinessDocument({
      context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason),
      ...args,
      kind: input.kind,
    }),
  });
}

function settlementTool(input: Readonly<{
  name: string;
  title: string;
  description: string;
  kind: "CUSTOMER_RECEIPT" | "SUPPLIER_PAYMENT";
  permission: typeof PERMISSIONS.settleReceivables | typeof PERMISSIONS.settlePayables;
}>): McpToolDefinition {
  return defineMcpTool({
    policy: { name: input.name, group: "DAILY", access: "WRITE", permission: input.permission },
    title: input.title,
    description: input.description,
    inputSchema: settlementInput,
    invoke: (args, runtime) => recordCustomerReceiptOrSupplierPayment({
      context: mcpMutationContext(runtime.principal, runtime.requestId, args.description),
      ...args,
      kind: input.kind,
    }),
  });
}

function voidSettlementTool(input: Readonly<{
  name: string;
  title: string;
  description: string;
  kind: "CUSTOMER_RECEIPT" | "SUPPLIER_PAYMENT";
  permission: typeof PERMISSIONS.voidReceivables | typeof PERMISSIONS.voidPayables;
}>): McpToolDefinition {
  return defineMcpTool({
    policy: { name: input.name, group: "DAILY", access: "WRITE", permission: input.permission },
    title: input.title,
    description: input.description,
    inputSchema: voidSettlementInput,
    destructive: true,
    invoke: (args, runtime) => voidSettlementAndReverseAllocations({
      context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason),
      ...args,
      kind: input.kind,
    }),
  });
}

export const DAILY_MCP_TOOLS: readonly McpToolDefinition[] = [

  defineMcpTool({policy:{name:"finlynq_daily_list_close_checklists",group:"DAILY",access:"READ",permission:PERMISSIONS.readMcpLedger},title:"List persistent close checklists",description:"Read tenant templates, instances, period scope and available management permission. No side effects.",inputSchema:z.object({}).strict(),invoke:(_args,runtime)=>loadCloseChecklistWorkspace(runtime.sessionPrincipal)}),
  defineMcpTool({policy:{name:"finlynq_daily_preview_close_checklist",group:"DAILY",access:"READ",permission:PERMISSIONS.readMcpLedger},title:"Inspect current close readiness",description:"Read source stages, versions, fingerprints, blockers, dependencies, owner/reviewer evidence and carry-forward origins. Failed source reads are unknown, not complete. No posting or period transitions.",inputSchema:closeInstanceQuerySchema,invoke:(args,runtime)=>inspectCloseInstance(runtime.sessionPrincipal,args.instanceId)}),
  defineMcpTool({policy:{name:"finlynq_daily_list_close_notifications",group:"DAILY",access:"READ",permission:PERMISSIONS.readMcpLedger},title:"Read opted-in close notices",description:"Read only current recipient in-app due, overdue and blocker notices. Disabled until explicitly configured. Acknowledged unchanged notices are deduplicated. No outbound delivery.",inputSchema:closeInstanceQuerySchema,invoke:(args,runtime)=>listCloseNotifications(runtime.sessionPrincipal,args.instanceId)}),
  defineMcpTool({policy:{name:"finlynq_daily_save_close_template",group:"DAILY",access:"WRITE",permission:PERMISSIONS.closePeriod},title:"Save a close template revision",description:"Append a template with the required source checks and an acyclic prerequisite graph. Existing period instances retain their original revision.",inputSchema:saveCloseTemplateSchema,idempotent:true,invoke:(args,runtime)=>saveCloseTemplate({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_create_close_instance",group:"DAILY",access:"WRITE",permission:PERMISSIONS.closePeriod},title:"Start or resume a period checklist",description:"Create one immutable scoped instance per period, or resume the existing instance. Never generates journals or changes period state.",inputSchema:createCloseInstanceSchema,idempotent:true,invoke:(args,runtime)=>createCloseInstance({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_manage_close_task",group:"DAILY",access:"WRITE",permission:PERMISSIONS.closePeriod},title:"Update, review or complete a close task",description:"Versioned ownership, due dates and evidence. Assigned reviewer must inspect exact source hash. Completion requires fresh reviewed sources and completed prerequisites. Explicit not-applicable exceptions retain their reasons.",inputSchema:commandCloseTaskSchema,idempotent:true,invoke:(args,runtime)=>commandCloseTask({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_carry_close_task",group:"DAILY",access:"WRITE",permission:PERMISSIONS.closePeriod},title:"Carry unresolved close work forward",description:"Explicitly link an unresolved task to a later period in the same ledger. Retain its original source period and history without copying completion or changing accounting dates.",inputSchema:carryCloseTaskSchema,idempotent:true,invoke:(args,runtime)=>carryCloseTask({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_configure_close_notifications",group:"DAILY",access:"WRITE",permission:PERMISSIONS.closePeriod},title:"Opt in to in-app close notices",description:"Configure your own due, overdue and blocker notices. In-app only, disabled by default; no email or chat outreach.",inputSchema:closeNotificationSchema,idempotent:true,invoke:(args,runtime)=>configureCloseNotifications({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_acknowledge_close_notice",group:"DAILY",access:"WRITE",permission:PERMISSIONS.closePeriod},title:"Acknowledge a pending close notice",description:"Record a recipient acknowledgement of an exact current notice, with replay protection.",inputSchema:acknowledgeCloseNoticeSchema,idempotent:true,invoke:(args,runtime)=>acknowledgeCloseNotice({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_list_income_tax_provisions",group:"DAILY",access:"READ",permission:PERMISSIONS.readTax},title:"List income-tax provision evidence",description:"List immutable assumptions, calculation snapshots, review events and generated-journal lineage in the current organization. No automatic posting, filing or payment.",inputSchema:z.object({}).strict(),invoke:(_args,runtime)=>listProvisions(runtime.sessionPrincipal)}),
  defineMcpTool({policy:{name:"finlynq_daily_preview_income_tax_provision",group:"DAILY",access:"READ",permission:PERMISSIONS.readTax},title:"Preview current-tax provision",description:"Read exact posted YTD book income, tax-expense exclusions, book-to-tax adjustments, reviewed CCA sources, explicit enacted rule versions, prior provisions, separate liability roll-forward and blockers. No rate or eligibility defaults.",inputSchema:provisionPreviewSchema,invoke:(args,runtime)=>previewProvision(runtime.sessionPrincipal,args)}),
  defineMcpTool({policy:{name:"finlynq_daily_configure_income_tax_provision",group:"DAILY",access:"WRITE",permission:PERMISSIONS.manageTaxFilingConfiguration},title:"Save or review provision assumptions",description:"SAVE appends DRAFT assumptions. REVIEW requires their exact current inputs. Explicit jurisdiction, eligibility, tax-year rule sources/effective dates, account mappings and journal classifications are required for readiness. Edits invalidate earlier calculation review.",inputSchema:provisionAssumptionCommandSchema,idempotent:true,invoke:(args,runtime)=>commandProvisionAssumptions({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_calculate_income_tax_provision",group:"DAILY",access:"WRITE",permission:PERMISSIONS.prepareTaxFilings},title:"Save current-tax provision calculation",description:"Freeze exact current posted ledger sources and reviewed assumption versions. Blocked calculations remain inspectable. Identical source fingerprints reuse the existing snapshot.",inputSchema:provisionCalculationSchema,idempotent:true,invoke:(args,runtime)=>saveProvisionCalculation({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),
  defineMcpTool({policy:{name:"finlynq_daily_review_or_draft_income_tax_provision",group:"DAILY",access:"WRITE",permission:PERMISSIONS.prepareTaxFilings},title:"Review provision or generate its unposted journal",description:"REVIEW requires current ready sources. DRAFT additionally requires ledger.journal.draft, an exact review, writable period and no outstanding provision draft. Zero amounts record no-entry decisions. Nonzero adjustments create balanced unposted journals even under AUTO_POST. Replays return the original generation. Posting remains separate and rejects stale sources.",inputSchema:provisionEventSchema,idempotent:true,invoke:(args,runtime)=>commandProvisionEvent({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"})}),

  defineMcpTool({ policy:{name:"finlynq_daily_list_tax_drafts",group:"DAILY",access:"READ",permission:PERMISSIONS.readTax},
    title:"List tax drafts and review locks", description:"List latest immutable input revisions, review hashes, reviewer/time, correction lineage and locked results. Approval is distinct from configuration activation, external filing and accounting-period locks.",
    inputSchema:z.object({}).strict(), invoke:(_args,runtime)=>listTaxDrafts(runtime.sessionPrincipal) }),
  defineMcpTool({ policy:{name:"finlynq_daily_command_tax_mapping_draft",group:"DAILY",access:"WRITE",permission:PERMISSIONS.manageTaxMappings},
    title:"Save, review or lock a tax mapping draft", description:"SAVE stores versioned complete inputs without activation. REVIEW captures the exact diff, scope, dates and dependency warnings. LOCK requires the reviewed hash and commits that exact version atomically. Edits invalidate review. DISCARD/RESTORE are recoverable before lock; CORRECT creates lineage from a locked original. Does not post, pay or transmit returns.",
    inputSchema:taxDraftCommandSchema.extend({kind:z.literal("MAPPING")}),idempotent:true,
    invoke:(args,runtime)=>commandTaxDraft({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"}) }),
  defineMcpTool({ policy:{name:"finlynq_daily_command_tax_configuration_draft",group:"DAILY",access:"WRITE",permission:PERMISSIONS.manageTaxFilingConfiguration},
    title:"Save, review or lock a tax configuration draft", description:"SAVE stores versioned complete inputs without activation. REVIEW captures the exact diff, scope, dates and dependency warnings. LOCK requires the reviewed hash and commits that exact version atomically. Edits invalidate review. DISCARD/RESTORE are recoverable before lock; CORRECT creates lineage from a locked original. Does not post, pay or transmit returns.",
    inputSchema:taxDraftCommandSchema.extend({kind:z.literal("CONFIGURATION")}),idempotent:true,
    invoke:(args,runtime)=>commandTaxDraft({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"}) }),
  defineMcpTool({ policy:{name:"finlynq_daily_command_tax_workpaper_draft",group:"DAILY",access:"WRITE",permission:PERMISSIONS.prepareTaxFilings},
    title:"Save, review or lock a tax workpaper draft", description:"SAVE stores versioned complete inputs without activation. REVIEW captures the exact diff, scope, dates and dependency warnings. LOCK requires the reviewed hash and commits that exact version atomically. Edits invalidate review. DISCARD/RESTORE are recoverable before lock; CORRECT creates lineage from a locked original. Does not post, pay or transmit returns.",
    inputSchema:taxDraftCommandSchema.extend({kind:z.literal("WORKPAPER")}),idempotent:true,
    invoke:(args,runtime)=>commandTaxDraft({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"}) }),
  defineMcpTool({ policy:{name:"finlynq_daily_preview_tax_workpaper_control",group:"DAILY",access:"READ",permission:PERMISSIONS.readTax},
    title:"Inspect tax report and Trash access",description:"Read the exact UUID, scope, frozen versions, review/lock/export history, dependencies and current owner-only Trash capability. Owners may recoverably delete historical, reviewed, locked and referenced reports.",
    inputSchema:z.object({filingId:z.uuid()}).strict(),invoke:(args,runtime)=>previewTaxWorkpaperControl(runtime.sessionPrincipal,args.filingId) }),
  defineMcpTool({ policy:{name:"finlynq_daily_control_tax_workpaper",group:"DAILY",access:"WRITE",permission:PERMISSIONS.manageTaxFilingCanonical},
    title:"Review, lock, move tax report to Trash or restore",description:"Requires exact preview hash, expected version and confirmation ACTION UUID. DELETE and RESTORE require a live organization OWNER role in addition to tax.filing.canonical.manage. Owners may move any tax report, including historical, reviewed, locked or referenced history, to recoverable Trash. Saved contents, history and existing links remain restorable. No permanent deletion, posting, payment or external filing.",
    inputSchema:taxWorkpaperControlSchema,idempotent:true,invoke:(args,runtime)=>commandTaxWorkpaperControl({...args,principal:runtime.sessionPrincipal,requestId:runtime.requestId,sourceSurface:"MCP"}) }),
  defineMcpTool({ policy:{name:"finlynq_daily_list_deleted_tax_workpapers",group:"DAILY",access:"READ",permission:PERMISSIONS.readTax},
    title:"List tax report Trash",description:"List recoverably deleted tax reports with the same record IDs for preview and owner-only restoration.",
    inputSchema:z.object({}).strict(),invoke:(_args,runtime)=>listDeletedTaxWorkpapers(runtime.sessionPrincipal) }),

  defineMcpTool({
    policy: { name: "finlynq_daily_get_agent_approval_policy", group: "DAILY", access: "READ", permissionsAny: [PERMISSIONS.readMcpLedger, PERMISSIONS.approveJournal, PERMISSIONS.postJournal] },
    title: "Check owner authorization for agent journal self-approval",
    description: "Show whether the owner has enabled journal self-approval for all MCP connections. Normal live role permissions and connection write controls still apply. This setting never approves a journal by itself.",
    inputSchema: z.object({}).strict(),
    invoke: (_args, runtime) => ({
      enabled: runtime.snapshot.agentSelfApprovalEnabled === true,
      scope: "ALL_MCP_CONNECTIONS",
      actorHasApprovalPermission: runtime.snapshot.permissions.has(PERMISSIONS.approveJournal),
      actorHasPostingPermission: runtime.snapshot.permissions.has(PERMISSIONS.postJournal),
    }),
  }),
  ...EVIDENCE_MCP_TOOLS,
  ...BOOKING_MCP_TOOLS,
  defineMcpTool({
    policy: { name: "finlynq_daily_get_accounting_context", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Get accounting entry context",
    description: "Use before creating a journal or AR/AP document. Returns allowed entities, ledgers, open periods, functional currencies, and tenant-owned account combinations with effective dates and validity on the requested accounting date.",
    inputSchema: accountingContextSchema,
    invoke: (args, runtime) => loadManualJournalOptions(
      runtime.sessionPrincipal,
      args.accountingDate,
    ),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_journals", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "List journals",
    description: "Find journals by text, entity, and structured filters before pagination. Returns exact content hashes, approval versions, posting policy, and connection-aware workflow actions with stable disabled reasons. Amount filters use functional-currency journal totals.",
    inputSchema: z.object({ search: z.string().trim().max(100).default(""), entityId: z.uuid().nullable().default(null), page: z.number().int().min(1).max(10000).default(1), filters: journalFilterInputSchema.optional() }).strict(),
    invoke: async (args, runtime) => {
      const workspace = await loadTenantJournalWorkspace(runtime.sessionPrincipal, args.search, args.entityId, args.page, args.filters);
      return { ...workspace, journals: workspace.journals.map((journal) => {
        const workflow = mcpJournalWorkflow(journal.workflow, runtime.snapshot);
        return { ...journal, workflow, canPost: workflow?.actions.post.allowed === true };
      }) };
    },
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_get_journal", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Get journal details",
    description: "Get one journal header, lines, exact frozen content hash and approval version, posting policy, and authorized next actions. SUBMITTED journals need independent approval even under AUTO_POST; eligible creators may withdraw, and independent approvers may reject for correction. Disabled reasons explain the next step.",
    inputSchema: z.object({ journalId: z.uuid() }).strict(),
    invoke: (args, runtime) => readMcpJournal(runtime, args.journalId),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_create_journal", group: "DAILY", access: "WRITE", permission: PERMISSIONS.draftJournal },
    title: "Create balanced journal draft",
    description: "Create an idempotent manual general-ledger draft. Debit and credit values are exact decimal strings and must balance in functional currency; use account-combination IDs from the accounting context tool.",
    inputSchema: createJournalSchema,
    invoke: (args, runtime) => createManualJournal({ context: mcpMutationContext(runtime.principal, runtime.requestId, args.description), ...args, origin: "MCP" }),
  }),
  defineMcpTool({
    policy: JOURNAL_WORKFLOW_TOOL_POLICIES.submit,
    title: "Submit journal for approval",
    description: "Freeze a manual journal draft for independent approval. Read workflow actions first: AUTO_POST does not bypass an existing submission. Supply the content hash from the current journal read; the response includes refreshed state and actions.",
    inputSchema: z.object({ journalId: z.uuid(), expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/i).optional() }).strict(),
    idempotent: true,
    invoke: async (args, runtime) => refreshedJournalTransition(runtime, await submitJournalForApproval({ context: mcpMutationContext(runtime.principal, runtime.requestId, "Submit journal for approval"), ...args })),
  }),
  defineMcpTool({
    policy: JOURNAL_WORKFLOW_TOOL_POLICIES.approve,
    title: "Approve submitted journal",
    description: "Approve the exact frozen journal version. The creator may approve only while the organization owner has enabled MCP agent self-approval. Supply both the frozen content hash and approval version; all normal permissions and validations remain in force.",
    inputSchema: z.object({ journalId: z.uuid(), expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/i), expectedApprovalVersion: z.number().int().positive(), reason: z.string().trim().min(5).max(500) }).strict(),
    idempotent: true,
    invoke: async (args, runtime) => refreshedJournalTransition(runtime, await approveSubmittedJournal({ context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason), ...args })),
  }),
  defineMcpTool({
    policy: JOURNAL_WORKFLOW_TOOL_POLICIES.post,
    title: "Post journal",
    description: "Post a manual ledger journal using FinLynQ's balance, period, account, workflow, permission, and content-hash controls. This creates permanent accounting history. expectedApprovalVersion from the journal read is required when posting an approved version.",
    inputSchema: z.object({ journalId: z.uuid(), expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/i), expectedApprovalVersion: z.number().int().positive().optional(), reason: z.string().trim().min(5).max(500) }).strict(),
    idempotent: true,
    invoke: async (args, runtime) => refreshedJournalTransition(runtime, await postJournal({ context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason), journalId: args.journalId, expectedContentHash: args.expectedContentHash, expectedApprovalVersion: args.expectedApprovalVersion })),
  }),
  ...(["withdraw", "reject"] as const).map((action) => defineMcpTool({
    policy: JOURNAL_WORKFLOW_TOOL_POLICIES[action],
    title: action === "withdraw" ? "Withdraw submitted journal" : "Reject submitted journal for correction",
    description: action === "withdraw"
      ? "Creator-only withdrawal of the exact frozen submitted journal back to draft, preserving its original ID, asset-schedule linkage, and immutable audit trail. Requires submit permission, frozen hash and approval version, permanent reason, and a unique idempotency key. Closed periods and accounting dependencies fail closed. Returns refreshed state and actions."
      : "An independent approver can reject the exact frozen submission back to draft for correction. Preserves the original journal, asset-schedule linkage, and immutable audit trail. Requires approval permission, frozen hash and approval version, permanent reason, and a unique idempotency key. Self-rejection, closed periods, and dependencies fail closed. Returns refreshed state and actions.",
    inputSchema: recoverJournalSchema,
    idempotent: true,
    destructive: true,
    invoke: async (args, runtime) => refreshedJournalTransition(runtime, await
      (action === "withdraw" ? withdrawSubmittedJournal : rejectSubmittedJournal)({
        context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason),
        ...args,
      })),
  })),
  defineMcpTool({
    policy: { name: "finlynq_daily_reverse_journal", group: "DAILY", access: "WRITE", permission: PERMISSIONS.reverseJournal },
    title: "Reverse posted journal",
    description: "Create and post a linked full reversal for a posted manual journal. Posted history is never edited or deleted.",
    inputSchema: z.object({ originalJournalId: z.uuid(), periodId: z.uuid(), accountingDate: z.iso.date(), description: z.string().trim().min(1).max(500), reason: z.string().trim().min(5).max(500), idempotencyKey: z.string().trim().min(1).max(200) }).strict(),
    destructive: true,
    invoke: (args, runtime) => reversePostedJournal({ context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason), ...args }),
  }),
  defineMcpTool({
    policy: {
      name: "finlynq_daily_unpost_journal",
      group: "DAILY",
      access: "WRITE",
      permission: PERMISSIONS.administerJournal,
      mfaRequirement: "REQUIRED",
    },
    title: "Owner: unpost eligible journal",
    description: "Owner-only, MFA-backed correction that returns an eligible posted manual journal to draft without deleting its journal or audit evidence. Requires a permanent reason, confirmation under the connection write policy, and an idempotency key; dependencies and closed periods fail closed.",
    inputSchema: journalAdministrativeCommandSchema,
    destructive: true,
    idempotent: true,
    invoke: (args, runtime) => unpostJournal({
      context: mutationContext(runtime.sessionPrincipal, runtime.requestId, {
        reason: args.reason,
        sourceSurface: "MCP",
      }),
      ...args,
    }),
  }),
  defineMcpTool({
    policy: {
      name: "finlynq_daily_delete_journal",
      group: "DAILY",
      access: "WRITE",
      permission: PERMISSIONS.administerJournal,
      mfaRequirement: "REQUIRED",
    },
    title: "Owner: delete eligible journal",
    description: "Owner-only, MFA-backed correction that tombstones an eligible manual draft while retaining journal lines and permanent audit evidence. Posted journals must be unposted first. Requires a permanent reason, confirmation under the connection write policy, and an idempotency key; all dependencies fail closed.",
    inputSchema: journalAdministrativeCommandSchema,
    destructive: true,
    idempotent: true,
    invoke: (args, runtime) => deleteJournal({
      context: mutationContext(runtime.sessionPrincipal, runtime.requestId, {
        reason: args.reason,
        sourceSurface: "MCP",
      }),
      ...args,
    }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_get_source_tax_review_access", group: "DAILY", access: "READ",
      permission: PERMISSIONS.readPayables },
    title: "Check source-tax review access",
    description: "Check whether the current member can approve a supplier bill's exact source-tax treatment. An unreviewed sourceTaxOverride can be saved as a DRAFT with payables.manage. Review requires tax.determinations.override; posting also requires the normal payables and journal permissions. The result is advisory and every write rechecks live permissions.",
    inputSchema: emptySchema,
    invoke: async (_args, runtime) => {
      const context = mcpMutationContext(runtime.principal, runtime.requestId);
      const canReview = await withTenantTransaction(context, (client) => actorHasActivePermission(client, {
        organizationId: context.organizationId, actorId: context.actorId,
        permission: PERMISSIONS.overrideTaxDeterminations,
      }));
      return { canReview, requiredPermission: PERMISSIONS.overrideTaxDeterminations,
        handoff: canReview
          ? "Review the current supplier-bill draft and its evidence, then edit its exact current version with sourceTaxOverride.reviewedTreatment."
          : "Save the exact unreviewed draft and ask a member with tax.determinations.override to review its current version and evidence." };
    },
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_documents", group: "DAILY", access: "READ", permissionsAny: [PERMISSIONS.readReceivables, PERMISSIONS.readPayables] },
    title: "List invoices or bills",
    description: "List current sales invoices or supplier bills. Choose receivables or payables explicitly; results include immutable versions, status, snapshots, and content hashes.",
    inputSchema: z.object({ module: z.enum(["receivables", "payables"]), statuses: z.array(z.enum(["DRAFT", "POSTED", "VOIDED"])).min(1).optional(), limit: z.number().int().min(1).max(500).default(100) }).strict(),
    invoke: (args, runtime) => {
      const required = args.module === "receivables" ? PERMISSIONS.readReceivables : PERMISSIONS.readPayables;
      if (!runtime.snapshot.permissions.has(required)) throw new Error(`${args.module} read permission is required`);
      return listCurrentSubledgerDocuments({ context: mcpMutationContext(runtime.principal, runtime.requestId), ownerModule: args.module, statuses: args.statuses, limit: args.limit });
    },
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_get_document", group: "DAILY", access: "READ", permissionsAny: [PERMISSIONS.readReceivables, PERMISSIONS.readPayables] },
    title: "Get invoice, bill, receipt, or payment",
    description: "Get the current immutable version of one AR or AP source document by document kind and source number.",
    inputSchema: z.object({ kind: z.enum(["SALES_INVOICE", "SUPPLIER_BILL", "CUSTOMER_RECEIPT", "SUPPLIER_PAYMENT", "SUPPLIER_CREDIT_NOTE", "SUPPLIER_CREDIT_APPLICATION"]), sourceNumber: z.string().trim().min(1).max(80) }).strict(),
    invoke: (args, runtime) => {
      const receivable = args.kind === "SALES_INVOICE" || args.kind === "CUSTOMER_RECEIPT";
      const permission = receivable ? PERMISSIONS.readReceivables : PERMISSIONS.readPayables;
      if (!runtime.snapshot.permissions.has(permission)) throw new Error(`${receivable ? "Receivables" : "Payables"} read permission is required`);
      return getCurrentSubledgerDocument({
        context: mcpMutationContext(runtime.principal, runtime.requestId),
        ownerModule: receivable ? "receivables" : "payables",
        sourceType: args.kind === "SALES_INVOICE" ? "receivables.sales-invoice"
          : args.kind === "SUPPLIER_BILL" ? "payables.supplier-bill"
            : args.kind === "SUPPLIER_CREDIT_NOTE" ? "payables.supplier-credit-note"
            : args.kind === "SUPPLIER_CREDIT_APPLICATION" ? "payables.supplier-credit-application"
            : args.kind === "CUSTOMER_RECEIPT" ? "receivables.customer-receipt" : "payables.supplier-payment",
        sourceNumber: args.sourceNumber,
      });
    },
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_receivable_open_items", group: "DAILY", access: "READ", permission: PERMISSIONS.readReceivables },
    title: "List receivable open items",
    description: "Find tenant-owned posted sales-invoice open items and their exact customer-receipt allocation IDs. Results include current source-document ID/version, customer party account, control account combination, original, allocated and remaining exact amounts, dates, currency, entity, ledger and settlement status. Open and partially settled items are returned by default; use statuses to request closed history. Page with after={dueDate, sourceNumber, openItemId} from the last returned row, retaining the same filters; an empty page ends the scan. asOfDate reconstructs issue, allocation and reversal balances through that date. Receipt/payment commands revalidate the current balance at commit.",
    inputSchema: z.object({
      legalEntityId: z.uuid().optional(),
      ledgerId: z.uuid().optional(),
      partyAccountId: z.uuid().optional(),
      sourceDocumentId: z.uuid().optional(),
      sourceNumber: z.string().trim().min(1).max(80).optional(),
      currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
      statuses: z.array(z.enum(["OPEN", "PARTIALLY_SETTLED", "SETTLED", "REVERSED"])).min(1).optional(),
      asOfDate: z.iso.date().optional(),
      after: openItemCursorSchema.optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }).strict(),
    invoke: (args, runtime) => listReceivableOpenItems({
      context: mcpMutationContext(runtime.principal, runtime.requestId),
      ...args,
    }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_payable_open_items", group: "DAILY", access: "READ", permission: PERMISSIONS.readPayables },
    title: "List payable open items",
    description: "Find tenant-owned supplier bill or credit open items and their exact settlement IDs and credit-application IDs. documentKind defaults to BILL; use CREDIT for unapplied supplier credits or ALL for both. Amounts are positive magnitudes with documentKind identifying the direction. Results include the current source-document ID/version, supplier party account, control account combination, original, allocated and remaining exact amounts, dates, currency, entity, ledger and settlement status. Open and partially settled items are returned by default; use statuses to request closed history. Page with after={dueDate, sourceNumber, openItemId} from the last returned row, retaining the same filters; an empty page ends the scan. asOfDate reconstructs issue, allocation and reversal balances through that date. Receipt/payment commands revalidate the current balance at commit.",
    inputSchema: z.object({
      legalEntityId: z.uuid().optional(),
      ledgerId: z.uuid().optional(),
      partyAccountId: z.uuid().optional(),
      sourceDocumentId: z.uuid().optional(),
      sourceNumber: z.string().trim().min(1).max(80).optional(),
      currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
      statuses: z.array(z.enum(["OPEN", "PARTIALLY_SETTLED", "SETTLED", "REVERSED"])).min(1).optional(),
      documentKind: z.enum(["BILL", "CREDIT", "ALL"]).optional(),
      asOfDate: z.iso.date().optional(),
      after: openItemCursorSchema.optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }).strict(),
    invoke: (args, runtime) => listPayableOpenItems({
      context: mcpMutationContext(runtime.principal, runtime.requestId),
      ...args,
    }),
  }),
  createDocumentTool({ name: "finlynq_daily_create_sales_invoice", title: "Create sales invoice draft", description: "Create an idempotent sales-invoice draft with exact invoice facts. Omit fx to resolve automatically: FinLynQ uses an eligible tenant-owned stored direct rate first, then the organization's selected provider source. Bank of Canada and ECB use official reference rates; Yahoo also requires its operator gate. If no permitted observation exists, the tool fails with FX_RATE_UNAVAILABLE before persistence. Supply explicit fx rate, source, and effective time to override automatic resolution for this invoice.", kind: "SALES_INVOICE", permission: PERMISSIONS.manageReceivables }),
  editDocumentTool({ name: "finlynq_daily_edit_sales_invoice", title: "Edit sales invoice draft", description: "Create a new immutable version of an existing sales-invoice draft. The exact current version is required. Set fxResolutionMode to PRESERVE and omit fx to carry the full current provenance when currency and accounting date are unchanged. Set RESOLVE and omit fx to run the organization's stored-first provider policy again. Set EXPLICIT and supply fx rate, source, and effective time for a client override; no permitted automatic observation fails with FX_RATE_UNAVAILABLE before persistence.", kind: "SALES_INVOICE", permission: PERMISSIONS.manageReceivables }),
  issueDocumentTool({ name: "finlynq_daily_issue_sales_invoice", title: "Issue sales invoice", description: "Issue and post the exact current sales-invoice draft, creating its tax evidence, journal, subledger event, and customer open item atomically.", kind: "SALES_INVOICE", permission: PERMISSIONS.postReceivables }),
  voidDocumentTool({ name: "finlynq_daily_void_sales_invoice", title: "Void sales invoice", description: "Void an issued sales invoice by creating immutable document and journal reversals in the selected open period.", kind: "SALES_INVOICE", permission: PERMISSIONS.voidReceivables }),
  defineMcpTool({
    policy: { name: "finlynq_daily_apply_supplier_credit", group: "DAILY", access: "WRITE", permission: PERMISSIONS.settlePayables },
    title: "Apply supplier credit to bill", description: "Apply an exact positive amount from a posted supplier credit open item against a posted bill for the same supplier, ledger, currency and AP control. Both balances reduce atomically without duplicating the credit's AP reduction; differing carrying rates create realized FX. Discover IDs using list_payable_open_items with documentKind ALL or CREDIT.",
    inputSchema: applySupplierCreditSchema,
    invoke: (args, runtime) => applySupplierCredit({ context: mcpMutationContext(runtime.principal, runtime.requestId, args.description), ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_void_supplier_credit_application", group: "DAILY", access: "WRITE", permission: PERMISSIONS.voidPayables },
    title: "Reverse supplier credit application", description: "Reverse both allocations and the exact carrying/FX journal of a posted credit application, restoring the bill and credit balances. Requires its exact current version and an eligible reversal period.",
    inputSchema: voidSettlementSchema.omit({ kind: true }), destructive: true,
    invoke: (args, runtime) => voidSettlementAndReverseAllocations({ context: mcpMutationContext(runtime.principal, runtime.requestId, args.reason), ...args, kind: "SUPPLIER_CREDIT_APPLICATION" }),
  }),
  createDocumentTool({ name: "finlynq_daily_create_supplier_credit_note", title: "Create supplier credit-note draft", description: "Create a supplier credit note using positive credit line amounts. FinLynQ saves reversing purchase/tax facts and posts a debit to AP. Optionally identify the original posted supplier invoice. Omit fx for normal server resolution. Attach supporting evidence before issue; unapplied credit remains visible until applied to a bill.", kind: "SUPPLIER_CREDIT_NOTE", permission: PERMISSIONS.managePayables }),
  editDocumentTool({ name: "finlynq_daily_edit_supplier_credit_note", title: "Edit supplier credit-note draft", description: "Edit the exact current credit-note draft using positive credit amounts; snapshots return signed reversing amounts. Preserve or resolve FX as for supplier bills.", kind: "SUPPLIER_CREDIT_NOTE", permission: PERMISSIONS.managePayables }),
  issueDocumentTool({ name: "finlynq_daily_issue_supplier_credit_note", title: "Post supplier credit note", description: "Post the exact current credit-note draft with reversing tax evidence, balanced journal and an unapplied supplier credit atomically.", kind: "SUPPLIER_CREDIT_NOTE", permission: PERMISSIONS.postPayables }),
  voidDocumentTool({ name: "finlynq_daily_void_supplier_credit_note", title: "Void supplier credit note", description: "Reverse an unapplied supplier credit note in an eligible period; reverse existing applications first.", kind: "SUPPLIER_CREDIT_NOTE", permission: PERMISSIONS.voidPayables }),
  createDocumentTool({ name: "finlynq_daily_create_supplier_bill", title: "Create supplier bill draft", description: "Create an idempotent supplier-bill draft with exact invoice facts. Positive bills may include negative lines only when lineType is ADJUSTMENT; tax is reversed line by line. Net credits and zero-gross bills are rejected with an explicit remediation. For evidenced CAD invoice rounding up to CAD 0.10 in total absolute tax adjustments, provide sourceTaxRoundingInvoice {evidenceAssetId, netAmount, taxAmount, grossAmount} and on each affected line supply tax.sourceTaxRounding {amount, reason, evidenceReference, reviewed: true, invoiceLine: {ratePercent, jurisdiction}}. Use the original scanned invoice asset and its printed totals. Eligible rounding uses normal payables permissions. The legacy one-minor-unit per-line review still requires tax.determinations.override. Negative adjustment taxes retain their sign, original net and engine evidence. Larger source-tax differences require sourceTaxOverride evidence. An unreviewed sourceTaxOverride may be saved as an exact review-required draft; use get_source_tax_review_access and get_document for reviewer handoff, then edit the current version with reviewedTreatment. For Ontario insurance RST, use ca.on.hst category EXEMPT, 0 recoverablePercent, and sourceTaxOverride with jurisdiction CA-ON, componentKey ON_INSURANCE_RST, exact 8% amount and source evidence. Omit fx to resolve automatically: FinLynQ uses an eligible tenant-owned stored direct rate first, then the organization's selected provider source. Bank of Canada and ECB use official reference rates; Yahoo also requires its operator gate. If no permitted observation exists, the tool fails with FX_RATE_UNAVAILABLE before persistence. Supply explicit fx rate, source, and effective time to override automatic resolution for this bill.", kind: "SUPPLIER_BILL", permission: PERMISSIONS.managePayables }),
  editDocumentTool({ name: "finlynq_daily_edit_supplier_bill", title: "Edit supplier bill draft", description: "Create a new immutable version of an existing supplier-bill draft. Positive bills may include negative lines only when lineType is ADJUSTMENT; tax is reversed line by line. Net credits and zero-gross bills are rejected with an explicit remediation. For evidenced CAD invoice rounding up to CAD 0.10 in total absolute tax adjustments, provide sourceTaxRoundingInvoice {evidenceAssetId, netAmount, taxAmount, grossAmount} and on each affected line supply tax.sourceTaxRounding {amount, reason, evidenceReference, reviewed: true, invoiceLine: {ratePercent, jurisdiction}}. Use the original scanned invoice asset and its printed totals. Eligible rounding uses normal payables permissions. The legacy one-minor-unit per-line review still requires tax.determinations.override. Negative adjustment taxes retain their sign, original net and engine evidence. An exact pending sourceTaxOverride may be preserved by a payables manager. To approve, a reviewer with tax.determinations.override must inspect evidence and edit the exact current DRAFT version with sourceTaxOverride.reviewedTreatment; issuing rechecks permission and review state. The exact current version is required. Set fxResolutionMode to PRESERVE and omit fx to carry the full current provenance when currency and accounting date are unchanged. Set RESOLVE and omit fx to run the organization's stored-first provider policy again. Set EXPLICIT and supply fx rate, source, and effective time for a client override; no permitted automatic observation fails with FX_RATE_UNAVAILABLE before persistence.", kind: "SUPPLIER_BILL", permission: PERMISSIONS.managePayables }),
  issueDocumentTool({ name: "finlynq_daily_issue_supplier_bill", title: "Issue supplier bill", description: "Issue and post the exact current supplier-bill draft, creating its tax evidence, journal, subledger event, and supplier open item atomically.", kind: "SUPPLIER_BILL", permission: PERMISSIONS.postPayables }),
  voidDocumentTool({ name: "finlynq_daily_void_supplier_bill", title: "Void supplier bill", description: "Void an issued supplier bill by creating immutable document and journal reversals in the selected open period.", kind: "SUPPLIER_BILL", permission: PERMISSIONS.voidPayables }),
  settlementTool({ name: "finlynq_daily_record_customer_receipt", title: "Record customer receipt", description: "Record an actual customer receipt and allocate it to specific receivable open items. Omit fx for stored-first automatic resolution under the organization's provider policy; no permitted observation fails with FX_RATE_UNAVAILABLE before persistence. Supply explicit fx rate, source, and effective time to override automatic resolution for this transaction. This records settlement evidence; it does not initiate a bank payment.", kind: "CUSTOMER_RECEIPT", permission: PERMISSIONS.settleReceivables }),
  settlementTool({ name: "finlynq_daily_record_supplier_payment", title: "Record supplier settlement", description: "Record supplier settlement evidence against exact payable open items. Omit fx for stored-first automatic resolution under the organization's provider policy; no permitted observation fails with FX_RATE_UNAVAILABLE before persistence. Supply explicit fx rate, source, and effective time to override automatic resolution for this transaction. Use settlementAccountCombinationId and settlementMethod BANK (non-control asset), CORPORATE_CARD, SHAREHOLDER_ADVANCE, EMPLOYEE_REIMBURSEMENT, or OTHER_NON_CASH (non-control liability). Legacy bankAccountCombinationId remains supported for BANK. This does not initiate a transfer or bank payment.", kind: "SUPPLIER_PAYMENT", permission: PERMISSIONS.settlePayables }),
  voidSettlementTool({ name: "finlynq_daily_void_customer_receipt", title: "Void customer receipt", description: "Reverse a recorded customer receipt and its exact open-item allocations without deleting accounting history.", kind: "CUSTOMER_RECEIPT", permission: PERMISSIONS.voidReceivables }),
  voidSettlementTool({ name: "finlynq_daily_void_supplier_payment", title: "Void supplier payment", description: "Reverse a recorded supplier payment and its exact open-item allocations without deleting accounting history.", kind: "SUPPLIER_PAYMENT", permission: PERMISSIONS.voidPayables }),
  defineMcpTool({
    policy: { name: "finlynq_daily_get_reporting_context", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Get financial reporting context",
    description: "Use before running a report. Returns legal entities, primary ledgers, periods, natural accounts, and enabled dimensions accepted by report tools.",
    inputSchema: emptySchema,
    invoke: (_args, runtime) => loadReportDimensions(runtime.sessionPrincipal),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_trial_balance", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Run trial balance",
    description: "Run a trial balance for one entity, period/date range, optional natural account, and optional segment filters. Amounts are exact strings.",
    inputSchema: reportSelectionSchema,
    invoke: async (args, runtime) => loadTrialBalance(runtime.sessionPrincipal, await reportSelection(args, runtime)),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_balance_sheet", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Run balance sheet",
    description: "Return balance-sheet account rows plus calculated unclosed earnings for the selected entity and date or period range.",
    inputSchema: reportSelectionSchema,
    invoke: async (args, runtime) => balanceSheetRows(await loadTrialBalance(runtime.sessionPrincipal, await reportSelection(args, runtime))),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_profit_and_loss", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Run profit and loss",
    description: "Return revenue and expense activity for the selected entity and date or period range.",
    inputSchema: reportSelectionSchema,
    invoke: async (args, runtime) => profitAndLossRows(await loadTrialBalance(runtime.sessionPrincipal, await reportSelection(args, runtime))),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_monthly_profit_and_loss", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Run monthly profit and loss",
    description: "Return one consistent twelve-column fiscal-year P&L grid from posted functional-currency activity. Defaults to the selected entity’s current fiscal year; period/date ranges and natural-account or segment filters use the existing report contract. Months outside the selected range or after the as-of date are labelled, not presented as completed zeroes. Amounts are exact decimal strings.",
    inputSchema: reportSelectionSchema,
    invoke: async (args, runtime) => {
      const dimensions = await loadReportDimensions(runtime.sessionPrincipal);
      const input = monthlyReportSelectionInput(dimensions, {
        entity: args.entityId,
        basis: args.basis,
        from: args.from,
        to: args.to,
        fromPeriod: args.fromPeriodId,
        toPeriod: args.toPeriodId,
        account: args.accountId,
        accountCode: args.accountCode,
        segmentFilters: args.segmentFilters,
      });
      const selection = resolveReportSelection(dimensions, input);
      if (!selection) throw new Error("No active legal entity and primary ledger are available for reporting");
      const entity = dimensions.entities.find((candidate) => candidate.id === selection.entityId);
      if (!entity) throw new Error("The selected reporting entity is unavailable");
      return loadMonthlyProfitAndLoss(runtime.sessionPrincipal, selection, entity, monthlyReportAsOfDate(runtime.sessionPrincipal));
    },
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_account_inquiry", group: "DAILY", access: "READ", permission: PERMISSIONS.readMcpLedger },
    title: "Run account inquiry",
    description: "Return opening balance and posted journal-line activity for one natural account. Call the reporting context tool first to obtain entity and account IDs.",
    inputSchema: reportSelectionSchema.extend({ accountId: z.uuid() }),
    invoke: async (args, runtime) => loadAccountInquiry(runtime.sessionPrincipal, await reportSelection(args, runtime)),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_accounting_overview", group: "DAILY", access: "READ" },
    title: "Get accounting overview",
    description: "Summarize the accounting data the connected user can currently access: journal counts, tax-review counts, and open receivable/payable balances.",
    inputSchema: z.object({ entityId: z.uuid().nullable().default(null) }).strict(),
    invoke: (args, runtime) => loadAccountingOverview(runtime.sessionPrincipal, args.entityId),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_tax_review_queue", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "List tax determinations",
    description: "List posted and current-draft tax determinations, optionally only items that need manual review. This reports tax evidence and never files a return.",
    inputSchema: z.object({ reviewOnly: z.boolean().default(true) }).strict(),
    invoke: (args, runtime) => loadTaxDeterminations(runtime.sessionPrincipal, { reviewOnly: args.reviewOnly }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_get_tax_filing_workspace", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "Get tax filing workspace",
    description: "Return the reviewed shared filing templates, eligible company ledgers and accounts, latest client mapping versions, and immutable filing workpaper history visible to the connected user. This does not submit a return to a tax authority.",
    inputSchema: emptySchema,
    invoke: async (_args, runtime) => mcpTaxFilingWorkspace(await loadTaxFilingWorkspace(runtime.sessionPrincipal), runtime),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_preview_tax_filing_configuration_dependencies", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "Preview tax filing configuration dependencies",
    description: "Read the exact template, mapping, registration, workpaper, canonical, and successor dependencies before a prospective configuration change. This preview performs no write, filing, payment, or authority transmission.",
    inputSchema: z.object({ configurationId: z.uuid() }).strict(),
    invoke: (args, runtime) => previewTaxFilingConfigurationDependencies(runtime.sessionPrincipal, args.configurationId),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_preview_tax_filing_configuration_correction", group: "DAILY", access: "READ", permission: PERMISSIONS.manageTaxFilingConfiguration },
    title: "Preview an unused filing configuration correction",
    description: "Review the exact current configuration, proposed replacement, earlier revision, affected periods and all dependent workpaper references. Returns a preview hash required to correct an eligible unreferenced revision. This does not change tax evidence or accounting.",
    inputSchema: taxFilingConfigurationCorrectionProposalSchema,
    invoke: (args, runtime) => previewTaxFilingConfigurationCorrection(runtime.sessionPrincipal, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_correct_tax_filing_configuration", group: "DAILY", access: "WRITE", permission: PERMISSIONS.manageTaxFilingConfiguration },
    title: "Correct an unused filing configuration",
    description: "Append an audited replacement only after reviewing the exact preview hash. A referenced or changed revision is rejected; existing workpapers and their snapshots stay immutable. Never deletes or files a return.",
    inputSchema: correctTaxFilingConfigurationSchema,
    idempotent: true,
    invoke: (args, runtime) => correctTaxFilingConfiguration({
      principal: runtime.sessionPrincipal, requestId: runtime.requestId,
      sourceSurface: "MCP", ...args,
    }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_preview_tax_filing_readiness", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "Check tax comparison freshness and mapping coverage",
    description: "Check the exact effective configuration, posted income and expense coverage, and omitted amounts before calculation. Returns actionable mapping/configuration blockers. To refresh, read the original workpaper inputs and create a new HISTORICAL_IMPORT with refreshFromFilingId; retain source reference and review reported/manual values, including missing versus explicit zero. Originals and canonical selections remain unchanged.",
    inputSchema: taxFilingReadinessSchema,
    invoke: (args, runtime) => previewTaxFilingReadiness(runtime.sessionPrincipal, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_create_tax_filing_workpaper", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareTaxFilings },
    title: "Prepare or reconcile tax filing workpaper",
    description: "Create an immutable tax filing workpaper from posted ledger activity using the exact template and mapping pinned by the effective filing configuration. Saving a mapping does not activate it; a separately authorized configuration review is required before preparation. PREPARED calculates a current declaration; HISTORICAL_IMPORT compares supplied reported values. This does not transmit or pay a return.",
    inputSchema: createTaxFilingSchema,
    idempotent: true,
    invoke: (args, runtime) => createTaxFiling({
      principal: runtime.sessionPrincipal,
      requestId: runtime.requestId,
      sourceSurface: "MCP",
      ...args,
    }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_save_tax_filing_configuration", group: "DAILY", access: "WRITE", permission: PERMISSIONS.manageTaxFilingConfiguration },
    title: "Save tax filing configuration",
    description: "Append an effective-dated tenant filing configuration selecting the exact entity, registration, filing type, template, and mapping versions. Existing workpapers are never rewritten.",
    inputSchema: saveTaxFilingConfigurationSchema,
    idempotent: true,
    invoke: (args, runtime) => saveTaxFilingConfiguration({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, sourceSurface: "MCP", ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_set_canonical_tax_filing", group: "DAILY", access: "WRITE", permission: PERMISSIONS.manageTaxFilingCanonical },
    title: "Select canonical tax workpaper",
    description: "Explicitly select one immutable workpaper as canonical for its entity, registration, filing type, and period. Historical imports are never selected implicitly.",
    inputSchema: setTaxFilingCanonicalSchema,
    idempotent: true,
    invoke: (args, runtime) => setTaxFilingCanonical({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, sourceSurface: "MCP", ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_transition_tax_filing_lifecycle", group: "DAILY", access: "WRITE", permission: PERMISSIONS.manageTaxFilingCanonical },
    title: "Archive or supersede tax workpaper",
    description: "Append an archive or supersession lifecycle event without deleting the workpaper, its mappings, or evidence. Canonical dependencies must be resolved first.",
    inputSchema: transitionTaxFilingLifecycleSchema,
    destructive: true,
    idempotent: true,
    invoke: (args, runtime) => transitionTaxFilingLifecycle({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, sourceSurface: "MCP", ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_tax_filing_workpapers", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "List immutable tax filing workpapers",
    description: "List bounded permission-filtered filing workpaper versions and their exact entity, ledger, template, mapping, period, status, and preparer metadata. This does not submit a return or initiate payment.",
    inputSchema: taxFilingWorkpaperListSchema,
    invoke: (args, runtime) => listTaxFilingWorkpapers(runtime.sessionPrincipal, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_preview_tax_filing_export", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "Preview deterministic tax workpaper export",
    description: "Recheck authorization and return exact JSON/CSV sizes, unresolved variance count, and content hash before transferring a bounded immutable tax workpaper package.",
    inputSchema: taxFilingExportPreviewSchema,
    invoke: (args, runtime) => previewTaxFilingExport(runtime.sessionPrincipal, args.filingId),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_export_tax_filing_workpaper", group: "DAILY", access: "READ", permission: PERMISSIONS.readTax },
    title: "Export deterministic tax filing workpaper",
    description: "Return bounded base64 JSON or CSV for an exact immutable workpaper and optional preview hash. Includes registration metadata, mapped balances, tax population, journal/source references, and reviewed CCA adjustments; excludes ciphertext, credentials, signed URLs, and raw documents. Never submits or pays a return.",
    inputSchema: taxFilingExportSchema,
    invoke: (args, runtime) => exportTaxFilingWorkpaper(runtime.sessionPrincipal, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_preview_bank_account_cutover", group: "DAILY", access: "READ", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Preview migrated bank-account cutover proof",
    description: "Validate an exact predecessor-to-successor account declaration and return gross observations, predecessor ledger population, migration lines, exceptions, and deterministic confirmation hash without changing posted history.",
    inputSchema: bankCutoverPreviewSchema,
    invoke: (args, runtime) => previewBankAccountCutover({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_commit_bank_account_cutover", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Commit migrated bank-account cutover proof",
    description: "Commit an idempotent date-effective predecessor-account declaration from an exact preview hash and permanent reason. Posted observations and journals are never rewritten.",
    inputSchema: bankCutoverCommitSchema,
    idempotent: true,
    invoke: (args, runtime) => commitBankAccountCutover({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_bank_account_cutover_versions", group: "DAILY", access: "READ", permission: PERMISSIONS.readBanking },
    title: "List bank-account cutover history",
    description: "Return current and historical append-only predecessor mappings and their exact proof snapshots, migration-line identifiers, confirmation hashes, effective dates, states, and reasons. Posted journals and allocations are never changed.",
    inputSchema: bankCutoverListSchema,
    invoke: (args, runtime) => listBankAccountCutovers({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_revise_bank_account_cutover", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Revise a bank-account cutover mapping",
    description: "Append an idempotent active cutover version from the exact current version and deterministic preview hash. Revalidates every gross observation, predecessor line, migration line, and account boundary without rewriting posted history or existing allocations.",
    inputSchema: bankCutoverRevisionSchema,
    idempotent: true,
    invoke: (args, runtime) => reviseBankAccountCutover({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_deactivate_bank_account_cutover", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Deactivate a bank-account cutover prospectively",
    description: "Append an inactive lifecycle version from the exact current version and a prospective date. Historical proof, posted journals, and existing reconciliation allocations remain immutable and queryable.",
    inputSchema: bankCutoverDeactivationSchema,
    destructive: true,
    idempotent: true,
    invoke: (args, runtime) => deactivateBankAccountCutover({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_list_bank_accounting_proposals", group: "DAILY", access: "READ", permission: PERMISSIONS.readBanking },
    title: "List bank accounting proposal history",
    description: "Return append-only prepared, reviewed, rejected, and committed accounting-proposal versions for bank observations. This exposes review facts and hashes, never bank credentials.",
    inputSchema: z.object({ observationVersionId: z.uuid().optional() }).strict(),
    invoke: (args, runtime) => listBankAccountingProposals(runtime.sessionPrincipal, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_get_bank_accounting_proposal", group: "DAILY", access: "READ", permission: PERMISSIONS.readBanking },
    title: "Get an exact bank accounting proposal version",
    description: "Return one exact permission-filtered append-only proposal version, including its immutable observation facts, review history fields, content hash, and linked draft journal ID when committed.",
    inputSchema: getBankAccountingProposalSchema,
    invoke: (args, runtime) => getBankAccountingProposal(runtime.sessionPrincipal, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_prepare_bank_accounting_proposal", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Prepare accounting for an unmatched bank observation",
    description: "Prepare an idempotent, balanced proposal against the exact current unmatched observation. The proposal records accounts, tax evidence, confidence, warnings, duplicate checks, and transfer evidence, but does not create or post a journal.",
    inputSchema: prepareBankAccountingProposalSchema,
    idempotent: true,
    invoke: (args, runtime) => prepareBankAccountingProposal({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_decide_bank_accounting_proposal", group: "DAILY", access: "WRITE", permission: PERMISSIONS.reviewBankReconciliation },
    title: "Review or reject a bank accounting proposal",
    description: "Append a reviewed or rejected decision for the exact proposal version and hash. The proposal remains immutable and no journal is created by this step.",
    inputSchema: decideBankAccountingProposalSchema,
    idempotent: true,
    invoke: (args, runtime) => decideBankAccountingProposal({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_commit_bank_accounting_proposal", group: "DAILY", access: "WRITE", permission: PERMISSIONS.draftJournal },
    title: "Create a draft from a reviewed bank proposal",
    description: "Create one idempotent manual journal draft from the exact reviewed proposal version and hash. Posting and reconciliation matching remain separate authorized actions.",
    inputSchema: commitBankAccountingProposalSchema,
    idempotent: true,
    invoke: (args, runtime) => commitBankAccountingProposal({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_banking_overview", group: "DAILY", access: "READ", permission: PERMISSIONS.readBanking },
    title: "Get banking and reconciliation workspace",
    description: "Return bank connections without credentials, observed accounts and transactions, matches, reconciliation proofs, rules, and suggested draft proposals.",
    inputSchema: z.object({
      reconciliationId: z.uuid().optional(),
      bankAfter: z.string().trim().max(400).optional(),
      booksAfter: z.string().trim().max(400).optional(),
      pageSize: z.number().int().min(10).max(100).optional(),
    }).strict(),
    invoke: (args, runtime) => loadBankingWorkspace(runtime.sessionPrincipal, args.reconciliationId, args),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_sync_bank_feed", group: "DAILY", access: "WRITE", permission: PERMISSIONS.syncBanking },
    title: "Synchronize bank feed",
    description: "Pull a bounded date window from an already-authorized SimpleFIN connection. Credentials remain encrypted inside FinLynQ and are never returned to the model.",
    inputSchema: z.object({ connectionId: z.uuid(), startOn: z.iso.date().optional(), endOn: z.iso.date().optional() }).strict(),
    openWorld: true,
    invoke: (args, runtime) => syncSimpleFin({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_create_bank_reconciliation", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Create bank reconciliation",
    description: "Create an idempotent draft reconciliation for one mapped external account and statement range using exact opening and closing balances.",
    inputSchema: z.object({ externalAccountId: z.uuid(), statementStartOn: z.iso.date(), statementEndOn: z.iso.date(), openingBalance: z.string().trim().max(60), closingBalance: z.string().trim().max(60), idempotencyKey: z.string().trim().min(1).max(180) }).strict(),
    invoke: (args, runtime) => createBankReconciliation({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_match_bank_transaction", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Match bank transaction",
    description: "Allocate an exact amount from a current bank-observation version to a posted cash journal line inside a draft reconciliation.",
    inputSchema: z.object({ reconciliationId: z.uuid(), observationVersionId: z.uuid(), journalLineId: z.uuid(), allocatedAmount: exactAmountSchema, idempotencyKey: z.string().trim().min(1).max(180), expectedVersion: z.number().int().positive().optional() }).strict(),
    invoke: (args, runtime) => createBankMatchAllocation({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_void_bank_match", group: "DAILY", access: "WRITE", permission: PERMISSIONS.prepareBankReconciliation },
    title: "Void bank match",
    description: "Void one active match allocation while its reconciliation remains a draft. The original match remains in history.",
    inputSchema: z.object({ reconciliationId: z.uuid(), allocationId: z.uuid(), reason: z.string().trim().min(8).max(500), expectedVersion: z.number().int().positive().optional() }).strict(),
    destructive: true,
    invoke: (args, runtime) => voidBankMatchAllocation({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, ...args }),
  }),
  defineMcpTool({
    policy: { name: "finlynq_daily_transition_bank_reconciliation", group: "DAILY", access: "WRITE", permissionsAny: [PERMISSIONS.prepareBankReconciliation, PERMISSIONS.reviewBankReconciliation] },
    title: "Advance or void bank reconciliation",
    description: "Submit, review, finalize, or void a reconciliation. Balance proof and current-user permissions are rechecked; finalized reconciliations are immutable.",
    inputSchema: z.object({ reconciliationId: z.uuid(), action: z.enum(["SUBMIT", "REVIEW", "FINALIZE", "VOID"]), reason: z.string().trim().min(8).max(500).optional(), expectedVersion: z.number().int().positive().optional() }).strict(),
    destructive: true,
    invoke: (args, runtime) => {
      const required = args.action === "REVIEW" || args.action === "FINALIZE" ? PERMISSIONS.reviewBankReconciliation : PERMISSIONS.prepareBankReconciliation;
      if (!runtime.snapshot.permissions.has(required)) throw new Error(`${required} permission is required`);
      if (args.action === "VOID") {
        if (!args.reason) throw new Error("A permanent void reason is required");
        return transitionBankReconciliation({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, reconciliationId: args.reconciliationId, action: "VOID", reason: args.reason, expectedVersion: args.expectedVersion });
      }
      return transitionBankReconciliation({ principal: runtime.sessionPrincipal, requestId: runtime.requestId, reconciliationId: args.reconciliationId, action: args.action, expectedVersion: args.expectedVersion });
    },
  }),
];
