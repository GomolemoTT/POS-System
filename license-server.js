"use strict";

const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomBytes, randomUUID, createHash, generateKeyPairSync, sign, scryptSync, timingSafeEqual } = require("node:crypto");

const HOST = process.env.LICENSE_HOST || "127.0.0.1";
const PORT = Number(process.env.LICENSE_PORT || process.env.PORT || 4180);
const ADMIN_TOKEN = process.env.LICENSE_SUPERADMIN_TOKEN || process.env.LICENSE_ADMIN_TOKEN || "";
const SHOP_APP_URL = process.env.SHOP_APP_URL || "";
const DATA_DIR = path.resolve(process.env.LICENSE_DATA_DIR || path.join(__dirname, "license-data"));
const DB_FILE = path.join(DATA_DIR, "licenses.json");
const PRIVATE_KEY_FILE = path.join(DATA_DIR, "license-private.pem");
const PUBLIC_KEY_FILE = path.join(DATA_DIR, "license-public.pem");
const MAX_BODY_BYTES = 64 * 1024;
const VALID_STATUSES = new Set(["active", "suspended"]);
const PAYMENT_METHODS = new Set(["bank_transfer", "payshap", "card", "mobile_money", "paypal", "other"]);
const CURRENCIES = new Set(["GHS", "NGN", "USD", "GBP", "EUR", "ZAR"]);

let database;
let privateKey;
let publicKey;
let shopAppUrl = "";
let writeQueue = Promise.resolve();

async function saveDatabase(updated) {
  const tempFile = DB_FILE + "." + randomUUID() + ".tmp";
  await fs.writeFile(tempFile, JSON.stringify(updated, null, 2) + "\n", "utf8");
  await fs.rename(tempFile, DB_FILE);
}

async function loadDatabase() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const stored = JSON.parse(await fs.readFile(DB_FILE, "utf8"));
    if (!stored || !Array.isArray(stored.licenses)) throw new Error("License database has an invalid format.");
    if (stored.signups !== undefined && !Array.isArray(stored.signups)) throw new Error("License database has an invalid format.");
    if (stored.supportRequests !== undefined && !Array.isArray(stored.supportRequests)) throw new Error("License database has an invalid format.");
    if (stored.admins !== undefined && !Array.isArray(stored.admins)) throw new Error("License database has an invalid format.");
    if (stored.passwordResets !== undefined && !Array.isArray(stored.passwordResets)) throw new Error("License database has an invalid format.");
    stored.signups = Array.isArray(stored.signups) ? stored.signups : [];
    stored.supportRequests = Array.isArray(stored.supportRequests) ? stored.supportRequests : [];
    stored.admins = Array.isArray(stored.admins) ? stored.admins : [];
    stored.passwordResets = Array.isArray(stored.passwordResets) ? stored.passwordResets : [];
    stored.paymentSettings = stored.paymentSettings && typeof stored.paymentSettings === "object"
      ? stored.paymentSettings
      : { instructions: "" };
    return stored;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const initial = { licenses: [], signups: [], supportRequests: [], admins: [], passwordResets: [], paymentSettings: { instructions: "" } };
    await saveDatabase(initial);
    return initial;
  }
}

