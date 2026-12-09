/**
 * api/_lib/audit.js — 管理者の操作履歴（だれが・いつ・何を・どう変えたか）の組み立て
 *
 * ===== 基本方針（崩すと「履歴の無い変更」ができる）=====
 *  - 管理者の操作を処理する API は、認可の確認が済んだ直後に enter(ctx) を呼ぶ。
 *    以降の DB 書き込みは google.js が1か所で横取りし、**データと履歴を RTDB の1回の多パス更新**で書く
 *    （両方成功か両方失敗。履歴だけ・データだけ、にならない）。
 *  - 操作者・日時・変更前後の値はサーバが決める。画面から送られた値を信用しない。
 *  - 置き場所は /audit/<会社ID>/<キー>。Rules 未定義＝クライアントからは読み書きできない。
 *    API 側にも、履歴を書き換える・消す操作は作らない（追記だけ）。
 *  - PIN・トークン・鍵・URL の値は履歴に残さない（「変更あり」だけ残す）。
 *
 * このファイルは DB に触れない（純粋関数とコンテキストだけ）。google.js から読み込まれるため、
 * google.js / secrets.js を require しない（循環参照になる）。
 */
"use strict";

const { AsyncLocalStorage } = require("async_hooks");
const crypto = require("crypto");

const als = new AsyncLocalStorage();

/** 以降の非同期処理を「この管理者の操作」として扱う。ctx: { aid, name, via, action?, src? } */
function enter(ctx) {
  if (!ctx || !ctx.aid || !ctx.name) throw new Error("audit actor missing");
  als.enterWith(ctx);
}
function run(ctx, fn) {
  if (!ctx || !ctx.aid || !ctx.name) throw new Error("audit actor missing");
  return als.run(ctx, fn);
}
function peek() { return als.getStore() || null; }

// 履歴の対象にしない書き込み（業務データではないもの）。パスは会社の中の相対パス。
//   ratelimit … 回数制限のカウンタ ／ mileage/audit・devmon/audit … 各機能が従来から持つ記録
//   _meta … 領域を作った印 ／ tc5_fcm_tokens … 管理者の端末の通知の宛先
const SKIP_RE = /^(ratelimit|mileage\/audit|mileage\/_meta|devmon\/audit|devmon\/_meta|authz\/_meta|tc5_fcm_tokens)(\/|$)/;
function skipped(rel) { return SKIP_RE.test(rel); }

/** 時系列に並ぶキー（ミリ秒13桁 + 同じミリ秒の中の順番 + 乱数）。キーの範囲だけで期間を引ける。 */
let _keyMs = 0, _keySeq = 0;
function newKey(ms) {
  _keySeq = ms === _keyMs ? (_keySeq + 1) & 0xffff : 0;
  _keyMs = ms;
  return String(ms).padStart(13, "0") + "_" + _keySeq.toString(16).padStart(4, "0") + crypto.randomBytes(4).toString("hex");
}

// ===== 差分 =====

const isObj = (v) => v !== null && typeof v === "object";
const norm = (v) => (v === undefined ? null : v);

/** RTDB は空のオブジェクト・配列・null の子を保存しない。比べる前に同じ形へそろえる。 */
function clean(v) {
  if (!isObj(v)) return norm(v);
  if (Object.prototype.hasOwnProperty.call(v, ".sv")) return "（サーバで確定）";
  const out = Object.create(null); // "__proto__" という名前の項目も隠れないように
  let n = 0;
  for (const k of Object.keys(v)) {
    const c = clean(v[k]);
    if (c === null) continue;
    out[k] = c; n++;
  }
  return n ? out : null;
}

/**
 * before と after の違いを、いちばん浅い位置で列挙する。
 * 片方にしか無いものは中身ごと1件（追加・削除の内容が分かる）。
 */
function diff(before, after, path, out) {
  const b = clean(before), a = clean(after);
  if (!isObj(b) || !isObj(a)) {
    if (b !== a) out.push({ p: path, b: b, a: a });
    return out;
  }
  const keys = Object.keys(b);
  for (const k of Object.keys(a)) if (!Object.prototype.hasOwnProperty.call(b, k)) keys.push(k);
  for (const k of keys) diff(own(b, k), own(a, k), path.concat(k), out);
  return out;
}
function own(o, k) { return o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null; }

// ===== 値を残さないもの =====

