/**
 * api/_lib/google.js — Google/Firebase のサーバ側資格情報まわり（依存ゼロ）
 *
 * scripts/fcm-check.js が本番稼働させている RS256 自己署名JWTの手法を流用する。
 * firebase-admin を導入しないため package.json が不要で、既存 api/*.js（CommonJS）を壊さない。
 *
 * 提供するもの:
 *   - createCustomToken(uid, claims)  Firebase Custom Token（クライアントへ返す）
 *   - getDbAccessToken()              RTDB を Rules 迂回で読み書きする OAuth2 アクセストークン
 *   - dbGet / dbPut / dbPatch         RTDB REST（Admin権限）
 *
 * ★ このファイルが扱う値はすべてサーバ専用。クライアントへ返してはならない。
 */
"use strict";

const https = require("https");
const crypto = require("crypto");
const T = require("./tenant");
const A = require("./audit");

const IDENTITY_TOOLKIT_AUD =
  "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
const DB_SCOPES =
  "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email";

let _sa = null;
function serviceAccount() {
  if (_sa) return _sa;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || "";
  if (!raw) throw new Error("service account not configured");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // 例外メッセージに鍵の中身が混ざらないよう、内容には触れない
    throw new Error("service account parse failed");
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error("service account incomplete");
  }
  _sa = parsed;
  return _sa;
}

/** 業務データ用のベース（FIREBASE_DATABASE_URL は通常 ".../honomi" で終わる） */
function dbUrlBase() {
  const u = process.env.FIREBASE_DATABASE_URL || "";
  if (!u) throw new Error("database url not configured");
  // ★ 業務データのベースは必ず /honomi のようなパスを含む。
  //   ルートURLを登録すると tc5_pins 等をルート直下（ルール未定義＝拒否）へ読みに行き、
  //   share 認証だけが静かに全滅し、bootstrap は空の plan を書き込む。
  //   /authz 側は dbRootBase() を使うため正常に見えてしまい、誤設定に気づけない。
  let p = "";
  try { p = new URL(u).pathname || ""; } catch (e) { throw new Error("database url malformed"); }
  if (p.replace(/\/+$/, "") === "") throw new Error("database url must include the data path");
  return u.replace(/\/+$/, "");
}

/**
 * ルート直下のベース（パス部分を落とす）。
 * ★ /authz は必ずここを使う。FIREBASE_DATABASE_URL の配下（= /honomi）へ置くと、
 *   現行 Rules の「/honomi に auth != null」がカスケードして匿名クライアントから
 *   丸見え・書き換え自由になる。RTDB は親の許可を子で取り消せないため、
 *   認証マテリアルは /honomi の外（ルール未定義＝デフォルト拒否の領域）に置く必要がある。
 */
function dbRootBase() {
  const u = process.env.FIREBASE_DATABASE_URL || "";
  if (!u) throw new Error("database url not configured");
  const parsed = new URL(u);
  return parsed.origin;
}

function b64url(objOrStr) {
  const s = typeof objOrStr === "string" ? objOrStr : JSON.stringify(objOrStr);
  return Buffer.from(s).toString("base64url");
}

function signRs256(sigInput, privateKey) {
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(sigInput, "ascii");
  return signer.sign(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    "base64url"
  );
}

/**
 * Firebase Custom Token を発行する。
 * クライアントは identitytoolkit の accounts:signInWithCustomToken でIDトークンへ交換する。
 * @param {string} uid   1〜128文字。氏名・PIN・トークン実値を含めないこと。
 * @param {object} claims 追加クレーム（Rules から auth.token.<name> で参照）。予約語不可・1000バイト以内。
 */
function createCustomToken(uid, claims) {
  if (typeof uid !== "string" || !uid || uid.length > 128) {
    throw new Error("invalid uid");
  }
  const sa = serviceAccount();
  // サーバ時刻が数秒進んでいても拒否されないよう iat を少し戻し、exp は上限3600に余裕を持たせる
  const now = Math.floor(Date.now() / 1000) - 10;
  const header = b64url({ alg: "RS256", typ: "JWT" });
  const payload = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: IDENTITY_TOOLKIT_AUD,
    iat: now,
    exp: now + 3500, // Custom Token の交換期限（Firebase 仕様の上限は 3600）
    uid: uid,
  };
  if (claims && Object.keys(claims).length) {
    // 1000バイト上限（Firebase 仕様）に対する保険。★代入より先に検査する
    if (Buffer.byteLength(JSON.stringify(claims)) > 900) {
      throw new Error("claims too large");
    }
    payload.claims = claims;
  }
  const sigInput = header + "." + b64url(payload);
  return sigInput + "." + signRs256(sigInput, sa.private_key);
}

