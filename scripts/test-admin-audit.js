/**
 * scripts/test-admin-audit.js — 管理者の個人識別と操作履歴（docs/features/admin-audit.md）
 *
 * 実行: node scripts/test-admin-audit.js
 * 本物の API ハンドラを、模擬の RTDB に対して動かす。ネットワーク・本番データには触れない。
 */
"use strict";
const crypto = require("crypto");
const https = require("https");
const path = require("path");
const { EventEmitter } = require("events");
const ROOT = path.join(__dirname, "..");

// 回数制限の枠（10分の固定枠）の先頭から始める（実行中に枠が変わって、回数の検査が落ちないように）
const realNow = Date.now, back = realNow() % 600000;
Date.now = () => realNow() - back;

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("  PASS  " + name); } else { fail++; console.log("  FAIL  " + name + (detail !== undefined ? "  — " + JSON.stringify(detail) : "")); }
}

const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const PROJECT = "demo-proj";
process.env.FIREBASE_DATABASE_URL = "https://db.test/honomi";
process.env.FIREBASE_PROJECT_ID = PROJECT;
process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({ project_id: PROJECT, client_email: "t@t", private_key: pair.privateKey });
process.env.TC_PIN_PEPPER = crypto.randomBytes(32).toString("hex");
process.env.TC_ENC_KEY = crypto.randomBytes(32).toString("base64");

// ===== 模擬の RTDB =====
let TREE = {}, LOG = [], HOOK = null;
const clone = (v) => JSON.parse(JSON.stringify(v));
function getAt(p) { let c = TREE; for (const k of p) { if (c === null || typeof c !== "object" || !(k in c)) return null; c = c[k]; } return c === undefined ? null : c; }
function resolve(cur, v) {
  if (v && typeof v === "object") {
    if (v[".sv"] === "timestamp") return Date.now();
    if (v[".sv"] && v[".sv"].increment) return (typeof cur === "number" ? cur : 0) + v[".sv"].increment;
    const o = Array.isArray(v) ? [] : {};
    for (const k of Object.keys(v)) o[k] = resolve(null, v[k]);
    return o;
  }
  return v;
}
function setAt(p, v) {
  let c = TREE;
  for (const k of p.slice(0, -1)) { if (c[k] === null || typeof c[k] !== "object") c[k] = {}; c = c[k]; }
  const l = p[p.length - 1];
  if (v === null) delete c[l]; else c[l] = resolve(c[l], clone(v));
}
function rtdb(method, u, body, headers) {
  const p = u.pathname.replace(/\.json$/, "").split("/").filter(Boolean).map(decodeURIComponent);
  LOG.push({ m: method, p: p.join("/"), u: u.pathname, body: body ? JSON.parse(body) : null });
  if (HOOK) { const r = HOOK(method, p, body); if (r) return r; }
  if (method === "GET") {
    let v = getAt(p);
    if (u.searchParams.get("orderBy") === '"$key"') {
      const s = JSON.parse(u.searchParams.get("startAt")), e = JSON.parse(u.searchParams.get("endAt")), n = +u.searchParams.get("limitToLast");
      const ks = Object.keys(v || {}).filter((k) => k >= s && k <= e).sort().slice(-n);
      const o = {}; ks.forEach((k) => { o[k] = v[k]; }); v = o;
    }
    return { status: 200, body: v };
  }
  const v = body ? JSON.parse(body) : null;
  if (headers["if-match"] === "null_etag" && getAt(p) !== null) return { status: 412, body: {} };
  if (method === "PUT") setAt(p, v);
  if (method === "PATCH") Object.keys(v).forEach((k) => setAt(p.concat(k.split("/").filter(Boolean)), v[k]));
  return { status: 200, body: v };
}
https.request = function (o, cb) {
  const req = new EventEmitter(); let body = "";
  req.write = (c) => { body += c; }; req.setTimeout = () => {}; req.destroy = () => {};
  req.end = () => setImmediate(() => {
    const u = new URL("https://" + o.hostname + o.path);
    const r = o.hostname === "oauth2.googleapis.com" ? { status: 200, body: { access_token: "AT", expires_in: 3600 } }
      : o.hostname === "www.googleapis.com" ? { status: 200, body: { k0: "BEGIN CERTIFICATE（形の検査用）", k1: pair.publicKey } }
      : rtdb(o.method || "GET", u, body, o.headers || {});
    if (r.drop) { req.emit("error", new Error("socket hang up")); return; }
    const res = new EventEmitter(); res.statusCode = r.status; res.headers = {}; cb(res);
    // 日本語の途中でも分かれて届くように、半端な大きさに切って渡す
    const buf = Buffer.from(JSON.stringify(r.body)), step = buf.length > 4000 ? 4001 : 7;
    for (let i = 0; i < buf.length; i += step) res.emit("data", buf.subarray(i, i + step));
    res.emit("end");
  });
  return req;
};

