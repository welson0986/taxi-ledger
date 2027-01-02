// ⚠️ 這個檔案是 `node relay/build.mjs` 自動產生的，不要直接改。
// 要改請改 App 倉庫 relay/src/pages_parkfree.js 與 relay/lib/，再重新產生。

// 跑車人生 停車場剩幾格（Cloudflare Pages Functions，2027.2）
// 網址：https://app.realway.com.tw/api/parkfree（App 只送空的 GET：沒有參數、不帶位置、不帶使用者編號、credentials:'omit'）
// 回應：{ok:true, v:1, at:{TPE:資料時間（毫秒）, …}, n:{TPE:{停車場編號:剩幾格}, …}}（某個縣市抓不到就沒有它）；停用時 {ok:true, off:true}；全部抓不到 502 {ok:false}
// 抓取、整理見 relay/lib/parkfree.js；結果在 Cloudflare 快取 2 分鐘，抓失敗快取 30 秒（不會一直去敲市府的伺服器）。
// 臺中、高雄等只有 TDX 才有的縣市：路況伺服器抓好放 KV parkfree:tdx:縣市代號（relay/lib/parktdx.js），這裡只讀。
// 需要的設定：Service binding RATE_LIMITER（沒綁定就不限速）；KV 綁定 ROADS_KV（停用開關、TDX 那幾個縣市）。
// 遠端停用：KV parkfree:off＝1（App 就不顯示剩幾格，其他照常）。