// ===== OAuth2（RTDB を Admin 権限で操作するためのアクセストークン）=====

let _tokenCache = { value: "", exp: 0 };

function httpRequest(url, options, body) {
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: (options && options.method) || "GET",
        headers: (options && options.headers) || {},
      },
      function (res) {
        // ★ 受け取ったバイトを全部つないでから文字にする（分割の境目が日本語の途中に当たっても化けない）
        const chunks = [];
        let size = 0;
        const max = (options && options.maxBytes) || Infinity;
        res.on("data", function (c) {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
          size += b.length;
          if (size > max) { chunks.length = 0; const e = new Error("response too large"); reject(e); req.destroy(e); return; }
          chunks.push(b);
        });
        res.on("end", function () {
          const data = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : null; } catch (e) { parsed = null; }
          resolve({ status: res.statusCode, body: parsed, raw: data });
        });
      }
    );
    // fcm-check.js の httpRequest にはタイムアウトが無い。Serverless では必須のため追加する。
    req.setTimeout(8000, function () { req.destroy(new Error("upstream timeout")); });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getDbAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (_tokenCache.value && now < _tokenCache.exp - 60) return _tokenCache.value;

  const sa = serviceAccount();
  const header = b64url({ alg: "RS256", typ: "JWT" });
  const payload = {
    iss: sa.client_email,
    sub: sa.client_email,
    scope: DB_SCOPES,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };
  const sigInput = header + "." + b64url(payload);
  const jwt = sigInput + "." + signRs256(sigInput, sa.private_key);

  const body =
    "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" +
    encodeURIComponent(jwt);
  const res = await httpRequest(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
      },
    },
    body
  );
  if (!res.body || !res.body.access_token) {
    // 上流の応答本文は秘密を含みうるため、ステータスのみ残す
    throw new Error("oauth token failed: HTTP " + res.status);
  }
  _tokenCache = {
    value: res.body.access_token,
    exp: now + (parseInt(res.body.expires_in, 10) || 3600),
  };
  return _tokenCache.value;
}

// ===== RTDB REST（Admin権限。Rules を迂回する）=====

async function dbRequest(path, method, payload) {
  const p = String(path).replace(/^\/+/, "");
  // ★ 管理者の操作中（audit.js の enter）の書き込みは、履歴と1回の更新で書く。ここを通らない書き込みを作らない。
  const actx = method === "GET" ? null : A.peek();
  if (actx && !A.skipped(p)) return commitAudited(writesOf(p, method, payload), actx);
  const token = await getDbAccessToken();
  // "authz"（認証マテリアル）と "ratelimit"（レート制限カウンタ）はルート直下に置く。
  // どちらも /honomi の外＝ルール未定義のデフォルト拒否領域。それ以外は業務データ（/honomi）配下。
  // ★ "mileage"（移動距離申請）も同じ理由でルート直下。/honomi 配下へ置くと
  //   「auth != null」のカスケードで匿名クライアントから金額データを書き換えられる。
  //   利用ON/OFF・区間距離・km単価・承認状態はすべてサーバ経由でしか触らせない。
  // ★ "devmon"（施設端末の持ち出し監視）も同じ理由でルート直下。/honomi 配下へ置くと
  //   打刻のために開けてある経路から、監視対象の端末が自分で
  //   「監視OFF」「基準位置＝自宅」「範囲内」と書けてしまい、検知そのものを無効化できる。
  // ★ 会社コンテキストで分岐する。穂乃味（legacy）は従来の組み立てを1文字も変えない。
  //   新会社は /tenants/{cid}/… と /srv/{cid}/… へ写す（tenant.js の mapPath）。
  //   コンテキストが無ければ T.mapPath が例外を投げる（どの会社か分からないまま触らない）。
  const url = dbUrlFor(p);
  const bodyStr = payload === undefined ? null : JSON.stringify(payload);
  const headers = { Authorization: "Bearer " + token };
  if (bodyStr) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(bodyStr);
  }
  const res = await httpRequest(url, { method: method, headers: headers }, bodyStr);
  if (res.status < 200 || res.status >= 300) {
    // パスは種別のみ残し、値は残さない
    throw new Error("rtdb " + method + " failed: HTTP " + res.status);
  }
  return res.body;
}

