# PenBili 实现总纲（写给 AI 读）

> 目标读者：下一次接手这个项目的 AI。人类不需要看懂。
> 读这一份就够，不必先读 README（992 行）与 docs/ 13 篇；那些是「为什么」的取证材料，
> 本文是「怎么跑起来、改哪里、哪里会炸」的操作链路。
> 版本基准 **3.6.2**，源码 `PenBili/src`，共 6990 行的单页 `index.vue` 是全部复杂度所在。
> 文中所有 `文件:行号` 均为真实行号（写作时逐条核过）。工作区根 `D:/Users/Daniel/code/DSH/x6pro/haas-x6pro`。

---

## 0. 三分钟速览（先记这 12 条）

1. **不是网页应用**。Falcon 是 QuickJS + Weex 方言的 mini-app 运行时，Vue2 语法但组件集只有
   `div/text/image/scroller/seekbar/hole`，没有 DOM、没有 z-index、没有 CSS 动画。
2. **视频不在 UI 层**。视频是 DRM/KMS **overlay 平面**（plane 76，zpos 2），zpos 高于 UI 的
   Esmart0-win0 平面 —— 任何 `<div>` 都盖不到画面上。这是全项目最反直觉、最容易踩的一条。
3. 因此布局只有一种解法：**画面独占中列整高，控件放左右两列，字幕另占一条真实 UI 像素带**。
4. 单页应用：只有 `pages/index` 与 `pages/diag` 两个路由，浏览/播放/图文/直播全靠
   `mode` 字符串状态机在同一个页面里切（`index.vue:1333` data `mode`；赋值点 2722/2786/2876/5750/6311）。
5. 播放状态机是 `play{state,session,positionMs,frames,note}`（工厂 `idlePlay()` 在
   `index.vue:1254-1256`），状态 idle/loading/playing/paused/ended/error。
6. 三个定时器：`_poll`（1000ms 主 tick）、`_ccClock`（250ms 字幕/弹幕钟）、`_loadTimer`
   （120ms 加载动画）。前两个由 `stopPoll()` 一起清，第三个不归它管。
7. seek 不是「设个位置」：它是 **拆管线重开 ffmpeg**，代价 505ms 重建 + 550~620ms 首帧。
   所以有 250ms 前端 debounce + 250ms 原生覆盖式 debounce 两层削峰。
8. 改视频矩形（`setVideoRect`）在 X6 上**同样要重建管线**（0.4~0.6s 黑屏），所以只有
   「开/关字幕」和「进出沉浸（只平移不缩放）」两种原因允许下发。
9. CC 字幕位置不是「当前播放位置」，是 `_ccAnchor{pos,at,frozen}` 的**外推值**，上限 1200ms；
   没这套外推，1s 一次的 tick 会让字幕一跳一跳。
10. 弹幕不可能是 DOM —— 它被 **native 烧进 NV12 视频帧**（cairo + freetype 画 ARGB 再 YUV 混合）。
11. 所有网络请求走 `services/bili/client.js`（wbi 签名 / cookie / csrf 的唯一出口）；
    POST form 只能走 native `libjsapi_httpjson.so`，因为 `jsapi.http` 会把 data 二次 JSON 序列化。
12. 构建 `cd PenBili && node ../env/node_modules/aiot-vue-cli/src/cli.js -q -p` 产
    `8002026110200001.3_6_2.amr`；部署 `tools/deploy.ps1`（adb 在 `../env/adb/adb.exe`）。
    **用户在上课时设备必须静音：任何操作都不得写音量、不得起播有声内容。**

---

## 1. 三层架构与跨层数据流

### 1.1 三层图

```
┌───────────────────────────────────────────────────────────────────────────┐
│ L3 页面层  PenBili/src/pages/index/index.vue  （6990 行，唯一复杂文件）      │
│   · 模板：Vue2 方言（div/text/image/scroller/seekbar/hole）                 │
│   · 状态：data() 1322 起，computed 1532 起，methods 2244 起（247 个）        │
│   · 职责：mode 状态机、user 交互、轮询调度、看门狗决策、DOM 文本渲染          │
│   · 禁止：直接碰 Gst / 直接算 native 参数 / 自己拼 HTTP                       │
└──────────────────────────┬────────────────────────────────────────────────┘
                           │ 只 import 纯函数 + 少量有状态单例
                           │ （play_session / play_chrome / layout / bili/*）
┌──────────────────────────▼────────────────────────────────────────────────┐
│ L2 服务层  PenBili/src/services/**                                          │
│   play_session.js  会话生命周期：openVideo / seekTo / reopenSession /        │
│                    readStatus / seekNoteDone / isStreamEnded（纯逻辑，可测）  │
│   play_chrome.js   几何纯函数：planBands / bandBox / seekGoal / formatClock  │
│   layout.js        三列尺寸：左 213 / 中 473 / 右 274（960x266 基准）        │
│   device_profile.js 机型参数 + 逻辑矩形→平面物理矩形（playVideoRectsFor）    │
│   player.js        薄封装：把 argv 数组塞给 native，解析 JSON               │
│   bili/client.js   唯一 HTTP 出口：wbi 签名 / cookie / csrf / 双栈重试       │
│   bili/reply|action|subtitle|danmaku|playurl|player_v2|interactive          │
│   net.js           jsapi.http（GET）+ native httpjson（form POST / 二进制）  │
│   screen.js / input.js / storage.js / history.js / updater.js               │
│   · 职责：可单测的纯逻辑、契约封装、错误归一                              │
│   · 禁止：读 this / 碰页面状态 / 直接 setInterval                           │
└──────────────────────────┬────────────────────────────────────────────────┘
                           │ import 'player2' / import('httpjson') 动态加载
                           │ 全部调用形如 {ok:true,...} | {ok:false,code,message}
┌──────────────────────────▼────────────────────────────────────────────────┐
│ L1 原生层  PenBili/native/csrc/*.so（zig 交叉编译，aarch64-linux-gnu.2.17）  │
│   libjsapi_player2.so  主实现：进程内 GStreamer，**worker 线程独占 Gst 对象** │
│   libjsapi_player.so   旧回退（fb0 + aplay），X6 Pro 无 /dev/fb0，仅兜底     │
│   libjsapi_httpjson.so 原始 form POST + 二进制 GET（绕开 jsapi.http）        │
│   · 职责：ffmpeg 子进程、管线重建、KMS 平面、ALSA、弹幕烧帧、installAmr      │
│   · 线程模型：JS 线程只投递命令到队列；worker 消费。**JS 线程从不触碰 Gst**   │
│     → 所以整条 native 侧不需要锁，也不需要 JS 侧 await 长操作                │
└──────────────────────────┬────────────────────────────────────────────────┘
                           │ 子进程 + GStreamer 管线
        ffmpeg -ss T -c copy -copyts -f matroska → FIFO（**必须 Matroska**）
                           │
   filesrc → matroskademux ─┬→ queue → h264parse → mppvideodec → videorate
                            │                                    → kmssink(plane 76)
                            └→ queue → aacparse → faad → audioresample → alsasink
                           │
                    ┌──────┴─────────────────────────────┐
                    ▼                                    ▼
        DRM/KMS  Esmart1-win0 (zpos 2)        ALSA card1 Master (numid 54)
        物理面板 480x960, direction=270       权威音量源，**代码永不写它**
```

### 1.2 层间边界（改代码前先确认自己该改哪层）

| 要做的事 | 该改的层 | 不该碰 |
|---|---|---|
| 加一个按钮 / 改文案 | L3 模板 + L3 methods | 服务层 |
| 改字幕选轨打分 | L2 `bili/subtitle.js` 纯函数 | 模板 |
| 改 seek 判据 | L2 `play_session.js:seekNoteDone` | 原生 |
| 改 ffmpeg 参数 / 管线结构 | L1 `native/csrc/session/session.c` | JS |
| 改接口字段 | L2 + 更新 `api-mock/fixtures/` | 模板 |
| 改分层高度 | L2 `play_chrome.js:planBands` + L2 `layout.js` | 模板像素 |

**跨层唯一通道是三样东西**：字符串 JSON（native 返回）、argv 数组（JS 传参）、
和回调事件（`$falcon.on('textEditFinished')` 之类）。
没有任何共享内存、没有 Promise 桥、没有对象引用穿透。

### 1.3 数据怎么"跨层"

一次「点卡片起播」的完整跨层路径（这是全项目的标准范式）：

```
点击 grid 卡片 (index.vue:242 v-for → onPlayItem)
  → L3 onPlayItem 2846：++gen、stopPoll、resetExtras、mode='play'、play.state='loading'
  → L3 this.makeCtx(myGen) 2285：把 {gen, player, bandPx, layout, barOverlay, ccReservePx…}
     打成一个 ctx 交给服务层（**这是唯一的依赖注入点**）
  → L2 openVideo(ctx, item) play_session.js:538
      ① resolveVideoUrl → client.fetchPlayurl → B 站 playurl 接口拿 durl/baseUrl + 宽高
      ② readBandPx(ctx) 511：向页面要「顶部让位/底部让位」→ 由 bands() 决定
      ③ bandBox + playVideoRectsFor → 算出平面物理矩形（含 PANEL_X_OFFSET=107）
      ④ player.openSession(openArgs) → player.js:327
  → L2 player.js buildOpenArgs 259：16 个位置参数 + deviceArgs 6 个 = 22 个 argv
  → L1 jsapi_player2.c js_open(15 参)：参数打包成 i64，投递 PB2_CMD_OPEN 到 worker 队列
  → L1 session.c worker：起 ffmpeg 子进程 → 建 GStreamer 管线 → kmssink 上屏
  → 回到 L3：每条 tick (1000ms) 调 readStatus → L1 返回 JSON 字符串
      {state,positionMs,frames,seekPending,videoStallMs,audioBytes,…}
  → L2 parseNativeJson 归一 → L3 写 play.state / play.positionMs
```

**注意 ①**：`makeCtx`（`index.vue:2285-2301`）是页面把「自己」暴露给服务层的最小面。
服务层永远不 import 页面。想加一个服务层需要的页面数据，就往 ctx 里加一个 getter，
不要反过来让服务层 import 页面 —— 否则 `test/run.js`（320 条 Node 单测）立刻挂。

**注意 ②**：native 返回的一切都是**字符串**，且老版本 (v1) 缺字段。
所有读 native 字段的地方都写 `num(x, 默认值)`（`play_session.js:43`），不要直接 `st.xxx > 0`。
真机上 `videoStallMs` 在 v1 里根本没有，直接比较会得到 `undefined > 8000 === false`，
看门狗永不触发（这正是 `session.c:6263` 注释记录的那次事故）。

### 1.4 最反直觉的约束：视频是 overlay 平面，UI 文字盖不上去

这是整个项目所有「奇怪布局」的总根源，务必先信这条再读代码。

**物理事实**（真机可验证）：

- X6 Pro 面板 `/dev/dri/card0`，两个 plane：
  - `Esmart0-win0` = Falcon UI 的 framebuffer 平面（zpos 0/1）
  - `Esmart1-win0` = kmssink 视频平面（**zpos 2，在 UI 之上**）
- 验证命令：`grep -a 'Esmart1-win0' -A9 /sys/kernel/debug/dri/0/summary`
- 逻辑坐标系 (x,y) 与面板坐标互换：实际 (x,y) → 面板列 `yoffset+y`、面板行
  `cfg.width-(x+w)`；`PANEL_X_OFFSET=107`（`native/csrc/session/session.c`）

**推论链**（每一条都在代码里有痕迹）：

1. 视频矩形内**不能有任何 UI 文字**，包括「加载中」「弹幕」「标题」。
   → 所以播放页控件全在左右两列（`base.less:1-37` 顶部铁律；`index.vue:1014` 附近）。
2. 「浮层」不存在 —— 没有可靠 `position:absolute`/z-index。
   → 互动选项面板 `index.vue:620-664`、收藏夹 `666-687`、评论详情 `720-741` 一律
   **整栏替换**（同时用互斥 v-if 而不是 v-else 链，见 §10）。
3. 字幕必须**占真实 UI 像素**：`bands.cc = 18`，视频洞从 250 缩到 232。
   代价是开关字幕要改视频矩形 → 重建管线 → 0.4~0.6s 黑屏（§8）。
4. 字幕带「有没有内容」都必须渲染（`ccBarVisible` 只看 `bands.cc > 0`，
   `index.vue:1786-1788`）。否则 falcon 不主动清屏，上一屏的像素会从那条缝漏出来。
5. 键盘避让只能把平面缩到 **1x1**（`index.vue:5554-5570`）：
   缩到上半部仍会压住键盘某块；`w=h=0` 会被 kmssink 当成「未设置」回退全屏盖死键盘
   （`session.c:5526-5536` 有实测表）。
6. 弹幕要「浮在画面上」只剩一条路：**把像素烧进视频帧**。
   → `native/csrc/video/dm_overlay.c`，dlopen 系统 cairo + freetype 画 ARGB，
   再与 NV12 帧做 YUV 混合（UV 只在 2×2 采样点写）。
7. 退出播放时不能只 v-if 关掉左右列：`holeVisible` 为真时根节点套 `.page-live`
   （背景透明让 KMS 透出来），右列一旦不渲染那 274px 就露出上一屏 fb 残留
   → 所以有 `index.vue:848` `.pright-fill` 空占位（注释 841-847 记录了这个用户反馈）。

**一句话判据**：只要你想「在画面上画点什么」，先问自己「这块像素是不是视频矩形内」。
是 → 这条路走不通，改成「让出一块 UI 像素」或「烧进帧」。

---

## 2. index.vue 分区地图

这是改代码时最常用的索引。行号是模板/脚本的真实起始行。

### 2.1 模板大块（`<template>` 1 行起，`</template>` 前共 962 行）

