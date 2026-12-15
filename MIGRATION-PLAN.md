# starcg.online 搬家計畫：SiteGround → Cloudflare

撰寫：2026-12-11（第一階段：只盤點、只計畫。沒有改原始碼，沒有 push、部署，也沒有動 DNS）
期限：SiteGround GrowBig 在 2027-01-01 到期，不續約。目標是 **12/22 切換，12/28 前完成**。

---

## 結論

**推薦：整站搬到 Cloudflare 免費方案。** 靜態頁面和 API 放在同一個 Worker（Worker 自帶靜態檔），PHP 後端改寫成 JavaScript。限流和各種狀態交給 Durable Objects，成交紀錄和統計用 D1，排程用 Cron Triggers。

- **費用**：預估流量在免費額度內，不需要任何固定支出。只有寄 Email 提醒要另外接一個免費寄信服務（Resend 免費方案）。
- **工作量**：約 **5 個長工作階段**，另外留 1 個當緩衝。
- **最大風險**：官方市場 member.starcg.net 和攻略網 guide.starcg.net **本身就在 Cloudflare 後面**。Worker 去抓它們時，對方看到的是 Cloudflare 的來源，不是 SiteGround 的固定 IP。這樣會不會被擋、限流算法會不會變，**只能實測**。所以第二階段第一步是在 workers.dev 上放一個測試 Worker（不碰 DNS）。測試沒過的話，**12/13 前改走備案**：換一家便宜的 PHP 主機，程式幾乎不用改（見第五節）。

---

## S1 實測結果（2026-12-13）：通過，繼續走 Cloudflare

在 workers.dev 上放了一個測試 Worker（`starcg-s1-probe`，測完已刪除，沒碰 starcg.online 的 zone 和 DNS），隔幾分鐘共跑 3 輪：

| 來源 | 結果 |
|---|---|
| 官方市場 `market.php`（中文、`lang=ko`） | 3 輪都是 200，回 JSON，格式和現在一樣 |
| 官方成交 `marketrecord.php` | 3 輪都是 200 |
| 官方道具圖 `metamo/item/*.gif` → `metamo/png/*.png` | gif 是 404、png 是 200，和 PHP 版的後備順序一樣 |
| 攻略網 `data/pets.json` | 200，571 筆 |
| 攻略網寵物圖 `pet/*.gif` | 200 |
| 匯率 open.er-api.com | 200 |
| 連抓 5 頁（間隔 0.6 秒）＋同時 2 條連線 | 第 1、3 輪全部 200。第 2 輪（距第 1 輪不到 1 分鐘）有 3 頁回官方自己的 `503 service_busy, retry_after 2`；第 3 輪照官方建議等 2 秒再試，全部成功 |

- **沒有被 Cloudflare 擋**：每個回應都沒有 `cf-mitigated`，也沒有驗證頁。遇到的 503 是官方程式自己的忙碌回應，和 SiteGround 上現在每小時約 60 次 429/503 是同一回事，PHP 版的「等一下、改 1 條連線重試」照搬就行。
- **CPU 證實要放進 Durable Object**：一次呼叫裡解析約 1.2 MB 的 JSON，實測 CPU 34 毫秒，超過免費 Worker 的 10 毫秒（這次沒被中斷，但不能依賴）。照原計畫，抓取和解析放在 DO 裡。
- 測試是從這台電腦連過去的，分配到的是美國 SJC 節點。台灣、韓國玩家通常會分到亞洲節點。DO 建立時要加 `locationHint: "apac"`，讓它住在亞洲。
- 部署用這台電腦上已登入的 wrangler（帳號 aajiace2）。12/13 總主控決定之後也都這樣部署（`node worker/scripts/deploy.mjs`），不建 API Token。

## S2 結果（2026-12-13）：市場核心六支 API 改寫完成

- 程式在 `worker/`（分支 `cf-worker`，只在本機，沒有 push）。已部署到 **https://starcg.tseklegit.workers.dev**（只用 workers.dev，沒碰 starcg.online 的 DNS）。
- 改寫範圍：`market`、`batch`、`history`、`hot`、`dict`、`status` 六支，網址照舊（`/api/*.php`），前端不用改；`_lib.php` 的限流、名額、節奏、冷卻、快取、同查詢合併，`_market.php` 的抓取、整理、韓文配對、中韓對照學習，全部搬進「官方連線」Durable Object（`worker/src/upstream.js`）。
- 靜態網頁一起部署，`.htaccess` 的安全標頭與快取規則改成 `_headers`；`api/`、`cron/`、`cache/` 不上傳，`/api/_*.php`、`config*.php` 回 403。

### 逐欄比對（`worker/test/compare.mjs`，用 `sh worker/test/run-compare.sh` 重跑）

PHP 版（`php -S` 跑原本的 `dist/api`）和 Worker 版（`wrangler dev`）接同一個測試上游：14 頁錄下來的真官方回應（含 12 月新格式的 stats、Tribe、MasterLv）＋ `tools/mock` 假官方 API。同一串查詢輪流打兩邊，比 HTTP 狀態、Content-Type、Cache-Control 和 JSON 每一個欄位（只略過 fetchedAt、tookMs、age、now、ago 這些每次都不一樣的時間）。

| API | 情境 | 比對欄位 | 不同 | 說明 |
|---|---|---|---|---|
| market | 18 | 10,216 | 1 | 冷卻剩餘秒數 8 vs 10：兩邊被限流的時間差 2 秒，計時不同不是邏輯不同 |
| history | 9 | 5,125 | 0 | |
| batch | 8 | 1,381 | 0 | |
| hot | 2 | 26 | 6 | 兩個關鍵字分數相同（都被搜 1 次），誰先誰後看兩邊記錄時是不是落在同一秒；重跑時方向會反過來 |
| dict | 1 | 231 | 1 | **PHP 版的 bug，Worker 不照抄**：PHP 一批查價中，後面的名稱寫回對照檔時會用請求開始時的舊值蓋掉前一個名稱剛學到的（`$d + $cur` 舊值優先）。Worker 保留新學到的 |
| status | 2 | 81 | 0 | |

情境包含：一般、完整名稱、全形括號、寵物、寵物全攤位瀏覽、韓文站（中韓配對）、韓文關鍵字、快取第二次、fresh=1、官方第 2 頁壞掉、官方整個壞掉、官方一直回 503 忙碌、官方回 429 要等 10 秒（全站冷卻）、冷卻中查別的、參數亂填、超過 30 個名稱、ETag 304。

### workers.dev 實測（真官方資料，和現在的 SiteGround 同時查）

