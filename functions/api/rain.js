// ⚠️ 這個檔案是 `node relay/build.mjs` 自動產生的，不要直接改。
// 要改請改 App 倉庫 relay/src/pages_rain.js 與 relay/lib/，再重新產生。

// 跑車人生 雨況中繼（Cloudflare Pages Functions，更新六 積水提醒）
// 網址：https://app.realway.com.tw/api/rain（App 只送空的 GET：沒有參數、不帶位置、不帶縣市、不帶使用者編號、credentials:'omit'）
// 回應：{ok:true, v:1, alert, st:[[站號, 站名, lat, lng, 10 分鐘雨量, 1 小時雨量, 觀測時間]], sn:[[感測器 id, 公分, 時間]], src:{cwa:{ok|err}, wra:{ok|err}}, t}
//       遠端關閉時 {ok:true, off:true}。全部是公開資料（交通部中央氣象署、經濟部水利署）。
// 只回 KV rain:v1 裡的（排程每 10 分鐘寫，見 relay/lib/rain.js）；這裡不抓上游。Cloudflare 快取 2 分鐘。
// 需要的設定：KV 綁定 ROADS_KV（跟其他中繼同一個）；Service binding RATE_LIMITER（沒綁定就不限速）。
// 遠端關閉：KV rain:off＝1。

// 由 tools/rain/build.mjs 產生，不要手改。伺服器觀察期統計用的車行地下道：[id, 名稱, lat, lng]
const RAIN_UNDERPASS = [["tpe-up-b002-f5fad2","大直機車道",25.086222,121.55075],["tpe-up-b003-9334cc","忠孝西路",25.046133,121.51832],["tpe-up-b004-3576fd","公館",25.011165,121.537135],["tpe-up-b005-d4e439","林森南路",25.038453,121.521471],["tpe-up-b006-907690","水源",25.022025,121.516612],["tpe-up-b007-069d52","三總",25.018807,121.528267],["tpe-up-b008-4348bd","辛亥",25.019157,121.546683],["tpe-up-b011-7607c0","基隆路(機車道南下線)",25.037754,121.562251],["tpe-up-b011-8937e5","基隆路(機車道北上線)",25.038249,121.562905],["tpe-up-b011-c9b4bc","基隆路(主線南下線)",25.038308,121.562648],["tpe-up-b011-d99d4c","基隆路(主線北上線)",25.038444,121.562948],["tpe-up-b012-94f774","中央稻香",25.138417,121.491111],["tpe-up-b013-95d4f7","中央立功",25.128105,121.468432],["tpe-up-b014-a42503","信義",25.032689,121.571531],["tpe-up-b015n-300fef","復北-北行線",25.068783,121.544401],["tpe-up-b015s-0f46b7","復北-南行線",25.069141,121.544217],["tpe-up-b016-165df9","民族新生地下道",25.068391,121.527516]];

// ===== 雨況（更新六 大雨積水・地下道封閉提醒，relay/lib/rain.js）=====
// 規格：docs/規格_更新六_積水與地下道封閉提醒_2026-12-19.md（12/19 老闆定案 11 題照建議）。
// 每 10 分鐘（paoche-roads-cron 叫 paoche-roads-worker 的 /rain）抓：
//   - 交通部中央氣象署 雨量觀測站－雨量資料 O-A0002-001（要授權碼：Secret CWA_KEY，老闆自己申請、自己放進 Cloudflare；程式裡沒有金鑰）
//   - 經濟部水利署 IoW 淹水深度最新資料（不用金鑰）
// 整理成「雨況檔」寫進 KV rain:v1（統計跟雨況檔放同一個鍵，KV 寫入次數才不會超過免費額度）；App 從 /api/rain 下載同一份（不帶位置、不帶縣市）。
//   - 雨況檔只放：1 小時 ≥ 10 毫米的雨量站、讀數 > 0 的感測器、各來源抓取時間與成功與否。沒下雨時幾乎是空的。
//   - 上游失敗時保留上次成功的資料，標來源更新時間；App 看到太舊（雨量 > 30 分鐘、感測器 > 60 分鐘）就不拿來提醒。
//   - 讀數錯誤（雨量 < 0 或 1 小時 > 300 毫米、感測器 < 0 或 > 300 公分）丟掉。
// 冬天「只記錄不提醒」（12/19 第 10 題乙）：變數 RAIN_ALERT_ON 不是 "1" 時，雨況檔寫 alert:false，App 只在「附近」顯示、不主動提醒；
//   統計照算：每輪記「如果現在有司機在每個車行地下道旁邊，會不會提醒」、雨量站達 40 毫米幾次、感測器 ≥ 10 公分幾次，給 /api/roads-stats 看。
// 這個檔案不依賴 roads_core.js。內容有變（或統計有新的一筆）才寫 KV。


