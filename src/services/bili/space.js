// UP 主空间（作者主页）：名片资料 + 投稿视频列表 + 关注/取消关注
// 事实来源：bilibili-API-collect 契约
//
// 读  GET  /x/web-interface/card?mid=<mid>&photo=false
//          → data.card.{mid, name, face, sign, level_info, official_verify}
//            data.{following, archive_count, follower, like_num}
//          （无需 WBI，匿名/登录均可；登录态自动返回 following 是否已关注）
//
// 读  GET  /x/space/wbi/arc/search  （WBI 签名：mid, ps, pn, order, tid=0, keyword=''）
//          order: 'pubdate'(最新发布) | 'click'(最多播放) | 'stow'(最多收藏)
//          → data.list.vlist[] + data.page.{pn, ps, count}
//
// 写  POST /x/relation/modify  （form + Cookie + csrf=bili_jct）
//          fid=<mid>&act=<1关注|2取消关注>&re_src=11&csrf=<bili_jct>
//          成功 {code:0}；-101 未登录 / -111 csrf / 22001 不能关注自己 / 22014 已关注
//
// 纯函数解析 + client 注入，test/run.js 可无网单测。
// 日志卫生：不记 Cookie / csrf，只记 mid、页码、条数、状态码。

import { buildSignedQuery } from './wbi.js';
import { httpGetTextNative } from '../net.js';
import { normalizeImageUrl } from '../imgurl.js';
import { parseDuration } from '../feed.js';

export const SPACE_CARD_URL = '/x/web-interface/card';
export const SPACE_ARC_URL = '/x/space/wbi/arc/search';
export const HISTORY_CURSOR_URL = '/x/web-interface/history/cursor';
export const HISTORY_REPORT_URL = '/x/v2/history/report';
export const RELATION_MODIFY_URL = '/x/relation/modify';
export const SPACE_PAGE_SIZE = 20;
export const HISTORY_PAGE_SIZE = 20;
export const HISTORY_REPORT_INTERVAL_MS = 15000;
// B 站 /x/space/wbi/arc/search 对短间隔连发会触发 openresty 412 风控（真机/Node 对拍实测 <1.5s 必 412，2.2s 稳定 200）
export const SPACE_MIN_INTERVAL_MS = 2200;
export const SPACE_RETRY_DELAYS = [2400, 4000];

export function isSpaceRateLimited(res) {
  if (!res || res.ok) return false;
  if (res.status === 412 || res.code === -412 || res.code === -509 || res.code === -352) return true;
  const msg = String(res.message || '');
  return /\b412\b/.test(msg);
}

export const SPACE_ORDERS = [
  { id: 'pubdate', label: '最新发布' },
  { id: 'click', label: '最多播放' },
  { id: 'stow', label: '最多收藏' }
];

export const MY_SPACE_ORDERS = [
  { id: 'pubdate', label: '最新发布' },
  { id: 'click', label: '最多播放' },
  { id: 'history', label: '观看历史' },
  { id: 'stow', label: '最多收藏' }
];

const BV_RE = /^BV[0-9A-Za-z]{10}$/;

function fail(stage, message, code) {
  return { ok: false, stage: stage, code: code, message: message };
}

function posInt(v) {
  const n = Math.floor(Number(v) || 0);
  return isFinite(n) && n > 0 ? n : 0;
}

function cleanStr(v) {
  return typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim() : '';
}

export function normalizeOrder(order) {
  if (order === 'click' || order === 'stow') return order;
  return 'pubdate';
}

// /x/web-interface/card 响应 → {ok, mid, name, face, sign, level, follower, following, archiveCount, likeNum, official}
export function parseSpaceCard(res) {
  if (!res || res.ok === false) {
    return fail(res ? res.stage : 'transport', (res && res.message) || '作者资料获取失败', res ? res.code : undefined);
  }
  const d = res.data || {};
  const c = d.card || {};
  const mid = posInt(c.mid);
  if (!mid) {
    return fail('parse', '作者资料缺少 mid');
  }
  const lv = c.level_info || {};
  const off = c.official_verify || c.Official || {};
  return {
    ok: true,
    mid: mid,
    name: cleanStr(c.name) || ('UP ' + mid),
    face: normalizeImageUrl(c.face || ''),
    sign: cleanStr(c.sign),
    level: posInt(lv.current_level),
    follower: Math.max(0, Math.floor(Number(d.follower != null ? d.follower : c.fans) || 0)),
    following: d.following === true,
    archiveCount: Math.max(0, Math.floor(Number(d.archive_count) || 0)),
    likeNum: Math.max(0, Math.floor(Number(d.like_num) || 0)),
    official: cleanStr(off.desc || off.title)
  };
}

export function fetchSpaceCard(client, mid) {
  const uid = posInt(mid);
  if (!uid) return Promise.resolve(fail('param', '缺少作者 ID'));
  return client.request(SPACE_CARD_URL, { mid: uid, photo: 'false' }, {}).then(parseSpaceCard);
}