/** dbRequest と同じ規則で、相対パスを REST の URL へ写す（会社コンテキスト必須）。 */
function dbUrlFor(p) {
  const mapped = T.mapPath(p);
  if (mapped === null) {
    const base = /^(authz|ratelimit|mileage|devmon|clockoutNotify)(\/|$)/.test(p) ? dbRootBase() : dbUrlBase();
    return base + "/" + encPath(p) + ".json";
  }
  return dbRootBase() + "/" + encPath(mapped) + ".json";
}
/**
 * パスを区切りごとに符号化する。★ URL へ入れるパスは必ずここを通す。
 * 氏名などの値に「%2e%2e」「\」「?」が混ざると、符号化しない URL では別の場所を指してしまう。
 */
function encPath(abs) {
  return String(abs).split("/").map(function (s) {
    if (!s || s === "." || s === "..") throw notWritten(new Error("unsafe db path"));
    return encodeURIComponent(s);
  }).join("/");
}

/**
 * 値が無いときだけ書く（RTDB の条件付き書き込み。if-match: null_etag）。
 * ★ 「読んでから書く」ではなく1回の要求で判定と書き込みを行う。同時に来ても1件だけが成功する。
 * @returns {Promise<boolean>} 書けたら true。既に値があれば false（HTTP 412）。
 */
async function dbPutIfAbsent(path, value) {
  const p = String(path).replace(/^\/+/, "");
  const actx = A.peek();
  if (actx && !A.skipped(p)) return putIfAbsentAudited(p, value, actx);
  return putIfAbsentRaw(p, value);
}
async function putIfAbsentRaw(p, value) {
  const token = await getDbAccessToken();
  const bodyStr = JSON.stringify(value);
  const res = await httpRequest(dbUrlFor(p), {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
      "if-match": "null_etag",
    },
  }, bodyStr);
  if (res.status === 412) return false;
  if (res.status < 200 || res.status >= 300) throw new Error("rtdb conditional PUT failed: HTTP " + res.status);
  return true;
}

const dbGet = (path) => dbRequest(path, "GET");

/**
 * 子キーの値の範囲で読む（RTDB の索引クエリ。tc5_records の date 索引用）。
 * ★ 全件取得を避けるための読み取り専用ヘルパー。パスの写像は dbRequest と同じ（会社コンテキスト必須）。
 */
async function dbGetRange(path, child, startAt, endAt, maxBytes) {
  const token = await getDbAccessToken();
  const p = String(path).replace(/^\/+/, "");
  const q = "?orderBy=" + encodeURIComponent(JSON.stringify(String(child)))
    + "&startAt=" + encodeURIComponent(JSON.stringify(String(startAt)))
    + "&endAt=" + encodeURIComponent(JSON.stringify(String(endAt)));
  const opt = { method: "GET", headers: { Authorization: "Bearer " + token } };
  if (maxBytes) opt.maxBytes = maxBytes; // 省略時は従来どおり（呼び出し元が上限を決める）
  const res = await httpRequest(dbUrlFor(p) + q, opt, null);
  if (res.status < 200 || res.status >= 300) throw new Error("rtdb range failed: HTTP " + res.status);
  return res.body;
}
const dbPut = (path, value) => dbRequest(path, "PUT", value);
const dbPatch = (path, value) => dbRequest(path, "PATCH", value);

/**
 * FIREBASE_DATABASE_URL のパス部分（例 "honomi"）を、前後のスラッシュ無しで返す。
 * ★ "honomi" をコードへ直書きしない。環境変数を正とする。
 *   dbUrlBase() 経由なので、パスを含まない誤設定はここでも throw する。
 */
function dataPathPrefix() {
  return new URL(dbUrlBase()).pathname.replace(/^\/+|\/+$/g, "");
}

// ルート直下へのマルチパス更新で許可するキーの形。
// ★ 空文字・先頭スラッシュ・".." などを弾く。ルートへの PATCH は
//   キーが "" だとデータベース全体を置換しうるため、ここは必ず閉じておく。
// ★ さらに「2セグメント以上」を必須にする。1セグメント（"authz" / "honomi"）を許すと、
//   マルチパス更新は各パスを置換するため、サブツリー全体（全スタッフPIN・全打刻データ）を
//   1回の呼び出しで消せてしまう。現在の呼び出し元は固定キーしか渡さないが、
//   将来の呼び出し追加でこの足元の穴を踏まないよう、関数側で閉じておく。
const ROOT_PATH_KEY = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)+$/;

