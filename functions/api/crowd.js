// ⚠️ 這個檔案是 `node relay/build.mjs` 自動產生的，不要直接改。
// 要改請改 App 倉庫 relay/src/pages_crowd.js 與 relay/lib/，再重新產生。

// 跑車人生 人潮情報（Cloudflare Pages Functions，VIP 才看得到；2026-12-11，同日重審修正）
// 網址：https://app.realway.com.tw/api/crowd   標頭 X-Taxi-User: <RevenueCat 匿名使用者編號>
// 頁面內容放在 KV（綁定 ROADS_KV）。資料結構與更新方式見 relay/lib/crowd.js 開頭與
// docs/完成報告_人潮情報伺服器驗VIP_2026-12-11.md（更新流程之後再選定）。
// 回應（KV 頁面只在驗證通過後才讀、才回）：
// 地區（2026-12-12）：?r=<代號>（north／taozhu／yilan／taichung／kaohsiung／tainan）。沒帶或 north＝原本的讀法（舊版 App 不受影響），
//   其他地區讀 KV crowd:region:<代號>。代號不在清單 → 400 {err:'region'}（不問 RevenueCat、不讀 KV）。
//   200 與驗過 VIP 後的 404 都帶 X-Crowd-Regions：已開放的地區（KV crowd:regions，沒有就是 north），App 依它出地區按鈕。
//   12/19：也都帶 X-Crowd-Map（KV crowd:map 整理過、URL 編碼的 JSON；沒有就是 {}）：城市對應哪一區、新地區名稱。
//   新地區代號（3～16 個小寫字母、不在固定六個）要先讀一次 crowd:map，裡面有才放行，沒有一樣 400（不問 RevenueCat）。
//   200 text/html   有效 VIP，內容是本期頁面（private, no-store；X-Crowd-Version＝哪一版、X-Crowd-Check＝cache/live）
//   401 {err:'uid'}      沒帶或格式不對的編號（不問 RevenueCat）
//   403 {err:'vip'}      RevenueCat 說這個編號沒有有效權益
//   400 {err:'region'}   r 不是認得的地區代號
//   404 {err:'nopage'}   有效 VIP，但 KV 裡還沒有這一區的頁面
//   429 {err:'rate'}     同一來源太頻繁（10 秒 50 次）或亂猜編號（10 分鐘 10 次「沒有權益」）
//   503 {err:'check'|'config'|'kv'|'server', retry}  暫時查不到訂閱狀態、設定不對、KV 沒綁或出錯：不給內容，稍後重試
// 預覽入口（預設關閉，見 crowdPreviewOn）：/api/crowd?p=<權杖> 不驗 VIP，先看草稿 crowd:page:draft，沒有就看本期。
//   也可以加 &r=<代號>：先看 crowd:region:<代號>:draft，沒有就看 crowd:region:<代號>。
// 需要的設定（只給名稱，值由營運者在後台填）：KV 綁定 ROADS_KV、Secret RC_SECRET_KEY、變數 RC_PROJECT_ID；
//   選填 RC_ENTITLEMENT_ID（entl 開頭）、CROWD_PREVIEW_TOKEN＋CROWD_PREVIEW_UNTIL。
// 限速：Service binding RATE_LIMITER（跟 /api/geo 同一個，路徑名稱 crowd）；沒綁定就不限速。

