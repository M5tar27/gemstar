// Deletes a signed-in user's Gemstar data (Apple requires this from inside the app).
// Stripe payment records are kept, and store subscriptions must be cancelled by the user.
const C = require("./common");

async function deleteAccount(cfg, email) {
  const e = encodeURIComponent(email);
  const del = (path) => C.sbRest(cfg, path, { method: "DELETE" });
  const files = [];

  const projects = await C.sbRest(cfg, `gemstar_user_projects?owner_email=eq.${e}&select=lead,extras,beat`);
  (projects || []).forEach(function (p) {
    [p.lead, p.beat].concat(p.extras || []).forEach(function (f) {
      if (f && f.path) files.push([f.path, C.PROJECTS_BUCKET]);
    });
  });

  const tracks = await C.sbRest(cfg, `gemstar_tracks?owner_email=eq.${e}&select=id,base_audio_path`);
  for (const t of tracks || []) {
    if (t.base_audio_path) files.push([t.base_audio_path]);
    const layers = await C.sbRest(cfg, `gemstar_track_layers?track_id=eq.${t.id}&select=audio_path`);
    (layers || []).forEach((l) => files.push([l.audio_path]));
  }
  const mine = await C.sbRest(cfg, `gemstar_track_layers?author_key=eq.${e}&select=audio_path`);
  (mine || []).forEach((l) => files.push([l.audio_path]));

  await Promise.all(files.map((f) => C.deleteObject(cfg, f[0], f[1])));

  await del(`gemstar_user_projects?owner_email=eq.${e}`);
  const shared = await C.sbRest(cfg, `gemstar_user_projects?shared_with=cs.${encodeURIComponent('{"' + email + '"}')}&select=id,shared_with`);
  for (const p of shared || []) {
    await C.sbRest(cfg, `gemstar_user_projects?id=eq.${p.id}`, {
      method: "PATCH", body: JSON.stringify({ shared_with: p.shared_with.filter((x) => x !== email) }),
    });
  }
  await del(`gemstar_tracks?owner_email=eq.${e}`); // members, invites and layers cascade
  await del(`gemstar_track_layers?author_key=eq.${e}`);
  await del(`gemstar_track_members?member_key=eq.${e}`);
  await del(`gemstar_devices?email=eq.${e}`);
  await del(`gemstar_entitlements?email=eq.${e}`);
  await del(`gemstar_contacts?email=eq.${e}`);
}

module.exports = { deleteAccount };
