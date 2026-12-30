/**
 * api/_lib/clockout-notify.js — 退勤の LINE 通知（穂乃味専用）の判定と本文。
 * 詳細: docs/features/clockout-notify.md
 *
 * ★ 対象者の判定（clockOutNotifyOn）は index.html の同名関数と同じ規則にする（片方だけ直さない）。
 *   tc5_staff の clockOutNotify が true なら対象・false なら対象外・未設定なら DEFAULT_STAFF の氏名だけ対象。
 * ★ 通知するかの判定はサーバだけが行う。画面から送られるのは eventId だけで、氏名・時刻・施設は
 *   RTDB の打刻を読んで決める（誰でも任意の文面を鳴らせないようにする）。
 */
"use strict";

// 2026-12-30 ユーザー指示: 既定の対象者なし（12-11 から谷村さんだけだったのを止めた）。管理画面で ON を保存した人だけ通知する。
const DEFAULT_STAFF = Object.freeze([]);
// 端末で保存したまま送れなかった退勤も、届いた時点で通知する。ただし古すぎる打刻では鳴らさない。
const MAX_AGE_DAYS = 7;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
// ★ 偽の打刻で社長の LINE を埋められないよう、1日（送る日の JST）あたりの上限を設ける。
//   同じスタッフは1日3件まで、全体は1日20件まで（退勤は1人1日1〜2回。対象者が増えても足りる値）。
const DAILY_PER_STAFF = 3;
const DAILY_TOTAL = 20;
const FACILITY_MAX = 30;

function clockOutNotifyOn(s) {
  if (!s || typeof s !== "object") return false;
  if (s.clockOutNotify === true) return true;
  if (s.clockOutNotify === false) return false;
  return typeof s.name === "string" && DEFAULT_STAFF.indexOf(s.name) >= 0;
}

function staffArray(raw) {
  if (!raw || typeof raw !== "object") return [];
  return (Array.isArray(raw) ? raw : Object.keys(raw).map(function (k) { return raw[k]; }))
    .filter(function (s) { return s && typeof s === "object" && typeof s.name === "string"; });
}