const S = require(path.join(ROOT, "api/_lib/secrets.js"));
const T = require(path.join(ROOT, "api/_lib/tenant.js"));
const api = (f) => require(path.join(ROOT, "api", f + ".js"));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(uid, claims) {
  const now = Math.floor(Date.now() / 1000);
  const t = b64({ alg: "RS256", kid: "k1" }) + "." + b64(Object.assign({ aud: PROJECT, iss: "https://securetoken.google.com/" + PROJECT, sub: uid, iat: now, exp: now + 3600 }, claims));
  return t + "." + crypto.createSign("RSA-SHA256").update(t).sign(pair.privateKey, "base64url");
}
const custom = (ct) => JSON.parse(Buffer.from(ct.split(".")[1], "base64url").toString("utf8"));
const exchange = (ct) => { const p = custom(ct); return idToken(p.uid, p.claims); };
let ip = 0;
async function call(f, body, from) {
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await api(f)({ method: "POST", headers: { origin: "https://rsb79692-create.github.io", "content-type": "application/json", "x-real-ip": from || "10.0.0." + (++ip % 250) }, body: body }, res);
  return { status: res.statusCode, body: res.body };
}
const audits = (c) => { const o = getAt(["audit", c || "honomi"]) || {}; return Object.keys(o).sort().map((k) => o[k]); };
const last = (c) => audits(c).pop() || {};
const ch = (e) => JSON.parse(e.ch || "[]");

function seed() {
  HOOK = null;
  const rec = (id, o) => Object.assign({ id: id, staff: "山田太郎", type: "clockIn", date: "2026-12-01", time: "08:58", workFacility: "本店" }, o);
  TREE = {
    honomi: {
      tc5_staff: [{ name: "山田太郎", employeeId: "H1", location: "本店" }, { name: "佐藤花子", employeeId: "H2", location: "二号店" }],
      master: { locations: [{ name: "本店", token: "SECRET-TOKEN-A" }] },
      tc5_pins: { "山田太郎": { hash: "h", plain: "1234" } },
      tc5_records: { r1: rec("r1"), r2: rec("r2", { type: "clockOut", time: "17:00" }) },
      tc5_approvals: { "2026-12-01__佐藤花子": true },
    },
    authz: { _meta: { v: 1 }, adminPin: S.makePinRecord("11111111"), systemAdminPin: S.makePinRecord("99999999"), adminTokens: { [S.legacyHash("urltoken")]: { enabled: true } } },
    tenants: { mantel: { tc5_staff: [{ name: "鈴木次郎", employeeId: "M1", location: "本社" }], tc5_records: {} } },
    srv: { mantel: { authz: { _meta: { v: 1 }, adminPin: S.makePinRecord("22222222") } } },
    tenantReg: { mantel: { active: true } },
  };
}
const login = async (b) => { const r = await call("auth/admin", b); return r.status === 200 ? exchange(r.body.customToken) : null; };

