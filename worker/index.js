// Cloudflare Worker + D1：短網址、點擊記錄
// 記錄：時間 / IP / 國家地區 / ISP / User-Agent / 來源網址 / 是否為機器人 / 主機名稱（背景反查）
const json = (d, s = 200, h = {}) =>
  new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", ...h } });
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => Math.floor(Date.now() / 1000);
const ALPHA = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => ALPHA[b % ALPHA.length]).join("");

const BOT_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|facebookcatalog|whatsapp|telegrambot|discordbot|slackbot|skypeuripreview|pinterest|embedly|quora link preview|vkshare|outbrain|ahrefsbot|semrushbot|mj12bot|baiduspider|yandexbot|bingpreview|google-structured-data|w3c_validator|pingdom|headlesschrome/i;

// 這些是通訊 App／社群平台用來產生連結預覽卡片的爬蟲，認得到就回傳含 og 標籤的頁面
const PREVIEW_BOT_RE =
  /facebookexternalhit|facebookcatalog|whatsapp|telegrambot|discordbot|slackbot|skypeuripreview|twitterbot|linkedinbot|pinterest|embedly|vkshare|line\//i;

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

let ready;
async function init(env) {
  if (ready) return ready;
  ready = (async () => {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS links(code TEXT PRIMARY KEY, url TEXT NOT NULL, clicks INTEGER DEFAULT 0, created INTEGER)"),
      env.DB.prepare(
        "CREATE TABLE IF NOT EXISTS hits(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, ip TEXT, ts INTEGER, country TEXT, region TEXT, city TEXT, isp TEXT, ua TEXT, referer TEXT, is_bot INTEGER DEFAULT 0, hostname TEXT)"
      ),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS hits_code ON hits(code, ts)"),
    ]);
    // 相容舊資料庫：逐欄位嘗試新增，欄位已存在的錯誤直接忽略
    const cols = ["country TEXT", "region TEXT", "city TEXT", "isp TEXT", "ua TEXT", "referer TEXT", "is_bot INTEGER DEFAULT 0", "hostname TEXT"];
    for (const c of cols) {
      try {
        await env.DB.prepare(`ALTER TABLE hits ADD COLUMN ${c}`).run();
      } catch (e) {}
    }
  })();
  return ready;
}

export default {
  async fetch(req, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Token",
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const u = new URL(req.url);
    try {
      await init(env);
      if (u.pathname.startsWith("/api/")) return await admin(req, env, u, cors);
      const code = u.pathname.slice(1);
      if (code && !code.includes("/")) return await follow(req, env, code, ctx);
      return new Response("TRACK", { status: 200 });
    } catch (e) {
      return json({ error: "伺服器錯誤" }, 500, cors);
    }
  },
};

async function admin(req, env, u, cors) {
  const sent = req.headers.get("X-Token") || "";
  if (!env.ADMIN_TOKEN || !safeEq(sent, env.ADMIN_TOKEN)) return json({ error: "管理密碼錯誤" }, 403, cors);
  const p = u.pathname.split("/").filter(Boolean); // ["api", ...]

  if (req.method === "POST" && p[1] === "create") {
    const body = await req.json().catch(() => ({}));
    let target;
    try {
      target = new URL(String(body.url || "").trim());
    } catch {
      return json({ error: "網址格式錯誤，只接受 http / https" }, 400, cors);
    }
    if (!["http:", "https:"].includes(target.protocol)) return json({ error: "網址格式錯誤，只接受 http / https" }, 400, cors);
    const code = newCode();
    const days = parseInt(env.RETENTION_DAYS || "90", 10);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO links(code,url,created) VALUES(?,?,?)").bind(code, target.href, now()),
      env.DB.prepare("DELETE FROM hits WHERE ts < ?").bind(now() - days * 86400),
    ]);
    return json({ code, short: u.origin + "/" + code }, 200, cors);
  }
  if (req.method === "GET" && p[1] === "links") {
    const { results } = await env.DB.prepare("SELECT code,url,clicks,created FROM links ORDER BY created DESC").all();
    return json({ links: results }, 200, cors);
  }
  if (req.method === "GET" && p[1] === "stats" && p[2]) {
    const link = await env.DB.prepare("SELECT url,clicks FROM links WHERE code=?").bind(p[2]).first();
    if (!link) return json({ error: "找不到這個連結" }, 404, cors);
    const { results } = await env.DB.prepare(
      "SELECT ip,ts,country,region,city,isp,ua,referer,is_bot,hostname FROM hits WHERE code=? ORDER BY ts DESC LIMIT 500"
    )
      .bind(p[2])
      .all();
    return json({ url: link.url, clicks: link.clicks, hits: results }, 200, cors);
  }
  if (req.method === "DELETE" && p[1] === "links" && p[2]) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM links WHERE code=?").bind(p[2]),
      env.DB.prepare("DELETE FROM hits WHERE code=?").bind(p[2]),
    ]);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: "找不到" }, 404, cors);
}