| 查詢 | Worker | SiteGround |
|---|---|---|
| 水晶 | 14/14 頁、546 個道具、29 秒 | 14/14 頁、550 個道具、25 秒 |
| 寵物全攤位瀏覽 | 37 頁中抓到 27 頁（官方限流）、38 秒 | 37 頁中抓到 26 頁、38 秒 |
| 水晶（韓文站） | 14/14 頁，但只有 41 個道具對得到中文名 | 549 個 |
| 成交紀錄 3 頁 | 150 筆、2 秒 | 150 筆、5 秒 |
| 批次 5 個名稱 | 全部成功、18 秒 | — |

- 韓文站差很多是因為 **Worker 的中韓對照是空的**：SiteGround 已經學了好幾個月，Worker 第一次查要把 14 頁中文版再抓一次才配得到，40 秒時限內抓不完。S4 把伺服器上的 `cache/dict/ko.json` 搬過來就會一樣。
- CPU：Worker 每次 0～5 毫秒（免費上限 10 毫秒）。抓取和解析在 Durable Object 裡，最多 80 毫秒（上限 30 秒）。

## S3 結果（2026-12-13）：其餘功能和排程搬完

- 分支 `cf-worker` commit `4c676a1` 起（只在本機，沒有 push）；已部署到 workers.dev（版本 2a7b2961）。沒碰 starcg.online 的 DNS，沒花錢。
- 新增免費 D1 資料庫 `starcg`（存瀏覽人數）；排程 2 個（每 10 分鐘、每天台灣 05:10），帳號免費上限 5 個。
- 搬完的功能：
  - 每日市場動態 `daily`：成交紀錄存在「官方連線」Durable Object 的 SQLite，保留 120 天。
  - 收成交、學韓文名：每 10 分鐘的排程做。PHP 版是「有人瀏覽時順便做」，現在改成固定排程，瀏覽人數 API 不再觸發。
  - 寵物圖鑑 `pets`：第一次啟動先用部署附帶的 `data/pets.json`，之後每天同步。
  - 寵物圖、道具圖：依序找靜態檔、Cloudflare 邊緣快取、Durable Object 向來源抓。超過上限或不在圖鑑裡的，用 302 讓瀏覽器直接向來源抓，和 PHP 一樣。PHP 版每天的「補圖」不用了，因為圖第一次被看就會存進邊緣快取。
  - 匯率 `fx`：邊緣快取 12 小時。
  - 瀏覽人數 `stats`：存 D1，每 IP 每小時最多計 120 次瀏覽。
- 排程測試：本機用 `sh worker/test/cron-test.sh`。
  - 第一次收到 150 筆成交，抓 3 頁。第二次新增 0 筆，表示不會重複收。
  - 圖鑑同步正常。
- workers.dev 上排程已在跑：今天的成交筆數從 100 筆漲到 128 筆。
- 10:20（UTC）那一次排程的實測：
  - Worker CPU 2 ms（免費上限 10 ms）。
  - Durable Object CPU 20 ms、總時間 17 秒。
  - 新增 21 筆成交。
  - 韓文名查了 4 個、學到 0 個：這 4 個近 30 天沒人買賣，SiteGround 查也是 0 筆，所以不是 bug。

### 逐欄比對
- 每日市場動態的彙整：同一批 8 天、約 1,500 筆的假成交，分別給 PHP 的 `daily_summary` 和 Worker 計算，120 個欄位 0 處不同（`node worker/test/daily-parity.mjs`）。
- 整套比對（`sh worker/test/run-compare.sh`）：

| API | 情境 | 欄位 | 不同 | 說明 |
|---|---|---|---|---|
| market | 18 | 10,185 | 1 | 同 S2：冷卻剩餘秒數差 2 秒（時間差） |
| history | 9 | 5,125 | 0 | |
| batch | 8 | 1,381 | 0 | |
| hot | 2 | 26 | 0 | |
| dict | 1 | 231 | 1 | 同 S2：PHP 版的覆寫 bug，故意不照抄 |
| status | 2 | 81 | 0 | |
| daily | 3 | 170 | 17 | 都是同一件事：PHP 從自己的快取讀回時，把 `med` 的 `{"0":…}` 變成陣列 `[…]`，Worker 一律是 `{"0":…}`（PHP 程式本來的意思）。前端用 `med[0]`、`med[1]` 讀，兩種都能用。另 1 處是上面 dict 那個 bug 連帶的韓文名 |
| pets | 1 | 10,469 | 0 | |
| stats | 3 | 27 | 0 | |
| fx | 1 | 12 | 0 | |

### workers.dev 實測（真資料）
- `pets` 200（197 KB）、`daily` 200、`fx` 200（匯率和 SiteGround 一樣）、`stats` 200。
- 寵物圖、道具圖：第一次 200，第二次邊緣快取命中。不存在的道具圖回 404。不在圖鑑裡的寵物圖回 302 轉到攻略網，和 SiteGround 一樣。
  - 這裡抓到並修好一個 bug：原本 Worker 會自己跟著 302 走，沒有把 302 轉給瀏覽器。
- 剛部署完約 1 分鐘內，官方回了 30 次 429（太頻繁）。之後半小時 0 次。S5 並行期間要繼續看 `/api/status.php`。

---

## S4 結果（2026-12-13）：價格提醒、搬資料工具、本機部署

總主控 12/13 決定：**不建 Cloudflare API Token、不設 GitHub Secrets，部署一律用這台電腦已登入的 wrangler 手動執行**。

- **部署＝`node worker/scripts/deploy.mjs`**：依序跑單元測試、建置、準備靜態檔、`wrangler deploy`，已實際跑過一次並部署到 workers.dev。
  - 不帶參數的 `node build.mjs`，產生的贊助連結、教學影片、Naver 驗證碼和現在 starcg.online 上一樣（逐項比對過），不需要 GitHub 的變數。
  - README 新增「零、部署到 Cloudflare」一節。
- **價格提醒**（`worker/src/alerts.js`）：
  - 會員資料存在 Durable Object，格式和雜湊照舊，會員不必重新開通。
  - 名冊 `_alert_codes.php` 部署時自動打包。
  - Discord 照舊。Email 改用 Resend，要設 secret `RESEND_API_KEY`，沒設就只送 Discord。
  - 和 PHP 版逐欄比對：33 個動作（開通、換裝置、存設定、格式錯誤、測試通知次數上限、站長 5 個動作），314 個欄位，0 處不同（`worker/test/alerts-compare.mjs`）。
  - 排程比對：同一份會員資料，PHP 的 `cron/alerts.php` 和 Worker 的排程記下的目前最低價完全一樣。
  - 並行期間 `ALERTS_ENABLED = "0"`，Worker 不送通知，免得會員收到兩次。
