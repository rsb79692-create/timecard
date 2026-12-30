/**
 * POST /api/clockout-notify — 退勤したことを社長の LINE へ知らせる。★株式会社 穂乃味専用。
 * 詳細: docs/features/clockout-notify.md
 *
 * 入力 : { idToken, eventId }   … 打刻端末が、退勤の打刻を RTDB へ送れた直後に呼ぶ
 * 出力 : { ok:true, sent:true } / { ok:true, already:true } / { ok:true, skipped:<理由> } / 失敗は { error }
 *
 * ★ 画面から受け取るのは eventId だけ。RTDB の tc5_records/{eventId} を読み、本当に退勤の打刻があり、
 *   その人が「退勤を通知する人」のときだけ送る（文面・宛先を外から決めさせない）。
 * ★ 同じ退勤では1回だけ送る。/clockoutNotify/{eventId}（ルート直下・Rules 未定義＝Admin SDK 専用）を
 *   条件付き書き込み（if-match: null_etag）で先に取ってから送るので、同時に呼ばれても1回。
 *   送信に失敗したときだけ印を消し、次の呼び出しで送り直せるようにする。
 * ★ デモ・テスト用のトークン（r が d / x）では送らない。穂乃味以外の会社は入口で断る。
 * ★ 偽の打刻（tc5_records は匿名でも書ける）への備え: 施設名は施設マスタと一致するときだけ載せ、時刻は形を検査し、
 *   1日の件数に上限（同じスタッフ3件・全体20件。/clockoutNotify/_counts/{日付}）を設ける。
 *   LINE へは eventId から作った X-Line-Retry-Key を付け、応答を受け取れずに送り直しても二重に届かないようにする。
 */
"use strict";

const H = require("./_lib/http");
const G = require("./_lib/google");
const S = require("./_lib/secrets");
const T = require("./_lib/tenant");
const C = require("./_lib/clockout-notify");

const MIN_MS = 40;
// 1トークン（端末）あたり10分の上限。退勤は1日十数件なので十分に余る。
const LIMIT_PER_TOKEN = 30;
// その日の打刻を読むときの上限（施設名を決めるためだけ。超えたら従来の施設名）
const DAY_MAX_BYTES = 4 * 1024 * 1024;
const DAY_READ_MS = 3000;

async function pushLine(token, to, text, retryKey) {
  const bodyStr = JSON.stringify({ to: to, messages: [{ type: "text", text: text }] });
  const r = await G.httpRequest("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    maxBytes: 64 * 1024,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
      Authorization: "Bearer " + token,
      "X-Line-Retry-Key": retryKey,
    },
  }, bodyStr);
  // 409 = 同じ再送キーで受け付け済み（前回は届いていた）
  return r.status === 200 || r.status === 409;
}

module.exports = T.handler(async function handler(req, res) {
  if (H.guard(req, res)) return;
  const startedAt = Date.now();
  const cid = H.correlationId();
  const done = async function (status, code) {
    await H.withMinDuration(startedAt, MIN_MS);
    return H.fail(res, status, code);
  };

  try {
    const tenant = T.current();
    if (tenant.id !== "honomi") return done(403, "feature_disabled");

    const body = req.body || {};
    const eventId = H.str(body.eventId, 64);
    if (!C.EVENT_ID_RE.test(eventId)) return done(400, "bad_request");

    let claims = null;
    try { claims = await G.verifyIdToken(H.str(body.idToken, 4096)); } catch (e) { claims = null; }
    if (!claims || typeof claims.sub !== "string") return done(401, "unauthorized");
    // デモ（管理者デモ d・スタッフテスト x）からは送らない
    if (claims.r === "d" || claims.r === "x") return done(403, "forbidden");

    const n = await S.bumpAndCount("cnotify", S.sanitizeKey(claims.sub));
    if (n > LIMIT_PER_TOKEN) {
      res.setHeader("Retry-After", "600");
      return done(429, "rate_limited");
    }

    const [rec, staffRaw, locRaw] = await Promise.all([
      G.dbGet("tc5_records/" + eventId),
      G.dbGet("tc5_staff"),
      G.dbGet("master/locations"),
    ]);
    const chk = C.check(rec, staffRaw);
    if (!chk.ok) return res.status(200).json({ ok: true, skipped: chk.reason });

    const LINE_TOKEN = T.notifyEnv("LINE_CHANNEL_ACCESS_TOKEN", tenant);
    // ★ 宛先は社長個人だけ（LINE_TO_ID_OWNER）。LINE_TO_ID はグループなので、未設定でもそちらへ倒さない（2026-12-30）。
    const LINE_TO = T.notifyEnv("LINE_TO_ID_OWNER", tenant);
    if (!LINE_TOKEN || !LINE_TO) {
      console.error("[clockout-notify] LINE not configured", cid);
      return done(503, "not_configured");
    }

    // 退勤した施設＝その日の出勤・施設変更から決める（読めなければ従来どおり打刻の施設名。通知は止めない）。
    // ★ 1回だけの印を取る前に読む（読み取りが長引いて印が sending のまま残り、通知が失われないように）。
    //   大きさ・時間に上限を付け、超えたら施設名だけ従来どおりにする。
    let workFac = "";
    try {
      const day = await Promise.race([
        G.dbGetRange("tc5_records", "date", rec.date, rec.date, DAY_MAX_BYTES),
        new Promise(function (_, rej) { setTimeout(function () { rej(new Error("timeout")); }, DAY_READ_MS).unref?.(); }),
      ]);
      workFac = C.workFacilityAt(day, rec);
    } catch (e) { console.error("[clockout-notify] day read failed", cid); workFac = ""; }

    const mark = "clockoutNotify/" + eventId;
    const claimed = await G.dbPutIfAbsent(mark, { at: { ".sv": "timestamp" }, date: rec.date, state: "sending" });
    if (!claimed) return res.status(200).json({ ok: true, already: true });

    // 1日あたりの上限（送る日の JST で数える。打刻の日付は打刻側の値なので使わない）
    const day = "clockoutNotify/_counts/" + C.todayJst();
    const sk = C.staffKey(rec.staff);
    await G.dbPatch(day, { [sk]: { ".sv": { increment: 1 } }, total: { ".sv": { increment: 1 } } });
    const cnt = (await G.dbGet(day)) || {};
    if (!(Number(cnt[sk]) <= C.DAILY_PER_STAFF) || !(Number(cnt.total) <= C.DAILY_TOTAL)) {
      try { await G.dbPatch(mark, { state: "capped" }); } catch (e) { /* 印は残っているので送らないまま */ }
      console.error("[clockout-notify] daily limit", cid);
      return res.status(200).json({ ok: true, skipped: "daily_limit" });
    }

    let sent = false;
    try { sent = await pushLine(LINE_TOKEN, LINE_TO, C.message(rec, chk.staff, C.facilityNames(locRaw), undefined, workFac), C.retryKey(eventId)); } catch (e) { sent = false; }
    if (!sent) {
      // 送れなかった印は消して、次の呼び出しで送り直せるようにする
      try { await G.dbPut(mark, null); } catch (e) { console.error("[clockout-notify] release failed", cid); }
      console.error("[clockout-notify] LINE send failed", cid);
      return done(502, "send_failed");
    }
    try { await G.dbPatch(mark, { state: "sent" }); } catch (e) { /* 送信済み。印は残っているので二重送信にはならない */ }
    console.log("[clockout-notify] sent", cid);
    return res.status(200).json({ ok: true, sent: true });
  } catch (e) {
    console.error("[clockout-notify] error", cid, e && e.message ? e.message : "unknown");
    return H.serverError(res, cid);
  }
});