// 認証の値・PIN・トークンは、この名前の項目または下の領域にある
const SECRET_KEY_RE = /^(issuedByDemoTokenId|pin|plain|plainEnc|hash|legacy|salt|dk|px|token|tokenHash|downloadURL|storageRef|code|secret|adminToken|adminTokenHash|adminPin|adminPinHash)$/i;
const SECRET_TOP_RE = /^(tc5_pins|authz\/(pins|adminPin|adminTokens|systemAdminPin))(\/|$)/;
// トークンそのものがキーになっている領域と、その深さ（パスの長さ）
const TOKEN_KEY_TOPS = { viewerTokens: 2, demoTokens: 2, staffDemoTokens: 2, demoIssuedViewerTokens: 3 };
const HIDDEN = "（値は記録しません）";

// 打刻ID・社員番号などの「1件を表すキー」がある深さ。ここまでのキー名では伏せない
// （打刻IDを "code" や "token" にして、中身を履歴から隠せないように）
const ID_DEPTH = {
  tc5_records: 2, tc5_approvals: 2, tc5_staff: 2, tc_master_depts: 2, master: 3, documents: 2,
  tc5_correction_requests: 2, tc5_paid_leave_requests: 2, tc5_paid_leave_balances: 2, tc5_monthly_days_import: 3,
  tc5_monthly_review_status: 3, tc5_meals: 3, tc5_meal_confirmations: 3, tc5_staff_notifications: 3, mileage: 5, devmon: 3,
};
function redact(v, path) {
  if (v === null) return null;
  if (path.length > (ID_DEPTH[path[0]] || 1) && !isTokenKey(path) && SECRET_KEY_RE.test(String(path[path.length - 1]))) return HIDDEN;
  if (!isObj(v)) return v;
  const out = Object.create(null);
  Object.keys(v).forEach((k, i) => {
    const p = path.concat(k);
    out[isTokenKey(p) ? maskToken(k) + (i || "") : k] = redact(v[k], p);
  });
  return out;
}
/** このパスの最後がトークンそのものか */
function isTokenKey(p) { return !!TOKEN_KEY_TOPS[p[0]] && p.length > 1 && p.length <= TOKEN_KEY_TOPS[p[0]]; }
function maskToken(s) { return s.slice(0, Math.min(4, Math.floor(s.length / 3))) + "…"; }
/** トークンそのものがキーになっている場所は、先頭の数文字だけにする */
function maskPath(parts) {
  if (TOKEN_KEY_TOPS[parts[0]]) return parts.map((s, i) => (isTokenKey(parts.slice(0, i + 1)) ? maskToken(s) : s));
  if (parts[0] === "devmon" && parts[1] === "enroll") return parts.map((s, i) => (i === 2 ? "…" : s));
  return parts;
}

// ===== 操作の種類（絞り込みに使う。値は保存されるので変えない・足すだけ）=====

const OPS = Object.freeze({
  rec_add: "打刻の追加", rec_edit: "打刻の修正", rec_del: "打刻の削除", rec_punch: "端末に残っていた打刻の送信",
  approve: "勤怠の承認", unapprove: "承認の取消",
  staff_add: "従業員の追加", staff_edit: "従業員情報の変更", staff_del: "従業員の削除",
  staff_pin: "スタッフPINの変更", staff_pin_view: "スタッフPINの確認",
  facility: "施設設定の変更", dept: "部門の変更",
  correction: "修正申請の処理", leave_req: "有給申請の処理", leave_bal: "有給残日数の変更",
  monthly_days: "月別出勤日数の変更", review: "月次精査の変更", meal: "賄いの変更",
  document: "資料の変更", share_url: "閲覧用・デモURLの変更", notice: "本人へのお知らせ",
  mileage: "移動距離の変更", device: "端末の見守り設定の変更",
  login_fail: "管理者PINの入力ミスが続いた",
  admin: "管理者の追加・変更", admin_auth: "管理者PIN・URLの変更", tenant: "会社の利用状態の変更", other: "その他の変更",
});

const NODE_OP = {
  tc5_pins: "staff_pin", master: "facility", tc_master_depts: "dept", tc5_correction_requests: "correction",
  tc5_paid_leave_requests: "leave_req", tc5_paid_leave_balances: "leave_bal", tc5_monthly_days_import: "monthly_days",
  tc5_monthly_review_status: "review", tc5_meals: "meal", tc5_meal_confirmations: "meal", documents: "document",
  viewerTokens: "share_url", demoTokens: "share_url", staffDemoTokens: "share_url", demoIssuedViewerTokens: "share_url",
  config: "share_url", tc5_staff_notifications: "notice", mileage: "mileage", devmon: "device", tenantReg: "tenant",
};

