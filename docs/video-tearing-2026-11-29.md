# 视频撕裂 / 全屏回退压扁 —— 上游 3.5.26 回归排查纪要

> 记录时间：2026-11-29　版本：`3.5.26`（上游合入 `749f62c 修复绿边问题` 之后）
> 设备：X7 Pro（RK3562 / Buildroot 2021.11 / aarch64 / 面板 480×960 / 视口 936×280）
> 约束：**只读观测设备，不改笔上任何文件**（日志、截图、触摸注入全部落在 `/tmp`）

---

## 0. 一句话结论

| 现象 | 根因 | 性质 |
| --- | --- | --- |
| 视频撕裂（横竖屏都有） | 边缘处理把**整个 buffer**按 `w*h*3/2` 读出再写回，既不认 stride，也在 DPU 正在扫描的 dmabuf 上做全帧写 | 上游合入的旧实现（`749f62c`）在新版几何下暴露 |
| 全屏后回退，画面被压扁 | `videoscale` 的输出 caps 在 OPEN 时按矩形**定死**；运行期改矩形只有"只移动"可以走 overlay 快路径，**改尺寸必须重建**。一旦重建没落地，平面矩形 ≠ buffer 尺寸，画面就被拉伸/压扁 | 语义约束，需按日志确认走了哪条分支 |

两条都不是"新写的 bug"，而是**几何一变，旧假设就失效**：缓冲区宽度从 256 变成 272，`256 恰好 stride==width` 的巧合没了。

---

## 1. 触发条件与现场

### 1.1 版本链路

```
2026-11-15 23:01  749f62c  修复绿边问题        ← 边缘 clamp（extract/fill 全帧写回）
2026-11-17        …        字幕 / 弹幕 / 控件
2026-11-21 13:17  e054335  字幕默认关闭         ← 上游分支最新，package.json 3.5.26
```

设备上已安装的就是 **3.5.26**（`app.getVersion()=3.5.26`），安装路径
`/userdisk/secondary/miniapp/data/mini_app/pkg/8002026110200001/`，`index.js.bin` 251 KB。
也就是说：**真机跑的就是上游最新分支，不含 11-15 之后我们做过的任何修复**。

### 1.2 设备参数（运行时实测）

```
[device] profile=x7p env viewport=936x280 canvas=936x280 cols=5x161
         panelOffset=0 rowOffset=0 planeId=auto swScale=2 bufScale=100
         barOverlay=1 transpose=2
```

- 逻辑视口 936×280，面板 480×960，`direction=270`（宽高互换）
- 视频走 `videoscale`（swScale=2）+ kmssink 自选平面（`Esmart0-win0 ACTIVE`）
- 缓冲区尺寸 = 平面矩形尺寸（1:1 贴图），因此**任何 buffer/矩形不一致都会立刻表现为变形**

### 1.3 现场日志（22:51 那次播放）

```
OPEN rect: logical=0,224,272,496 -> panel <0,224,272,496> (offset=0)
pad-added: source=852x480 (encoded) rotate=270 rect=<0,224,272,496> swScale=2 buf=100%
video: videoscale -> 272x496 method=lanczos
video: edge probe on kmssink sink pad
video: sink caps 852x480, render-rect <0,224,272,496>
video: edge clamp 272x496 E=8 px=12032 minY=(0,141,140) minV=(0,0,0)
SET_RECT: rect aligned to even x/y/size -> <108,224,272,496>
SET_RECT <108,224,272,496> via overlay [move only, no rebuild] (took 0ms)
```

自检页那次（640×360）：

```
video: videoscale -> 256x448
video: edge clamp 256x448 E=8 px=11008 minY=(0,0,0) minV=(0,0,0)
```

两个陷阱，先记下来免得再踩：

1. **`video: sink caps 852x480` 不是上屏尺寸**。这一行挂在分支的 ghost sink pad（分支入口），
   拿到的是解码器输出的**源帧**；真正的上屏尺寸是 `videoscale -> 272x496` 与 `edge clamp 272x496`。
   曾经把这一行当成"caps == render-rect"的证据，结论错了整整两轮。
