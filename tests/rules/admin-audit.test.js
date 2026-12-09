/**
 * tests/rules/admin-audit.test.js — 直接の書き込みを止める Rules 案のエミュレータ試験（docs/features/admin-audit.md）
 *
 * 実行: cd tests/rules && npm install && npm run test:admin-audit   （Java が要る。本番へは接続しない）
 * ★ 案（database.rules.admin-audit.json）を本番へ適用する前に、全件 PASS が必要。
 *   rules.test.js は「今の Rules は変更前と同じ」を確かめるもので、案に対しては FAIL するのが正しい。
 */
"use strict";
const fs = require("fs"), path = require("path");
const { initializeTestEnvironment } = require("@firebase/rules-unit-testing");
const NOW = Math.floor(Date.now() / 1000), SX = NOW + 3600;
const TS = { ".sv": "timestamp" };
const rec = (o) => Object.assign({ staff: "a", type: "clockIn", date: "2026-12-02", time: "09:00", serverReceivedAt: TS }, o);
const body = () => ({
  tc5_records: { r1: { staff: "a", type: "clockIn", date: "2026-12-01", time: "09:00" } }, tc5_approvals: { k: true }, tc5_staff: [{ name: "a" }],
  tc5_correction_requests: { c1: { status: "pending" } }, tc5_meals: { E1: { x: 1 } }, tc5_pins: { old: "1234", reg: { hash: "h".repeat(64) } },
  viewerTokens: { va: { enabled: true }, vd: { enabled: true, issuedByDemoTokenId: "d1", expiresAt: "2026-12-31" } },
});
const AUTHZ = { adminMinAt: NOW - 1000, admins: { m_on: { active: true, minAt: NOW - 100 }, m_off: { active: false, minAt: NOW - 100 }, m_re: { active: true, minAt: NOW + 100 } } };
const SEED = { honomi: body(), authz: AUTHZ, tenants: { mantel: body() }, srv: { mantel: { authz: AUTHZ } }, tenantReg: { mantel: { active: true } }, audit: { honomi: { x: { at: 1 } }, mantel: { x: { at: 1 } } } };
const ROLE = {
  owner: { r: "a", ow: true }, shared: { r: "a" }, sys: { r: "a", sa: true }, member: { r: "a", aid: "m_on" }, off: { r: "a", aid: "m_off" }, reissued: { r: "a", aid: "m_re" },
  stale: { r: "a", ow: true, at: NOW - 5000 }, staff: { r: "s" }, viewer: { r: "v", ro: true }, demo: { r: "d" },
};
let pass = 0, fail = 0;
const check = (n, ok) => { if (ok) pass++; else fail++; console.log((ok ? "  PASS  " : "  FAIL  ") + n); };

