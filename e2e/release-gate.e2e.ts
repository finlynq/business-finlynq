import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import {
  installReleaseAcceptanceRoute,
  releaseDelete,
  releaseGet,
  releasePatch,
  releasePost,
} from "./release-acceptance";
import {
  resolveExpectedSignupMethods,
  type ReadinessState,
} from "./release-gate-expectations";

function expectedReadiness(...environmentNames: string[]): ReadinessState | null {
  const configured = environmentNames
    .map((name) => process.env[name])
    .find((value) => value !== undefined);
  if (configured === undefined) return null;
  if (configured === "true") return "ready";
  if (configured === "false") return "disabled";
  throw new Error(`${environmentNames[0]} must be true or false when configured`);
}

const expectedAccountAuthentication = expectedReadiness(
  "E2E_EXPECT_ACCOUNT_LOGIN_ENABLED",
  "ACCOUNT_LOGIN_ENABLED",
);
const expectedAccountSignup = expectedReadiness(
  "E2E_EXPECT_ACCOUNT_SIGNUP_ENABLED",
  "ACCOUNT_SIGNUP_ENABLED",
);
const expectedOidcAuthentication = expectedReadiness(
  "E2E_EXPECT_AUTH_OIDC_ENABLED",
  "AUTH_OIDC_ENABLED",
);
const expectedOidcSignup = expectedReadiness(
  "E2E_EXPECT_AUTH_OIDC_SIGNUP_ENABLED",
  "AUTH_OIDC_SIGNUP_ENABLED",
);
const expectedSignupMethods = resolveExpectedSignupMethods({
  accountAuthentication: expectedAccountAuthentication,
  passwordSignup: expectedAccountSignup,
  oidcAuthentication: expectedOidcAuthentication,
  oidcSignup: expectedOidcSignup,
});

test.beforeEach(async ({ context }) => {
  await installReleaseAcceptanceRoute(context);
});

function collectBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`page: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 500) {
      errors.push(`response: ${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return errors;
}

async function openDemo(page: Page, destination: string): Promise<void> {
  await page.goto(`/login?next=${encodeURIComponent(destination)}`);
  const demoHref = await page.getByRole("link", { name: /Open the public demo/ }).getAttribute("href");
  if (!demoHref) throw new Error("Demo login link is missing its target");

  const response = await releaseGet(page.request, demoHref);
  expect(response.status()).toBe(303);
  expect(new URL(response.headers().location).pathname).toBe(destination);
  await page.goto(destination);
  await expect(page).toHaveURL(new RegExp(`${destination.replaceAll("/", "\\/")}$`));
}

async function readDemoOrganizationName(page: Page): Promise<string> {
  const accountButton = page.getByRole("button", { name: "Open account and security menu" });
  await accountButton.click();
  const details = page.getByRole("dialog");
  await expect(details).toBeVisible();
  const match = (await details.textContent())?.match(/Northstar Demo Group/);
  expect(match, "The account menu must expose the shared demo organization name").not.toBeNull();
  await page.getByRole("button", { name: "Close account menu" }).click();
  return match?.[0] ?? "";
}

