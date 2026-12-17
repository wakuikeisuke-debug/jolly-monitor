// jolly-monitor 一時診断専用。通常監視と通知は停止。元のコードは別途保管してください。
import { DurableObject } from "cloudflare:workers";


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
// 動作中のゲームへ問い合わせず、旧コードのHTTPS宛先判定だけを再現する。
// 複数行に同じCookieが該当する場合がある。数値は認証の有効性を表さない。
const destinations = [
  ["ゲーム情報","yamada.kaizoku-jolly.com","/ajax.php"],
  ["ゲームメイン","yamada.kaizoku-jolly.com","/"],
  ["ヤマダ入口","sp.mymd.jp","/smrt/gpf.php"],
  ["認証ページ候補","sp.mymd.jp","/smrt/index.php"],
  ["連携先候補","gpf.mymd.jp","/token/create/"]
];

function summarize(all, now) {
  const last = ms(all.get("state")?.checkedAt);
  const hb = ms(all.get("cronHeartbeat")?.startedAt);
  const jar = all.get("cookieJar");
  const result = {版:"v5",日本時間:{最終状態:last===null?null:jst(last),最終Cron:jst(hb),診断:jst(now)}};
  if (!jar || typeof jar !== "object" || Array.isArray(jar) || jar instanceof Map)
    return {...result,結果:"保存記録なし・形式不明"};
  const saved = Object.values(jar);
  const rows = saved.filter(c=>c && typeof c.name==="string" && c.name &&
    typeof c.domain==="string" && c.domain && (c.path==null || typeof c.path==="string") &&
    typeof c.value==="string" && (c.expires==null || Number.isFinite(c.expires)));
  const alive = (c,t)=>c.expires==null || c.expires>t;
  const domainMatch = (c,h)=>h===c.domain.toLowerCase() || h.endsWith("."+c.domain.toLowerCase());
  const oldMatch = (c,h,p)=>domainMatch(c,h) && p.startsWith(c.path||"/");
  const pathOK = (c,p)=>{
    const path=c.path||"/";
    return p===path || p.startsWith(path.endsWith("/")?path:path+"/");
  };
  const current = rows.filter(c=>alive(c,now));
  const count = (list,fn)=>list.filter(fn).length;
  const game = c=>oldMatch(c,...destinations[0].slice(1));
  const partner = c=>destinations.slice(2).some(([,h,p])=>oldMatch(c,h,p));
  result.保存集計 = {
    総数:saved.length,形式不明:saved.length-rows.length,
    期限切れ:rows.length-current.length,
    期限指定なし:count(current,c=>c.expires==null),
    現在ゲーム情報宛:count(current,game),
    現在ゲーム情報対象外かつヤマダ側候補:count(current,c=>!game(c)&&partner(c)),
    現在どの宛先にも該当せず:count(current,c=>!destinations.some(([,h,p])=>oldMatch(c,h,p)))
  };
  result.旧コードの送信候補数 = {};
  for(const [label,h,p] of destinations){
    const matched=rows.filter(c=>oldMatch(c,h,p));
    const eligible=matched.filter(c=>alive(c,now));
    const at=t=>t===null?null:count(matched,c=>alive(c,t));
    result.旧コードの送信候補数[label]={
      最終状態時点:at(last),最終Cron時点:at(hb),現在:eligible.length,
      現在の同名重複分:eligible.length-new Set(eligible.map(c=>c.name)).size,
      現在のパス境界不一致:count(eligible,c=>!pathOK(c,p)),
      現在の親ドメイン一致:count(eligible,c=>c.domain.toLowerCase()!==h)
    };
  }
  result.注記="保存スナップショットからの推定。宛先間に重複あり。実送信・ログイン可否は不明。";
  return result;
}
export class JollyState extends DurableObject {
  async diagnose() {
    return summarize(await this.ctx.storage.get(["state","cronHeartbeat","cookieJar"]),Date.now());
  }
}

export default {
  async scheduled() { /* 定期アクセスを行わない */ },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/health") return Response.json({ok:true,mode:"cookie-audit-v5",monitoring:false},{headers});
    if (u.protocol !== "https:") return page("HTTPS required",400);
    const diagnosticPage = ["/", "/diagnostic", "/diagnostic/"].includes(u.pathname);
    // Display forms for GET even when a link adds query parameters.
    if (request.method === "GET" && diagnosticPage) {
      return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>JOLLY Cookie保存診断 v5</title><h2>JOLLY Cookie保存診断 v5</h2>
<p>通常監視は停止中です。保存済みの情報から送信候補数だけを集計します。ゲームへの通信・通知・保存内容の変更は行いません。</p>
<form method="post" action="/diagnostic" autocomplete="off">
<label>診断専用キー（ゲームの暗証番号は入力しないでください）<br>
<input type="password" name="key" required minlength="24" maxlength="128" autocomplete="off"></label>
<p><button>保存記録を集計する</button></p></form></html>`,{headers:{...headers,"content-type":"text/html; charset=utf-8"}});
    }
    if (u.pathname !== "/diagnostic" || u.search) return page("Not found",404);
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
