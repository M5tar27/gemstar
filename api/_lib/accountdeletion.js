// Account deletion, server side (Apple App Review 5.1.1(v)).
//
//   requestDeletion(email)  soft step: record the request, end access now,
//                           unsubscribe from email, forget devices. Data is kept
//                           for GRACE_DAYS so a mistaken/malicious request can be
//                           undone by support.
//   isPending(email)        true while a request is waiting to be purged.
//   purgeDue()              run daily by cron: permanently erases the data of every
//                           request whose grace period is over.
//
// What a purge erases: saved projects + their audio files, Collab tracks the person
// owns (layers, members, invites, reports + audio files), layers they contributed
// to other people's tracks, devices, store entitlements (App Store / Google Play
// rows), and the contact row. What it keeps: Stripe payment records (held by
// Stripe, and needed for tax/accounting) and the clawback ledger.

const C = require("./common");

const GRACE_DAYS = 30;

function norm(email) { return String(email || "").trim().toLowerCase(); }
function eq(v) { return encodeURIComponent(norm(v)); }
function inList(ids) { return "(" + ids.map(function (i) { return encodeURIComponent(i); }).join(",") + ")"; }
const NOBODY = { Prefer: "return=minimal" };

async function isPending(emailRaw) {
  try {
    const cfg = C.sbConfig();
    const email = norm(emailRaw);
    if (!cfg || !email) return false;
    const rows = await C.sbRest(cfg, "gemstar_deletion_requests?email=eq." + eq(email) + "&status=eq.pending&select=email&limit=1");
    return !!(rows && rows.length);
  } catch (e) {
    // Fail open for reads: a database hiccup must not lock everyone out.
    console.error("deletion isPending failed:", e && e.message);
    return false;
  }
}

// Does this email have a Stripe subscription that is still going to bill?
// (Active/trialing/past-due and NOT already set to cancel at period end.)
async function hasBillingStripeSub(email) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) return false;
  const custResp = await fetch("https://api.stripe.com/v1/customers?email=" + encodeURIComponent(email) + "&limit=10",
    { headers: { Authorization: "Bearer " + secretKey } });
  const cust = await custResp.json();
  const customers = (cust && cust.data) || [];
  for (let i = 0; i < customers.length; i++) {
    const subResp = await fetch("https://api.stripe.com/v1/subscriptions?customer=" + customers[i].id + "&status=all&limit=20",
      { headers: { Authorization: "Bearer " + secretKey } });
    const subs = await subResp.json();
    const live = ((subs && subs.data) || []).some(function (s) {
      return /^(active|trialing|past_due|unpaid)$/.test(s.status) && !s.cancel_at_period_end;
    });
    if (live) return true;
  }
  return false;
}

