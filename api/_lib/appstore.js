// Apple App Store (StoreKit 2) subscriptions, server side. The iPhone app buys
// a subscription with StoreKit and sends us the signed transaction (a JWS).
// Here we prove Apple signed it (certificate chain pinned to Apple Root CA G3),
// check it is for our app, our plans, this email and still in date, then write
// the plan into gemstar_entitlements (source 'apple') so the SAME email unlocks
// the SAME plan on the website and in the app. Stripe is never involved.
//
// Needs no secrets to verify a purchase: Apple's signature is the proof.
// Optional env (lets renewals/cancellations be re-checked without the app open):
//   APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID, APPLE_IAP_PRIVATE_KEY (the .p8 text)
// Optional: APPLE_BUNDLE_ID (defaults to com.gemstaraudio.app)

const crypto = require("crypto");
const C = require("./common");

const BUNDLE_ID = process.env.APPLE_BUNDLE_ID || "com.gemstaraudio.app";
// App Store Connect subscription product IDs -> Gemstar plan tier (same IDs as Google Play).
const PRODUCT_TIER = {
  gemstar_starter: "starter",
  gemstar_mix: "mix",
  gemstar_unlimited: "unlimited",
};
const TIER_RANK = { starter: 1, mix: 2, unlimited: 3 };

// Apple Root CA - G3 (https://www.apple.com/certificateauthority/), valid to 2039.
const APPLE_ROOT_G3_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS",
  "QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u",
  "IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN",
  "MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS",
  "b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y",
  "aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49",
  "AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf",
  "TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517",
  "IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr",
  "MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA",
  "MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4",
  "at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM",
  "6BgD56KyKA==",
  "-----END CERTIFICATE-----",
].join("\n");

// DER encodings of Apple's marker OIDs: the leaf must carry
// 1.2.840.113635.100.6.11.1, the intermediate 1.2.840.113635.100.6.2.1.
const OID_LEAF = Buffer.from("2a864886f76364060b01", "hex");
const OID_INTERMEDIATE = Buffer.from("2a864886f763640602" + "01", "hex");

function b64urlDecode(s) {
  return Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// The value the app sets as the purchase's appAccountToken (a UUID built from
// the same email hash the Android app uses), so a purchase can only be
// attached to the email it was bought for.
function accountHash(email) {
  return crypto.createHash("sha256").update("gemstar:" + String(email).trim().toLowerCase()).digest("hex");
}
function accountUuid(email) {
  const h = accountHash(email).slice(0, 32);
  return (h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20, 32)).toLowerCase();
}

