// 播放页「悬浮控件」的分段几何与交互度量（纯函数，Node 可单测）
//
// ==================== 参考实现（来源标注，3.5.34 补） ====================
// 下文注释里反复出现的「参考系统播放器」指的是这两个对照物，不是本仓代码：
//   - B 站 Android 客户端播放页（用户提供的 3 张截图）：观感与交互语义的来源；
//   - zuorn/bilibili-client（MIT，Tauri 桌面客户端）的控制条样式表：
//     本文引用的控件常量（bottom-bar 55px、time-current 42、time-total 68、
//     video-seekbar）与 seekbar 参数（activeColor / trackSize / handleSize）出自它。
// 参照的**只有尺寸、色值与显隐语义**；本文所有几何函数（seekMetrics / ctrlMetrics /
// barMetrics / bandBox / trackRatioFromX）都是本项目按 X6 Pro 的 960x266 视口自写的，
// 没有复制任何上游实现。第三方清单见仓库根目录 THIRD-PARTY-NOTICES.md。
//
// ==================== 3.5.6 第二十四轮：控制条改成「浮在画面上」 ====================
// 前二十三轮一直按「KMS overlay 平面 zpos 高于 Falcon UI，UI 像素压不到画面上」
// 来设计：控制条必须从视频矩形里**让出** 32px。用户反复指出参考系统播放器
// 不是这么做的 —— 它的 bottom-bar 带 `linear-gradient(to top,
// rgba(0,0,0,0.8), transparent)` 背景，明显是准备透出背后画面的；而它的
// `calculateNativeVideoRect` 给 kmssink 的矩形也是**到屏幕底部**的。
//
// 这一轮按参考系统播放器还原，几何上只改一件事：
//
//     视频矩形 = 中列全高 − 顶部条 − 字幕带        （不再扣控制条）
//     DOM     = 视频洞(全高−32−18) + 字幕带(18) + 控制条(32)   （一个像素都不动）
//
// 也就是说 **DOM 完全不重叠**，控制条仍然占真实的 32px；只是 native 的视频
// 平面多画了 32 行到控制条底下。控制条背景是半透明的，那 32 行画面会透出来
// —— 这正是参考系统播放器"进度条盖住视频、背景虚化"的观感。
//
// 这么做的前提是 UI 层能被合成到视频平面**之上**（否则控制条会被画面盖死）。
// X7 Pro 的合成层是 Cluster/Esmart0 组，与 X6 Pro 的排布不同；真机若出现
// "视频正常但控制条整条不见了"，把 device_profile.js 里 X7P.barOverlay 改成
// false 重新打包即可回到旧的分段扣减（没有 storage 开关，避免残留覆盖值）。
// ==================================================================================
//
// 交互语义（用户要求）：
//   · 播放后显示顶部标题（悬浮文字）+ 底部控制条；
//   · 单击画面空白处收起整套控件 —— top 与 bar 归零，视频洞吃掉这两段，
//     字幕带留在最底部（正好是控制条原来的位置）；
//   · 再点一次（或重新播放）控件出现 —— 字幕带上移，让位给控制条；
//   · 暂停时强制显示控件，顶部条变成暂停标记（中间大图标压不到画面上，
//     见上面的设备约束，只能落在画面正上方这条 UI 带里）。
//
// ==================== 3.5.6 第十轮：页面不再使用"动态四段" ====================
// 上面这套「cc 带随字幕出现/消失、top/bar 随控件显隐归零」在 X7 Pro 上是**错的**：
// sw_scale=1 时管线里插了 `videoscale ! video/x-raw,width=<rect.w>,height=<rect.h>`，
// 输出 caps 在 OPEN 那一刻按 g_w.rect 定死。播放中只改 render-rectangle，
// kmssink 拿到的是旧尺寸 buffer 却要往新矩形里贴 —— 真机第十轮照片里
// 「点一下隐藏进度条，画面变宽却被推到下半屏、底部被裁」就是这么来的。
//
// 页面现在**恒定**按 `chrome: true / cc: false` 调 planBands：
//   · 顶栏与控制条那两段像素永远让出来，控件隐藏只是把内容换成纯黑；
//   · 字幕改由顶栏那 18px 单行承载，不再有独立 cc 带；
//   · 全屏态 barH 传 0 让画面段变大，且**只有进/出全屏**才下发 setVideoRect，
//     native 会走一次管线重建让 caps 重算（见 session.c 的 PB2_CMD_SET_RECT）。
// planBands 本身仍保留完整四段能力与压缩逻辑（单测守护、其它机型可用），
// 只是主页不再把 ui.chrome / ccActive 的动态值喂给它。
//
// ================================ 全屏（3.5.6 第七轮） ================================
// 参考系统播放器：独立播放页与详情页内嵌播放器都提供「全屏」动作
// （动作行里是 `循环 / 夜间 / 旋转 / 全屏 / 选择分P`）。
// 它那边的"全屏"是**把周围的 UI 让出去**，不是换管线 —— 和本项目的约束正好同构：
//
//   普通态：left(208) + mid(457) + right(271) = 936
//   全屏态：视频洞独占 936，左右列让位，顶栏/控制条自动收起
//
// 但这里有一笔必须写清楚的账：视口 936x280 是 **3.34:1**，16:9 内容在这么宽的屏上
// **永远是高度受限**（fit 后 498x280 就已经贴满上下沿）。所以：
//
//   · 普通态（控件收起）中列 457x252 → 画面 448x252
//   · 全屏态（无字幕带）    936x280 → 画面 498x280   ← 面积 +23%
//   · 全屏态（保留 28px 底部字幕带）936x252 → 画面 448x252  ← 和普通态**一模一样**
//
// 也就是说：全屏态若照搬"字幕带占底部 28px"，用户在 16:9 稿件上会看到"画面没变大"。
// 因此全屏态的字幕**改由顶栏那条 18px 承载**（`ccInTop`）：控件收起时那条带子就是
// 字幕行，控件展开时它变回 标题/按钮。代价是字幕跑到画面上方，收益是 498x280。
// 这条权衡写在 docs/player-chrome.md §5，改之前先读。
// ==============================================================================

