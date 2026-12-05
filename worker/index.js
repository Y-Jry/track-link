// Cloudflare Worker + D1：短網址、點擊記錄（時間 / 次數 / IP）
const json = (d, s = 200, h = {}) =>
  new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", ...h } });
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => Math.floor(Date.now() / 1000);
const ALPHA = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => ALPHA[b % ALPHA.length]).join("");

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

let ready;
function init(env) {
  ready ??= env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS links(code TEXT PRIMARY KEY, url TEXT NOT NULL, clicks INTEGER DEFAULT 0, created INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hits(code TEXT, ip TEXT, ts INTEGER)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS hits_code ON hits(code, ts)"),
  ]);
  return ready;
}

export default {
  async fetch(req, env) {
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
      if (code && !code.includes("/")) return await follow(req, env, code);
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
    const { results } = await env.DB.prepare("SELECT ip,ts FROM hits WHERE code=? ORDER BY ts DESC LIMIT 500").bind(p[2]).all();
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

async function follow(req, env, code) {
  const link = await env.DB.prepare("SELECT url FROM links WHERE code=?").bind(code).first();
  if (!link) return new Response("連結不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  await env.DB.batch([
    env.DB.prepare("UPDATE links SET clicks=clicks+1 WHERE code=?").bind(code),
    env.DB.prepare("INSERT INTO hits(code,ip,ts) VALUES(?,?,?)").bind(code, ip, now()),
  ]);
  // SHOW_NOTICE=0 時直接 302；預設先顯示告知頁，再自動前往
  if (env.SHOW_NOTICE === "0") return Response.redirect(link.url, 302);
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