async function loadKeys() {
  let privateExists = true;
  let publicExists = true;
  try { privateKey = await fs.readFile(PRIVATE_KEY_FILE, "utf8"); }
  catch (error) { if (error.code === "ENOENT") privateExists = false; else throw error; }
  try { publicKey = await fs.readFile(PUBLIC_KEY_FILE, "utf8"); }
  catch (error) { if (error.code === "ENOENT") publicExists = false; else throw error; }
  if (privateExists && publicExists) return;
  if (privateExists !== publicExists) {
    throw new Error("The license signing keypair is incomplete. Restore both key files from backup; do not generate a replacement.");
  }
  const pair = generateKeyPairSync("ed25519");
  privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" });
  publicKey = pair.publicKey.export({ type: "spki", format: "pem" });
  await fs.writeFile(PRIVATE_KEY_FILE, privateKey, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await fs.writeFile(PUBLIC_KEY_FILE, publicKey, { encoding: "utf8", flag: "wx" });
  console.log("License verification public key (pin this in shop installations):");
  console.log(publicKey.trim());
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

function jsonResponse(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

function requireText(value, label, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw Object.assign(new Error(label + " is required and must be at most " + maxLength + " characters."), { status: 400 });
  }
  return value.trim();
}

function validateShopAppUrl(value) {
  if (!value) return "";
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    throw new Error("SHOP_APP_URL must be a valid public shop URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("SHOP_APP_URL must be an HTTP(S) URL without credentials, query, or fragment.");
  }
  return url.toString().replace(/\/+$/, "");
}

function requireCurrency(value) {
  if (!CURRENCIES.has(value)) {
    throw Object.assign(new Error("Choose one of the supported shop currencies."), { status: 400 });
  }
  return value;
}

function normalizeExpiry(value) {
  if (typeof value !== "string") {
    throw Object.assign(new Error("Provide a valid license expiry date."), { status: 400 });
  }
  const dateValue = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value + "T23:59:59.999Z" : value;
  const expiry = new Date(dateValue);
  if (Number.isNaN(expiry.getTime())) throw Object.assign(new Error("Provide a valid license expiry date."), { status: 400 });
  return expiry.toISOString();
}

function adminAuthorized(request) {
  const supplied = request.headers.authorization || "";
  const expected = "Bearer " + ADMIN_TOKEN;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.length === right.length && timingSafeEqual(left, right)) return { id: "owner", name: "Main owner", role: "owner" };
  const token = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
  if (!token) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const admin = database.admins.find(function (item) { return !item.revokedAt && item.tokenHash === tokenHash; });
  return admin ? { id: admin.id, name: admin.name, role: "staff" } : null;
}

function mutate(operation) {
  const task = writeQueue.then(async function () {
    const updated = structuredClone(database);
    const result = operation(updated);
    await saveDatabase(updated);
    database = updated;
    return result;
  });
  writeQueue = task.catch(function () {});
  return task;
}

function hashKey(key) {
  return createHash("sha256").update(String(key).trim().toUpperCase()).digest("hex");
}

function publicSignup(record) {
  const license = record.licenseId
    ? database.licenses.find(function (item) { return item.id === record.licenseId; })
    : null;
  return {
    id: record.id,
    companyName: record.companyName,
    ownerName: record.ownerName,
    email: record.email,
    phone: record.phone,
    preferredPaymentMethod: record.preferredPaymentMethod,
    currency: CURRENCIES.has(record.currency) ? record.currency : "GHS",
    status: record.status,
    paymentStatus: record.paymentStatus,
    paidThrough: record.paidThrough || null,
    licenseId: record.licenseId,
    activatedAt: license ? license.activatedAt : null,
    createdAt: record.createdAt,
    paymentConfirmedAt: record.paymentConfirmedAt || null,
    paymentConfirmedBy: record.paymentConfirmedBy || null
  };
}

function publicAdmin(admin) {
  return {
    id: admin.id,
    name: admin.name,
    tokenHint: admin.tokenHint,
    createdAt: admin.createdAt,
    revokedAt: admin.revokedAt || null
  };
}

function passwordRecord(password) {
  if (typeof password !== "string" || password.length < 12 || password.length > 200) {
    throw Object.assign(new Error("Password must be between 12 and 200 characters."), { status: 400 });
  }
  const salt = randomBytes(16);
  return { salt: salt.toString("base64"), passwordHash: scryptSync(password, salt, 64).toString("base64") };
}

function passwordMatches(password, record) {
  const saltValue = record.salt || record.passwordSalt;
  if (typeof password !== "string" || password.length > 200 || !saltValue || !record.passwordHash) return false;
  const salt = Buffer.from(saltValue, "base64");
  const expected = Buffer.from(record.passwordHash, "base64");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function publicLicense(record) {
  return {
    id: record.id,
    companyName: record.companyName,
    contactName: record.contactName || null,
    contactEmail: record.contactEmail || null,
    contactPhone: record.contactPhone || null,
    keyHint: record.keyHint,
    status: record.status,
    currency: CURRENCIES.has(record.currency) ? record.currency : "GHS",
    expiresAt: record.expiresAt,
    createdAt: record.createdAt,
    activatedAt: record.activatedAt,
    activatedInstanceId: record.activatedInstanceId,
    lastCheckAt: record.lastCheckAt
  };
}

async function handleSignup(request, response, url) {
  if (request.method === "POST" && url.pathname === "/api/signup/password-reset") {
    const body = await readBody(request);
    const email = requireText(body.email, "Email", 254).toLowerCase();
    const resetCode = requireText(body.resetCode, "Password reset code", 100);
    if (body.newPassword !== body.passwordConfirmation) {
      throw Object.assign(new Error("The new password confirmation does not match."), { status: 400 });
    }
    const resetCodeHash = hashKey(resetCode);
    const candidate = database.passwordResets.find(function (item) {
      return item.signupId && item.email === email && item.codeHash === resetCodeHash &&
        !item.usedAt && Date.parse(item.expiresAt) > Date.now();
    });
    if (!candidate) {
      return jsonResponse(response, 403, { error: "That password reset code is invalid, expired, or no longer valid for this sign-up." });
    }
    const credentials = passwordRecord(body.newPassword);
    const redeemed = await mutate(function (store) {
      const reset = store.passwordResets.find(function (item) {
        return item.id === candidate.id && item.email === email && item.codeHash === resetCodeHash &&
          !item.usedAt && Date.parse(item.expiresAt) > Date.now();
      });
      const signup = reset && store.signups.find(function (item) {
        return item.id === reset.signupId && item.email === email && item.paymentStatus === "confirmed";
      });
      const license = signup && signup.licenseId
        ? store.licenses.find(function (item) { return item.id === signup.licenseId; })
        : null;
      if (!reset || !signup || license && license.activatedInstanceId) {
        throw Object.assign(new Error("That password reset code is invalid, expired, or no longer valid for this sign-up."), { status: 403 });
      }
      const now = new Date().toISOString();
      reset.usedAt = now;
      store.passwordResets.forEach(function (item) {
        if (item.signupId === signup.id && !item.usedAt) item.usedAt = now;
      });
      signup.passwordSalt = credentials.salt;
      signup.passwordHash = credentials.passwordHash;
      return {
        companyName: signup.companyName,
        ownerName: signup.ownerName,
        email: signup.email
      };
    });
    return jsonResponse(response, 200, { ok: true, setup: redeemed });
  }
  if (request.method !== "POST" || url.pathname !== "/api/signup") {
    return jsonResponse(response, 405, { error: "Method not allowed." });
  }
  const body = await readBody(request);
  const companyName = requireText(body.companyName, "Company / shop name", 100);
  const ownerName = requireText(body.ownerName, "Owner name", 100);
  const email = requireText(body.email, "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error("Enter a valid email address."), { status: 400 });
  }
  const phone = typeof body.phone === "string" && body.phone.trim()
    ? requireText(body.phone, "Phone number", 40)
    : "";
  if (!PAYMENT_METHODS.has(body.preferredPaymentMethod)) {
    throw Object.assign(new Error("Choose a supported preferred payment method."), { status: 400 });
  }
  const currency = body.currency === undefined ? "GHS" : requireCurrency(body.currency);
  if (body.password !== body.passwordConfirmation) {
    throw Object.assign(new Error("The password confirmation does not match."), { status: 400 });
  }
  const credentials = passwordRecord(body.password);
  const signup = {
    id: randomUUID(),
    companyName: companyName,
    ownerName: ownerName,
    email: email,
    phone: phone,
    preferredPaymentMethod: body.preferredPaymentMethod,
    currency: currency,
    passwordSalt: credentials.salt,
    passwordHash: credentials.passwordHash,
    status: "pending",
    paymentStatus: "awaiting_payment",
    licenseId: null,
    createdAt: new Date().toISOString()
  };
  await mutate(function (store) {
    if (store.signups.some(function (item) { return item.email === email && item.status === "pending"; })) {
      throw Object.assign(new Error("A request with this email is already waiting for review."), { status: 409 });
    }
    store.signups.unshift(signup);
  });
  return jsonResponse(response, 201, {
    application: { id: signup.id, status: signup.status, createdAt: signup.createdAt },
    shopAppUrl: SHOP_APP_URL
  });
}

function createLease(record, requestedInstanceId, status, supportCode) {
  const lease = {
    status: status,
    licenseId: record ? record.id : null,
    companyName: record ? record.companyName : null,
    currency: record && CURRENCIES.has(record.currency) ? record.currency : "GHS",
    instanceId: requestedInstanceId,
    expiresAt: record ? record.expiresAt : null,
    checkedAt: new Date().toISOString()
  };
  if (supportCode) lease.supportCode = supportCode;
  return lease;
}

function signedLease(record, instanceId, status, supportCode) {
  const lease = createLease(record, instanceId, status, supportCode);
  const signature = sign(null, Buffer.from(JSON.stringify(lease)), privateKey).toString("base64url");
  return { lease: lease, signature: signature };
}

function licenseStatus(record, instanceId) {
  if (!record) return "invalid";
  if (record.status === "suspended") return "suspended";
  if (Date.parse(record.expiresAt) <= Date.now()) return "expired";
  if (!record.activatedInstanceId) return "not_activated";
  if (record.activatedInstanceId !== instanceId) return "instance_mismatch";
  return "active";
}

async function createSupportRequest(record, body, instanceId, reason) {
  const companyName = requireText(body.companyName, "Company name", 100);
  const email = requireText(body.email, "Company email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error("Enter a valid company email address."), { status: 400 });
  }
  const request = {
    id: randomUUID(),
    code: randomBytes(6).toString("hex").toUpperCase(),
    licenseId: record ? record.id : null,
    instanceId: instanceId,
    companyName: companyName,
    email: email,
    reason: reason,
    status: "pending",
    createdAt: new Date().toISOString()
  };
  const saved = await mutate(function (store) {
    const existing = store.supportRequests.find(function (item) {
      return item.status === "pending" && item.instanceId === instanceId && item.email === email && item.licenseId === request.licenseId;
    });
    if (existing) return existing;
    store.supportRequests.unshift(request);
    return request;
  });
  return saved.code;
}

async function handlePublicLicense(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/license/public-key") {
    response.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(publicKey);
    return;
  }
  if (request.method !== "POST" || !["/api/license/activate", "/api/license/check", "/api/license/reset-password"].includes(url.pathname)) {
    jsonResponse(response, 404, { error: "License route not found." });
    return;
  }
  const body = await readBody(request);
  const key = requireText(body.licenseKey, "License key", 100);
  const instanceId = requireText(body.instanceId, "Shop server ID", 80);
  if (!/^[\w-]{16,80}$/.test(instanceId)) {
    throw Object.assign(new Error("Shop server ID has an invalid format."), { status: 400 });
  }
  const record = database.licenses.find(function (item) { return item.keyHash === hashKey(key); });
  if (url.pathname === "/api/license/reset-password") {
    const email = requireText(body.email, "Email", 254).toLowerCase();
    const resetCode = requireText(body.resetCode, "Password reset code", 100);
    const reset = database.passwordResets.find(function (item) {
      return item.codeHash === hashKey(resetCode) && item.licenseId === (record && record.id) &&
        item.instanceId === instanceId && item.email === email && !item.usedAt && Date.parse(item.expiresAt) > Date.now();
    });
    if (!record || !reset || record.activatedInstanceId !== instanceId || record.contactEmail !== email ||
        record.status !== "active" || Date.parse(record.expiresAt) <= Date.now()) {
      return jsonResponse(response, 403, { error: "That password reset code is invalid, expired, or for a different shop." });
    }
    const redeemed = await mutate(function (store) {
      const current = store.passwordResets.find(function (item) { return item.id === reset.id && !item.usedAt; });
      if (!current || Date.parse(current.expiresAt) <= Date.now()) {
        throw Object.assign(new Error("That password reset code has expired or was already used."), { status: 403 });
      }
      current.usedAt = new Date().toISOString();
      return store.licenses.find(function (item) { return item.id === record.id; });
    });
    return jsonResponse(response, 200, signedLease(redeemed, instanceId, licenseStatus(redeemed, instanceId)));
  }
  if (url.pathname === "/api/license/activate" && record && record.signupId) {
    const signup = database.signups.find(function (item) { return item.id === record.signupId; });
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const ownerName = typeof body.ownerName === "string" ? body.ownerName.trim() : "";
    if (!signup || signup.paymentStatus !== "confirmed") {
      return jsonResponse(response, 403, { error: "The company sign-up is not ready for activation. Contact GTech101 support." });
    }
    if (email !== signup.email) return jsonResponse(response, 403, { error: "The owner email does not match the paid sign-up." });
    if (ownerName.toLowerCase() !== signup.ownerName.toLowerCase()) {
      return jsonResponse(response, 403, { error: "The owner name does not match the paid sign-up." });
    }
    if (!passwordMatches(body.password, signup)) {
      return jsonResponse(response, 403, { error: "The password does not match the one created during sign-up." });
    }
  }
  if (url.pathname === "/api/license/activate" && record && !record.activatedInstanceId && licenseStatus(record, instanceId) === "not_activated") {
    const companyName = requireText(body.companyName, "Company name", 100);
    const email = requireText(body.email, "Company email", 254).toLowerCase();
    if (record.signupId && companyName.toLowerCase() !== record.companyName.toLowerCase()) {
      return jsonResponse(response, 403, { error: "The shop name does not match the paid sign-up." });
    }
    const updated = await mutate(function (store) {
      const current = store.licenses.find(function (item) { return item.id === record.id; });
      if (!current || current.keyHash !== hashKey(key)) {
        throw Object.assign(new Error("That license key has been replaced. Use the latest key provided by GTech101."), { status: 403 });
      }
      if (current.activatedInstanceId && current.activatedInstanceId !== instanceId) return current;
      current.companyName = companyName;
      current.contactEmail = email;
      current.activatedInstanceId = instanceId;
      current.activatedAt = new Date().toISOString();
      current.lastCheckAt = current.activatedAt;
      if (current.signupId) {
        store.passwordResets.forEach(function (item) {
          if (item.signupId === current.signupId && !item.usedAt) item.usedAt = current.activatedAt;
        });
      }
      return current;
    });
    const status = licenseStatus(updated, instanceId);
    return jsonResponse(response, 200, signedLease(updated, instanceId, status));
  }
  if (url.pathname === "/api/license/check" && record && record.activatedInstanceId === instanceId) {
    const updated = await mutate(function (store) {
      const current = store.licenses.find(function (item) { return item.id === record.id; });
      current.lastCheckAt = new Date().toISOString();
      return current;
    });
    return jsonResponse(response, 200, signedLease(updated, instanceId, licenseStatus(updated, instanceId)));
  }
  const status = licenseStatus(record, instanceId);
  const supportCode = url.pathname === "/api/license/activate" && status !== "active"
    ? await createSupportRequest(record, body, instanceId, status)
    : null;
  return jsonResponse(response, 200, signedLease(record, instanceId, status, supportCode));
}

async function handleAdmin(request, response, url) {
  if (!url.pathname.startsWith("/api/admin/")) {
    jsonResponse(response, 404, { error: "Admin route not found." });
    return;
  }
  const principal = adminAuthorized(request);
  if (!principal) {
    jsonResponse(response, 401, { error: "Invalid GTech101 administrator token." });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/admin/session") {
    return jsonResponse(response, 200, { admin: { id: principal.id, name: principal.name, role: principal.role } });
  }
  if (request.method === "GET" && url.pathname === "/api/admin/payment-settings") {
    return jsonResponse(response, 200, { paymentSettings: database.paymentSettings });
  }
  if (request.method === "PATCH" && url.pathname === "/api/admin/payment-settings") {
    const body = await readBody(request);
    const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
    if (instructions.length > 2000) throw Object.assign(new Error("Payment instructions must be 2,000 characters or fewer."), { status: 400 });
    await mutate(function (store) { store.paymentSettings = { instructions: instructions }; });
    return jsonResponse(response, 200, { paymentSettings: database.paymentSettings });
  }
  if (request.method === "GET" && url.pathname === "/api/admin/admins") {
    if (principal.role !== "owner") return jsonResponse(response, 403, { error: "Only the main owner can manage desk administrators." });
    return jsonResponse(response, 200, { admins: database.admins.filter(function (item) { return !item.revokedAt; }).map(publicAdmin) });
  }
  if (request.method === "POST" && url.pathname === "/api/admin/admins") {
    if (principal.role !== "owner") return jsonResponse(response, 403, { error: "Only the main owner can create desk administrator tokens." });
    const body = await readBody(request);
    const name = requireText(body.name, "Administrator name", 100);
    const token = randomBytes(32).toString("base64url");
    const admin = {
      id: randomUUID(),
      name: name,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      tokenHint: token.slice(-8),
      createdAt: new Date().toISOString(),
      createdBy: principal.id,
      revokedAt: null
    };
    await mutate(function (store) { store.admins.unshift(admin); });
    return jsonResponse(response, 201, { admin: publicAdmin(admin), accessToken: token });
  }
  const adminMatch = url.pathname.match(/^\/api\/admin\/admins\/([^/]+)\/revoke$/);
  if (request.method === "POST" && adminMatch) {
    if (principal.role !== "owner") return jsonResponse(response, 403, { error: "Only the main owner can revoke desk administrator tokens." });
    const id = decodeURIComponent(adminMatch[1]);
    const admin = await mutate(function (store) {
      const current = store.admins.find(function (item) { return item.id === id && !item.revokedAt; });
      if (!current) throw Object.assign(new Error("Desk administrator not found."), { status: 404 });
      current.revokedAt = new Date().toISOString();
      current.revokedBy = principal.id;
      return current;
    });
    return jsonResponse(response, 200, { admin: publicAdmin(admin) });
  }
  if (request.method === "GET" && url.pathname === "/api/admin/signups") {
    await writeQueue;
    return jsonResponse(response, 200, { signups: database.signups.map(publicSignup) });
  }
  const signupKeyReissueMatch = url.pathname.match(/^\/api\/admin\/signups\/([^/]+)\/reissue-license$/);
  if (request.method === "POST" && signupKeyReissueMatch) {
    const id = decodeURIComponent(signupKeyReissueMatch[1]);
    const replacementKey = "GT101-" + randomBytes(24).toString("base64url").toUpperCase();
    const result = await mutate(function (store) {
      const signup = store.signups.find(function (item) { return item.id === id; });
      if (!signup) throw Object.assign(new Error("Customer request not found."), { status: 404 });
      if (signup.paymentStatus !== "confirmed") {
        throw Object.assign(new Error("Confirm the customer's payment before reissuing a license key."), { status: 409 });
      }
      if (!signup.licenseId) {
        throw Object.assign(new Error("Prepare the customer's license before reissuing its key."), { status: 409 });
      }
      const license = store.licenses.find(function (item) { return item.id === signup.licenseId; });
      if (!license || license.signupId !== signup.id) {
        throw Object.assign(new Error("The license linked to this customer request could not be verified."), { status: 409 });
      }
      if (license.activatedInstanceId || license.activatedAt) {
        throw Object.assign(new Error("This shop is already activated. Use the existing license controls instead."), { status: 409 });
      }
      if (license.status !== "active" || Date.parse(license.expiresAt) <= Date.now()) {
        throw Object.assign(new Error("Resolve the license status and paid-through date before reissuing its key."), { status: 409 });
      }
      license.keyHash = hashKey(replacementKey);
      license.keyHint = replacementKey.slice(-6);
      license.keyReissuedAt = new Date().toISOString();
      license.keyReissuedBy = principal.name;
      return { signup: signup, license: license };
    });
    return jsonResponse(response, 201, {
      license: publicLicense(result.license),
      licenseKey: replacementKey,
      contactPhone: result.signup.phone
    });
  }
  const signupPasswordResetMatch = url.pathname.match(/^\/api\/admin\/signups\/([^/]+)\/password-reset$/);
  if (request.method === "POST" && signupPasswordResetMatch) {
    const id = decodeURIComponent(signupPasswordResetMatch[1]);
    const code = randomBytes(24).toString("hex").toUpperCase();
    const reset = {
      id: randomUUID(),
      codeHash: hashKey(code),
      signupId: id,
      email: "",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      createdBy: principal.name,
      usedAt: null
    };
    const signup = await mutate(function (store) {
      const current = store.signups.find(function (item) { return item.id === id; });
      if (!current) throw Object.assign(new Error("Customer request not found."), { status: 404 });
      if (current.paymentStatus !== "confirmed") {
        throw Object.assign(new Error("Confirm the customer's payment before creating a sign-up password reset code."), { status: 409 });
      }
      const license = current.licenseId
        ? store.licenses.find(function (item) { return item.id === current.licenseId; })
        : null;
      if (license && license.activatedInstanceId) {
        throw Object.assign(new Error("This shop is already activated. Create a password reset from its active license instead."), { status: 409 });
      }
      reset.email = current.email;
      store.passwordResets.forEach(function (item) {
        if (item.signupId === current.id && !item.usedAt) item.usedAt = reset.createdAt;
      });
      store.passwordResets.unshift(reset);
      return current;
    });
    return jsonResponse(response, 201, {
      reset: { id: reset.id, expiresAt: reset.expiresAt },
      resetCode: code,
      contactPhone: signup.phone
    });
  }
  if (request.method === "GET" && url.pathname === "/api/admin/support-requests") {
    await writeQueue;
    return jsonResponse(response, 200, { supportRequests: database.supportRequests });
  }
  if (request.method === "GET" && url.pathname === "/api/admin/licenses") {
    await writeQueue;
    return jsonResponse(response, 200, { licenses: database.licenses.map(publicLicense) });
  }
  const supportMatch = url.pathname.match(/^\/api\/admin\/support-requests\/([^/]+)\/bind$/);
  if (request.method === "POST" && supportMatch) {
    const requestId = decodeURIComponent(supportMatch[1]);
    const body = await readBody(request);
    const licenseId = requireText(body.licenseId, "License", 80);
    const result = await mutate(function (store) {
      const supportRequest = store.supportRequests.find(function (item) { return item.id === requestId; });
      if (!supportRequest) throw Object.assign(new Error("Activation support request not found."), { status: 404 });
      if (supportRequest.status !== "pending") throw Object.assign(new Error("This support request has already been processed."), { status: 409 });
      const license = store.licenses.find(function (item) { return item.id === licenseId; });
      if (!license) throw Object.assign(new Error("License not found."), { status: 404 });
      if (supportRequest.licenseId && supportRequest.licenseId !== license.id) {
        throw Object.assign(new Error("This support code belongs to a different license."), { status: 409 });
      }
      if (!license.contactEmail || license.contactEmail.toLowerCase() !== supportRequest.email) {
        throw Object.assign(new Error("The support request email does not match the selected company license."), { status: 403 });
      }
      if (license.companyName.trim().toLowerCase() !== supportRequest.companyName.trim().toLowerCase()) {
        throw Object.assign(new Error("The support request shop name does not match the selected company license."), { status: 403 });
      }
      if (license.status !== "active" || Date.parse(license.expiresAt) <= Date.now()) {
        throw Object.assign(new Error("This license is suspended or expired; resolve its payment status before binding it."), { status: 409 });
      }
      const now = new Date().toISOString();
      license.activatedInstanceId = supportRequest.instanceId;
      license.activatedAt = now;
      license.lastCheckAt = now;
      supportRequest.licenseId = license.id;
      supportRequest.status = "bound";
      supportRequest.boundAt = now;
      supportRequest.boundBy = principal.name;
      return { license: license, supportRequest: supportRequest };
    });
    return jsonResponse(response, 200, {
      license: publicLicense(result.license),
      supportRequest: result.supportRequest
    });
  }
  const signupPaymentMatch = url.pathname.match(/^\/api\/admin\/signups\/([^/]+)\/confirm-payment$/);
  if (request.method === "POST" && signupPaymentMatch) {
    const id = decodeURIComponent(signupPaymentMatch[1]);
    const body = await readBody(request);
    const paidThrough = normalizeExpiry(body.paidThrough);
    if (Date.parse(paidThrough) <= Date.now()) {
      throw Object.assign(new Error("The paid-through date must be in the future."), { status: 400 });
    }
    const signup = await mutate(function (store) {
      const current = store.signups.find(function (item) { return item.id === id; });
      if (!current) throw Object.assign(new Error("Customer request not found."), { status: 404 });
      if (current.paymentStatus === "confirmed") throw Object.assign(new Error("Payment is already marked confirmed."), { status: 409 });
      current.paymentStatus = "confirmed";
      current.paymentConfirmedAt = new Date().toISOString();
      current.paymentConfirmedBy = principal.name;
      current.paidThrough = paidThrough;
      return current;
    });
    return jsonResponse(response, 200, { signup: publicSignup(signup) });
  }
  const passwordResetMatch = url.pathname.match(/^\/api\/admin\/licenses\/([^/]+)\/password-reset$/);
  if (request.method === "POST" && passwordResetMatch) {
    const id = decodeURIComponent(passwordResetMatch[1]);
    const license = database.licenses.find(function (item) { return item.id === id; });
    if (!license) throw Object.assign(new Error("License not found."), { status: 404 });
    if (license.status !== "active" || Date.parse(license.expiresAt) <= Date.now() ||
        !license.activatedInstanceId || !license.contactEmail) {
      throw Object.assign(new Error("Password reset requires an active, unexpired license that has been activated."), { status: 409 });
    }
    const code = randomBytes(24).toString("hex").toUpperCase();
    const reset = {
      id: randomUUID(),
      codeHash: hashKey(code),
      licenseId: license.id,
      instanceId: license.activatedInstanceId,
      email: license.contactEmail,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      createdBy: principal.name,
      usedAt: null
    };
    await mutate(function (store) {
      store.passwordResets.forEach(function (item) {
        if (item.licenseId === license.id && !item.usedAt) item.usedAt = new Date().toISOString();
      });
      store.passwordResets.unshift(reset);
    });
    return jsonResponse(response, 201, { reset: { id: reset.id, expiresAt: reset.expiresAt }, resetCode: code, contactPhone: license.contactPhone });
  }
  const deleteLicenseMatch = url.pathname.match(/^\/api\/admin\/licenses\/([^/]+)$/);
  if (request.method === "DELETE" && deleteLicenseMatch) {
    if (principal.role !== "owner") return jsonResponse(response, 403, { error: "Only the main owner can delete a company license." });
    const id = decodeURIComponent(deleteLicenseMatch[1]);
    await mutate(function (store) {
      if (!store.licenses.some(function (item) { return item.id === id; })) {
        throw Object.assign(new Error("License not found."), { status: 404 });
      }
      store.licenses = store.licenses.filter(function (item) { return item.id !== id; });
      store.supportRequests = store.supportRequests.filter(function (item) { return item.licenseId !== id; });
      store.passwordResets = store.passwordResets.filter(function (item) { return item.licenseId !== id; });
      store.signups = store.signups.filter(function (item) { return item.licenseId !== id; });
    });
    return jsonResponse(response, 200, { ok: true });
  }
  if (request.method === "POST" && url.pathname === "/api/admin/licenses") {
    const body = await readBody(request);
    const signupId = typeof body.signupId === "string" && body.signupId.trim() ? body.signupId.trim() : null;
    if (!signupId && principal.role !== "owner") {
      return jsonResponse(response, 403, { error: "Staff can issue licenses only for customer requests with confirmed payments." });
    }
    const companyName = signupId ? null : requireText(body.companyName, "Company name", 100);
    const expiresAt = normalizeExpiry(body.expiresAt);
    if (Date.parse(expiresAt) <= Date.now()) {
      throw Object.assign(new Error("The paid-through date must be in the future."), { status: 400 });
    }
    const plainKey = "GT101-" + randomBytes(24).toString("base64url").toUpperCase();
    const license = await mutate(function (store) {
      const signup = signupId ? store.signups.find(function (item) { return item.id === signupId; }) : null;
      if (signupId && !signup) throw Object.assign(new Error("Customer sign-up request not found."), { status: 404 });
      if (signup && signup.licenseId) throw Object.assign(new Error("A license has already been issued for this customer request."), { status: 409 });
      if (signup && signup.paymentStatus !== "confirmed") {
        throw Object.assign(new Error("Confirm the customer's payment before issuing a license."), { status: 409 });
      }
      const created = {
        id: randomUUID(),
        keyHash: hashKey(plainKey),
        keyHint: plainKey.slice(-6),
        companyName: signup ? signup.companyName : companyName,
        contactName: signup ? signup.ownerName : null,
        contactEmail: signup ? signup.email : null,
        contactPhone: signup ? signup.phone : null,
        signupId: signup ? signup.id : null,
        currency: signup
          ? (CURRENCIES.has(signup.currency) ? signup.currency : "GHS")
          : (body.currency === undefined ? "GHS" : requireCurrency(body.currency)),
        status: "active",
        expiresAt: expiresAt,
        createdAt: new Date().toISOString(),
        activatedAt: null,
        activatedInstanceId: null,
        lastCheckAt: null
      };
      store.licenses.unshift(created);
      if (signup) {
        signup.status = "license_issued";
        signup.licenseId = created.id;
      }
      return created;
    });
    return jsonResponse(response, 201, { license: publicLicense(license), licenseKey: plainKey });
  }
  const match = url.pathname.match(/^\/api\/admin\/licenses\/([^/]+)(\/reset-activation)?$/);
  if (request.method === "POST" && match && match[2] === "/reset-activation") {
    const id = decodeURIComponent(match[1]);
    const license = await mutate(function (store) {
      const current = store.licenses.find(function (item) { return item.id === id; });
      if (!current) throw Object.assign(new Error("License not found."), { status: 404 });
      current.activatedInstanceId = null;
      current.activatedAt = null;
      current.lastCheckAt = null;
      return current;
    });
    return jsonResponse(response, 200, { license: publicLicense(license) });
  }
  if (request.method === "PATCH" && match && !match[2]) {
    const id = decodeURIComponent(match[1]);
    const body = await readBody(request);
    const license = await mutate(function (store) {
      const current = store.licenses.find(function (item) { return item.id === id; });
      if (!current) throw Object.assign(new Error("License not found."), { status: 404 });
      const updates = {};
      if (Object.prototype.hasOwnProperty.call(body, "status")) {
        if (!VALID_STATUSES.has(body.status)) throw Object.assign(new Error("Status must be active or suspended."), { status: 400 });
        updates.status = body.status;
      }
      if (Object.prototype.hasOwnProperty.call(body, "expiresAt")) updates.expiresAt = normalizeExpiry(body.expiresAt);
      if (Object.prototype.hasOwnProperty.call(body, "companyName")) updates.companyName = requireText(body.companyName, "Company name", 100);
      Object.assign(current, updates);
      return current;
    });
    return jsonResponse(response, 200, { license: publicLicense(license) });
  }
  return jsonResponse(response, 404, { error: "Admin route not found." });
}

async function serveAdmin(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    jsonResponse(response, 405, { error: "Method not allowed." });
    return;
  }
  const contents = await fs.readFile(path.join(__dirname, "license-admin.html"));
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": contents.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  response.end(request.method === "HEAD" ? undefined : contents);
}

