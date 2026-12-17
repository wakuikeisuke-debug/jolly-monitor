// jolly-monitor v6.1 | index.js 全文。初期状態で定期監視は停止。
// 既存の保存領域を読み、v6専用キーのみ更新。自動ログインなし。
import { DurableObject } from "cloudflare:workers";


const headers = {
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
function jollyAjaxFailure(reason) {
  return new Error("GAME_AJAX_" + reason);
}

async function validateJollyAjax(res) {
  if (res.status !== 200) {
    if (res.body && !res.bodyUsed) {
      try { await res.body.cancel(); } catch {}
    }
    throw jollyAjaxFailure("HTTP_" + res.status);
  }
  let raw;
  try { raw = await res.text(); }
  catch { throw jollyAjaxFailure("READ_ERROR"); }
  if (/^\s*</.test(raw)) throw jollyAjaxFailure("HTML_OR_MARKUP");
  let data;
  try { data = JSON.parse(raw); }
  catch { throw jollyAjaxFailure("INVALID_JSON"); }

  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.hasOwn(data, "error") || data.ok === false || data.success === false) {
    throw jollyAjaxFailure("UNEXPECTED_JSON");
  }
  const recovery = data.full_recovery_date;
  // 空文字を満タンと扱うのは旧版の仮定。項目欠落・null は満タンとみなさない。
  if (typeof recovery !== "string" ||
      !(recovery === "" || /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(recovery))) {
    throw jollyAjaxFailure("INVALID_RECOVERY");
  }
  if (![0, 1, "0", "1"].includes(data.raid_monster_flg)) {
    throw jollyAjaxFailure("INVALID_RAID_FLAG");
  }
  const integer = n => (Number.isSafeInteger(n) && n >= 0) ||
    (typeof n === "string" && /^\d+$/.test(n) && Number.isSafeInteger(Number(n)));
  if (!integer(data.gold_collect)) throw jollyAjaxFailure("INVALID_GOLD");
  if (!Array.isArray(data.build_data) || !data.build_data.every(b =>
      b && integer(b.id) && Number(b.id) > 0 && integer(b.last_time))) {
    throw jollyAjaxFailure("INVALID_BUILD_DATA");
  }
  return {ok:true, data};
}

