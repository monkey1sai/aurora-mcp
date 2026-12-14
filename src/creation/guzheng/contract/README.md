# 現代 21 弦古箏契約 v1

## 樂譜與 MCP 接線

`project.js` 的 `createProject({ instrument: GUZHENG_21, ... })` 建立啟用古箏的第一軌。`enableGuzheng(project, index = 0, expectedRevision?)` 可在既有音軌明確啟用並補音符 ID，原有音高、節奏、力度、音色和其他軌資料都會保留。`compose(project)` 在空白的古箏軌生成新譜時，將音高對到最近的定弦音，同距取較低音。`compose` 和 `applyPhrase` 遇到已有音符的古箏軌會回 `GUZHENG_SCORE_EXISTS`，作者可透過既有 `setTrack` 明確更換樂譜。

只有自動化的古箏軌可直接作曲或套用樂句，原事件的拍點、值和相對順序會保留。若原自動化超出新樂句時長，或自動展演會寫入同一個 macro，`applyPhrase` 回 `GUZHENG_AUTOMATION_CONFLICT`，原譜維持原樣。

MCP 可在 `Create` 和 `Track` 增加選填的 `instrument`，在 `on` 事件增加選填的 `id` 和 `guzheng`，並在 Track 或 Project 驗證呼叫 `validateProject` 檢查跨欄位條件。舊軌的 `on` 維持原格式。現代軌的 `on` 需要在該軌唯一的 `id`，自動化事件則維持原事件種類。`Create` 和 `Track` 共用 `score.js` 的 `GUZHENG_21` 常數。`validateGuzhengFields(fields, duration)` 可重用於事件 refinement，完整 project 上限沿用 `validateProject`。

通過事件格式驗證後，MCP `set_track` 可用 `validateAuthoredGuzhengEvents(events, previousEvents)` 檢查作者提供的替換事件。`add_track` 可用同一函式，省略 `previousEvents`。作者可用 `user` 或 `score` 標記新增及修改的欄位。隨替換事件帶回 `inferred` 時，必須和同音軌、同事件 ID 的舊欄位完整一致，包含 `protected`。完整 project 的匯入、輸出與渲染保留合法的 `inferred` 欄位，來源標記本身無法證明編排器可以覆寫它。

音軌中的 `instrument` 和 `events` 片段範例如下。

```json
{
  "instrument": { "id": "guzheng-21", "version": 1, "tuning": "d-pentatonic" },
  "events": [{
    "type": "on", "id": "theme-1", "beat": 0, "note": 62, "vel": 0.76, "dur": 1,
    "guzheng": {
      "string": { "value": 11, "source": "score", "protected": true },
      "rightFinger": { "value": "index", "source": "user", "protected": false },
      "pluck": { "value": "strong", "source": "score", "protected": true },
      "bend": { "value": { "points": [{ "offsetBeats": 0, "cents": 0 }, { "offsetBeats": 0.5, "cents": 100 }] }, "source": "score", "protected": true }
    }
  }]
}
```

`score.js` 匯出 `GUZHENG_21_TUNING`，由第 1 弦高音 D6 到第 21 弦低音 D2，索引加一即弦號。`note` 為音符起音的目標 MIDI 音高，按滑曲線記錄相對該音高的音分變化。`openString` 只表示同音空弦候選，泛音及預按音需要由演奏模組另行定弦。每個技法欄位都經 `{ value, source, protected }` 標記，可逐欄位指定來源和保護。`source` 可用 `score`、`user`、`inferred`。`GUZHENG_FIELDS`、`GUZHENG_FIELD_SOURCES`、`GUZHENG_HANDS`、`GUZHENG_FINGERS`、`GUZHENG_PLUCKS`、`GUZHENG_DIRECTIONS`、`GUZHENG_VOICES` 可供 schema 共用。

| 欄位 | 值與用途 |
| --- | --- |
| `string` | 1 至 21 的弦號 |
| `hand`、`rightFinger`、`leftFinger` | 撥弦主手及兩手個別指法 |
| `pluck`、`damp` | 強、弱、一般或無撥弦，及相對於起音的止音 `{ offsetBeats, hand, finger? }`。單獨止音以 `pluck: none` 加 `damp` 表示 |
| `bend`、`vibrato` | 依時間遞增的按滑 `{ points: [{ offsetBeats, cents }] }`，以及揉弦 `{ offsetBeats, depthCents, rateHz }` |
| `tremolo` | 搖指 `{ rateHz }`，起訖使用該音符的拍點與音長 |
| `glissando` | 刮奏 `{ direction, toString }`，方向依音高，起弦由 `string` 指定。刮奏低往高時弦號遞減 |
| `harmonic` | 泛音 `{ partial }`，整數 2 至 8 |
| `arpeggio`、`voice` | 琶音事件可跨手共用 `{ group, order }`，`hand` 可分配兩手。`voice` 可標記 `melody` 或 `accompaniment`，同拍可並存 |