| 行号 | 区块 | 职责 | 备注 |
|---|---|---|---|
| 4 | 根 div `:class="holeVisible && !upd.visible ? 'page page-live' : 'page'"` | 透明/不透明两态 | `.page-live` 透明是为了露出 KMS 平面 |
| 9 | **更新弹窗** `v-if="upd.visible"` | 整页替换（不是浮层） | 5-8 行注释解释为什么不能浮层 |
| 75 | `.page-body` `v-else` | 正常页面容器 | |
| 77 | **浏览态左栏** `.bar` `v-if="mode==='browse'"` | logo + 5 个 tab 循环 + statusText | 宽 76 |
| 95 | **播放态左列** `.pleft` `v-if="mode==='play'"` | 宽 213，四段：信息卡/进度条/控制条/三连 | |
| 106 | `.pside-fill` 沉浸占位 | 继续占像素，不能删 | 透明会透 fb 残留 |
| 108 | `.pleft-info` | 109 返回键 / 112 标题 / 116 UP 行 / 130 pnote 状态行 | |
| 138 | `.pright-bar`（历史类名） | 左列常驻进度条：139 当前时间 / 145 **原生 `<seekbar>`** / 161 总时长 | 3.5.30 起换原生控件 |
| 176 | `.pleft-ctrl` | 177 播放键 / 180 −10s / 183 +10s / 191 字幕键(`v-if="ccHasTracks"`) / 197 弹幕键 | 宽 34 |
| 204 | `.pleft-btns` | 205 点赞 / 209 投币 / 213 收藏（直播态隐藏） | 宽 74 |
| 225 | **图文态左栏** `.ibar` `v-else-if="mode==='article'"` | 返回 + 评论开关 + 时间 | 宽 64 |
| 238 | 浏览内容 `.content` | 884 宽 | |
| 240 | 推荐/热门 `scroller` | 241 `.grid`；242 `v-for currentItems` → `onPlayItem` | |
| 263 | **搜索区** | 265 `.searchbar` @click=onOpenInput | |
| 271 | 搜索类型三分栏 | 视频/图文/直播，切换零请求 | 各类型独立缓存 |
| 282 | 搜索结果网格 | 视频/图文/直播同款卡片 | |
| 300 | 直播列表 | 点击直连 B 站 FLV，本机 MPP 硬解 | |
| 327 | **我的** | 登录态/播放历史/自检入口；`mineView==='qr'` 切扫码 | |
| 362 | 关于 | GitHub / 协议 / 免责 | |
| 388 | **设置页** | 3.5.32 从「我的」拆出 | |
| 404 | CC 字幕设置 | 开关与语言都靠「点击轮转」（无下拉） | |
| 443 | 弹幕设置 | 同上，模式四档 + 字号三档 | |
| 488 | 检查更新 | 手动检测，弹窗只有 2 个按钮 | |
| 499 | 扫码视图 | 二维码水平居中（左右等宽弹力列夹持） | |
| 537 | **播放态中列** `.pmid` | 宽 473，`:style="midStyle"` | 只有两段：视频洞 + 字幕带 |
| 559 | `.pstage` 舞台 | 560 `.pvideo` `:style="videoBoxStyle"` @click=onVideoTap | |
| 563 | `<hole v-if="holeVisible">` | **视频平面上的透明占位，自身也绑 click** | falcon 点击不一定冒泡 |
| 567 | `.play-idle` `v-else` | 568 小电视 / 574 三个跳点 / 579「正在加载视频…」 | |
| 596 | **CC 字幕带** `v-if="ccBarVisible"` `:style="ccBarStyle"` | 597 `<text class="cc-text">{{subtitleText}}</text>` | 高 18 |
| 613 | **播放态右列** `.pright` `v-if="mode==='play' && !isLivePlay"` | 宽 274 | |
| 619 | `.pside-fill` 沉浸占位 | 同上 | |
| 627 | **互动选项面板** `v-if="!ui.side && interact.visible"` | 628 头 / 632 体 / 648 脚（回退/重播本段/字幕/收起） | 整栏替换 |
| 666 | **收藏夹覆盖** `v-if="!ui.side && !interact.visible && favOverlay"` | 667 头 / 668「‹ 退出」/ 675 `v-for favFolders` | 整栏替换 |
| 689 | **评论区（默认）** `v-if="!ui.side && !interact.visible && !favOverlay"` | | |
| 698 | `.ep-tabs` 页签 | 评论 / 分P / 合集 —— **三个独立 v-if** | 不是 v-else-if 链 |
| 712 | `.pright-body` → 713 `scroller.side-scroll` | | |
| 720 | **评论详情** `v-if="replyDetail"` | 返回 / 头像昵称时间 / 全文 / 子回复 `slice(0,replyOpen.shown)` | 整栏替换 |
| 742 | `v-else`：简介 + 评论列表 | | |
| 752 | `.desc-box` @click=onDescTap | 753 正文（`descOpen ? 'desc-text' : 'desc-text desc-text-fold'`）/ 754 提示 | 折叠靠 `lines:4` |
| 757 | `v-for="rp in replies"` | 760 `.reply-item` @click=openReplyDetail(rp) | |
| 772 | 「加载更多评论」 | | |
| 783 | **输入框** | 互动收起态时整行换成「‹ 显示本段互动选项」 | |
| 791 | `.pinput-box` @click=onComposeReply + 「发送」@click=onSendReply | | |
| 805 | 分P 列表 `scroller` `v-if="epTabNow==='pages'"` | | |
| 821 | 合集列表 `scroller` | 扁平行（节标题 + 集混排） | 见 §10 |
| 848 | **直播态右列占位** `.pright-fill` `v-if="isLivePlay"` | 补 274px 底色，防 fb 残留 | 841-847 注释 |
| 851 | **图文正文** `.astage` `v-if="mode==='article' && !commentsOpen"` | 852 `scroller.art-scroll` | 896 宽 |
| 888 | 图文评论面板 `.comments-col` `v-if="mode==='article' && commentsOpen"` | 896 宽盖住正文 | |
| 906 | 图文评论详情 `template v-if="replyDetail"` | 与播放页同一套交互 | |

### 2.2 data 顶层字段（`data()` 1322，返回 1328-1530）

按前缀分组，找状态时直接按组搜：

| 前缀/字段 | 行号 | 结构 |
|---|---|---|
| `L` | 1329 | `layoutStyles(layoutFor(w,h))` 产出的内联样式对象（`L.playLeft/L.pmid/L.num...`） |
| `tabs` / `searchTypes` / `tab` / `mode` | 1330-1333 | 导航态；`mode` ∈ browse/article/play |
| `rcmdItems` / `hotItems` | 1334-1335 | 推荐/热门列表 |
| `searchType` / `searchResults{video,article,live}` / `searchPages` / `searchNoMoreMap` | 1337-1340 | 搜索三分栏独立缓存 |
| `hotPn` / `hotNoMore` / `hotMorePn` / `moreNoMore` | 1341-1344 | 分页 |
| `keyword` / `loading` / `statusText` | 1345-1347 | 界面级 |
| `replyCtx{oid,type}` | 1349 | **评论区上下文**（视频 aid + type） |
| `article{...}` | 1351 | 图文正文 |
| `history` / `buvidShort` / `seekStepSec` | 1352-1354 | |
| **`play`** | 1355 | `idlePlay()` = `{state,session,positionMs,frames,note}` |
| **`ui{chrome,frame,side}`** | 1360 | chrome=控件显隐；frame=加载动画帧；side=沉浸态 |
| `mineView` / `profile` / `profileStatus` / `qr{...}` | 1362-1365 | 我的页 |
| `replies` / `replyPage` / `replyNoMore` / `replyLoading` / `replyStatus` / `replyCount` | 1367-1372 | 主楼列表 |
| **`replyOpen{root,items,shown,page,noMore,loading}`** | 1374 | 评论详情里的子回复分页 |
| `replyDetail` | 1378 | 当前详情评论对象（null=列表态） |
| `descOpen` | 1381 | 简介展开态 |
| `commentsOpen` | 1383 | 图文页评论面板开关 |
| `favOverlay` | 1385 | 收藏夹覆盖层 |
| `ep{tab,switching,note,pageIndex,pages,season}` | 1394 | 分P/合集 |
| **`act{like,coin,fav,status,busy,likeCount,coinCount,favCount}`** | 1403 | 三连状态 |
| `favFolders` / `favStatus` | 1404-1405 | 收藏夹列表 |
| `appVersion` / `seekDragMs` / `cinText` / `videoSettings` | 1414-1423 | |
| **`cc{on,lan,keepOnSegment,tracks,cues,lanDoc,status,loading,posMs,cid,req,dead}`** | 1427 | CC 字幕全状态 |
| **`dm{mode,size,segIdx,list,cache,seen,status,loading,ready,fed,native,failIdx,failCount}`** | 1456 | 弹幕 |
| **`interact{active,visible,busy,bvid,graphVersion,edgeId,cid,node,vars,choices,history,step,status,countdown,leaf,noBacktracking,baseItem,segment,pending,autoJump,pauseVideo,leadMs,questionMs,waiting,dismissed}`** | 1479 | 互动视频 |
| `upd{visible,mode,source,stage,message,release,lines,tip,busy}` | 1518 | 更新 |

**非 data 的实例字段**（`created()` 2179-2243 里手工挂的，模板里看不到但极重要）：

| 字段 | 行号 | 用途 |
|---|---|---|
| `gen` | ~2196 | **会话代号**。任何异步回来先比 `this.gen !== myGen` 就丢弃 |
| `_timers` / `_intervals` | ~2194 | 所有 setTimeout / setInterval 句柄的登记簿（teardown 统一清） |
| `_poll` / `_ccClock` / `_loadTimer` | 2190-2198 | 三个定时器句柄 |
| `_ccAnchor` | ~2197 | `{pos,at,frozen}` 字幕锚点（见 §6） |
| `_tickPos` / `_tickFrames` | ~2199 | 上一次 tick 的位置/帧数（判"卡住"） |
| `_seekDebounceT` / `_seekNoteAt` / `_seekFrames0` / `_seekNoteTarget` / `_seekSawPending` | 2200-2204 | seek 五件套（见 §5） |
| `_rectDirty` / `_rectPendingReason` / `_rectKey` | ~2206 | 矩形下发状态机（见 §8） |
| `_tapAt` / `_tapT` | ~2208 | 单击/双击仲裁 |
| `_avRecoverAt` / `_avRecoverCount` / `_noFrameAt` | ~2210 | 看门狗配额 |
| `_dmArmAt` | 3238 用 | 弹幕 2s 节拍 |
| `imBusy` | — | 系统输入法期间置真，**压住 onHide 的 teardown** |

### 2.3 computed 关键项（1532 起）

| 行号 | 名称 | 作用 | 看它就懂什么 |
|---|---|---|---|
| 1589 | `searchItems` | 当前搜索类型的结果列表 | |
| 1596 | `stateLabel` | idle/playing… 的中文标签 | 1600 loading 返回 '…' |
| 1611 | `holeVisible` | `mode==='play' && (playing‖paused‖ended)` | **决定视频洞是否"挖开"** |
| 1616 | `idleText` | 无画面时的占位文案 | 直播 ended 说「直播已结束」 |
| 1666 | `isLivePlay` | `play.session.live === true` | 全项目用它做直播分支 |
| 1675 | `ccHasTracks` | 先判 `cc.dead`，再 `tracks.length ‖ loading` | **决定字幕键在不在** |
| 1682 | `ccLangOptions` | 语言候选（按 lan 去重计数） | |
| 1685 | `ccActive` | `cc.on && cues.length>0 && !isLivePlay && mode==='play'` | 决定 18px 让不让 |
| 1692 | `ccOwned` | `cc.cid === play.session.cid` | 防串台：上一支的字幕不许画 |
| 1711 | `midW` | 中列宽（`L.play.mid`，全屏也不变） | |
| 1737 | **`bands`** | `planBands({totalH, chrome:true, cc:ccActive, live, full:false, ccFull:true, topH:0, ccH:18, barH:0})` | 见 §8 |
| 1765 | `stageStyle` | 中列舞台样式 | |
| 1773 | `seekTrackW` | 进度条轨道宽 | |
| 1786 | `ccBarVisible` | `bands.cc > 0`（**不看有没有台词**） | 见 §10 坑 |
| 1794 | `ccSettingHint` | 字幕设置页那行解释 | |
| 1827 | `pnoteText` | `play.note || act.status` | 左列状态行唯一来源 |
| 1834 | `videoBoxStyle` | `{width:midW, height:bands.video}` | 必须与 buildVideoRect 逐像素一致 |
| 1840 | `ccBarStyle` | `{width:midW, height:bands.cc}` | |
| 1846 | `rightBarStyle` | 右列顶部常驻进度条样式 | 不参与 bands |
| 1858 | `barSlots` | 控制条分槽 | |
| 1872 | `ccBtnVisible` | 字幕键可见性 | |
| 1875/1881 | `playCurText` / `playDurText` | 时间文案 | |
| 1886 | `loadAnim` | `loadingFrame(ui.frame)` | |
| **1892** | **`subtitleText`** | `if(!ccActive‖!ccOwned) ''; if(_seekNoteAt>0) ''; return cueAt(cues, cc.posMs)` | 见 §6/§11 |
| 1905 | `ccStatusLine` | 设置页状态行 | |
| 1911/1918 | `interactChoices` / `interactDefault` | 互动选项 | |
| 1969 | `interactTitle` | 互动面板标题 | |
| 1974 | `timeText` | | |
| 1989 | `hasLogin` | `profile.isLogin` | |
| 1998 | `ic` | 图标映射（`ic.like` 等，**图标对象必须放 computed**） | |
| 2018-2025 | `ibarTimeCur/Dur` | 图文页时间 | |
| 2034-2057 | `seekBarMax/Value/ActiveColor/TrackColor/HandleColor/TrackPx/HandlePx` | 原生 seekbar 属性 | 7 个 computed 而非一个方法（见 §10） |
| 2061 | `playDesc` | `session.desc` | |
| 2074 | `hasDesc` | trim + 过滤纯标点（`DESC_PLACEHOLDER_RE` 1175） | 3.6.0 起没简介整块不渲染 |
| 2089-2176 | `epHasPages` … `epSeasonRows` | 分P/合集 | `epSeasonRows` **扁平化**（2143-2160） |

### 2.4 methods 分组索引（2244 起，共 247 个）

只列会改状态/会被别处依赖的。命名空间对照即可。

**① 基础设施（2246-2320）**
`sleep` 2246 ｜ `stopPoll` 2255 ｜ `startLoadingAnim` 2271 ｜ `stopLoadingAnim` 2278 ｜
`makeCtx` 2285 ｜ `vmeta` 2302 ｜ `formatCount` 2312 ｜ `historyTime` 2315 ｜ `loadLocal` 2318

**② 浏览/搜索（2476-2708）**
`selectTab` 2476 ｜ `loadTabOnce` 2497 ｜ `loadTab` 2529 ｜ `loadMoreHot` 2564 ｜
`onOpenInput` 2592 ｜ `onRefreshTab` 2624 ｜ `loadMoreFromHot` 2641 ｜ `loadMoreSearch` 2668 ｜
`setSearchType` 2708

**③ 图文（2719-2795）**
`openArticle` 2719（`mode='article'` 在 2722）｜ `onBackArticle` 2785（`mode='browse'` 2788）

**④ 分P/合集（2795-2846）**
`epDur` 2795 ｜ `onEpTab` 2800 ｜ `switchEp` 2816

**⑤ 起播/会话（2846-2996）**
`onPlayItem` 2846（**核心**）｜ `resetExtras` 2996（换片清空字幕/互动/弹幕/简介/评论详情）

**⑥ CC 字幕（3034-3488）**
`saveCcSettings` 3034 ｜ `loadCcSettings` 3040（**不读 on**）｜ `onCcToggle` 3053 ｜
`onCcPickLang` 3263 ｜ `onCcLanTap` 3272 ｜ `reloadCc` 3283 ｜ `loadCcCues` 3314 ｜
`pullCcUntilGood` 3488

**⑦ 弹幕（3064-3260）**
`saveDmSettings` 3064 ｜ `loadDmSettings` 3067 ｜ `dmFontPx` 3080 ｜ `dmModeIndex` 3083 ｜
`dmClockPos` 3090 ｜ `applyDmMode` 3097 ｜ `onDmToggle` 3114 ｜ `onDmSizeToggle` 3138 ｜
`resetDm` 3145 ｜ `clearDmNative` 3159 ｜ `loadDmSegment` 3168 ｜ `tickDm` 3220

**⑧ 几何/控件（3527-3749）**
`bandPx` 3530 ｜ `setChrome` 3539 ｜ `setSide` 3558 ｜ `onTopBack` 3573 ｜
`scheduleAutoHide` 3588 ｜ `clearAutoHide` 3603 ｜ `buildVideoRect` 3613 ｜
**`applyVideoGeometry`** 3654 ｜ `hideForBackground` 3749 ｜ `reopenForForeground` 3775

**⑨ 互动视频（3827-4255）**
`initExtras` 3827 ｜ `startInteractive` 3906 ｜ `gotoEdge` 3933 ｜ `playSegment` 3984 ｜
`clearAutoChain` 4043 ｜ `scheduleAutoChain` 4050 ｜ `goToChoice` 4063 ｜ `onChoiceTap` 4084 ｜
`onInteractClose` 4088 ｜ `onInteractOpen` 4095 ｜ `exitFullForInteract` 4106 ｜
`onInteractBack` 4113 ｜ `onInteractReplay` 4126 ｜ `handleSegmentEnd` 4143 ｜
`startChoiceCountdown` 4194 ｜ `waitForFrames` 4219

**⑩ 自愈（4238-4296）**
`isScreenOff` 4238 ｜ `tryRecover` 4255 ｜ `startPoll` 4296