/**
 * マルチパス更新で書き込んでよいトップレベル。
 * ★ dbPatchRoot は dbRequest のルーティング（authz/ratelimit はルート、他は /honomi 配下）を
 *   通らないため、呼び出し側が "tc5_records" のつもりで渡すと、ルート直下という
 *   まったく別の場所（Rules 未定義領域）へ静かに書かれる。許可リストで防ぐ。
 */
function allowedRootTops() {
  return ["authz", "ratelimit", "mileage", "devmon", dataPathPrefix()];
}

/**
 * ルート直下での原子的なマルチパス更新。キーは「ルートからの相対パス」。
 *
 * ★ /authz（認証マテリアル）と /honomi（業務データ）は兄弟なので、
 *   両方を書き換える操作を2回のリクエストに分けると、片方だけ成功した時点で
 *   「config と /authz が食い違う」状態が残る（管理者URLがどちらか一方でしか通らなくなる）。
 *   RTDB のマルチパス更新は全パスが一括で適用されるため、その不整合が原理的に起きない。
 *
 * 各パスの値は「マージではなく置換」。値 null はそのパスの削除。
 */
async function dbPatchRoot(map) {
  const keys = Object.keys(map || {});
  if (!keys.length) throw new Error("empty multi-path update");
  const tops = allowedRootTops();
  for (const k of keys) {
    if (!ROOT_PATH_KEY.test(k)) throw new Error("unsafe multi-path key");
    if (tops.indexOf(k.split("/")[0]) < 0) throw new Error("multi-path key outside allowed roots");
  }
  // ★ 新会社では各キーを /tenants/{cid}/… と /srv/{cid}/… へ写す（穂乃味は恒等写像）。
  //   検査（上）は写像の前に行う。呼び出し側が渡してよい形は会社によらず同じ。
  const prefix = dataPathPrefix();
  const actx = A.peek();
  if (actx) {
    return commitAudited(keys.map(function (k) {
      const rel = k.split("/")[0] === prefix ? k.split("/").slice(1).join("/") : k;
      return { rel: rel, after: map[k] };
    }), actx);
  }
  const mappedMap = {};
  for (const k of keys) mappedMap[T.mapRootKey(k, prefix)] = map[k];
  const token = await getDbAccessToken();
  const bodyStr = JSON.stringify(mappedMap);
  const res = await httpRequest(
    dbRootBase() + "/.json",
    {
      method: "PATCH",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(bodyStr),
      },
    },
    bodyStr
  );
  if (res.status < 200 || res.status >= 300) {
    // 値は残さない（パス種別のみ）
    throw new Error("rtdb multi-path update failed: HTTP " + res.status);
  }
  return res.body;
}

// ===== 管理者の操作履歴（audit.js）=====
// ★ データと履歴を、ルートへの1回の多パス更新で書く（RTDB は全パス成功か全パス失敗）。
// ★ 変更前の値を読めないときは書かない（履歴の無い変更を作らない）。