2. **`minV=(0,0,0)` 说明最外圈确实有 YUV 全 0 的像素**。YUV(0,0,0) 转 RGB 是绿色 ——
   绿边的物理来源坐实，不是平面没铺满。

---

## 2. 缺陷一：视频撕裂

### 2.1 代码现状（`native/csrc/session/session.c`）

```c
#define EDGE_SCRUB 8
total = (size_t)w * h * 3 / 2;                    // ← 假设 stride == w
if (gst_buffer_get_size(vbuf) < total) return 0;
gst_buffer_extract(vbuf, 0, scratch, total);       // 整帧读出
/* 最外 8 像素环 clamp 延伸 */
gst_buffer_fill(vbuf, 0, scratch, total);          // 整帧写回
```

### 2.2 为什么一定错

NV12 的布局是 **按行对齐** 的：

```
真实：  Y 平面 stride × h        UV 平面 stride × h/2
代码：  Y 从 0 起 w × h          UV 从 w*h 起
```

`stride != w` 时，`w*h` 根本不是 UV 的起点。以 272 宽为例（272 不是 64 的倍数，
驱动按 64/32 对齐）：`stride` 至少 288，UV 真实起点 `stride*h` 比 `w*h` 大出
`(stride-w)*h` 字节 —— 这段差把"UV 写入"整段挪进了 Y 平面的尾部：

| 量 | 值（272×496） |
| --- | --- |
| 代码认为的 UV 起点 | `272*496 = 134 912` |
| 真实 UV 起点（stride=288） | `288*496 = 142 848` |
| 错位量 | `7 936` 字节 ≈ 27 行 Y |

结果：Y 尾部被写成 128（中性色度当亮度），真正的 UV 一个字节没动。

### 2.3 为什么"以前横屏不撕、现在横竖都撕"

旧版中列宽 256（`256 = 4×64`，`stride == width`），横屏恰好踩中巧合；
竖屏 160/272 不对齐，所以只有竖排撕。上游改成 272 之后，**所有视频都落在
"stride ≠ width" 的区间**，于是横竖一起撕 —— 和用户描述完全吻合。

### 2.4 第二个诱因：在扫描中的 dmabuf 上做全帧写

即便 stride 算对，`extract + fill` 每帧仍是**两次全帧拷贝**（272×496 NV12 ≈ 202 KB/帧，
24 fps ≈ 9.7 MB/s 纯内存带宽），而且写的是 **kmssink 正在扫描的同一块内存**，
没有 map/unmap 的缓存同步。CPU 写与 DPU 读之间没有握手，屏幕上就是
"上一帧的一部分 + 这一帧的一部分" —— 水平条带、每条错位，正是撕裂的样子。

> 结论：这条路要么别做，要做就必须**按平面 map、只写边缘环、写完 unmap**，
> 不能整帧读改写。

### 2.5 修复方案

**首选：用 `GstVideoMeta` 拿真实布局，逐平面按 stride 写边缘环**

设备上 `libgstvideo-1.0.so.0.2200.0` 实测导出以下符号（`strings` 计数 = 1）：

```
gst_buffer_get_video_meta
gst_video_meta_map
gst_video_meta_unmap
```

但 `gst_min.h` 是最小声明集，且本文件铁律是"不透明结构体不许自己抄布局"，
所以走运行时解析：

```c
h = dlopen("libgstvideo-1.0.so.0", RTLD_LAZY | RTLD_NOLOAD);   // 已被插件加载
p_get   = dlsym(h, "gst_buffer_get_video_meta");
p_map   = dlsym(h, "gst_video_meta_map");
p_unmap = dlsym(h, "gst_video_meta_unmap");
```

- `p_get(buf)` → meta（NULL 就直接返回，宁可有绿边也不要撕裂）
- 平面 0：`p_map(meta, 0, &data, &stride, READ|WRITE)`，按 `data[i*stride + j]` 写
- 平面 1（UV）：边缘宽度取 `E/2`、列步长 2，按 `uv[i*ustride + j*2]` 写
- `p_unmap()` 负责 dmabuf 的 CPU 访问收尾（缓存同步）