const KEY = "monitor:v6";
const TEST = "monitor:v6:simulation";
const HOST = "yamada.kaizoku-jolly.com";
const enabled = env => env.JOLLY_MONITOR_ENABLED === "true";
const configured = env => Boolean(env.PUSHOVER_APP_TOKEN?.trim() && env.PUSHOVER_USER_KEY?.trim());
const initial = () => ({last:null,issue:null,halt:false,retry:0,pending:[],delivery:null,failures:0,next:0});
function gameCookie(jar, now) {
  // 対象ホスト専用で有効期限のある既存Cookieに限定。ヤマダ側の値は送らない。
  const entries = Object.values(jar || {}).filter(c=>c && c.domain===HOST &&
    ["/","/ajax.php"].includes(c.path) && Number.isFinite(c.expires) && c.expires>now &&
    typeof c.name==="string" && /^[a-zA-Z0-9_.-]+$/.test(c.name) &&
    typeof c.value==="string" && /^[^\s;\x00-\x1f\x7f]+$/.test(c.value));
  if (!entries.length || new Set(entries.map(c=>c.name)).size!==entries.length) return "";
  return entries.map(c=>c.name+"="+c.value).join("; ");
}
function apply(s, data, issue, now) {
  s.checkedAt=now;
  const add=message=>s.pending.push({at:now,message});
  if(issue) {
    const transient=/^GAME_AJAX_(HTTP_5\d\d|REQUEST_FAILED|READ_ERROR)$/.test(issue);
    s.halt=!transient || Boolean(s.issue);
    s.retry=s.halt ? 0 : now+600000;
    if(!s.issue || s.issue!==issue || (s.halt && !s.wasHalted))
      add("⚠️ 監視"+(s.halt?"停止":"異常（10分後に1回再確認）")+" "+issue);
    s.issue=issue;
    s.wasHalted=s.halt;
    return;
  }
  const prev=s.last;
  const cur={at:now,full:data.full_recovery_date==="",raid:Number(data.raid_monster_flg)===1,
    collect:Number(data.gold_collect)>0,
    builds:data.build_data.filter(b=>Number(b.last_time)>0).map(b=>String(b.id))};
  if(s.issue) add("✅ ゲーム状態の取得が復旧しました");
  if(cur.raid && !prev?.raid) add(prev?"⚔️ レイドモンスターが出現しました":"⚔️ レイドモンスター出現中");
  if(cur.full && prev?.full===false) add("🔴 紅玉が満タンになりました");
  if(cur.collect && prev?.collect===false) add("💰 集金可能な建物があります");
  const done=prev?.builds.filter(id=>!cur.builds.includes(id)).length || 0;
  if(done) add("🏗️ 建築が完了しました（"+done+"件）");
  Object.assign(s,{issue:null,halt:false,wasHalted:false,retry:0,last:cur});
}
function oldRequestCheck(){
  try {
    new Request("https://api.pushover.net/1/messages.json",{
      method:"POST",redirect:"error",body:new URLSearchParams({message:"test"})});
    return "OK";
  } catch {return "REQUEST_INIT_FAILED";}
}
async function push(env,message,detail={}) {
  if(!configured(env))return "PUSHOVER_CONFIG";
  let timer,controller;
  detail.HTTP=null;
  detail.段階="準備";
  try {
    const form=new URLSearchParams({token:env.PUSHOVER_APP_TOKEN.trim(),
      user:env.PUSHOVER_USER_KEY.trim(),title:"JOLLY ROGER",message,priority:"0"}).toString();
    controller=new AbortController();
    const req=new Request("https://api.pushover.net/1/messages.json",{
      method:"POST",redirect:"manual",signal:controller.signal,
      headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form});
    timer=setTimeout(()=>controller.abort(),15000);
    detail.段階="送信";
    const r=await fetch(req);
    detail.HTTP=r.status;
    if(r.status!==200){
      detail.段階="HTTP応答";
      if(r.body) await r.body.cancel().catch(()=>{});
      return "PUSHOVER_HTTP_"+r.status;
    }
    detail.段階="本文読取";
    const raw=await r.text();
    detail.段階="JSON解析";
    if(!raw.trim())return "PUSHOVER_EMPTY_RESPONSE";
    let json;
    try {json=JSON.parse(raw);}catch{return "PUSHOVER_NOT_JSON";}
    detail.段階="受付判定";
    if(json?.status!==1)return json?.status===0?"PUSHOVER_REJECTED":"PUSHOVER_UNKNOWN_STATUS";
    detail.段階="受付成功";
    return null;
  } catch(e) {
    detail.種類=["AbortError","TimeoutError","TypeError","RangeError"].includes(e?.name)?e.name:"Other";
    if(controller?.signal.aborted||["AbortError","TimeoutError"].includes(detail.種類))return "PUSHOVER_TIMEOUT";
    return detail.段階==="準備"?"PUSHOVER_REQUEST_INIT":detail.段階==="送信"?"PUSHOVER_FETCH_ERROR":"PUSHOVER_RESPONSE_ERROR";
  } finally {if(timer!==undefined)clearTimeout(timer);}
}
export class JollyState extends DurableObject {
  async diagnose(action) {
    if(action==="test") return this.testAlerts();
    const all=await this.ctx.storage.get(["state","cronHeartbeat","cookieJar",KEY,TEST]);
    const s=all.get(KEY)||initial();
    return {...summarize(all,Date.now()),版:"v6.1",旧記録の説明:"日本時間欄とCookie集計は旧版の保存データです",
      v6:{監視設定:enabled(this.env),送信設定あり:configured(this.env),
        ゲーム用Cookie候補あり:Boolean(gameCookie(all.get("cookieJar"),Date.now())),
        障害停止中:s.halt,最終確認:jst(s.checkedAt),最終取得:jst(s.last?.at),原因:s.issue,
        通知待ち:s.pending.length,通知エラー:s.delivery,再送保留:Boolean(s.deliveryHold),模擬テスト:all.get(TEST)||null}};
  }
  async testAlerts() {
    const store=this.ctx.storage;
    if(!configured(this.env)) return {版:"v6.1",結果:"PUSHOVER_CONFIG"};
    const start=Date.now();
    const prev=await this.ctx.blockConcurrencyWhile(async()=>{
      const p=await store.get(TEST);
      if(p && start-p.at<300000) return p;
      await store.put(TEST,{at:start,結果:"実行中または中断"});
      return null;
    });
    if(prev) return {版:"v6.1",再送なし:true,前回:prev};
    const tmp=initial();
    apply(tmp,null,"GAME_AJAX_HTTP_403",start);
    // 模擬データだけで復旧判定を試す。実際の監視状態は変更しない。
    const mock={full_recovery_date:"13:20",raid_monster_flg:0,gold_collect:0,build_data:[]};
    const checked=await validateJollyAjax(Response.json(mock));
    apply(tmp,checked.data,null,start+1);
    const a={at:start,旧形式の構築:oldRequestCheck(),詳細:[],異常通知:"未実行",復旧通知:"未実行"};
    for (const [i,k] of ["異常通知","復旧通知"].entries()){
      const detail={}; a.詳細.push(detail);
      const err=await push(this.env,"【模擬テスト "+(i+1)+"/2】"+tmp.pending[i].message+"（実際の監視状態は変更なし）",detail);
      a[k]=err||"受付成功";
      if(err) break;
    }
    await store.put(TEST,a);
    return {版:"v6.1",日時:jst(start),異常通知:a.異常通知,復旧通知:a.復旧通知,旧形式の構築:a.旧形式の構築,詳細:a.詳細,ゲーム通信:0};
  }
  async tick() {
    if(!enabled(this.env)||this.busy)return;
    this.busy=true;
    try {
      const store=this.ctx.storage;
      const s=(await store.get(KEY))||initial();
      const now=Date.now();
      // 障害解消後に管理者が新しい復旧識別子を設定した場合だけ停止を解除。
      // 同じ識別子のままでは再試行しない。保存Cookieが無効なら通信なし。
      const recoveryId=String(this.env.JOLLY_RECOVERY_ID||"").trim();
      if(recoveryId && s.recoveryId!==recoveryId) {
        s.recoveryId=recoveryId; s.deliveryHold=false; s.next=0;
        if(s.halt && s.pending.length<80) {s.halt=false;s.retry=0;}
        await store.put(KEY,s);
      }
      if(!s.halt && now>=s.retry) {
        let data=null,issue=null;
        const cookie=gameCookie(await store.get("cookieJar"),now);
        if(!cookie) issue="NO_USABLE_GAME_COOKIE";
        else if(!configured(this.env)) issue="PUSHOVER_CONFIG";
        else {
          try {
            const res=await fetch("https://"+HOST+"/ajax.php?M=main&A=default",{
              headers:{cookie},redirect:"manual",signal:AbortSignal.timeout(10000)});
            data=(await validateJollyAjax(res)).data;
          } catch(e) {
            issue=/^GAME_AJAX_[A-Z0-9_]+$/.test(e?.message||"")?e.message:"GAME_AJAX_REQUEST_FAILED";
          }
        }
        apply(s,data,issue,now);
        if(s.pending.length>=80 && !s.halt)apply(s,null,"QUEUE_LIMIT",now);
        await store.put(KEY,s);
      }
      if(!s.pending.length||now<s.next||s.deliveryHold)return;
      const batch=s.pending.slice(0,5);
      const err=await push(this.env,batch.map(x=>jst(x.at)+" "+x.message).join("\n"));
      s.delivery=err;
      if(err) {
        s.failures++;
        s.deliveryHold=!/^PUSHOVER_HTTP_5[0-9]{2}$/.test(err);
        s.next=now+Math.min(3600000,60000*2**Math.min(s.failures,6));
        console.error("JOLLY_V6",err);
      } else {
        s.pending.splice(0,batch.length);s.failures=0;s.next=0;
      }
      await store.put(KEY,s);
    } finally {this.busy=false;}
  }
}
export default {
  async scheduled(controller,env) { if(enabled(env)) await env.JOLLY_STATE.get(env.JOLLY_STATE.idFromName("main")).tick(); },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/health") return Response.json({ok:true,mode:"monitor-v6.1",enabled:enabled(env)},{headers});
    if (u.protocol !== "https:") return page("HTTPS required",400);
    const diagnosticPage = ["/", "/diagnostic", "/diagnostic/"].includes(u.pathname);
    // Display forms for GET even when a link adds query parameters.
    if (request.method === "GET" && diagnosticPage) {
      return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>JOLLY 監視診断 v6.1</title><h2>JOLLY 監視診断 v6.1</h2>
<style>body{font:17px system-ui;max-width:32rem;margin:2rem auto;padding:0 1rem}input,button{box-sizing:border-box;font:inherit;padding:.7rem;width:100%}button{background:#134764;color:white;border:0;border-radius:10px}button[value=test]{background:#71430c}</style>
<p>監視設定　${enabled(env)?"有効（稼働状況は保存記録を確認）":"停止"}</p>
<p>保存記録の確認と通知テストではゲームへ通信しません。</p>
<form method="post" action="/diagnostic" autocomplete="off">
<label>診断専用キー（ゲームの暗証番号は入力しないでください）<br>
<input type="password" name="key" required minlength="24" maxlength="128" autocomplete="off"></label>
<p><button name="action" value="read">保存記録を確認</button></p><p>下の操作で障害と復旧の模擬通知をPushoverへ最大2通送信します。5分以内の再送はありません。</p><p><button name="action" value="test">模擬通知を2通送る</button></p></form></html>`,{headers:{...headers,"content-type":"text/html; charset=utf-8"}});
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
      const form = await request.formData(); const key=form.get("key");
      if (typeof key !== "string" || key.length > 128) return page("D04 キー入力欄の形式を確認してください。",403);
      const hash = s => crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));
      const [a,b] = await Promise.all([hash(key),hash(secret)]);
      if (!crypto.subtle.timingSafeEqual(a,b)) return page("診断専用キーを確認してください。",403);
      const stub = env.JOLLY_STATE.get(env.JOLLY_STATE.idFromName("main"));
      return page(JSON.stringify(await stub.diagnose(form.get("action")==="test"?"test":"read"),null,2));
    } catch { return page("診断を完了できませんでした。JOLLY_STATE の設定と実行ログを確認してください。",500); }
  }
};