/** 会社の中の相対パス → ルートからの絶対パス（dbUrlFor と同じ規則） */
function absOf(rel) {
  if (/^tenantReg\//.test(rel)) return rel;
  const mapped = T.mapPath(rel);
  if (mapped !== null) return mapped;
  return /^(authz|ratelimit|mileage|devmon|clockoutNotify)(\/|$)/.test(rel) ? rel : dataPathPrefix() + "/" + rel;
}
function writesOf(p, method, payload) {
  if (method === "PATCH") {
    return Object.keys(payload || {}).map(function (k) { return { rel: p + "/" + k, after: payload[k], rowRel: p }; });
  }
  return [{ rel: p, after: payload === undefined ? null : payload }];
}
async function rawGet(abs, query, maxBytes) {
  const token = await getDbAccessToken();
  const res = await httpRequest(dbRootBase() + "/" + encPath(abs) + ".json" + (query || ""),
    { method: "GET", headers: { Authorization: "Bearer " + token }, maxBytes: maxBytes });
  if (res.status !== 200) throw notWritten(new Error("rtdb GET failed: HTTP " + res.status));
  return res.body;
}
/** 「サーバには何も書いていない」と言い切れる失敗に印を付ける（画面が控えへ戻してよいかの判断に使う） */
function notWritten(e) { e.written = false; return e; }

// 1件（打刻1件・従業員1人など）の深さ。部分更新でも1件ぶんを読み、だれの・どの施設のデータかを履歴に残す
const ROW_DEPTH = { master: 3, tc5_staff_notifications: 3, tc5_meal_confirmations: 3, config: 2 };
// 同じノードへの更新がこれより多ければ、1件ずつでなくノードを1回で読む（打刻は全体が大きいので多めまで1件ずつ）
const NODE_READ_MIN = 20, RECORDS_READ_MIN = 300, READ_PARALLEL = 20;
function rowOf(w) {
  const seg = w.rel.split("/");
  // 移動距離の申請は、項目ごとの更新でも申請1件（月・社員・申請ID）ぶんを1回で読む
  if (seg[0] === "mileage" && seg[1] === "requests") return seg.slice(0, 5).join("/");
  if (/^(authz|mileage|devmon|tenantReg)$/.test(seg[0])) return w.rowRel || w.rel;
  return seg.slice(0, Math.min(seg.length, ROW_DEPTH[seg[0]] || 2)).join("/");
}
function walk(v, segs) {
  for (const s of segs) {
    if (v === null || typeof v !== "object" || !Object.prototype.hasOwnProperty.call(v, s)) return null;
    v = v[s];
  }
  return v === undefined ? null : v;
}
/** staffP … tc5_staff 全体の読み取り（従業員の特定にも使うので、同じ更新の中で二度読まない） */
async function loadBefore(writes, staffP) {
  const rows = new Map(), perNode = new Map();
  for (const w of writes) {
    w.row_ = rowOf(w);
    if (rows.has(w.row_)) continue;
    rows.set(w.row_, null);
    const node = w.row_.split("/").slice(0, /^mileage\/requests\//.test(w.row_) ? 4 : /^(master|mileage|devmon)\//.test(w.row_) ? 2 : 1).join("/");
    if (!perNode.has(node)) perNode.set(node, []);
    perNode.get(node).push(w.row_);
  }
  await Promise.all([...perNode].map(async function (e) {
    const node = e[0], list = e[1];
    if (node === "tc5_staff" || (list.length > (node === "tc5_records" ? RECORDS_READ_MIN : NODE_READ_MIN) && !/^(authz|tenantReg)$/.test(node))) {
      const all = await (node === "tc5_staff" ? staffP : rawGet(absOf(node)));
      for (const r of list) rows.set(r, walk(all, r.split("/").slice(node.split("/").length)));
    } else {
      for (let i = 0; i < list.length; i += READ_PARALLEL) {
        await Promise.all(list.slice(i, i + READ_PARALLEL).map(async function (r) { rows.set(r, await rawGet(absOf(r))); }));
      }
    }
  }));
  // 同じ1件への複数の更新（項目ごとの PATCH）を、1件の変更前・変更後にまとめる
  const out = new Map();
  for (const w of writes) {
    if (!out.has(w.row_)) {
      const b = rows.get(w.row_);
      out.set(w.row_, { rel: w.row_, before: b, after: b === null ? null : JSON.parse(JSON.stringify(b)) });
    }
    const o = out.get(w.row_), rest = w.rel.split("/").slice(w.row_.split("/").length);
    o.after = withAt(o.after, rest, w.after === undefined ? null : w.after);
  }
  return [...out.values()];
}
/** v の中の segs の位置を val にしたものを返す（途中が無ければ作る） */
function withAt(v, segs, val) {
  if (!segs.length) return val;
  const o = v !== null && typeof v === "object" ? v : {};
  const cur = Object.prototype.hasOwnProperty.call(o, segs[0]) ? o[segs[0]] : null;
  Object.defineProperty(o, segs[0], { value: withAt(cur, segs.slice(1), val), enumerable: true, configurable: true, writable: true });
  return o;
}
/** 履歴の1件を組み立てる。変化が無ければ null */
async function prepareEntry(writes, ctx) {
  const staffP = rawGet(absOf("tc5_staff"));
  const [full, staffRaw] = await Promise.all([loadBefore(writes, staffP), staffP]);
  // 一覧の添字で書く従業員・施設は、その行がまだ画面で見ていた人・施設かをここで確かめる（違えば書かない）
  for (const w of full) {
    if (!ctx.expect || !Object.prototype.hasOwnProperty.call(ctx.expect, w.rel)) continue;
    if (!w.before || w.before.name !== ctx.expect[w.rel]) { const e = new Error("row changed"); e.conflict = true; throw e; }
  }
  const now = Date.now();
  const entry = A.buildEntry(ctx, full, A.staffIndex(staffRaw), now);
  return entry ? { key: "audit/" + T.current().id + "/" + A.newKey(now), entry: entry } : null;
}
async function patchRootRaw(map) {
  const token = await getDbAccessToken();
  const bodyStr = JSON.stringify(map);
  const res = await httpRequest(dbRootBase() + "/.json?print=silent", {
    method: "PATCH",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyStr) },
  }, bodyStr);
  if (res.status < 200 || res.status >= 300) {
    const e = new Error("rtdb audited update failed: HTTP " + res.status);
    if (res.status < 500) notWritten(e);
    e.upstream = res.status;
    throw e;
  }
}
async function commitAudited(writes, ctx) {
  for (const w of writes) {
    if (!w.rel || w.rel.split("/").some(function (s) { return !s; })) throw notWritten(new Error("unsafe audited path"));
  }
  const target = writes.filter(function (w) { return !A.skipped(w.rel); });
  const map = {};
  for (const w of writes) if (A.skipped(w.rel)) map[absOf(w.rel)] = w.after;
  let made = null;
  try { made = target.length ? await prepareEntry(target, ctx) : null; } catch (e) { throw notWritten(e); }
  // ★ 変化が無ければ業務データへは書かない（読んだ後に他の人が変えた内容を、履歴なしで上書きしないため）
  if (made) {
    for (const w of target) map[absOf(w.rel)] = w.after;
    map[made.key] = made.entry;
  }
  if (Object.keys(map).length) {
    try { await patchRootRaw(map); } catch (e) {
      // 応答が返らなかったときは、同じ更新で書いた履歴が在るかで結果を確かめる（在れば保存済み、無ければ未保存）
      if (e.written === false || !made) throw e;
      const saved = await rawGet(made.key + "/at").catch(function () { return undefined; });
      if (!saved) throw e; // 遅れて適用されることがあるので「未保存」とは断定しない
    }
  }
  return { ok: true };
}
/**
 * 「無ければ書く」は多パス更新に条件を付けられないため、履歴を先に書いてから条件付きで書く。
 * 履歴の res: pending（結果未確認）→ ok（保存した）／ conflict（先に使われていて保存しなかった）
 */