// ===== 人潮情報驗 VIP（relay/lib/crowd.js，2026-12-11；同日重審修正）=====
// 為什麼要做：人潮情報原本是 app.realway.com.tw 上一個固定的公開網址，網頁程式碼公開，任何人都能直接開。
// 現在頁面放在 Cloudflare KV，只有「RevenueCat 說有有效權益」的請求拿得到。
//
// 流程（/api/crowd，見 relay/src/pages_crowd.js）：
//   App 在標頭 X-Taxi-User 帶 RevenueCat 的匿名使用者編號（$RCAnonymousID:32 個十六進位字）
//   → 這裡用 RevenueCat REST v2「列出客戶目前有效的權益」查（秘密金鑰只在這裡，App 端沒有）
//   → 有效：回 KV 裡的頁面；沒有：403；RevenueCat 暫時查不到：503＋可重試（寧可不給內容，也不放行）
//   扣款失敗的寬限期：RevenueCat 在寬限期內仍把權益列為有效（到期時間延後），所以照樣看得到；寬限期結束沒補繳 → 不再列出 → 403。
//
// 快取（兩層：同一個執行個體的記憶體＋Cloudflare Cache API；都只是加速，拿不到就直接問 RevenueCat）：
//   有效 10 分鐘（但不超過權益到期時間）、沒有權益 30 秒、RevenueCat 出事後 15 秒內不再重打。
//   → 退訂／退款後最慢約 10 分鐘失效；到期那一刻準時失效。
// 防亂猜編號：同一來源 10 分鐘內查到 10 次「沒有權益」後，先不再替它問 RevenueCat（回 429），免得把 RevenueCat 的
//   每分鐘額度（480 次）用光、害真的 VIP 也查不到。這是盡力而為（各機房、各執行個體各自算）。
// 不記錄、不回傳任何使用者編號或金鑰；快取鍵只用雜湊。
// 以後要加第二級（裝置驗證／短效通行證）：把 checkVip() 換掉或在它前面加一關即可，其餘不用動。
//
// KV 資料結構（命名空間 ROADS_KV）：
//   crowd:page            本期頁面（整份 HTML）。最簡單的用法：每次更新整份覆蓋這一個鍵。
//   crowd:current         （選用）指標：值是某個版本鍵的名字，例如 crowd:page:20261213-1。有設且那個鍵存在 → 用它；
//                         否則退回 crowd:page。用途：新版本先放成新鍵、確認後改指標；出錯改回上一版的名字就還原。
//   crowd:page:<版本名>   （選用）各版本頁面。版本名只能用英數、底線、減號，最多 40 字。
//   crowd:page:draft      （選用）草稿，只有預覽入口看得到；指標不可以指向它。
//   ——以上都是北北基（north）。多地區（2026-12-12 定案「做法甲」）：
//   crowd:region:<代號>   其他地區的頁面（整份 HTML）。代號固定六個，見 CROWD_REGIONS。north 不用這個鍵，照上面的讀法。
//   crowd:region:<代號>:draft （選用）那一區的草稿，只有預覽入口看得到。
//   crowd:regions         已開放的地區，逗號分隔（例如 north,yilan）。App 依這個決定要不要出地區按鈕。
//                         沒有這個鍵就當作只有 north；不認得的代號會被略過。
//   crowd:map             （選用，12/19）城市對應哪一區、新地區的名稱，JSON：
//                         {"cities":{"mlc":"taozhu","hun":"east","ttt":"east"},"names":{"east":{"zh":"花東","en":"Hualien-Taitung","hans":"花东"}}}
//                         只寫要改的城市（"" = 那個城市沒有人潮情報）；新地區代號 3～16 個小寫英文字母，要有 names 才算數。
//                         驗過的請求都帶 X-Crowd-Map（整理過的 JSON、URL 編碼；沒有這個鍵就是 {}），App 依它決定城市開哪一區，
//                         所以重新分組或加新地區不用改 App。新地區的頁面一樣放 crowd:region:<代號>，也要寫進 crowd:regions。

const CROWD_PAGE_KEY = 'crowd:page';
const CROWD_CURRENT_KEY = 'crowd:current';
const CROWD_DRAFT_KEY = 'crowd:page:draft';
const CROWD_VERSION_RE = /^crowd:page:[A-Za-z0-9_-]{1,40}$/;
const CROWD_UID_RE = /^\$RCAnonymousID:[0-9A-Fa-f]{32}$/;
const CROWD_ENTL_RE = /^entl[0-9A-Za-z]{1,60}$/;     // RevenueCat 權益的內部編號（不是 vip 那個名字）
const CROWD_OK_TTL_S = 600;
const CROWD_NONE_TTL_S = 30;
const CROWD_DOWN_TTL_S = 15;
const CROWD_RETRY_S = 30;                      // 查不到時告訴 App 幾秒後再試
const CROWD_RC_TIMEOUT_MS = 4000;
const CROWD_MISS_MAX = 10;                     // 同一來源「沒有權益」幾次後暫停
const CROWD_MISS_WINDOW_S = 600;               // 在幾秒內
const CROWD_PREVIEW_MAX_MS = 72 * 3600 * 1000; // 預覽入口：到期時間必須在 72 小時內
const RC_API = 'https://api.revenuecat.com/v2';

