/**
 * tests/visual/punch-entry-refresh.js — 打刻画面へ入るたびに、その日の打刻を取り直すことを確かめる（PUNCH-ENTRY-REFRESH）
 *
 * 実行: node tests/visual/punch-entry-refresh.js
 *   ※ Playwright（Chromium）が必要。ネットワークはすべて模擬する（本番の Firebase・Vercel へは接続しない）。
 *
 * 場面（穂乃味・マンテールの両方）: 二号店の端末を起動したあとで、同じ人が本店の端末で出勤した（サーバにだけ入る）。
 *   二号店の端末をそのまま使い続け、その人が名前を選んでPINを入れる。
 *   ・取り直しが届くまでは打刻ボタンを押せない
 *   ・届いたら「出勤中：本店」になり、退勤・施設変更が押せ、出勤は押せない（同じ日に2回目の出勤を作らない）
 *   ・取り直しに失敗したら、従来どおり端末の内容で打刻でき、「最新の打刻状態を取得できていません」を出す
 */
"use strict";

const HN = require("./harness");
const { chromium } = HN.requirePlaywright();
const { ROOT, settle, tapStaffPin, FIXED_NOW, installRoutes } = HN;
const TODAY = "2026-09-24";

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  — " + JSON.stringify(detail) : "")); }
}