async function putIfAbsentAudited(p, value, ctx) {
  let made;
  try {
    made = await prepareEntry([{ rel: p, after: value }], ctx);
    // 同じ値が既にある＝保存済み。従来どおり「既に値がある」を返す
    if (!made) return false;
    made.entry.res = "pending";
    await patchRootRaw({ [made.key]: made.entry });
  } catch (e) { throw notWritten(e); }
  const ok = await putIfAbsentRaw(p, value);
  await patchRootRaw({ [made.key + "/res"]: ok ? "ok" : "conflict" })
    .catch(function (e) { console.error("[audit] result mark failed", e && e.message); });
  return ok;
}
/** 履歴だけを1件残す（データを変えない操作。PIN の確認など） */
async function auditNote(ctx, op, staffName) {
  const now = Date.now();
  const idx = A.staffIndex(await rawGet(absOf("tc5_staff")));
  const s = staffName ? idx.byName.get(staffName) : null;
  await patchRootRaw({ ["audit/" + T.current().id + "/" + A.newKey(now)]: {
    at: now, aid: ctx.aid, an: ctx.name, ops: [op], st: staffName ? [staffName] : [], fc: s && s.location ? [s.location] : [],
    dt: [], rs: "", n: 0, ch: "[]",
  } });
}
/** ログインの失敗が続いたことを残す（だれかは分からない） */
async function auditLoginFail(count, actor) {
  const now = Date.now();
  await patchRootRaw({ ["audit/" + T.current().id + "/" + A.newKey(now)]: {
    at: now, aid: actor ? actor.aid : "unknown", an: actor ? actor.name : "（不明）", ops: ["login_fail"], st: [], fc: [], dt: [], rs: "", tg: count + "回", n: 0, ch: "[]",
  } });
}
/** 履歴を1件だけ読む（いまの会社の分だけ） */
function auditOne(key) { return rawGet("audit/" + T.current().id + "/" + key); }
const AUDIT_READ_MAX = 20 * 1024 * 1024;
/** 履歴を新しい順に最大 limit 件読む（いまの会社の分だけ）。startKey 以上・endKey 以下 */
async function auditRange(startKey, endKey, limit) {
  const q = "?orderBy=" + encodeURIComponent('"$key"') + "&startAt=" + encodeURIComponent(JSON.stringify(startKey))
    + "&endAt=" + encodeURIComponent(JSON.stringify(endKey)) + "&limitToLast=" + limit;
  // 大きすぎる応答は途中で打ち切る（呼び出し側が件数を減らして読み直す）。2件までなら必ず読む
  const v = await rawGet("audit/" + T.current().id, q, limit > 2 ? AUDIT_READ_MAX : undefined);
  return Object.keys(v || {}).sort().reverse().map(function (k) { return Object.assign({ key: k }, v[k]); });
}