(async function () {
  seed();
  console.log("■ ログインと個人識別");
  const r0 = await call("auth/admin", { pin: "11111111" });
  const owner = exchange(r0.body.customToken);
  check("いまの管理者PINはそのまま使え、社長として入る", r0.status === 200 && custom(r0.body.customToken).claims.ow === true && r0.body.owner === true);
  const url = await login({ adminToken: "urltoken" });
  check("管理者URLも使えるが社長にはならない", !!url && !JSON.parse(Buffer.from(url.split(".")[1], "base64url")).ow);
  const add = await call("admin-audit", { idToken: owner, action: "add", name: "谷村" });
  check("社長は管理者を追加でき、8桁のPINが返る", add.status === 200 && /^\d{8}$/.test(add.body.pin), add);
  const stored = JSON.stringify(getAt(["authz", "admins"]));
  check("名簿にPINの平文も復号できる値も残さない", stored.indexOf(add.body.pin) < 0 && stored.indexOf("plainEnc") < 0);
  const m0 = await call("auth/admin", { pin: add.body.pin });
  const member = exchange(m0.body.customToken);
  check("個別の管理者が自分のPINで入れる（本人のID・社長の印なし）", m0.status === 200 && custom(m0.body.customToken).claims.aid === add.body.id && !custom(m0.body.customToken).claims.ow && m0.body.adminName === "谷村");
  check("同じ名前は追加できない", (await call("admin-audit", { idToken: owner, action: "add", name: "谷 村" })).status === 409);

  console.log("■ 社長だけの操作");
  for (const [n, tok] of [["個別の管理者", member], ["管理者URL", url]]) {
    check(n + "は履歴を見られない", (await call("admin-audit", { idToken: tok, action: "history", from: "2026-01-01", to: "2027-12-31" })).status === 403);
    check(n + "は管理者を追加できない", (await call("admin-audit", { idToken: tok, action: "add", name: "x" })).status === 403);
    check(n + "は管理者PINを変えられない", (await call("auth/admin-pin-set", { idToken: tok, pin: "33333333" })).status === 403);
    check(n + "は管理者URLを変えられない", (await call("auth/admin-token-set", { idToken: tok, adminToken: "newtoken" })).status === 403);
  }
  check("スタッフのトークンでは書けない", (await call("admin-write", { idToken: idToken("s:x", { r: "s" }), method: "PUT", path: ["tc5_records", "r9"], value: { a: 1 } })).status === 403);
  check("匿名では書けない", (await call("admin-write", { idToken: idToken("anon", {}), method: "PUT", path: ["tc5_records", "r9"], value: { a: 1 } })).status === 403);

  console.log("■ 変更の記録");
  const w = (o, tok) => call("admin-write", Object.assign({ idToken: tok || member }, o));
  LOG = [];
  let r = await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "09:10", adjustReasonLabel: "打刻漏れ", adjustComment: "本人申告" }, aid: "owner", an: "偽名" });
  let e = last();
  const writesL = LOG.filter((x) => x.m !== "GET");
  check("データと履歴を1回の更新で書く", r.status === 200 && writesL.length === 1 && writesL[0].p === "" && Object.keys(writesL[0].body).some((k) => k.indexOf("audit/honomi/") === 0) && "honomi/tc5_records/r1/time" in writesL[0].body, writesL);
  check("操作者はサーバが決める（画面の申告を使わない）", e.aid === add.body.id && e.an === "谷村");
  check("従業員・施設・日付・理由・操作内容が入る", e.st[0] === "山田太郎" && e.fc[0] === "本店" && e.dt[0] === "2026-12-01" && e.rs === "打刻漏れ：本人申告" && e.ops[0] === "rec_edit", e);
  check("変更前と変更後が入る", ch(e).some((c) => c.p.join("/") === "tc5_records/r1/time" && c.b === "08:58" && c.a === "09:10"), ch(e));
  check("日時はサーバの時刻", Math.abs(e.at - Date.now()) < 5000);
  await w({ method: "PATCH", path: [], value: { "tc5_records/r2/time": "17:30", "tc5_approvals/2026-12-01__山田太郎": true } });
  check("勤怠と承認の同時保存も1件に残る", last().ops.sort().join() === "approve,rec_edit" && getAt(["honomi", "tc5_records", "r2", "time"]) === "17:30" && getAt(["honomi", "tc5_approvals", "2026-12-01__山田太郎"]) === true, last());
  check("承認の一覧まるごとの置き換えはできない", (await w({ method: "PUT", path: ["tc5_approvals"], value: {} })).status === 400 && getAt(["honomi", "tc5_approvals", "2026-12-01__佐藤花子"]) === true);
  await w({ method: "PATCH", path: ["tc5_approvals"], value: { "2026-12-01__佐藤花子": true, "2026-12-01__山田太郎": null } });
  check("承認をまとめて保存しても、変わった人だけが残る", last().ops.join() === "unapprove" && last().st.join() === "山田太郎", last());
  await w({ method: "PUT", path: ["tc5_records", "r3"], value: { id: "r3", staff: "佐藤花子", type: "clockIn", date: "2026-12-02", time: "09:00" } });
  check("打刻の追加", last().ops.join() === "rec_add" && last().fc.join() === "二号店", last());
  await w({ method: "PATCH", path: ["tc5_records", "r3"], value: { deleted: true } });
  check("打刻の削除", last().ops.join() === "rec_del");
  await w({ method: "PUT", path: ["tc5_records", "r4"], value: { id: "r4", staff: "佐藤花子", serverReceivedAt: { ".sv": "timestamp" } }, src: "punch" });
  check("端末に残っていた打刻の送信と分かる（サーバ時刻も入る）", last().ops.join() === "rec_punch" && typeof getAt(["honomi", "tc5_records", "r4", "serverReceivedAt"]) === "number");
  await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "07:00" }, src: "punch" });
  check("既存の打刻の修正を「打刻の送信」に見せかけられない", last().ops.join() === "rec_edit");
  LOG = [];
  await w({ method: "PATCH", path: ["tc5_staff", "0"], value: { location: "二号店" } });
  check("従業員一覧は1回しか読まない", LOG.filter((x) => x.m === "GET" && /tc5_staff/.test(x.p)).length === 1, LOG.map((x) => x.p));
  r = await w({ method: "PUT", path: ["tc5_staff", "0"], value: { name: "山田太郎", location: "別" }, expect: { "tc5_staff/0": "佐藤花子" } });
  check("見ていた人と行が違えば 412 で書かない", r.status === 412 && getAt(["honomi", "tc5_staff", "0", "location"]) === "二号店", r);
  await w({ method: "PATCH", path: ["tc5_staff", "0"], value: { location: "本店" } });
  await w({ method: "PATCH", path: ["tc5_staff", "0"], value: { location: "二号店" }, expect: { "tc5_staff/0": "山田太郎" } });
  check("従業員情報の変更", last().ops.join() === "staff_edit" && last().st.join() === "山田太郎", last());
  r = await w({ method: "PUT", path: ["tc5_staff", "2"], value: { name: "新人", location: "本店" }, ifAbsent: true });
  check("従業員の追加（先に使われていなければ書く）", r.status === 200 && last().ops.join() === "staff_add" && last().res === "ok", last());
  r = await w({ method: "PUT", path: ["tc5_staff", "2"], value: { name: "別人", location: "本店" }, ifAbsent: true });
  check("先に使われていたら 412 で、履歴に「保存されなかった」と残る", r.status === 412 && last().res === "conflict" && getAt(["honomi", "tc5_staff", "2", "name"]) === "新人");
  await w({ method: "PATCH", path: ["tc5_staff"], value: { 0: { name: "新人", location: "本店" }, 2: null } });
  check("従業員の削除（末尾の移動を別人の変更と数えない）", last().ops.join() === "staff_del" && last().st.join() === "山田太郎", last());
  await w({ method: "PUT", path: ["master", "locations", "0"], value: { name: "本店", token: "SECRET-TOKEN-B" } });
  check("施設設定の変更（トークンの値は残さない）", last().ops.join() === "facility" && last().fc.join() === "本店" && JSON.stringify(last()).indexOf("SECRET") < 0 && ch(last()).length === 1, last());
  await w({ method: "PUT", path: ["tc5_pins", "佐藤花子"], value: { hash: "hh", plain: "5678" } });
  check("スタッフPINの変更（値は残さない）", last().ops.join() === "staff_pin" && last().st.join() === "佐藤花子" && last().ch.indexOf("5678") < 0, last());
  for (const id of ["code", "token"]) {
    await w({ method: "PUT", path: ["tc5_records", id], value: { id: id, staff: "佐藤花子", date: "2026-12-03", time: "05:55" } });
    check("打刻IDを「" + id + "」にしても中身を隠せない", last().ch.indexOf("05:55") >= 0, last().ch);
  }
  await w({ method: "PUT", path: ["viewerTokens", "abcdef"], value: { name: "労務士", enabled: true, issuedByDemoTokenId: "DEMOSECRET" } });
  check("閲覧用URLの値は、短くても残さない", last().ch.indexOf("abcdef") < 0 && last().ch.indexOf("DEMOSECRET") < 0 && last().ch.indexOf("労務士") >= 0, last().ch);
  await w({ method: "PUT", path: ["demoIssuedViewerTokens", "demoTOKEN1"], value: { viewTOKEN2: { enabled: true } } });
  check("入れ子のトークンも残さない", !/demoTOKEN1|viewTOKEN2/.test(last().ch), last().ch);
  const dv = await call("device", { idToken: member, action: "setFacility", name: "本店", lat: 34.4, lng: 135.3, radiusM: 150, enabled: true });
  check("端末の見守り設定の変更も1件で記録する", dv.status === 200 && last().ops.join() === "device" && last().an === "谷村" && audits().filter((x) => x.ops.join() === "device").length === 1, [dv, last()]);
  const n0 = audits().length;
  await call("auth/pin-set", { idToken: member, staffName: "佐藤花子", pin: "5678" });
  check("PIN設定API も記録する", audits().length === n0 + 1 && last().an === "谷村" && last().st.join() === "佐藤花子", last());
  await call("mileage", { idToken: member, action: "setSettings", ratePerKm: 20, roundMode: "round" });
  const mset = getAt(["mileage", "settings"]);
  check("移動距離の変更も記録する", !!mset && last().ops.join() === "mileage" && last().an === "谷村", { mset, l: last() });
  const n1 = audits().length;
  await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "07:00" } });
  check("値が変わらない保存は記録しない", audits().length === n1);
  await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "07:05" } }, url);
  check("管理者URLの操作は「共有」と残る", last().aid === "shared");

  console.log("■ 書けない場所");
  const before = JSON.stringify(TREE);
  // ★ URL に入る区切りは必ず符号化される（データベースの別の場所を指せない）
  const G = require(path.join(ROOT, "api/_lib/google.js"));
  for (const s of ["%2e%2e", "%2E%2E", "..%2f..", "a%2Fb", "a?print=silent", "a\\..\\b", "a#b"]) {
    LOG = [];
    await T.run("honomi", async () => { await G.dbGet("tc5_pins/" + s); await G.dbPut("tc5_pins/" + s, 1); await G.dbPutIfAbsent("tc5_pins/" + s + "2", 1); await G.dbGetRange("tc5_pins/" + s, "a", "b", "c"); });
    check("パスの区切り " + s + " は、その名前のまま1つの区切りとして扱う", LOG.length === 4 && LOG.every((x) => x.u.split("/").length === 4 && x.u.indexOf("/honomi/tc5_pins/") === 0) && LOG[0].p === "honomi/tc5_pins/" + s, LOG.map((x) => x.u));
    TREE = JSON.parse(before);
    const a1 = await w({ method: "PUT", path: ["tc5_staff", s], value: 1, ifAbsent: true });
    const a2 = await call("auth/pin-set", { tenant: "mantel", idToken: idToken("a:mantel:main", { r: "a", c: "mantel", ow: true, at: Math.floor(Date.now() / 1000), sx: Math.floor(Date.now() / 1000) + 900 }), staffName: s, pin: "1234" });
    check("  画面からの保存・PIN設定では受け付けない", a1.status === 400 && a2.status === 400 && JSON.stringify(TREE) === before, [a1, a2]);
  }
  for (const s of ["tc5_pins/..", "tc5_pins/../x", "tc5_pins//x", "tc5_pins/."]) {
    let threw = false; LOG = [];
    await T.run("honomi", () => G.dbPut(s, 1)).catch(() => { threw = true; });
    check("パス " + s + " は送らずに止める", threw && !LOG.length);
  }
  for (const [n, v] of [["加算", { time: { ".sv": { increment: 1 } } }], ["別の場所のサーバ時刻", { time: { ".sv": "timestamp" } }], ["優先度", { ".priority": 1 }], ["到着時刻での加算", { serverReceivedAt: { ".sv": { increment: 5 } } }]]) {
    r = await w({ method: "PATCH", path: ["tc5_records", "r1"], value: v });
    check("値の中の特別な書き方（" + n + "）は拒否する", r.status === 400 && JSON.stringify(TREE) === before, r);
  }
  for (const [n, o] of [
    ["値の中の特別な名前", { method: "PATCH", path: ["tc5_records", "r1"], value: JSON.parse('{"x":{"__proto__":{"a":1}}}') }],
    ["操作履歴", { method: "PUT", path: ["audit", "honomi"], value: {} }], ["認証", { method: "PUT", path: ["authz", "adminPin"], value: {} }],
    ["上の階層への抜け出し", { method: "PUT", path: ["tc5_records", "../../audit"], value: 1 }], ["上の階層（更新のキー）", { method: "PATCH", path: ["tc5_records"], value: { "../x": 1 } }],
    ["空の区切り", { method: "PATCH", path: ["tc5_records"], value: { "r1//time": 1 } }], ["打刻の一括置き換え", { method: "PUT", path: ["tc5_records"], value: {} }],
    ["打刻の一括削除", { method: "DELETE", path: ["tc5_records"] }], ["従業員一覧の削除", { method: "PATCH", path: [], value: { tc5_staff: null } }],
    ["設定（管理者URLの状態）", { method: "PUT", path: ["config", "adminTokenSet"], value: false }], ["知らない場所", { method: "PUT", path: ["xxx", "y"], value: 1 }],
    ["許可と不許可の混在", { method: "PATCH", path: [], value: { "tc5_records/r1/time": "00:00", "authz/x": 1 } }],
  ]) { r = await w(o); check(n + "は拒否し、何も書かない", r.status === 400 && JSON.stringify(TREE) === before, r); }

  console.log("■ 失敗したとき");
  HOOK = (m, p) => (m === "GET" && p.join("/") === "honomi/tc5_records/r1" ? { status: 500, body: null } : null);
  r = await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "01:00" } });
  check("変更前を読めないときは書かず 502", r.status === 502 && getAt(["honomi", "tc5_records", "r1", "time"]) === "07:05", r);
  HOOK = (m, p) => (p.join("/").indexOf("authz/admins/") === 0 ? { status: 500, body: null } : null);
  r = await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "01:00" } });
  check("管理者の名簿を読めないときは書かず 502", r.status === 502 && getAt(["honomi", "tc5_records", "r1", "time"]) === "07:05", r);
  HOOK = (m, p) => (m === "PATCH" && !p.length ? { drop: true } : null);
  r = await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "01:00" } });
  check("保存の応答が無く、保存も確かめられないときは 504（未保存と断定しない）", r.status === 504, r);
  let once = true;
  HOOK = (m, p, b) => { if (m === "PATCH" && !p.length && once) { once = false; const v = JSON.parse(b); Object.keys(v).forEach((k) => setAt(k.split("/"), v[k])); return { drop: true }; } return null; };
  r = await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "02:00" } });
  check("応答だけ失われたときは、書けた履歴を確かめて成功にする", r.status === 200 && getAt(["honomi", "tc5_records", "r1", "time"]) === "02:00", r);
  HOOK = null;

  console.log("■ 社長のPINの総当たり");
  const ipx = "10.7.7.7";
  const st = [];
  for (let i = 0; i < 10; i++) {
    st.push((await call("auth/admin", { pin: "7654321" + i }, ipx)).status);
    if (i % 3 === 0) await call("auth/admin", { pin: add.body.pin }, ipx);   // 自分のPINで入って回数を戻そうとする
  }
  const cnt = await T.run("honomi", () => S.currentCount("admin_ip", S.sanitizeKey(ipx)));
  check("個別の管理者が自分のPINで入っても、失敗の回数は戻らない", st.every((x) => x === 401) && cnt === 10, { st, cnt });
  check("失敗が続くと操作履歴に残る", audits().some((x) => x.ops.join() === "login_fail" && x.aid === "unknown"));

  const fails = () => audits().filter((x) => x.ops.join() === "login_fail");
  let f0 = fails().length;
  await Promise.all(Array.from({ length: 15 }, (_, i) => call("auth/admin", { pin: "765432" + (10 + i) }, "10.7.7.8")));
  check("同時に送っても、10回以上の失敗は1回だけ残る", fails().length === f0 + 1, fails().length - f0);
  const pinSet = (o, from) => call("auth/admin-pin-set", Object.assign({ scope: "system", pin: "31415926" }, o), from);
  check("システム管理者PINが設定済みなら、社長のPINの当否に関係なく 409", (await pinSet({ idToken: member, currentPin: "11111111" })).status === 409 && (await pinSet({ idToken: member, currentPin: "12121212" })).status === 409);
  const sysRec = getAt(["authz", "systemAdminPin"]); setAt(["authz", "systemAdminPin"], null); f0 = fails().length;
  for (let i = 0; i < 10; i++) await pinSet({ idToken: member, currentPin: "1212121" + i }, "10.7.7.9");
  setAt(["authz", "systemAdminPin"], sysRec);
  check("PIN設定の画面からの当て推量も、だれがしたか残る", fails().length === f0 + 1 && fails().pop().an === "谷村", fails().pop());
  await T.run("honomi", async () => {
    const s0 = S.slotNow(); await S.bumpAndCount("admin_ip", "slotx", s0 - 1); await S.undoCount("admin_ip", "slotx", s0 - 1);
    check("10分の区切りをまたいでも、加算した枠から引く", (await S.currentCount("admin_ip", "slotx")) === 0 && !getAt(["ratelimit", String(s0), "admin_ip", "slotx"]));
  });

  console.log("■ 履歴の中身");
  {
    const A = require(path.join(ROOT, "api/_lib/audit.js")), me = { aid: "m", name: "谷村" };
    const rec = { id: "q1", staff: "山田太郎", type: "clockOut", date: "2026-12-01", time: "18:02", timestamp: "2026-12-01T09:02:00.000Z" };
    const e = (b, a, rel) => ch(A.buildEntry(me, [{ rel: rel || "tc5_records/q1", before: b, after: a }], null, 1));
    const del = e(rec, Object.assign({}, rec, { deleted: true }));
    check("打刻の削除に、種類・時刻・日付・氏名が残る", del.length === 1 && JSON.stringify(del[0].x) === JSON.stringify({ t: "clockOut", s: "山田太郎", d: "2026-12-01", h: "18:02" }), del);
    const ts = e(rec, Object.assign({}, rec, { timestamp: "2026-12-01T12:02:00.000Z" }));
    check("計算に使う時刻だけの変更も残る", ts.length === 1 && ts[0].p[2] === "timestamp" && ts[0].x.h === "18:02", ts);
    const a = { name: "山田太郎", location: "本店" }, b = { name: "佐藤花子", location: "二号店" }, z = { name: "鈴木一", location: "本店" };
    const w2 = A.buildEntry(me, [{ rel: "tc5_staff/0", before: a, after: z }, { rel: "tc5_staff/2", before: z, after: null }], null, 1);
    check("従業員の削除は、消えた人の内容だけを残す（別人への書き換えに見せない）", w2.ops.join() === "staff_del" && ch(w2).length === 1 && ch(w2)[0].p[1] === "山田太郎" && ch(w2)[0].b.location === "本店" && ch(w2)[0].a === null, ch(w2));
    const w3 = A.buildEntry(me, [{ rel: "tc5_staff/0", before: a, after: Object.assign({}, z, { location: "二号店" }) }, { rel: "tc5_staff/2", before: z, after: null }], null, 1);
    check("削除と同時にほかの人の内容も変えたら、まとめずに全部残す", ch(w3).length > 1, ch(w3));
    const w4 = A.buildEntry(me, [{ rel: "tc5_staff", before: [a, b, Object.assign({}, b, { location: "本店" })], after: [b, Object.assign({}, b, { location: "本店" })] }], null, 1);
    check("同じ氏名の行があるときは、まとめずに全部残す", ch(w4).length > 1, ch(w4));
    check("移動距離の地点IDを code にしても、内容を隠せない", JSON.stringify(e(null, { km: 12 }, "mileage/places/code")).includes("12"));
  }

  console.log("■ 履歴の絞り込み");
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const H = (o) => call("admin-audit", Object.assign({ idToken: owner, action: "history", from: today, to: today }, o));
  const all = (await H({})).body.items;
  check("期間内のすべてが新しい順に出る", all.length === audits().length && all[0].key > all[1].key, all.length);
  const f = async (o, t) => { const i = (await H(o)).body.items; return i.length > 0 && i.length < all.length && i.every(t); };
  check("管理者で絞り込める", await f({ aid: "owner" }, (x) => x.aid === "owner"));
  check("施設で絞り込める", await f({ fac: "二号店" }, (x) => x.fc.includes("二号店")));
  check("従業員（氏名の一部・空白の違い）で絞り込める", await f({ staff: "佐 藤" }, (x) => x.st.includes("佐藤花子")));
  check("操作内容で絞り込める", await f({ op: "rec_del" }, (x) => x.ops.includes("rec_del")));
  check("期間外は出ない", (await H({ from: "2020-01-01", to: "2020-01-31" })).body.items.length === 0);
  const base = Date.now() - 1000, keep = clone(getAt(["audit", "honomi"]));
  for (let i = 0; i < 900; i++) setAt(["audit", "honomi", String(base - i).padStart(13, "0") + "_" + String(i).padStart(12, "0")], { at: base - i, aid: "bulk", an: "x", ops: ["other"], ch: "[]" });
  let cur = null, got = new Set(), pages = 0;
  do { const p = (await H({ from: "2020-01-01", aid: "bulk", cursor: cur || "" })).body; p.items.forEach((x) => got.add(x.key)); cur = p.cursor; pages++; } while (cur && pages < 30);
  check("件数が多くても、続きを読めば抜けも重なりも無い", got.size === 900, { n: got.size, pages });
  TREE.audit.honomi = clone(keep);
  const bigV = Array.from({ length: 400 }, (_, i) => ({ p: ["tc5_records", "b" + i, "time"], b: "x".repeat(1000), a: "y" + i }));
  for (let i = 0; i < 80; i++) setAt(["audit", "honomi", String(base - i).padStart(13, "0") + "_" + String(i).padStart(12, "0")], { at: base - i, aid: "big", an: "x", ops: ["other"], ch: JSON.stringify(bigV) });
  cur = null; got = new Set(); pages = 0; let maxLen = 0, one = null;
  do { const p = (await H({ from: "2020-01-01", cursor: cur || "" })).body; maxLen = Math.max(maxLen, JSON.stringify(p).length); p.items.forEach((x) => { got.add(x.key); if (x.cut) one = x; }); cur = p.cursor; pages++; } while (cur && pages < 30);
  check("変更の多い履歴が続いても応答は上限に収まり、抜けが無い", maxLen < 4000000 && got.size === 80 + Object.keys(keep).length, { maxLen, n: got.size });
  let pos = 0, rest = [];
  do { const p = (await call("admin-audit", { idToken: owner, action: "changes", key: one.key, off: pos })).body; rest = rest.concat(p.changes); pos = p.next; } while (pos);
  check("一覧で途中までの1件も、残りをすべて見られる", JSON.stringify(rest) === JSON.stringify(bigV), rest.length);
  check("社長以外は残りも見られない", (await call("admin-audit", { idToken: member, action: "changes", key: one.key })).status === 403);
  TREE.audit.honomi = clone(keep);
  for (let i = 0; i < 12; i++) setAt(["audit", "honomi", String(base - i).padStart(13, "0") + "_" + String(i).padStart(12, "0")], { at: base - i, aid: "huge", an: "x", ops: ["other"], ch: JSON.stringify([{ p: ["a", "b"], b: "x".repeat(5000000), a: 1 }]) });
  cur = null; got = new Set(); pages = 0; let bad = 0;
  do { const p = await H({ from: "2020-01-01", cursor: cur || "" }); if (p.status !== 200) { bad = p.status; break; } p.body.items.forEach((x) => got.add(x.key)); cur = p.body.cursor; pages++; } while (cur && pages < 40);
  check("巨大な履歴が並んでいても、件数を減らして全部読める", !bad && got.size === 12 + Object.keys(keep).length, { bad, n: got.size, pages });
  TREE.audit.honomi = clone(keep);
  const longName = "あ".repeat(900000);
  setAt(["audit", "honomi", String(base).padStart(13, "0") + "_000000000000"], { at: base, aid: "m", an: "谷村", ops: ["rec_edit"], st: [longName, longName + "い"], fc: [longName], rs: longName, ch: "[]" });
  const lp = await H({ from: "2020-01-01", staff: "あああ" });
  check("巨大な氏名を入れても、その日の履歴を開ける", lp.status === 200 && lp.body.items.length === 1 && JSON.stringify(lp.body).length < 20000, JSON.stringify(lp.body).length);
  TREE.audit.honomi = keep;
  {
    const treeKeep = clone(TREE), big = "x".repeat(2800000), size = (v) => Buffer.byteLength(JSON.stringify(v.body));
    await call("admin-write", { idToken: owner, method: "PUT", path: ["tc5_paid_leave_requests", "big"], value: { staffName: "山田太郎", status: "pending", leaveDates: [big] } });
    await call("admin-write", { idToken: owner, method: "PATCH", path: ["tc5_paid_leave_requests", "big"], value: { status: "approved" } });
    const n = getAt(["honomi", "tc5_staff"]).length;
    await call("admin-write", { idToken: owner, method: "PUT", path: ["tc5_staff", String(n)], value: { name: big, location: "本店" } });
    await call("admin-write", { idToken: owner, method: "DELETE", path: ["tc5_staff", String(n)] });
    const p = await H({}), sizes = [size(p)];
    for (const x of p.body.items.slice(0, 4)) sizes.push(size(await call("admin-audit", { idToken: owner, action: "changes", key: x.key })));
    check("巨大な取得日や氏名を入れて消しても、一覧も1件の詳細も応答の上限に収まる", p.status === 200 && p.body.items[0].ops.join() === "staff_del" && sizes.every((s) => s < 4000000), { sizes, ops: p.body.items[0].ops });
    const huge = [{ p: ["tc5_staff", big], b: 1, a: null, x: { s: big } }], k = String(Date.now()).padStart(13, "0") + "_ffffffffffff";
    setAt(["audit", "honomi", k], { at: Date.now(), aid: "m", an: "x", ops: ["staff_del"], ch: JSON.stringify(huge) });
    check("すでに保存された巨大な1件でも開ける", size(await H({})) < 4000000 && size(await call("admin-audit", { idToken: owner, action: "changes", key: k })) < 4000000);
    TREE = treeKeep;
  }

  console.log("■ 無効化・再発行・PIN変更");
  setAt(["authz", "admins", add.body.id, "active"], false);
  check("名簿が無効なら、ログインの時刻に関係なく書けない", (await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "03:00" } })).status === 403);
  setAt(["authz", "admins", add.body.id, "active"], true);
  const sys = await login({ pin: "99999999", scope: "system" });
  const ta = await call("auth/admin", { op: "tenantSetActive", idToken: sys, target: "mantel", active: false });
  check("会社の利用停止も履歴に残る", ta.status === 200 && last().ops.join() === "tenant" && last().aid === "sys", [ta, last()]);
  await call("auth/admin", { op: "tenantSetActive", idToken: sys, target: "mantel", active: true });
  check("システム管理者のPINを、個別の管理者と同じ値にできない", (await call("auth/admin-pin-set", { idToken: sys, scope: "system", pin: add.body.pin, currentPin: "99999999" })).body.error === "same_as_member_pin");
  await call("admin-audit", { idToken: owner, action: "rename", id: add.body.id, name: "谷村（本部）" });
  check("名前の変更が履歴に残る", last().ops.join() === "admin" && last().tg === "谷村", last());
  const off = await call("admin-audit", { idToken: owner, action: "setActive", id: add.body.id, active: false });
  check("無効化すると開いている画面からも書けない", off.status === 200 && (await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "03:00" } })).status === 403);
  check("無効化するとPIN設定・移動距離のAPIも使えない", (await call("auth/pin-set", { idToken: member, staffName: "佐藤花子", pin: "0000" })).status === 403 && (await call("mileage", { idToken: member, action: "setSettings", ratePerKm: 1, roundMode: "round" })).status === 403);
  check("無効化するとPINで入れない", (await login({ pin: add.body.pin })) === null);
  await call("admin-audit", { idToken: owner, action: "setActive", id: add.body.id, active: true });
  check("有効に戻しても以前のログインは使えない", (await w({ method: "PATCH", path: ["tc5_records", "r1"], value: { time: "03:00" } })).status === 403);
  const re = await call("admin-audit", { idToken: owner, action: "reissue", id: add.body.id });
  check("再発行すると古いPINは使えず、新しいPINで入れる", (await login({ pin: add.body.pin })) === null && (await login({ pin: re.body.pin })) !== null);
  check("社長のPINを、ほかの管理者と同じ値にできない", (await call("auth/admin-pin-set", { idToken: owner, pin: re.body.pin })).body.error === "same_as_member_pin");
  const ts = await call("auth/admin-token-set", { idToken: owner, adminToken: "newtoken" });
  check("管理者URLを変えた社長は社長のまま続けられる", ts.status === 200 && custom(ts.body.customToken).claims.ow === true && last().ops.join() === "admin_auth");
  check("社長のPINの変更が履歴に残り、値は残らない", (await call("auth/admin-pin-set", { idToken: exchange(ts.body.customToken), pin: "44444444" })).status === 200 && last().tg === "管理者PIN" && last().ch.indexOf("44444444") < 0, last());

  console.log("■ 会社の分離");
  const mo = await login({ tenant: "mantel", pin: "22222222" });
  const ma = await call("admin-audit", { tenant: "mantel", idToken: mo, action: "add", name: "マンテール管理者" });
  const mm = await login({ tenant: "mantel", pin: ma.body.pin });
  const exp = JSON.parse(Buffer.from(mm.split(".")[1], "base64url"));
  check("業務上の期限を過ぎたログインでは書けない", (await call("admin-write", { tenant: "mantel", idToken: idToken(exp.sub, Object.assign({}, exp, { sx: Math.floor(Date.now() / 1000) - 5 })), method: "PUT", path: ["tc5_records", "x0"], value: { a: 1 } })).status !== 200 && getAt(["tenants", "mantel", "tc5_records", "x0"]) === null);
  const hn = audits().length;
  r = await call("admin-write", { tenant: "mantel", idToken: mm, method: "PUT", path: ["tc5_records", "x1"], value: { id: "x1", staff: "鈴木次郎", date: "2026-12-01" } });
  check("マンテールの変更はマンテールのデータと履歴だけに入る", r.status === 200 && getAt(["tenants", "mantel", "tc5_records", "x1", "staff"]) === "鈴木次郎" && last("mantel").an === "マンテール管理者" && audits().length === hn);
  check("マンテールの管理者PINで穂乃味に入れない", (await login({ pin: ma.body.pin })) === null);
  check("マンテールの代表管理者は穂乃味の履歴を見られない", (await call("admin-audit", { idToken: mo, action: "history", from: today, to: today })).status === 401);
  check("穂乃味の管理者はマンテールへ書けない", (await call("admin-write", { tenant: "mantel", idToken: exchange(ts.body.customToken), method: "PUT", path: ["tc5_records", "x2"], value: { a: 1 } })).status === 401);
  check("マンテールの「PIN登録済み」の印は画面から書けない", (await call("admin-write", { tenant: "mantel", idToken: mm, method: "PUT", path: ["tc5_pins", "鈴木次郎"], value: { set: true } })).status === 400);
  const n2 = audits("mantel").length;
  await call("auth/pin-set", { tenant: "mantel", idToken: mm, staffName: "鈴木次郎", pin: "1234" });
  const rv = await call("auth/pin-set", { tenant: "mantel", idToken: mm, staffName: "鈴木次郎", reveal: true });
  check("PINの確認も記録する", rv.body.pin === "1234" && audits("mantel").length === n2 + 2 && last("mantel").ops.join() === "staff_pin_view");

  console.log("\n結果: " + pass + " PASS / " + fail + " FAIL");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
