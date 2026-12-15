import { DurableObject } from "cloudflare:workers";

const GAME_AJAX = "https://yamada.kaizoku-jolly.com/ajax.php?M=main&A=default";
const GAME_MAIN = "https://yamada.kaizoku-jolly.com/?M=Main";

export class JollyState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async get(key) {
    return await this.ctx.storage.get(key);
  }

  async put(key, value) {
    await this.ctx.storage.put(key, value);
  }
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledMonitor(env));
  },

  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);

      if (url.pathname === "/health") {
        return json({ ok: true, service: "jolly-monitor" });
      }

      return json({ ok: false, error: "Not Found" }, 404);
    } catch (e) {
      return json({
        ok: false,
        error: e && e.message ? e.message : String(e)
      }, 500);
    }
  }
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8" }
  });
}

async function stateStub(env) {
  const id = env.JOLLY_STATE.idFromName("main");
  return env.JOLLY_STATE.get(id);
}

async function stateGet(env, key) {
  const stub = await stateStub(env);
  return await stub.get(key);
}

async function statePut(env, key, value) {
  const stub = await stateStub(env);
  await stub.put(key, value);
}

async function runScheduledMonitor(env) {
  const startedAt = new Date().toISOString();

  try {
    await statePut(env, "cronHeartbeat", {
      startedAt,
      finishedAt: null,
      ok: null,
      error: null
    });

    const result = await runMonitor(env, false);

    await statePut(env, "cronHeartbeat", {
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: true,
      error: null,
      current: result.current,
      pendingNotificationCount: result.pendingNotificationCount || 0,
      notificationError: result.notificationError || null,
      raidEventPageOk: result.raidEventPageOk
    });

    return result;
  } catch (e) {
    const message = e && e.message ? e.message : String(e);

    try {
      await statePut(env, "cronHeartbeat", {
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: false,
        error: message
      });
    } catch (_) {}

    console.error("CRON ERROR:", message);
    throw e;
  }
}

