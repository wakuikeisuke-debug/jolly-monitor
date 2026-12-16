// jolly-monitor 一時診断専用。通常監視と通知は停止。元のコードは別途保管してください。
import { DurableObject } from "cloudflare:workers";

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


function ms(value) {
  const t = typeof value === "string" ? Date.parse(value) : value;
  return Number.isFinite(t) && Math.abs(t) < 8e15 ? t : null;
}
function jst(t) {
  return t == null ? null : new Date(t + 32400000).toISOString().slice(0,19).replace("T"," ");
}
function category(msg) {
  if (!msg) return null;
  const m = String(msg);
  if (m.includes("skey")) return "SKEY_MISSING";
  if (m.includes("Pushover")) return "PUSHOVER";
  if (m.includes("リダイレクト")) return "REDIRECT_LIMIT";
  if (m.includes("Ajax")) return "AJAX";
  if (m.includes("Secrets")) return "CONFIG";
  if (m.includes("403")) return "HTTP_403";
  return "OTHER";
}

export class JollyState extends DurableObject {
  async diagnose() {
    // 既存の5項目をまとめて読み取り、個別のCookieや生のエラーは返さない。
    const all = await this.ctx.storage.get([
      "state", "cronHeartbeat", "cookieJar", "pendingNotifications", marker
    ]);
    const state = all.get("state"), hb = all.get("cronHeartbeat");
    const jar = all.get("cookieJar"), queue = all.get("pendingNotifications");
    const prior = all.get(marker);
    const last = ms(state?.checkedAt), probe = ms(prior?.at), now = Date.now();
    const validJar = jar && typeof jar === "object" && !Array.isArray(jar);
    const entries = validJar ? Object.values(jar) : [];
    const stats = {
      保存総数: entries.length, 全体期限切れ: 0, 形式不明: 0,
      ゲーム宛候補: 0, ゲーム宛期限切れ: 0, ゲーム宛期限指定なし: 0,
      最終保存後から単発診断までに期限到来: last != null && probe != null && probe >= last ? 0 : null,
      ゲーム宛期限一覧: []
    };
    const host = "yamada.kaizoku-jolly.com";
    for (const c of entries) {
      if (!c || typeof c.domain !== "string" || !c.domain || !c.name ||
          typeof c.value !== "string" || (c.expires != null && ms(c.expires) == null)) {
        stats.形式不明++;
        continue;
      }
      const t = ms(c.expires);
      if (t != null && t <= now) stats.全体期限切れ++;
      const domain = c.domain.toLowerCase();
      if (host !== domain && !host.endsWith("." + domain)) continue;
      if (!"/ajax.php".startsWith(c.path || "/")) continue;
      stats.ゲーム宛候補++;
      if (t == null) { stats.ゲーム宛期限指定なし++; continue; }
      if (t <= now) stats.ゲーム宛期限切れ++;
      stats.ゲーム宛期限一覧.push(jst(t));
      if (stats.最終保存後から単発診断までに期限到来 != null && last < t && t <= probe)
        stats.最終保存後から単発診断までに期限到来++;
    }
    stats.ゲーム宛期限一覧.sort();
    return {
      版: "v3", 時刻: "日本時間", 読取日時: jst(now),
      最終ゲーム状態保存分の確認日時: jst(last),
      最終監視記録: hb ? {
        開始: jst(ms(hb.startedAt)), 終了: jst(ms(hb.finishedAt)),
        成否: typeof hb.ok === "boolean" ? hb.ok : null,
        エラー分類: category(hb.error), 通知エラー分類: category(hb.notificationError)
      } : null,
      Cookie集計: validJar ? stats : null,
      未送信通知件数: Array.isArray(queue) ? queue.length : null,
      過去の単発診断: prior ? {
        日時: jst(probe), HTTP: Number.isInteger(prior.status) ? prior.status : null,
        Cookie添付: typeof prior.hadCookie === "boolean" ? prior.hadCookie : null
      } : null
    };
  }
}

export default {
  async scheduled() { /* 定期アクセスを行わない */ },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/health") return Response.json({ok:true,mode:"storage-only-v3",monitoring:false},{headers});
    if (u.pathname !== "/diagnostic" || u.search || u.protocol !== "https:") return page("Not found",404);
    if (request.method === "GET") {
      return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>JOLLY 保存記録診断 v3</title><h2>JOLLY 保存記録診断 v3</h2>
<p>通常監視は停止中です。保存済みの記録だけを読み取ります。ゲームへの通信・通知送信は行いません。null は記録なし、または判定不能です。</p>
<form method="post" action="/diagnostic" autocomplete="off">
<label>診断専用キー（ゲームの暗証番号は入力しないでください）<br>
<input type="password" name="key" required minlength="24" maxlength="128" autocomplete="off"></label>
<p><button>保存記録を確認する</button></p></form></html>`,{headers:{...headers,"content-type":"text/html; charset=utf-8"}});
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