// ===== 停車場剩幾格（2027.2 第 11 項，relay/lib/parkfree.js）=====
// 都是縣市政府公開檔（免申請、免金鑰，data.gov.tw 標政府資料開放授權條款第 1 版）：
//   TPE  臺北市停車場資訊（dataset/128435），約 385 KB、每 5 分鐘更新。只能用 .xml：同資料夾的 .json 停在 2026-10、.gz 停在 2022（12/24 查）。
//   NTPC 新北市公有路外停車場即時賸餘車位數（122902），每 3 分鐘更新。一頁最多 1,000 筆（12/26 共 1,323 筆），所以抓兩頁；檔案沒有資料時間，用抓到的時間。-9＝沒有資料。
//   TYN  桃園市路外停車資訊（25940），約 1 分鐘內的資料；「開放中」不是數字，不給。
//   TNN  臺南市停車場即時車位（102772），每一場各有更新時間，有的停了好幾個月；路邊的（智慧停車）不收。
//   HSZ  新竹市路外停車場（129136），每一場各有更新時間。data.gov.tw 登記的舊網址會轉到新站首頁，用新站同一個路徑。
// 臺南、新竹市的 0 分不出是「滿了」還是「沒回傳」（12/26：巨城 1,715 格、動物園都寫 0），所以 0 不給，App 就不寫，不會寫錯成沒有空位。
// 做法：有人打開停車列表時才抓，整理完在 Cloudflare 快取 2 分鐘給大家共用；不用排程、不寫 KV。負數＝沒有資料，不給。
const PARKFREE_SRC = [
  ['TPE', ['https://tcgbusfs.blob.core.windows.net/blobtcmsv/TCMSV_allavailable.xml'], t => parseTpe(t[0])],
  ['NTPC', [0, 1].map(p => 'https://data.ntpc.gov.tw/api/datasets/e09b35a5-a738-48cc-b0f5-570b67ad9c78/json?size=1000&page=' + p), (t, now) => parseNtpc(t, now)],
  ['TYN', ['https://opendata.tycg.gov.tw/api/dataset/f4cc0b12-86ac-40f9-8745-885bddc18f79/resource/0daad6e6-0632-44f5-bd25-5e1de1e9146f/download'], t => parseTyn(t[0])],
  ['TNN', ['https://soa.tainan.gov.tw/Api/Service/Get/91073f40-d251-42cc-9f4c-88e8937c9911'], (t, now) => parseTnn(t[0], now)],
  ['HSZ', ['https://hisparkweb.hccg.gov.tw/OpenData/GetParkInfo'], (t, now) => parseHsz(t[0], now)]
];
const FRESH_MS = 12 * 60000;   // 每一場各有時間的（臺南、新竹市）：超過 12 分鐘的不給。App 看到的時間是留下來裡面最舊的那個
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
// 「Thu Dec 24 20:50:00 CST 2026」（CST＝台灣時間）→ 毫秒；看不懂 → 0
function parkfreeTime(s) {
  const m = /^\w{3} (\w{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) \w+ (\d{4})$/.exec(String(s || '').trim());
  return m && m[1] in MON ? Date.UTC(+m[6], MON[m[1]], +m[2], +m[3], +m[4], +m[5]) - 8 * 3600000 : 0;
}
const okN = v => v >= 0 && v < 10000;
const list = (t, f) => { let j; try { j = JSON.parse(t); } catch (e) { return null; } const a = f ? j && j[f] : j; return Array.isArray(a) && a.length ? a : null; };
// 每一支都回 {t:資料時間（毫秒）, n:{編號:剩幾格}}；格式不對、一筆都沒有 → null
function parseTpe(xml) {
  xml = String(xml || '');
  const u = /<UPDATETIME>([^<]*)<\/UPDATETIME>/i.exec(xml), t = u ? parkfreeTime(u[1]) : 0;
  if (!t) return null;
  const n = {}, re = /<ID>\s*(TPE\d+)\s*<\/ID>\s*<AVAILABLECAR>\s*(-?\d+)\s*<\/AVAILABLECAR>/gi;
  let m, seen = 0;
  while ((m = re.exec(xml))) { seen++; if (okN(+m[2])) n[m[1]] = +m[2]; }
  return seen ? { t, n } : null;
}
function parseNtpc(texts, now) {
  const n = {}; let seen = 0;
  texts.forEach(x => (list(x) || []).forEach(r => { if (!r || !/^\d{6}$/.test(r.ID) || !/^-?\d{1,5}$/.test(r.AVAILABLECAR)) return; seen++; if (okN(+r.AVAILABLECAR)) n[r.ID] = +r.AVAILABLECAR; }));
  return seen ? { t: now, n } : null;
}
const twMs = s => { const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)/.exec(String(s || '')); return m ? Date.parse(m[1] + 'T' + m[2] + '+08:00') || 0 : 0; };
function parseTyn(xml) {
  xml = String(xml || '');
  const u = /<parkingLots updatetime="([^"]*)"/.exec(xml), t = u ? twMs(u[1]) : 0;
  if (!t) return null;
  const n = {}, re = /<parkId>([\w-]{1,20})<\/parkId>(?:(?!<\/parkingLot>)[\s\S]){0,300}?<surplusSpace>([^<]*)<\/surplusSpace>/g;
  let m, seen = 0;
  while ((m = re.exec(xml))) { seen++; if (/^\d+$/.test(m[2]) && okN(+m[2])) n[m[1]] = +m[2]; }
  return seen ? { t, n } : null;
}
// 各場有自己時間的：只留新的、大於 0 的
function each(a, now, pick) {
  const n = {}; let t = 0;
  a.forEach(x => { const p = x && pick(x); if (!p || !/^\w{1,12}$/.test(p[0]) || !Number.isInteger(p[1]) || p[1] < 1 || !okN(p[1])) return; const at = twMs(p[2]); if (!at || now - at > FRESH_MS || at - now > FRESH_MS) return; n[p[0]] = p[1]; if (!t || at < t) t = at; });
  return t ? { t: Math.min(t, now), n } : null;
}
function parseTnn(text, now) { const a = list(text, 'data'); return a ? each(a, now, x => x.typeName === '智慧停車' ? null : [x.code, x.car, x.update_time]) : null; }
function parseHsz(text, now) { const a = list(text); return a ? each(a, now, x => [x.PARKNO, x.FREEQUANTITY, x.UPDATETIME]) : null; }