/* 顶部悬浮条高度：一行 10px 标题 + 上下留白。18 是「能看清又不心疼」的折中：
 * 它从视频洞里扣，扣多了画面明显变小（16:9 在中列里本来就是高度受限的）。 */
export const CHROME_TOP_H = 18;
/* 字幕带高度：单行 12px 字号 + 上下各 3 = 18。
 *
 * 【3.5.6 第十四轮】从 28（两行）收成 18（一行），因为**顶栏被删掉了**：
 * 用户在 3.34:1 的小屏上要求「视频占满、进度条别占地方」，那 18px 的标题栏
 * 就是最该省的一段（标题左列已经有一份）。字幕于是回到独立的一条带子，
 * 但只给一行的高度 —— 两行会把画面再压掉 10px。
 * 字幕带只在「字幕开着且真有句子」时存在（ccActive），默认（未登录无字幕）
 * 视频洞就是 250 高，16:9 能到 444x250，比原来 409x230 大 21%。 */
export const CC_BAND_H = 18;
/* 视频洞的最小高度：再怎么挤也要留 80（16:9 的 142x80 仍然能看）。
 * 只有视口极小的机型才会触发下面的"逐段压缩"，正常 266/280 视口碰不到。 */
export const CHROME_MIN_VIDEO = 80;
/* 加载动画节拍（ms）：QuickJS 里跑 setInterval，120ms 一帧既够顺也不心疼 CPU。 */
export const CHROME_LOAD_MS = 120;
/* 控件自动收起的静默时长（ms）。用户明确要求「5 秒没操作就隐藏」。
 *
 * 【3.5.10】以前只在全屏态生效，理由是「普通态收起控件会让中列画面变大、像 bug」。
 * 但视频矩形与 DOM 挖洞现在严格同源（见 bandBox / videoReserve），收起控件
 * **不会**让画面变大 —— 矩形只由 bands 决定，与 chrome 显隐无关
 * （applyVideoGeometry 对非 cc 原因一律跳过）。所以普通态也可以放心收起了。 */
export const AUTO_HIDE_MS = 5000;

/* 底部控制条各槽位宽度（逻辑像素）。轨道宽 = 中列宽 - 其它所有槽位，
 * 由 barMetrics() 算出来**同一份数字**喂给 DOM 和命中测试 —— 以前 seek 比例靠
 * .seek 的 453 写死，布局一改就静默错位（defect-inventory P1-14）。
 *
 * 【3.5.6 第九轮：为什么 pad 归零】
 * 真机反馈「没有全屏按钮」。根因是**宽度被算了两次**：.chrome-bar 在 CSS 里
 * 有 padding-left/right: 8px，barMetrics 又扣了 BAR_PAD_X*2 = 16。如果 falcon 的
 * width 含 padding（border-box），160+16 就白扣一遍，控制条里第 6 个槽位（全屏键）
 * 正好被挤出可视区 —— 它还在 DOM 里、能点，但看不见。
 * falcon 的盒模型没有官方保证，与其赌，不如让「子元素之和 === 容器宽」在两种
 * 盒模型下都成立：CSS 取消 padding，这里 pad 也归零。留白改由控件自身的内边距
 * 提供（.cb-play 是 30 的圆，图标 20 居中，观感上已经有边距）。
 * 单测 `pad*2 + play + time*2 + ... + track === midW` 继续守着这条守恒。 */
export const BAR_PAD_X = 0;
export const BAR_PLAY_W = 30;
/* 【3.5.6 第十六轮】时间格 40 → 42：参考系统播放器的 `time-current` 是 42 宽
 * （控件常量：bottom-bar 55px / play-btn / 42px / time-current / 68px /
 * time-total / video-seekbar）。它的 time-total 是 68，
 * 但那是因为它写 `02:29 / 1:32:10` 带毫秒位；我们只画 mm:ss，42 够用。
 * 两格各 +2px，轨道少 4px —— 换来 "00:00" 不再贴边。 */
export const BAR_TIME_W = 42;
export const BAR_CC_W = 30;
export const BAR_FS_W = 30;
/* 【3.5.6 第十六轮】进度条滑块直径。参考系统播放器的 seekbar 参数：
 * activeColor=#FF6699、trackSize、handleSize、handleColor=#fff，
 * 轨道色是 `rgba(255,255,255,0.3)`。
 * 实测参考系统播放器截图：轨道 ≈4px、滑块 ≈12px。我们原来是 10px 粗槽 + 16px 大圆点，
 * 在黑底上像"一条挖出来的槽"；改成 4/12 之后才像参考系统播放器那样"浮在黑上的一条细线"。
 * 填充宽必须扣掉这个直径，否则滑块顶出轨道右缘。 */
