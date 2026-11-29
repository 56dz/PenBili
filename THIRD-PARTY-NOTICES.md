# 第三方组件与许可（Third-Party Notices）

本仓以 GPL-3.0 发布（见 [LICENSE](LICENSE)）。以下组件**不适用** GPL-3.0，版权与许可归各自原权利人所有。
本文件由 `profiles/audit/m00110-audit.md` 的来源审计产出（2026-11-22，3.5.34）。

## 1. 编译依赖头文件：`native/iot-miniapp-sdk/include/`

| 路径 | 版权 | 许可 |
|---|---|---|
| `quickjs/**` | Fabrice Bellard, Charlie Gordon (2017-2020) | MIT |
| `utils/**` `looper/**` `port/**` `input/**` `threadpool/**` `jsapis/**` `jsmodules/**` `JQuick*.h` | The Android Open Source Project；部分 Alibaba Group Holding Limited (2019-2021) | Apache-2.0 |
| `jqutil_v2/**` | 有道（网易）官方 SDK 随附；其中 `JQSignal.h` 头注说明参考 schneegans 的 signal-slot 教程与 `palacaze/sigslot` | 原文件未声明，按有道 SDK 分发条款处理 |

## 2. 随分发包附带的运行时库：`native/stubs*/`

| 文件 | 上游 | 典型许可 |
|---|---|---|
| `libc.so.6` `libdl.so.2` `libm.so.6` `libpthread.so.0` | glibc | LGPL-2.1 |
| `libssl.so.1.1` `libcrypto.so.1.1` | OpenSSL 1.1 | OpenSSL / SSLeay（Apache-1.0 类） |
| `libcurl.so.4` `libcares.so.2` | curl / c-ares | curl license（MIT 类）/ MIT |
| `libz.so.1` | zlib | zlib license |
| `libglib-2.0.so.0` `libgobject-2.0.so.0` `libgmodule-2.0.so.0` `libgstreamer-1.0.so.0` | GLib / GStreamer | LGPL-2.1 |
| `libquickjs.so` | QuickJS | MIT |

这些文件仅用于在设备上**链接/运行**，不参与本仓源码的 GPL-3.0 授权范围。

## 3. 接口文档参照（不构成代码衍生）

- [SocialSisterYi/bilibili-API-collect](https://github.com/SocialSisterYi/bilibili-API-collect) 及其 [fork](https://github.com/xieren58/bilibili-API-collect)：B 站 Web/TV 接口的字段描述。本项目只参照**字段结构**，请求构造、错误语义与设备侧行为均经真机实测复核。

## 4. 视觉参照

- B 站 Android 客户端播放页（截图对照）与 [zuorn/bilibili-client](https://github.com/zuorn/bilibili-client)（MIT）：仅参照控件尺寸、色值与显隐语义。
- 品牌色 `#FB7299` / `#00A1D6` / `#FF6699` 与「小电视」造型为商标性借用，相关商标归其权利人所有。

## 5. 运行时与工具链

- 有道词典笔 Falcon 小程序运行时（`falcon-ui` 组件库、`aiot-vue-cli` 构建工具）：官方 SDK 与工具链，按有道分发条款使用。
- `env/` 下的 adb 与交叉编译工具链属于各自上游项目，不随本仓发布。
