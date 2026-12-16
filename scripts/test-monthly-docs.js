#!/usr/bin/env node
/**
 * 打刻と月次書類の連携（MONTHLY-DOCS・穂乃味専用）の回帰テスト。
 * 依存パッケージなし・送信なし・本番データ非アクセス（通信関数はすべて差し替える）。
 *
 *   node scripts/test-monthly-docs.js
 *
 * 確認すること
 *  1. 画面側: 聞く内容の判定（衛生・感染症／朝・日中・夕方の温度／保存食・最後の退勤者）
 *  2. 画面側: 穂乃味以外・テスト画面では判定も通信も一切しない
 *  3. サーバ側: 打刻レコードの mdoc の検証（本人・施設・種別・日付・機器・廃棄日）
 *  4. API: 穂乃味以外は入口で拒否し、RTDB にも月次書類 DB にも触れない
 */
"use strict";
// 判定は端末の現地時刻（getHours）で行うため、実行環境の時間帯によらず日本時間で評価する
process.env.TZ = "Asia/Tokyo";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
function block(start, end) {
  const s = html.indexOf(start), e = html.indexOf(end, s);
  if (s < 0 || e < 0) { console.error("ERROR: 抽出できません: " + start); process.exit(1); }
  return html.slice(s, e + end.length);
}
function fnSrc(head, nextHead) {
  const s = html.indexOf(head), e = html.indexOf(nextHead, s + head.length);
  if (s < 0 || e < 0) { console.error("ERROR: 関数を抽出できません: " + head); process.exit(1); }
  return html.slice(s, e);
}
const MDOC = block("// ===== MONTHLY-DOCS-BEGIN =====", "// ===== MONTHLY-DOCS-END =====");
const GCWF = fnSrc("function getCurrentWorkFacility(staff,date){", "// 施設別勤務の明細行を構築");

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}

// ── 画面側の環境 ─────────────────────────────────────────
function makeClient(opts) {
  const o = opts || {};
  const calls = { fetch: 0, ls: 0 };
  const store = {};
  const ctx = {
    console,
    TENANT_ID: o.tenant || "honomi",
    TENANT: { legacy: (o.tenant || "honomi") === "honomi" },
    records: o.records || [],
    facilityName: o.facilityName || "",
    staffList: [],
    tenantFeature: (n) => n === "monthlyDocs" && (o.tenant || "honomi") === "honomi",
    punchOutboxEnabled: () => o.outbox !== false,
    fmtDateKey: (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"),
    getAuthToken: async () => "tok",
    tenantPayload: (x) => x,
    fetch: async () => { calls.fetch++; return { ok: true, json: async () => ({ ok: true, devices: [] }) }; },
    AbortController: AbortController,
    TLS: {
      getItem: (k) => { calls.ls++; return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: (k, v) => { calls.ls++; store[k] = v; },
      removeItem: (k) => { delete store[k]; },
    },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    Date, Promise, Math, Number, String, JSON, Array, Object, isNaN,
  };
  vm.createContext(ctx);
  vm.runInContext(GCWF + "\n" + MDOC, ctx, { filename: "index.html#monthly-docs" });
  ctx.__calls = calls;
  ctx.__store = store;
  return ctx;
}
const at = (dk, hh, mm) => new Date(dk + "T" + String(hh).padStart(2, "0") + ":" + String(mm || 0).padStart(2, "0") + ":00+09:00");
const rec = (staff, type, dk, hh, extra) => Object.assign({
  id: staff + type + hh, eventId: staff + type + hh, staff: staff, type: type, date: dk,
  timestamp: at(dk, hh).toISOString(), facilityName: "ミュゲの泉", workFacility: type === "clockIn" ? "ミュゲの泉" : undefined,
}, extra || {});
const D = "2026-10-09";
const FAC = "ミュゲの泉";

console.log("■ 出勤（衛生・新興感染症／朝の温度）");
{
  const c = makeClient();
  const p = c.mdocPlan("clockIn", "山田", FAC, at(D, 6, 10));
  check("その日最初の出勤は衛生・感染症を聞く", p && p.hyg === true && p.hygNg === false);
  check("朝の温度が未記録なら朝（slot 0）を聞く（出勤の確定後に聞く）", p && p.slot === 0);
  check("出勤では保存食を聞かない", p && p.hozon === false);
}
{
  const c = makeClient({ records: [rec("山田", "clockIn", D, 6, { mdoc: { f: FAC, hyg: { a: "ok" }, temp: { s: 0, d: [] } } })] });
  check("同じ日の2回目（他施設の出勤など）は衛生を聞かない、朝の温度も記録済みなら何も聞かない",
    c.mdocPlan("clockIn", "山田", FAC, at(D, 9)) === null);
  const p2 = c.mdocPlan("clockIn", "佐藤", FAC, at(D, 7));
  check("別の人の初回出勤は衛生だけ聞く（朝の温度は施設で1回）", p2 && p2.hyg === true && p2.slot === null);
}
{
  const c = makeClient();
  c.__store["mdoc.ng." + D + ".山田"] = "1";
  const p = c.mdocPlan("clockIn", "山田", FAC, at(D, 6));
  check("「問題あり」の後に開き直したら聞き直さない（記録は ng として残す）", p && p.hyg === true && p.hygNg === true);
}
{
  const c = makeClient();
  const p = c.mdocPlan("clockIn", "伊藤", FAC, at(D, 15));
  check("正午以降の出勤では朝の温度を聞かない", p && p.slot === null && p.hyg === true);
}

console.log("■ 退勤（日中・夕方の温度／保存食／最後の退勤者）");
{
  const recs = [rec("山田", "clockIn", D, 6), rec("佐藤", "clockIn", D, 7)];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "山田", FAC, at(D, 13));
  check("日中勤務の退勤は日中（slot 1）。他に勤務中がいれば保存食は聞かない", p && p.slot === 1 && p.hozon === false);
}
{
  const c = makeClient({ records: [rec("山田", "clockIn", D, 6)] });
  const p = c.mdocPlan("clockOut", "山田", FAC, at(D, 12));
  check("日中勤務が昼に1人で退勤しても最後とみなさない（夕方勤務が後から来るため）", p && p.slot === 1 && p.hozon === false);
}
{
  const recs = [rec("伊藤", "clockIn", D, 15), rec("高橋", "clockIn", D, 15)];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "伊藤", FAC, at(D, 18));
  check("夕方勤務の退勤で他に勤務中がいれば夕方の温度だけ（保存食なし）", p && p.slot === 2 && p.hozon === false);
  recs.push(rec("伊藤", "clockOut", D, 18, { mdoc: { f: FAC, temp: { s: 2, d: [] } } }));
  const p2 = c.mdocPlan("clockOut", "高橋", FAC, at(D, 18));
  check("最後の夕方勤務の退勤は保存食を聞く（夕方の温度は記録済みなので聞かない）", p2 && p2.hozon === true && p2.slot === null);
  recs.push(rec("高橋", "clockOut", D, 18, { mdoc: { f: FAC, hozon: { a: "yes" } } }));
  check("保存食が記録済みなら同じ日にもう聞かない", c.mdocPlan("clockOut", "高橋", FAC, at(D, 19)) === null);
}
{
  const recs = [rec("山田", "clockIn", D, 6), rec("田中", "clockIn", D, 8, { workFacility: "ココラ", facilityName: "ココラ" })];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "山田", FAC, at(D, 18));
  check("他施設の勤務中の人は数えない（日中勤務でも16時以降1人なら最後）", p && p.slot === 2 && p.hozon === true);
}
{
  const recs = [rec("伊藤", "clockIn", D, 15), rec("伊藤", "clockOut", D, 18, { mdoc: { f: FAC, hozon: { a: "no" } } }), rec("高橋", "clockIn", D, 15)];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "高橋", FAC, at(D, 18));
  check("前の人が「いいえ」なら確認済みにしない（次の最後の人にまた聞く）", p && p.hozon === true);
}

console.log("■ 退勤の押し忘れ（17時以降は朝からの勤務中を最後の退勤者の判定で数えない）");
{
  // 2026-10-09 等の本番: 朝の人が退勤を押し忘れ、18時に最後の人が退勤しても保存食が出なかった
  const recs = [rec("山田", "clockIn", D, 7), rec("伊藤", "clockIn", D, 14)];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "伊藤", FAC, at(D, 18));
  check("朝からの勤務中（押し忘れ）がいても17時以降の最後の退勤者には保存食を聞く", p && p.hozon === true && p.slot === 2);
  const p2 = c.mdocPlan("clockOut", "伊藤", FAC, at(D, 16, 59));
  check("17時より前は朝からの勤務中を数える（保存食は聞かない）", p2 && p2.hozon === false);
}
{
  const recs = [rec("伊藤", "clockIn", D, 14), rec("高橋", "clockIn", D, 15)];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "伊藤", FAC, at(D, 18));
  check("正午以降に出勤した勤務中の人は17時以降も数える（保存食は聞かない）", p && p.hozon === false);
}
{
  const recs = [rec("山田", "clockIn", D, 7), rec("伊藤", "clockIn", D, 14), rec("山田", "clockIn", D, 15)];
  const c = makeClient({ records: recs });
  const p = c.mdocPlan("clockOut", "伊藤", FAC, at(D, 18));
  check("出勤の判定はその日最初の出勤の時刻（朝の出勤があれば押し忘れ扱い）", p && p.hozon === true);
}

{
  // 一日通しの日: 朝からの人が最後まで勤務し、夕方の人が17時以降に先に帰る（2026-10-14 ミュゲ春木 等の本番の形）
  const recs = [rec("山田", "clockIn", D, 6), rec("伊藤", "clockIn", D, 14)];
  const c = makeClient({ records: recs });
  const pB = c.mdocPlan("clockOut", "伊藤", FAC, at(D, 17, 31));
  check("一日通しの日: 先に帰る夕方の人にも保存食を聞く（押し忘れと区別できないため）", pB && pB.hozon === true);
  recs.push(rec("伊藤", "clockOut", D, 17, { timestamp: at(D, 17, 31).toISOString(), mdoc: { f: FAC, temp: { s: 2, d: [] }, hozon: { a: "yes" } } }));
  const pA = c.mdocPlan("clockOut", "山田", FAC, at(D, 17, 35));
  check("一日通しの日: 最後まで勤務した朝からの人にも保存食を聞く（自分の勤務中に他の人が答えた分は記録済みとみなさない）", pA && pA.hozon === true && pA.slot === null);
  const c2 = makeClient({ records: [rec("伊藤", "clockIn", D, 14), rec("伊藤", "clockOut", D, 18, { mdoc: { f: FAC, hozon: { a: "yes" } } }), rec("高橋", "clockIn", D, 19)] });
  const p2 = c2.mdocPlan("clockOut", "高橋", FAC, at(D, 21));
  check("本人の出勤より前に答えた「はい」は記録済み（もう聞かない）", p2 === null || p2.hozon === false);
}