(async function () {
  const env = await initializeTestEnvironment({ projectId: "demo-timecard-rules", database: { rules: fs.readFileSync(path.join(__dirname, "database.rules.admin-audit.json"), "utf8") } });
  const can = async (claims, uid, fn) => {
    await env.withSecurityRulesDisabled((c) => c.database().ref().set(SEED));
    try { await fn(env.authenticatedContext(uid, claims).database()); return true; }
    catch (e) { if (/permission.denied/i.test(String(e && (e.code || e.message)) + String(e))) return false; throw e; }
  };
  for (const [co, base, extra] of [["穂乃味", "honomi/", {}], ["マンテール", "tenants/mantel/", { c: "mantel", sx: SX }]]) {
    const as = (k, fn) => can(Object.assign({ at: NOW }, ROLE[k], extra), "u_" + k, fn);
    const t = async (k, n, want, fn) => check(co + "・" + k + "：" + n + (want ? "できる" : "できない"), (await as(k, fn)) === want);
    const set = (p, v) => (d) => d.ref(base + p).set(v);
    const upd = (p, v) => (d) => d.ref(base + p).update(v);
    const get = (p) => (d) => d.ref(p.indexOf("/") === 0 ? p.slice(1) : base + p).get();
    for (const k of ["owner", "shared", "sys", "member"]) {
      await t(k, "読むことは", true, get("tc5_approvals"));
      await t(k, "打刻を直接直すことは", false, upd("tc5_records/r1", { time: "10:00" }));
      await t(k, "打刻を直接足すことは", false, set("tc5_records/r9", rec()));
      await t(k, "勤怠と承認の同時更新（PATCH）を直接することは", false, upd("", { "tc5_records/r1/time": "10:00", "tc5_approvals/k2": true }));
      await t(k, "閲覧用URLを直接作ることは", false, set("viewerTokens/n", { enabled: true, issuedByDemoTokenId: "d", expiresAt: "2026-12-31" }));
    }
    for (const k of ["off", "reissued", "stale"]) await t(k, "読むことは", false, get("tc5_approvals"));
    for (const k of Object.keys(ROLE)) { await t(k, "操作履歴を読むことは", false, get("/audit/honomi")); await t(k, "操作履歴を書くことは", false, (d) => d.ref("audit/" + (co === "穂乃味" ? "honomi" : "mantel") + "/y").set(1)); await t(k, "名簿を読むことは", false, get("/authz/admins")); }
    await t("staff", "打刻（サーバ時刻つき）は", true, set("tc5_records/r9", rec()));
    await t("staff", "修正済みに見せた打刻は", false, set("tc5_records/r9", rec({ editedByAdmin: true })));
    await t("staff", "既存の打刻の上書きは", false, set("tc5_records/r1", rec()));
    await t("staff", "打刻の一部の書き換え（PATCH）は", false, upd("tc5_records/r1", { time: "10:00" }));
    await t("staff", "複数の打刻の同時更新（PATCH）は", false, upd("tc5_records", { r9: rec(), "r1/time": "10:00" }));
    await t("staff", "賄いの保存は", true, set("tc5_meals/E1", { x: 2 }));
    await t("staff", "修正申請は", true, set("tc5_correction_requests/c9", { status: "pending" }));
    await t("staff", "申請の承認は", false, set("tc5_correction_requests/c1/status", "approved"));
    await t("staff", "勤怠の承認は", false, set("tc5_approvals/k2", true));
    await t("demo", "閲覧用URLの発行（期限・発行元つき）は", true, set("viewerTokens/n", { enabled: true, issuedByDemoTokenId: "d1", expiresAt: "2026-12-31" }));
    await t("demo", "期限の無い閲覧用URLの発行は", false, set("viewerTokens/n", { enabled: true }));
    await t("demo", "自分の発行分の無効化は", true, set("viewerTokens/vd/enabled", false));
    await t("demo", "管理者の発行分の無効化は", false, set("viewerTokens/va/enabled", false));
    await t("demo", "閲覧用URLの削除は", false, (d) => d.ref(base + "viewerTokens/vd").remove());
  }
  const anon = async (n, want, fn) => check("穂乃味・匿名：" + n + (want ? "できる" : "できない"), (await can({}, "anon1", fn)) === want);
  await anon("打刻は", true, (d) => d.ref("honomi/tc5_records/r9").set(rec()));
  await anon("打刻の書き換えは", false, (d) => d.ref("honomi/tc5_records/r1").update({ time: "10:00" }));
  await anon("朝の温度の追加は", true, (d) => d.ref("honomi/tc5_records/r1/mdoc/temp").set({ a: 1 }));
  await anon("出勤の無い温度の追加は", false, (d) => d.ref("honomi/tc5_records/zz/mdoc/temp").set({ a: 1 }));
  await anon("PINの新規登録は", true, (d) => d.ref("honomi/tc5_pins/new").set({ hash: "a".repeat(64) }));
  await anon("登録済みPINの上書きは", false, (d) => d.ref("honomi/tc5_pins/reg").set({ hash: "a".repeat(64) }));
  await anon("PIN全員分の置き換えは", false, (d) => d.ref("honomi/tc5_pins").set({ a: { hash: "a".repeat(64) } }));
  await env.cleanup();
  console.log("\n結果: " + pass + " PASS / " + fail + " FAIL");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