// ---------- 地區 ----------
// north＝北北基、taozhu＝桃竹、yilan＝宜蘭、taichung＝中彰、kaohsiung＝高雄（帶屏東）、tainan＝台南（帶嘉義）
const CROWD_REGIONS = ['north', 'taozhu', 'yilan', 'taichung', 'kaohsiung', 'tainan'];
const CROWD_DEFAULT_REGION = 'north';
const CROWD_REGIONS_KEY = 'crowd:regions';
const CROWD_MAP_KEY = 'crowd:map';
const CROWD_CODE_RE = /^[a-z]{3,16}$/;
// App 的「我主要跑」城市代號（www/index.html TRAFFIC_CITIES）；對應表只認這些
const CROWD_CITY_KEYS = ['tpe', 'ntpc', 'tyc', 'kel', 'ila', 'hsz', 'mlc', 'txg', 'chw', 'nto', 'yun', 'cyi', 'tnn', 'khh', 'pif', 'hun', 'ttt'];
// KV 的對應表 → 整理過的物件（不合格的項目略過；什麼都沒有 → null）。App 端 crowdMapClean 用同樣的規則。
function crowdMapClean(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = { cities: {}, names: {} };
  let any = false;
  const nm = o.names && typeof o.names === 'object' ? o.names : {};
  for (const r of Object.keys(nm)) {
    const v = nm[r];
    if (!CROWD_CODE_RE.test(r) || CROWD_REGIONS.indexOf(r) >= 0 || !v || typeof v !== 'object') continue;
    const one = t => { t = typeof t === 'string' ? t.trim() : ''; return t.length && t.length <= 20 ? t : ''; };
    const n = { zh: one(v.zh), en: one(v.en), hans: one(v.hans) };
    if (!n.zh) continue;
    out.names[r] = n; any = true;
  }
  const ct = o.cities && typeof o.cities === 'object' ? o.cities : {};
  for (const k of Object.keys(ct)) {
    const r = ct[k];
    if (CROWD_CITY_KEYS.indexOf(k) < 0 || typeof r !== 'string') continue;
    if (r !== '' && CROWD_REGIONS.indexOf(r) < 0 && !out.names[r]) continue;
    out.cities[k] = r; any = true;
  }
  return any ? out : null;
}
async function crowdReadMap(kv) {
  const raw = await kv.get(CROWD_MAP_KEY);
  if (raw == null) return null;
  try { return crowdMapClean(JSON.parse(String(raw))); } catch (e) { return null; }
}
const crowdMapHeader = map => encodeURIComponent(JSON.stringify(map || {}));
const crowdRegionKey = r => 'crowd:region:' + r;
// ?r= 的值：沒帶或空字串＝north；不在清單（含大小寫不同）＝null（呼叫端回 400）
function crowdRegionParam(raw) {
  if (raw == null || raw === '') return CROWD_DEFAULT_REGION;
  return CROWD_REGIONS.indexOf(raw) >= 0 ? raw : null;
}
// 已開放的地區 → 標頭字串。只留認得的代號（固定六個＋對應表 names 裡的新地區）、去重、照固定順序；
// 鍵不存在、空的或全是怪字 → 'north'
async function crowdOpenRegions(kv, map) {
  const raw = await kv.get(CROWD_REGIONS_KEY);
  const want = String(raw == null ? '' : raw).split(',').map(x => x.trim());
  const codes = CROWD_REGIONS.concat(map ? Object.keys(map.names) : []);
  const list = codes.filter(r => want.indexOf(r) >= 0);
  return list.length ? list.join(',') : CROWD_DEFAULT_REGION;
}

async function crowdHash(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('paoche|crowd|' + text));
  return [...new Uint8Array(d)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

// 固定時間比對（長度不同直接不相等）
function crowdSafeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length || !a) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

