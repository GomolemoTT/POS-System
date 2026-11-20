"use strict";

const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
  createPublicKey,
  verify
} = require("node:crypto");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 4173);
const DATA_DIR = path.resolve(process.env.TILLFLOW_DATA_DIR || path.join(__dirname, "data"));
const DATA_FILE = path.join(DATA_DIR, "tillflow.json");
const DEFAULT_LOGO = path.join(__dirname, "assets", "gtech101-logo.png");
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const OFFLINE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const LICENSE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const PAYMENT_METHODS = new Set(["cash", "card", "mobile money"]);
const CURRENCIES = new Set(["GHS", "NGN", "USD", "GBP", "EUR", "ZAR"]);
const PRODUCT_TYPES = new Set(["product", "service"]);
const sessions = new Map();
const loginFailures = new Map();
const LICENSE_SERVER_URL = process.env.LICENSE_SERVER_URL || "http://127.0.0.1:4180";
const LICENSE_SIGNUP_URL = new URL("/signup", LICENSE_SERVER_URL).toString();
const LICENSE_PUBLIC_KEY = process.env.LICENSE_PUBLIC_KEY || "";
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1";

const starterProducts = [
  { name: "House blend coffee", category: "Drinks", price: 28, stock: 24, sku: "DRK-001", emoji: "☕" },
  { name: "Sparkling water", category: "Drinks", price: 12, stock: 36, sku: "DRK-002", emoji: "🫧" },
  { name: "Ginger bites", category: "Snacks", price: 18.5, stock: 17, sku: "SNK-001", emoji: "🍪" },
  { name: "Cocoa shortbread", category: "Snacks", price: 22, stock: 12, sku: "SNK-002", emoji: "🍫" },
  { name: "Fresh mango", category: "Produce", price: 9, stock: 28, sku: "PRD-001", emoji: "🥭" },
  { name: "Market tote", category: "Everyday", price: 35, stock: 8, sku: "EVR-001", emoji: "👜" },
  { name: "Palm soap", category: "Everyday", price: 16, stock: 5, sku: "EVR-002", emoji: "🧼" },
  { name: "Roasted groundnuts", category: "Snacks", price: 14, stock: 21, sku: "SNK-003", emoji: "🥜" }
];

function starterData() {
  return {
    products: starterProducts.map(function (product) { return Object.assign({ id: randomUUID(), type: "product", unitLabel: "" }, product); }),
    sales: [],
    company: null,
    users: [],
    instanceId: randomUUID(),
    settings: { currency: "GHS", logoDataUrl: null },
    license: null
  };
}

function normalizeData(stored) {
  if (!stored || !Array.isArray(stored.products) || !Array.isArray(stored.sales)) {
    throw new Error("The TillFlow data file has an invalid format.");
  }
  stored.products = stored.products.map(function (product) {
    product.type = product.type === "service" ? "service" : "product";
    product.unitLabel = product.type === "service" && typeof product.unitLabel === "string" ? product.unitLabel : "";
    if (product.type === "service") product.stock = 0;
    return product;
  });
  stored.company = stored.company || null;
  stored.users = Array.isArray(stored.users) ? stored.users : [];
  stored.instanceId = typeof stored.instanceId === "string" ? stored.instanceId : randomUUID();
  stored.settings = stored.settings && typeof stored.settings === "object" ? stored.settings : {};
  stored.settings.currency = CURRENCIES.has(stored.settings.currency) ? stored.settings.currency : "GHS";
  stored.settings.logoDataUrl = typeof stored.settings.logoDataUrl === "string" ? stored.settings.logoDataUrl : null;
  stored.license = stored.license && typeof stored.license === "object" ? stored.license : null;
  return stored;
}

async function saveData(nextData) {
  const tempFile = DATA_FILE + "." + randomUUID() + ".tmp";
  await fs.writeFile(tempFile, JSON.stringify(nextData, null, 2) + "\n", "utf8");
  await fs.rename(tempFile, DATA_FILE);
}

async function loadData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const stored = JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
    const normalized = normalizeData(stored);
    await saveData(normalized);
    return normalized;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const initial = starterData();
    await saveData(initial);
    return initial;
  }
}

