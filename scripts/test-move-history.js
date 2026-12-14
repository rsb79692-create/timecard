/**
 * 施設移動の履歴（管理者メニュー「施設移動」タブ）の回帰テスト
 * 依存パッケージなし・送信なし・本番データ非アクセス
 *
 * 実行: node scripts/test-move-history.js
 *
 * 目的:
 *   打刻（出勤・施設変更・退勤）から日ごとの施設の区間を正しく組み立てること、
 *   配列の順番ではなく timestamp の順で判定すること、
 *   穂乃味だけに出してマンテールでは出さないこと、未取得の月を0件と書かないことを固定する。
 *
 * 方式:
 *   index.html の MOVE-HISTORY ブロックだけを抜き出して vm で評価する。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8").replace(/\r\n/g, "\n");
const tenantJs = fs.readFileSync(path.join(__dirname, "..", "api", "_lib", "tenant.js"), "utf8");

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}

const S = html.indexOf("// ===== MOVE-HISTORY =====");
const E = html.indexOf("// ===== MOVE-HISTORY-END =====");
if (S < 0 || E < 0) { console.error("ERROR: MOVE-HISTORY ブロックが見つかりません。"); process.exit(1); }
const ctx = {};
vm.createContext(ctx);
vm.runInContext(html.slice(S, E), ctx);

let n = 0;
function rec(staff, date, time, type, extra) {
  n++;
  return Object.assign({ id: "r" + n, staff, date, time, type, timestamp: date + "T" + time + ":00+09:00" }, extra || {});
}

console.log("\n[1] 1日の区間");
{
  const recs = [
    rec("田中", "2026-12-01", "13:00", "clockOut", { facilityName: "支店A" }),
    rec("田中", "2026-12-01", "05:30", "clockIn", { facilityName: "本店", homeFacility: "本店" }),
    rec("田中", "2026-12-01", "09:00", "facilityChange", { facilityName: "支店A", fromFacility: "本店", homeFacility: "本店" }),
    rec("田中", "2026-12-01", "10:00", "breakStart", { facilityName: "支店A" }),
    rec("田中", "2026-12-01", "10:30", "breakEnd", { facilityName: "支店A" }),
  ];
  const days = ctx.buildStaffMoveDays(recs, "田中", "本店");
  check("1日分になる", days.length === 1);
  const d = days[0];
  check("配列順でなく時刻順で2区間（休憩は無視）", d.segs.length === 2, JSON.stringify(d.segs));
  check("1区間目は本店 5:30〜9:00", d.segs[0].fac === "本店" && d.segs[0].from === "05:30" && d.segs[0].to === "09:00");
  check("2区間目は支店A 9:00〜13:00", d.segs[1].fac === "支店A" && d.segs[1].from === "09:00" && d.segs[1].to === "13:00" && d.segs[1].change);
  check("移動ありになる", d.moved && d.changed && !d.open);
  check("行った施設は本店・支店A", d.facs.join(",") === "本店,支店A");
}

console.log("\n[2] 移動なし・終日応援・勤務中");
{
  const recs = [
    rec("佐藤", "2026-12-02", "06:00", "clockIn", { facilityName: "本店" }),
    rec("佐藤", "2026-12-02", "15:00", "clockOut", { facilityName: "本店" }),
    rec("佐藤", "2026-12-03", "06:00", "clockIn", { facilityName: "支店B", workFacility: "支店B", isSupportWork: true }),
    rec("佐藤", "2026-12-03", "15:00", "clockOut", { facilityName: "支店B" }),
    rec("佐藤", "2026-12-04", "06:00", "clockIn", { facilityName: "本店" }),
    rec("佐藤", "2026-12-05", "06:00", "clockIn", { facilityName: "本店", deleted: true }),
    rec("別人", "2026-12-02", "06:00", "clockIn", { facilityName: "支店A" }),
  ];
  const days = ctx.buildStaffMoveDays(recs, "佐藤", "本店");
  check("削除済み・別人を数えない（3日）", days.length === 3, days.map(d => d.date).join(","));
  check("登録施設だけの日は移動なし", !days[0].moved);
  check("終日ほかの施設の日は移動あり（施設変更なし）", days[1].moved && !days[1].changed);
  check("退勤のない日は勤務中", days[2].open && days[2].segs[0].to === null);
  const cnt = ctx.countMoveFacilityDays(days);
  check("施設ごとの日数（本店2・支店B1）", cnt["本店"] === 2 && cnt["支店B"] === 1);
}

console.log("\n[3] 区間にしない施設変更");
{
  const recs = [
    rec("鈴木", "2026-12-06", "08:00", "facilityChange", { facilityName: "支店A" }),
    rec("鈴木", "2026-12-06", "09:00", "clockIn", { facilityName: "本店" }),
    rec("鈴木", "2026-12-06", "10:00", "facilityChange", { facilityName: "本店" }),
    rec("鈴木", "2026-12-06", "12:00", "clockOut", { facilityName: "本店" }),
    rec("鈴木", "2026-12-06", "13:00", "facilityChange", { facilityName: "支店B" }),
  ];
  const d = ctx.buildStaffMoveDays(recs, "鈴木", "本店")[0];
  check("出勤前・同じ施設・退勤後の施設変更は区間にしない", d.segs.length === 1 && d.segs[0].to === "12:00", JSON.stringify(d.segs));
  check("移動なし", !d.moved);
}

console.log("\n[4] 一覧");
{
  const recs = [
    rec("田中", "2026-12-01", "05:30", "clockIn", { facilityName: "本店" }),
    rec("田中", "2026-12-01", "09:00", "facilityChange", { facilityName: "支店A" }),
    rec("田中", "2026-12-01", "13:00", "clockOut", { facilityName: "支店A" }),
    rec("田中", "2026-12-02", "05:30", "clockIn", { facilityName: "支店B" }),
    rec("田中", "2026-12-02", "13:00", "clockOut", { facilityName: "支店B" }),
    rec("佐藤", "2026-12-01", "06:00", "clockIn", { facilityName: "本店" }),
    rec("佐藤", "2026-12-01", "15:00", "clockOut", { facilityName: "本店" }),
    rec("中村", "2026-12-01", "06:00", "clockIn", { facilityName: "本店" }),
    rec("中村", "2026-12-01", "08:00", "facilityChange", { facilityName: "支店A" }),
    rec("中村", "2026-12-01", "15:00", "clockOut", { facilityName: "支店A" }),
  ];
  const staff = [{ name: "田中", location: "本店" }, { name: "佐藤", location: "本店" }, { name: "中村", location: "本店" }];
  const list = ctx.buildMoveOverview(recs, staff);
  check("移動した人だけ（佐藤は出さない）", list.length === 2 && !list.some(o => o.staff === "佐藤"));
  check("移動日数の多い順", list[0].staff === "田中" && list[0].movedDays === 2 && list[1].movedDays === 1);
  check("行った施設に登録施設を含めない", list[0].facs.join(",") === "支店A,支店B");
  check("出勤日数", list[0].workDays === 2);
  const odd = ctx.buildMoveOverview([
    rec("constructor", "2026-12-01", "06:00", "clockIn", { facilityName: "支店A" }),
  ], [{ name: "constructor", location: "本店" }]);
  check("組み込みの名前のスタッフでも崩れない", odd.length === 1 && odd[0].home === "本店");
}

console.log("\n[5] 1人ずつ・1日〜月末");
{
  const staff = [{ name: "田中", location: "本店" }, { name: "退職者", location: "本店", status: "退職" }, { name: "佐藤", location: "本店" }];
  const recs = [rec("退職者", "2026-12-01", "06:00", "clockIn", { facilityName: "本店" }), rec("外部", "2026-12-01", "06:00", "clockIn", { facilityName: "本店" })];
  const opts = ctx.buildMoveStaffOptions(recs, staff);
  check("在籍者は名簿の順、打刻のある退職者などは後ろ", opts.join(",") === "田中,佐藤,退職者,外部", opts.join(","));
  const days = ctx.buildStaffMoveDays([
    rec("田中", "2026-12-03", "06:00", "clockIn", { facilityName: "本店" }),
    rec("田中", "2026-12-03", "09:00", "facilityChange", { facilityName: "支店A" }),
    rec("田中", "2026-12-03", "13:00", "clockOut", { facilityName: "支店A" }),
  ], "田中", "本店");
  const rows = ctx.buildMonthMoveRows(days, "2026-12");
  check("12月は31行", rows.length === 31);
  check("2027年2月は28行", ctx.buildMonthMoveRows([], "2027-02").length === 28);
  check("出勤のない日は day:null", rows[0].day === null && rows[30].day === null);
  check("3日に移動が入る", rows[2].date === "2026-12-03" && rows[2].day && rows[2].day.moved);
  check("曜日（2026-12-01 は火曜）", rows[0].wd === 2);
  check("月の形が違えば空", ctx.buildMonthMoveRows([], "2026-1").length === 0);
}

console.log("\n[6] 画面と会社ごとの出し分け");
{
  check("穂乃味は moveHistory:true", /features:\{[^}]*supportPick:true,moveHistory:true\}/.test(html));
  check("マンテールは moveHistory:false", /features:\{[^}]*supportPick:false,moveHistory:false\}/.test(html));
  check("サーバ側も同じ値", tenantJs.includes("supportPick: true, moveHistory: true }") && tenantJs.includes("supportPick: false, moveHistory: false }"));
  check("タブのボタンはフラグが真のときだけ", html.includes('(tenantFeature("moveHistory")?\'<button class="tab-btn \'+(adminTab==="moves"'));
  check("描画もフラグが真のときだけ", html.includes('if(adminTab==="moves"&&tenantFeature("moveHistory")){'));
  const b = html.indexOf('if(adminTab==="moves"&&tenantFeature("moveHistory")){');
  const blk = html.slice(b, html.indexOf('if(adminTab==="morning"){', b));
  check("未取得の月は読み込み中と出し、0件にしない", blk.includes("var mvRecs=mvKnown?") && blk.indexOf("読み込み中") > 0 && blk.indexOf("読み込み中") < blk.indexOf("buildMonthMoveRows"));
  check("1日〜月末の行で描く", blk.includes("buildMonthMoveRows(mvDays,selMonth)"));
  check("過去の日の退勤なしは勤務中と出さない", html.includes('var to=sg.to===null?(d.date===mvToday?"勤務中":"退勤なし")'));
  check("人の選択肢は esc を通す", blk.includes('<option value="\'+esc(n)+\'"'));
}

console.log("\n結果: " + pass + " PASS / " + fail + " FAIL");
process.exit(fail ? 1 : 0);