- **排程**：每 10 分鐘分三段（收成交 → 價格提醒 → 學韓文），每段是一次 Durable Object 請求，避免超過免費版每次 50 個子請求的上限。
- **搬資料工具**（`worker/scripts/import-sg.mjs`）：
  - 讀從 SiteGround 下載的 `cache` 資料夾，搬這幾樣：中韓對照、學韓文紀錄、熱門搜尋、成交紀錄（分批）、價格提醒會員、瀏覽統計（分批）。只印數量。
  - 搬資料用一次性的 `IMPORT_KEY`。它是 Worker secret，金鑰本機存在 `worker/.import-key`，已排除在 git 外。沒帶對金鑰時，這個網址就當作不存在。
  - 搬完執行 `--remove` 刪掉。
  - 本機假資料測試 10/10 通過：各 API 看得到搬來的資料，再搬一次不會重複，金鑰錯會回 404。
  - `IMPORT_KEY` 已設到 workers.dev。
- **試搬完成（12/13）**：總主控從 SiteGround File Manager 下載了 `cache.zip`（3,216 個檔），搬進 workers.dev。只印數量，搬完已刪掉 zip 和解壓的資料夾。
  - 中韓對照：zh 2,060 筆，SiteGround 的 `/api/dict.php` 是 2,059 筆，多的 1 筆是 Worker 自己學到的。讀進來時剔除了學錯的對照，規則和 PHP 一樣。
  - 學韓文紀錄 733 個、熱門搜尋 234 個。
  - 成交紀錄 260,700 筆，涵蓋 61 天（10/14～12/13）。12/12 的每日動態和 SiteGround 逐項一樣：成交 3,343 筆，金額、熱門、漲跌都相同。
  - 搬完之後的排程照常寫入新成交。
  - 價格提醒會員 9 位：6 位已綁裝置、5 位啟用中；5 位填了 Email、5 位填了 Discord。
  - 瀏覽統計：總瀏覽 46,571、訪客 1,773，共 59 天。
  - 站長金鑰已從 `admin.key` 設成 secret，沒有顯示。用它登入站長功能回 200、會員 9 位；用錯的金鑰回 wrong key。
- ~~有 5 位會員用 Email，切換前要接 Resend~~：不用了，改成只發 Discord（見下面「價格提醒停止 Email」）。
- 切換當天要再下載一次 `cache.zip`，做正式搬移，步驟一樣。
- **SiteGround 的 GitHub Actions**：切換當天才停用（見下面 S5 清單），現在不動，SiteGround 照常部署。

### 試搬後發現：免費版每天寫入列數用完（12/13）＋之後怎麼避免
**發生了什麼**
- 試搬寫了 26 萬筆成交，每筆在本機實測要寫 2 列（資料 1 列＋按日期找的索引 1 列），合計約 52 萬列。
- 這超過 Durable Object 免費版「每天寫入 10 萬列」的上限。上限在 00:00 UTC（台灣 08:00）重置。
- 用完之後，整個 Durable Object 連讀取都回錯誤。
- 正式站還在 SiteGround，使用者看不到。

**平常一天寫幾列（本機實測每種動作的列數 × SiteGround 實際的量）**

| 項目 | 實測每次幾列 | 一天的量 | 一天約幾列 |
|---|---|---|---|
| 收成交（每 10 分鐘） | 新增 2、120 天後刪掉 1 | 約 2,600～3,800 筆（12/11～12/14 實際） | 約 7,700～11,400 |
| 查價／成交查詢的快取 | 新的 3～5、改寫 2～3、隔天清掉 1 | 約 3,100 個（SiteGround 一天留下的快取檔） | 約 15,500 |
| 熱門搜尋 | 每次查價 1 | 查價次數沒有紀錄，用快取檔數的 2 倍估 | 約 6,000 |
| 排程本身（收成交狀態、學韓文名、中韓對照、記帳） | 約 3～4 | 144 次 | 約 600 |
| 每日動態 | 重算一次約 2～3（以前的日子整天存成一列） | 最多 144 次 | 約 400 |
| 價格提醒 | 每 10 分鐘：會員資料 1＋每個盯的商品 2 | 144 次 × 盯的商品數 N | 144 × (1＋2N)：只發 Discord 後最多 5 位 × 3 個＝15，約 4,500 |
| 瀏覽統計 | 存在 D1，不算在這裡 | 約 800 次瀏覽 | D1 另有自己每天 10 萬列的額度，約用 4,000 |

- 合計約 3.5 萬～3.9 萬列，大約是上限的四成。查價次數是估的，正式上線後看 `--status` 的 today.written 就是實際數字。

**保護（新加）：Worker 自己記帳，正式站不會因為額度停擺**
- 每一句 SQL 寫了幾列都記下來，記在 `--status` 的 `today`。
- 今天寫到 6 萬列：不存查價快取、熱門搜尋、中韓對照、失敗紀錄，也不跑學韓文。查價照樣能用，只是每次都向官方抓。
- 寫到 7.5 萬列（記帳最壞一天少算約 1.9 萬列，所以留這麼多空間）：連收成交、價格提醒排程也先停，台灣 08:00 自動恢復。恢復後最多往回補 20 頁成交，停太久的話中間那段會缺，只影響每日動態的統計。
- 搬資料寫到 4 萬列就停，回「budget」。`import-sg.mjs` 會說明天再跑同一個指令，已搬的會略過。
- 本機測試 `sh worker/test/guard-test.sh` 9/9 通過：三段都會啟動，額度快滿時查價、狀態頁照常回應。
- 10 萬列是整個 Cloudflare 帳號共用的。總主控 12/15 查過：ph-sites、tw-sites 的 wrangler 設定都沒有用 Durable Object，目前只有 starcg 在用。

**讀取**
- 上限每天 500 萬列。
- 每日動態改成以前的日子只讀 1 列，今天的最多約 3,300 列，最多重算 144 次，一天不到 50 萬。

### 切換當天的成交：不會再爆額度
- 26 萬筆歷史成交已經在 Worker 裡了，不用再搬。
- 從 12/13 起，Worker 自己的排程每 10 分鐘也在收新成交，跟 SiteGround 同時收。
- 切換當天只要補 Worker 漏掉的那幾小時，例如 12/13 停擺那段：`import-sg.mjs <資料夾> --days 14`。
  - 只送最近 14 天的成交（約 4 萬多筆）。
  - Worker 已經有的只讀不寫，漏掉的才寫，估計幾千列。
  - 會員、中韓對照、熱門、統計加起來不到 100 列（D1 另計）。