const RAIN_KEY = 'rain:v1';
const RAIN_OFF_KEY = 'rain:off';
const CWA_URL = 'https://opendata.cwa.gov.tw/api/v1/rest/datastore/O-A0002-001';
const WRA_LATEST_URL = 'https://opendata.wra.gov.tw/api/v2/1b991bbb-ad85-4e7a-b931-06ce8749d3ed?format=JSON';
const RAIN_UA = 'PaocheRain/1.0 (+https://app.realway.com.tw)';
const RAIN_TIMEOUT_MS = 10000;
const RAIN_MM_KEEP = 10;      // 雨況檔只放 1 小時 ≥ 10 毫米的站
const RAIN_HEAVY = 40;        // 「雨很大」：氣象署「大雨」定義 1 小時 40 毫米（第 5 題甲）
const RAIN_CM_ALERT = 10;     // 感測器 ≥ 10 公分提醒（第 6 題甲）
const RAIN_CM_DEEP = 30;      // ≥ 30 公分加「積水較深」
const RAIN_STATION_KM = 3;    // 只用 3 公里內的雨量站
const RAIN_KEEP_MS = 15 * 60000;   // 內容沒變也至少每隔這麼久重寫一次（每 10 分鐘一輪 → 最多 20 分鐘）
const RAIN_MM_STALE = 30 * 60000, RAIN_CM_STALE = 60 * 60000;
const RAIN_STATS_DAYS = 21;

