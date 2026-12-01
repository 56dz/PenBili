// 评论（读 + 写）
// 事实来源：api-mock/fixtures/reply.json（开发机 2026-09-24 真响应）+ xieren58/bilibili-API-collect 契约。
//
// 读 GET /x/v2/reply?type=&oid=<oid>&pn=&ps=10&sort=2   （匿名可用，实测 code:0）
//   type 契约（2026-10-04 探针实测）：**1=视频 12=专栏图文**（17 实测 -404，勿用）
//   data.replies[]: {rpid, mid, ctime, like, rcount,
//                    member:{uname, face}, content:{message}}   ← message 为纯文本（emoji 为 [文字] 形态）
//   视图条目多一个 avatar = normalizeImageUrl(member.face)：face 落在 i0.hdslb.com，
//   设备解析不了那个域（见 imgurl.js 头注），不归一就是灰块。
//   data.page: {num, size, count, acount}   ← pn/ps 翻页（非 cursor 模式）
//   sort=2 热门排序；主楼每页 10 条（scroller 滑动浏览）、子楼每页 20 条（行内展开）。
//   （闪烁根因修复在根容器 page-live 透明——见 base.less，滚动回滚保留）。
//
// 写 POST https://api.bilibili.com/x/v2/reply/add   （form + Cookie + csrf=bili_jct）
//   参数: oid=<oid> type=<1|12> message=<文本> csrf=<bili_jct> platform=web
//   成功 {code:0, data:{rpid}}；-101 未登录 / -111 csrf 不符 / -412 风控。
//   无 w_rid（web 表单契约）；若真机被要求签名，按 code 升级为 wbi（回退计划已注释在 client 侧）。
//   通过 client.postForm 走 native httpjson（原样 form body；jsapi POST 会二次 JSON 化不可用）。
//
// 点赞 POST https://api.bilibili.com/x/v2/reply/action  （form + Cookie + csrf=bili_jct）
//   参数: oid=<oid> type=<1|12> rpid=<被赞评论> action=<1 点赞 | 0 取消赞>
//   成功 {code:0}；-101 未登录 / -111 csrf 不符 / -404 评论不存在 /
//        12002 评论已删除 / 12009 被对方拉黑 / -412 风控。
//   注意与视频点赞是**两套接口**：视频走 archive/like 的 aid + like(1|2)（见 action.js），
//   评论走这里的 rpid + action(1|0)，参数名和取值都不同，别混用。
//   匿名端点：未登录必 -101，所以页面侧先看 csrf 再发请求（省一次白跑）。
//
// 日志卫生：只记条数/状态码，不记评论内容；cookie / csrf 一律不进日志。

import { normalizeImageUrl } from '../imgurl.js';

export const REPLY_PAGE_SIZE = 10; /* 主楼每页（滑动浏览） */
export const CHILD_PS = 20; /* 子楼每页（行内展开） */
export const REPLY_ADD_URL = 'https://api.bilibili.com/x/v2/reply/add';
export const REPLY_ACTION_URL = 'https://api.bilibili.com/x/v2/reply/action';

// 评论类型收敛：仅放行实测可用的 1（视频）/ 12（专栏图文）；其余回落 1
export function replyType(t) {
  return t === 12 || t === 17 ? (t === 17 ? 12 : t) : 1;
}