- 切換當天的總量約是平常的 4 萬列加上幾千列，在上限一半左右。
- 12/15 實際比對（總筆數，SiteGround－Worker）：12/13 少 1,045 筆、12/14 少 488 筆，合計 1,533 筆，補進去約 3,100 列。12/11、12/12 兩邊完全一樣。
- 萬一差額比預期多，搬到 4 萬列就自動停，隔天接著搬。
- 不用改成只存每日彙總：每日動態要用每一筆成交算中位數等數字，存逐筆一天只占約 1 萬列。
- 不用升級付費方案。

### 排程上線的心得（總主控 12/13：用 Worker 處理，不動工作排程器）
- 部署時（`deploy.mjs` 的第 3 步 `worker/scripts/schedule-variants.mjs`），把「之後網站內容會變的日期」各預先建置一份，存在 `dist/__v/<日期>/`，只存跟今天不同的頁面。這些日期是日期排在未來的心得，和置頂到期的隔天。
- Worker 依台灣今天的日期，回「日期不晚於今天」的最新那份。所以心得到那天台灣 00:00 就出現，比原本的 00:10 還早。
- `/__v/` 不能直接看：未來的心得在那天之前，網址打得出來也是 404。
- 最多預先建 12 個日期，更後面的下次部署再建。
- 本機測試 `sh worker/test/schedule-test.sh` 14/14 通過。測法是假裝昨天部署，一篇排今天、一篇排明天：今天那篇在列表、sitemap 和文章頁都出現，明天那篇都沒有。
- 頁面因此改成先經過 Worker，每次瀏覽頁面算 1 次 Worker 請求（免費每天 10 萬次）。帶雜湊的 CSS／JS、圖示、怪物圖、心得圖片、資料檔照舊直接給，不算次數。
- 同時補上 SiteGround `.htaccess` 的兩個轉址：http → https、www → 不帶 www。

### 價格提醒停止 Email（使用者 2026-12-13 決定，只留 Discord）
- Worker 版只發 Discord。設定頁拿掉 Email 欄位，加一行「Email 通知已停止，請改用 Discord Webhook。」（中文、韓文都有）。不用 Resend。
- 舊的 Email 資料還留在會員資料裡，但不寄、也不回給設定頁。站長管理頁可以逐筆清除。
- 停止通知信：`tools/one-off/email-stop-notice.php`，內文和核准稿一字不差。
  - 用 SiteGround 網站原本的寄信函式和寄件人 `noreply@starcg.online`，一人一封，互相看不到地址。
  - 放在 `public_html` 外面，用一次性的 Cron Job 執行，不 push、不動正式站的檔案。
  - **已寄出（12/15 17:02，總主控執行）：成功 3 封、失敗 0 封。** 信裡寫的停止日期是 12/22。
  - 正式站名單去重後是 3 個信箱，和先前統計的 5 筆會員設定對不上，推測是同一個信箱綁了多個開通碼，沒有逐筆核對。
  - 成功是指主機收下信，不代表一定進收件匣。
  - SiteGround 上的 notice 資料夾（寄信程式、`done.flag`、`result.txt`）留著當紀錄，切換時不用搬。

### 市場道具名稱每週更新
- GitHub Actions「更新市場名稱」每週一照常跑，把新名稱 commit 到 main（12/14 的 `7522c44` 已併進 `cf-worker`）。
- 搬家後網頁改向 `/api/market-names.php` 拿名稱，Worker 直接讀 GitHub main 上那一份，快取 6 小時。所以不用重新部署，也不用金鑰。
- GitHub 連不上時，用部署時帶上去的那份。前提是 GitHub 倉庫維持公開；改成私人的話，名稱要等下次部署才更新。
- 切換後 workflow 要拿掉「觸發部署」那一步（已備在 `cf-cutover`），不然會去叫已經停用的 SiteGround 部署而失敗。

### S5 切換清單（目標 2026-12-22；切換用的改動在本機分支 `cf-cutover`，還沒合併）
**切換前**
1. ~~停止 Email 的通知信寄出~~：**完成**（12/15 17:02，成功 3 封、失敗 0 封）。
2. 12/21 看 `node worker/scripts/import-sg.mjs --status`：today.written 要在 5 萬以內。

**分工**：SiteGround 的登入由使用者做。登入後的操作（改檔名、下載 `cache.zip`、刪 DNS 記錄）由總主控做。搬資料、部署、檢查由 Claude 做。

**切換當天要停的是什麼**
- SiteGround 的 Cron Jobs 頁面本來就是空的（總主控 12/15 看過），沒有排程可以關。
- 看程式碼，SiteGround 上會自己跑價格提醒的只有 `public_html/api/stats.php`：有人開著網頁時，瀏覽器會呼叫它；距離上次滿 10 分鐘，它就順便收成交、檢查價格提醒、學韓文名。
- GitHub Actions 不會跑價格提醒。「Deploy to SiteGround」只上傳檔案、同步圖鑑、清快取；「更新市場名稱」只更新名稱。
- `cron/ingest.php`、`cron/alerts.php` 也會跑提醒，但只能從主機的指令列執行，從網址打不開，現在沒有人叫它們。
- 所以真正要停的是 `stats.php`。只換 DNS 不夠：DNS 還沒更新的人開舊站，仍會觸發提醒，會員可能收到兩次。
- 另外要停「Deploy to SiteGround」：它每天台灣 00:10 和每次推 main 都會跑，會把改名的 `stats.php` 放回去。第 6 步推上 GitHub 之後就不再跑。

**切換當天（照順序）**
1. 停掉 SiteGround 的價格提醒：
   - 確認 Cron Jobs 頁面仍是空的。
   - 在 File Manager 把 `public_html/api/stats.php` 改名成 `stats.php.off`。舊站的查價照常，只是頁面上的瀏覽人數會暫時不顯示。
   - 等 5 分鐘再做下一步，讓正在跑的那一輪跑完。
   - 從這裡到第 4 步完成之前，兩邊都不發價格提醒，所以要連著做。
2. 總主控下載 `cache.zip`（下載之後會員在舊站改的設定不會帶過去），然後：
   - `node worker/scripts/import-sg.mjs <解壓後的 cache> --days 14`：成交只補差額，會員、統計、對照照新的覆蓋。
   - `node worker/scripts/import-sg.mjs --admin-key <同一個資料夾>`
