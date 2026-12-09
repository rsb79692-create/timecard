/**
 * POST /api/admin-audit — 社長（代表管理者）専用: 管理者の追加・変更・無効化と、操作履歴の閲覧
 *
 *   { idToken, action:"admins" }                        → { admins:[{id,name,active,createdAt,updatedAt}] }
 *   { idToken, action:"add", name }                     → { id, pin }  … PIN はこの応答でだけ見せる
 *   { idToken, action:"rename", id, name }              → { ok }
 *   { idToken, action:"reissue", id }                   → { pin }      … 以前のPINと開いている画面は使えなくなる
 *   { idToken, action:"setActive", id, active }         → { ok }
 *   { idToken, action:"history", from, to, aid?, fac?, staff?, op?, cursor? } → { items, cursor }
 *        変更の多い1件は cut:true を付けて途中まで載せる
 *   { idToken, action:"changes", key, off? }            → { changes, next } … その1件の変更を off 番目から。next が 0 なら終わり
 *
 * ★ 社長（ow）とシステム管理者（sa）だけ。ほかの管理者は 403。
 * ★ 操作履歴を変更・削除する操作は、ここにもほかの API にも作らない。
 */
"use strict";

const crypto = require("crypto");
const H = require("./_lib/http");
const G = require("./_lib/google");
const S = require("./_lib/secrets");
const T = require("./_lib/tenant");
const A = require("./_lib/audit");

const MAX_ADMINS = 50;
const PAGE = 100;        // 1回に返す件数
const BATCH = 400;       // 1回に DB から読む件数
const MAX_PAGE_BYTES = 2500000; // 1回の応答の大きさの上限（Vercel の応答は 4.5MB まで）
const MAX_CH = 60000;           // 一覧に載せる1件の変更内容の長さ。超える分は action:"changes" で取る（保存した履歴は切り詰めない）
const MAX_BATCHES = 5;   // 絞り込みで見つからないときに読み進める上限（続きは cursor で取る）

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 日本時間のその日の 0:00（ミリ秒） */
const KEY_RE = /^\d{13}_[0-9a-f]{12}$/;
function jstStart(d) {
  const ms = DAY_RE.test(d) ? Date.parse(d + "T00:00:00+09:00") : NaN;
  return Number.isFinite(ms) ? ms : null;
}
function cleanName(v) {
  const s = H.str(v, 40).replace(/\s+/g, " ");
  return s && !/[\x00-\x1f\x7f<>]/.test(s) ? s : "";
}
const sameName = (a, b) => String(a || "").replace(/\s/g, "") === String(b || "").replace(/\s/g, "");

/** ほかのどのPINとも重ならない8桁 */
async function newPin(admins) {
  const [own, sys] = await Promise.all([
    G.dbGet(S.AUTHZ + "/adminPin"),
    T.run("honomi", function () { return G.dbGet(S.AUTHZ + "/systemAdminPin"); }),
  ]);
  for (let i = 0; i < 10; i++) {
    const pin = String(crypto.randomInt(0, 100000000)).padStart(8, "0");
    const px = S.adminPinIndex(pin);
    if (admins.some(function (a) { return a.px === px; })) continue;
    if (S.verifyPinCompat(pin, own).ok || S.verifyPinCompat(pin, sys).ok) continue;
    return pin;
  }
  throw new Error("pin generation failed");
}
function pinFields(pin) {
  const r = S.makePinRecord(pin);
  return { salt: r.salt, dk: r.dk, px: S.adminPinIndex(pin) }; // 平文（plainEnc）は持たない
}