async function revokeDemoSession(page: Page): Promise<void> {
  const currentUrl = page.url();
  if (!currentUrl.startsWith("http") || !new URL(currentUrl).pathname.startsWith("/app")) return;
  await page.getByRole("button", { name: "Open account and security menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function bestEffortRevokeDemoSession(page: Page): Promise<void> {
  const currentUrl = page.url();
  if (!currentUrl.startsWith("http") || !new URL(currentUrl).pathname.startsWith("/app")) return;
  await page.getByRole("button", { name: "Open account and security menu" }).click({ timeout: 1_000 }).catch(() => undefined);
  await page.getByRole("button", { name: "Sign out" }).click({ timeout: 1_000 }).catch(() => undefined);
  await page.waitForURL(/\/$/, { timeout: 2_000 }).catch(() => undefined);
}

async function createBillDraft(
  page: Page,
  input: Readonly<{ number: string; description: string; amount: string }>,
): Promise<void> {
  await page.getByRole("button", { name: /New bill/ }).click();
  await page.getByLabel("Bill number").fill(input.number);
  await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).first().fill(input.description);
  const line = page.getByRole("group", { name: "Line 1" });
  await line.getByLabel("Description").fill(`${input.description} line`);
  await line.getByLabel("Net amount").fill(input.amount);
  await line.getByText("Tax details", { exact: true }).click();
  await line.getByRole("combobox", { name: /^Tax treatment/ }).selectOption("OUT_OF_SCOPE");
  await page.getByRole("button", { name: "Save draft" }).click();

  const bill = page.getByRole("row").filter({ hasText: input.number });
  await expect(bill).toContainText("DRAFT");
}


async function evidenceRequestHeaders(page: Page) {
  // Chromium accepts Secure cookies on loopback HTTP; APIRequestContext does
  // not. Explicitly forward this browser context's cookies for local acceptance.
  return { Origin: new URL(page.url()).origin,
    "User-Agent": await page.evaluate(() => navigator.userAgent),
    Cookie: (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ") };
}
async function attachInvoiceAndReceipt(page: Page, sourceNumber: string) {
  const headers = await evidenceRequestHeaders(page);
  let expectedVersion = 1;
  const attachments: Array<{ assetId: string; filename: string; downloadUrl: string }> = [];
  for (const purpose of ["INVOICE", "RECEIPT"] as const) {
    const bytes = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF");
    const filename = `${sourceNumber}-${purpose.toLowerCase()}.pdf`;
    const upload = { module: "payables", filename, mimeType: "application/pdf", byteSize: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), contentBase64: bytes.toString("base64"),
      idempotencyKey: crypto.randomUUID() };
    const response = await releasePost(page.request, "/api/document-evidence", { headers, data: upload });
    expect(response.status(), await response.text()).toBe(201);
    const assetId = (await response.json()).asset.assetId as string;
    const replay = await releasePost(page.request, "/api/document-evidence", { headers, data: upload });
    expect(replay.status()).toBe(200);
    expect((await replay.json()).asset.assetId).toBe(assetId);
    const link = { kind: "SUPPLIER_BILL", sourceNumber, expectedVersion, assetId, purpose,
      idempotencyKey: crypto.randomUUID(), reason: "Release acceptance source evidence" };
    const linked = await releasePost(page.request, "/api/document-evidence/links", { headers, data: link });
    expect(linked.status(), await linked.text()).toBe(201);
    const document = (await linked.json()).document;
    expectedVersion = document.version;
    const linkReplay = await releasePost(page.request, "/api/document-evidence/links", { headers, data: link });
    expect(linkReplay.status()).toBe(200);
    attachments.push({ assetId, filename, downloadUrl: `/api/document-evidence/${assetId}?sourceDocumentId=${document.id}` });
  }
  await page.reload();
  const bill = page.getByRole("row").filter({ hasText: sourceNumber });
  await bill.getByRole("button", { name: "Edit draft", exact: true }).click();
  await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).first().fill("Supplier bill with retained invoice and receipt");
  await page.getByRole("button", { name: "Save draft" }).click();
  await bill.getByRole("button", { name: "View details", exact: true }).click();
  for (const attachment of attachments) {
    await expect(page.getByRole("link", { name: attachment.filename, exact: true })).toBeVisible();
    const download = await releaseGet(page.request, attachment.downloadUrl, { headers });
    expect(download.status()).toBe(200);
    expect(download.headers()["content-disposition"]).toContain("attachment;");
    expect(download.headers()["cache-control"]).toContain("no-store");
    expect((await download.body()).toString()).toContain("%PDF-1.4");
  }
  await page.getByRole("button", { name: "Close details" }).click();
  return attachments;
}

test("public website, readiness, and security headers are release-ready", async ({ page, request }) => {
  const errors = collectBrowserErrors(page);
  const response = await page.goto("/");

  await expect(page.getByRole("heading", { level: 1 })).toContainText("Close the books with confidence");
  await expect(page.getByRole("banner").getByRole("link", { name: "Open demo" })).toBeVisible();
  const createAccount = page.getByRole("banner").getByRole("link", { name: "Create account" });
  await expect(createAccount).toBeVisible();
  expect(response?.status()).toBe(200);
  expect(response?.headers()["x-content-type-options"]).toBe("nosniff");
  expect(response?.headers()["x-frame-options"]).toBe("DENY");
  expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

  const live = await releaseGet(request, "/api/live");
  expect(live.status()).toBe(200);
  expect(live.headers()["cache-control"]).toContain("no-store");
  await expect(live.json()).resolves.toEqual({ status: "live" });

  const ready = await releaseGet(request, "/api/health");
  expect(ready.status()).toBe(200);
  expect(ready.headers()["cache-control"]).toContain("no-store");
  await expect(ready.json()).resolves.toEqual({ status: "ready" });

  await createAccount.click();
  await expect(page).toHaveURL(/\/signup$/);
  const enabledSignup = page.getByRole("heading", { level: 1, name: "Create your workspace" });
  const disabledSignup = page.getByRole("heading", {
    level: 1,
    name: "Secure account signup is being enabled",
  });
  await expect(enabledSignup.or(disabledSignup)).toBeVisible();
  const signupIsEnabled = await enabledSignup.isVisible();
  const microsoftSignup = page.getByRole("link", { name: "Sign up with Microsoft" });
  const passwordSignup = page.getByRole("button", { name: "Create account" });
  if (expectedSignupMethods) {
    expect(signupIsEnabled).toBe(expectedSignupMethods.password || expectedSignupMethods.microsoft);
    await expect(microsoftSignup).toHaveCount(expectedSignupMethods.microsoft ? 1 : 0);
    await expect(passwordSignup).toHaveCount(expectedSignupMethods.password ? 1 : 0);
  }
  if (signupIsEnabled) {
    await expect(page.getByRole("heading", { level: 1, name: "Create your workspace" })).toBeVisible();
    const microsoftSignupIsEnabled = await microsoftSignup.isVisible();
    const passwordSignupIsEnabled = await passwordSignup.isVisible();
    expect(microsoftSignupIsEnabled || passwordSignupIsEnabled).toBe(true);
    if (microsoftSignupIsEnabled) {
      await expect(microsoftSignup).toHaveAttribute("href", "/api/auth/oidc/start?intent=signup");
    }
    if (passwordSignupIsEnabled) {
      const signupVerification = page.getByLabel("Signup verification");
      await expect(signupVerification).toBeVisible();
      // Turnstile's iframe can live behind Cloudflare-controlled implementation
      // details and managed challenges may solve without displaying it. The
      // response input is created only after the public widget API renders.
      await expect(signupVerification.locator('input[name="cf-turnstile-response"]')).toHaveCount(1, {
        timeout: 15_000,
      });
    } else {
      await expect(page.locator("form")).toHaveCount(0);
    }
  } else {
    await expect(disabledSignup).toBeVisible();
    await expect(page.getByRole("link", { name: /Open the live demo/ })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in to an existing account" })).toBeVisible();
    await expect(page.locator("form")).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test("demo session protects workspace routes and is revoked by sign-out", async ({ page }) => {
  const errors = collectBrowserErrors(page);

  await page.goto("/app/journals");
  await expect(page).toHaveURL(/\/login\?next=%2Fapp%2Fjournals$/);
  if (expectedAccountAuthentication === "ready") {
    await expect(page.getByRole("heading", { level: 1, name: "Welcome back" })).toBeVisible();
  } else if (expectedAccountAuthentication === "disabled") {
    await expect(page.getByRole("heading", { level: 1, name: "Explore Business Finlynq" })).toBeVisible();
  } else {
    await expect(page.getByRole("heading", { level: 1, name: /Welcome back|Explore Business Finlynq/ })).toBeVisible();
  }

  const demoLink = page.getByRole("link", { name: /Open the public demo/ });
  const demoHref = await demoLink.getAttribute("href");
  expect(demoHref).toBe("/try-demo?next=%2Fapp%2Fjournals");
  if (!demoHref) throw new Error("Demo login link is missing its target");

  // Exercise the route through the browser context's shared cookie jar. A normal
  // document click can be preceded by browser speculation, which this stateful
  // endpoint deliberately answers with 204 and must never treat as a login.
  const demoResponse = await releaseGet(page.request, demoHref);
  expect(demoResponse.status()).toBe(303);
  expect(new URL(demoResponse.headers().location).pathname).toBe("/app/journals");
  await page.goto("/app/journals");
  await expect(page).toHaveURL(/\/app\/journals$/);
  await expect(page.getByRole("heading", { level: 1, name: "Journals" })).toBeVisible();

  // Keep the banking workspace in the production release gate. Its initial
  // server render loads connection, reconciliation, and rule data together,
  // so this catches query-shape failures even when live provider calls are
  // deliberately disabled.
  await page.goto("/app/banking");
  await expect(page.getByRole("heading", { level: 1, name: "Banking" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Banking views" })).toBeVisible();
  await page.goto("/app/assets");
  await expect(page.getByRole("heading", { level: 1, name: "Assets and prepaids" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Asset register overview" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Asset and prepaid register" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Register-to-GL reconciliation" })).toBeVisible();
  await page.goto("/app/tax");
  await expect(page.getByRole("heading", { level: 1, name: "Tax returns & review" })).toBeVisible();
  await page.goto("/app/tax?view=history");
  await expect(page.getByRole("heading", { level: 2, name: "Current and latest workpapers" })).toBeVisible();
  await page.getByRole("link", { name: /Show history and inactive/ }).click();
  await expect(page.getByRole("heading", { level: 2, name: "All prepared and imported returns" })).toBeVisible();
  await page.goto("/app/journals");

  // The public demo is shared and writable, so visitor-created journals can
  // legitimately push an older baseline fixture beyond the first register page.
  // Use the register's supported search path to verify that the fixture remains
  // available without coupling release acceptance to mutable page-one ordering.
  const journalFilter = page.getByRole("form", { name: "Filter journal register" });
  await journalFilter.getByRole("searchbox", { name: "Journal, description, entity, or type" })
    .fill("Synthetic Canadian software accrual");
  await journalFilter.getByRole("button", { name: "Apply filters", exact: true }).click();
  const seededJournal = page.getByRole("row").filter({ hasText: "Synthetic Canadian software accrual" });
  await expect(seededJournal).toBeVisible();

  await page.goto("/app");
  await expect(page.getByRole("heading", { level: 1, name: "Accounting overview" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Create a permanent business account" })).toBeVisible();
  await page.getByRole("button", { name: "Open account and security menu" }).click();
  await expect(page.getByRole("dialog")).toContainText("Shared public demo");
  await expect(page.getByRole("link", { name: "Create account", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/$/);

  await page.goto("/app");
  await expect(page).toHaveURL(/\/login\?next=%2Fapp$/);
  expect(errors).toEqual([]);
});

test("writable demo can create, post, and void an AR invoice", async ({ page }) => {
  const errors = collectBrowserErrors(page);
  const invoiceNumber = `INV-E2E-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await page.goto("/login?next=%2Fapp%2Freceivables%2Finvoices");
  const demoHref = await page.getByRole("link", { name: /Open the public demo/ }).getAttribute("href");
  if (!demoHref) throw new Error("Demo login link is missing its target");
  const demoResponse = await releaseGet(page.request, demoHref);
  expect(demoResponse.status()).toBe(303);
  await page.goto("/app/receivables/invoices");

  await page.getByRole("button", { name: /New invoice/ }).click();
  await page.getByLabel("Invoice number").fill(invoiceNumber);
  await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).first().fill("Release-gate consulting invoice");
  const line = page.getByRole("group", { name: "Line 1" });
  await line.getByLabel("Description").fill("Implementation services");
  await line.getByLabel("Net amount").fill("100.00");
  await page.getByRole("button", { name: "Save draft" }).click();

  const invoice = page.getByRole("row").filter({ hasText: invoiceNumber });
  await expect(invoice).toContainText("DRAFT");
  await invoice.getByRole("button", { name: "Issue", exact: true }).click();
  await expect(invoice).toContainText("POSTED");
  await invoice.getByRole("button", { name: "Void", exact: true }).click();

  const voidHeading = page.getByRole("heading", { name: `Void ${invoiceNumber}` });
  const voidPanel = page.locator("section").filter({ has: voidHeading });
  const submitVoid = page.getByRole("button", { name: "Void and reverse" });
  await expect(submitVoid).toBeEnabled();
  await page.getByLabel("Mandatory reason").fill("Release acceptance reversal");
  await submitVoid.click();
  await expect(invoice).toContainText("VOIDED");
  await expect(invoice.getByText("Release acceptance reversal", { exact: true })).toBeVisible();
  await expect(voidPanel).toBeHidden();

  await page.getByRole("button", { name: "Open account and security menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  expect(errors).toEqual([]);
});

for (const fundingMethod of ["BANK", "SHAREHOLDER_ADVANCE"] as const) {
test(`writable demo completes and exactly reverses an AP bill ${fundingMethod} settlement lifecycle`, async ({ page }) => {
  // Retained-credit and upload checks add real posting/reversal round trips.
  test.setTimeout(60_000);
  const errors = collectBrowserErrors(page);
  const billNumber = `BILL-E2E-PAY-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const paymentNumber = `PAY-E2E-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await openDemo(page, "/app/payables/bills");
  const retainedCreditNumber = fundingMethod === "BANK" ? `CREDIT-E2E-RETAIN-${crypto.randomUUID().slice(0, 8).toUpperCase()}` : null;
  if (retainedCreditNumber) {
    await page.getByRole("button", { name: /New credit note/ }).click();
    const composer = page.locator("#subledger-composer");
    await composer.getByLabel("Credit note number", { exact: true }).fill(retainedCreditNumber);
    await composer.getByLabel("Description", { exact: true }).first().fill("Retained supplier credit acceptance fixture");
    const line = composer.getByRole("group", { name: "Line 1" });
    await line.getByLabel("Description", { exact: true }).fill("Retained credit line");
    await line.getByLabel("Net amount").fill("10.00");
    await line.getByRole("combobox", { name: /^Tax treatment/ }).selectOption("OUT_OF_SCOPE");
    await composer.getByRole("button", { name: "Save draft", exact: true }).click();
    const credit = page.getByRole("row").filter({ hasText: retainedCreditNumber });
    await expect(credit).toContainText("DRAFT");
    await credit.getByRole("button", { name: "Issue", exact: true }).click();
    await expect(credit).toContainText("POSTED");
    const application = page.locator("details").filter({ has: page.locator("summary", { hasText: "Apply supplier credit to a bill" }) });
    await expect(application).toBeVisible();
    await expect(application.getByLabel("Description", { exact: true })).toBeHidden();
  }

  await createBillDraft(page, {
    number: billNumber,
    description: "Release-gate supplier bill",
    amount: "100.00",
  });

  const evidence = fundingMethod === "SHAREHOLDER_ADVANCE" ? await attachInvoiceAndReceipt(page, billNumber) : [];
  const bill = page.getByRole("row").filter({ hasText: billNumber });
  await bill.getByRole("button", { name: "Issue", exact: true }).click();
  await expect(bill).toContainText("POSTED");
  await expect(bill).toContainText("CAD 100.00");
  await expect(bill).toContainText("Open");

  await bill.getByRole("button", { name: "Record settlement", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Record settlement" })).toBeVisible();
  await page.getByLabel("Settlement number").fill(paymentNumber);
  await page.getByRole("combobox", { name: /^Settlement method/ }).selectOption(fundingMethod);
  await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).fill("Release-gate supplier payment");
  await page.getByLabel(`Allocation for ${billNumber}`).fill("100.00");
  await expect(page.getByLabel("Total allocated")).toHaveValue("CAD 100.00");
  await page.getByRole("button", { name: "Record and post settlement" }).click();

  const payment = page.getByRole("row").filter({ hasText: paymentNumber });
  await expect(payment).toContainText("POSTED");
  await expect(payment).toContainText("Applied to 1 bill");
  if (evidence.length) {
    await payment.getByRole("button", { name: "View details", exact: true }).click();
    const sourceFiles = page.getByRole("region", { name: "Allocated invoice attachments" });
    await expect(sourceFiles).toContainText(billNumber);
    for (const attachment of evidence) {
      const view = sourceFiles.getByRole("link", { name: `View attachment ${attachment.filename}`, exact: true });
      await expect(view).toBeVisible();
      const response = await releaseGet(page.request, (await view.getAttribute("href"))!, { headers: await evidenceRequestHeaders(page) });
      expect(response.status()).toBe(200);
      expect(response.headers()["content-disposition"]).toMatch(/^inline;/);
    }
    await page.getByRole("button", { name: "Close details", exact: true }).click();
  }
  await expect(bill).toContainText("CAD 0.00");
  await expect(bill).toContainText("Paid");
  await expect(bill.getByRole("button", { name: "Reverse settlement first" })).toBeDisabled();

  await payment.getByRole("button", { name: "Void", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Void ${paymentNumber}` })).toBeVisible();
  await page.getByLabel("Mandatory reason").fill("Release acceptance payment reversal");
  await page.getByRole("button", { name: "Void and reverse" }).click();
  await expect(payment).toContainText("VOIDED");
  await expect(payment).toContainText("Release acceptance payment reversal");
  await expect(bill).toContainText("CAD 100.00");
  await expect(bill).toContainText("Open");

  await bill.getByRole("button", { name: "Void", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Void ${billNumber}` })).toBeVisible();
  await page.getByLabel("Mandatory reason").fill("Release acceptance bill reversal");
  await page.getByRole("button", { name: "Void and reverse" }).click();
  await expect(bill).toContainText("VOIDED");
  await expect(bill).toContainText("Release acceptance bill reversal");
  if (evidence.length) {
    await bill.getByRole("button", { name: "View details", exact: true }).click();
    const headers = await evidenceRequestHeaders(page);
    for (const attachment of evidence) {
      const link = page.getByRole("link", { name: attachment.filename, exact: true });
      await expect(link).toBeVisible();
      expect((await releaseGet(page.request, (await link.getAttribute("href"))!, { headers })).status()).toBe(200);
      expect((await releaseGet(page.request, attachment.downloadUrl, { headers })).status()).toBe(200);
    }
    const forbidden = await releaseDelete(page.request, "/api/document-evidence/links", {
      headers,
      data: { kind: "SUPPLIER_BILL", sourceNumber: billNumber, expectedVersion: 6,
        assetId: evidence[0].assetId, idempotencyKey: crypto.randomUUID(), reason: "Posted evidence cannot be detached" },
    });
    expect(forbidden.status()).toBe(409);
  }
  if (retainedCreditNumber) {
    const credit = page.getByRole("row").filter({ hasText: retainedCreditNumber });
    await expect(credit).toContainText("Outstanding CAD 10.00");
    await credit.getByRole("button", { name: "Void", exact: true }).click();
    const composer = page.locator("#subledger-composer");
    await composer.getByLabel("Mandatory reason").fill("Reverse retained-credit acceptance fixture");
    await composer.getByRole("button", { name: "Void and reverse", exact: true }).click();
    await expect(credit).toContainText("VOIDED");
  }
  await revokeDemoSession(page);
  for (const attachment of evidence) {
    expect((await releaseGet(page.request, attachment.downloadUrl)).status()).toBe(401);
  }
  expect(errors).toEqual([]);
});

}

test("payment filters follow partial payments, full payment and reversal", async ({ page }) => {
  // Two postings, a reversal and repeated list reloads share this test's budget.
  test.setTimeout(60_000);
  const suffix = crypto.randomUUID().slice(0,8).toUpperCase();
  const number = `BILL-FILTER-${suffix}`;
  await openDemo(page, "/app/payables/bills");
  await createBillDraft(page, { number, description: "Payment filter regression", amount: "100.00" });
  const bill = page.locator("tr[id^=source-]").filter({ hasText: number });
  await bill.getByRole("button", { name: "Issue", exact: true }).click();
  await expect(bill).toContainText("Outstanding CAD 100.00");
  for (const [index, amount] of ["40.00", "60.00"].entries()) {
    await bill.getByRole("button", { name: "Record settlement", exact: true }).click();
    await page.getByLabel("Settlement number").fill(`PAY-FILTER-${suffix}-${index}`);
    await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).fill("Synthetic payment filter allocation");
    await page.getByLabel(`Allocation for ${number}`).fill(amount);
    await page.getByRole("button", { name: "Record and post settlement" }).click();
    await expect(bill).toContainText(index === 0 ? "Partially paid" : "Paid");
    await expect(bill).toContainText(index === 0 ? "Outstanding CAD 60.00" : "Outstanding CAD 0.00");
  }
  await page.getByRole("combobox", { name: /^Payment status/ }).selectOption("PAID");
  await page.getByRole("button", { name: "Apply filters", exact: true }).click();
  await expect(page).toHaveURL(/paymentStatus=PAID/);
  await expect(bill).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `PAY-FILTER-${suffix}` })).toHaveCount(0);
  await page.getByRole("combobox", { name: /^Payment status/ }).selectOption("OPEN");
  await page.getByRole("button", { name: "Apply filters", exact: true }).click();
  await expect(page).toHaveURL(/paymentStatus=OPEN/);
  await expect(bill).toHaveCount(0);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  const payment = page.getByRole("row").filter({ hasText: `PAY-FILTER-${suffix}-1` });
  await payment.getByRole("button", { name: "Void", exact: true }).click();
  await page.getByLabel("Mandatory reason").fill("Synthetic payment reversal restores outstanding amount");
  await page.getByRole("button", { name: "Void and reverse" }).click();
  await expect(bill).toContainText("Outstanding CAD 60.00");
  await expect(bill).toContainText("Partially paid");
  await page.getByRole("combobox", { name: /^Payment status/ }).selectOption("OPEN");
  await page.getByRole("button", { name: "Apply filters", exact: true }).click();
  await expect(bill).toBeVisible();
  await revokeDemoSession(page);
});

test("the demo accountant can issue evidenced CAD invoice rounding and replay it", async ({ page }) => {
  const billNumber = `BILL-E2E-ROUND-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await openDemo(page, "/app/payables/bills");
  await page.getByRole("button", { name: /New bill/ }).click();
  await page.getByLabel("Bill number").fill(billNumber);
  await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).first().fill("Verified supplier rounding regression");
  const charge = page.getByRole("group", { name: "Line 1" });
  await charge.getByLabel("Description").fill("Original subscription charge");
  await charge.getByLabel("Net amount").fill("68.40");
  await charge.getByText("Tax details", { exact: true }).click();
  await charge.getByLabel("Match verified invoice tax rounding").check();
  await charge.getByLabel("Printed line tax amount").fill("8.88");
  await charge.getByLabel("Printed tax rate %").fill("13");
  await charge.getByLabel("Rounding evidence reference").fill(billNumber);
  await charge.getByLabel("Rounding reason").fill("Verified the original subscription invoice tax");
  await charge.getByLabel("I verified the original invoice and this rounding difference.").check();
  await page.getByLabel("Printed invoice net").fill("68.40");
  await page.getByLabel("Printed invoice tax").fill("8.88");
  await page.getByLabel("Printed invoice gross").fill("77.28");
  await page.getByLabel("Upload original invoice").setInputFiles({
    name: `${billNumber}.pdf`, mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% CAD net 68.40, HST 8.88, total 77.28\n%%EOF"),
  });
  const savedResponse = page.waitForResponse((response) => response.url().endsWith("/api/payables/bills") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Save draft" }).click();
  const saved = await savedResponse;
  expect(saved.status(), await saved.text()).toBe(201);
  const created = await saved.json();
  expect(created.document.snapshot).toMatchObject({ subtotal: "68.40", taxTotal: "8.88", grossTotal: "77.28",
    evidence: [expect.objectContaining({ purpose: "INVOICE" })],
  });
  const headers = await evidenceRequestHeaders(page);
  const replay = await releasePost(page.request, "/api/payables/bills", { headers, data: saved.request().postDataJSON() });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).idempotentReplay).toBe(true);
  const bill = page.getByRole("row").filter({ hasText: billNumber });
  await expect(bill).toContainText("DRAFT");
  const issuedResponse = page.waitForResponse((response) => response.url().endsWith("/api/payables/bills/issue"));
  await bill.getByRole("button", { name: "Issue", exact: true }).click();
  const issued = await issuedResponse;
  expect(issued.status(), await issued.text()).toBe(201);
  await expect(bill).toContainText("POSTED");
  await expect(bill).toContainText("CAD 77.28");
  await expect(bill).toContainText("Open");
  const issueReplay = await releasePost(page.request, "/api/payables/bills/issue", { headers, data: issued.request().postDataJSON() });
  expect(issueReplay.status()).toBe(200);
  expect((await issueReplay.json()).idempotentReplay).toBe(true);
  const stale = await releasePost(page.request, "/api/payables/bills/issue", { headers,
    data: { ...issued.request().postDataJSON(), idempotencyKey: crypto.randomUUID() } });
  expect(stale.status()).toBe(409);
  await bill.getByRole("button", { name: "View details", exact: true }).click();
  await expect(page.getByText("Original subscription charge", { exact: true })).toBeVisible();
  await expect(page.getByText(/Automatic 13%.*8.89.*Source override 13%.*8.88/)).toBeVisible();
  await revokeDemoSession(page);
});

test("two-line supplier source tax can be approved with one click from Exceptions", async ({ page }) => {
  test.setTimeout(90_000);
  const hasReviewer = process.env.E2E_SOURCE_TAX_REVIEW_ENABLED === "true";
  const billNumber = `BILL-E2E-RST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await page.setViewportSize({ width: 1504, height: 960 });
  await openDemo(page, "/app/payables/bills");
  await page.getByRole("button", { name: /New bill/ }).click();
  await page.getByLabel("Bill number").fill(billNumber);
  await page.locator("#subledger-composer").getByLabel("Description", { exact: true }).first().fill("Synthetic Ontario insurance RST");
  await page.getByRole("button", { name: /Add line/ }).click();
  for (const [index, net, tax] of [[1, "382.00", "30.56"], [2, "100.00", "8.00"]] as const) {
    const line = page.getByRole("group", { name: `Line ${index}`, exact: true });
    await line.getByLabel("Description", { exact: true }).fill(`Ontario insurance premium ${index}`);
    await line.getByLabel("Net amount").fill(net);
    await expect(line.getByLabel("Recoverable tax %")).toBeHidden();
    await line.getByText("Tax details", { exact: true }).click();
    await line.getByRole("combobox", { name: "Tax treatment", exact: true }).selectOption("EXEMPT");
    await line.getByLabel("Recoverable tax %").fill("0");
    await line.getByLabel("Preserve tax stated on source document").check();
    await line.getByLabel("Source tax rate %").fill("8");
    await line.getByLabel("Source tax amount").fill(tax);
    await line.getByLabel("Jurisdiction", { exact: true }).fill("CA-ON");
    await line.getByLabel("Component key").fill("ON_INSURANCE_RST");
    await line.getByLabel("Override reason").fill("The original PDF states Ontario insurance RST");
    await line.getByLabel("Source evidence reference").fill(`${billNumber}.pdf`);
  }
  async function expectReviewFieldsToFit() {
    for (const width of [1504, 1000, 752, 390]) {
      await page.setViewportSize({ width, height: 960 });
      for (const index of [1, 2]) {
        const line = page.getByRole("group", { name: `Line ${index}`, exact: true });
        const panel = line.locator(".source-tax-fields");
        const box = (await panel.boundingBox())!;
        const outer = (await line.locator(".subledger-line-tax-grid").boundingBox())!;
        expect(box.width).toBeGreaterThan(outer.width - 2);
        expect((await line.getByText("Approval is required before posting.").boundingBox())!.width).toBeGreaterThan(200);
        expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
        for (const fieldLocator of [line.getByLabel("Source tax amount", { exact: true }), line.getByLabel("Jurisdiction", { exact: true }),
          line.getByRole("combobox", { name: "Authorized posting treatment", exact: true })]) {
          const field = (await fieldLocator.boundingBox())!;
          expect(field.x + field.width).toBeLessThanOrEqual(box.x + box.width + 1);
        }
      }
    }
    await page.setViewportSize({ width: 1504, height: 960 });
  }
  await expectReviewFieldsToFit();
  const savedResponse = page.waitForResponse((response) => response.url().endsWith("/api/payables/bills") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Save draft" }).click();
  const saved = await savedResponse;
  expect(saved.status(), await saved.text()).toBe(201);
  const created = (await saved.json()).document;
  expect(created.snapshot).toMatchObject({ subtotal: "482.00", taxTotal: "38.56", grossTotal: "520.56" });
  await page.goto("/app/tax?status=review");
  const approval = page.getByRole("article", { name: `Bill ${billNumber}` });
  const approve = approval.getByRole("button", { name: `Approve source tax for bill ${billNumber}` });
  const evidence = approval.locator(".supplier-tax-evidence");
  await expect(approval).toHaveCount(1);
  await expect(approval).toContainText("CAD 520.56");
  await expect(approval).toContainText("CAD 38.56 source tax · Nonrecoverable · 2 lines");
  await expect(evidence).toBeHidden();
  await approval.getByText("Tax evidence", { exact: true }).click();
  await expect(evidence.getByText(`${billNumber}.pdf`, { exact: true })).toHaveCount(2);
  await expect(evidence.locator("input, select, textarea")).toHaveCount(0);
  for (const width of [1504, 390]) {
    await page.setViewportSize({ width, height: 960 });
    expect(await approval.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  }
  await approval.getByText("Tax evidence", { exact: true }).click();
  const approvalPath = "/api/payables/bills/approve-source-tax";
  const headers = await evidenceRequestHeaders(page);
  if (hasReviewer) {
    const response = page.waitForResponse((entry) => entry.url().endsWith(approvalPath) && entry.request().method() === "POST");
    await approve.click();
    const reviewed = await response;
    expect(reviewed.status()).toBe(200);
    const command = reviewed.request().postDataJSON();
    const replay = await releasePost(page.request, approvalPath, { headers, data: command });
    expect(replay.status()).toBe(200);
    const replayed = await replay.json();
    expect(replayed.idempotentReplay).toBe(true);
    const accepted = replayed.document;
    expect(accepted).toMatchObject({ status: "DRAFT", version: 2, snapshot: { subtotal: "482.00", taxTotal: "38.56", grossTotal: "520.56" } });
    expect(accepted.snapshot.lines.map((line: { taxDecision: { totalTax: string; sourceOverride: { reviewedTreatment: string } } }) =>
      [line.taxDecision.totalTax, line.taxDecision.sourceOverride.reviewedTreatment])).toEqual([["30.56", "NONRECOVERABLE"], ["8.00", "NONRECOVERABLE"]]);
    await expect(approval).toHaveCount(0);
    await expect(page).toHaveURL(/\/app\/tax\?status=review$/);
    const stale = await releasePost(page.request, approvalPath, { headers, data: { ...command, idempotencyKey: crypto.randomUUID() } });
    expect(stale.status()).toBe(409);
  } else {
    await expect(approve).toHaveCount(0);
    const deniedApproval = await releasePost(page.request, approvalPath, { headers, data: {
      sourceNumber: billNumber, sourceDocumentId: created.id, lineNumbers: [1, 2], idempotencyKey: crypto.randomUUID(),
    } });
    expect(deniedApproval.status()).toBe(409);
    expect(await deniedApproval.json()).toMatchObject({ code: "SOURCE_TAX_AUTHORIZATION_REQUIRED" });
    await page.goto(`/app/payables/bills?review=${billNumber}&line=2`);
    const line = page.getByRole("group", { name: "Line 2", exact: true });
    await expect(line.getByRole("combobox", { name: "Authorized posting treatment" })).toBeDisabled();
    await expect(line.getByText(/active role.*needs source-tax review access/)).toBeVisible();
    const deniedEdit = saved.request().postDataJSON();
    deniedEdit.idempotencyKey = crypto.randomUUID();
    deniedEdit.expectedVersion = 1;
    for (const entry of deniedEdit.lines) entry.tax.sourceTaxOverride.reviewedTreatment = "NONRECOVERABLE";
    const denied = await releasePatch(page.request, "/api/payables/bills", { headers: await evidenceRequestHeaders(page), data: deniedEdit });
    expect(denied.status()).toBe(409);
    expect(await denied.json()).toMatchObject({ code: "SOURCE_TAX_AUTHORIZATION_REQUIRED" });
    await expect(line.getByLabel("Source tax amount")).toHaveValue("8.00");
  }
  await page.setViewportSize({ width: 1504, height: 960 });
  await revokeDemoSession(page);
});

test("concurrent demo visitors share one company and see each other's changes", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const baseURL = testInfo.project.use.baseURL;
  if (typeof baseURL !== "string") throw new Error("Playwright baseURL is required for shared-demo acceptance");
  const contextA = await browser.newContext({ baseURL });
  const contextB = await browser.newContext({ baseURL });
  await Promise.all([
    installReleaseAcceptanceRoute(contextA),
    installReleaseAcceptanceRoute(contextB),
  ]);
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const errorsA = collectBrowserErrors(pageA);
  const errorsB = collectBrowserErrors(pageB);
  let contextC: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  let pageC: Page | null = null;
  let errorsC: string[] = [];
  const billNumber = `BILL-E2E-SHARED-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  try {
    await Promise.all([
      openDemo(pageA, "/app/payables/bills"),
      openDemo(pageB, "/app/payables/bills"),
    ]);
    const [organizationA, organizationB] = await Promise.all([
      readDemoOrganizationName(pageA),
      readDemoOrganizationName(pageB),
    ]);
    expect(organizationA).toBe("Northstar Demo Group");
    expect(organizationB).toBe(organizationA);

    await createBillDraft(pageA, {
      number: billNumber,
      description: "Visitor A shared draft",
      amount: "17.00",
    });
    await pageA.reload();
    await expect(pageA.getByRole("row").filter({ hasText: billNumber })).toContainText("DRAFT");
    await pageB.reload();
    await expect(pageB.getByRole("row").filter({ hasText: billNumber })).toContainText("DRAFT");

    await revokeDemoSession(pageA);
    contextC = await browser.newContext({ baseURL });
    await installReleaseAcceptanceRoute(contextC);
    pageC = await contextC.newPage();
    errorsC = collectBrowserErrors(pageC);
    await openDemo(pageC, "/app/payables/bills");
    const organizationC = await readDemoOrganizationName(pageC);
    expect(organizationC).toBe(organizationA);
    await expect(pageC.getByRole("row").filter({ hasText: billNumber })).toContainText("DRAFT");

    // Revoke the two remaining sessions in the assertion path. The finally block
    // remains only a safety net for an earlier failure.
    await revokeDemoSession(pageB);
    await revokeDemoSession(pageC);

    expect(errorsA).toEqual([]);
    expect(errorsB).toEqual([]);
    expect(errorsC).toEqual([]);
  } finally {
    await Promise.all([
      bestEffortRevokeDemoSession(pageA),
      bestEffortRevokeDemoSession(pageB),
      pageC ? bestEffortRevokeDemoSession(pageC) : Promise.resolve(),
    ]);
    await Promise.all([
      contextA.close(),
      contextB.close(),
      contextC?.close() ?? Promise.resolve(),
    ]);
  }
});

test("mobile navigation traps focus and restores it when dismissed", async ({ page }) => {
  const errors = collectBrowserErrors(page);
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto("/");

  const trigger = page.getByRole("button", { name: "Open website navigation" });
  await trigger.click();
  await expect(page.getByRole("dialog", { name: "Website navigation" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Mobile website" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Website navigation" })).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(errors).toEqual([]);
});

test("mutation feedback remains visible below the document header on desktop and mobile", async ({ page }) => {
  const errors = collectBrowserErrors(page);
  const safeMessage = "The selected account could not be saved. Refresh and retry safely.";
  await page.route("**/api/accounting/configuration/account-combinations", async (route) => {
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: safeMessage, code: "CONFIGURATION_CONFLICT" }),
    });
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await openDemo(page, "/app/settings/accounting");

  for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 600 }]) {
    await page.setViewportSize(viewport);
    await page.goto("/app/settings/accounting");
    await page.getByRole("tab", { name: "Chart of accounts" }).click();
    await page.getByText("Create an account combination", { exact: true }).click();
    const createButton = page.getByRole("button", { name: "Create combination" });
    const form = createButton.locator("xpath=ancestor::form");
    await createButton.scrollIntoViewIfNeeded();
    await expect(page.getByRole("heading", { level: 1 })).not.toBeInViewport();
    const selectedAccount = await form.getByLabel("Natural account").inputValue();

    await createButton.click();
    const notification = page.getByTestId("mutation-feedback");
    await expect(notification).toBeVisible();
    await expect(notification).toHaveAttribute("role", "alert");
    await expect(notification).toContainText(safeMessage);
    await expect(notification).toHaveCSS("position", "fixed");
    const box = await notification.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    await expect(form.getByLabel("Natural account")).toHaveValue(selectedAccount);

    await notification.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(notification).toBeHidden();
  }

  await revokeDemoSession(page);
  const expectedConflictErrors = errors.filter((error) => error.includes("409 (Conflict)"));
  expect(expectedConflictErrors).toHaveLength(2);
  expect(errors.filter((error) => !error.includes("409 (Conflict)"))).toEqual([]);
});