3. 總主控刪掉 starcg.online、www 指向 SiteGround 的 A／CNAME 記錄，先把原值記下來（要退回時用）。MX、SPF、DKIM、DMARC、google-site-verification 不能動。
4. 緊接著合併 `cf-cutover`，執行 `node worker/scripts/deploy.mjs`。第 3 步做完到這步完成之間網站會打不開，所以兩步要約好時間連著做。這次部署會：
   - 讓 Cloudflare 自動建 starcg.online、www 的記錄，指到 Worker。
   - 打開價格提醒（`ALERTS_ENABLED = "1"`）。
   - 把 SiteGround 部署流程移到 `.github/workflows-archive/`，不再執行但留作備份；`market-names.yml` 不再觸發部署。
5. 檢查：首頁、查價、韓文站、`/api/status.php`、http 和 www 轉址；價格提醒設定頁沒有 Email 欄位、測試通知發得到 Discord；站長頁能登入；`/api/market-names.php` 的標頭 X-Names-Source 是 github。
6. 推上 GitHub：要總主控同意才 push。推之前先合併 origin/main（每週名稱更新會自己 commit）。當天晚上就要推（台灣隔天 00:10 之前），不然 SiteGround 部署會再跑一次，把 `stats.php` 放回去，舊站又會發提醒。推完到 Actions 手動跑一次「更新市場名稱」，確認沒有再觸發部署。
7. 執行 `node worker/scripts/import-sg.mjs --remove`，刪掉搬資料金鑰；刪掉 `cache.zip` 和解壓的資料夾。
8. 這一天別做其他大量寫入。萬一真的寫多了，Worker 會自己先停次要的寫入，不會停擺。

**要退回 SiteGround 時**：先把 `worker/wrangler.toml` 的 `ALERTS_ENABLED` 改回 `"0"`、拿掉 `routes` 後部署，並在 Cloudflare 後台確認這個 Worker 的 starcg.online、www 兩個自訂網域已刪除（還在就手動刪）。再由總主控把第 3 步記下的 A／CNAME 記錄加回去，最後把 `stats.php.off` 改回 `stats.php`，價格提醒就會恢復。SiteGround 的檔案和資料在 2027-01-01 到期前都不刪。

## 一、盤點

### 1-1 後端 API（`static/api/` 21 支 PHP，`dist/api/` 是建置時複製的同一份；連同 `cron/` 共約 2,100 行）

| 檔案 | 用途 | 依賴的外部來源 | 伺服器上的狀態 | 改寫難度 |
|---|---|---|---|---|
| `_lib.php`（306 行） | 共用：JSON 輸出與 ETag、名稱正規化、檔案快取、**檔案鎖**、每 IP 限流、全站每分鐘頁數預算、**全站 2 條連線名額＋0.6 秒節奏**、curl 並行、熱門搜尋 | — | `cache/rl/`、`budget.json`、`pace.json`、`slots/*.lock`、`hot.json` | 中：檔案鎖要改成 Durable Object（單執行緒，正好取代鎖） |
| `_market.php`（492 行） | 抓官方市場與成交紀錄、整理成精簡格式、韓文版配對中文名、學習中韓對照、冷卻、失敗紀錄、`cached_get`（同查詢合併、舊資料備援） | member.starcg.net `market.php`、`marketrecord.php` | `cache/market/`、`cache/history/`、`cache/dict/ko.json`、`upstream-cooldown.json`、`upstream-log.json` | **高**：核心邏輯，要逐行對照 |
| `market.php` | 查價（含寵物全攤位瀏覽，最多 30 頁） | 同上 | 快取 | 低（包一層） |
| `batch.php` | 批次查價，一次最多 30 個名稱 × 5 頁 | 同上 | 快取 | 中：免費版每次呼叫最多 50 個子請求，要拆批 |
| `history.php` | 單品成交紀錄（最多 10 頁） | 同上 | 快取 | 低 |
| `hot.php` | 熱門搜尋 | — | `hot.json` | 低 |
| `dict.php` | 中→韓道具名對照（韓文站用） | — | `cache/dict/ko.json` | 低 |
| `status.php` | 最近一小時抓官方失敗統計 | — | `upstream-log.json` | 低 |
| `_records.php`、`daily.php` | 每 10 分鐘收全市場最新成交，依台灣日期存成 ndjson（保留 120 天）；每日市場動態（熱門、漲跌） | marketrecord.php | `cache/records/*.ndjson`、`state.json` | 中：改存 D1 |
| `_learn.php` | 主動學韓文名：拿名錄裡缺韓文的名稱去查官方韓文成交紀錄 | marketrecord.php（lang=ko） | `cache/dict/learn.json` | 低 |
| `_pets.php`、`pets.php` | 寵物圖鑑：每天從攻略網同步 pets.json（驗證筆數，至少 100 筆、不少於原本 8 成才覆寫） | guide.starcg.net `/data/pets.json` | `data/pets.json`（伺服器上的比倉庫新）、`pets-sync.json` | 低 |
| `petimg.php` | `/img/pets/{id}.gif` 不存在時從攻略網抓一次並存檔（只限圖鑑裡有的編號） | guide.starcg.net `/pet/{id}.gif` | `img/pets/`（約 563 張） | 低：改成 Worker 代理＋邊緣快取，或建置時預先下載 |
| `itemimg.php` | `/img/items/{id}.gif` 同上，來源是官方市場道具圖；與查價共用 2 條連線名額 | member.starcg.net `/metamo/item/`、`/metamo/png/` | `img/items/`（數量要到伺服器上看）、`cache/img404/` | 中 |
| `fx.php` | 台幣匯率（12 小時更新，有內建備援值） | open.er-api.com（**不在** Cloudflare 後面） | `cache/fx/` | 低 |
| `stats.php` | 瀏覽／在線人數（每頁 1 次，加上每 60 秒心跳）；**也兼做「網站自帶排程」**：有人瀏覽時，每 10 分鐘在回應後順便跑收成交、價格提醒、學韓文 | — | `cache/stats/stats.json`（總瀏覽 45,335、訪客 1,743） | 中：排程部分改用 Cron Trigger |
| `_alerts.php`、`alerts.php`、`_alert_codes.php` | 價格提醒會員：開通碼、綁裝置、設定最多 3 個商品、通知（Discord Webhook／**PHP `mail()` 寄信**）、站長管理（建碼、解綁、停用、清 Email） | Discord API、主機的 mail() | `cache/alerts/members.json`（含**裝置／token 雜湊、Discord Webhook 網址、Email**）、`admin.key`、`rl-*.json` | 中：Email 要換寄信服務 |
| `config.php` | 所有參數（來源網址、TTL、限流數值） | — | `config.local.php`（伺服器上，**內容不明**） | 低 |

### 1-2 伺服器排程（`cron/`，README 第 28–31 行）