// /x/space/wbi/arc/search 单条 vlist → 标准 VideoItem | null
export function normalizeSpaceVideo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const bvid = typeof raw.bvid === 'string' ? raw.bvid.trim() : '';
  if (!BV_RE.test(bvid)) return null;
  const playVal = Number(raw.play);
  return {
    kind: 'video',
    key: 'v:' + bvid,
    bvid: bvid,
    cid: 0,
    aid: posInt(raw.aid),
    title: cleanStr(raw.title) || '未命名',
    cover: normalizeImageUrl(raw.pic || ''),
    up: cleanStr(raw.author),
    upMid: posInt(raw.mid),
    durationSec: parseDuration(raw.length),
    view: isFinite(playVal) && playVal > 0 ? Math.floor(playVal) : 0,
    created: posInt(raw.created),
    source: 'space'
  };
}

// /x/space/wbi/arc/search 响应 → {ok, items, pn, total, noMore}
export function parseSpaceVideos(res, fallbackPn, fallbackPs) {
  if (!res || res.ok === false) {
    return fail(res ? res.stage : 'transport', (res && res.message) || '投稿列表获取失败', res ? res.code : undefined);
  }
  const d = res.data || {};
  const list = (d.list && Array.isArray(d.list.vlist)) ? d.list.vlist : [];
  const items = [];
  for (let i = 0; i < list.length; i++) {
    const it = normalizeSpaceVideo(list[i]);
    if (it) items.push(it);
  }
  const pg = d.page || {};
  const pn = posInt(pg.pn) || posInt(fallbackPn) || 1;
  const ps = posInt(pg.ps) || posInt(fallbackPs) || SPACE_PAGE_SIZE;
  const total = Math.max(0, Math.floor(Number(pg.count) || 0));
  const noMore = items.length === 0 || (total > 0 ? pn * ps >= total : items.length < ps);
  return {
    ok: true,
    items: items,
    pn: pn,
    total: total,
    noMore: noMore
  };
}

export function fetchSpaceVideos(client, mixinKey, mid, opts) {
  const uid = posInt(mid);
  if (!uid) return Promise.resolve(fail('param', '缺少作者 ID'));
  if (!/^[0-9a-f]{32}$/.test(String(mixinKey || ''))) {
    return Promise.resolve(fail('wbi', 'WBI 密钥无效'));
  }
  const o = opts || {};
  const pn = posInt(o.pn) || 1;
  const ps = posInt(o.ps) || SPACE_PAGE_SIZE;
  const order = normalizeOrder(o.order);
  const nowSec = typeof o.nowSec === 'number' ? o.nowSec : Math.floor(Date.now() / 1000);
  /* /x/space/wbi/arc/search 强校验浏览器指纹头与 dm_img 参数：
   * 实机直连 jsapi.http 瘦头会吃 HTTP 412，需走 native libcurl（httpGetTextNative）
   * 并附带 space.bilibili.com Origin/Referer 与标准 dm_img_* 字段（同 article.js 方案）。 */
  const query = buildSignedQuery(
    {
      mid: uid,
      ps: ps,
      tid: 0,
      pn: pn,
      keyword: '',
      order: order,
      platform: 'web',
      web_location: 1550101,
      order_avoided: 'true',
      dm_img_list: '[]',
      dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
      dm_cover_img_str: 'QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwIERpcmVjdDNEMTEgdnNfNV8wIHBzXzVfMCwgRDNEMTEpR29vZ2xlIEluYy4gKEludGVsKQ',
      dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}'
    },
    mixinKey,
    nowSec
  );
  const base = typeof client.getHeaders === 'function' ? client.getHeaders() : {};
  const headers = Object.assign({}, base, {
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Origin: 'https://space.bilibili.com',
    Referer: 'https://space.bilibili.com/' + uid + '/video',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-site'
  });
  return client
    .request(SPACE_ARC_URL, query, {
      get: function (url, ro) {
        return httpGetTextNative(url, { headers: headers, timeout: ro && ro.timeout });
      }
    })
    .then((res) => parseSpaceVideos(res, pn, ps));
}

function relationMessage(code, fallback) {
  switch (code) {
    case -101:
      return '请先在「我的」扫码登录后再关注';
    case -111:
      return '登录校验失败（csrf），请重新登录';
    case 22001:
      return '不能对自己执行关注操作';
    case 22002:
      return '因对方隐私设置，暂时无法关注';
    case 22009:
      return '已达到关注上限';
    case 22013:
      return '该账号已注销';
    case 22014:
      return '已经关注了该作者';
    case 40061:
      return '该用户不存在';
    case -412:
      return '操作太频繁，已被风控拦截，稍后再试';
    case -509:
      return '接口限流（-509），稍后再试';
    default:
      return fallback || '操作失败';
  }
}