**⑪ 播放交互（4865-4994）**
`onTogglePlay` 4865 ｜ `syncChromeForState` 4889 ｜ `onVideoTap` 4909 ｜ `onBarTap` 4943 ｜
`onSeekStep` 4951 ｜ `onSeek` 4962

**⑫ 评论（4994-5081 + 5446-5741）**
`openComments` 4994 ｜ `resolveReplyCtx` 5012 ｜ `closeComments` 5039 ｜
`onIbarBack` 5052 ｜ `toggleArticleComments` 5057 ｜ `playAid` 5074 ｜ `ensureReply` 5081 ｜
`replyTime` 5446 ｜ `onDescTap` 5452 ｜ `openReplyDetail` 5462 ｜ `closeReplyDetail` 5485 ｜
`loadReplies` 5489 ｜ `loadMoreReplies` 5511 ｜ `onComposeReply` 5539 ｜ `onSendReply` 5605 ｜
`postReply` 5615 ｜ `onWriteReply` 5650 ｜ `toggleReply` 5684 ｜ `loadMoreChildren` 5710 ｜
`moreChildren` 5732

**⑬ 三连/收藏（5090-5265）**
`csrfToken` 5090 ｜ `refreshAct` 5099 ｜ `onToggleLike` 5116 ｜ `onAddCoin` 5147 ｜
`loadFavFolders` 5187 ｜ `onFavPick` 5213

**⑭ seek/进度条（5276-5439）**
`articleImgW` 5276 ｜ `onSeekChanging` 5292 ｜ **`onSeekChange`** 5307 ｜ **`seekTo`** 5344 ｜
`reopenAt` 5406

**⑮ 登录/设置/更新（5741-6275）**
`onBack` 5741 ｜ `openSettings` 5763 ｜ `onGoLogin` 5766 ｜ `startQrLogin` 5773 ｜
`pollLoop` 5800 ｜ `onLoginSuccess` 5837 ｜ `onCancelQr` 5886 ｜ `onLogout` 5902 ｜
`onCycleVideoQuality` 5932 ｜ `checkUpdate` 5968 ｜ `autoCheckUpdate` 6022 ｜
`onUpdInstall` 6136 ｜ `runUpdateProbe` 6233

**⑯ 生命周期/资源（6275-6427+）**
`teardown` 6275 ｜ `startKeepScreen` 6321 ｜ `stopKeepScreen` 6336 ｜
`onShow` 6343 ｜ `onHide` 6377 ｜ `onUnload` 6427 ｜ `runLiveEndProbe` 6444 ｜
`runWbiStress` 6463 ｜ `runLiveAutotest` 6492

**⑰ 自检种子（6492-6990）**
只剩测试用，正常路径不进入。`autotest_seed.js` 驱动，deploy 脚本最后一步会关掉。

---

## 3. 播放状态机

### 3.1 对象形状

`play` 是**唯一**的播放真相，工厂在 `index.vue:1254-1256`：

```js
function idlePlay() {
  return { state: 'idle', session: null, positionMs: 0, frames: 0, note: '' }
}
```

| 字段 | 谁写 | 语义 |
|---|---|---|
| `state` | 见 3.2 表 | 六态字符串，**只允许**这 6 个值 |
| `session` | `onPlayItem` / `openVideo` 返回 / `reopenSession` | 会话快照：bvid/cid/aid/title/durationMs/live/rectPhysical/openArgs… |
| `positionMs` | tick 4752 `if (!seekWaiting) this.play.positionMs = st.positionMs`；seekTo 5382/5391；tryRecover | 毫秒播放位置 |
| `frames` | tick（跟 native 的 `frames` 同步） | 解码帧计数，用作「有没有在动」的判据 |
| `note` | 各处 | 左列状态行文案；`pnoteText` 1827 = `play.note || act.status` |

标签表 `STATE_LABELS` 1258-1265：idle:'' / loading:'取流中…' / playing:'播放中' /
paused:'已暂停' / ended:'已播完' / error:'出错'。
注意 `stateLabel` 1596 在 loading 态返回 '…'（不是 '取流中…'），因为左列窄，长文案会折行。

### 3.2 迁移图与改它的人

```
                         onPlayItem 2846
        ┌──────────────────────────────────────────┐
        │                                          ▼
     ┌──────┐                                   ┌─────────┐
     │ idle │                                   │ loading │
     └──────┘                                   └─────────┘
        ▲                                          │    │
        │ teardown 6275 (mode='browse')            │    │ openVideo 失败
        │ onPlayItem 再次进入                       │    │ → describePlayError
        │                                          │    ▼
        │                                    ┌─────────┐
        │                                    │  error  │
        │                                    └─────────┘
        │                                          │ reload/返回重试
        │          ┌───────────────────────────────┼──────────────────┐
        │          ▼                               ▼                  ▼
        │     ┌─────────┐  onTogglePlay 4865  ┌────────┐   isStreamEnded
        │     │ playing │◄───────────────────►│ paused │   (+tick 4794)
        │     └─────────┘   tick 4794 跟随     └────────┘         │
        │          │                                               ▼
        │          └──────────────────────────────────────► ┌───────┐
        │              tryRecover 4255 也直接置 ended          │ ended │
        │                                                  └───────┘
        │                                                       │ seekTo 5344
        │                                                       ▼ reopenAt 5406
        └───────────────────────────────────────────── 回到 playing
```

**逐个写者**（改状态机前必读）：

| 写入点 | 行号 | 迁移 | 说明 |
|---|---|---|---|
| `onPlayItem` | 2846-2980 | idle/任意 → loading → playing 或 error | 起播唯一入口。先在 2876 附近把 `play` 整个换成 `{state:'loading', session:{预览字段}}` —— 此时 session 是**假的**（只有 bvid/cid/title/cover/durationMs/qn，没有 openArgs），只够渲染左列骨架 |
| 同上失败分支 | ~2900 | loading → error | `note = describePlayError(r)`（`play_session.js:1247`） |
| 同上成功分支 | ~2950 | loading → playing | 顺带 `_rectKey=''`、`startPoll(myGen)` |
| `onTogglePlay` | 4865-4886 | playing ↔ paused | `if (s.state !== 'playing' && s.state !== 'paused') return;`（loading 期点击无效，避免在没管线时发 pause）。成功后 `syncChromeForState()` |
| tick 尾部 | 4794-4823 | → ended / paused / playing | **状态跟随**：native 说的算。这里是「auto-advance 后 state 不跟随」那类 bug 的修复点 |
| `tryRecover` | 4255-4295 | → ended | 先判 `isStreamEnded`，**绝不**在流末尾做自愈 seek（否则 pos>dur 被 clamp → 每 60s 无限循环） |
| `reopenAt` | 5406-5439 | ended → playing | 先 `closeSession` 再 `reopenSession`（native 在 has_session 时返回 PLAYER_ALREADY_RUNNING） |
| `teardown` | 6275-6315 | 任意 → idle | `mode==='play'` 时 `closeSession` 并 `play = idlePlay()` |

**不要写 `play.state` 的地方**：任何服务层文件。`play_session.js` 只返回 `{ok, state, positionMs…}`，让页面自己决定写不写。
这是 3.5.6 那次「四症状同源」事故的结构性教训（见 §11.1）。

### 3.3 一个易错细节：`holeVisible` 决定「洞」在不在

`holeVisible`（1611-1615）= `mode==='play' && (playing ‖ paused ‖ ended)`。
loading / error 时洞不挖开 → 中列显示 `.play-idle`（568 小电视 + 574 跳点 + 579 文案）。
所以改 `state` 会同时改**布局**：从 loading 到 playing 那一瞬间，`.play-idle` 消失、`<hole>` 出现。
这两者都是 flex 子项，切换会重排 —— 但**不会**触发 `setVideoRect`（几何由 `bands` 决定，不由 `holeVisible` 决定）。

---

## 4. 三个定时器的职责边界

全项目只有三处 `setInterval`。分清它们，能省掉一半调试时间。

| 定时器 | 周期 | 创建 | 清除 | 职责 |
|---|---|---|---|---|
| `_poll` | **1000ms** | `startPoll` 4296（4830-4837） | `stopPoll` 2255 | 主 tick：读 status、写 positionMs/frames、状态跟随、全部看门狗、字幕锚点刷新 |
| `_ccClock` | **250ms** | `startPoll` 4296（4845-4862） | `stopPoll` 2255 | 字幕/弹幕钟：推进 `cc.posMs`、调 `tickDm` |
| `_loadTimer` | **120ms** | `startLoadingAnim` 2271 | `stopLoadingAnim` 2278 | 只改 `ui.frame` 驱动小电视跳点动画 |

### 4.1 `_poll`（1000ms 主 tick）

`startPoll` 4296 顺序：先 `stopPoll()`（防重入），再重置一票一次性标志
（`_pollLogged / _audioDeadWarned / _audioOffWarned / _resyncNoteOn / _avRecoverAt /
_avRecoverCount / _avQuotaWarned / _hardQuotaWarned / _screenOffStallLogged / _seekNoteAt /
_noFrameAt / _livePlayed / _liveReconnectLogged`），然后建 timer。

`tick` 内部顺序**是契约，不许调换**（4444 有注释）：

```
1. 判 gen（异步回来先比 this.gen）
2. 按 state 开关加载动画
3. await readStatus(ctx)  ← 唯一一次 native 调用
4. 刷新字幕锚点 _ccAnchor（4483-4497）
5. 回写 play.positionMs（4752，seekWaiting 时不写）
6. seek 首帧判定 / seekNoteDone（4679-4729）
7. 流末尾判据 isStreamEnded（4514）→ 必须在所有看门狗之前！
8. 直播终止 / 直播重连（4546 / 4770-4792）
9. 无首帧兜底（4587-4605，NO_FRAME_FAIL_MS=15000）
10. A/V 巡检（4608-4638，STALL_SILENT_MS=8000）
11. hard stall（4641-4666，HARD_STALL_MS=25000）
12. 状态跟随 play.state（4794-4823）
```

**为什么 7 必须在 8-11 之前**（4444 注释）：播完时 `positionMs` 会略微超过 `durationMs`，
如果先跑看门狗，它会判定「卡住」→ 原地 seek 回末尾 → 又播完 → 无限循环。
真机现象是「视频播完后每隔几秒黑一下又出现最后一帧」。

**为什么 4 要判 `posStalled`**（3.5.16 事故）：缓冲时 `state` 仍是 `playing`，但 `positionMs` 不动。
只按 `state` 判 `frozen` 会让字幕按墙钟继续外推 —— 实测卡 12s，字幕提前 12s。
现在的判据是 `_tickPos===st.positionMs && _tickFrames===st.frames`（4483）。

### 4.2 `_ccClock`（250ms）

4845-4862 的顺序：**先 `tickDm`，再判 `ccActive`**。
为什么不放一起：弹幕需要 250ms 的定位精度（`DM_LATE_MS=300` 之外就丢），
字幕只需要跟着锚点走。两者共用这个钟但互不依赖。

外推公式（全文最重要的一行之一）：

```js
const a = this._ccAnchor;
const p = a.pos + Math.min(CC_EXTRAP_MAX_MS, Math.max(0, Date.now() - a.at));
this.cc.posMs = a.frozen ? a.pos : p;
```

`CC_EXTRAP_MAX_MS = 1200`（1198）。为什么封顶 1200：tick 1s 一次，正常误差 ≤1000ms；
封 1200 意味着「tick 连丢两次」就停在原地而不是冲到未来。

### 4.3 `stopPoll` 到底清了什么

`stopPoll` 2255-2267：

```js
if (this._poll) { clearInterval(this._poll); this._intervals.delete(this._poll); this._poll = 0 }
if (this._ccClock) { clearInterval(this._ccClock); this._intervals.delete(this._ccClock); this._ccClock = 0 }
```

- 清：`_poll`、`_ccClock`，并从 `_intervals` 登记簿里删掉。
- **不清** `_loadTimer`（那是 `stopLoadingAnim` 的事）—— 混清会导致进度条还在但动画停了。
- **不清** `_seekDebounceT` / `_tapT` / `_hideT` / `_autoChainT` / `_choiceT`（这些是 setTimeout，teardown 6321 那次才统一清）。
- `stopPoll` 可以在任何 state 调，幂等。

### 4.4 谁调 stopPoll

| 位置 | 行号 | 原因 |
|---|---|---|
| `onPlayItem` 开头 | 2846 段内 | 换片先停旧的 |
| `startPoll` 开头 | 4296 | 防重入 |
| tick 判 ended | 4514 段 | 播完不再轮询（省电，且 native 也没东西读了） |
| tick 判直播终止 | 4546 | 同上 |
| `tryRecover` | 4255 | 恢复失败/结束时 |
| `teardown` | 6275 | 退出播放 |

---

## 5. seek 全链路（带真实毫秒）

这是全项目最复杂的一条链路。**从手指抬起到字幕正确，中间有 4 层削峰、2 个判据、1 个已知 bug**。

### 5.1 时序总表（从松手开始计时）

| 时刻 | 位置 | 发生什么 |
|---|---|---|
| T+0ms | `onSeekChange` 5307 | 用户松手，拿 `seekDragMs` 当 target，`seekDragMs=null` |
| T+0ms | 5307-5335 | 清旧 `_seekDebounceT`，`logWarn('[bili] seek 排队 target=..ms（debounce 250ms，拖动中下发 0 次）')` |
| T+**250ms** | `SEEK_DEBOUNCE_MS`（1286）到期 | 调 `this.seekTo(target)` |
| T+250ms | `seekTo` 5344-5402 | `goal = clamp(target, 0, dur-1000)` |
| T+250ms | 5371-5382 | 四连：`note='定位中…'`；`play.positionMs=goal`；`_ccAnchor={pos:goal,at:now,frozen:true}`；记 `_seekFrames0/_seekNoteAt/_seekNoteTarget/_seekSawPending=false` |
| T+250ms | 5344 尾 | `await seekToAbsolute(ctx, goal, dur)`（= `play_session.seekTo` 780） |
| T+250ms | `play_session.js:780` | `ctx.player.seek(goal)` → `player.js:355` → native `js_seek` **立即返回** |
| T+250~500ms | `session.c:67` | worker 侧 `PB2_SEEK_DEBOUNCE_MS=250` **覆盖式** debounce（背靠背 seek 只做最后一次） |
| T+500ms | `do_seek` `session.c:4055` | 起新 ffmpeg(`-ss goal -c copy -copyts -f matroska`) → 拆旧管线 → 重建 → preroll |
| T+**~755ms** | 实测 | `seek(restart) done total ≈ 505ms`（`play_session.js:958-995` 注释） |
| T+**800~870ms** | 实测 | **首帧到达**（505 + 50~115ms preroll+首帧） |

> 注释里的「550~620ms」是**从 do_seek 开始算**到首帧；加上前端 250 + 原生 250 两层 debounce，
> 用户体感是 **800~900ms**。写优化方案时别把这两个数字搞混。

### 5.2 三段代码的分工

**(a) 页面侧 debounce** `onSeekChange` 5307-5335

```js
onSeekChange(e) {
  const dur = ...; this.seekDragMs = seekRatioFromValue(v, this.seekBarMax) * dur
  const target = this.seekDragMs; this.seekDragMs = null
  if (this._seekDebounceT) clearTimeout(this._seekDebounceT)
  logWarn('[bili] seek 排队 target=' + target + 'ms（debounce ' + SEEK_DEBOUNCE_MS + 'ms，拖动中下发 0 次）')
  this._seekDebounceT = setTimeout(() => {
    this.seekTo(target).then(null, err => logWarn('[bili] seekTo 异常: ' + ...))
  }, SEEK_DEBOUNCE_MS)
}
```