**写什么颜色**：BT.601 黑 `Y=16, U=128, V=128`。
不要"复制内侧第 E 行/列"——绿边是**渐变**的，第 E 行本身还偏绿，复制等于把绿挪个位置
（这一版真机验证过：`px=12032` 全命中，绿线仍在）。

**兜底：拿不到 meta 时整段跳过**，只打一行 `video: edge fix SKIP no video-meta`。
撕裂是"难看"，错布局是"难看 + 花屏"，二者不能兼得时选前者。

### 2.6 验收标准

日志必须出现一行（数值只是示例）：

```
video: edge fix 272x496 E=8 ystride=288 ustride=288 px=12032
```

- `ystride == width` → 这张片子本来就不会撕，绿边靠写黑解决
- `ystride > width` → 正是会撕的那类，按 stride 走才对
- 没有这一行 → 落到了 SKIP 分支，把 `SKIP` 后面的原因发回来

---

## 3. 缺陷二：全屏回退后画面被压扁

### 3.1 先厘清"全屏"有三个入口

| 入口 | 代码 | 是否改尺寸 |
| --- | --- | --- |
| 主播放页"沉浸态"（点画面藏左右列） | `setSide()` → `bandPx().full` | **否**，只平移（16:9 在这块屏上永远高度受限） |
| 自检页 `全屏` 键 | `diag.vue:onVdFull()`，盒子 448 → 936 | **是**（只改变换后的矩形） |
| 退后台再回前台 | `hideForBackground` / `reopenForForeground` | 用当前矩形**重开一路** |

主界面自 3.5.13 起已经没有全屏键（用户结论："主播放界面已经填充满了"），
所以"全屏"要么指沉浸态，要么指自检页那颗键。两者的 native 分支完全不同，
**必须靠日志分辨**（见 3.4）。

### 3.2 native 侧的三条分支（`PB2_CMD_SET_RECT`）

```
want_hide            → 直接写 1x1（暂停态先脉冲 200ms PLAYING）
rect_hidden 恢复     → 更新 g_w.rect + 投递原地 seek 重建（1x1 不能放大）
正常尺寸：
   size_same (w/h 都没变) 且 overlay 可用 → overlay 只移动，不重建（0ms）
   size 变了，或 overlay 不可用           → 更新 g_w.rect + 原地 seek 重建
```

关键前提写死在 `video_post_rate_desc()`：

```c
videoscale ! video/x-raw,width=<g_w.rect.w>,height=<g_w.rect.h>,PAR=1/1 ! kmssink
```

**caps 是 OPEN（或上一次重建）那一刻按矩形算好的**。所以：

> 平面矩形 (w,h) 必须恒等于 buffer 的 (w,h)。
> 一旦矩形变了而管线没重建，kmssink 就拿旧尺寸 buffer 往新矩形里贴 → 拉伸/压扁。

### 3.3 压扁的充要条件

```
压扁  ⇔  送进 sink 的 buffer 宽高比  ≠  平面矩形宽高比
```

本机型 buffer 与矩形是 1:1 贴图（没有硬件缩放），所以只要两者尺寸不等就必然变形。
注意"看起来变小"和"看起来变扁"是两件事：
前者是矩形变小（decode 没跟上），后者是**宽高比**被改（重建没跟上）。

### 3.4 现场该看什么

一次全屏切换后，日志里应当成对出现：

```
（进入）SET_RECT <A> deferred (sw_scale: caps fixed at OPEN; rebuild via in-place seek@Nms)
（重建）video: videoscale -> <A 的宽高>
        video: edge fix <A 的宽高> ...
（退出）SET_RECT <B> deferred (...)
（重建）video: videoscale -> <B 的宽高>
```

判定：

| 日志形态 | 结论 |
| --- | --- |
| 有 `deferred`，紧随其后有新的 `videoscale ->` 且尺寸等于目标 | 正常，不应压扁 |
| 有 `deferred`，但**没有**新的 `videoscale ->` | 重建没落地 → 就是压扁 |
| 只有 `via overlay [move only]`，但矩形 w/h 变过 | 判据写错（size_same 算错），必须查 |
| 有 `SET_RECT ignored: no live pipeline` | 时机太早，JS 侧要补发（`_rectDirty`） |