let data;
let writeQueue = Promise.resolve();
let lastLicenseError = "";

function mutate(operation) {
  const task = writeQueue.then(async function () {
    const updated = structuredClone(data);
    const result = operation(updated);
    await saveData(updated);
    data = updated;
    return result;
  });
  writeQueue = task.catch(function () {});
  return task;
}

function jsonResponse(response, status, value, headers) {
  const body = JSON.stringify(value);
  response.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  }, headers || {}));
  response.end(body);
}

function readBody(request) {
  return new Promise(function (resolve, reject) {
    let body = "";
    let size = 0;
    let tooLarge = false;
    request.on("data", function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        body = "";
      } else if (!tooLarge) body += chunk;
    });
    request.on("end", function () {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        return;
      }
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (_) { reject(Object.assign(new Error("Request body must be valid JSON."), { status: 400 })); }
    });
    request.on("error", reject);
  });
}

function requireText(value, label, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw Object.assign(new Error(label + " is required and must be at most " + maxLength + " characters."), { status: 400 });
  }
  return value.trim();
}

function requireMoney(value, label, allowZero) {
  if (typeof value !== "number" || !Number.isFinite(value) || value > 100000000 || value < (allowZero ? 0 : 0.01) || Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) {
    throw Object.assign(new Error(label + " must be a valid amount with up to two decimal places."), { status: 400 });
  }
  return value;
}

function requireStock(value) {
  if (!Number.isInteger(value) || value < 0 || value > 1000000) {
    throw Object.assign(new Error("Stock must be a whole number between 0 and 1,000,000."), { status: 400 });
  }
  return value;
}

function requireProductType(value) {
  if (!PRODUCT_TYPES.has(value)) {
    throw Object.assign(new Error("Choose either a stocked product or a service."), { status: 400 });
  }
  return value;
}

function emailValue(value) {
  const email = requireText(value, "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error("Enter a valid email address."), { status: 400 });
  }
  return email;
}

function passwordRecord(password) {
  if (typeof password !== "string" || password.length < 12 || password.length > 200) {
    throw Object.assign(new Error("Password must be between 12 and 200 characters."), { status: 400 });
  }
  const salt = randomBytes(16);
  return {
    salt: salt.toString("base64"),
    passwordHash: scryptSync(password, salt, 64).toString("base64")
  };
}