配套：`onSeekChanging` 5292-5299 **只**更新 `seekDragMs`（给左列时间文案用），一次都不下发。
这是 3.5.30 换原生 seekbar 后的定案 —— 老 DOM 版在 `touchmove` 里直接 seek，
一次滑动能发 30+ 次 `do_seek`，每次都拆管线，真机表现为「越滑越卡最后黑屏」。

**(b) 服务层钳制** `play_session.js:780-800`

```js
export function seekTo(ctx, targetMs, durationMs) {
  const dur = num(durationMs, 0)
  let t = Math.max(0, Math.round(num(targetMs, 0)))
  if (dur > 0 && t > dur - 1000) t = Math.max(0, dur - 1000)   // 末尾留 1s，否则立刻判 ended
  const r = ctx.player.seek(t)
  return { ok: true, positionMs: r.seekTargetMs > 0 ? r.seekTargetMs : r.positionMs, target: t, pending: !!r.seekPending }
}
```

**(c) 原生覆盖式 debounce** `session.c:67` + `do_seek` 4055
worker 收到 `PB2_CMD_SEEK` 后不是立刻做，而是把 `pending_seek` 记下来，
每轮循环看「距最后一次 seek 是否已满 250ms」，满了才 `do_seek`。
**语义是覆盖，不是排队** —— 连点 10 次只做最后 1 次，中间的都被丢掉。这就是「拖动中下发 0 次」的设计前提。

### 5.3 落地判定 `seekNoteDone`（A/B 两支）

`play_session.js:1015-1048`：

```js
export function seekNoteDone(st, frames0, targetMs, near, sawPending) {
  if (st.seekPending === true) return false            // 还没落回 false，一定没完成
  const grew = num(st.frames,0) > num(frames0,0)
  const nearTarget = isFinite(pos) && isFinite(target) && target > 0 && Math.abs(pos - target) <= tol
  if (target > 0 && grew && nearTarget) return true            // A 支：有落点，帧涨了且位置对
  if (sawPending === true && (grew || nearTarget)) return true // B 支：见过 pending 且（帧涨 or 位置对）
  return false
}
```

| 支 | 条件 | 何时命中 |
|---|---|---|
| A | `target>0` 且 `frames > frames0` 且 `|pos-target| <= 5000` | 常规 seek |
| B | `_seekSawPending` 为真 且（帧涨 **或** 位置对） | `do_seek` 收尾会 `pb2_probe_reset()` 把 frames 归零 → 只靠 A 的 `grew` 会等到超时，B 兜住 |

`_seekSawPending` 在 tick 里置真（4679-4729）：「本窗口内见过 `st.seekPending===true`」。
老 v1 播放器没有 `seekPending` 字段，读作 `false` → 永远走 A 支。

> 历史坑：3.5.16 之前用 `frames > frames0` 单判据 —— 那是**彻底假阳性**，正常播放每帧 +1。
> 结果每个 seek 都「立刻完成」，N 个 seek 全挤进同一个 debounce 窗口，真机表现为 seek 后乱跳。

### 5.4 超时兜底

两套超时，别搞混：

| 常量 | 值 | 定义处 | 作用 |
|---|---|---|---|
| `SEEK_NOTE_TIMEOUT_MS` | **4000** | `index.vue:1287` | 页面侧：`_seekNoteAt` 挂了 4s 还没「首帧到达」→ 强制作罢 |
| `SEEK_LAND_DEADLINE_MS` | 8000 | `play_session.js:985` | 服务层 `waitLanded` 的总预算（实测 550~620ms，13 倍余量） |
| `SEEK_LAND_NEAR_MS` | 5000 | `984` | 落点容差 |
| `SEEK_LAND_POLL_MS` | 100 | `986` | 轮询间隔 |
| `SEEK_FRAME_DEADLINE_MS` | 3000 | `987` | native 侧 `PB2_SEEK_TARGET_MS=800ms` 的 3.75 倍 |
| `PB2_SEEK_ASYNC_TIMEOUT_MS` | 3000 | `session.c:71` | worker 内自愈上限 |

超时后 tick 做的事（4700-4729）：重锚 `_ccAnchor={pos: positionMs, at: now, frozen: state!=='playing'}`，
并打 `'[bili] seek 首帧超时（..ms）'`。**不报错、不回滚**，因为 native 可能只是慢。

### 5.5 期间字幕被压制

`subtitleText` 1892-1904：

`if (this._seekNoteAt > 0) return ''`

- `_seekNoteAt` 在 `seekTo` 5378 置为 `Date.now()`，在「首帧到达」或 4s 超时时清 0。
- 千分之一的取舍：**画面还黑着，字幕已经到落点那句**，实测差 1.7~2.9s，看起来像 bug。宁可空。
- **不能**改 `ccActive` 来压制：那会把 18px 字幕带撤掉 → 改矩形 → 重建管线 → 更黑。
  这条注释在 1898-1903，是全项目「用状态压制视觉，不用几何压制视觉」的范例。

### 5.6 与弹幕的联动

`dm_overlay.c` 有 `DM_SEEK_BACK_MS=500`（71）与 `DM_SEEK_FWD_MS=3000`（72）：
往回 seek ≤0.5s 不重排弹幕；往前 seek >3s 清空当前屏。判定在 1324-1325。
这是 native 侧的策略，JS 不管 —— 但要知道「seek 后弹幕没马上回来」不是 bug。

---

## 6. CC 字幕链路

### 6.1 全景

```
initExtras 3827（起播后必跑，与 cc.on 无关）
  └ ensureMixinResult（wbi 签名材料）
     └ fetchPlayerV2Tracks  player_v2.js:151
          ├ 主路径 GET /x/player/v2         (player_v2.js:20)
          └ 风控回退 GET /x/player/wbi/v2   (player_v2.js:21)  ← 9 次重试 / 8 分门槛
        → tracks[] = {lan, lanDoc, url, subtitle_url, ai_status…}
          └ rankSubtitleTracks  subtitle.js:47   ← 语言硬过滤
             └ loadCcCues 3314
                  ├ 并发 fetchSubtitleCues × min(n, CC_TRY_MAX)
                  │    └ normalizeSubtitleUrl 269 → getRawJson → parseSubtitleBody 295
                  ├ subtitleFit 245 + subtitleKeywordFit 229 打分
                  ├ 三档判定 3406-3416 → 择优 3422-3426
                  └ 写 cc.{lanDoc,cid,cues} → applyVideoGeometry('cc')

运行期：
  _poll tick 1000ms  → 刷新 _ccAnchor{pos,at,frozen}   (4483-4497)
  _ccClock 250ms     → cc.posMs = a.pos + min(1200, now-a.at)  (4845-4862)
  subtitleText 1892  → cueAt(cues, cc.posMs) 二分  (subtitle.js:316)
  <text class="cc-text"> 597
```

### 6.2 候选池与选轨

**rankSubtitleTracks**（`subtitle.js:47-74`）—— **语言是硬过滤**：

- `want` 命中某语言 → **只留该语言**，其它全丢。
- 一条都没有 → 退回全表（这是「稿件没有该语言也该给点东西」的取舍）。
- 否则排序偏好：中文系 → ai-zh → 全部，按 `url` 去重。

> 真机教训：这是硬过滤，所以「切了语言却还是原来的字幕」必然是因为切到的语言在池子里不存在。

**打分**（两个纯函数，跑在 Node 单测里）：

`subtitleFit(cues, durationMs)` `subtitle.js:245-265`：**只看两条硬指标**

```js
ratio = 末条 toMs / durationMs        // 覆盖比
dev   = |ratio - 1|
reason: 'too-short' | 'too-long' | 'ok'
head  > 30000 && head > dur*0.25  →  'late-start'
无时长时 → { ok: true, ratio: 1, dev: 0 }
```

阈值：`SUBTITLE_FIT_MIN=0.55`（138）、`SUBTITLE_FIT_MAX=2.1`（139）、`SUBTITLE_FIT_TOL=0.30`（153）、
`SUBTITLE_FIT_GOOD=0.1`（159）、`SUBTITLE_DEV_TIE=0.05`（167）。

`subtitleKeywordFit(cues, title)` `subtitle.js:229-243`：标题关键词命中率
`{ok: kw>=0.18, kw, hit, keys}`；`SUBTITLE_KW_WEAK=0.09`（195）、`SUBTITLE_KW_KEYS=5`（199，关键词少于 5 个视为样本不足不判负）。

**三档判定**（`index.vue:3406-3416`）：

```js
const kwUsable = kwFit.keys >= SUBTITLE_KW_KEYS
const kwBad = kwUsable && !kwFit.ok &&
              !(kwFit.hit > 0 && fit.dev <= SUBTITLE_FIT_GOOD && kwFit.kw >= SUBTITLE_KW_WEAK)
const good = fit.ok && !kwBad
```

**择优**（3422-3426）：`if (!best || (good && !bestGood) || (good===bestGood && fit.dev < best.fit.dev - SUBTITLE_DEV_TIE))`
→ 并列带宽内**保留先到**（候选已按语言偏好排好）。

> 实测锚点：同一 cid 三个候选 ratio = 0.78 / 1.56 / 4.19（BV1j2sx6PE8p，73s）。
> 只有 1.56 那条是真字幕，另外两条是「AI 生成的别的视频的字幕」。
> 这就是为什么要 `dev` + 关键词双打分 —— 光看 `lan` 会给错。

**全不合格**（3441-3454）：`lanDoc=''、cid=myCid、cues=[]、dead=true`，
status `'该稿件暂无可用 CC 字幕（上游字幕与视频不符）'`，仍然 `applyVideoGeometry('cc')`。
`dead=true` 会让 `ccHasTracks`（1675）判假 → **字幕键从控制条上消失**（3.6.2 起的行为）。

### 6.3 URL 与解析

**normalizeSubtitleUrl** `subtitle.js:269-283`：

- 协议相对 `//…` → 补 `https:`
- `http:` → `https:`
- host 白名单 `SUBTITLE_HOSTS = ['hdslb.com','bilibili.com','biliapi.net','akamaized.net']`（27）
- 长度 ≤1000，含控制字符拒绝

**parseSubtitleBody** `subtitle.js:295-313`：

```js
fromMs = Math.round(Number(it.from) * 1000)
toMs   = Math.round(Number(it.to)   * 1000)
cues.push({ fromMs, toMs: Math.max(toMs, fromMs + 1200), text: cleanText(it.content) })
cues.sort(by fromMs)
```

- 最小 1.2s 窗：上游 `to<=from` 的坏数据（真机有），不修就永远显示不出来。
- `cleanText` 285-292：去 `<br>` / HTML 标签 / 换行。
- **字幕 JSON 没有 `code` 字段**，必须走 `client.getRawJson()`（`client.js:355`），不能走 `fetchView` 那套。

**cueAt** `subtitle.js:316-334` —— 二分：

```js
// 找最后一条 fromMs <= pos 的 cue，再判 pos < toMs，否则返回 ''
```

别改成线性扫：一支 2 小时视频 3000+ 条 cue，每 250ms 扫一次在 QuickJS 上是可测的卡顿。

### 6.4 运行期位置：为什么要 `_ccAnchor`

tick 1000ms 一次，如果 `cc.posMs` 直接等于 `play.positionMs`，字幕会**每秒跳一格**（实际是每秒更新一次，中间不动）。
所以要外推：

```js
// tick 4483-4497 建锚点
_ccAnchor = { pos: anchorPos, at: Date.now(), frozen: <四种情况> }

// _ccClock 250ms 外推
cc.posMs = frozen ? a.pos : a.pos + min(1200, now - a.at)
```

`frozen` 的四个来源：

| 条件 | 为什么 |
|---|---|
| `st.state !== 'playing'` | 暂停时位置不能动 |
| `posStalled`（`_tickPos===pos && _tickFrames===frames`） | 缓冲中，state 仍 playing 但画面不动（3.5.16 事故） |
| `seekBusy` | seek 窗口内跟落点走，否则字幕被摁在旧位置且不自恢复（3.5.32） |
| `seekWaiting` | 首帧没到，别外推 |

`anchorPos` 在 `seekBusy` 时取 `play.positionMs`（刚被 `seekTo` 设成 goal），其余取 `st.positionMs`。

### 6.5 开关字幕的代价（0.4~0.6s 黑屏）

`onCcToggle` 3053-3062：

```js
this.cc.on = !this.cc.on; this.saveCcSettings()
if (this.mode !== 'play' || this.isLivePlay) return
if (this.cc.on && !this.cc.cues.length) return this.reloadCc()   // 内部会 applyVideoGeometry('cc')
return this.applyVideoGeometry('cc')
```

链路：`applyVideoGeometry('cc')` 3654 → `buildVideoRect` 3613 → `player.setVideoRect`（`player.js:387`）
→ native `PB2_CMD_SET_RECT`（`session.c:5500`）→ **原地 seek 重建管线** → 0.4~0.6s 黑屏。

**这是已知且接受的代价**，不是 bug。注释在 3654-3729 有完整理由：
`render-rectangle` 是单向棘轮，只有重建才能放大（`session.c:5542-5550`）。
所以：**任何能不改矩形的实现都是更优解**。例如想在字幕带上多显示一行，不要加高 —— 那是重建。

另一个必须知道的后果：**开关字幕会重置播放位置判定**。
重建后 `frames` 归零，如果此时正好在 tick 中间，`posStalled` 会短暂为真 → 字幕冻结 1s 左右。正常。
---

## 7. 评论 / 回复 / 点赞数据流

### 7.1 唯一 HTTP 出口：`client.js`

所有 B 站请求都过 `services/bili/client.js`。**不要在别处 import net.js 拼 B 站 URL**，否则拿不到 wbi 签名和 cookie。

| 成员 | 行号 | 职责 |
|---|---|---|
| `BILI_API` | 19 | `https://api.bilibili.com` |
| `DEFAULT_UA` / `REFERER` | 20 / 22 | 笔端 UA + `https://www.bilibili.com` |
| `DEFAULT_TIMEOUT=15000` | 23 | |
| `WBI_NAV_TIMEOUT=7000` | 26 | 取 wbi 密钥的单独超时 |
| `apiHeaders` | 28 | UA / Referer / Cookie / Origin |
| `cookieFromSession` | 40 | 从 storage 的 session 组 Cookie 串 |
| `describeBiliCode` | 56 | code → 人话（-101 未登录 / -352 风控 …） |
| `buildQuery` | 111 | 拼 query（含 wbi 后的 `w_rid/wts`） |
| `createClient` | 120 | 工厂，返回下面这套方法 |
| `request / postForm / getBinary / getRawJson` | 158 / 183 / 281 / 355 | 四个出口 |
| `navRequest / fetchWbiKeys / fetchFinger` | 242 / 252 / 269 | wbi 材料 |
| `fetchView / fetchPlayurl` | 296 / 345 | 稿件信息 / 取流 |

**wbi 签名的三趟退避**（`client.js:226-240`）：

| 趟 | 通道 | 退避 |
|---|---|---|
| 1 | `jsapi.http` | 0ms |
| 2 | native `libcurl`（text GET） | 500ms |
| 3 | `jsapi.http` 再来 | 1200ms |

> 理由（`client.js:226-234` 注释）：笔端 YHttpManager 偶发 DNS 超时（`Resolving timed out after 6000 ms`），
> 现象是「首次 load search 失败(wbi)」。三趟短退避 + 双栈（jsapi / native）实测把成功率拉回来了。

**POST form 必须走 native**（`client.js:183-194` + `net.js:160`）：

- `jsapi.http` 的 `data` 会被**二次 JSON 序列化**，发不出 `a=1&b=2`。
- 所以 `postForm` 走 `libjsapi_httpjson.so` 的 `startPost/takeResult`。
- **2026-10-29 真机 bug**：`action.js` / `reply.js` 把**相对路径**传给 libcurl → 无 scheme 立即失败 → 点赞/投币/收藏/发评论全 `stage='transport'`，现象「点了没反应」。现在 `postForm` 内部统一补 `BILI_API`，别在外面拼。