export const SEEK_KNOB_W = 12;
/* ---------------------------------------------------------------
 * 原生 <seekbar> 的控件参数。设备 libfalcon.so 里这套控件是
 * JQuick::WXExternalSlider（greenui::ExternalSlider 的 holder），属性 setter
 * 齐全：setMinValue / setMaxValue / setStep / setIsDisable /
 * setChangingListener / setChangeListener —— 拖动由 C++ 直接消费
 * MotionEvent 并重绘，JS 只在 changing（拖动中）与 change（松手）两个
 * 回调里拿到数值。
 *
 * 用它的理由很具体：DOM 拼出来的进度条在真机上不跟手 —— falcon 的
 * touchmove 在快速滑动时会被丢弃（实测从 x=100 拖到 x=420 只收到第 16 步），
 * 手指位置和滑块位置天然对不上；原生控件不经过 JS 事件队列，没有这个损耗。
 *
 * 数值口径：min=0 / max=1000 / step=1，回调拿到 0..1000 的整数，
 * 除以 max 才是比例（见 seekRatioFromValue）。用千分位而不是毫秒，是因为
 * 1000 与片段时长解耦，直播/时长未知时控件也不会溢出。
 *
 * 色值与尺寸对齐参考系统播放器的 seekbar 参数：activeColor=#FF6699、
 * track=rgba(255,255,255,0.3)、handle=白、trackSize=4、handleSize=12。 */
export const SEEK_BAR_MAX = 1000;
export const SEEK_TRACK_PX = 4;
export const SEEK_HANDLE_PX = 12;
export const SEEK_ACTIVE_COLOR = '#FF6699';
export const SEEK_TRACK_COLOR = 'rgba(255,255,255,0.30)';
export const SEEK_HANDLE_COLOR = '#FFFFFF';
/* 返回键宽度：**只被全屏侧栏面板的 .cb-back 使用**，不再参与底部条槽位计算。
 * 【3.5.6 第十六轮】真机反馈「全屏模式下有两个退出按钮，左一个右一个」：
 * 底部条的 cb-back（左）与 cb-fs（右，全屏态文字也是「退出」）撞了名，
 * 而侧栏面板里本来就有自己的 cb-back。现在底部条不再有返回键 ——
 * 全屏退出只剩右侧那一个入口（面板的 cb-back，或侧栏不可用时的 cb-fs）。 */
export const BAR_BACK_W = 30;
/* 快退/快进 10 秒：原来在顶栏那 18px 里（-1m/-10s/+10s/+1m 四个）。顶栏删掉后
 * 只保留最有用的两个 ±10s，24 宽够笔尖点（30 高由控制条给）。 */
export const BAR_STEP_W = 24;
export const BAR_GAP = 3;

function num(v, dflt) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return isFinite(n) ? n : dflt;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/*
 * 分段方案。opts:
 *   totalH  中列总高（= 视口高）
 *   chrome  控件是否展开（直播恒 false，直播没有这些控件）
 *   cc      是否有字幕句（ccActive）
 *   live    直播态（无控件、无字幕带）
 *   full    全屏态（左右列让位，视频洞占满视口宽；字幕改由顶栏承载）
 *   topH / ccH / barH  覆盖默认高度（barH 传 L.seekH）
 * → { total, top, video, cc, bar, chrome, live, full, ccInTop }
 *
 * 恒等式：top + video + cc + bar === total（单测守护）。
 * 空间不够时按「字幕带 → 顶栏 → 控制条」的顺序压 —— 控制条是唯一能拖动/暂停的
 * 入口，最后才让；字幕带压到 0 只是少一行字，不影响操作。
 *
 * full 态的两处不同（见文件头 §全屏）：
 *   1. 不再有独立的底部字幕带（cc 恒 0），否则 16:9 内容在全屏里一点都不会变大；
 *   2. 需要字幕时把顶栏那 18px 征用为字幕行（ccInTop），控件收起也不归零。
 *      顶栏被挤成 0 时 ccInTop 跟着失效 —— 宁可没字幕，也不能让四段加起来超视口。
 */
export function planBands(opts) {
  const o = opts || {};
  const total = Math.max(CHROME_MIN_VIDEO, Math.round(num(o.totalH, 266)));
  const live = o.live === true;
  const full = o.full === true && !live;
  const chrome = o.chrome !== false && !live;
  const wantCc = o.cc === true && !live;
  /* 【3.5.6 第十四轮】顶栏删掉后，"字幕借顶栏"（ccInTop）已经没有载体：
   * 页面现在传 ccFull:true，全屏态也有自己的一条 18px 字幕带 —— 这样全屏与
   * 普通态在「有字幕 / 无字幕」两种情况下视频段高度完全相同，进出全屏连尺寸
   * 都不用改（caps 不用重算，也就不会压扁）。
   * ccFull 不传时保留老行为（ccInTop 借顶栏），给别的页面/单测用。 */
  const ccFull = o.ccFull === true;
  const ccOwn = wantCc && (!full || ccFull);
  let ccInTop = wantCc && full && !ccFull;
  let top = chrome ? Math.max(0, Math.round(num(o.topH, CHROME_TOP_H))) : 0;
  let bar = chrome ? Math.max(0, Math.round(num(o.barH, 0))) : 0;
  let cc = ccOwn ? Math.max(0, Math.round(num(o.ccH, CC_BAND_H))) : 0;

  /* 老路径（ccInTop）：全屏态控件收起时，顶栏那 18px 要靠字幕"挣"出来。 */
  if (ccInTop && top === 0) top = Math.max(0, Math.round(num(o.topH, CHROME_TOP_H)));

  let over = top + bar + cc + CHROME_MIN_VIDEO - total;
  if (over > 0) {
    const a = Math.min(cc, over);
    cc -= a;
    over -= a;
  }
  if (over > 0) {
    const b = Math.min(top, over);
    top -= b;
    over -= b;
  }
  if (over > 0) {
    bar = Math.max(0, bar - over);
    over = 0;
  }
  if (top === 0) ccInTop = false;
  const video = total - top - cc - bar;
  return {
    total: total, top: top, video: video, cc: cc, bar: bar,
    chrome: chrome, live: live, full: full, ccInTop: ccInTop
  };
}

