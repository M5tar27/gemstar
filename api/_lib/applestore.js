// Apple in-app purchases, server side. The iPhone app sends the signed StoreKit 2
// transaction ("apple:<jws>"). Nothing in it is trusted except the transaction id:
// we ask Apple's App Store Server API what that subscription really is, then write
// the plan into gemstar_entitlements (source 'apple'), like Google Play.
//
// Env vars: APPLE_IAP_ISSUER_ID, APPLE_IAP_KEY_ID, APPLE_IAP_PRIVATE_KEY (.p8 text)
// Optional: APPLE_BUNDLE_ID (defaults to com.gemstaraudio.app)

const crypto = require("crypto");
const C = require("./common");

const BUNDLE = process.env.APPLE_BUNDLE_ID || "com.gemstaraudio.app";
const PRODUCT_TIER = { gemstar_starter: "starter", gemstar_mix: "mix", gemstar_unlimited: "unlimited" };
const TIER_RANK = { starter: 1, mix: 2, unlimited: 3 };
const HOSTS = ["https://api.storekit.itunes.apple.com", "https://api.storekit-sandbox.itunes.apple.com"];

const b64url = (v) => Buffer.from(v).toString("base64url");
const decode = (jws) => JSON.parse(Buffer.from(String(jws).split(".")[1], "base64url").toString("utf8"));

function configured() {
  return !!(process.env.APPLE_IAP_ISSUER_ID && process.env.APPLE_IAP_KEY_ID && process.env.APPLE_IAP_PRIVATE_KEY);
}

function apiToken() {
  if (!configured()) throw new Error("Apple in-app purchase key not configured");
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ alg: "ES256", kid: process.env.APPLE_IAP_KEY_ID, typ: "JWT" })) + "." +
    b64url(JSON.stringify({ iss: process.env.APPLE_IAP_ISSUER_ID, iat: now, exp: now + 600, aud: "appstoreconnect-v1", bid: BUNDLE }));
  const key = process.env.APPLE_IAP_PRIVATE_KEY.replace(/\\n/g, "\n");
  const sig = crypto.sign("sha256", Buffer.from(body), { key: key, dsaEncoding: "ieee-p1363" });
  return body + "." + sig.toString("base64url");
}

// Same value the app derives for appAccountToken: first 32 hex chars of the email hash, as a UUID.
function accountUuid(email) {
  const h = crypto.createHash("sha256").update("gemstar:" + String(email).trim().toLowerCase()).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-");
}

// Production first, then sandbox (TestFlight and App Review buy in the sandbox).
async function lookup(transactionId) {
  const token = apiToken();
  let status = 0;
  for (const host of HOSTS) {
    const resp = await fetch(host + "/inApps/v1/subscriptions/" + encodeURIComponent(transactionId),
      { headers: { Authorization: "Bearer " + token } });
    status = resp.status;
    if (resp.status === 404 || resp.status === 401 && host === HOSTS[0]) continue;
    if (!resp.ok) break;
    const data = await resp.json();
    if (data.bundleId !== BUNDLE) break;
    let best = null;
    (data.data || []).forEach(function (group) {
      (group.lastTransactions || []).forEach(function (last) {
        const t = decode(last.signedTransactionInfo);
        const tier = PRODUCT_TIER[t.productId];
        if (!tier) return;
        let expires = t.expiresDate || 0;
        if (last.status === 4 && last.signedRenewalInfo) {
          expires = decode(last.signedRenewalInfo).gracePeriodExpiresDate || expires;
        }
        const item = {
          tier: tier,
          active: (last.status === 1 || last.status === 4) && expires > Date.now(),
          expiresAt: new Date(expires).toISOString(),
          accountId: t.appAccountToken ? String(t.appAccountToken).toLowerCase() : null,
          originalId: String(t.originalTransactionId),
        };
        if (!best || (item.active && !best.active) || (item.active === best.active && TIER_RANK[tier] > TIER_RANK[best.tier])) best = item;
      });
    });
    if (best) return best;
    break;
  }
  throw new Error("Apple lookup " + status);
}

async function save(cfg, email, a) {
  await C.sbRest(cfg, "gemstar_entitlements?on_conflict=email,source", {
    method: "POST",
    headers: Object.assign({}, cfg.headers, { Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify({
      email: email, source: "apple", tier: a.tier, external_id: a.originalId,
      expires_at: a.expiresAt, updated_at: new Date().toISOString(),
    }),
  });
}

async function verifyAndStore(emailRaw, purchaseToken) {
  const email = String(emailRaw || "").trim().toLowerCase();
  if (email.indexOf("@") < 0 || String(purchaseToken).indexOf("apple:") !== 0) return { ok: false, reason: "bad-request" };
  const cfg = C.sbConfig();
  if (!cfg) return { ok: false, reason: "not-configured" };
  let transactionId = "";
  try { transactionId = String(decode(purchaseToken.slice(6)).transactionId || ""); } catch (e) { /* below */ }
  if (!/^\d{1,30}$/.test(transactionId)) return { ok: false, reason: "bad-request" };
  const a = await lookup(transactionId);
  if (!a.active) return { ok: false, reason: "not-active" };
  // Every purchase our app makes carries the email hash, so a missing one is refused too.
  if (a.accountId !== accountUuid(email)) return { ok: false, reason: "email-mismatch" };
  await save(cfg, email, a);
  C.upsertContact(email, a.tier, "app-store", false);
  return { ok: true, tier: a.tier, expiresAt: a.expiresAt };
}

// Re-asks Apple when a stored plan has lapsed or is about to, so renewals and cancellations apply.
async function refreshForEmail(emailRaw) {
  try {
    if (!configured()) return false;
    const cfg = C.sbConfig();
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!cfg || !email) return false;
    const rows = await C.sbRest(cfg, "gemstar_entitlements?email=eq." + encodeURIComponent(email) + "&source=eq.apple&select=external_id,expires_at");
    if (!rows || !rows.length || !rows[0].external_id) return false;
    if (new Date(rows[0].expires_at).getTime() > Date.now() + 24 * 3600 * 1000) return false;
    await save(cfg, email, await lookup(rows[0].external_id));
    return true;
  } catch (e) {
    console.error("apple refresh failed:", e && e.message);
    return false;
  }
}

module.exports = { verifyAndStore, refreshForEmail, accountUuid };