### 7.2 reply.js：归一化字段

`normalizeReply` `reply.js:43-67` 输出的字段就是模板能用的全部：

```js
{ rpid, name, avatar, message, likes, ctime, rcount, liked }
```

| 字段 | 来源 | 坑 |
|---|---|---|
| `rpid` | `raw.rpid_str ‖ raw.rpid` | 缺则整条丢弃 |
| `name` | `raw.member.uname` | |
| `avatar` | `normalizeImageUrl(raw.member.avatar ‖ raw.member.face)` | **真机字段是 `avatar` 不是 `face`**；3.5.32 前取 `face`，头像恒空 |
| `message` | `raw.content.message` | 缺则丢弃 |
| `likes` | `Number(raw.like) ‖ 0` | 3.6.2 起**模板完全不渲染它**（见 §11.3） |
| `ctime` | 秒 | 显示要 ×1000 给 `formatHistoryTime` |
| `rcount` | 子回复数 | 用于「更多回复」按钮 |
| `liked` | `Number(raw.action) === 1` | 已实现未使用 |

`replyType` `reply.js:38-40`：

```js
t === 12 || t === 17 ? (t === 17 ? 12 : t) : 1
```

> 17 是历史遗留的「图文」type，实测请求返回 -404，统一映射到 12。

### 7.3 分页：主楼 `replies` 与子回复 `replyOpen`

**两套完全独立的分页**，别搞混：

| | 主楼列表 | 子回复（评论详情内） |
|---|---|---|
| data | `replies / replyPage / replyNoMore / replyLoading` | `replyOpen{root,items,shown,page,noMore,loading}` |
| 首次 | `loadReplies` 5489 | `openReplyDetail` 5462 |
| 更多 | `loadMoreReplies` 5511 | `loadMoreChildren` 5710 / `moreChildren` 5732 |
| 页大小 | `REPLY_PAGE_SIZE=10` | `CHILD_PS=20` |
| 接口 | GET `/x/v2/reply?type&oid&pn&ps=10&sort=2` | GET `/x/v2/reply/reply?type&oid&root&pn&ps=20` |
| 去重 | `loadMoreReplies` 内 `seen[rpid]` | 重置式（换 root 就换全部） |

**`shown` 递增而不是整表替换**（`replyOpen` 的设计核心）：

- `openReplyDetail` 成功后 `replyOpen.shown = min(4, items.length)` —— 一次只露 4 条。
- 模板 720-741 用 `v-for="ch in replyOpen.items.slice(0, replyOpen.shown)"`。
- 「更多回复」只把 `shown` 加 4，**不发请求**（数据已经在 `items` 里了）。
- 只有 `shown` 追平 `items.length` 且 `!noMore` 时才真的 `loadMoreChildren`。

这样做的理由：评论区整栏只有 274px 宽、266px 高，一次渲染 20 条子回复会明显掉帧。

### 7.4 发表评论

`onComposeReply` 5539 → 系统输入法（独立全屏 miniapp）→ `onWriteReply` 5650 → `onSendReply` 5605 → `postReply` 5615。

关键四点：

1. **`imBusy=true`**（`index.vue:5554` 附近）：系统输入法弹出时 Falcon 会调 `onHide`，而 `onHide` 在播放态会 `hideForBackground` 甚至 `teardown` —— 必须用 `imBusy` 压住。
2. **键盘避让**：`player.setVideoRect(0, 0, 1, 1)`。不能给 `0,0,0,0`：kmssink 把零宽高当「未设置」→ 回退铺满 480×960 → 盖死键盘（`session.c:5526-5536` 实测表）。
3. **csrf**：`csrfToken()` 5090 从 storage 读 `bili_jct`。缺失 → `replyStatus='请先在「我的」扫码登录后再评论'`。
4. 成功后清 `cinText` 并把新评论插到 `replies` 头部（不重拉列表，省一次请求）。

### 7.5 action.js：三连的三条连接口

| 动作 | 函数 | 行号 | 接口 | 备注 |
|---|---|---|---|---|
| 读状态 | `fetchViewState` | 93 | GET `/x/web-interface/view` | `parseViewState` 41-66 合并全站总数与本人状态 |
| 本人三连 | `fetchMine` | 69 | `/x/web-interface/archive/has/like` + `coins` + `favoured` | 三接口并行，`acceptCodes:[-101,0]` |
| 点赞 | `setLike` | 144 | POST `/x/web-interface/archive/like` | `like=1` 点赞、`like=2` 取消。**发 0 取消不掉** |
| 投币 | `addCoin` | 158 | POST `/x/web-interface/coin/add` | `multiply` 只认 1/2 |
| 收藏 | `dealFav` | 178 | POST `/x/v3/fav/resource/deal` | `rid=aid&type=2&add_media_ids&del_media_ids` |
| 收藏夹列表 | `fetchFavFolders` | 126 | GET `/x/v3/fav/folder/created/list-all` | 未登录 `data=null` → 空表；-101 → `needLogin` |

页面对应：`refreshAct` 5099 / `onToggleLike` 5116 / `onAddCoin` 5147 / `loadFavFolders` 5187 / `onFavPick` 5213。

**已实现但没人调**：`reply.js:191-220 setReplyLike`（POST `/x/v2/reply/action`）。证据：`grep REPLY_ACTION_URL` 只命中 `reply.js:35` 与 `208` 两处；`grep 'rp.likes' / 'liked'` 在 `index.vue` 零命中。→ 见 §11.3。

---

## 8. 播放几何

### 8.1 一句话

中列高 = 视频洞 + 字幕带（`bands.video + bands.cc`）**恒等于视口高**；运行期只有「开关字幕」（±18px）和「进出沉浸」（只平移不改尺寸）会改矩形。

### 8.2 `bands` 是怎么算的

`play_chrome.js:197-240 planBands(opts)`：

```js
total = max(CHROME_MIN_VIDEO, totalH)         // 80px 地板
full  = o.full === true && !live
chrome= o.chrome !== false && !live
wantCc= o.cc === true && !live
ccOwn = wantCc && (!full || ccFull)
top   = chrome ? topH : 0                      // 页面传 0
bar   = chrome ? barH : 0                      // 页面传 0（3.5.12 起）
cc    = ccOwn ? ccH : 0                        // 18
// 溢出时先吃 cc、再吃 top、再吃 bar
video = total - top - cc - bar
```

页面里的实参（`index.vue:1737-1763`）：

```js
planBands({
  totalH: this.L.num.height,   // 266
  chrome: true,                // 恒 true
  cc: this.ccActive,           // 只由它控制 ±18
  live: this.isLivePlay,
  full: false,                 // 全屏面板已下线
  ccFull: true, topH: 0, ccH: CC_BAND_H, barH: 0,
})
```

> 历史：`barH` 曾经是 30（中列底部一条进度条），3.5.12 下线移到左列后传 0。`stageStyle`/`ccBarStyle` 里如果看到 30 的痕迹，那是死代码。

`videoReserve`（`play_chrome.js:496`）：把 `bands` 翻译成「底部要让出多少」给 native 用。X6 `barOverlay:false` → 不许 UI 浮在画面上，所以 `reserve = cc + bar`。

### 8.3 从 `bands` 到平面矩形

```
bands.video / bands.cc          （CSS 像素，给 UI 用）
   ↓ bandBox(area, {top, cc, bar})        play_chrome.js:261
{x, y, width, height}            （逻辑坐标，中列带内）
   ↓ playVideoRectsFor(w, h, profile, live, box)   device_profile.js
{x, y, width, height} 物理矩形     （已含 PANEL_X_OFFSET=107 / yoffset）
   ↓ player.setVideoRect(x,y,w,h)        player.js:387
native PB2_CMD_SET_RECT          session.c:5500
```

**页面侧唯一实现**：`buildVideoRect` 3613-3651。它必须与 `videoBoxStyle` 1834 逐像素一致，否则会出现「DOM 挖的洞和平面不重合」→ 边缘露出下半截视频或黑边。

`buildVideoRect` 的两个分支：

```js
colH = p.layout.play.videoH + p.layout.play.seekH        // seekH 恒 0
area = ui.side ? {x:0, y:0, width:logical.width, height:colH}   // 沉浸：整宽
                : {x:videoArea.x, y:videoArea.y, width:videoArea.width, height:colH}
box  = bandBox(area, {top:b.top, cc:videoReserve(b, p.barOverlay), bar:0})
rects= playVideoRectsFor(s.width||640, s.height||360, p, s.live===true, box)
return { physical: rects, cropX: 0, cropY: 0 }
```

**cropX/cropY 恒 0**：3.5.x 曾用裁剪对齐，实测在 mppvideodec 上会和 swScale 打架出绿边，已弃用。注释 3613 附近：「矩形必须 fit 到画面本身，否则 add-borders 补 YUV=0 绿幕」。

### 8.4 `applyVideoGeometry`：唯一的下发闸门

`index.vue:3654-3729` —— **所有** setVideoRect 都过这里，它有三道闸：

```js
// 闸 1：只允许两种 tag
if (tag !== 'cc' && tag !== 'side-on' && tag !== 'side-off') {
  logWarn('[chrome] 几何恒定，跳过 setVideoRect (' + tag + ')'); return true
}

// 闸 2：state 不在可改状态 → 记脏，等 tick 补
if (state !== 'playing' && state !== 'paused') {
  this._rectDirty = true; this._rectPendingReason = tag; return true
}

// 闸 3：同值短路（防连点刷爆）
key = x+','+y+','+w+','+h
if (key === this._rectKey) return true
if (player.setVideoRect(...).ok) { this._rectKey = key; logWarn('[chrome] rect ' + key + ' (reason)') }
```

**会被闸 1 拦掉并打日志的 tag**（历史遗留调用点，看到日志不用管）：`'chrome-show' / 'chrome-hide'`（`setChrome` 3539 里调，恒被跳过）、`'full-on' / 'full-off'`。

**`_rectKey` 必须清空的两个时刻**：

| 时刻 | 行号 | 原因 |
|---|---|---|
| `onPlayItem` 成功后 | ~2934 | 3.5.28 事故：残留上一支的矮矩形 → 同值短路 → 平面停整列高 → 字幕被盖住 |
| `teardown` | 6275 | 换页面 |

### 8.5 为什么低频

因为**每次改矩形 = 拆管线重建**。X6 Pro 上实测 0.4~0.6s 黑屏。根因（`session.c:5542-5550` 注释）：kmssink 的 `render-rectangle` 是**单向棘轮** —— 缩小立即生效（240×427 → 1×1 OK），放大完全无效（1×1 → 240×427 试了 6 轮全停 1×1，PAUSED 循环 / sink READY / PLAYING / NULL 全部无效），唯一出路是 seek 重建。

所以产品层面接受了三条硬约束：

1. **控件显隐不改几何**（`setChrome` 调 `applyVideoGeometry('chrome-*')` 但被闸 1 跳过 —— 这就是故意的）。
2. **沉浸态只平移不改尺寸**（30 物理像素）：native 认 `size_same` 走 GStreamer overlay 快路径，日志 `SET_RECT ... via overlay [move only, no rebuild] (took=0ms)`。
3. **字幕开关是唯一被允许的重建**（±18px），并明确接受黑屏。

### 8.6 例外：双指缩放走 `PB2_CMD_ZOOM`（3.6.6，3.6.7 修可见带）

上面三条说的是 **SET_RECT（换盒子）**。双指缩放是连续手势，每帧都换盒子等于不可用，所以另开了一条命令：

```
JS  videoScale/videoPanX/Y ── buildVideoRect（基准物理矩形 + 物理缩放/平移）
     ├─ applyVideoGeometry('zoom') ── player.setVideoZoomView(可见带)   ← 3.6.7，布局变时才发
     └─ applyVideoGeometry('zoom') ── player.setVideoZoom(x,y,w,h)
         └─ PB2_CMD_ZOOM
             ├─ GstVideoOverlay.set_render_rectangle(dest)   ← 可见带内，sink 每帧自己读
             └─ GstVideoCropMeta(x,y,w,h)                   ← 每帧挂到 kmssink 的 buffer
```

- **buffer / videoscale caps / 管线状态一个都不动**。`ZOOM` 里没有 seek、没有 g_object_set(caps)、没有重建，所以 X7 Pro 上不再出现「缩一下黑 2~3 秒」。
- 目标矩形越出屏幕时：先把 dest 裁到 **可见带**（`g_w.zv_*`，`PB2_CMD_ZOOM_VIEW` 下发，默认整块面板），再把裁掉的比例换算成 buffer 内的源裁剪。kmssink 上游支持 CropMeta（`gst_buffer_get_video_crop_meta` → `src.x/y`），VOP2 硬件裁。
- **为什么必须按带裁而不是按面板裁（3.6.7）**：面板 480×960，UI 只占其中一条 —— X7 Pro 280 列（偏移 0）、X6 Pro 266 列（偏移 107）。按 `[0,480]` 裁时，2× 放大后的 dest(544×992) 被当成「480 列可见」，源裁剪只取半张图、可见的 280 列被压成 0.58 倍宽：画面比手势预期更"近"、平移行程被压缩到 58%，一推就到底。**这就是「全屏只能在中间一小块里挪」的根因**。
- `buf_w/buf_h` 优先用 `video_post_rate_desc()` 与 caps 同源算出的值；`swScale=0` 的机型没有这一步，`zoom_buf_size()` 从 sink pad 的 current caps 兜底读，读不到就**什么都不做**（绝不拿猜的尺寸去裁）。
- **ZOOM 绝不写 `g_w.rect`**：那是 caps 与 SET_RECT `size_same` 比较的基准，写入缩放后的 dest 会让下一次进出沉浸态被判成"换盒子"而白白重建，真重建时还会把放大倍数烤进 buffer。dest 存在 `g_w.zoom_rect`。
- 手势期间 **22Hz**（`scheduleZoomGeometry` 45ms）下发，松手补一次终值；手势中不弹「画面大小 XX%」（改到松手时提示一次）。
- 全屏平移是**自由式**：`clampVideoPan` 取「相册式下限」与「画面中心可到带边缘」的较大者 —— 只做相册式时，16:9 在 3.3:1 的带里纵向要 1.88 倍才开始有行程，1×~1.5× 时两个方向都像被锁死。
- X6 Pro（`swScale=0`）继续走 `SET_RECT` 的 `videocrop + overlay` 路径（3.6.4 已验证），不经过 ZOOM。
- 没有 overlay / crop-meta 的老固件：ZOOM 只做 dest（整块落在带内才贴），**不再回落 seek** —— 宁可这一帧不缩放，也不能把一次手势变成一次重建。
- 全屏最大倍率 **4.0**（原 16）：平面只有一块起播尺寸的 buffer，再大只是把同一张低分图拉糊。

### 8.6.5 3.6.14：整块回退到 3.6.11 的竖屏界面（两次实验都撤）

**发生了什么**：3.6.12 加了一颗「试竖屏界面（整页旋转）」的入口 + 一张 280x936 的预览页，
用来验证 falcon 画布认不认 `transform: rotate(90deg)`。真机结论：**不认**（用户：「没躺」）。
3.6.13 换了个思路 —— 既然布局坐标被转了、字形没被转，那就在设计坐标里**竖排**，
落到物理屏上就是横排正立（`.vp-page` / `.vp-row` / `.vp-c` 那一套）。真机结论：
**「UI 没有任何更改」**，那一整块没进渲染树。

**结论：竖屏界面这条路在 falcon 上到此为止。** 3.6.14 把两次实验全部撤掉：