// 設定檢查：回空字串＝沒問題，否則回原因（只給程式判斷，不回給使用者細節）
function crowdConfigProblem(env) {
  if (!env.RC_SECRET_KEY) return 'key';
  if (!env.RC_PROJECT_ID || !/^[A-Za-z0-9_-]{1,64}$/.test(String(env.RC_PROJECT_ID))) return 'project';
  // 常見填錯：填成 vip（名字）而不是 entl 開頭的內部編號 → 所有人都會被拒。寧可回 503 config 讓人發現，也不要默默全擋
  if (env.RC_ENTITLEMENT_ID && !CROWD_ENTL_RE.test(String(env.RC_ENTITLEMENT_ID))) return 'entitlement';
  return '';
}

// ---------- 快取 ----------
// 介面：get(key) → 值或 null；put(key, 值, ttl 秒)。測試可從 env.CROWD_CACHE 塞假的。
// 每筆都自帶到期時間 x，兩層都檢查，Cache API 有沒有作用都不影響正確性。
const mem = new Map();
function crowdMemClear() { mem.clear(); }     // 只給測試用
function memGet(k, now) { const e = mem.get(k); if (!e) return null; if (!(e.x > now)) { mem.delete(k); return null; } return e; }
function memPut(k, e) { if (mem.size >= 5000) mem.clear(); mem.set(k, e); }
function crowdCache(env, base) {
  if (env && env.CROWD_CACHE) return env.CROWD_CACHE;
  let c = null;
  try { c = (typeof caches !== 'undefined' && caches && caches.default) || null; } catch (e) { c = null; }
  const url = k => (base || 'https://app.realway.com.tw') + '/__crowd_cache/' + k;
  return {
    async get(k) {
      const now = Date.now(), m = memGet(k, now);
      if (m) return m.v;
      if (!c) return null;
      try {
        const r = await c.match(url(k));
        if (!r) return null;
        const e = await r.json();
        if (!e || !(e.x > now)) return null;
        memPut(k, e);
        return e.v;
      } catch (e) { return null; }
    },
    async put(k, v, ttl) {
      const e = { v, x: Date.now() + ttl * 1000 };
      memPut(k, e);
      if (!c) return;
      try { await c.put(url(k), new Response(JSON.stringify(e), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + Math.max(1, Math.ceil(ttl)) } })); } catch (er) {}
    }
  };
}

// 到期時間：RevenueCat v2 給毫秒；保險起見也接受秒、數字字串、ISO 日期。看不懂 → NaN
function expMs(v) {
  if (v == null) return null;
  let n = typeof v === 'number' ? v : (/^\d+(\.\d+)?$/.test(String(v).trim()) ? +v : Date.parse(String(v)));
  if (!isFinite(n)) return NaN;
  if (n > 0 && n < 1e11) n *= 1000;   // 秒 → 毫秒（1e11 毫秒是 1973 年，不會是真的到期時間）
  return n;
}

// ---------- 問 RevenueCat ----------
// 回 {state:'vip', until:到期毫秒或null} | {state:'none'} | {state:'error', why}
async function askRevenueCat(env, uid, now) {
  const f = env.RC_FETCH || fetch;   // RC_FETCH 只給測試用
  const url = RC_API + '/projects/' + encodeURIComponent(env.RC_PROJECT_ID) + '/customers/' + encodeURIComponent(uid) + '/active_entitlements';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CROWD_RC_TIMEOUT_MS);
  try {
    const r = await f(url, { headers: { Authorization: 'Bearer ' + env.RC_SECRET_KEY, Accept: 'application/json' }, signal: ctl.signal });
    if (r.status === 404) return { state: 'none' };                 // 沒有這個客戶＝沒買過
    if (r.status === 401 || r.status === 403) return { state: 'error', why: 'auth' };   // 我們的金鑰有問題（不是使用者的錯）
    if (r.status !== 200) return { state: 'error', why: 'http' };    // 429、5xx…
    const j = await r.json();
    if (!j || !Array.isArray(j.items)) return { state: 'error', why: 'shape' };
    const want = env.RC_ENTITLEMENT_ID ? String(env.RC_ENTITLEMENT_ID) : '';
    let ok = false, open = false, latest = 0;
    for (const it of j.items) {
      if (!it || typeof it !== 'object' || (want && it.entitlement_id !== want)) continue;
      const exp = expMs(it.expires_at);
      if (exp === null) { ok = true; open = true; continue; }        // 沒有到期時間（贈送終身）
      if (isNaN(exp)) { ok = true; open = true; continue; }          // 看不懂的格式：這支 API 只列有效的，照信；只快取 10 分鐘
      if (!(exp > now)) continue;                                     // 已過期的不算（保險）
      ok = true; latest = Math.max(latest, exp);
    }
    if (!ok) return { state: 'none' };
    return { state: 'vip', until: open ? null : latest };
  } catch (e) {
    return { state: 'error', why: 'net' };                           // 斷線、逾時、回應不是 JSON
  } finally { clearTimeout(timer); }
}

