# Bill Alarm

Self-hosted credit card bill tracker with automatic email parsing and payment reminders.

Scans each user's mailbox via IMAP for credit card statements, extracts bill amounts and due dates from PDF attachments, and sends reminders via Telegram and a personal ICS calendar feed.

Gmail scans cover both inbox and archived messages (IMAP: the All Mail folder; Google OAuth: everything except spam and trash), using the configured date range and bank sender filters. Other IMAP hosts scan INBOX.

## Features

- **Automatic email scanning** - Periodically fetches credit card statement emails per user, either through Google OAuth (read-only Gmail API access) or IMAP (Gmail App Password or any IMAP host). Both can be stored; one is active.
- **Scan recovery** - Open the relevant mailbox or bank PDF password settings from a scan error, then retry the individual message when its mailbox identity is available.
- **Statement import** - Scans PDF and ZIP attachments, extracts labeled amounts and dates from email bodies, and queues statement-link notices for manual entry or PDF upload. Review corrected statements side by side before applying them.
- **Statement breakdown** - Supported bank formats also show previous balances, payments, new charges, interest, or late fees. Existing bills with a saved PDF can recover these fields from the bill detail page.
- **Manual auto-debit tracking** - Mark a transfer when you fund the debit account and confirm settlement after checking your bank. The dashboard totals what each account still needs, including any increase since the transfer.
- **Mailbox health alerts** - If a scheduled scan cannot log in (for example after a Google password change revokes your App Password), you get one Telegram alert and the dashboard shows a warning until the mailbox works again.
- **Payment reminders** - Telegram notifications and a personal ICS calendar feed cover upcoming due dates. Calendar alarms follow your reminder days and time. Enable debit confirmation reminders to get a prompt after a funded bill's due date. Set `APP_BASE_URL` to your public app URL for bill links in reminders.
- **Multi-bank support** - Plugin-based parser system, easy to add new banks
- **LLM fallback** - Supports Gemini, OpenAI, or Ollama (configurable) to parse bills when regex patterns fail

## Supported Banks

Banks with a hardcoded regex parser:

| Bank | Code |
|------|------|
| 玉山銀行 | esun |
| 元大銀行 | yuanta |
| 中國信託 | ctbc |
| 台新銀行 | taishin |
| 永豐銀行 | sinopac |
| 聯邦銀行 | ubot |
| 國泰世華 | cathay |
| 滙豐銀行（台灣） | hsbc_tw |
| 星展銀行（台灣） | dbs |

More banks ship as presets without a hardcoded parser — 彰化銀行 (`chb`) and 台北富邦 (`fubon`) — these parse via a user-configured template rule or the LLM fallback instead. See `BANK_PRESETS` in `packages/shared/constants.ts` for the full preset list, or add any other bank as a fully custom entry in the settings page.

## Deployment

### Docker Compose (Recommended)

Create a `docker-compose.yml`:

```yaml
services:
  bill-alarm:
    image: ghcr.io/ysya/bill-alarm:latest
    ports:
      - "${PORT:-3100}:80"
    volumes:
      - ./data:/app/data
    env_file:
      - .env
    environment:
      - NODE_ENV=production
    restart: unless-stopped
```

```bash
docker compose up -d
```

Open `http://localhost:3100`, finish the first-run setup (creates your account), then configure your mailbox, Telegram bot, and banks in the settings page.

### Update

**升級前建議先備份 `data/bill-alarm.db`**（bind mount 在 host 的 `./data` 目錄下，直接複製檔案即可）。容器啟動時會自動執行 `prisma migrate deploy`；跨版本升級若剛好經過 0.4 的 dueDate 欄位遷移（`DateTime` → `YYYY-MM-DD` 字串），該 migration 已測試過、風險低，但資料庫結構遷移一律建議升級前先備份。

```bash
cp data/bill-alarm.db data/bill-alarm.db.bak  # 建議：升級前備份
docker compose pull && docker compose up -d
```

### 環境變數說明

`IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASSWORD`, `EMAIL_PROVIDER` 環境變數不再被讀取。在多使用者版本中，每位使用者在 設定 → 信箱 自行設定郵箱帳號（Gmail App Password、IMAP 伺服器等）。

升級至多使用者版本時，不需強制重新登入。現有的管理員帳號會自動繼承所有已設定的帳單、銀行和日曆 URL，無需重新設定。若 `TELEGRAM_CHAT_ID` 環境變數曾用於設定通知，該變數不再被讀取，請升級後透過 設定 → 帳號 → Telegram 通知 重新綁定。

#### `ENCRYPTION_KEY`（選用，建議設定）

可用 `openssl rand -base64 32` 產生一把，寫進 `.env`（`.env.example` 已列出這個欄位）。

設定後，信箱密碼（IMAP password）、銀行 PDF 密碼、LLM API Key 等機敏欄位會以 AES-256-GCM 加密後存入 SQLite（實作見 `apps/server/src/services/secrets.ts`）。不設定時這些欄位以明碼儲存——對有 Cloudflare Access 等前置防護的單機家用環境，這是可接受的取捨。

**⚠️ 重要警告**：一旦設定過 `ENCRYPTION_KEY` 並存入加密資料後，**更換或遺失這把金鑰會讓所有已加密的值永久無法還原**（目前沒有金鑰輪替 / 重新加密機制）。請務必妥善備份 `ENCRYPTION_KEY`；已有加密資料後不要隨意變更它。