| 撤掉的东西 | 位置 |
|---|---|
| `.vpui` 预览页 + 左列入口 + `vpuiTest` / `openVpui` / `closeVpui` / `vpuiBoxStyle` / `VPUI_W` `VPUI_H` | 全仓 `grep vpui` 零命中 |
| 三列的 `&& !vpuiTest`（恢复无条件渲染） | `.pleft` / `.pmid` / `.pright` |
| `.vp-page` / `.vp-row` / `.vp-c*` / `.vp-tab2*` + `VP_CHAR` / `VP_TITLE_ROWS` / `VP_DESC_ROWS` / `vpRowsOf` 等 | 全仓 `grep vp-page` 零命中 |
| 右列那条 `<template v-if="vpMode"> … <template v-if="!vpMode">` 包裹 | 恢复成 3.6.11 的单一分支 |
| 左列标题的 `v-if="!vpMode"` | 恢复 `class="ptitle"` 无条件渲染 |

**没有撤**（这些是 3.6.9~3.6.11 的成果，仍然有效）：竖屏稿的 `transpose 0/3`、
`vpMode` 判定、右列「详情 / 评论」两页 + 页签、右列高度账、设置里的「竖屏视频旋转 90°」与方向。

**下一步要动竖屏界面，必须先回答一个问题**：`.vp-page` 为什么没渲染 —— 是
`<template v-if>` 在 falcon 上的分支行为，还是 `scroller` 里放 row/column 不认？
没有 adb 的情况下没法取证，别在猜的基础上再叠一层改动。
test/run.js 现在锁的是「撤干净」（`grep` 零命中那几条），不是「做到了」。

---

### 8.6.4（已撤销，见 8.6.5）3.6.13：竖屏页的文字「转过来」—— 反过来用那 90°

> **3.6.14 已整块回退**。真机上「UI 没有任何更改」：`.vp-page` 那一套没进渲染树。
> 回退原因与仍然成立的那部分结论见 §8.6.5，本节的推理保留作历史记录。

3.6.12 的探针证明了一件事，而且是最关键的一件：**`transform: rotate(90deg)` 不生效**。
真机上 `.vpui-box` 只是被 `translate(936px,0)` 推到一边，文字仍然原样躺着（用户原话「没躺」）。
8.6.2 末尾那条「Falcon 画布没有旋转变换」到此彻底坐实。

但截图同时暴露了另一个事实：**布局坐标确实被转了**。

`direction=270` 把设计 (x,y) 映射成面板 `(y, 960-x)`（见 device_profile.js 头注释）；
文字节点的**位置**跟着这个映射走，**字形**不跟着走。于是：

| 设计里的排法 | 物理屏上的结果 |
|---|---|
| `flex-direction: row`（沿 x 横排一句话） | 变成**一列**从上往下的竖字，每个字正立 ← 3.6.11 的界面就是这个 |
| `flex-direction: column`（沿 y 竖排一句话） | 变成**一行**从左往右的横字，每个字正立 ← 3.6.13 要的 |

所以「让文字横过来」根本不是旋转，而是**在错的坐标系里用对的方向**：
一行字 = 一个 `column` 容器里塞 20 个 `<text>`，一个字一格。

结构（`.vp-page`，写在右列整块里，**几何一个像素都没动**）：

```
.vp-page   design: flex-row      → 物理纵向：标题 4 行 / UP+简介 6 行 / 页签 1 行 往下排
  .vp-row  design: flex-column   → 物理横向：一行字，20 个 .vp-c
    .vp-c  1.4957vw 正方格        → 物理屏上一个 14px 的字
```

- **20 × 14 = 280px** = X7P 竖屏可见宽度（面板 480 里居中的 280 列），一行正好铺满。
- 每行字数由 `L.num.height / VP_CHAR` 算，不写死 —— X6 是 266，会得到 19 字。
- **每行字符要反排**：设计 y 小的一侧落在物理屏**右边**（证据：左列信息卡在物理右、控制条在左，
  与用户截图一致），所以物理上从左往右读 = 设计 y 从大到小 → `seg.reverse()`。
- 半角空格换成全角（`\u3000`）：`<text>` 对半角空格测不出宽度，物理上会突然少一格。
- 标题从**左列搬到右列**：左列在物理屏上只有 130 多像素宽（信息卡一段），放不下 20 字，
  它只留「返回」；标题/UP/简介/页签全在右列那一页，物理上正好是手绘稿的下半屏。
- 页签那一段是**设计 column 里两个子块**，各占 140px → 物理上横向并排的「详情 | 评论」。

**为什么坚持不动几何**：视频矩形、hole、`SET_RECT`/`ZOOM` 全都没碰，所以这一版不可能
引入黑屏、绿边、错位（8.6.2/8.6.3 两次教训）。要动列宽（比如把视频放大到 430px 高），
必须同时改 `layout.play` 的 left/mid/right 与 `videoArea`，那是另一版的事。

---

### 8.6.3 3.6.11：竖屏模式的界面（用户手绘稿）

手绘稿的四段结构：`返回+标题 | 视频 | UP主+简介 | 评论·详情`。**画布不能旋转**（见 8.6.2 末尾），
所以这套界面是「重排两侧、不动视频」：

- `vpMode`（computed）= 播放态 + 当前会话是竖屏稿（`vpRotFor`）+ 开关开着。**不看开关本身**，
  否则横屏稿也会被套上竖屏界面。
- 左列：隐藏作者行（`.pup-row` 加 `v-if="!vpMode"`），只留返回/标题/提示/进度条/控制条。
- 右列：同一栏切两页，状态在 `vpTab`（'desc' / 'reply'），底部 `.vp-tabs` 两颗页签。
  - 详情页 = `.vp-up`（头像+昵称+时间）+ 简介（走展开态，全文交给 scroller）；
  - 评论页 = 原评论列表 + 输入框；
  - 骨架固定走「评论页」（`v-if="vpMode || epTabNow === 'reply'"`），分P/合集页签在
    `vpMode` 时让位 —— 否则页签条会落在骨架外面。
- 高度账在 `replyBodyStyle()` 里：竖屏模式 = `H - 24(页签) - (评论页 27(输入框))`。
  280 = 正文 + 输入 + 页签，一分不多。
- 视频矩形、hole 几何、native 命令**全部不变** —— 这次改动只碰 DOM 与 less，
  所以不可能引入黑屏/绿边/错位。

---

### 8.6.2 3.6.10：竖屏模式的「压扁 + 180°」根因

`jsapi_player2.c` 的 `open()` 里有一条老钳位：

```c
if (transpose < 1 || transpose > 3) transpose = 1;   /* ← 3.6.9 的竖屏模式就栽在这 */
```

竖屏模式要 `transpose = 0`（解码器不做面板补偿旋转），被这条钳位改成 1（rotation 90）。
于是竖屏源（1080x1920）被解码成横帧 1920x1080，再被 videoscale 塞进竖的平面矩形
272x480：**一边压扁 3 倍、一边又多转 90°**（90 + 面板 90 = 180）—— 真机看到的
「被压扁且旋转了 180 度」就是这一条，不是像素管线的问题。现在放行 0..3。

方向（躺倒朝哪一边）做成设置项 `bili_vp_flip`：`vpTranspose()` 返回 0 或 3
（native 的 3 = rotation 180），两者都是「再转 90°」，只是朝上那一边相反；切换走
`reopenForVpRotate()`（旋转是解码参数，运行期改不了）。

同时把 `buildVideoRect` 的平移映射改回**面板** transpose（3.6.9 曾按 vpRot 传 0，
等于在 270 面板上算错方向，竖屏模式里拖动是斜的）。

> **界面不会跟着转**：Falcon 画布没有旋转变换（`setViewPort(w)` 只是把 w 个设计像素
> 横向拉满画布；项目也实测过 `transform`/`@keyframes` 不可靠）。所以「竖屏模式」只在
> 视频平面这一层生效，三栏 UI 仍是横屏。要真做竖屏界面，得让框架支持画布旋转。

---

### 8.6.1 3.6.8：缩放"完全不起作用"的兜底与自诊断

3.6.7 把 ZOOM 的 seek 兜底删掉之后，如果固件上 `pb2_crop_meta_ready()` 为假，ZOOM 会掉进"只贴落在带内的矩形"分支 —— 放大时**一次都不下发**，用户看到的就是「缩放完全不起作用」。现在：

- `zoom_apply_nocrop()`：没有 crop 时按**等比收到面板内**的 dest 下发（缩小完全正确；放大能到面板边缘 ≈1.76×，再大就不长），绝不 seek、绝不变形。
- 符号解析全部加 **RTLD_DEFAULT 兜底**，`pb2_dl_gstvideo()` 依次试 soname + 6 条绝对路径。以前只认 `dlopen("libgstvideo-1.0.so.0")` 一个句柄：Buildroot 上没建 `.so.0` 软链时整条 overlay/crop 链路会**静默失效**（日志只有一行 `overlay api: unavailable`）。
- `zoomStat()`（JSAPI）+ `refreshZoomStat()`（页面）：松手 200ms 后读一次 native 的路径码，**只有异常时**才在「画面大小 xx%」后面贴后缀：
  | 后缀 | path/err | 含义 |
  |---|---|---|
  | （无） | path=1 | dest + crop meta，正常 |
  | `·仅缩放` | path=2 | crop-meta 不可用，等比收到面板内（≈1.76× 上限） |
  | `·未生效N` | path=3 | N 位掩码：2 无 buffer 尺寸 / 4 无 crop-meta / 8 无 overlay / 16 平面被隐藏 |

  用户没有 adb，这一行字就是唯一的现场取证入口。

---

## 9. 构建与部署

### 9.1 命令速查

| 目的 | 命令 | 备注 |
|---|---|---|
| 构建 AMR | `cd PenBili && node ../env/node_modules/aiot-vue-cli/src/cli.js -q -p` | =`npm run build`；`-q` 静默 `-p` 生产 |
| 开发构建 | 去掉 `-q -p` | `npm run build:dev` |
| 交叉编译 native | `npm run native` | = `powershell -File native/build.ps1` |
| 单测 | `npm test` | `node test/run.js`，320 条 |
| 部署 | `npm run deploy` | = `tools/deploy.ps1`，7 步 |
| WSL 一键 | `NODE_BIN=$PWD/node_modules/node/bin/node.exe bash tools/build-wsl.sh` | |

**Node 版本必须是 18**：22+ 报 `No such module: http_parser`（aiot-vue-cli 1.0.32 的绑定）。

### 9.2 产物

| 产物 | 路径 | 说明 |
|---|---|---|
| AMR 包 | `PenBili/8002026110200001.3_6_2.amr` | ≈273KB，落在包根（无 vue.config.js / outDir） |
| 中间件 | `PenBili/libs/libjsapi_player2.so` 等 | zig 交叉编译产物，打包进 AMR |

已存在的历史产物：`8002026110200001.3_5_28.amr` … `3_6_2.amr`（12 个）+ `PenBili.amr`。`deploy.ps1` 取最新 `PenBili*.amr`，回退 `appid.*.amr`。

### 9.3 native 交叉编译（`native/build.ps1`）

- zig 定位：`$env:ZIG_EXE` → `../env/pyzig/ziglang/zig.exe`
- target：`-Target arm|aarch64`，默认 aarch64（`$env:PENBILI_TARGET`）
- aarch64 用 `aarch64-linux-gnu.2.17` + `native/stubs-aarch64` + `native/stubs-aarch64-gst`
- **X6 Pro 必须 `-DPENBILI_KMS_ONLY=1`**（无 `/dev/fb0`）

产物三个：

| 文件 | 用途 |
|---|---|
| `libjsapi_player2.so` | 主实现（进程内 GStreamer）；会话级状态在 `session/session.c` |
| `libjsapi_player.so` | 旧回退（fb0 + aplay），X6 不可用 |
| `libjsapi_httpjson.so` | 原始 form POST + 二进制 GET |

源文件树：`httpjson.c / player.c / jsapi_player2.c / session/{session,cmd}.c / video/{kms_plane,dm_overlay}.c / source/src_http.c / audio/audio_out.c / core/{queue,clock,log}.c`。

### 9.4 部署 7 步（`tools/deploy.ps1`）

`adb` 定位顺序（21-24）：`$env:BILI_ADB` → PATH → `../env/adb/adb.exe`。

| 步 | 动作 | 判据 |
|---|---|---|
| 1/7 | 查设备 | `adb devices` 有且仅一台 |
| 2/7 | 取最新 AMR + 校验 ELF | `python tools/inspect_elf.py` 查两个 .so |
| 3/7 | push 到 `/tmp/bili_app.amr` → `miniapp_cli install` | **必须匹配 ret:0，否则 throw** |
| 4/7 | `miniapp_cli start 8080222437664451`（先切桌面） | |
| 5/7 | `miniapp_cli start 8002026110200001 index` | 页面名**不带 `--`** |
| 6/7 | captureFB / capture 取证 | 落 `profiles\evidence` |
| 7/7 | 两次进出残留检查 + 关闭自检种子 | |

**换版本前必须 `kill -9 /usr/bin/miniapp`**，否则 install 报占用。

### 9.5 日志

| 路径 | 内容 |
|---|---|
| `/userdata/applog/DictPen_*.log` | 设备主日志（旧文档写 `YD_PEN_APP.log`，两种都存在） |
| 过滤 | `grep -a '[bili]'`、`grep -a 'ImageLoader'`、`grep -a 'dynamic_load_jsapi'` |

**必须 `grep -a`**：日志含二进制字节，不加 `-a` 会被当 binary file 跳过。

**只有 `warn`/`error` 落盘**（`storage.js:100-107`：`export function logWarn(msg){ console.warn(msg) }`）。`console.log` 不进设备日志 —— 调试时写 `logWarn`。

验证视频上屏：

```
grep -a 'Esmart1-win0' -A9 /sys/kernel/debug/dri/0/summary
```

### 9.6 触摸（无 input tap）

只有 `send_event touch press/release X Y`。坐标换算（`tools/tap.sh`）：

```
ABS_X = round(screen_y * 480 / 266)
ABS_Y = 960 - screen_x
```

### 9.7 ⚠ 静音要求（当前会话硬约束）

**用户此刻在上课，设备必须保持静音。** 任何操作都不得：

- 写 ALSA 音量（权威源 `card1 Master` numid 54，**代码永不写 Master**）；
- 起播有声内容；
- 调 `setSound` / `bluealsa`。

native 侧只有在 `Playback Path == OFF` 时才切 SPK，正常路径不主动改路由。调试用 `kmsProbe` / `logTail`，不要用播放验证。

### 9.8 屏幕保活

`startKeepScreen` 6321 / `stopKeepScreen` 6336，`KEEP_INTERVAL_MS=20000`。`hal-screen keep` 只续 30s 窗口；30s 调暗、60s 熄屏。深熄态 `bl_power=4` 要**连发两次**。**`onHide` 必须停保活**（6377 段），否则后台一直亮着。
---

## 10. Falcon UI 方言坑清单

这一节是**写代码前的检查表**。每一条都在真机上出过事，注释里能查到事故编号。

### 10.1 结构 / 样式（会让整页黑屏的那类）

| # | 坑 | 正确做法 | 证据 |
|---|---|---|---|
| 1 | 没有 `<style>` 块的 .vue，样式规则**根本不进 bundle** | 每个 .vue 必须有 `<style lang="less" scoped>` | `index.vue:6986-6990` 注释「无 style 块 → 规则不进 bundle → 全黑」（2026-09-22 真机） |
| 2 | 样式块首行必须 `import "base.less"` | 照抄现有页面 | `base.less:14` 铁律 |
| 3 | `scoped` **不是真隔离**：实际全局合并 | 每个页面用**自己的类名前缀**（本页是 `p*`/`reply-*`/`cc-*`/`dm-*`/`rv-*`） | `base.less:14` |
| 4 | Weex 只支持**单类名选择器** | 不写 `.a .b`、不写 `.a.b`、不写属性选择器 | 全库无后代选择器 |
| 5 | 大面积重绘会**清视口**（透明背景才保得住 fb 像素） | 播放态根节点套 `.page-live`（background 透明） | `base.less:35-37`、`index.vue:4` |
| 6 | `text` 内容换行即不渲染 | `<text>{{x}}</text>` 写一行 | `base.less` 铁律段 |
| 7 | 图标字体 `falcon-icons` **不在包里** | 用 `assets/icons/*.png` + `<image>` | `index.vue:1014` 注释 |

