// CC 字幕：轨道选择 / 字幕文件下载 / 时轴解析 / 按位置取当前句。
//
// 上游接口（bilibili-API-collect）：
//   player/v2 → data.subtitle.subtitles[] → subtitle_url（常为 //aisubtitle.hdslb.com/...json）
//   字幕文件内容（**没有 code 字段**）：
//     { font_size, font_color, background_alpha, background_color, Stroke,
//       body: [ { from: 秒, to: 秒, location: 2, content: "字幕文本" }, ... ] }
//
// 设备侧关键约束：X6/X7 Pro 的视频是 KMS overlay 平面（zpos 高于 Falcon UI），
// **UI 文字画不到视频上面**，所以字幕必须占一段真实 UI 像素。
// 3.5.6 第十轮起这一段是顶部悬浮条（CHROME_TOP_H=18，单行 11px），
// **不再有独立的底部字幕带**：收缩视频矩形会改 render-rectangle，而 X7 的
// videoscale 输出 caps 是起播时定死的，运行期改矩形会让画面被拉伸/推到下方。
// 于是开关字幕只换 DOM 文字，视频矩形一像素都不动。
//
// 本文件全部是纯函数 + 一个可注入 client 的取数，便于 Node 单测。

import { CC_BAND_H } from '../play_chrome.js';

export const SUBTITLE_SETTINGS_KEY = 'bili_cc_settings';
export const SUBTITLE_SETTINGS_VERSION = 1;
/* 字幕带高度（逻辑像素）。3.5.6 起唯一来源是 play_chrome.js 的 CC_BAND_H：
 * 中列被切成「顶部悬浮条 / 视频洞 / 字幕带 / 控制条」四段，四段之和恒等于视口高。
 * 这里保留 CC_BAR_H 这个名字给老调用方（与单测）用。 */
export const CC_BAR_H = CC_BAND_H;
/* 字幕 URL 允许域：B 站字幕 CDN。禁止任意外链（取数走设备网络，别开敞口）。 */
export const SUBTITLE_HOSTS = ['hdslb.com', 'bilibili.com', 'biliapi.net', 'akamaized.net'];

export function normalizeSubtitleSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    version: SUBTITLE_SETTINGS_VERSION,
    on: r.on === true,
    lan: typeof r.lan === 'string' ? r.lan : '',
    /* 自动连播互动视频时是否保留字幕：默认开，换片段会重新按 cid 拉字幕 */
    keepOnSegment: r.keepOnSegment !== false
  };
}

/* 选轨优先级：用户指定 lan > 中文（zh-Hans / ai-zh / zh） > AI 中文 > 其余按原序。
 * 3.5.16：改成返回**有序候选表**而不是单条。
 *   player/v2 的 subtitle.subtitles 是灰度分桶的动态结果（实测同一 bvid+cid 连
 *   续 6 次：0 条 / A / 0 条 / B / C / 0 条，四个互不相同的 AI 产物），单个 cid
 *   可能同时挂着好几条互不对应的 AI 字幕。只取第一条时，一旦拿到的是另一条
 *   产物，用户看到的就是「字幕和视频完全对不上」。
 *   于是这里把候选全排出来，由页面按「时长吻合度」逐条试。 */
export function rankSubtitleTracks(tracks, preferredLan) {
  const list = Array.isArray(tracks) ? tracks.filter((t) => t && t.url) : [];
  if (!list.length) return [];
  const want = String(preferredLan || '').trim();
  const out = [];
  const push = (t) => {
    if (!t) return;
    if (out.some((x) => x.url === t.url)) return;
    out.push(t);
  };
  /* 用户指定了语言就**硬过滤**：只要这个语言还存在轨道，别的语言一概不进候选。
   *
   * 3.5.31 改的。以前 want 只是「排到最前」，后面照样跟着中文/英文/日文——
   * 而页面按覆盖度挑一条，dev 差 0.01 就足以让英文轨顶掉中文轨，用户设置里
   * 明明选着中文，看到的却是英文。排序解决不了这个问题，只有过滤能。
   * 该语言一条都没有时退回完整候选表（别因为语言过期就让用户彻底没字幕）。 */
  if (want) {
    const hit = list.filter((t) => t.lan === want);
    if (hit.length) {
      hit.forEach(push);
      return out;
    }
  }
  list.filter((t) => /^zh([-_]|$)/i.test(t.lan)).forEach(push);
  list.filter((t) => /^ai-zh/i.test(t.lan)).forEach(push);
  list.forEach(push);
  return out;
}