function passwordMatches(password, user) {
  if (typeof password !== "string" || password.length > 200 || !user.salt || !user.passwordHash) return false;
  const salt = Buffer.from(user.salt, "base64");
  const expected = Buffer.from(user.passwordHash, "base64");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function requireOwnerPassword(user, password) {
  if (user.role !== "owner" || !passwordMatches(password, user)) {
    throw Object.assign(new Error("Owner password is incorrect. No changes were made."), { status: 403 });
  }
}

function cookieMap(request) {
  const cookies = {};
  (request.headers.cookie || "").split(";").forEach(function (part) {
    const separator = part.indexOf("=");
    if (separator > 0) cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  });
  return cookies;
}

function currentUser(request) {
  const token = cookieMap(request).tillflow_session;
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  const user = data.users.find(function (item) { return item.id === session.userId; });
  if (!user) {
    sessions.delete(token);
    return null;
  }
  return user;
}

function userView(user) {
  return user ? { id: user.id, name: user.name, email: user.email, role: user.role } : null;
}

function setSessionCookie(response, token, maxAge) {
  response.setHeader("Set-Cookie", "tillflow_session=" + encodeURIComponent(token) + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + maxAge + (COOKIE_SECURE ? "; Secure" : ""));
}

function clearSessionCookie(response) {
  response.setHeader("Set-Cookie", "tillflow_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" + (COOKIE_SECURE ? "; Secure" : ""));
}

function failedLogin(request) {
  const ip = request.socket.remoteAddress || "unknown";
  const state = loginFailures.get(ip);
  if (!state || state.blockedUntil <= Date.now()) {
    loginFailures.set(ip, { count: 1, blockedUntil: 0 });
    return;
  }
  state.count += 1;
  if (state.count >= 8) state.blockedUntil = Date.now() + 15 * 60 * 1000;
}

function isRateLimited(request) {
  const state = loginFailures.get(request.socket.remoteAddress || "unknown");
  return Boolean(state && state.blockedUntil > Date.now());
}

function clearLoginFailures(request) {
  loginFailures.delete(request.socket.remoteAddress || "unknown");
}

function signatureIsValid(snapshot) {
  if (!LICENSE_PUBLIC_KEY || !snapshot || !snapshot.lease || !snapshot.signature) return false;
  try {
    const key = createPublicKey(LICENSE_PUBLIC_KEY);
    return verify(null, Buffer.from(JSON.stringify(snapshot.lease)), key, Buffer.from(snapshot.signature, "base64url"));
  } catch (_) {
    return false;
  }
}

function localLicenseState() {
  if (!data.company) return { status: "unactivated", canSell: false, message: "Activate this shop with a GTech101 license key." };
  if (!data.license || !signatureIsValid(data.license)) {
    return { status: "unverified", canSell: false, message: "This shop does not have a verifiable license. Contact GTech101 support." };
  }
  const lease = data.license.lease;
  if (lease.instanceId !== data.instanceId) {
    return { status: "unverified", canSell: false, message: "The license is not bound to this shop server." };
  }
  if (!Number.isFinite(Date.parse(lease.expiresAt))) {
    return { status: "unverified", canSell: false, message: "The shop license has an invalid expiry date." };
  }
  if (lease.status !== "active") {
    const message = lease.status === "suspended" ? "This license is suspended. Contact GTech101 to restore sales." :
      lease.status === "expired" ? "This license has expired. Sales are paused; records remain available." :
      "This license is not active. Contact GTech101 support.";
    return { status: lease.status, canSell: false, message: message, expiresAt: lease.expiresAt };
  }
  const checkedAt = Date.parse(lease.checkedAt);
  const offlineUntil = checkedAt + OFFLINE_GRACE_MS;
  if (!Number.isFinite(checkedAt) || checkedAt > Date.now() + 5 * 60 * 1000 || Date.now() > offlineUntil) {
    return { status: "offline_expired", canSell: false, message: "The 30-day offline license grace period has ended. Reconnect to the internet to verify your license.", expiresAt: lease.expiresAt };
  }
  const termExpired = Date.now() > Date.parse(lease.expiresAt);
  const grace = termExpired || Boolean(lastLicenseError);
  const message = termExpired
    ? "The license term has expired. Sales remain enabled only during the 30-day offline verification grace period; reconnect and contact GTech101 to renew."
    : lastLicenseError
      ? "The license service could not be reached. Sales remain enabled during the 30-day offline grace period; reconnect to verify the license."
      : "License active.";
  return {
    status: grace ? "grace" : "active",
    canSell: true,
    message: message,
    expiresAt: lease.expiresAt,
    lastCheckedAt: lease.checkedAt,
    offlineUntil: new Date(offlineUntil).toISOString()
  };
}

async function postLicenseService(pathname, body) {
  const base = new URL(LICENSE_SERVER_URL);
  if (base.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(base.hostname)) {
    throw Object.assign(new Error("The GTech101 license service must use HTTPS outside localhost."), { status: 503 });
  }
  const response = await fetch(new URL(pathname, base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json().catch(function () { return {}; });
  if (!response.ok) {
    throw Object.assign(new Error(result.error || "Could not contact the GTech101 license service."), { status: response.status >= 500 ? 503 : response.status });
  }
  return result;
}

async function callLicenseService(endpoint, body) {
  if (!LICENSE_PUBLIC_KEY) {
    throw Object.assign(new Error("The shop server has no pinned GTech101 license public key. Configure LICENSE_PUBLIC_KEY before activation."), { status: 503 });
  }
  const result = await postLicenseService("/api/license/" + endpoint, body);
  if (!result.lease || !result.signature || !signatureIsValid(result)) {
    throw Object.assign(new Error("The GTech101 license service returned an invalid signature."), { status: 503 });
  }
  if (result.lease.instanceId !== body.instanceId || !Number.isFinite(Date.parse(result.lease.checkedAt))) {
    throw Object.assign(new Error("The license response does not match this shop server."), { status: 503 });
  }
  if (!["active", "expired", "suspended", "invalid", "not_activated", "instance_mismatch"].includes(result.lease.status)) {
    throw Object.assign(new Error("The license service returned an unknown license status."), { status: 503 });
  }
  return result;
}

async function refreshLicense(force) {
  if (!data.company || !data.licenseKey) return localLicenseState();
  const current = localLicenseState();
  const cachedLease = data.license && data.license.lease;
  const checkedAt = cachedLease ? Date.parse(cachedLease.checkedAt) : 0;
  const expiresAt = cachedLease ? Date.parse(cachedLease.expiresAt) : 0;
  if (!force && checkedAt && expiresAt > Date.now() && Date.now() - checkedAt < LICENSE_CHECK_INTERVAL_MS) return current;
  try {
    const result = await callLicenseService("check", { licenseKey: data.licenseKey, instanceId: data.instanceId });
    await mutate(function (store) { store.license = result; });
    lastLicenseError = "";
    return localLicenseState();
  } catch (error) {
    lastLicenseError = error.message;
    return localLicenseState();
  }
}

function safeSettings() {
  return { currency: data.settings.currency, logoUrl: "/api/logo" };
}

function validateLogo(dataUrl) {
  if (typeof dataUrl !== "string") {
    throw Object.assign(new Error("Choose a PNG, JPEG or WebP logo image."), { status: 400 });
  }
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw Object.assign(new Error("Logo must be a PNG, JPEG or WebP image."), { status: 400 });
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > 1024 * 1024) throw Object.assign(new Error("Logo must be 1 MB or smaller."), { status: 400 });
  const mime = match[1];
  const valid = mime === "image/png"
    ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mime === "image/jpeg"
      ? bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!valid) throw Object.assign(new Error("The selected file does not match its image format."), { status: 400 });
  return dataUrl;
}

async function handleAuth(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/auth/status") {
    const user = currentUser(request);
    const license = data.company ? await refreshLicense(false) : localLicenseState();
    return jsonResponse(response, 200, {
      registered: Boolean(data.company),
      authenticated: Boolean(user),
      user: userView(user),
      company: data.company ? { name: data.company.name } : null,
      license: license,
      signupUrl: LICENSE_SIGNUP_URL,
      settings: safeSettings()
    });
  }
  if (request.method === "POST" && url.pathname === "/api/auth/register") {
    if (data.company) return jsonResponse(response, 409, { error: "This shop is already registered. Sign in with its owner account." });
    const body = await readBody(request);
    const companyName = requireText(body.companyName, "Company name", 100);
    const ownerName = requireText(body.ownerName, "Owner name", 100);
    const email = emailValue(body.email);
    const password = body.password;
    const credentials = passwordRecord(password);
    const licenseKey = requireText(body.licenseKey, "License key", 100);
    const result = await callLicenseService("activate", {
      licenseKey: licenseKey,
      instanceId: data.instanceId,
      companyName: companyName,
      ownerName: ownerName,
      email: email,
      password: password
    });
    if (result.lease.status !== "active" || Date.parse(result.lease.expiresAt) <= Date.now()) {
      const messages = {
        invalid: "That license key is not recognized.",
        suspended: "That license is suspended. Contact GTech101 before activating this shop.",
        expired: "That license has expired. Contact GTech101 to renew it.",
        instance_mismatch: "That license is already activated on another shop server. Ask GTech101 to reset it."
      };
      throw Object.assign(new Error(messages[result.lease.status] || "This license cannot activate the shop."), {
        status: 403,
        supportCode: result.lease.supportCode || null
      });
    }
    const owner = {
      id: randomUUID(),
      name: ownerName,
      email: email,
      role: "owner",
      salt: credentials.salt,
      passwordHash: credentials.passwordHash,
      createdAt: new Date().toISOString()
    };
    await mutate(function (store) {
      store.company = { name: companyName, email: email, createdAt: new Date().toISOString() };
      store.users = [owner];
      store.licenseKey = licenseKey;
      store.license = result;
      store.settings.currency = CURRENCIES.has(result.lease.currency) ? result.lease.currency : "GHS";
    });
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, { userId: owner.id, expiresAt: Date.now() + SESSION_TTL_MS });
    setSessionCookie(response, token, SESSION_TTL_MS / 1000);
    return jsonResponse(response, 201, {
      user: userView(owner),
      company: { name: companyName },
      license: localLicenseState(),
      settings: safeSettings()
    });
  }
  if (request.method === "POST" && url.pathname === "/api/auth/preactivation-reset") {
    if (data.company || data.licenseKey) {
      return jsonResponse(response, 409, { error: "This shop is already activated. Use the sign-in password reset option instead." });
    }
    const body = await readBody(request);
    if (body.newPassword !== body.passwordConfirmation) {
      throw Object.assign(new Error("The new password confirmation does not match."), { status: 400 });
    }
    const result = await postLicenseService("/api/signup/password-reset", {
      email: emailValue(body.email),
      resetCode: requireText(body.resetCode, "Desk reset code", 100),
      newPassword: body.newPassword,
      passwordConfirmation: body.passwordConfirmation
    });
    return jsonResponse(response, 200, { ok: true, setup: result.setup });
  }
  if (request.method === "POST" && url.pathname === "/api/auth/login") {
    if (!data.company) return jsonResponse(response, 409, { error: "Register this shop before signing in." });
    if (isRateLimited(request)) return jsonResponse(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
    const body = await readBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const user = data.users.find(function (item) { return item.email === email; });
    if (!user || !passwordMatches(body.password, user)) {
      failedLogin(request);
      return jsonResponse(response, 401, { error: "Email or password is incorrect." });
    }
    clearLoginFailures(request);
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
    setSessionCookie(response, token, SESSION_TTL_MS / 1000);
    return jsonResponse(response, 200, { user: userView(user), company: { name: data.company.name } });
  }
  if (request.method === "POST" && url.pathname === "/api/auth/reset-password") {
    if (!data.company || !data.licenseKey) {
      return jsonResponse(response, 409, { error: "Set up and activate this shop before resetting its owner password." });
    }
    const body = await readBody(request);
    const email = emailValue(body.email);
    const resetCode = requireText(body.resetCode, "Desk reset code", 100);
    if (body.newPassword !== body.passwordConfirmation) {
      throw Object.assign(new Error("The new password confirmation does not match."), { status: 400 });
    }
    const user = data.users.find(function (item) { return item.email === email && item.role === "owner"; });
    if (!user) {
      return jsonResponse(response, 409, {
        error: "That email is not an owner account on this shop. For a paid sign-up that has not activated yet, use Forgot password on the unactivated shop setup screen. To reset this shop, use a code issued from its active license."
      });
    }
    const credentials = passwordRecord(body.newPassword);
    const result = await callLicenseService("reset-password", {
      licenseKey: data.licenseKey,
      instanceId: data.instanceId,
      email: email,
      resetCode: resetCode
    });
    if (result.lease.status !== "active") {
      throw Object.assign(new Error("The desk reset could not verify this active shop license."), { status: 403 });
    }
    await mutate(function (store) {
      const owner = store.users.find(function (item) { return item.id === user.id; });
      if (!owner) throw Object.assign(new Error("The owner account changed during password reset."), { status: 409 });
      owner.salt = credentials.salt;
      owner.passwordHash = credentials.passwordHash;
    });
    for (const [sessionToken, session] of sessions) {
      if (session.userId === user.id) sessions.delete(sessionToken);
    }
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
    setSessionCookie(response, token, SESSION_TTL_MS / 1000);
    return jsonResponse(response, 200, { ok: true, user: userView(user), company: { name: data.company.name } });
  }
  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
    const token = cookieMap(request).tillflow_session;
    if (token) sessions.delete(token);
    clearSessionCookie(response);
    return jsonResponse(response, 200, { ok: true });
  }
  return jsonResponse(response, 404, { error: "Authentication route not found." });
}