### 10.2 布局

| # | 坑 | 正确做法 |
|---|---|---|
| 8 | 容器默认 `flex-direction: column` | 横向要显式写 `flex-direction: row` |
| 9 | `flex: 1` 简写**无效** | 写三连：`flex-grow: 1; flex-shrink: 1; flex-basis: 0`（`.pctrl-btn` 就是这么等分的，`README:780`） |
| 10 | **没有可靠的 `position: absolute` / `z-index`** | 浮层一律用 `v-if` 整栏替换（评论详情 720、互动面板 627、收藏夹 666） |
| 11 | 反过来的坑：`v-if` 关掉一块会让兄弟节点重排 | 沉浸态用 `.pside-fill` **占位不渲染内容**（106 / 619） |
| 12 | 不渲染的区域会露出**上一屏 fb 残留** | 该占的像素必须占（直播右列 `.pright-fill` 848） |
| 13 | `scroller` 靠**自己测到的**尺寸工作，内容变高不会自动重测 | 网格要留 4~12px 余量（`x7pro-adaptation.md:136`） |

**尺寸单位**（`docs/units.md`）：1vw = 9.6px、1vh = 2.66px。

- 横向用 `vw`：`1.0417vw ≈ 1 逻辑像素`。
- 纵向用 `vh`。
- **字号不许写 px**（0 处）。
- 刻意保留 159 处 px：17 处 KMS 对齐矩形、102 处二维码点阵、28 处零值/1px hairline。
- 近正方形元素**两个方向都用 vw**（否则 960:266 的非等比会把圆压成椭圆）。

### 10.3 数据 / 渲染

| # | 坑 | 正确做法 | 证据 |
|---|---|---|---|
| 14 | 展示文案写在 **method** 里 → 渲染成 `function bound xxx` | 文案放 `data()` 或 `computed` | 方言硬约束 |
| 15 | `this.$set(obj, k, v)` **不触发重渲染** | 替换整个对象/数组（`onFavPick` 5236-5245 用 `map` 复制） | `index.vue:5231-5234` 真机记录 |
| 16 | `:class` 里**调用方法**没有先例，行为不可靠 | 预先算成 computed（`loadDot0/1/2` 5265-5273） | `index.vue` 注释 |
| 17 | 跨 `<template>` / `<div>` 的 `v-else-if` 链**支持不稳** | 每条分支写**独立互斥 v-if**（互动面板 620-664、ep-tabs 698） | 注释明说「v-else 分支照样渲染 → 面板叠成一团」 |
| 18 | `template v-for` + 内层 `v-for` 真机**只渲染第一组** | 扁平化成一维数组（`epSeasonRows` 2143-2160） | `index.vue` 注释 |
| 19 | 带 `lines: N` 的 `text` 放进 `scroller` 会**先截断再滚**，等于白滚 | 折叠/展开切换**不同的类**（`desc-text-fold` ⇄ `desc-text`） | `base.less:1768`、`index.vue:746` |
| 20 | `lines` 是 Weex 专属样式，不是标准 CSS | 只和 `text-overflow: ellipsis` 一起用 | `base.less:1775-1778` |
| 21 | 没有可靠的 `@keyframes` / `transform` | 用 `setInterval` 120ms 改样式做动画（`startLoadingAnim` 2271，`loadAnim` 1886） | `index.vue:565/1359/2269` 三处注释 |
| 22 | `touchmove` 快滑**丢事件**（x=100→420 应 80.6% 只收到 66%） | 用原生 `<seekbar>`（设备里是 `JQuick::WXExternalSlider`） | `index.vue:5252-5261` |
| 23 | 点击**不一定从子节点冒泡** | 父子都绑 `@click`（`.pvideo` 560 与 `<hole>` 563），并用 60ms 连点闸 | `onVideoTap` 4901-4939 |

### 10.4 生命周期 / API

| # | 坑 | 正确做法 | 证据 |
|---|---|---|---|
| 24 | `onHide` / `onUnload` **可能不回调** | 关键清理不依赖它们；`teardown` 由 ops 主动调 | `base-page.js:1-59`（`release()` 兜底） |
| 25 | 弹系统输入法会触发 `onHide` → 播放页被 `hideForBackground` 甚至 teardown | `imBusy=true` 压住 | `index.vue:5554` 附近 |
| 26 | `$falcon.navBack` **可能不存在** | 本项目**根本不用它**：单页应用，返回 = `onBack()` 5741（纯状态切换） | `grep navBack / closePageByName` 在 `src/` **零命中** |
| 27 | `$falcon.env` 报的屏幕尺寸**不可信**（报面板 480×960） | `buildProfile({env})` 内部回退机型预设 | `app.js:16-27` |
| 28 | `console.log` **不落盘** | 调试用 `logWarn`（内部 `console.warn`） | `storage.js:100-107` |
| 29 | 定时器不清理会跨会话泄漏 | 统一走 `this._timers` / `_intervals` 登记簿，`teardown` 6275 清 | |

**可用的 `$falcon` API**（源码里实际出现过的全集，别猜别的）：

`navTo` / `env` / `App` / `Page` / `on` / `off` / `jsapi` / `useDefaultBasePageClass`

### 10.5 原生 / 平面相关（会让画面出错的那类）

| # | 坑 | 正确做法 | 证据 |
|---|---|---|---|
| 30 | 视频平面 zpos 高于 UI，**DOM 盖不住画面** | 让 UI 像素或烧进帧（全文核心约束） | `player.js:400-430` 注释 |
| 31 | 零宽高的 `setRect` **不会隐藏**，会回退全屏 | 隐藏一律用 `1×1` 放在 (0,0) | `session.c:5526-5536` 实测表 |
| 32 | `render-rectangle` 只能缩不能放（单向棘轮） | 要放大只能 seek 重建 | `session.c:5542-5550` |
| 33 | 改矩形时管线还没起，命令被**直接丢弃** | 先记 `_rectDirty`，等 tick 补发 | `session.c` `'SET_RECT ignored: no live pipeline'` |
| 34 | 矩形必须**贴合画面比例** | 交给 `playVideoRectsFor`，别手算 | `buildVideoRect` 3613 注释（否则 add-borders 补 YUV=0 → 绿幕） |

---

## 11. 已知 bug / 易错点

分三类：**已确认的缺陷**（可修）、**已知取舍**（不是 bug，别「修」）、**历史事故**（改代码时别踩回去）。

### 11.1 已修复 ①：字幕与画面不同步（三症状，3.6.3~3.6.6）

> **状态：已修复并真机验证**（用户 m01791 的三个症状全部覆盖）。
> 下面保留原始病灶分析（它仍是理解这块的前提），修法在 §11.1.1~§11.1.4。

**用户实测症状（m01791，逐字）**：「在开始播放后，没拉进度条时，字幕慢于画面0.5秒；
在拉动进度条后，字幕还是没有出现，需要关闭再开启才会出现，并且在出现后字幕快于视频0.5-1秒」。

### 11.1.0 原始病灶：seek 之后字幕比画面早 300~500ms

**症状**：拖进度条松手，画面黑着，字幕已经跳到落点那句；画面出来后字幕超前一点点，
下一次 tick（最多 1s）才追平。看 1~2 秒的错位，快速连拖时更明显。

**病灶**：`index.vue:5394`

```js
// seekTo 成功分支（5344-5402 的末尾）
this.play.positionMs = r.positionMs;
this._ccAnchor = { pos: r.positionMs, at: Date.now(), frozen: false };   // ← 这里
```

**为什么错**：`play_session.seekTo` 780 **不等落点**就返回了 ——
它只是把 `PB2_CMD_SEEK` 投递给 worker（`player.js:355` 注释：「v2 侧立即返回，
实际 seek 在 worker 线程做覆盖式 debounce；JS 层不需要也不能 await 落点」）。
此刻管线正在拆、ffmpeg 正在重起，**画面还有 550~620ms 才出来**，
但 `frozen` 已经被置成 `false` ——
`_ccClock`（250ms）下一拍就按**墙钟**从 `r.positionMs` 外推：

```
cc.posMs = a.pos + min(1200, now - a.at)
```

于是字幕以真实时间往前走，画面还停在黑屏。差值 = 首帧剩余时间 ≈ **300~500ms**
（550~620ms 里已经过去了 100~250ms）。

**为什么 tick 兜不住**：tick 4483 确实会在 `seekBusy` 时把 `frozen` 置回 `true`，
但 tick 是 **1s 一次**。5394 到下一个 tick 之间那一拍 250ms 钟已经跑过了。
所以这不是「完全没管」，而是「管晚了一拍」。

**正确写法**（三选一，从保守到激进）：

```js
// 方案 A（最小改动）：落点未知就别解冻
this._ccAnchor = { pos: r.positionMs, at: Date.now(), frozen: true };
// 解冻交给 tick 的「seek 首帧到达」分支（4700-4729），它会把 frozen 重算成 st.state !== 'playing'

// 方案 B：条件和 tick 对齐
this._ccAnchor = { pos: r.positionMs, at: Date.now(), frozen: this._seekNoteAt > 0 || this.play.state !== 'playing' };

// 方案 C：别在 seekTo 末尾碰锚点，让 _seekNoteAt 生命周期独占它（需要同步改 subtitleText 的压制条件）
```

**验证方法**：拖一次进度条，`grep -a 'seekTo' / 'seek 首帧到达' `看两行日志的 `ccDelta` 字段 ——
日志里已经带了 `cc=.. anchor=.. ccDelta=`（4679-4729），正常应 ~0，出 bug 时是负数（字幕超前）。

### 11.1.1 修复 A（3.6.3）：seek 首帧判据要真的看到帧

**现象**：真机每一条「seek 首帧到达」日志都是 `frames=0`，耗时 1187~1838ms。

**原因**：`session.c` 的 do_seek 收尾顺序是 `patch_position(clamped)` → `patch_seek(0, clamped)` →
`pb2_probe_reset()`：**pending 落回与帧计数归零是同一瞬间**，而 `seekNoteDone()` 的 B 分支
`sawPending && (grew || nearTarget)` 里 `nearTarget` 因位置被 patch 成落点而恒真 →
画面还在重建就判「首帧到达」→ `_seekNoteAt` 归零 → `subtitleText` 的 seek 门解除 → 字幕先张嘴。

**修法**（`index.vue` tick 的 seek 段）：

```js
const frameReady = Number(st.frames) > 0;
if (frameReady && seekNoteDone(st, this._seekFrames0, this._seekNoteTarget, SEEK_LAND_NEAR_MS, this._seekSawPending)) {
```

`pb2_probe_reset()` 保证帧计数从 0 起算，所以 `frames > 0` 等价于「新管线真的出过帧」。
同时 `seekTo` 末尾的重锚改成 `frozen: true`，解冻交给 tick —— 不要在一次 `await` 返回后就解冻。

### 11.1.2 修复 B（3.6.4）：位置毛刺不许把锚点钉到片头

**现象**：关字幕再打开，字幕跳到片头附近（真机 cc 从 43023 掉到 115）。

**原因**：`teardown_pipeline_ex()`（`session.c:2990`）会把 `positionMs` patch 成 0，
任何重建（SET_RECT / 看门狗 recover）都会让 status 短暂报 `positionMs=0`；
`onCcToggle` 重锚时读 `this.play.positionMs`，撞上这个毛刺就把锚点钉到 0。

**修法**（三层）：

1. 常量 `POS_GLITCH_MS = 5000` + `_lastGoodPos`：tick 里若 `_lastGoodPos - st.positionMs > POS_GLITCH_MS`
   （且不在 seek 中）就沿用 `_lastGoodPos`，并打一条 `[bili] 位置毛刺：…`。
2. `onCcToggle` 重锚时 `nowPos <= 0 && _lastGoodPos > 0` → 用 `_lastGoodPos` 兜底。
3. `resetExtras()` 必须清 `_lastGoodPos`，否则换片后新片开头位置小于上一支末位置会被误判成向后跳。

### 11.1.3 修复 C（3.6.5）：重试链不许抹掉已经好的字幕 + 并发去重

**现象**：拖动进度条后字幕不出现，必须关再开才回来。真机日志（13:44:04 → 13:44:06）：
第 2 轮 `[cc] loaded 43 cues`，**2.1 秒后**第 3 轮 `候选全部不合格` 把 43 条覆盖成 `[]`，
`ccActive` 掉成 0，之后再没恢复。

**原因**：`loadCcCues` 的三个失败分支（`!cands.length` / `!best` / `!best.good`）都会无条件清空 `cc.cues`；
而 `pullCcUntilGood` 在不同入口（`initExtras` 自动拉 + 用户点字幕键 `reloadCc` + 切集 + 登录补拉）
可能**并发两条链**，各自轮次计数不同步，后到的那条空手结果把先到的好结果抹了。

**修法**：

1. 新方法 `ccHaveGoodCues()`：`cc.cues.length > 0 && cur > 0 && cc.cid === cur`。
2. 三个失败分支**前面**都插一道 `if (this.ccHaveGoodCues()) { logWarn(...); return true; }`。
   已经有一份属于当前 cid 的好字幕时，任何一轮失败都不许动它。
3. `pullCcUntilGood` 开头 `const myChain = ++this.cc.chain;`，循环里的守卫改成
   `if (this.gen !== myGen || myChain !== this.cc.chain) return false;` —— 只有最后一条链能落库。
   `cc.chain` 在 data 里、`resetExtras()` 里清零。
4. 成功落库时立刻重锚（cues 是并发下载完才写的，写的那一刻必须重对时钟）。

### 11.1.4 修复 D（3.6.6）：computed 的依赖必须被无条件采集 ★ 最隐蔽的一条

**现象**：seek 之后画面早就恢复了，`ccA=1 ccO=1 cues=99`、cc 一直贴着 pos、
探针按 pos 算出的 `exp` 非空，**但 subtitleText 恒为空串，连续 6 秒不恢复**；关再开立刻正常。

**原因**：`subtitleText` 是 **Vue computed**，依赖只在**求值那一刻**采集。
3.6.1 把 seek 门放在取句之前：

```js
if (this._seekNoteAt > 0) return '';   // ← 在这里早退
return cueAt(this.cc.cues, this.cc.posMs + CC_LEAD_MS);
```

seek 窗口里它提前 return，**根本没读到 `this.cc.posMs`** → cc.posMs 没进依赖表。
而 `this._seekNoteAt` 是普通实例属性（不在 `data` 里、非响应式），tick 把它归零不触发任何失效；
之后 cc.posMs 每 250ms 变化也不在依赖里 → **computed 永久返回缓存的空串**，
直到用户关再开（`cc.on` 变了，命中 `ccActive` 的依赖）才重新求值。

**修法**：先把位置读出来，让 `cc.posMs` 无论如何都进依赖表，再判门：

```js
const ccPos = this.cc.posMs;
if (this._seekNoteAt > 0) return '';
return cueAt(this.cc.cues, ccPos + CC_LEAD_MS);
```

> **这是本仓最容易复发的一类 bug**：任何「computed 里按某个非响应式开关提前 return」的写法，
> 都要保证它关心的响应式字段在 return 之前已经被读过。`test/run.js` 已有断言锁这一条。

### 11.1.5 修复 E（3.6.5）：取句提前量 CC_LEAD_MS