/** RTDB のサーバー値インクリメント。同時実行でも失われない原子的カウンタ。 */
async function dbIncrement(path, delta) {
  return dbPatch(path.replace(/\/[^/]+$/, ""), {
    [path.split("/").pop()]: { ".sv": { increment: delta } },
  });
}

// ===== Firebase ID トークンの検証（クライアントが提示するトークンを信用する前に必ず通す）=====

const X509_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
let _certCache = { keys: null, exp: 0 };
// 未知 kid による強制再取得の最短間隔（偽トークン連投での外部フェッチ増幅を防ぐ）
const CERT_FORCE_MIN_MS = 5 * 60 * 1000;
let _lastCertForce = 0;

async function googleCerts(force) {
  const now = Math.floor(Date.now() / 1000);
  if (!force && _certCache.keys && now < _certCache.exp) return _certCache.keys;
  const res = await httpRequest(X509_URL, { method: "GET" });
  // ★ ステータスと中身を検査する。エラー応答をキャッシュすると、
  //   Google の鍵ローテーション直後や一時障害で正当なIDトークンが最大1時間 401 になる。
  if (res.status !== 200 || !res.body || typeof res.body !== "object") {
    throw new Error("certs fetch failed: HTTP " + res.status);
  }
  const keys = Object.keys(res.body);
  if (!keys.length || !/BEGIN CERTIFICATE/.test(String(res.body[keys[0]] || ""))) {
    throw new Error("certs malformed");
  }
  _certCache = { keys: res.body, exp: now + 3600 };
  return res.body;
}

/**
 * Firebase ID トークンを検証し、payload を返す。不正なら throw。
 * projectId は FIREBASE_PROJECT_ID か、サービスアカウントの project_id を使う。
 */
async function verifyIdToken(idToken) {
  if (typeof idToken !== "string" || idToken.length < 20 || idToken.length > 4096) {
    throw new Error("bad token");
  }
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("bad token");

  let header, payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch (e) {
    throw new Error("bad token");
  }
  if (header.alg !== "RS256" || !header.kid) throw new Error("bad token");

  const projectId =
    process.env.FIREBASE_PROJECT_ID || serviceAccount().project_id || "";
  if (!projectId) throw new Error("project id not configured");

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error("bad token");
  if (payload.iss !== "https://securetoken.google.com/" + projectId) throw new Error("bad token");
  if (!payload.sub || typeof payload.sub !== "string") throw new Error("bad token");
  if (!(payload.exp > now)) throw new Error("expired");
  if (!(payload.iat <= now + 60)) throw new Error("bad token");

  let certs = await googleCerts();
  let pem = certs[header.kid];
  if (!pem) {
    // 鍵ローテーション直後はキャッシュに新しい kid が無い。1回だけ強制再取得する。
    // ★ ただし最短間隔を設ける。任意の kid を載せた偽トークンを連投されると、
    //   その都度 Google への外部フェッチが発生し、増幅攻撃の踏み台になる。
    const nowMs = Date.now();
    if (nowMs - _lastCertForce > CERT_FORCE_MIN_MS) {
      _lastCertForce = nowMs;
      certs = await googleCerts(true);
      pem = certs[header.kid];
    }
  }
  if (!pem) throw new Error("bad token");

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(parts[0] + "." + parts[1], "ascii");
  const ok = verifier.verify(pem, Buffer.from(parts[2], "base64url"));
  if (!ok) throw new Error("bad token");

  // ★ 会社の一致を検査する（会社間の遮断の要）。
  //   リクエストの会社（body.tenant）とトークンの会社（クレーム c。無ければ穂乃味）が
  //   食い違うトークンは、署名が正しくても無効として扱う。
  //   各 API は verifyIdToken の失敗を 401 にするので、個別の検査漏れが起きない。
  // ★ 会社コンテキストが無いまま検証を求められたら拒否する（照合できないものは通さない）。
  const ctx = T.peek();
  if (!ctx) throw new Error("tenant context missing");
  if (T.claimTenantId(payload) !== ctx.id) throw new Error("tenant mismatch");

  return payload;
}