async function handleApi(request, response, url) {
  if (url.pathname.startsWith("/api/auth/")) return handleAuth(request, response, url);
  if (request.method === "GET" && url.pathname === "/api/logo") {
    if (data.settings.logoDataUrl) {
      const match = data.settings.logoDataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,/);
      const bytes = Buffer.from(data.settings.logoDataUrl.slice(match[0].length), "base64");
      response.writeHead(200, {
        "Content-Type": match[1],
        "Content-Length": bytes.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(bytes);
    }
    const bytes = await fs.readFile(DEFAULT_LOGO);
    response.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": bytes.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    return response.end(bytes);
  }

  const user = currentUser(request);
  if (!user) return jsonResponse(response, 401, { error: "Sign in to this shop to continue." });

  if (request.method === "GET" && url.pathname === "/api/state") {
    await writeQueue;
    return jsonResponse(response, 200, { products: data.products, sales: data.sales });
  }
  if (request.method === "GET" && url.pathname === "/api/settings") {
    return jsonResponse(response, 200, safeSettings());
  }
  if (request.method === "PATCH" && url.pathname === "/api/settings") {
    const body = await readBody(request);
    const result = await mutate(function (store) {
      if (Object.prototype.hasOwnProperty.call(body, "currency")) {
        if (!CURRENCIES.has(body.currency)) throw Object.assign(new Error("Choose one of the supported shop currencies."), { status: 400 });
        if (body.currency !== store.settings.currency) {
          requireOwnerPassword(user, body.ownerPassword);
          if (store.sales.length > 0) {
            throw Object.assign(new Error("Currency is locked after the first sale so historical totals remain accurate."), { status: 409 });
          }
        }
        store.settings.currency = body.currency;
      }
      if (Object.prototype.hasOwnProperty.call(body, "logoDataUrl")) {
        store.settings.logoDataUrl = validateLogo(body.logoDataUrl);
      }
      if (body.resetLogo === true) store.settings.logoDataUrl = null;
      return { currency: store.settings.currency, logoUrl: "/api/logo" };
    });
    return jsonResponse(response, 200, { settings: result });
  }
  if (request.method === "POST" && url.pathname === "/api/products") {
    const body = await readBody(request);
    const product = await mutate(function (store) {
      const name = requireText(body.name, "Product name", 80);
      const type = body.type === undefined ? "product" : requireProductType(body.type);
      const category = typeof body.category === "string" && body.category.trim() ? body.category.trim().slice(0, 40) : "General";
      const sku = typeof body.sku === "string" ? body.sku.trim().slice(0, 40) : "";
      if (sku && store.products.some(function (item) { return item.sku && item.sku.toLowerCase() === sku.toLowerCase(); })) {
        throw Object.assign(new Error("That SKU is already in use."), { status: 409 });
      }
      const created = {
        id: randomUUID(),
        name: name,
        type: type,
        category: category,
        price: requireMoney(body.price, "Price", false),
        stock: type === "service" ? 0 : requireStock(body.stock),
        unitLabel: type === "service" ? requireText(body.unitLabel, "Billing unit", 40) : "",
        sku: sku,
        emoji: "📦"
      };
      store.products.unshift(created);
      return created;
    });
    return jsonResponse(response, 201, { product: product, products: data.products });
  }
  const productMatch = url.pathname.match(/^\/api\/products\/([^/]+)$/);
  if (request.method === "PATCH" && productMatch) {
    const id = decodeURIComponent(productMatch[1]);
    const body = await readBody(request);
    requireOwnerPassword(user, body.ownerPassword);
    const product = await mutate(function (store) {
      const found = store.products.find(function (item) { return item.id === id; });
      if (!found) throw Object.assign(new Error("Product not found."), { status: 404 });
      const updates = {};
      const type = Object.prototype.hasOwnProperty.call(body, "type") ? requireProductType(body.type) : (found.type || "product");
      updates.type = type;
      if (type === "service") {
        updates.stock = 0;
        updates.unitLabel = Object.prototype.hasOwnProperty.call(body, "unitLabel")
          ? requireText(body.unitLabel, "Billing unit", 40)
          : requireText(found.unitLabel, "Billing unit", 40);
      } else {
        updates.unitLabel = "";
        if (Object.prototype.hasOwnProperty.call(body, "stock")) updates.stock = requireStock(body.stock);
        else if (found.type === "service") {
          throw Object.assign(new Error("Starting stock is required when changing a service into a stocked product."), { status: 400 });
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, "price")) updates.price = requireMoney(body.price, "Price", false);
      if (Object.prototype.hasOwnProperty.call(body, "name")) updates.name = requireText(body.name, "Product name", 80);
      if (Object.prototype.hasOwnProperty.call(body, "category")) updates.category = requireText(body.category, "Category", 40);
      if (Object.prototype.hasOwnProperty.call(body, "sku")) {
        const sku = typeof body.sku === "string" ? body.sku.trim().slice(0, 40) : "";
        if (sku && store.products.some(function (item) { return item.id !== id && item.sku && item.sku.toLowerCase() === sku.toLowerCase(); })) {
          throw Object.assign(new Error("That SKU is already in use."), { status: 409 });
        }
        updates.sku = sku;
      }
      Object.assign(found, updates);
      return found;
    });
    return jsonResponse(response, 200, { product: product, products: data.products });
  }
  if (request.method === "DELETE" && productMatch) {
    const id = decodeURIComponent(productMatch[1]);
    const body = await readBody(request);
    requireOwnerPassword(user, body.ownerPassword);
    const deleted = await mutate(function (store) {
      const index = store.products.findIndex(function (item) { return item.id === id; });
      if (index < 0) throw Object.assign(new Error("Product not found."), { status: 404 });
      const product = store.products.splice(index, 1)[0];
      return product;
    });
    return jsonResponse(response, 200, { product: deleted, products: data.products });
  }
  if (request.method === "POST" && url.pathname === "/api/sales") {
    const license = await refreshLicense(true);
    if (!license.canSell) return jsonResponse(response, 403, { error: license.message, license: license });
    const body = await readBody(request);
    const result = await mutate(function (store) {
      if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
        throw Object.assign(new Error("A sale must include between 1 and 100 product lines."), { status: 400 });
      }
      if (!PAYMENT_METHODS.has(body.paymentMethod)) {
        throw Object.assign(new Error("Choose cash, card or mobile money as the payment method."), { status: 400 });
      }
      const quantities = new Map();
      for (const line of body.items) {
        if (!line || typeof line.productId !== "string" || !Number.isInteger(line.quantity) || line.quantity < 1) {
          throw Object.assign(new Error("Each sale item needs a product and a positive whole-number quantity."), { status: 400 });
        }
        quantities.set(line.productId, (quantities.get(line.productId) || 0) + line.quantity);
      }
      const saleItems = [];
      let total = 0;
      for (const [productId, quantity] of quantities) {
        const product = store.products.find(function (item) { return item.id === productId; });
        if (!product) throw Object.assign(new Error("A product in this sale no longer exists."), { status: 409 });
        if (product.type !== "service" && quantity > product.stock) {
          throw Object.assign(new Error("Not enough stock for " + product.name + ". Only " + product.stock + " remain."), { status: 409 });
        }
        const lineTotal = Math.round(product.price * quantity * 100) / 100;
        total += lineTotal;
        saleItems.push({
          productId: product.id,
          name: product.name,
          type: product.type || "product",
          unitLabel: product.type === "service" ? product.unitLabel : "",
          unitPrice: product.price,
          quantity: quantity,
          total: lineTotal
        });
      }
      total = Math.round(total * 100) / 100;
      const amountPaid = body.paymentMethod === "cash" ? requireMoney(body.amountPaid, "Cash received", true) : total;
      if (amountPaid < total) {
        throw Object.assign(new Error("Cash received must cover the total due."), { status: 400 });
      }
      for (const [productId, quantity] of quantities) {
        const product = store.products.find(function (item) { return item.id === productId; });
        if (product.type !== "service") product.stock -= quantity;
      }
      const sale = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        items: saleItems,
        total: total,
        paymentMethod: body.paymentMethod,
        amountPaid: amountPaid,
        change: Math.round((amountPaid - total) * 100) / 100
      };
      store.sales.unshift(sale);
      return sale;
    });
    return jsonResponse(response, 201, { sale: result, products: data.products, sales: data.sales, license: license });
  }
  const voidSaleMatch = url.pathname.match(/^\/api\/sales\/([^/]+)\/void$/);
  if (request.method === "POST" && voidSaleMatch) {
    const id = decodeURIComponent(voidSaleMatch[1]);
    const body = await readBody(request);
    requireOwnerPassword(user, body.ownerPassword);
    const result = await mutate(function (store) {
      const sale = store.sales.find(function (item) { return item.id === id; });
      if (!sale) throw Object.assign(new Error("Sale not found."), { status: 404 });
      if (sale.voidedAt) throw Object.assign(new Error("This sale has already been voided."), { status: 409 });
      if (!Array.isArray(sale.items)) throw Object.assign(new Error("This sale cannot be voided because its items are invalid."), { status: 409 });

      const quantities = new Map();
      const notRestocked = [];
      for (const item of sale.items) {
        if (!item || typeof item.productId !== "string" || !Number.isInteger(item.quantity) || item.quantity < 1) {
          throw Object.assign(new Error("This sale cannot be voided because one of its items is invalid."), { status: 409 });
        }
        const product = store.products.find(function (entry) { return entry.id === item.productId; });
        if (!product) {
          if (item.type !== "service") notRestocked.push(item.name || "Deleted product");
          continue;
        }
        if (item.type === "service" || product.type === "service") {
          continue;
        }
        quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
      }
      for (const [productId, quantity] of quantities) {
        const product = store.products.find(function (entry) { return entry.id === productId; });
        if (product.stock + quantity > 1000000) {
          throw Object.assign(new Error("This sale cannot be voided because restoring stock would exceed the inventory limit for " + product.name + "."), { status: 409 });
        }
      }
      for (const [productId, quantity] of quantities) {
        const product = store.products.find(function (entry) { return entry.id === productId; });
        product.stock += quantity;
      }
      sale.voidedAt = new Date().toISOString();
      sale.voidedBy = { id: user.id, name: user.name };
      return { sale: sale, notRestocked: notRestocked };
    });
    return jsonResponse(response, 200, {
      sale: result.sale,
      notRestocked: result.notRestocked,
      products: data.products,
      sales: data.sales
    });
  }
  return jsonResponse(response, 404, { error: "API route not found." });
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8"
};