// 查這個編號現在有沒有有效的 VIP（含快取）。
// opt.src：來源代號（雜湊過的 IP，給防亂猜用）；opt.base：快取用的網址開頭。
// opt.askMax（推播登記才帶）：同一來源同時最多幾個還在等 RevenueCat，超過回 busy（擋「一次並排送很多個」）。
// 回 {state:'vip'|'none'|'busy'|'error', why?, cached?, until?}（until＝VIP 到期毫秒，null＝沒有到期時間；推播用來限制通知到幾點）
const crowdAsking = new Map();   // 來源 → 現在幾個在問
async function checkVip(env, uid, now, opt) {
  opt = opt || {};
  if (crowdConfigProblem(env)) return { state: 'error', why: 'config' };
  const cache = crowdCache(env, opt.base), h = await crowdHash(uid);
  const hit = await cache.get('ent:' + h);
  if (hit && hit.s === 'vip' && (hit.u == null || hit.u > now)) return { state: 'vip', cached: true, until: hit.u == null ? null : hit.u };
  if (hit && hit.s === 'none') return { state: 'none', cached: true };
  if (await cache.get('down')) return { state: 'error', why: 'down' };
  const missKey = opt.src ? 'miss:' + opt.src : '';
  const miss = missKey ? (await cache.get(missKey)) : null;
  if (miss && miss.n >= CROWD_MISS_MAX) return { state: 'busy' };
  let r;
  if (missKey && opt.askMax) {
    const q = crowdAsking.get(opt.src) || 0;
    if (q >= opt.askMax) return { state: 'busy' };
    crowdAsking.set(opt.src, q + 1);
    try { r = await askRevenueCat(env, uid, now); }
    finally { const n = (crowdAsking.get(opt.src) || 1) - 1; if (n > 0) crowdAsking.set(opt.src, n); else crowdAsking.delete(opt.src); }
  } else r = await askRevenueCat(env, uid, now);
  if (r.state === 'vip') {
    const ttl = r.until == null ? CROWD_OK_TTL_S : Math.min(CROWD_OK_TTL_S, Math.floor((r.until - now) / 1000));
    if (ttl >= 1) await cache.put('ent:' + h, { s: 'vip', u: r.until }, ttl);
    return { state: 'vip', cached: false, until: r.until };
  }
  if (r.state === 'none') {
    await cache.put('ent:' + h, { s: 'none' }, CROWD_NONE_TTL_S);
    if (missKey) {
      const cur = opt.askMax ? (await cache.get(missKey)) || miss : miss;   // 並排問的：重讀一次再加，才不會少算
      const n = (cur && cur.n || 0) + 1, t0 = cur && cur.t0 || now;
      const left = Math.max(1, Math.ceil((t0 + CROWD_MISS_WINDOW_S * 1000 - now) / 1000));
      await cache.put(missKey, { n, t0 }, left);
    }
    return { state: 'none', cached: false };
  }
  await cache.put('down', { s: 'down' }, CROWD_DOWN_TTL_S);   // 出事後 15 秒內不再重打（金鑰錯誤也一樣，免得狂打）
  return { state: 'error', why: r.why };
}