/*
 * 分段 → native 的信箱盒子。area 是**中列**矩形（height 必须是中列总高，
 * 不是 videoArea.height —— 后者已经把进度条那 26px 扣掉了，混用会少 26px）。
 * 视频洞从 area.y + top 开始，高度扣掉 top / 字幕带。
 *
 * 【3.5.6 第二十四轮：控制条不再从矩形里扣】
 * 参考系统播放器的 bottom-bar 是 `linear-gradient(to top,
 * rgba(0,0,0,0.8), transparent)` **浮在画面上**的 —— 视频本身的显示区域没有
 * 因为控制条而缩短。这一轮照此还原：
 *
 *     render-rectangle 高度 = 中列全高 − 顶部条 − 字幕带
 *
 * 控制条那 32px 仍然占 DOM 的像素（它必须能点、能看清），但它盖住的是
 * **视频的最后 32 行**，而不是把画面顶上去。字幕带同理（18px 纯黑，字在上面）。
 *
 * 画面比例由 native 的 `videoscale add-borders=true` 保证（见 session.c）：
 * 矩形是什么比例都不影响内容比例，多出来的部分补黑边。所以这条路径对
 * 「矩形偶尔算错」是免疫的 —— 以前那种"盒子比例一变画面就扁"不会再发生。
 */
export function bandBox(area, bands) {
  const a = area || {};
  const b = bands || {};
  const h = Math.max(0, Math.round(num(a.height, 0)));
  const top = Math.max(0, Math.round(num(b.top, 0)));
  /* bar 不再参与扣减；保留字段是为了调用方不用改签名（也便于回退到旧布局）。 */
  const bottom = Math.max(0, Math.round(num(b.cc, 0)));
  return {
    x: Math.round(num(a.x, 0)),
    y: Math.round(num(a.y, 0)) + top,
    width: Math.max(0, Math.round(num(a.width, 0))),
    height: Math.max(CHROME_MIN_VIDEO, h - top - bottom)
  };
}

/*
 * 【3.5.11】底部进度条槽位 —— 只剩「当前时间 / 轨道 / 总时长」。
 *
 * 用户要求「视频下方只保留进度条本体」，播放键、±10s、字幕、全屏全部搬去
 * 左列（简介与点赞投币收藏之间）。所以这条带子从 5 槽降到 3 槽：
 *   fixed = 时间 x2 + 间隙 x2
 *   track = midW - fixed
 * track 仍是**唯一**的轨道宽度来源：原生 seekbar 的盒子宽就是它。
 */
export function seekMetrics(midW) {
  const mid = Math.max(120, Math.round(num(midW, 469)));
  const gaps = 2;
  const fixed = BAR_PAD_X * 2 + BAR_TIME_W * 2 + BAR_GAP * gaps;
  return {
    pad: BAR_PAD_X,
    time: BAR_TIME_W,
    track: Math.max(40, mid - fixed)
  };
}

/*
 * 【3.5.11】左列控制条槽位 —— 播放 / -10s / +10s / 字幕 / 全屏。
 *
 * 5 个方块 + 4 道间隙，竖排段高由 layout 的 play.ctrlH 给（266 上 34）。
 * `fits` 只是自检用：213 宽扣掉左右 6px padding 后要能放下 5x30+4x3=162。
 */
export function ctrlMetrics(leftW) {
  const w = Math.max(120, Math.round(num(leftW, 213)));
  const gaps = 4;
  const total = BAR_PLAY_W * 5 + BAR_GAP * gaps;
  return {
    play: BAR_PLAY_W,
    step: BAR_STEP_W,
    cc: BAR_CC_W,
    fs: BAR_FS_W,
    gaps: gaps,
    total: total,
    fits: total <= w - 12
  };
}

/*
 * 通用槽位计算（保留给全屏侧栏面板与单测的守恒校验）。
 * midW = 条宽，opts.cc/fs/back/step 决定要不要放对应按钮。
 * track 是**唯一**的轨道宽度来源：原生 seekbar 的盒子宽就是它。
 */