// Verifies an Apple-signed JWS and returns its decoded payload, or throws.
// `opts.rootPem` is for tests only; production always pins Apple Root CA G3.
function verifyJws(jws, opts) {
  opts = opts || {};
  const parts = String(jws || "").split(".");
  if (parts.length !== 3) throw new Error("bad-jws");
  const header = JSON.parse(b64urlDecode(parts[0]).toString("utf8"));
  if (header.alg !== "ES256" || !Array.isArray(header.x5c) || header.x5c.length < 3) throw new Error("bad-header");
  const ders = header.x5c.slice(0, 3).map(function (c) { return Buffer.from(c, "base64"); });
  const leaf = new crypto.X509Certificate(ders[0]);
  const inter = new crypto.X509Certificate(ders[1]);
  const chainRoot = new crypto.X509Certificate(ders[2]);
  const root = new crypto.X509Certificate(opts.rootPem || APPLE_ROOT_G3_PEM);

  // The chain's root must BE Apple's root (byte-for-byte), and each link must be signed by the next.
  if (chainRoot.fingerprint256 !== root.fingerprint256) throw new Error("untrusted-root");
  if (!root.verify(root.publicKey)) throw new Error("bad-root");
  if (!inter.verify(root.publicKey) || !inter.checkIssued(root)) throw new Error("bad-intermediate");
  if (!leaf.verify(inter.publicKey) || !leaf.checkIssued(inter)) throw new Error("bad-leaf");
  if (ders[0].indexOf(OID_LEAF) < 0 || ders[1].indexOf(OID_INTERMEDIATE) < 0) throw new Error("not-apple-receipt-chain");

  const payload = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
  // Certificates must have been valid when Apple signed this.
  const signedAt = payload.signedDate || payload.purchaseDate || Date.now();
  [leaf, inter, root].forEach(function (c) {
    if (new Date(c.validFrom).getTime() > signedAt + 86400000 || new Date(c.validTo).getTime() < signedAt) throw new Error("cert-expired");
  });

  const ok = crypto.verify(
    "sha256",
    Buffer.from(parts[0] + "." + parts[1]),
    { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
    b64urlDecode(parts[2])
  );
  if (!ok) throw new Error("bad-signature");
  return payload;
}

// Turns a verified transaction payload into what we need.
// Returns { active, tier, productId, expiresAt (ISO), accountId, originalId, environment }.
function describe(tx) {
  const tier = PRODUCT_TIER[tx.productId] || null;
  const exp = typeof tx.expiresDate === "number" ? tx.expiresDate : null;
  const bundleOk = tx.bundleId === BUNDLE_ID;
  const revoked = !!tx.revocationDate;
  return {
    active: !!(tier && bundleOk && !revoked && exp && exp > Date.now()),
    tier: tier,
    productId: tx.productId || null,
    expiresAt: exp ? new Date(exp).toISOString() : null,
    accountId: tx.appAccountToken ? String(tx.appAccountToken).toLowerCase() : null,
    originalId: tx.originalTransactionId ? String(tx.originalTransactionId) : null,
    environment: tx.environment || null,
  };
}

async function saveEntitlement(cfg, email, tier, originalId, expiresAt) {
  await C.sbRest(cfg, "gemstar_entitlements?on_conflict=email,source", {
    method: "POST",
    headers: Object.assign({}, cfg.headers, { Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify({
      email: email, source: "apple", tier: tier, external_id: originalId,
      expires_at: expiresAt, updated_at: new Date().toISOString(),
    }),
  });
}

// Called by the app right after a purchase (and on launch to re-sync / restore).
// Returns { ok:true, tier, expiresAt } or { ok:false, reason }.
async function verifyAndStore(emailRaw, signedTransaction, opts) {
  const email = String(emailRaw || "").trim().toLowerCase();
  if (!email || email.indexOf("@") < 0 || !signedTransaction) return { ok: false, reason: "bad-request" };
  const cfg = C.sbConfig();
  if (!cfg) return { ok: false, reason: "not-configured" };
  let a;
  try {
    a = describe(verifyJws(signedTransaction, opts));
  } catch (e) {
    return { ok: false, reason: "bad-signature" };
  }
  if (!a.active) return { ok: false, reason: "not-active" };
  // The purchase must have been made for this email.
  if (a.accountId !== accountUuid(email)) return { ok: false, reason: "email-mismatch" };
  // One Apple subscription belongs to one email.
  const taken = await C.sbRest(cfg, "gemstar_entitlements?external_id=eq." + encodeURIComponent(a.originalId) + "&select=email");
  if (taken && taken.length && taken.some(function (r) { return r.email !== email; })) return { ok: false, reason: "token-in-use" };
  await saveEntitlement(cfg, email, a.tier, a.originalId, a.expiresAt);
  C.upsertContact(email, a.tier, "app-store", false);
  return { ok: true, tier: a.tier, expiresAt: a.expiresAt };
}

// ---- Optional: ask Apple directly (App Store Server API) --------------------

function apiConfigured() {
  return !!(process.env.APPLE_IAP_KEY_ID && process.env.APPLE_IAP_ISSUER_ID && process.env.APPLE_IAP_PRIVATE_KEY);
}

function apiJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "ES256", kid: process.env.APPLE_IAP_KEY_ID, typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: process.env.APPLE_IAP_ISSUER_ID, iat: now, exp: now + 1800,
    aud: "appstoreconnect-v1", bid: BUNDLE_ID,
  }));
  const key = String(process.env.APPLE_IAP_PRIVATE_KEY).replace(/\\n/g, "\n");
  const sig = crypto.sign("sha256", Buffer.from(header + "." + claim), { key: key, dsaEncoding: "ieee-p1363" });
  return header + "." + claim + "." + b64url(sig);
}

async function apiLatest(originalId) {
  const hosts = ["https://api.storekit.itunes.apple.com", "https://api.storekit-sandbox.itunes.apple.com"];
  for (let i = 0; i < hosts.length; i++) {
    const resp = await fetch(hosts[i] + "/inApps/v1/subscriptions/" + encodeURIComponent(originalId), {
      headers: { Authorization: "Bearer " + apiJwt() },
    });
    if (resp.status === 404 || resp.status === 401) continue;
    if (!resp.ok) throw new Error("apple api " + resp.status);
    const data = await resp.json();
    let best = null;
    ((data.data || [])).forEach(function (g) {
      (g.lastTransactions || []).forEach(function (t) {
        try {
          const a = describe(verifyJws(t.signedTransactionInfo));
          if (a.tier && (!best || (a.expiresAt || "") > (best.expiresAt || ""))) best = a;
        } catch (e) { /* ignore unverifiable entries */ }
      });
    });
    if (best) return best;
  }
  return null;
}

// If this email has an Apple row that has lapsed (or is about to), ask Apple
// again so renewals extend access and cancellations end it. Needs the optional
// App Store Server API env vars; without them it does nothing (the app re-syncs
// itself each time it opens). Never throws. Returns true when a row was refreshed.
async function refreshForEmail(emailRaw) {
  try {
    if (!apiConfigured()) return false;
    const cfg = C.sbConfig();
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!cfg || !email) return false;
    const rows = await C.sbRest(cfg, "gemstar_entitlements?email=eq." + encodeURIComponent(email) + "&source=eq.apple&select=external_id,expires_at");
    if (!rows || !rows.length || !rows[0].external_id) return false;
    if (new Date(rows[0].expires_at).getTime() > Date.now() + 24 * 3600 * 1000) return false;
    const a = await apiLatest(rows[0].external_id);
    if (!a || !a.expiresAt) return false;
    await saveEntitlement(cfg, email, a.tier, rows[0].external_id, a.expiresAt);
    return true;
  } catch (e) {
    console.error("apple refresh failed:", e && e.message);
    return false;
  }
}

module.exports = { verifyAndStore, refreshForEmail, accountHash, accountUuid, verifyJws, describe, PRODUCT_TIER };