async function serveCustomerSignup(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    jsonResponse(response, 405, { error: "Method not allowed." });
    return;
  }
  const contents = await fs.readFile(path.join(__dirname, "customer-signup.html"));
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": contents.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  response.end(request.method === "HEAD" ? undefined : contents);
}

async function start() {
  if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 16) {
    throw new Error("Set LICENSE_SUPERADMIN_TOKEN to a private secret of at least 16 characters before starting the licensing service.");
  }
  shopAppUrl = validateShopAppUrl(SHOP_APP_URL);
  database = await loadDatabase();
  await loadKeys();
  const server = http.createServer(async function (request, response) {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/api/admin/")) await handleAdmin(request, response, url);
      else if (url.pathname.startsWith("/api/signup")) await handleSignup(request, response, url);
      else if (url.pathname.startsWith("/api/license/")) await handlePublicLicense(request, response, url);
      else if (url.pathname === "/signup") await serveCustomerSignup(request, response);
      else if (url.pathname === "/" || url.pathname === "/admin") await serveAdmin(request, response);
      else if (url.pathname === "/assets/gtech101-logo.png" && (request.method === "GET" || request.method === "HEAD")) {
        const image = await fs.readFile(path.join(__dirname, "assets", "gtech101-logo.png"));
        response.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": image.length,
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff"
        });
        response.end(request.method === "HEAD" ? undefined : image);
      }
      else jsonResponse(response, 404, { error: "Page not found." });
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      const status = error.status || 500;
      if (status >= 500) console.error(error);
      jsonResponse(response, status, { error: status >= 500 ? "The licensing service encountered an unexpected error." : error.message });
    }
  });
  server.listen(PORT, HOST, function () {
    console.log("GTech101 licensing service is running at http://" + HOST + ":" + PORT + "/admin");
  });
  server.on("error", function (error) {
    console.error("Could not start the licensing service:", error.message);
    process.exitCode = 1;
  });
}

start().catch(function (error) {
  console.error("Could not initialize the licensing service:", error.message);
  process.exitCode = 1;
});