async function serveStatic(request, response, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(response, 405, { error: "Method not allowed." });
  }
  if (url.pathname !== "/" && url.pathname !== "/Index.html") {
    return jsonResponse(response, 404, { error: "Page not found." });
  }
  const file = path.join(__dirname, "Index.html");
  const contents = await fs.readFile(file);
  response.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(file).toLowerCase()],
    "Content-Length": contents.length,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache"
  });
  response.end(request.method === "HEAD" ? undefined : contents);
}

async function start() {
  data = await loadData();
  const server = http.createServer(async function (request, response) {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) await handleApi(request, response, url);
      else await serveStatic(request, response, url);
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      const status = error.status || 500;
      if (status >= 500) console.error(error);
      const value = { error: status >= 500 ? "The shop server encountered an unexpected error." : error.message };
      if (error.supportCode) value.supportCode = error.supportCode;
      jsonResponse(response, status, value);
    }
  });
  server.listen(PORT, HOST, function () {
    console.log("GTech101 TillFlow shop server is running at http://" + HOST + ":" + PORT);
    console.log("Shop data is saved in " + DATA_FILE);
    if (data.company && data.licenseKey) {
      refreshLicense(true).then(function (license) {
        console.log("Shop license status: " + license.status);
      });
      setInterval(function () { refreshLicense(true); }, LICENSE_CHECK_INTERVAL_MS);
    }
  });
  server.on("error", function (error) {
    console.error("Could not start TillFlow:", error.message);
    process.exitCode = 1;
  });
}

start().catch(function (error) {
  console.error("Could not initialize TillFlow:", error.message);
  process.exitCode = 1;
});