/** changes を off から、応答に収まる分だけ取り出す。1つだけで大きすぎる値は、その値だけ省略する */
function takeChanges(all, off, limit) {
  const out = [];
  let size = 0, i = off;
  for (; i < all.length; i++) {
    let c = all[i], n = JSON.stringify(c).length;
    if (n > limit) { const x = {}; Object.keys(c.x || {}).forEach(function (k) { x[k] = cut(c.x[k], 200); }); c = { p: (c.p || []).map((s) => cut(s, 200)), b: c.b === null ? null : "（長いため表示できません）", a: c.a === null ? null : "（長いため表示できません）", x: c.x ? x : undefined }; n = JSON.stringify(c).length; }
    if (size + n > limit && out.length) break;
    out.push(c); size += n;
  }
  return { list: out, next: i < all.length ? i : 0 };
}
const cut = (v, n) => (typeof v === "string" && v.length > n ? v.slice(0, n) + "…" : v);
/** 一覧に載せる1件。長い氏名などで応答が大きくなりすぎないよう、表示する分だけにする（保存した履歴は変えない） */
function slim(r) {
  const list = (v) => (Array.isArray(v) ? v.slice(0, 200).map((x) => cut(x, 100)) : []);
  return Object.assign({}, r, { an: cut(r.an, 100), st: list(r.st), fc: list(r.fc), dt: list(r.dt), ops: list(r.ops), rs: cut(r.rs, 2000), tg: cut(r.tg, 100) });
}
async function changes(body) {
  const key = H.str(body.key, 40), off = body.off === undefined ? 0 : body.off;
  if (!KEY_RE.test(key) || !Number.isInteger(off) || off < 0) return { status: 400, error: "bad_request" };
  const r = await G.auditOne(key);
  if (!r) return { status: 404, error: "not_found" };
  const t = takeChanges(JSON.parse(r.ch || "[]"), off, 1000000);
  return { status: 200, changes: t.list, next: t.next };
}

async function history(body) {
  const from = jstStart(H.str(body.from, 10)), to = jstStart(H.str(body.to, 10));
  if (from === null || to === null || to < from) return { status: 400, error: "bad_period" };
  const cursor = H.str(body.cursor, 40);
  if (cursor && !KEY_RE.test(cursor)) return { status: 400, error: "bad_request" };
  const aid = H.str(body.aid, 32), fac = H.str(body.fac, 128), op = H.str(body.op, 32);
  const staff = H.str(body.staff, 64).replace(/\s/g, "");
  const startKey = String(from).padStart(13, "0");
  let endKey = cursor || String(to + 86400000 - 1).padStart(13, "0") + "_g";
  let skip = cursor || "";
  const items = [];
  let bytes = 0;
  // 絞り込みが無ければ、返す件数だけ読む（+1 は前回の最後の1件と重なる分）
  let batch = aid || fac || op || staff ? BATCH : PAGE + 1;
  for (let i = 0; i < MAX_BATCHES; i++) {
    let rows;
    // ★ 大きな履歴が続いて読み切れないときは、件数を減らして読み直す（巨大な変更を並べて、その日の履歴を開けなくさせない）。
    //   2件未満にはしない（1件は前回の最後と重なるため進まなくなる）
    for (;;) {
      try { rows = await G.auditRange(startKey, endKey, batch); break; }
      catch (e) { if (batch <= 2 || !/too large|timeout|HTTP 4(00|13)/.test(String(e && e.message))) throw e; batch = Math.max(2, Math.floor(batch / 5)); }
    }
    for (const r of rows) {
      if (r.key === skip) continue;
      const arr = (v) => (Array.isArray(v) ? v : []);
      if (aid && r.aid !== aid) continue;
      if (fac && arr(r.fc).indexOf(fac) < 0) continue;
      if (op && arr(r.ops).indexOf(op) < 0) continue;
      if (staff && !arr(r.st).some(function (n) { return String(n).replace(/\s/g, "").indexOf(staff) >= 0; })) continue;
      if (typeof r.ch === "string" && r.ch.length > MAX_CH) { r.ch = JSON.stringify(takeChanges(JSON.parse(r.ch), 0, MAX_CH).list); r.cut = true; }
      const item = slim(r);
      items.push(item);
      bytes += Buffer.byteLength(JSON.stringify(item), "utf8");
      if (items.length >= PAGE || bytes > MAX_PAGE_BYTES) return { status: 200, items: items, cursor: r.key };
    }
    if (rows.length < batch) return { status: 200, items: items, cursor: null };
    endKey = skip = rows[rows.length - 1].key;
  }
  return { status: 200, items: items, cursor: endKey };
}