// ===== 会社の登録簿（/tenantReg/{cid}）=====
// ★ ルート直下・Rules では読み取りのみ参照（書き込みはサーバだけ）。
//   Rules は root.child('tenantReg').child($cid).child('active') を見て、停止中の会社を拒否する。

/** 会社が利用中か。システム会社（穂乃味）は停止の対象にしない。取得失敗は throw（呼び出し側で 500）。 */
// ★ 未認証の入口（PINログイン・端末報告）でも毎回ここを通るため、短時間だけ使い回す。
//   停止の反映は最大 ACTIVE_TTL_MS 遅れるだけ（Rules 側は即時に止まる）。
const ACTIVE_TTL_MS = 5000;
const _activeCache = new Map();
async function tenantActive(cid) {
  const t = T.get(cid);
  if (!t) return false;
  if (t.system) return true;
  const c = _activeCache.get(t.id);
  if (c && Date.now() - c.at < ACTIVE_TTL_MS) return c.v;
  const v = await _tenantActiveFetch(t);
  _activeCache.set(t.id, { v: v, at: Date.now() });
  return v;
}
async function _tenantActiveFetch(t) {
  const token = await getDbAccessToken();
  const res = await httpRequest(dbRootBase() + "/tenantReg/" + t.id + "/active.json",
    { method: "GET", headers: { Authorization: "Bearer " + token } });
  if (res.status !== 200) throw new Error("tenantReg read failed: HTTP " + res.status);
  // ★ 明示的に true のときだけ利用中（未作成・false・その他はすべて停止扱い）
  return res.body === true;
}

/** 会社の登録簿を読む（全社）。システム管理者の会社一覧用。 */
async function tenantRegAll() {
  const token = await getDbAccessToken();
  const res = await httpRequest(dbRootBase() + "/tenantReg.json",
    { method: "GET", headers: { Authorization: "Bearer " + token } });
  if (res.status !== 200) throw new Error("tenantReg read failed: HTTP " + res.status);
  return res.body && typeof res.body === "object" ? res.body : {};
}

/** 会社の利用状態を書く。★ システム会社は変更不可。 */
async function tenantRegSetActive(cid, active, by) {
  const t = T.get(cid);
  if (!t || t.system) throw new Error("tenant not switchable");
  const actx = A.peek();
  if (actx) {
    await commitAudited(writesOf("tenantReg/" + t.id, "PATCH",
      { active: active === true, updatedAt: Date.now(), updatedBy: String(by || "").slice(0, 64) }), actx);
    _activeCache.delete(t.id);
    return true;
  }
  const token = await getDbAccessToken();
  const bodyStr = JSON.stringify({ active: active === true, updatedAt: Date.now(), updatedBy: String(by || "").slice(0, 64) });
  const res = await httpRequest(dbRootBase() + "/tenantReg/" + t.id + ".json", {
    method: "PATCH",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyStr) },
  }, bodyStr);
  if (res.status < 200 || res.status >= 300) throw new Error("tenantReg write failed: HTTP " + res.status);
  _activeCache.delete(t.id);
  return true;
}

module.exports = {
  createCustomToken,
  verifyIdToken,
  getDbAccessToken,
  dbGet,
  dbGetRange,
  dbPut,
  dbPatch,
  dbPutIfAbsent,
  dbIncrement,
  dbPatchRoot,
  dataPathPrefix,
  commitAudited,
  auditNote,
  auditRange,
  auditOne,
  auditLoginFail,
  httpRequest,
  tenantActive,
  tenantRegAll,
  tenantRegSetActive,
};
