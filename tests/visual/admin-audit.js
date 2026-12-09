/**
 * tests/visual/admin-audit.js — 操作履歴・管理者の画面と、管理者の保存がサーバ経由になること（docs/features/admin-audit.md）
 *
 * 実行: node tests/visual/admin-audit.js [画像の保存先]
 *   ※ Playwright（Chromium）が必要。ネットワークはすべて模擬する（本番へ接続しない）。
 */
"use strict";
const path = require("path");
const HN = require("./harness");
const { chromium } = HN.requirePlaywright();
const { ROOT, openApp, settle, tapPin, FIXED_NOW } = HN;
const OUT = process.argv[2] || "";
let pass = 0, fail = 0;
function check(n, ok, d) { if (ok) pass++; else fail++; console.log((ok ? "  PASS  " : "  FAIL  ") + n + (!ok && d !== undefined ? "  — " + JSON.stringify(d) : "")); }

const T0 = FIXED_NOW.getTime();
const it = (i, o) => Object.assign({ key: String(T0 - i * 60000).padStart(13, "0") + "_00000000000" + i, at: T0 - i * 60000, aid: "m_0000000000000001", an: "谷村", ops: ["rec_edit"], st: [], fc: [], dt: [], rs: "", ch: "[]" }, o);
const ch = (a) => JSON.stringify(a.map(([p, b, c]) => ({ p: p.split("/"), b: b, a: c })));
// ★ 履歴の中身は、サーバと同じ組み立て（audit.js）で作る。項目も実際の保存と同じにする
const AUD = require(path.join(ROOT, "api/_lib/audit.js"));
const made = (i, o, writes) => { const e = AUD.buildEntry({ aid: "m_0000000000000001", name: "谷村" }, writes, null, 1); return it(i, Object.assign({ ops: e.ops, st: e.st, fc: e.fc, dt: e.dt, rs: e.rs, ch: e.ch }, o)); };
const REC = { id: "r1", staff: "山田 太郎", type: "clockIn", date: "2026-09-24", time: "08:58", timestamp: "2026-09-23T23:58:00.000Z", workFacility: "本店", facilityName: "本店" };
const OUTR = Object.assign({}, REC, { id: "r2", type: "clockOut", time: "18:02", timestamp: "2026-09-24T09:02:00.000Z" });
const EDIT = { time: "09:10", timestamp: "2026-09-24T00:10:00.000Z", editHistory: [{ time: "08:58", editedAt: "x" }], editedFrom: "08:58", editedByAdmin: true, editedAt: "x", editedFields: { clockIn: true }, adjustReason: "miss", adjustReasonLabel: "打刻漏れ", adjustComment: "本人申告", adjustedBy: "admin", adjustedAt: "x", adjustApprovedAt: "x", originalClockIn: "08:58", correctedClockIn: "09:10" };
const STF = { name: "佐藤 花子", location: "本店", dept: "厨房", hireDate: "2024-04-01", canSupportWork: false, role: "一般" };
const ITEMS = [
  made(1, {}, [{ rel: "tc5_records/r1", before: REC, after: Object.assign({}, REC, EDIT) }, { rel: "tc5_approvals/2026-09-24__山田 太郎", before: null, after: true }]),
  made(2, { an: "社長", aid: "owner" }, [{ rel: "tc5_staff/1", before: STF, after: { name: "佐藤 花子", location: "二号店", dept: "ホール", hireDate: "2024-05-01", canSupportWork: true, role: "主任" } }]),
  made(3, {}, [{ rel: "tc5_records/r2", before: OUTR, after: Object.assign({}, OUTR, { deleted: true }) }]),
  made(4, {}, [{ rel: "tc5_records/r2", before: OUTR, after: Object.assign({}, OUTR, { timestamp: "2026-09-24T12:02:00.000Z", mealNote: "確認済み" }) }]),
  made(5, {}, [{ rel: "tc5_paid_leave_requests/p1", before: { staffName: "佐藤 花子", leaveDates: ["2026-10-01", "2026-10-02"], status: "pending" }, after: { staffName: "佐藤 花子", leaveDates: ["2026-10-01", "2026-10-02"], status: "approved", approvedAt: "x", approvedBy: "admin", consumedSnapshot: [] } }]),
  made(8, {}, [{ rel: "tc5_correction_requests/c1", before: { staff: "山田 太郎", date: "2026-09-23", type: "clockOut", status: "pending" }, after: { staff: "山田 太郎", date: "2026-09-23", type: "clockOut", status: "rejected", rejectedAt: "x" } }]),
  made(9, {}, [{ rel: "tc5_meals/H1", before: { staffName: "山田 太郎", dates: { "2026-09-22": { taken: true } } }, after: { staffName: "山田 太郎", dates: { "2026-09-22": { taken: false } } } }]),
  made(10, {}, [{ rel: "documents/d1", before: { title: "9月の資料", isActive: true, downloadURL: "u" }, after: { title: "9月の資料", isActive: false } }]),
  made(6, {}, [{ rel: "tc5_monthly_review_status/2026-09", before: null, after: { reviewed: true, reviewedAt: "x", reviewedBy: "admin" } }]),
  it(7, { tg: "<img src=x onerror=window.__xss=1>", an: "<b>x</b>", aid: "shared", ops: ["facility"], fc: ["二号店"], ch: ch([["master/locations/1/name", "<script>window.__xss=1</script>", "二号店"]]) }),
];
function server(calls, st) {
  return (p, b) => {
    calls.push({ p, b });
    if (p === "/api/admin-write") return st.write || { body: { ok: true } };
    if (p !== "/api/admin-audit") return null;
    if (b.action === "admins") return { body: { admins: st.admins, ownerLabel: "社長" } };
    if (b.action === "history" && st.history) return st.history(b);
    if (b.action === "changes") return { body: b.off ? { changes: JSON.parse(ch([["tc5_records/z9/time", "01:00", "02:22"]])), next: 0 } : { changes: JSON.parse(ch([["tc5_records/z1/time", "01:00", "01:11"]])), next: 1 } };
    if (b.action === "history") return { body: b.cursor ? { items: [it(9, { st: ["鈴木 一郎"] })], cursor: null } : { items: ITEMS, cursor: "c1" } };
    if (b.action === "add") { st.admins.push({ id: "m_0000000000000002", name: b.name, active: true }); return { body: { id: "m_0000000000000002", pin: "12345678" } }; }
    if (b.action === "setActive") { st.admins.find((a) => a.id === b.id).active = b.active; return { body: { ok: true } }; }
    if (b.action === "reissue") return { body: { pin: "87654321" } };
    return { body: { ok: true } };
  };
}
async function open(browser, w, h, query, o) {
  const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, serviceWorkers: "block", locale: "ja-JP", timezoneId: "Asia/Tokyo" });
  const calls = [], st = { admins: [{ id: "m_0000000000000001", name: "谷村", active: true }] };
  const { page } = await openApp(browser, ROOT, query, Object.assign({ context, api: server(calls, st) }, o || {}));
  const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.evaluate(() => goPin()); await settle(page);
  await tapPin(page, "11111111"); await settle(page);
  const n = await page.evaluate(() => screen);
  if (n !== "admin") { await page.evaluate(() => { if (window.pinOk) window.pinOk(); }); await settle(page); }
  return { context, page, calls, st, errs };
}
const txt = (p) => p.evaluate(() => document.body.innerText);
const tab = async (p, t) => { await p.evaluate((x) => setTab(x), t); await settle(p); };
const click = async (p, t) => { await p.evaluate((x) => { const b = [...document.querySelectorAll("button")].filter((e) => e.offsetParent !== null && e.textContent.trim() === x).pop(); if (!b) throw new Error("no button " + x); b.click(); }, t); await settle(p); };
const wide = (p) => p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const shot = async (p, n) => { if (OUT) await p.screenshot({ path: path.join(OUT, n + ".png"), fullPage: true }); };