// 讀要給人看的頁面。draft=true（只有預覽入口）時先看草稿。region 沒給或 north＝北北基（舊的讀法）。回 {html, ver} 或 null
async function crowdReadPage(kv, draft, region) {
  if (region && region !== CROWD_DEFAULT_REGION) {
    if (!CROWD_CODE_RE.test(region)) return null;   // 呼叫端已確認是固定六個或對應表裡的新地區
    const key = crowdRegionKey(region);
    if (draft) {
      const d = await kv.get(key + ':draft');
      if (d) return { html: d, ver: region + ':draft' };
    }
    const v = await kv.get(key);
    return v ? { html: v, ver: region } : null;
  }
  if (draft) {
    const d = await kv.get(CROWD_DRAFT_KEY);
    if (d) return { html: d, ver: 'draft' };
  }
  const cur = await kv.get(CROWD_CURRENT_KEY);
  const name = cur == null ? '' : String(cur).trim();
  if (name && name !== CROWD_DRAFT_KEY && CROWD_VERSION_RE.test(name)) {
    const v = await kv.get(name);
    if (v) return { html: v, ver: name.slice(CROWD_PAGE_KEY.length + 1) };
  }
  const p = await kv.get(CROWD_PAGE_KEY);
  return p ? { html: p, ver: 'page' } : null;
}

// 預覽入口（預設不啟用）：要同時設 CROWD_PREVIEW_TOKEN（至少 24 字）和 CROWD_PREVIEW_UNTIL（毫秒時間）。
// 只有「現在 < 到期時間 ≤ 現在＋72 小時」時開著。注意：到期時間設在很遠的未來時，現在不開，但到了到期前 72 小時會開
// ——所以用完一定要刪掉這兩個設定，不能靠「設很遠就不算數」。
function crowdPreviewOn(env, now) {
  const tok = env && env.CROWD_PREVIEW_TOKEN, raw = env && env.CROWD_PREVIEW_UNTIL;
  if (!tok || String(tok).length < 24 || raw == null || raw === '') return false;
  const until = +raw;
  return isFinite(until) && until > now && until <= now + CROWD_PREVIEW_MAX_MS;
}

// ===== 程式內限速＋統計頁密碼鎖定（relay/lib/ratelimit.js，2026-11-25）=====
// 為什麼在程式裡做：realway.com.tw 的 DNS 在 GoDaddy，Cloudflare 帳號沒有 Zone，後台的速率限制規則設不了（決定不搬網域）。
// 注意：被擋的請求還是算 1 次 Pages Functions 請求（程式已經被叫醒了）；這裡省的是後面的 KV 讀寫、熱區待查清單、OSM 每日額度。
//
// 一、限速（/api/roads、/api/geo、/api/roads-stats）：
//   Pages Functions 不能直接用 Cloudflare 的「Rate Limiting」功能，所以透過 Service binding（變數名稱 RATE_LIMITER）
//   去問另一支小 Worker paoche-ratelimit（relay/src/ratelimit.js），它用 Rate Limiting 計數：同一來源 10 秒超過 50 次 → 擋。
//   每個網址各算各的；每個 Cloudflare 機房各自計算（官方說是近似值），擋「單一來源用程式狂打」夠用。
//   一律「放行優先」：沒綁定、小 Worker 壞了、0.3 秒沒回 → 照常服務，路況不會因為限速停掉。
//
// 二、統計頁密碼鎖定（只有 /api/roads-stats）：同一來源 10 分鐘內密碼錯 3 次 → 鎖 15 分鐘（鎖定期間連正確密碼也回 429）。
//   用 KV（ROADS_KV）記：只有「輸錯」才寫，鎖住後不再寫，所以一個來源每 15 分鐘最多寫 3 次。依來源分開算，別人亂試不會鎖到 owner。
//
// 「來源」＝CF-Connecting-IP；IPv6 用前 64 位元（同一台手機會換後半段）。IP 不存原文：
//   限速用一般雜湊；鎖定用「統計頁密碼＋IP」雜湊（沒有密碼就算不回 IP），KV 鍵 stats:lock:v1:<雜湊>，到期自動刪除。

const RL_WAIT_MS = 300;                 // 問小 Worker 最多等多久，超過就放行
const RL_RETRY_S = 10;                  // 被擋時告訴 App 幾秒後再試（跟限速的 10 秒一致）
const LOCK_FAILS = 3;                   // 錯幾次就鎖（11/25 定：3 次）
const LOCK_WINDOW_MS = 10 * 60000;      // 幾分鐘內的錯誤才算
const LOCK_MS = 15 * 60000;             // 鎖多久
const LOCK_KEY = tag => 'stats:lock:v1:' + tag;

