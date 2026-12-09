/**
 * scripts/test-admin-audit-rules.js — 操作履歴を残さない直接の書き込みを止める Rules 案の検査
 *
 * 実行: node scripts/test-admin-audit-rules.js
 * 対象: tests/rules/database.rules.admin-audit.json（案。★ 未適用。本番の正本は database.rules.json）
 * ★ Rules の式を JavaScript として評価する簡易の検査で、Firebase のエミュレータではない。
 *   適用前に tests/rules のエミュレータでも確かめる（docs/features/admin-audit.md）。
 */
"use strict";
const fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, "..");
const load = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8")).rules;
const NEW = load("tests/rules/database.rules.admin-audit.json"), CUR = load("database.rules.json");
let pass = 0, fail = 0;
const check = (n, ok) => { if (ok) pass++; else fail++; console.log((ok ? "  PASS  " : "  FAIL  ") + n); };

const at = (t, p) => p.reduce((c, k) => (c && typeof c === "object" && k in c ? c[k] : null), t);
function snap(t, p) {
  const v = at(t, p);
  return {
    val: () => v, exists: () => v !== null, isString: () => typeof v === "string", isNumber: () => typeof v === "number", isBoolean: () => typeof v === "boolean",
    child: (k) => { if (typeof k !== "string") throw new Error("child"); return snap(t, p.concat(k.split("/"))); },
    parent: () => snap(t, p.slice(0, -1)),
    hasChildren: (ks) => !!v && typeof v === "object" && (ks ? ks.every((k) => k in v) : Object.keys(v).length > 0),
  };
}
String.prototype.matches = function (re) { return re.test(this); };
function evalRule(expr, env) {
  try { return new Function(...Object.keys(env), "return (" + expr + ");")(...Object.values(env)) === true; } catch (e) { return false; }
}
function allowed(rules, kind, auth, p, before, after) {
  let node = rules; const vars = {};
  for (let i = 0; i <= p.length; i++) {
    const here = p.slice(0, i);
    const e = node && node[kind === "r" ? ".read" : ".write"];
    if (e !== undefined && evalRule(String(e), Object.assign({ auth, now: Date.now(), root: snap(before, []), data: snap(before, here), newData: snap(after, here) }, vars))) return true;
    if (i === p.length || !node) return false;
    const w = Object.keys(node).find((k) => k[0] === "$");
    if (Object.prototype.hasOwnProperty.call(node, p[i])) node = node[p[i]]; else if (w) { vars[w] = p[i]; node = node[w]; } else return false;
  }
  return false;
}
const now = Math.floor(Date.now() / 1000), sx = now + 3600;
const DB = {
  honomi: { tc5_records: { r1: { staff: "a", type: "clockIn", date: "2026-12-01", time: "09:00" } }, tc5_pins: { old: "1234", reg: { hash: "h".repeat(64) } }, tc5_staff: [{ name: "a" }],
    tc5_approvals: { k: true }, tc5_correction_requests: { c1: { status: "pending" } }, tc5_paid_leave_requests: { p1: { status: "pending" } }, tc5_staff_notifications: { E1: { n1: { read: false } } },
    documents: { d1: { isStaffUpload: true }, d2: { title: "x" } }, tc5_meals: { E1: { dates: {} } },
    viewerTokens: { va: { enabled: true }, vd: { enabled: true, issuedByDemoTokenId: "d1", expiresAt: "2026-12-31" } }, demoIssuedViewerTokens: { d1: { vd: { enabled: true } } } },
  authz: { admins: { m_on: { active: true, minAt: now - 100 }, m_off: { active: false, minAt: now - 100 } } },
  srv: { mantel: { authz: { admins: { m_on: { active: true, minAt: now - 100 }, m_off: { active: false, minAt: now - 100 } } } } },
  tenantReg: { mantel: { active: true } }, audit: { honomi: { x: { at: 1 } }, mantel: { x: { at: 1 } } },
};
DB.tenants = { mantel: JSON.parse(JSON.stringify(DB.honomi)) };
const who = (claims, uid) => ({ uid: uid || "u", token: Object.assign({ at: now }, claims) });
const H = { anon: who({}), staff: who({ r: "s" }), admin: who({ r: "a" }), owner: who({ r: "a", ow: true }), sys: who({ r: "a", sa: true }), member: who({ r: "a", aid: "m_on" }), off: who({ r: "a", aid: "m_off" }), reissued: who({ r: "a", aid: "m_on", at: now - 500 }), viewer: who({ r: "v", ro: true, sx }), demo: who({ r: "d", sx }) };
const M = {}; for (const k of ["staff", "admin", "owner", "sys", "member", "off", "reissued", "viewer", "demo"]) M[k] = who(Object.assign({}, H[k].token, { c: "mantel", sx }));
function W(rules, auth, p, v) {
  const a = JSON.parse(JSON.stringify(DB)); let c = a; const s = p.split("/");
  s.slice(0, -1).forEach((k) => { if (!c[k] || typeof c[k] !== "object") c[k] = {}; c = c[k]; });
  if (v === null) delete c[s[s.length - 1]]; else c[s[s.length - 1]] = v;
  return allowed(rules, "w", auth, s, DB, a);
}
const Rd = (rules, auth, p) => allowed(rules, "r", auth, p.split("/"), DB, DB);
const rec = { staff: "a", type: "clockIn", date: "2026-12-02", time: "09:00", serverReceivedAt: 1 };

