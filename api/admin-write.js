/**
 * POST /api/admin-write — 管理者による業務データの書き込み（操作履歴と同時に保存する唯一の入口）
 *
 * 入力 : { idToken, method:"PUT"|"PATCH"|"DELETE", path:["tc5_records","rec_1"], value, ifAbsent?, src?, expect? }
 *          path は業務データの中の位置（会社の接頭辞は含めない）。[] への PATCH だけは複数ノードの同時更新
 * 出力 : { ok:true }
 * 失敗 : 400 bad_request / 401 / 403 forbidden・session_revoked / 412 conflict（ifAbsent で既に値がある・expect と行が違う）
 *        502 not_written（何も保存していない）/ 504 result_unknown（保存できたか確かめられない）
 *
 * ★ 画面（index.html の authFetch）は、管理者の書き込みを RTDB へ直接送らず必ずここへ送る。
 * ★ 操作者・日時・変更前の値はサーバが決める。履歴だけ・データだけの保存にはならない（google.js commitAudited）。
 * ★ 書ける場所は下の NODES だけ。認証・履歴・移動距離・端末監視など、ほかの API が扱う領域には届かない。
 */
"use strict";

const H = require("./_lib/http");
const G = require("./_lib/google");
const S = require("./_lib/secrets");
const T = require("./_lib/tenant");
const A = require("./_lib/audit");

// 管理画面が書く業務ノード。min … 書き込みに必要な深さ（2 ならノード全体の置き換えはできない）
const NODES = {
  tc5_records: 2, tc5_approvals: 2, tc5_staff: 1, tc_master_depts: 1, master: 2,
  tc5_correction_requests: 2, tc5_paid_leave_requests: 2, tc5_paid_leave_balances: 2,
  tc5_monthly_days_import: 2, tc5_monthly_review_status: 2, tc5_meals: 2, tc5_meal_confirmations: 2,
  tc5_staff_notifications: 2, tc5_fcm_tokens: 2, documents: 2,
  viewerTokens: 2, demoTokens: 2, staffDemoTokens: 2, demoIssuedViewerTokens: 2, config: 2, tc5_pins: 1,
};
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_WRITES = 20000;

function okSeg(s) {
  return typeof s === "string" && s.length > 0 && s !== "__proto__" && Buffer.byteLength(s, "utf8") <= 768 && !/[.$#[\]/%?\\\x00-\x1f\x7f]/.test(s);
}
/**
 * 値の中に RTDB の特別な書き方（".sv" ".priority" など "." で始まる項目）を入れさせない。
 * 保存される値と履歴に残る値が食い違うため。例外は打刻の到着時刻（serverReceivedAt）だけ。
 */
function okValue(v, segs, depth) {
  if (v === null || typeof v !== "object") return true;
  if (depth > 32) return false;
  if (segs.length === 3 && segs[0] === "tc5_records" && segs[2] === "serverReceivedAt") return Object.keys(v).length === 1 && v[".sv"] === "timestamp";
  return Object.keys(v).every(function (k) { return k.charAt(0) !== "." && k !== "__proto__" && okValue(v[k], segs.concat(k), depth + 1); });
}
/** 画面で見ていた行の氏名・施設名（{"tc5_staff/0":"氏名"}）。保存の直前に照合する */
function expectOf(v) {
  if (v === undefined) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const ks = Object.keys(v);
  return ks.length <= 10 && ks.every(function (k) { return typeof v[k] === "string"; }) ? v : false;
}
/** 書いてよい場所か。segs は会社の業務データの中の位置 */
function allowed(segs, value) {
  if (!segs.length || !segs.every(okSeg)) return false;
  const top = segs[0];
  if (!Object.prototype.hasOwnProperty.call(NODES, top) || segs.length < NODES[top]) return false;
  if (top === "master" && segs[1] !== "locations") return false;
  if (top === "config" && segs[1] !== "demoAccess") return false;
  // 他社のスタッフPINの登録済みの印はサーバだけが書く
  if (top === "tc5_pins" && !T.current().legacy) return false;
  // 一覧まるごとの削除はさせない
  if (value === null && (segs.length === 1 || (top === "master" && segs.length === 2))) return false;
  return true;
}
/** 要求を「1か所ずつの書き込み」の一覧にする。書けない場所が1つでもあれば null（一部だけ保存しない） */
function plan(method, path, value) {
  if (!Array.isArray(path) || path.length > 12) return null;
  const list = [];
  if (method === "PATCH") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    for (const k of Object.keys(value)) list.push({ segs: path.concat(k.split("/")), after: value[k] });
  } else {
    if (method === "PUT" && value === undefined) return null;
    list.push({ segs: path, after: method === "DELETE" ? null : value });
  }
  if (!list.length || list.length > MAX_WRITES) return null;
  const out = [];
  for (const w of list) {
    if (!allowed(w.segs, w.after) || !okValue(w.after, w.segs, 0)) return null;
    out.push({ rel: w.segs.join("/"), after: w.after });
  }
  return out;
}

module.exports = T.handler(async function handler(req, res) {
  if (H.guard(req, res)) return;
  const cid = H.correlationId();
  let writing = false; // 書き込みを始めたか（始める前の失敗は「何も保存していない」）
  try {
    const body = req.body || {};
    let claims = null;
    try { claims = await G.verifyIdToken(H.str(body.idToken, 4096)); } catch (e) { return H.fail(res, 401, H.INVALID); }
    if (!claims || claims.r !== "a") return H.fail(res, 403, "forbidden");
    if (!(await S.adminSessionValid(claims))) return H.fail(res, 403, "session_revoked");

    const method = H.str(body.method, 8);
    if (method !== "PUT" && method !== "PATCH" && method !== "DELETE") return H.fail(res, 400, "bad_request");
    if (Buffer.byteLength(JSON.stringify(body.value === undefined ? null : body.value), "utf8") > MAX_BYTES) return H.fail(res, 413, "too_large");
    const writes = plan(method, body.path, body.value);
    const expect = expectOf(body.expect);
    if (!writes || expect === false) return H.fail(res, 400, "bad_request");

    const ctx = S.adminActor(claims);
    if (body.src === "punch") ctx.src = "punch";
    if (expect) ctx.expect = expect;
    writing = true;
    if (body.ifAbsent === true) {
      if (method !== "PUT") return H.fail(res, 400, "bad_request");
      const ok = await A.run(ctx, function () { return G.dbPutIfAbsent(writes[0].rel, writes[0].after); });
      if (!ok) return H.fail(res, 412, "conflict");
    } else {
      await G.commitAudited(writes, ctx);
    }
    return res.status(200).json({ ok: true });
  } catch (e) {
    if (e && e.conflict) return H.fail(res, 412, "conflict");
    console.error("[admin-write]", cid, e && e.message);
    // ★ 「何も保存していない」と言い切れるときだけ 502。分からないときは 504（画面は通信が切れたときと同じ扱いにする）
    if (!writing || (e && e.written === false)) return H.fail(res, 502, "not_written");
    return H.fail(res, 504, "result_unknown");
  }
});
module.exports.plan = plan;