### 3.5 修复方向

1. **native 自校验**：每次 SET_RECT / 重建成功后，把 sink 实际协商到的 caps 与
   `g_w.rect` 比一次，不等就打 `video: RECT MISMATCH caps=WxH rect=<...>`。
   这是唯一能在真机上"一眼定性"的手段，比肉眼判断快。
2. **判据收紧**：`size_same` 只在 `w/h 完全相同` 时成立（当前实现如此，但要补日志，
   把 old/new 打出来，避免 normalize 之后"看起来相同"）。
3. **JS 侧少改尺寸**：沉浸态已经做成"只平移"，继续保持；字幕带是唯一低频例外。
   自检页那颗键属于调试入口，允许重建，但要有明确的"重建中"状态，避免连点。
4. **重建不落地时的兜底**：若 `seek_pending` 在 N 秒内没有被消费（源已死 / 直播），
   走 `live_rebuild_pipeline()`，不要让平面停在中间态。

---

## 4. 只读测试手册（adb）

工具：`C:\Users\lenovo\WorkBuddy\bili\platform-tools\adb.exe`（37.0.1）

### 4.1 设备与进程

```bash
adb shell "uname -a; cat /etc/os-release | head -3"     # RK3562 / Buildroot
adb shell "ps aux | grep miniapp"                        # /usr/bin/miniapp（框架进程）
```

### 4.2 两个日志源（都在 /tmp 或 applog，只读）

| 路径 | 内容 |
| --- | --- |
| `/tmp/pb2.log` | **native 播放器日志**（`pb2_logf`），起播/seek/SET_RECT/边缘处理全在这 |
| `/userdata/applog/DictPen_YYYYMMDD_HHMMSS.log` | **JS 控制台**（`console.warn`）+ 框架生命周期 |

常用：

```bash
adb shell "grep -aE 'OPEN rect|videoscale ->|edge |SET_RECT|pad-added: source' /tmp/pb2.log | tail -20"
adb shell "grep -a '\[chrome\]' /userdata/applog/DictPen_*.log | tail -20"
adb shell "grep -a 'AppLifecycle' /userdata/applog/DictPen_*.log | tail -5"   # 当前前台 app 与版本
```

### 4.3 截图

```bash
adb shell "hal-screen on; sleep 0.2; miniapp_cli capture /tmp/s.png"
adb pull /tmp/s.png .            # Windows 下需 MSYS_NO_PATHCONV=1，否则 /tmp 被改写成本机路径
```

- 屏幕必须在**点亮状态**，否则抓到的是纯黑（1747 字节那种）
- `capture` 只抓 **Falcon UI 合成面**，**不含 KMS 视频平面** ——
  截图里视频区永远是黑的。要看"画面是否被压扁"只能靠日志里的
  `videoscale -> WxH` 与 `SET_RECT <x,y,w,h>` 对拍，或者用肉眼
- `ffmpeg -f kmsgrab` 在设备上存在，但会阻塞（exit 124），不可用

### 4.4 触摸注入（唯一可用的自动化手段）

设备没有 `input` 命令，`send_event touch` 只发 `BTN_TOUCH` 不发坐标（点了等于点 (0,0)），
`miniapp_cli injectKey` 只发按键。可靠做法是**直接写 `/dev/input/event4`**（`sitronix_ts_spi`），
用设备自带的 `perl` 按 `struct input_event` 打包（24 字节：`qqssi`）：

```perl
ev(3,47,0); ev(3,57,7); ev(3,53,$x); ev(3,54,$y); ev(1,330,1); ev(0,0,0);
sleep 90ms
ev(3,57,-1); ev(1,330,0); ev(0,0,0);
```

坐标空间（实测，`evtest` 读出的 ABS 范围）：

```
ABS_MT_POSITION_X: 0..279      ABS_MT_POSITION_Y: 0..935
raw X = 逻辑 y                 raw Y = 936 − 逻辑 x
```

即截图是 936×280（横），触摸面板是 280×936（竖），两者差一次 90° 旋转。
换算错一次就会点到隔壁按钮 —— 校准方法是点桌面图标（已知位置）验证。

