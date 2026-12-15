// ⚠️ 這個檔案是 `node relay/build.mjs` 自動產生的，不要直接改。
// 要改請改 App 倉庫 relay/src/pages_fuel.js 與 relay/lib/，再重新產生。

// 跑車人生 本週油價中繼（Cloudflare Pages Functions，更新二 G15）
// 網址：https://app.realway.com.tw/api/fuel（App 只送空的 GET：沒有參數、不帶使用者編號、credentials:'omit'）
// 回應：{ok:true, brands:[{k:'cpc', ok:true, eff, p:{92,95,98,d}, prevEff, prev, lpg, lpgEff, checked, stale, upcoming?}, {k:'npc',…}, {k:'fpcc', ok:true, eff:'…T01:00',…（台塑：經濟部能源署）}, …]}
//       遠端關閉時 {ok:true, off:true}（App 收掉油價卡）。全部是公開資料。
// 只回 KV 裡的（推播排程照時間表讀來源、寫 KV，見 relay/lib/fuel.js 的 fuelReadPlan）；Cloudflare 快取 1 小時。
// KV 裡完全沒有某一家時才自己去讀那一家（一台機器一小時最多一次；全國只在公告時段）。
// 需要的設定：KV 綁定 ROADS_KV（跟其他中繼同一個）；Service binding RATE_LIMITER（同一來源 10 秒超過 50 次回 429，沒綁定就不限速）。
// 遠端關閉：KV fuel:off＝1 全部關；fuel:off:npc＝1 只關全國。

// ===== 本週油價（relay/lib/fuel.js，更新二 G15，2026-12-14 規格 v3 第 4 節）=====
// 給兩個地方共用：
//   - 推播排程（relay/lib/fuel_push.js，paoche-roads-worker 的 /fuel）：**只有它照時間表去讀來源**（2026-12-15 改，見 fuelReadPlan）：
//       公告時段（週六 10:00～週一 02:00，台灣時間）：中油、能源署（台塑）每 15 分鐘；全國每 30 分鐘（整點、半點）。
//       平日（其他時間）：中油、能源署每天只在 08:00 那輪讀一次；全國完全不讀（沿用上一筆）。
//       排程叫 /fuel 的時間沒變（公告時段每 15 分鐘、其他時間每小時整點），不讀來源的那幾輪只看 KV、照常發油價通知。
//   - Pages 中繼 /api/fuel（relay/src/pages_fuel.js）：App 打開支出頁、加油視窗時來問（Cloudflare 快取 1 小時）。只回 KV 裡的；
//       只有 KV 裡完全沒有那一家時才自己去讀（一台機器一小時最多一次；全國只在公告時段），平常不碰來源。
// 讀到的價錢都寫進同一個 KV 鍵 fuel:v2（只有「生效日變新」「同一週價錢更正」「錯誤種類改變或隔 1 小時」才寫）。
// 讀哪幾家（12/14 查證）：
//   - 中油 cpc：政府開放資料 JSON（失敗改 XML）；車用瓦斯另一份開放資料。
//   - 全國 npc：官網「今日油價」一般網頁（不是開放資料；只在公告時段每 30 分鐘讀；帶我們自己的程式名稱；對方要求就用 fuel:off:npc 關）。
//     平日沒讀就沿用上一筆，不標尚待更新；生效滿 7 天還沒有新的一週才標（跟台塑一樣）。
//   - 台塑 fpcc（2026-12-15 改）：台塑官網擋程式，改讀經濟部能源署「油價資訊管理與分析系統」的「汽柴油參考零售價」
//     （網頁 www2.moeaea.gov.tw 的 oil111/Gasoline/RetailPrice，網頁自己 POST /load 拿 JSON；政府網站資料開放宣告：無償、可商業加值、
//     不會撤回，要註明出處，App 標示「台塑石化參考價（資料來源：經濟部能源署）」）。只採「施行時間 1 時、施行日期最新那一週」的台塑那四格；
//     讀不到就沿用上一筆、標示尚待更新（stale），絕不拿全國或中油的數字充台塑。同一份裡的中油數字只拿來跟中油開放資料核對（不一致記在
//     doc.cpcChk），不取代中油來源。讀的頻率跟中油同一套（見上面排程）。
//   - 台亞 taiya／福懋 ftc／統一精工 smile（沒找到公開油價）：不讀，回 ok:false＋原因。
// 退路一（中油官網新聞稿 JSON）：12/19～12/21 實測後才決定要不要用，變數 FUEL_NEWS_ON="1" 才讀（預設不讀）。
// 遠端關閉：KV fuel:off＝1 全部關（App 收掉油價卡）；fuel:off:npc＝1 只關全國。
// 這支不需要路況共用核心（roads_core.js）：所有名稱都加 fuel／FUEL_ 開頭，跟其他共用程式放在同一個檔案也不會撞名。