async function runMonitor(env, manual) {
  if (!env.JOLLY_ID || !env.JOLLY_PASSWORD) {
    throw new Error("Cloudflare Secrets の JOLLY_ID / JOLLY_PASSWORD が未設定です");
  }

  let jar = (await stateGet(env, "cookieJar")) || {};
  let ajax = await fetchAjax(jar);

  if (!ajax.ok) {
    jar = {};
    await login(env, jar);
    ajax = await fetchAjax(jar);

    if (!ajax.ok) {
      throw new Error("ログイン後もJOLLY ROGERのAjax JSONを取得できませんでした");
    }
  }

  const data = ajax.data;
  const activeBuildIds = getActiveBuildIds(data.build_data);
  const previous = (await stateGet(env, "state")) || null;

  // レイドイベントページだけ一時取得失敗しても、紅玉・集金・建築・
  // レイドモンスター監視を止めない。失敗時は直前のイベント状態を保持する。
  let raidEvent = { ok: false, active: null, raw: null, error: null };
  try {
    const fetchedRaidEvent = await fetchRaidEventState(jar);
    raidEvent = {
      ok: true,
      active: fetchedRaidEvent.active,
      raw: fetchedRaidEvent.raw,
      error: null
    };
  } catch (e) {
    raidEvent.error = e && e.message ? e.message : String(e);
    console.error("RAID EVENT PAGE ERROR:", raidEvent.error);
  }

  const raidEventActive = raidEvent.ok
    ? raidEvent.active
    : previous && typeof previous.raidEventActive === "boolean"
      ? previous.raidEventActive
      : false;

  const current = {
    rubyFull: String(data.full_recovery_date || "").trim() === "",
    collectable: Number(data.gold_collect || 0) >= 1,
    activeBuildIds,
    constructionComplete: false,
    raidEventActive,
    raidMonsterPresent: Number(data.raid_monster_flg || 0) === 1,
    checkedAt: new Date().toISOString()
  };

  const newNotifications = [];

  if (previous) {
    if (previous.rubyFull === false && current.rubyFull === true) {
      newNotifications.push(
        makeNotification("ruby-full", "🔴 紅玉が満タンになりました")
      );
    }

    if (previous.collectable === false && current.collectable === true) {
      newNotifications.push(
        makeNotification("collectable", "💰 集金可能な建物があります")
      );
    }

    if (Array.isArray(previous.activeBuildIds)) {
      const finishedBuildIds = previous.activeBuildIds.filter(
        (id) => !current.activeBuildIds.includes(id)
      );

      if (finishedBuildIds.length > 0) {
        newNotifications.push(
          makeNotification(
            "build-finished-" + finishedBuildIds.join("-"),
            "🏗️ 建築が完了しました（" + finishedBuildIds.length + "件）"
          )
        );
      }
    }

    if (
      raidEvent.ok &&
      previous.raidEventActive === false &&
      current.raidEventActive === true
    ) {
      newNotifications.push(
        makeNotification("raid-event-start", "🏴‍☠️ レイドイベントが開始しました")
      );
    }

    if (
      previous.raidMonsterPresent === false &&
      current.raidMonsterPresent === true
    ) {
      newNotifications.push(
        makeNotification("raid-monster", "⚔️ レイドモンスターが出現しました")
      );
    }
  } else {
    if (raidEvent.ok && current.raidEventActive === true) {
      newNotifications.push(
        makeNotification("raid-event-initial", "🏴‍☠️ レイドイベントが開始しています")
      );
    }

    if (current.raidMonsterPresent === true) {
      newNotifications.push(
        makeNotification("raid-monster-initial", "⚔️ レイドモンスターが出現しています")
      );
    }
  }

  if (
    previous &&
    raidEvent.ok &&
    typeof previous.raidEventActive !== "boolean" &&
    current.raidEventActive === true
  ) {
    newNotifications.push(
      makeNotification("raid-event-migration", "🏴‍☠️ レイドイベントが開始しています")
    );
  }

  if (
    previous &&
    typeof previous.raidMonsterPresent !== "boolean" &&
    current.raidMonsterPresent === true
  ) {
    newNotifications.push(
      makeNotification("raid-monster-migration", "⚔️ レイドモンスターが出現しています")
    );
  }

  // 状態と通知予定を先にDurable Objectへ保存する。
  // Pushoverが一時失敗してもpendingNotificationsに残り、次回Cronで再送する。
  const pendingBefore = (await stateGet(env, "pendingNotifications")) || [];
  const pendingMerged = mergePendingNotifications(
    pendingBefore,
    newNotifications
  );

  await statePut(env, "state", current);
  await statePut(env, "cookieJar", jar);
  await statePut(env, "pendingNotifications", pendingMerged);

  const delivery = await flushPendingNotifications(env);

  return {
    ok: true,
    manual,
    current,
    previous,
    notifications: newNotifications.map((n) => n.message),
    pendingNotificationCount: delivery.pendingCount,
    notificationError: delivery.error,
    raidEventPageOk: raidEvent.ok,
    raidEventPageError: raidEvent.error,
    ajaxSummary: {
      full_recovery_date: data.full_recovery_date,
      gold_collect: data.gold_collect,
      next_collect_time: data.next_collect_time,
      raid_event_start_flg: raidEvent.raw,
      raid_monster_flg: data.raid_monster_flg,
      build_count: Array.isArray(data.build_data)
        ? data.build_data.length
        : null,
      active_build_count: activeBuildIds.length,
      active_build_ids: activeBuildIds
    }
  };
}

function makeNotification(type, message) {
  return {
    id: type + "|" + new Date().toISOString(),
    message,
    createdAt: new Date().toISOString()
  };
}

function mergePendingNotifications(existing, added) {
  const all = Array.isArray(existing) ? existing.slice() : [];
  const ids = new Set(all.map((n) => n && n.id).filter(Boolean));

  for (const item of added) {
    if (!item || !item.id || ids.has(item.id)) continue;
    all.push(item);
    ids.add(item.id);
  }

  return all;
}

async function flushPendingNotifications(env) {
  let pending = (await stateGet(env, "pendingNotifications")) || [];
  if (!Array.isArray(pending)) pending = [];

  while (pending.length > 0) {
    const item = pending[0];

    try {
      await sendNotification(env, item.message);
      pending.shift();
      await statePut(env, "pendingNotifications", pending);
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      console.error("NOTIFICATION DELIVERY ERROR:", message);
      return { pendingCount: pending.length, error: message };
    }
  }

  return { pendingCount: 0, error: null };
}

function getActiveBuildIds(buildData) {
  if (!Array.isArray(buildData)) return [];

  return buildData
    .filter((b) => Number(b && b.last_time) > 0)
    .map((b) => String(b && b.id ? b.id : ""))
    .filter((id) => id !== "");
}

