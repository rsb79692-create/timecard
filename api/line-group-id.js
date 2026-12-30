/**
 * POST /api/line-group-id — 【一時利用】通知を送る LINE グループの groupId を調べる受け口。
 * groupId が取れたらこのファイルを消す（2026-12-30 ユーザー承認）。
 * ★ 合言葉（URL の k）が合うときだけ動く。残すのは groupId だけで、本文・氏名・userId は記録しない。
 */
"use strict";

const crypto = require("crypto");

const KEY_SHA256 = "7d53d1916984042df66245f1070bf972d6a9023754e3177efe4e7777da955463";

function keyOk(k) {
  const got = crypto.createHash("sha256").update(typeof k === "string" ? k : "").digest();
  return crypto.timingSafeEqual(got, Buffer.from(KEY_SHA256, "hex"));
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  if (!keyOk((req.query || {}).k)) return res.status(404).end();
  const body = req.body || {};
  const list = Array.isArray(body.events) ? body.events.slice(0, 20) : [];
  list.forEach(function (item) {
    const src = (item && item.source) || {};
    const id = src.type === "group" ? String(src.groupId || "") : "";
    if (/^C[0-9a-f]{32}$/.test(id)) console.log("[line-group-id] " + id);
  });
  return res.status(200).json({ ok: true });
};