/* 兼容老调用方：仍返回单条（= 候选表首项），返回 null 表示没有轨道。 */
export function pickSubtitleTrack(tracks, preferredLan) {
  const out = rankSubtitleTracks(tracks, preferredLan);
  return out.length ? out[0] : null;
}

/* 语言代号 → 设置里那行显示的名字。
 * 上游 lanDoc 有时是空的（AI 轨常见），有时是「中文（自动生成）」这种长串，
 * 而设置行只有一行的高度，所以这里给一张固定表兜底。 */
const SUBTITLE_LAN_LABELS = {
  'zh-Hans': '中文',
  'zh-Hant': '繁體中文',
  'zh-CN': '中文',
  'zh-TW': '繁體中文',
  'ai-zh': '中文（AI）',
  'ai-en': 'English（AI）',
  'en-US': 'English',
  'en-GB': 'English',
  'ja': '日本語',
  'ko': '한국어'
};

/* 「我的 → 字幕语言」那一行可轮转的选项（3.5.31 新增，纯函数）。
 *
 * 为什么需要它：以前 onCcLanTap 直接在 player/v2 的 tracks 原表上轮转，
 * 而同一语言常挂好几条产物（实测 ai-zh 三条、ai-en 两条），于是用户连点
 * 两次「字幕语言」看到的还是同一种语言 —— 观感就是「点了没反应」。
 * 这里按语言去重，并把中文系的排前面（与 rankSubtitleTracks 的偏好一致）。
 * → [{ lan, label, count }]，空表表示一条轨道都没有。 */
export function subtitleLangOptions(tracks) {
  const list = Array.isArray(tracks) ? tracks.filter((t) => t && t.url && t.lan) : [];
  if (!list.length) return [];
  const zh = [];
  const rest = [];
  const seen = {};
  list.forEach((t) => {
    const lan = String(t.lan);
    if (seen[lan]) {
      seen[lan].count++;
      return;
    }
    const o = {
      lan: lan,
      label: String(t.lanDoc || '').trim() || SUBTITLE_LAN_LABELS[lan] || lan,
      count: 1
    };
    seen[lan] = o;
    if (/^zh/i.test(lan) || /^ai-zh/i.test(lan)) zh.push(o); else rest.push(o);
  });
  return zh.concat(rest);
}

/* 字幕与视频是否对得上（3.5.16 新增，纯函数）。
 *
 * 动机：上游会返回「同一 cid 下属于另一条音轨/另一版剪辑」的 AI 字幕，内容与
 * 当前画面毫无关系。判定不需要理解语义，只看两条硬指标：
 *   ① 覆盖度：最后一条 cue 的结束时间 / 视频时长。对得上的字幕基本铺满全片
 *      （实测正常值 0.95~1.1），错片通常差一个数量级或只剩零头。
 *   ② 起点：第一条 cue 应落在片头附近（AI 字幕一般 0~5s 起）。实测错片会出现
 *      首句在 10 分钟视频的第 5 分钟才开始。
 * 没有视频时长时无法判断，一律放行（ok=false 会让用户彻底没字幕）。
 * → { ok, ratio, reason } */
export const SUBTITLE_FIT_MIN = 0.55;
export const SUBTITLE_FIT_MAX = 2.1;
/* 判定「与视频对得上」的容差：|末条结束时间/时长 - 1| <= TOL。
 *
 * 真机实测（BV1j2sx6PE8p，73s）同一 cid 的三个候选分别是
 *   ratio 0.78 / 1.56 / 4.19 —— 只有 0.78 是这条音轨的字幕。
 * 所以不能只设一个「上下限」然后取第一条落在区间里的：要全量打分取
 * 离 1.0 最近的那条。1.56 这类轻微超尾是 AI 字幕把末句拉长的常见现象，
 * 依然比错的候选好得多，因此不判死、只降分。 */