// IPv6 展開成 8 段、取前 4 段（/64）；IPv4 原樣；IPv4 對應的 IPv6（::ffff:1.2.3.4）當 IPv4
function ipSource(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (!ip) return '';
  if (ip.indexOf(':') < 0) return ip;
  if (ip.indexOf('.') >= 0) return ip.slice(ip.lastIndexOf(':') + 1);
  const halves = ip.split('::');
  const left = halves[0] ? halves[0].split(':') : [], right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length > 1 ? Math.max(0, 8 - left.length - right.length) : 0;
  const all = left.concat(Array(fill).fill('0'), right).slice(0, 8);
  return all.slice(0, 4).map(x => (parseInt(x, 16) || 0).toString(16)).join(':') + '::/64';
}
async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}
// 來源代號（32 個十六進位字）：salt 不同，同一個 IP 的代號就不同
async function ipTag(req, salt) {
  const src = ipSource(req.headers.get('CF-Connecting-IP')) || 'noip';
  return sha('paoche|' + salt + '|' + src);
}

// ---------- 一、限速 ----------
// 回 true＝放行、false＝擋（只有小 Worker 明確回 {ok:false} 才擋）
async function rateOk(env, req, route) {
  const svc = env && env.RATE_LIMITER;
  if (!svc || typeof svc.fetch !== 'function') return true;
  let timer;
  try {
    const k = route + ':' + await ipTag(req, 'rl');
    const ask = svc.fetch('https://paoche-ratelimit/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ k }) })
      .then(r => r.ok ? r.json() : null, () => null);
    const late = new Promise(res => { timer = setTimeout(() => res(null), RL_WAIT_MS); });
    const j = await Promise.race([ask, late]);
    return !(j && j.ok === false);
  } catch (e) { return true; } finally { clearTimeout(timer); }
}
const RATE_BODY = { ok: false, err: 'rate', msg: '請求太頻繁，請 10 秒後再試' };

// ---------- 二、統計頁密碼鎖定 ----------
// 讀這個來源的紀錄：{ f:[輸錯的時間], u:鎖到幾點（0＝沒鎖）}
async function lockRead(kv, tag, now) {
  let r = null;
  try { r = await kv.get(LOCK_KEY(tag), 'json'); } catch (e) {}
  if (!r || typeof r !== 'object') r = {};
  const f = (Array.isArray(r.f) ? r.f : []).filter(t => typeof t === 'number' && now - t < LOCK_WINDOW_MS && t <= now);
  return { f, u: typeof r.u === 'number' && r.u > now ? r.u : 0, had: !!(r.f && r.f.length) || !!r.u };
}
// 記一次輸錯；回傳鎖到幾點（0＝還沒鎖）
async function lockFail(kv, tag, rec, now) {
  const f = rec.f.concat(now);
  const locked = f.length >= LOCK_FAILS;
  const val = locked ? { f: [], u: now + LOCK_MS } : { f, u: 0 };
  const ttl = Math.ceil((locked ? LOCK_MS : LOCK_WINDOW_MS) / 1000) + 60;   // KV 到期最少 60 秒；到期自動刪除
  try { await kv.put(LOCK_KEY(tag), JSON.stringify(val), { expirationTtl: ttl }); } catch (e) {}
  return val.u;
}
// 密碼對了：清掉之前輸錯的紀錄（有紀錄才動 KV）
async function lockClear(kv, tag, rec) {
  if (!rec.had) return;
  try { if (typeof kv.delete === 'function') await kv.delete(LOCK_KEY(tag)); } catch (e) {}
}
const lockMinutes = (u, now) => Math.max(1, Math.ceil((u - now) / 60000));

// ===== 主程式 =====
// 只有安裝的 App（Android https://localhost、iPhone capacitor://localhost）可以跨來源讀；網頁版不開放
const ORIGINS = ['https://localhost', 'capacitor://localhost'];

function baseHeaders(req) {
  const o = req.headers.get('Origin');
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };
  if (o && ORIGINS.indexOf(o) >= 0) {
    h['Access-Control-Allow-Origin'] = o; h['Access-Control-Allow-Methods'] = 'GET, OPTIONS'; h['Access-Control-Allow-Headers'] = 'X-Taxi-User';
    h['Access-Control-Expose-Headers'] = 'Retry-After, X-Crowd-Version, X-Crowd-Regions, X-Crowd-Map'; h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
const reply = (req, status, obj, extra) => new Response(JSON.stringify(obj), { status, headers: Object.assign(baseHeaders(req), extra || {}) });
const later = (req, status, err, s) => reply(req, status, { ok: false, err, retry: s }, { 'Retry-After': String(s) });
function page(req, pg, check, regions, map) {
  const h = baseHeaders(req);
  h['Content-Type'] = 'text/html; charset=utf-8'; h['Cache-Control'] = 'private, no-store';
  h['X-Crowd-Version'] = pg.ver; if (check) h['X-Crowd-Check'] = check;
  h['X-Crowd-Regions'] = regions; h['X-Crowd-Map'] = crowdMapHeader(map);
  return new Response(pg.html, { status: 200, headers: h });
}
// 驗過之後（VIP 或預覽權杖）才呼叫：讀頁面＋已開放地區＋對應表（新地區代號時，對應表在驗之前已經讀過，傳進來）
async function answer(req, kv, draft, region, check, known) {
  const map = known !== undefined ? known : await crowdReadMap(kv);
  const [pg, regions] = await Promise.all([crowdReadPage(kv, draft, region), crowdOpenRegions(kv, map)]);
  return pg ? page(req, pg, check, regions, map) : reply(req, 404, { ok: false, err: 'nopage' }, { 'X-Crowd-Regions': regions, 'X-Crowd-Map': crowdMapHeader(map) });
}

async function handle(req, env) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: baseHeaders(req) });
  if (req.method !== 'GET') return reply(req, 405, { ok: false, err: 'method' });
  if (!(await rateOk(env, req, 'crowd'))) return reply(req, 429, Object.assign({}, RATE_BODY, { err: 'rate' }), { 'Retry-After': String(RL_RETRY_S) });
  if (!env.ROADS_KV || typeof env.ROADS_KV.get !== 'function') return later(req, 503, 'kv', CROWD_RETRY_S);
  const now = Date.now(), url = new URL(req.url), p = url.searchParams.get('p');
  const rawR = url.searchParams.get('r');
  let region = crowdRegionParam(rawR), known;
  // 不在固定六個、但像代號：看對應表有沒有這個新地區（只讀這一個鍵）
  if (!region && CROWD_CODE_RE.test(String(rawR))) {
    known = await crowdReadMap(env.ROADS_KV);
    if (known && known.names[rawR]) region = rawR;
  }
  if (!region) return reply(req, 400, { ok: false, err: 'region' });

  // 預覽入口：權杖對了才讀 KV
  if (p != null) {
    if (!crowdPreviewOn(env, now) || !crowdSafeEq(p, env.CROWD_PREVIEW_TOKEN)) return reply(req, 403, { ok: false, err: 'preview' });
    return answer(req, env.ROADS_KV, true, region, 'preview', known);
  }

  const uid = req.headers.get('X-Taxi-User') || '';
  if (!CROWD_UID_RE.test(uid)) return reply(req, 401, { ok: false, err: 'uid' });
  const v = await checkVip(env, uid, now, { src: await ipTag(req, 'crowd'), base: url.origin });
  if (v.state === 'none') return reply(req, 403, { ok: false, err: 'vip' });
  if (v.state === 'busy') return later(req, 429, 'rate', CROWD_MISS_WINDOW_S);
  if (v.state !== 'vip') return later(req, 503, v.why === 'config' ? 'config' : 'check', CROWD_RETRY_S);
  // 到這裡才是有效 VIP：這時才讀 KV
  return answer(req, env.ROADS_KV, false, region, v.cached ? 'cache' : 'live', known);
}

export async function onRequest(context) {
  const req = context.request, env = context.env || {};
  try { return await handle(req, env); }
  catch (e) { return later(req, 503, 'server', CROWD_RETRY_S); }   // KV 出錯等意外：不給內容、不回錯誤細節
}