export function barMetrics(midW, opts) {
  const o = opts || {};
  const mid = Math.max(120, Math.round(num(midW, 469)));
  const ccOn = o.cc !== false;   // 默认给字幕按钮留位
  const fsOn = o.fs === true;    // 全屏键
  const backOn = o.back === true; // 返回键（仅全屏态）
  const steps = Math.max(0, Math.round(num(o.step, 0))); // ±10s 的个数（0 或 2）
  /* 子元素：(+返回) / 播放键 / 当前时间 / 轨道 / 总时长 / (-10s) / (+10s) /
   * (+字幕) / (+全屏)，间距 = 子元素数 - 1。 */
  const gaps = 3 + (ccOn ? 1 : 0) + (fsOn ? 1 : 0) +
    (backOn ? 1 : 0) + (steps > 0 ? steps : 0);
  const fixed = BAR_PAD_X * 2 + BAR_PLAY_W + BAR_TIME_W * 2 + BAR_GAP * gaps +
    (ccOn ? BAR_CC_W : 0) + (fsOn ? BAR_FS_W : 0) +
    (backOn ? BAR_BACK_W : 0) + steps * BAR_STEP_W;
  return {
    pad: BAR_PAD_X,
    play: BAR_PLAY_W,
    time: BAR_TIME_W,
    cc: ccOn ? BAR_CC_W : 0,
    fs: fsOn ? BAR_FS_W : 0,
    back: backOn ? BAR_BACK_W : 0,
    step: steps > 0 ? BAR_STEP_W : 0,
    steps: steps,
    track: Math.max(40, mid - fixed)
  };
}

/*
 * 轨道上的触点 → [0,1]。x 是**相对轨道元素**的 pageX（falcon 实测：
 * 在处理函数所在的元素内点 x=37 拿到的就是 37，不用减容器绝对坐标），
 * 所以这里不做任何 padding 补偿；越界钳到 0/1（快速拖动时触点会跑出轨道）。
 * 非数字返回 null —— 页面据此忽略这次触摸。
 */
export function trackRatioFromX(x, trackW) {
  const n = Number(x);
  if (!isFinite(n)) return null;
  const w = Number(trackW) > 0 ? Number(trackW) : 1;
  const r = n / w;
  if (!isFinite(r)) return null;
  return clamp(r, 0, 1);
}

/*
 * ±10s 的目标位置（绝对毫秒）。dur<=0（时长未知/直播）返回 0，调用方直接忽略。
 * 右端留 1s 余量：停在 dur 正好会触发 native 的"播完"，-1s 能稳定重播最后一帧。
 */
export function seekGoal(posMs, durMs, deltaMs) {
  const dur = Math.max(0, Math.round(num(durMs, 0)));
  if (!(dur > 0)) return 0;
  const pos = Math.max(0, Math.round(num(posMs, 0)));
  const delta = Math.round(num(deltaMs, 0));
  return clamp(pos + delta, 0, Math.max(0, dur - 1000));
}

/*
 * 原生 <seekbar> 回调参数 → 0..SEEK_BAR_MAX 的数值。取不到返回 null。
 *
 * 真机（X6 Pro，2026-11-22 实测）回调不是裸整数，而是 WX 风格的合成事件：
 *   {"detail":{"lvalue":0,"value":46},"type":"changing"}
 *   {"detail":{"lvalue":0,"value":1000},"type":"change"}
 * 早期实现直接 Number(参数)，对象一律 NaN → 每个回调都被当成非法值丢掉，
 * 现象是滑块被手指拖走、松手后又弹回原位（受控 value 把控件拉回来），
 * 且一行 seek 都不下发。所以这里先把事件拆开再取数。
 *
 * 三种形态都接受：number / 数字字符串 / {detail:{value}} 或 {value}。
 * lvalue 是另一条轴的刻度（横滑恒 0），不用。
 */
export function seekValueOf(arg) {
  if (typeof arg === 'number') return isFinite(arg) ? arg : null;
  if (typeof arg === 'string') {
    const n = Number(arg);
    return isFinite(n) ? n : null;
  }
  if (arg && typeof arg === 'object') {
    const d = arg.detail;
    if (d && typeof d === 'object' && d.value !== undefined) return seekValueOf(d.value);
    if (arg.value !== undefined) return seekValueOf(arg.value);
  }
  return null;
}

/*
 * 原生 <seekbar> 的 value（0..SEEK_BAR_MAX）→ [0,1] 比例。
 * 参数先过 seekValueOf 拆事件，非数字返回 null，页面据此忽略这次回调 ——
 * 与 trackRatioFromX 的约定一致，调用方不用分两套。
 */
export function seekRatioFromValue(value, max) {
  const n = seekValueOf(value);
  if (n == null) return null;
  const top = Number(max) > 0 ? Number(max) : SEEK_BAR_MAX;
  return clamp(n / top, 0, 1);
}

/*
 * 毫秒位置 → 原生 <seekbar> 的 value（0..SEEK_BAR_MAX 的整数）。
 *
 * 为什么不用毫秒直接当 value：控件要 min/max/step 三个整数，毫秒数在
 * 长视频上会到七位数（1000 万级），千分位是统一的刻度，片段长短都不溢出。
 * 时长为 0（未知/直播）返回 0 —— 进度条停在左端，不给控件发 NaN。
 * 拖动中用调用方传进来的本地落点，松手前不跟轮询打架。
 */
export function seekValueFromMs(posMs, durMs) {
  const dur = num(durMs, 0);
  if (!(dur > 0)) return 0;
  const pos = clamp(num(posMs, 0), 0, dur);
  return Math.round((pos / dur) * SEEK_BAR_MAX);
}