| 排程 | 現況 | 做什麼 | Cloudflare 對應 |
|---|---|---|---|
| `sync-pets.php` | 每天 05:10（另外每次部署也跑一次） | 同步圖鑑、補抓缺的寵物圖（一次最多 300 張） | 每日 Cron Trigger |
| `ingest.php` | 每 10 分鐘 | 收集成交紀錄（最多 20 頁），**順便跑價格提醒** | 每 10 分鐘 Cron Trigger（收成交＋價格提醒＋學韓文 4 個） |
| `warm.php` | 每 5 分鐘（選用） | 預熱前 8 名熱門搜尋 | 併入每 10 分鐘那支，或直接取消（Cron 名額有限） |
| `alerts.php` | 手動或備用 | 價格提醒 | 併入每 10 分鐘 |
| `cleanup.php` | 部署後 | 清過期快取檔（避免 inode 爆掉） | **不需要**（邊緣快取會自己過期；D1 的舊成交紀錄在每日 Cron 裡刪） |
| `pets-status.php`、`learn-ko.php` | 手動 | 查狀態、手動補學 | 改成站長用的 API 或 wrangler 指令 |

另外 `stats.php` 的「網站自帶排程」等於第二套排程。改成 Cron Trigger 之後就拿掉，免得跑兩次。

### 1-3 伺服器端資料（不在倉庫裡，只有 SiteGround 上有）

| 位置 | 內容 | 要不要搬 | 搬去哪 |
|---|---|---|---|
| `data/pets.json` | 每天從攻略網同步的圖鑑 | 不用搬，切換後重抓一次 | KV 或 D1（一份 JSON） |
| `cache/records/*.ndjson` | 近 120 天全市場成交（每日市場動態用） | **要搬**（不搬的話「漲跌」要等 7 天才有比較基準） | D1 `records` 表 |
| `cache/dict/ko.json`、`learn.json` | 自動學到的中韓道具名對照 | **要搬**（韓文站搜尋靠它） | Durable Object 的 SQLite 或 D1 |
| `cache/alerts/members.json` | 價格提醒會員資料 | **一定要搬**（含個資與 Webhook） | D1 `members` 表（雜湊算法照舊，會員不必重新開通） |
| `cache/alerts/admin.key` | 站長金鑰（部署時由 GitHub Secret 寫入） | 不用搬檔案，改成 Worker secret | Worker secret `ALERT_ADMIN_KEY` |
| `cache/stats/stats.json` | 累計瀏覽、訪客、每日數字 | 要搬總數（不然首頁計數歸零） | D1 |
| `cache/hot.json` | 熱門搜尋 | 可搬（不搬的話幾小時就會重新累積） | D1 |
| `cache/market/`、`history/`、`daily/`、`fx/`、`rl/`、`slots/`、`pace.json`、`budget.json` | 短期快取與計數 | 不搬 | — |
| `img/pets/` | 寵物圖 | 不搬（建置時從攻略網重抓，或由 Worker 代理） | 靜態檔或邊緣快取 |
| `img/items/` | 道具圖（累積下來的） | 可選：打包成靜態檔，少打幾次官方 | 靜態檔或邊緣快取 |
| `api/config.local.php` | 本機覆寫設定，**正式機上有沒有、裡面有什麼不知道** | 先只看「有哪些鍵名」（不印值） | 有密鑰就改成 Worker secret |

### 1-4 部署

- `deploy.yml`：推 main（加上每天台灣 00:10 定時，讓排好日期的心得上線）→ 單元測試 → `build.mjs` → SSH 連線 → rsync `dist/` 到 `public_html`（排除 cache、img/pets、img/items、config.local.php、data/pets.json）→ 寫入站長金鑰 → 在伺服器上跑圖鑑同步、清快取 → 上線檢查。用到的 Secrets：`SG_HOST/USER/PORT/KEY/PASS/PATH`、`ALERT_ADMIN_KEY`；Variables：贊助、影片網址、Google／Naver 驗證碼。
- `market-names.yml`：每週一 03:00 在 GitHub 的機器上抓官方市場名稱，有變就 commit 並觸發 deploy。**不經過 SiteGround，搬家後照用**，只要 deploy.yml 換成新的部署方式。
- 靜態網站本身：`dist/` 約 1,543 個檔案、131 MB（大多是 `posts/` 的 jpg 和 webp），沒有單一檔案超過 20 MB。
- `.htaccess` 做的事：強制 HTTPS、去掉 www、`/index.html` 轉成 `/`、圖片不存在時交給 PHP、gzip、安全標頭、快取標頭、擋 `.prev/.lock/.md` 等檔案。在 Cloudflare 上分別改成 `_headers`、Worker 路由、Cloudflare 本身的 HTTPS 與壓縮、www 轉址規則（DNS 那一側，由【菲律賓】分部處理）。

### 1-5 外部來源

| 來源 | 用途 | 位置 | 對 Cloudflare 的風險 |
|---|---|---|---|
| member.starcg.net（`market.php`、`marketrecord.php`、`metamo/` 圖） | 市場、成交、道具圖 | **Cloudflare 後面**（2026-12-11 查：`Server: cloudflare`） | **最大的未知數**：①官方對同一 IP 限 2 條連線、每秒 1～2 次，被擋回 429/503（現在 SiteGround 上一小時就有約 60 次 429）。從 Worker 送出時，對方看到的來源 IP 是 Cloudflare 的，和其他 Worker 共用，限流可能更鬆也可能更嚴；②對方如果開了 Cloudflare 的機器人防護，Worker 送的請求可能被擋或要求驗證。**只能實測。** |
| guide.starcg.net（`data/pets.json`、`pet/{id}.gif`） | 圖鑑、寵物圖 | **Cloudflare 後面** | 同上，但一天只抓一次，風險較小。真的被擋的話，可以改成 GitHub Actions 每天抓、建置時打包進網站 |
| open.er-api.com | 匯率 | 一般主機（nginx） | 低。被擋也有內建備援匯率 |
| Discord Webhook | 價格提醒通知 | — | 低 |
| 主機 `mail()` | 價格提醒 Email | SiteGround | **Workers 沒有 mail()**，要換寄信服務 |

---

## 二、推薦架構（Cloudflare 免費方案）

