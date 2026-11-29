#!/bin/sh
# PenBili 真机触摸注入助手 —— 屏幕坐标 → send_event 面板坐标
#
# 背景（2026-11-22 在校准机上实测确认）：
#   X6 Pro 的触摸面板 fts_ts 是 480(宽) × 960(高) 竖装，
#   而屏幕是 960(宽) × 266(高) 横屏，等于把面板旋转 90° 后显示。
#   send_event touch press X Y 的 X/Y 直接写进 ABS_MT_POSITION_X / ABS_MT_POSITION_Y，
#   没有任何缩放，所以必须自己换算：
#
#     ABS_X = round(screen_y * 480 / 266)   # 面板短边 = 屏幕高
#     ABS_Y = 960 - screen_x                # 面板长边 = 屏幕宽，方向相反
#
#   反算：screen_x = 960 - ABS_Y
#         screen_y = round(ABS_X * 266 / 480)
#
# 用法：
#   sh tap.sh 24 20        # 点屏幕左上角的返回键
#   sh tap.sh 120 140      # 点左列进度条 1/3 处
#   sh tap.sh 40 175       # 点播放/暂停键
#
# 注意：
#   1) 每次点按前必须唤醒屏幕（深熄态要连发两次 hal-screen on，否则触摸不进）。
#   2) 判据优先用日志计数，不要用截图 sha 比对（时钟在走也会让 sha 变）：
#        grep -ch 'load hot ok' /userdata/applog/DictPen_*.log
#        grep -ch 'seekTo ' /userdata/applog/DictPen_*.log
#        grep -h 'play start' /userdata/applog/DictPen_*.log | tail -1
#   3) App 冷启动必须先 kill -9，否则跑的还是旧页面。

SX="$1"
SY="$2"
if [ -z "$SX" ] || [ -z "$SY" ]; then
  echo "usage: sh tap.sh <screen_x> <screen_y>" >&2
  exit 2
fi

AX=$(( SY * 480 / 266 ))
AY=$(( 960 - SX ))

echo "screen($SX,$SY) -> abs($AX,$AY)"

hal-screen on  >/dev/null 2>&1
hal-screen on  >/dev/null 2>&1
hal-screen set 150 >/dev/null 2>&1

send_event touch press "$AX" "$AY" >/dev/null 2>&1
sleep 1
send_event touch release "$AX" "$AY" >/dev/null 2>&1
sleep 2
