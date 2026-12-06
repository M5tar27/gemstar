// Google Play Billing, server side. The Android app buys a subscription with
// Google Play Billing and sends us the purchase token; here we ask Google
// whether that purchase is real and active, then write the plan into
// gemstar_entitlements (source 'google') so the SAME email unlocks the SAME
// plan on the website and in the app. Stripe is never involved for these.
//
// Env vars: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (the service-account key JSON,
//           as one string), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Optional: GOOGLE_PLAY_PACKAGE (defaults to com.gemstaraudio.app)

const crypto = require("crypto");
const C = require("./common");

const PACKAGE = process.env.GOOGLE_PLAY_PACKAGE || "com.gemstaraudio.app";
// Play Console subscription IDs -> Gemstar plan tier.
const PRODUCT_TIER = {
  gemstar_starter: "starter",
  gemstar_mix: "mix",
  gemstar_unlimited: "unlimited",
};
const TIER_RANK = { starter: 1, mix: 2, unlimited: 3 };

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function serviceAccount() {
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    return j && j.client_email && j.private_key ? j : null;
  } catch (e) {
    return null;
  }
}

let cachedToken = null; // { token, exp }
async function accessToken() {
  const sa = serviceAccount();
  if (!sa) throw new Error("Google Play service account not configured");
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const sig = crypto.createSign("RSA-SHA256").update(header + "." + claim).sign(sa.private_key);
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") +
      "&assertion=" + encodeURIComponent(header + "." + claim + "." + b64url(sig)),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) throw new Error("Google auth failed");
  cachedToken = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return cachedToken.token;
}

async function gp(path, opts) {
  const token = await accessToken();
  const resp = await fetch("https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + PACKAGE + "/" + path,
    Object.assign({ headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } }, opts || {}));
  const text = await resp.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  return { ok: resp.ok, status: resp.status, data };
}

// The value the app sets as the purchase's obfuscated account id, so a
// purchase can only be attached to the email it was bought for.
function accountHash(email) {
  return crypto.createHash("sha256").update("gemstar:" + String(email).trim().toLowerCase()).digest("hex");
}

// Asks Google about a purchase token. Returns
// { active, tier, expiresAt (ISO), productId, accountId, pendingAck, orderId }.
async function lookup(purchaseToken) {
  const r = await gp("purchases/subscriptionsv2/tokens/" + encodeURIComponent(purchaseToken));
  if (!r.ok) {
    const err = new Error("Google lookup " + r.status);
    err.status = r.status;
    throw err;
  }
  const d = r.data || {};
  const items = d.lineItems || [];
  let best = null;
  items.forEach(function (li) {
    const tier = PRODUCT_TIER[li.productId];
    if (tier && (!best || TIER_RANK[tier] > TIER_RANK[best.tier])) best = { tier: tier, productId: li.productId, expiry: li.expiryTime };
  });
  const state = d.subscriptionState || "";
  // Active, in a payment grace period, or cancelled-but-paid-through all keep access until expiry.
  const goodState = /ACTIVE|IN_GRACE_PERIOD|CANCELED/.test(state) && !/EXPIRED|ON_HOLD|PAUSED/.test(state);
  const expiresAt = best && best.expiry ? new Date(best.expiry).toISOString() : null;
  return {
    active: !!(goodState && best && expiresAt && new Date(expiresAt).getTime() > Date.now()),
    tier: best ? best.tier : null,
    productId: best ? best.productId : null,
    expiresAt: expiresAt,
    accountId: d.externalAccountIdentifiers && d.externalAccountIdentifiers.obfuscatedExternalAccountId || null,
    pendingAck: d.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING",
    orderId: d.latestOrderId || null,
  };
}

async function acknowledge(productId, purchaseToken) {
  await gp("purchases/subscriptions/" + encodeURIComponent(productId) + "/tokens/" + encodeURIComponent(purchaseToken) + ":acknowledge",
    { method: "POST", body: "{}" });
}

async function saveEntitlement(cfg, email, tier, purchaseToken, expiresAt) {
  await C.sbRest(cfg, "gemstar_entitlements?on_conflict=email,source", {
    method: "POST",
    headers: Object.assign({}, cfg.headers, { Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify({
      email: email, source: "google", tier: tier, external_id: purchaseToken,
      expires_at: expiresAt, updated_at: new Date().toISOString(),
    }),
  });
}

// Called by the app right after a purchase (and on launch to re-sync).
// Returns { ok:true, tier, expiresAt } or { ok:false, reason }.
async function verifyAndStore(emailRaw, purchaseToken) {
  const email = String(emailRaw || "").trim().toLowerCase();
  if (!email || email.indexOf("@") < 0 || !purchaseToken) return { ok: false, reason: "bad-request" };
  const cfg = C.sbConfig();
  if (!cfg) return { ok: false, reason: "not-configured" };
  const g = await lookup(purchaseToken);
  if (!g.active) return { ok: false, reason: "not-active" };
  // The purchase must have been made for this email.
  if (g.accountId && g.accountId !== accountHash(email)) return { ok: false, reason: "email-mismatch" };
  // One purchase token belongs to one email.
  const taken = await C.sbRest(cfg, "gemstar_entitlements?external_id=eq." + encodeURIComponent(purchaseToken) + "&select=email");
  if (taken && taken.length && taken.some(function (r) { return r.email !== email; })) return { ok: false, reason: "token-in-use" };
  await saveEntitlement(cfg, email, g.tier, purchaseToken, g.expiresAt);
  if (g.pendingAck) { try { await acknowledge(g.productId, purchaseToken); } catch (e) { /* the app also acknowledges */ } }
  C.upsertContact(email, g.tier, "google-play", false);
  return { ok: true, tier: g.tier, expiresAt: g.expiresAt };
}

// If this email has a Google row that has lapsed (or is about to), ask Google
// again so renewals extend access and cancellations end it, without needing
// Pub/Sub notifications. Never throws. Returns true when a row was refreshed.
async function refreshForEmail(emailRaw) {
  try {
    if (!serviceAccount()) return false;
    const cfg = C.sbConfig();
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!cfg || !email) return false;
    const rows = await C.sbRest(cfg, "gemstar_entitlements?email=eq." + encodeURIComponent(email) + "&source=eq.google&select=external_id,expires_at");
    if (!rows || !rows.length || !rows[0].external_id) return false;
    const soon = Date.now() + 24 * 3600 * 1000;
    if (new Date(rows[0].expires_at).getTime() > soon) return false;
    const g = await lookup(rows[0].external_id);
    if (g.expiresAt) await saveEntitlement(cfg, email, g.tier || "starter", rows[0].external_id, g.expiresAt);
    return true;
  } catch (e) {
    console.error("google refresh failed:", e && e.message);
    return false;
  }
}

module.exports = { verifyAndStore, refreshForEmail, accountHash, PRODUCT_TIER };
