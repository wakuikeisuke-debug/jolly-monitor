// jolly-monitor 一時診断専用。通常監視と通知は停止。元のコードは別途保管してください。
import { DurableObject } from "cloudflare:workers";

const target = "https://yamada.kaizoku-jolly.com/ajax.php?M=main&A=default";
const marker = "diagnosis:403-details:20261217:v4";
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
    const reservation = await this.ctx.blockConcurrencyWhile(async () => {
      const existing = await storage.get(marker);
      if (existing) return {existing};
      const at = new Date().toISOString();
      await storage.put(marker, {at, result:"STARTED_OR_INTERRUPTED"});
      return {at};
    });
    if (reservation.existing) return {...reservation.existing,cached:true};
    const report = {at:reservation.at, sentCookie:false, sentPassword:false};
    try {
      // Only one request. Do not submit a login or follow redirects.
      const res = await fetch(target, {
        method:"GET", redirect:"manual", signal:AbortSignal.timeout(12000)
      });
      report.status = res.status;
      const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      report.format = mime.includes("json") ? "JSON" : mime === "text/html" ? "HTML" : "OTHER";
      const server = (res.headers.get("server") || "").toLowerCase();
      report.serverType = /cloudflare/.test(server) ? "CLOUDFLARE" :
        /nginx/.test(server) ? "NGINX" : /apache/.test(server) ? "APACHE" :
        /awselb/.test(server) ? "AWS_ELB" : server ? "OTHER" : null;
      report.cfRayPresent = res.headers.has("cf-ray");
      report.cfChallenge = res.headers.get("cf-mitigated") === "challenge";
      const et = (res.headers.get("cf-error-type") || "").trim();
      report.cfErrorType = /^\d{3,4}$/.test(et) ? et : et ? "OTHER" : null;
      report.cfErrorOriginPresent = res.headers.has("cf-error-origin");
      if (res.status >= 300 && res.status < 400) {
        report.result = "REDIRECT";
        const loc = res.headers.get("location");
        report.redirectDestination = "UNKNOWN";
        if (loc) {
          try {
            const h = new URL(loc,target).hostname;
            report.redirectDestination = ["yamada.kaizoku-jolly.com","sp.mymd.jp","gpf.mymd.jp"].includes(h) ? h : "OTHER";
          } catch {}
        }
        if (res.body) await res.body.cancel().catch(() => {});
      } else {
        // Inspect at most 32 KiB, and never return or store the raw response.
        const limit = 32768;
        let body = "", size = 0;
        const decoder = new TextDecoder();
        if (res.body) {
          const reader = res.body.getReader();
          try {
            while (size < limit) {
              const {done,value} = await reader.read();
              if (done) break;
              const part = value.subarray(0,limit-size);
              size += part.byteLength;
              body += decoder.decode(part,{stream:true});
            }
            body += decoder.decode();
          } finally {
            await reader.cancel().catch(() => {});
          }
        }
        report.bytesInspected = size;
        report.bodyCapped = size >= limit;
        if (report.format === "HTML") {
          report.pageHints = {
            cloudflareBrand: /cloudflare|cf-error-details|cf-error-overview/i.test(body),
            accessDenied: /access\s+denied|request\s+blocked|forbidden|アクセス.{0,12}(拒否|制限)/i.test(body),
            challenge: /cf-chl-|challenge-platform|just a moment|attention required/i.test(body),
            error1020: /(?:error(?:\s+code)?|エラーコード)\s*(?:<[^>]*>\s*)*[:：]?\s*(?:<[^>]*>\s*)*1020\b/i.test(body),
            loginField: /<input\b[^>]*\bname\s*=\s*["']?skey\b/i.test(body)
          };
        }
        report.result = res.ok ? "HTTP_OK" : "HTTP_ERROR";
      }
    } catch {
      report.result = "REQUEST_OR_RESPONSE_ERROR";
    }
    await storage.put(marker,report);
    return {...report,cached:false};
  }
}

export default {
  async scheduled() { /* 定期アクセスを行わない */ },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/health") return Response.json({ok:true,mode:"403-details-v4",monitoring:false},{headers});
    if (u.pathname !== "/diagnostic" || u.search || u.protocol !== "https:") return page("Not found",404);
    if (request.method === "GET") {
      return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>JOLLY 403応答診断 v4</title><h2>JOLLY 403応答診断 v4</h2>
<p>通常監視は停止中です。初回だけ未認証のGETを1回行います。ログイン、Cookie送信、通知送信、リダイレクト追跡は行いません。再実行時は記録を表示します。</p>
<form method="post" action="/diagnostic" autocomplete="off">
<label>診断専用キー（ゲームの暗証番号は入力しないでください）<br>
<input type="password" name="key" required minlength="24" maxlength="128" autocomplete="off"></label>
<p><button>403応答を1回だけ確認する</button></p></form></html>`,{headers:{...headers,"content-type":"text/html; charset=utf-8"}});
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