function listOf(raw) {
  const arr = Array.isArray(raw) ? raw : (isObj(raw) ? Object.values(raw) : []);
  return arr.filter((s) => s && typeof s === "object" && typeof s.name === "string" && s.name);
}

/** 社員番号・氏名から従業員を引く索引（tc5_staff の生の値から作る） */
function staffIndex(raw) {
  const byId = new Map(), byName = new Map();
  for (const s of listOf(raw)) {
    const id = String(s.employeeId || "").trim();
    if (id && !byId.has(id)) byId.set(id, s);
    if (!byName.has(s.name)) byName.set(s.name, s);
  }
  return { byId, byName };
}

/**
 * 変わった項目だけでは「だれの・いつの・出勤か退勤か」が分からないので、その1件の手がかりを添える。
 * 打刻 … t 種類 / s 氏名 / d 日付 / h 時刻（d・h は変更後。削除なら消した打刻の値）。従業員 … s 氏名（変更前）
 * ほか … k どの1件か（有給の取得日・付与日、修正申請の日付、資料名、施設名、地点名）
 */
function rowInfo(base, w, p) {
  if (base.length < 2 || p.length < 2) return null;
  const b = isObj(w.before) ? w.before : {}, a = isObj(w.after) ? w.after : {};
  const str = (v) => (typeof v === "string" ? v.slice(0, 80) : "");
  if (base[0] === "tc5_records") return { t: str(b.type || a.type), s: str(b.staff || a.staff), d: str(a.date || b.date), h: str(a.time || b.time) };
  if (base[0] === "tc5_staff") return { s: str(b.name || a.name) };
  const v = Object.assign({}, a, b); // 変更前を優先する（何だったものを変えたか）
  const list = (d) => (Array.isArray(d) ? d : isObj(d) ? Object.values(d) : []).filter((x) => typeof x === "string");
  if (base[0] === "tc5_paid_leave_requests") { const d = list(v.leaveDates); return { s: str(v.staffName), k: d.length ? d.slice(0, 5).map(str).join("、") + (d.length > 5 ? " ほか" + (d.length - 5) + "日" : "") : str(v.date) }; }
  if (base[0] === "tc5_paid_leave_balances") return { s: str(v.staffName), k: v.grantDate ? str(v.grantDate) + " 付与分" : "" };
  if (base[0] === "tc5_correction_requests") return { t: str(v.type), s: str(v.staff), k: str(v.date) };
  if (base[0] === "documents") return { k: str(v.title || v.fileName) };
  if (base[0] === "master" && base.length > 2) return { k: str(v.name) };
  if (base[0] === "mileage" && base[1] === "requests" && base.length === 5) return { s: str(v.staffName), k: str(v.date) };
  if (base[0] === "mileage" && base[1] === "places" && base.length === 3) return { k: str(v.name) };
  return null;
}

/**
 * 1回の更新から履歴1件を作る。変化が無ければ null。
 * writes: [{ rel, before, after }] … rel は会社の中の相対パス（例 "tc5_records/rec_1"）。
 *   部分更新でも、打刻1件・従業員1人などの「1件」ごとに、変更前と変更後の全体を渡す（google.js loadBefore）
 */