const N = v => { const x = typeof v === 'string' ? parseFloat(v) : v; return typeof x === 'number' && isFinite(x) ? x : NaN; };
const rainDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);   // 台灣日期
function rainOn(v) { return String(v == null ? '' : v).trim() === '1'; }
function rainDist(la1, lo1, la2, lo2) {
  const R = 6371008.8, rad = Math.PI / 180, dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
// 「2026-12-21T13:40:00+08:00」「2026-12-21 13:40:00」（沒寫時區當台灣時間）→ 毫秒；看不懂 → 0
function rainTime(s) {
  if (s == null) return 0;
  if (typeof s === 'number') return s > 1e12 ? s : s * 1000;
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(s).trim());
  if (!m) return 0;
  let off = 8 * 60;
  if (m[7] === 'Z') off = 0; else if (m[7]) { const z = m[7].replace(':', ''); off = (z[0] === '-' ? -1 : 1) * (parseInt(z.slice(1, 3), 10) * 60 + parseInt(z.slice(3, 5), 10)); }
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - off * 60000;
}
// 氣象署 O-A0002-001 → [{id, name, lat, lng, county, town, mm10, mm1h, t}]（只留 1 小時 ≥ keep 的；-998 這類缺值、錯誤讀數丟掉）
// 欄位照氣象署開放資料平臺第 2 版格式（records.Station[]）；實際回應等老闆放好授權碼後再實測一次（待實測）。
function parseCwa(json, keep = RAIN_MM_KEEP) {
  const list = json && json.records && (json.records.Station || json.records.location);
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const s of list) {
    const geo = s.GeoInfo || {}, co = (geo.Coordinates || []).find(c => /WGS84/i.test(c.CoordinateName || '')) || (geo.Coordinates || [])[0] || {};
    const lat = N(co.StationLatitude != null ? co.StationLatitude : s.lat), lng = N(co.StationLongitude != null ? co.StationLongitude : s.lon);
    const re = s.RainfallElement || {};
    const mm1h = N(re.Past1hr && re.Past1hr.Precipitation), mm10 = N(re.Past10Min && re.Past10Min.Precipitation);
    const t = rainTime(s.ObsTime && s.ObsTime.DateTime);
    if (!(lat >= 21 && lat <= 26.5 && lng >= 118 && lng <= 122.5) || !t) continue;
    if (!(mm1h >= 0) || mm1h > 300) continue;   // 缺值（-998、-99）、錯誤讀數
    if (mm1h < keep) continue;
    out.push({ id: String(s.StationId || ''), name: String(s.StationName || ''), lat: +lat.toFixed(5), lng: +lng.toFixed(5),
      county: String(geo.CountyName || ''), town: String(geo.TownName || ''), mm10: mm10 >= 0 && mm10 <= 300 ? mm10 : null, mm1h, t });
  }
  return out.filter(x => x.id);
}
// 各鄉鎮市區的即時雨量（12/23 老闆：平日的雨量也要看得到）→ [[縣市, 鄉鎮市區, 1 小時, 3 小時, 24 小時, 觀測時間]]
// 同一區有好幾個站取最大；只放「1 小時有雨」或「24 小時 ≥ 80 毫米」的區，沒下雨時是空的。缺值（負數）、錯誤讀數丟掉；3、24 小時讀不到寫 null。
const RAIN_TOWN_24H = 80;
function rainTowns(json) {
  const list = json && json.records && (json.records.Station || json.records.location);
  if (!Array.isArray(list)) return null;
  const by = {};
  for (const s of list) {
    const geo = s.GeoInfo || {}, re = s.RainfallElement || {}, el = {};
    Object.keys(re).forEach(k => { el[k.toLowerCase()] = re[k]; });
    const mm = (k, max) => { const x = N(el[k] && el[k].Precipitation); return x >= 0 && x <= max ? x : null; };
    const c = String(geo.CountyName || ''), w = String(geo.TownName || ''), t = rainTime(s.ObsTime && s.ObsTime.DateTime), h1 = mm('past1hr', 300);
    if (!c || !w || !t || h1 == null) continue;
    const h3 = mm('past3hr', 900), h24 = mm('past24hr', 2500), o = by[c + w] || (by[c + w] = [c, w, 0, null, null, 0]);
    if (h1 > o[2]) o[2] = h1;
    if (h3 != null && (o[3] == null || h3 > o[3])) o[3] = h3;
    if (h24 != null && (o[4] == null || h24 > o[4])) o[4] = h24;
    if (t > o[5]) o[5] = t;
  }
  return Object.keys(by).map(k => by[k]).filter(o => o[2] > 0 || o[4] >= RAIN_TOWN_24H);
}
// 水利署 IoW 淹水深度最新資料 → [{id, cm, t}]（只留 > 0；錯誤讀數丟掉）。回應可能是陣列或包在某個欄位裡
function parseWraLatest(json) {
  let list = Array.isArray(json) ? json : null;
  if (!list && json && typeof json === 'object') for (const k of Object.keys(json)) if (Array.isArray(json[k])) { list = json[k]; break; }
  if (!list) return null;
  const out = [];
  for (const r of list) {
    const id = String(r.sensorid || r.SensorId || r.sensorId || ''), cm = N(r.latestvalue != null ? r.latestvalue : r.value), t = rainTime(r.timestamp || r.Timestamp);
    if (!id || !t || !(cm > 0) || cm > 300) continue;
    out.push({ id, cm: Math.round(cm), t });
  }
  return out;
}
// 雨況檔（App 下載的那一份）：st 雨量站 [id, name, lat, lng, mm10, mm1h, t]；sn 感測器 [id, cm, t]；src 各來源最後成功時間與錯誤
function rainDoc(prev, got, now, alertOn) {
  const p = prev && prev.v === 1 ? prev : { v: 1, st: [], sn: [], src: {} };
  const src = Object.assign({}, p.src || {});
  let st = p.st || [], sn = p.sn || [], tw = p.tw || [];
  if (got.cwa && got.cwa.list) { st = got.cwa.list.map(x => [x.id, x.name, x.lat, x.lng, x.mm10, x.mm1h, x.t]); tw = got.cwa.towns || []; src.cwa = { ok: now }; }
  else if (got.cwa) src.cwa = Object.assign({}, src.cwa || {}, { err: got.cwa.err || 'fail', errAt: now });
  if (got.wra && got.wra.list) { sn = got.wra.list.map(x => [x.id, x.cm, x.t]); src.wra = { ok: now }; }
  else if (got.wra) src.wra = Object.assign({}, src.wra || {}, { err: got.wra.err || 'fail', errAt: now });
  return { v: 1, alert: !!alertOn, st, sn, tw, src, stats: p.stats || { days: {} } };
}
// 只記錄不提醒（觀察期）：這一輪「如果現在有司機在每個車行地下道旁邊，會不會提醒」
function rainWouldAlert(doc, now, under = RAIN_UNDERPASS) {
  const fresh = (t, max) => t > 0 && now - t <= max;
  const heavy = (doc.st || []).filter(s => s[5] >= RAIN_HEAVY && fresh(s[6], RAIN_MM_STALE));
  const ups = under.filter(u => heavy.some(s => rainDist(u[2], u[3], s[2], s[3]) <= RAIN_STATION_KM * 1000)).map(u => u[0]);
  const wet = (doc.sn || []).filter(x => x[1] >= RAIN_CM_ALERT && fresh(x[2], RAIN_CM_STALE)).map(x => x[0]);
  return { heavy: heavy.map(s => s[0]), ups, wet };
}
function rainStatsAdd(doc, now) {
  const w = rainWouldAlert(doc, now), day = rainDay(now), S = doc.stats || (doc.stats = { days: {} });
  const d = S.days[day] || (S.days[day] = { runs: 0, heavyRuns: 0, upRuns: 0, wetRuns: 0, ups: {}, wet: {}, maxMm: 0, maxCm: 0 });
  d.runs++;
  const changed = w.heavy.length || w.ups.length || w.wet.length;
  if (w.heavy.length) d.heavyRuns++;
  if (w.ups.length) d.upRuns++;
  if (w.wet.length) d.wetRuns++;
  w.ups.forEach(id => { d.ups[id] = (d.ups[id] || 0) + 1; });
  w.wet.slice(0, 50).forEach(id => { d.wet[id] = (d.wet[id] || 0) + 1; });
  (doc.st || []).forEach(s => { if (s[5] > d.maxMm) d.maxMm = s[5]; });
  (doc.sn || []).forEach(x => { if (x[1] > d.maxCm) d.maxCm = x[1]; });
  const keep = Object.keys(S.days).sort().slice(-RAIN_STATS_DAYS);
  Object.keys(S.days).forEach(k => { if (keep.indexOf(k) < 0) delete S.days[k]; });
  return { w, changed: !!changed };
}
// 給 App 的（不含統計）
function rainReply(doc, now) {
  if (!doc) return { ok: true, v: 1, alert: false, st: [], sn: [], src: {}, t: now };
  return { ok: true, v: 1, alert: !!doc.alert, st: doc.st || [], sn: doc.sn || [], tw: doc.tw || [], src: doc.src || {}, t: now };
}
async function getJson(url, ms) {
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const tm = ac ? setTimeout(() => ac.abort(), ms) : null;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': RAIN_UA, 'Accept': 'application/json' }, signal: ac ? ac.signal : undefined });
    if (!r.ok) return { err: 'http' + r.status };
    return { json: await r.json() };
  } catch (e) { return { err: String(e && e.name === 'AbortError' ? 'timeout' : 'net') }; }
  finally { if (tm) clearTimeout(tm); }
}
// 一輪（worker 的 /rain）：抓兩個來源 → 雨況檔 → 統計 → 有變才寫 KV。回傳摘要（不含金鑰）
async function rainRound(env, now, deps = {}) {
  const kv = env.ROADS_KV, fetchJson = deps.fetchJson || getJson;
  if (!kv) return { ok: false, err: 'kv' };
  let off = null; try { off = await kv.get(RAIN_OFF_KEY); } catch (e) {}
  if (off && String(off).trim() === '1') return { ok: true, off: true };
  let prev = null; try { prev = await kv.get(RAIN_KEY, 'json'); } catch (e) {}
  const got = {};
  if (env.CWA_KEY) {
    const r = await fetchJson(CWA_URL + '?Authorization=' + encodeURIComponent(env.CWA_KEY) + '&format=JSON', RAIN_TIMEOUT_MS);
    const list = r.json ? parseCwa(r.json) : null;
    got.cwa = list ? { list, towns: rainTowns(r.json) } : { err: r.err || 'format' };
  } else got.cwa = { err: 'nokey' };
  const w = await fetchJson(WRA_LATEST_URL, RAIN_TIMEOUT_MS);
  const wl = w.json ? parseWraLatest(w.json) : null;
  got.wra = wl ? { list: wl } : { err: w.err || 'format' };
  const doc = rainDoc(prev, got, now, rainOn(env.RAIN_ALERT_ON));
  const before = prev ? JSON.stringify({ a: prev.alert, st: prev.st, sn: prev.sn, tw: prev.tw || [], e: [prev.src && prev.src.cwa && prev.src.cwa.err, prev.src && prev.src.wra && prev.src.wra.err] }) : '';
  const after = JSON.stringify({ a: doc.alert, st: doc.st, sn: doc.sn, tw: doc.tw, e: [doc.src.cwa && doc.src.cwa.err, doc.src.wra && doc.src.wra.err] });
  const s = rainStatsAdd(doc, now);
  let wrote = false;
  // 沒下雨、沒變：不寫（只有統計的輪數加 1 不值得一次寫入；跨日第一輪照寫，讓統計看得到「這天有跑」）
  const newDay = !(prev && prev.stats && prev.stats.days && prev.stats.days[rainDay(now)]);
  // 但不能一直不寫：App 看「上次讀到的時間」判斷資料有沒有過期（雨量 30 分鐘），全台沒下雨、內容都沒變時也要更新時間（12/23）
  const oldOk = ['cwa', 'wra'].some(k => { const a = prev && prev.src && prev.src[k] && prev.src[k].ok, b = doc.src[k] && doc.src[k].ok; return b && b - (a || 0) >= RAIN_KEEP_MS; });
  if (before !== after || s.changed || newDay || oldOk) { try { await kv.put(RAIN_KEY, JSON.stringify(doc)); wrote = true; } catch (e) { return { ok: false, err: 'put' }; } }
  return { ok: true, wrote, alert: doc.alert, st: doc.st.length, sn: doc.sn.length, cwa: doc.src.cwa, wra: doc.src.wra, would: s.w };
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
const ORIGINS = ['https://app.realway.com.tw', 'https://welson0986.github.io', 'https://localhost', 'capacitor://localhost'];
const CACHE_KEY = 'https://rain-relay.cache/v1';
const CACHE_S = 120;

function cors(req) {
  const o = req.headers.get('Origin');
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' };
  if (o && ORIGINS.indexOf(o) >= 0) { h['Access-Control-Allow-Origin'] = o; h['Access-Control-Allow-Methods'] = 'GET, OPTIONS'; h['Access-Control-Max-Age'] = '86400'; }
  return h;
}
const reply = (req, status, obj) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status, headers: cors(req) });
function tooMany(req) { const h = cors(req); h['Retry-After'] = String(RL_RETRY_S); return new Response(JSON.stringify(RATE_BODY), { status: 429, headers: h }); }
function edgeCache() { try { return typeof caches !== 'undefined' && caches.default ? caches.default : null; } catch (e) { return null; } }

export async function onRequest(context) {
  const req = context.request, env = context.env || {};
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'GET') return reply(req, 405, { ok: false, err: 'method' });
  if (!(await rateOk(env, req, 'rain'))) return tooMany(req);
  if (!env.ROADS_KV) return reply(req, 503, { ok: false, err: 'kv' });
  const cache = edgeCache();
  if (cache) {
    try { const hit = await cache.match(CACHE_KEY); if (hit) return reply(req, 200, await hit.text()); } catch (e) {}
  }
  let off = null, doc = null;
  try { off = await env.ROADS_KV.get(RAIN_OFF_KEY); } catch (e) {}
  if (off && String(off).trim() === '1') return reply(req, 200, { ok: true, off: true });
  try { doc = await env.ROADS_KV.get(RAIN_KEY, 'json'); } catch (e) {}
  const body = JSON.stringify(rainReply(doc, Date.now()));
  if (cache) {
    const put = cache.put(CACHE_KEY, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + CACHE_S } })).catch(() => {});
    if (context.waitUntil) context.waitUntil(put);
  }
  return reply(req, 200, body);
}
