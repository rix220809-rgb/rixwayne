# Our Memories V10.8.0

## 本版更新
- 重要節日提醒分級：生日/週年 60,30,21,14,7,3,1,0；一般情人節 21,14,7,3,1,0；其他節日 30,14,7,3,1,0。
- 新增卡皮生日 4/19。
- 每 100 天里程碑改為 14,7,3,1,0 天提醒。
- 今日必答題庫更新為 420 題；沿用 daily_question_assignments，420 題走完前不重複。
- 經期結束支援「昨天 / 今天 / 自訂日期」回溯登記。
- 新增 27 張回顧照片：本次原始清單 1–26 + 30；27/28/29 因與既有回憶重複未新增。
- force=true 測試通知不再寫入正式 notification_logs，避免測試吃掉自然排程通知。

## Supabase
這版節日與里程碑提醒規則有變更，因此需要重新 Deploy：
`supabase/functions/send-daily-reminders/index.ts`

Cron 時間不需要重建，仍沿用目前 special_event 19:00 等既有排程。

本版不需要新增資料表或 SQL migration。