// 云端观看历史单条（/x/web-interface/history/cursor）→ 标准 VideoItem | null
export function normalizeHistoryVideo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const h = raw.history && typeof raw.history === 'object' ? raw.history : {};
  const bvid = typeof h.bvid === 'string' ? h.bvid.trim() : (typeof raw.bvid === 'string' ? raw.bvid.trim() : '');
  if (!BV_RE.test(bvid)) return null;
  const dur = Number(raw.duration);
  const prog = Number(raw.progress);
  return {
    kind: 'video',
    key: 'v:' + bvid,
    bvid: bvid,
    cid: posInt(h.cid),
    aid: posInt(h.oid),
    title: cleanStr(raw.title) || '未命名',
    cover: normalizeImageUrl(raw.cover || ''),
    up: cleanStr(raw.author_name),
    upMid: posInt(raw.author_mid),
    durationSec: isFinite(dur) && dur > 0 ? Math.floor(dur) : 0,
    view: 0,
    viewAt: posInt(raw.view_at),
    progress: isFinite(prog) ? Math.floor(prog) : 0,
    source: 'cloud-history'
  };
}

// /x/web-interface/history/cursor 响应 → {ok, items, cursor, noMore}
export function parseCloudHistory(res) {
  if (res && typeof res.code === 'number' && res.code === -101) {
    return fail('unauthorized', '请先扫码登录后查看观看历史', -101);
  }
  if (!res || res.ok === false) {
    return fail(
      res ? res.stage : 'transport',
      (res && res.message) || '观看历史获取失败',
      res ? res.code : undefined
    );
  }
  const d = res.data || {};
  const list = Array.isArray(d.list) ? d.list : [];
  const items = [];
  for (let i = 0; i < list.length; i++) {
    const it = normalizeHistoryVideo(list[i]);
    if (it) items.push(it);
  }
  const c = d.cursor && typeof d.cursor === 'object' ? d.cursor : {};
  const nextCursor = {
    max: posInt(c.max),
    viewAt: posInt(c.view_at),
    business: cleanStr(c.business)
  };
  const noMore = list.length === 0 || !(nextCursor.max > 0 && nextCursor.viewAt > 0);
  return {
    ok: true,
    items: items,
    cursor: nextCursor,
    noMore: noMore
  };
}

export function fetchCloudHistory(client, opts) {
  const o = opts || {};
  const ps = posInt(o.ps) || HISTORY_PAGE_SIZE;
  const query = {
    type: o.type ? String(o.type) : 'archive',
    ps: ps
  };
  if (posInt(o.viewAt) > 0) {
    query.max = posInt(o.max);
    query.view_at = posInt(o.viewAt);
    if (o.business) query.business = String(o.business);
  }
  return client.request(HISTORY_CURSOR_URL, query, {}).then(parseCloudHistory);
}

// 上报观看进度至云端观看历史：POST /x/v2/history/report（form + Cookie + csrf=bili_jct）
// aid/cid 必填；progress 单位为秒（>=0；已播完可用 -1）
export function reportHistory(client, opts) {
  const o = opts || {};
  const aid = posInt(o.aid);
  const cid = posInt(o.cid);
  const csrf = o.csrf ? String(o.csrf) : '';
  if (!aid || !cid) return Promise.resolve(fail('param', '缺少稿件或分P ID'));
  if (!csrf) return Promise.resolve(fail('param', '需要登录'));
  const rawProg = Number(o.progress);
  const progress = rawProg === -1 ? -1 : (isFinite(rawProg) && rawProg > 0 ? Math.floor(rawProg) : 0);
  const platform = o.platform ? String(o.platform) : 'android';
  const form =
    'aid=' + aid +
    '&cid=' + cid +
    '&progress=' + progress +
    '&platform=' + encodeURIComponent(platform) +
    '&csrf=' + encodeURIComponent(csrf);
  return client.postForm(HISTORY_REPORT_URL, form, { acceptCodes: [0] }).then((res) => {
    if (!res || res.ok === false) {
      const code = res ? res.code : undefined;
      return fail(res ? res.stage : 'transport', (res && res.message) || '观看历史同步失败', code);
    }
    return { ok: true, aid: aid, cid: cid, progress: progress };
  });
}

// 关注 / 取消关注 → {ok:true, following} | {ok:false, stage, code?, message}
// on=true → act=1 关注；on=false → act=2 取消关注
export function modifyRelation(client, opts) {
  const o = opts || {};
  const fid = posInt(o.fid || o.mid);
  const csrf = o.csrf ? String(o.csrf) : '';
  if (!fid) return Promise.resolve(fail('param', '缺少作者 ID'));
  if (!csrf) return Promise.resolve(fail('param', '请先在「我的」扫码登录后再关注'));
  const on = !!o.on;
  const form =
    'fid=' + fid +
    '&act=' + (on ? 1 : 2) +
    '&re_src=11' +
    '&csrf=' + encodeURIComponent(csrf);
  return client.postForm(RELATION_MODIFY_URL, form, { acceptCodes: [0] }).then((res) => {
    if (!res || res.ok === false) {
      const code = res ? res.code : undefined;
      return fail(res ? res.stage : 'transport', relationMessage(code, res && res.message), code);
    }
    return { ok: true, following: on };
  });
}
