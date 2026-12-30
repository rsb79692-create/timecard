#!/usr/bin/env node
/**
 * 退勤の LINE 通知（POST /api/clockout-notify・index.html の CLOCKOUT-NOTIFY）の回帰テスト。
 * 依存パッケージなし・送信なし・本番データ非アクセス（api/_lib/google.js を差し替える）。
 *
 *   node scripts/test-clockout-notify.js
 *
 * 確認すること
 *  1. 穂乃味以外・Origin なし・不正な eventId・不正なトークン・デモのトークンでは送らない
 *  2. RTDB に退勤の打刻があり、対象者のときだけ送る。文面は「谷村さん 退勤 18:05（ナナイロ）」の形
 *  3. 同じ退勤は2回送らない（条件付き書き込みの印）。送信失敗では印を消して送り直せる
 *  4. 対象者の判定（未設定は既定の氏名だけ・true / false が優先）が画面とサーバで同じ
 *  5. 古い打刻・出勤・未登録のスタッフでは送らない。回数制限
 *  6. 画面: 送信成功後に退勤だけ頼む・uiMode≠normal と他社では呼ばない・印はルート直下（Admin SDK 専用）
 */
"use strict";
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..");

process.env.LINE_CHANNEL_ACCESS_TOKEN = "test-token";
process.env.LINE_TO_ID = "test-group";
process.env.LINE_TO_ID_OWNER = "test-to";