## 演奏模組接線

`compose.js` 匯出 `guzhengPerformancePlan(project, scope?)` 和 `applyGuzhengPerformance(project, { scope?, expectedRevision? }, { planGuzheng, verifyInferred? })`。`scope` 可指定 `{ kind: 'score' }`、`{ kind: 'section', startBeat, endBeat, trackIndex? }`、`{ kind: 'note', trackIndex, eventId }`。分段以起音拍點是否落在 `[startBeat, endBeat)` 為準。計畫包含種子、速度、曲長、revision 及所有現代古箏軌，事件依拍點及 ID 排序，`selected` 標示可編輯音符，其餘音符提供重疊與指法衝突的上下文。每個事件包含 `{ id, note, beat, vel, dur, selected, openString, fields }`。

第三層可由 `src/creation/guzheng/performance/**` 匯出同步 `planGuzheng(plan)`，`mcp/guzheng-performance/**` 載入後傳入。回傳 `{ edits, conflicts }`，每筆 edit 為 `{ trackIndex, eventId, fields }`，`fields` 只提供原始技法值，例如 `{ string: 11, leftFinger: 'thumb' }`。其來源由共用層標為 `inferred`。有任何衝突時會原子保留原譜及 revision。成功時可補入範圍內缺少的欄位，或調整來源已查證且未鎖定的系統欄位。`user`、`score` 欄位維持作者指定，即使 `protected` 為 `false`。結果為 `{ status, project, plan, conflicts }`，`status` 可為 `applied`、`unchanged` 或 `conflict`。若呼叫時 solver 尚未接入，會回 `GUZHENG_PERFORMANCE_UNAVAILABLE`。

共用層會記錄同一程序中已成功編排的回傳物件及其技法值，後續編排可調整這些欄位。完整 project 經 JSON 往返後，主機有自己的可信編排紀錄時，可傳入同步 `verifyInferred({ revision, trackIndex, eventId, field, beat, dur, note, vel, value })`。回傳 `true` 代表已依本次 project 和既有紀錄核實該欄位。MCP `compose_music` 收到客戶端 project 時可省略此 callback，系統仍可補齊空白欄位。等值提案維持原欄位及來源。若要更改作者指定或來源未查證的欄位，衝突建議為 `edit-notation`。

衝突格式為 `{ code, trackIndex, eventId, beat, string, action, remedies }`，例如 `{ "code": "hand-busy", "trackIndex": 0, "eventId": "theme-1", "beat": 0.5, "string": 11, "action": "bend", "remedies": ["change-fingering", "change-timing"] }`。`string` 未定時用 `null`。分類和可建議的改法由 `GUZHENG_CONFLICT_CODES` 與 `GUZHENG_REMEDIES` 匯出。需要更動音高或時間時，由呼叫端依建議發起明確的樂譜編輯。

## 取樣模組和兩種 worker 接線

`render.js` 維持同步 `renderProject(project, options?, { renderGuzhengTrack } = {})`。第二層在 Node 和瀏覽器各自載入適用的 `src/dsp/guzheng/**` 音源和資料 provider，載入完成後把同步 `renderGuzhengTrack({ track, automation, plan, seed, bpm, lengthBeats })` 傳進第三個參數。`track` 為計畫中的 `{ trackIndex, instrument, events }`，`automation` 傳遞該軌非音符事件。音源需處理自己支援的自動化或明確回報不支援。`mcp/guzheng/**` 可在 Node 提供本機音源載入，瀏覽器 worker 則依站點的靜態建置和已授權資料來源載入。

音源回傳 `{ L, R, lastActive? }`，兩聲道均為 `Float32Array`，長度等於 `plan.frames`。`lastActive` 為截尾時仍在活動的聲部數。共用層處理軌道 gain、pan、mute、混音、峰值、淡出及 WAV。未接音源時回 `GUZHENG_RENDER_UNAVAILABLE`。傳入的 callback 若丟出錯誤，錯誤會原樣傳給呼叫端，因此 provider 在建立錯誤時須用公開錯誤碼及文字，避免帶出私有取樣內容、位置、識別或憑證。取樣、載入函式及 provider 設定只放在 runtime 閉包。既定聲源是 CC0 真人撥弦優先起音搭配物理模型及演奏模擬。

`renderPlan(project, { sampleRate: 48000, bitDepth: 24, tailSeconds: 2 })` 為內容 98 秒的專案規畫含尾音 100 秒、4,800,000 frames 及含標頭 28,800,044 bytes。這組設定低於既有 Cloud Worker 的 32,000,000 bytes 音訊上限。雲端仍由自身 upload budget 擋超額 WAV，本機延用現有 render 上限。