const pollTests = (async () => {
  console.log("■ 打刻画面での当日分の取り直し（他端末の打刻・削除を反映）");
  const mk = (o) => {
    const c = makeClient({ facilityName: o.fac === undefined ? FAC : o.fac, records: o.records || [] });
    c.__fetched = 0; c.__merged = null;
    c.recordsReady = o.ready !== false; c._punchSaving = !!o.saving; c.savingCount = 0; c._punchEntryWait = !!o.entryWait;
    c.staffName = o.staff || null; c.staffList = o.staffList || [];
    c.document = { querySelector: () => (o.overlay ? {} : null) };
    c.recToday = () => D;
    c.fetchRecordsRange = (f, t) => { c.__fetched++; return Promise.resolve(o.server === undefined ? {} : o.server); };
    c.mergeRecordsRange = (f, t, v) => { c.__merged = [f, t, v]; };
    // 取り直しの上限タイマーは手動で発火させる（既定の即時実行だと応答より先に打ち切られる）
    c.__timers = []; c.setTimeout = (fn) => { c.__timers.push(fn); return c.__timers.length; }; c.clearTimeout = () => {};
    return c;
  };
  const tick = () => new Promise((r) => setImmediate(r));
  await (async () => {
    const del = rec("てて", "clockIn", D, 14, { deleted: true });
    const c = mk({ records: [rec("てて", "clockIn", D, 14)], server: { a: del } });
    c.mdocPollToday(); await tick(); await tick();
    check("対象施設の端末は当日分を取り直して手元へ反映する（管理者の削除が届く）", c.__fetched === 1 && c.__merged && c.__merged[0] === D && c.__merged[1] === D);
    const same = rec("A", "clockIn", D, 7);
    const c2 = mk({ records: [same], server: { x: same } });
    c2.mdocPollToday(); await tick(); await tick();
    check("変化が無ければ手元を書き換えない", c2.__fetched === 1 && c2.__merged === null);
    const c3 = mk({ fac: "他施設" });
    c3.mdocPollToday(); await tick();
    check("対象外の施設の端末では通信しない", c3.__fetched === 0);
    const c3b = mk({ entryWait: true });
    c3b.mdocPollToday(); await tick();
    check("打刻画面へ入るときの取り直しの間は重ねて取らない", c3b.__fetched === 0);
    const c4 = mk({ fac: "", staff: "山田", staffList: [{ name: "山田", location: FAC }] });
    c4.mdocPollToday(); await tick();
    check("施設リンクの無い端末でも対象施設のスタッフを選んでいれば取り直す", c4.__fetched === 1);
    const c5 = mk({ saving: true }); c5.mdocPollToday(); await tick();
    const c6 = mk({ overlay: true }); c6.mdocPollToday(); await tick();
    const c7 = mk({ ready: false }); c7.mdocPollToday(); await tick();
    check("打刻の保存中・確認画面の表示中・起動時の取得前は取り直さない", c5.__fetched + c6.__fetched + c7.__fetched === 0);
    const c8 = makeClient({ tenant: "mantel", facilityName: FAC });
    c8.__f = 0; c8.recordsReady = true; c8._punchSaving = false; c8.savingCount = 0; c8._punchEntryWait = false; c8.staffName = null;
    c8.document = { querySelector: () => null }; c8.recToday = () => D; c8.fetchRecordsRange = () => { c8.__f++; return Promise.resolve({}); };
    c8.mdocPollToday(); await tick();
    check("穂乃味以外では取り直さない", c8.__f === 0);
    // 2026-11-13: 応答が返らないまま残っても取り直しが止まらない（ナナイロ 11/3・11/12 の閉めの未記録）
    const c9 = mk({});
    let sig = null;
    c9.fetchRecordsRange = (f, t, o) => { c9.__fetched++; sig = o && o.signal; return new Promise(() => {}); };
    c9.mdocPollToday(); await tick();
    check("取り直しの通信に打ち切り用の signal を渡す", !!sig && sig.aborted === false);
    c9.mdocPollToday(); await tick();
    check("応答待ちの間は重ねて取りに行かない", c9.__fetched === 1);
    c9.__timers.forEach((fn) => fn()); await tick(); await tick();
    check("上限を過ぎたら通信を打ち切り、手元を書き換えない", sig.aborted === true && c9.__merged === null);
    c9.fetchRecordsRange = (f, t) => { c9.__fetched++; return Promise.resolve({ z: rec("B", "clockOut", D, 15) }); };
    c9.mdocPollToday(); await tick(); await tick();
    check("打ち切りの後の次の回は取り直しを再開する", c9.__fetched === 2 && c9.__merged && c9.__merged[0] === D);
    const c10 = mk({ records: [rec("C", "clockIn", D, 6)] });
    let late = null;
    c10.fetchRecordsRange = () => { c10.__fetched++; return new Promise((r) => { late = r; }); };
    c10.mdocPollToday(); await tick();
    c10.__timers.forEach((fn) => fn()); await tick();
    late({ y: rec("C", "clockOut", D, 15) }); await tick(); await tick();
    check("打ち切りの後に遅れて届いた応答は手元へ反映しない", c10.__merged === null);
    check("上限は MDOC_POLL_TIMEOUT_MS（8秒）", c9.MDOC_POLL_TIMEOUT_MS === 8000);
    check("fetchRecordsRange は opts を authFetch へ渡す", /function fetchRecordsRange\(from,to,opts\)\{[\s\S]{0,300}?return authFetch\(url,opts\|\|undefined\)/.test(html));
    check("打刻画面の10秒ポーリングから呼ばれる（管理画面の当日取得より前）", /mdocPollToday\(\);\s*\n\s*if\(screen!=="admin" && screen!=="staffDetail" && !viewerMode\) return;/.test(html));
  })();
})();

console.log("■ 保存食の日付（廃棄日＝保存日の15日前・月次書類の帳票と同じ）");
{
  const c = makeClient();
  check("10月7日 → 9月22日", c.mdocDiscardDate("2026-10-07") === "2026-09-22");
  check("3月1日 → 2月14日（月をまたぐ）", c.mdocDiscardDate("2026-03-01") === "2026-02-14");
  check("1月10日 → 前年12月26日（年をまたぐ）", c.mdocDiscardDate("2026-01-10") === "2025-12-26");
}

console.log("■ 送信後の転記の範囲（遅れて届いた打刻の日付を含める・2〜7日）");
{
  const c = makeClient();
  const dk = (n) => { const t = new Date(Date.now() + 9 * 3600e3 - n * 86400e3); return t.toISOString().slice(0, 10); };
  check("今日の打刻は2日", c.mdocSyncDaysFor(dk(0)) === 2);
  check("3日前の打刻は4日", c.mdocSyncDaysFor(dk(3)) === 4);
  check("10日前でも7日まで", c.mdocSyncDaysFor(dk(10)) === 7);
  check("日付が不正なら2日", c.mdocSyncDaysFor("x") === 2);
}

console.log("■ 温度入力欄の表示順（表示だけ。冷蔵庫の番号順・同じ番号は冷蔵→冷凍）");
{
  const c = makeClient();
  // 記録の並び（従来どおり冷蔵→冷凍、各番号順）
  const devs = [
    { id: "r1", k: "r", n: "冷蔵庫1 冷蔵", o: 1 }, { id: "r2", k: "r", n: "冷蔵庫2 冷蔵", o: 2 },
    { id: "f1", k: "f", n: "冷蔵庫1 冷凍", o: 1 }, { id: "f3", k: "f", n: "冷蔵庫3 冷凍", o: 3 },
  ];
  const before = JSON.stringify(devs);
  const v = c.mdocViewOrder(devs).map((x) => x.n);
  check("冷蔵庫1 冷蔵 → 冷蔵庫1 冷凍 → 冷蔵庫2 冷蔵 → 冷蔵庫3 冷凍", JSON.stringify(v) === JSON.stringify(["冷蔵庫1 冷蔵", "冷蔵庫1 冷凍", "冷蔵庫2 冷蔵", "冷蔵庫3 冷凍"]), v.join(","));
  check("元の配列（記録する temp.d の並び・機器ID）は変えない", JSON.stringify(devs) === before);
  check("並べ替えても機器ID・種別・番号の組はそのまま", c.mdocViewOrder(devs).every((x) => devs.some((d) => d.id === x.id && d.k === x.k && d.o === x.o && d.n === x.n)));
}
{
  // 記録する値は表示順でなく devs の並びで作る（mdocCollect のソース上の確認）
  check("記録する temp.d は devs の並びから作る（表示順の view を使わない）", /var vs=devs\.map\(/.test(MDOC) && /view\.forEach\(function\(x,i\)/.test(MDOC));
}

// 確認画面を動かすための最小の DOM（ボタンを文字で探して押す）
function fakeDom() {
  const mk = (tag) => {
    const e = {
      tag, children: [], parentNode: null, className: "", _text: "", listeners: {}, attrs: {}, disabled: false, value: "",
      appendChild(c) { c.parentNode = e; e.children.push(c); return c; },
      removeChild(c) { e.children = e.children.filter((x) => x !== c); c.parentNode = null; },
      addEventListener(n, fn) { (e.listeners[n] = e.listeners[n] || []).push(fn); },
      setAttribute(k, v) { e.attrs[k] = v; }, focus() {}, blur() {},
      get textContent() { return e._text + e.children.map((c) => c.textContent).join(""); },
      set textContent(v) { e._text = String(v); e.children.forEach((c) => (c.parentNode = null)); e.children = []; },
    };
    return e;
  };
  const body = mk("body");
  const all = (n, out) => { out.push(n); n.children.forEach((c) => all(c, out)); return out; };
  return {
    document: { createElement: mk, createTextNode: (t) => Object.assign(mk("#text"), { _text: t }), body },
    find: (text) => all(body, []).find((n) => n.tag === "button" && n._text === text),
    inputs: () => all(body, []).filter((n) => n.tag === "input"),
    open: () => body.children.length > 0,
  };
}
function uiClient(opts) {
  const c = makeClient(Object.assign({ facilityName: FAC }, opts));
  const dom = fakeDom();
  c.document = dom.document;
  c.fmtTime = (d) => d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0");
  c.__timers = [];
  c.setTimeout = (fn, ms) => { c.__timers.push({ fn, ms }); return c.__timers.length; }; // 放置タイマー等は自動では進めない
  c.__dom = dom;
  return c;
}
const DEVS = [{ id: "11111111-1111-4111-8111-111111111111", k: "r", n: "冷蔵庫1 冷蔵", o: 1 }, { id: "22222222-2222-4222-8222-222222222222", k: "f", n: "冷蔵庫1 冷凍", o: 1 }];
const tick = () => new Promise((r) => setImmediate(r));
// 後半の API テストの最後で待ち合わせる（結果の集計より前に終える）
const uiTests = (async () => {
  console.log("■ 出勤は「問題なし」で確定し、朝の温度は確定後に聞く（2026-10-09 ユーザー指示）");
  {
    const c = uiClient();
    c.__store["mdoc.dev." + FAC] = JSON.stringify({ at: Date.now(), devices: DEVS, last: null });
    const plan = c.mdocPlan("clockIn", "山田", FAC, at(D, 6));
    check("朝・初回の出勤の判定は従来どおり（衛生＋朝の温度 slot 0）", plan && plan.hyg && plan.slot === 0);
    plan.pressedAt = at(D, 6);
    const pr = c.mdocCollect(plan);
    check("出勤の確認画面は衛生・感染症から始まる", !!c.__dom.find("問題なし") && !!c.__dom.find("問題あり"));
    c.__dom.find("問題なし").onclick();
    const md = await pr;
    check("「問題なし」を押した時点で確認画面が閉じて回答が返る（温度の画面を挟まない）", md && md.hyg && md.hyg.a === "ok" && !c.__dom.open());
    check("出勤の回答に温度は入らない（温度は出勤の条件にしない）", md && md.temp === undefined);
    check("出勤の時刻は「問題なし」を押した時刻（_punchAt）", md && md._punchAt instanceof Date);
    check("出勤の確認画面で測定対象の通信をしない", c.__calls.fetch === 0);
  }
  {
    const c = uiClient();
    const plan = c.mdocPlan("clockIn", "山田", FAC, at(D, 6));
    let resolved = false;
    c.mdocCollect(plan).then(() => { resolved = true; });
    c.__dom.find("問題あり").onclick();
    const txt = c.__dom.document.body.textContent;
    check("「問題あり」は従来どおり打刻しない（責任者に連絡）", /責任者に連絡してください/.test(txt) && /出勤はまだ記録されていません/.test(txt));
    check("「問題あり」は端末に印を残す（開き直した出勤では聞かずに ng を記録）", !!c.__store["mdoc.ng." + D + ".山田"]);
    c.__dom.find("閉じる").onclick();
    await tick();
    check("「問題あり」→閉じる は回答なし（打刻しない）", resolved && !c.__dom.open());
  }
  // 出勤の後の朝の温度は、出勤とは独立した記録（2026-10-09 追加指示: 出勤は保留せず「問題なし」ですぐ送る）
  const NORM = fnSrc("function _punchOutboxNormalize(e){", "// 送信待ちのイベントを");
  function postClient(parentEntry) {
    const c = uiClient();
    c.__store["mdoc.dev." + FAC] = JSON.stringify({ at: Date.now(), devices: DEVS, last: null });
    vm.runInContext(NORM, c);
    const nr = rec("山田", "clockIn", D, 6, { mdoc: { f: FAC, sid: "E1", hyg: { a: "ok" } } });
    c.records.push(nr);
    c.punchOutbox = parentEntry ? { [nr.id]: Object.assign({ eventId: nr.id, rec: nr }, parentEntry) } : {};
    c.__saved = []; c.__puts = []; c.__flushed = []; c.__alerts = [];
    c._punchOutboxSave = (e) => { c.__saved.push(JSON.parse(JSON.stringify(e))); return Promise.resolve(true); };
    c._punchOutboxIdbPut = (e) => { c.__puts.push(JSON.parse(JSON.stringify(e))); return Promise.resolve(c.__idbOk !== false); };
    c.punchOutboxFlush = (r) => { c.__flushed.push(r); return Promise.resolve(); };
    c.showAlert = (m) => c.__alerts.push(m);
    c._lsSet = () => {};
    return { c, nr };
  }
  async function recordTemp(c, nr) {
    const plan = Object.assign(c.mdocPlan("clockIn", "佐藤", FAC, at(D, 6)), { staff: "山田", sid: "E1" });
    const done = c.mdocAfterClockIn(plan, nr);
    await tick();
    const ins = c.__dom.inputs();
    ins[0].value = "3.5"; ins[0].oninput(); ins[1].value = "18"; ins[1].oninput();
    const go = c.__dom.find("温度を記録");
    go.onclick();
    const msg = /温度を記録しました/.test(c.__dom.document.body.textContent);
    const tm = c.__timers.filter((x) => x.ms === 1200).pop();
    check("記録の完了表示のタイマーがある", !!tm);
    if (tm) tm.fn();
    await done;
    return msg;
  }
  {
    // 通常: 出勤はすでに送信済み（端末保存のエントリが無い）→ 温度は付属のエントリにする
    const { c, nr } = postClient(null);
    const plan = Object.assign(c.mdocPlan("clockIn", "佐藤", FAC, at(D, 6)), { staff: "山田" });
    const pDone = c.mdocAfterClockIn(plan, nr);
    await tick();
    const txt = c.__dom.document.body.textContent;
    check("出勤の確定後に朝の温度の画面が出る（「出勤しました」）", /出勤しました/.test(txt) && /温度の記録（朝）/.test(txt), txt.slice(0, 80));
    check("誰の出勤かを表示する（共用端末で別の人が入れない）", /山田 さん/.test(txt));
    check("打刻後の温度の画面に衛生・保存食は出ない", !c.__dom.find("問題なし") && !c.__dom.find("はい"));
    check("閉じても出勤は取り消されない（取り消しの確認を出さない）", !!c.__dom.find("記録しないで閉じる") && !/取り消/.test(txt));
    const go = c.__dom.find("温度を記録");
    check("値が入るまで記録ボタンは押せない", !!go && go.disabled === true);
    c.__dom.find("記録しないで閉じる").onclick();
    await pDone;
  }
  {
    const { c, nr } = postClient(null);
    const msg = await recordTemp(c, nr);
    const te = c.__puts[0];
    check("記録すると「温度を記録しました」を短く出す", msg);
    check("出勤が送信済みなら、温度は付属のエントリ（kind mdocTemp）として端末へ保存する", c.__puts.length === 1 && te.kind === "mdocTemp" && te.parentId === nr.id && te.eventId === nr.id + "~t" && te.fac === FAC && te.state === "pending" && te.retryCount === 0);
    check("付属のエントリの値は温度だけ（s=0・冷凍はマイナス・devs の並び・temp.at）", te.value.s === 0 && te.value.d[0].v === 3.5 && te.value.d[1].v === -18 && typeof te.value.at === "string");
    check("付属のエントリは打刻ではない（rec は並び順と日付だけ）", JSON.stringify(Object.keys(te.rec).sort()) === '["date","timestamp"]');
    check("付属のエントリは送信待ちに入る", !!c.punchOutbox[nr.id + "~t"]);
    check("出勤の端末保存（親）は書き換えない", c.__saved.length === 0);
    check("手元の表示にも温度を重ねる（他の人に同じ朝の温度を聞かない）", nr.mdoc.temp && nr.mdoc.hyg.a === "ok" && c.mdocPlan("clockIn", "佐藤", FAC, at(D, 7)).slot === null);
    check("打刻の時刻は変えない", nr.timestamp === at(D, 6).toISOString());
    check("記録後に送信を促す（待たない）", c.__flushed.length === 1 && !c.__dom.open());
  }
  {
    // 出勤がまだ一度も送信を試していない（順番待ち）→ 出勤レコードに同梱（通信を増やさない）
    const { c, nr } = postClient({ state: "pending", retryCount: 0 });
    await recordTemp(c, nr);
    check("送信を試す前の出勤には同梱し、付属のエントリを作らない", c.__puts.length === 0 && c.__saved.length === 1 && c.__saved[0].rec.mdoc.temp && c.__saved[0].rec.mdoc.hyg.a === "ok" && c.__saved[0].rec.mdoc.f === FAC);
  }
  for (const [label, ent] of [["送信中の出勤", { state: "syncing", retryCount: 1 }], ["一度送ろうとした出勤", { state: "pending", retryCount: 1 }]]) {
    const { c, nr } = postClient(ent);
    await recordTemp(c, nr);
    check(label + ": 出勤には書き足さず付属のエントリにする（サーバの打刻を上書きしない）", c.__saved.length === 0 && c.__puts.length === 1 && c.__puts[0].kind === "mdocTemp");
  }
  {
    const { c, nr } = postClient(null);
    c.__idbOk = false;
    await recordTemp(c, nr);
    check("温度を端末へ保存できないときは知らせる（出勤は記録済みと伝える）", c.__alerts.length === 1 && /出勤は記録されています/.test(c.__alerts[0]) && !c.punchOutbox[nr.id + "~t"]);
  }
  for (const [label, act] of [["「記録しないで閉じる」", "close"], ["放置（3分）", "idle"]]) {
    const { c, nr } = postClient(null);
    const plan = Object.assign(c.mdocPlan("clockIn", "佐藤", FAC, at(D, 6)), { staff: "山田" });
    const done = c.mdocAfterClockIn(plan, nr);
    await tick();
    if (act === "close") c.__dom.find("記録しないで閉じる").onclick();
    else { const tm = c.__timers.filter((x) => x.ms === c.MDOC_POST_TEMP_IDLE_MS).pop(); if (tm) tm.fn(); }
    await done;
    check(label + ": 温度は記録せず、出勤はそのまま", !nr.mdoc.temp && c.__puts.length === 0 && c.__saved.length === 0 && !c.__dom.open());
  }
  {
    // 測定対象を読み込めない（控えなし・取得失敗）ときの出勤後の画面は「閉じる」1つ
    const { c, nr } = postClient(null);
    delete c.__store["mdoc.dev." + FAC];
    c.fetch = async () => ({ ok: false, json: async () => ({}) });
    const done = c.mdocAfterClockIn(c.mdocPlan("clockIn", "山田", FAC, at(D, 6)), nr);
    for (let i = 0; i < 5; i++) await tick();
    check("読み込めないときは「閉じる」1つだけ（同じ結果のボタンを並べない）", !!c.__dom.find("閉じる") && !c.__dom.find("記録しないで閉じる"));
    c.__dom.find("閉じる").onclick();
    await done;
    check("読み込めず閉じても出勤はそのまま", !nr.mdoc.temp && c.__puts.length === 0);
  }
  {
    // 端末保存・送信（PUNCH-OUTBOX）の付属のエントリの扱い
    const OB = block("// ===== PUNCH-OUTBOX-BEGIN =====", "// ===== PUNCH-OUTBOX-END =====");
    const calls = [];
    const ctx = {
      console: { log() {}, warn() {}, error() {} }, Date, Promise, Math, JSON, Object, Array, String, Number, isNaN, encodeURIComponent, setTimeout, clearTimeout,
      FB_URL: "https://db.example/honomi", TENANT_IDB_SUFFIX: "", writePolicy: "full", viewerMode: false, window: { addEventListener() {} }, document: { hidden: false, addEventListener() {}, querySelector() { return null; } }, showPaidLeaveForm: false, records: [], _lsSet() {}, TLS: { getItem: () => null, setItem() {}, removeItem() {} }, indexedDB: undefined,
      authFetch: (url, o) => { calls.push({ url, method: (o && o.method) || "GET", body: o && o.body }); return Promise.resolve({ ok: true, status: 200, json: async () => (/\/type\.json$/.test(url) ? (calls.__parentGone ? null : "clockIn") : (calls.__exists ? { s: 0 } : null)) }); },
      mdocFacilityOn: (f) => f === FAC, mdocScheduleSync: (d) => calls.push({ sync: d }), mdocSyncDaysFor: () => 2, render() {},
    };
    vm.createContext(ctx);
    vm.runInContext(OB, ctx);
    vm.runInContext("var __po=function(){return punchOutbox;};var __set=function(k,v){punchOutbox[k]=v;};", ctx);
    const parent = ctx._punchOutboxNormalize({ eventId: "EV1", rec: { id: "EV1", staff: "山田", type: "clockIn", date: D, timestamp: at(D, 6).toISOString() }, state: "pending", retryCount: 0 });
    const temp = ctx._punchOutboxNormalize({ eventId: "EV1~t", kind: "mdocTemp", parentId: "EV1", fac: FAC, value: { s: 0, d: [], at: "x" }, rec: { timestamp: at(D, 6).toISOString(), date: D }, state: "pending", retryCount: 0 });
    check("付属のエントリは正規化で kind・parentId・値を保つ（再起動後も再送できる）", temp && temp.kind === "mdocTemp" && temp.parentId === "EV1" && temp.value.s === 0 && temp.fac === FAC);
    check("値の無い付属のエントリは捨てる", ctx._punchOutboxNormalize({ eventId: "x~t", kind: "mdocTemp", parentId: "x", rec: { timestamp: "t" } }) === null);
    ctx.__set("EV1", parent); ctx.__set("EV1~t", temp);
    check("出勤が未送信の間は温度を送らない（出勤の無いノードに温度だけを作らない）", ctx._punchOutboxDue(temp, Date.now()) === false && ctx._punchOutboxDue(parent, Date.now()) === true);
    temp.retryCount = 99; parent.retryCount = 99; // 警告が出る状態にして件数を見る
    { const w = ctx.punchOutboxWarning(); check("未送信の警告（打刻の件数）に温度は数えない", !!w && w.count === 1, JSON.stringify(w)); }
    temp.retryCount = 0; parent.retryCount = 0;
    const merged = ctx.punchOutboxMergeInto([]);
    check("合流: 温度を打刻として積まない（出勤だけが積まれる）", merged.length === 1 && merged[0].id === "EV1");
    await ctx.punchOutboxFlush("punch");
    await new Promise((r) => setTimeout(r, 80));
    check("出勤を送った回の後に、続けて温度を送る（次の契機を待たない）", calls.filter((x) => x.method === "PUT").length === 2);
    const puts = calls.filter((x) => x.method === "PUT");
    check("出勤を先に送り、届いた後に温度を mdoc/temp だけへ PUT", puts.length === 2 && /\/tc5_records\/EV1\.json$/.test(puts[0].url) && /\/tc5_records\/EV1\/mdoc\/temp\.json$/.test(puts[1].url));
    check("温度の PUT の本文は温度だけ（出勤の他の項目を送らない）", JSON.parse(puts[1].body).s === 0 && !("staff" in JSON.parse(puts[1].body)));
    check("温度が届いたら月次書類へ転記を頼む", calls.some((x) => x.sync === 2));
    check("送れた付属のエントリは消える", !ctx.__po()["EV1~t"] && !ctx.__po()["EV1"]);
    // サーバから取り直した記録への重ね合わせ（未送信の温度だけ）
    ctx.__set("EV2~t", ctx._punchOutboxNormalize({ eventId: "EV2~t", kind: "mdocTemp", parentId: "EV2", fac: FAC, value: { s: 0, d: [], at: "y" }, rec: { timestamp: at(D, 7).toISOString(), date: D }, state: "pending", retryCount: 1, lastAttemptAt: new Date().toISOString(), lastError: "network" }));
    const srv = [{ id: "EV2", staff: "佐藤", type: "clockIn", date: D, mdoc: { f: FAC, hyg: { a: "ok" } } }];
    ctx.punchOutboxMergeInto(srv);
    check("合流: 未送信の温度はサーバの出勤記録の表示に重ねる（衛生の回答は残す）", srv.length === 1 && srv[0].mdoc.temp && srv[0].mdoc.temp.at === "y" && srv[0].mdoc.hyg.a === "ok");
    // 再送: 2回目以降は存在確認し、あれば上書きしない（温度の重複・上書きを防ぐ）
    calls.length = 0; calls.__exists = true;
    const r2 = await ctx._punchOutboxSendOne(ctx.__po()["EV2~t"], true);
    check("温度の再送は存在確認し、既にあれば PUT しない", r2.ok && r2.already && calls.every((x) => x.method === "GET") && /\/EV2\/mdoc\/temp\.json$/.test(calls[0].url));
    calls.length = 0; calls.__exists = false; calls.__parentGone = true;
    const r3 = await ctx._punchOutboxSendOne(ctx.__po()["EV2~t"], true);
    check("温度の再送で出勤のノードが無ければ送らずに終える（温度だけのノードを作らない）", r3.ok && r3.dropped && calls.every((x) => x.method === "GET") && calls.some((x) => /\/EV2\/type\.json$/.test(x.url)));
    calls.length = 0; calls.__parentGone = false;
    const r4 = await ctx._punchOutboxSendOne(ctx.__po()["EV2~t"], true);
    check("温度の再送で出勤があり温度が無ければ PUT する", r4.ok && !r4.already && calls.filter((x) => x.method === "PUT").length === 1);
    calls.length = 0;
    const r5 = await ctx._punchOutboxSendOne(ctx.__po()["EV2~t"], false);
    check("温度の初回送信は確認なしで PUT 1回だけ", r5.ok && calls.length === 1 && calls[0].method === "PUT");
    // 通信断: 出勤が届かない間は温度を送らず、温度の送信が失敗しても続けて送り直さない（連打しない）
    calls.length = 0;
    const realFetch = ctx.authFetch;
    ctx.authFetch = (url, o) => { calls.push({ url, method: (o && o.method) || "GET" }); return Promise.reject(new Error("offline")); };
    for (const k of Object.keys(ctx.__po())) delete ctx.__po()[k];
    ctx.__set("EV5", ctx._punchOutboxNormalize({ eventId: "EV5", rec: { id: "EV5", staff: "山田", type: "clockIn", date: D, timestamp: at(D, 9).toISOString(), mdoc: { f: FAC, hyg: { a: "ok" } } }, state: "pending", retryCount: 0 }));
    ctx.__set("EV5~t", ctx._punchOutboxNormalize({ eventId: "EV5~t", kind: "mdocTemp", parentId: "EV5", fac: FAC, value: { s: 0, d: [], at: "z" }, rec: { timestamp: at(D, 9).toISOString(), date: D }, state: "pending", retryCount: 0 }));
    await ctx.punchOutboxFlush("punch");
    await new Promise((r) => setTimeout(r, 80));
    check("通信断: 出勤が届かない間は温度を送らない", calls.length === 1 && /\/EV5\.json$/.test(calls[0].url) && !!ctx.__po()["EV5~t"] && ctx.__po()["EV5~t"].retryCount === 0);
    // 出勤が届いた後、温度だけが通信断で失敗 → この回では送り直さない
    ctx.authFetch = (url, o) => { const m = (o && o.method) || "GET"; calls.push({ url, method: m }); return /mdoc\/temp/.test(url) ? Promise.reject(new Error("offline")) : realFetch(url, o); };
    ctx.__po()["EV5"].lastAttemptAt = new Date(0).toISOString(); // 再送の待ち時間が過ぎた
    calls.length = 0;
    await ctx.punchOutboxFlush("online");
    await new Promise((r) => setTimeout(r, 120));
    const tempTries = calls.filter((x) => /mdoc\/temp/.test(x.url)).length;
    check("通信が戻ると出勤の後に温度を送る", !ctx.__po()["EV5"] && tempTries >= 1);
    check("温度の送信が通信断で失敗しても続けて送り直さない（失敗の連打にならない）", tempTries === 1 && ctx.__po()["EV5~t"] && ctx.__po()["EV5~t"].retryCount === 1, String(tempTries));
    ctx.authFetch = realFetch;
    // 転記の依頼は回答を含む送信のときだけ（施設だけの mdoc では空振りさせない）
    calls.length = 0;
    ctx.__set("EV3", ctx._punchOutboxNormalize({ eventId: "EV3", rec: { id: "EV3", staff: "佐藤", type: "clockIn", date: D, timestamp: at(D, 8).toISOString(), mdoc: { f: FAC, sid: "E2" } }, state: "pending", retryCount: 0 }));
    ctx.__set("EV4", ctx._punchOutboxNormalize({ eventId: "EV4", rec: { id: "EV4", staff: "鈴木", type: "clockIn", date: D, timestamp: at(D, 8, 5).toISOString() }, state: "pending", retryCount: 0 }));
    await ctx.punchOutboxFlush("punch");
    check("回答の無い出勤（施設だけの mdoc・mdoc なし）の送信では転記を頼まない", calls.filter((x) => x.method === "PUT").length >= 2 && !calls.some((x) => x.sync));
  }
  {
    // _execPunch の順序（ソース上の確認）: 確認 → 二重打刻の再確認 → 端末保存 → 画面 → 送信 → 打刻後の温度（出勤の送信は止めない）
    const EP = fnSrc("async function _execPunch(type,d,meal){", "function doPunch(type){");
    const iCollect = EP.indexOf("await mdocCollect(_mdPlan)"), iDup = EP.indexOf("var _mdDup"),
      iCommit = EP.indexOf("await punchOutboxCommit(nr)"), iPush = EP.indexOf("records.push(nr)"), iFlush = EP.indexOf('punchOutboxFlush("punch")'),
      iAfter = EP.indexOf("mdocAfterClockIn(_mdPost,nr)");
    check("出勤: 確認 → 二重打刻の再確認 → 端末保存 → 画面 → 送信 → 朝の温度 の順", iCollect > 0 && iCollect < iDup && iDup < iCommit && iCommit < iPush && iPush < iFlush && iFlush < iAfter);
    check("出勤の送信を止める仕組みが無い（朝出勤確認で未出勤と誤らない）", !/_mdocHold|mdocHeld/.test(html));
    check("打刻後の温度は待たない（await しない）", !/await\s+mdocAfterClockIn/.test(EP));
    check("朝の温度を後で聞くのは出勤で slot 0 のときだけ", /if\(type==="clockIn"&&_mdPlan\.slot===0\)_mdPost=_mdPlan;/.test(EP));
    check("回答の無い出勤には mdoc を付けない（朝の温度を後で記録する出勤だけ施設を持たせる）", /if\(_md\.hyg\|\|_md\.temp\|\|_md\.hozon\|\|_mdPost\)nr\.mdoc=_md;/.test(EP));
    const zs = /strip\.id="facecam-strip";[\s\S]{0,400}?z-index:(\d+);/.exec(html), zo = /\.mdoc-ov\{[^}]*z-index:(\d+);/.exec(html);
    check("顔撮影の開示表示は確認画面（.mdoc-ov）より前面", !!(zs && zo && Number(zs[1]) > Number(zo[1])), zs && zo ? zs[1] + " vs " + zo[1] : "not found");
    check("自動更新の再読み込みは確認画面（.mdoc-ov）の表示中は待つ", /function _appOverlayOpen\(\)\{[^}]*?if\(document\.querySelector\("\.mdoc-ov"\)\)return true;/.test(html) && /if\(_appOverlayOpen\(\)\)return "modal";/.test(html));
    check("二重打刻の見直しは mdocDupPunch を使う", /var _mdDup=mdocDupPunch\(type,_mdName,nr\.date,_mdFn\);/.test(EP));
  }
  {
    // 「問題あり」の後に開き直した出勤（聞かずに ng を記録）でも、朝の温度は確定後に聞く
    const c = uiClient();
    c.__store["mdoc.ng." + D + ".山田"] = JSON.stringify(Date.now());
    const plan = c.mdocPlan("clockIn", "山田", FAC, at(D, 6));
    const md = await c.mdocCollect(plan);
    check("問題ありの後の出勤: 画面を出さずに hyg ng を返し、朝の温度は後で聞く（slot 0）", plan.hygNg && md.hyg && md.hyg.a === "ng" && md.temp === undefined && !c.__dom.open() && plan.slot === 0);
  }
  {
    // 二重打刻の見直し（実際の判定）
    const FOC = fnSrc("function findOpenClockInAcrossFacilities(staff,date){", "// ===== ストレージ =====");
    const mk = (recs) => { const c = uiClient({ records: recs }); vm.runInContext(FOC, c); return c; };
    let c = mk([rec("山田", "clockIn", D, 7)]);
    check("二重打刻: 同じ施設の出勤が届いていれば止める", !!c.mdocDupPunch("clockIn", "山田", D, FAC));
    check("二重打刻: 別の人の出勤では止めない", c.mdocDupPunch("clockIn", "佐藤", D, FAC) === null);
    c = mk([rec("山田", "clockIn", D, 7, { facilityName: "ココラ", workFacility: "ココラ" })]);
    const d1 = c.mdocDupPunch("clockIn", "山田", D, FAC);
    check("二重打刻: 他施設で出勤中なら止める", !!d1 && d1.facilityName === "ココラ");
    c = mk([rec("山田", "clockIn", D, 7, { facilityName: "ココラ", workFacility: "ココラ" }), rec("山田", "clockOut", D, 9, { facilityName: "ココラ" })]);
    check("二重打刻: 他施設で退勤済みなら出勤できる（doPunch と同じ）", c.mdocDupPunch("clockIn", "山田", D, FAC) === null);
    check("二重打刻: その日の退勤は施設を問わず止める", !!c.mdocDupPunch("clockOut", "山田", D, FAC));
    c = mk([rec("山田", "clockIn", D, 7, { deleted: true })]);
    check("二重打刻: 削除された打刻は数えない", c.mdocDupPunch("clockIn", "山田", D, FAC) === null);
  }
  {
    // 退勤（最後の退勤者）: 温度 → 保存食を1つの画面で聞き、すべて答えてから回答を返す。送信停止はしない
    const c = uiClient({ records: [rec("山田", "clockIn", D, 7)] });
    c.__store["mdoc.dev." + FAC] = JSON.stringify({ at: Date.now(), devices: DEVS, last: null });
    const plan = c.mdocPlan("clockOut", "山田", FAC, at(D, 17));
    check("退勤（最後）: 夕方の温度と保存食を聞く", plan && plan.slot === 2 && plan.hozon === true && !plan.post);
    let out = "pending";
    const pr = c.mdocCollect(plan).then((v) => { out = v; });
    check("退勤: 温度の画面（記録して退勤ではなく次へ）", !!c.__dom.find("次へ") && !/出勤しました/.test(c.__dom.document.body.textContent));
    const ins = c.__dom.inputs(); ins[0].value = "4"; ins[0].oninput(); ins[1].value = "19"; ins[1].oninput();
    c.__dom.find("次へ").onclick();
    await tick();
    check("退勤: 温度の後もまだ打刻しない（保存食の回答待ち）", out === "pending" && !!c.__dom.find("はい"));
    c.__dom.find("はい").onclick();
    await pr;
    check("退勤: すべて答えると温度と保存食がそろって返る", out && out.temp && out.temp.s === 2 && out.hozon && out.hozon.a === "yes" && !c.__dom.open());
    const c2 = uiClient({ records: [rec("山田", "clockIn", D, 7)] });
    c2.__store["mdoc.dev." + FAC] = JSON.stringify({ at: Date.now(), devices: DEVS, last: null });
    const pr2 = c2.mdocCollect(c2.mdocPlan("clockOut", "山田", FAC, at(D, 17)));
    c2.__dom.find("やめる").onclick();
    check("退勤: 「やめる」は打刻しない（null）", (await pr2) === null);
    check("打刻後の温度の画面は開いてから一定時間で閉じる（操作で延びない）", /if\(plan\.post\)idleTimer=setTimeout\(function\(\)\{finish\(null\);\},MDOC_POST_TEMP_IDLE_MS\);/.test(MDOC) && !/addEventListener\("input",idle/.test(MDOC));
    check("退勤は従来どおり確認画面の中で温度・保存食を聞き、そろってから端末保存する",/var wantTemp=plan\.slot!==null&&\(plan\.type!=="clockIn"\|\|!!plan\.post\);/.test(MDOC));
  }
})().catch((e) => { check("出勤の確定と打刻後の温度のテストが例外なく終わる", false, String(e && e.stack)); });

console.log("■ 前回の温度（手元の打刻とサーバの最後の記録の新しい方）");
{
  const devA = "11111111-1111-4111-8111-111111111111";
  const recs = [rec("山田", "clockIn", D, 6, { mdoc: { f: FAC, temp: { s: 0, d: [{ id: devA, k: "r", n: "冷蔵庫①", o: 0, v: 3.5 }] } } })];
  const c = makeClient({ records: recs });
  check("手元の打刻が新しければそれを使う", c.mdocLastTemps(FAC, { last: { at: "2026-10-08T09:00:00Z", devs: [{ id: devA, v: 9 }] } })[devA] === 3.5);
  check("サーバの記録が新しければそれを使う", c.mdocLastTemps(FAC, { last: { at: "2026-10-09T23:00:00Z", devs: [{ id: devA, v: 5 }] } })[devA] === 5);
  check("他の施設の記録は使わない", c.mdocLastTemps("ココラ", null)[devA] === undefined);
}

console.log("■ 穂乃味以外・テスト画面では何もしない（判定・通信・端末保存なし）");
(async () => {
  for (const [label, o] of [["マンテール", { tenant: "mantel" }], ["スタッフテスト・デモ（端末保存なし）", { outbox: false }]]) {
    const c = makeClient(Object.assign({ facilityName: FAC }, o));
    const p1 = c.mdocPlan("clockIn", "山田", FAC, at(D, 6));
    const p2 = c.mdocPlan("clockOut", "山田", FAC, at(D, 18));
    c.mdocPrefetch(FAC);
    c.mdocStartup();
    c.mdocScheduleSync();
    await c.mdocLoadDevices(FAC, true);
    await new Promise((r) => setImmediate(r));
    check(label + ": 確認画面を出さない（判定は常に null）", p1 === null && p2 === null);
    check(label + ": /api/monthly-docs へ通信しない", c.__calls.fetch === 0, "fetch=" + c.__calls.fetch);
    check(label + ": 端末に何も保存しない", Object.keys(c.__store).length === 0);
  }
  {
    const c = makeClient({ facilityName: FAC });
    c.mdocStartup();
    await new Promise((r) => setImmediate(r));
    check("穂乃味は起動時に先読み・転記を行う（通信あり）", c.__calls.fetch >= 1);
  }

  console.log("■ 対象施設・施設ごとの開始日だけ（2026-10-09 ミュゲの泉・2026-10-18 ナナイロ・2026-10-20 他の5施設。一覧に無い施設は従来の打刻画面）");
  for (const OF of ["本社", "ミュゲ", ""]) {
    const c = makeClient({ facilityName: OF, records: [rec("山田", "clockIn", D, 6, { workFacility: OF, facilityName: OF })] });
    const p1 = c.mdocPlan("clockIn", "佐藤", OF, at(D, 6));
    const p2 = c.mdocPlan("clockOut", "山田", OF, at(D, 18));
    c.mdocPrefetch(OF);
    c.mdocStartup();
    await c.mdocLoadDevices(OF, true);
    await new Promise((r) => setImmediate(r));
    const lbl = "施設「" + (OF || "未設定") + "」";
    check(lbl + ": 確認画面を出さない", p1 === null && p2 === null);
    check(lbl + ": /api/monthly-docs へ通信しない・端末に保存しない", c.__calls.fetch === 0 && Object.keys(c.__store).length === 0, "fetch=" + c.__calls.fetch);
  }
  {
    // 個人のスマホ（施設リンクなし）でも、打刻の施設（所属・選んだ出勤先）がミュゲの泉なら聞く・先読みする（施設で限定し、端末では限定しない）
    const c = makeClient({ facilityName: "" });
    const p = c.mdocPlan("clockIn", "山田", FAC, at(D, 6));
    c.mdocPrefetch(FAC);
    c.mdocStartup();
    await new Promise((r) => setImmediate(r));
    check("個人スマホでミュゲの泉の打刻は聞き、測定対象を先読みする（起動時の転記はしない）", p && p.hyg === true && c.__calls.fetch === 1, "fetch=" + c.__calls.fetch);
  }
  {
    const c = makeClient();
    check("ミュゲの泉でも 2026-10-08 以前の打刻では聞かない", c.mdocPlan("clockIn", "山田", FAC, at("2026-10-08", 6)) === null && c.mdocPlan("clockOut", "山田", FAC, at("2026-10-08", 18)) === null);
    const p = c.mdocPlan("clockIn", "山田", FAC, at("2026-10-09", 6));
    check("ミュゲの泉の 2026-10-09 の出勤は聞く", p && p.hyg === true);
    const pn = c.mdocPlan("clockIn", "山田", "ナナイロ", at("2026-10-09", 6));
    check("ナナイロは 2026-10-09 以降の出勤で聞く", pn && pn.hyg === true);
    for (const NF of ["ココラ", "ハーベスト", "ミュゲ貝塚", "ミュゲ春木", "ハルイロ"]) {
      const cc = makeClient({ facilityName: NF });
      const before = cc.mdocPlan("clockIn", "山田", NF, at("2026-10-19", 6)) === null && cc.mdocPlan("clockOut", "山田", NF, at("2026-10-19", 18)) === null;
      const p20 = cc.mdocPlan("clockIn", "山田", NF, at("2026-10-20", 6));
      check("施設「" + NF + "」: 2026-10-19 までは聞かず、2026-10-20 の出勤から聞く", before && p20 && p20.hyg === true && p20.slot === 0);
    }
  }
  {
    // 2026-10-21 ユーザー指示: ココラの松本香織さんには温度を聞かない（衛生・保存食は聞く。他の人・他施設は従来どおり）
    const NF = "ココラ", DK = "2026-10-21";
    const cc = makeClient({ facilityName: NF });
    const pin = cc.mdocPlan("clockIn", "松本 香織", NF, at(DK, 6));
    check("ココラの松本香織さんの出勤: 衛生は聞き、朝の温度は聞かない", pin && pin.hyg === true && pin.slot === null);
    const pin2 = cc.mdocPlan("clockIn", "山田", NF, at(DK, 7));
    check("ココラの他の人の出勤では朝の温度を聞く", pin2 && pin2.slot === 0);
    const cl = makeClient({ facilityName: NF, records: [rec("松本香織", "clockIn", DK, 9, { facilityName: NF, workFacility: NF, mdoc: { f: NF, hyg: { a: "ok" } } })] });
    const pout = cl.mdocPlan("clockOut", "松本香織", NF, at(DK, 18));
    check("ココラの松本香織さんが最後の退勤者: 保存食は聞き、夕方の温度は聞かない", pout && pout.hozon === true && pout.slot === null);
    const cm = makeClient({ facilityName: FAC });
    const pm = cm.mdocPlan("clockIn", "松本香織", FAC, at(DK, 6));
    check("ココラ以外の施設では同じ氏名でも温度を聞く", pm && pm.slot === 0);
  }
  {
    const MD0 = require(path.join(ROOT, "api/_lib/monthly-docs.js"));
    const SRV_FAC = JSON.stringify(MD0.ENABLED_FACILITIES);
    const c = makeClient();
    check("画面とサーバの対象施設・開始日が同じ", JSON.stringify(Array.from(c.MDOC_FACILITIES)) === SRV_FAC && c.MDOC_START_DATE === MD0.START_DATE && JSON.stringify(c.MDOC_FACILITY_FROM) === JSON.stringify(MD0.FACILITY_FROM), SRV_FAC);
    const T0 = require(path.join(ROOT, "api/_lib/tenant.js"));
    const hon = /honomi:\{[\s\S]*?features:\{([^}]*)\}/.exec(html);
    check("穂乃味の monthlyDocs は画面・API の2か所とも有効", !!hon && /monthlyDocs:true/.test(hon[1]) && T0.TENANTS.honomi.features.monthlyDocs === true && T0.TENANTS.mantel.features.monthlyDocs === false);
  }

  console.log("■ 勤務区分（開け・日中・閉め・通し・間抜け）による温度・保存食の判定");
  {
    const DK = "2026-10-22";
    const ST = (name, types) => ({ name: name, shiftTypes: types });
    const mk = (records, staff) => { const c = makeClient({ records: records || [], facilityName: FAC }); c.staffList = staff; return c; };
    const r = (staff, type, hh, extra) => rec(staff, type, DK, hh, extra);
    const staff = [ST("開け", ["open"]), ST("日中", ["day"]), ST("閉め", ["close"]), ST("閉め2", ["close"]), ST("通し", ["full"]),
      ST("間抜け", ["split"]), ST("開け閉め", ["open", "close"]), { name: "未登録" }, { name: "未登録2" }];
    {
      const c = mk([], staff);
      check("開けの人の出勤（12時前）は朝の温度を聞く", c.mdocPlan("clockIn", "開け", FAC, at(DK, 6)).slot === 0);
      check("通し・間抜けの人の出勤も朝の温度を聞く", c.mdocPlan("clockIn", "通し", FAC, at(DK, 6)).slot === 0 && c.mdocPlan("clockIn", "間抜け", FAC, at(DK, 6)).slot === 0);
      const pd = c.mdocPlan("clockIn", "日中", FAC, at(DK, 9)), pc = c.mdocPlan("clockIn", "閉め", FAC, at(DK, 10));
      check("日中・閉めだけの人の出勤は朝の温度を聞かない（衛生は聞く）", pd.slot === null && pd.hyg === true && pc.slot === null && pc.hyg === true);
      check("未登録の人の出勤は従来どおり朝の温度を聞く", c.mdocPlan("clockIn", "未登録", FAC, at(DK, 6)).slot === 0);
    }
    {
      const c0 = mk([r("開け", "clockIn", 6)], staff);
      const p0 = c0.mdocPlan("clockOut", "開け", FAC, at(DK, 13));
      check("開けだけの人の退勤は日中の温度（保存食は聞かない）", p0 && p0.slot === 1 && p0.hozon === false);
      const c = mk([r("開け", "clockIn", 6), r("日中", "clockIn", 9)], staff);
      check("日中の人が勤務中なら、先に帰る開けの人には日中の温度を聞かない", c.mdocPlan("clockOut", "開け", FAC, at(DK, 13)) === null);
      const p2 = c.mdocPlan("clockOut", "日中", FAC, at(DK, 18));
      check("日中の人は17時以降の退勤でも日中の温度だけ", p2 && p2.slot === 1 && p2.hozon === false);
    }
    {
      // 開けの人が退勤を押し忘れていても、閉めの人の17時以降の退勤では夕方の温度と保存食を聞く
      const c = mk([r("開け", "clockIn", 6), r("閉め", "clockIn", 13)], staff);
      const p = c.mdocPlan("clockOut", "閉め", FAC, at(DK, 18));
      check("閉めの人の17時以降の退勤: 開けだけの人の勤務中（押し忘れ）は数えず、夕方の温度と保存食", p && p.slot === 2 && p.hozon === true);
      const p16 = mk([r("閉め", "clockIn", 13)], staff).mdocPlan("clockOut", "閉め", FAC, at(DK, 16, 30));
      check("既知の弱点: 17時より前は開けの人の勤務中（押し忘れ）も数え、閉めの人に日中の温度を聞かない", c.mdocPlan("clockOut", "閉め", FAC, at(DK, 16, 30)) === null);
      check("閉めの人の17時より前の退勤は日中の温度（保存食は聞かない）", p16 && p16.slot === 1 && p16.hozon === false);
    }
    {
      const c = mk([r("閉め", "clockIn", 13), r("閉め2", "clockIn", 14)], staff);
      check("閉めの人がまだ勤務中なら、先に帰る閉めの人には夕方の温度・保存食を聞かない", c.mdocPlan("clockOut", "閉め", FAC, at(DK, 17, 30)) === null);
      const c2 = mk([r("閉め", "clockIn", 13), r("未登録", "clockIn", 14)], staff);
      check("未登録の人（午後から）が勤務中なら閉めの人にも聞かない", c2.mdocPlan("clockOut", "閉め", FAC, at(DK, 18)) === null);
      const c3 = mk([r("閉め", "clockIn", 13), r("未登録", "clockIn", 8)], staff);
      const p3 = c3.mdocPlan("clockOut", "閉め", FAC, at(DK, 18));
      check("未登録の朝からの人の勤務中は従来どおり押し忘れとみなし、閉めの人に聞く", p3 && p3.slot === 2 && p3.hozon === true);
    }
    {
      // 2026-11-16 ユーザー指示（ミュゲ貝塚 11/14・11/15）: 全区分が登録済みの朝からの人が自分のスマホで退勤し、
      // 施設端末に届いていなくても、17時以降の閉めの人の退勤では夕方の温度と保存食を聞く
      const all = ["open", "day", "close", "full", "split"];
      const st3 = staff.concat([ST("全部", all)]);
      const c = mk([r("全部", "clockIn", 5), r("閉め", "clockIn", 14)], st3);
      const p = c.mdocPlan("clockOut", "閉め", FAC, at(DK, 18));
      check("登録済み（閉め・通しあり）の朝からの人の勤務中も17時以降は押し忘れとみなし、閉めの人に聞く", p && p.slot === 2 && p.hozon === true);
      check("17時より前は従来どおり: 日中の入った朝からの人が勤務中なら閉めの人には何も聞かない", c.mdocPlan("clockOut", "閉め", FAC, at(DK, 16, 30)) === null);
      check("午後から出勤した登録済みの閉めの人の勤務中は従来どおり数える", mk([r("閉め2", "clockIn", 13), r("閉め", "clockIn", 14)], st3).mdocPlan("clockOut", "閉め", FAC, at(DK, 18)) === null);
      // 朝から最後まで残る日: 先に帰った閉めの人の「はい」の後も、本人の退勤で保存食を聞く（夕方の温度は記録済み）
      const c2 = mk([r("全部", "clockIn", 5), r("閉め", "clockIn", 14),
        r("閉め", "clockOut", 18, { mdoc: { f: FAC, hozon: { a: "yes" }, temp: { s: 2, d: [] } } })], st3);
      const p2 = c2.mdocPlan("clockOut", "全部", FAC, at(DK, 19));
      check("朝から最後まで残った登録済みの人の退勤でも保存食を聞く", p2 && p2.hozon === true && p2.slot !== 2);
    }
    {
      const c = mk([r("通し", "clockIn", 6)], staff);
      const p = c.mdocPlan("clockOut", "通し", FAC, at(DK, 19));
      check("通しの人が最後に退勤: 夕方の温度と保存食", p && p.slot === 2 && p.hozon === true);
      const c2 = mk([r("開け閉め", "clockIn", 6)], staff);
      const p2 = c2.mdocPlan("clockOut", "開け閉め", FAC, at(DK, 12));
      check("開けと閉めの両方の人が昼に退勤: 日中の温度", p2 && p2.slot === 1 && p2.hozon === false);
    }
    {
      // 2026-11-06 ユーザー指示: 日中が入っている人が勤務中なら、先に帰る人には日中の温度を聞かない（ミュゲの泉 谷口 7-9・小山 9-14）
      const all = ["open", "day", "close", "full", "split"];
      const st2 = staff.concat([ST("谷口", all), ST("小山", ["day", "close"])]);
      const c = mk([r("谷口", "clockIn", 7), r("小山", "clockIn", 9)], st2);
      check("日中＋閉めの人が勤務中なら、9時に帰る人に日中の温度を聞かない", c.mdocPlan("clockOut", "谷口", FAC, at(DK, 9)) === null);
      const c2 = mk([r("谷口", "clockIn", 7), r("小山", "clockIn", 9), r("谷口", "clockOut", 9)], st2);
      const pk = c2.mdocPlan("clockOut", "小山", FAC, at(DK, 14));
      check("残った日中＋閉めの人の17時より前の退勤で日中の温度を聞く", pk && pk.slot === 1 && pk.hozon === false);
      const c3 = mk([r("谷口", "clockIn", 7), r("閉め", "clockIn", 9)], st2);
      check("日中の無い閉めの人しか勤務中でなければ、先に帰る人に日中の温度を聞く", c3.mdocPlan("clockOut", "谷口", FAC, at(DK, 9)).slot === 1);
      const c4 = mk([r("谷口", "clockIn", 7), r("未登録", "clockIn", 9)], st2);
      check("未登録の人しか勤務中でなければ、先に帰る人に日中の温度を聞く", c4.mdocPlan("clockOut", "谷口", FAC, at(DK, 9)).slot === 1);
      const c5 = mk([r("開け", "clockIn", 6), r("日中", "clockIn", 8)], staff);
      const p5 = c5.mdocPlan("clockOut", "開け", FAC, at(DK, 17, 10));
      check("17時以降は朝からの日中の人の勤務中（押し忘れ）を数えず日中の温度を聞く", p5 && p5.slot === 1);
      const c6 = mk([r("谷口", "clockIn", 7), r("小山", "clockIn", 9, { workFacility: "ココラ", facilityName: "ココラ" })], st2);
      const p6 = c6.mdocPlan("clockOut", "谷口", FAC, at(DK, 9));
      check("別の施設で勤務中の日中の人は数えない", p6 && p6.slot === 1);
    }
    {
      // 2026-11-27 ユーザー指示: 応援の人（所属施設がこの施設でない人）は日中を任せる人に数えない
      // 2026-12-16 社長指示: ただしミュゲの泉の谷口さんは応援でも任せる相手に数える（個人の例外）
      const all = ["open", "day", "close", "full", "split"];
      const LOC = (name, types, loc) => ({ name: name, shiftTypes: types, location: loc });
      const st = [LOC("松本", ["open", "day"], FAC), LOC("谷口", all, "ナナイロ"), LOC("谷口 清", all, "ナナイロ"),
        LOC("応援", all, "ナナイロ"), LOC("小山", ["day", "close"], FAC)];
      const c1 = mk([r("松本", "clockIn", 7), r("谷口", "clockIn", 7)], st);
      check("泉で応援の谷口さんが勤務中なら、先に帰る人に日中を聞かない", c1.mdocPlan("clockOut", "松本", FAC, at(DK, 9)) === null);
      const c1b = mk([r("松本", "clockIn", 7), r("谷口 清", "clockIn", 7)], st);
      check("谷口さんの氏名に名・空白が入っていても同じ（姓の先頭一致）", c1b.mdocPlan("clockOut", "松本", FAC, at(DK, 9)) === null);
      const c1c = mk([r("松本", "clockIn", 7), r("谷口", "clockIn", 7), r("松本", "clockOut", 9)], st);
      const pt = c1c.mdocPlan("clockOut", "谷口", FAC, at(DK, 11));
      check("残った谷口さんの退勤で日中の温度を聞く", pt && pt.slot === 1);
      const c2 = mk([r("松本", "clockIn", 7), r("応援", "clockIn", 7)], st);
      const p2 = c2.mdocPlan("clockOut", "松本", FAC, at(DK, 9));
      check("ほかの応援の人は今までどおり数えない（先に帰る人に日中を聞く）", p2 && p2.slot === 1);
      const c3 = mk([r("松本", "clockIn", 7), r("小山", "clockIn", 7)], st);
      check("所属がこの施設の日中の人は今までどおり数える", c3.mdocPlan("clockOut", "松本", FAC, at(DK, 9)) === null);
      const NANA = "ナナイロ";
      const stN = [LOC("茂野", ["open", "day"], NANA), LOC("谷村", all, "ミュゲ春木"), LOC("谷口", all, "ミュゲの泉")];
      const rn = (staff, type, hh) => r(staff, type, hh, { facilityName: NANA, workFacility: type === "clockIn" ? NANA : undefined });
      const cN = mk([rn("茂野", "clockIn", 7), rn("谷村", "clockIn", 8)], stN);
      const pN = cN.mdocPlan("clockOut", "茂野", NANA, at(DK, 10));
      check("ナナイロで応援の谷村さんが勤務中でも、先に帰る人に日中を聞く（11/27 のまま）", pN && pN.slot === 1);
      const cN2 = mk([rn("茂野", "clockIn", 7), rn("谷口", "clockIn", 8)], stN);
      const pN2 = cN2.mdocPlan("clockOut", "茂野", NANA, at(DK, 10));
      check("谷口さんの例外はミュゲの泉だけ（他施設へ応援の谷口さんは数えない）", pN2 && pN2.slot === 1);
    }
    {
      const c = mk([r("間抜け", "clockIn", 6)], staff);
      const pb = c.mdocPlan("breakStart", "間抜け", FAC, at(DK, 12));
      check("間抜けの人の休憩開始: 日中の温度を聞く（衛生・保存食は聞かない）", pb && pb.slot === 1 && pb.hyg === false && pb.hozon === false);
      const c2 = mk([r("間抜け", "clockIn", 6), r("開け", "clockOut", 11, { mdoc: { f: FAC, temp: { s: 1, d: [] } } })], staff);
      check("日中の温度が記録済みなら休憩開始では聞かない", c2.mdocPlan("breakStart", "間抜け", FAC, at(DK, 12)) === null);
      check("間抜け・通し以外（未登録を含む）の休憩開始では何も聞かない", c.mdocPlan("breakStart", "開け", FAC, at(DK, 12)) === null && c.mdocPlan("breakStart", "未登録", FAC, at(DK, 12)) === null && c.mdocPlan("breakStart", "閉め", FAC, at(DK, 12)) === null && c.mdocPlan("breakStart", "日中", FAC, at(DK, 12)) === null);
      const ct = mk([r("通し", "clockIn", 6)], staff);
      const pt = ct.mdocPlan("breakStart", "通し", FAC, at(DK, 12));
      check("通しの人の休憩開始: 日中の温度を聞く（衛生・保存食は聞かない）", pt && pt.slot === 1 && pt.hyg === false && pt.hozon === false);
      check("通しの人も日中が記録済みなら休憩開始では聞かない", c2.mdocPlan("breakStart", "通し", FAC, at(DK, 12)) === null);
      const c3 = mk([r("間抜け", "clockIn", 6), r("間抜け", "breakStart", 12), r("間抜け", "breakEnd", 15)], staff);
      const po = c3.mdocPlan("clockOut", "間抜け", FAC, at(DK, 18, 30));
      check("間抜けの人の17時以降の退勤: 夕方の温度と保存食", po && po.slot === 2 && po.hozon === true);
    }
    {
      const nf = makeClient({ facilityName: "ココラ" }); nf.staffList = [ST("松本香織", ["split"])];
      check("温度を聞かないスタッフ（ココラの松本香織さん）は間抜けでも休憩開始で聞かない", nf.mdocPlan("breakStart", "松本香織", "ココラ", at(DK, 12)) === null);
      const nf2 = makeClient({ facilityName: "ココラ" }); nf2.staffList = [ST("松本香織", ["full"])];
      check("温度を聞かないスタッフ（ココラの松本香織さん）は通しでも休憩開始で聞かない", nf2.mdocPlan("breakStart", "松本香織", "ココラ", at(DK, 12)) === null);
    }
    {
      // 施設変更（移動元を出る前に押す）: 移動元の日中の温度を聞く。区分によらない
      const c = mk([r("開け", "clockIn", 6), r("未登録", "clockIn", 7)], staff);
      const pf = c.mdocPlan("facilityChange", "開け", FAC, at(DK, 13));
      check("施設変更: 移動元の日中の温度が未記録なら聞く（衛生・保存食は聞かない）", pf && pf.slot === 1 && pf.hyg === false && pf.hozon === false);
      check("施設変更: 区分が未登録・閉めの人にも聞く", c.mdocPlan("facilityChange", "未登録", FAC, at(DK, 13)).slot === 1 && c.mdocPlan("facilityChange", "閉め", FAC, at(DK, 13)).slot === 1);
      const c2 = mk([r("開け", "clockIn", 6), r("日中", "clockOut", 12, { mdoc: { f: FAC, temp: { s: 1, d: [] } } })], staff);
      check("施設変更: 移動元の日中の温度が記録済みなら何も聞かない", c2.mdocPlan("facilityChange", "開け", FAC, at(DK, 13)) === null);
      const nf = makeClient({ facilityName: "ココラ" }); nf.staffList = [ST("松本香織", ["open"])];
      check("施設変更: 温度を聞かないスタッフ（ココラの松本香織さん）には聞かない", nf.mdocPlan("facilityChange", "松本香織", "ココラ", at(DK, 13)) === null);
      const c3 = mk([r("開け", "clockIn", 6), r("開け", "breakStart", 12)], staff);
      check("施設変更の見直し: 休憩中なら止める", !!c3.mdocDupPunch("facilityChange", "開け", DK, FAC) && c.mdocDupPunch("facilityChange", "開け", DK, FAC) === null);
    }
    {
      const c = mk([r("間抜け", "clockIn", 6)], staff);
      check("休憩開始の見直し: 勤務中なら二重打刻ではない", c.mdocDupPunch("breakStart", "間抜け", DK, FAC) === null);
      const c2 = mk([r("間抜け", "clockIn", 6), r("間抜け", "breakStart", 12)], staff);
      check("休憩開始の見直し: すでに休憩中なら止める", !!c2.mdocDupPunch("breakStart", "間抜け", DK, FAC));
      const c3 = mk([r("間抜け", "clockIn", 6), r("間抜け", "clockOut", 12)], staff);
      check("休憩開始の見直し: 退勤済みなら止める", !!c3.mdocDupPunch("breakStart", "間抜け", DK, FAC));
    }
  }

  // ── サーバ側の検証 ───────────────────────────────────────
  console.log("■ サーバ: 打刻レコードの mdoc の検証");
  const MD = require(path.join(ROOT, "api/_lib/monthly-docs.js"));
  const master = { staff: new Map([["山田", "E001"], ["佐藤", ""]]), facilities: new Set([FAC, "ココラ"]) };
  const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";
  const R = (id, o) => Object.assign({ eventId: id, staff: "山田", type: "clockIn", date: D, timestamp: "2026-10-08T21:10:00.000Z", workFacility: FAC, facilityName: FAC, serverReceivedAt: 1791320000000 }, o);
  const recs = {
    ok1: R("ok1", { mdoc: { f: FAC, hyg: { a: "ok" }, temp: { s: 0, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 4.04 }, { id: U2, k: "f", n: "冷凍庫①", o: 0, v: -19 }] } } }),
    ok2: R("ok2", { type: "clockOut", workFacility: undefined, mdoc: { f: FAC, temp: { s: 2, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 5 }] }, hozon: { a: "yes", store: D, discard: "2026-09-24" } } }),
    nomdoc: R("nomdoc", {}),
    badkey: R("other", { mdoc: { f: FAC, hyg: { a: "ok" } } }),
    unknownStaff: R("unknownStaff", { staff: "知らない人", mdoc: { f: FAC, hyg: { a: "ok" } } }),
    unknownFac: R("unknownFac", { mdoc: { f: "架空施設", hyg: { a: "ok" } } }),
    otherFac: R("otherFac", { mdoc: { f: "ココラ", hyg: { a: "ok" } } }),
    hygOut: R("hygOut", { type: "clockOut", mdoc: { f: FAC, hyg: { a: "ok" } } }),
    tempSlot: R("tempSlot", { mdoc: { f: FAC, temp: { s: 2, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 4 }] } } }),
    tempUuid: R("tempUuid", { mdoc: { f: FAC, temp: { s: 0, d: [{ id: "x", k: "r", n: "冷蔵庫①", o: 0, v: 4 }] } } }),
    tempRange: R("tempRange", { mdoc: { f: FAC, temp: { s: 0, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 99 }] } } }),
    tempDup: R("tempDup", { mdoc: { f: FAC, temp: { s: 0, d: [{ id: U1, k: "r", n: "a", o: 0, v: 4 }, { id: U1, k: "r", n: "b", o: 1, v: 4 }] } } }),
    hozonDate: R("hozonDate", { type: "clockOut", workFacility: undefined, mdoc: { f: FAC, hozon: { a: "yes", store: D, discard: "2026-09-25" } } }),
    hozonIn: R("hozonIn", { mdoc: { f: FAC, hozon: { a: "yes", store: D, discard: "2026-09-24" } } }),
  };
  const { events, rejected } = MD.eventsFromRecords(recs, master);
  const ids = events.map((e) => e.event_id).sort();
  check("正しい回答だけを記録にする", JSON.stringify(ids) === JSON.stringify(["ok1:hyg", "ok1:temp", "ok2:hozon", "ok2:temp"]), ids.join(","));
  check("不正なものは数えて捨てる（11件）", rejected === 11, "rejected=" + rejected);
  const t = events.find((e) => e.event_id === "ok1:temp");
  check("温度は0.1℃に丸め、記録時点の機器名を持つ", t && t.payload.devs[0].v === 4 && t.payload.devs[0].n === "冷蔵庫①");
  {
    // 休憩開始（勤務区分「間抜け」）は日中の温度（slot 1）だけを受ける。施設はその日の本人の打刻に現れた施設
    const bs = {
      bin: R("bin", { workFacility: FAC, facilityName: FAC }),
      bok: R("bok", { type: "breakStart", workFacility: undefined, mdoc: { f: FAC, temp: { s: 1, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 5 }] } } }),
      bs2: R("bs2", { type: "breakStart", workFacility: undefined, mdoc: { f: FAC, temp: { s: 2, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 5 }] } } }),
      bhyg: R("bhyg", { type: "breakStart", workFacility: undefined, mdoc: { f: FAC, hyg: { a: "ok" } } }),
      bhz: R("bhz", { type: "breakStart", workFacility: undefined, mdoc: { f: FAC, hozon: { a: "yes", store: D, discard: "2026-09-24" } } }),
      fok: R("fok", { type: "facilityChange", workFacility: "ココラ", fromFacility: FAC, mdoc: { f: FAC, temp: { s: 1, d: [{ id: U2, k: "f", n: "冷凍庫①", o: 0, v: -18 }] } } }),
      fs2: R("fs2", { type: "facilityChange", workFacility: "ココラ", fromFacility: FAC, mdoc: { f: FAC, temp: { s: 2, d: [{ id: U2, k: "f", n: "冷凍庫①", o: 0, v: -18 }] } } }),
      fhz: R("fhz", { type: "facilityChange", workFacility: "ココラ", fromFacility: FAC, mdoc: { f: FAC, hozon: { a: "yes", store: D, discard: "2026-09-24" } } }),
      bend: R("bend", { type: "breakEnd", workFacility: undefined, mdoc: { f: FAC, temp: { s: 1, d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 5 }] } } }),
    };
    const rb = MD.eventsFromRecords(bs, master);
    const be = rb.events.find((e) => e.event_id === "bok:temp");
    check("サーバ: 休憩開始の日中の温度は受け、打刻の種類は breakStart のまま記録する", be && be.slot === 1 && be.punch_type === "breakStart", JSON.stringify(rb.events));
    const fe = rb.events.find((e) => e.event_id === "fok:temp");
    check("サーバ: 施設変更の移動元の日中の温度は受け、打刻の種類は facilityChange のまま記録する", fe && fe.slot === 1 && fe.facility === FAC && fe.punch_type === "facilityChange", JSON.stringify(rb.events));
    check("サーバ: 受けるのは休憩開始・施設変更の日中の温度の2件だけ", rb.events.length === 2, JSON.stringify(rb.events.map((e) => e.event_id)));
    check("サーバ: 休憩開始・施設変更の夕方の温度・衛生・保存食、休憩終了の回答は受けない", rb.rejected === 6, "rejected=" + rb.rejected);
  }
  {
    const r3 = MD.eventsFromRecords({ ta: R("ta", { mdoc: { f: FAC, temp: { s: 0, at: "2026-10-08T21:11:30.000Z", d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 4 }] } } }) }, master);
    check("出勤後に記録した温度は、温度を確定した時刻を記録日時にする", r3.events[0] && r3.events[0].recorded_at === "2026-10-08T21:11:30.000Z");
    const r4 = MD.eventsFromRecords({ tb: R("tb", { mdoc: { f: FAC, temp: { s: 0, at: "2026-10-01T00:00:00.000Z", d: [{ id: U1, k: "r", n: "冷蔵庫①", o: 0, v: 4 }] } } }) }, master);
    check("打刻より前など範囲外の確定時刻は使わない（打刻の時刻にする）", r4.events[0] && r4.events[0].recorded_at === "2026-10-08T21:10:00.000Z");
  }
  check("確認者・施設・対象日・記録日時・打刻の受信時刻を持つ",
    t && t.staff_name === "山田" && t.facility === FAC && t.target_date === D && t.recorded_at === "2026-10-08T21:10:00.000Z" && typeof t.punch_received_at === "string");
  const hz = events.find((e) => e.event_id === "ok2:hozon");
  check("確認した職員の社員番号を記録に持つ（帳票の表示は氏名）", t && t.payload.sid === "E001" && t.staff_name === "山田");
  {
    const bad = MD.eventsFromRecords({ x1: R("x1", { mdoc: { f: FAC, sid: "E999", hyg: { a: "ok" } } }) }, master);
    check("端末の社員番号が食い違っても記録は落とさず、従業員マスタの社員番号を記録する", bad.events.length === 1 && bad.events[0].payload.sid === "E001" && bad.rejected === 0);
  }
  check("保存食は保存日と廃棄日を持つ", hz && hz.payload.store === D && hz.payload.discard === "2026-09-24" && hz.answer === "yes");
  {
    // 応援勤務の人が自分のスマホ（施設リンクなし）で出勤先 X を選び、退勤時に X の温度と保存食に答えた
    const sup = {
      cin: R("cin", { staff: "佐藤", workFacility: FAC, facilityName: "ココラ", homeFacility: "ココラ" }),
      cout: R("cout", { staff: "佐藤", type: "clockOut", workFacility: undefined, facilityName: "ココラ",
        mdoc: { f: FAC, hozon: { a: "yes", store: D, discard: "2026-09-24" } } }),
      del: R("del", { staff: "佐藤", type: "clockOut", deleted: true, workFacility: undefined, facilityName: FAC,
        mdoc: { f: FAC, hozon: { a: "yes", store: D, discard: "2026-09-24" } } }),
      nofac: R("nofac", { workFacility: undefined, facilityName: undefined, homeFacility: undefined, mdoc: { f: FAC, hyg: { a: "ok" } } }),
    };
    const r2 = MD.eventsFromRecords(sup, master);
    check("退勤: その日の出勤先（応援先）の回答は受ける", r2.events.some((e) => e.event_id === "cout:hozon" && e.facility === FAC));
    check("管理者が削除した打刻は転記しない", !r2.events.some((e) => e.event_id.startsWith("del:")));
    check("施設の項目が無い打刻は受けない", !r2.events.some((e) => e.event_id.startsWith("nofac:")) && r2.rejected === 1, "rejected=" + r2.rejected);
  }
  {
    const scope = {
      other2: R("other2", { workFacility: "ココラ", facilityName: "ココラ", mdoc: { f: "ココラ", hyg: { a: "ok" } } }),
      cocora20: R("cocora20", { date: "2026-10-20", timestamp: "2026-10-19T21:10:00.000Z", workFacility: "ココラ", facilityName: "ココラ", mdoc: { f: "ココラ", hyg: { a: "ok" } } }),
      old: R("old", { date: "2026-10-08", mdoc: { f: FAC, hyg: { a: "ok" } } }),
      now: R("now", { mdoc: { f: FAC, hyg: { a: "ok" } } }),
    };
    const r5 = MD.eventsFromRecords(scope, master);
    check("サーバ: 施設の開始日より前（ココラの 2026-10-19 以前・2026-10-08 以前）の回答は転記せず、ココラの 2026-10-20 は転記する（不正には数えない）",
      r5.events.length === 2 && r5.events.some((e) => e.event_id === "now:hyg") && r5.events.some((e) => e.event_id === "cocora20:hyg" && e.facility === "ココラ") && r5.outOfScope === 2 && r5.rejected === 0, JSON.stringify(r5));
    let rng = null;
    const G0 = require(path.join(ROOT, "api/_lib/google.js"));
    const keep = [G0.dbGetRange, G0.dbGet];
    G0.dbGetRange = async (p, k, f, t) => { rng = [f, t]; return {}; };
    G0.dbGet = async () => null;
    await MD.syncRecent(7, Date.parse("2026-10-10T03:00:00Z"));
    check("サーバ: 転記の読み込みは 2026-10-09 より前を読まない", rng && rng[0] === "2026-10-09" && rng[1] === "2026-10-10", JSON.stringify(rng));
    [G0.dbGetRange, G0.dbGet] = keep;
  }
  check("廃棄日の計算（サーバ）", MD.hozonDiscardDate("2026-03-01") === "2026-02-14");
  check("日本時間の今日", MD.todayJst(Date.parse("2026-10-06T15:30:00Z")) === "2026-10-07");

  // ── API の入口 ─────────────────────────────────────────
  console.log("■ API: 穂乃味以外は入口で拒否し、DB に触れない");
  const G = require(path.join(ROOT, "api/_lib/google.js"));
  const S = require(path.join(ROOT, "api/_lib/secrets.js"));
  const touched = { db: 0, http: 0 };
  G.tenantActive = async () => true;
  G.verifyIdToken = async () => ({ sub: "anon-uid" });
  G.dbGet = async () => { touched.db++; return null; };
  G.dbGetRange = async () => { touched.db++; return {}; };
  G.dbPatch = async () => { touched.db++; };
  G.dbPut = async () => { touched.db++; };
  G.httpRequest = async () => { touched.http++; return { status: 200, body: {} }; };
  S.bumpAndCount = async () => { touched.db++; return 1; };
  const handler = require(path.join(ROOT, "api/monthly-docs.js"));
  function call(body) {
    return new Promise((resolve) => {
      const res = {
        code: 0, headers: {},
        setHeader(k, v) { this.headers[k] = v; },
        status(c) { this.code = c; return this; },
        json(b) { resolve({ code: this.code, body: b }); },
        end() { resolve({ code: this.code }); },
      };
      handler({ method: "POST", headers: { origin: "https://rsb79692-create.github.io", "content-type": "application/json" }, body: body }, res);
    });
  }
  let r = await call({ tenant: "mantel", idToken: "x".repeat(40), action: "sync" });
  check("マンテール: 403 feature_disabled", r.code === 403 && r.body && r.body.error === "feature_disabled", JSON.stringify(r));
  r = await call({ tenant: "mantel", idToken: "x".repeat(40), action: "devices", facility: FAC });
  check("マンテール: 測定対象も取れない（403）", r.code === 403);
  check("マンテール: RTDB・月次書類 DB・レート制限のいずれにも触れていない", touched.db === 0 && touched.http === 0, JSON.stringify(touched));
  r = await call({ tenant: "unknown", idToken: "x".repeat(40), action: "sync" });
  check("未知の会社: 拒否（穂乃味へ倒さない）", r.code >= 400 && r.code < 500 && touched.db === 0);
  // 会社設定の monthlyDocs が false の間は、穂乃味でも入口で止まる（2026-10-08 本番停止）
  const T = require(path.join(ROOT, "api/_lib/tenant.js"));
  const realFeature = T.feature;
  T.feature = (n) => (n === "monthlyDocs" ? false : realFeature(n));
  r = await call({ idToken: "x".repeat(40), action: "sync" });
  check("穂乃味: monthlyDocs が false なら 403 feature_disabled", r.code === 403 && r.body && r.body.error === "feature_disabled", JSON.stringify(r));
  r = await call({ idToken: "x".repeat(40), action: "devices", facility: FAC });
  check("穂乃味: monthlyDocs が false なら測定対象も取れず、DB に触れない", r.code === 403 && touched.db === 0 && touched.http === 0, JSON.stringify(touched));
  // 以下は monthlyDocs が true のときの入口の検査
  T.feature = (n) => (n === "monthlyDocs" ? true : realFeature(n));
  r = await call({ idToken: "x".repeat(40), action: "devices", facility: "本社" });
  check("穂乃味: 対象施設以外の測定対象は 403 facility_disabled で、DB に触れない", r.code === 403 && r.body && r.body.error === "facility_disabled" && touched.db === 0 && touched.http === 0, JSON.stringify(r) + JSON.stringify(touched));
  delete process.env.MDOC_SUPABASE_URL;
  r = await call({ idToken: "x".repeat(40), action: "sync" });
  check("穂乃味でも接続設定が無ければ 503（フェイルクローズ）", r.code === 503);
  r = await call({ idToken: "x".repeat(40), action: "write" });
  check("穂乃味: 未知の action は 400", r.code === 400);
  G.verifyIdToken = async () => { throw new Error("bad token"); };
  r = await call({ idToken: "x".repeat(40), action: "sync" });
  check("穂乃味: トークン不正は 401", r.code === 401);
  T.feature = realFeature;
  process.env.MDOC_SUPABASE_URL = "https://abcdefghijklmnop.supabase.co";
  process.env.MDOC_SUPABASE_KEY = "sb_secret_xxxxxxxx";
  process.env.MDOC_INGEST_KEY = "k".repeat(40);
  check("公開キー以外（sb_secret_）は使わない", MD.config() === null);
  process.env.MDOC_SUPABASE_KEY = "sb_publishable_xxxxxxxx";
  check("公開キー＋合言葉なら設定あり", MD.config() !== null);
  await pollTests;
  await uiTests;

  console.log("\n結果: " + pass + " PASS / " + fail + " FAIL");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
