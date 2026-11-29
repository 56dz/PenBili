# PenBili 在 dictpen-vm 上的多机型稳定性测试（2026-11-29 凌晨）

测试包：PenBili/8002026110200001.3_6_2.amr（308089 B，含 3.6.7 字幕修复）。
环境：dictpen-vm 1.3.1（commit 6d35413，路径 ../dictpen-vm），QEMU 11.1.3，全部以 `--display none --no-audio` 静音运行。
截图在 ../dictpen-vm/out/。

## 结论

| 机型 | SoC / 用户态 | 安装 | 启动与推荐/热门列表 | 点视频播放 |
|---|---|---|---|---|
| p5 (OS 3.5.0) | RK3566 / aarch64 | ret 0 | 正常 | **2/2 次崩溃**：约 20 s 后 `Kill self after 1 second due to ANR`，生成 .dmp，miniapp 重启回桌面 |
| x3s342 (OS 3.4.2) | RK3566 / aarch64 | ret 0（框架起来前会 install failed，需重试） | 正常（推荐、热门都能切） | **崩溃**：同上，ANR 自杀 |
| x5pro | CV1826 / **32 位** | ret 0 | 列表能渲染，但系统「正在初始化配置，请等待…」浮层一直盖着，没法点进视频 | 未测到 |
| a6pro/a7pro/a7p/s6pro/s7pro | RV1106/CV1826，32 位 | 未测（未下载镜像） | | |
| x6pro / x7 | RK3562 | 未测（系统盘需从 OTA 手工提取） | | |

## 根因线索（未改代码）

1. **player2 在 RK3566 上加载失败**：`libjsapi_player2_*.so: undefined symbol: gst_message_unref`。p5/x3s342 的 GStreamer 是 1.14.4（`libgstreamer-1.0.so.0.1404.0`），`gst_message_unref` 在 1.14 里是头文件内联函数，不是导出符号；X6 Pro 上的 GStreamer 版本更新才有。
2. 加载失败后 PenBili 回退 v1（日志 `[player] !!! v2 不可用，已回退 v1`），拿到 DASH 流（`[bili] stream DASH qn=32 852x480 …`）后约 20 s 主线程被卡住，框架 `Blocked in handler on Main` → ANR 自杀。**这是真 bug**：回退路径会让整个 App 崩溃，而不是提示「此机型不支持播放」。注意 VM 没有 MPP 硬解，真机 p5/x3s 上 v1 未必同样卡死，但这个 ANR 至少说明 v1 有同步阻塞主线程的调用。
3. **32 位机型（x5pro 等 CV1826/RV1106）上三个 native 库全部加载不了**：`wrong ELF class: ELFCLASS64`（player、player2、httpjson）。纯 JS 部分（推荐列表、封面）能跑；播放、httpjson 相关功能不可用。
4. 各机型启动时都有 `TypeError: cannot read property '$children' of undefined`，出现在 PenBili 启动前后，是否来自 PenBili 待查。

## 建议（等你确认再做）

- player.js：两个 native 模块都加载失败或机型不是 X6 Pro 时，直接显示「本机型暂不支持播放」，不要走 v1 去开流（避免 ANR）。
- player2 若要支持 RK3566：把 `gst_message_unref` 换成 `gst_mini_object_unref(GST_MINI_OBJECT_CAST(msg))`（1.14 兼容），再检查其它 1.16+ 才导出的符号。
- 32 位机型若要支持：需另编 armhf 版 .so，并在包里按架构选择。

## 环境搭建踩坑（dictpen-vm 本身）

- bootstrap 的 MSYS2 索引地址 `mingw64.db.tar.zst` 在清华镜像 404，需改用 `ucrt64.db.tar.zst`（手工下载解压到 tools/db）。
- QEMU 依赖 SDL2.dll 但依赖解析漏装，需 `msys2-fetch.py mingw-w64-ucrt-x86_64-sdl2-compat`，否则 qemu 静默退出（0xC0000135）。
- busybox deb 解包到 bin/busybox，而清单检查 usr/bin/busybox，需要拷一份。
- `bootstrap --only initramfs` 永远「依赖未就位」（--only 不填依赖状态），直接跑 `python scripts/build-initramfs.py`。
