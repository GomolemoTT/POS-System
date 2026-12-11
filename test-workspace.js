"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");

const ROOT = __dirname;
const TEST_DIR = path.join(os.tmpdir(), "gtech101-tillflow-" + process.pid + "-" + randomBytes(5).toString("hex"));
const children = [];
let centralPort;
let shopPort;
let supportShopPort;
let centralProcess;
let shopProcess;
let adminToken;
let centralUrl;
let shopUrl;

function pause(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function unusedPort() {
  const server = http.createServer();
  await new Promise(function (resolve, reject) {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise(function (resolve, reject) {
    server.close(function (error) { if (error) reject(error); else resolve(); });
  });
  return port;
}

function startProcess(file, environment) {
  const child = spawn(process.execPath, [path.join(ROOT, file)], {
    cwd: ROOT,
    env: Object.assign({}, process.env, environment),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.output = "";
  child.stdout.on("data", function (chunk) { child.output += chunk.toString(); });
  child.stderr.on("data", function (chunk) { child.output += chunk.toString(); });
  children.push(child);
  return child;
}

async function waitFor(url, child) {
  const deadline = Date.now() + 15000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(path.basename(child.spawnargs[0]) + " exited before becoming ready:\n" + child.output);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
      lastError = new Error("HTTP " + response.status);
    } catch (error) {
      lastError = error;
    }
    await pause(150);
  }
  throw new Error("Timed out waiting for " + url + ": " + (lastError ? lastError.message : "unknown error") + "\n" + child.output);
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let value = {};
  try { value = text ? JSON.parse(text) : {}; } catch (_) {}
  return { response: response, value: value };
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  let didExit = false;
  const exited = new Promise(function (resolve) {
    child.once("exit", function () { didExit = true; resolve(); });
  });
  child.kill();
  await Promise.race([exited, pause(3000)]);
  if (!didExit && child.exitCode === null && child.signalCode === null) {
    throw new Error("Test server did not stop cleanly (PID " + child.pid + ").");
  }
}

function authHeaders(cookie) {
  return { Cookie: cookie, "Content-Type": "application/json" };
}

function adminHeaders() {
  return { Authorization: "Bearer " + adminToken, "Content-Type": "application/json" };
}

function staffHeaders(token) {
  return { Authorization: "Bearer " + token, "Content-Type": "application/json" };
}

async function startCentral() {
  centralProcess = startProcess("license-server.js", {
    LICENSE_HOST: "127.0.0.1",
    LICENSE_PORT: String(centralPort),
    LICENSE_ADMIN_TOKEN: adminToken,
    SHOP_APP_URL: shopUrl,
    LICENSE_DATA_DIR: path.join(TEST_DIR, "license-data")
  });
  await waitFor(centralUrl + "/api/license/public-key", centralProcess);
}

async function runTests() {
  await fs.mkdir(TEST_DIR, { recursive: true });
  centralPort = await unusedPort();
  shopPort = await unusedPort();
  while (shopPort === centralPort) shopPort = await unusedPort();
  centralUrl = "http://127.0.0.1:" + centralPort;
  shopUrl = "http://127.0.0.1:" + shopPort;
  adminToken = "workspace-test-" + randomBytes(32).toString("hex");

  await startCentral();
  const publicKeyResponse = await fetch(centralUrl + "/api/license/public-key");
  assert.equal(publicKeyResponse.status, 200);
  const publicKey = await publicKeyResponse.text();
  shopProcess = startProcess("server.js", {
    HOST: "127.0.0.1",
    PORT: String(shopPort),
    TILLFLOW_DATA_DIR: path.join(TEST_DIR, "shop-data"),
    LICENSE_SERVER_URL: centralUrl,
    LICENSE_PUBLIC_KEY: publicKey
  });
  await waitFor(shopUrl + "/api/auth/status", shopProcess);

  const page = await fetch(shopUrl + "/");
  assert.equal(page.status, 200);
  const shopHtml = await page.text();
  assert.match(shopHtml, /GTech101 TillFlow/);
  assert.match(shopHtml, /data-action="show-signup-reset"/);
  assert.match(shopHtml, /name="licenseKey"/);
  assert.match(shopHtml, /owner-auth-dialog/);
  assert.match(shopHtml, /data-action="delete-product"/);
  assert.match(shopHtml, /data-action="void-sale"/);
  assert.match(shopHtml, /value="service"/);
  assert.match(shopHtml, /name="unitLabel"/);
  const adminPage = await fetch(centralUrl + "/admin");
  assert.equal(adminPage.status, 200);
  const adminHtml = await adminPage.text();
  assert.match(adminHtml, /reset-signup-password/);
  assert.match(adminHtml, /reissue-license-key/);
  assert.match(adminHtml, /license-currency/);

  const signupPage = await fetch(centralUrl + "/signup");
  assert.equal(signupPage.status, 200);
  const signupHtml = await signupPage.text();
  assert.match(signupHtml, /Request shop access/);
  assert.match(signupHtml, /name="password"/);
  assert.match(signupHtml, /name="preferredPaymentMethod"/);
  assert.match(signupHtml, /name="currency"/);
  assert.match(signupHtml, /Continue to TillFlow to activate or sign in/);
  assert.match(signupHtml, /wa\.me\/27684352360/);
  const shopStatus = await fetchJson(shopUrl + "/api/auth/status");
  assert.equal(shopStatus.value.signupUrl, centralUrl + "/signup");

  const invalidRequest = await fetchJson(centralUrl + "/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ companyName: "Invalid Shop", ownerName: "Invalid Owner", email: "not-an-email" })
  });
  assert.equal(invalidRequest.response.status, 400);
  const invalidCurrencyRequest = await fetchJson(centralUrl + "/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Invalid Currency Shop",
      ownerName: "Invalid Owner",
      email: "invalid-currency@example.test",
      preferredPaymentMethod: "bank_transfer",
      currency: "XYZ",
      password: "WorkspaceTestPassword123!",
      passwordConfirmation: "WorkspaceTestPassword123!"
    })
  });
  assert.equal(invalidCurrencyRequest.response.status, 400);
  const request = await fetchJson(centralUrl + "/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Workspace Test Shop",
      ownerName: "Workspace Owner",
      email: "owner@example.test",
      phone: "+233 20 000 0000",
      preferredPaymentMethod: "bank_transfer",
      currency: "ZAR",
      password: "WorkspaceTestPassword123!",
      passwordConfirmation: "WorkspaceTestPassword123!"
    })
  });
  assert.equal(request.response.status, 201, JSON.stringify(request.value));
  assert.equal(request.value.shopAppUrl, shopUrl);
  const pendingSignup = request.value.application;
  assert.equal(pendingSignup.status, "pending");
  const unauthorizedSignups = await fetchJson(centralUrl + "/api/admin/signups");
  assert.equal(unauthorizedSignups.response.status, 401);
  const signups = await fetchJson(centralUrl + "/api/admin/signups", { headers: adminHeaders() });
  assert.equal(signups.response.status, 200);
  assert.equal(signups.value.signups[0].email, "owner@example.test");
  assert.equal(signups.value.signups[0].phone, "+233 20 000 0000");
  assert.equal(signups.value.signups[0].preferredPaymentMethod, "bank_transfer");
  assert.equal(signups.value.signups[0].currency, "ZAR");
  assert.equal(Object.prototype.hasOwnProperty.call(signups.value.signups[0], "passwordHash"), false);
  const duplicateRequest = await fetchJson(centralUrl + "/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Duplicate Shop",
      ownerName: "Workspace Owner",
      email: "OWNER@example.test",
      preferredPaymentMethod: "bank_transfer",
      password: "WorkspaceTestPassword123!",
      passwordConfirmation: "WorkspaceTestPassword123!"
    })
  });
  assert.equal(duplicateRequest.response.status, 409);

  const dueDate = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
  const unpaidSignupReset = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/password-reset", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(unpaidSignupReset.response.status, 409);
  const unpaidIssue = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ signupId: pendingSignup.id, expiresAt: dueDate })
  });
  assert.equal(unpaidIssue.response.status, 409);
  const unpaidReissue = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/reissue-license", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(unpaidReissue.response.status, 409);
  const confirmed = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/confirm-payment", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ paidThrough: dueDate })
  });
  assert.equal(confirmed.response.status, 200, JSON.stringify(confirmed.value));
  assert.equal(confirmed.value.signup.paymentStatus, "confirmed");
  const issue = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ signupId: pendingSignup.id, expiresAt: dueDate })
  });
  assert.equal(issue.response.status, 201, JSON.stringify(issue.value));
  assert.equal(issue.value.license.contactName, "Workspace Owner");
  assert.equal(issue.value.license.contactEmail, "owner@example.test");
  assert.equal(issue.value.license.contactPhone, "+233 20 000 0000");
  const oldLicenseKey = issue.value.licenseKey;
  assert.equal(issue.value.license.currency, "ZAR");
  const keyReissue = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/reissue-license", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(keyReissue.response.status, 201, JSON.stringify(keyReissue.value));
  assert.notEqual(keyReissue.value.licenseKey, oldLicenseKey);
  assert.equal(keyReissue.value.contactPhone, "+233 20 000 0000");
  const oldKeyCheck = await fetchJson(centralUrl + "/api/license/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ licenseKey: oldLicenseKey, instanceId: randomBytes(16).toString("hex") })
  });
  assert.equal(oldKeyCheck.response.status, 200);
  assert.equal(oldKeyCheck.value.lease.status, "invalid");
  const licenseKey = keyReissue.value.licenseKey;
  const signupResetIssue = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/password-reset", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(signupResetIssue.response.status, 201, JSON.stringify(signupResetIssue.value));
  assert.equal(signupResetIssue.value.contactPhone, "+233 20 000 0000");
  assert.equal(Object.prototype.hasOwnProperty.call(signupResetIssue.value.reset, "resetCode"), false);
  const preActivationPassword = "WorkspacePreActivationPassword123!";
  const badSignupReset = await fetchJson(shopUrl + "/api/auth/preactivation-reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "owner@example.test",
      resetCode: "NOT-THE-RESET-CODE",
      newPassword: preActivationPassword,
      passwordConfirmation: preActivationPassword
    })
  });
  assert.equal(badSignupReset.response.status, 403);
  const preActivationReset = await fetchJson(shopUrl + "/api/auth/preactivation-reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "owner@example.test",
      resetCode: signupResetIssue.value.resetCode,
      newPassword: preActivationPassword,
      passwordConfirmation: preActivationPassword
    })
  });
  assert.equal(preActivationReset.response.status, 200, JSON.stringify(preActivationReset.value));
  assert.deepEqual(preActivationReset.value.setup, {
    companyName: "Workspace Test Shop",
    ownerName: "Workspace Owner",
    email: "owner@example.test"
  });
  const reusedSignupReset = await fetchJson(shopUrl + "/api/auth/preactivation-reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "owner@example.test",
      resetCode: signupResetIssue.value.resetCode,
      newPassword: "WorkspaceAnotherPassword123!",
      passwordConfirmation: "WorkspaceAnotherPassword123!"
    })
  });
  assert.equal(reusedSignupReset.response.status, 403);
  const staffIssue = await fetchJson(centralUrl + "/api/admin/admins", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ name: "Workspace Desk Staff" })
  });
  assert.equal(staffIssue.response.status, 201);
  const staffToken = staffIssue.value.accessToken;
  assert.equal((await fetchJson(centralUrl + "/api/admin/session", { headers: staffHeaders(staffToken) })).value.admin.role, "staff");
  assert.equal((await fetchJson(centralUrl + "/api/admin/admins", { headers: staffHeaders(staffToken) })).response.status, 403);
  const staffDirectIssue = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: staffHeaders(staffToken),
    body: JSON.stringify({ companyName: "Unpaid Direct Issue", expiresAt: dueDate })
  });
  assert.equal(staffDirectIssue.response.status, 403);
  const manualIssue = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ companyName: "Manual Currency Shop", currency: "EUR", expiresAt: dueDate })
  });
  assert.equal(manualIssue.response.status, 201);
  assert.equal(manualIssue.value.license.currency, "EUR");
  assert.equal((await fetchJson(centralUrl + "/api/admin/licenses/" + issue.value.license.id, {
    method: "DELETE", headers: staffHeaders(staffToken)
  })).response.status, 403);
  const duplicateLicense = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: staffHeaders(staffToken),
    body: JSON.stringify({ signupId: pendingSignup.id, expiresAt: dueDate })
  });
  assert.equal(duplicateLicense.response.status, 409);
  const processedSignups = await fetchJson(centralUrl + "/api/admin/signups", { headers: adminHeaders() });
  assert.equal(processedSignups.value.signups[0].status, "license_issued");
  assert.equal(processedSignups.value.signups[0].currency, "ZAR");

  const wrongPassword = await fetchJson(shopUrl + "/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Workspace Test Shop",
      ownerName: "Workspace Owner",
      email: "owner@example.test",
      password: "WorkspaceTestPassword123!",
      licenseKey: licenseKey
    })
  });
  assert.equal(wrongPassword.response.status, 403);
  assert.equal(wrongPassword.value.supportCode, undefined);
  const registration = await fetchJson(shopUrl + "/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Workspace Test Shop",
      ownerName: "Workspace Owner",
      email: "owner@example.test",
      password: preActivationPassword,
      preferredPaymentMethod: "bank_transfer",
      licenseKey: licenseKey
    })
  });
  assert.equal(registration.response.status, 201, JSON.stringify(registration.value));
  assert.equal(registration.value.settings.currency, "ZAR");
  const activatedSignupReset = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/password-reset", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(activatedSignupReset.response.status, 409);
  const activatedKeyReissue = await fetchJson(centralUrl + "/api/admin/signups/" + pendingSignup.id + "/reissue-license", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(activatedKeyReissue.response.status, 409);
  const fallbackRequest = await fetchJson(centralUrl + "/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Fallback Reset Shop",
      ownerName: "Fallback Owner",
      email: "fallback-owner@example.test",
      phone: "+233 20 000 1111",
      preferredPaymentMethod: "bank_transfer",
      password: "FallbackOriginalPassword123!",
      passwordConfirmation: "FallbackOriginalPassword123!"
    })
  });
  assert.equal(fallbackRequest.response.status, 201);
  const fallbackSignupId = fallbackRequest.value.application.id;
  await fetchJson(centralUrl + "/api/admin/signups/" + fallbackSignupId + "/confirm-payment", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ paidThrough: dueDate })
  });
  const fallbackLicense = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ signupId: fallbackSignupId, expiresAt: dueDate })
  });
  assert.equal(fallbackLicense.response.status, 201);
  const fallbackResetIssue = await fetchJson(centralUrl + "/api/admin/signups/" + fallbackSignupId + "/password-reset", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(fallbackResetIssue.response.status, 201);
  const fallbackNewPassword = "FallbackNewPassword123!";
  const fallbackReset = await fetchJson(shopUrl + "/api/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "fallback-owner@example.test",
      resetCode: fallbackResetIssue.value.resetCode,
      newPassword: fallbackNewPassword,
      passwordConfirmation: fallbackNewPassword
    })
  });
  assert.equal(fallbackReset.response.status, 409);
  assert.match(fallbackReset.value.error, /unactivated shop setup screen/i);
  let fallbackShopPort = await unusedPort();
  while (fallbackShopPort === centralPort || fallbackShopPort === shopPort) fallbackShopPort = await unusedPort();
  const fallbackShopUrl = "http://127.0.0.1:" + fallbackShopPort;
  const fallbackShopProcess = startProcess("server.js", {
    HOST: "127.0.0.1",
    PORT: String(fallbackShopPort),
    TILLFLOW_DATA_DIR: path.join(TEST_DIR, "fallback-shop-data"),
    LICENSE_SERVER_URL: centralUrl,
    LICENSE_PUBLIC_KEY: publicKey
  });
  await waitFor(fallbackShopUrl + "/api/auth/status", fallbackShopProcess);
  const fallbackPreActivationReset = await fetchJson(fallbackShopUrl + "/api/auth/preactivation-reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "fallback-owner@example.test",
      resetCode: fallbackResetIssue.value.resetCode,
      newPassword: fallbackNewPassword,
      passwordConfirmation: fallbackNewPassword
    })
  });
  assert.equal(fallbackPreActivationReset.response.status, 200, JSON.stringify(fallbackPreActivationReset.value));
  const fallbackActivationBody = {
    companyName: "Fallback Reset Shop",
    ownerName: "Fallback Owner",
    email: "fallback-owner@example.test",
    password: "FallbackOriginalPassword123!",
    licenseKey: fallbackLicense.value.licenseKey
  };
  const fallbackOldPassword = await fetchJson(fallbackShopUrl + "/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fallbackActivationBody)
  });
  assert.equal(fallbackOldPassword.response.status, 403);
  fallbackActivationBody.password = fallbackNewPassword;
  const fallbackActivation = await fetchJson(fallbackShopUrl + "/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fallbackActivationBody)
  });
  assert.equal(fallbackActivation.response.status, 201, JSON.stringify(fallbackActivation.value));
  assert.equal(fallbackActivation.value.settings.currency, "GHS");
  let cookie = registration.response.headers.get("set-cookie").split(";")[0];
  let auth = authHeaders(cookie);

  const initialState = await fetchJson(shopUrl + "/api/state", { headers: auth });
  assert.equal(initialState.response.status, 200);
  assert.equal(initialState.value.products.length, 8);

  const deniedCurrency = await fetchJson(shopUrl + "/api/settings", {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ currency: "NGN" })
  });
  assert.equal(deniedCurrency.response.status, 403);
  const wrongOwnerCurrency = await fetchJson(shopUrl + "/api/settings", {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ currency: "NGN", ownerPassword: "WrongOwnerPassword123!" })
  });
  assert.equal(wrongOwnerCurrency.response.status, 403);
  const currency = await fetchJson(shopUrl + "/api/settings", {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ currency: "NGN", ownerPassword: preActivationPassword })
  });
  assert.equal(currency.response.status, 200);
  assert.equal(currency.value.settings.currency, "NGN");

  const logo = await fs.readFile(path.join(ROOT, "assets", "gtech101-logo.png"));
  const logoUpdate = await fetchJson(shopUrl + "/api/settings", {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ logoDataUrl: "data:image/png;base64," + logo.toString("base64") })
  });
  assert.equal(logoUpdate.response.status, 200);
  const logoResponse = await fetch(shopUrl + "/api/logo");
  assert.equal(logoResponse.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await logoResponse.arrayBuffer()), logo);

  const productResult = await fetchJson(shopUrl + "/api/products", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "Test coffee",
      category: "Drinks",
      price: 19.99,
      stock: 3,
      sku: "TEST-COFFEE"
    })
  });
  assert.equal(productResult.response.status, 201);
  const product = productResult.value.product;
  assert.equal(product.type, "product");
  const productEditWithoutOwnerPassword = await fetchJson(shopUrl + "/api/products/" + product.id, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ stock: 0 })
  });
  assert.equal(productEditWithoutOwnerPassword.response.status, 403);
  const deniedProductEdit = await fetchJson(shopUrl + "/api/products/" + product.id, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ stock: 0, ownerPassword: "WrongOwnerPassword123!" })
  });
  assert.equal(deniedProductEdit.response.status, 403);
  assert.equal((await fetchJson(shopUrl + "/api/state", { headers: auth })).value.products.find(function (item) { return item.id === product.id; }).stock, 3);
  const removableProductResult = await fetchJson(shopUrl + "/api/products", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "Temporary stock entry",
      category: "Drinks",
      price: 4,
      stock: 1
    })
  });
  assert.equal(removableProductResult.response.status, 201);
  const removableProduct = removableProductResult.value.product;
  const deniedProductDelete = await fetchJson(shopUrl + "/api/products/" + removableProduct.id, {
    method: "DELETE",
    headers: auth,
    body: JSON.stringify({ ownerPassword: "WrongOwnerPassword123!" })
  });
  assert.equal(deniedProductDelete.response.status, 403);
  assert.equal((await fetchJson(shopUrl + "/api/state", { headers: auth })).value.products.some(function (item) { return item.id === removableProduct.id; }), true);
  const deletedProduct = await fetchJson(shopUrl + "/api/products/" + removableProduct.id, {
    method: "DELETE",
    headers: auth,
    body: JSON.stringify({ ownerPassword: preActivationPassword })
  });
  assert.equal(deletedProduct.response.status, 200);
  assert.equal(deletedProduct.value.products.some(function (item) { return item.id === removableProduct.id; }), false);

  const firstSale = await fetchJson(shopUrl + "/api/sales", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 1 }], paymentMethod: "cash", amountPaid: 20 })
  });
  assert.equal(firstSale.response.status, 201, JSON.stringify(firstSale.value));
  assert.equal(firstSale.value.sale.change, 0.01);
  const currencyLocked = await fetchJson(shopUrl + "/api/settings", {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ currency: "USD", ownerPassword: preActivationPassword })
  });
  assert.equal(currencyLocked.response.status, 409);

  const edited = await fetchJson(shopUrl + "/api/products/" + product.id, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ price: 20.25, name: "Updated coffee", ownerPassword: preActivationPassword })
  });
  assert.equal(edited.response.status, 200);
  assert.equal((await fetchJson(shopUrl + "/api/state", { headers: auth })).value.sales[0].total, 19.99);

  const licenses = await fetchJson(centralUrl + "/api/admin/licenses", { headers: adminHeaders() });
  assert.equal(licenses.response.status, 200);
  assert.equal(licenses.value.licenses.length, 3);
  const licenseId = issue.value.license.id;
  const suspension = await fetchJson(centralUrl + "/api/admin/licenses/" + licenseId, {
    method: "PATCH",
    headers: adminHeaders(),
    body: JSON.stringify({ status: "suspended" })
  });
  assert.equal(suspension.response.status, 200);
  const deniedSale = await fetchJson(shopUrl + "/api/sales", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 1 }], paymentMethod: "cash", amountPaid: 25 })
  });
  assert.equal(deniedSale.response.status, 403);
  assert.equal(deniedSale.value.license.status, "suspended");
  assert.equal((await fetchJson(shopUrl + "/api/state", { headers: auth })).value.sales.length, 1);

  const renewed = await fetchJson(centralUrl + "/api/admin/licenses/" + licenseId, {
    method: "PATCH",
    headers: adminHeaders(),
    body: JSON.stringify({ status: "active", expiresAt: dueDate })
  });
  assert.equal(renewed.response.status, 200);
  await fetchJson(shopUrl + "/api/products/" + product.id, {
    method: "PATCH", headers: auth, body: JSON.stringify({ stock: 2, ownerPassword: preActivationPassword })
  });
  const secondSale = await fetchJson(shopUrl + "/api/sales", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 1 }], paymentMethod: "card" })
  });
  assert.equal(secondSale.response.status, 201);
  const voidWithoutOwnerPassword = await fetchJson(shopUrl + "/api/sales/" + secondSale.value.sale.id + "/void", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({})
  });
  assert.equal(voidWithoutOwnerPassword.response.status, 403);
  const deniedVoid = await fetchJson(shopUrl + "/api/sales/" + secondSale.value.sale.id + "/void", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ownerPassword: "WrongOwnerPassword123!" })
  });
  assert.equal(deniedVoid.response.status, 403);
  let stateAfterDeniedVoid = (await fetchJson(shopUrl + "/api/state", { headers: auth })).value;
  assert.equal(stateAfterDeniedVoid.products.find(function (item) { return item.id === product.id; }).stock, 1);
  assert.equal(stateAfterDeniedVoid.sales.find(function (sale) { return sale.id === secondSale.value.sale.id; }).voidedAt, undefined);
  const voidedSale = await fetchJson(shopUrl + "/api/sales/" + secondSale.value.sale.id + "/void", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ownerPassword: preActivationPassword })
  });
  assert.equal(voidedSale.response.status, 200);
  assert.ok(voidedSale.value.sale.voidedAt);
  assert.equal(voidedSale.value.products.find(function (item) { return item.id === product.id; }).stock, 2);
  assert.equal(voidedSale.value.sales.length, 2);
  const repeatedVoid = await fetchJson(shopUrl + "/api/sales/" + secondSale.value.sale.id + "/void", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ownerPassword: preActivationPassword })
  });
  assert.equal(repeatedVoid.response.status, 409);
  stateAfterDeniedVoid = (await fetchJson(shopUrl + "/api/state", { headers: auth })).value;
  assert.equal(stateAfterDeniedVoid.products.find(function (item) { return item.id === product.id; }).stock, 2);
  const serviceWithoutUnit = await fetchJson(shopUrl + "/api/products", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name: "Scanning", type: "service", price: 2 })
  });
  assert.equal(serviceWithoutUnit.response.status, 400);
  const serviceResult = await fetchJson(shopUrl + "/api/products", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "Scanning",
      type: "service",
      unitLabel: "page",
      category: "Services",
      price: 2
    })
  });
  assert.equal(serviceResult.response.status, 201);
  const serviceProduct = serviceResult.value.product;
  assert.equal(serviceProduct.type, "service");
  assert.equal(serviceProduct.stock, 0);
  const serviceSale = await fetchJson(shopUrl + "/api/sales", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ items: [{ productId: serviceProduct.id, quantity: 3 }], paymentMethod: "card" })
  });
  assert.equal(serviceSale.response.status, 201, JSON.stringify(serviceSale.value));
  assert.equal(serviceSale.value.sale.total, 6);
  assert.equal(serviceSale.value.sale.items[0].unitLabel, "page");
  assert.equal(serviceSale.value.products.find(function (item) { return item.id === serviceProduct.id; }).stock, 0);
  const voidServiceSale = await fetchJson(shopUrl + "/api/sales/" + serviceSale.value.sale.id + "/void", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ownerPassword: preActivationPassword })
  });
  assert.equal(voidServiceSale.response.status, 200);
  assert.equal(voidServiceSale.value.products.find(function (item) { return item.id === serviceProduct.id; }).stock, 0);
  assert.deepEqual(voidServiceSale.value.notRestocked, []);
  await fetchJson(shopUrl + "/api/products/" + product.id, {
    method: "PATCH", headers: auth, body: JSON.stringify({ stock: 1, ownerPassword: preActivationPassword })
  });

  await stopProcess(centralProcess);
  centralProcess = null;
  const offlineSale = await fetchJson(shopUrl + "/api/sales", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 1 }], paymentMethod: "cash", amountPaid: 25 })
  });
  assert.equal(offlineSale.response.status, 201, JSON.stringify(offlineSale.value));
  assert.equal(offlineSale.value.license.status, "grace");
  assert.equal((await fetchJson(shopUrl + "/api/state", { headers: auth })).value.sales.length, 4);

  await startCentral();
  const resetIssue = await fetchJson(centralUrl + "/api/admin/licenses/" + licenseId + "/password-reset", {
    method: "POST",
    headers: staffHeaders(staffToken)
  });
  assert.equal(resetIssue.response.status, 201, JSON.stringify(resetIssue.value));
  const passwordReset = await fetchJson(shopUrl + "/api/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "owner@example.test",
      resetCode: resetIssue.value.resetCode,
      newPassword: "WorkspaceResetPassword123!",
      passwordConfirmation: "WorkspaceResetPassword123!"
    })
  });
  assert.equal(passwordReset.response.status, 200, JSON.stringify(passwordReset.value));
  cookie = passwordReset.response.headers.get("set-cookie").split(";")[0];
  auth = authHeaders(cookie);
  const usedReset = await fetchJson(shopUrl + "/api/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "owner@example.test",
      resetCode: resetIssue.value.resetCode,
      newPassword: "WorkspaceResetPassword456!",
      passwordConfirmation: "WorkspaceResetPassword456!"
    })
  });
  assert.equal(usedReset.response.status, 403);
  const oldPasswordLogin = await fetch(shopUrl + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@example.test", password: "WorkspaceTestPassword123!" })
  });
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await fetch(shopUrl + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@example.test", password: "WorkspaceResetPassword123!" })
  });
  assert.equal(newPasswordLogin.status, 200);
  const revokeAdmin = await fetchJson(centralUrl + "/api/admin/admins/" + staffIssue.value.admin.id + "/revoke", {
    method: "POST",
    headers: adminHeaders()
  });
  assert.equal(revokeAdmin.response.status, 200);
  assert.equal((await fetchJson(centralUrl + "/api/admin/licenses", { headers: staffHeaders(staffToken) })).response.status, 401);

  const expired = await fetchJson(centralUrl + "/api/admin/licenses/" + licenseId, {
    method: "PATCH",
    headers: adminHeaders(),
    body: JSON.stringify({ status: "active", expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() })
  });
  assert.equal(expired.response.status, 200);
  const blockedExpired = await fetchJson(shopUrl + "/api/sales", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 1 }], paymentMethod: "cash", amountPaid: 25 })
  });
  assert.equal(blockedExpired.response.status, 403);
  assert.equal(blockedExpired.value.license.status, "expired");
  assert.equal((await fetchJson(shopUrl + "/api/state", { headers: auth })).value.sales.length, 4);
  const historyBeforeDelete = (await fetchJson(shopUrl + "/api/state", { headers: auth })).value.sales;
  const deleteSoldProduct = await fetchJson(shopUrl + "/api/products/" + product.id, {
    method: "DELETE",
    headers: auth,
    body: JSON.stringify({ ownerPassword: "WorkspaceResetPassword123!" })
  });
  assert.equal(deleteSoldProduct.response.status, 200);
  const stateAfterDelete = (await fetchJson(shopUrl + "/api/state", { headers: auth })).value;
  assert.equal(stateAfterDelete.products.some(function (item) { return item.id === product.id; }), false);
  assert.deepEqual(stateAfterDelete.sales, historyBeforeDelete);

  const logout = await fetch(shopUrl + "/api/auth/logout", { method: "POST", headers: { Cookie: cookie } });
  assert.equal(logout.status, 200);
  const loggedOut = await fetch(shopUrl + "/api/state", { headers: { Cookie: cookie } });
  assert.equal(loggedOut.status, 401);
  const login = await fetch(shopUrl + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@example.test", password: "WorkspaceResetPassword123!" })
  });
  assert.equal(login.status, 200);

  const supportSignup = await fetchJson(centralUrl + "/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Recovery Support Shop",
      ownerName: "Recovery Owner",
      email: "recovery@example.test",
      preferredPaymentMethod: "bank_transfer",
      password: "RecoveryTestPassword123!",
      passwordConfirmation: "RecoveryTestPassword123!"
    })
  });
  assert.equal(supportSignup.response.status, 201);
  const supportDueDate = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
  const supportPaid = await fetchJson(centralUrl + "/api/admin/signups/" + supportSignup.value.application.id + "/confirm-payment", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ paidThrough: supportDueDate })
  });
  assert.equal(supportPaid.response.status, 200);
  const supportIssue = await fetchJson(centralUrl + "/api/admin/licenses", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ signupId: supportSignup.value.application.id, expiresAt: supportDueDate })
  });
  assert.equal(supportIssue.response.status, 201);

  supportShopPort = await unusedPort();
  while (supportShopPort === centralPort || supportShopPort === shopPort) supportShopPort = await unusedPort();
  const supportShopUrl = "http://127.0.0.1:" + supportShopPort;
  const supportShopProcess = startProcess("server.js", {
    HOST: "127.0.0.1",
    PORT: String(supportShopPort),
    TILLFLOW_DATA_DIR: path.join(TEST_DIR, "support-shop-data"),
    LICENSE_SERVER_URL: centralUrl,
    LICENSE_PUBLIC_KEY: publicKey
  });
  await waitFor(supportShopUrl + "/api/auth/status", supportShopProcess);
  const failedActivation = await fetchJson(supportShopUrl + "/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Recovery Support Shop",
      ownerName: "Recovery Owner",
      email: "recovery@example.test",
      password: "RecoveryTestPassword123!",
      licenseKey: "GT101-INCORRECT"
    })
  });
  assert.equal(failedActivation.response.status, 403);
  assert.match(failedActivation.value.supportCode, /^[A-F0-9]{12}$/);
  const supportRequests = await fetchJson(centralUrl + "/api/admin/support-requests", { headers: adminHeaders() });
  const supportRequest = supportRequests.value.supportRequests.find(function (item) { return item.code === failedActivation.value.supportCode; });
  assert.ok(supportRequest);
  const bind = await fetchJson(centralUrl + "/api/admin/support-requests/" + supportRequest.id + "/bind", {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ licenseId: supportIssue.value.license.id })
  });
  assert.equal(bind.response.status, 200, JSON.stringify(bind.value));
  assert.equal(bind.value.supportRequest.status, "bound");
  const retryActivation = await fetchJson(supportShopUrl + "/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      companyName: "Recovery Support Shop",
      ownerName: "Recovery Owner",
      email: "recovery@example.test",
      password: "RecoveryTestPassword123!",
      licenseKey: supportIssue.value.licenseKey
    })
  });
  assert.equal(retryActivation.response.status, 201, JSON.stringify(retryActivation.value));
  assert.equal(retryActivation.value.license.status, "active");
  const deleteCompany = await fetchJson(centralUrl + "/api/admin/licenses/" + supportIssue.value.license.id, {
    method: "DELETE",
    headers: adminHeaders()
  });
  assert.equal(deleteCompany.response.status, 200);
  const remainingLicenses = await fetchJson(centralUrl + "/api/admin/licenses", { headers: adminHeaders() });
  assert.equal(remainingLicenses.value.licenses.some(function (item) { return item.id === supportIssue.value.license.id; }), false);

  console.log("PASS: isolated workspace run verified stocked products, non-stock services, owner-approved edits and voids, retained audit history, licensing, and password recovery.");
}

async function cleanup() {
  const failures = [];
  for (const child of children.slice().reverse()) {
    try { await stopProcess(child); }
    catch (error) { failures.push(error.message); }
  }
  try { await fs.rm(TEST_DIR, { recursive: true, force: true }); }
  catch (error) { failures.push("Could not remove isolated test data: " + error.message); }
  if (failures.length) throw new Error(failures.join("\n"));
}

runTests().catch(function (error) {
  console.error("FAIL:", error.stack || error.message);
  process.exitCode = 1;
}).finally(function () {
  cleanup().catch(function (error) {
    console.error("Test cleanup failed:", error.message);
    process.exitCode = 1;
  });
});