function todayJst(nowMs) {
  return new Date((typeof nowMs === "number" ? nowMs : Date.now()) + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function addDays(ymd, n) {
  const d = new Date(ymd + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * 打刻レコードが通知の対象か。戻り値 { ok:true, staff } / { ok:false, reason }
 */
function check(rec, staffRaw, nowMs) {
  if (!rec || typeof rec !== "object") return { ok: false, reason: "not_found" };
  if (rec.type !== "clockOut") return { ok: false, reason: "not_clockout" };
  if (typeof rec.staff !== "string" || !rec.staff) return { ok: false, reason: "bad_record" };
  if (typeof rec.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rec.date)) return { ok: false, reason: "bad_record" };
  if (typeof rec.time !== "string" || !TIME_RE.test(rec.time)) return { ok: false, reason: "bad_record" };
  const today = todayJst(nowMs);
  if (rec.date > today || rec.date < addDays(today, -(MAX_AGE_DAYS - 1))) return { ok: false, reason: "too_old" };
  const staff = staffArray(staffRaw).find(function (s) { return s.name === rec.staff; });
  if (!staff) return { ok: false, reason: "unknown_staff" };
  if (!clockOutNotifyOn(staff)) return { ok: false, reason: "not_target" };
  return { ok: true, staff: staff };
}

/** 施設マスタ（master/locations）の施設名の集合。 */
function facilityNames(raw) {
  const arr = Array.isArray(raw) ? raw : Object.values(raw || {});
  const out = new Set();
  for (const f of arr) {
    const n = typeof f === "string" ? f : (f && typeof f === "object" && typeof f.name === "string" ? f.name : "");
    if (n && n.length <= FACILITY_MAX && !/[\x00-\x1f\x7f]/.test(n)) out.add(n);
  }
  return out;
}

/**
 * 退勤した時点で働いていた施設（その日の出勤・施設変更から決める。画面の getCurrentWorkFacility と同じ決め方）。
 * ★ 退勤の打刻そのものには勤務先が入らず、facilityName は「押した端末の施設、無ければ所属施設」なので、
 *   応援先で働いて施設URLの無い端末で退勤すると所属施設が出てしまう（2026-12-14 ユーザー指摘・ハルイロで退勤→ミュゲ貝塚と表示）。
 * dayRaw は tc5_records の date 索引で読んだその日の打刻（オブジェクト or 配列）。決められなければ ""。
 */
function workFacilityAt(dayRaw, rec) {
  if (!dayRaw || typeof dayRaw !== "object" || !rec) return "";
  const t0 = Date.parse(rec.timestamp);
  if (!isFinite(t0)) return "";
  const list = (Array.isArray(dayRaw) ? dayRaw : Object.keys(dayRaw).map(function (k) { return dayRaw[k]; }))
    .filter(function (r) {
      return r && typeof r === "object" && !r.deleted && r.staff === rec.staff && r.date === rec.date
        && isFinite(Date.parse(r.timestamp)) && Date.parse(r.timestamp) <= t0
        && (r.type === "clockIn" || r.type === "facilityChange" || r.type === "clockOut")
        && !(r.type === "clockOut" && ((rec.eventId && r.eventId === rec.eventId) || (rec.id && r.id === rec.id)) && Date.parse(r.timestamp) === t0);
    })
    .sort(function (a, b) { return Date.parse(a.timestamp) - Date.parse(b.timestamp); });
  let fac = "", open = false;
  for (const r of list) {
    if (r.type === "clockIn") { open = true; fac = r.workFacility || r.facilityName || ""; }
    else if (r.type === "clockOut") { open = false; fac = ""; }
    else if (r.type === "facilityChange" && open) { fac = r.workFacility || r.facilityName || fac; }
  }
  return open && typeof fac === "string" ? fac : "";
}

/**
 * 例: 「谷村さん 退勤 18:05（ナナイロ）」／当日以外は「谷村さん 退勤 12/10 16:22（ミュゲ貝塚）」
 * ★ 施設名は打刻レコードの値だが、施設マスタにある名前と一致するときだけ載せる（任意の文字列を社長の LINE に出させない）。
 *   氏名（姓）は tc5_staff（管理者だけが書ける）の値、時刻は check() で形を確かめた値。
 */
function message(rec, staff, facilities, nowMs, workFac) {
  const nm = (staff && typeof staff.lastName === "string" && staff.lastName.trim()) ? staff.lastName.trim() : String(rec.staff).trim();
  const known = facilities instanceof Set ? facilities : new Set();
  const fac = [workFac, rec.workFacility, rec.facilityName, rec.homeFacility].find(function (x) { return typeof x === "string" && known.has(x); });
  // 当日以外の退勤（オフラインで後から届いた分）は日付を付ける（今日の退勤と見誤らないように。2026-12-11 ユーザー指摘）
  const md = rec.date === todayJst(nowMs) ? "" : (Number(rec.date.slice(5, 7)) + "/" + Number(rec.date.slice(8, 10)) + " ");
  return nm + "さん 退勤 " + md + rec.time + (fac ? "（" + fac + "）" : "");
}

/** その日の件数の印の場所（氏名は鍵に入れず、ハッシュにする）。 */
function staffKey(name) {
  return "s" + require("crypto").createHash("sha256").update(String(name), "utf8").digest("hex").slice(0, 20);
}

/** LINE の X-Line-Retry-Key（UUID の形）。同じ退勤なら同じ値＝LINE 側でも二重に届かない。 */
function retryKey(eventId) {
  const h = require("crypto").createHash("sha256").update("clockout:" + String(eventId), "utf8").digest("hex");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-4" + h.slice(13, 16) + "-" + ((parseInt(h.charAt(16), 16) & 3) | 8).toString(16) + h.slice(17, 20) + "-" + h.slice(20, 32);
}

module.exports = {
  DEFAULT_STAFF, MAX_AGE_DAYS, EVENT_ID_RE, TIME_RE, DAILY_PER_STAFF, DAILY_TOTAL,
  clockOutNotifyOn, staffArray, todayJst, check, facilityNames, workFacilityAt, message, staffKey, retryKey,
};
