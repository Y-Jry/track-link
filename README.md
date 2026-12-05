# TRACK

短網址點擊統計：記錄時間、點擊次數、IP。
- `index.html`：管理介面（GitHub Pages）
- `worker/`：後端（Cloudflare Workers + D1，免費額度即可）

## 部署後端
```
npm i -g wrangler
wrangler login
cd worker
wrangler d1 create track          # 把 database_id 填進 wrangler.toml
wrangler secret put ADMIN_TOKEN   # 輸入你的管理密碼
wrangler deploy                   # 記下 https://track-link.<帳號>.workers.dev
```
之後開啟 Pages 網站，填入 Worker 位址與管理密碼。

## 設定（wrangler.toml）
- `SHOW_NOTICE`：0 = 直接轉址（預設）；1 = 點擊時先顯示告知頁再前往
- `RETENTION_DAYS`：IP 紀錄保留天數

## 隱私
IP 屬個人資料。請只用在自己的連結並告知訪客。