// 原始回复 → 视图条目 | null（缺 rpid/content 丢弃）
export function normalizeReply(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rpid = Number(raw.rpid || raw.rpid_str) || 0;
  if (!(rpid > 0)) return null;
  const m = raw.member || {};
  const c = raw.content || {};
  const msg = typeof c.message === 'string' ? c.message.trim() : '';
  if (!msg) return null;
  const midRaw = Number(raw.mid || raw.mid_str || m.mid) || 0;
  const mid = isFinite(midRaw) && midRaw > 0 ? Math.floor(midRaw) : 0;
  return {
    rpid: rpid,
    mid: mid,
    name: typeof m.uname === 'string' && m.uname ? m.uname : '用户' + (mid || ''),
    /* 头像：真机实测 /x/v2/reply 的 member 里字段名是 **avatar**（不是 face），
     * 取错字段 → 头像恒为空、v-if 直接不渲染（3.5.32 真机截图里评论没有头像就是这个原因）。
     * face 作为旧字段兜底，两者都缺时 normalizeImageUrl 会把非字符串兜成 ''（纯函数，不抛）。 */
    avatar: normalizeImageUrl(m.avatar || m.face),
    message: msg,
    likes: Number(raw.like) || 0,
    /* 本人是否已赞：B 站 reply 里是 action 字段（0=未赞 1=已赞，fixture
     * api-mock/fixtures/reply.json 每条都带 "action": 0 实测）。
     * 匿名请求恒为 0 —— 未登录时图标就是灰的，这与事实一致，不需要额外分支。 */
    liked: Number(raw.action) === 1,
    ctime: Number(raw.ctime) || 0,
    rcount: Number(raw.rcount) || 0
  };
}

// x/v2/reply 响应 → {ok, items, page, count, pn, noMore} | {ok:false, stage, code?, message}
export function parseReplies(res) {
  if (!res || res.ok === false) {
    return {
      ok: false,
      stage: res ? res.stage : 'transport',
      code: res ? res.code : undefined,
      message: (res && res.message) || '评论请求失败'
    };
  }
  const d = res.data || {};
  const list = d.replies || [];
  const items = [];
  list.forEach((raw) => {
    const it = normalizeReply(raw);
    if (it) items.push(it);
  });
  const pg = d.page || {};
  const pn = Number(pg.num) || 1;
  const size = Number(pg.size) || REPLY_PAGE_SIZE;
  const count = Number(pg.count) || 0;
  const shown = pn * size;
  return {
    ok: true,
    items: items,
    pn: pn,
    count: count,
    noMore: items.length === 0 || shown >= count
  };
}

// 读一页评论 → 同上 | {ok:false, stage, message}
// type: 评论区类型（B 站评论区契约）：1=视频 12=专栏图文（图文复用同族接口）
export function fetchReplies(client, oid, pn, type) {
  const page = Math.max(1, Math.floor(Number(pn) || 1));
  const res = client.request('/x/v2/reply', {
    type: replyType(type),
    oid: Math.floor(Number(oid) || 0),
    pn: page,
    ps: REPLY_PAGE_SIZE,
    sort: 2
  });
  return res.then(parseReplies);
}

// 写评论（form 串：csrf=bili_jct，全部 URL 编码）→ {ok, rpid} | {ok:false, stage, code?, message}
export function addReply(client, oid, message, csrf, type) {
  const oidNum = Math.floor(Number(oid) || 0);
  const text = String(message == null ? '' : message).trim();
  if (!(oidNum > 0)) return Promise.resolve({ ok: false, stage: 'param', message: '缺少稿件 id' });
  if (!text) return Promise.resolve({ ok: false, stage: 'param', message: '评论内容为空' });
  if (text.length > 1000) return Promise.resolve({ ok: false, stage: 'param', message: '评论超长（>1000）' });
  if (!csrf) return Promise.resolve({ ok: false, stage: 'param', message: '缺少 csrf（需要登录）' });
  const form =
    'oid=' + oidNum +
    '&type=' + replyType(type) +
    '&message=' + encodeURIComponent(text) +
    '&csrf=' + encodeURIComponent(csrf) +
    '&platform=web';
  return client.postForm(REPLY_ADD_URL, form, { acceptCodes: [0] }).then((res) => {
    if (!res || res.ok === false) {
      return {
        ok: false,
        stage: res ? res.stage : 'transport',
        code: res ? res.code : undefined,
        message: (res && res.message) || '发送失败'
      };
    }
    const rpid = Number(res.data && res.data.rpid) || 0;
    if (!(rpid > 0)) return { ok: false, stage: 'parse', message: '响应缺少 rpid' };
    return { ok: true, rpid: rpid };
  });
}