### 4.5 启动指定页面

```bash
adb shell "miniapp_cli start 8002026110200001"         # 入口页
adb shell "miniapp_cli start 8002026110200001 diag"    # 自检页（页面名按原样传，不加 --）
adb shell "miniapp_cli start 8080222437664451"         # 回桌面
```

> 页面名传错（例如 `--index`）会加载 `--index.js` 失败，得到一个**纯黑页**，
> 这时只能先回桌面再点图标重新进。

---

## 5. 红线

1. **不改笔上任何文件**：不 `install`、不 `uninstall`、不改 `/userdisk` 下的包，
   不写 `/userdata`。诊断产生的临时文件只放 `/tmp`（tmpfs），用完即删。
2. **不猜布局**：任何"按 `w*h*3/2` 推算平面"的写法都视为 bug；
   要么用 `GstVideoMeta`，要么不动 buffer。
3. **不留静默返回**：所有 `return 0` 分支必须打一行日志（含 `SKIP` 原因）。
   历史上两轮"改了没效果"，根因都是提前 return 且没有任何日志。
4. **失败必须降级**：边缘处理、裁切、overlay 任何一步失败，都要回到"能播"的状态。

---

## 6. 下一步

- [ ] `session.c`：删除 `gst_buffer_extract/fill` 整帧路径，改 `GstVideoMeta` + 逐平面 stride 写黑
- [ ] 首帧日志改为 `video: edge fix W×H E=8 ystride=… ustride=… px=…`，失败打 `SKIP …`
- [ ] `SET_RECT` 后自校验：`caps` 与 `g_w.rect` 不等则打 `RECT MISMATCH` 并强制重建一次
- [ ] 单测守卫：出现 `gst_buffer_fill(` / `w*h*3/2` / 无 stride 的索引即红
- [ ] 真机复核：横屏 + 竖屏各播一支，确认（a）无撕裂（b）绿边变黑（c）自检页进出全屏后比例不变
- [ ] 验收日志：`edge fix` 的 `ystride` 与 `width` 不相等即为"本该撕裂"的那类，必须干净

---

## 7. 落地记录：3.5.27

### 7.1 屏摄给出的新数据

用户 11-29 的屏摄（视频左缘）逐像素取样：绿带约 **11 个物理像素**宽，
色值约 `RGB(21,137,54)`，反推 BT.601 约 `(Y,U,V) ≈ (93,106,77)`。

两条推论直接改掉了前几版的参数：

| 前几版假设 | 实测 | 后果 |
| --- | --- | --- |
| 绿是 `YUV(0,0,0)` | 色度 U≈106（不是 0） | 判据 `U<96` 必然 0 命中 |
| 绿只有 3~6px 宽 | 约 11px | `E=8` 的 clamp 取样点仍在绿里，等于没改 |

### 7.2 3.5.9 那次"没效果"的真因

`scrub_edge_green` 的覆盖面在 `gst_buffer_extract/fill`，而 3.5.9 改成
`GstVideoMeta` 时 dlopen 的是 **libgstreamer**：

```c
dlopen("libgstreamer-1.0.so.0", ...)   // ✗ 符号不在这里
dlsym(h, "gst_video_meta_map")         // 永远 NULL
```

`gst_buffer_get_video_meta / gst_video_meta_map / gst_video_meta_unmap` 全在
**libgstvideo**（真机 `strings` 逐条核对过）。dlsym 拿不到 → 整段静默跳过 →
用户看到"改了没效果"，日志里连一行都没有。

### 7.3 本版实现（`session.c`）

```
pb2_vmeta_ok()        dlopen libgstvideo(RTLD_GLOBAL) + dlsym 三个符号 + RTLD_DEFAULT 兜底
edge_fix_green()      gst_video_meta_map 取真实 ystride/ustride → 只写最外 EDGE_FIX=12 环
edge_is_green()       ① Y<40 && U<64 && V<64（未初始化）
                      ② Y<200 && U<150 && V<120 && V+16<U（边界插值后的绿）
写什么                BT.601 黑 (16,128,128)；不复制内侧像素
失败处理              缺 meta / map 失败 / 非 NV12 → SKIP + 一行日志，绝不写错布局
```

