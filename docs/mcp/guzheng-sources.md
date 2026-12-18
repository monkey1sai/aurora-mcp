# 古箏 21 弦音色來源與短版試聽

買家匯入已經錯開拍點的琶音時，在 `compose_music` 的 `notes` 批次附上 `setExpandedArpeggios`，例如 `[{"group":"arc","eventIds":["first","second"]}]`。每組須包含同名群組的全部音符 ID，按 `order` 從 0 連續排列，拍點嚴格遞增。這些音保留原拍點及琶音標記。未列出的組仍按 `order × 0.15` 拍延遲，同拍琶音不用宣告。每次指定都會取代整張清單，省略則沿用，傳空陣列可撤回。宣告與作品版本一起儲存，讀回時見 `expandedArpeggios`。重送讀回的清單只核對版本內容，不會修改設定。

空白作品首次寫入時，每音可用 `notation` 取代 `techniques`，保留每欄的 `value`、`source` 和 `protected`。僅允許未鎖定的左右手指法標成 `inferred`。伺服器移除待核指法後重新求解，逐欄相符才採用。局部更新用 `techniques`，未動到的匯入指法仍要符合新譜的求解結果，否則整批拒絕。更新均須帶目前的 `expectedRevision`。

錄音起音來自 Pufermufin 的 D 調五聲古箏錄音，以及像素小寶樣本庫的 CC0 1.0 衍生切片。衍生庫使用有損 HQ MP3 預覽做切片，發布為 48 kHz、16-bit、單聲道 FLAC。原琴弦數和原生多力度錄音均未證實。 [Freesound 396868](https://freesound.org/people/Pufermufin/sounds/396868/) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/legalcode.en)

樣本固定在 `XSXB-Band-Samples@4ce222ecff5f6f1e38470b1e8b22eb31b1a3a040`。`XSXB-Band@4450128bb48888c3247d77ff9ba5ebb13cef186e` 的 `public/library.json` SHA-256 為 `c1dc1a29002a031bc01a2f4a435b68331dc4c25d7e5dd536cc0030eb53412ca2`。古箏 34 筆依原序串接小寫雜湊、兩個空格、相對路徑及 LF，SHA-256 為 `01d8fd084fd7b5210927c11e514e942ab4c4f1ab91b4d21a12c467b5a77346cc`。 [固定樣本版本](https://github.com/sparklecatta-lang/XSXB-Band-Samples/tree/4ce222ecff5f6f1e38470b1e8b22eb31b1a3a040) · [固定來源清單](https://github.com/sparklecatta-lang/XSXB-Band/blob/4450128bb48888c3247d77ff9ba5ebb13cef186e/public/library.json)

| 標示根音（MIDI） | 採用切片 | 估測根音（Hz） |
| --- | --- | --- |
| F3（53） | 53/12 | 176.15 |
| A3（57） | 57/11 | 221.37 |
| C4（60） | 60/11、60/12 | 262.76、262.76 |
| D4（62） | 62/11 | 292.24 |
| G4（67） | 67/11、67/12、67/21 | 390.93、392.21、390.93 |
| C5（72） | 72/12 | 522.95 |
| D5（74） | 74/11 | 585.57 |

備料逐檔驗 FLAC 雜湊與格式，再以 FFmpeg 解碼為 48 kHz 單聲道 S16LE。Node 私有目錄與本機受限物件儲存共用程式內固定的 PCM byte 數及 SHA-256。預設的 `classic` 只將所需錄音的前 350 毫秒交給渲染器。67/12 起音可用，末 100 毫秒 RMS 約 −79 dBFS，末端淡出未用於成品。取樣與衍生 PCM 留在工作區及公開目錄之外。

古箏服務的 `validate_project` 和 `render_audio` 可在每次請求的 `options.voicing` 指定 `classic` 或 `natural`，結果見 `metrics.voicing`。例如 `{"voicing":"natural","sampleRate":24000,"tailSeconds":6}`。音色不寫入譜面。建議保留 5 至 6 秒尾音，計入渲染長度。預設 2 秒可能提前淡出，請檢查 `TAIL_FADED_AT_BUDGET`。

`natural` 讀取所需完整錄音，單音最多 4.5 秒，同弦重彈、止音和錄音長度也會限制延音。泛音沿用模型。A3、C4 改用 60/12，G4 改用 67/21，補正音高。保留底噪與偶發碰觸聲，重複音變化較少。共鳴與音量混合後先做 24 位元乾聲量化，再對本次輸出範圍加入種子 78 的小廳殘響。第一遍量測同段雙聲道乾聲與濕聲的均方根，第二遍把濕聲調到比乾聲低 11 dB 再混入。無乾聲或無有效反射時不加濕聲。整體淡出與正規化各只在最後套用一次。四種取樣率共用同一組以程式產生的脈衝響應，再依取樣率轉換，無須新增儲存物件。

`classic` 渲染器沿用共用 D2–D6 進行 21 弦定弦及事件型別。選最近實錄根音，依估測音分校正後移調。輪替由譜面種子與音符 ID 決定。G4 有額外強撥候選，力度也會調整起音高頻、撥弦位置及弦的諧波分布。弦長、相對張力、諧波衰減和琴體共鳴由模型計算，包含按滑、揉弦、止音與立體聲輻射。最低 D2 由 F3 起音下移 15 個半音，最高 D6 由 D5 起音上移 12 個半音。音域兩端依賴較大的移調和物理模型。這套試聽展示各音區、同音輕重與一段短句。逐弦錄音、原生多力度、泛音、輪指、掃弦、自動化與完整獨奏驗收仍有待後續工作。

只有由本機宿主建立且綁定現行授權的工作可以取樣。Node 以私有宿主注入啟用，模擬 Worker 由受限儲存提供來源，完成的 WAV 也須由該工作建立者持現行授權取回。公開網站建置含 DSP 程式。來源錄音、PCM、儲存路徑和授權資料不隨建置或匯出傳遞。
