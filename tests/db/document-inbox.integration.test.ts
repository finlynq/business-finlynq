import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runDocumentFilingBatch } from "@/modules/document-storage/filing-worker";
import { closeDatabasePool, withTenantTransaction } from "@/db/transaction";
import { LocalRootKeyProvider, serializeWrappedKey } from "@/security/organization-encryption";
import { loadOrganizationRootKek } from "@/security/root-secret";
import { encryptStorageValue } from "@/modules/document-storage/store";
import { claimInboxDocument, completeInboxDocument, getDocumentFilingStatus, listDocumentInbox, readInboxDocument, retryDocumentFiling, reviewInboxDocument, scheduleDocumentFiling, syncDocumentInbox } from "@/modules/document-storage/inbox";
import { downloadBankStatementEvidence, downloadDocumentEvidence } from "@/modules/subledger/evidence-service";
import { downloadPostedJournalEvidence, linkPostedJournalEvidence, listPostedJournalEvidence } from "@/modules/ledger/journal-evidence";
import { readFiledStatement } from "@/modules/document-storage/filed-statement";
import { importFiledStatement } from "@/modules/document-storage/filed-statement";
import { previewBankStatementExtraction } from "@/modules/banking/statement-import-model";
import { uploadInboxDocument } from "@/modules/document-storage/upload";
import { itemSourceMetadata } from "@/modules/document-storage/inbox-store";
import { disconnectStorage, finishStorageConnection, listStorageConnections, startStorageConnection } from "@/modules/document-storage/connections";
import type { SessionPrincipal } from "@/modules/identity/session";
import { exchangeStorageToken, StorageError, type CloudFile } from "@/modules/document-storage/provider";

const cloud = vi.hoisted(() => ({ files: new Map<string, CloudFile>(), bytes: new Map<string, Buffer>(), moveFailsOnce: false, moves: 0,
  scanFails: false, provisionCalls: 0, uploadFailsOnce: false, uploads: 0, movedDuringDownload: "", injectedChild: "",
  activeDownloads: 0, maximumConcurrentDownloads: 0, downloadDelayMilliseconds: 0,
  downloadGates: new Map<string, Promise<void>>(),
  exchangeDelayMilliseconds: 0,
  exchangeProbe: undefined as undefined | (() => Promise<void>) }));
vi.mock("@/security/evidence-scanner", () => ({ scanEvidence: vi.fn(async () => {
  if (cloud.scanFails) throw new Error("Evidence rejected by malware scanning");
  return { version: "ClamAV inbox-test", scannedAt: new Date().toISOString() };
}) }));
vi.mock("@/modules/document-storage/provider", async (original) => {
  const actual = await original<typeof import("@/modules/document-storage/provider")>();
  return { ...actual, exchangeStorageToken: vi.fn(async () => {
    if (cloud.exchangeDelayMilliseconds > 0) {
      await new Promise((resolve) => setTimeout(resolve, cloud.exchangeDelayMilliseconds));
    }
    await cloud.exchangeProbe?.();
    return { accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 3600000 };
  }),
    CloudDrive: class {
      async file(id: string) { const file = cloud.files.get(id); if (!file) throw new actual.StorageError("STORAGE_MISSING", "Cloud file missing"); return { ...file }; }
      async children(folder: string) { return { files: [...cloud.files.values()].filter((file) => file.parentId === folder || file.id === cloud.injectedChild).map((file) => ({ ...file })), cursor: null }; }
      async download(id: string) {
        cloud.activeDownloads += 1;
        cloud.maximumConcurrentDownloads = Math.max(cloud.maximumConcurrentDownloads, cloud.activeDownloads);
        try {
          if (cloud.downloadDelayMilliseconds > 0) {
            await new Promise((resolve) => setTimeout(resolve, cloud.downloadDelayMilliseconds));
          }
          await cloud.downloadGates.get(id);
          if (cloud.movedDuringDownload === id) cloud.files.set(id, { ...cloud.files.get(id)!, parentId: "outside" });
          return Buffer.from(cloud.bytes.get(id)!);
        } finally { cloud.activeDownloads -= 1; }
      }
      async findUpload(folder: string, stem: string) { return [...cloud.files.values()].find((file) => file.parentId === folder && file.name.startsWith(stem + ".")) ?? null; }
      async upload(folder: string, name: string, mimeType: string, bytes: Buffer) {
        cloud.uploads += 1; const id = randomUUID(); const file = { id, name, mimeType, size: bytes.length, version: "v1", parentId: folder, folder: false };
        cloud.files.set(id, file); cloud.bytes.set(id, Buffer.from(bytes));
        if (cloud.uploadFailsOnce) { cloud.uploadFailsOnce = false; throw new Error("Simulated lost upload response"); }
        return file;
      }
      async folder(parent: string, name: string) {
        const id = `${parent}/${name}`;
        if (!cloud.files.has(id)) cloud.files.set(id, { id, name, parentId: parent, folder: true, mimeType: "folder", size: 0, version: "v1" });
        return id;
      }
      async move(file: CloudFile, folder: string, name: string) {
        cloud.moves += 1; const result = { ...file, parentId: folder, name, version: file.version + "-moved" }; cloud.files.set(file.id, result);
        if (cloud.moveFailsOnce) { cloud.moveFailsOnce = false; throw new Error("Simulated lost provider response"); }
        return result;
      }
      async provision(_name: string, existing: unknown) { cloud.provisionCalls += 1; return existing; }
    } };
});
// Existing accounting suites exercise configuration validation. Here the real
// transaction, source lineage, encryption, RLS, and archive recovery are tested.
vi.mock("@/modules/subledger/ar-ap-accounting", async (original) => ({
  ...await original<typeof import("@/modules/subledger/ar-ap-accounting")>(),
  loadAccountingSetup: vi.fn(async () => ({ functional_currency: "USD" })), validateDraftConfiguration: vi.fn(async () => undefined),
}));

const run = process.env.TEST_DATABASE_URL && process.env.TEST_APP_DATABASE_URL ? describe : describe.skip;
const ids = { org: randomUUID(), other: randomUUID(), actor: randomUUID(), reader: randomUUID(), entity: randomUUID(), role: randomUUID(), membership: randomUUID(), readerMembership: randomUUID(), session: randomUUID(), secondSession: randomUUID(), readerSession: randomUUID(), connection: randomUUID(), bankLedger: randomUUID(), bankCash: randomUUID(), bankCashCombination: randomUUID() };
const context = { organizationId: ids.org, actorId: ids.actor, sessionId: ids.session, sessionMode: "real" as const, requestId: randomUUID(), authMethod: "password+mfa", sourceSurface: "MCP" as const, reason: "Cloud inbox test" };
function requestContext(overrides: Partial<typeof context> = {}) { return { ...context, ...overrides, requestId: randomUUID() }; }
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1kAAAAASUVORK5CYII=", "base64");
const checksum = createHash("sha256").update(png).digest("hex");
function onePagePdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    "BT /F1 16 Tf 25 240 Td (Archived receipt CAD 13.80) Tj ET",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    const content = index === 3
      ? `<< /Length ${Buffer.byteLength(object)} >>\nstream\n${object}\nendstream`
      : object;
    body += `${index + 1} 0 obj\n${content}\nendobj\n`;
  });
  const start = Buffer.byteLength(body);
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  body += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(body);
}

const draftInput = { kind: "SUPPLIER_BILL" as const, sourceNumber: "INBOX-BILL", ledgerId: randomUUID(), legalEntityId: ids.entity,
  partyAccountId: randomUUID(), controlAccountCombinationId: randomUUID(), documentDate: "2026-09-04", accountingDate: "2026-09-04", periodId: randomUUID(), dueOn: "2026-09-30", currency: "USD",
  fx: { rate: "1", source: "FUNCTIONAL" as const, effectiveAt: "2026-09-04T00:00:00Z", quoteConvention: "FUNCTIONAL_UNITS_PER_TRANSACTION_UNIT" as const }, description: "Cloud invoice",
  lines: [{ description: "Consulting", accountCombinationId: randomUUID(), netAmount: "158.20", tax: { packKey: "us.wa.sales-use", category: "OUT_OF_SCOPE" as const, destinationCountry: "US", destinationRegion: "WA" } }] };
function addDocumentFile(name: string, mimeType: string, bytes: Buffer) {
  const id = randomUUID();
  cloud.files.set(id, { id, name, parentId: "inbox", folder: false, mimeType, size: bytes.length, version: "v1" });
  cloud.bytes.set(id, Buffer.from(bytes));
  return id;
}
function addFile(name: string, suffix = "") {
  return addDocumentFile(name, "image/png", Buffer.concat([png, Buffer.from(suffix)]));
}
const principal: SessionPrincipal = { sessionId: ids.session, userId: ids.actor, organizationId: ids.org, membershipId: ids.membership,
  organizationName: "Inbox test", roleLabel: "Owner", displayName: "Tester", initials: "T", sessionMode: "real", authMethod: "PASSWORD",
  expiresAt: new Date(Date.now() + 3600000), mfaVerifiedAt: new Date(), stepUpExpiresAt: new Date(Date.now() + 3600000), organizationWritesEnabled: true };