/* 【3.5.22】「对得上」的判断门槛。真机实测两组数：
 *   正确产物：多数 dev 0.00~0.05，但短片上正确那条也可以是 0.22
 *            （BV1j2sx6PE8p 73s，ratio 0.78 —— 尾部 22% 本来就没字幕）；
 *   错挂产物：dev 0.35~0.90（Sora 那支片挑中 ratio 0.48 → dev 0.52）。
 * 取 0.30 正好把两类分开。注意这个常量只决定提示文案与 ok 标记，
 * 真正「选哪一条」靠候选池里 dev 最小，不靠它。 */
export const SUBTITLE_FIT_TOL = 0.30;
/* 偏差小于这个值就不必再试下一条（省一次下载，起播更快）。
 *
 * 定 0.10 而不是更宽：真机 BV1qenS6REgT 上，正确那条的偏差是 0.04，而
 * 「内容完全属于另一条音轨」的候选偏差能低到 0.24（ratio 0.76）——
 * 阈值放 0.25 会让它提前收工，又退回错字幕。宁可多下一次文件。 */
export const SUBTITLE_FIT_GOOD = 0.1;
/* 候选并列时的「别换人」带宽：dev 差距小于这个值就当两条一样好。
 *
 * 为什么会并列：真机上同一 cid 的中文产物与英文产物常常都是 ratio 1.00
 * （dev 0.00 vs 0.01），单看 dev 是「英文更准一点点」，但用户要的是中文。
 * rankSubtitleTracks 已经把用户偏好的语言排在前面，这里补一条：后到的候选
 * 必须**明显**更准才会顶掉前面的（0.05 的带宽）。
 * 真正的错挂产物 dev 差 0.35~0.9，带宽取 0.05 不会放过它们。 */
export const SUBTITLE_DEV_TIE = 0.05;

/* 【3.5.23】标题关键词命中率：挡「长度对但内容完全无关」的上游错挂产物。
 *
 * 为什么需要第二个判据：subtitleFit 只看「末条结束时间 / 视频时长」，
 * 而错挂的产物里有一批长度恰好也接近 1.0（实测有 ratio 1.28 / 1.11 的
 * 完全无关字幕），单靠覆盖率分不开。
 *
 * 判据来源：把标题拆成英文词（长度 ≥ 3）与中文 bigram 当关键词，看字幕
 * 全文命中多少。真机 7 支稿件实测（只用标题、不用简介）：
 *   正确产物 kw = 0.25 / 0.357 / 0.667 / 0.750 / 0.857
 *   错挂产物 kw <= 0.143（多数 0.000~0.053）
 * 取 0.18 正好落在两类之间。中文标题通常能出 12~32 个 bigram，
 * 纯英文标题也有 5~19 个词，样本量足够。 */
export const SUBTITLE_KW_MIN = 0.18;

/* 【3.6.1】「弱关键词放行」的最低命中率。
 *
 * 3.5.25 定的规则②是「命中 >= 1 个关键词 且 偏差 <= GOOD 就放行」，本意是救
 * 玩梗标题的正确字幕（BV1mUnm6qEbu：9 个关键词命中 1 个，kw=0.111）。但这条
 * 只看了「命中个数」，没看「关键词总数」—— 真机上被它放进来的错字幕是：
 *   245s 稿 93 句  kw=0.056(1/18)  dev≈0   开头「魔镜魔镜」
 *   481s 稿 249 句 kw=0.059(1/17)  dev≈0   开头「哈喽各位小可爱」
 * 都是长度几乎完美、只沾了 1 个泛词（「视频」「游戏」这类）的别人的字幕。
 *
 * 0.09 的位置：1/9=0.111（该救的）> 0.09 > 1/17=0.059 / 1/18=0.056（该拦的）。
 * 换成绝对个数就是「关键词表 11 个以内命中 1 个可以过，17 个以上就不行」。
 * 取 KW_MIN(0.18) 的一半，语义是「弱证据也要有最低密度」。 */
export const SUBTITLE_KW_WEAK = 0.09;

/* 命中率低于阈值时算不合格所需的最少关键词数：太少的标题（比如只有一个词）
 * 统计噪声太大，宁可放行也不要误杀正确字幕。 */
