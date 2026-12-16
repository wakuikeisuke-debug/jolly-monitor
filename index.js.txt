// jolly-monitor 一時診断専用。通常監視と通知は停止。元のコードは別途保管してください。
import { DurableObject } from "cloudflare:workers";

const target = "https://yamada.kaizoku-jolly.com/ajax.php?M=main&A=default";
const marker = "diagnosis:first-get:20261216:v1";
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff"
};
function page(text, status = 200) {
  return new Response(text, {status, headers: {...headers, "content-type":"text/plain; charset=utf-8"}});
}

export class JollyState extends DurableObject {
  async diagnose() {
    const storage = this.ctx.storage;
    const reserved = await this.ctx.blockConcurrencyWhile(async () => {
      const existing = await storage.get(marker);
      if (existing) return {existing};
      const at = new Date().toISOString();
      await storage.put(marker, {at, result:"STARTED_OR_INTERRUPTED"});
      return {at};
    });
    if (reserved.existing) return {...reserved.existing, cached:true};
    const report = {at: reserved.at};
    try {
      const jar = (await storage.get("cookieJar")) || {};
      const url = new URL(target);
      const cookies = [];
      for (const c of Object.values(jar)) {
        if (!c || !c.name || !c.domain || typeof c.value !== "string") continue;
        if (c.expires != null && c.expires <= Date.now()) continue;
        const domain = String(c.domain).toLowerCase();
        if (url.hostname !== domain && !url.hostname.endsWith("." + domain)) continue;
        if (!url.pathname.startsWith(c.path || "/")) continue;
        if (/[;\r\n]/.test(c.name + c.value)) continue;
        cookies.push(c.name + "=" + c.value);
      }
      report.hadCookie = cookies.length > 0;
      const reqHeaders = new Headers();
      if (cookies.length) reqHeaders.set("cookie", cookies.join("; "));
      url.searchParams.set("_", String(Date.now()));
      const res = await fetch(url, {
        method:"GET", headers:reqHeaders, redirect:"manual", signal:AbortSignal.timeout(12000)
      });
      report.status = res.status;
      const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      report.format = mime.includes("json") ? "JSON" : mime === "text/html" ? "HTML" : "OTHER";
      if (res.status >= 300 && res.status < 400) {
        report.result = "REDIRECT";
        report.hasLocation = res.headers.has("location");
      } else if (!res.ok) {
        report.result = "HTTP_ERROR";
      } else {
        report.result = "NO_GAME_DATA";
        try {
          const data = await res.json();
          if (data && Array.isArray(data.build_data) && "gold_collect" in data) {
            report.result = "GAME_DATA";
          }
        } catch { /* 応答本文は出力しない */ }
      }
      if (!res.bodyUsed && res.body) await res.body.cancel().catch(() => {});
    } catch {
      report.result = report.hadCookie === undefined ? "STORAGE_ERROR" : "REQUEST_ERROR";
    }
    await storage.put(marker, report);
    return {...report, cached:false};
  }
}

export default {
  async scheduled() { /* 定期アクセスを行わない */ },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/health") return Response.json({ok:true,mode:"diagnostic",monitoring:false},{headers});
    if (u.pathname !== "/diagnostic" || u.search || u.protocol !== "https:") return page("Not found",404);
    if (request.method === "GET") {
      return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>JOLLY 通信診断 v2</title><h2>JOLLY 通信診断 v2</h2>
<p>通常監視は停止中です。初回だけゲーム情報を取得し、以降は保存した結果を表示します。</p>
<form method="post" action="/diagnostic" autocomplete="off">
<label>診断専用キー（ゲームの暗証番号は入力しないでください）<br>
<input type="password" name="key" required minlength="24" maxlength="128" autocomplete="off"></label>
<p><button>1回だけ診断・結果を表示</button></p></form></html>`,{headers:{...headers,"content-type":"text/html; charset=utf-8"}});
    }
    if (request.method !== "POST") return page("D01 送信方法を確認してください。",405);
    if (request.headers.get("origin") !== u.origin)
      return page("D02 送信元を確認できません。Safariの新しいタブで診断画面を開き直してください。",403);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded")
      return page("D03 フォームの送信形式を確認してください。",415);
    const secret = env.JOLLY_DIAG_KEY;
    if (!secret || secret.length < 24 || secret.length > 128) return page("JOLLY_DIAG_KEY を24〜128文字で設定してください。",503);
    try {
      const key = (await request.formData()).get("key");
      if (typeof key !== "string" || key.length > 128) return page("D04 キー入力欄の形式を確認してください。",403);
      const hash = s => crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));
      const [a,b] = await Promise.all([hash(key),hash(secret)]);
      if (!crypto.subtle.timingSafeEqual(a,b)) return page("診断専用キーを確認してください。",403);
      const stub = env.JOLLY_STATE.get(env.JOLLY_STATE.idFromName("main"));
      return page(JSON.stringify(await stub.diagnose(),null,2));
    } catch { return page("診断を完了できませんでした。JOLLY_STATE の設定と実行ログを確認してください。",500); }
  }
};