/*
 * 播放器时间码（毫秒 → "mm:ss" / "h:mm:ss"）。
 *
 * 为什么不复用 feed.formatDuration：那个函数对 0 返回**空串**（列表卡片上
 * "时长为 0 就别显示"是对的），但控制条里当前时间那一格必须一直有字。
 * 真机事故：视频刚起播 / 暂停在开头时 positionMs = 0 → 那格渲染成空白，
 * 用户看到的是「进度条卡在开头，时间也没了」，像是播放器没在走。
 * 负数（seek 后短暂出现的黑帧位置）按 0 处理。
 */
export function formatClock(ms) {
  const n = Math.max(0, Math.floor(num(ms, 0) / 1000));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  const p2 = (x) => (x < 10 ? '0' + x : String(x));
  return h > 0 ? h + ':' + p2(m) + ':' + p2(s) : p2(m) + ':' + p2(s);
}

/*
 * 加载动画帧（B 站那套「小电视 + 三个跳动的点」）。
 * tick 是 120ms 递增的帧号，返回值直接喂给模板：
 *   dot    高亮的点（0..2），每 2 帧换一个 = 240ms
 *   dx     电视屏幕里那道扫描条的横向偏移（-12..12，乒乓）
 */
const BAR_STEPS = [-12, -7, -2, 3, 8, 12, 8, 3, -2, -7];
export function loadingFrame(tick) {
  const t = Math.max(0, Math.floor(num(tick, 0)));
  return { dot: Math.floor(t / 2) % 3, dx: BAR_STEPS[t % BAR_STEPS.length] };
}

/* 控件该不该在「这个播放状态」出现。暂停/播完必须显示（暂停标记就在里面），
 * 播放中由用户点按决定，错误态显示（让用户能看到返回/再次点击）。 */
export function chromeForState(state) {
  if (state === 'paused' || state === 'ended' || state === 'error') return true;
  return null; // null = 保持用户当前选择
}

/*
 * 要不要开始"静默 5s 自动收起控件"的计时。三个条件缺一不可：
 *   chrome 控件本来就是收起的，没什么可收；
 *   busy   正在拖进度条 / 互动题面挂着 —— 用户正要操作，这时候收起来是打断；
 *   state 必须真的在播；暂停/播完/出错/取流中一律不自动收。
 *
 * 【3.5.10】删掉原来的 `full !== true return false`：普通态也要收起（用户要求
 * 「5 秒没操作就隐藏，点击播放区重新显示」）。不会造成画面跳变 —— 显隐控件
 * 不改几何，见 AUTO_HIDE_MS 注释。opts.full 仍接收，只为调用方不改签名。
 */
export function canAutoHide(state, opts) {
  const o = opts || {};
  if (o.chrome !== true) return false;
  if (o.busy === true) return false;
  return state === 'playing';
}

/*
 * 「视频矩形底部要让出多少行」—— 页面 DOM 与 native render-rectangle 的**唯一**口径。
 *
 * bands 用 cc（字幕带）与 bar（控制条）两个字段；barOverlay 来自 device_profile：
 *   barOverlay === false（X6 Pro）控制条不透明、必须占位 → 让出 cc + bar；
 *   barOverlay === true （X7 Pro）控制条是半透明浮层，只让出 cc。
 *
 * 为什么必须收成一个函数：3.5.9 的两条路径各算一次，X6 上起播走
 * play_session（扣 bar）得 236 高，之后任何触发页面 buildVideoRect 的动作
 * （不扣 bar）得 266 高，同一画面在两种矩形间跳 —— 用户看到的就是
 * 「有时候视频在进度条上方、有些时候覆盖在进度条上」。
 */
export function videoReserve(bands, barOverlay) {
  const b = bands || {};
  const cc = Math.max(0, Math.round(num(b.cc != null ? b.cc : b.bottom, 0)));
  const bar = Math.max(0, Math.round(num(b.bar, 0)));
  return cc + (barOverlay === false ? bar : 0);
}

/* ==================== 【3.6.4】双指调整视频大小与全屏移动 ====================
 * · 普通播放态（三栏）：受中列播放器尺寸限制（40%~100%），居中显示，禁止平移；
 * · 全屏/沉浸态（ui.side=true）：不受播放器尺寸限制，支持大倍率放大（最高 1600%）
 *   与双指平滑拖动位置；退出全屏时复位为 100% 居中。 */
export const VIDEO_SCALE_MIN = 0.4;
export const VIDEO_SCALE_MAX = 1.0;
/* 【3.6.6】全屏最大倍率从 16 收到 4。
 * X7 的 KMS 平面拿的是「起播矩形等大」的 buffer（e.g. 272x496），放大只能
 * 靠平面把这块 buffer 拉大 —— 16 倍等于把 17x31 个像素铺满整屏，纯马赛克，
 * 而且每加一档都是在放大同一张低分辨率图。4 倍在本机是「字能看清、还能
 * 拖得动」的实用上限；再大用户只会看到糊，不会看到更多信息。 */
export const VIDEO_SCALE_FULL_MAX = 4.0;
export const VIDEO_SCALE_SNAP = 0.96;
export const VIDEO_SCALE_FULL_SNAP_LO = 0.97;
export const VIDEO_SCALE_FULL_SNAP_HI = 1.03;