#### Gmail 連線方式

設定 → 資料來源 → 信箱授權 有兩種方式，可以兩種都存著、隨時切換：

| | App Password（IMAP） | Google 授權（OAuth） |
|---|---|---|
| 權限 | 整個信箱（IMAP 可讀寫） | 只有 `gmail.readonly` |
| 需要的設定 | 開兩步驟驗證後產生 App Password | 一個 Google Cloud OAuth client |
| 改 Google 密碼後 | 失效，需重新產生 | 失效，需重新連結（含 Gmail 權限的 token 也會被撤銷） |
| 不能用的情況 | 進階保護計畫、只用安全金鑰的兩步驟驗證、部分公司帳號 | — |

**Google 授權設定**：建議每位使用者用自己的 Google 帳號，在 Google Cloud 的 Google Auth Platform 建立 **Personal mode** client（自用免審核，refresh token 不會 7 天就過期；但只有建立者本人能授權）。應用程式類型選「網頁應用程式」，重新導向 URI 填 `<APP_BASE_URL>/api/email/oauth/callback`（設定頁會顯示並可複製），並在 API 程式庫啟用 Gmail API。之後在設定頁貼上 Client ID／Secret 並按「連結 Google 帳號」。

想讓全家共用同一個 client 時，管理員可以設定 `GOOGLE_OAUTH_CLIENT_ID`／`GOOGLE_OAUTH_CLIENT_SECRET`（需為 External 類型；停在 Testing 狀態時 token 7 天就會過期，未驗證的 app 最多 100 位使用者）。

#### `IMAP_ALLOW_PRIVATE_HOSTS`（選用）

預設只允許連到公開網路上的 IMAP 主機（連接埠 993 或 143），避免成員用「測試連線」探測內網服務。若確實要連本機或區網的 IMAP（例如 mail bridge），設定 `IMAP_ALLOW_PRIVATE_HOSTS=true`。

#### 由環境變數控制的設定

`TELEGRAM_BOT_TOKEN`、`LLM_PROVIDER`、`GEMINI_API_KEY` 等設定若在 `.env` 中有值，會覆蓋設定頁的值。設定頁會把這些欄位標示為唯讀，要修改請改 `.env` 後重新啟動容器。

#### `TZ`

Docker image 已固定 `ENV TZ=Asia/Taipei`（見 `Dockerfile`），逾期判定、到期提醒等所有「日曆日」計算都以此時區為準，與部署主機本身的系統時區無關。

## Multi-Tenant 架構

每位使用者各自管理：
- **信箱授權** (設定 → 資料來源) — 以 Google 授權（唯讀）或 App Password／IMAP 連接信箱，掃描帳單郵件
- **已啟用銀行** — 選擇支援的銀行清單，用於帳單解析
- **通知偏好**（設定 → 通知）可調整到期提醒、新帳單及逾期通知。開啟「提醒我確認自動扣款」後，已備足的帳單會在截止日隔天上午 9 點起，透過已綁定的 Telegram 或訂閱的行事曆提醒一次。
- **個人日曆訂閱（ICS Feed）** — 產生個人化訂閱網址，可訂閱到 Google Calendar、Apple 行事曆、Outlook 等任何支援 iCalendar 的應用程式

管理員（首位建立的帳號）額外可管理：
- **使用者帳號** — 停用使用者（可復原）或永久刪除（清除其所有帳單和設定）
- **全域設定** — LLM 服務商、Telegram Bot Token、掃描週期等系統級設定

## 認證

多使用者帳密登入。首次啟動造訪任一頁面會導向 `/setup` 建立帳號密碼，
session 有效 30 天（活躍使用自動續期）。

### 重置帳號

刪除所有用戶帳號和登入 session 後，重新造訪網站會回到首次啟動的 `/setup` 頁面。此操作會同時孤立所有使用者的帳單、銀行、設定等資料。建議改用備份還原；此命令為鎖定情況下的最後手段。

主要方式（data 目錄是 bind mount，直接在主機上操作）：

    sqlite3 data/bill-alarm.db "DELETE FROM users; DELETE FROM sessions;"

主機沒有 sqlite3 時，可在容器內執行（透過 Prisma adapter 的相依解析）：

    docker compose exec bill-alarm node -e "
      const { createRequire } = require('node:module');
      const req = createRequire(require.resolve('@prisma/adapter-better-sqlite3'));
      const db = req('better-sqlite3')('/app/data/bill-alarm.db');
      db.prepare('DELETE FROM users').run();
      db.prepare('DELETE FROM sessions').run();
    "

執行後重新造訪網站即會回到 /setup，無需重啟容器。

## Development

```bash
pnpm install
pnpm dev:server   # Hono on :3100
pnpm dev:web      # Nuxt on :3001 (proxies /api to :3100)
```

## Tech Stack

- **Frontend**: Nuxt 4 + shadcn-vue + UnoCSS
- **Backend**: Hono.dev on Node.js
- **Database**: Prisma + SQLite
- **Notifications**: Telegram Bot API + ICS calendar feed (per-user, token-based subscription)
- **Email**: Per-user Gmail API via Google OAuth (read-only) or IMAP (Gmail App Password or any IMAP host)
- **LLM (optional)**: Gemini, OpenAI, or Ollama — configurable fallback for bill parsing

## License

MIT