async function fetchRaidEventState(jar) {
  const res = await requestWithJar(
    GAME_MAIN + "&_=" + Date.now(),
    { method: "GET" },
    jar,
    12
  );

  const html = await res.text();

  const match = html.match(
    /data-raid_event_start_flg=["']?([01])["']?/i
  );

  if (!match) {
    throw new Error(
      "メイン画面から data-raid_event_start_flg を取得できませんでした"
    );
  }

  return {
    active: match[1] === "1",
    raw: match[1]
  };
}

async function fetchAjax(jar) {
  const url = GAME_AJAX + "&_=" + Date.now();
  const res = await requestWithJar(url, { method: "GET" }, jar, 12);
  const text = await res.text();

  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (_) {
    return {
      ok: false,
      finalUrl: res.url,
      preview: text.slice(0, 120)
    };
  }
}

async function login(env, jar) {
  const loginPage = await requestWithJar(
    GAME_AJAX,
    { method: "GET" },
    jar,
    15
  );

  const html = await loginPage.text();

  // inputタグを先に特定し、そのタグ内からvalueを探す。
  // name属性とvalue属性の順序が変わってもskeyを取得できる。
  const skeyInput = (html.match(/<input\b[^>]*>/gi) || [])
    .find((tag) => /\bname\s*=\s*["']skey["']/i.test(tag));

  const valueMatch = skeyInput?.match(
    /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
  );

  const skey = valueMatch?.[1] ?? valueMatch?.[2] ?? valueMatch?.[3];

  if (!skey) {
    const pageUrl = new URL(loginPage.url);

    console.error("LOGIN PAGE DIAGNOSTIC", {
      status: loginPage.status,
      finalUrl: pageUrl.origin + pageUrl.pathname,
      contentType: loginPage.headers.get("content-type"),
      htmlLength: html.length,
      hasSkeyField: /name\s*=\s*["']skey["']/i.test(html),
      looksLikeBlockPage: /captcha|アクセスが集中|しばらく待って/i.test(html)
    });

    throw new Error("ログイン画面からskeyを取得できませんでした");
  }

  const formMatch = html.match(
    /<form[^>]+action=["']([^"']+)["'][^>]*>/i
  );

  const formUrl = new URL(
    formMatch
      ? formMatch[1]
      : "/smrt/index.php?module=auth&action=auth001&func=auth",
    loginPage.url
  ).toString();

  const body = new URLSearchParams({
    skey,
    id: env.JOLLY_ID,
    password: env.JOLLY_PASSWORD,
    keeplogininfo: "1"
  }).toString();

  const final = await requestWithJar(
    formUrl,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded"
      },
      body
    },
    jar,
    20
  );

  await final.arrayBuffer();
}

async function requestWithJar(url, options, jar, maxRedirects) {
  let currentUrl = url;
  let method = options.method || "GET";
  let body = options.body;
  const baseHeaders = new Headers(options.headers || {});

  for (let i = 0; i <= maxRedirects; i++) {
    const headers = new Headers(baseHeaders);
    const cookie = cookieHeaderFor(jar, currentUrl);

    if (cookie) headers.set("cookie", cookie);

    if (!headers.has("user-agent")) {
      headers.set(
        "user-agent",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) " +
          "AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"
      );
    }

    const res = await fetch(currentUrl, {
      method,
      headers,
      body,
      redirect: "manual"
    });

    storeSetCookies(jar, currentUrl, res);

    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return res;
    }

    const location = res.headers.get("location");
    if (!location) return res;

    const nextUrl = new URL(location, currentUrl).toString();

    // 別ホストへは、そのホストに適合するCookieだけを次ループで再生成する。
    if (
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) && method === "POST")
    ) {
      method = "GET";
      body = undefined;
      baseHeaders.delete("content-type");
    }

    currentUrl = nextUrl;
  }

  throw new Error("リダイレクト上限を超えました");
}

function storeSetCookies(jar, requestUrl, response) {
  let lines = [];

  if (typeof response.headers.getSetCookie === "function") {
    lines = response.headers.getSetCookie();
  } else {
    const one = response.headers.get("set-cookie");
    if (one) lines = [one];
  }

  const request = new URL(requestUrl);

  for (const line of lines) {
    const parts = line.split(";").map((x) => x.trim());
    const first = parts.shift();
    const eq = first ? first.indexOf("=") : -1;

    if (eq <= 0) continue;

    const name = first.slice(0, eq);
    const value = first.slice(eq + 1);

    let domain = request.hostname.toLowerCase();
    let path = "/";
    let expires = null;
    let secure = false;

    for (const attr of parts) {
      const ae = attr.indexOf("=");
      const key = (ae >= 0 ? attr.slice(0, ae) : attr)
        .trim()
        .toLowerCase();
      const val = ae >= 0 ? attr.slice(ae + 1).trim() : "";

      if (key === "domain" && val) {
        domain = val.replace(/^\./, "").toLowerCase();
      } else if (key === "path" && val) {
        path = val;
      } else if (key === "expires" && val) {
        const t = Date.parse(val);
        if (!Number.isNaN(t)) expires = t;
      } else if (key === "max-age" && val) {
        const seconds = Number(val);
        if (!Number.isNaN(seconds)) {
          expires = Date.now() + seconds * 1000;
        }
      } else if (key === "secure") {
        secure = true;
      }
    }

    const k = domain + "|" + path + "|" + name;

    if (expires !== null && expires <= Date.now()) {
      delete jar[k];
    } else {
      jar[k] = { name, value, domain, path, expires, secure };
    }
  }
}