export function clampVideoScale(scale, full) {
  const n = Number(scale);
  if (!isFinite(n) || n <= 0) return VIDEO_SCALE_MAX;
  const max = full === true ? VIDEO_SCALE_FULL_MAX : VIDEO_SCALE_MAX;
  return clamp(Math.round(n * 100) / 100, VIDEO_SCALE_MIN, max);
}

export function snapVideoScale(scale, full) {
  const s = clampVideoScale(scale, full);
  if (full === true) {
    return (s >= VIDEO_SCALE_FULL_SNAP_LO && s <= VIDEO_SCALE_FULL_SNAP_HI) ? VIDEO_SCALE_MAX : s;
  }
  return s >= VIDEO_SCALE_SNAP ? VIDEO_SCALE_MAX : s;
}

/* 全屏平移钳位。
 *
 * 【3.6.6】旧版允许把画面拖到只剩 48px 露在屏内（maxX = vpW/2 + fw/2 - 48）：
 * 手指稍微一划，画面就整块飞出去、大半屏全黑，用户只能反向乱找。
 * 先改成了相册式（max = |屏幕 - 画面| / 2）：永远不出现「整块飞出屏幕」。
 *
 * 【3.6.7】只做相册式又走到另一头：16:9 在 3.3:1 的带里纵向要 1.88 倍才
 * 开始有行程，1x~1.5x 时两个方向几乎都拖不动 —— 用户报「全屏只能在中间的
 * 区域内移动」。现在取「相册式」与「画面中心可到带边缘」的较大者。 */
export function clampVideoPan(panX, panY, opts) {
  const o = opts || {};
  if (o.full !== true) return { x: 0, y: 0 };
  const s = clampVideoScale(o.scale, true);
  const vw = Math.max(2, Math.round(num(o.viewportW || o.boxW, 960)));
  /* 视口高 = 视频带高（普通态中列高 / 沉浸态视口高）。旧实现回落到 266，
   * X7 的 280 上会把纵向可移动量少算 14px。 */
  const vh = Math.max(2, Math.round(num(o.viewportH || o.boxH, 266)));
  const fw = Math.max(2, Math.round(num(o.fitW || o.boxW, 473))) * s;
  const fh = Math.max(2, Math.round(num(o.fitH || o.boxH, vh))) * s;
  /*
   * 【3.6.7 自由平移】分成两条界：
   *   · 相册式下限 album：放大后必须能把整张图看完（画面边 ↔ 带边）。
   *     图比带小的那个方向 → 0。
   *   · 自由上限：**画面中心**可以拖到带的边缘（正好一半露在带内）。
   *     用户原话是「全屏不能随意移动，只能在中间的区域内移动」——
   *     旧实现只有相册式，于是 16:9 在 3.3:1 的带里纵向要 1.88 倍才开始
   *     有行程，1x~1.5x 时画面被钉在正中那条带上，横向也只能挪十几像素。
   *   两者取大：既能看全图，又不会把手势锁死。1x 也放开 —— 全屏下本来
   *   就没有别的可交互对象，把画面挪开看一眼字幕是很自然的需求。
   */
  const albumX = (fw > vw) ? Math.round((fw - vw) / 2) : 0;
  const albumY = (fh > vh) ? Math.round((fh - vh) / 2) : 0;
  const maxX = Math.max(albumX, Math.round(vw / 2));
  const maxY = Math.max(albumY, Math.round(vh / 2));
  return {
    x: clamp(Math.round(num(panX, 0)), -maxX, maxX),
    y: clamp(Math.round(num(panY, 0)), -maxY, maxY)
  };
}

/* 逻辑平移 → 面板物理平移。
 *
 * logicalRectToPhysicalRect 在 direction=270 的机器（X6/X7 Pro 都是）上做了
 * 一次 90° 转置：physical.x = logical.y、physical.y = -(logical.x + w)。
 * 所以逻辑手势的 dx/dy 落到物理平面上是 (dy, -dx) —— 直接把逻辑 panX 加到
 * 物理 x 上，手指横划画面会竖着跑（X7 用户反馈「不能随意移动」正是这个观感：
 * 方向不对，怎么划都不跟手）。 */
export function panToPhysical(panX, panY, transpose) {
  const x = Math.round(num(panX, 0));
  const y = Math.round(num(panY, 0));
  if (transpose === 2) return { x: y, y: -x };
  return { x: x, y: y };
}

export function scaleVideoBox(box, scale, opts) {
  const b = box || {};
  const o = opts || {};
  const full = o.full === true;
  const bx = Math.round(num(b.x, 0));
  const by = Math.round(num(b.y, 0));
  const bw = Math.max(2, Math.round(num(b.width, 0)));
  const bh = Math.max(2, Math.round(num(b.height, 0)));
  const s = clampVideoScale(scale, full);
  const panX = full ? Math.round(num(o.panX, 0)) : 0;
  const panY = full ? Math.round(num(o.panY, 0)) : 0;
  if (!full && s >= 0.999) return { x: bx, y: by, width: bw, height: bh };
  if (full && Math.abs(s - 1) < 0.001 && panX === 0 && panY === 0) {
    return { x: bx, y: by, width: bw, height: bh };
  }
  const minW = Math.min(bw, 64);
  const minH = Math.min(bh, 36);
  const w = full ? Math.max(minW, Math.round(bw * s)) : clamp(Math.round(bw * s), minW, bw);
  const h = full ? Math.max(minH, Math.round(bh * s)) : clamp(Math.round(bh * s), minH, bh);
  return {
    x: Math.round(bx + (bw - w) / 2 + panX),
    y: Math.round(by + (bh - h) / 2 + panY),
    width: w,
    height: h
  };
}