// 子楼读取 GET /x/v2/reply/reply?oid=&type=&root=<主楼rpid>&pn=&ps=20
//   响应结构与主接口同构（data.replies + data.page）→ 复用 parseReplies；
//   root=被展开评论的 rpid；匿名可用（与主接口同族）。
export function fetchSubReplies(client, oid, rootRpid, pn, type) {
  const page = Math.max(1, Math.floor(Number(pn) || 1));
  const root = Math.floor(Number(rootRpid) || 0);
  if (!(root > 0)) return Promise.resolve({ ok: false, stage: 'param', message: '缺少 root rpid' });
  const res = client.request('/x/v2/reply/reply', {
    type: replyType(type),
    oid: Math.floor(Number(oid) || 0),
    root: root,
    pn: page,
    ps: CHILD_PS
  });
  return res.then(parseReplies);
}

/* 评论点赞接口的业务码 → 人话。
 * client 的 describeBiliCode 只收录了 -101/-404/-412 等通用码，-111/12002/12009
 * 这三个评论专属码不在其中（会退化成「B站 code=12002」），所以这里自己翻一层。
 * 注意 -101 在通用表里写作「未登录（匿名可用，属正常）」—— 对点赞来说这句是废话
 * （用户点按钮就是想赞），覆盖成「请先登录」。
 * 未收录的码返回 null，由调用方回落成接口给的原话。 */
function replyActionMessage(code, fallback) {
  switch (code) {
    case -101:
      return '请先在「我的」扫码登录后再点赞';
    case -111:
      return '登录状态校验失败（csrf），请退出重扫二维码登录';
    case -404:
      return '这条评论不存在（可能已被删除）';
    case 12002:
      return '评论已删除';
    case 12009:
      return '对方设置了不允许评论点赞（已拉黑）';
    case -412:
      return '点赞太频繁，已被风控拦截，稍后再试';
    case -509:
      return '接口限流（-509），稍后再试';
    default:
      return fallback || null;
  }
}

// 评论点赞/取消赞 → {ok:true, liked} | {ok:false, stage, code?, message}
//   on=true → action=1 点赞；on=false → action=0 取消
//   rpid 是被点的那条评论（主楼或子楼都行，B 站按 rpid 定位，不必区分 root）。
//   type 走 replyType()：视频 1 / 图文 12（17 自动收敛到 12）。
export function setReplyLike(client, opts) {
  const o = opts || {};
  const oidNum = Math.floor(Number(o.oid) || 0);
  const rpidNum = Math.floor(Number(o.rpid) || 0);
  const csrf = o.csrf ? String(o.csrf) : '';
  if (!(oidNum > 0)) return Promise.resolve({ ok: false, stage: 'param', message: '缺少稿件 id' });
  if (!(rpidNum > 0)) return Promise.resolve({ ok: false, stage: 'param', message: '缺少评论 id' });
  if (!csrf) return Promise.resolve({ ok: false, stage: 'param', message: '缺少 csrf（需要登录）' });
  const on = !!o.on;
  const form =
    'oid=' + oidNum +
    '&type=' + replyType(o.type) +
    '&rpid=' + rpidNum +
    '&action=' + (on ? 1 : 0) +
    '&csrf=' + encodeURIComponent(csrf);
  /* acceptCodes 不放行任何业务码：点赞只有成功/失败两个态，没有「成功但带码」
   * 的中间态（对比 fetchViewState 那种要回读 like 状态的读接口才需要放行）。 */
  return client.postForm(REPLY_ACTION_URL, form, { acceptCodes: [0] }).then((res) => {
    if (!res || res.ok === false) {
      const code = res ? res.code : undefined;
      return {
        ok: false,
        stage: res ? res.stage : 'transport',
        code: code,
        message: replyActionMessage(code, res && res.message) || '点赞失败'
      };
    }
    return { ok: true, liked: on };
  });
}