三条工程约束：

1. **不再整帧读写**。边缘函数里没有 `gst_buffer_extract/fill`，也没有
   `w*h*3/2` —— 单测直接断言"出现即红"。
2. **只改"确实是绿"的像素**。真黑是 `(16,128,128)`：U 不满足 `<120`，两条判据
   都不命中；正常画面（含草地）要同时满足"偏绿 + 色度整体偏低"才会命中。
3. **弹幕烧帧加布局闸门**。`dm_apply` 仍是"整帧 extract→画字→整帧 fill"，
   只有 `stride == width` 才成立。现在先用 VideoMeta 比一次，不等就
   `dm: SKIP stride=%d != width=%d（整帧写回会撕裂）` 并关掉弹幕 ——
   弹幕可以没有，画面不能撕。

### 7.4 装机后看一行

```
video: edge fix 272x496 E=12 ystride=288 ustride=288 px=1234 edge0=(93,106,77)
```

| 日志 | 含义 | 下一步 |
| --- | --- | --- |
| `px > 0`，绿带消失 | 命中，收工 | —— |
| `px > 0`，绿带仍在 | 绿比 12px 宽，或不在这一层 | 把 `EDGE_FIX` 提到 16 再验 |
| `px = 0`，`edge0=(…)` | 判据没命中 | 按 `edge0` 的真实 YUV 调 `edge_is_green` |
| `SKIP no video-meta on buffer` | kmssink 的 buffer 没带 VideoMeta | 改从 caps 建 `GstVideoInfo` 推 stride |
| `video: video-meta MISSING` | dlopen/dlsym 没拿到 | 把该行发回来，检查固件库名 |

### 7.5 本轮同时修好的构建链

- `build-wsl.sh` 产物名跟 `package.json` 的 version 走（写死的 `_3_5_6` 会让
  新包和真机上装的包同名，容易装错）
- qjsc 从 `dirname(CLI)/../cli-libs/.../qjsc20200705` 推导后 `--qjsc` 传入
  （默认候选里没有本机的 CLI 路径）
- 脚本被 git 检出成 CRLF 时 `set -o pipefail` 会报 `invalid option name`，
  改完记得转回 LF

交付：`8002026110200001.3_5_27.amr`（431 409 B / 30 条目 / version 3.5.27，md5 `e129d9e3…`），
三个架构的 `libjsapi_player2.so` 均含 `gst_video_meta_map` 与
`edge fix … ystride=… ustride=…`，并且不再含 `edge clamp`。单测 309 passed。

---

## 8. 3.5.28：先修「显示链断开」，再修绿边

### 8.1 真机现象与根因（2026-11-29 10:22 真机，adb 直读）

装上 3.5.27 后播放区只有一段文字 **「视频显示链断开」**。这不是网络问题，
是 native 返回的错误（`player.c:2988`，`fb_write_stream` 非 0）。真正的原因在
JS 日志里只有一行：

```
ERROR .../a/libs/libjsapi_player2_1659073588.so:
      undefined symbol: dm_shutdown : dlopen in dynamic_load_jsapi
```

`libjsapi_player2.so` **dlopen 失败** → JS 按设计静默回退 v1
（`[player] !!! v2 不可用，已回退 v1 !!!`）→ v1 走 `gst-launch + FIFO`，
而它的 kmssink 起不来：

```
WARN gstkmssink.c:1481: Could not find a plane for crtc
```

于是 FIFO 写不出去 → `fb_write_stream` 失败 → 屏幕提示「视频显示链断开」。

**为什么少符号**：上游 3.5.26 加了弹幕烧帧模块 `native/csrc/video/dm_overlay.c`
（`dm_init/dm_render/dm_apply/dm_shutdown`），并同步改了 `native/build.ps1` 的
`$p2src`；但 `tools/build-wsl.sh` 的 `P2SRC` 没跟着改。

```bash
# build-wsl.sh（3.5.27，错的）
... video/kms_plane.c  audio/audio_out.c ...
# build.ps1（对的）
... video/kms_plane.c  video/dm_overlay.c  audio/audio_out.c ...
```