(async function () {
  const browser = await chromium.launch();
  for (const [vn, w, h] of [["スマホ", 390, 844], ["PC", 1280, 900]]) for (const [tn, q] of [["穂乃味", "?token=tokHonten"], ["マンテール", "?c=mantel&token=tokHonten"]]) {
    const L = tn + "・" + vn + ": ";
    const { context, page, calls, st, errs } = await open(browser, w, h, q);
    let t = await txt(page);
    check(L + "管理者PINで入ると「操作を記録中」と名前が出る", t.includes("操作を記録中：" + (tn === "穂乃味" ? "社長" : "代表管理者")), t.slice(0, 200));
    check(L + "社長には操作履歴・管理者のタブが出る", t.includes("操作履歴") && /管理者\n|\n管理者/.test(t));
    await tab(page, "audit"); await settle(page); t = await txt(page);
    check(L + "履歴に操作者・従業員・施設・前後の値・理由が出る", ["谷村", "打刻の修正・勤怠の承認", "山田 太郎", "本店", "08:58 → 09:10", "理由：打刻漏れ：本人申告"].every((x) => t.includes(x)), t.slice(0, 900));
    check(L + "内部の項目（英語の名前）は出さない", !/edit(History|ed)|adjust[A-Z]|approved(At|By)|reviewed|timestamp/.test(t), t);
    check(L + "出勤か退勤かが分かり、時刻が先頭に出る", (await page.evaluate(() => document.querySelector(".aud-item .aud-ch").textContent)) === "出勤 08:58 → 09:10");
    check(L + "削除は、消した打刻の種類と時刻が分かる", t.includes("退勤 18:02 を削除"));
    check(L + "勤務時間の計算に使う時刻だけをずらした変更も出る", t.includes("退勤 勤務時間の計算に使う時刻 2026/9/24 18:02 → 2026/9/24 21:02"));
    check(L + "有給の承認・月次精査も日本語で出る", ["有給申請 2026/10/01、2026/10/02 状態 申請中 → 承認", "月次精査 2026/09 なし → 精査済み：はい", "修正申請 2026/09/23 退勤 状態 申請中 → 却下", "賄い 2026/09/22 賄い はい → いいえ", "資料 9月の資料 有効 はい → いいえ"].every((v) => t.includes(v)), t);
    check(L + "いまの条件が出て、絞り込みは閉じている", t.includes("2026/") && !(await page.$("#aud-staff")));
    check(L + "履歴の中身は文字として出す（実行されない）", !(await page.evaluate(() => window.__xss)) && t.includes("<b>x</b>"));
    check(L + "横にはみ出さない", (await wide(page)) <= 0, await wide(page));
    await shot(page, "audit-" + (tn === "穂乃味" ? "honomi" : "mantel") + "-" + w);
    await click(page, "残り2件を見る"); check(L + "残りの変更を開ける", (await txt(page)).includes("応援あり いいえ → はい"));
    await click(page, "続きを見る"); t = await txt(page); check(L + "続きが後ろに足される", t.includes("鈴木 一郎") && t.includes("08:58 → 09:10") && !t.includes("続きを見る"));
    await click(page, "絞り込む"); await page.fill("#aud-staff", "佐藤"); await shot(page, "filter-" + (tn === "穂乃味" ? "honomi" : "mantel") + "-" + w); await page.selectOption("#aud-op", "staff_edit"); await page.selectOption("#aud-aid", "m_0000000000000001"); await page.selectOption("#aud-fac", "本店");
    await click(page, "表示する");
    const last = calls.filter((c) => c.b.action === "history").pop().b;
    check(L + "選んだ条件で絞り込む", last.staff === "佐藤" && last.op === "staff_edit" && last.aid === "m_0000000000000001" && last.fac === "本店" && /^\d{4}-/.test(last.from) && !last.cursor, last);
    check(L + "表示すると閉じ、条件は文字で残る", !(await page.$("#aud-staff")) && (await txt(page)).includes("「佐藤」")); await click(page, "絞り込む");
    check(L + "開き直しても条件が残る", (await page.inputValue("#aud-staff")) === "佐藤" && (await page.inputValue("#aud-op")) === "staff_edit");
    await tab(page, "admins"); t = await txt(page); check(L + "管理者の一覧が出る", t.includes("谷村") && t.includes("有効"));
    await shot(page, "admins-" + (tn === "穂乃味" ? "honomi" : "mantel") + "-" + w);
    await click(page, "管理者を追加"); await page.fill("#adm-name", "新しい管理者"); await shot(page, "add-" + w); await click(page, "追加する"); t = await txt(page);
    check(L + "追加するとPINが1回だけ出る", t.includes("1234 5678") && t.includes("新しい管理者さんのPIN"), t.slice(-300));
    await shot(page, "pin-" + w); await click(page, "閉じる"); check(L + "閉じるとPINは残らない", !(await page.content()).includes("1234 5678") && (await txt(page)).includes("新しい管理者"));
    await page.evaluate(() => adminSetActive("m_0000000000000001", false)); await settle(page); await click(page, "無効にする"); await settle(page);
    check(L + "無効にできる", st.admins[0].active === false && (await txt(page)).includes("無効"));
    // 管理者の保存
    page.__netLog.length = 0; calls.length = 0;
    await page.evaluate(async () => { window.__r = await Promise.all([1, 2, 3].map((i) => authFetch(FB_URL + "/tc5_records/" + encodeURIComponent("r あ" + i) + ".json", { method: "PATCH", body: JSON.stringify({ time: "0" + i + ":00" }) }).then((r) => r.ok))); });
    const wr = calls.filter((c) => c.p === "/api/admin-write");
    check(L + "管理者の保存はサーバ経由で、押した順に送る", wr.length === 3 && wr.every((c, i) => c.b.path.join("/") === "tc5_records/r あ" + (i + 1) && c.b.method === "PATCH" && (c.b.tenant || "honomi") === (tn === "穂乃味" ? "honomi" : "mantel")), wr);
    check(L + "データベースへ直接書かない", !page.__netLog.some((x) => /firebasedatabase/.test(x.host) && x.method !== "GET"));
    st.write = { status: 504, body: { error: "result_unknown" } };
    check(L + "結果が分からないときは通信エラーとして扱う", await page.evaluate(() => authFetch(FB_URL + "/tc5_records/r1.json", { method: "PATCH", body: "{}" }).then(() => false, () => true)));
    st.write = { status: 412, body: { error: "conflict" } };
    check(L + "先に使われていたときは 412 を返す", (await page.evaluate(() => authFetch(FB_URL + "/tc5_staff/9.json", { method: "PUT", headers: { "if-match": "null_etag" }, body: "{}" }).then((r) => r.status))) === 412 && calls.filter((c) => c.p === "/api/admin-write").pop().b.ifAbsent === true);
    check(L + "送信後に「書き込み中」が残らない", (await page.evaluate(() => _appWritesInFlight)) === 0);
    await page.evaluate(() => document.querySelector(".admin-close-btn").click()); await settle(page);
    check(L + "閉じると履歴と名簿を端末のメモリに残さない", await page.evaluate(() => auditSt.items === null && auditSt.admins === null));
    check(L + "画面のエラーが無い", !errs.length, errs);
    await context.close();
  }
  for (const [n, q, o] of [["個別の管理者", "?token=tokHonten", { member: "谷村" }]]) {
    const { context, page, calls } = await open(browser, 390, 844, q, o);
    const t = await txt(page);
    check(n + "には自分の名前だけが出て、履歴・管理者のタブは出ない", t.includes("操作を記録中：谷村") && !t.includes("操作履歴"));
    await tab(page, "audit"); await tab(page, "admins");
    check(n + "は履歴を取りに行かない", !calls.some((c) => c.p === "/api/admin-audit"));
    await shot(page, "member-390"); await context.close();
  }
  // ===== 条件に合う操作が見つかるまで探す・変更の多い1件 =====
  {
    const { context, page, calls, st } = await open(browser, 390, 844, "?token=tokHonten");
    let n = 0;
    st.history = () => (++n < 4 ? { body: { items: [], cursor: String(T0 - n * 86400000) + "_000000000000" } } : { body: { items: [it(5, { st: ["見つかった人"], cut: true, ch: ch([["tc5_records/z1/time", "01:00", "01:11"]]) })], cursor: null } });
    await tab(page, "audit"); await page.waitForFunction(() => document.body.innerText.includes("見つかった人"));
    check("見つからない間は、押し直さなくても続きを探す", n === 4 && calls.filter((c) => c.b.action === "history").length === 4);
    await click(page, "残りの変更を見る"); await page.waitForFunction(() => document.body.innerText.includes("02:22"));
    check("変更の多い1件は、残りを取りに行って全部出す", (await txt(page)).includes("01:11"));
    await context.close();
  }
  {
    const { context, page, calls } = await open(browser, 390, 844, "?token=tokHonten");
    await tab(page, "audit"); await click(page, "絞り込む"); await page.selectOption("#aud-op", "staff_del"); await click(page, "続きを見る");
    const h = calls.filter((c) => c.b.action === "history");
    check("条件を変えただけで続きを見ても、違う条件の結果を混ぜない", h.length === 2 && h[1].b.cursor === "c1" && h[1].b.op === "", h.map((c) => c.b.op));
    const hid = await page.evaluate(() => {
      const f = (a) => auditChanges({ ch: JSON.stringify(a) }).map((r) => (r.t || r.l + " " + r.b + " → " + r.a)).join("|"), ok = { p: ["tc5_staff", "1", "dept"], b: "a", a: "b", x: { s: "x" } };
      return [f([ok, { p: ["tc5_paid_leave_balances", "updatedAt"], b: null, a: { staffName: "山田 太郎", remainDays: 40 } }]), f([ok, { p: ["tc5_paid_leave_requests", "id"], b: null, a: { status: "approved" } }]), f([ok, { p: ["tc5_records", "r1", "id"], b: "r1", a: "r2", x: { t: "clockIn" } }])];
    });
    check("データの番号を内部項目と同じ名前にしても、変更を隠せない", hid[0].includes("残日数：40") && hid[1].includes("承認") && hid[2].includes("r1 → r2"), hid);
    // 資料の削除
    calls.length = 0;
    const del = await page.evaluate(() => docsDeactivate(["d1", "d2"]).then(() => true, () => false)), dw = calls.filter((c) => c.p === "/api/admin-write");
    check("資料をまとめて削除しても、保存は1回", del && dw.length === 1 && JSON.stringify(dw[0].b.value) === JSON.stringify({ "d1/isActive": false, "d1/downloadURL": "", "d2/isActive": false, "d2/downloadURL": "" }), dw.map((c) => c.b));
    // 保存より前に読み始めた一覧では戻さない
    await page.evaluate(() => { window.__g = _adminWriteGen; window.__p = adminWrite(FB_URL + "/tc5_correction_requests/c1.json", "PATCH", { body: '{"status":"approved"}' }); window.__d = adminPollStale(window.__g); return window.__p.then(() => 0); }); await settle(page);
    const stale = await page.evaluate(() => [window.__d, adminPollStale(window.__g), adminPollStale(_adminWriteGen)]);
    check("保存と重なった一覧の応答は使わず、終わったら使う", JSON.stringify(stale) === "[true,true,false]", stale);
    // 未送信の打刻
    const iso = await page.evaluate(() => { const rec = { id: "e9", staff: "山田 太郎", time: "09:00" }, keep = punchOutboxPending; window.punchOutboxPending = () => [{ eventId: "e9", rec }]; const a = punchOutboxMergeInto([]); window.punchOutboxPending = keep; a[0].time = "10:00"; return rec.time; });
    check("画面で未送信の打刻を直しても、送る内容は変わらない", iso === "09:00", iso);
    await context.close();
  }
  // ===== 管理者のトークンが無いまま保存しない =====
  const patch = (page, src) => page.evaluate((s) => authFetch(FB_URL + "/tc5_records/r1.json", { method: "PATCH", body: JSON.stringify({ time: "09:00" }), tcSrc: s || undefined }).then((r) => r.status, () => "通信エラー"), src);
  const direct = (page) => page.__netLog.filter((x) => /firebasedatabase/.test(x.host) && x.method !== "GET").length;
  for (const [tn, q] of [["穂乃味", "?token=tokHonten"], ["マンテール", "?c=mantel&token=tokHonten"]]) {
    const { context, page, calls } = await open(browser, 390, 844, q);
    let mode = "abort";
    await page.route("**securetoken.googleapis.com/**", (r) => (mode === "abort" ? r.abort() : mode === "dead" ? r.fulfill({ status: 400, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: '{"error":{"message":"TOKEN_EXPIRED"}}' }) : r.fallback()));
    page.__netLog.length = 0; calls.length = 0;
    await page.evaluate(() => { _fbTokenExpiry = 0; });
    const a = await patch(page), role = await page.evaluate(() => _jwtClaims(_fbIdToken).r);
    check(tn + ": トークンの更新に失敗しても匿名・施設端末へ下がらず、直接書かない", a === "通信エラー" && role === "a" && direct(page) === 0 && !calls.some((c) => c.p === "/api/admin-write"), [a, role, direct(page)]);
    mode = "dead"; const d = await patch(page); await settle(page);
    check(tn + ": 更新を断られたら入り直しを案内し、直接書かない", d === "通信エラー" && direct(page) === 0 && (await txt(page)).includes("入り直してください"), d);
    await context.close();
  }
  {
    const { context, page, calls } = await open(browser, 390, 844, "?token=tokHonten");
    // 昇格に失敗して匿名のままの管理画面
    page.__netLog.length = 0; calls.length = 0;
    await page.evaluate(async () => { const a = await anonymousSignIn(); _fbIdToken = a.idToken; _fbTokenExpiry = Date.now() + 3600000; _authRole = "anon"; });
    const s = await patch(page); await settle(page);
    check("管理者のトークンが無い管理画面からは保存せず、入り直しを案内する", s === 403 && direct(page) === 0 && (await txt(page)).includes("保存していません"), [s, direct(page)]);
    await patch(page, "punch");
    check("端末に残っていた打刻の送信は止めない", direct(page) === 1, direct(page));
    await context.close();
  }
  {
    const { context, page } = await open(browser, 390, 844, "?token=tokHonten");
    await page.evaluate(() => establishSession("staff", { staffName: "山田 太郎", pin: "1234" }, 5000));
    check("遅れて届いたスタッフのログインで、管理者のトークンを上書きしない", (await page.evaluate(() => _jwtClaims(_fbIdToken).r)) === "a");
    await context.close();
  }
  await browser.close();
  console.log("\n結果: " + pass + " PASS / " + fail + " FAIL"); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