const FUEL_KEY = 'fuel:v2';
const FUEL_OFF_KEY = 'fuel:off';
const FUEL_OFF_NPC_KEY = 'fuel:off:npc';
const FUEL_BRANDS = ['cpc', 'npc', 'fpcc', 'taiya', 'ftc', 'smile'];   // 回給 App 的順序固定
const FUEL_READ = ['cpc', 'npc', 'fpcc'];                                  // 讀得到的（台塑 12/15 起從能源署讀）
const FUEL_NAMES = { cpc: '中油', npc: '全國', fpcc: '台塑', taiya: '台亞', ftc: '福懋', smile: '統一精工' };
const FUEL_WHY = { taiya: 'nosrc', ftc: 'nosrc', smile: 'nosrc' };
const FUEL_GRADES = ['92', '95', '98', 'd'];
const FUEL_UA = 'PaocheFuel/1.0 (+https://app.realway.com.tw)';
const FUEL_TIMEOUT_MS = 8000;
const FUEL_H = 3600000;
const FUEL_DAY = 86400000;
const FUEL_NPC_GAP = FUEL_H;          // Pages 那邊 KV 沒有全國時：一台機器一小時最多讀一次（而且只在公告時段）
const FUEL_CPC_GAP = FUEL_H;          // Pages 那邊 KV 沒有中油時：一台機器一小時最多讀一次
const FUEL_FPCC_GAP = FUEL_H;         // Pages 那邊 KV 沒有台塑時：跟中油一樣
const FUEL_DAILY_AT = 8;              // 平日中油、能源署只在 08:00 那輪讀（台灣時間）
const FUEL_LPG_GAP = 6 * FUEL_H;      // 車用瓦斯不定期調整，6 小時讀一次就夠
const FUEL_ERR_GAP = FUEL_H;          // 同一種錯誤一小時最多記一次 KV
const FUEL_JUMP = 5;                  // 一次跳 5 元以上當讀錯（網頁改版讀錯欄位）
const FUEL_MIN_P = 10, FUEL_MAX_P = 80;
const CPC_JSON_URL = 'https://vipmbr.cpc.com.tw/opendata/mainprodlistprice';
const CPC_XML_URL = 'https://vipmbr.cpc.com.tw/CPCSTN/ListPriceWebService.asmx/getCPCMainProdListPrice_XML';
const CPC_LPG_URL = 'https://vipmbr.cpc.com.tw/openData/LPGListPrice';
const NPC_URL = 'https://www.npcgas.com.tw/Consultant/Oil';
const CPC_NEWS_URL = 'https://www-siteapi.cpc.com.tw/1/News2/26?handler=OpenDataJSON';
const MOEAEA_URL = 'https://www2.moeaea.gov.tw/oil111/Gasoline/RetailPrice/load';
const FPCC_HOUR = 1;                  // 台塑每週一 01:00 施行；能源署那筆的施行時間不是 1 時就不採

// 這台機器上的記憶（不寫 KV）：上次去各家讀的時間、上次成功確認的時間
let fuelMem = { cpcAt: 0, npcAt: 0, fpccAt: 0, lpgAt: 0, checked: {} };
function fuelResetMem() { fuelMem = { cpcAt: 0, npcAt: 0, fpccAt: 0, lpgAt: 0, checked: {} }; }