function cookieHeaderFor(jar, url) {
  const u = new URL(url);
  const now = Date.now();
  const values = [];

  for (const [key, c] of Object.entries(jar)) {
    if (!c || !c.name) continue;

    if (c.expires !== null && c.expires !== undefined && c.expires <= now) {
      delete jar[key];
      continue;
    }

    const host = u.hostname.toLowerCase();
    const domain = String(c.domain || "").toLowerCase();

    const domainOk = host === domain || host.endsWith("." + domain);
    const pathOk = u.pathname.startsWith(c.path || "/");
    const secureOk = !c.secure || u.protocol === "https:";

    if (domainOk && pathOk && secureOk) {
      values.push(c.name + "=" + c.value);
    }
  }

  return values.join("; ");
}

function extractTagById(html, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const re = new RegExp(
    "<([a-zA-Z0-9]+)([^>]*\\bid=[\"']" +
      escaped +
      "[\"'][^>]*)>([\\s\\S]*?)<\\/\\1>",
    "i"
  );

  const m = html.match(re);
  if (!m) return null;

  return {
    openTag: "<" + m[1] + m[2] + ">",
    innerHTML: m[3]
  };
}

function getAttr(tag, name) {
  const re = new RegExp("\\b" + name + "=[\"']([^\"']*)[\"']", "i");
  const m = tag.match(re);
  return m ? m[1] : "";
}

function stripTags(value) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

async function sendNotification(env, message) {
  const token = String(env.PUSHOVER_APP_TOKEN || "").trim();
  const user = String(env.PUSHOVER_USER_KEY || "").trim();

  if (!token || !user) {
    console.log("NOTIFY SKIPPED: Pushover secrets are not configured");
    return {
      sent: false,
      reason: "PUSHOVER_NOT_CONFIGURED",
      hasToken: !!token,
      hasUser: !!user
    };
  }

  const body = new URLSearchParams({
    token,
    user,
    title: "JOLLY ROGER",
    message,
    priority: "0"
  });

  const res = await fetch("https://api.pushover.net/1/messages.json", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });

  const text = await res.text();

  if (!res.ok) {
    throw new Error(
      "Pushover送信失敗 HTTP " +
        res.status +
        " " +
        text.slice(0, 200)
    );
  }

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (_) {}

  if (parsed && parsed.status !== 1) {
    throw new Error("Pushover送信失敗 " + text.slice(0, 200));
  }

  return {
    sent: true,
    status: res.status,
    request: parsed && parsed.request ? parsed.request : null
  };
}
function summarizeAuthPage(res, html, fallbackUrl) {
  const url = new URL(res.url || fallbackUrl);

  const title = (
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ""
  )
    .replace(/<[^>]*>/g, "")
    .replace(/[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .trim()
    .slice(0, 100);

  const fields = (html.match(/<input\b[^>]*>/gi) || [])
    .map(tag =>
      tag.match(/\bname\s*=\s*["']([^"']+)["']/i)?.[1]
    )
    .filter(name => name && /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(name))
    .slice(0, 30);

  return {
    status: res.status,
    finalUrl: url.origin + url.pathname.split(";")[0],
    contentType: res.headers.get("content-type"),
    title,
    htmlLength: html.length,
    hasForm: /<form\b/i.test(html),
    fields,
    hasSkey: /\bname\s*=\s*["']skey["']/i.test(html)
  };
}

async function compareAuthPages(env, ajaxRes, ajaxHtml) {
  const today = new Date().toISOString().slice(0, 10);
  const key = "authDiagnosticDateV1";

  // 追加調査はUTCで1日1回に制限する
  if (await stateGet(env, key) === today) return;
  await statePut(env, key, today);

  console.log(
    "AUTH DIAGNOSTIC AJAX",
    summarizeAuthPage(ajaxRes, ajaxHtml, GAME_AJAX)
  );

  const mainRes = await requestWithJar(
    GAME_MAIN,
    { method: "GET" },
    {},
    8
  );

  const mainHtml = await mainRes.text();

  console.log(
    "AUTH DIAGNOSTIC MAIN",
    summarizeAuthPage(mainRes, mainHtml, GAME_MAIN)
  );
}