export const SUBTITLE_KW_KEYS = 5;

const KW_STOP = ['the', 'and', 'com', 'www', 'http', 'https', 'for', 'you', 'with'];

/* 把标题拆成关键词集合。英文取整词并转小写，中文取相邻两字（bigram）——
 * 不分词也能抓到「梁文锋」「岁月史书」这类专名，且实现只有十几行。 */
export function subtitleKeywords(title) {
  const t = String(title || '');
  const out = {};
  const n = { c: 0 };
  const push = (k) => {
    if (!k || out[k]) return;
    out[k] = 1;
    n.c += 1;
  };
  const latin = t.match(/[A-Za-z][A-Za-z0-9+#.]{1,20}/g) || [];
  for (let i = 0; i < latin.length; i++) {
    const w = latin[i].toLowerCase();
    if (w.length >= 3 && KW_STOP.indexOf(w) < 0) push(w);
  }
  const runs = t.match(/[\u4e00-\u9fff]+/g) || [];
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    for (let j = 0; j + 1 < r.length; j++) push(r.substring(j, j + 2));
  }
  return { keys: out, count: n.c };
}

/* → { ok, kw, hit, keys }
 * ok=false 表示「判据不可用」（标题太短/关键词太少），调用方应放行而不是拒绝。 */
export function subtitleKeywordFit(cues, title) {
  const k = subtitleKeywords(title);
  if (k.count < SUBTITLE_KW_KEYS) return { ok: false, kw: 0, hit: 0, keys: k.count };
  const list = Array.isArray(cues) ? cues : [];
  let text = '';
  for (let i = 0; i < list.length; i++) text += (list[i].text || '') + ' ';
  const low = text.toLowerCase();
  let hit = 0;
  const ks = Object.keys(k.keys);
  for (let i = 0; i < ks.length; i++) {
    if (low.indexOf(ks[i]) >= 0) hit += 1;
  }
  const kw = hit / k.count;
  return { ok: kw >= SUBTITLE_KW_MIN, kw: kw, hit: hit, keys: k.count };
}

export function subtitleFit(cues, durationMs) {
  const list = Array.isArray(cues) ? cues : [];
  const dur = Math.floor(Number(durationMs) || 0);
  if (!list.length) return { ok: false, ratio: 0, dev: 9, reason: 'empty' };
  if (!(dur > 0)) return { ok: true, ratio: 1, dev: 0, reason: 'no-duration' };
  const last = list[list.length - 1].toMs;
  const ratio = last / dur;
  const dev = Math.abs(ratio - 1);
  let reason = 'ok';
  if (ratio < SUBTITLE_FIT_MIN) reason = 'too-short';
  else if (ratio > SUBTITLE_FIT_MAX) reason = 'too-long';
  /* 起点太晚（超过全片 1/4 且超过 30s）说明这不是从片头开始的字幕。 */
  const head = list[0].fromMs;
  if (reason === 'ok' && head > 30000 && head > dur * 0.25) reason = 'late-start';
  return {
    ok: reason === 'ok' && dev <= SUBTITLE_FIT_TOL,
    ratio: ratio,
    dev: dev,
    reason: reason
  };
}

/* 上游给的是协议相对 URL（//i0.hdslb.com/...）或带 auth_key 的绝对地址。
 * → { ok, url } | { ok:false, reason } */
export function normalizeSubtitleUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return { ok: false, reason: '字幕地址为空' };
  if (u.slice(0, 2) === '//') u = 'https:' + u;
  else if (/^http:\/\//i.test(u)) u = 'https://' + u.slice(7);
  if (!/^https:\/\//i.test(u)) return { ok: false, reason: '字幕地址非 https' };
  if (/[\s\u0000-\u001f]/.test(u)) return { ok: false, reason: '字幕地址含控制字符' };
  const m = /^https:\/\/([^\/?#]+)/i.exec(u);
  if (!m) return { ok: false, reason: '字幕地址无 host' };
  const host = m[1].toLowerCase().split(':')[0];
  const allowed = SUBTITLE_HOSTS.some((s) => host === s || host.slice(-(s.length + 1)) === '.' + s);
  if (!allowed) return { ok: false, reason: '字幕域不在白名单: ' + host };
  if (u.length > 1000) return { ok: false, reason: '字幕地址超长' };
  return { ok: true, url: u, host: host };
}

/* 判断 aisubtitle 路径是否携带当前视频的 aid+cid 前缀（真机抓取：
 * /bfs/ai_subtitle/prod/<aid><cid><32hex>?auth_key=...）。
 * 上游分桶污染时会把其他视频的 ai_subtitle 混进返回列表；命中本片前缀即可
 * 确定归属本视频，避免日常对话/玩梗标题被关键词判据误杀。
 * → 'match' | 'mismatch' | 'unknown' */
export function subtitleUrlMatchesVideo(rawUrl, aid, cid) {
  const path = String(rawUrl || '').split(/[?#]/)[0];
  const m = /\/bfs\/ai_subtitle\/prod\/([0-9a-zA-Z_-]+)/.exec(path);
  if (!m) return 'unknown';
  const slug = m[1];
  if (slug.length <= 32 || !/^[0-9]+[0-9a-f]{32}$/i.test(slug)) return 'unknown';
  const idPart = slug.slice(0, slug.length - 32);
  const a = Math.floor(Number(aid) || 0);
  const c = Math.floor(Number(cid) || 0);
  if (a > 0 && c > 0) {
    return idPart === (String(a) + String(c)) ? 'match' : 'mismatch';
  }
  if (c > 0) {
    const cs = String(c);
    return idPart.length > cs.length && idPart.slice(-cs.length) === cs ? 'match' : 'mismatch';
  }
  return 'unknown';
}

function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]{1,40}>/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// → { ok, cues:[{fromMs,toMs,text}], count } | { ok:false, message }
export function parseSubtitleBody(raw) {
  const d = raw && typeof raw === 'object' ? raw : null;
  if (!d || !Array.isArray(d.body)) {
    return { ok: false, message: '字幕 JSON 无 body 数组' };
  }
  const cues = [];
  for (let i = 0; i < d.body.length; i++) {
    const it = d.body[i];
    if (!it || typeof it !== 'object') continue;
    const fromMs = Math.round(Number(it.from) * 1000);
    const toMs = Math.round(Number(it.to) * 1000);
    const text = cleanText(it.content);
    if (!isFinite(fromMs) || !isFinite(toMs) || fromMs < 0 || !text) continue;
    /* 上游偶见 to<=from（AI 字幕切分异常），给 1.2s 最小窗口，避免整句闪没。 */
    cues.push({ fromMs: fromMs, toMs: Math.max(toMs, fromMs + 1200), text: text });
  }
  cues.sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  return { ok: cues.length > 0, cues: cues, count: cues.length, message: cues.length ? '' : '字幕内容为空' };
}

/* 二分查找「最后一条 from<=pos」，再确认没过 to。O(log n)，每秒/每 250ms 调一次无压力。 */
export function cueAt(cues, posMs) {
  const list = Array.isArray(cues) ? cues : [];
  const p = Math.max(0, Math.floor(Number(posMs) || 0));
  let lo = 0;
  let hi = list.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].fromMs <= p) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return '';
  const c = list[idx];
  return p < c.toMs ? c.text : '';
}

/* client.getRawJson 由 client.js 提供（字幕 JSON 没有 code 字段）。
 * → { ok:true, cues, count } | { ok:false, stage, message } */
export async function fetchSubtitleCues(client, rawUrl) {
  const u = normalizeSubtitleUrl(rawUrl);
  if (!u.ok) return { ok: false, stage: 'param', message: u.reason };
  if (!client || typeof client.getRawJson !== 'function') {
    return { ok: false, stage: 'param', message: 'client 不支持 getRawJson' };
  }
  const r = await client.getRawJson(u.url, { timeout: 12000 });
  if (!r || !r.ok) {
    return { ok: false, stage: r ? r.stage : 'transport', message: (r && r.message) || '字幕下载失败' };
  }
  const parsed = parseSubtitleBody(r.data);
  if (!parsed.ok) return { ok: false, stage: 'parse', message: parsed.message };
  return { ok: true, cues: parsed.cues, count: parsed.count, host: u.host };
}
