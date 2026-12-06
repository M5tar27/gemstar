// Vercel serverless function: /api/google-play
// Used only by the Gemstar Android app. After Google Play Billing completes a
// purchase, the app posts { email, purchaseToken } here; we confirm it with
// Google and record the plan in gemstar_entitlements (source 'google').
// The website never calls this.

const C = require("./_lib/common");
const G = require("./_lib/googleplay");

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }
  const b = C.parseBody(req);
  try {
    const out = await G.verifyAndStore(b.email, b.purchaseToken);
    res.status(out.ok ? 200 : 400).json(out);
  } catch (e) {
    console.error("google-play verify failed:", e && e.message);
    res.status(500).json({ ok: false, reason: "lookup-failed" });
  }
};