两个构建脚本产物同名，谁跑哪个都能出包 —— 这类「构建脚本不同步」在真机上的
表现是 **整个播放器不可用**，而不是某个功能缺失。

### 8.2 修复

1. `tools/build-wsl.sh` 的 `P2SRC` 加 `video/dm_overlay.c`；
2. 构建后加**符号完整性守卫**：`nm -D --undefined-only` 里出现本项目前缀
   （`dm_ / pb2_ / kms_ / src_ / audio_ / qm_ / jsapi_`）即 fail。
   用不了 `-Wl,--no-undefined` —— `registerCModuleLoader` 是宿主注入的符号；
3. `test/run.js` 加一条：`build-wsl.sh` 必须含 `dm_overlay.c` 与符号守卫，
   否则两个脚本还会再次漂移。

### 8.3 同一轮里另一个坑：不要持 dmabuf 的写映射

修好符号后第二次播放，画面停在首帧、`pb2.log` 停在
`video: video-meta available`，进程随后进入不可中断状态（连 `miniapp_cli capture`
都会卡死）。原因是 3.5.27 的边缘处理用了

```c
gst_video_meta_map(meta, 0, &yp, &ys, GST_MAP_READ | GST_MAP_WRITE);  // ✗
```

在 dmabuf 上保持写映射时 kmssink/DPU 拿不到这块 buffer，整条链路停住。

3.5.28 改成：**map 只用 READ 问布局（拿完立刻 unmap），改像素走 extract/fill**：

```c
g_vmeta_map(meta, 0, &yp, &ys, READ);           /* Y 的 stride */
g_vmeta_map(meta, 1, &uv, &us, READ);           /* UV 的 stride + 真实偏移 */
uoff = (unsigned char *)uv - (unsigned char *)yp;
g_vmeta_unmap(...);                             /* 立刻还回去 */

gst_buffer_extract(vbuf, 0,    scratch,      yb);   /* Y（含 padding） */
gst_buffer_extract(vbuf, uoff, scratch + yb, ub);   /* UV */
... 按 ystride/ustride 改最外圈 ...
gst_buffer_fill(vbuf, 0,    scratch,      yb);      /* 只写改过的块 */
gst_buffer_fill(vbuf, uoff, scratch + yb, ub);
```

这样同时满足三件事：真实 stride（不撕裂）、不持写映射（不卡链路）、
只改「确实是绿」的像素（不出黑框）。

### 8.4 3.5.28 验收

装包后 `grep edge /tmp/pb2.log`，应有且只有一行：

```
video: edge fix 272x496 E=12 ystride=288 ustride=288 px=NNNN edge0=(y,u,v)
```

| 日志 | 结论 |
| --- | --- |
| `px > 0` 且绿线消失 | 收工 |
| `px > 0` 绿线仍在 | 绿带比 12px 宽 → `EDGE_FIX` 提到 16 |
| `px = 0` + `edge0=(…)` | 判据没命中 → 按 `edge0` 调 `edge_is_green` |
| `SKIP no video-meta on buffer` | kmssink 的 buffer 没带 meta → 改从 caps 建 `GstVideoInfo` |
| `video-meta MISSING` | dlsym 没拿到（应为 libgstvideo） |
| 没有任何 edge 行，且出现 `[player] 回退 v1` | so 又没加载成功，先看 `undefined symbol` |

---

## 9. 3.5.29：绿条的真正来源是 RGA + videoscale 默认补边

### 9.1 证据（2026-11-29 11:20~11:42，真机，只在 /tmp 操作）

- `kmssrc plane-id=75` 抓视频平面原始 NV12（pitch 320，UV 偏移 = 320×H）：
  画面**最上 2 行、最下 4~6 行**（面板转 270° 后就是画面左右两侧）
  是全 0 或残留垃圾，UV 同样为 0 → YUV(0,0,0) = 绿。画面内部没有行错位
  （相邻行最佳位移 = 0），没有块效应周期。