function absolutize(u, base) {
  try {
    return new URL(u, base).href;
  } catch (e) {
    return "";
  }
}

async function fetchPreviewMeta(targetUrl, ua) {
  const fallback = { title: new URL(targetUrl).hostname, desc: "", image: "" };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const resp = await fetch(targetUrl, {
      headers: { "User-Agent": ua || "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const html = await resp.text();
    const pick = (re) => {
      const m = html.match(re);
      return m ? m[1].trim() : "";
    };
    const ogTitle = pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i);
    const titleTag = pick(/<title[^>]*>([^<]*)<\/title>/i);
    const ogDesc = pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i);
    const metaDesc = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    const ogImage = pick(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']*)["']/i);
    return {
      title: ogTitle || titleTag || fallback.title,
      desc: ogDesc || metaDesc || "",
      image: ogImage ? absolutize(ogImage, resp.url || targetUrl) : "",
    };
  } catch (e) {
    return fallback;
  }
}

async function ptrLookup(ip) {
  try {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return null;
    const rev = ip.split(".").reverse().join(".") + ".in-addr.arpa";
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${rev}&type=PTR`, {
      headers: { Accept: "application/dns-json" },
    });
    const d = await r.json();
    const name = d.Answer && d.Answer[0] && d.Answer[0].data;
    return name ? name.replace(/\.$/, "") : null;
  } catch (e) {
    return null;
  }
}

async function updateHostname(env, id, ip) {
  const host = await ptrLookup(ip);
  if (host) await env.DB.prepare("UPDATE hits SET hostname=? WHERE id=?").bind(host, id).run();
}

async function follow(req, env, code, ctx) {
  const link = await env.DB.prepare("SELECT url FROM links WHERE code=?").bind(code).first();
  if (!link) return new Response("連結不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });

  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const ua = req.headers.get("User-Agent") || "";
  const referer = req.headers.get("Referer") || "";
  const cf = req.cf || {};
  const isBot = BOT_RE.test(ua) ? 1 : 0;

  const res = await env.DB.batch([
    env.DB.prepare("UPDATE links SET clicks=clicks+1 WHERE code=?").bind(code),
    env.DB.prepare(
      "INSERT INTO hits(code,ip,ts,country,region,city,isp,ua,referer,is_bot) VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).bind(code, ip, now(), cf.country || "", cf.region || "", cf.city || "", cf.asOrganization || "", ua, referer, isBot),
  ]);
  const hitId = res[1] && res[1].meta && res[1].meta.last_row_id;
  if (hitId) ctx.waitUntil(updateHostname(env, hitId, ip));

  // 社群/通訊 App 的預覽機器人：回傳含 og 標籤的頁面，讓它們抓得到標題、描述、縮圖
  if (PREVIEW_BOT_RE.test(ua)) {
    const meta = await fetchPreviewMeta(link.url, ua);
    const href = esc(link.url);
    const title = esc(meta.title);
    const desc = esc(meta.desc);
    const imgTag = meta.image ? `<meta property="og:image" content="${esc(meta.image)}">\n<meta name="twitter:image" content="${esc(meta.image)}">` : "";
    const html = `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8">
<title>${title}</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="${href}">
<meta name="twitter:card" content="${meta.image ? "summary_large_image" : "summary"}">
${imgTag}
<meta http-equiv="refresh" content="0;url=${href}">
</head><body><a href="${href}">${title}</a></body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }

  // 預設直接 302；SHOW_NOTICE=1 時先顯示告知頁，再自動前往
  if (env.SHOW_NOTICE !== "1") return Response.redirect(link.url, 302);
  const host = esc(new URL(link.url).hostname);
  const href = esc(link.url);
  const html = `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="3;url=${href}"><title>即將前往 ${host}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#dceeff;font:500 16px/1.5 system-ui,"Noto Sans TC",sans-serif;color:#000}
main{max-width:420px;margin:16px;background:#fff;border:1px solid #000;border-radius:40px;padding:32px;text-align:center}
h1{font-size:24px;margin:0 0 12px}a{display:inline-block;margin-top:16px;border:1px solid #000;border-radius:40px;background:#000;color:#fff;padding:12px 20px;font-weight:700;text-decoration:none}</style></head>
<body><main><h1>即將前往 ${host}</h1><p>這個短網址會記錄你的 IP 與點擊時間。3 秒後自動前往。</p><a href="${href}">立即前往</a></main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