```
starcg.online ──► 一個 Worker（附靜態檔）
                   ├─ 靜態頁面、posts 圖片、assets：直接當靜態檔送出（不跑程式、不算請求額度）
                   ├─ /api/*.php（網址不變，前端不用改）：Worker 程式
                   │     ├─ 先查邊緣快取（Cache API）
                   │     └─ 沒有快取 → 「官方連線」Durable Object（全站唯一一個）
                   │           • 2 條連線名額、0.6 秒節奏、冷卻、每分鐘頁數預算、每 IP 限流（記在記憶體）
                   │           • 抓取、解析、整理（DO 每次請求的 CPU 上限是 30 秒，不受 Worker 10 毫秒限制）
                   │           • 同一查詢合併成一次抓取；舊資料備援存在 DO 的 SQLite
                   ├─ /img/pets/*.gif：建置時預先下載成靜態檔（約 563 張），缺的由 Worker 代理＋邊緣快取
                   ├─ /img/items/*.gif：Worker 代理＋邊緣快取 30 天（照樣受全站名額限制）
                   └─ D1：records（成交）、members（價格提醒）、stats、hot、dict
Cron Triggers：每 10 分鐘（收成交＋價格提醒＋學韓文）、每天一次（圖鑑同步＋刪 120 天前的成交）
```

- 為什麼不分成「Pages 放靜態＋另一個 Worker 放 API」：Worker 自帶靜態檔同樣免費、同一個網域、一次部署，不用處理兩個專案的路由。用 Pages 也可以，工作量差不多。
- KV 免費版每天只能寫 1,000 次，不拿來放快取。只拿來放一天更新一次的圖鑑，或者乾脆不用。

### 2-1 免費額度夠不夠（數字是 2026-12-11 從 Cloudflare 官方文件讀到的）

| 項目 | 免費上限 | 我們的估計 | 判斷 |
|---|---|---|---|
| Worker 請求 | 10 萬／天（UTC 午夜重置） | 每天約 600 次瀏覽（線上統計：昨天 609、今天到目前 309）× 每次 10～25 個 API 請求（心跳 60 秒一次、查價、道具圖）≈ 0.6～1.5 萬 | 夠，餘裕 6 倍以上。靜態檔不算 |
| Worker 每次請求的 CPU | **10 毫秒** | 解析 15 頁官方 JSON 可能超過 | **重活放進 Durable Object**（每次 30 秒）。Worker 只查快取、轉送 |
| Worker 每次呼叫的子請求 | **50 個** | 寵物瀏覽 30 頁 × 韓文再抓一次 = 60；批次 30 名稱 × 5 頁 = 150 | 要拆：批次改成每個名稱一次 DO 呼叫，寵物瀏覽分段抓 |
| Durable Objects | 只有 SQLite 版；10 萬請求／天、13,000 GB-秒／天 | 只開 1 個常駐的「官方連線」DO，一整天都醒著約 10,800 GB-秒 | 夠，但**統計／心跳不能放 DO**（會讓它整天醒著），改放 D1 |
| D1 | 讀 500 萬列／天、寫 10 萬列／天、單一資料庫 500 MB | 成交每天數千筆＋心跳與瀏覽約 1 萬筆寫入；120 天成交估計 100 MB 以內 | 夠（實際筆數搬資料時再確認） |
| Cron Triggers | 每個帳號 **5 個** | 用 2 個 | 夠。要和同一個 Cloudflare 帳號裡【菲律賓】分部的站一起算 |
| 靜態檔 | 每個網站 2 萬個檔、單檔 25 MiB | 約 1,550 個＋寵物圖 563 個 | 夠 |
| Cron 執行時間 | 牆鐘 15 分鐘 | 收成交最多 20 頁 | 夠 |

**超出免費額度時的唯一付費選項**：Workers Paid，官方文件寫「每個帳號每月最低 5 美元」（2026-12-11 讀到）。它的 CPU、子請求、寄信限制都比較寬。**這是固定支出，要先問使用者**；計畫裡預設不用。

### 2-2 Email 提醒

- Cloudflare 自己的寄信功能，免費版**只能寄到事先驗證過的信箱**；要寄給任意會員必須升級 Workers Paid（官方文件 2026-12-11）。
- 推薦 **Resend 免費方案**：每天 100 封、每月 3,000 封，可以寄給任何地址（官網 2026-12-11）。需要使用者註冊帳號，並在 starcg.online 的 DNS 加 SPF／DKIM 記錄（由【菲律賓】分部加）。
- **先看 `members.json` 裡有幾位會員填了 Email**（只數人數，不印內容）。0 位的話就不接寄信服務，只留 Discord，也省掉使用者的一件事。

### 2-3 密鑰怎麼搬（不印出、不寫進檔案、不出現在對話裡）

| 密鑰 | 現在放哪 | 搬到哪 | 怎麼搬 |
|---|---|---|---|
| 站長金鑰 `ALERT_ADMIN_KEY` | GitHub Secret，部署時寫成伺服器上的 `admin.key` | **Worker secret** `ALERT_ADMIN_KEY` | （12/13 改）`import-sg.mjs --admin-key` 從下載的 `cache/alerts/admin.key` 經標準輸入設成 secret，不顯示。值不變，站長照舊登入 |
| 開通碼 | 原碼**哪裡都沒存**。倉庫裡 `_alert_codes.php` 只有 SHA-256 雜湊（倉庫本來就公開） | 照樣把雜湊打包進 Worker | 雜湊算法（`sha256('sc-alert|'+…)`）在 Worker 裡用 WebCrypto 算出一模一樣的結果；`tools/alert-code.py` 改成輸出 JSON |
| 會員資料（裝置雜湊、token 雜湊、Discord Webhook、Email） | 伺服器 `cache/alerts/members.json` | D1 `members` 表 | （12/13 改）使用者從 File Manager 下載 `cache`，用 `worker/scripts/import-sg.mjs` 搬進 Durable Object，不印內容。雜湊不變，**會員不必重新開通** |
| `config.local.php` | 伺服器上（內容不明） | 有密鑰的話改成 Worker secret | 同一個一次性工作只印「鍵名」，不印值 |
| 統計的鹽值 `stats_salt` | 預設 `sc`（除非 config.local.php 改過） | Worker 環境變數 | 照用原值，訪客代碼才接得上 |
| Resend API key（若需要） | — | Worker secret `RESEND_API_KEY` | 使用者自己在這台電腦執行 `wrangler secret put RESEND_API_KEY` |
| Cloudflare API Token、帳號 ID | — | （12/13 決定不建） | 改用這台電腦已登入的 wrangler |
| `SG_*` | GitHub Secret | 搬資料、最後備份要用 | 12/31 主機到期後刪掉 |

---

## 三、工作量