// 停車場剩幾格：網站中繼（pages_parkfree.js）和路況伺服器（parktdx.js）共用的名稱（2026-12-26）
const PARKFREE_OFF_KEY = 'parkfree:off';   // KV 填 1：整個停用
const PT_KEY = c => 'parkfree:tdx:' + c;   // 路況伺服器寫、網站中繼讀，每個縣市各一份（KV 剛寫完不保證馬上讀得到新的，放一起會互相蓋掉）：{v:1, at:毫秒, n:{停車場編號:剩幾格}}
const PT_CITY = { TXG: ['Taichung', 5], KHH: ['Kaohsiung', 5], KEE: ['Keelung', 10], ILA: ['YilanCounty', 10], HUA: ['HualienCounty', 10], PIF: ['PingtungCounty', 10], KIN: ['KinmenCounty', 10] };   // 代號 → [TDX 縣市, 幾分鐘抓一次]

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
const ORIGINS = ['https://app.realway.com.tw', 'https://welson0986.github.io', 'https://localhost', 'capacitor://localhost'];
const CACHE_KEY = 'https://parkfree-relay.cache/v1';
const CACHE_S = 120, FAIL_S = 30, TIMEOUT_MS = 8000, PT_OLD_MS = 20 * 60000;

function cors(req) {
  const o = req.headers.get('Origin');
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' };
  if (o && ORIGINS.indexOf(o) >= 0) { h['Access-Control-Allow-Origin'] = o; h['Access-Control-Allow-Methods'] = 'GET, OPTIONS'; h['Access-Control-Max-Age'] = '86400'; }
  return h;
}
const reply = (req, status, obj) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status, headers: cors(req) });
function tooMany(req) { const h = cors(req); h['Retry-After'] = String(RL_RETRY_S); return new Response(JSON.stringify(RATE_BODY), { status: 429, headers: h }); }
function edgeCache() { try { return typeof caches !== 'undefined' && caches.default ? caches.default : null; } catch (e) { return null; } }
async function get(url) {
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'PaochePark/1.0 (+https://app.realway.com.tw)' } });
    return r.ok ? await r.text() : null;
  } catch (e) { return null; } finally { clearTimeout(tm); }
}
// 各縣市一起抓；哪一個抓不到、格式變了就少那一個，全部都沒有 → null
async function load(kv) {
  const tc = Object.keys(PT_CITY), tdx = Promise.all(tc.map(c => kv ? kv.get(PT_KEY(c), 'json').catch(() => null) : null));
  const got = await Promise.all(PARKFREE_SRC.map(([, urls]) => Promise.all(urls.map(get)))), now = Date.now(), d = { at: {}, n: {} };
  PARKFREE_SRC.forEach(([c, , parse], i) => { let r = null; try { r = parse(got[i], now); } catch (e) {} if (r) { d.at[c] = r.t; d.n[c] = r.n; } });
  (await tdx).forEach((x, i) => { if (x && x.v === 1 && x.at && x.n && now - x.at < PT_OLD_MS) { d.at[tc[i]] = x.at; d.n[tc[i]] = x.n; } });
  return Object.keys(d.at).length ? d : null;
}

export async function onRequest(context) {
  const req = context.request, env = context.env || {};
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'GET') return reply(req, 405, { ok: false, err: 'method' });
  if (!(await rateOk(env, req, 'parkfree'))) return tooMany(req);
  const cache = edgeCache();
  if (cache) {
    try { const hit = await cache.match(CACHE_KEY); if (hit) { const b = await hit.text(); return reply(req, b.indexOf('"ok":true') >= 0 ? 200 : 502, b); } } catch (e) {}
  }
  let off = null;
  try { off = env.ROADS_KV ? await env.ROADS_KV.get(PARKFREE_OFF_KEY) : null; } catch (e) {}
  const doc = off && String(off).trim() === '1' ? { off: true } : await load(env.ROADS_KV);
  const body = JSON.stringify(doc ? (doc.off ? { ok: true, off: true } : { ok: true, v: 1, at: doc.at, n: doc.n }) : { ok: false, err: 'upstream' });
  if (cache) {
    const put = cache.put(CACHE_KEY, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + (doc ? CACHE_S : FAIL_S) } })).catch(() => {});
    if (context.waitUntil) context.waitUntil(put);
  }
  return reply(req, doc ? 200 : 502, body);
}