async function act(body, actor) {
  const action = H.str(body.action, 16);
  if (action === "changes") return changes(body);
  if (action === "history") return history(body);
  const admins = await S.loadAdmins();
  const view = (a) => ({ id: a.id, name: String(a.name || ""), active: a.active === true, createdAt: a.createdAt || 0, updatedAt: a.updatedAt || 0 });
  if (action === "admins") {
    return { status: 200, ownerLabel: S.ownerLabel(), admins: admins.map(view).sort(function (x, y) { return x.createdAt - y.createdAt; }) };
  }
  const now = Date.now(), sec = Math.floor(now / 1000);
  if (action === "add") {
    const name = cleanName(body.name);
    if (!name) return { status: 400, error: "bad_name" };
    if (admins.some(function (a) { return sameName(a.name, name); })) return { status: 409, error: "same_name" };
    if (admins.length >= MAX_ADMINS) return { status: 409, error: "too_many" };
    const id = "m_" + crypto.randomBytes(8).toString("hex"), pin = await newPin(admins);
    const rec = Object.assign({ name: name, active: true, createdAt: now, updatedAt: now, minAt: sec }, pinFields(pin));
    await A.run(Object.assign({}, actor, { target: name }), function () { return G.dbPut(S.AUTHZ + "/admins/" + id, rec); });
    return { status: 200, id: id, pin: pin };
  }
  const cur = admins.find(function (a) { return a.id === body.id; });
  if (!cur) return { status: 404, error: "not_found" };
  const patch = function (p) {
    return A.run(Object.assign({}, actor, { target: cur.name }), function () {
      return G.dbPatch(S.AUTHZ + "/admins/" + cur.id, Object.assign({ updatedAt: now }, p));
    });
  };
  if (action === "rename") {
    const name = cleanName(body.name);
    if (!name) return { status: 400, error: "bad_name" };
    if (admins.some(function (a) { return a.id !== cur.id && sameName(a.name, name); })) return { status: 409, error: "same_name" };
    await patch({ name: name });
    return { status: 200, ok: true };
  }
  if (action === "reissue") {
    const pin = await newPin(admins);
    await patch(Object.assign({ minAt: sec + 1 }, pinFields(pin)));
    return { status: 200, pin: pin };
  }
  if (action === "setActive" && typeof body.active === "boolean") {
    // 無効にした時点より前のログインは、再び有効にしても使えない（PIN で入り直す）
    await patch({ active: body.active, minAt: sec + 1 });
    return { status: 200, ok: true };
  }
  return { status: 400, error: "bad_action" };
}

module.exports = T.handler(async function handler(req, res) {
  if (H.guard(req, res)) return;
  const cid = H.correlationId();
  try {
    const body = req.body || {};
    let claims = null;
    try { claims = await G.verifyIdToken(H.str(body.idToken, 4096)); } catch (e) { return H.fail(res, 401, H.INVALID); }
    if (!claims || claims.r !== "a") return H.fail(res, 403, "forbidden");
    if (!(await S.adminSessionValid(claims))) return H.fail(res, 403, "session_revoked");
    const actor = S.adminActor(claims);
    if (!actor.owner) return H.fail(res, 403, "owner_only");
    const r = await act(body, actor);
    const status = r.status;
    delete r.status;
    return res.status(status).json(r);
  } catch (e) {
    console.error("[admin-audit]", cid, e && e.message);
    return H.serverError(res, cid);
  }
});