// ---------- 小工具 ----------
async function fuelGet(url, ms) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms || FUEL_TIMEOUT_MS);
  try { return await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': FUEL_UA, 'Accept': '*/*' } }); } finally { clearTimeout(t); }
}
// 能源署 /load 要的是表單欄位（multipart），一般網頁那樣送
async function fuelPostForm(url, fields, ms) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms || FUEL_TIMEOUT_MS);
  const fd = new FormData();
  Object.keys(fields).forEach(k => fd.append(k, fields[k]));
  try { return await fetch(url, { method: 'POST', body: fd, signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': FUEL_UA, 'Accept': 'application/json' } }); } finally { clearTimeout(t); }
}
function fuelTwDay(ms) { return new Date(ms + 8 * FUEL_H).toISOString().slice(0, 10); }
// 'YYYY-MM-DDTHH:MM'（台灣時間）→ 毫秒
function fuelEffMs(eff) { const t = Date.parse(String(eff || '').slice(0, 16) + ':00Z'); return isNaN(t) ? NaN : t - 8 * FUEL_H; }
// 公告時段：週六 10:00～週一 02:00（台灣時間）
function fuelDense(ms) {
  const d = new Date(ms + 8 * FUEL_H), dow = d.getUTCDay(), h = d.getUTCHours();
  return (dow === 6 && h >= 10) || dow === 0 || (dow === 1 && h < 2);
}
// 排程這一輪（叫的時間是 15 分鐘的倍數）要讀哪幾家：
//   公告時段：中油、能源署每輪；全國只在整點、半點那輪（每 30 分鐘）
//   平日：中油、能源署只在 08:00～08:14 那輪；全國不讀
function fuelReadPlan(ms) {
  const d = new Date(ms + 8 * FUEL_H), h = d.getUTCHours(), m = d.getUTCMinutes();
  if (fuelDense(ms)) return { cpc: true, fpcc: true, npc: m % 30 < 15 };
  const daily = h === FUEL_DAILY_AT && m < 15;
  return { cpc: daily, fpcc: daily, npc: false };
}
// 民國年 7 位數 '1151214' → '2026-12-14'；其他格式 → null
function fuelRoc(s) {
  const m = String(s == null ? '' : s).trim().match(/^(\d{3})(\d{2})(\d{2})$/);
  if (!m) return null;
  const y = +m[1] + 1911, mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return y + '-' + m[2] + '-' + m[3];
}
// 生效日要在「今天往前 60 天～往後 8 天」之間
function fuelEffOk(eff, now) {
  const t = fuelEffMs(eff);
  if (!isFinite(t)) return false;
  const today = Date.parse(fuelTwDay(now) + 'T00:00:00Z') - 8 * FUEL_H;
  return t >= today - 60 * FUEL_DAY && t <= today + 8 * FUEL_DAY + FUEL_DAY - 1;
}
function fuelPriceOk(v) { return typeof v === 'number' && isFinite(v) && v >= FUEL_MIN_P && v <= FUEL_MAX_P; }
function fuelNum(v) { const n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).trim()); return isFinite(n) ? Math.round(n * 10) / 10 : NaN; }
function fuelSameP(a, b) { return !!a && !!b && FUEL_GRADES.every(g => a[g] === b[g]); }
function fuelJump(a, b) { return !!a && !!b && FUEL_GRADES.some(g => Math.abs((a[g] || 0) - (b[g] || 0)) > FUEL_JUMP + 1e-9); }
function fuelFail(why) { return { ok: false, why }; }
// HTML 實體（全國網頁的日期是 &#x5E74; 這種）
function fuelUnent(s) {
  return String(s || '').replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d))
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// ---------- 中油（開放資料）----------
const CPC_NAME = { '92無鉛汽油': '92', '95無鉛汽油': '95', '98無鉛汽油': '98', '超級柴油': 'd' };
// rows：開放資料一列一個產品（JSON 陣列，或 XML 轉成的同樣格式）
function parseCpcRows(rows, now) {
  if (!Array.isArray(rows) || !rows.length) return fuelFail('format');
  const p = {}, effs = {};
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (String(r['型別名稱'] || '').trim() !== '汽柴油零售') continue;
    if (String(r['計價單位'] || '').indexOf('公升') < 0) continue;
    const g = CPC_NAME[String(r['產品名稱'] || '').replace(/\s+/g, '')];
    if (!g || p[g] != null) continue;
    p[g] = fuelNum(r['參考牌價_金額'] != null ? r['參考牌價_金額'] : r['參考牌價']);
    effs[g] = fuelRoc(r['牌價生效日期']);
  }
  if (!FUEL_GRADES.every(g => p[g] != null)) return fuelFail('missing');
  if (!FUEL_GRADES.every(g => fuelPriceOk(p[g]))) return fuelFail('price');
  if (!FUEL_GRADES.every(g => effs[g])) return fuelFail('date');
  if (!FUEL_GRADES.every(g => effs[g] === effs['92'])) return fuelFail('datemix');
  const eff = effs['92'] + 'T00:00';
  if (!fuelEffOk(eff, now)) return fuelFail('daterange');
  return { ok: true, eff, p, src: 'open' };
}
// XML（getCPCMainProdListPrice_XML）→ 跟 JSON 一樣的列
function cpcXmlRows(text) {
  const out = [];
  const re = /<Table>([\s\S]*?)<\/Table>/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const row = {}, f = /<([^\s<>/]+)>([^<]*)<\/\1>/g;
    let x;
    while ((x = f.exec(m[1]))) row[x[1]] = fuelUnent(x[2]).trim();
    out.push(row);
  }
  return out;
}
// 車用液化石油氣：一般自用客戶、以公升計價那一列（不取「合約民營加氣站」以公斤計價那列）
function parseCpcLpg(rows) {
  if (!Array.isArray(rows)) return null;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (String(r['產品名稱'] || '').indexOf('車用液化石油氣') < 0) continue;
    if (String(r['計價單位'] || '').indexOf('公升') < 0) continue;
    if (String(r['銷售對象'] || '').indexOf('一般自用') < 0) continue;
    const v = fuelNum(r['參考牌價_金額'] != null ? r['參考牌價_金額'] : r['參考牌價']), d = fuelRoc(r['牌價生效日期']);
    if (!(v >= 5 && v <= 60) || !d) return null;
    return { lpg: v, lpgEff: d };
  }
  return null;
}

// ---------- 全國（官網今日油價網頁）----------
// 四個 <span class="price">，前面最近的那個 <span>名稱</span> 要各自對到「92無鉛」「95+無鉛」「98無鉛」「超級柴油」（對不上就當失敗，不靠順序猜）
function npcGrade(name) {
  const n = String(name || '').replace(/\s+/g, '');
  if (/^92無鉛/.test(n)) return '92';
  if (/^95\+?無鉛/.test(n)) return '95';
  if (/^98無鉛/.test(n)) return '98';
  if (/^超級柴油/.test(n)) return 'd';
  return null;
}
function parseNpc(html, now) {
  const s = fuelUnent(html);
  if (/安全驗證|正在驗證您的瀏覽器|captcha|cf-chl/i.test(s)) return fuelFail('blocked');
  const at = s.indexOf('今日油價');
  if (at < 0) return fuelFail('format');
  const body = s.slice(at);
  const re = /class="price"\s*>\s*([0-9.]+)\s*</g;
  const p = {};
  let m, n = 0;
  while ((m = re.exec(body)) && n < 4) {
    n++;
    const before = body.slice(Math.max(0, m.index - 600), m.index);
    const spans = before.match(/<span[^>]*>([^<]{1,20})<\/span>/g) || [];
    const last = spans.length ? spans[spans.length - 1].replace(/<[^>]*>/g, '') : '';
    const g = npcGrade(last);
    if (!g || p[g] != null) return fuelFail('name');
    p[g] = fuelNum(m[1]);
  }
  if (!FUEL_GRADES.every(g => p[g] != null)) return fuelFail('missing');
  if (!FUEL_GRADES.every(g => fuelPriceOk(p[g]))) return fuelFail('price');
  const d = body.match(/(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2})點(\d{1,2})分\s*實行/);
  if (!d) return fuelFail('date');
  const pad = x => String(x).padStart(2, '0');
  const eff = d[1] + '-' + pad(d[2]) + '-' + pad(d[3]) + 'T' + pad(d[4]) + ':' + pad(d[5]);
  if (!isFinite(fuelEffMs(eff)) || +d[4] > 23 || +d[5] > 59) return fuelFail('date');
  if (!fuelEffOk(eff, now)) return fuelFail('daterange');
  return { ok: true, eff, p, src: 'web' };
}

// ---------- 台塑（經濟部能源署 汽柴油參考零售價）----------
// /load 回 {res:'01', data:{gasoline:[{Date:'2026/12/14', Astart:'0', A92, A95, A98, Achai, Bstart:'1', B92, B95, B98, Bchai}, …]}}
// A＝台灣中油、B＝台塑石化（欄位名稱是網頁 retailprice.js 用的）。最新那週照「施行日期」挑，不靠排列順序。
// 台塑那四格：施行時間要是 1 時、四個價錢都要有（null＝網頁的 N/A，不拿別家補）、生效日在合理範圍；不符就當讀不到（沿用上一筆）。
// 同一列的中油那四格（施行時間 0 時）另外回 cpc，只拿來跟中油開放資料核對。
function parseMoeaea(j, now) {
  if (!j || typeof j !== 'object') return fuelFail('format');
  if (String(j.res) !== '01') return fuelFail('res');
  const rows = j.data && Array.isArray(j.data.gasoline) ? j.data.gasoline : null;
  if (!rows || !rows.length) return fuelFail('empty');
  let top = null, topD = '';
  for (const r of rows) {
    const m = r && String(r.Date || '').trim().match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (!m) continue;
    const d = m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    if (d > topD) { topD = d; top = r; }
  }
  if (!top) return fuelFail('date');
  const dt = new Date(topD + 'T00:00:00Z');
  if (isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== topD) return fuelFail('date');
  const pick = (pre, keys) => { const p = {}; FUEL_GRADES.forEach((g, i) => { const v = top[pre + keys[i]]; p[g] = v == null || v === '' ? NaN : fuelNum(v); }); return p; };
  const K = ['92', '95', '98', 'chai'];
  const bh = String(top.Bstart == null ? '' : top.Bstart).trim();
  if (!/^\d{1,2}$/.test(bh) || +bh !== FPCC_HOUR) return fuelFail('hour');
  const p = pick('B', K);
  if (!FUEL_GRADES.every(g => isFinite(p[g]))) return fuelFail('missing');
  if (!FUEL_GRADES.every(g => fuelPriceOk(p[g]))) return fuelFail('price');
  const eff = topD + 'T' + String(FPCC_HOUR).padStart(2, '0') + ':00';
  if (!fuelEffOk(eff, now)) return fuelFail('daterange');
  const out = { ok: true, eff, p, src: 'moeaea' };
  const ah = String(top.Astart == null ? '' : top.Astart).trim(), cp = pick('A', K);
  if (/^\d{1,2}$/.test(ah) && FUEL_GRADES.every(g => fuelPriceOk(cp[g]))) out.cpc = { eff: topD + 'T' + ah.padStart(2, '0') + ':00', p: cp };
  return out;
}
// 中油核對：能源署那一週跟中油開放資料同一個生效日才比；結果改變才寫（{eff, ok, at}；不一致時 diff 記哪幾種油）
function fuelCpcCheck(doc, mc, now) {
  const cur = doc.cpc && doc.cpc.cur;
  if (!mc || !cur || cur.eff !== mc.eff) return null;
  const diff = FUEL_GRADES.filter(g => cur.p[g] !== mc.p[g]);
  const ok = !diff.length, old = doc.cpcChk;
  if (old && old.eff === mc.eff && old.ok === ok && (old.diff || []).join() === diff.join()) return { ok, changed: false };
  doc.cpcChk = ok ? { eff: mc.eff, ok: true, at: now } : { eff: mc.eff, ok: false, at: now, diff, moeaea: mc.p, open: cur.p };
  return { ok, changed: true };
}

// ---------- 退路一：中油官網新聞稿 JSON ----------
// 最新一則汽柴油價格新聞：「自下週一(14日)凌晨零時起…92無鉛汽油每公升31.2元、95無鉛汽油每公升32.7元、98無鉛汽油每公升34.7元、超級柴油每公升29.9元」
// 照固定句型抓四個價錢和生效日；四個都抓到、日期在未來 8 天內才算讀到（價差 5 元內由合併時檢查）。抓不到就當沒讀到。
const NEWS_PRICE = { '92': /92無鉛汽油每公升([0-9]{2}\.?[0-9]?)元/, '95': /95無鉛汽油每公升([0-9]{2}\.?[0-9]?)元/, '98': /98無鉛汽油每公升([0-9]{2}\.?[0-9]?)元/, d: /超級柴油每公升([0-9]{2}\.?[0-9]?)元/ };
function parseCpcNews(list, now) {
  if (!Array.isArray(list)) return fuelFail('format');
  const item = list.slice(0, 6).find(it => it && /汽、?柴油/.test(String(it['主題'] || '')));
  if (!item) return fuelFail('none');
  const body = fuelUnent(String(item['內容'] || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, '');
  const pub = String(item['刊登日期'] || '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  const dm = body.match(/自下?週[一二三四五六日]\s*[（(](\d{1,2})日[)）]凌晨零時起/);
  if (!pub || !dm) return fuelFail('format');
  let y = +pub[1], mo = +pub[2];
  const day = +dm[1];
  if (day < +pub[3]) { mo++; if (mo > 12) { mo = 1; y++; } }
  const dt = new Date(Date.UTC(y, mo - 1, day));
  if (dt.getUTCDate() !== day) return fuelFail('date');
  const eff = dt.toISOString().slice(0, 10) + 'T00:00';
  const p = {};
  for (const g of FUEL_GRADES) { const m = body.match(NEWS_PRICE[g]); if (!m) return fuelFail('missing'); p[g] = fuelNum(m[1]); }
  if (!FUEL_GRADES.every(g => fuelPriceOk(p[g]))) return fuelFail('price');
  const effMs = fuelEffMs(eff);
  if (!(effMs > now) || effMs > now + 8 * FUEL_DAY) return fuelFail('daterange');
  return { ok: true, eff, p, src: 'news', flat: /不調整/.test(String(item['主題'] || '')) };
}

// ---------- 合併到 KV 那一份 ----------
// b：某一家在 KV 裡的紀錄 {cur:{eff,p,seen,src}, prev:{eff,p}|null, checked, err, errAt}；got：這次讀到的
// 規則：生效日變新才寫（prev＝舊 cur）；同生效日價錢更正才寫（prev 不動）；生效日比現在晚＝下週價，照樣存成 cur；
//       一次跳 5 元以上、生效日往回跳 → 當失敗、留上次的。開放資料跟新聞稿同一週價錢不一樣 → 以開放資料為準，記錯誤。
function fuelMerge(b, got, now) {
  const cur = b.cur;
  if (!cur) { b.cur = { eff: got.eff, p: got.p, seen: now, src: got.src }; b.prev = b.prev || null; return { ok: true, changed: true }; }
  if (got.eff === cur.eff) {
    if (fuelSameP(cur.p, got.p)) {
      if (cur.src === 'news' && got.src === 'open') { cur.src = 'open'; return { ok: true, changed: true }; }   // 開放資料核對過了
      return { ok: true, changed: false };
    }
    if (got.src === 'news' && cur.src !== 'news') return { ok: true, changed: false };   // 已經有開放資料就不用新聞稿
    if (fuelJump(cur.p, got.p)) return { ok: false, why: 'jump' };
    const why = cur.src === 'news' && got.src === 'open' ? 'newsdiff' : null;
    b.cur = { eff: got.eff, p: got.p, seen: cur.seen || now, src: got.src };
    return { ok: true, changed: true, note: why };
  }
  if (got.eff > cur.eff) {
    if (fuelJump(cur.p, got.p)) return { ok: false, why: 'jump' };
    b.prev = { eff: cur.eff, p: cur.p };
    b.cur = { eff: got.eff, p: got.p, seen: now, src: got.src };
    return { ok: true, changed: true };
  }
  return { ok: false, why: 'old' };
}
// 記錯誤：只在錯誤種類改變、或距上次記錄 1 小時以上才寫（免得對方壞掉時每次都寫 KV）
function fuelNoteErr(b, why, now) {
  if (b.err === why && now - (b.errAt || 0) < FUEL_ERR_GAP) return false;
  b.err = why; b.errAt = now;
  return true;
}

async function fuelJson(url) {
  const r = await fuelGet(url);
  if (!r.ok) throw new Error('http ' + r.status);
  const t = await r.text();
  if (/^\s*</.test(t)) throw new Error('html');
  return JSON.parse(t);
}
async function fuelText(url) {
  const r = await fuelGet(url);
  if (!r.ok) throw new Error('http ' + r.status);
  return r.text();
}
function fuelErrText(e) { return String((e && e.name === 'AbortError') ? 'timeout' : (e && e.message) || e || 'fail').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 24) || 'fail'; }

async function fuelReadCpc(now) {
  let r;
  try { r = parseCpcRows(await fuelJson(CPC_JSON_URL), now); } catch (e) { r = fuelFail(fuelErrText(e)); }
  if (r.ok) return r;
  let x;
  try { x = parseCpcRows(cpcXmlRows(await fuelText(CPC_XML_URL)), now); } catch (e) { x = fuelFail(fuelErrText(e)); }
  return x.ok ? x : fuelFail('json ' + r.why + ' xml ' + x.why);
}
async function fuelReadLpg() {
  try { return parseCpcLpg(await fuelJson(CPC_LPG_URL)); } catch (e) { return null; }
}
async function fuelReadNpc(now) {
  try {
    const r = await fuelGet(NPC_URL);
    if (!r.ok) return fuelFail('http ' + r.status);
    return parseNpc(await r.text(), now);
  } catch (e) { return fuelFail(fuelErrText(e)); }
}
// 只讀最近四週＋往後十天（量小；新的一週不管是公告當天還是生效後才放上去都讀得到）
function fuelMoeaeaRange(now) {
  const f = ms => fuelTwDay(ms).replace(/-/g, '/');
  return { start: f(now - 28 * FUEL_DAY), end: f(now + 10 * FUEL_DAY) };
}
async function fuelReadFpcc(now) {
  try {
    const r = await fuelPostForm(MOEAEA_URL, fuelMoeaeaRange(now));
    if (!r.ok) return fuelFail('http ' + r.status);
    const t = await r.text();
    if (/^\s*</.test(t)) return fuelFail(/驗證|captcha|challenge/i.test(t) ? 'blocked' : 'html');
    return parseMoeaea(JSON.parse(t), now);
  } catch (e) { return fuelFail(fuelErrText(e)); }
}
async function fuelReadNews(now) {
  try { return parseCpcNews(await fuelJson(CPC_NEWS_URL), now); } catch (e) { return fuelFail(fuelErrText(e)); }
}

// ---------- 讀一輪 ----------
// opts.force：排程那邊（照自己的時間表，不受一台機器一小時一次限制）
// 回 {off} 或 {doc, offNpc, wrote, errs}
// 只讀 KV、不抓上游（油價通知沒發完、下一分鐘接著發時用；relay/lib/fuel_push.js 的 fuelMore）
async function fuelLoad(env) {
  const kv = env.ROADS_KV;
  let off = null, offNpc = null, doc = null;
  try { off = await kv.get(FUEL_OFF_KEY); } catch (e) {}
  if (String(off || '').trim() === '1') return { off: true };
  try { offNpc = await kv.get(FUEL_OFF_NPC_KEY); } catch (e) {}
  try { doc = await kv.get(FUEL_KEY, 'json'); } catch (e) {}
  return { doc: doc && typeof doc === 'object' ? doc : {}, offNpc: String(offNpc || '').trim() === '1', errs: {} };
}
async function fuelRefresh(env, now, opts) {
  opts = opts || {};
  const kv = env.ROADS_KV;
  let off = null, offNpc = null, doc = null;
  try { off = await kv.get(FUEL_OFF_KEY); } catch (e) {}
  if (String(off || '').trim() === '1') return { off: true };
  try { offNpc = await kv.get(FUEL_OFF_NPC_KEY); } catch (e) {}
  try { doc = await kv.get(FUEL_KEY, 'json'); } catch (e) {}
  if (!doc || typeof doc !== 'object') doc = {};
  offNpc = String(offNpc || '').trim() === '1';
  const cpc = doc.cpc || (doc.cpc = { cur: null, prev: null });
  const npc = doc.npc || (doc.npc = { cur: null, prev: null });
  const fpcc = doc.fpcc || (doc.fpcc = { cur: null, prev: null });
  let dirty = false;
  const errs = {};
  // 這次要讀哪幾家：force＝全部（測試、手動）；read＝排程照 fuelReadPlan 給的；都沒給（Pages）＝KV 裡沒有那一家才讀（一台機器一小時最多一次，全國只在公告時段）
  const want = (k, b, at, gap) => opts.force ? true : opts.read ? !!opts.read[k] : (!b.cur && now - at >= gap && (k !== 'npc' || fuelDense(now)));
  const apply = (b, k, got) => {
    if (got.ok) {
      const m = fuelMerge(b, got, now);
      if (m.ok) {
        fuelMem.checked[k] = now;
        if (m.changed) { b.checked = now; dirty = true; }
        if (m.note) { if (fuelNoteErr(b, m.note, now)) dirty = true; errs[k] = m.note; }
        else if (b.err) { b.err = null; b.errAt = 0; dirty = true; }
        return;
      }
      got = m;
    }
    errs[k] = got.why;
    if (fuelNoteErr(b, got.why, now)) dirty = true;
  };
  // 中油
  if (want('cpc', cpc, fuelMem.cpcAt, FUEL_CPC_GAP)) {
    fuelMem.cpcAt = now;
    apply(cpc, 'cpc', await fuelReadCpc(now));
    if (opts.force || opts.read || now - fuelMem.lpgAt >= FUEL_LPG_GAP || cpc.lpg == null) {
      fuelMem.lpgAt = now;
      const l = await fuelReadLpg();
      if (l && (l.lpg !== cpc.lpg || l.lpgEff !== cpc.lpgEff)) { cpc.lpg = l.lpg; cpc.lpgEff = l.lpgEff; dirty = true; }
    }
    // 退路一：開放資料還沒換成下週價時，讀中油自己的新聞稿（FUEL_NEWS_ON="1" 才讀）
    if (String(env.FUEL_NEWS_ON || '').trim() === '1' && !(cpc.cur && fuelEffMs(cpc.cur.eff) > now)) {
      const n = await fuelReadNews(now);
      if (n.ok && (!cpc.cur || n.eff > cpc.cur.eff)) apply(cpc, 'cpc', n);
    }
  }
  // 全國
  if (!offNpc && want('npc', npc, fuelMem.npcAt, FUEL_NPC_GAP)) {
    fuelMem.npcAt = now;
    apply(npc, 'npc', await fuelReadNpc(now));
  }
  // 台塑（能源署）：讀不到就沿用上一筆（cur 不動、記錯誤 → App 標尚待更新）；中油那四格只拿來核對
  if (want('fpcc', fpcc, fuelMem.fpccAt, FUEL_FPCC_GAP)) {
    fuelMem.fpccAt = now;
    const got = await fuelReadFpcc(now);
    apply(fpcc, 'fpcc', got);
    if (got.ok && got.cpc) {
      const ck = fuelCpcCheck(doc, got.cpc, now);
      if (ck && ck.changed) dirty = true;
      if (ck && !ck.ok) errs.cpcchk = 'diff';
    }
  }
  let wrote = false;
  if (dirty) {
    try { await kv.put(FUEL_KEY, JSON.stringify(doc)); wrote = true; } catch (e) { errs.kv = 'put'; }
  }
  return { doc, offNpc, wrote, errs };
}

// ---------- 回給 App（4-4）----------
function fuelBrand(doc, k, now, offNpc) {
  if (FUEL_WHY[k]) return { k, name: FUEL_NAMES[k], ok: false, why: FUEL_WHY[k] };
  if (k === 'npc' && offNpc) return { k, name: FUEL_NAMES[k], ok: false, why: 'off' };
  const b = doc && doc[k];
  if (!b || !b.cur) return { k, name: FUEL_NAMES[k], ok: false, why: 'down' };
  const o = { k, name: FUEL_NAMES[k], ok: true, eff: b.cur.eff, p: b.cur.p };
  if (b.prev) { o.prevEff = b.prev.eff; o.prev = b.prev.p; }
  if (k === 'cpc' && b.lpg != null) { o.lpg = b.lpg; o.lpgEff = b.lpgEff; }
  o.checked = Math.max(b.checked || 0, fuelMem.checked[k] || 0) || null;
  // 尚待更新（App 照樣顯示上一筆）：
  //   中油、台塑：最近一次讀失敗就標；台塑另外「新的一週該生效了（上一筆生效滿 7 天）還沒讀到」也標。
  //   全國（2026-12-15 改）：平日不讀，沿用上一筆不算；只有生效滿 7 天還沒有新的一週才標（最近一次讀失敗不標）。
  const old7 = now >= fuelEffMs(b.cur.eff) + 7 * FUEL_DAY;
  o.stale = k === 'npc' ? old7 : (!!b.err && b.err !== 'newsdiff') || (k === 'fpcc' && old7);
  if (fuelEffMs(b.cur.eff) > now) o.upcoming = true;
  return o;
}
function fuelReply(doc, now, offNpc) {
  return { ok: true, brands: FUEL_BRANDS.map(k => fuelBrand(doc, k, now, offNpc)) };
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
//   用 KV（ROADS_KV）記：只有「輸錯」才寫，鎖住後不再寫，所以一個來源每 15 分鐘最多寫 3 次。依來源分開算，別人亂試不會鎖到 Welson。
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
const ORIGINS = ['https://app.realway.com.tw', 'https://welson0986.github.io', 'https://localhost', 'capacitor://localhost', 'http://localhost'];
const CACHE_KEY = 'https://fuel-relay.cache/v2';
const CACHE_S = 3600;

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
  if (!(await rateOk(env, req, 'fuel'))) return tooMany(req);
  if (!env.ROADS_KV) return reply(req, 503, { ok: false, err: 'kv' });
  const cache = edgeCache();
  if (cache) {
    try { const hit = await cache.match(CACHE_KEY); if (hit) return reply(req, 200, await hit.text()); } catch (e) {}
  }
  const now = Date.now();
  const r = await fuelRefresh(env, now, {});
  const body = JSON.stringify(r.off ? { ok: true, off: true } : fuelReply(r.doc, now, r.offNpc));
  if (cache) {
    const put = cache.put(CACHE_KEY, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + CACHE_S } })).catch(() => {});
    if (context.waitUntil) context.waitUntil(put);
  }
  return reply(req, 200, body);
}