const DB = Object.create(null);
const SENT = [];
let lineOk = true;
let lineStatus = 0;
const HDRS = [];
let claims = { sub: "anon-1" };
let rate = 0;
require.cache[require.resolve(path.join(ROOT, "api", "_lib", "google.js"))] = {
  id: "google-stub", filename: "google-stub", loaded: true,
  exports: {
    async dbGet(p) {
      if (/^ratelimit\//.test(p)) return rate;
      return Object.prototype.hasOwnProperty.call(DB, p) ? JSON.parse(JSON.stringify(DB[p])) : null;
    },
    async dbPut(p, v) { if (v === null) delete DB[p]; else DB[p] = v; return v; },
    async dbPatch(p, v) {
      if (/^ratelimit\//.test(p)) { rate++; return v; }
      const cur = Object.assign({}, DB[p] || {});
      Object.keys(v).forEach(function (k) {
        const x = v[k];
        if (x && typeof x === "object" && x[".sv"] && x[".sv"].increment) cur[k] = (Number(cur[k]) || 0) + x[".sv"].increment;
        else cur[k] = x;
      });
      DB[p] = cur;
      return v;
    },
    async dbGetRange(p, child, a, b) {
      if (p !== "tc5_records" || child !== "date" || a !== b) throw new Error("unexpected range " + p);
      if (DB["__rangeFail"]) throw new Error("rtdb range failed");
      const out = {};
      Object.keys(DB).forEach(function (k) { const m = /^tc5_records\/(.+)$/.exec(k); if (m && DB[k] && DB[k].date === a) out[m[1]] = JSON.parse(JSON.stringify(DB[k])); });
      return out;
    },
    async dbPutIfAbsent(p, v) { if (Object.prototype.hasOwnProperty.call(DB, p)) return false; DB[p] = v; return true; },
    async httpRequest(url, opt, body) {
      if (url !== "https://api.line.me/v2/bot/message/push") throw new Error("unexpected url " + url);
      SENT.push(JSON.parse(body));
      HDRS.push(opt.headers);
      return { status: lineStatus || (lineOk ? 200 : 500), body: {} };
    },
    async verifyIdToken(t) { if (t !== "good-token-xxxxxxxxxxxxxxxx") throw new Error("bad token"); return claims; },
    async tenantActive() { return true; },
  },
};

const API = require(path.join(ROOT, "api", "clockout-notify.js"));
const html0 = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const C = require(path.join(ROOT, "api", "_lib", "clockout-notify.js"));

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}
async function call(body, headers) {
  const res = {
    statusCode: 0, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
  await API({
    method: "POST",
    headers: Object.assign({ origin: "https://rsb79692-create.github.io", "content-type": "application/json" }, headers || {}),
    body: body,
  }, res);
  return res;
}
const TOK = "good-token-xxxxxxxxxxxxxxxx";
const today = C.todayJst();
function addDays(ymd, n) { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function reset() {
  Object.keys(DB).forEach(function (k) { delete DB[k]; });
  SENT.length = 0; HDRS.length = 0; lineOk = true; lineStatus = 0; claims = { sub: "anon-1" }; rate = 0;
  DB["master/locations"] = [{ name: "ナナイロ" }, { name: "ミュゲ貝塚" }, { name: "ココラ" }];
  DB["tc5_staff"] = [
    { name: "谷村純一", lastName: "谷村", location: "ミュゲ貝塚" },
    { name: "山田花子", lastName: "山田", location: "ナナイロ" },
    { name: "佐藤一郎", lastName: "佐藤", location: "ココラ", clockOutNotify: true },
  ];
  DB["tc5_records/ev-tanimura-01"] = { staff: "谷村純一", type: "clockOut", date: today, time: "18:05", workFacility: "ナナイロ", facilityName: "ミュゲ貝塚" };
}

(async function main() {
  console.log("1. 入口で断る");
  reset();
  let r = await call({ idToken: TOK, eventId: "ev-tanimura-01" }, { origin: "" });
  check("Origin なしは 403・送らない", r.statusCode === 403 && SENT.length === 0, r.statusCode);
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01", tenant: "mantel" });
  check("穂乃味以外は 403 feature_disabled・送らない", r.statusCode === 403 && r.body.error === "feature_disabled" && SENT.length === 0, JSON.stringify(r.body));
  r = await call({ idToken: TOK, eventId: "../x" });
  check("不正な eventId は 400", r.statusCode === 400 && SENT.length === 0);
  r = await call({ idToken: "bad", eventId: "ev-tanimura-01" });
  check("不正なトークンは 401", r.statusCode === 401 && SENT.length === 0);
  claims = { sub: "demo", r: "d" };
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("管理者デモのトークンは 403", r.statusCode === 403 && SENT.length === 0);
  claims = { sub: "demo", r: "x" };
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("スタッフテストのトークンは 403", r.statusCode === 403 && SENT.length === 0);

  console.log("2. 退勤の打刻があり対象者なら送る");
  reset();
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("送信して ok/sent", r.statusCode === 200 && r.body.sent === true, JSON.stringify(r.body));
  check("文面は「谷村さん 退勤 18:05（ナナイロ）」", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 18:05（ナナイロ）", SENT[0] && SENT[0].messages[0].text);
  check("宛先は社長個人（LINE_TO_ID_OWNER）でグループではない", SENT[0] && SENT[0].to === "test-to");
  check("印は clockoutNotify/{eventId}（state:sent）", DB["clockoutNotify/ev-tanimura-01"] && DB["clockoutNotify/ev-tanimura-01"].state === "sent");

  console.log("3. 二重に送らない・失敗は送り直せる");
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("2回目は already・送らない", r.statusCode === 200 && r.body.already === true && SENT.length === 1, JSON.stringify(r.body));
  reset();
  lineOk = false;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("LINE 失敗は 502", r.statusCode === 502, r.statusCode);
  check("失敗時は印を消す", !DB["clockoutNotify/ev-tanimura-01"]);
  lineOk = true;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("送り直しで送れる", r.body && r.body.sent === true && SENT.length === 2);
  reset();
  delete process.env.LINE_TO_ID_OWNER;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("社長個人の宛先が未設定なら 503・印を作らない・グループへも送らない", r.statusCode === 503 && !DB["clockoutNotify/ev-tanimura-01"] && SENT.length === 0, r.statusCode);
  process.env.LINE_TO_ID_OWNER = "test-to";

  console.log("4. 対象者の判定");
  check("未設定の谷村純一は対象", C.clockOutNotifyOn({ name: "谷村純一" }) === true);
  check("未設定のほかの人は対象外", C.clockOutNotifyOn({ name: "山田花子" }) === false);
  check("true は対象", C.clockOutNotifyOn({ name: "山田花子", clockOutNotify: true }) === true);
  check("谷村純一でも false は対象外", C.clockOutNotifyOn({ name: "谷村純一", clockOutNotify: false }) === false);
  check("文字列 \"true\" は対象にしない（未設定扱い）", C.clockOutNotifyOn({ name: "山田花子", clockOutNotify: "true" }) === false);
  reset();
  DB["tc5_records/ev-yamada-001"] = { staff: "山田花子", type: "clockOut", date: today, time: "17:00", workFacility: "ナナイロ" };
  r = await call({ idToken: TOK, eventId: "ev-yamada-001" });
  check("対象外の人は skipped:not_target・送らない", r.body && r.body.skipped === "not_target" && SENT.length === 0, JSON.stringify(r.body));
  DB["tc5_records/ev-sato-0001"] = { staff: "佐藤一郎", type: "clockOut", date: today, time: "9:30", facilityName: "ココラ" };
  r = await call({ idToken: TOK, eventId: "ev-sato-0001" });
  check("追加した人（true）は送る・施設は facilityName で補う", r.body && r.body.sent === true && SENT[0].messages[0].text === "佐藤さん 退勤 9:30（ココラ）", SENT[0] && SENT[0].messages[0].text);
  reset();
  DB["tc5_staff"][0].clockOutNotify = false;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("谷村さんを外したら送らない", r.body && r.body.skipped === "not_target" && SENT.length === 0);

  reset();
  DB["tc5_records/ev-real-shape"] = { id: "ev-real-shape", eventId: "ev-real-shape", staff: "谷村純一", type: "clockOut", date: today, time: "18:05", timestamp: "x", facilityName: "ナナイロ" };
  r = await call({ idToken: TOK, eventId: "ev-real-shape" });
  check("実際の退勤の形（facilityName だけ）で「谷村さん 退勤 18:05（ナナイロ）」", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 18:05（ナナイロ）", SENT[0] && SENT[0].messages[0].text);

  console.log("3b. 退勤した施設はその日の出勤・施設変更から決める（2026-12-14 ハルイロで退勤→ミュゲ貝塚と出た）");
  function ts(hm) { return today + "T" + hm + ":00+09:00"; }
  reset();
  DB["master/locations"].push({ name: "ハルイロ" });
  DB["tc5_records/ci-1"] = { id: "ci-1", staff: "谷村純一", type: "clockIn", date: today, time: "09:00", timestamp: ts("09:00"), facilityName: "ミュゲ貝塚", workFacility: "ハルイロ", homeFacility: "ミュゲ貝塚" };
  DB["tc5_records/co-0000001"] = { id: "co-0000001", eventId: "co-0000001", staff: "谷村純一", type: "clockOut", date: today, time: "15:57", timestamp: ts("15:57"), facilityName: "ミュゲ貝塚" };
  r = await call({ idToken: TOK, eventId: "co-0000001" });
  check("応援先ハルイロで出勤→所属の端末で退勤でも（ハルイロ）", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 15:57（ハルイロ）", SENT[0] && SENT[0].messages[0].text);

  reset();
  DB["master/locations"].push({ name: "ハルイロ" });
  DB["tc5_records/ci-2"] = { id: "ci-2", staff: "谷村純一", type: "clockIn", date: today, time: "09:00", timestamp: ts("09:00"), facilityName: "ミュゲ貝塚", workFacility: "ミュゲ貝塚" };
  DB["tc5_records/fc-2"] = { id: "fc-2", staff: "谷村純一", type: "facilityChange", date: today, time: "12:00", timestamp: ts("12:00"), facilityName: "ミュゲ貝塚", workFacility: "ハルイロ" };
  DB["tc5_records/xx-2"] = { id: "xx-2", staff: "山田花子", type: "clockIn", date: today, time: "09:00", timestamp: ts("09:00"), workFacility: "ナナイロ" };
  DB["tc5_records/co-0000002"] = { id: "co-0000002", eventId: "co-0000002", staff: "谷村純一", type: "clockOut", date: today, time: "16:00", timestamp: ts("16:00"), facilityName: "ミュゲ貝塚" };
  r = await call({ idToken: TOK, eventId: "co-0000002" });
  check("施設変更でハルイロへ移ってから退勤 →（ハルイロ）", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 16:00（ハルイロ）", SENT[0] && SENT[0].messages[0].text);

  reset();
  DB["master/locations"].push({ name: "ハルイロ" });
  DB["tc5_records/ci-3"] = { id: "ci-3", staff: "谷村純一", type: "clockIn", date: today, time: "09:00", timestamp: ts("09:00"), workFacility: "ハルイロ" };
  DB["tc5_records/co-0000003"] = { id: "co-0000003", eventId: "co-0000003", staff: "谷村純一", type: "clockOut", date: today, time: "16:00", timestamp: ts("16:00"), facilityName: "ミュゲ貝塚" };
  DB["__rangeFail"] = true;
  r = await call({ idToken: TOK, eventId: "co-0000003" });
  check("その日の打刻を読めなくても通知は止めない（従来の施設名）", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 16:00（ミュゲ貝塚）", SENT[0] && SENT[0].messages[0].text);

  check("施設マスタに無い勤務先は載せず、次の候補へ", C.message({ staff: "谷村純一", date: today, time: "16:00", facilityName: "ミュゲ貝塚" }, { lastName: "谷村" }, new Set(["ミュゲ貝塚"]), undefined, "偽の施設") === "谷村さん 退勤 16:00（ミュゲ貝塚）");
  check("2回目の勤務の施設を使い、退勤より後の施設変更は数えない", C.workFacilityAt({
    a: { staff: "S", date: "2026-12-14", type: "clockIn", timestamp: ts("06:00"), workFacility: "A" },
    b: { staff: "S", date: "2026-12-14", type: "clockOut", timestamp: ts("09:00") },
    c: { staff: "S", date: "2026-12-14", type: "clockIn", timestamp: ts("10:00"), workFacility: "B" },
    d: { staff: "S", date: "2026-12-14", type: "clockOut", timestamp: ts("15:00"), eventId: "d" },
    e: { staff: "S", date: "2026-12-14", type: "facilityChange", timestamp: ts("16:00"), workFacility: "C" },
  }, { staff: "S", date: "2026-12-14", timestamp: ts("15:00"), eventId: "d" }) === "B");
  check("削除済みの出勤は使わない", C.workFacilityAt({
    a: { staff: "S", date: "2026-12-14", type: "clockIn", timestamp: ts("06:00"), workFacility: "A", deleted: true },
  }, { staff: "S", date: "2026-12-14", timestamp: ts("15:00") }) === "");
  delete DB["__rangeFail"];

  console.log("4a. 管理画面の保存（index.html の保存行をそのまま実行）");
  {
    const lines = html0.split(/\r?\n/);
    const editA = lines.find(function (l) { return l.indexOf('var coEl2=document.getElementById("modal-clockout-notify");') >= 0; });
    const editB = lines.find(function (l) { return l.indexOf("if(coEl2){if(coEl2.checked===clockOutNotifyOn({name:s.name}))") >= 0; });
    const newA = lines.find(function (l) { return l.indexOf('var coEl3=document.getElementById("modal-clockout-notify");') >= 0; });
    const newB = lines.find(function (l) { return l.indexOf("if(coEl3&&coEl3.checked!==clockOutNotifyOn({name:newN}))") >= 0; });
    check("保存の行が見つかる", !!(editA && editB && newA && newB));
    const edit = function (st, newName, checked) {
      const s2 = Object.assign({}, st); s2.name = newName;
      new Function("s", "document", "clockOutNotifyOn", editA + "\n" + editB)(s2, { getElementById: function () { return { checked: checked }; } }, C.clockOutNotifyOn);
      return s2;
    };
    const add = function (newN, checked) {
      const newStaff = { name: newN };
      new Function("newStaff", "newN", "document", "clockOutNotifyOn", newA + "\n" + newB)(newStaff, newN, { getElementById: function () { return { checked: checked }; } }, C.clockOutNotifyOn);
      return newStaff;
    };
    check("谷村純一をそのまま保存（チェックあり）→ 項目を持たない", !("clockOutNotify" in edit({ name: "谷村純一" }, "谷村純一", true)));
    check("谷村純一のチェックを外す → false", edit({ name: "谷村純一" }, "谷村純一", false).clockOutNotify === false);
    check("ほかの人にチェック → true", edit({ name: "山田花子" }, "山田花子", true).clockOutNotify === true);
    check("ほかの人のチェックを外す（既定と同じ）→ 項目を消す", !("clockOutNotify" in edit({ name: "山田花子", clockOutNotify: true }, "山田花子", false)));
    check("谷村純一を別名に改名してチェックのまま → true", edit({ name: "谷村純一" }, "谷村二郎", true).clockOutNotify === true);
    check("新規登録でチェック → true", add("山田花子", true).clockOutNotify === true);
    check("新規登録でチェックなし → 項目なし", !("clockOutNotify" in add("山田花子", false)));
  }

  console.log("4b. 偽の打刻への備え");
  reset();
  DB["tc5_records/ev-tanimura-01"].workFacility = "http://evil.example/ 至急ログイン";
  DB["tc5_records/ev-tanimura-01"].facilityName = "架空施設";
  DB["tc5_records/ev-tanimura-01"].homeFacility = "ミュゲ貝塚";
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("施設マスタに無い施設名は載せず、マスタにある名前を使う", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 18:05（ミュゲ貝塚）", SENT[0] && SENT[0].messages[0].text);
  reset();
  DB["tc5_records/ev-tanimura-01"].workFacility = "架空施設"; delete DB["tc5_records/ev-tanimura-01"].facilityName;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("どれもマスタに無ければ施設を付けない", SENT.length === 1 && SENT[0].messages[0].text === "谷村さん 退勤 18:05", SENT[0] && SENT[0].messages[0].text);
  check("X-Line-Retry-Key を付ける（UUID の形・eventId ごとに一定）", HDRS[0] && HDRS[0]["X-Line-Retry-Key"] === C.retryKey("ev-tanimura-01")
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(C.retryKey("ev-tanimura-01")) && C.retryKey("a") !== C.retryKey("b"));
  ["99:99", "18:05\nhttp://x", "24:00", "18:5", "1805"].forEach(function (t) {
    check("時刻 " + JSON.stringify(t) + " は bad_record", C.check({ type: "clockOut", staff: "谷村純一", date: today, time: t }, DB["tc5_staff"]).reason === "bad_record");
  });
  reset();
  lineStatus = 409;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("LINE が 409（同じ再送キーで受付済み）なら送信済みとして扱う", r.body && r.body.sent === true && DB["clockoutNotify/ev-tanimura-01"].state === "sent");
  reset();
  for (let i = 0; i < C.DAILY_PER_STAFF + 1; i++) DB["tc5_records/ev-fake-0000" + i] = { staff: "谷村純一", type: "clockOut", date: today, time: "18:0" + i, workFacility: "ナナイロ" };
  let last = null;
  for (let i = 0; i < C.DAILY_PER_STAFF + 1; i++) last = await call({ idToken: TOK, eventId: "ev-fake-0000" + i });
  check("同じスタッフは1日 " + C.DAILY_PER_STAFF + " 件まで（超えたら daily_limit・送らない）", SENT.length === C.DAILY_PER_STAFF && last.body.skipped === "daily_limit", SENT.length + " " + JSON.stringify(last.body));
  check("上限で止めた退勤は印が capped で残る（後から送らない）", DB["clockoutNotify/ev-fake-0000" + C.DAILY_PER_STAFF].state === "capped");
  check("件数の鍵に氏名を入れない", Object.keys(DB["clockoutNotify/_counts/" + today]).every(function (k) { return !/谷村/.test(k); }));
  reset();
  DB["tc5_staff"].forEach(function (s) { s.clockOutNotify = true; });
  for (let i = 0; i < C.DAILY_TOTAL + 1; i++) {
    const nm = ["谷村純一", "山田花子", "佐藤一郎"][i % 3];
    DB["tc5_records/ev-total-" + String(1000 + i)] = { staff: nm, type: "clockOut", date: today, time: "17:00", workFacility: "ココラ" };
  }
  DB["clockoutNotify/_counts/" + today] = {};
  // スタッフごとの上限に当たらないよう、件数をあらかじめ0から数え直す形にしたいので上限を一時的に外して確認する
  const per = C.DAILY_PER_STAFF;
  let tl = null;
  for (let i = 0; i < C.DAILY_TOTAL + 1; i++) tl = await call({ idToken: TOK, eventId: "ev-total-" + String(1000 + i) });
  check("全体は1日 " + C.DAILY_TOTAL + " 件まで（スタッフごとの上限も効く）", SENT.length <= C.DAILY_TOTAL && SENT.length === Math.min(C.DAILY_TOTAL, per * 3) && tl.body.skipped === "daily_limit", SENT.length);

  console.log("5. 送らない打刻");
  reset();
  r = await call({ idToken: TOK, eventId: "ev-missing-01" });
  check("打刻が無ければ skipped:not_found", r.body && r.body.skipped === "not_found" && SENT.length === 0);
  DB["tc5_records/ev-tanimura-01"].type = "clockIn";
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("出勤は skipped:not_clockout", r.body && r.body.skipped === "not_clockout" && SENT.length === 0);
  reset();
  DB["tc5_records/ev-tanimura-01"].date = addDays(today, -C.MAX_AGE_DAYS);
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check(C.MAX_AGE_DAYS + "日前の打刻は too_old", r.body && r.body.skipped === "too_old" && SENT.length === 0);
  DB["tc5_records/ev-tanimura-01"].date = addDays(today, -(C.MAX_AGE_DAYS - 1));
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check((C.MAX_AGE_DAYS - 1) + "日前（オフラインで後から届いた分）は送る", r.body && r.body.sent === true);
  {
    const dd = addDays(today, -(C.MAX_AGE_DAYS - 1));
    const want = "谷村さん 退勤 " + Number(dd.slice(5, 7)) + "/" + Number(dd.slice(8, 10)) + " 18:05（ナナイロ）";
    check("当日以外の退勤は日付を付ける（" + want + "）", SENT.length === 1 && SENT[0].messages[0].text === want, SENT[0] && SENT[0].messages[0].text);
  }
  reset();
  DB["tc5_records/ev-tanimura-01"].date = addDays(today, 1);
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("未来の日付は送らない", r.body && r.body.skipped === "too_old" && SENT.length === 0);
  reset();
  DB["tc5_records/ev-tanimura-01"].staff = "谷村";
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("未登録の氏名は送らない", r.body && r.body.skipped === "unknown_staff" && SENT.length === 0);
  reset();
  rate = 30;
  r = await call({ idToken: TOK, eventId: "ev-tanimura-01" });
  check("回数制限を超えたら 429・送らない", r.statusCode === 429 && SENT.length === 0, r.statusCode);

  console.log("6. 画面とルーティング");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const m = html.match(/function clockOutNotifyOn\(s\)\{[\s\S]*?\n\}/);
  const d = html.match(/var CLOCKOUT_NOTIFY_DEFAULT_STAFF=(\[[^\]]*\]);/);
  check("画面に clockOutNotifyOn と既定の氏名がある", !!m && !!d);
  if (m && d) {
    const fn = new Function("CLOCKOUT_NOTIFY_DEFAULT_STAFF", m[0] + "\nreturn clockOutNotifyOn;")(JSON.parse(d[1]));
    const cases = [{ name: "谷村純一" }, { name: "山田花子" }, { name: "山田花子", clockOutNotify: true }, { name: "谷村純一", clockOutNotify: false }, { name: "x", clockOutNotify: "true" }, null, {}];
    check("既定の氏名が画面とサーバで同じ", JSON.stringify(JSON.parse(d[1])) === JSON.stringify(C.DEFAULT_STAFF));
    check("対象者の判定が画面とサーバで同じ", cases.every(function (c) { return fn(c) === C.clockOutNotifyOn(c); }));
  }
  check("送信成功の後で、打刻（付属エントリ以外）の退勤だけ頼む",
    /if\(r&&r\.ok\)\{[\s\S]{0,900}if\(!e\.kind&&e\.rec&&e\.rec\.type==="clockOut"\)\{try\{clockOutNotifyAfterSend\(e\.rec,e\.eventId\);\}catch[\s\S]{0,200}return punchOutboxAck/.test(html));
  check("穂乃味かつ uiMode=normal のときだけ", /function clockOutNotifyFeature\(\)\{return TENANT_ID==="honomi"&&uiMode==="normal";\}/.test(html)
    && /function clockOutNotifyAfterSend\(rec,eventId\)\{\r?\n  if\(!clockOutNotifyFeature\(\)\|\|!punchOutboxEnabled\(\)\)return;/.test(html));
  check("結果を待たない（打刻の流れへ Promise を返さない）", !/return clockOutNotifyAfterSend|await clockOutNotifyAfterSend/.test(html));
  check("管理画面の「退勤を通知する人」は穂乃味だけ", /\(TENANT_ID!=="honomi"\?''\:'<div style="grid-column:1\/-1;">'[\s\S]{0,300}modal-clockout-notify[\s\S]{0,120}退勤を通知する人/.test(html));
  const g = fs.readFileSync(path.join(ROOT, "api", "_lib", "google.js"), "utf8");
  check("印 clockoutNotify はルート直下（/honomi 配下へ置かない）", (g.match(/\(authz\|ratelimit\|mileage\|devmon\|clockoutNotify\)\(\\\/\|\$\)/g) || []).length === 2);
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, "database.rules.json"), "utf8"));
  check("Rules に clockoutNotify が無い（Admin SDK 専用）", !Object.prototype.hasOwnProperty.call(rules.rules || {}, "clockoutNotify"));

  console.log("\n" + pass + " PASS / " + fail + " FAIL");
  process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