run("cloud inbox PostgreSQL lifecycle", () => {
  const owner = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let itemId: string; const claimId = randomUUID(); let complete: Parameters<typeof completeInboxDocument>[1];
  let invoiceDownload: { assetId: string; sourceDocumentId: string };
  let receiptDownload: { assetId: string; sourceDocumentId: string };
  const statementImportId = randomUUID();
  beforeAll(async () => {
    for (const [id, parentId] of [["root", "drive-root"], ["inbox", "root"], ["archive", "root"]]) cloud.files.set(id, { id, parentId, name: id, folder: true, mimeType: "folder", size: 0, version: "v1" });
    vi.stubEnv("BUSINESS_WRITES_ENABLED", "true");
    vi.stubEnv("DOCUMENT_GOOGLE_CLIENT_ID", "test-client"); vi.stubEnv("DOCUMENT_GOOGLE_CLIENT_SECRET", "test-secret"); vi.stubEnv("DOCUMENT_GOOGLE_CLIENT_SECRET_FILE", ""); vi.stubEnv("APP_ORIGIN", "http://localhost:3000");
    await owner.query("INSERT INTO organizations(id,slug,display_name,active,is_demo,organization_mode,writes_enabled_at) VALUES ($1,$2,'Inbox test',true,false,'REAL',now()),($3,$4,'Other inbox tenant',true,false,'REAL',now())", [ids.org, `inbox-${ids.org}`, ids.other, `inbox-${ids.other}`]);
    await owner.query("INSERT INTO users(id,email_lookup_hash,email_ciphertext,password_hash,active) VALUES ($1,$2,'encrypted','test',true),($3,$4,'encrypted-reader','test',true)", [ids.actor, ids.actor, ids.reader, ids.reader]);
    await owner.query("INSERT INTO organization_memberships(id,organization_id,user_id,active) VALUES ($1,$2,$3,true),($4,$2,$5,true)", [ids.membership, ids.org, ids.actor, ids.readerMembership, ids.reader]);
    await owner.query("INSERT INTO roles(id,organization_id,key,display_name) VALUES ($1,$2,'INBOX_TEST','Inbox test')", [ids.role, ids.org]);
    await owner.query("INSERT INTO role_permissions(organization_id,role_id,permission_key) SELECT $1,$2,unnest(ARRAY['payables.read','payables.manage','banking.read','banking.sync','banking.reconcile.prepare','banking.connections.manage','organization.settings.manage'])", [ids.org, ids.role]);
    await owner.query("INSERT INTO membership_roles(organization_id,membership_id,role_id,assigned_by) VALUES ($1,$2,$3,$4),($1,$5,$3,$4)", [ids.org, ids.membership, ids.role, ids.actor, ids.readerMembership]);
    for (const [session, actor, membership] of [[ids.session, ids.actor, ids.membership], [ids.secondSession, ids.actor, ids.membership], [ids.readerSession, ids.reader, ids.readerMembership]]) await owner.query(`INSERT INTO auth_sessions(id,token_hash,user_id,organization_id,membership_id,auth_method,session_mode,user_agent_hash,idle_timeout_seconds,idle_expires_at,expires_at,mfa_verified_at,step_up_expires_at)
      VALUES ($1::uuid,$1::text,$2,$3,$4,'PASSWORD','REAL',repeat('a',64),7200,now()+interval '2 hours',now()+interval '24 hours',now(),now()+interval '2 hours')`, [session, actor, ids.org, membership]);
    await owner.query("INSERT INTO legal_entities(id,organization_id,code,display_name,country_code,region_code,active) VALUES ($1,$2,'INBOX','Inbox company','US','WA',true)", [ids.entity, ids.org]);
    await owner.query("INSERT INTO organization_currencies(organization_id,currency_code,enabled,created_by) VALUES ($1,'USD',true,$2)", [ids.org, ids.actor]);
    await owner.query("INSERT INTO ledgers(id,organization_id,legal_entity_id,code,display_name,kind,accounting_profile,functional_currency,active) VALUES ($1,$2,$3,'BANK','Bank import ledger','PRIMARY','US_GAAP_NONPUBLIC','USD',true)", [ids.bankLedger, ids.org, ids.entity]);
    await owner.query("INSERT INTO gl_accounts(id,organization_id,ledger_id,code,display_name,class,control_kind,postable,active,valid_from) VALUES ($1,$2,$3,'1010','Bank import cash','ASSET','NONE',true,true,'2020-01-01')", [ids.bankCash, ids.org, ids.bankLedger]);
    await owner.query("INSERT INTO account_combinations(id,organization_id,ledger_id,entity_id,account_id,active) VALUES ($1,$2,$3,$4,$5,true)", [ids.bankCashCombination, ids.org, ids.bankLedger, ids.entity, ids.bankCash]);
    const root = loadOrganizationRootKek(); const dek = randomBytes(32);
    try { const wrapped = new LocalRootKeyProvider(root).wrapOrganizationKey(ids.org, 1, dek); await owner.query("INSERT INTO organization_key_versions(organization_id,version,key_provider,wrapped_dek,active) VALUES ($1,1,$2,$3,true)", [ids.org, wrapped.provider, serializeWrappedKey(wrapped)]); }
    finally { root.fill(0); dek.fill(0); }
    await withTenantTransaction(requestContext(), async (client) => {
      const row = { id: ids.connection, organization_id: ids.org, key_version: 1 };
      const config = await encryptStorageValue(client, row, "document_storage_connections", "config_ciphertext", { accountId: "account", driveId: "drive", rootId: "root", inboxId: "inbox", archiveId: "archive", inboxUrl: "https://drive.google.com/drive/folders/inbox", archiveUrl: "https://drive.google.com/drive/folders/archive" });
      const credentials = await encryptStorageValue(client, row, "document_storage_connections", "credentials_ciphertext", { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3600000 });
      await client.query(`INSERT INTO document_storage_connections(id,organization_id,legal_entity_id,owner_module,provider,label,config_ciphertext,credentials_ciphertext,key_version,active,created_by)
        VALUES ($1,$2,$3,'payables','GOOGLE_DRIVE','Company purchases',$4,$5,1,true,$6)`, [ids.connection, ids.org, ids.entity, config, credentials, ids.actor]);
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await closeDatabasePool();
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("DELETE FROM bank_statement_imports WHERE id=$1", [statementImportId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
      await owner.end();
    }
  });
  async function discoverDocument(name: string, mimeType: string, bytes: Buffer) {
    addDocumentFile(name, mimeType, bytes);
    // A saved recursive cursor represents the scan that was active before this
    // externally dropped file existed. Finish it, then start the next root scan.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const synced = await syncDocumentInbox(requestContext(), { connectionId: ids.connection });
      const item = synced.items.find((candidate) => candidate.filename === name);
      if (item) return item;
    }
    throw new Error("The bounded inbox traversal did not reach the newly dropped test file.");
  }
  async function discover(name: string, suffix = "") {
    return discoverDocument(name, "image/png", Buffer.concat([png, Buffer.from(suffix)]));
  }
  it("discovers metadata without storing bytes and denies cross-tenant access", async () => {
    const item = await discover("invoice.png"); itemId = item.id;
    expect(item.status).toBe("PENDING");
    expect((await listDocumentInbox({ ...context, organizationId: ids.other })).items).toEqual([]);
    await expect(claimInboxDocument({ ...context, organizationId: ids.other }, { itemId, claimId })).rejects.toThrow();
    const stored = (await owner.query("SELECT metadata_ciphertext FROM document_inbox_items WHERE id=$1", [itemId])).rows[0];
    expect(stored.metadata_ciphertext).not.toContain("invoice.png"); expect(stored.metadata_ciphertext).not.toContain(png.toString("base64"));
  });
  it("encrypts resumable folder paths and refreshes nested discovery", async () => {
    const previousDepth = process.env.DOCUMENT_INBOX_MAX_DEPTH;
    const previousCalls = process.env.DOCUMENT_INBOX_MAX_PROVIDER_CALLS;
    process.env.DOCUMENT_INBOX_MAX_DEPTH = "1";
    process.env.DOCUMENT_INBOX_MAX_PROVIDER_CALLS = "2";
    const folderId = randomUUID();
    const nestedId = randomUUID();
    const privateFolderName = "Private supplier folder";
    cloud.files.set(folderId, {
      id: folderId, name: privateFolderName, parentId: "inbox",
      folder: true, mimeType: "folder", size: 0, version: "v1",
    });
    cloud.files.set(nestedId, {
      id: nestedId, name: "nested-invoice.png", parentId: folderId,
      folder: false, mimeType: "image/png", size: png.length, version: "v1",
    });
    cloud.bytes.set(nestedId, Buffer.from(png));
    try {
      const first = await syncDocumentInbox(requestContext(), { connectionId: ids.connection, restart: true });
      expect(first.hasMore).toBe(true);
      const stored = (await owner.query(
        "SELECT sync_cursor FROM document_storage_connections WHERE id=$1",
        [ids.connection],
      )).rows[0].sync_cursor as string;
      expect(stored).not.toContain(privateFolderName);
      expect(JSON.parse(stored)).toMatchObject({
        format: "business-finlynq-encrypted-field-v1",
        algorithm: "AES-256-GCM",
      });

      const second = await syncDocumentInbox(requestContext(), { connectionId: ids.connection });
      expect(second.items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          filename: "nested-invoice.png",
          sourcePath: `${privateFolderName}/nested-invoice.png`,
        }),
      ]));
    } finally {
      if (previousDepth === undefined) delete process.env.DOCUMENT_INBOX_MAX_DEPTH;
      else process.env.DOCUMENT_INBOX_MAX_DEPTH = previousDepth;
      if (previousCalls === undefined) delete process.env.DOCUMENT_INBOX_MAX_PROVIDER_CALLS;
      else process.env.DOCUMENT_INBOX_MAX_PROVIDER_CALLS = previousCalls;
    }
  });

  it("leases prevent competing clients and support renewal", async () => {
    await claimInboxDocument(requestContext(), { itemId, claimId });
    await expect(claimInboxDocument({ ...context, sessionId: ids.secondSession }, { itemId, claimId })).rejects.toThrow(/Claim/);
    const renewed = await claimInboxDocument(requestContext(), { itemId, claimId }); expect(renewed.claimId).toBe(claimId);
    const read = await readInboxDocument(requestContext(), { itemId, claimId }); expect(read.imageBase64).toBe(png.toString("base64")); expect(read.sha256).toBe(checksum);
  });
  it("rolls back both draft and evidence when extracted totals do not match", async () => {
    complete = { itemId, claimId, sha256: checksum, metadata: { documentType: "PURCHASE_INVOICE", documentDate: "2026-09-04", counterparty: "Acme", reference: "INV-42", currency: "USD", total: "999.00" }, action: { type: "CREATE_DRAFT", draft: draftInput }, reason: "Process verified invoice" };
    await expect(completeInboxDocument(requestContext(), complete)).rejects.toThrow(/calculated total/);
    expect((await owner.query("SELECT count(*)::int AS n FROM source_documents WHERE organization_id=$1", [ids.org])).rows[0].n).toBe(0);
    expect((await owner.query("SELECT count(*)::int AS n FROM document_evidence_assets WHERE organization_id=$1", [ids.org])).rows[0].n).toBe(0);
  });
  it("commits one draft and cloud reference even when the provider loses the move response", async () => {
    complete = { ...complete, metadata: { ...complete.metadata, total: "158.20" } };
    cloud.moveFailsOnce = true;
    const saved = await completeInboxDocument(requestContext(), complete); expect(saved.filingPending).toBe(true);
    const stored = (await owner.query("SELECT * FROM document_evidence_assets WHERE organization_id=$1", [ids.org])).rows[0];
    expect(stored.storage_backend).toBe("CLOUD"); expect(stored.content_ciphertext).toBeNull();
    expect((await owner.query("SELECT status FROM source_documents WHERE organization_id=$1", [ids.org])).rows).toEqual([{ status: "DRAFT" }]);
    expect((await getDocumentFilingStatus(requestContext(), { itemId })).item.filing?.state).toBe("RETRY_WAIT");
    await withTenantTransaction(requestContext(), (client) => client.query("UPDATE document_inbox_items SET filing_next_retry_at=now()-interval '1 second' WHERE organization_id=$1 AND id=$2", [ids.org, itemId]));
    let scheduled: (() => Promise<void>) | undefined;
    const queued = await scheduleDocumentFiling(requestContext(), { itemId }, (task) => { scheduled = task; });
    expect(queued).toMatchObject({ filingPending: true, item: { id: itemId, status: "READY_TO_FILE", assetId: saved.item.assetId, filing: { state: "QUEUED" } } });
    expect((await getDocumentFilingStatus(requestContext(), { itemId })).item.filing?.state).toBe("QUEUED");
    expect(scheduled).toBeDefined();
    await scheduled!();
    const recovered = await getDocumentFilingStatus(requestContext(), { itemId }); expect(recovered.item.status).toBe("FILED"); expect(cloud.moves).toBe(1);
    expect(recovered.item.canonicalName).toContain("INV-42__USD-158.20");
    const filingReplay = await scheduleDocumentFiling(requestContext(), { itemId }, () => { throw new Error("Filed items must not be scheduled again"); });
    expect(filingReplay).toMatchObject({ filingPending: false, item: { id: itemId, status: "FILED", assetId: saved.item.assetId } });
    const replay = await completeInboxDocument(requestContext(), complete); expect(replay.idempotentReplay).toBe(true);
    expect((await owner.query("SELECT count(*)::int AS n FROM document_evidence_assets WHERE organization_id=$1", [ids.org])).rows[0].n).toBe(1);
    invoiceDownload = { assetId: recovered.item.assetId!, sourceDocumentId: recovered.item.sourceDocumentId! };
    const download = await downloadDocumentEvidence({ context: requestContext(), ...invoiceDownload }); expect(download.bytes).toEqual(png);
    await expect(completeInboxDocument(requestContext(), { ...complete, reason: "Changed completion arguments" })).rejects.toThrow(/different arguments/);
  });
  it("files reviewed zero usage invoices with supporting purchase evidence without creating accounting", async () => {
    const related = (await owner.query("SELECT id,version,content_hash FROM source_documents WHERE organization_id=$1 AND source_number=$2 ORDER BY version DESC LIMIT 1", [ids.org,draftInput.sourceNumber])).rows[0];
    const before = (await owner.query("SELECT (SELECT count(*)::int FROM source_documents WHERE organization_id=$1) AS sources,(SELECT count(*)::int FROM journal_entries WHERE organization_id=$1) AS journals,(SELECT count(*)::int FROM open_items WHERE organization_id=$1) AS items", [ids.org])).rows[0];
    for (const treatment of ["PREPAID_USAGE_REVIEWED_SEPARATELY", "OFFSETTING_CREDITS"] as const) {
      const row = await discover(`zero-${treatment}.png`, treatment);
      const claim = randomUUID(); await claimInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
      const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
      const command = { itemId: row.id, claimId: claim, sha256: read.sha256,
        metadata: { documentType: "PURCHASE_INVOICE" as const, documentDate: "2026-10-01", counterparty: "Synthetic prepaid provider", reference: `ZERO-${treatment}`, currency: "USD", total: "0.00" },
        action: { type: "REVIEWED_NO_ACCOUNTING" as const, confirmed: true as const, treatment,
          relatedEvidence: { type: "SOURCE_DOCUMENT" as const, sourceDocumentId: related.id, expectedVersion: related.version, expectedContentHash: related.content_hash } },
        reason: "Reviewed original zero invoice; no new payable or expense is authorized" };
      await expect(completeInboxDocument(requestContext(), { ...command, metadata: { ...command.metadata, total: "1.00" } })).rejects.toMatchObject({ code: "STORAGE_ZERO_INVOICE_REVIEW" });
      await expect(completeInboxDocument(requestContext(), { ...command, action: { ...command.action, relatedEvidence: { ...command.action.relatedEvidence, expectedVersion: related.version + 1 } } })).rejects.toMatchObject({ code: "STORAGE_RELATED_EVIDENCE_STALE" });
      cloud.moveFailsOnce = true;
      const saved = await completeInboxDocument(requestContext(), command);
      expect(saved.item).toMatchObject({ sourceDocumentId: null, filingMetadata: command.metadata,
        noAccountingReview: { treatment, reason: command.reason, sourceSha256: read.sha256, accountingMutation: "NONE", relatedEvidence: command.action.relatedEvidence } });
      expect((await completeInboxDocument(requestContext(), command)).item.filing?.state).toBe("RETRY_WAIT");
      await withTenantTransaction(requestContext(), (client) => client.query("UPDATE document_inbox_items SET filing_next_retry_at=now()-interval '1 second' WHERE organization_id=$1 AND id=$2", [ids.org, row.id]));
      const replay = await completeInboxDocument(requestContext(), command);
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.item.status).toBe("FILED");
      expect(replay.item.filingMetadata?.documentType).toBe("PURCHASE_INVOICE");
      await expect(completeInboxDocument(requestContext(), { ...command, reason: "Changed review reason" })).rejects.toMatchObject({ code: "STORAGE_COMPLETION_CONFLICT" });
      const duplicate = await discover(`duplicate-${treatment}.png`, `new-bytes-${treatment}`);
      const duplicateClaim = randomUUID(); await claimInboxDocument(requestContext(), { itemId: duplicate.id, claimId: duplicateClaim });
      const duplicateRead = await readInboxDocument(requestContext(), { itemId: duplicate.id, claimId: duplicateClaim });
      await expect(completeInboxDocument(requestContext(), { ...command, itemId: duplicate.id, claimId: duplicateClaim, sha256: duplicateRead.sha256 })).rejects.toMatchObject({ code: "STORAGE_POSSIBLE_DUPLICATE" });
    }
    const after = (await owner.query("SELECT (SELECT count(*)::int FROM source_documents WHERE organization_id=$1) AS sources,(SELECT count(*)::int FROM journal_entries WHERE organization_id=$1) AS journals,(SELECT count(*)::int FROM open_items WHERE organization_id=$1) AS items", [ids.org])).rows[0];
    expect(after).toEqual(before);
  });
  it("archives structured CSV evidence with a canonical MIME and rejects MIME values outside the database allowlist", async () => {
    const csv = Buffer.from("date,description,amount\n2026-09-01,Opening balance,100.00\n");
    const row = await discoverDocument("statement.csv", "application/csv", csv);
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    expect(read.mimeType).toBe("text/csv");

    const archiveCommand = {
      itemId: row.id,
      claimId: claim,
      sha256: read.sha256,
      metadata: {
        documentType: "STATEMENT" as const,
        documentDate: "2026-09-01",
        counterparty: "Test Bank",
        currency: "USD",
      },
      action: { type: "ARCHIVE_ONLY" as const },
      reason: "Archive validated structured statement evidence",
    };
    const saved = await completeInboxDocument(requestContext(), archiveCommand);
    expect(saved.item).toMatchObject({ status: "FILED", mimeType: "text/csv" });
    expect(saved.item.canonicalName).toMatch(/\.csv$/);
    const assetId = saved.item.assetId!;
    const replay = await completeInboxDocument(requestContext(), archiveCommand);
    expect(replay).toMatchObject({
      filingPending: false,
      idempotentReplay: true,
      item: { id: row.id, status: "FILED", assetId },
    });
    const stored = (await owner.query(
      "SELECT mime_type,storage_backend,content_ciphertext,sha256 FROM document_evidence_assets WHERE organization_id=$1 AND id=$2",
      [ids.org, assetId],
    )).rows[0];
    expect(stored).toEqual({
      mime_type: "text/csv",
      storage_backend: "CLOUD",
      content_ciphertext: null,
      sha256: read.sha256,
    });

    const canonicalMimeTypes = [
      "application/pdf",
      "image/png",
      "image/jpeg",
      "text/csv",
      "text/tab-separated-values",
      "text/plain",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "message/rfc822",
    ];
    const insertProbe = `INSERT INTO document_evidence_assets
      (id,organization_id,owner_module,filename_ciphertext,content_ciphertext,storage_backend,
       storage_connection_id,provider_file_id,key_version,mime_type,byte_size,sha256,
       scanner_version,scanned_at,uploaded_by,idempotency_key,command_hash)
      SELECT $2,organization_id,owner_module,filename_ciphertext,content_ciphertext,storage_backend,
       storage_connection_id,provider_file_id,key_version,$3,byte_size,sha256,
       scanner_version,now(),$4,$5,repeat('e',64)
      FROM document_evidence_assets WHERE organization_id=$1 AND id=$6
      RETURNING mime_type`;
    await withTenantTransaction(requestContext(), async (client) => {
      for (const mimeType of canonicalMimeTypes) {
        await client.query("SAVEPOINT evidence_mime_probe");
        try {
          const inserted = await client.query(insertProbe, [
            ids.org, randomUUID(), mimeType, ids.actor, randomUUID(), assetId,
          ]);
          expect(inserted.rows).toEqual([{ mime_type: mimeType }]);
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT evidence_mime_probe");
          await client.query("RELEASE SAVEPOINT evidence_mime_probe");
        }
      }

      for (const mimeType of ["application/csv", "application/octet-stream", "text/html"]) {
        await client.query("SAVEPOINT unsafe_evidence_mime_probe");
        await expect(client.query(insertProbe, [
          ids.org, randomUUID(), mimeType, ids.actor, randomUUID(), assetId,
        ])).rejects.toMatchObject({
          code: "23514",
          constraint: "document_evidence_assets_metadata_check_v4",
        });
        await client.query("ROLLBACK TO SAVEPOINT unsafe_evidence_mime_probe");
        await client.query("RELEASE SAVEPOINT unsafe_evidence_mime_probe");
      }
    });
  });
  it("returns the same durable FILED result when an archived PDF response is replayed", async () => {
    const pdf = onePagePdf();
    const row = await discoverDocument("archive-response-receipt.pdf", "application/pdf", pdf);
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    expect(read).toMatchObject({
      mimeType: "image/png",
      item: { id: row.id, mimeType: "application/pdf" },
    });
    const command = {
      itemId: row.id,
      claimId: claim,
      sha256: read.sha256,
      metadata: {
        documentType: "OTHER" as const,
        documentDate: "2026-09-21",
        counterparty: "Corporations Canada",
        reference: "663257780013602920",
        currency: "CAD",
        total: "13.80",
      },
      action: { type: "ARCHIVE_ONLY" as const },
      reason: "Archive the reviewed PDF receipt as durable evidence",
    };
    const first = await completeInboxDocument(requestContext(), command);
    const assetId = first.item.assetId!;
    expect(first).toMatchObject({ filingPending: false, idempotentReplay: false, item: { id: row.id, status: "FILED", assetId } });
    await expect(completeInboxDocument(requestContext(), command)).resolves.toMatchObject({
      filingPending: false,
      idempotentReplay: true,
      item: { id: row.id, status: "FILED", assetId },
    });
    expect((await owner.query(
      "SELECT count(*)::int AS count FROM document_evidence_assets WHERE organization_id=$1 AND id=$2",
      [ids.org, assetId],
    )).rows).toEqual([{ count: 1 }]);
  });
  it("returns a durable MCP completion before the cloud move and replays without duplicating evidence", async () => {
    const bytes = Buffer.from("date,amount\n2026-09-01,13.80\n");
    const row = await discoverDocument("deferred-statement.csv", "text/csv", bytes);
    const claimId = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: row.id, claimId });
    const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId });
    const command = {
      itemId: row.id, claimId, sha256: read.sha256,
      metadata: { documentType: "STATEMENT" as const, documentDate: "2026-09-01", counterparty: "Test Bank" },
      action: { type: "ARCHIVE_ONLY" as const }, reason: "Archive validated bank statement",
    };
    const movesBefore = cloud.moves;
    const first = await completeInboxDocument(requestContext(), command, true);
    expect(first).toMatchObject({ completionHandle: row.id, filingPending: true, idempotentReplay: false,
      item: { id: row.id, status: "READY_TO_FILE" } });
    const replay = await completeInboxDocument(requestContext(), command, true);
    expect(replay).toMatchObject({ completionHandle: row.id, filingPending: true, idempotentReplay: true,
      item: { id: row.id, status: "READY_TO_FILE", assetId: first.item.assetId } });
    expect(cloud.moves).toBe(movesBefore);
    expect((await owner.query("SELECT count(*)::int AS count FROM document_evidence_assets WHERE organization_id=$1 AND id=$2",
      [ids.org, first.item.assetId])).rows[0].count).toBe(1);
    await retryDocumentFiling(requestContext(), { itemId: row.id });
    const filed = await completeInboxDocument(requestContext(), command, true);
    expect(filed).toMatchObject({ completionHandle: row.id, filingPending: false, idempotentReplay: true,
      item: { id: row.id, status: "FILED", assetId: first.item.assetId } });
    expect(cloud.moves).toBe(movesBefore + 1);
  });
  it("extracts EML attachments exactly once with source lineage and preserves the original", async () => {
    const boundary = "finlynq-eml-test";
    const eml = Buffer.from([
      "From: CGI Receipts <billing@example.test>",
      "Subject: Name search receipt",
      "Date: Fri, 18 Sep 2026 12:30:00 +0000",
      `Content-Type: multipart/mixed; boundary=${boundary}`,
      "",
      `--${boundary}`,
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Receipt total: CAD 13.39</p><script>notReturned()</script>",
      `--${boundary}`,
      "Content-Type: image/png; name=eml-extracted-receipt.png",
      "Content-Disposition: attachment; filename=eml-extracted-receipt.png",
      "Content-Transfer-Encoding: base64",
      "",
      png.toString("base64"),
      `--${boundary}--`,
      "",
    ].join("\r\n"));
    const uploadCount = cloud.uploads;
    const source = await discoverDocument("Name search receipt.eml", "application/octet-stream", eml);
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: source.id, claimId: claim });
    const first = await readInboxDocument(requestContext(), { itemId: source.id, claimId: claim });
    expect(first).toMatchObject({ contentKind: "EMAIL", mimeType: "message/rfc822", pageCount: 1 });
    expect(first.text).toContain("Receipt total: CAD 13.39");
    expect(first.text).not.toContain("notReturned");
    const firstPreview = first.preview as { attachments: Array<{ filename: string; status: string; sha256?: string; inboxItemId?: string }> };
    const extracted = firstPreview.attachments[0];
    expect(extracted).toMatchObject({ filename: "eml-extracted-receipt.png", status: "EXTRACTED" });
    expect(extracted.sha256).toBe(checksum);
    expect(cloud.uploads).toBe(uploadCount + 1);

    await withTenantTransaction(requestContext(), async (client) => {
      const row = (await client.query(
        "SELECT * FROM document_inbox_items WHERE organization_id=$1 AND id=$2",
        [ids.org, source.id],
      )).rows[0];
      const metadata = await itemSourceMetadata(client, row);
      const stale = await encryptStorageValue(client, row, "document_inbox_items", "metadata_ciphertext", {
        ...metadata,
        errorCode: "STORAGE_EXTENSION_UNSUPPORTED",
        reason: "Legacy unsupported-extension result",
      });
      await client.query(
        "UPDATE document_inbox_items SET metadata_ciphertext=$3 WHERE organization_id=$1 AND id=$2",
        [ids.org, source.id, stale],
      );
    });
    const selfHealedListing = (await listDocumentInbox(requestContext())).items.find((item) => item.id === source.id);
    expect(selfHealedListing).toMatchObject({ errorCode: null, reason: null });

    const replay = await readInboxDocument(requestContext(), { itemId: source.id, claimId: claim });
    const replayPreview = replay.preview as { attachments: Array<{ status: string; inboxItemId?: string }> };
    expect(replayPreview.attachments[0]).toMatchObject({ status: "EXTRACTED", inboxItemId: extracted.inboxItemId });
    expect((replay as { processingAttempts: Array<{ outcome: string; errorCode: string | null; safeMessage: string | null }> }).processingAttempts)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: "FAILED", errorCode: "STORAGE_EXTENSION_UNSUPPORTED", safeMessage: "Legacy unsupported-extension result" }),
        expect.objectContaining({ outcome: "SUCCEEDED", errorCode: null, safeMessage: null }),
      ]));
    expect(cloud.uploads).toBe(uploadCount + 1);
    const extractedItem = (await listDocumentInbox(requestContext())).items.find((item) => item.id === extracted.inboxItemId);
    expect(extractedItem?.sourceMessages).toEqual([expect.objectContaining({
      messageItemId: source.id,
      attachmentIndex: 1,
      attachmentSha256: checksum,
    })]);

    const duplicateSource = await discoverDocument("Duplicate name search receipt.eml", "message/rfc822", eml);
    const duplicateClaim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: duplicateSource.id, claimId: duplicateClaim });
    const duplicateRead = await readInboxDocument(requestContext(), { itemId: duplicateSource.id, claimId: duplicateClaim });
    const duplicatePreview = duplicateRead.preview as { attachments: Array<{ inboxItemId?: string }> };
    expect(duplicatePreview.attachments[0]?.inboxItemId).toBe(extracted.inboxItemId);
    expect(cloud.uploads).toBe(uploadCount + 1);
    const sharedAttachment = (await listDocumentInbox(requestContext())).items.find((item) => item.id === extracted.inboxItemId);
    expect(sharedAttachment?.sourceMessages).toHaveLength(2);

    const archiveCommand = {
      itemId: source.id,
      claimId: claim,
      sha256: first.sha256,
      metadata: { documentType: "OTHER" as const, documentDate: "2026-09-18", counterparty: "CGI Receipts" },
      action: { type: "ARCHIVE_ONLY" as const },
      reason: "Preserve the original email after reviewing its receipt attachment",
    };
    const saved = await completeInboxDocument(requestContext(), archiveCommand);
    expect(saved.item).toMatchObject({ status: "FILED", mimeType: "message/rfc822" });
    expect(saved.item.canonicalName).toMatch(/\.eml$/);
    await expect(completeInboxDocument(requestContext(), archiveCommand)).resolves.toMatchObject({
      filingPending: false,
      idempotentReplay: true,
      item: { id: source.id, status: "FILED", assetId: saved.item.assetId },
    });
    expect((await owner.query(
      "SELECT mime_type FROM document_evidence_assets WHERE organization_id=$1 AND id=$2",
      [ids.org, saved.item.assetId],
    )).rows).toEqual([{ mime_type: "message/rfc822" }]);
  });
  it("downloads an exact bank-statement evidence link through real PostgreSQL tenant SQL", async () => {
    // The banking migration suite proves the deferred lineage trigger separately.
    // This fixture bypasses those insert triggers only to exercise this service's
    // real app-role query, RLS, live permission, cloud boundary, and checksum path.
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO bank_statement_imports(
           id, organization_id, inbox_item_id, evidence_asset_id,
           external_account_id, sync_run_id, reconciliation_session_id,
           source_sha256, extraction_version, extraction_ciphertext, key_version,
           preview_hash, statement_start_on, statement_end_on, opening_balance,
           closing_balance, currency_code, included_row_count, excluded_row_count,
           duplicate_row_count, created_by
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,'finlynq.statement.v1',repeat('x',60),1,
           $9,'2026-09-01','2026-09-30',0,1,'USD',1,0,0,$10
         )`,
        [
          statementImportId,
          ids.org,
          itemId,
          invoiceDownload.assetId,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          checksum,
          "c".repeat(64),
          ids.actor,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const download = await downloadBankStatementEvidence({
      context: requestContext(),
      statementImportId,
      assetId: invoiceDownload.assetId,
    });
    expect(download.bytes).toEqual(png);
    download.bytes.fill(0);
    await expect(downloadBankStatementEvidence({
      context: requestContext({ organizationId: ids.other }),
      statementImportId,
      assetId: invoiceDownload.assetId,
    })).rejects.toThrow();
  });

  it("flags rescans of the same invoice even when their file checksums differ", async () => {
    const duplicate = await discover("rescan.png", "rescan"); const claim = randomUUID(); await claimInboxDocument(requestContext(), { itemId: duplicate.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: duplicate.id, claimId: claim });
    await expect(completeInboxDocument(requestContext(), { ...complete, itemId: duplicate.id, claimId: claim, sha256: read.sha256, action: { type: "CREATE_DRAFT", draft: { ...draftInput, sourceNumber: "OTHER-NUMBER" } } })).rejects.toThrow(/already be recorded/);
    await reviewInboxDocument(requestContext(), { itemId: duplicate.id, claimId: claim, reason: "Possible duplicate invoice needs review" });
    expect((await listDocumentInbox(requestContext(), { status: "NEEDS_REVIEW" })).items.some((item) => item.id === duplicate.id)).toBe(true);
  });
  it("links supporting evidence to the exact current draft and retains historical downloads", async () => {
    const row = await discover("receipt.png", "receipt"); const claim = randomUUID(); await claimInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    const saved = await completeInboxDocument(requestContext(), { itemId: row.id, claimId: claim, sha256: read.sha256, metadata: { documentType: "RECEIPT", documentDate: "2026-09-04", counterparty: "Acme" },
      action: { type: "LINK_DRAFT", kind: "SUPPLIER_BILL", sourceNumber: draftInput.sourceNumber, expectedVersion: 1, purpose: "RECEIPT" }, reason: "Retain supporting receipt" });
    expect(saved.item.status).toBe("FILED");
    expect((await owner.query("SELECT max(version)::int AS n FROM source_documents WHERE organization_id=$1", [ids.org])).rows[0].n).toBe(2);
    receiptDownload = { assetId: saved.item.assetId!, sourceDocumentId: saved.item.sourceDocumentId! };
    expect((await downloadDocumentEvidence({ context: requestContext(), ...receiptDownload })).bytes).toEqual(Buffer.concat([png, Buffer.from("receipt")]));
  });
  it("reads an already FILED CSV linked to a supplier bill without another upload", async () => {
    const csv = Buffer.from("posted,amount\n2026-09-04,-10.00\n");
    const row = await discoverDocument("filed-bank-evidence.csv", "text/csv", csv);
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId: claim });
    const uploadsBefore = cloud.uploads;
    const saved = await completeInboxDocument(requestContext(), {
      itemId: row.id, claimId: claim, sha256: read.sha256,
      metadata: { documentType: "OTHER", documentDate: "2026-09-04", counterparty: "Test Bank" },
      action: { type: "LINK_DRAFT", kind: "SUPPLIER_BILL", sourceNumber: draftInput.sourceNumber,
        expectedVersion: 2, purpose: "SUPPORTING" },
      reason: "Retain the original bank export as supporting evidence",
    });
    expect(saved.item.status).toBe("FILED");
    const identity = { itemId: row.id, assetId: saved.item.assetId!, sourceDocumentId: saved.item.sourceDocumentId!, sha256: read.sha256 };
    const page = await readFiledStatement(requestContext(), { ...identity, page: 1 });
    expect(page).toMatchObject({ ...identity, page: 1, pageCount: 1, contentKind: "DELIMITED_TEXT" });
    expect(page.text).toContain("-10.00");
    expect(cloud.uploads).toBe(uploadsBefore);
    await expect(readFiledStatement(requestContext({ organizationId: ids.other }), { ...identity, page: 1 })).rejects.toThrow();
    const extraction = {
      extractionVersion: "finlynq.statement.v1" as const, importMode: "TRANSACTION_EXPORT" as const,
      institution: "Synthetic bank", maskedAccount: "••1234", accountKind: "CASH" as const,
      currency: "USD", statementStartOn: "2026-09-04", statementEndOn: "2026-09-04",
      rows: [{ rowNumber: 1, postedOn: "2026-09-04", direction: "DECREASE" as const,
        sourceKind: "FEE" as const, amount: "10.00" }],
    };
    const preview = previewBankStatementExtraction(extraction);
    expect(preview.readyToImport).toBe(true);
    const before = (await owner.query("SELECT count(*)::int AS sources,(SELECT count(*)::int FROM journal_entries WHERE organization_id=$1) AS journals FROM source_documents WHERE organization_id=$1", [ids.org])).rows[0];
    const importInput = { ...identity, extraction, mapping: { mode: "CREATE_OR_REUSE_ACCOUNT" as const,
      legalEntityId: ids.entity, ledgerId: ids.bankLedger, accountCombinationId: ids.bankCashCombination },
      previewHash: preview.previewHash, confirmed: true as const,
      reason: "Import the reviewed filed bank-fee export from original evidence" };
    const imported = await importFiledStatement(requestContext(), importInput);
    expect(imported).toMatchObject({ evidenceAssetId: identity.assetId, importedRowCount: 1 });
    expect(await importFiledStatement(requestContext(), importInput)).toMatchObject({
      statementImportId: imported.statementImportId, idempotentReplay: true, importedRowCount: 1,
    });
    const after = (await owner.query("SELECT count(*)::int AS sources,(SELECT count(*)::int FROM journal_entries WHERE organization_id=$1) AS journals FROM source_documents WHERE organization_id=$1", [ids.org])).rows[0];
    expect(after).toEqual(before);
    expect(cloud.uploads).toBe(uploadsBefore);
  });
  it("downloads invoice/receipt pairs and repeated assets concurrently for multiple users", async () => {
    cloud.activeDownloads = 0; cloud.maximumConcurrentDownloads = 0; cloud.downloadDelayMilliseconds = 40;
    const authorized = [
      { context: requestContext(), ...invoiceDownload },
      { context: requestContext(), ...receiptDownload },
      { context: requestContext(), ...invoiceDownload },
      { context: requestContext(), ...receiptDownload },
      { context: requestContext({ actorId: ids.reader, sessionId: ids.readerSession }), ...invoiceDownload },
      { context: requestContext({ actorId: ids.reader, sessionId: ids.readerSession }), ...receiptDownload },
    ];
    try {
      const outcomes = await Promise.allSettled([
        ...authorized.map((input) => downloadDocumentEvidence(input)),
        downloadDocumentEvidence({
          context: requestContext({ organizationId: ids.other }),
          ...invoiceDownload,
        }),
      ]);
      expect(outcomes.at(-1)?.status).toBe("rejected");
      const results = outcomes.slice(0, -1).map((outcome) => {
        if (outcome.status !== "fulfilled") throw outcome.reason;
        return outcome.value;
      });
      expect(results.map((result) => result.metadata.sha256)).toEqual([
        checksum,
        createHash("sha256").update(Buffer.concat([png, Buffer.from("receipt")])).digest("hex"),
        checksum,
        createHash("sha256").update(Buffer.concat([png, Buffer.from("receipt")])).digest("hex"),
        checksum,
        createHash("sha256").update(Buffer.concat([png, Buffer.from("receipt")])).digest("hex"),
      ]);
      expect(cloud.maximumConcurrentDownloads).toBeGreaterThan(1);
      for (const result of results) result.bytes.fill(0);
    } finally { cloud.downloadDelayMilliseconds = 0; }
  });
  it("returns bounded retry guidance when credential refresh is contended", async () => {
    await withTenantTransaction(requestContext(), async (client) => {
      const encrypted = await encryptStorageValue(
        client,
        { id: ids.connection, organization_id: ids.org, key_version: 1 },
        "document_storage_connections",
        "credentials_ciphertext",
        { accessToken: "expired-test", refreshToken: "test-refresh", expiresAt: 0 },
      );
      await client.query(
        "UPDATE document_storage_connections SET credentials_ciphertext=$2 WHERE id=$1",
        [ids.connection, encrypted],
      );
    });
    const blocker = await owner.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM document_storage_connections WHERE id=$1 FOR UPDATE", [ids.connection]);
      await expect(downloadDocumentEvidence({ context: requestContext(), ...invoiceDownload })).rejects.toMatchObject({
        code: "STORAGE_RETRYABLE",
        retryAfterSeconds: 1,
      });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    vi.mocked(exchangeStorageToken).mockClear();
    cloud.exchangeDelayMilliseconds = 40;
    cloud.exchangeProbe = async () => {
      const probe = await owner.connect();
      try {
        await probe.query("BEGIN");
        await probe.query(
          "SELECT id FROM document_storage_connections WHERE id=$1 FOR UPDATE NOWAIT",
          [ids.connection],
        );
      } finally {
        await probe.query("ROLLBACK").catch(() => undefined);
        probe.release();
      }
    };
    try {
      const retried = await Promise.all(Array.from({ length: 6 }, () => (
        downloadDocumentEvidence({ context: requestContext(), ...invoiceDownload })
      )));
      expect(exchangeStorageToken).toHaveBeenCalledTimes(1);
      expect(retried.every((result) => result.bytes.equals(png))).toBe(true);
      for (const result of retried) result.bytes.fill(0);
    } finally {
      cloud.exchangeDelayMilliseconds = 0;
      cloud.exchangeProbe = undefined;
    }
  });
  it("fails closed when a reader loses authorization during a cloud transfer", async () => {
    cloud.downloadDelayMilliseconds = 80;
    const pending = downloadDocumentEvidence({
      context: requestContext({ actorId: ids.reader, sessionId: ids.readerSession }),
      ...invoiceDownload,
    });
    try {
      for (let attempt = 0; attempt < 100 && cloud.activeDownloads === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(cloud.activeDownloads).toBeGreaterThan(0);
      await owner.query("UPDATE organization_memberships SET active=false WHERE id=$1", [ids.readerMembership]);
      await expect(pending).rejects.toThrow();
    } finally {
      cloud.downloadDelayMilliseconds = 0;
      await owner.query("UPDATE organization_memberships SET active=true WHERE id=$1", [ids.readerMembership]);
    }
  });
  it("blocks changed source content, malware, and expired claims", async () => {
    const item = await discover("changing.png"); const claim = randomUUID(); await claimInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const providerId = (await owner.query("SELECT provider_file_id FROM document_inbox_items WHERE id=$1", [item.id])).rows[0].provider_file_id;
    cloud.files.set(providerId, { ...cloud.files.get(providerId)!, version: "v2" });
    await expect(readInboxDocument(requestContext(), { itemId: item.id, claimId: claim })).rejects.toThrow(/changed/);
    await syncDocumentInbox(requestContext(), { connectionId: ids.connection, restart: true });
    await claimInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    cloud.scanFails = true;
    try {
      await expect(readInboxDocument(requestContext(), { itemId: item.id, claimId: claim })).rejects.toThrow(/malware/);
    } finally {
      cloud.scanFails = false;
    }
    await withTenantTransaction(requestContext(), (client) => client.query("UPDATE document_inbox_items SET lease_until=now()-interval '1 minute' WHERE id=$1", [item.id]));
    await expect(readInboxDocument(requestContext(), { itemId: item.id, claimId: claim })).rejects.toThrow(/Claim/);
    await expect(withTenantTransaction(requestContext(), (client) => client.query("DELETE FROM document_inbox_items WHERE id=$1", [item.id]))).rejects.toThrow();
  });
  it("recovers an uploaded original after a lost response without another upload or persisted bytes", async () => {
    const uploadCount = cloud.uploads;
    const command = { connectionId: ids.connection, filename: "upload.png", mimeType: "image/png" as const, byteSize: png.length, sha256: checksum, contentBase64: png.toString("base64"), idempotencyKey: randomUUID() };
    cloud.uploadFailsOnce = true;
    await expect(uploadInboxDocument(requestContext(), command)).rejects.toThrow(/lost upload/);
    const saved = await uploadInboxDocument(requestContext(), command);
    expect(saved.item.filename).toBe("upload.png"); expect(saved.item.status).toBe("PENDING");
    expect((await uploadInboxDocument(requestContext(), command)).idempotentReplay).toBe(true);
    expect(cloud.uploads).toBe(uploadCount + 1);
    await expect(uploadInboxDocument(requestContext(), { ...command, filename: "different.png" })).rejects.toThrow(/different file/);
    const record = (await owner.query("SELECT metadata_ciphertext,upload_hash FROM document_inbox_items WHERE id=$1", [saved.item.id])).rows[0];
    expect(record.metadata_ciphertext).not.toContain(command.contentBase64); expect(record.upload_hash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("rejects new broad Google grants while retaining legacy connection metadata", async () => {
    const command = { provider: "GOOGLE_DRIVE" as const, legalEntityId: ids.entity, module: "payables" as const, label: "Another inbox", sharedWithOrganization: true as const, accessAcknowledged: true as const };
    const before = (await owner.query("SELECT count(*)::int AS n FROM document_storage_connections WHERE organization_id=$1", [ids.org])).rows[0].n;
    await expect(startStorageConnection(principal, command)).rejects.toMatchObject({ code: "STORAGE_AUTHORIZATION_UNSUPPORTED" });
    expect((await owner.query("SELECT count(*)::int AS n FROM document_storage_connections WHERE organization_id=$1", [ids.org])).rows[0].n).toBe(before);
    expect((await listStorageConnections(requestContext()))[0].access.mode).toBe("GOOGLE_LEGACY_DRIVE");
  });
  it("rejects unexpected children before recording metadata and discovers later external drops", async () => {
    const outside = addFile("outside.png"); cloud.files.set(outside, { ...cloud.files.get(outside)!, parentId: "outside" });
    cloud.injectedChild = outside;
    try { await expect(syncDocumentInbox(requestContext(), { connectionId: ids.connection })).rejects.toThrow(/outside/); }
    finally { cloud.injectedChild = ""; }
    expect((await owner.query("SELECT id FROM document_inbox_items WHERE provider_file_id=$1", [outside])).rows).toEqual([]);
    const late = await discover("added-directly-in-drive.png"); expect(late.status).toBe("PENDING");
    const lateClaim = randomUUID(); await claimInboxDocument(requestContext(), { itemId: late.id, claimId: lateClaim });
    const read = await readInboxDocument(requestContext(), { itemId: late.id, claimId: lateClaim });
    expect(read.imageBase64).toBe(png.toString("base64")); expect(read.sha256).toBe(checksum);
  });
  it("rejects a source moved during reading even if its contents and version stay the same", async () => {
    const item = await discover("moved-during-read.png"); const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const id = (await owner.query("SELECT provider_file_id FROM document_inbox_items WHERE id=$1", [item.id])).rows[0].provider_file_id;
    cloud.movedDuringDownload = id;
    try { await expect(readInboxDocument(requestContext(), { itemId: item.id, claimId: claim })).rejects.toThrow(/moved/); }
    finally { cloud.movedDuringDownload = ""; }
  });
  it("preserves old attachment access while denying moved originals and other organizations", async () => {
    const row = (await owner.query("SELECT asset_id,source_document_id,provider_file_id FROM document_inbox_items WHERE id=$1", [itemId])).rows[0];
    const input = { context: requestContext(), assetId: row.asset_id, sourceDocumentId: row.source_document_id };
    const file = cloud.files.get(row.provider_file_id)!; const inbox = cloud.files.get("inbox")!;
    cloud.files.delete("inbox");
    try { expect((await downloadDocumentEvidence(input)).bytes).toEqual(png); }
    finally { cloud.files.set("inbox", inbox); }
    cloud.files.set(row.provider_file_id, { ...file, parentId: "outside" });
    try { await expect(downloadDocumentEvidence(input)).rejects.toThrow(); }
    finally { cloud.files.set(row.provider_file_id, file); }
    const other = { ...requestContext(), organizationId: ids.other };
    expect(await listStorageConnections(other)).toEqual([]);
    await expect(syncDocumentInbox(other, { connectionId: ids.connection })).rejects.toThrow();
    await expect(downloadDocumentEvidence({ ...input, context: other })).rejects.toThrow();
    await expect(disconnectStorage(other, ids.connection)).rejects.toThrow();
    await expect(startStorageConnection({ ...principal, organizationId: ids.other }, { provider: "GOOGLE_DRIVE", legalEntityId: ids.entity, module: "payables", label: "Purchases", connectionId: ids.connection, sharedWithOrganization: true, accessAcknowledged: true })).rejects.toThrow();
  });
  it("rejects moved inboxes and missing archives without creating replacement locations", async () => {
    const inbox = cloud.files.get("inbox")!; cloud.files.set("inbox", { ...inbox, parentId: "outside" });
    try { await expect(syncDocumentInbox(requestContext(), { connectionId: ids.connection })).rejects.toThrow(/outside/); }
    finally { cloud.files.set("inbox", inbox); }
    const row = (await owner.query("SELECT asset_id,source_document_id FROM document_inbox_items WHERE id=$1", [itemId])).rows[0];
    const archive = cloud.files.get("archive")!; cloud.files.delete("archive");
    try { await expect(downloadDocumentEvidence({ context: requestContext(), assetId: row.asset_id, sourceDocumentId: row.source_document_id })).rejects.toThrow(/missing/i); }
    finally { cloud.files.set("archive", archive); }
  });
  it("renews expired credentials and surfaces revocation without changing folder identity", async () => {
    async function expire() {
      await withTenantTransaction(requestContext(), async (client) => {
        const value = await encryptStorageValue(client, { id: ids.connection, organization_id: ids.org, key_version: 1 }, "document_storage_connections", "credentials_ciphertext", { accessToken: "expired-test", refreshToken: "test-refresh", expiresAt: 0 });
        await client.query("UPDATE document_storage_connections SET credentials_ciphertext=$2 WHERE id=$1", [ids.connection, value]);
      });
    }
    await expire(); await syncDocumentInbox(requestContext(), { connectionId: ids.connection });
    expect(exchangeStorageToken).toHaveBeenCalledWith("GOOGLE_DRIVE", { refreshToken: "test-refresh" });
    await expire(); vi.mocked(exchangeStorageToken).mockRejectedValueOnce(new StorageError("STORAGE_RECONNECT", "Authorization revoked; reconnect the original account"));
    await expect(syncDocumentInbox(requestContext(), { connectionId: ids.connection })).rejects.toMatchObject({ code: "STORAGE_RECONNECT" });
    expect((await listStorageConnections(requestContext()))[0].inboxUrl).toContain("/inbox");
    await syncDocumentInbox(requestContext(), { connectionId: ids.connection });
  });
  it("completes a valid browser handoff for the original cloud account", async () => {
    await withTenantTransaction(requestContext(), (client) => client.query("UPDATE document_storage_connections SET sync_cursor='old-cursor' WHERE id=$1", [ids.connection]));
    const started = await startStorageConnection(principal, { provider: "GOOGLE_DRIVE", legalEntityId: ids.entity, module: "payables", label: "Purchases", connectionId: ids.connection, sharedWithOrganization: true, accessAcknowledged: true });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await finishStorageConnection(principal, "GOOGLE_DRIVE", state, "code")).connectionId).toBe(ids.connection);
    expect((await owner.query("SELECT sync_cursor FROM document_storage_connections WHERE id=$1", [ids.connection])).rows[0].sync_cursor).toBeNull();
    await expect(finishStorageConnection(principal, "GOOGLE_DRIVE", state, "code")).rejects.toThrow(/expired/);
    expect(cloud.provisionCalls).toBe(1); cloud.provisionCalls = 0;
  });
  it("files one original against two sealed-period journals and reuses it on a third", async () => {
    const periodId = randomUUID();
    const journals = [randomUUID(), randomUUID(), randomUUID()];
    const hash = "b".repeat(64);
    await owner.query(
      "INSERT INTO role_permissions(organization_id,role_id,permission_key) VALUES($1,$2,'mcp.ledger.read'),($1,$2,'ledger.journal.draft') ON CONFLICT DO NOTHING",
      [ids.org, ids.role],
    );
    await owner.query(
      "INSERT INTO fiscal_periods(id,organization_id,ledger_id,fiscal_year,period_number,label,starts_on,ends_on,state) VALUES($1,$2,$3,2026,6,'June 2026','2026-06-01','2026-06-30','SEALED')",
      [periodId, ids.org, ids.bankLedger],
    );
    const fixture = await owner.connect();
    try {
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL session_replication_role=replica");
      for (const [index, journalId] of journals.entries()) {
        await fixture.query(
          `INSERT INTO journal_entries(id,organization_id,legal_entity_id,ledger_id,period_id,
             journal_type_definition_id,journal_type_key,journal_type_version,source_event_key,idempotency_key,
             origin,purpose,status,accounting_date,functional_currency,description,total_debit_functional,
             total_credit_functional,content_hash,journal_number,created_by,posted_by,posted_at)
           VALUES($1,$2,$3,$4,$5,(SELECT id FROM journal_type_definitions WHERE key='ledger.manual' AND version=1),
             'ledger.manual',1,$6,$6,'USER','ROUTINE','POSTED','2026-06-04','USD','Split receipt evidence',
             $7,$7,$8,$9,$10,$10,now())`,
          [journalId, ids.org, ids.entity, ids.bankLedger, periodId, `posted-evidence:${journalId}`,
            index === 0 ? "119.00" : index === 1 ? "15.47" : "10.00", hash, 900000 + index, ids.actor],
        );
      }
      await fixture.query("COMMIT");
    } catch (error) { await fixture.query("ROLLBACK"); throw error; }
    finally { fixture.release(); }
    const bytes = Buffer.concat([png, Buffer.from("posted-original")]);
    const item = await discoverDocument("posted-original.png", "image/png", bytes);
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const command = {
      itemId: item.id, claimId: claim, sha256: read.sha256,
      metadata: {
        documentType: "PURCHASE_INVOICE" as const,
        documentDate: "2026-06-02", counterparty: "Apple",
        reference: "MC76150842", currency: "CAD", total: "134.47",
      },
      action: {
        type: "LINK_POSTED" as const, confirmed: true as const,
        targets: journals.slice(0, 2).map((journalId) => ({
          journalId, expectedContentHash: hash, expectedEvidenceRevision: 0,
        })),
      },
      reason: "Retain the original receipt on both posted entries",
    };
    const first = await completeInboxDocument(requestContext(), command, true);
    expect(first).toMatchObject({
      filingPending: true, idempotentReplay: false,
      item: { id: item.id, status: "READY_TO_FILE" },
      postedJournalEvidence: { idempotentReplay: false },
    });
    const assetId = first.item.assetId!;
    expect((await completeInboxDocument(requestContext(), command, true)).postedJournalEvidence)
      .toMatchObject({ idempotentReplay: true });
    await retryDocumentFiling(requestContext(), { itemId: item.id });
    const reused = await linkPostedJournalEvidence(requestContext(), {
      assetId, inboxItemId: item.id,
      targets: [{ journalId: journals[2], expectedContentHash: hash, expectedEvidenceRevision: 0 }],
      metadata: { documentDate: "2026-06-02", reference: "MC76150842", currency: "CAD", total: "134.47" },
      reason: "Reuse the reviewed filed original on another posted entry",
      idempotencyKey: randomUUID(),
    });
    expect(reused.links).toHaveLength(1);
    for (const journalId of journals) {
      const evidence = await listPostedJournalEvidence(requestContext(), journalId);
      expect(evidence.links[0]).toMatchObject({
        assetId, sourceInboxItemId: item.id, documentDate: "2026-06-02",
        documentTotal: "134.470000000", asset: { sha256: read.sha256 },
      });
      const download = await downloadPostedJournalEvidence(requestContext(), journalId, assetId);
      expect(download.bytes).toEqual(bytes);
      download.bytes.fill(0);
    }
    expect((await owner.query(
      "SELECT count(*)::int AS count FROM journal_evidence_links WHERE organization_id=$1 AND journal_entry_id=ANY($2::uuid[])",
      [ids.org, journals],
    )).rows[0].count).toBe(3);
    expect((await owner.query(
      "SELECT status,content_hash FROM journal_entries WHERE id=ANY($1::uuid[])",
      [journals],
    )).rows).toEqual(Array.from({ length: 3 }, () => ({ status: "POSTED", content_hash: hash })));
    bytes.fill(0);
    // Reproduce the eleven-document LINK_POSTED batch without changing accounting.
    const queued: Awaited<ReturnType<typeof completeInboxDocument>>["item"][] = [];
    for (let index = 0; index < 11; index += 1) {
      const row = await discover(`batch-${index}.png`, `filing-batch-${index}`);
      const claimId = randomUUID();
      await claimInboxDocument(requestContext(), { itemId: row.id, claimId });
      const read = await readInboxDocument(requestContext(), { itemId: row.id, claimId });
      const saved = await completeInboxDocument(requestContext(), {
        ...command, itemId: row.id, claimId, sha256: read.sha256,
        metadata: { ...command.metadata, reference: `BATCH-${index}` },
        action: { type: "LINK_POSTED", confirmed: true,
          targets: [{ journalId: journals[2], expectedContentHash: hash, expectedEvidenceRevision: index + 1 }] },
      }, true);
      queued.push(saved.item);
    }
    const accounting = async () => (await owner.query(`SELECT
      (SELECT count(*) FROM source_documents WHERE organization_id=$1) AS sources,
      (SELECT count(*) FROM journal_entries WHERE organization_id=$1) AS journals,
      (SELECT count(*) FROM open_items WHERE organization_id=$1) AS items,
      (SELECT count(*) FROM document_evidence_assets WHERE organization_id=$1) AS assets`, [ids.org])).rows[0];
    const before = await accounting();
    const unrelated = await discover("parallel-inbox-claim.png", "parallel-inbox-claim");
    const providerId = (await owner.query("SELECT provider_file_id FROM document_inbox_items WHERE id=$1", [queued[0].id])).rows[0].provider_file_id;
    let releaseDownload!: () => void;
    cloud.downloadGates.set(providerId, new Promise<void>(resolve => { releaseDownload = resolve; }));
    const movesBefore = cloud.moves;
    const firstAttempt = retryDocumentFiling(requestContext(), { itemId: queued[0].id });
    try {
      await vi.waitFor(() => expect(cloud.activeDownloads).toBeGreaterThan(0));
      expect((await getDocumentFilingStatus(requestContext(), { itemId: queued[0].id })).item.filing?.state).toBe("RUNNING");
      // Same-connection work remains available while provider I/O is paused.
      expect((await claimInboxDocument(requestContext(), { itemId: unrelated.id, claimId: randomUUID() })).item.status).toBe("CLAIMED");
      expect((await retryDocumentFiling(requestContext(), { itemId: queued[0].id })).item.filing?.state).toBe("RUNNING");
    } finally { releaseDownload(); cloud.downloadGates.delete(providerId); }
    await firstAttempt;
    expect(cloud.moves - movesBefore).toBe(1);
    // Simulate a process that died after claiming one of the saved jobs.
    await withTenantTransaction(requestContext(), client => client.query(`UPDATE document_inbox_items
      SET filing_token=$3,filing_lease_until=now()-interval '1 second',filing_heartbeat_at=now()-interval '2 minutes',filing_attempt_count=1
      WHERE organization_id=$1 AND id=$2`, [ids.org,queued[1].id,randomUUID()]));
    expect((await getDocumentFilingStatus(requestContext(), { itemId: queued[1].id })).item.filing?.state).toBe("STALLED");
    cloud.maximumConcurrentDownloads = 0;
    cloud.downloadDelayMilliseconds = 50;
    const started = Date.now();
    try {
      for (let cycle = 0; cycle < 20; cycle += 1) {
        await runDocumentFilingBatch();
        const count = (await owner.query("SELECT count(*)::int AS n FROM document_inbox_items WHERE id=ANY($1::uuid[]) AND status='FILED'", [queued.map(row=>row.id)])).rows[0].n;
        if (count === queued.length) break;
      }
    } finally { cloud.downloadDelayMilliseconds = 0; }
    const statuses = (await owner.query("SELECT id,status,asset_id,sha256,filing_attempt_count FROM document_inbox_items WHERE id=ANY($1::uuid[])", [queued.map(row=>row.id)])).rows;
    for (const row of queued) expect(statuses.find(value=>value.id===row.id)).toMatchObject({ status: "FILED", asset_id: row.assetId, sha256: row.sha256 });
    expect(statuses.find(row=>row.id===queued[1].id).filing_attempt_count).toBe(2);
    expect(cloud.maximumConcurrentDownloads).toBeGreaterThanOrEqual(1);
    expect(cloud.maximumConcurrentDownloads).toBeLessThanOrEqual(3);
    expect(cloud.moves - movesBefore).toBe(11);
    expect(await accounting()).toEqual(before);
    expect((await owner.query("SELECT status,content_hash FROM journal_entries WHERE id=ANY($1::uuid[])",[journals])).rows).toEqual(Array.from({length:3},()=>({status:"POSTED",content_hash:hash})));
    console.info(JSON.stringify({ event: "test.document_filing.batch", documents: 11, elapsedMilliseconds: Date.now()-started, maximumConcurrentDownloads: cloud.maximumConcurrentDownloads }));

  }, 60_000);
  it("creates and files a supplier credit from positive credit-note source metadata", async () => {
    const item = await discover("supplier-credit-note.png", "Synthetic unique supplier credit source");
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const command = { itemId: item.id, claimId: claim, sha256: read.sha256,
      metadata: { documentType: "CREDIT_NOTE" as const, documentDate: draftInput.documentDate,
        counterparty: "Synthetic supplier", reference: "CREDIT-INBOX-TEST", currency: "USD", total: "158.20" },
      action: { type: "CREATE_DRAFT" as const, draft: { ...draftInput, kind: "SUPPLIER_CREDIT_NOTE" as const,
        sourceNumber: "CREDIT-INBOX-TEST" } }, reason: "Review original supplier credit note" };
    const saved = await completeInboxDocument(requestContext(), command, true);
    const stored = (await owner.query("SELECT snapshot FROM source_documents WHERE id=$1", [saved.item.sourceDocumentId])).rows[0];
    expect(stored.snapshot).toMatchObject({ kind: "SUPPLIER_CREDIT_NOTE", grossTotal: "-158.20" });
    expect((await completeInboxDocument(requestContext(), command, true)).idempotentReplay).toBe(true);
    const filed = await retryDocumentFiling(requestContext(), { itemId: item.id });
    expect(filed.item.status).toBe("FILED");
    const evidence = await downloadDocumentEvidence({ context: requestContext(), assetId: filed.item.assetId!, sourceDocumentId: filed.item.sourceDocumentId! });
    expect(createHash("sha256").update(evidence.bytes).digest("hex")).toBe(read.sha256);
    evidence.bytes.fill(0);
  });
  it("binds CAD invoice rounding to the claimed scanned original and replays once", async () => {
    const item = await discover("subscription-rounding.png", "Synthetic invoice: 68.40 plus 8.88 HST at 13% equals 77.28 CAD");
    const claim = randomUUID();
    await claimInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const read = await readInboxDocument(requestContext(), { itemId: item.id, claimId: claim });
    const draft = { ...draftInput, sourceNumber: "INBOX-CAD-ROUNDING", currency: "CAD",
      fx: { ...draftInput.fx, rate: "0.75", source: "Synthetic rate" }, taxAccountCombinationId: randomUUID(),
      sourceTaxRoundingInvoice: { netAmount: "68.40", taxAmount: "8.88", grossAmount: "77.28" },
      lines: [{ ...draftInput.lines[0], netAmount: "68.40", tax: {
        packKey: "ca.on.hst", category: "STANDARD" as const, destinationCountry: "CA", destinationRegion: "ON", registrationId: "synthetic-hst-registration",
        recoverablePercent: "0", sourceTaxRounding: { amount: "8.88", reason: "Original invoice verified", evidenceReference: "subscription-rounding.png",
          reviewed: true, invoiceLine: { ratePercent: "13", jurisdiction: "CA-ON" } },
      } }],
    };
    const command = { itemId: item.id, claimId: claim, sha256: read.sha256,
      metadata: { documentType: "PURCHASE_INVOICE" as const, documentDate: draft.documentDate,
        counterparty: "Synthetic supplier", reference: draft.sourceNumber, currency: "CAD", total: "77.28" },
      action: { type: "CREATE_DRAFT" as const, draft }, reason: "Review original subscription invoice" };
    await expect(completeInboxDocument(requestContext(), { ...command,
      action: { ...command.action, draft: { ...draft, sourceTaxRoundingInvoice: { ...draft.sourceTaxRoundingInvoice, evidenceAssetId: randomUUID() } } },
    }, true)).rejects.toMatchObject({ code: "STORAGE_DRAFT_MISMATCH" });
    await expect(completeInboxDocument(requestContext(), { ...command, metadata: { ...command.metadata, total: "77.29" } }, true))
      .rejects.toMatchObject({ code: "STORAGE_TOTAL_MISMATCH" });
    const saved = await completeInboxDocument(requestContext(), command, true);
    expect((await completeInboxDocument(requestContext(), command, true)).item.sourceDocumentId).toBe(saved.item.sourceDocumentId);
    const stored = (await owner.query("SELECT snapshot FROM source_documents WHERE id=$1", [saved.item.sourceDocumentId])).rows[0];
    expect(stored.snapshot).toMatchObject({ subtotal: "68.40", taxTotal: "8.88", grossTotal: "77.28",
      evidence: [{ assetId: saved.item.assetId, purpose: "INVOICE" }],
      sourceTaxRoundingInvoice: { evidenceAssetId: saved.item.assetId },
    });
  });
  it("binds OAuth state to the session and invalidates it on disconnect", async () => {
    const started = await startStorageConnection(principal, { provider: "GOOGLE_DRIVE", legalEntityId: ids.entity, module: "payables", label: "Purchases", connectionId: ids.connection, sharedWithOrganization: true, accessAcknowledged: true });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    await expect(finishStorageConnection({ ...principal, sessionId: ids.secondSession }, "GOOGLE_DRIVE", state, "code")).rejects.toThrow(/expired/);
    await disconnectStorage(requestContext(), ids.connection);
    await expect(finishStorageConnection(principal, "GOOGLE_DRIVE", state, "code")).rejects.toThrow(/expired|revoked/);
    expect(cloud.provisionCalls).toBe(0);
    await expect(syncDocumentInbox(requestContext(), { connectionId: ids.connection })).rejects.toThrow(/unavailable/);
  });
  it("rejects an in-flight new Google handoff from the previous authorization policy", async () => {
    const connectionId = randomUUID(); const state = randomBytes(32).toString("base64url");
    const stateHash = createHash("sha256").update(state).digest("hex");
    await withTenantTransaction(requestContext(), async (client) => {
      await client.query(`INSERT INTO document_storage_connections(id,organization_id,legal_entity_id,owner_module,provider,label,key_version,created_by,oauth_state_hash)
        VALUES ($1,$2,$3,'payables','GOOGLE_DRIVE','Pending old handoff',1,$4,$5)`, [connectionId, ids.org, ids.entity, ids.actor, stateHash]);
      const oauth = { id: randomUUID(), organization_id: ids.org, key_version: 1 };
      const verifier = await encryptStorageValue(client, oauth, "document_storage_oauth", "verifier_ciphertext", "test-verifier");
      await client.query(`INSERT INTO document_storage_oauth(id,organization_id,connection_id,actor_id,session_id,state_hash,verifier_ciphertext,key_version,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,1,now()+interval '10 minutes')`, [oauth.id, ids.org, connectionId, ids.actor, ids.session, stateHash, verifier]);
    });
    vi.mocked(exchangeStorageToken).mockClear();
    await expect(finishStorageConnection(principal, "GOOGLE_DRIVE", state, "test-code")).rejects.toMatchObject({ code: "STORAGE_AUTHORIZATION_UNSUPPORTED" });
    expect(exchangeStorageToken).not.toHaveBeenCalled();
    expect(cloud.provisionCalls).toBe(0);
    expect((await owner.query("SELECT config_ciphertext,credentials_ciphertext,active FROM document_storage_connections WHERE id=$1", [connectionId])).rows[0]).toEqual({ config_ciphertext: null, credentials_ciphertext: null, active: false });
  });
});
