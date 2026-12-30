# 退勤の LINE 通知（穂乃味専用）

2026-12-11 ユーザー指示。指定したスタッフが退勤を打刻したら、そのたびに社長の LINE へ知らせる。
宛先は朝出勤確認と同じ `LINE_CHANNEL_ACCESS_TOKEN` / `LINE_TO_ID`（Vercel 環境変数）。
★ 2026-12-30 から `LINE_TO_ID` は社長個人ではなく「通知専用」グループ（社長・谷村さん）。対象者を増やすと、その人の退勤がグループの全員に見える。

## 文面

`谷村さん 退勤 18:05（ナナイロ）` … 姓（`tc5_staff` の `lastName`。無ければ氏名）＋「さん」・打刻時刻（`time`。`H:MM`/`HH:MM` の完全一致だけ）・施設（**退勤した時点の勤務先**＝その日の出勤・施設変更から決めたもの → `workFacility` → `facilityName` → `homeFacility` のうち、**施設マスタ `master/locations` にある名前**の最初のもの。無ければ施設を付けない）。
  - ★ 退勤の打刻には勤務先が入らず、`facilityName` は「押した端末の施設、無ければ所属施設」。応援先で働いて施設URLの無い端末で退勤すると所属施設が出たため（2026-12-14 ユーザー指摘）、サーバが `tc5_records` を `date` 索引でその日だけ読み、`workFacilityAt()`（画面の `getCurrentWorkFacility` と同じ決め方）で勤務先を決める。読めないときは従来の順で決め、通知は止めない。
当日（JST）以外の退勤（オフラインで後から届いた分）は時刻の前に日付を付ける（例 `谷村さん 退勤 12/10 16:22（ミュゲ貝塚）`。2026-12-11 ユーザー指摘：日付が無く今日の退勤に見えた）。

## 流れ

```
退勤の打刻 → 端末保存（punch-outbox）→ RTDB へ PUT 成功（オフラインで後から届いた分も同じ）
  → punchOutboxFlush の成功分岐で clockOutNotifyAfterSend(rec, eventId)   … 結果を待たない。例外も打刻へ波及させない
      ├ 穂乃味（TENANT_ID==="honomi"）かつ uiMode==="normal" かつ punchOutboxEnabled() のときだけ
      ├ 手元の staffList で対象者か（clockOutNotifyOn）を見て、対象者だけ呼ぶ（通信を増やさない）
      └ POST /api/clockout-notify { idToken, eventId }。5xx・通信失敗だけ 30秒後・2分後に送り直す
/api/clockout-notify
  ├ 穂乃味以外は 403。デモのトークン（r が d / x）は 403。トークンごとに10分30回まで
  ├ RTDB の tc5_records/{eventId} と tc5_staff を読み、退勤・7日以内・登録済み・対象者かを確かめる
  ├ /clockoutNotify/{eventId} を条件付き書き込み（if-match: null_etag）で取れたときだけ送る＝同じ退勤は1回
  ├ 1日（送る日の JST）の上限: 同じスタッフ3件・全体20件（/clockoutNotify/_counts/{日付}。鍵は氏名のハッシュ）。超えたら印を capped にして送らない
  └ LINE へは eventId から作った X-Line-Retry-Key を付ける。失敗したら印を消す（次の呼び出しで送り直す。前回が実は届いていたら LINE が 409 を返し、送信済みとして扱う＝二重に届かない）
```

- 画面から受け取るのは `eventId` だけ。宛先・文面の組み立てはサーバが行い、文面に入るのは管理者だけが書ける氏名・形を確かめた時刻・施設マスタにある施設名だけ（任意の文字列を載せさせない）。
- 送るのは端末の打刻（punch-outbox 経由）だけ。管理者の勤怠修正で足した退勤では送らない。
- ★ 残る制限: `tc5_records` は匿名でも書けるため、偽の退勤（や本物の退勤の上書き）で通知を鳴らせる。文面は上の範囲に限られ、件数は1日の上限まで。根本の対策は `tc5_records` の Rules を締めること（人の確認が必要・未対応）。
  偽の退勤で同じスタッフの1日の上限（3件）を先に使い切ると、その日の本物の通知は出ない。件数の印 `/clockoutNotify/_counts/{日付}` は消さずに残る（1日1件の小さい記録）。
- 印を `sending` で取った直後に関数が落ちる・件数の加算で例外が出ると、その退勤は通知されない（二重送信より取りこぼしを選んだ）。画面からの送り直しはページを開いている間だけ（30秒後・2分後）。

## 対象者（「退勤を通知する人」）

- 管理画面の従業員の編集に「退勤を通知する人（退勤したら社長のLINEへ知らせる）」のチェック（穂乃味だけ表示）。
- 保存先は `tc5_staff[i].clockOutNotify`（管理者の書き込み＝`/api/admin-write` 経由・操作履歴つき）。
- 判定: `true` → 対象／`false` → 対象外／未設定 → 既定の氏名だけ対象。**既定の氏名は無し**（2026-12-30 ユーザー指示で `谷村純一` を外した＝チェックを入れた人だけ通知する）。
  チェックの状態が既定と同じなら項目を持たせず、違うときだけ `true` / `false` を保存する。
- ★ 判定関数 `clockOutNotifyOn` と既定の氏名は `index.html` と `api/_lib/clockout-notify.js` で同じにする（テストで照合）。

## 送信済みの印

- `/clockoutNotify/{eventId}` = `{ at, date, state:"sending"|"sent" }`。ルート直下・Rules 未定義（Admin SDK 専用）。
  `/honomi` 配下へ置かない（匿名で書けるため、印を先に書いて通知を止められる）。
- 経路の判定は `api/_lib/google.js`（`dbUrlFor` / `absOf`）と `api/_lib/tenant.js`（`SERVER_TOPS_RE`）の正規表現に `clockoutNotify` を足している。
- 印は手で消さない（消すと再送の契機で同じ退勤がもう一度届く）。

## テスト

`node scripts/test-clockout-notify.js`（送信なし・本番データ非アクセス）。