export function videoHoleLayout(midW, boxH, scale, opts) {
  const mw = Math.max(2, Math.round(num(midW, 473)));
  const mh = Math.max(2, Math.round(num(boxH, 266)));
  const o = opts || {};
  const full = o.uiSide === true;
  const s = clampVideoScale(scale, full);
  const panX = full ? Math.round(num(o.panX, 0)) : 0;
  const panY = full ? Math.round(num(o.panY, 0)) : 0;
  let holeW = mw;
  let holeH = mh;
  let left = 0;
  let top = 0;
  if (s < 0.999 || panX !== 0 || panY !== 0) {
    const minW = Math.min(mw, 64);
    const minH = Math.min(mh, 36);
    const vw = full ? Math.max(minW, Math.round(mw * s)) : clamp(Math.round(mw * s), minW, mw);
    const vh = full ? Math.max(minH, Math.round(mh * s)) : clamp(Math.round(mh * s), minH, mh);
    const midX = Number(o.midX) >= 0 ? Math.round(Number(o.midX)) : 0;
    const cx = (full && Number(o.viewportW) > 0 && Number(o.midX) >= 0)
      ? (Number(o.viewportW) / 2 + panX)
      : (midX + mw / 2 + panX);
    const cy = mh / 2 + panY;
    const rawL = Math.floor(cx - vw / 2) - midX;
    const rawT = Math.floor(cy - vh / 2);
    const ix0 = clamp(rawL, 0, mw);
    const ix1 = clamp(rawL + vw, 0, mw);
    const iy0 = clamp(rawT, 0, mh);
    const iy1 = clamp(rawT + vh, 0, mh);
    if (ix1 > ix0 && iy1 > iy0) {
      left = ix0;
      holeW = ix1 - ix0;
      top = iy0;
      holeH = iy1 - iy0;
    } else {
      left = 0;
      holeW = 0;
      top = 0;
      holeH = 0;
    }
  }
  const right = Math.max(0, mw - holeW - left);
  const bot = Math.max(0, mh - holeH - top);
  return {
    holeW: holeW,
    holeH: holeH,
    top: top,
    bot: bot,
    left: left,
    right: right,
    topStyle: { width: mw + 'px', height: top + 'px' },
    botStyle: { width: mw + 'px', height: bot + 'px' },
    midRowStyle: { width: mw + 'px', height: holeH + 'px' },
    leftStyle: { width: left + 'px', height: holeH + 'px' },
    rightStyle: { width: right + 'px', height: holeH + 'px' },
    holeStyle: { width: holeW + 'px', height: holeH + 'px' }
  };
}

export function extractTouchPoint(touch) {
  if (!touch || typeof touch !== 'object') return null;
  const sx = Number(touch.screenX);
  const sy = Number(touch.screenY);
  if (isFinite(sx) && isFinite(sy)) return { x: sx, y: sy };
  const px = Number(touch.pageX);
  const py = Number(touch.pageY);
  if (isFinite(px) && isFinite(py)) return { x: px, y: py };
  return null;
}

export function touchPointerId(touch, fallbackIndex) {
  if (touch && touch.identifier !== undefined && touch.identifier !== null) {
    return String(touch.identifier);
  }
  return String(fallbackIndex || 0);
}

export function pinchDistance(p1, p2) {
  if (!p1 || !p2) return 0;
  const dx = Number(p1.x) - Number(p2.x);
  const dy = Number(p1.y) - Number(p2.y);
  const d = Math.hypot(dx, dy);
  return isFinite(d) ? d : 0;
}

export function pinchCenter(p1, p2) {
  if (!p1 || !p2) return null;
  return {
    x: (Number(p1.x) + Number(p2.x)) / 2,
    y: (Number(p1.y) + Number(p2.y)) / 2
  };
}

export function pinchScaleFromPoints(p1, p2, startDist, startScale, full) {
  if (!(Number(startDist) >= 10)) return null;
  const d = pinchDistance(p1, p2);
  if (!(d >= 4)) return null;
  const base = clampVideoScale(startScale, full);
  return clampVideoScale(base * (d / Number(startDist)), full);
}

export function pinchPanFromPoints(startCenter, curCenter, startPan, startScale, nextScale, viewCenter) {
  if (!startCenter || !curCenter) return { x: 0, y: 0 };
  const s0 = Math.max(VIDEO_SCALE_MIN, Number(startScale) || 1);
  const s1 = Math.max(VIDEO_SCALE_MIN, Number(nextScale) || 1);
  const k = s1 / s0;
  const cx = num(viewCenter && viewCenter.x, 480);
  const cy = num(viewCenter && viewCenter.y, 133);
  const px0 = num(startPan && startPan.x, 0);
  const py0 = num(startPan && startPan.y, 0);
  return {
    x: Math.round((curCenter.x - cx) - k * (startCenter.x - cx - px0)),
    y: Math.round((curCenter.y - cy) - k * (startCenter.y - cy - py0))
  };
}