// Returns { ok:true, purgeAfter, storeSub } or { ok:false, needsCancel:true } / { ok:false, error }.
async function requestDeletion(emailRaw) {
  const email = norm(emailRaw);
  if (!email || email.indexOf("@") < 0) return { ok: false, error: "bad-request" };
  const cfg = C.sbConfig();
  if (!cfg) return { ok: false, error: "not-configured" };

  // A website subscription keeps billing after the account is gone, so make the
  // person cancel it first (one tap in the billing portal) instead of silently
  // cancelling for them.
  let stripeBilling = false;
  try { stripeBilling = await hasBillingStripeSub(email); } catch (e) { return { ok: false, error: "billing-check-failed" }; }
  if (stripeBilling) return { ok: false, needsCancel: true };

  const purgeAfter = new Date(Date.now() + GRACE_DAYS * 86400000).toISOString();
  await C.sbRest(cfg, "gemstar_deletion_requests?on_conflict=email", {
    method: "POST",
    headers: Object.assign({}, cfg.headers, { Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify({ email: email, requested_at: new Date().toISOString(), purge_after: purgeAfter, status: "pending", purged_at: null }),
  });

  // End access / stop email right away (best effort, each step independent).
  await Promise.all([
    C.sbRest(cfg, "gemstar_devices?email=eq." + eq(email), { method: "DELETE", headers: Object.assign({}, cfg.headers, NOBODY) }).catch(function () {}),
    C.sbRest(cfg, "gemstar_contacts?email=eq." + eq(email), {
      method: "PATCH", headers: Object.assign({}, cfg.headers, NOBODY),
      body: JSON.stringify({ marketing_ok: false, unsubscribed: true, updated_at: new Date().toISOString() }),
    }).catch(function () {}),
  ]);

  const store = await C.getStoreEntitlement(email);
  C.sendEmail(email, "Your Gemstar account is scheduled for deletion",
    '<div style="font-family:sans-serif;max-width:480px;margin:auto;padding:20px;">' +
    '<h2 style="margin:0 0 12px;">Your Gemstar account will be deleted</h2>' +
    "<p>We received your request to delete your Gemstar account. Your access has ended, and your account, saved projects, " +
    "Collab tracks and audio will be permanently erased on <b>" + purgeAfter.slice(0, 10) + "</b>.</p>" +
    "<p>Didn't ask for this, or changed your mind? Reply to this email or write Gemstaraudio@gmail.com before that date.</p>" +
    (store ? "<p><b>Important:</b> your plan is billed through the " + (store.source === "apple" ? "App Store" : "Google Play") +
      ". Deleting your account does not cancel it. Cancel it in your phone's subscription settings so you aren't charged again.</p>" : "") +
    "</div>");
  return { ok: true, purgeAfter: purgeAfter, storeSub: store ? store.source : null };
}

async function purgeOne(cfg, email) {
  const del = { method: "DELETE", headers: Object.assign({}, cfg.headers, NOBODY) };
  const q = eq(email);

  // 1) Saved projects + audio.
  const projects = await C.sbRest(cfg, "gemstar_user_projects?owner_email=eq." + q + "&select=id,lead,extras,beat") || [];
  const pPaths = [];
  projects.forEach(function (row) {
    if (row.lead && row.lead.path) pPaths.push(row.lead.path);
    (Array.isArray(row.extras) ? row.extras : []).forEach(function (e) { if (e && e.path) pPaths.push(e.path); });
    if (row.beat && row.beat.path) pPaths.push(row.beat.path);
  });
  await Promise.all(pPaths.map(function (p) { return C.deleteObject(cfg, p, C.PROJECTS_BUCKET); }));
  await C.sbRest(cfg, "gemstar_user_projects?owner_email=eq." + q, del);

  // 2) Collab tracks they own (everything hanging off them), then layers they added elsewhere.
  const tracks = await C.sbRest(cfg, "gemstar_tracks?owner_email=eq." + q + "&select=id,base_audio_path") || [];
  const trackIds = tracks.map(function (t) { return t.id; }).filter(function (id) { return C.UUID_RE.test(id); });
  const ownedLayers = trackIds.length ? (await C.sbRest(cfg, "gemstar_track_layers?track_id=in." + inList(trackIds) + "&select=id,audio_path") || []) : [];
  const theirLayers = await C.sbRest(cfg, "gemstar_track_layers?author_key=eq." + q + "&select=id,audio_path") || [];
  const allLayers = ownedLayers.concat(theirLayers);
  const layerIds = Array.from(new Set(allLayers.map(function (l) { return l.id; })));
  const tPaths = [];
  tracks.forEach(function (t) { if (t.base_audio_path) tPaths.push(t.base_audio_path); });
  allLayers.forEach(function (l) { if (l.audio_path) tPaths.push(l.audio_path); });
  await Promise.all(tPaths.map(function (p) { return C.deleteObject(cfg, p, C.BUCKET); }));
  if (layerIds.length) {
    await C.sbRest(cfg, "gemstar_layer_reports?layer_id=in." + inList(layerIds), del);
    await C.sbRest(cfg, "gemstar_track_layers?id=in." + inList(layerIds), del);
  }
  if (trackIds.length) {
    await C.sbRest(cfg, "gemstar_track_members?track_id=in." + inList(trackIds), del);
    await C.sbRest(cfg, "gemstar_track_invites?track_id=in." + inList(trackIds), del);
    await C.sbRest(cfg, "gemstar_tracks?id=in." + inList(trackIds), del);
  }
  await C.sbRest(cfg, "gemstar_track_members?member_key=eq." + q, del);
  await C.sbRest(cfg, "gemstar_track_invites?created_by=eq." + q, del);

  // 3) Account records.
  await C.sbRest(cfg, "gemstar_devices?email=eq." + q, del);
  await C.sbRest(cfg, "gemstar_entitlements?email=eq." + q, del);
  await C.sbRest(cfg, "gemstar_contacts?email=eq." + q, del);
}

// Erases every request whose grace period is over. Each person is handled on
// their own: one failure never blocks (or half-marks) the others.
async function purgeDue() {
  const cfg = C.sbConfig();
  if (!cfg) return { ok: false, error: "not-configured" };
  const due = await C.sbRest(cfg, "gemstar_deletion_requests?status=eq.pending&purge_after=lt." +
    encodeURIComponent(new Date().toISOString()) + "&select=email&limit=25") || [];
  let purged = 0, failed = 0;
  for (let i = 0; i < due.length; i++) {
    try {
      await purgeOne(cfg, due[i].email);
      await C.sbRest(cfg, "gemstar_deletion_requests?email=eq." + eq(due[i].email), {
        method: "PATCH", headers: Object.assign({}, cfg.headers, NOBODY),
        body: JSON.stringify({ status: "purged", purged_at: new Date().toISOString() }),
      });
      purged++;
    } catch (e) {
      failed++;
      console.error("purge failed for one account:", e && e.message);
    }
  }
  return { ok: true, due: due.length, purged: purged, failed: failed };
}

module.exports = { requestDeletion, isPending, purgeDue, GRACE_DAYS };