| 工作階段 | 內容 | 完成的樣子 |
|---|---|---|
| **S1 探路＋骨架** | ①測試 Worker 放在 workers.dev（不碰 DNS）：從 Cloudflare 抓官方市場 1 頁、成交 1 頁、道具圖、攻略網 pets.json 和寵物圖、匯率，記錄回應碼與是否被擋，**決定走不走這條路**；②Worker 專案骨架：wrangler 設定、靜態檔、`_headers`、`/api/*.php` 路由、json_out 與 ETag、名稱正規化（JS 的 NFKC） | 測試報告＋能在本機跑的骨架 |
| **S2 市場核心** | 「官方連線」DO（名額、節奏、冷卻、預算、每 IP 限流、失敗紀錄）、market／history 抓取與整理、韓文配對與中韓對照學習、cached_get（合併、舊資料備援）；market、batch、history、hot、dict、status 六支。用 `tools/mock/` 的假官方 API，讓 PHP 版和 Worker 版跑同樣的查詢，逐欄比對 JSON | 六支 API 輸出和 PHP 版一致 |
| **S3 排程與周邊** | D1 結構；收成交＋每日動態；學韓文；圖鑑同步；寵物圖、道具圖；匯率；統計（D1）；兩個 Cron Trigger | 每日動態、圖鑑、圖片、匯率、首頁計數正常 |
| **S4 價格提醒＋搬資料＋部署** | alerts 全部動作（開通、me、save、test、站長 5 個動作）、Discord／Resend；一次性搬資料工作（members、records、dict、stats、hot、img/items）；新的 deploy.yml（測試 → 建置 → `wrangler deploy` → 灌 secret），每天 00:10 的定時建置照留 | 在 workers.dev 上整站可用、資料是 SiteGround 的副本 |
| **S5 並行比對＋切換** | workers.dev 和 SiteGround 用同一批查詢對照；跑 `tests/` 裡的 e2e、SEO、手機寬度檢查；切換當天做最後一次資料同步並停掉 SiteGround 排程，綁上 starcg.online；觀察 | 正式網域走 Cloudflare |
| 緩衝 | 修 S5 發現的問題 | — |

**合計約 5 個長工作階段＋1 個緩衝。** 最花時間的是 S2（`_market.php` 的翻頁去重、韓文配對、限流細節都要一模一樣）。

---

## 四、時程（12/28 前完成切換）

| 日期 | 做什麼 | 誰 |
|---|---|---|
| 12/11（五） | 本計畫 | Claude |
| 12/12（六） | 使用者：建 Cloudflare API Token 貼到 GitHub Secret → **S1**。傍晚決定：走 Cloudflare，還是改走備案 | 使用者＋Claude |
| 12/13–14 | **S2** 市場核心（決定走備案的話，這兩天改成換主機，見第五節） | Claude |
| 12/15–16 | **S3** 排程與周邊 | Claude |
| 12/17–18 | **S4** 價格提醒、搬資料工作、新部署流程；workers.dev 上整站可用 | Claude |
| 12/19–20 | **S5 前半**：並行比對、修正。使用者照【菲律賓】分部的指示到 Namecheap 改 nameserver（zone 照抄、還是指向 SiteGround，網站不受影響） | Claude＋使用者 |
| 12/21（日） | 彩排：搬資料工作完整跑一次，核對筆數 | Claude |
| **12/22（二）** | **切換**：①停掉 SiteGround 的 `stats.php`，最後一次同步資料 → ②刪掉舊 DNS 記錄 → ③Worker 綁上 starcg.online → ④上線檢查。詳細順序以上面的「S5 切換清單」為準 | Claude＋總主控＋使用者（只登入 SiteGround） |
| 12/23–27 | 觀察 429 次數、額度用量、價格提醒是否準時；有問題就修 | Claude |
| 12/28（一） | 確認完成。停用 deploy.yml 裡的 SiteGround 部分，下載 SiteGround 全站最後備份 | Claude＋使用者 |
| 12/31 前 | 確認備份完整，刪除 `SG_*` Secrets | 使用者 |

切換前 SiteGround 一直是正式站，任何一天出問題都可以延後切換，不影響使用者，最晚可以延到 12/30。

---

## 五、備案：Worker 測試沒過時，改用便宜的 PHP 主機

條件：程式完全不用改，只把 deploy.yml 的 `SG_*` 換成新主機的 SSH 資料，把 cache、alerts、records 等資料複製過去。需要 **PHP 8.1 以上（含 curl、intl）、SSH＋rsync、Cron、可寫入的資料夾**。

| 選項 | 說明 | 價格 |
|---|---|---|
| ① 有 SSH 與 Cron 的共享 PHP 主機（例如 Hostinger 這一類） | 和現在最像，改動最少 | **要查價**（要比較首年和續約價，續約常常比較貴） |
| ② 小型 VPS（例如 Hetzner、Vultr） | 自己裝 PHP、Nginx、SSL，要自己維護 | **要查價** |
| ③ Oracle Cloud 免費 VM | 號稱永久免費，但要用信用卡驗證，帳號有被回收的風險，也要自己維護 | **要查證現行條款** |

真的要走備案時，推薦 ①。這是**固定支出，要先問使用者**。也可以混合：靜態頁面照樣放 Cloudflare，PHP 主機只跑 `/api/`，但多一層設定，除非主機流量受限，否則不建議。

---

## 六、需要使用者做的事（照順序，一次一件）

1. **同意本計畫**（免費方案為主，超出時才另外問要不要 Workers Paid）。
2. ~~建立 Cloudflare API Token~~：12/13 總主控決定不建，改用本機 wrangler 部署。
3. ~~從 SiteGround 下載 `cache` 資料夾~~：改由總主控下載，使用者只要登入 SiteGround。
3-1. ~~註冊 Resend~~：不用了，價格提醒只發 Discord。
4. 照【菲律賓】分部的指示，到 Namecheap 改 nameserver。
5. 切換當天登入 SiteGround，其餘由總主控操作。（原本的「停掉 Cron Jobs」不用做，那一頁本來就是空的。）
6. 12/28 確認新站正常後，下載 SiteGround 最後備份，之後就不用管它。

---

## 七、還不確定、要在第二階段確認的事

- 官方市場和攻略網會不會擋 Worker，限流算法會不會變（S1 實測）。
- `members.json` 裡有幾位會員用 Email、`config.local.php` 有哪些鍵、`img/items/` 有幾張、`records/` 有幾筆（S1 用一次性工作只看數量）。
- starcg.online 在 SiteGround 上有沒有**信箱**。有的話，搬家後要另外處理（Cloudflare Email Routing 可以免費轉寄），要問總主控。
- ~~舊站 cg-hoshino.online 的 301 轉址~~：不用處理。總主控 12/15 查 DNS，這個網域已經不存在（NXDOMAIN）。
- 同一個 Cloudflare 帳號的 Cron Trigger 總共 5 個，要和【菲律賓】分部的站一起算。