function buildEntry(ctx, writes, idx, nowMs) {
  const staff = new Set(), fac = new Set(), reasons = new Set(), ops = new Map(), changes = [], dates = new Set();
  const staffRows = { before: new Map(), after: new Map(), used: false };
  const addOp = (o) => ops.set(o, (ops.get(o) || 0) + 1);
  const addStaff = (name) => {
    if (!name || typeof name !== "string") return;
    staff.add(name);
    const s = idx && idx.byName.get(name);
    if (s && s.location) fac.add(String(s.location));
  };
  const addId = (id) => { const s = idx && idx.byId.get(String(id || "").trim()); if (s) addStaff(s.name); };
  const addFac = (v) => { if (v && typeof v === "string") fac.add(v); };

  for (const w of writes) {
    if (skipped(w.rel)) continue;
    const base = w.rel.split("/");
    const ds = diff(w.before, w.after, base, []);
    const secretSeen = new Set();
    for (const d of ds) {
      const top = d.p[0];
      if (SECRET_TOP_RE.test(d.p.join("/"))) {
        // PIN・トークンの領域は、値も内部の項目も残さず「1人分が変わった」ことだけを1件にする
        const unit = d.p.slice(0, 2), id = unit.concat(d.p[2] || "").join("/");
        const key = top === "tc5_pins" ? unit.join("/") : id;
        if (secretSeen.has(key)) continue;
        secretSeen.add(key);
        const whole = d.p.length <= (top === "tc5_pins" ? 2 : base.length);
        changes.push({ p: unit, b: whole && d.b === null ? null : HIDDEN, a: whole && d.a === null ? null : HIDDEN });
        continue;
      }
      const c = { p: maskPath(d.p), b: redact(d.b, d.p), a: redact(d.a, d.p) };
      const x = rowInfo(base, w, d.p);
      if (x) c.x = x;
      changes.push(c);
      if (top === "tc5_approvals") {
        // 変わったキーだけを数える（キーは「日付__氏名」）
        const one = (k, b, a) => {
          const i = k.indexOf("__");
          if (i > 0) { dates.add(k.slice(0, i)); addStaff(k.slice(i + 2)); }
          addOp(a ? "approve" : "unapprove");
          void b;
        };
        if (d.p.length >= 2) one(d.p[1], d.b, d.a);
        else for (const k of Object.keys(d.a || d.b || {})) one(k, own(d.b, k), own(d.a, k));
      }
    }
    if (!ds.length) continue;
    describeTarget(base, w, ds);
  }

  function describeTarget(base, w, ds) {
    const top = base[0];
    if (top === "tc5_approvals") return;
    if (top === "tc5_records") {
      const prev = w.before, next = w.after;
      const r = Object.assign({}, isObj(prev) ? prev : {}, isObj(next) ? next : {});
      if (isObj(prev)) addStaff(prev.staff);
      addStaff(r.staff);
      if (r.date) dates.add(String(r.date));
      addFac(r.workFacility); addFac(r.facilityName);
      const label = r.adjustReasonLabel || "", c = r.adjustComment || "";
      // 理由は、この保存で修正の内容が変わったときだけ載せる（以前の修正の理由を、改名や別の変更の理由に見せない）
      if ((label || c) && ds.some((d) => /^(adjust|edit|time$|date$|deleted$)/.test(String(d.p[2] || "")) || d.p.length === 2)) reasons.add([label, c].filter(Boolean).join("："));
      const delNow = isObj(next) ? next.deleted === true : true;
      // ★ 画面の申告（src）だけで「打刻の送信」にしない。新しい打刻・朝の温度・到着時刻だけの書き直しに限る
      if (ctx.src === "punch" && (!isObj(prev) || ds.every((d) => d.p[2] === "serverReceivedAt" || (d.p[2] === "mdoc" && d.b === null)))) addOp("rec_punch");
      else if (!isObj(prev)) addOp("rec_add");
      else if (delNow && prev.deleted !== true) addOp("rec_del");
      else addOp("rec_edit");
      return;
    }
    if (top === "tc5_staff") {
      // 配列の添字がキー。削除は「末尾の1件を移して末尾を消す」ので、行の増減は氏名の集合で判定する
      const rowsB = base.length === 1 ? listOf(w.before) : listOf([w.before]);
      const rowsA = base.length === 1 ? listOf(w.after) : listOf([w.after]);
      // 同じ氏名の行が2つある・氏名の無い行があるときは、氏名でまとめ直さない（中身を落とさないため）
      const rawN = (v) => (base.length === 1 ? Object.values(v || {}).filter(isObj).length : isObj(v) ? 1 : 0);
      if (rowsB.length !== rawN(w.before) || rowsA.length !== rawN(w.after)) staffRows.dup = true;
      for (const s of rowsB) { if (staffRows.before.has(s.name)) staffRows.dup = true; staffRows.before.set(s.name, s); }
      for (const s of rowsA) { if (staffRows.after.has(s.name)) staffRows.dup = true; staffRows.after.set(s.name, s); }
      staffRows.used = true;
      return;
    }
    if (top === "authz") {
      addOp(base[1] === "pins" ? "staff_pin" : base[1] === "admins" ? "admin" : "admin_auth");
      if (base[1] === "pins" && ctx.staff) (Array.isArray(ctx.staff) ? ctx.staff : [ctx.staff]).forEach(addStaff);
      return;
    }
    addOp(top === "config" && /^adminToken/.test(base[1]) ? "admin_auth" : Object.prototype.hasOwnProperty.call(NODE_OP, top) ? NODE_OP[top] : "other");
    for (const v of [w.before, w.after]) {
      if (!isObj(v)) continue;
      addStaff(v.staffName); addStaff(v.staff); addId(v.staffId); addId(v.employeeId);
      addFac(v.facilityName); addFac(v.toFacility); addFac(v.facility);
      const why = [v.adjustReasonLabel, v.adjustComment, v.rejectReason, v.note].filter((x) => typeof x === "string" && x);
      if (why.length && v === w.after) reasons.add(why.join("："));
    }
    if (top === "tc5_pins") for (const d of ds) { if (d.p[1]) addStaff(d.p[1]); }
    if (/^(tc5_meals|tc5_meal_confirmations|tc5_monthly_days_import|tc5_staff_notifications)$/.test(top) && base[1]) addId(base[1]);
    if (top === "mileage") {
      for (const seg of base.slice(1)) addId(seg);
    }
    if (top === "master") {
      const chg = new Set(ds.map((d) => d.p[2]));
      if (base.length <= 2) {
        for (const k of chg) { addFac(isObj(w.before) && isObj(w.before[k]) && w.before[k].name); addFac(isObj(w.after) && isObj(w.after[k]) && w.after[k].name); }
      } else { listOf([w.before, w.after]).forEach((f) => addFac(f.name)); }
    }
  }
  if (staffRows.used) {
    const same = (x, y) => JSON.stringify(sorted(x)) === JSON.stringify(sorted(y));
    let removed = [], added = [];
    for (const [n, s] of staffRows.before) { if (!staffRows.after.has(n)) removed.push(s); else if (!same(s, staffRows.after.get(n))) touch(n, "staff_edit"); }
    for (const [n, s] of staffRows.after) if (!staffRows.before.has(n)) added.push(s);
    // 1行だけ入れ替わっていれば改名（削除は末尾の移動を伴うので、移した行の氏名は両側に現れる）
    if (removed.length === 1 && added.length === 1) { touch(removed[0].name, "staff_edit"); staff.add(added[0].name); addFac(added[0].location); }
    else {
      removed.forEach((s) => { staff.add(s.name); addFac(s.location); addOp("staff_del"); });
      added.forEach((s) => { staff.add(s.name); addFac(s.location); addOp("staff_add"); });
    }
    if (!ops.size) addOp("staff_edit");
    // 削除は「末尾の行を空いた場所へ移して末尾を消す」ので、そのままでは別人への書き換えに見える。
    // 1人が消えただけ（ほかの行の中身は同じ）なら、消えた行そのものを変更内容にする
    if (removed.length === 1 && !added.length && !staffRows.dup && [...staffRows.after].every(([n, s]) => same(s, staffRows.before.get(n)))) {
      const keep = changes.filter((c) => c.p[0] !== "tc5_staff");
      changes.length = 0;
      const nm = removed[0].name.slice(0, 80); // 全文は b にある
      changes.push(...keep, { p: ["tc5_staff", nm], b: redact(clean(removed[0]), ["tc5_staff", nm]), a: null, x: { s: nm } });
    }
  }
  function touch(n, op) {
    staff.add(n); addOp(op);
    for (const m of [staffRows.before, staffRows.after]) { const s = m.get(n); if (s) addFac(s.location); }
  }

  if (!changes.length) return null;
  (Array.isArray(ctx.staff) ? ctx.staff : [ctx.staff]).forEach(addStaff);
  if (ctx.reason) reasons.add(String(ctx.reason).slice(0, 300));
  if (!ops.size) addOp(ctx.op || "other");
  return {
    at: nowMs,
    aid: ctx.aid,
    an: ctx.name,
    ops: [...ops.keys()],
    st: [...staff],
    fc: [...fac],
    dt: [...dates].sort(),
    rs: [...reasons].join("／"),
    tg: ctx.target ? String(ctx.target).slice(0, 80) : null,
    n: changes.length,
    // ★ 変更内容は JSON の文字列で持つ。値の中の ".sv" などを RTDB に解釈させず、null（未設定）も残すため
    ch: JSON.stringify(changes),
  };
}

function sorted(v) {
  if (!isObj(v)) return v;
  const o = Object.create(null);
  for (const k of Object.keys(v).sort()) o[k] = sorted(v[k]);
  return o;
}

module.exports = { enter, run, peek, skipped, newKey, diff, buildEntry, staffIndex, OPS, HIDDEN };