- 宿主 miniapp 进程环境里有 `GST_VIDEO_CONVERT_USE_RGA=1`，videoscale 实际走 RGA。
- `videoscale` 的 `add-borders` 默认 **true**。源 480×852 → 输出 272×496 比例差约 3%，
  于是它上下各留约 6 行信箱。
- 同一条命令只换环境变量复现：
  `RGA=0` 信箱行是 16（黑）；`RGA=1` 信箱行 Y、UV **全 0**（RGA 不写这几行）。
- `add-borders=false` + RGA：零行消失；与软件 lanczos 中心区逐像素差 0.58（等价）；
  RGA 速度约为软件路径的 2 倍，所以不关 RGA。

### 9.2 为什么前几版都没修好

`edge_fix_green` 依赖紧排 buffer，而真机 buffer 带 padding（`buf=238080 tight=202368`），
每次都走 `SKIP padded layout`，一个像素都没改。改了也只是事后补漆，根因在上游的补边。

### 9.3 修复

`video_post_rate_desc()`：`videoscale method=lanczos add-borders=false`（回退档同样加上）。
矩形本来就按源比例算，剩下的只是取整误差，直接铺满不会肉眼可见地变形。
单测守卫：`video_post_rate_desc` 的管线串必须含 `add-borders=false`。

### 9.4 验收（3.5.29 已装机）

```
video: videoscale -> 272x496 method=lanczos add-borders=false ...
```
抓平面：全零行 0、绿色度像素 0，上下边缘是正常画面内容。

---

## 10. 3.5.30：沉浸态/全屏时的花屏竖带与「画面变小」

### 10.1 证据
- OPEN 时 `panel <0,224,272,496> (offset=0)`，一点开沉浸态，日志变成
  `SET_RECT <108,224,272,496> via overlay`。
- `dri/0/summary`：`dst: pos[108,224] rect[172 x 496]`。面板只有 280 列，平面从 108 起铺 272 列
  就越界了，DPU 只显示 172 列。所以画面又小又偏，越界那一侧出现贯穿上下的花屏竖带。

### 10.2 根因
SET_RECT 的写法是 `rx += (g_w.panel_x_offset > 0 ? g_w.panel_x_offset : 107)`。
X7 的 `panelOffset` 合法值就是 0，结果被当成「没传」，换成了 X6 的 107。
OPEN 那一路已经正确兜底（`req->panelOffset >= 0`），只有运行期的 SET_RECT 错了。

### 10.3 修复与验收
`> 0` 改成 `>= 0`（`pb2_session_panel_offset()` 同改）；单测守卫不许再出现 `panel_x_offset > 0 ?`。
真机 3.5.30：`SET_RECT <0,240,256,448>`，`dst: pos[0,240] rect[256 x 448]`，src 与 dst 同尺寸，
抓平面：全零行 0、绿像素 0。

---

## 11. 3.5.31：只有主页进入才出现的花屏竖带（平面越出 280 宽面板）

### 11.1 证据（3.5.30，用户从主页起播）
- 竖屏稿 480x852：`OPEN rect <0,400,288,160>`，`videoscale -> 288x160`。
- `dri/0/summary`：`src: rect[288 x 160]`、`dst: pos[0,400] rect[280 x 160]`。
  面板只有 280 列，VOP 把 dst 裁到 280，src 仍是 288，两者对不上，画面里就出现一条贯穿上下的花屏竖带。
- 自检页的洞小，算出的矩形最大 256 宽，碰不到面板边，所以「调试模式没有 bug」。

### 11.2 根因
`device_profile.js:alignPlane16 / fit16Size` 把矩形四边落到 16 网格。高度离上一个 16 倍数
不超过 4px 时**向上取整**：280 → 288，正好比面板宽 8 列。这一步完全没有面板上限。

### 11.3 修复
`fit16Size` 增加 `maxW/maxH = profile.physical`，超出的候选直接跳过；`alignPlane16` 再把
起点收回面板内（向下落 16 网格）。结果：480x852 → `<16,400,256,144>`，852x480 → `<0,224,272,480>`。
单测：X7 两种洞 × 6 种画幅，物理矩形必须完全落在 280x936 内且四边为 16 的倍数。
