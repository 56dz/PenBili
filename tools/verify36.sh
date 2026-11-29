#!/bin/sh
# PenBili 3.6.0 真机验收一条龙
# 用法：sh /userdata/verify36.sh
# 前置：3.6.0 已 install 完；设备要能被我独占（不点按期间别人别抢 adb）
#
# 坐标全部来自已验证的命中记录（屏幕坐标，脚本内部换算成面板坐标）：
#   首页第一张卡 (880, 88)  → 日志 play start
#   右列评论行   (830,131)  → 进评论详情页
#   进度条 1/3   (120,140)  → 日志 seekTo
#   左列返回     (24, 20)
#
# 判据一律看日志计数，不看截图 sha（时钟在走也会让 sha 变）。

APPID=8002026110200001
LOG=/userdata/applog

wake() {
  hal-screen on  >/dev/null 2>&1
  hal-screen on  >/dev/null 2>&1
  hal-screen set 150 >/dev/null 2>&1
}

# tap <screen_x> <screen_y>
tap() {
  AX=$(( $2 * 480 / 266 ))
  AY=$(( 960 - $1 ))
  wake
  send_event touch press $AX $AY >/dev/null 2>&1
  sleep 1
  send_event touch release $AX $AY >/dev/null 2>&1
  sleep 3
}

snap() {
  wake
  sleep 1
  miniapp_cli capture /userdata/$1.png >/dev/null 2>&1
  echo "SNAP $1 $(ls -l /userdata/$1.png 2>/dev/null | awk '{print $5}')"
}

cnt() {
  grep -ch "$1" $LOG/DictPen_*.log 2>/dev/null | awk '{s+=$1} END {print s+0}'
}

coldstart() {
  PID=$(ps -A | grep '/usr/bin/miniapp' | grep -v grep | awk '{print $1}' | head -1)
  [ -n "$PID" ] && kill -9 $PID
  sleep 3
  wake
  miniapp_cli start $APPID index >/dev/null 2>&1
  sleep 12
}

echo "=== version ==="
grep -ho '"version":"3\.[0-9.]*"' $LOG/DictPen_*.log 2>/dev/null | tail -1

coldstart
snap v36_home

echo "=== B 进播放页 ==="
tap 880 88
snap v36_play
grep -h 'play start' $LOG/DictPen_*.log 2>/dev/null | tail -1

echo "=== C 进评论详情 ==="
tap 830 131
snap v36_detail
echo "=== D 返回列表（左列返回键）==="
tap 24 20
snap v36_detail_back

echo "=== E 拖进度条到 1/3 ==="
n=$(cnt 'seekTo ')
tap 120 140
sleep 4
m=$(cnt 'seekTo ')
echo "SEEK_COUNT $n -> $m"
snap v36_seek
echo "--- seekTo ---"
grep -h 'seekTo ' $LOG/DictPen_*.log 2>/dev/null | tail -1
echo "--- 首帧（含 cc=/anchor=/ccDelta=/frozen=）---"
grep -h 'seek 首帧到达' $LOG/DictPen_*.log 2>/dev/null | tail -1
echo "=== done ==="