`cctrace` 探针在健康阶段实测 `dcc = cc.posMs - positionMs` 稳定在 **-170~-290ms**
（一半是 250ms 字幕钟的采样台阶，一半是 Falcon 文字层比 KMS 视频平面晚一帧）。
所以 `subtitleText` 取句时用 `ccPos + CC_LEAD_MS`（260ms）—— **只决定显示哪一句**，
`cc.posMs` 本身不动，探针的 dcc 口径不受影响。上限别超过 400，否则句间空档会被吃掉。

### 11.1.6 复测判据（`ccTrace` 探针）

种子：`{"version":1,"enabled":true,"autotest":true,"ccTrace":12}`（见 §9）。日志里看 `[cctrace]`：

| 字段 | 含义 | 合格线 |
|---|---|---|
| `cues=` `ccA=` `ccO=` | 字幕可用性 | 必须 `>0` / `1` / `1`，否则这一轮无效（探针会自己换片） |
| `gate=1` 期间的 `len` | seek 窗口 | **必须恒为 0** |
| 首帧之后 `len` | 字幕有没有出来 | **必须 >0**（3.6.6 修的就是这里恒为 0） |
| `dcc` | cc.posMs − pos | 健康阶段 -100~-300ms 正常 |
| 关再开那一瞬 `cc` vs `pos` | 重锚是否及时 | 差值 < 400ms |

⚠ 测 seek 必须确认视频**不在片尾**：`target = pos + 90s` 撞到片尾会让 p3/p4 全部失效
（pos 停住、anchor 老化到 -12000ms、cc 冻结）。
### 11.2 已修复 ②：简介「展开简介」点了没反应（3.6.4，真机验证通过）

> **状态：已修复**。根因是 falcon 的 `lines` 是 text 的**创建期节点属性**，同一节点靠 `:class`
> 去掉 `.desc-text-fold` 撤不掉 `lines:4`；且同 tag 的 `v-if/v-else` 在 Vue2 里是原地 patch，
> 只加 `v-if` 等于没拆节点。修法是两个独立 `<text>` + **不同 `:key`** 强制重建。
> 真机证据：`[desc] open=1 len=147`，折叠态 4 行带「…」，展开后 7 行全文 + 「收起简介 ▲」。


**症状**：右列最上方简介块，点一下提示从「展开简介 ▼」变成「收起简介 ▲」（说明 `descOpen` 确实翻转了、
模板确实重渲染了），但正文高度没变，仍然 4 行 —— 或者高度变了但 `scroller` 滚不到新增的部分。

**已排除**：状态没接上。`descOpen` 全库只有 4 处（1381 定义 / 3005 复位 / 5453 取反 / 753-754 使用），
`onDescTap` 5452-5454 就是一句取反，**逻辑是对的**。类名切换也写对了：
`:class="descOpen ? 'desc-text' : 'desc-text desc-text-fold'"`（753）。

**病灶候选**（按可能性排序，都指向同一层：falcon 的 `text` 节点在 class 变化时不重新测量）：

| 候选 | 机制 | 如何判定 |
|---|---|---|
| A. `lines` 是 Weex 节点属性，只在**创建时**生效 | class 从 `desc-text-fold` 换成 `desc-text`，节点已存在 → `lines:4` 不被撤销 | 把折叠/展开做成**两个不同节点** + `v-if`（重建节点），立刻能验证 |
| B. `scroller` 缓存内容高度 | 文本变高了，但滚动范围还是旧的 → 看到的是「展开无效」或「滚不到底」 | 展开后手动滚一下，看能不能滚出第 5 行 |
| C. 外层 `.desc-box` 是 flex 子项且没给高度 | 父容器按旧内容高度约束子项 | 展开后看 `.desc-box` 的边框/底色是否变高 |

**最快的验证手段**：在 `onDescTap` 里临时加 `logWarn('[desc] open=' + this.descOpen)`，
再用 `tools/` 里的取屏工具抓一张 —— 如果提示文字变了而正文没变，就是 A/B（渲染层），
如果提示文字都没变，才是逻辑层（那才是 5453 的问题）。

**推荐的修法**（绕开方言不确定性，成本最低）：

```html
<!-- 折叠态与展开态用两个独立节点，靠 v-if 重建；不要只换 class -->
<text v-if="descOpen" class="desc-text">{{ playDesc }}</text>
<text v-else class="desc-text-fold">{{ playDesc }}</text>
```

> 注意：本仓 `test/run.js` 里有针对「没有简介不显示简介框」的接线测试（6377-6391），
> 改这块要顺手补一条「展开态必须无 lines」的断言，否则下次回归没人拦。

### 11.3 已修复 ③：评论没有点赞入口（3.6.2，真机验证通过）

> **状态：已修复**。`reply.js` 加了 `setReplyLike()`（POST `/x/v2/reply/action`），
> 播放页评论详情与图文详情两处模板都加了「👍 数量」按钮（图标复用 `assets/icons/like.png`，
> 主楼 15px / 子楼 13px 的缩小版），乐观更新 + 失败回滚。
> 真机证据（replyProbe）：`likes 180 → 181 → 180`，`liked 0 → 1 → 0`，tip 「已点赞 / 已取消赞」。


**症状**：评论区每条只有 头像 / 昵称 / 时间 / 正文（`index.vue:757-771`），没有赞数、没有点赞按钮。

**这是两次产品决策叠加的结果，不是漏写**：

1. 3.5.32 按用户要求删掉了 `▲ 赞数` 前缀与「查看 N 回复」（`docs/ai-policy.md:19-20`；
   `index.vue:764-766` 注释），位置让给时间。
2. 同批把「行内展开子楼」也删了（子楼只在详情页出现），于是详情页成了唯一能点赞的地方 ——
   而详情页也没做。

**代码现状**：

- 数据已经拿到了：`reply.js` `normalizeReply` 输出 `likes` 与 `liked`（`43-67`）。
- 接口已经写好了：`reply.js:191-220 setReplyLike`（POST `/x/v2/reply/action`，
  `action=1` 赞 / `action=0` 取消）。
- **页面零调用**：`grep REPLY_ACTION_URL` 只命中 `reply.js:35` 与 `208`；
  `grep 'rp.likes' / 'rp.liked'` 在 `index.vue` 零命中。

**要补的话**（三步，全在 L3 + 一次 L2 复用）：

1. 模板 769 之后加一行：`<text class="reply-like" @click.stop="onReplyLike(rp)">{{ rp.likes || '赞' }}</text>`。
   `.stop` 必须加，否则会同时触发 `.reply-item` 的 `openReplyDetail`（760）。
2. L3 加 `onReplyLike`：登录判 `hasLogin` → 取 `csrfToken()` → `setReplyLike(client,{oid,type,rpid,action})`，
   成功后**替换 `replies` 里的那一条**（不要 `this.$set`，见 §10 #15）。
3. L2 不用改 —— `setReplyLike` 已经处理了 `acceptCodes` 与错误描述。

### 11.4 已知取舍（不是 bug，别「修」）

| 现象 | 为什么这样 | 位置 |
|---|---|---|
| 开关字幕黑 0.4~0.6s | 改矩形必重建管线，`render-rectangle` 是单向棘轮 | `session.c:5542-5550` |
| 起播慢 1.7~2.4s | 必须先 PAUSED 等分支就绪再 PLAYING，否则首帧被 max-lateness 成批丢弃（「从第 3 秒开始播」） | `README:190` 段 |
| seek 要 800~900ms | 两层 250ms debounce + 505ms 重建 + preroll | §5.1 |
| 每支视频字幕默认关 | 3.5.26 产品决策：`onPlayItem` 里硬置 `cc.on=false`，`loadCcSettings` 也不读 `on` | `index.vue:3040-3049` |
| 没有字幕的稿子不画字幕键 | `ccHasTracks` 1675 先判 `dead` | 3.6.2 |
| 评论一次只显示 4 条子回复 | 274×266 的栏里渲染 20 条会掉帧 | §7.3 |
| 界面无 emoji / 无几何符号 | 产品规范 | `docs/ai-policy.md` |
| 关于区免责声明不放状态行 | 法律声明不是状态提示 | `ai-policy.md:67-72` |

### 11.5 历史事故（改代码时最容易踩回去的 6 个）

| # | 事故 | 症状（用户视角） | 根因 | 现在的位置 |
|---|---|---|---|---|
| 1 | **TDZ 四症状同源**（3.5.6） | 进度条不动 / 字幕不出 / 互动不连播 / state 不跟随 | tick 在函数**开头**读了函数**末尾**才 `let` 声明的 `seekWaiting` → ReferenceError → 整个 tick 在 await 之后中断 | `index.vue:4483-4497` 注释 |
| 2 | **缓冲时字幕飞走**（3.5.16） | 卡 12s，字幕提前 12s | 缓冲时 `state` 仍 `playing` 但 `positionMs` 不动，只按 state 判 frozen | `index.vue` `posStalled` |
| 3 | **矩形 key 残留**（3.5.28） | 字幕键开着却没字幕，关一下再开才正常 | `_rectKey` 没清 → 新会话算出同值 → 短路 → 平面停在整列高盖住字幕 DOM | `onPlayItem` ~2934 |
| 4 | **相对路径 POST**（2026-10-29） | 点赞/投币/收藏/发评论点了没反应 | `action.js`/`reply.js` 把相对路径给 libcurl → 无 scheme 立即失败 `stage='transport'` | §7.1 |
| 5 | **头像恒空**（3.5.32） | 评论全是默认头像 | 取 `member.face`，真机字段是 `member.avatar` | `reply.js:43-67` |
| 6 | **seek 后乱跳**（3.5.16 前） | 拖一次进度条跳好几个位置 | 用 `frames > frames0` 判落点，是彻底假阳性（正常播放每帧 +1）→ N 个 seek 挤进同一 debounce | `seekNoteDone` 1015-1048 |

**还有 4 个 native 侧的**（改 C 代码才会碰到，但现象会在 JS 层暴露）：

| 事故 | 症状 | 根因 |
|---|---|---|
| 第三次 seek 起不来 | 前两次正常，第三次黑屏 | `-copyts` 与 `-t` 组合（ffmpeg 4.4.1 按原始时间轴截断）→ 包全被过滤，**返回码 0、输出 0 包、stderr 全空**。修法 `-t` 用 `durationMs + 5s` |
| seek 后音画差 1~2s | 音频领先 | 双 FIFO + 双 demuxer 各自 `segment.start` 不同；必须单 FIFO + 单 demuxer |
| 直播永久 PREROLLING | 直播一直转圈 | PTS 绝对值 2.85e6 秒 + 流式 matroskademux；直播必须走 `live_rebuild_pipeline`，不碰 `do_seek` |
| 直播闪白 | 花屏/白块 | `mppvideodec ignore-error` 出厂 true → 解出损坏帧。设 `ignore-error=false max-errors=16` |

---

## 12. 附：改代码前的检查表

### 12.1 「我要改 X」→ 去哪

| 需求 | 动哪里 | 别忘 |
|---|---|---|
| 改文案 | 模板对应行（见 §2.1 表） | 文案必须在 data/computed，不能进 method |
| 加按钮到播放页 | 左列 `.pleft-ctrl` 176 或 `.pleft-btns` 204 | 等分靠 `flex-grow:1 + flex-basis:0` |
| 改字幕选轨 | `subtitle.js` 的 `subtitleFit` / `subtitleKeywordFit` | 同步改 `test/run.js` 的阈值断言 |
| 改 seek 手感 | `onSeekChange` 的 `SEEK_DEBOUNCE_MS`（1286） | 别动原生 250ms，那是唯一的削峰 |
| 改评论分页 | `REPLY_PAGE_SIZE` / `CHILD_PS`（`reply.js:32-33`） | 右列宽度限制，别调大 |
| 加接口 | `bili/client.js` 里加方法 + `api-mock/fixtures/` 补样例 | 相对路径会被 `postForm` 自动补，GET 也要走 `request` |
| 改布局 | `layout.js:76-167` | 左 213 / 中 473 / 右 274 是 960 宽的三分，改一个要重算另两个 |
| 改 native | `native/csrc/session/session.c` | 必须 `npm run native` 且 `-DPENBILI_KMS_ONLY=1` |

### 12.2 每次改完必须自查的 5 件事

1. 新增/修改的 `setInterval` / `setTimeout` 进 `_timers` / `_intervals` 登记簿了吗？
2. 新增的异步分支有没有 `if (this.gen !== myGen) return`？
3. 新增的 `applyVideoGeometry` 调用点，tag 是 `'cc'` 或 `'side-on/off'` 吗？（别的都会被闸 1 拦）
4. 新增的界面文案是静态字符串吗？（会不会渲染成 `function bound`）
5. 改了 `bands` / `videoBoxStyle` / `buildVideoRect` 三者中的任一个，另外两个对齐了吗？

### 12.3 调试命令

```bash
# 设备日志（必须 -a，日志含二进制）
adb -s <serial> shell "grep -a '\[bili\]' /userdata/applog/DictPen_*.log | tail -200"

# 视频平面状态（验证上屏/几何）
adb -s <serial> shell "grep -a 'Esmart1-win0' -A9 /sys/kernel/debug/dri/0/summary"

# 点击（没有 input tap，只有 send_event）
#   ABS_X = round(screen_y * 480 / 266)   ABS_Y = 960 - screen_x
adb -s <serial> shell "send_event touch press <ABS_X> <ABS_Y>"
adb -s <serial> shell "send_event touch release <abs_x> <abs_y>"
```

**⚠ 静音**：当前会话用户在上课，**不要**用播放来验证任何东西（会出声）。
用 `kmsProbe` / `logTail` / 日志 grep 替代。

### 12.4 文件清单（改动频率排序）

| 文件 | 行数 | 改动频率 | 说明 |
|---|---|---|---|
| `src/pages/index/index.vue` | 6990 | ★★★★★ | 几乎所有 UI/交互/调度都在这 |
| `src/services/play_session.js` | ~1250 | ★★★★ | 会话生命周期与落点判定 |
| `src/services/bili/subtitle.js` | ~350 | ★★★ | 选轨打分（纯函数，好测） |
| `src/services/bili/client.js` | ~400 | ★★★ | HTTP 唯一出口 |
| `src/services/play_chrome.js` | ~520 | ★★ | 几何纯函数 |
| `src/services/bili/danmaku.js` | ~470 | ★★ | protobuf 解析 + 文本打包 |
| `native/csrc/session/session.c` | ~6000 | ★★ | 管线与 seek 的真相 |
| `native/csrc/video/dm_overlay.c` | ~1500 | ★ | 弹幕烧帧 |
| `src/styles/base.less` | ~1900 | ★ | **全局合并**，改一处要全局看 |
| `src/services/layout.js` | ~190 | ★ | 三列尺寸 |

---

## 13. 一句话总结

**这个项目的全部复杂度，来自一条物理事实**：视频是 KMS overlay 平面，UI 盖不上去。
由此派生出：画面独占中列、控件挤在左右两列、字幕要真实像素、弹幕只能烧进帧、
改矩形要重建管线、键盘避让只能把画面缩到 1×1、沉浸态只能平移不能缩放。
读懂这条，剩下的都是它的推论。

其次是三条「时间轴」约束：

1. **tick 1000ms 太慢** → 字幕必须靠 `_ccAnchor` 外推（上限 1200ms）。
2. **seek 800~900ms 太慢** → 必须两层 debounce，且落点判定要 A/B 双支。
3. **改矩形 0.4~0.6s 太慢** → 只能用状态压制视觉（`_seekNoteAt` 压字幕），不能用几何压制。

最后一条工程纪律：**任何异步回来先比 `gen`，任何 native 读数先过 `num()`，
任何几何下发先过 `applyVideoGeometry` 的三道闸。**