const EDITS = [["tc5_records/r1/time", "10:00"], ["tc5_records/r1", rec], ["tc5_records/r1/deleted", true], ["tc5_records/r1", null], ["tc5_records", { x: 1 }], ["tc5_approvals/k2", true], ["tc5_approvals", { x: true }],
  ["tc5_staff/0/name", "b"], ["tc5_staff", []], ["master/locations", []], ["tc_master_depts", ["x"]], ["tc5_paid_leave_balances/b1", { remainDays: 9 }], ["tc5_monthly_days_import/E1", {}], ["tc5_monthly_review_status/2026-12", { reviewed: true }],
  ["tc5_correction_requests/c1/status", "approved"], ["tc5_paid_leave_requests/p1/status", "approved"], ["tc5_paid_leave_requests/p9", { status: "approved" }], ["documents/d2", null], ["config/demoAccess", true], ["demoTokens/t", { enabled: true }]];
for (const [co, base, A] of [["穂乃味", "honomi/", H], ["マンテール", "tenants/mantel/", M]]) {
  console.log("■ " + co);
  for (const k of ["admin", "owner", "sys", "member"]) check(k + " は直接書けない（サーバ経由だけ）", EDITS.concat([["tc5_records/r9", rec], ["tc5_meals/E1", { a: 1 }], ["viewerTokens/t", { enabled: true }]]).every(([p, v]) => !W(NEW, A[k], base + p, v)));
  check("スタッフのトークンで、打刻の修正・承認・マスタ変更などはできない", EDITS.every(([p, v]) => !W(NEW, A.staff, base + p, v)));
  const bad = EDITS.filter(([p, v]) => W(NEW, A.viewer, base + p, v) || W(NEW, A.demo, base + p, v));
  check("労務士・デモのトークンでも同じ", !bad.length);
  for (const [n, p, v] of [["打刻", "tc5_records/r9", rec], ["賄い", "tc5_meals/E1", { dates: { "2026-12-01": { taken: true } } }], ["賄いの月初確認", "tc5_meal_confirmations/E1/2026-11", { status: "done" }], ["修正申請", "tc5_correction_requests/c9", { status: "pending" }],
    ["有給申請", "tc5_paid_leave_requests/p9", { status: "pending" }], ["お知らせの既読", "tc5_staff_notifications/E1/n1/read", true], ["書類の提出", "documents/d9", { isStaffUpload: true }], ["書類の通知済み", "documents/d1/uploadNotifiedAt", "t"]]) {
    check("スタッフは今までどおり：" + n, W(CUR, A.staff, base + p, v) && W(NEW, A.staff, base + p, v));
  }
  check("修正済みに見せた打刻は作れない", !W(NEW, A.staff, base + "tc5_records/r9", Object.assign({ editedByAdmin: true }, rec)));
  const dv = { enabled: true, issuedByDemoTokenId: "d1", expiresAt: "2026-12-31" };
  check("デモの閲覧用URL発行・無効化は今までどおり", W(NEW, A.demo, base + "viewerTokens/t", dv) && W(NEW, A.demo, base + "demoIssuedViewerTokens/d1/t", { enabled: true }) && W(NEW, A.demo, base + "viewerTokens/vd/enabled", false) && W(NEW, A.demo, base + "demoIssuedViewerTokens/d1/vd/enabled", false));
  check("デモは、管理者が発行した閲覧用URLに触れず、期限や発行元の無いURLも作れない", [["viewerTokens/va", dv], ["viewerTokens/va", null], ["viewerTokens/va/enabled", false], ["viewerTokens/vd", null], ["viewerTokens/vd/enabled", true], ["viewerTokens/vd/expiresAt", "2099-01-01"], ["viewerTokens/n", { enabled: true }], ["viewerTokens", {}], ["demoIssuedViewerTokens/d1", null]].every(([p, v]) => !W(NEW, A.demo, base + p, v)));
  const t0 = co === "穂乃味" ? DB.authz : DB.srv.mantel.authz;
  t0.adminMinAt = now + 100;
  check("管理者PINを変える前のログインでは読めない（スタッフは読める）", ["owner", "admin", "member", "sys"].every((k) => !Rd(NEW, A[k], base + "tc5_approvals")) && Rd(NEW, A.staff, base + "tc5_approvals"));
  t0.adminMinAt = now + 20;
  check("変えた直後に張り直したログイン（時計のずれ30秒まで）は読める", Rd(NEW, A.owner, base + "tc5_approvals"));
  delete t0.adminMinAt; DB.authz.systemAdminMinAt = now + 100;
  check("システム管理者PINを変える前のシステム管理者は読めず、社長は読める", !Rd(NEW, A.sys, base + "tc5_approvals") && Rd(NEW, A.owner, base + "tc5_approvals"));
  delete DB.authz.systemAdminMinAt;
  for (const k of ["admin", "owner", "sys", "member", "staff", "viewer"]) check(k + " は今までどおり読める", ["tc5_approvals", "tc5_records", "documents"].every((p) => Rd(NEW, A[k], base + p)));
  check("無効にした管理者・再発行前のログインは読めない", !Rd(NEW, A.off, base + "tc5_approvals") && !Rd(NEW, A.reissued, base + "tc5_approvals"));
  check("操作履歴と名簿は、だれも直接読めず書けない", Object.values(A).every((a) => ["audit/honomi", "audit/mantel", "audit", "authz/admins", "srv/mantel/authz/admins"].every((p) => !Rd(NEW, a, p) && !W(NEW, a, p + "/z", 1))));
}
console.log("■ 穂乃味の匿名（打刻の起動経路）");
check("匿名で打刻できる", W(NEW, H.anon, "honomi/tc5_records/r9", rec));
check("匿名で朝の温度を足せる（出勤がある・まだ無いときだけ）", W(NEW, H.anon, "honomi/tc5_records/r1/mdoc/temp", { a: 1 }) && !W(NEW, H.anon, "honomi/tc5_records/zz/mdoc/temp", { a: 1 }));
check("匿名で既存の打刻を変えられない", EDITS.every(([p, v]) => !W(NEW, H.anon, "honomi/" + p, v)));
check("PINの新規登録と旧形式からの移行はできる", W(NEW, H.anon, "honomi/tc5_pins/new", { hash: "a".repeat(64), plain: "1" }) && W(NEW, H.anon, "honomi/tc5_pins/old", { hash: "a".repeat(64), plain: "1234" }) && !W(NEW, H.anon, "honomi/tc5_pins/new", { hash: "1234" }));
check("登録済みのPINは変えられない・消せない・全員分を置き換えられない", !W(NEW, H.anon, "honomi/tc5_pins/reg", { hash: "b".repeat(64) }) && !W(NEW, H.staff, "honomi/tc5_pins/reg", null) && !W(NEW, H.staff, "honomi/tc5_pins", { a: { hash: "x" } }));
check("匿名の読み取りは今と同じ", ["tc5_staff", "tc5_pins", "tc5_records", "tc_master_depts", "master/locations", "tc5_approvals"].every((p) => Rd(NEW, H.anon, "honomi/" + p) === Rd(CUR, H.anon, "honomi/" + p)));
const oneVar = (o) => Object.keys(o).filter((k) => k[0] === "$").length <= 1 && Object.values(o).every((v) => !v || typeof v !== "object" || Array.isArray(v) || oneVar(v));
check("同じ階層に $ の変数を2つ置かない（Firebase が受け付けない）", oneVar(NEW));
console.log("■ 会社の分離・honomi-board");
check("ほかの会社は読めず書けない", !Rd(NEW, H.owner, "tenants/mantel/tc5_records") && !Rd(NEW, M.owner, "honomi/tc5_records") && !W(NEW, M.staff, "honomi/tc5_records/r9", rec) && !W(NEW, H.staff, "tenants/mantel/tc5_records/r9", rec));
check("honomi-board のキーは1文字も変えない", Object.keys(CUR).length === Object.keys(NEW).length && Object.keys(CUR).filter((k) => k !== "honomi" && k !== "tenants").every((k) => JSON.stringify(CUR[k]) === JSON.stringify(NEW[k])));
console.log("\n結果: " + pass + " PASS / " + fail + " FAIL");
process.exit(fail ? 1 : 0);