async function scenario(browser, tenant, mode) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block", locale: "ja-JP", timezoneId: "Asia/Tokyo" });
  const page = await ctx.newPage();
  await page.clock.install({ time: FIXED_NOW }); await page.clock.pauseAt(FIXED_NOW);
  await page.addInitScript(() => { try { delete window.Notification; } catch (e) {} });
  await installRoutes(page, ROOT, {});
  const server = {}; // 起動時は山田の当日打刻が無い
  let gets = 0, hold = null, failing = false;
  const re = tenant === "honomi" ? /firebasedatabase\.app\/honomi\/tc5_records/ : /firebasedatabase\.app\/tenants\/mantel\/tc5_records/;
  await page.route(re, async (route) => {
    const req = route.request(), u = new URL(req.url());
    if (req.method() !== "GET") return route.fulfill({ status: 200, contentType: "application/json", body: req.postData() || "null" });
    // 数えるのは当日分の取得だけ（ログイン後の過去分の取得は別の処理）
    if (u.searchParams.get("startAt") === '"' + TODAY + '"' && u.searchParams.get("endAt") === '"' + TODAY + '"') gets++;
    if (hold) await hold;
    if (failing) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    const st = (u.searchParams.get("startAt") || '""').replace(/"/g, ""), en = (u.searchParams.get("endAt") || '""').replace(/"/g, "");
    const v = {};
    for (const [k, r] of Object.entries(server)) if (!u.searchParams.get("orderBy") || (r.date >= st && r.date <= en)) v[k] = r;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(v) });
  });
  await page.goto(HN.APP + (tenant === "honomi" ? "?token=tokNigo" : "?c=mantel&token=tokNigo"), { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.evaluate(() => { const s = staffList.find((x) => x.name === "山田 太郎"); s.canSupportWork = true; });
  // 起動した後で、本店の端末で出勤した
  server.rec_x = { id: "rec_x", eventId: "rec_x", staff: "山田 太郎", type: "clockIn", date: TODAY, time: "09:31", timestamp: "2026-09-24T00:31:00.000Z", facilityName: "本店", workFacility: "本店", homeFacility: "本店" };
  for (let i = 0; i < 6; i++) { try { await page.clock.runFor(10000); } catch (e) {} await page.waitForTimeout(20); }
  const g0 = gets;
  let release = null, authRelease = null;
  if (mode === "hold") hold = new Promise((r) => { release = r; });
  if (mode === "fail") failing = true;
  if (mode === "parallel" || mode === "slowauth") {
    const authHold = new Promise((r) => { authRelease = r; });
    await page.route("**/api/auth/staff", async (route) => { await authHold; return route.fallback(); });
  }
  await page.evaluate(() => selStaff("山田 太郎")); await settle(page);
  if (mode === "slowauth") {
    // PIN の確認が8秒を超えて長引き、同時に読み始めた分が打ち切られた → 打刻画面へ入るときに1回だけ取り直す
    let releaseGet = null;
    hold = new Promise((r) => { releaseGet = r; });
    await page.evaluate(() => { ["1", "2", "3", "4"].forEach((x) => window.sTap(x)); });
    for (let i = 0; i < 20 && gets === g0; i++) { try { await page.clock.runFor(200); } catch (e) {} await page.waitForTimeout(50); }
    try { await page.clock.runFor(9000); } catch (e) {}
    await page.waitForTimeout(100);
    hold = null; releaseGet();
    authRelease(); await settle(page); await settle(page);
    const t = await page.evaluate(() => ({ screen, wait: _punchEntryWait, fail: _punchEntryFail, txt: document.getElementById("app").innerText }));
    check("マンテール: 認証が長引いて先読みが打ち切られたら、打刻画面で取り直して最新の状態にする",
      t.screen === "punch" && gets >= g0 + 2 && !t.wait && !t.fail && t.txt.includes("出勤中：本店"), { g0, gets, screen: t.screen, wait: t.wait, fail: t.fail });
    await ctx.close();
    return;
  }
  if (mode === "parallel") {
    // PIN の確認の応答を止めたまま、当日分の取得が始まっていること（認証と直列にしない）
    await page.evaluate(() => { ["1", "2", "3", "4"].forEach((x) => window.sTap(x)); });
    for (let i = 0; i < 20 && gets === g0; i++) { try { await page.clock.runFor(200); } catch (e) {} await page.waitForTimeout(50); }
    check("マンテール: PIN の確認と同時に当日分を読み始める", gets > g0, { g0, gets });
    authRelease(); await settle(page); await settle(page);
    try { await page.clock.runFor(1000); } catch (e) {}
    await settle(page);
    const n = gets;
    const t = await page.evaluate(() => ({ screen, txt: document.getElementById("app").innerText }));
    check("マンテール: 読み始めた分を使い、打刻画面でもう一度取りに行かない", t.screen === "punch" && n === g0 + 1 && t.txt.includes("出勤中：本店"), { n, g0, screen: t.screen });
    await ctx.close();
    return;
  }
  await tapStaffPin(page, "1234");
  const btns = () => page.evaluate(() => {
    const o = {};
    const N = { clockIn: "出勤", clockOut: "退勤", breakStart: "休憩開始", breakEnd: "休憩終了" };
    Array.from(document.querySelectorAll("#app button.btn-punch")).forEach((b) => { const m = /doPunch\('(\w+)'\)/.exec(b.getAttribute("onclick") || ""); if (m) o[N[m[1]]] = !b.disabled; });
    return { o, txt: document.getElementById("app").innerText, screen, pick: document.querySelectorAll(".btn-support-pick").length };
  });
  const L = tenant === "honomi" ? "穂乃味" : "マンテール";
  if (mode === "hold") {
    const b = await btns();
    check(L + ": 取り直しが届くまでは打刻ボタンを押せず、施設を選ぶ画面も出さない", b.screen === "punch" && b.pick === 0 && Object.values(b.o).length === 4 && Object.values(b.o).every((x) => !x) && b.txt.includes("本日の打刻状態を確認しています"), b.o);
    release(); hold = null; await settle(page); await settle(page);
  }
  try { await page.clock.runFor(9000); } catch (e) {}
  await settle(page);
  const b = await btns();
  if (mode === "fail") {
    // 穂乃味の応援ありの人は、出勤前は「施設を選ぶ画面」から始まる（端末の内容では出勤前のため）
    if (tenant === "honomi") check(L + ": 取り直しに失敗しても打刻を始められる（施設を選ぶ画面）", b.pick > 0, b.o);
    else {
      check(L + ": 取り直しに失敗しても打刻できる（端末の内容で判定）", b.o["出勤"] === true, b.o);
      check(L + ": 失敗したことを画面に出す", b.txt.includes("最新の打刻状態を取得できていません"));
    }
  } else {
    check(L + ": 打刻画面へ入るときに当日分を取り直す", gets > g0, { g0, gets });
    check(L + ": ほかの施設での出勤を知り「出勤中：本店」と出る", b.txt.includes("出勤中：本店"), b.txt.slice(0, 200));
    check(L + ": 退勤・施設変更を押せ、出勤は押せない", b.o["退勤"] === true && b.o["出勤"] === false, b.o);
    check(L + ": 施設変更のボタンが出る", /施設変更/.test(b.txt));
    await page.evaluate(() => doPunch("clockIn")); await settle(page);
    const ins = await page.evaluate(() => records.filter((r) => r.staff === "山田 太郎" && r.date === "2026-09-24" && r.type === "clockIn" && !r.deleted).length);
    check(L + ": 同じ日に2回目の出勤を作らない", ins === 1, ins);
    // 取り直しの間に未送信の打刻の送信が終わり（未送信の一覧から外れ）、しかも応答には間に合わなかったとき、手元から消さない
    const kept = await page.evaluate(async () => {
      const rec = { id: "ev_out", eventId: "ev_out", staff: "山田 太郎", type: "clockOut", date: "2026-09-24", time: "09:40", timestamp: "2026-09-24T00:40:00.000Z", facilityName: "二号店" };
      records.push(JSON.parse(JSON.stringify(rec)));
      const realPending = punchOutboxPending, realFetch = fetchRecordsRange;
      window.punchOutboxPending = () => [{ eventId: "ev_out", rec }];
      window.fetchRecordsRange = () => { window.punchOutboxPending = realPending; return Promise.resolve({}); };
      screen = "home"; render(); screen = "punch"; render();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      window.fetchRecordsRange = realFetch;
      return { kept: records.some((r) => r.id === "ev_out"), wait: _punchEntryWait };
    });
    check(L + ": 取り直しの間に送信が終わった打刻を手元から消さない", kept.kept === true && kept.wait === false, kept);
  }
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const t of ["honomi", "mantel"]) {
      console.log("■ " + t);
      await scenario(browser, t, "ok");
      await scenario(browser, t, "hold");
      await scenario(browser, t, "fail");
    }
    await scenario(browser, "mantel", "parallel");
    await scenario(browser, "mantel", "slowauth");
  } catch (e) { fail++; console.log("  FAIL  例外: " + (e && e.stack || e)); }
  await browser.close();
  console.log("\n結果: " + pass + " PASS / " + fail + " FAIL");
  process.exit(fail ? 1 : 0);
})();
