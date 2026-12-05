// 纯逻辑单测（Node 直接运行：node test/run.js）
// 覆盖：MD5 对拍/向量、WBI 官方 worked example、net 归一化、client 四段错误语义、
//       playurl 阶梯与 URL 校验、player 参数映射与 UA/Referer 校验、屏幕几何、
//       probe 编排（成功/失败/取消）、storage schema、
//       搜索三分栏条目归一化（视频/图文/直播）、图文正文三形态解析、评论类型契约（1/12）。
const assert = require('assert');
const crypto = require('crypto');

let passed = 0;
let failed = 0;
const pending = [];

function test(name, fn) {
  const ok = () => {
    passed++;
    console.log('  ok  ' + name);
  };
  const bad = (e) => {
    failed++;
    console.log('FAIL  ' + name + ' -> ' + (e && e.message));
  };
  try {
    const r = fn();
    // 异步用例：登记进 pending，由 main 收尾统一等待后再汇总退出；
    // 单用例 10s 看门狗 —— 挂起必须显式报 TIMEOUT，不能被 process.exit 静默吞掉。
    if (r && typeof r.then === 'function') {
      const done = r.then(ok, bad);
      pending.push(
        Promise.race([
          done,
          new Promise((resolve) =>
            setTimeout(() => {
              failed++;
              console.log('FAIL  ' + name + ' -> TIMEOUT(10s)');
              resolve();
            }, 10000)
          )
        ])
      );
      return done;
    }
    ok();
  } catch (e) {
    bad(e);
  }
}

async function main() {
  const { md5Hex } = await import('../src/services/bili/md5.js');
  const { MIXIN_TABLE, deriveMixinKey, buildSignedQuery, encodeValue } = await import('../src/services/bili/wbi.js');
  const { unwrapResponse, tryParseJson, toRuntimeHeader, httpGet } = await import('../src/services/net.js');
  const {
    createClient,
    apiHeaders,
    cookieFromSession,
    describeBiliCode,
    buildQuery,
    DEFAULT_UA,
    REFERER
  } = await import('../src/services/bili/client.js');
  const {
    buildPlayurlParams,
    buildPlayurlQuery,
    validateStreamUrl,
    parseHtml5Response,
    parseDashResponse,
    isAllowedHost,
    hostOf,
    dimsForQn,
    QN_LADDER,
    DASH_QN_LADDER,
    HTML5_FPS
  } = await import('../src/services/bili/playurl.js');
  const {
    buildOpenArgs,
    isSafeInput,
    isSafeUserAgent,
    isSafeReferer,
    describeError,
    hasModule,
    openSession,
    resetPlayerModuleCache
  } = await import('../src/services/player.js');
  const {
    fitLogicalRect,
    probeVideoRects,
    logicalToPhysicalPoint,
    isRectInsidePanel,
    playVideoRects,
    VIDEO_AREA,
    LIVE_VIDEO_AREA,
    PHYSICAL,
    PANEL_X_OFFSET,
    BAR_WIDTH,
    GRID_COLS,
    trimToGridRows,
    KEEP_INTERVAL_MS,
    createScreenKeeper,
    seekRatioFromX,
    seekFillWidth,
    SEEK_TRACK_WIDTH,
    SEEK_FILL_MAX,
    keepScreenOnce,
    keepScreenBackend,
    getScreenState,
    isKeepingScreen,
    needsBrightRestore,
    keepRetryNeeded,
    screenStateName,
    KEEP_BRIGHT_MIN,
    KEEP_BRIGHT_RESTORE,
    KEEP_CLOSE_SCREEN_SEC,
    keepScreenOn,
    keepScreenOff,
    keepScreenTicks
  } = await import('../src/services/screen.js');
  const { runProbe, STEPS } = await import('../src/services/bili/probe.js');
  const { normalizeStoredValue, normalizeSession, normalizeSettings, DEFAULT_TARGET } = await import(
    '../src/services/storage.js'
  );
  const {
    buildPlayInfoQuery,
    unescapeExtra,
    joinCodecUrl,
    pickCodec,
    parsePlayInfo,
    fetchLivePlayUrl,
    LIVE_FPS: LIVE_FPS_MOD,
    LIVE_PLAYINFO_URL
  } = await import('../src/services/bili/live.js');
  // ---------------- 视频/直播设置（「我的」菜单） ----------------
  // 「我的 → 视频调节 / 直播」设置层（纯函数，无 IO 的部分全覆盖）
  const vsMod = await import('../src/services/video_settings.js');
  test('video_settings: 默认值与脏数据归一', () => {
    const d = vsMod.DEFAULT_VIDEO_SETTINGS;
    // v3.6.0 起「自动」档被移除，点播默认改为 720p60（用户要求）
    assert.strictEqual(d.videoQuality, '720p60');
    assert.strictEqual(d.liveQuality, '720p60');
    assert.strictEqual(d.version, 2);
    // v3.3.0 起分辨率与帧率合并为单一画质档，旧的两个字段必须已不存在
    assert.strictEqual(d.videoFps, undefined);
    assert.strictEqual(d.liveFps, undefined);
    // 脏数据一律退回默认，绝不让一条坏记录把播放搞挂
    assert.deepStrictEqual(vsMod.normalizeVideoSettings(null), d);
    assert.deepStrictEqual(vsMod.normalizeVideoSettings('x'), d);
    assert.deepStrictEqual(vsMod.normalizeVideoSettings({ version: 2, videoQuality: '4k' }).videoQuality, '720p60');
    // 旧存储里残留的 'auto'（v3.5.x 及更早）也必须被收成 720p60，不能落到 1080p60
    assert.deepStrictEqual(vsMod.normalizeVideoSettings({ version: 2, videoQuality: 'auto' }).videoQuality, '720p60');
    assert.deepStrictEqual(vsMod.normalizeVideoSettings({ version: 2, liveQuality: 'auto' }).liveQuality, '720p60');
    assert.deepStrictEqual(vsMod.normalizeVideoSettings({ version: 2, liveQuality: '1080p' }).liveQuality, '720p60');
    // 合法值保留
    const ok = vsMod.normalizeVideoSettings({ version: 2, videoQuality: '720p30', liveQuality: '720p60' });
    assert.deepStrictEqual([ok.videoQuality, ok.liveQuality], ['720p30', '720p60']);
  });
  test('video_settings: 每个画质档都自带 fpsCap，不存在「360p + 60fps」这种服务端没有的组合', () => {
    for (const q of vsMod.VIDEO_QUALITY_OPTIONS) {
      assert.strictEqual(typeof q.fpsCap, 'number', q.id + ' 缺 fpsCap');
      assert.ok(q.maxPixels > 0, q.id + ' 缺 maxPixels');
      assert.ok(Array.isArray(q.ladder) && q.ladder.length > 0, q.id + ' 缺 ladder');
      // label 必须同时写明分辨率与帧率（用户要求「写为 1080p 60fps 这样的」）
      assert.ok(/p\s*\d+fps/.test(q.label), q.id + ' 的 label 没写清分辨率+帧率：' + q.label);
    }
    for (const q of vsMod.LIVE_QUALITY_OPTIONS) {
      assert.strictEqual(typeof q.fpsCap, 'number', q.id + ' 缺 fpsCap');
      assert.ok(q.qn > 0, q.id + ' 缺 qn');
      assert.ok(/p\s*\d+fps/.test(q.label), q.id + ' 的 label 不明确：' + q.label);
    }
    // 480p/360p 只有 30fps 变体：必须锁 30，且阶梯里不能出现 60fps 专档（116/74）
    const low = vsMod.VIDEO_QUALITY_OPTIONS.filter((q) => q.id === '480p30' || q.id === '360p30');
    assert.strictEqual(low.length, 2);
    for (const q of low) {
      assert.strictEqual(q.fpsCap, 30, q.id + ' 必须锁 30fps');
      assert.ok(q.ladder.indexOf(116) < 0 && q.ladder.indexOf(74) < 0, q.id + ' 阶梯里混进了 60fps 专档');
    }
  });
  test('video_settings: nextOptionId 轮转（首尾闭合，未知 id 从头开始）', () => {
    const list = vsMod.VIDEO_QUALITY_OPTIONS;
    assert.strictEqual(vsMod.nextOptionId(list, list[0].id), list[1].id);
    assert.strictEqual(vsMod.nextOptionId(list, list[list.length - 1].id), list[0].id);
    assert.strictEqual(vsMod.nextOptionId(list, '不存在'), list[0].id);
    assert.strictEqual(vsMod.nextOptionId([], 'x'), 'x');
    assert.strictEqual(vsMod.nextOptionId(null, 'x'), 'x');
  });
  test('video_settings: dashLadderFor 直接取画质档自带阶梯（60fps 档已把 30fps 变体排前）', () => {
    // 默认 720p60：阶梯从 720P60 专档起，不含 1080P（116/80）
    assert.deepStrictEqual(vsMod.dashLadderFor(vsMod.DEFAULT_VIDEO_SETTINGS), [74, 64, 32, 16]);
    // 显式选 1080p60 才给满阶梯
    assert.deepStrictEqual(vsMod.dashLadderFor({ version: 2, videoQuality: '1080p60' }), [116, 80, 74, 64, 32, 16]);
    // 1080p30：30fps 变体 80 优先，116/74 留作保底（有些稿件只有 60fps 档）
    assert.deepStrictEqual(vsMod.dashLadderFor({ version: 2, videoQuality: '1080p30' }), [80, 116, 74, 64, 32, 16]);
    assert.deepStrictEqual(vsMod.dashLadderFor({ version: 2, videoQuality: '720p30' }), [64, 74, 32, 16]);
    // 分辨率档位收窄阶梯（360p 只留 16，保证不会偷偷拉高分辨率）
    assert.deepStrictEqual(vsMod.dashLadderFor({ version: 2, videoQuality: '360p30' }), [16]);
    assert.deepStrictEqual(vsMod.dashLadderFor({ version: 2, videoQuality: '480p30' }), [32, 16]);
  });
  test('video_settings: fpsCap / pixelBudget / liveQn 与选项表一致', () => {
    // 'auto' 已不存在 → 归一成默认 720p60（fpsCap 0）
    assert.strictEqual(vsMod.videoFpsCapFor({ version: 2, videoQuality: 'auto' }), 0);
    assert.strictEqual(vsMod.videoFpsCapFor({ version: 2, videoQuality: '720p60' }), 0);
    assert.strictEqual(vsMod.videoFpsCapFor({ version: 2, videoQuality: '1080p60' }), 0);
    assert.strictEqual(vsMod.videoFpsCapFor({ version: 2, videoQuality: '1080p30' }), 30);
    assert.strictEqual(vsMod.videoFpsCapFor({ version: 2, videoQuality: '720p30' }), 30);
    assert.strictEqual(vsMod.pixelBudgetFor({ version: 2, videoQuality: '1080p60' }), 1920 * 1080);
    // 旧 'auto' 记录现在按 720p60 算像素预算，不会偷偷拉 1080p
    assert.strictEqual(vsMod.pixelBudgetFor({ version: 2, videoQuality: 'auto' }), 1280 * 720);
    assert.strictEqual(vsMod.pixelBudgetFor({ version: 2, videoQuality: '720p60' }), 1280 * 720);
    assert.strictEqual(vsMod.pixelBudgetFor({ version: 2, videoQuality: '360p30' }), 640 * 360);
    assert.strictEqual(vsMod.liveQnFor({ version: 2, liveQuality: '480p30' }), 150);
    assert.strictEqual(vsMod.liveQnFor({ version: 2, liveQuality: '720p30' }), 250);
    // 直播「自动」档已移除：旧记录归一到默认 480p30（qn=150）
    assert.strictEqual(vsMod.liveQnFor({ version: 2, liveQuality: 'auto' }), 250);
    assert.strictEqual(vsMod.liveFpsCapFor({ version: 2, liveQuality: '480p30' }), 30);
    assert.strictEqual(vsMod.liveFpsCapFor({ version: 2, liveQuality: '720p60' }), 0);
    assert.strictEqual(vsMod.liveFpsCapFor({ version: 2, liveQuality: 'auto' }), 0);
  });
  test('video_settings: label 转发与选项表一致（菜单直接展示）', () => {
    assert.strictEqual(vsMod.videoQualityLabel({ version: 2, videoQuality: '720p60' }), '720p 60fps');
    assert.strictEqual(vsMod.videoQualityLabel({ version: 2, videoQuality: '1080p30' }), '1080p 30fps');
    assert.strictEqual(vsMod.liveQualityLabel({ version: 2, liveQuality: '480p30' }), '480p 30fps（省流）');
    // 脏值退回默认档（720p60）的 label，不抛
    assert.strictEqual(vsMod.videoQualityLabel({ version: 2, videoQuality: 'zzz' }), '720p 60fps');
  });
  test('video_settings: v1 老记录（分辨率+帧率两字段）迁移到合并画质档', () => {
    const mig = (vq, vf, lq, lf) => vsMod.normalizeVideoSettings({ version: 1, videoQuality: vq, videoFps: vf, liveQuality: lq, liveFps: lf });
    // 常见组合逐个映射，且迁移后不再保留旧字段
    // 注意：这些用例只传了 videoQuality/videoFps，直播两个字段是 undefined，
    // 查不到迁移表 → 落到 DEFAULT.liveQuality（v3.6.0 起是 720p60）
    const cases = [
      [['auto', 'auto'], '720p60', '720p60'],
      [['auto', '60'], '1080p60', '720p60'],
      [['auto', '30'], '1080p30', '720p60'],
      [['1080p', '60'], '1080p60', '720p60'],
      [['1080p', '30'], '1080p30', '720p60'],
      [['720p', 'auto'], '720p60', '720p60'],
      [['720p', '30'], '720p30', '720p60'],
      [['480p', 'auto'], '480p30', '720p60'],
      // 老记录里能选出「360p + 60fps」这种服务端不存在的组合 → 必须收成 360p30
      [['360p', '60'], '360p30', '720p60'],
      [['360p', '30'], '360p30', '720p60']
    ];
    for (const [args, vq, lq] of cases) {
      const r = mig(args[0], args[1]);
      assert.strictEqual(r.videoQuality, vq, '迁移 ' + args.join('/') + ' → ' + r.videoQuality);
      assert.strictEqual(r.liveQuality, lq, '迁移 ' + args.join('/') + ' live → ' + r.liveQuality);
      assert.strictEqual(r.videoFps, undefined, '迁移后不该再有 videoFps');
      assert.strictEqual(r.liveFps, undefined, '迁移后不该再有 liveFps');
      assert.strictEqual(r.version, 2);
    }
    // 直播侧：老「720p + 60fps」迁移到 720p60，老「480p + 60fps」没有对应档 → 退 720p60
    assert.strictEqual(mig('auto', 'auto', '720p', '60').liveQuality, '720p60');
    assert.strictEqual(mig('auto', 'auto', '480p', '60').liveQuality, '720p60');
    assert.strictEqual(mig('auto', 'auto', '720p', '30').liveQuality, '720p30');
    assert.strictEqual(mig('auto', 'auto', 'auto', 'auto').liveQuality, '720p60');
    // 认不出来的老组合一律落 720p60，不能因为一条旧记录起不来
    assert.strictEqual(vsMod.normalizeVideoSettings({ version: 1, videoQuality: '4k', videoFps: '144' }).videoQuality, '720p60');
  });

  const feedMod = await import('../src/services/feed.js');
  const {
    normalizeVideo,
    normalizeSearch,
    normalizeSearchArticle,
    normalizeSearchLive,
    normalizeCover,
    formatDuration,
    formatCount,
    parseDuration,
    stripHtml,
    appendDeduped,
    fetchRecommended,
    fetchPopular,
    searchVideos,
    searchBili,
    describeListError,
    RCMD_PAGE_SIZE,
    MAX_ITEMS
  } = feedMod;
  const { normalizeHistory, pushHistory, HISTORY_VERSION, MAX_HISTORY, formatHistoryTime } = await import(
    '../src/services/history.js'
  );
  const shMod = await import('../src/services/search_history.js');
  const {
    openVideo,
    resolveVideoUrl,
    resolveLiveUrl,
    togglePlay,
    seekBy,
    seekTo,
    recoverSession,
    readStatus,
    closeSession,
    describePlayError,
    ensureMixin,
    ensureMixinResult,
    SEEK_STEP_MS,
    num,
    numSigned,
    numLatency,
    normalizeState,
    waitLanded,
    waitFirstFrame,
    isStreamEnded,
    END_TAIL_MS,
    END_DEAD_TAIL_MS,
    END_TAIL_FLOOR_MS,
    END_TAIL_SHARE,
    endTailMs,
    endDeadTailMs,
    isLiveEnded,
    isLiveReconnecting,
    LIVE_RECONNECT_ERR,
    SEEK_LAND_NEAR_MS,
    SEEK_LAND_DEADLINE_MS,
    seekNoteDone
  } = await import('../src/services/play_session.js');
  const { fetchReplies, addReply, parseReplies, normalizeReply, replyType } = await import('../src/services/bili/reply.js');
  const { isAutotestSeedEnabled, readAutotestSeed } = await import('../src/services/autotest_seed.js');
  /* 直播下播判据的真机自证用例表（与真机 probeLiveEnd 同源） */
  const { runLiveEndCases, LIVE_END_CASES } = await import('../src/services/live_end_probe.js');
  /* 检查更新的纯逻辑（版本比较 / 资产挑选 / 镜像 URL / 提示决策 / 正文切行）。
   * 这一层是整条更新链路的判断核心，全部无副作用，必须被单测钉住：
   * 判错版本会让用户「重复更新」或「永远收不到更新」，判错提示决策会变成弹窗骚扰。 */
  const upd = await import('../src/services/updater.js');
  const {
    opusToBlocks,
    opsToBlocks,
    decodeEntities,
    htmlToBlocks,
    parseArticle,
    fetchArticle
  } = await import('../src/services/bili/article.js');
  const fsx = require('fs');
  const pathx = require('path');
  const pkgJson = JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'package.json'), 'utf8'));
  const fixture = (n) => JSON.parse(fsx.readFileSync(pathx.join(__dirname, '..', 'api-mock', 'fixtures', n), 'utf8'));

  // ---------------- 检查更新（updater.js，v3.5.5）----------------
  test('updater: APP_VERSION 必须等于 package.json 的 version', () => {
    assert.strictEqual(
      upd.APP_VERSION,
      pkgJson.version,
      'updater.js 的 APP_VERSION 与 package.json 漂了（发版时只改了一个）'
    );
    assert.ok(/^\d+\.\d+\.\d+$/.test(upd.APP_VERSION), 'APP_VERSION 必须是 x.y.z');
  });

  test('updater: parseVersion 认 v 前缀/预发布/构建号，脏值一律 null', () => {
    assert.deepStrictEqual(upd.parseVersion('v3.5.4'), { nums: [3, 5, 4], pre: '' });
    assert.deepStrictEqual(upd.parseVersion('3.5.4'), { nums: [3, 5, 4], pre: '' });
    assert.deepStrictEqual(upd.parseVersion('v3.6.0-beta.1'), { nums: [3, 6, 0], pre: 'beta.1' });
    assert.deepStrictEqual(upd.parseVersion(' v3.5.4+build7 '), { nums: [3, 5, 4], pre: 'build7' });
    assert.strictEqual(upd.parseVersion(''), null);
    assert.strictEqual(upd.parseVersion(null), null);
    assert.strictEqual(upd.parseVersion('latest'), null);
    assert.strictEqual(upd.parseVersion('v'), null);
  });

  test('updater: compareVersion 逐段比较，缺位补 0，预发布更小', () => {
    assert.strictEqual(upd.compareVersion('v3.5.4', '3.5.4'), 0);
    assert.strictEqual(upd.compareVersion('v3.5.5', '3.5.4'), 1);
    assert.strictEqual(upd.compareVersion('v3.5.4', '3.6.0'), -1);
    assert.strictEqual(upd.compareVersion('3.10.0', '3.9.9'), 1);
    assert.strictEqual(upd.compareVersion('3.5', '3.5.0'), 0);
    assert.strictEqual(upd.compareVersion('v3.6.0-beta.1', '3.6.0'), -1);
    assert.strictEqual(upd.compareVersion('', '3.5.4'), 0);
    assert.strictEqual(upd.compareVersion('v3.5.4', 'garbage'), 0);
  });

  test('updater: isNewer 只认严格更高的版本', () => {
    assert.strictEqual(upd.isNewer('v3.5.5', '3.5.4'), true);
    assert.strictEqual(upd.isNewer('v3.5.4', '3.5.4'), false);
    assert.strictEqual(upd.isNewer('v3.5.3', '3.5.4'), false);
    assert.strictEqual(upd.isNewer('v3.6.0-beta.1', '3.5.4'), true);
    assert.strictEqual(upd.isNewer('v3.5.1-beta.1', '3.5.4'), false);
    assert.strictEqual(upd.isNewer('', '3.5.4'), false);
  });

  test('updater: normalizeRelease 拒 draft/prerelease/无 tag，资产优先取 PenBili.amr', () => {
    const base = {
      tag_name: 'v3.6.0',
      name: 'v3.6.0',
      body: '# test',
      html_url: 'https://github.com/x/y/releases/tag/v3.6.0',
      draft: false,
      prerelease: false,
      assets: [
        { name: 'other.apk', size: 1, browser_download_url: 'https://e/other.apk' },
        { name: 'PenBili.amr', size: 221331, browser_download_url: 'https://e/PenBili.amr' }
      ]
    };
    const r = upd.normalizeRelease(base);
    assert.strictEqual(r.tag, 'v3.6.0');
    assert.strictEqual(r.version, '3.6.0');
    assert.strictEqual(r.assetName, 'PenBili.amr');
    assert.strictEqual(r.assetSize, 221331);
    assert.strictEqual(r.assetUrl, 'https://e/PenBili.amr');
    assert.strictEqual(upd.normalizeRelease(JSON.stringify(base)).tag, 'v3.6.0');
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { draft: true })), null);
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { prerelease: true })), null);
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { tag_name: '' })), null);
    assert.strictEqual(upd.normalizeRelease('{bad json'), null);
    assert.strictEqual(upd.normalizeRelease(null), null);
    const r2 = upd.normalizeRelease(Object.assign({}, base, { assets: [base.assets[0]] }));
    assert.strictEqual(r2.assetName, 'other.apk');
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { assets: [] })).assetUrl, '');
  });

  test('updater: downloadUrl 镜像前缀拼接，非 http 返回空串', () => {
    const u = 'https://github.com/o/r/releases/download/v3.6.0/PenBili.amr';
    assert.strictEqual(upd.downloadUrl(u, false), u);
    // 镜像能力仍保留在纯函数里（老客户端可能还在用），但 v3.5.6 起界面只走直连
    assert.strictEqual(upd.downloadUrl(u, true), upd.MIRROR_PREFIX + u);
    assert.strictEqual(upd.downloadUrl('', true), '');
    assert.strictEqual(upd.downloadUrl('ftp://x/y', true), '');
    assert.strictEqual(upd.downloadUrl(null, false), '');
  });

  test('updater: 镜像只对 GitHub 资产生效（GitCode 直连本来就通，套代理只是多一跳）', () => {
    const gh = 'https://github.com/o/r/releases/download/v3.6.0/PenBili.amr';
    const ghc = 'https://objects.githubusercontent.com/github-production-release-asset/x/y';
    const gc = 'https://gitcode.com/dz56dz/PenBili/releases/download/v3.6.0/PenBili.amr';
    const gapi = 'https://api.gitcode.com/api/v5/repos/dz56dz/PenBili/releases/latest';
    assert.strictEqual(upd.isMirrorable(gh), true);
    assert.strictEqual(upd.isMirrorable(ghc), true);
    assert.strictEqual(upd.isMirrorable(gc), false, 'GitCode 资产不能走 gh-proxy');
    assert.strictEqual(upd.isMirrorable(gapi), false);
    assert.strictEqual(upd.isMirrorable(''), false);
    assert.strictEqual(upd.isMirrorable(null), false);
    assert.strictEqual(upd.isMirrorable('ftp://github.com/x'), false, '只认 http(s)');
    // 「假的 github.com」不能被当成 GitHub 主机（后缀判断要带点）
    assert.strictEqual(upd.isMirrorable('https://evilgithub.com/x'), false);
    assert.strictEqual(upd.isMirrorable('https://github.com.evil.io/x'), false);
    // downloadUrl 的对外行为：GitCode 资产即使在镜像模式也原样返回
    assert.strictEqual(upd.downloadUrl(gc, true), gc);
    assert.strictEqual(upd.downloadUrl(gc, false), gc);
  });

  test('updater: 检测源顺序必须是 GitCode 主、GitHub 备', () => {
    assert.strictEqual(upd.SOURCES.length, 2);
    assert.strictEqual(upd.SOURCES[0].id, 'gitcode', '主源必须是 GitCode（国内可直连）');
    assert.strictEqual(upd.SOURCES[1].id, 'github', 'GitHub 只能是兜底');
    assert.ok(/^https:\/\/api\.gitcode\.com\/api\/v5\/repos\//.test(upd.SOURCES[0].api),
      'GitCode 检测地址必须是 api.gitcode.com/api/v5');
    assert.ok(/^https:\/\/api\.github\.com\/repos\//.test(upd.SOURCES[1].api),
      'GitHub 检测地址必须是直连 api.github.com');
    assert.ok(/^https:\/\/gitcode\.com\//.test(upd.SOURCES[0].repoUrl));
    assert.ok(/^https:\/\/github\.com\//.test(upd.SOURCES[1].repoUrl));
    // GitHub API 强制要 User-Agent，两个源都得带
    assert.ok(upd.SOURCES[0].headers['User-Agent'], 'GitCode 源也要带 User-Agent');
    assert.ok(upd.SOURCES[1].headers['User-Agent'], 'GitHub 源必须带 User-Agent');
    // sourceById 永不返回 null；label 可直接用于按钮文案
    assert.strictEqual(upd.sourceById('gitcode').id, 'gitcode');
    assert.strictEqual(upd.sourceById('github').id, 'github');
    assert.strictEqual(upd.sourceById('nope').id, 'gitcode', '未知 id 回退主源');
    assert.strictEqual(upd.sourceById(undefined).id, 'gitcode');
    assert.strictEqual(upd.sourceLabel('github'), 'GitHub');
    assert.strictEqual(upd.sourceLabel('gitcode'), 'GitCode');
    assert.strictEqual(upd.sourceLabel(null), 'GitCode');
  });

  test('updater: normalizeRelease 认出 GitCode 的 release_status=pre（预览版不许检测）', () => {
    const base = {
      tag_name: 'v3.6.0', name: 'v3.6.0', body: 'x',
      html_url: 'https://gitcode.com/dz56dz/PenBili/releases/tag/v3.6.0',
      assets: [{ name: 'PenBili.amr', size: 100, browser_download_url: 'https://gitcode.com/a' }]
    };
    assert.ok(upd.normalizeRelease(base), '正常 release 必须通过');
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { release_status: 'pre' })), null);
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { release_status: 'PRE' })), null);
    assert.ok(upd.normalizeRelease(Object.assign({}, base, { release_status: 'latest' })));
    // 字符串形态的 prerelease（不同序列化风格）
    assert.strictEqual(upd.normalizeRelease(Object.assign({}, base, { prerelease: 'true' })), null);
    // html_url 缺失时用第二个参数兜底（GitCode 与 GitHub 各给各的主页）
    const noUrl = Object.assign({}, base);
    delete noUrl.html_url;
    assert.strictEqual(upd.normalizeRelease(noUrl, 'https://gitcode.com/x/y').htmlUrl,
      'https://gitcode.com/x/y');
    assert.strictEqual(upd.normalizeRelease(noUrl).htmlUrl, upd.REPO_URL, '没有第二参时回退 GitHub 主页');
  });

  test('updater: bodyLines 去 Markdown 且切成单行（<text> 里不能有换行）', () => {
    const md = [
      '# v3.6.0',
      '',
      '## 1. 修复',
      '- **粗体** 条目',
      '- `代码` 条目',
      '> 引用行',
      '[链接文字](https://example.com)',
      '',
      '',
      '正文段落'
    ].join('\n');
    const lines = upd.bodyLines(md);
    // 开头的 `# v3.6.0` 是裸版本号行，会被 bodyLines 吃掉（弹窗标题栏已有版本号），
    // 所以第一行是第一个真正的小节标题。
    assert.strictEqual(lines[0], '1. 修复');
    assert.ok(lines.indexOf('v3.6.0') === -1, '开头裸版本号行必须被吃掉');
    assert.ok(lines.indexOf('\u00b7 粗体 条目') > 0, '列表符变中点，粗体星号去掉');
    assert.ok(lines.indexOf('\u00b7 代码 条目') > 0, '行内反引号去掉');
    assert.ok(lines.indexOf('引用行') > 0, '引用符去掉');
    assert.ok(lines.indexOf('链接文字') > 0, '链接只留文字');
    assert.strictEqual(lines[lines.length - 1], '正文段落');
    for (let i = 0; i < lines.length; i++) {
      assert.ok(!/ $/.test(lines[i]), '行尾不允许有空白');
      assert.ok(!/\n/.test(lines[i]), '必须切成单行（<text> 遇换行不渲染）');
    }
    // maxLines 生效：尾部空行会被吃掉，所以上限是 <= cap 且必须真的裁短
    const capped = upd.bodyLines(md, 2);
    assert.ok(capped.length <= 2, 'maxLines 必须真的限制行数');
    assert.ok(capped.length < lines.length, 'maxLines 必须真的裁短（不能原样返回）');
    assert.deepStrictEqual(upd.bodyLines(''), []);
    assert.deepStrictEqual(upd.bodyLines(null), []);
  });

  test('updater: bodyLines 吃掉开头那行裸版本号（`## v3.5.5`）', () => {
    // 真机截图：弹窗标题「已是最新版本 · v3.5.5」，正文第一行又是孤零零的
    // 「v3.5.5」，纯重复还白占一行（266px 屏只有十来行）。
    const md = '# v3.5.5\n\n## 检查更新\n\n启动后静默检查。';
    const lines = upd.bodyLines(md);
    assert.strictEqual(lines[0], '检查更新', '开头裸版本号必须被吃掉');
    assert.ok(lines.indexOf('v3.5.5') === -1, '正文里不该再出现裸版本号行');
    // 不带 v 前缀也要认，且只吃开头那一行
    const l2 = upd.bodyLines('3.5.4\n正文第一段\nv3.5.3 是之前的版本');
    assert.strictEqual(l2[0], '正文第一段');
    assert.ok(l2.some((x) => x.indexOf('v3.5.3') >= 0), '只吃开头，正文中的版本号必须保留');
    // 开头如果是真正的小节标题，不能误伤
    const l3 = upd.bodyLines('## 检查更新\n正文');
    assert.strictEqual(l3[0], '检查更新');
  });

  test('updater: dayKey 用本地时区（不是 UTC）', () => {
    assert.strictEqual(upd.dayKey(new Date(2026, 0, 2, 3, 4, 5).getTime()), '2026-01-02');
    assert.strictEqual(upd.dayKey(new Date(2026, 8, 9, 23, 0, 0).getTime()), '2026-09-09');
    assert.strictEqual(upd.dayKey(new Date(2026, 11, 31, 23, 59, 0).getTime()), '2026-12-31');
  });

  test('updater: normalizeUpdateState 容忍脏输入', () => {
    assert.deepStrictEqual(upd.normalizeUpdateState(null), { skipVersion: '', quietDay: '' });
    assert.deepStrictEqual(upd.normalizeUpdateState({}), { skipVersion: '', quietDay: '' });
    assert.deepStrictEqual(
      upd.normalizeUpdateState('{"skipVersion":"v3.6.0","quietDay":"2026-01-02"}'),
      { skipVersion: 'v3.6.0', quietDay: '2026-01-02' }
    );
    assert.deepStrictEqual(upd.normalizeUpdateState('{bad'), { skipVersion: '', quietDay: '' });
    assert.deepStrictEqual(upd.normalizeUpdateState({ skipVersion: 5 }), { skipVersion: '', quietDay: '' });
  });

  test('updater: shouldAutoPrompt 三关（跳过版本 / 今天内不提示 / 不是更新）', () => {
    const now = new Date(2026, 0, 2, 10, 0, 0).getTime();
    const today = '2026-01-02';
    assert.strictEqual(upd.shouldAutoPrompt({}, 'v3.6.0', '3.5.4', now), true);
    assert.strictEqual(upd.shouldAutoPrompt({}, 'v3.5.4', '3.5.4', now), false);
    assert.strictEqual(upd.shouldAutoPrompt({}, 'v3.5.3', '3.5.4', now), false);
    assert.strictEqual(upd.shouldAutoPrompt({ skipVersion: 'v3.6.0' }, 'v3.6.0', '3.5.4', now), false);
    assert.strictEqual(upd.shouldAutoPrompt({ skipVersion: '3.6.0' }, 'v3.6.0', '3.5.4', now), false);
    assert.strictEqual(upd.shouldAutoPrompt({ skipVersion: 'v3.6.0' }, 'v3.7.0', '3.5.4', now), true);
    assert.strictEqual(upd.shouldAutoPrompt({ quietDay: today }, 'v3.6.0', '3.5.4', now), false);
    const tomorrow = new Date(2026, 0, 3, 10, 0, 0).getTime();
    assert.strictEqual(upd.shouldAutoPrompt({ quietDay: today }, 'v3.6.0', '3.5.4', tomorrow), true);
    assert.strictEqual(upd.shouldAutoPrompt(null, 'v3.6.0', '3.5.4', now), true);
    assert.strictEqual(upd.shouldAutoPrompt({}, '', '3.5.4', now), false);
  });

  test('updater: extractFilePath 认三种形态（真机实测是 result 字符串）', () => {
    // 真机实测形态：{"result": "/userdisk/miniapp/downloaded/<md5>"}
    assert.strictEqual(
      upd.extractFilePath({ result: '/userdisk/miniapp/downloaded/abc' }),
      '/userdisk/miniapp/downloaded/abc'
    );
    assert.strictEqual(upd.extractFilePath({ result: { filePath: '/x/y.amr' } }), '/x/y.amr');
    assert.strictEqual(upd.extractFilePath({ result: { path: '/x/z.amr' } }), '/x/z.amr');
    assert.strictEqual(upd.extractFilePath({ filePath: '/x/w.amr' }), '/x/w.amr');
    assert.strictEqual(upd.extractFilePath({ path: '/x/v.amr' }), '/x/v.amr');
    assert.strictEqual(upd.extractFilePath('/plain/path.amr'), '/plain/path.amr');
    assert.strictEqual(upd.extractFilePath({ result: '' }), '');
    assert.strictEqual(upd.extractFilePath({ result: null }), '');
    assert.strictEqual(upd.extractFilePath(null), '');
    assert.strictEqual(upd.extractFilePath(42), '');
  });

  test('updater: 已是最新时也要展示本版本说明，且不重复挂版本徽标', () => {
    // 两个真实的小毛病，都是真机截图看出来的：
    // 1. 「已是最新版本 · v3.5.5」标题后面又跟一枚 v3.5.5 徽标 + 224 KB 包大小
    //    —— 标题里已经有版本号，徽标是自说自话，而且 960x266 上很挤。
    // 2. latest 分支把 lines 置空，左栏只剩「（本版本没有填写更新说明）」，
    //    但 v3.5.5 明明有说明 —— 用户点检查更新往往就是想看这版改了什么。
    const src = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const iLatest = src.indexOf("stage: 'latest'");
    assert.ok(iLatest > 0, '找不到 latest 分支');
    const tail = src.slice(iLatest, iLatest + 900);
    assert.ok(/lines: bodyLines\(r\.release\.body\)/.test(tail), 'latest 分支必须把本版本说明填进 lines');
    assert.ok(!/lines: \[\]/.test(tail), 'latest 分支不能再把 lines 清空');
    assert.ok(/updShowMeta && upd\.release/.test(src), '版本徽标必须受 updShowMeta 控制');
    assert.ok(/updShowMeta\(\) \{/.test(src), 'updShowMeta 必须是一个 computed');
    const iMeta = src.indexOf('updShowMeta() {');
    const metaBody = src.slice(iMeta, iMeta + 260);
    assert.ok(/st === 'ready'/.test(metaBody), 'ready 时显示徽标');
    assert.ok(!/st === 'latest'/.test(metaBody), 'latest 时不显示徽标');
  });

  test('updater: 安装必须走 native installAmr（jsapi 没有 pm 模块）', () => {
    const raw = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'updater.js'), 'utf8');
    // 注释里会解释「为什么不用 pm.installPackage」，检查代码前必须先剥注释，
    // 否则这条用例会被自己的说明文字绊倒（跟样式那条同一个坑）。
    const src = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !/^\s*\/\//.test(l))
      .join('\n');
    assert.ok(/mod\.installAmr\(filePath\)/.test(src), '安装必须调 native player2.installAmr');
    assert.ok(!/installPackage/.test(src), 'jsapi 上没有 pm 模块，installPackage 这条路必须删干净');
    assert.ok(!/pmJsapi/.test(src), 'pmJsapi 取不到模块，必须删掉');
  });

  test('updater: progressText 百分比/字节/未知三态', () => {
    assert.strictEqual(upd.progressText(0, 221331), '0%');
    assert.strictEqual(upd.progressText(110665, 221331), '50%');
    assert.strictEqual(upd.progressText(221331, 221331), '100%');
    assert.strictEqual(upd.progressText(999999, 221331), '100%');
    assert.strictEqual(upd.progressText(1048576, 0), '1.0MB');
    assert.strictEqual(upd.progressText(0, 0), '下载中\u2026');
  });

  test('updater: 自动检测（进软件时）与手动检测（我的页）文案必须分家', () => {
    const v = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const src = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'updater.js'), 'utf8');
    // 自动：4 个按钮，两个下载按钮都是直连（v3.5.6 起去掉镜像）
    // 「直连」后面的源名必须是动态的 —— 写死 GitHub 在 GitCode 主通道下就是错文案
    ['立即更新（直连 {{ updSourceLabel }}）', '跳过此版本', '今天内不提示'].forEach((t) => {
      assert.ok(v.indexOf(t) > 0, '自动弹窗缺按钮文案：' + t);
    });
    assert.ok(v.indexOf('立即更新（直连 GitHub）') < 0, '不能再写死「直连 GitHub」');
    assert.ok(v.indexOf("updAltLabel") > 0, '第二个按钮的文案必须由源推导');
    assert.ok(/updAltLabel\(\)\s*\{/.test(v), '必须有 updAltLabel computed');
    assert.ok(!/updMirrorLabel|onUpdInstallMirror/.test(v), 'v3.5.6 起不再有镜像按钮');
    assert.ok(/立即更新（直连 \{\{ updAltLabel \}\}）/.test(v), '第二个按钮必须是直连另一个源');
    assert.ok(!/使用镜像|GitHub 镜像/.test(v), '弹窗里不许再出现镜像字样');
    // 手动：2 个按钮，且不得混入自动态语义
    const mi = v.indexOf("upd.mode === 'manual'");
    assert.ok(mi > 0, '必须有手动检测分支');
    const seg = v.slice(mi, mi + 1200);
    assert.ok(seg.indexOf('立即更新') > 0, '手动弹窗缺「立即更新」');
    assert.ok(seg.indexOf('暂不更新') > 0, '手动弹窗缺「暂不更新」');
    assert.ok(seg.indexOf('跳过此版本') < 0, '手动弹窗不该有「跳过此版本」');
    assert.ok(seg.indexOf('今天内不提示') < 0, '手动弹窗不该有「今天内不提示」');
    // 检测双源都必须是直连（不经过镜像），镜像前缀只能用于下载
    assert.ok(/API_GITCODE = 'https:\/\/api\.gitcode\.com\/api\/v5\/repos\//.test(src),
      'GitCode 检测接口必须是直连 api.gitcode.com/api/v5');
    assert.ok(/API_LATEST = 'https:\/\/api\.github\.com\//.test(src), 'GitHub 检测接口必须是直连 api.github.com');
    assert.ok(/MIRROR_PREFIX = 'https:\/\/v4\.gh-proxy\.org\/'/.test(src), '镜像前缀必须是 v4.gh-proxy.org');
    // 检测顺序：GitCode 必须排在 GitHub 前面（用户要求以 GitCode 为主通道）
    const gi = src.indexOf("id: 'gitcode'");
    const hi = src.indexOf("id: 'github'");
    assert.ok(gi > 0 && hi > gi, 'SOURCES 里 GitCode 必须排在 GitHub 之前');
    // 依次重试而不是并发（两个平台限流都很紧，并发只会更快撞限流）
    assert.ok(/for \(let i = 0; i < list\.length; i\+\+\)/.test(src), 'fetchLatestRelease 必须按源顺序逐个试');
    assert.ok(src.indexOf('Promise.all') < 0, '检测源不能并发（会被限流）');
  });

  test('updater: fetchLatestRelease 是 async 且失败不 reject（检查更新不能打断观看）', () => {
    const src = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'updater.js'), 'utf8');
    const at = src.indexOf('export async function fetchLatestRelease');
    assert.ok(at > 0, 'fetchLatestRelease 必须是 async');
    const seg = src.slice(at, at + 2600);
    assert.ok(seg.indexOf('try {') > 0, '每个源都必须被 try 包住');
    assert.ok(seg.indexOf('tried.push(src.id)') > 0, '必须记录试过哪些源（日志/诊断要用）');
    assert.ok(/return \{ ok: false, stage: last\.stage/.test(seg), '全部失败也必须 resolve 成 ok:false');
    assert.ok(seg.indexOf('source: src.id') > 0, '成功时必须回传 source，界面据此换按钮文案');
  });

  test('首页：检查更新弹窗是整页替换（不得依赖 position:absolute / z-index）', () => {
    const v = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const l = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    assert.ok(/v-if="upd\.visible"/.test(v), '弹窗必须由 upd.visible 控制');
    assert.ok(/v-else class="page-body"/.test(v), '正常视图必须整块 v-else（否则弹窗会和内容叠加）');
    // 从注释块开头切（含 /*），否则 slice 起点落在注释内部，剥注释的正则失效
    const at = l.indexOf('/* ---------- 检查更新弹窗');
    assert.ok(at > 0, '必须存在检查更新样式块');
    // 注释里会解释「为什么不能用 absolute/z-index」，检查前必须先剥掉注释，
    // 否则这条用例会被自己的说明文字绊倒。
    const updCss = l.slice(at).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(updCss.length > 200, '检查更新样式块不能是空的');
    assert.ok(!/position:\s*absolute/.test(updCss), 'falcon 上 position:absolute 不可靠，弹窗不能用');
    assert.ok(!/z-index/.test(updCss), '全仓没有可用的 z-index，弹窗不能用');
    // 3.5.8 起样式改自适应单位：断言按「折回 960x266 设计画布后的 px」比较，
    // 这样既能守住「scroller 有确定高度」这个语义，又不钉死具体单位。
    const pxOf = (css, sel, prop) => {
      // 用 \\n\\s* 锚定属性行首，否则 'width:' 会匹配到 'border-width:'
      const m = css.match(new RegExp('\\' + sel + '\\s*\\{[^}]*\\n\\s*' + prop + ':\\s*([0-9.]+)(px|vw|vh)'));
      if (!m) return null;
      const n = parseFloat(m[1]);
      return m[2] === 'px' ? n : (m[2] === 'vw' ? n * 9.6 : n * 2.66);
    };
    const scrollH = pxOf(updCss, '.upd-scroll', 'height');
    const scrollW = pxOf(updCss, '.upd-scroll', 'width');
    assert.ok(scrollH !== null && Math.abs(scrollH - 150) < 1.5,
      '更新说明 scroller 必须有固定高度（约 150px，实测 ' + scrollH + '）');
    assert.ok(scrollW !== null && Math.abs(scrollW - 432) < 1.5,
      '更新说明 scroller 必须有固定宽度（约 432px，实测 ' + scrollW + '）');
    // 弹窗是居中卡片而不是铺满全屏（用户明确要求「弹在中间就行」）
    assert.ok(/\.upd\s*\{[^}]*justify-content:\s*center/.test(l), '弹窗容器必须居中');
    const cardW = pxOf(updCss, '.upd-card', 'width');
    assert.ok(cardW !== null && Math.abs(cardW - 760) < 1.5,
      '卡片必须有固定宽度（约 760px，不能铺满 960；实测 ' + cardW + '）');
    assert.ok(/\.upd-card\s*\{[^}]*border-radius/.test(l), '卡片必须有圆角（与软件风格一致）');
  });

  test('首页：自动检测更新不得阻塞首屏（在 selectTab 之后且不 await）', () => {
    const v = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const i = v.indexOf("await this.selectTab('rcmd'); // 首屏加载");
    assert.ok(i > 0, '必须有首屏加载分支');
    const after = v.slice(i, i + 700);
    assert.ok(/this\.autoCheckUpdate\(\);/.test(after), '自动检查更新必须紧随首屏加载');
    assert.ok(!/await this\.autoCheckUpdate/.test(v), '自动检查更新绝不能 await（会占住 created）');
  });

  test('首页：模板里不再写死版本号，统一用 appVersion', () => {
    const src = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/v\{\{\s*appVersion\s*\}\}/.test(src), '「我的」页版本号必须绑定 appVersion');
  });


  const nodeMd5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');

  // ---------------- md5 ----------------
  test('md5: 空串向量', () => {
    assert.strictEqual(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  });
  test('md5: "abc" 向量', () => {
    assert.strictEqual(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  });
  test('md5: fox 向量', () => {
    assert.strictEqual(md5Hex('The quick brown fox jumps over the lazy dog'), '9e107d9d372bb6826bd81d3542a419d6');
  });
  test('md5: 对拍 node crypto（含 55/56/64 填充边界与 UTF-8）', () => {
    const samples = [
      'bar=514&foo=114&wts=1702204169&zab=1919810',
      '中文测试混合ABC',
      'x'.repeat(1000),
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64)
    ];
    for (const s of samples) assert.strictEqual(md5Hex(s), nodeMd5(s), JSON.stringify(s.slice(0, 12)));
  });

  // ---------------- wbi ----------------
  test('wbi: MIXIN_TABLE 是 0..63 的置换', () => {
    assert.strictEqual(MIXIN_TABLE.length, 64);
    assert.strictEqual(new Set(MIXIN_TABLE).size, 64);
    for (let i = 0; i < MIXIN_TABLE.length; i++) assert.ok(MIXIN_TABLE[i] >= 0 && MIXIN_TABLE[i] <= 63);
  });
  test('wbi: 官方 worked example 完整复现', () => {
    const q = buildSignedQuery({ foo: 114, bar: 514, zab: 1919810 }, 'ea1db124af3c7062474693fa704f4ff8', 1702204169);
    assert.strictEqual(q, 'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
  });
  test('wbi: deriveMixinKey 输出 32 位 hex', () => {
    const k = deriveMixinKey('74e6d6d06a3a1f1e7a7a66b7de92c16f', '56a5b7c8e9fa0b1c2d3e4f5a6b7c8d9e');
    assert.ok(/^[0-9a-f]{32}$/.test(k));
    assert.strictEqual(deriveMixinKey('', '').length, 0);
  });
  test("wbi: 值剔除 !'()* 再编码", () => {
    assert.strictEqual(encodeValue("a'b*c!d(e)f"), 'abcdef');
    assert.strictEqual(encodeValue('x y'), 'x%20y');
  });
  test('wbi: 与参数顺序无关、wts 变则签名变', () => {
    const a = buildSignedQuery({ bvid: 'BV1xx', qn: 32 }, 'a'.repeat(32), 1700000000);
    const b = buildSignedQuery({ qn: 32, bvid: 'BV1xx' }, 'a'.repeat(32), 1700000000);
    assert.strictEqual(a, b);
    const c = buildSignedQuery({ bvid: 'BV1xx', qn: 32 }, 'a'.repeat(32), 1700000001);
    assert.notStrictEqual(a, c);
    assert.ok(a.indexOf('&w_rid=') > 0);
    assert.ok(a.indexOf('wts=1700000000') > 0);
  });

  // ---------------- net ----------------
  test('net: unwrapResponse 成功路径默认 200', () => {
    const r = unwrapResponse({ result: '{"a":1}' });
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(r.body, '{"a":1}');
  });
  test('net: unwrapResponse error:3 解析 resCode', () => {
    const r = unwrapResponse({ error: 3, result: { errorMessage: 'curl: (28) resCode:504' } });
    assert.strictEqual(r.statusCode, 504);
    assert.ok(r.errorMessage.indexOf('resCode') >= 0);
  });
  test('net: tryParseJson 只解析 JSON 形态文本', () => {
    assert.deepStrictEqual(tryParseJson('{"x":1}'), { x: 1 });
    assert.strictEqual(tryParseJson('not json'), 'not json');
    assert.strictEqual(tryParseJson(''), null);
    assert.strictEqual(tryParseJson('[1,2]').length, 2);
  });
  test('net: toRuntimeHeader 只保留非空字符串值', () => {
    assert.deepStrictEqual(toRuntimeHeader({ 'User-Agent': 'x', Empty: '', n: 3 }), { 'User-Agent': 'x' });
    assert.strictEqual(toRuntimeHeader({}), null);
    assert.strictEqual(toRuntimeHeader(null), null);
  });
  test('net: 无 $falcon 时 httpGet 以 NET_UNAVAILABLE 拒绝', async () => {
    await assert.rejects(() => httpGet('https://x/'), /NET_UNAVAILABLE/);
  });

  // ---------------- client ----------------
  const okGet = (body, status) => async () => ({ statusCode: status || 200, body: JSON.stringify(body) });

  test('client: nav code=-101 仍给出 wbi 密钥', async () => {
    const c = createClient({
      get: okGet({
        code: -101,
        data: {
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/74e6d6d06a3a1f1e7a7a66b7de92c16f.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/56a5b7c8e9fa0b1c2d3e4f5a6b7c8d9e.png'
          }
        }
      })
    });
    const r = await c.fetchWbiKeys();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.code, -101);
    assert.strictEqual(r.imgKey, '74e6d6d06a3a1f1e7a7a66b7de92c16f');
    assert.strictEqual(r.subKey, '56a5b7c8e9fa0b1c2d3e4f5a6b7c8d9e');
  });
  test('client: nav 双栈兜底 —— jsapi.http 失败时 native libcurl 接管', async () => {
    const wbiBody = JSON.stringify({
      code: -101,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/' + 'a'.repeat(32) + '.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/' + 'b'.repeat(32) + '.png'
        }
      }
    });
    let nativeCalls = 0;
    let nativeHeaders = null;
    const c = createClient({
      get: async () => ({ statusCode: 200, body: '<html>risk</html>' }), // jsapi 栈：非 JSON
      getTextNative: async (url, o) => {
        nativeCalls++;
        nativeHeaders = o.headers;
        return { statusCode: 200, body: wbiBody, errorMessage: '' };
      }
    });
    const r = await c.fetchWbiKeys();
    assert.strictEqual(nativeCalls, 1);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.imgKey, 'a'.repeat(32));
    assert.strictEqual(nativeHeaders.Origin, 'https://www.bilibili.com'); // native 栈带浏览器头
  });
  test('client: nav 双栈皆败 → 保留信息量大的错误（stage=api 优先）', async () => {
    const c = createClient({
      get: async () => ({ statusCode: 200, body: JSON.stringify({ code: -352, message: 'risk' }) }),
      getTextNative: async () => {
        throw new Error('NET_NATIVE_MISSING: 缺少 libjsapi_httpjson.so');
      }
    });
    const r = await c.fetchWbiKeys();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'api'); // 不用 transport 覆盖
    assert.strictEqual(r.code, -352);
  });
  test('client: nav 瞬态抽风短退避重试（transport 失败后第 3 趟成功）', async () => {
    const wbiBody = JSON.stringify({
      code: -101,
      data: {
        wbi_img: {
          img_url: 'https://i0.hdslb.com/bfs/wbi/' + 'c'.repeat(32) + '.png',
          sub_url: 'https://i0.hdslb.com/bfs/wbi/' + 'd'.repeat(32) + '.png'
        }
      }
    });
    let n = 0;
    const c = createClient({
      // 第 1 趟 jsapi 模拟 DNS 解析超时（真机 YHttpManager 实测该故障）
      get: async () => {
        n++;
        if (n === 1) throw new Error('Resolving timed out after 6000 milliseconds');
        return { statusCode: 200, body: wbiBody };
      },
      getTextNative: async () => {
        throw new Error('also down');
      }
    });
    const r = await c.fetchWbiKeys();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.via, 'jsapi');
    assert.strictEqual(r.imgKey, 'c'.repeat(32));
    assert.strictEqual(n, 2); // 第 3 趟（jsapi）才成功
  });
  test('client: -352 → stage=api + 风控文案 + v_voucher 标记', async () => {
    const c = createClient({ get: okGet({ code: -352, message: 'risk', data: { v_voucher: 'v1' } }) });
    const r = await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'api');
    assert.strictEqual(r.code, -352);
    assert.ok(r.message.indexOf('风控') >= 0);
    assert.ok(r.message.indexOf('v_voucher') >= 0);
  });
  test('client: HTTP 非 2xx → stage=http（body 不可得也自洽）', async () => {
    const c = createClient({ get: async () => ({ statusCode: 412, body: '', errorMessage: 'curl: (0)' }) });
    const r = await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(r.stage, 'http');
    assert.strictEqual(r.status, 412);
  });
  test('client: 非 JSON → stage=parse', async () => {
    const c = createClient({ get: async () => ({ statusCode: 200, body: '<html>x</html>' }) });
    const r = await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(r.stage, 'parse');
  });
  test('client: transport 异常 → stage=transport 透传消息', async () => {
    const c = createClient({
      get: async () => {
        throw new Error('NET_TIMEOUT: 请求超时(15000ms)');
      }
    });
    const r = await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(r.stage, 'transport');
    assert.ok(r.message.indexOf('NET_TIMEOUT') >= 0);
  });
  test('client: 请求头必含 UA+Referer，Cookie 可回填', async () => {    let seen = null;
    const c = createClient({
      get: async (url, o) => {
        seen = o.headers;
        return { statusCode: 200, body: '{"code":0,"data":{}}' };
      }
    });
    await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(seen['User-Agent'], DEFAULT_UA);
    assert.strictEqual(seen.Referer, REFERER);
    assert.ok(!('Cookie' in seen));
    c.setCookie(cookieFromSession({ version: 1, buvid3: 'B3-1', buvid4: 'B4-1' }));
    await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(seen.Cookie, 'buvid3=B3-1; buvid4=B4-1');
  });
  test('client: fetchView 宽高解析（dimension/rotate 互换/pages 兜底/缺 cid 报错）', async () => {
    const c1 = createClient({ get: okGet({ code: 0, data: { cid: 42, aid: 7, title: 'T', duration: 90, dimension: { width: 1920, height: 1080, rotate: 0 } } }) });
    const v = await c1.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(v.cid, 42);
    assert.strictEqual(v.duration, 90);
    assert.strictEqual(v.width, 1920);
    assert.strictEqual(v.height, 1080);
    // rotate=90 → 显示宽高互换（与 ffmpeg autorotate 转正后的方向一致）
    const c2 = createClient({ get: okGet({ code: 0, data: { cid: 43, duration: 10, dimension: { width: 1920, height: 1080, rotate: 90 } } }) });
    const v2 = await c2.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(v2.width, 1080);
    assert.strictEqual(v2.height, 1920);
    // 主体无 dimension → pages[0].dimension
    const c3 = createClient({ get: okGet({ code: 0, data: { cid: 44, duration: 5, pages: [{ dimension: { width: 720, height: 1280, rotate: 0 } }] } }) });
    const v3 = await c3.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(v3.width, 720);
    assert.strictEqual(v3.height, 1280);
    // 全缺失 → 16:9 兜底（不炸、不给0）
    const c4 = createClient({ get: okGet({ code: 0, data: { cid: 45, duration: 5 } }) });
    const v4 = await c4.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(v4.width, 640);
    assert.strictEqual(v4.height, 360);
    // 缺 cid 报错
    const c5 = createClient({ get: okGet({ code: 0, data: { cid: 0 } }) });
    const v5 = await c5.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(v5.ok, false);
  });
  /* ==================== 分P / 合集（第十六轮） ====================
   * 解析全部是纯函数，不建 client 也能测；但 fetchView 那条链要单独验一次
   * 「pages / season 真的进了返回值」，否则页面会拿到空列表、页签永远不出现。 */
  test('video_meta: 分P 解析（part 兜底 / 缺 cid 跳过 / 单P）', async () => {
    const vm = await import('../src/services/bili/video_meta.js');
    const pages = vm.parsePages({
      pages: [
        { cid: 101, page: 1, part: '第一段', duration: 61 },
        { cid: 102, page: 2, part: '', duration: 62 },
        { cid: 0, page: 3, part: '坏数据' }
      ]
    });
    assert.strictEqual(pages.length, 2);
    assert.strictEqual(pages[0].cid, 101);
    assert.strictEqual(pages[0].title, '第一段');
    assert.strictEqual(pages[1].title, 'P2'); // part 空 → P+序号
    assert.strictEqual(pages[1].durationSec, 62);
    assert.deepStrictEqual(vm.parsePages({}), []);
    assert.deepStrictEqual(vm.parsePages(null), []);
    // 单 P 也返回一条 —— 页面用它算 pageIndex，不能用 length===1 当"没分P"
    assert.strictEqual(vm.parsePages({ pages: [{ cid: 7, page: 1, part: 'x' }] }).length, 1);
  });

  test('video_meta: 合集解析（多节 / bvid 只在 arc / 纯数字标题 / 顶层兜底）', async () => {
    const vm = await import('../src/services/bili/video_meta.js');
    const s = vm.parseSeason({
      ugc_season: {
        id: 9,
        title: '某合集',
        sections: [
          {
            title: '正片',
            episodes: [
              { bvid: 'BV1aa41111a1', cid: 1, title: '第一集', arc: { title: '第一集', duration: 100, pic: 'p1' } },
              // bvid 只在 arc 里（早期响应形态）
              { cid: 2, title: '第二集', arc: { bvid: 'BV1aa41111a2', title: '第二集', duration: 200 } },
              // 标题是纯数字 → 用 arc.title
              { bvid: 'BV1aa41111a3', cid: 3, title: '3', arc: { title: '真正的第三集', duration: 300 } },
              // 坏 bvid → 跳过
              { bvid: 'not-a-bv', cid: 4, title: '坏' }
            ]
          },
          { title: '花絮', episodes: [{ bvid: 'BV1aa41111a4', cid: 5, title: '花絮一', arc: { duration: 10 } }] }
        ]
      }
    });
    assert.strictEqual(s.count, 4);
    assert.strictEqual(s.sections.length, 2);
    assert.strictEqual(s.sections[0].items.length, 3);
    assert.strictEqual(s.sections[0].items[1].bvid, 'BV1aa41111a2');
    assert.strictEqual(s.sections[0].items[2].title, '真正的第三集');
    assert.strictEqual(s.sections[1].items[0].title, '花絮一');
    // 不属于合集 / 空数据
    assert.strictEqual(vm.parseSeason({}), null);
    assert.strictEqual(vm.parseSeason({ ugc_season: { sections: [] } }), null);
    // 老响应：episodes 在顶层
    const old = vm.parseSeason({ ugc_season: { title: '老合集', episodes: [{ bvid: 'BV1aa41111a5', cid: 6, title: 'x' }] } });
    assert.strictEqual(old.count, 1);
    assert.strictEqual(old.sections[0].title, '老合集');
  });

  test('video_meta: 当前 P / 当前集的定位与时长格式', async () => {
    const vm = await import('../src/services/bili/video_meta.js');
    const pages = [{ cid: 11 }, { cid: 22 }, { cid: 33 }];
    assert.strictEqual(vm.pageIndexOf(pages, 22), 1);
    assert.strictEqual(vm.pageIndexOf(pages, 99), -1);
    assert.strictEqual(vm.pageIndexOf(null, 11), -1);
    const season = vm.parseSeason({
      ugc_season: {
        title: 'S',
        sections: [
          { title: 'a', episodes: [{ bvid: 'BV1aa41111a1', cid: 1 }, { bvid: 'BV1aa41111a2', cid: 2 }] },
          { title: 'b', episodes: [{ bvid: 'BV1aa41111a3', cid: 3 }] }
        ]
      }
    });
    assert.deepStrictEqual(vm.episodeIndexOf(season, 'BV1aa41111a3'), { si: 1, ii: 0 });
    assert.deepStrictEqual(vm.episodeIndexOf(season, 'BV1aa41111zz'), { si: -1, ii: -1 });
    assert.strictEqual(vm.fmtDur(0), '');
    assert.strictEqual(vm.fmtDur(61), '1:01');
    assert.strictEqual(vm.fmtDur(3723), '1:02:03');
  });

  test('client: fetchView 带回分P与合集（页面页签的数据源）', async () => {
    const c = createClient({
      get: okGet({
        code: 0,
        data: {
          cid: 101,
          aid: 1,
          title: '多P稿件',
          desc: '简介正文',
          duration: 180,
          pubdate: 1700000000,
          owner: { mid: 7, name: 'UP名', face: 'https://i0.hdslb.com/bfs/face/a.jpg' },
          pages: [
            { cid: 101, page: 1, part: 'P1', duration: 60 },
            { cid: 102, page: 2, part: 'P2', duration: 70 },
            { cid: 103, page: 3, part: 'P3', duration: 50 }
          ],
          ugc_season: {
            id: 5,
            title: '合集名',
            sections: [{ title: '正片', episodes: [{ bvid: 'BV1aa41111a1', cid: 101, title: '第一集', arc: { duration: 60 } }] }]
          }
        }
      })
    });
    const v = await c.fetchView('BV1ZCeb6NEyM');
    assert.strictEqual(v.ok, true);
    assert.strictEqual(v.pages.length, 3);
    assert.strictEqual(v.pages[2].title, 'P3');
    assert.strictEqual(v.desc, '简介正文');
    assert.ok(v.season && v.season.count === 1, '合集必须被解析出来');
    assert.strictEqual(v.season.title, '合集名');
    /* 【3.5.32】左列要显示发布时间与 UP 头像：两个字段原先被 fetchView 的白名单吞掉，
       真实链路上恒为 0/空，所以这里锁一道 —— 少任何一个，左列的时间与头像就静默消失。 */
    assert.strictEqual(v.pubdate, 1700000000, 'fetchView 必须透出 pubdate');
    assert.strictEqual(v.owner.name, 'UP名', 'fetchView 必须透出 owner');
  });

  test('client: buildQuery 字符串透传、对象编码', () => {
    assert.strictEqual(buildQuery('a=1&b=%20x'), 'a=1&b=%20x');
    assert.strictEqual(buildQuery({ a: 1, b: 'x y' }), 'a=1&b=x%20y');
    assert.strictEqual(buildQuery(null), '');
  });  test('client: describeBiliCode 收录/未收录码', () => {
    assert.ok(describeBiliCode(-12345).indexOf('-12345') >= 0);
    assert.ok(describeBiliCode(-412).indexOf('412') >= 0);
    assert.ok(describeBiliCode(-101).indexOf('未登录') >= 0);
    assert.ok(describeBiliCode(62002, true).indexOf('v_voucher') >= 0);
  });
  test('client: apiHeaders 基本形状', () => {
    const h = apiHeaders('');
    assert.ok(h['User-Agent'].indexOf('Mozilla') === 0);
    assert.strictEqual(h.Referer, 'https://www.bilibili.com/');
    assert.ok(!('Cookie' in h));
    assert.strictEqual(apiHeaders('c=1').Cookie, 'c=1');
  });

  // ---------------- playurl ----------------
  test('playurl: html5 360p 参数族，阶梯永不含 720p', () => {
    const p = buildPlayurlParams({ bvid: 'BV1ZCeb6NEyM', cid: 42, qn: 32 });
    assert.strictEqual(p.fnval, 1);
    // 主路径 DASH：fnval=16 显式覆盖；回退路径默认 1
    assert.strictEqual(buildPlayurlParams({ bvid: 'BV1ZCeb6NEyM', cid: 42, qn: 16, fnval: 16 }).fnval, 16);
    assert.strictEqual(p.platform, 'html5');
    assert.strictEqual(p.high_quality, 1);
    assert.strictEqual(p.fourk, 0);
    assert.ok(QN_LADDER.every((q) => q < 64));
    // v2.6.1：durl 回退仍只走 16（单文件路径没有独立的硬解收益，保底即可）
    assert.deepStrictEqual(QN_LADDER, [16]);
    // v3.1.3：DASH 阶梯改为高画质优先 + 显式请求 60fps 档。
    // 硬解实测 1080p60+旋转实时仍 56.20fps/dropped 0，面板 59.88Hz 能吃下；
    // 而 360p 在 240x427 物理窗口上糊得用户以为掉帧。
    assert.deepStrictEqual(DASH_QN_LADDER, [116, 80, 74, 32, 16]);
    assert.strictEqual(DASH_QN_LADDER[0], 116, '首选 1080P60');
    assert.ok(DASH_QN_LADDER.indexOf(74) > 0, '阶梯含 720P60');
    assert.strictEqual(DASH_QN_LADDER[DASH_QN_LADDER.length - 1], 16, '末档保底 360p');
    // DASH 参数集：fnval=16 且**不带 platform=html5**（服务端见 html5 强制降级 durl，真机回退日志坐实）
    const dp = buildPlayurlParams({ bvid: 'BV1ZCeb6NEyM', cid: 42, qn: 16, fnval: 16 });
    assert.strictEqual(dp.fnval, 16);
    assert.strictEqual(dp.platform, undefined);
    assert.strictEqual(dp.high_quality, undefined);
  });
  test('playurl: buildPlayurlQuery 拒绝坏 bvid/cid/密钥', () => {
    assert.strictEqual(buildPlayurlQuery({ bvid: 'xx', cid: 1 }, 'a'.repeat(32), 1).ok, false);
    assert.strictEqual(buildPlayurlQuery({ bvid: 'BV1ZCeb6NEyM', cid: 0 }, 'a'.repeat(32), 1).ok, false);
    assert.strictEqual(buildPlayurlQuery({ bvid: 'BV1ZCeb6NEyM', cid: 1 }, 'short', 1).ok, false);
    const good = buildPlayurlQuery({ bvid: 'BV1ZCeb6NEyM', cid: 1 }, 'a'.repeat(32), 1700000000);
    assert.strictEqual(good.ok, true);
    assert.ok(good.query.indexOf('platform=html5') > 0);
    assert.ok(good.query.indexOf('w_rid=') > 0);
  });
  test('playurl: URL 硬校验（https/无空白/无../≤1000）', () => {
    const good = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1/2/v.mp4?deadline=1&platform=html5&upsig=abc';
    const ok = validateStreamUrl(good);
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.host, 'upos-sz-mirrorcos.bilivideo.com');
    assert.strictEqual(ok.allowlisted, true);
    assert.strictEqual(validateStreamUrl('http://x/v.mp4').ok, false);
    assert.strictEqual(validateStreamUrl('https://x/a b.mp4').ok, false);
    assert.strictEqual(validateStreamUrl('https://x/' + 'a'.repeat(1000)).ok, false);
    assert.strictEqual(validateStreamUrl('https://x/\u0001.mp4').ok, false);
    assert.strictEqual(validateStreamUrl('https://x/../v.mp4').ok, false);
    assert.strictEqual(validateStreamUrl('').ok, false);
    assert.strictEqual(validateStreamUrl(null).ok, false);
    const unknown = validateStreamUrl('https://cdn.example-host.org/v.mp4');
    assert.strictEqual(unknown.ok, true);
    assert.strictEqual(unknown.allowlisted, false);
  });
  test('playurl: hostOf / isAllowedHost 边界（不误配表外域）', () => {
    assert.strictEqual(hostOf('https://A.Bilivideo.com:443/x'), 'A.Bilivideo.com:443');
    assert.strictEqual(isAllowedHost('bilivideo.com'), true);
    assert.strictEqual(isAllowedHost('upos.bilivideo.com'), true);
    assert.strictEqual(isAllowedHost('evilbilivideo.com'), false);
    assert.strictEqual(isAllowedHost(''), false);
  });
  test('playurl: parseDashResponse（qn池 + avc1优先 + 最低档音频 + timelength）', () => {
    const fx = fixture('playurl_dash.json');
    const r = parseDashResponse({ ok: true, code: 0, data: fx.data }, 16);
    assert.strictEqual(r.ok, true, r.message);
    assert.strictEqual(r.qn, 16);
    // id16 池有 hevc(147670) 与 avc1(230931) 两条 → 必选 avc1（A53 软解避开 HEVC）
    assert.strictEqual(r.codecs.indexOf('avc1'), 0, r.codecs);
    assert.strictEqual(r.bandwidth, 230931);
    assert.strictEqual(r.audioBandwidth, 65716, '音频取最低档 66kbps');
    // URL 选快域：main 是 mcdn:8082（实测5-6s慢节点）→ 必须切到 backup 的 bilivideo.com:443（0.3s）
    assert.ok(r.videoUrl.indexOf('cn-gdjm-cm-01-01.bilivideo.com') > 0, r.videoUrl.slice(0, 80));
    assert.ok(r.audioUrl.indexOf('cn-gdjm-cm-01-01.bilivideo.com') > 0, r.audioUrl.slice(0, 80));
    assert.ok(r.videoUrl.indexOf('mountaintoys') < 0, '非白名单域必须淘汰');
    assert.ok(r.videoUrl.indexOf(':8082') < 0, '烂端口域不得当选');
    assert.strictEqual(r.durationMs, 280128, 'timelength 直接给权威时长');
    const r32 = parseDashResponse({ ok: true, code: 0, data: fx.data }, 32);
    assert.strictEqual(r32.codecs.indexOf('avc1'), 0);
    assert.strictEqual(r32.bandwidth, 355354);
    // 无 dash 结构 → 回退信号（durl 在 → hasDurl）
    const no = parseDashResponse({ ok: true, code: 0, data: { durl: [{ url: 'https://x/v.mp4' }] } }, 16);
    assert.strictEqual(no.ok, false);
    assert.strictEqual(no.hasDurl, true);
    assert.strictEqual(parseDashResponse({ ok: true, code: 0, data: {} }, 16).hasDurl, false);
    // 无音频轨（纯无声稿件）
    const mute = parseDashResponse({ ok: true, code: 0, data: { dash: { video: fx.data.dash.video, audio: [] } } }, 16);
    assert.strictEqual(mute.ok, true);
    assert.strictEqual(mute.audioUrl, '');
    // 传输/请求失败
    assert.strictEqual(parseDashResponse({ ok: false, stage: 'transport', message: 'x' }).stage, 'transport');
    assert.strictEqual(parseDashResponse(null, 16).ok, false);
  });
  test('playurl: DASH 选流取预算内最高分辨率并优先 AVC', () => {
    const mk = (video) => ({ ok: true, code: 0, data: { timelength: 1000, dash: { video: video, audio: [{ id: 30216, bandwidth: 65000, baseUrl: 'https://a.bilivideo.com/a.m4s' }] } } });
    const v360 = { id: 16, width: 640, height: 360, bandwidth: 230000, codecs: 'avc1.64001E', baseUrl: 'https://a.bilivideo.com/v16.m4s' };
    const hevc360 = { id: 16, width: 640, height: 360, bandwidth: 90000, codecs: 'hvc1.1.6.L120.90', baseUrl: 'https://a.bilivideo.com/h16.m4s' };
    const v480 = { id: 32, width: 852, height: 480, bandwidth: 400000, codecs: 'avc1.64001F', baseUrl: 'https://a.bilivideo.com/v32.m4s' };
    const hevc480 = { id: 32, width: 852, height: 480, bandwidth: 200000, codecs: 'hvc1.1.6.L120.90', baseUrl: 'https://a.bilivideo.com/h32.m4s' };
    // 同池有 480p 时**不能**退回 360p（软解时代的「取最小」策略已被硬解推翻）
    const p = parseDashResponse(mk([v480, hevc480, hevc360, v360]), 80, false);
    assert.strictEqual(p.ok, true, p.message);
    assert.strictEqual(p.width, 852, '应选服务端给的最高分辨率');
    assert.strictEqual(p.height, 480);
    assert.strictEqual(p.codecs.indexOf('avc1'), 0, '同分辨率优先 avc1');
    assert.ok(p.avail.indexOf('16:640x360') >= 0, '诊断应包含 360p 档位');
    assert.ok(p.avail.indexOf('32:852x480') >= 0, '诊断应包含 480p 档位');
    // 只有 360p 时仍能播（阶梯退到底也不至于失败）
    const only360 = parseDashResponse(mk([hevc360, v360]), 80, false);
    assert.strictEqual(only360.ok, true);
    assert.strictEqual(only360.width, 640);
    // requireAvc=1 且该池只有 HEVC → codec 错误，交调用方试下一档
    const onlyHevc = parseDashResponse(mk([hevc360]), 80, true);
    assert.strictEqual(onlyHevc.ok, false);
    assert.strictEqual(onlyHevc.stage, 'codec');
  });
  test('playurl: parseHtml5Response 正常/无 durl/请求失败', () => {
    const good = parseHtml5Response({
      ok: true,
      code: 0,
      data: { quality: 32, durl: [{ url: 'https://c/v.mp4', length: 123 }], accept_quality: [32, 16] }
    });
    assert.strictEqual(good.ok, true);
    assert.strictEqual(good.sizeBytes, 123);
    assert.strictEqual(good.quality, 32);
    assert.strictEqual(parseHtml5Response({ ok: true, code: 0, data: { durl: [] } }).ok, false);
    assert.strictEqual(parseHtml5Response({ ok: false, stage: 'api', code: -412, message: 'x' }).stage, 'api');
    assert.strictEqual(parseHtml5Response(null).ok, false);
  });
  test('playurl: parseHtml5Response —— 主链落在慢域时换 backup_url', () => {
    /* durl 的 url 与 backup_url 是同内容镜像。真机上见过主链落在 mcdn 慢域、
     * 镜像反而在快域的情况（打分依据见 playurl.js 的 scoreStreamUrl 注释）：
     * 旧实现只认 url，等于把更好的一条整份丢掉。这里锁三件事 —— 换到快域、
     * 非 https 淘汰、全废时明确报错（不能把空串传下去让 native 起播失败）。 */
    const slow = 'https://xy1x2y3.mcdn.bilivideo.cn:8082/v.mp4?a=1';
    const fast = 'https://upos-sz-mirror.bilivideo.com/v.mp4?a=1';
    const r = parseHtml5Response({
      ok: true,
      code: 0,
      data: { quality: 16, durl: [{ url: slow, backup_url: [fast], length: 9 }] }
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.url, fast, '慢域主链 + 快域镜像 → 必须选快域');
    // 主链是 http（native 只吃 https 直链）→ 淘汰，换 https 镜像
    const r2 = parseHtml5Response({
      ok: true,
      code: 0,
      data: { quality: 16, durl: [{ url: 'http://x.bilivideo.com/v.mp4', backup_url: [fast] }] }
    });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.url, fast, '非 https 主链要淘汰，换 https 镜像');
    // 主链与镜像全不合格 → 报错而不是给空串
    const bad = parseHtml5Response({
      ok: true,
      code: 0,
      data: { quality: 16, durl: [{ url: 'http://x/v.mp4', backup_url: ['ftp://y'] }] }
    });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.stage, 'api');
    assert.ok(/无可播地址/.test(bad.message), '失败原因要说清是 url/backup_url 都不合格');
    // 没有 backup_url 时行为与旧实现完全一致
    const only = parseHtml5Response({ ok: true, code: 0, data: { quality: 32, durl: [{ url: fast }] } });
    assert.strictEqual(only.url, fast);
  });
  test('playurl: dimsForQn', () => {
    assert.deepStrictEqual(dimsForQn(32), { width: 640, height: 360 });
    assert.deepStrictEqual(dimsForQn(16), { width: 640, height: 360 });
    assert.deepStrictEqual(dimsForQn(64), { width: 1280, height: 720 });
  });

  // ---------------- player adapter ----------------
  test('player: buildOpenArgs 顺序与钳制（16 个位置参数，含 DASH 第二输入 / fpsCap / isLive）', () => {
    const args = buildOpenArgs({
      input: 'https://x/v.mp4',
      input2: 'https://x/a.m4s',
      startMs: -5,
      durationMs: 1234.6,
      fps: 0,
      audio: false,
      transpose: 1,
      rect: { x: 0.4, y: 174, width: 254, height: 452 },
      audioDevice: '',
      userAgent: 'UA',
      referer: 'https://r/',
      fpsCap: 30,
      isLive: false
    });
    assert.deepStrictEqual(args, [
      // fps=0 → 回落 24（与 native 侧 `fps<1||fps>60 → 24` 一致）
      'https://x/v.mp4', 0, 1235, 24, 0, 1, 0, 174, 254, 452, '', 'UA', 'https://r/', 'https://x/a.m4s', 30, 0
    ]);
    // input2 缺省 → 第 14 位空串（native 据此走单文件 0:a:0）；fpsCap 缺省 → 0（不限帧率）
    const solo = buildOpenArgs({ input: 'https://x/v.mp4', startMs: 0, durationMs: 0, fps: 30, rect: { x: 0, y: 0, width: 1, height: 1 } });
    assert.strictEqual(solo.length, 16);
    assert.strictEqual(solo[13], '');
    assert.strictEqual(solo[14], 0);
    // isLive 缺省 → -1（native 回落严格启发式，不擅自判直播）
    assert.strictEqual(solo[15], -1);
    // 只有明确 true/false 才翻译成 1/0；其它一律 -1（防「点播被猜成直播」P0-3）
    assert.strictEqual(buildOpenArgs({ input: 'a', isLive: true })[15], 1);
    assert.strictEqual(buildOpenArgs({ input: 'a', isLive: false })[15], 0);
    assert.strictEqual(buildOpenArgs({ input: 'a', isLive: undefined })[15], -1);
    assert.strictEqual(buildOpenArgs({ input: 'a', isLive: null })[15], -1);
    assert.strictEqual(buildOpenArgs({ input: 'a', isLive: 1 })[15], -1);
    assert.strictEqual(buildOpenArgs({ input: 'a', isLive: 'true' })[15], -1);
    // fpsCap 非法（负数/NaN）一律归 0，绝不给 native 传负的 max-rate
    assert.strictEqual(buildOpenArgs({ input: 'a', fpsCap: -3 })[14], 0);
    assert.strictEqual(buildOpenArgs({ input: 'a', fpsCap: 'x' })[14], 0);
    assert.strictEqual(buildOpenArgs({ input: 'a', fpsCap: 29.6 })[14], 30);
  });
  test('player: isSafeInput 拒绝空白/../超长/非 http(s)', () => {
    assert.strictEqual(isSafeInput('https://x/v.mp4'), true);
    assert.strictEqual(isSafeInput('/abs/path.mp4'), true);
    assert.strictEqual(isSafeInput('https://x/a b'), false);
    assert.strictEqual(isSafeInput('/a/../etc'), false);
    assert.strictEqual(isSafeInput('https://x/' + 'a'.repeat(1100)), false);
    assert.strictEqual(isSafeInput('ftp://x/v'), false);
    assert.strictEqual(isSafeInput(123), false);
  });
  test('player: UA/Referer 校验与 native 规则一致', () => {
    assert.strictEqual(isSafeUserAgent(DEFAULT_UA), true);
    assert.strictEqual(isSafeUserAgent(''), true);
    assert.strictEqual(isSafeUserAgent(null), true);
    assert.strictEqual(isSafeUserAgent('a'.repeat(256)), false);
    assert.strictEqual(isSafeUserAgent('bad\u0007ua'), false);
    assert.strictEqual(isSafeUserAgent('非ascii夏'), false);
    assert.strictEqual(isSafeReferer('https://www.bilibili.com/'), true);
    assert.strictEqual(isSafeReferer('https://a b/'), false);
    assert.strictEqual(isSafeReferer('x'.repeat(513)), false);
    assert.strictEqual(isSafeReferer(''), true);
  });
  test('player: 模块缺失 → PLAYER_NATIVE_MISSING（预期 fallback）', async () => {
    resetPlayerModuleCache();
    assert.strictEqual(await hasModule(), false);
    const r = await openSession({
      input: 'https://x/v.mp4',
      rect: { x: 0, y: 0, width: 2, height: 2 },
      userAgent: DEFAULT_UA
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'PLAYER_NATIVE_MISSING');
  });
  test('player: describeError 收录 PLAYER_BAD_HEADERS', () => {
    assert.ok(describeError('PLAYER_BAD_HEADERS').indexOf('请求头') >= 0);
  });
  test('player: v1/v2 开关归一化（非法值一律当未指定）', async () => {
    const P = await import('../src/services/player.js');
    assert.strictEqual(P.normalizeImpl('v1'), 'v1');
    assert.strictEqual(P.normalizeImpl(' V2 '), 'v2');
    assert.strictEqual(P.normalizeImpl('v3'), '');
    assert.strictEqual(P.normalizeImpl(''), '');
    assert.strictEqual(P.normalizeImpl(null), '');
    assert.strictEqual(P.normalizeImpl(1), '');
    // 缺省实现是 v2（新模块）；storage 键名是与运维约定的硬契约
    assert.strictEqual(P.PLAYER_IMPL_DEFAULT, 'v2');
    assert.strictEqual(P.PLAYER_IMPL_KEY, 'bili_player_impl');
  });
  test('player: setPlayerImpl 切换后丢弃已加载模块（下次调用重新加载）', async () => {
    const P = await import('../src/services/player.js');
    P.resetPlayerModuleCache();
    P.setPlayerImpl('v2');
    assert.strictEqual(P.getPlayerImpl(), 'v2');
    await P.getPlayerModule(); // 两个模块都不存在 → mod=null，但 implName 保持 ''
    P.setPlayerImpl('v1');
    assert.strictEqual(P.getPlayerImpl(), 'v1');
    // 切回缺省
    P.setPlayerImpl('');
    assert.strictEqual(P.getPlayerImpl(), 'v2');
    P.resetPlayerModuleCache();
  });
  test('player: recover() 在无 native 模块时返回 PLAYER_NATIVE_MISSING（不抛）', async () => {
    const P = await import('../src/services/player.js');
    P.resetPlayerModuleCache();
    const r = await P.recover();
    assert.strictEqual(r.ok, false);
    assert.ok(r.code === 'PLAYER_NATIVE_MISSING' || r.code === 'PLAYER_UNSUPPORTED');
  });
  test('player: v2 专有可选接口缺失 → PLAYER_UNSUPPORTED（页面可降级）', async () => {
    const P = await import('../src/services/player.js');
    P.resetPlayerModuleCache();
    for (const fn of ['pauseRender', 'resumeRender', 'redraw']) {
      const r = await P[fn]();
      assert.strictEqual(r.ok, false);
      assert.ok(r.code === 'PLAYER_NATIVE_MISSING' || r.code === 'PLAYER_UNSUPPORTED', fn + ' → ' + r.code);
    }
    assert.ok(P.describeError('PLAYER_UNSUPPORTED').length > 0);
  });

  // ---------------- screen ----------------
  test('screen: 360p 视频区矩形（X6 Pro 逻辑 960x266 / 物理 266x960）', () => {
    const r = probeVideoRects(640, 360);
    assert.deepStrictEqual(r.logical, { x: 234, y: 0, width: 427, height: 240 });
    assert.deepStrictEqual(r.physical, { x: 0, y: 300, width: 240, height: 426 });
    assert.strictEqual(isRectInsidePanel(r.physical), true);
  });
  test('screen: 物理矩形四边必须偶数（NV12 chroma 相位，左侧绿线根因）', () => {
    /* 真机：横屏 16:9 视频左侧一条纯绿细线。物理矩形原本是
     * {x:12, y:271, w:257, h:457} —— native 的 normalize 只对齐了宽高，
     * 起点 y=271 仍是奇数，UV 相位错位，最边缘一列取到 YUV 全 0（绿）。
     * 现在 x/y 向上取偶、宽高向下取偶，四个数必须全偶。 */
    const cases = [
      [1920, 1080], [1080, 1920], [640, 360], [1920, 800], [3840, 1600]
    ];
    for (const [w, h] of cases) {
      for (const r of [playVideoRects(w, h), playVideoRects(w, h, LIVE_VIDEO_AREA), probeVideoRects(w, h)]) {
        const ph = r.physical;
        assert.strictEqual(ph.x % 2, 0, 'x 必须偶数: ' + JSON.stringify(ph));
        assert.strictEqual(ph.y % 2, 0, 'y 必须偶数: ' + JSON.stringify(ph));
        assert.strictEqual(ph.width % 2, 0, 'width 必须偶数: ' + JSON.stringify(ph));
        assert.strictEqual(ph.height % 2, 0, 'height 必须偶数: ' + JSON.stringify(ph));
      }
    }
    /* 对齐最多挪 1px，不允许把画面缩小一截 */
    const r = playVideoRects(1920, 1080);
    assert.ok(Math.abs(r.physical.width - r.logical.height) <= 1);
    assert.ok(Math.abs(r.physical.height - r.logical.width) <= 1);
  });

  test('screen: fitLogicalRect 信箱适配', () => {
    const r = fitLogicalRect(1920, 1080);
    assert.strictEqual(r.width, 473); // 960x266 box：16:9 按高适配 → 473x266
    assert.strictEqual(r.height, 266);
    const v = fitLogicalRect(360, 640); // 竖屏稿件
    assert.ok(v.width < v.height);
  });
  test('screen: direction=270 四角与越界钳制', () => {
    // X6 Pro 物理面板 266x960 ⇒ 270 转角：phys.x = 266-1-cy，phys.y = cx
    assert.deepStrictEqual(logicalToPhysicalPoint({ x: 0, y: 0 }, 270), { x: 265, y: 0 });
    assert.deepStrictEqual(logicalToPhysicalPoint({ x: 959, y: 0 }, 270), { x: 265, y: 959 });
    assert.deepStrictEqual(logicalToPhysicalPoint({ x: -5, y: 9999 }, 270), { x: 0, y: 0 });
  });
  test('screen: 越界/非法矩形被拒', () => {
    assert.strictEqual(isRectInsidePanel({ x: 260, y: 0, width: 10, height: 10 }), false); // 260+10 > 266
    assert.strictEqual(isRectInsidePanel({ x: -1, y: 0, width: 10, height: 10 }), false);
    assert.strictEqual(isRectInsidePanel({ x: 0, y: 0, width: 0, height: 10 }), false);
    assert.strictEqual(isRectInsidePanel(null), false);
  });

  // ---- 屏幕保活（缺陷 C 修复）----
  test('screen: 保活周期必须 < 30s（hal-screen keep 只续 30s）', () => {
    assert.strictEqual(KEEP_INTERVAL_MS, 20000);
    assert.ok(KEEP_INTERVAL_MS < 30000, '周期必须小于 hal-screen keep 的 30s 续期窗口');
    // 必须挡住 570s 那一级调暗（113→5）：570s / 20s = 28 次续期，每次都把窗口推后
    assert.ok(570000 / KEEP_INTERVAL_MS >= 20);
  });
  test('screen: createScreenKeeper 定时续期 / stop 后不再调用', async () => {
    let calls = 0;
    const timers = [];
    const keeper = createScreenKeeper({
      call: () => {
        calls++;
      },
      intervalMs: 1000,
      setTimer: (fn, ms) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimer: (t) => {
        timers[t - 1] = null;
      }
    });
    assert.strictEqual(keeper.isActive(), false);
    assert.strictEqual(keeper.start(), true);
    assert.strictEqual(calls, 1, 'immediate 默认 true → 启动即续一次');
    assert.strictEqual(keeper.start(), false, '重复 start 幂等');
    // 手工推进定时器链
    timers[0]();
    assert.strictEqual(calls, 2);
    timers[1]();
    assert.strictEqual(calls, 3);
    assert.strictEqual(keeper.ticks(), 2);
    assert.strictEqual(keeper.intervalMs(), 1000);
    assert.strictEqual(keeper.stop(), true);
    assert.strictEqual(keeper.isActive(), false);
    assert.strictEqual(keeper.stop(), false, '重复 stop 幂等');
    // stop 后残留回调即使被触发也不得再调用
    timers[2] && timers[2]();
    assert.strictEqual(calls, 3);
  });
  test('screen: keeper immediate=false 不立刻续期', () => {
    let calls = 0;
    const keeper = createScreenKeeper({
      call: () => {
        calls++;
      },
      immediate: false,
      setTimer: () => 1,
      clearTimer: () => {}
    });
    keeper.start();
    assert.strictEqual(calls, 0);
    keeper.stop();
  });
  test('screen: 无 brightness 模块时 keepScreenOnce 静默返回 false（不抛）', () => {
    // Node 环境没有 $falcon / brightness 模块：必须降级而不是崩
    assert.strictEqual(keepScreenOnce(), false);
    assert.strictEqual(keepScreenBackend(), '');
    assert.strictEqual(getScreenState(), null);
    assert.strictEqual(isKeepingScreen(), false);
  });
  test('screen: getScreenState 编号语义（真机实测 0=ON 3=DIM 1=OFF）', () => {
    assert.strictEqual(screenStateName(0), 'ON');
    assert.strictEqual(screenStateName(3), 'DIM');
    assert.strictEqual(screenStateName(1), 'OFF');
    assert.strictEqual(screenStateName(null), '未知');
    assert.strictEqual(screenStateName(7), '未知(7)');
  });
  test('screen: 硬兜底以 state 为主判据（getBrightness 被调暗时仍是 80）', () => {
    // 真机实证：hal-screen down 后 bl_br=5 / bl_power=0，但 getBrightness() 仍返回 80，
    // 所以只靠亮度会漏判 —— 必须靠 state 触发兜底。
    assert.strictEqual(needsBrightRestore(80, 3), true);
    assert.strictEqual(needsBrightRestore(80, 0), false);
    // 熄屏(1)：播放中也要救。真机实证 keepScreenOn() 能把 bp=4 拉回 bp=0；
    // 用户主动按电源键时页面走 onHide → 停保活，这里不会跟他抢。
    assert.strictEqual(needsBrightRestore(80, 1), true);
    // state 读不到时退回亮度判据
    assert.strictEqual(needsBrightRestore(KEEP_BRIGHT_MIN, null), true);
    assert.strictEqual(needsBrightRestore(KEEP_BRIGHT_MIN + 1, null), false);
    assert.strictEqual(needsBrightRestore(null, null), false);
    // 恢复档位必须高于阈值，否则兜底会陷入"救回来又被判为调暗"的循环
    assert.ok(KEEP_BRIGHT_RESTORE > KEEP_BRIGHT_MIN);
  });
  test('screen: 深熄态 keep 需连发两次（retry 判据）', () => {
    /* 真机实测（2026-11-01，hal-screen keep）：从 bp=4 背光断电状态，
     * 第 1 次 keep 只把 /tmp/.screen_state 置 1、bp 仍 4；第 2 次才 bp=0。
     * 所以 keepScreenOnce() 在 keep 后复检 state，仍是 OFF(1) 就再补一次。 */
    assert.strictEqual(keepRetryNeeded(1), true, 'OFF(1) 必须补第二次 keep');
    assert.strictEqual(keepRetryNeeded(0), false, '亮屏不要重复发，省 JSAPI 调用');
    assert.strictEqual(keepRetryNeeded(3), false, 'DIM(3) 由 setBrightness 兜底，无需再 keep');
    assert.strictEqual(keepRetryNeeded(null), false, '读不到状态时交给硬兜底');
    assert.strictEqual(keepRetryNeeded(undefined), false);
    assert.strictEqual(keepRetryNeeded('1'), true, '字符串形态同样识别（JSAPI 可能回字符串）');
  });
  test('screen: 息屏超时档位落在 600~1200s（<1200 才不被 daemon 重置脚本清掉）', () => {
    // /usr/bin/check_stop_input_deamon_times.sh：/tmp/stop_input_event_daemon 超过 1200s 会
    // killall -USR2 input-event-daemon 把配置重置掉，所以设得比 1200 小才有意义。
    assert.ok(KEEP_CLOSE_SCREEN_SEC >= 600, '不能短于 10 分钟，否则退化成频繁调用');
    assert.ok(KEEP_CLOSE_SCREEN_SEC < 1200, '必须小于 daemon 重置阈值 1200s');
  });
  test('screen: 两次进出保活无定时器泄漏（start 幂等 / 计数按会话归零）', () => {
    // 真机踩过的坑：onHide 停保活后如果 keeper 没真停，日志里会出现两条 #N 序列交织。
    // 这里对单例直接断言：重复 start 不得叠第二套定时器，再次 start 计数必须归 0。
    assert.strictEqual(keepScreenOn(), true);
    assert.strictEqual(isKeepingScreen(), true);
    // 启动那一刻的 immediate 续期不计入 keeper.ticks()（ticks 只统计定时器触发的轮次），
    // 所以刚启动时是 0；20s 后才会变成 1。
    assert.strictEqual(keepScreenTicks(), 0);
    // 幂等：重复调用返回"当前仍在保活"，但绝不能叠第二套定时器（计数不变）
    assert.strictEqual(keepScreenOn(), true, '重复调用返回仍在保活');
    assert.strictEqual(isKeepingScreen(), true, '幂等调用不能把已启动的停掉');
    assert.strictEqual(keepScreenTicks(), 0, '幂等调用不得再续期');
    assert.strictEqual(keepScreenOff(), true);
    assert.strictEqual(isKeepingScreen(), false);
    assert.strictEqual(keepScreenOff(), false, '重复 stop 幂等');
    // 第二轮：必须是一套全新的定时器链，计数从 0 起
    assert.strictEqual(keepScreenOn(), true);
    assert.strictEqual(keepScreenTicks(), 0, '新会话计数归零');
    assert.strictEqual(keepScreenOff(), true);
    assert.strictEqual(isKeepingScreen(), false);
  });

  // ---- 进度条轨道几何（P1-14）----
  test('screen: 进度条轨道 = 中列 469 − 2×8 padding', () => {
    assert.strictEqual(SEEK_TRACK_WIDTH, 453);
    assert.strictEqual(SEEK_FILL_MAX, 443);
  });
  test('screen: seekRatioFromX 钳制与非法输入', () => {
    assert.strictEqual(seekRatioFromX(8), 0); // 左 padding 边界
    assert.strictEqual(seekRatioFromX(461), 1); // 8 + 453
    assert.strictEqual(seekRatioFromX(0), 0); // 越界左 → 钳到 0
    assert.strictEqual(seekRatioFromX(600), 1); // 越界右 → 钳到 1
    assert.strictEqual(seekRatioFromX(234.5), 0.5); // (234.5-8)/453
    assert.strictEqual(seekRatioFromX(NaN), null);
    assert.strictEqual(seekRatioFromX('abc'), null);
    assert.strictEqual(seekRatioFromX(undefined), null);
    // 自定义轨道宽（布局改了也能对上）
    assert.strictEqual(seekRatioFromX(108, 200), 0.5);
  });
  test('screen: seekFillWidth 钳制与四舍五入', () => {
    assert.strictEqual(seekFillWidth(0), 0);
    assert.strictEqual(seekFillWidth(1), 443);
    assert.strictEqual(seekFillWidth(0.5), 222); // round(443*0.5)=222（.5 进位）
    assert.strictEqual(seekFillWidth(-1), 0);
    assert.strictEqual(seekFillWidth(2), 443);
    assert.strictEqual(seekFillWidth(NaN), 0);
    assert.strictEqual(seekFillWidth(0.5, 100), 50);
  });

  // ---------------- storage schema ----------------
  test('storage: normalizeSession 版本/类型容错', () => {
    assert.strictEqual(normalizeSession(null).buvid3, '');
    assert.strictEqual(normalizeSession({ version: 99, buvid3: 'x' }).buvid3, '');
    const s = normalizeSession({ version: 1, buvid3: 'B3', buvid4: 'B4', updatedAt: 5 });
    assert.strictEqual(s.buvid3, 'B3');
    assert.strictEqual(s.buvid4, 'B4');
    assert.strictEqual(normalizeSession({ version: 1, buvid3: 123 }).buvid3, '');
  });
  test('storage: normalizeSettings 非法 bvid 回落默认', () => {
    assert.strictEqual(normalizeSettings(null).bvid, DEFAULT_TARGET.bvid);
    assert.strictEqual(normalizeSettings({ version: 1, bvid: 'bad id' }).bvid, DEFAULT_TARGET.bvid);
    assert.strictEqual(normalizeSettings({ version: 1, bvid: 'BV1ZCeb6NEyM' }).bvid, 'BV1ZCeb6NEyM');
  });
  test('storage: normalizeStoredValue 各形态', () => {
    assert.strictEqual(normalizeStoredValue({ data: 'x' }), 'x');
    assert.strictEqual(normalizeStoredValue({ value: 'y' }), 'y');
    assert.strictEqual(normalizeStoredValue({ data: 3 }), '');
    assert.strictEqual(normalizeStoredValue('z'), 'z');
    assert.strictEqual(normalizeStoredValue(null), '');
  });

  // ---------------- probe 编排 ----------------
  function fakeWorld(overrides) {
    const events = [];
    const calls = { open: 0, stop: 0, release: 0, status: 0 };
    const world = {
      events: events,
      calls: calls,
      openedWith: null,
      player: {
        hasModule: async () => true,
        openSession: async (opts) => {
          calls.open++;
          world.openedWith = opts;
          return { ok: true, state: 'playing', outWidth: 254, outHeight: 452, fps: 30 };
        },
        status: async () => {
          calls.status++;
          return { ok: true, state: 'playing', frames: 30 * calls.status, positionMs: 1000 * calls.status };
        },
        stop: async () => {
          calls.stop++;
          return { ok: true };
        },
        release: async () => {
          calls.release++;
          return { ok: true };
        }
      },
      client: {
        fetchWbiKeys: async () => ({ ok: true, code: -101, imgKey: '7'.repeat(32), subKey: '8'.repeat(32), ms: 10 }),
        fetchFinger: async () => ({ ok: true, code: 0, buvid3: '3-abc', buvid4: '4-abc', ms: 5 }),
        fetchView: async () => ({ ok: true, code: 0, cid: 42027451985, aid: 1, title: '测试标题', duration: 300, ms: 8 }),
        fetchPlayurl: async () => ({
          ok: true,
          code: 0,
          data: {
            quality: 32,
            durl: [{ url: 'https://upos-x.bilivideo.com/a/v.mp4?deadline=1&upsig=zz', length: 2 * 1048576 }],
            accept_quality: [32, 16]
          },
          ms: 12
        })
      },
      hasNet: () => true,
      target: { bvid: 'BV1ZCeb6NEyM' },
      mediaUa: DEFAULT_UA,
      mediaReferer: REFERER,
      nowSec: () => 1700000000,
      sleep: async () => {},
      onSession: (s) => {
        world.session = s;
      },
      cancelled: () => false,
      onStep: (u) => events.push(u)
    };
    if (overrides) Object.assign(world, overrides);
    return world;
  }

  test('probe: 全链路通过（fake transport/player），UA/Referer 送达播放器', async () => {
    const w = fakeWorld();
    const r = await runProbe(w);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.qn, 32);
    assert.ok(r.frames > 0);
    assert.strictEqual(w.calls.open, 1);
    assert.strictEqual(w.openedWith.userAgent, DEFAULT_UA);
    assert.strictEqual(w.openedWith.referer, REFERER);
    /* 只守"16:9 不变形 + 宽度不越出面板列"：控制条高度一改（26→30）像素就变，
     * 写死数字只会每次都要来改一遍。注意物理矩形是旋转过的（宽高互换），
     * 所以"窄的那条"才是面板列方向。 */
    const rc = w.openedWith.rect;
    assert.ok(Math.abs(rc.width / rc.height - 9 / 16) < 0.02, '16:9 不许变形: ' + JSON.stringify(rc));
    /* 自检页仍走"fit 到洞"的老路（它的洞是 16:9 整块，正好铺满），
     * 所以这里守的是"不越出面板列宽 280"——主页播放页已经改成不 fit 的外框。 */
    assert.ok(rc.width <= 280, '矩形不许越出面板列宽: ' + JSON.stringify(rc));
    const fails = w.events.filter((e) => e.state === 'fail');
    assert.strictEqual(fails.length, 0, JSON.stringify(fails));
    const okIds = w.events.filter((e) => e.state === 'ok').map((e) => e.id);
    ['net', 'wbi', 'view', 'playurl', 'native', 'play', 'watch'].forEach((id) => {
      assert.ok(okIds.indexOf(id) >= 0, 'missing ok: ' + id);
    });
    assert.strictEqual(w.session.buvid3, '3-abc');
    // 日志卫生：步骤详情严禁出现签名 URL 片段
    w.events.forEach((e) => {
      assert.ok(!/upsig|deadline=/.test(e.detail || ''), 'detail leaks url: ' + e.detail);
    });
  });

  test('probe: playurl 失败 → 后续 skip、failedId 正确、不碰播放器', async () => {
    const w = fakeWorld({
      client: {
        fetchWbiKeys: async () => ({ ok: true, code: -101, imgKey: '7'.repeat(32), subKey: '8'.repeat(32), ms: 1 }),
        fetchFinger: async () => ({ ok: false, stage: 'http', message: 'x' }),
        fetchView: async () => ({ ok: true, code: 0, cid: 42, aid: 1, title: 't', duration: 10, ms: 1 }),
        fetchPlayurl: async () => ({ ok: false, stage: 'api', code: -412, message: '风控(-412)：请求被拦截' })
      }
    });
    const r = await runProbe(w);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.failedId, 'playurl');
    const byId = {};
    w.events.forEach((e) => {
      byId[e.id] = e;
    });
    assert.strictEqual(byId.finger.state, 'skip');
    assert.strictEqual(byId.native.state, 'skip');
    assert.strictEqual(byId.watch.state, 'skip');
    assert.strictEqual(w.calls.open, 0);
  });

  test('probe: 取消后不再回调 onStep，且已拉起的播放被停掉', async () => {
    let cancelled = false;
    const w = fakeWorld();
    w.sleep = async () => {
      cancelled = true; // watch 第一次回读时取消
    };
    w.cancelled = () => cancelled;
    let count = 0;
    const inner = w.onStep;
    w.onStep = (u) => {
      count++;
      inner(u);
    };
    const r = await runProbe(w);
    assert.strictEqual(r.cancelled, true);
    const frozen = count;
    await new Promise((res) => setImmediate(res));
    assert.strictEqual(count, frozen);
    assert.ok(w.calls.stop >= 1);
    assert.ok(w.calls.release >= 1);
  });

  // ---------------- autotest 种子守卫（防止普通用户被自动播放打扰） ----------------
  test('autotest: 只有 enabled+autotest 双开关都显式 true 才自动播', () => {
    // 正例：唯一合法的开启形态
    assert.strictEqual(isAutotestSeedEnabled({ enabled: true, autotest: true }), true);
    assert.strictEqual(
      isAutotestSeedEnabled({ version: 1, enabled: true, autotest: true, playProbe: 150, pollEvery: 2, soakBv: 'BV1SDJC6dE4t' }),
      true
    );
  });

  test('autotest: 残留种子（只有 playProbe / 只有 enabled / 缺字段）一律不自动播', () => {
    // 这些正是真机 preferences.json 里会残留的形态 —— 一个都不许触发自动播放
    assert.strictEqual(isAutotestSeedEnabled(null), false);
    assert.strictEqual(isAutotestSeedEnabled(undefined), false);
    assert.strictEqual(isAutotestSeedEnabled({}), false);
    assert.strictEqual(isAutotestSeedEnabled({ playProbe: 150 }), false, '只有 playProbe 数值 → 残留');
    assert.strictEqual(isAutotestSeedEnabled({ enabled: true }), false, '缺 autotest → 残留');
    assert.strictEqual(isAutotestSeedEnabled({ autotest: true }), false, '缺 enabled → 残留');
    assert.strictEqual(isAutotestSeedEnabled({ enabled: true, playProbe: 150, soakBv: 'BV1SDJC6dE4t' }), false);
    // 旧的布尔/字符串写法是历史遗留，不再是开启信号（等于给残留开后门）
    assert.strictEqual(isAutotestSeedEnabled(true), false, '布尔 true 不认');
    assert.strictEqual(isAutotestSeedEnabled('true'), false, '字符串 true 不认');
    assert.strictEqual(isAutotestSeedEnabled([], ), false);
    // 类型必须严格是布尔 true，不接受 'true' / 1 —— 不猜类型
    assert.strictEqual(isAutotestSeedEnabled({ enabled: 'true', autotest: 'true' }), false);
    assert.strictEqual(isAutotestSeedEnabled({ enabled: 1, autotest: 1 }), false);
  });

  test('autotest: readAutotestSeed 对脏值退化（不因一个脏字段触发意外行为）', () => {
    const empty = readAutotestSeed(null);
    assert.strictEqual(empty.soak, 0);
    assert.strictEqual(empty.soakBv, '', '无种子 → 不指定稿件');
    assert.strictEqual(empty.playProbe, 0, 'playProbe=0 → 不跑起播探针');
    assert.strictEqual(empty.pollEvery, 5, '默认 5s');
    assert.strictEqual(empty.liveOnly, false);
    assert.strictEqual(empty.noKeep, false);
    assert.strictEqual(empty.probeRect, false);

    // soakBv 形态不对 → 当作没指定（脏值绝不能被拼进请求 URL）
    const badBv = readAutotestSeed({ enabled: true, autotest: true, soakBv: 'javascript:alert(1)' });
    assert.strictEqual(badBv.soakBv, '');
    assert.strictEqual(readAutotestSeed({ enabled: true, autotest: true, soakBv: 'BV123' }).soakBv, '');

    // 正常种子逐字段还原
    const s = readAutotestSeed({
      version: 1, enabled: true, autotest: true, playProbe: 150, pollEvery: 2,
      soak: 60, soakBv: 'BV1SDJC6dE4t', liveOnly: false, liveRoom: 0,
      wbiStress: 0, liveHold: 15000, noKeep: true, probeSeek: 3, probePause: 2, probeRect: true
    });
    assert.strictEqual(s.playProbe, 150);
    assert.strictEqual(s.pollEvery, 2);
    assert.strictEqual(s.soak, 60);
    assert.strictEqual(s.soakBv, 'BV1SDJC6dE4t');
    assert.strictEqual(s.liveHold, 15000);
    assert.strictEqual(s.noKeep, true);
    assert.strictEqual(s.probeSeek, 3);
    assert.strictEqual(s.probePause, 2);
    assert.strictEqual(s.probeRect, true);
    // pollEvery 下界 1（诊断时要能设 1s）
    assert.strictEqual(readAutotestSeed({ enabled: true, autotest: true, pollEvery: 0 }).pollEvery, 5);
    assert.strictEqual(readAutotestSeed({ enabled: true, autotest: true, pollEvery: 1 }).pollEvery, 1);
    assert.strictEqual(readAutotestSeed({ enabled: true, autotest: true, pollEvery: -3 }).pollEvery, 5);
  });

  test('probe: watch 无帧 → failedId=watch 且停掉播放', async () => {    const w = fakeWorld();
    w.player.status = async () => ({ ok: true, state: 'playing', frames: 0, positionMs: 0 });
    const r = await runProbe(w);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.failedId, 'watch');
    assert.ok(w.calls.stop >= 1);
    assert.ok(w.calls.release >= 1);
  });

  test('probe: net 通道缺失立即失败', async () => {
    const w = fakeWorld({ hasNet: () => false });
    const r = await runProbe(w);
    assert.strictEqual(r.failedId, 'net');
    assert.strictEqual(w.calls.open, 0);
  });

  test('probe: STEPS label 唯一（面板渲染依赖）', () => {
    assert.ok(STEPS.length >= 8);
    const labels = STEPS.map((s) => s.label);
    assert.strictEqual(new Set(labels).size, labels.length);
    STEPS.forEach((s) => assert.ok(s.id && s.label));
  });

  // ---------------- feed（fixtures = 开发机真响应裁剪）----------------
  test('feed: normalizeCover 协议归一 + hdslb → archive.biliimg.com（X6 Pro 设备 DNS 实测）', () => {
    // 设备上 i*.hdslb.com 无法解析，archive.biliimg.com 提供同 path 的图片
    assert.strictEqual(normalizeCover('//i0.hdslb.com/a.jpg'), 'http://archive.biliimg.com/a.jpg');
    assert.strictEqual(normalizeCover('https://i1.hdslb.com/b.jpg'), 'http://archive.biliimg.com/b.jpg');
    assert.strictEqual(normalizeCover('http://i1.hdslb.com/c.jpg'), 'http://archive.biliimg.com/c.jpg');
    assert.strictEqual(normalizeCover('//i2.hdslb.com:8080/d.jpg'), 'http://archive.biliimg.com/d.jpg');
    assert.strictEqual(normalizeCover('https://example.org/x.png'), 'https://example.org/x.png');
    assert.strictEqual(normalizeCover('https://archive.biliimg.com/bfs/archive/y.jpg'), 'https://archive.biliimg.com/bfs/archive/y.jpg');
    assert.strictEqual(normalizeCover(''), '');
  });
  test('feed: formatDuration / formatCount', () => {
    assert.strictEqual(formatDuration(0), '');
    assert.strictEqual(formatDuration(65), '01:05');
    assert.strictEqual(formatDuration(3671), '1:01:11');
    assert.strictEqual(formatCount(0), '');
    assert.strictEqual(formatCount(9999), '9999');
    assert.strictEqual(formatCount(12345), '1.2万');
    assert.strictEqual(formatCount(123456789), '1.2亿');
  });
  test('feed: rcmd fixture → ≥10 条合规视频（bvid/标题/cover 归一）', () => {
    const fx = fixture('rcmd.json');
    const items = [];
    fx.data.item.forEach((raw) => {
      const it = normalizeVideo(raw, 'rcmd');
      if (it) items.push(it);
    });
    // fixture 为真响应裁剪（保留 12 条），断言按裁剪量
    assert.ok(items.length >= 10, 'n=' + items.length);
    items.forEach((it) => {
      assert.ok(/^BV[0-9A-Za-z]{10}$/.test(it.bvid));
      assert.ok(it.title.length > 0);
      assert.ok(!(it.cover.indexOf('https://') === 0 && it.cover.indexOf('hdslb') >= 0), 'hdslb 不应为 https: ' + it.cover);
      assert.ok(it.cover.indexOf('hdslb.com') < 0, '设备上 hdslb 不可解析，必须换 CDN: ' + it.cover);
    });
  });
  test('feed: popular fixture + 非法条目丢弃', () => {
    const fx = fixture('popular.json');
    const good = fx.data.list.map((x) => normalizeVideo(x, 'hot')).filter(Boolean);
    assert.ok(good.length >= 10, 'n=' + good.length);
    assert.strictEqual(normalizeVideo({ bvid: 'bad' }, 'x'), null);
    assert.strictEqual(normalizeVideo(null), null);
  });
  test('feed: search normalize（剥 HTML / 时长解析 / 直播卡滤除）', () => {
    const s = normalizeSearch({
      bvid: 'BV15Eec6UERy',
      title: '<em class="keyword">测试</em>视频',
      author: 'UP主',
      pic: '//i1.hdslb.com/bfs/archive/x.jpg',
      duration: '59:39',
      play: 12345
    });
    assert.ok(s);
    assert.strictEqual(s.kind, 'video');
    assert.strictEqual(s.title, '测试视频');
    assert.strictEqual(s.up, 'UP主');
    assert.strictEqual(s.durationSec, 3579);
    assert.strictEqual(s.view, 12345);
    assert.strictEqual(s.cover, 'http://archive.biliimg.com/bfs/archive/x.jpg');
    assert.strictEqual(s.cid, 0, '搜索无 cid，靠播放链无条件 view 补齐');
    assert.strictEqual(s.source, 'search');
    // 直播卡（带 roomid）直接滤除
    assert.strictEqual(normalizeSearch({ bvid: 'BV1ZCeb6NEyM', roomid: 123 }), null);
    // 实体 / 多段时长 / 与 formatDuration 互逆
    assert.strictEqual(stripHtml('A&amp;B'), 'A&B');
    assert.strictEqual(parseDuration('1:02:03'), 3723);
    assert.strictEqual(parseDuration(90), 90);
    assert.strictEqual(parseDuration('bad'), 0);
    assert.strictEqual(formatDuration(parseDuration('59:39')), '59:39');
    assert.strictEqual(formatDuration(parseDuration('1:02:03')), '1:02:03');
  });
  test('feed: fetchRecommended 注入 transport（不碰网络，URL+ps 断言）', async () => {
    const fx = fixture('rcmd.json');
    let seenUrl = '';
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: JSON.stringify(fx) };
      }
    });
    const r = await fetchRecommended(c);
    assert.strictEqual(r.ok, true);
    // fixture 为真响应裁剪（12 条）
    assert.ok(r.items.length >= 10, 'n=' + r.items.length);
    assert.ok(seenUrl.indexOf('/x/web-interface/index/top/feed/rcmd') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('ps=' + RCMD_PAGE_SIZE) > 0, seenUrl);
    assert.strictEqual(r.noMore, true);
  });
  test('feed: searchVideos 全链（WBI 签名 URL + fixture 解析 + 参数防御）', async () => {
    const fx = fixture('search.json');
    let seenUrl = '';
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: JSON.stringify(fx) };
      }
    });
    const r = await searchVideos(c, 'a'.repeat(32), '测试', 1);
    assert.strictEqual(r.ok, true, r.message);
    assert.ok(r.items.length >= 5, 'n=' + r.items.length);
    assert.ok(seenUrl.indexOf('/x/web-interface/wbi/search/type') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('w_rid=') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('keyword=') > 0, seenUrl);
    r.items.forEach((it) => {
      assert.strictEqual(it.kind, 'video');
      assert.ok(/^BV[0-9A-Za-z]{10}$/.test(it.bvid));
      assert.ok(it.title.indexOf('<') < 0, it.title);
    });
    // 参数防御：mixinKey 非法 / 空关键词
    assert.strictEqual((await searchVideos(c, 'short', 'x', 1)).ok, false);
    assert.strictEqual((await searchVideos(c, 'a'.repeat(32), '  ', 1)).ok, false);
    // 分页越界语义由 numPages 决定（fixture numPages>=1 → page1 不是最后页）
    if (r.noMore === false) assert.ok(r.page === 1);
  });
  test('feed: fetchPopular no_more 语义 + 空列表即无更多', async () => {
    const fx = fixture('popular.json');
    const c1 = createClient({ get: async () => ({ statusCode: 200, body: JSON.stringify(fx) }) });
    const r1 = await fetchPopular(c1, 1);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.noMore, false); // fixture 未带 no_more → 还能翻
    const c2 = createClient({
      get: async () => ({ statusCode: 200, body: '{"code":0,"data":{"list":[],"no_more":true}}' })
    });
    const r2 = await fetchPopular(c2, 3);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.noMore, true);
  });
  test('feed: describeListError 四段文案', () => {
    assert.strictEqual(describeListError({ ok: false, stage: 'transport', message: 'NET_TIMEOUT: x' }).indexOf('网络失败'), 0);
    assert.ok(describeListError({ ok: false, stage: 'api', code: -352, message: '风控' }).indexOf('-352') >= 0);
    assert.strictEqual(describeListError({ ok: true }), '');
  });
  test('feed: describeListError wbi 段可读（不再是 code=?）', () => {
    const s = describeListError({ ok: false, stage: 'wbi', message: 'nav 缺少 wbi_img 字段' });
    assert.strictEqual(s.indexOf('签名密钥获取失败'), 0);
    assert.ok(s.indexOf('nav 缺少 wbi_img 字段') >= 0);
  });
  test('feed: appendDeduped 去重 + 封顶', () => {
    const a = [{ bvid: 'BV1ZCeb6NEyM' }, { bvid: 'BVaaaaaaaaaa' }];
    const b = [{ bvid: 'BVaaaaaaaaaa' }, { bvid: 'BVbbbbbbbbbb' }];
    const r = appendDeduped(a, b);
    assert.strictEqual(r.added, 1);
    assert.strictEqual(r.items.length, 3);
    assert.strictEqual(r.capped, false);
    const big = [];
    for (let i = 0; i < MAX_ITEMS + 5; i++) big.push({ bvid: 'BV' + String(10000000000 + i) });
    const capped = appendDeduped([], big);
    assert.strictEqual(capped.capped, true);
    assert.strictEqual(capped.items.length, MAX_ITEMS);
  });
  test('feed: appendDeduped 按 key 跨类型去重（v:/a:/l: 前缀不互相顶掉）', () => {
    const a = [{ key: 'v:BV1ZCeb6NEyM', bvid: 'BV1ZCeb6NEyM', kind: 'video' }];
    const b = [
      { key: 'v:BV1ZCeb6NEyM', bvid: 'BV1ZCeb6NEyM', kind: 'video' }, // 重复 → 丢
      { key: 'a:117278561535782', id: 117278561535782, kind: 'article' },
      { key: 'l:88', roomid: 88, kind: 'live' }
    ];
    const r = appendDeduped(a, b);
    assert.strictEqual(r.added, 2);
    assert.strictEqual(r.items.length, 3);
    assert.deepStrictEqual(r.items.map((x) => x.kind), ['video', 'article', 'live']);
  });

  /* ---------------- 搜索三分栏：图文（专栏）与直播条目归一化 ---------------- */
  // 结果卡片字段来自 2026-10-04 真机探针（tools/probe_search.mjs）：
  //   图文卡 search_type=article → { id/aid, title(<em>), image_urls[]（无 pic）, author, view, reply }
  //   直播卡 search_type=live  → { roomid, title(<em>), cover/user_cover, uname, online, cate_name }
  test('feed: normalizeSearchArticle 字段映射（封面取 image_urls[0]，无 pic 字段）', () => {
    const it = normalizeSearchArticle({
      id: 117278561535782,
      title: '【<em class="keyword">测试</em>】专栏标题',
      image_urls: ['//i0.hdslb.com/bfs/article/cover.jpg'],
      author: '作者甲',
      desc: '摘要',
      view: 4321,
      reply: 12
    });
    assert.strictEqual(it.kind, 'article');
    assert.strictEqual(it.key, 'a:117278561535782');
    assert.strictEqual(it.id, 117278561535782);
    assert.strictEqual(it.title, '【测试】专栏标题');
    assert.strictEqual(it.cover, 'http://archive.biliimg.com/bfs/article/cover.jpg');
    assert.strictEqual(it.up, '作者甲');
    assert.strictEqual(it.view, 4321);
    assert.strictEqual(it.reply, 12);
    assert.strictEqual(it.source, 'search');
    // 无封面 → cover 空串（不抛）；无 aid/id → null
    assert.strictEqual(normalizeSearchArticle({ id: 7, title: 'a' }).cover, '');
    assert.strictEqual(normalizeSearchArticle({ title: 'x' }), null);
    assert.strictEqual(normalizeSearchArticle(null), null);
  });
  test('feed: normalizeSearchLive 字段映射（cover/user_cover 兜底）', () => {
    const it = normalizeSearchLive({
      roomid: 88,
      title: '<em>直播</em>间',
      cover: '//i0.hdslb.com/live.jpg',
      uname: '主播乙',
      online: 9,
      cate_name: '网游'
    });
    assert.strictEqual(it.kind, 'live');
    assert.strictEqual(it.key, 'l:88');
    assert.strictEqual(it.roomid, 88);
    assert.strictEqual(it.title, '直播间');
    assert.strictEqual(it.up, '主播乙');
    assert.strictEqual(it.online, 9);
    assert.strictEqual(it.cate, '网游');
    assert.strictEqual(normalizeSearchLive({ cover: 'x' }), null); // 无 roomid
    assert.strictEqual(normalizeSearchLive(null), null);
  });
  test('feed: searchBili(article) 全链（search_type=article + WBI 签名 + 解析）', async () => {
    let seenUrl = '';
    const body = JSON.stringify({
      code: 0,
      data: {
        result: [{ id: 999, title: '专栏A', image_urls: ['//i0.hdslb.com/a.jpg'], author: 'up', view: 5, reply: 1 }],
        numPages: 3,
        numResults: 40
      }
    });
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: body };
      }
    });
    const r = await searchBili(c, 'a'.repeat(32), '图文', 1, 'article');
    assert.strictEqual(r.ok, true, r.message);
    assert.ok(seenUrl.indexOf('/x/web-interface/wbi/search/type') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('search_type=article') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('w_rid=') > 0, seenUrl);
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].kind, 'article');
    assert.strictEqual(r.items[0].id, 999);
    assert.strictEqual(r.noMore, false);
    assert.strictEqual(r.total, 40);
    // 缺 id 的卡片被丢弃 → 全丢时返回 parse 失败（区分"无结果"与"没有更多"）
    const c2 = createClient({
      get: async () => ({ statusCode: 200, body: '{"code":0,"data":{"result":[{"title":"x"}],"numPages":1}}' })
    });
    const r2 = await searchBili(c2, 'a'.repeat(32), 'kw', 1, 'article');
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.stage, 'parse');
  });
  test('feed: searchBili 默认回落 video；search_type/参数防御', async () => {
    let seenUrl = '';
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: JSON.stringify(fixture('search.json')) };
      }
    });
    const r = await searchBili(c, 'a'.repeat(32), '测试', 1); // 未传 searchType
    assert.strictEqual(r.ok, true, r.message);
    assert.ok(seenUrl.indexOf('search_type=video') > 0, seenUrl);
    assert.ok(r.items.length >= 5);
    r.items.forEach((it) => assert.strictEqual(it.kind, 'video'));
    // 未知类型 → 回落 video（不把非法值透传给接口）
    let seen2 = '';
    const c2 = createClient({
      get: async (u) => {
        seen2 = u;
        return { statusCode: 200, body: JSON.stringify(fixture('search.json')) };
      }
    });
    await searchBili(c2, 'a'.repeat(32), 'kw', 1, 'bogus');
    assert.ok(seen2.indexOf('search_type=video') > 0, seen2);
    // 参数防御
    assert.strictEqual((await searchBili(c, 'short', 'x', 1, 'video')).ok, false);
    assert.strictEqual((await searchBili(c, 'a'.repeat(32), '   ', 1, 'video')).ok, false);
  });
  test('feed: searchBili(live) 支持 result 为分组对象（live_room）', async () => {
    // 直播检索 result 不是数组而是按子类型分组的对象（2026-10-04 探针实测）
    let seenUrl = '';
    const body = JSON.stringify({
      code: 0,
      data: {
        result: { live_room: [{ roomid: 5, title: '房', cover: '//i0.hdslb.com/l.jpg', uname: 'u', online: 3 }] },
        numPages: 1
      }
    });
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: body };
      }
    });
    const r = await searchBili(c, 'a'.repeat(32), 'l', 1, 'live');
    assert.strictEqual(r.ok, true, r.message);
    assert.ok(seenUrl.indexOf('search_type=live') > 0, seenUrl);
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].kind, 'live');
    assert.strictEqual(r.items[0].roomid, 5);
    assert.strictEqual(r.noMore, true);
  });

  /* ---------------- 图文详情（专栏正文三形态解析） ---------------- */
  test('article: decodeEntities 数字/命名实体', () => {
    assert.strictEqual(decodeEntities('a&amp;b&#39;c&nbsp;d&hellip;'), 'a&b\'c d…');
    assert.strictEqual(decodeEntities(null), '');
    assert.strictEqual(decodeEntities(undefined), '');
  });
  test('article: htmlToBlocks 文本/图片混排 + 段落切块 + <br> 软换行 + script 剔除', () => {
    // 块级标签结束 = 段落硬边界 → 每段独立成块（与 opus/ops 主路径一致；
    // 若合并成单块，.art-p 的 lines:30 会截断长正文）
    const blocks = htmlToBlocks('<p>第一段</p><p>第二段</p><img src="//i0.hdslb.com/a.jpg"><p>第三段</p>', 120);
    assert.strictEqual(blocks.length, 4);
    assert.strictEqual(blocks[0].t, 'text');
    assert.strictEqual(blocks[0].text, '第一段');
    assert.strictEqual(blocks[1].t, 'text');
    assert.strictEqual(blocks[1].text, '第二段');
    assert.strictEqual(blocks[2].t, 'img');
    assert.strictEqual(blocks[2].src, 'http://archive.biliimg.com/a.jpg');
    assert.strictEqual(blocks[2].dw, 880); // 正文列宽 ART_W
    assert.ok(blocks[2].dh > 0);
    assert.strictEqual(blocks[3].t, 'text');
    assert.strictEqual(blocks[3].text, '第三段');
    // <br> 为段内软换行 → 同一块内空格续接（不切块）
    const soft = htmlToBlocks('<p>甲<br>乙</p>', 120);
    assert.strictEqual(soft.length, 1);
    assert.strictEqual(soft[0].text, '甲 乙');
    assert.strictEqual(htmlToBlocks('<script>var a=1</script><style>i{}</style>', 120).length, 0);
    assert.strictEqual(htmlToBlocks('', 120).length, 0);
    assert.strictEqual(htmlToBlocks(null, 120).length, 0);
  });
  test('article: opusToBlocks 富文本段（text.nodes 拼接 + pic 按原始比例算高）', () => {
    const opus = {
      content: {
        paragraphs: [
          { para_type: 1, text: { nodes: [{ word: { words: '标题' } }, { word: { words: '正文' } }] } },
          { para_type: 2, pic: { pics: [{ url: '//i0.hdslb.com/p.jpg', width: 800, height: 400 }] } },
          { para_type: 1, text: { nodes: [{ word: { words: '   ' } }] } } // 空白段丢弃
        ]
      }
    };
    const b = opusToBlocks(opus);
    assert.strictEqual(b.length, 2);
    assert.strictEqual(b[0].t, 'text');
    assert.strictEqual(b[0].text, '标题正文');
    assert.strictEqual(b[1].t, 'img');
    assert.strictEqual(b[1].src, 'http://archive.biliimg.com/p.jpg');
    assert.strictEqual(b[1].dw, 880);
    assert.strictEqual(b[1].dh, 440); // 880*400/800
    assert.strictEqual(opusToBlocks(null).length, 0);
    assert.strictEqual(opusToBlocks({}).length, 0);
  });
  test('article: opsToBlocks（type3 老版 Quill deltas：软换行合并 + 图块 + 卡片占位）', () => {
    const b = opsToBlocks(
      JSON.stringify({
        ops: [
          { insert: '第一段' },
          { insert: '\n第二段' }, // 软换行 → 合并进上一文本块
          { insert: { 'native-image': { url: '//i0.hdslb.com/n.png', width: 100, height: 100 } } },
          { insert: { 'video-card': {} } }
        ]
      })
    );
    assert.strictEqual(b.length, 3);
    assert.strictEqual(b[0].t, 'text');
    assert.strictEqual(b[0].text, '第一段第二段');
    assert.strictEqual(b[1].t, 'img');
    assert.strictEqual(b[1].src, 'http://archive.biliimg.com/n.png');
    assert.strictEqual(b[1].dh, 880); // 1:1 → 880 宽对应高
    assert.strictEqual(b[2].t, 'text');
    assert.strictEqual(b[2].text, '[视频卡片]');
    assert.strictEqual(opsToBlocks('{bad json').length, 0);
    assert.strictEqual(opsToBlocks('').length, 0);
    assert.strictEqual(opsToBlocks(null).length, 0);
  });
  test('article: parseArticle 三形态优先级(opus>ops>html) + id/正文缺失语义', () => {
    // opus 优先
    const r1 = parseArticle({
      ok: true,
      data: {
        id: 5,
        title: 'T',
        type: 3,
        opus: { content: { paragraphs: [{ para_type: 1, text: { nodes: [{ word: { words: 'OPUS正文' } }] } }] } },
        content: '{"ops":[{"insert":"OPS正文"}]}',
        author: { name: 'A' },
        stats: { view: 9, like: 2 },
        words: 100
      }
    });
    assert.strictEqual(r1.ok, true, r1.message);
    assert.strictEqual(r1.article.aid, 5);
    assert.strictEqual(r1.article.blocks[0].text, 'OPUS正文');
    assert.strictEqual(r1.article.author, 'A');
    assert.strictEqual(r1.article.read, 9);
    assert.strictEqual(r1.article.like, 2);
    assert.strictEqual(r1.article.words, 100);
    // opus 为空 → type3 走 ops
    const r2 = parseArticle({ ok: true, data: { id: 6, title: '', type: 3, content: '{"ops":[{"insert":"OPS"}]}' } });
    assert.strictEqual(r2.article.blocks[0].text, 'OPS');
    assert.strictEqual(r2.article.title, '未命名图文');
    // type0 → HTML 兜底
    const r3 = parseArticle({ ok: true, data: { id: 7, title: 'H', type: 0, content: '<p>HTML正文</p>' } });
    assert.strictEqual(r3.article.blocks[0].text, 'HTML正文');
    // 正文全空 → summary 兜底
    const r4 = parseArticle({ ok: true, data: { id: 8, title: 's', summary: '摘要文本' } });
    assert.strictEqual(r4.ok, true);
    assert.strictEqual(r4.article.blocks[0].text, '摘要文本');
    // 无 id → parse 失败；无正文且无 summary → parse 失败
    assert.strictEqual(parseArticle({ ok: true, data: { title: 'x', content: '<p>y</p>' } }).ok, false);
    assert.strictEqual(parseArticle({ ok: true, data: { id: 9, title: 'x' } }).ok, false);
    // transport 失败透传 stage
    const bad = parseArticle({ ok: false, stage: 'transport', message: 'net' });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.stage, 'transport');
    assert.strictEqual(parseArticle(null).ok, false);
  });
  test('article: fetchArticle 走 WBI 签名（id= + wts= + w_rid=）+ 参数防御', async () => {
    let seenPath = '';
    let seenQuery = '';
    const fakeClient = {
      getHeaders: () => ({ 'User-Agent': 'UA', Referer: 'R' }),
      request: (path, query) => {
        seenPath = path;
        seenQuery = String(query);
        return Promise.resolve({ ok: true, data: { id: 3, title: 'T', content: '<p>c</p>' } });
      }
    };
    const r = await fetchArticle(fakeClient, 'a'.repeat(32), 3);
    assert.strictEqual(r.ok, true, r.message);
    assert.strictEqual(seenPath, '/x/article/view');
    assert.ok(seenQuery.indexOf('id=3') >= 0, seenQuery);
    assert.ok(seenQuery.indexOf('wts=') > 0, seenQuery);
    assert.ok(seenQuery.indexOf('w_rid=') > 0, seenQuery);
    assert.strictEqual(r.article.aid, 3);
    // 参数防御：id 非法 / WBI 密钥非法 都不发请求
    assert.strictEqual((await fetchArticle(fakeClient, 'a'.repeat(32), 0)).stage, 'param');
    assert.strictEqual((await fetchArticle(fakeClient, 'a'.repeat(32), 'x')).stage, 'param');
    assert.strictEqual((await fetchArticle(fakeClient, 'bad', 3)).stage, 'wbi');
  });
  // （live_playinfo.json fixture 保留作技术留档：直播已从 UI 移除，720p 软解不实时）

  /* ---------------- 直播：本地直连取流（不再经服务端转码） ---------------- */
  // 取流走 services/bili/live.js：getRoomPlayInfo → 选 http_stream/flv/avc → 完整直链。
  // 播放侧（resolveLiveUrl）只消费 parsePlayInfo 的产物，不关心 CDN 细节。
  test('live: buildPlayInfoQuery —— 房间号校验与固定参数集', () => {
    assert.strictEqual(buildPlayInfoQuery(0), '');
    assert.strictEqual(buildPlayInfoQuery(-1), '');
    assert.strictEqual(buildPlayInfoQuery('x'), '');
    const q = buildPlayInfoQuery(22908869);
    assert.ok(q.indexOf('room_id=22908869') === 0, q);
    // protocol/format/codec 三组都要覆盖 flv+ts+fmp4 与 avc+hevc，否则拿不到完整候选
    assert.ok(q.indexOf('protocol=0,1') > 0, q);
    assert.ok(q.indexOf('format=0,1,2') > 0, q);
    assert.ok(q.indexOf('codec=0,1') > 0, q);
    assert.ok(q.indexOf('ptype=8') > 0, q);
    // 必须请求最低画质 qn=150（480p）：已登录时 qn=10000 会给 1080p60 原画，
    // 而 mppvideodec rotation 让 1080p60 解码慢 2.89x → 真机「一秒一卡」
    assert.ok(q.indexOf('qn=150') > 0, q);
    assert.ok(q.indexOf('qn=10000') < 0, q);
    // 小数房间号取整
    assert.ok(buildPlayInfoQuery(88.9).indexOf('room_id=88') === 0);
    // 「我的 → 直播 → 分辨率」可覆盖 qn；非法值（0/负/NaN）回落到 150
    assert.ok(buildPlayInfoQuery(22908869, 250).indexOf('qn=250') > 0);
    assert.ok(buildPlayInfoQuery(22908869, 10000).indexOf('qn=10000') > 0);
    assert.ok(buildPlayInfoQuery(22908869, 0).indexOf('qn=150') > 0);
    assert.ok(buildPlayInfoQuery(22908869, -5).indexOf('qn=150') > 0);
    assert.ok(buildPlayInfoQuery(22908869, 'x').indexOf('qn=150') > 0);
  });
  test('live: unescapeExtra 反转 \\u0026（不反转则 CDN 403）', () => {
    assert.strictEqual(unescapeExtra('a=1\\u0026b=2'), 'a=1&b=2');
    assert.strictEqual(unescapeExtra('a=1\\u0026b=2\\u0026c=3'), 'a=1&b=2&c=3');
    // 大小写变体与 &amp; 一并处理
    assert.strictEqual(unescapeExtra('a=1\\U0026b=2'), 'a=1&b=2');
    assert.strictEqual(unescapeExtra('a=1&amp;b=2'), 'a=1&b=2');
    assert.strictEqual(unescapeExtra('a=1&b=2'), 'a=1&b=2');
    assert.strictEqual(unescapeExtra(''), '');
    assert.strictEqual(unescapeExtra(null), '');
  });
  test('live: joinCodecUrl —— host + base_url + 反转后的 extra', () => {
    const c = {
      base_url: '/live-bvc/1/x.flv?',
      url_info: [{ host: 'https://d1.bilivideo.com', extra: 'expires=1\\u0026qn=250' }]
    };
    assert.strictEqual(joinCodecUrl(c), 'https://d1.bilivideo.com/live-bvc/1/x.flv?expires=1&qn=250');
    assert.strictEqual(joinCodecUrl({ base_url: '/a', url_info: [] }), '');
    assert.strictEqual(joinCodecUrl({ base_url: '', url_info: [{ host: 'https://h' }] }), '');
    assert.strictEqual(joinCodecUrl(null), '');
  });
  test('live: pickCodec —— flv/avc 优先，其次 flv/hevc，再次 ts/avc', () => {
    const mk = (proto, fmt, codec, name) => ({
      protocol_name: proto,
      format: [{ format_name: fmt, codec: [{ codec_name: codec, current_qn: 250, base_url: '/' + name, url_info: [{ host: 'https://h', extra: 'q=1' }] }] }]
    });
    const streams = [
      mk('http_hls', 'fmp4', 'hevc', 'fmp4hevc'),
      mk('http_hls', 'ts', 'avc', 'tsavc'),
      mk('http_stream', 'flv', 'hevc', 'flvhevc'),
      mk('http_stream', 'flv', 'avc', 'flvavc')
    ];
    const r = pickCodec(streams);
    assert.strictEqual(r.best.format, 'flv');
    assert.strictEqual(r.best.codec, 'avc');
    assert.ok(r.best.url.indexOf('flvavc') > 0, r.best.url);
    assert.strictEqual(r.candidates.length, 4);
    // 只有 hevc flv 时也能选出来（不硬性要求 avc）
    const r2 = pickCodec([mk('http_stream', 'flv', 'hevc', 'onlyhevc')]);
    assert.strictEqual(r2.best.codec, 'hevc');
    // 空输入
    assert.strictEqual(pickCodec([]).best, null);
    assert.strictEqual(pickCodec(null).best, null);
  });
  test('live: parsePlayInfo —— 未开播 / 无流 / 正常（含 1280x720 真实分辨率）', () => {
    // 未开播：live_status != 1
    const off = parsePlayInfo({ ok: true, data: { live_status: 0 } });
    assert.strictEqual(off.ok, false);
    assert.strictEqual(off.stage, 'offline');
    // 无 playurl_info
    assert.strictEqual(parsePlayInfo({ ok: true, data: { live_status: 1 } }).stage, 'parse');
    assert.strictEqual(
      parsePlayInfo({ ok: true, data: { live_status: 1, playurl_info: { playurl: { stream: [] } } } }).stage,
      'parse'
    );
    // 接口失败原样透出
    const bad = parsePlayInfo({ ok: false, stage: 'api', code: -352, message: '风控' });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.code, -352);
    // 正常
    const good = parsePlayInfo({
      ok: true,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            stream: [{
              protocol_name: 'http_stream',
              format: [{
                format_name: 'flv',
                codec: [{
                  codec_name: 'avc',
                  current_qn: 250,
                  media_info: { width: 1280, height: 720 },
                  base_url: '/live-bvc/a.flv?',
                  url_info: [{ host: 'https://d1.bilivideo.com', extra: 'expires=1\\u0026qn=250' }]
                }]
              }]
            }]
          }
        }
      }
    });
    assert.strictEqual(good.ok, true);
    assert.strictEqual(good.qn, 250);
    assert.strictEqual(good.width, 1280);
    assert.strictEqual(good.height, 720);
    assert.strictEqual(good.proto, 'http_stream');
    assert.strictEqual(good.format, 'flv');
    assert.strictEqual(good.codec, 'avc');
    assert.strictEqual(good.url, 'https://d1.bilivideo.com/live-bvc/a.flv?expires=1&qn=250');
    assert.ok(good.host.indexOf('bilivideo.com') > 0, good.host);
  });
  test('live: parsePlayInfo 拒收非 https / 超长 / 含空白 的直链', () => {
    const wrap = (url) => ({
      ok: true,
      data: {
        live_status: 1,
        playurl_info: {
          playurl: {
            stream: [{
              protocol_name: 'http_stream',
              format: [{ format_name: 'flv', codec: [{ codec_name: 'avc', base_url: url, url_info: [{ host: '', extra: '' }] }] }]
            }]
          }
        }
      }
    });
    // host 为空 → joinCodecUrl 给空串 → 没有可用流
    assert.strictEqual(parsePlayInfo(wrap('/x.flv')).stage, 'parse');
  });
  test('live: fetchLivePlayUrl —— 房间号非法不发请求；正常走绝对地址透传', async () => {
    let seen = '';
    const client = {
      request: async (path, query) => {
        seen = path + '?' + query;
        return { ok: true, data: { live_status: 1, playurl_info: { playurl: { stream: [{
          protocol_name: 'http_stream',
          format: [{ format_name: 'flv', codec: [{
            codec_name: 'avc', current_qn: 250, media_info: { width: 1280, height: 720 },
            base_url: '/b.flv?', url_info: [{ host: 'https://d1.bilivideo.com', extra: 'e=1' }]
          }] }]
        }] } } } };
      }
    };
    assert.strictEqual((await fetchLivePlayUrl(client, 0)).stage, 'param');
    assert.strictEqual(seen, '', '房间号非法时不得发请求');
    const r = await fetchLivePlayUrl(client, 12345);
    assert.strictEqual(r.ok, true);
    assert.ok(seen.indexOf(LIVE_PLAYINFO_URL) === 0, seen);
    assert.ok(seen.indexOf('room_id=12345') > 0, seen);
  });
  test('live: resolveLiveUrl —— 单输入直连（audioUrl 为空）+ durationMs=0 + 真实分辨率', async () => {
    const mkClient = (data) => ({
      request: async () => ({ ok: true, data })
    });
    const streams = [{
      protocol_name: 'http_stream',
      format: [{ format_name: 'flv', codec: [{
        codec_name: 'avc', current_qn: 250, media_info: { width: 1280, height: 720 },
        base_url: '/b.flv?', url_info: [{ host: 'https://d1.bilivideo.com', extra: 'e=1' }]
      }] }]
    }];
    const ctx = { client: mkClient({ live_status: 1, playurl_info: { playurl: { stream: streams } } }) };
    const r = await resolveLiveUrl(ctx, { kind: 'live', roomid: 9, title: 'T' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.live, true);
    // v2（player2）起直播不再经 ffmpeg：FLV 绝对 PTS（≈792 小时）会让流式 matroskademux
    // 永久 PREROLLING，改为 GStreamer 直连 souphttpsrc ! flvdemux。
    // FLV 单流已含音轨，所以 audioUrl 必须为空 —— 回填 r.url 会让 native 开第二条连接。
    assert.strictEqual(r.audioUrl, '');
    assert.notStrictEqual(r.audioUrl, r.url);
    assert.strictEqual(r.durationMs, 0);
    assert.strictEqual(r.aid, 0);
    assert.strictEqual(r.fps, LIVE_FPS_MOD);
    assert.strictEqual(r.roomid, 9);
    assert.strictEqual(r.qn, 250);
    // 信箱比例必须按**源**分辨率算（硬解下 kmssink 做硬件缩放），不能写死 452x254
    assert.strictEqual(r.width, 1280);
    assert.strictEqual(r.height, 720);
    // 未开播
    const off = await resolveLiveUrl({ client: mkClient({ live_status: 0 }) }, { kind: 'live', roomid: 9 });
    assert.strictEqual(off.ok, false);
    assert.strictEqual(off.stage, 'offline');
    assert.ok(describePlayError(off).length > 0);
    // 房间号非法 → 不发请求
    assert.strictEqual((await resolveLiveUrl({ client: mkClient({}) }, { kind: 'live', roomid: 0 })).stage, 'param');
  });



  // ---------------- reply 评论（读/写） ----------------
  test('reply: fixture 全链读取（解析/分页/请求形态）', async () => {
    const fx = fixture('reply.json');
    let seenUrl = '';
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: JSON.stringify(fx) };
      }
    });
    const r = await fetchReplies(c, 117320605239627, 1);
    assert.strictEqual(r.ok, true, r.message);
    assert.ok(r.items.length >= 1, 'n=' + r.items.length);
    assert.strictEqual(r.count, 3319);
    assert.strictEqual(r.pn, 1);
    assert.strictEqual(r.noMore, false, '首页 size<size<count 不该到底');
    assert.ok(seenUrl.indexOf('/x/v2/reply?') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('type=1') > 0);
    assert.ok(seenUrl.indexOf('oid=117320605239627') > 0);
    assert.ok(seenUrl.indexOf('sort=2') > 0);
    const it = r.items[0];
    assert.ok(it.rpid > 0 && it.name.length > 0 && it.message.length > 0);
    assert.strictEqual(typeof it.likes, 'number');
    assert.strictEqual(it.rcount, 7, 'fixture 首条 7 条回复');
  });
  test('reply: normalizeReply 边界 + parseReplies 失败透传', () => {
    assert.strictEqual(normalizeReply(null), null);
    assert.strictEqual(normalizeReply({}), null);
    assert.strictEqual(normalizeReply({ rpid: 1, content: { message: '  ' } }), null);
    const ok = normalizeReply({ rpid: 9, mid: 7, member: { uname: '甲' }, content: { message: '你好\n世界' }, like: 3, ctime: 1700000000 });
    assert.strictEqual(ok.mid, 7);
    assert.strictEqual(ok.name, '甲');
    assert.strictEqual(ok.message, '你好\n世界');
    assert.strictEqual(ok.likes, 3);
    /* mid 兼容 raw.mid_str 与 member.mid 兜底，缺省为 0 */
    assert.strictEqual(normalizeReply({ rpid: 10, mid_str: '12345', member: { uname: '丁' }, content: { message: 'm' } }).mid, 12345);
    assert.strictEqual(normalizeReply({ rpid: 11, member: { mid: '67890', uname: '戊' }, content: { message: 'm' } }).mid, 67890);
    assert.strictEqual(normalizeReply({ rpid: 12, member: { uname: '己' }, content: { message: 'm' } }).mid, 0);
    /* 头像字段名是 member.avatar（真机抓包），不是 face —— 取错就静默无头像。 */
    const av = normalizeReply({ rpid: 9, member: { uname: '乙', avatar: 'https://i1.hdslb.com/bfs/face/x.jpg' }, content: { message: 'm' } });
    assert.strictEqual(av.avatar, 'http://archive.biliimg.com/bfs/face/x.jpg');
    const av2 = normalizeReply({ rpid: 9, member: { uname: '乙', face: 'https://i1.hdslb.com/bfs/face/y.jpg' }, content: { message: 'm' } });
    assert.strictEqual(av2.avatar, 'http://archive.biliimg.com/bfs/face/y.jpg', 'face 作为旧字段兜底');
    assert.strictEqual(normalizeReply({ rpid: 9, member: { uname: '丙' }, content: { message: 'm' } }).avatar, '');
    assert.strictEqual(parseReplies({ ok: false, stage: 'transport', message: 'x' }).ok, false);
    assert.strictEqual(parseReplies(null).ok, false);
  });
  test('reply: replyType 契约（1=视频 12=专栏；17 旧值回落 12）', () => {
    assert.strictEqual(replyType(1), 1);
    assert.strictEqual(replyType(12), 12);
    assert.strictEqual(replyType(17), 12); // 17 为旧文档值（实测 -404）→ 收敛到 12
    assert.strictEqual(replyType(undefined), 1);
    assert.strictEqual(replyType(0), 1);
    assert.strictEqual(replyType('12'), 1); // 非数字一律按视频回落
  });
  test('reply: fetchReplies 把 type 透传到请求（专栏 12 / 缺省视频 1）', async () => {
    let seenUrl = '';
    const c = createClient({
      get: async (u) => {
        seenUrl = u;
        return { statusCode: 200, body: JSON.stringify(fixture('reply.json')) };
      }
    });
    const r = await fetchReplies(c, 123, 1, 12);
    assert.strictEqual(r.ok, true, r.message);
    assert.ok(seenUrl.indexOf('type=12') > 0, seenUrl);
    assert.ok(seenUrl.indexOf('oid=123') > 0, seenUrl);
    let seen2 = '';
    const c2 = createClient({
      get: async (u) => {
        seen2 = u;
        return { statusCode: 200, body: JSON.stringify(fixture('reply.json')) };
      }
    });
    await fetchReplies(c2, 1, 1);
    assert.ok(seen2.indexOf('type=1') > 0, seen2);
  });
  test('reply: addReply 参数防御 + 成功/失败链（csrf/form/postForm 注入）', async () => {
    const c = createClient({ post: async () => ({ statusCode: 200, body: '{"code":0,"data":{"rpid":555}}' }) });
    assert.strictEqual((await addReply(c, 0, 'x', 'csrf')).stage, 'param');
    assert.strictEqual((await addReply(c, 1, '   ', 'csrf')).stage, 'param');
    assert.strictEqual((await addReply(c, 1, 'x'.repeat(1001), 'csrf')).stage, 'param');
    assert.strictEqual((await addReply(c, 1, 'x', '')).stage, 'param');
    let seenUrl = '';
    let seenBody = '';
    const c2 = createClient({
      post: async (u, b) => {
        seenUrl = u;
        seenBody = b;
        return { statusCode: 200, body: '{"code":0,"data":{"rpid":555}}' };
      }
    });
    const okR = await addReply(c2, 42, '好看 了不起', 'JCT-abc');
    assert.strictEqual(okR.ok, true, okR.message);
    assert.strictEqual(okR.rpid, 555);
    assert.strictEqual(seenUrl, 'https://api.bilibili.com/x/v2/reply/add');
    assert.ok(seenBody.indexOf('oid=42') >= 0, seenBody);
    assert.ok(seenBody.indexOf('type=1') >= 0);
    assert.ok(seenBody.indexOf('csrf=JCT-abc') >= 0);
    assert.ok(seenBody.indexOf(encodeURIComponent('好看 了不起')) >= 0, seenBody);
    assert.ok(seenBody.indexOf('platform=web') >= 0);
    const c3 = createClient({ post: async () => ({ statusCode: 200, body: '{"code":-111,"message":"csrf 校验失败"}' }) });
    const bad = await addReply(c3, 42, 'x', 'JCT-abc');
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.code, -111);
    // 未收录码 → describeBiliCode 兜底 'B站 code=-111'（含码值；-111 人话收录待真机命中补）
    assert.ok(bad.message.indexOf('-111') >= 0, bad.message);
  });

  // ---------------- search history ----------------
  test('search_history: 置顶 / 去重（忽略大小写）/ 封顶 / 删除 / 容错', () => {
    const { normalizeSearchHistory, pushSearchHistory, removeSearchHistory,
      SEARCH_HISTORY_VERSION, MAX_SEARCH_HISTORY } = shMod;
    assert.deepStrictEqual(normalizeSearchHistory(null).items, []);
    assert.deepStrictEqual(normalizeSearchHistory({ version: 99, items: ['a'] }).items, [], '旧版本丢弃');
    let l = pushSearchHistory([], '  原神  ');
    assert.deepStrictEqual(l, ['原神'], '首尾空白要去掉');
    l = pushSearchHistory(l, 'MC');
    l = pushSearchHistory(l, 'mc');
    assert.deepStrictEqual(l, ['mc', '原神'], '同词（忽略大小写）只留最新一次并置顶');
    assert.deepStrictEqual(pushSearchHistory(l, ''), l, '空词不入库');
    assert.deepStrictEqual(pushSearchHistory(l, 'x'.repeat(31)), l, '超长不入库');
    for (let i = 0; i < 30; i++) l = pushSearchHistory(l, 'k' + i);
    assert.strictEqual(l.length, MAX_SEARCH_HISTORY);
    assert.strictEqual(l[0], 'k29');
    assert.deepStrictEqual(removeSearchHistory(['a', 'B', 'c'], 'b'), ['a', 'c']);
    const dirty = normalizeSearchHistory({ version: SEARCH_HISTORY_VERSION, items: [1, null, 'ok', {}, 'ok'] });
    assert.deepStrictEqual(dirty.items, ['ok'], '脏条目剔除');
  });

  test('search_history: 页面接入（输入确认与点历史都走 runSearch 并落盘）', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/await this\.runSearch\(kw\);[\s\S]{0,80}finally/.test(vue), '输入法确认后走 runSearch');
    const rs = vue.slice(vue.indexOf('async runSearch(kw) {'), vue.indexOf('async onSearchHistoryTap'));
    assert.ok(/pushSearchHistory/.test(rs) && /saveSearchHistory/.test(rs), 'runSearch 必须记录并保存');
    assert.ok(/this\.searchHistory = await loadSearchHistory\(\);/.test(vue), '启动时读入本地搜索历史');
    assert.ok(/@click="onSearchHistoryTap\(kw\)"/.test(vue) && /@click="onSearchHistoryClear"/.test(vue), '可点重搜、可清空');
  });

  // ---------------- history ----------------
  test('history: 容错（旧版本/脏条目）与封顶', () => {
    assert.strictEqual(normalizeHistory(null).items.length, 0);
    assert.strictEqual(normalizeHistory({ version: 99, items: [{}] }).items.length, 0);
    const raw = { version: HISTORY_VERSION, items: [] };
    for (let i = 0; i < 15; i++) raw.items.push({ bvid: 'BV1ZCeb6NEyM', title: 'x' + i, at: i });
    raw.items.push({ bvid: 'bad-bvid' });
    const n = normalizeHistory(raw);
    assert.ok(n.items.length <= MAX_HISTORY);
    assert.strictEqual(n.items[0].bvid, 'BV1ZCeb6NEyM'); // 去重保留首条
    // 旧版本写入的裸 hdslb 封面必须被改写到可达 CDN（本机 DNS 解析不到 hdslb）
    const cov = normalizeHistory({
      version: HISTORY_VERSION,
      items: [{ bvid: 'BV1ZCeb6NEyM', cover: 'http://i0.hdslb.com/bfs/archive/a.jpg' }]
    });
    assert.strictEqual(cov.items[0].cover, 'http://archive.biliimg.com/bfs/archive/a.jpg');
  });
  test('history: pushHistory 置顶去重 + 时间戳', () => {
    let h = { version: HISTORY_VERSION, items: [] };
    h = pushHistory(h, { bvid: 'BV1ZCeb6NEyM', title: 'a', at: 100 }, 200);
    h = pushHistory(h, { bvid: 'BVaaaaaaaaaa', title: 'b', at: 300 }, 300);
    h = pushHistory(h, { bvid: 'BV1ZCeb6NEyM', title: 'a2', at: 400 }, 400);
    assert.strictEqual(h.items.length, 2);
    assert.strictEqual(h.items[0].bvid, 'BV1ZCeb6NEyM');
    assert.strictEqual(h.items[0].title, 'a2');
    assert.strictEqual(h.items[0].at, 400);
  });
  test('history: formatHistoryTime 同天/昨天/更早/0', () => {
    const now = new Date(2026, 8, 22, 12, 0, 0).getTime();
    assert.strictEqual(formatHistoryTime(new Date(2026, 8, 22, 8, 5, 0).getTime(), now), '08:05');
    assert.strictEqual(formatHistoryTime(new Date(2026, 8, 21, 23, 59, 0).getTime(), now), '昨天');
    assert.strictEqual(formatHistoryTime(new Date(2026, 7, 1, 10, 0, 0).getTime(), now), '08-01');
    assert.strictEqual(formatHistoryTime(0, now), '');
  });

  // ---------------- play_session ----------------
  function fakePlayDeps(overrides) {
    const calls = { open: [], pause: 0, resume: 0, seek: [], stop: 0, release: 0, status: 0 };
    const w = {
      calls: calls,
      player: {
        openSession: async (o) => {
          calls.open.push(o);
          return { ok: true, state: 'playing', outWidth: 254, outHeight: 452, fps: 30 };
        },
        pause: async () => {
          calls.pause++;
          return { ok: true, state: 'paused' };
        },
        resume: async () => {
          calls.resume++;
          return { ok: true, state: 'playing' };
        },
        seek: async (ms) => {
          calls.seek.push(ms);
          return { ok: true, positionMs: ms };
        },
        status: async () => {
          calls.status++;
          return { ok: true, state: 'playing', frames: 10 * calls.status, positionMs: 1000 * calls.status };
        },
        stop: async () => {
          calls.stop++;
          return { ok: true };
        },
        release: async () => {
          calls.release++;
          return { ok: true };
        }
      },
      client: {
        fetchWbiKeys: async () => ({ ok: true, code: -101, imgKey: '7'.repeat(32), subKey: '8'.repeat(32) }),
        fetchView: async () => ({ ok: true, cid: 42027451985, duration: 206, title: 'T', width: 1920, height: 1080 }),
        fetchPlayurl: async () => ({
          ok: true,
          code: 0,
          data: { quality: 16, durl: [{ url: 'https://upos-x.bilivideo.com/v.mp4?deadline=1', length: 999 }], accept_quality: [16] }
        })
      },
      mixinMemo: {},
      mediaUa: DEFAULT_UA,
      mediaReferer: REFERER,
      nowSec: () => 1700000000,
      log: null,
      cancelled: () => false
    };
    if (overrides) Object.assign(w, overrides);
    return w;
  }
  const probeItem = { kind: 'video', bvid: 'BV1ZCeb6NEyM', cid: 42027451985, durationSec: 206, title: 'x', up: 'u', cover: '' };

  test('play_session: openVideo 全链（居中物理矩形 + UA/Referer + 配置帧率）', async () => {
    const w = fakePlayDeps();
    const r = await openVideo(w, probeItem);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.session.qn, 16);
    assert.strictEqual(r.session.durationMs, 206000);
    const o = w.calls.open[0];
    /* 【合并取舍】PR #5 的用例按「默认机型 = X7 Pro」写死了 16 网格值。
     * 我们保留运行时探测，node 里没有 $falcon.env，ensureProfile 会回退
     * X6 Pro（960x266 / swScale=0），而且 X6 走 kmssink 硬件缩放，
     * 不做 16 收边（alignPlane16 内部按 swScale 短路）。
     * 16:9 → 中列 469x266 里 fit 成 469x264 → 物理 {2,278,264,468}。 */
    /* 【3.5.12】中列按 16:9 反算（473x266），16:9 源 fit 后正好铺满洞，
     * 不再有左右 2px 信箱、也不给底部控制条让位 → 物理 {0,274,266,472}。 */
    assert.deepStrictEqual(o.rect, { x: 0, y: 274, width: 266, height: 472 });
    assert.strictEqual(o.userAgent, DEFAULT_UA);
    assert.strictEqual(o.referer, REFERER);
    assert.strictEqual(o.fps, HTML5_FPS); // 不锁死数值：锚定 openVideo 传递配置常量（v2.5.1 起 24）
    assert.strictEqual(o.audio, true);
    assert.strictEqual(o.transpose, 2);
    assert.ok(o.input.indexOf('https://') === 0);
    // fake 返回 durl 形（无 dash）→ dash两阶梯失败后回退成功 → 单文件 input2=''
    assert.strictEqual(o.input2, '');
  });
  test('play_session: DASH 双流（input2 音频轨 + timelength 权威时长）', async () => {
    const w = fakePlayDeps();
    const dashFx = fixture('playurl_dash.json');
    w.client.fetchPlayurl = async () => ({ ok: true, code: 0, data: dashFx.data });
    const r = await openVideo(w, probeItem);
    assert.strictEqual(r.ok, true, r.message);
    // v3.1.3：阶梯首档请求 qn=80，服务端（fixture）只给到 480p → 取预算内最高 852x480。
    // 旧断言是 qn=16（软解时代死锁 360p），硬解落地后那属于画质损失。
    // 注意 session.width/height 是**稿件显示尺寸**（view.dimension），不是流的解码尺寸。
    assert.strictEqual(r.session.qn, 32, '应取服务端给的最高档 480p');
    assert.strictEqual(r.session.durationMs, 280128);
    const o = w.calls.open[0];
    assert.ok(o.input2 && o.input2.indexOf('https://') === 0, 'input2=' + o.input2);
    assert.ok(o.input.indexOf('https://') === 0);
    assert.notStrictEqual(o.input, o.input2, '视频/音频必须是两条不同的流');
  });
  test('play_session: 始终走 view（item 自带 cid 也不跳过）+ 权威字段回填', async () => {
    const w = fakePlayDeps();
    let viewed = 0;
    w.client.fetchView = async () => {
      viewed++;
      return { ok: true, cid: 777, duration: 60, title: 'V', width: 1920, height: 1080 };
    };
    // item 自带 cid/durationSec —— 修复前会跳过 view 导致拿不到宽高（竖屏拉伸根因）
    const r = await openVideo(w, { kind: 'video', bvid: 'BV1ZCeb6NEyM', cid: 12345, durationSec: 99, title: 'feed标题' });
    assert.strictEqual(r.ok, true, r.message);
    assert.strictEqual(viewed, 1, '必须调用 view');
    assert.strictEqual(r.session.cid, 777);
    assert.strictEqual(r.session.durationMs, 60000);
    assert.strictEqual(r.session.title, 'feed标题', 'item 标题优先');
    // 同上：node 无 env → 回退 X6 Pro（swScale=0，不做 16 收边）
    assert.deepStrictEqual(w.calls.open[0].rect, { x: 0, y: 274, width: 266, height: 472 });
  });
  test('play_session: 多P稿件用当前P的时长（view.duration 是所有P之和）', async () => {
    const w = fakePlayDeps();
    w.client.fetchView = async () => ({
      ok: true,
      cid: 101,
      duration: 180, /* 3P 之和 */
      title: '多P稿件',
      desc: '总简介',
      width: 1920,
      height: 1080,
      pages: [
        { cid: 101, page: 1, title: 'P1', durationSec: 60 },
        { cid: 102, page: 2, title: 'P2', durationSec: 70 },
        { cid: 103, page: 3, title: 'P3', durationSec: 50 }
      ],
      season: null
    });
    const r = await openVideo(w, { bvid: 'BV1ZCeb6NEyM', cid: 102, useCid: true, title: '' });
    assert.strictEqual(r.ok, true, r.message);
    assert.strictEqual(r.session.cid, 102, 'useCid 必须生效（切P靠它）');
    /* 旧实现直接拿 view.duration → 播 P2 会显示 3:00，进度条永远走不到头，
     * 片尾自动连播也不会触发。 */
    assert.strictEqual(r.session.durationMs, 70000, '必须是 P2 自己的 70s，不是 180s');
    assert.strictEqual(r.session.part, 'P2', 'part 用于左列标题「稿件 · P2」');
    assert.strictEqual(r.session.title, '多P稿件', 'item.title 为空时用 view 的稿件标题');
    assert.strictEqual(r.session.pages.length, 3);
    assert.strictEqual(r.session.desc, '总简介', '简介必须来自本次 view，不能沿用上一集');
  });
  test('play_session: 竖屏稿件(1080x1920) → 物理竖柱 rect（不拉伸成横屏）', async () => {
    const w = fakePlayDeps();
    w.client.fetchView = async () => ({ ok: true, cid: 999, duration: 30, title: '竖屏', width: 1080, height: 1920 });
    const r = await openVideo(w, { kind: 'video', bvid: 'BV1ZCeb6NEyM', cid: 1, durationSec: 1, title: '' });
    assert.strictEqual(r.ok, true, r.message);
    const rect = w.calls.open[0].rect;
    /* node 无 $falcon.env → 回退 X6 Pro：中列 469x266 里 fit 竖屏
     * 1080x1920 → 逻辑 150x266 → 物理 {0,436,266,150}（宽高互换的竖柱）。
     * plane 只有画面那么宽，左右没有 add-borders 的绿幕，
     * 多出来的黑由 UI 层（hole 之外的 fb 黑）提供。 */
    assert.deepStrictEqual(rect, { x: 0, y: 436, width: 266, height: 150 });
    assert.ok(rect.height < rect.width, '竖屏输出应为竖长方形（物理宽高互换后）');
    const outRatio = rect.height / rect.width;
    const srcRatio = 1080 / 1920;
    assert.ok(Math.abs(outRatio - srcRatio) < 0.02, 'ratio=' + outRatio);
  });
  test('play_session: 取消标志生效 → stage=cancel（页面据此静默）', async () => {
    const w = fakePlayDeps({ cancelled: () => true });
    const r = await resolveVideoUrl(w, { bvid: 'BV1ZCeb6NEyM', cid: 1, durationSec: 1, title: 'x' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'cancel');
  });
  test('play_session: 打开失败结构化 stage=open + code', async () => {
    const w = fakePlayDeps();
    w.player.openSession = async () => ({ ok: false, code: 'PLAYER_FB_FAILED', error: '/dev/fb0 打不开' });
    const r = await openVideo(w, { bvid: 'BV1ZCeb6NEyM', cid: 5, durationSec: 10, title: 't' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'open');
    assert.ok(r.message.indexOf('PLAYER_FB_FAILED') >= 0);
  });
  test('play_session: 非法 bvid → stage=param（不发任何请求）', async () => {
    const w = fakePlayDeps();
    let netCalls = 0;
    w.client.fetchView = async () => {
      netCalls++;
      return { ok: true };
    };
    const r = await resolveVideoUrl(w, { bvid: 'x' });
    assert.strictEqual(r.stage, 'param');
    assert.strictEqual(netCalls, 0);
  });
  test('play_session: toggle 映射与失败透传', async () => {
    const w = fakePlayDeps();
    const a = await togglePlay(w, true); // playing → pause
    assert.strictEqual(a.state, 'paused');
    assert.strictEqual(w.calls.pause, 1);
    const b = await togglePlay(w, false);
    assert.strictEqual(b.state, 'playing');
    assert.strictEqual(w.calls.resume, 1);
    w.player.pause = async () => ({ ok: false, code: 'PLAYER_CALL_FAILED', error: 'x' });
    const c = await togglePlay(w, true);
    assert.strictEqual(c.ok, false);
    assert.ok(c.message.indexOf('PLAYER_CALL_FAILED') >= 0);
  });
  test('play_session: seekBy 钳制 [0, duration-1s]，时长未知不设上界', async () => {
    const w = fakePlayDeps();
    const a = await seekBy(w, 5000, 206000, 20000);
    assert.strictEqual(a.target, 25000);
    const b = await seekBy(w, 195000, 206000, 20000);
    assert.strictEqual(b.target, 205000);
    const c = await seekBy(w, 5000, 206000, -20000);
    assert.strictEqual(c.target, 0);
    const d = await seekBy(w, 5000, 0, 20000);
    assert.strictEqual(d.target, 25000);
    assert.deepStrictEqual(w.calls.seek, [25000, 205000, 0, 25000]);
  });
  test('play_session: seekTo 绝对定位（P1-7：不再用旧 positionMs 算 delta）', async () => {
    const w = fakePlayDeps();
    // 落点就是目标本身，与当前 positionMs 无关 —— 旧实现会偏 ±1000ms
    const a = await seekTo(w, 90000, 206000);
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.target, 90000);
    assert.strictEqual(w.calls.seek[0], 90000);
    // 上界钳到 duration-1s（越界 seek 会让 gst 立刻 EOS）
    const b = await seekTo(w, 999999, 206000);
    assert.strictEqual(b.target, 205000);
    // 下界钳到 0
    const c = await seekTo(w, -5000, 206000);
    assert.strictEqual(c.target, 0);
    // 时长未知（直播）不设上界
    const d = await seekTo(w, 123456, 0);
    assert.strictEqual(d.target, 123456);
    // 小数向下取整
    const e = await seekTo(w, 1234.9, 206000);
    assert.strictEqual(e.target, 1234);
    assert.deepStrictEqual(w.calls.seek, [90000, 205000, 0, 123456, 1234]);
  });
  test('play_session: seekTo 优先用 native 的 seekTargetMs（覆盖式 seek 的落点）', async () => {
    const w = fakePlayDeps();
    w.player.seek = async (ms) => ({ ok: true, positionMs: 1, seekTargetMs: ms, seekPending: true });
    const r = await seekTo(w, 45000, 206000);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.positionMs, 45000, '有 seekTargetMs 就以它为准，不用滞后的 positionMs');
    assert.strictEqual(r.pending, true, 'seekPending 透传（页面据此知道落点还没生效）');
  });
  test('play_session: recoverSession 无 recover() → PLAYER_UNSUPPORTED（不抛）', async () => {
    const w = fakePlayDeps();
    const r = await recoverSession(w);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'PLAYER_UNSUPPORTED');
  });
  test('play_session: recoverSession 有 recover() → 透传 ok/state', async () => {
    const w = fakePlayDeps();
    w.player.recover = async () => ({ ok: true, state: 'playing' });
    const r = await recoverSession(w);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.state, 'playing');
  });
  test('play_session: recoverSession recover() 抛错 → PLAYER_RECOVER_FAILED', async () => {
    const w = fakePlayDeps();
    w.player.recover = async () => {
      throw new Error('boom');
    };
    const r = await recoverSession(w);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'PLAYER_RECOVER_FAILED');
    assert.strictEqual(r.message, 'boom');
  });
  test('play_session: readStatus 透传 player2 新字段（缺省给安全默认值）', async () => {
    const w = fakePlayDeps();
    // v2 全字段
    w.player.status = async () => ({
      ok: true,
      state: 'playing',
      frames: 5,
      positionMs: 100,
      durationMs: 206000,
      fps: 30,
      hasAudio: false,
      seekPending: true,
      seekTargetMs: 90000,
      planeActive: false,
      pipelineAlive: false,
      lastError: -5,
      lastErrorMsg: 'EOS'
    });
    const s = await readStatus(w);
    assert.strictEqual(s.seekPending, true);
    assert.strictEqual(s.seekTargetMs, 90000);
    assert.strictEqual(s.planeActive, false);
    assert.strictEqual(s.pipelineAlive, false);
    assert.strictEqual(s.nativeDurationMs, 206000);
    assert.strictEqual(s.nativeFps, 30);
    assert.strictEqual(s.hasAudio, false);
    assert.strictEqual(s.lastError, -5);
    assert.strictEqual(s.lastErrorMsg, 'EOS');
    // v1（没有这些字段）→ 安全默认值，页面逻辑不会因为 undefined 走错分支
    w.player.status = async () => ({ ok: true, state: 'playing', frames: 5, positionMs: 100 });
    const v1 = await readStatus(w);
    assert.strictEqual(v1.seekPending, false);
    assert.strictEqual(v1.seekTargetMs, 0);
    assert.strictEqual(v1.planeActive, true, '缺省视为平面正常，不能误判成故障');
    assert.strictEqual(v1.pipelineAlive, true);
    assert.strictEqual(v1.hasAudio, true);
    assert.strictEqual(v1.nativeDurationMs, 0);
    assert.strictEqual(v1.nativeFps, 0);
    assert.strictEqual(v1.lastError, 0);
    assert.strictEqual(v1.lastErrorMsg, '');
  });
  test('play_session: readStatus 错误翻译 + closeSession 幂等连打', async () => {
    const w = fakePlayDeps();
    w.player.status = async () => ({
      ok: true,
      state: 'playing',
      frames: 10,
      audioBytes: 777,
      videoStallMs: 9001,
      gateWaitMs: 1500
    });
    const ok1 = await readStatus(w);
    assert.strictEqual(ok1.ok, true);
    assert.strictEqual(ok1.frames, 10);
    assert.strictEqual(ok1.audioBytes, 777);
    assert.strictEqual(ok1.videoStallMs, 9001, 'A/V 巡检字段透传');
    assert.strictEqual(ok1.gateWaitMs, 1500, '起播门时长透传');
    w.player.status = async () => ({ ok: true, state: 'error', error: 'HTTP error 403 Forbidden', frames: 0 });
    const bad = await readStatus(w);
    assert.strictEqual(bad.ok, false);
    assert.ok(bad.message.indexOf('403') >= 0);
    await closeSession(w);
    await closeSession(w);
    assert.strictEqual(w.calls.stop, 2);
    assert.strictEqual(w.calls.release, 2);
  });
  test('play_session: readStatus 透传 v2.1.0 强制重同步字段', async () => {
    const w = fakePlayDeps();
    w.player.status = async () => ({
      ok: true,
      state: 'playing',
      frames: 100,
      positionMs: 5000,
      avDriftMs: 900,
      resyncing: true,
      resyncCount: 3,
      avDriftNowMs: 812
    });
    const st = await readStatus(w);
    assert.strictEqual(st.resyncing, true, '重同步标志透传 → 页面显示"加载中…"');
    assert.strictEqual(st.resyncCount, 3);
    assert.strictEqual(st.avDriftNowMs, 812);
    // 缺省（老 native 无这些字段）→ false/0，页面不会误显示"加载中…"
    w.player.status = async () => ({ ok: true, state: 'playing', frames: 1 });
    const st2 = await readStatus(w);
    assert.strictEqual(st2.resyncing, false);
    assert.strictEqual(st2.resyncCount, 0);
  });
  test('play_session: describePlayError 阶段翻译 + 步长常量', () => {
    assert.ok(describePlayError({ ok: false, stage: 'wbi', message: 'x' }).indexOf('签名') >= 0);
    assert.strictEqual(describePlayError({ ok: false, stage: 'cancel', message: '已取消' }), '');
    assert.strictEqual(describePlayError({ ok: true }), '');
    assert.strictEqual(SEEK_STEP_MS, 20000);
  });
  /* ---------------- native 数值归一化（review2 审计 P0-1） ----------------
   * 核心回归点：native 的"未测到"哨兵 **-1** 必须被归一回 0。
   * 旧写法 `Number(-1) || 0` 会漏掉 -1（-1 是真值），导致看门狗的
   * `videoStallMs > 8000` 恒 false → 永不触发 → 界面永久「加载中…」。 */
  test('play_session: num() 把 -1 哨兵/NaN/undefined 归一到默认值', () => {
    assert.strictEqual(num(-1, 0), 0, 'native 的 -1 哨兵必须归一成 0');
    assert.strictEqual(num(-1, 7), 7, '负数一律用默认值');
    assert.strictEqual(num(undefined, 0), 0);
    assert.strictEqual(num(null, 0), 0);
    assert.strictEqual(num('', 0), 0);
    assert.strictEqual(num(NaN, 0), 0);
    assert.strictEqual(num(Infinity, 0), 0);
    assert.strictEqual(num({}, 0), 0, '非 number 类型不接受');
    assert.strictEqual(num(true, 0), 0, 'bool 不能当数字用');
    assert.strictEqual(num(0, 9), 0, '0 是合法值，不能被默认值顶掉');
    assert.strictEqual(num(9001, 0), 9001, '真正的停帧时长要原样透传');
    assert.strictEqual(num('123', 0), 123, '字符串数字要接受（QuickJS 桥有时给字符串）');
    assert.strictEqual(num(9001), 9001, '不传默认值 = 0');
    assert.strictEqual(num(-1), 0);
  });
  test('play_session: numSigned() 保留负号 / numLatency() 保留 -1 语义', () => {
    // 诊断量：负数有意义（声音滞后、ALSA 缓冲修正、native errno）
    assert.strictEqual(numSigned(-812, 0), -812);
    assert.strictEqual(numSigned(-5, 0), -5, 'lastError 见过 -5(EIO)，必须保负');
    assert.strictEqual(numSigned(undefined, 0), 0);
    assert.strictEqual(numSigned(NaN, 0), 0);
    assert.strictEqual(numSigned('12', 0), 12);
    // 音画起播差：-1 = 未测到，页面用 >= 0 判"测到了"，绝不能归一成 0（否则会被当成功）
    assert.strictEqual(numLatency(-1), -1);
    assert.strictEqual(numLatency(undefined), -1, '缺失同样返回 -1 而不是 0');
    assert.strictEqual(numLatency(null), -1);
    assert.strictEqual(numLatency(''), -1);
    assert.strictEqual(numLatency(NaN), -1);
    assert.strictEqual(numLatency(0), 0, '0ms 是真实的"完全同步"');
    assert.strictEqual(numLatency(1200), 1200);
  });
  test('play_session: readStatus 归一化 videoStallMs/positionMs/frames 并把未知 state 落 error', async () => {
    const w = fakePlayDeps();
    // 起播阶段（从未出过帧）：native 返回哨兵 -1 + 负数位置
    w.player.status = async () => ({
      ok: true,
      state: 'opening',
      frames: -1,
      positionMs: -1,
      audioBytes: -1,
      videoStallMs: -1,
      gateWaitMs: -1,
      resyncingMs: -1,
      seekTargetMs: -1,
      durationMs: -1,
      fps: -1
    });
    const st = await readStatus(w);
    assert.strictEqual(st.state, 'opening');
    assert.strictEqual(st.videoStallMs, 0, '-1 哨兵归一到 0（否则看门狗 >8000 永不触发）');
    assert.strictEqual(st.frames, 0);
    assert.strictEqual(st.positionMs, 0);
    assert.strictEqual(st.audioBytes, 0);
    assert.strictEqual(st.gateWaitMs, 0);
    assert.strictEqual(st.resyncingMs, 0);
    assert.strictEqual(st.seekTargetMs, 0);
    assert.strictEqual(st.nativeDurationMs, 0);
    assert.strictEqual(st.nativeFps, 0);
    // 真正的停帧要原样透传（归一化不能把真实故障吃掉）
    w.player.status = async () => ({ ok: true, state: 'playing', frames: 10, videoStallMs: 9001 });
    const st2 = await readStatus(w);
    assert.strictEqual(st2.videoStallMs, 9001);
    // 未知 state → 'error' + 一条 warn（避免界面卡在谁都分支不到的状态上）
    const logs = [];
    w.log = (m) => logs.push(m);
    w.player.status = async () => ({ ok: true, state: 'bogus', frames: 10 });
    const st3 = await readStatus(w);
    assert.strictEqual(st3.state, 'error');
    assert.ok(logs.some((m) => m.indexOf('未识别的播放器状态') >= 0), '未知态要留日志证据');
    // stopped 是 stop() 之后的正常态 → 归一到 idle，不能当故障
    w.player.status = async () => ({ ok: true, state: 'stopped', frames: 0 });
    const st4 = await readStatus(w);
    assert.strictEqual(st4.state, 'idle');
  });
  test('play_session: normalizeState 白名单（含 stopped→idle）', () => {
    assert.strictEqual(normalizeState('playing'), 'playing');
    assert.strictEqual(normalizeState('paused'), 'paused');
    assert.strictEqual(normalizeState('seeking'), 'seeking');
    assert.strictEqual(normalizeState('ended'), 'ended');
    assert.strictEqual(normalizeState('error'), 'error');
    assert.strictEqual(normalizeState('stopped'), 'idle');
    assert.strictEqual(normalizeState('opening'), 'opening');
    assert.strictEqual(normalizeState('idle'), 'idle');
    assert.strictEqual(normalizeState(undefined), 'error');
    assert.strictEqual(normalizeState(null), 'error');
    assert.strictEqual(normalizeState(0), 'error');
    assert.strictEqual(normalizeState('PLAYING'), 'error', '大小写敏感：不猜');
  });
  /* ================= 「定位中…」收起判据 / seekNoteDone =================
   * 真机 bug（2026-11-03 23:12:51）：自检 seek+20s 报 5023→6039。seek 本身成功
   * （pos=25023、首帧 201ms），但 tick 的判据只看 `frames > frames0`，而 seek 下发后
   * ~200ms 内**旧管线仍在出帧**（native 还在 debounce）→ 误判完成 → 下一轮 tick 用
   * native 的旧位置覆盖落点，进度条往左弹一下。下面这些用例把这个边界钉死。 */
  test('play_session: seekNoteDone 旧 bug 场景 —— pending 未落回时不论帧数涨没涨都不算完成', () => {
    /* 真机那一刻的实测快照：frames 180→210（旧管线还在出帧），pos 仍停在 5023。 */
    const st = { seekPending: true, frames: 210, positionMs: 5023 };
    assert.strictEqual(
      seekNoteDone(st, 180, 25023, SEEK_LAND_NEAR_MS, false),
      false,
      'seekPending 仍为 true 时绝不能判完成（这正是回弹的根因）'
    );
    assert.strictEqual(
      seekNoteDone(st, 180, 25023, SEEK_LAND_NEAR_MS, true),
      false,
      '即使已经见过 pending，只要它还在 true 就不算完成'
    );
  });

  test('play_session: seekNoteDone pending 已落回且位置到位 → 完成（即使帧数被 probe_reset 归零）', () => {
    /* do_seek 收尾会 pb2_probe_reset() 把 frames 归零，重建后的累计帧数可能长期
     * 小于 seek 前的值 → 光看帧数会等到 4s 超时，必须允许用"位置靠近"判完成。 */
    const st = { seekPending: false, frames: 3, positionMs: 25023 };
    assert.strictEqual(
      seekNoteDone(st, 180, 25023, SEEK_LAND_NEAR_MS, true),
      true,
      '帧数远小于基线但位置已在落点附近、且 pending 落回 → 应判完成'
    );
  });

  test('play_session: seekNoteDone 没见过 pending 但帧数涨且位置到位 → 完成（轮询可能跳过整个 pending 窗口）', () => {
    /* 轮询 1s 一次、do_seek 600~1400ms，整段 pending 完全可能落在两次采样之间；
     * 若死等 sawPending，这种情况会一直等到 4s 超时（用户体验=提示挂 4 秒）。 */
    const st = { seekPending: false, frames: 240, positionMs: 24980 };
    assert.strictEqual(seekNoteDone(st, 180, 25023, SEEK_LAND_NEAR_MS, false), true);
  });

  test('play_session: seekNoteDone 帧数涨了但位置还是旧值 → 绝不判完成（旧 bug 的判定条件）', () => {
    const st = { seekPending: false, frames: 240, positionMs: 6039 };
    assert.strictEqual(
      seekNoteDone(st, 180, 25023, SEEK_LAND_NEAR_MS, false),
      false,
      'frames 涨了、pending 也没见过、位置还是旧值 → 必须继续等'
    );
  });

  test('play_session: seekNoteDone 落点未知（target=0）时只看 pending + 帧数，不误判', () => {
    const st = { seekPending: false, frames: 240, positionMs: 6039 };
    assert.strictEqual(
      seekNoteDone(st, 180, 0, SEEK_LAND_NEAR_MS, false),
      false,
      'target 未知 + 位置在旧值 → 不能判完成'
    );
    assert.strictEqual(
      seekNoteDone(st, 180, 0, SEEK_LAND_NEAR_MS, true),
      true,
      '见过 pending 且它落回、帧数也涨了 → 可判完成'
    );
  });

  test('play_session: seekNoteDone 容忍脏输入（null / 非对象 / 非数字）', () => {
    assert.strictEqual(seekNoteDone(null, 0, 0, 0, false), false);
    assert.strictEqual(seekNoteDone(undefined, 0, 0, 0, true), false);
    assert.strictEqual(seekNoteDone(42, 0, 0, 0, true), false);
    assert.strictEqual(seekNoteDone({ seekPending: false, frames: 'x', positionMs: 'y' }, 0, 0, 0, true), false);
  });

  test('play_session: waitLanded 正常落点（等 seekPending 落 0 + 位置靠近目标）', async () => {
    /* 假时钟：now 不自动走，sleep 推进时间 —— 这样不真等 8 秒，也不依赖系统时钟。 */
    function clock() {
      let t = 1000;
      return {
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      };
    }
    const c = clock();
    const seq = [
      { ok: true, seekPending: true, positionMs: 0, frames: 0 },
      { ok: true, seekPending: true, positionMs: 0, frames: 0 },
      { ok: true, seekPending: false, positionMs: 300120, frames: 3 }
    ];
    let n = 0;
    const r = await waitLanded(
      async function () {
        return seq[Math.min(n++, seq.length - 1)];
      },
      300000,
      { now: c.now, sleep: c.sleep }
    );
    assert.strictEqual(r.ok, true, '落点到了就该 ok');
    assert.strictEqual(r.landing, 300120);
    assert.strictEqual(r.drift, 120, 'drift=landing-target，正数=落在目标之后');
    assert.strictEqual(r.samples, 3);
    assert.strictEqual(r.sawPending, true, '必须观察到 seekPending=true（证明命令被 native 受理）');
  });

  test('play_session: waitLanded 超时（seekPending 一直不落 0 → TIMEOUT，drift 必须是 null）', async () => {
    let t = 1000;
    const r = await waitLanded(
      async function () {
        return { ok: true, seekPending: true, positionMs: 0, frames: 0 };
      },
      300000,
      {
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      }
    );
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'TIMEOUT');
    assert.strictEqual(r.drift, null, '没落点就没有偏差，调用方会打 n/a 而不是 0ms');
    assert.strictEqual(r.landing, 0);
    assert.ok(r.waitedMs >= SEEK_LAND_DEADLINE_MS, '应等满 deadline');
    assert.ok(r.samples >= 2);
  });

  test('play_session: waitLanded 遇 native 错误态立刻失败（不空转到 deadline）', async () => {
    let t = 1000;
    const r = await waitLanded(
      async function () {
        return { ok: false, state: 'error', message: '取流失败：HTTP 403', positionMs: 0, frames: 0 };
      },
      300000,
      {
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      }
    );
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, '取流失败：HTTP 403', '错误原因要透传，不能变成 TIMEOUT');
    assert.strictEqual(r.samples, 1, '第一次读到 error 就该返回');
    assert.strictEqual(r.drift, null);
  });

  test('play_session: waitLanded failOnNewError 识别「seek 没落点」（native 不清 state，只 patch lastError）', async () => {
    let t = 1000;
    /* 模拟 native P0-3 修复的行为：第一次采样基线 lastError=0，
     * 之后 patch_error(PB2_E_SEEK=10, "seek did not land") 且位置停在原地。 */
    const seq = [
      { ok: true, seekPending: true, positionMs: 47000, frames: 900, lastError: 0, lastErrorMsg: '' },
      { ok: true, seekPending: true, positionMs: 47000, frames: 900, lastError: 0, lastErrorMsg: '' },
      {
        ok: true,
        seekPending: false,
        positionMs: 47000,
        frames: 901,
        lastError: 10,
        lastErrorMsg: 'seek did not land'
      }
    ];
    let n = 0;
    const c = {
      now: function () {
        return t;
      },
      sleep: async function (ms) {
        t += ms || 100;
      }
    };
    const r = await waitLanded(
      async function () {
        return seq[Math.min(n++, seq.length - 1)];
      },
      316629,
      { now: c.now, sleep: c.sleep, failOnNewError: true }
    );
    assert.strictEqual(r.ok, false, 'native 报了 seek 新错 → 不能当成落点');
    assert.ok(r.error.indexOf('seek did not land') >= 0, '错误原因要带上 native 原文');
    assert.ok(r.error.indexOf('47000') >= 0, '诊断要留下真实落点，便于判断"画面没动"');
    assert.strictEqual(r.samples, 3, '第三帧才出现新错，前两帧不能误报');
    /* 不开 failOnNewError 时（默认）同一序列应等到 deadline 才 TIMEOUT */
    let t2 = 1000;
    const dflt = await waitLanded(
      async function () {
        return seq[seq.length - 1];
      },
      316629,
      {
        now: function () {
          return t2;
        },
        sleep: async function (ms) {
          t2 += ms || 100;
        }
      }
    );
    assert.strictEqual(dflt.ok, false);
    assert.strictEqual(dflt.error, 'TIMEOUT', '默认行为保持不变（纯等落点）');
  });
  test('play_session: waitLanded failOnNewError 不把「错误被清零」当失败（native 自愈成功会 patch_error(0,"")）', async () => {
    let t = 1000;
    /* 上一轮失败的 lastError=10 留在 stats 里，这次 seek 自愈成功 → native
     * patch_error(PB2_E_NONE=0, "") 清空错误。这是"变好了"，不能判失败。 */
    const seq = [
      { ok: true, seekPending: true, positionMs: 1000, frames: 0, lastError: 10, lastErrorMsg: 'seek did not land' },
      { ok: true, seekPending: false, positionMs: 316000, frames: 0, lastError: 0, lastErrorMsg: '' }
    ];
    let n = 0;
    const r = await waitLanded(
      async function () {
        return seq[Math.min(n++, seq.length - 1)];
      },
      316000,
      {
        failOnNewError: true,
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      }
    );
    assert.strictEqual(r.ok, true, '错误被清空 + 位置到位 = 自愈成功，必须判落点');
    assert.strictEqual(r.landing, 316000);
  });
  test('play_session: waitLanded 落点偏差过大不算落点（可放大 near 覆盖）', async () => {
    let t = 1000;
    const st = { ok: true, seekPending: false, positionMs: 291000, frames: 5 }; // 距目标 9000ms
    const far = await waitLanded(
      async function () {
        return st;
      },
      300000,
      {
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      }
    );
    assert.strictEqual(far.ok, false, '偏 9000ms 超出 near=' + SEEK_LAND_NEAR_MS + '，不能算落点');
    assert.strictEqual(far.error, 'TIMEOUT');
    assert.strictEqual(far.lastPos, 291000, '超时也要把最后看到的位置留下来做诊断');
    assert.strictEqual(far.drift, null);
    let t2 = 1000;
    const near2 = await waitLanded(
      async function () {
        return st;
      },
      300000,
      {
        near: 20000,
        now: function () {
          return t2;
        },
        sleep: async function (ms) {
          t2 += ms || 100;
        }
      }
    );
    assert.strictEqual(near2.ok, true, '放大 near 后同一序列应判定落点');
    assert.strictEqual(near2.drift, -9000, '落点在目标之前 → drift 为负');
  });

  test('play_session: waitLanded 位置已到位但 seekPending 仍 true → 不许提前成功（防假阳性）', async () => {
    let t = 1000;
    const seq = [
      { ok: true, seekPending: true, positionMs: 300000, frames: 0 }, // 位置"看起来"已在目标
      { ok: true, seekPending: true, positionMs: 300000, frames: 1 },
      { ok: true, seekPending: false, positionMs: 300400, frames: 2 }
    ];
    let n = 0;
    const r = await waitLanded(
      async function () {
        return seq[Math.min(n++, seq.length - 1)];
      },
      300000,
      {
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      }
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.samples, 3, '必须等到 seekPending 落 0 的那次采样');
    assert.strictEqual(n, 3, '前两次不能提前 break');
    /* requireSettled:false 时（老 native 根本没这个字段）应允许第一次就成功 */
    let t2 = 1000;
    const loose = await waitLanded(
      async function () {
        return { ok: true, seekPending: true, positionMs: 300000, frames: 0 };
      },
      300000,
      {
        requireSettled: false,
        now: function () {
          return t2;
        },
        sleep: async function (ms) {
          t2 += ms || 100;
        }
      }
    );
    assert.strictEqual(loose.ok, true);
    assert.strictEqual(loose.samples, 1);
  });

  test('play_session: waitFirstFrame 等 frames>0（seek 后 native 会把 frames 归零）', async () => {
    let t = 1000;
    const seq = [
      { ok: true, frames: 0, positionMs: 300000 },
      { ok: true, frames: 0, positionMs: 300100 },
      { ok: true, frames: 4, positionMs: 300220 }
    ];
    let n = 0;
    const r = await waitFirstFrame(
      async function () {
        return seq[Math.min(n++, seq.length - 1)];
      },
      {
        now: function () {
          return t;
        },
        sleep: async function (ms) {
          t += ms || 100;
        }
      }
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.frames, 4);
    assert.ok(r.frameMs >= 0, '到首帧耗时必须可量化');
    /* 一直不出帧 → 软失败（不影响落点结论），frameMs=-1 */
    let t2 = 1000;
    const none = await waitFirstFrame(
      async function () {
        return { ok: true, frames: 0, positionMs: 300000 };
      },
      {
        deadlineMs: 500,
        now: function () {
          return t2;
        },
        sleep: async function (ms) {
          t2 += ms || 100;
        }
      }
    );
    assert.strictEqual(none.ok, false);
    assert.strictEqual(none.error, 'NO_FRAME');
    assert.strictEqual(none.frameMs, -1);
  });
  /* ---------- n9：流末尾判据（播放到结尾的自愈死循环） ----------
   * 真机 2026-11-01 08:22 的死循环：视频 dur=114900 播到 114879 后源 ffmpeg 正常退出、
   * 但 EOS 一直没到 → native 的 state 永远停在 playing（只 patch_alive(0)）→ JS 看门狗
   * 判假死 → 原地 seek(pos=118776，被 clamp 到 113900) → 重开 ffmpeg 读 1 秒又死 →
   * 每 60s 一轮无限循环，界面永远不显示「已播完」。
   * 修法：用 JS 可得的量（位置 vs 时长、pipelineAlive）在自愈之前先判「其实播完了」。 */
  test('play_session: isStreamEnded 判末尾（位置到时长的最后 1s）', () => {
    const dur = 114900;
    // 阈值常量本身也要锁住（改小会让正常播放被提前判完）
    assert.strictEqual(END_TAIL_MS, 1000);
    assert.strictEqual(END_DEAD_TAIL_MS, 3000);
    assert.strictEqual(isStreamEnded({ positionMs: 114879, pipelineAlive: true }, dur), true);
    assert.strictEqual(isStreamEnded({ positionMs: 113900, pipelineAlive: true }, dur), true);
    assert.strictEqual(isStreamEnded({ positionMs: dur, pipelineAlive: true }, dur), true);
    // 越过时长（真机那次 pos=118776 > dur）同样算末尾
    assert.strictEqual(isStreamEnded({ positionMs: 118776, pipelineAlive: true }, dur), true);
    assert.strictEqual(isStreamEnded({ positionMs: 12000, pipelineAlive: true }, dur), false);
    // 显式传 durationMs 优先于 st.durationMs
    assert.strictEqual(isStreamEnded({ positionMs: 50000, durationMs: 51000 }, dur), false);
    assert.strictEqual(isStreamEnded({ positionMs: 50000, durationMs: 51000 }), true);
  });
  test('play_session: isStreamEnded「管线已死 + 贴近末尾」也算播完（真机死循环形态）', () => {
    const dur = 114900;
    /* native 的 alive=0 是"源读完退出"的典型形态：此时位置通常离末尾 1~3s 内。
     * 这是本缺陷的关键分支 —— state 仍是 playing，只有 pipelineAlive 变了。 */
    assert.strictEqual(isStreamEnded({ positionMs: 113000, pipelineAlive: false }, dur), true);
    assert.strictEqual(isStreamEnded({ positionMs: 112000, pipelineAlive: false }, dur), true);
    // 但管线死了且位置很靠前 → 不是播完，交给看门狗真去救
    assert.strictEqual(isStreamEnded({ positionMs: 60000, pipelineAlive: false }, dur), false);
    // 管线活着、位置靠前 → 更不是播完
    assert.strictEqual(isStreamEnded({ positionMs: 112000, pipelineAlive: true }, dur), false);
  });
  test('play_session: isStreamEnded 正常播放中不误判 / 直播不误判', () => {
    /* 这三条是防回归的核心：误判会把正在播的视频提前打成「已播完」。 */
    // ① 正常播放中（位置远小于时长）绝不判完
    assert.strictEqual(isStreamEnded({ positionMs: 0, pipelineAlive: true }, 114900), false);
    assert.strictEqual(isStreamEnded({ positionMs: 30000, pipelineAlive: true }, 114900), false);
    assert.strictEqual(isStreamEnded({ positionMs: 90000, pipelineAlive: true }, 114900), false);
    // ② 直播（dur=0 = 时长未知）永远不判末尾，哪怕位置很大、管线已死
    assert.strictEqual(isStreamEnded({ positionMs: 3600000, pipelineAlive: true }, 0), false);
    assert.strictEqual(isStreamEnded({ positionMs: 3600000, pipelineAlive: false }, 0), false);
    assert.strictEqual(isStreamEnded({ positionMs: 999999 }, undefined), false);
    // ③ 位置为 0（还没起来）不判完，交给「无首帧」看门狗
    assert.strictEqual(isStreamEnded({ positionMs: 0, pipelineAlive: false }, 114900), false);
    // ④ 脏输入不崩
    assert.strictEqual(isStreamEnded(null, 114900), false);
    assert.strictEqual(isStreamEnded(undefined, 114900), false);
    assert.strictEqual(isStreamEnded('x', 114900), false);
    assert.strictEqual(isStreamEnded({}, 114900), false);
    /* ⑤ 契约：isStreamEnded 是**纯位置判据**，不看 st.state。
     * 这是故意的 —— 真机上末尾时 state 停在 'playing'（EOS 没来），若函数内部
     * 依赖 state 就永远判不出来。而"暂停在最后一秒不算播完"的门禁放在调用点
     * （index.vue 的 tick 里 `st.state === 'playing' &&` 前置），职责分离、各自可测。 */
    assert.strictEqual(isStreamEnded({ positionMs: 114879, state: 'playing' }, 114900), true);
    assert.strictEqual(isStreamEnded({ positionMs: 114879, state: 'paused' }, 114900), true);
    assert.strictEqual(isStreamEnded({ positionMs: 114879 }, 114900), true);
  });
  test('play_session: endTailMs 尾部容差按比例（短片段不吃掉十分之一）', () => {
    /* 互动视频的片段常是 10s 上下。固定 1s 容差等于 9.0s 就判「已播完」——
     * 用户能看见画面还在动就被切到下一段。改成「时长的 4%，夹在 400~1000ms」后：
     * 长视频封顶仍是 1s（与旧行为逐位相同），短片段收窄到 400ms。 */
    assert.strictEqual(END_TAIL_SHARE, 0.04);
    assert.strictEqual(END_TAIL_FLOOR_MS, 400);
    assert.strictEqual(endTailMs(0), END_TAIL_MS, '时长未知走封顶值，不许产生 NaN');
    assert.strictEqual(endTailMs(10000), 400, '4% = 400，正好落在下限');
    assert.strictEqual(endTailMs(5000), 400, '低于下限 → 夹到 400');
    assert.strictEqual(endTailMs(25000), 1000, '4% = 1000，正好落在上限');
    assert.strictEqual(endTailMs(114900), 1000, '长视频封顶，与旧值逐位一致');
    // 短片段：9.0s 不再算播完（旧实现这里会 true），9.6s 才算
    assert.strictEqual(isStreamEnded({ positionMs: 9000, pipelineAlive: true }, 10000), false);
    assert.strictEqual(isStreamEnded({ positionMs: 9600, pipelineAlive: true }, 10000), true);
    // 管线已死的放宽量同样按比例，仍受 3s 封顶
    assert.strictEqual(endDeadTailMs(10000), 1200);
    assert.strictEqual(endDeadTailMs(114900), 3000);
    assert.strictEqual(isStreamEnded({ positionMs: 8700, pipelineAlive: false }, 10000), false);
    assert.strictEqual(isStreamEnded({ positionMs: 8850, pipelineAlive: false }, 10000), true);
  });
  test('play_session: isLiveEnded 主播下播（state 落回 idle）判直播已结束', () => {
    /* 真机契约：直播 EOS → native patch_state(STOPPED) → normalizeState 归一成
     * 'idle'，而页面只认 'ended' → 提示永远不出来（P1-4）。isLiveEnded 必须
     * 认 'idle'。 */
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 600000, frames: 900 }, true, true), true);
    // 将来 native 真加了 PB2_STATE_ENDED 也能直通
    assert.strictEqual(isLiveEnded({ state: 'ended', positionMs: 600000, frames: 900 }, true, true), true);
    /* 没观察到过 playing（轮询 1s 一次，刚进页面就下播会漏）：用「出过帧」兜底 */
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 3000, frames: 12 }, true, false), true);
    /* ★ 反例：位置非 0 但一帧都没出过 —— **不能**当证据。直播位置=墙钟，
     * 从 open 就开始走，一进页面就 +1000/秒。若拿它当判据，用户刚点进直播间
     * 就会看到「直播已结束」。 */
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 3000, frames: 0 }, true, false), false);
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 600000, frames: 0 }, true, false), false);
  });
  test('play_session: isLiveEnded 不误判「刚进页面还没起播」/ 点播 / 仍在播', () => {
    /* ★ 这是 lead 点名的核心边界：刚进直播间时 state 也是 idle/opening、
     * 位置 0、没出过帧 —— 绝不能判成「已结束」，否则用户一进去就看到
     * 「直播已结束」。 */
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 0, frames: 0 }, true, false), false);
    assert.strictEqual(isLiveEnded({ state: 'opening', positionMs: 0, frames: 0 }, true, false), false);
    // 起播中（opening）即使有位置也不该判结束 —— state 不是 idle/ended
    assert.strictEqual(isLiveEnded({ state: 'opening', positionMs: 3000, frames: 5 }, true, true), false);
    // 还在正常播 → false
    assert.strictEqual(isLiveEnded({ state: 'playing', positionMs: 600000, frames: 900 }, true, true), false);
    // 暂停（直播暂停）→ false，不算结束
    assert.strictEqual(isLiveEnded({ state: 'paused', positionMs: 600000, frames: 900 }, true, true), false);
    // 真错误态交给页面失败路径，不走「已结束」
    assert.strictEqual(isLiveEnded({ state: 'error', positionMs: 600000, frames: 900 }, true, true), false);
    /* ★ 点播绝不能被这个函数判走：live !== true 一律 false（点播末尾走
     * isStreamEnded，两者职责分离）。 */
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 114879, frames: 900 }, false, true), false);
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 114879, frames: 900 }, undefined, true), false);
    assert.strictEqual(isLiveEnded({ state: 'idle', positionMs: 114879, frames: 900 }, null, true), false);
    // 脏输入不崩
    assert.strictEqual(isLiveEnded(null, true, true), false);
    assert.strictEqual(isLiveEnded(undefined, true, true), false);
    assert.strictEqual(isLiveEnded('x', true, true), false);
    assert.strictEqual(isLiveEnded({}, true, true), false);
  });
  test('play_session: isLiveReconnecting 只认直播 + 码 17（且不抢真错误态）', () => {
    /* 与 native2 对齐的码值锁死：core/queue.h 已占用 0..16，17 是下一个空位。 */
    assert.strictEqual(LIVE_RECONNECT_ERR, 17);
    // 直播 + 码 17 + state 仍是 playing（native2 不改 state）→ 正在重连
    assert.strictEqual(
      isLiveReconnecting({ state: 'playing', lastError: 17, lastErrorMsg: 'live reconnect' }, true),
      true
    );
    // 码 17 但缺 msg 也要认（判据以码为准）
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 17 }, true), true);
    // 字符串形态的码（JSAPI 有时给字符串）
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: '17' }, true), true);
    /* 真错误态（state === 'error'）不归这里管：页面已有「起播失败」路径，
     * 重连提示不能覆盖它。 */
    assert.strictEqual(isLiveReconnecting({ state: 'error', lastError: 17 }, true), false);
    // 点播即使 lastError=17 也不提示（17 是直播专用码）
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 17 }, false), false);
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 17 }, undefined), false);
    // 其它错误码不误判（12=PLANE_LOST，真机上键盘避让时会出现）
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 12 }, true), false);
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 0 }, true), false);
    assert.strictEqual(isLiveReconnecting({ state: 'playing' }, true), false);
    // 脏输入不崩
    assert.strictEqual(isLiveReconnecting(null, true), false);
    assert.strictEqual(isLiveReconnecting('x', true), false);
  });
  test('play_session: isLiveReconnecting 的 lastErrorMsg 兜底（native 换码也能提示）', () => {
    /* 万一 native2 最终没用 17（比如换了码值），只要 msg 里带 reconnect 就仍提示 ——
     * 这条兜底让「用户至少能看到点什么」不依赖单个魔法数字。 */
    assert.strictEqual(
      isLiveReconnecting({ state: 'playing', lastError: 99, lastErrorMsg: 'live reconnect attempt 2' }, true),
      true
    );
    assert.strictEqual(
      isLiveReconnecting({ state: 'playing', lastError: 0, lastErrorMsg: 'RECONNECTING' }, true),
      true
    );
    // 不含 reconnect 的普通错误不改提示
    assert.strictEqual(
      isLiveReconnecting({ state: 'playing', lastError: 95, lastErrorMsg: 'kms plane not active' }, true),
      false
    );
    // 空/非字符串 msg 不崩
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 17, lastErrorMsg: null }, true), true);
    assert.strictEqual(isLiveReconnecting({ state: 'playing', lastError: 0, lastErrorMsg: 42 }, true), false);
  });
  test('play_session: readStatus 同时给出 durationMs 与 nativeDurationMs（n10 别名）', async () => {
    const w = fakePlayDeps();
    w.player.status = async () => ({ ok: true, state: 'playing', durationMs: 114900, positionMs: 5000 });
    const st = await readStatus(w);
    /* 页面 tryRecover 读的是 st.durationMs（不是 nativeDurationMs）→ 以前恒 0 →
     * seekBy 不设上界 → 末尾还能往前 seek。两个字段必须同值。 */
    assert.strictEqual(st.durationMs, 114900);
    assert.strictEqual(st.nativeDurationMs, 114900);
    // 缺字段的老 native → 两个都 0
    w.player.status = async () => ({ ok: true, state: 'playing', positionMs: 5000 });
    const st2 = await readStatus(w);
    assert.strictEqual(st2.durationMs, 0);
    assert.strictEqual(st2.nativeDurationMs, 0);
  });
  test('live_end_probe: 用例表在 Node 下全部通过（与真机自证同源）', async () => {
    /* 这条测试与真机上的 probeLiveEnd 走**同一张用例表、同一个函数**：
     * 真机跑 QuickJS、这里跑 V8，两边都 PASS 才能说明判据不依赖引擎特性。
     * 一旦真机日志出现 LIVE-END PROBE FAIL，就能定位到具体哪条用例。 */
    const r = runLiveEndCases();
    /* 失败时把失败行拼进断言消息，不用去翻日志就知道哪条挂了 */
    assert.strictEqual(r.fail, 0, '失败用例: ' + r.failures.join(' | '));
    assert.ok(r.pass > 0, '用例表不能为空');
    assert.strictEqual(r.pass + r.fail, LIVE_END_CASES.length);
    /* 每条用例都必须带 name/kind/want 与「为什么」—— 否则真机日志里的 FAIL 行无法定位 */
    for (const c of LIVE_END_CASES) {
      assert.ok(typeof c.name === 'string' && c.name.length > 0, '用例缺 name');
      assert.ok(c.kind === 'end' || c.kind === 'reconnect', '用例 kind 非法: ' + c.kind);
      assert.strictEqual(typeof c.want, 'boolean');
      assert.ok(typeof c.why === 'string' && c.why.length > 0, '用例缺 why: ' + c.name);
    }
    /* 结果行里必须打出引擎指纹：真机与 Node 行为不一致时，
     * 第一件要看的就是它（历史上踩过 Number(undefined) 一类坑）。 */
    assert.ok(r.lines[0].indexOf('LIVE-END PROBE engine') >= 0);
    assert.ok(r.lines[0].indexOf("Number('17')=17") >= 0, '引擎指纹应包含 Number(17)');
    assert.ok(r.lines[r.lines.length - 1].indexOf('passed=') >= 0);
  });
  test('live_end_probe: 用例覆盖面涵盖墙钟/刚进直播间两个关键反例', () => {
    /* 防「用例被删了也不知道」：这两条反例直接对应真机上踩过的两个 bug
     * （刚进直播间误判已结束、墙钟位置当「播过」证据），丢了就会回退。 */
    const names = LIVE_END_CASES.map((c) => c.name).join('|');
    assert.ok(names.indexOf('墙钟') >= 0, '缺「墙钟位置不能当证据」反例');
    assert.ok(names.indexOf('刚进页面未起播') >= 0, '缺「刚进直播间」反例');
    const endN = LIVE_END_CASES.filter((c) => c.kind === 'end').length;
    const recN = LIVE_END_CASES.filter((c) => c.kind === 'reconnect').length;
    assert.ok(endN >= 8, '下播判据用例过少：' + endN);
    assert.ok(recN >= 5, '重连判据用例过少：' + recN);
    /* end 类用例必须都显式给 live（否则测的是其它东西） */
    let missingLive = 0;
    for (const c of LIVE_END_CASES) {
      if (c.kind === 'end' && !('live' in c)) missingLive++;
    }
    assert.strictEqual(missingLive, 0, '有 ' + missingLive + ' 条 end 用例没给 live 参数');
  });
  test('play_session: ensureMixin 会话级缓存（第二次不再打接口）', async () => {
    const w = fakePlayDeps();
    let n = 0;
    w.client.fetchWbiKeys = async () => {
      n++;
      return { ok: true, imgKey: '1'.repeat(32), subKey: '2'.repeat(32) };
    };
    const a = await ensureMixin(w);
    const b = await ensureMixin(w);
    assert.ok(/^[0-9a-f]{32}$/.test(a));
    assert.strictEqual(a, b);
    assert.strictEqual(n, 1);
  });
  test('play_session: ensureMixinResult 透传失败细节（stage/code/message）', async () => {
    const w = fakePlayDeps();
    w.client.fetchWbiKeys = async () => ({
      ok: false,
      stage: 'api',
      code: -352,
      message: '风控(-352)：签名/UA 被识别异常'
    });
    const r = await ensureMixinResult(w);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'api');
    assert.strictEqual(r.code, -352);
    assert.ok(r.message.indexOf('-352') >= 0);
  });

  // ---------------- 互动（点赞/投币/收藏）----------------
  // /x/v2/view 已下线（返回 HTML），改用 /x/web-interface/view 的 stat + 三个本人态接口。
  const actMod = await import('../src/services/bili/action.js');

  test('action: parseViewState 合并总数与本人态', () => {
    const view = {
      ok: true,
      data: { stat: { view: 10707, like: 179, coin: 16, favorite: 41, share: 10, danmaku: 3 } }
    };
    const r = actMod.parseViewState(view, { like: 1, coin: 2, favoured: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.like, 1);
    assert.strictEqual(r.coin, 2);
    assert.strictEqual(r.favorite, true);
    assert.strictEqual(r.likeCount, 179);
    assert.strictEqual(r.coinCount, 16);
    assert.strictEqual(r.favCount, 41);
    assert.strictEqual(r.viewCount, 10707);
    assert.strictEqual(r.share, 10);
  });

  test('action: parseViewState 未登录（mine=null）→ 计数仍在、本人态归零', () => {
    const view = { ok: true, data: { stat: { view: 5, like: 7, coin: 3, favorite: 2, share: 1 } } };
    const r = actMod.parseViewState(view, null);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.like, 0);
    assert.strictEqual(r.coin, 0);
    assert.strictEqual(r.favorite, false);
    // 关键回归：未登录也必须显示全站总数，否则左栏徽标全空
    assert.strictEqual(r.likeCount, 7);
    assert.strictEqual(r.coinCount, 3);
    assert.strictEqual(r.favCount, 2);
  });

  test('action: parseViewState 计数缺失/异常归一为 0', () => {
    const r = actMod.parseViewState({ ok: true, data: {} }, { like: 0, coin: 0, favoured: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.likeCount, 0);
    assert.strictEqual(r.coinCount, 0);
    assert.strictEqual(r.favCount, 0);
    assert.strictEqual(r.viewCount, 0);
  });

  test('action: parseViewState 失败透传 stage/code', () => {
    const r = actMod.parseViewState({ ok: false, stage: 'api', code: -404, message: '啥都木有' }, null);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'api');
    assert.strictEqual(r.code, -404);
  });

  test('action: parseViewState coin 钳到 0..2，like 归一到 0/1', () => {
    const view = { ok: true, data: { stat: {} } };
    assert.strictEqual(actMod.parseViewState(view, { like: 2, coin: 9 }).coin, 2);
    assert.strictEqual(actMod.parseViewState(view, { like: 2, coin: -1 }).coin, 0);
    assert.strictEqual(actMod.parseViewState(view, { like: 2 }).like, 1);
  });

  test('action: fetchViewState 并行取 view + 三个本人态接口', async () => {
    const calls = [];
    const fake = {
      request: (path, q, o) => {
        calls.push({ path, q, o });
        if (path === actMod.VIEW_URL) {
          return Promise.resolve({ ok: true, data: { stat: { like: 9, coin: 4, favorite: 2 } } });
        }
        if (path === actMod.HAS_LIKE_URL) return Promise.resolve({ ok: true, data: 1 });
        if (path === actMod.COINS_URL) return Promise.resolve({ ok: true, data: { multiply: 2 } });
        if (path === actMod.FAVOURED_URL) return Promise.resolve({ ok: true, data: { favoured: true } });
        return Promise.resolve({ ok: false, stage: 'api', code: -101 });
      }
    };
    const r = await actMod.fetchViewState(fake, 117510305224263);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.like, 1);
    assert.strictEqual(r.coin, 2);
    assert.strictEqual(r.favorite, true);
    assert.strictEqual(r.likeCount, 9);
    assert.strictEqual(calls.length, 4);
    // 本人态三接口必须带 acceptCodes:[-101,0]，否则未登录会被当硬失败
    for (const c of calls.slice(1)) {
      assert.deepStrictEqual(c.o.acceptCodes, [-101, 0]);
      assert.strictEqual(c.q.aid, 117510305224263);
    }
  });

  test('action: fetchViewState 未登录（-101）仍返回全站计数', async () => {
    const fake = {
      request: (path) => {
        if (path === actMod.VIEW_URL) {
          return Promise.resolve({ ok: true, data: { stat: { like: 179, coin: 16, favorite: 41, view: 10707 } } });
        }
        return Promise.resolve({ ok: true, code: -101, data: null });
      }
    };
    const r = await actMod.fetchViewState(fake, 1);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.like, 0);
    assert.strictEqual(r.coin, 0);
    assert.strictEqual(r.favorite, false);
    assert.strictEqual(r.likeCount, 179);
    assert.strictEqual(r.favCount, 41);
  });

  test('action: fetchViewState 缺 aid → param 失败且不发请求', async () => {
    let n = 0;
    const fake = {
      request: () => {
        n++;
        return Promise.resolve({ ok: true, data: {} });
      }
    };
    const r = await actMod.fetchViewState(fake, 0);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, 'param');
    assert.strictEqual(n, 0);
  });

  test('action: has/like 兼容数字与 {is_like} 两种形态', async () => {
    const mk = (data) => ({
      request: (path) => {
        if (path === actMod.VIEW_URL) return Promise.resolve({ ok: true, data: { stat: {} } });
        if (path === actMod.HAS_LIKE_URL) return Promise.resolve({ ok: true, data: data });
        return Promise.resolve({ ok: true, data: null });
      }
    });
    assert.strictEqual((await actMod.fetchViewState(mk(1), 1)).like, 1);
    assert.strictEqual((await actMod.fetchViewState(mk(0), 1)).like, 0);
    assert.strictEqual((await actMod.fetchViewState(mk({ is_like: true }), 1)).like, 1);
    assert.strictEqual((await actMod.fetchViewState(mk({ is_like: false }), 1)).like, 0);
  });

  test('action: setLike 取消赞必须发 like=2（不是 0）', async () => {
    const forms = [];
    const fake = {
      postForm: (url, form) => {
        forms.push({ url, form });
        return Promise.resolve({ ok: true, code: 0 });
      }
    };
    await actMod.setLike(fake, 42, true, 'tok');
    await actMod.setLike(fake, 42, false, 'tok');
    assert.ok(forms[0].form.indexOf('like=1') >= 0, forms[0].form);
    assert.ok(forms[1].form.indexOf('like=2') >= 0, forms[1].form);
    assert.ok(forms[1].form.indexOf('like=0') < 0, '取消赞不能发 0');
  });

  test('action: addCoin 参数与 select_like', async () => {
    const forms = [];
    const fake = {
      postForm: (url, form) => {
        forms.push({ url, form });
        return Promise.resolve({ ok: true, code: 0 });
      }
    };
    await actMod.addCoin(fake, 42, 2, true, 'tok');
    assert.ok(forms[0].form.indexOf('aid=42') >= 0, forms[0].form);
    assert.ok(forms[0].form.indexOf('multiply=2') >= 0, forms[0].form);
    assert.ok(forms[0].form.indexOf('select_like=1') >= 0, forms[0].form);
  });

  test('action: dealFav 必须 type=2，且 add/del 都空时 param 失败', async () => {
    const forms = [];
    const fake = {
      postForm: (url, form) => {
        forms.push({ url, form });
        return Promise.resolve({ ok: true, code: 0 });
      }
    };
    await actMod.dealFav(fake, 42, [7], [], 'tok');
    assert.ok(forms[0].form.indexOf('rid=42') >= 0, forms[0].form);
    assert.ok(forms[0].form.indexOf('type=2') >= 0, forms[0].form);
    assert.ok(forms[0].form.indexOf('add_media_ids=7') >= 0, forms[0].form);
    const before = forms.length;
    const r = await actMod.dealFav(fake, 42, [], [], 'tok');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(forms.length, before);
  });

  test('action: 写接口缺 csrf → param 失败', async () => {
    const fake = { postForm: () => Promise.resolve({ ok: true, code: 0 }) };
    assert.strictEqual((await actMod.setLike(fake, 1, true, '')).stage, 'param');
    assert.strictEqual((await actMod.addCoin(fake, 1, 1, false, '')).stage, 'param');
    assert.strictEqual((await actMod.dealFav(fake, 1, [1], [], '')).stage, 'param');
  });

  // ---------------- 主页网格：加载更多后必须整行（用户要求 m11950-3）----------------
  test('screen: trimToGridRows 尾部裁到列数整数倍', () => {
    assert.strictEqual(GRID_COLS, 5);
    // 12 → 10（裁 2）；15 不变；0/1/4 全裁掉
    assert.deepStrictEqual(trimToGridRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], GRID_COLS), {
      items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      trimmed: 2
    });
    const full = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    assert.deepStrictEqual(trimToGridRows(full, GRID_COLS), { items: full, trimmed: 0 });
    assert.deepStrictEqual(trimToGridRows([1, 2, 3, 4], GRID_COLS), { items: [], trimmed: 4 });
    assert.deepStrictEqual(trimToGridRows([], GRID_COLS), { items: [], trimmed: 0 });
    // 非数组 / 非法列数都不抛
    assert.deepStrictEqual(trimToGridRows(null, GRID_COLS), { items: [], trimmed: 0 });
    assert.deepStrictEqual(trimToGridRows([1, 2, 3, 4, 5, 6], 0).items.length, 5);
  });

  // ---------------- 播放几何（213 + 469 + 278 = 960，用户手绘稿 m11950）----------------
  test('screen: playVideoRects 16:9 居中，物理 {0,300,240,426}（真·旋转变换）', () => {
    const r = playVideoRects(640, 360);
    assert.deepStrictEqual(r.logical, { x: 234, y: 0, width: 427, height: 240 });
    assert.deepStrictEqual(r.physical, { x: 0, y: 300, width: 240, height: 426 });
    assert.strictEqual(BAR_WIDTH, 76);
    assert.strictEqual(BAR_WIDTH + r.logical.width + BAR_WIDTH, 579); // 16:9 只占 427
  });
  test('screen: 竖屏 playVideoRects → 物理竖柱（9:16 不变形）', () => {
    const r = playVideoRects(360, 640);
    assert.deepStrictEqual(r.logical, { x: 380, y: 0, width: 135, height: 240 });
    assert.deepStrictEqual(r.physical, { x: 0, y: 446, width: 240, height: 134 });
    // 比例守恒：物理 {w:240,h:134} 是逻辑 {w:135,h:240} 的转置 → h/w = 134/240 ≈ 1080/1920
    const src = 1080 / 1920;
    const out = r.physical.height / r.physical.width;
    assert.ok(Math.abs(out - src) < 0.02, 'src=' + src + ' out=' + out);
    assert.ok(isRectInsidePanel(r.physical));
  });
  test('screen: 宽比例视频必须信箱进视频区 469x240（越区溢出回归防护）', () => {
    // 历史 bug（X5 800x254）：fit box=全屏 → 比 16:9 更宽的视频按高适配得 w>列宽 →
    // 画面溢出到左栏按钮与右栏评论区（真机实测）。
    // X6 Pro 视频区逻辑 {x:64,y:0,w:448,h:240}，下方 y∈[240,266) 是进度条（26px）。
    const cases = [
      [1920, 1080], // 16:9 回归
      [1920, 800], // 2.4:1
      [1920, 817], // 2.35:1 宽银幕
      [2560, 1080], // 21:9
      [3440, 1440], // 带鱼屏
      [3840, 1080], // 32:9 极宽
      [1000, 1000] // 1:1
    ];
    for (const c of cases) {
      const r = playVideoRects(c[0], c[1]);
      const tag = c.join('x');
      const g = r.logical;
      // 1) 逻辑面必须整块落在视频区内（左右不出区、上下不出 240 高）
      assert.ok(g.x >= VIDEO_AREA.x, tag + ' 逻辑 x 越出视频区首: ' + g.x);
      assert.ok(g.x + g.width <= VIDEO_AREA.x + VIDEO_AREA.width, tag + ' 逻辑 x 越出视频区尾');
      assert.ok(g.y >= VIDEO_AREA.y, tag + ' 逻辑 y 越出视频区首: ' + g.y);
      assert.ok(g.y + g.height <= VIDEO_AREA.y + VIDEO_AREA.height, tag + ' 逻辑 y 压到进度条');
      // 2) 物理面必须落在面板的 266 宽列内（native 再加 PANEL_X_OFFSET=107）
      const p = r.physical;
      assert.ok(isRectInsidePanel(p), tag + ' 不在面板内');
      assert.ok(p.x >= 0 && p.x + p.width <= PHYSICAL.width, tag + ' 物理 x 越出列');
      // 3) **进度条安全**：进度条逻辑 y∈[240,266) → 物理 x∈[240,266)。
      //    视频物理 x 是逻辑 y 的直映，故 x+width 必须 <= 240。
      assert.ok(
        p.x + p.width <= VIDEO_AREA.height,
        tag + ' 压住进度条: 物理 x+w=' + (p.x + p.width) + ' > ' + VIDEO_AREA.height
      );
      // 4) 比例守恒（物理是逻辑的转置，宽高互换）
      const src = c[0] / c[1];
      const out = p.height / p.width;
      assert.ok(Math.abs(out - src) / src < 0.02, tag + ' 变形: src=' + src + ' out=' + out);
    }
  });

  // ---------------- 直播视频区（无进度条，469x266）----------------
  // 用户反馈 m07570-3：「直播界面不应该出现进度条」。进度条那条 26px 让给画面后，
  // KMS 平面的逻辑矩形也必须从 240 高变成 266 高，否则画面下方会留一条黑边，
  // 而 hole 的点击热区是 266 —— 用户点黑边能暂停、看着却像没画面。
  test('screen: LIVE_VIDEO_AREA 比点播高 26px（让出进度条那条）', () => {
    assert.strictEqual(LIVE_VIDEO_AREA.height, 266);
    assert.strictEqual(VIDEO_AREA.height, 240);
    assert.strictEqual(LIVE_VIDEO_AREA.height - VIDEO_AREA.height, 26);
    assert.strictEqual(LIVE_VIDEO_AREA.x, VIDEO_AREA.x);
    assert.strictEqual(LIVE_VIDEO_AREA.width, VIDEO_AREA.width);
  });

  test('screen: 直播 playVideoRects 16:9 → 逻辑 469x264、物理 {2,278,264,468}', () => {
    const live = playVideoRects(1920, 1080, LIVE_VIDEO_AREA);
    assert.deepStrictEqual(live.logical, { x: 213, y: 1, width: 469, height: 264 });
    assert.deepStrictEqual(live.physical, { x: 2, y: 278, width: 264, height: 468 });
    // 点播同源视频仍是 240 高（回归防护：不能把默认 box 也改了）
    const vod = playVideoRects(1920, 1080);
    assert.deepStrictEqual(vod.logical, { x: 234, y: 0, width: 427, height: 240 });
    assert.deepStrictEqual(vod.physical, { x: 0, y: 300, width: 240, height: 426 });
  });

  test('screen: 直播矩形填满 266 列且不越出 LIVE_VIDEO_AREA（各比例）', () => {
    const cases = [
      [1920, 1080], // 16:9
      [1280, 720], // 16:9
      [2560, 1080], // 21:9
      [3840, 1080], // 32:9 极宽
      [1000, 1000], // 1:1
      [1080, 1920] // 9:16 竖屏
    ];
    for (const c of cases) {
      const tag = c.join('x');
      const r = playVideoRects(c[0], c[1], LIVE_VIDEO_AREA);
      const g = r.logical;
      assert.ok(g.x >= LIVE_VIDEO_AREA.x, tag + ' 逻辑 x 越出视频区首: ' + g.x);
      assert.ok(g.x + g.width <= LIVE_VIDEO_AREA.x + LIVE_VIDEO_AREA.width, tag + ' 逻辑 x 越出视频区尾');
      assert.ok(g.y >= LIVE_VIDEO_AREA.y, tag + ' 逻辑 y 越出视频区首: ' + g.y);
      assert.ok(
        g.y + g.height <= LIVE_VIDEO_AREA.y + LIVE_VIDEO_AREA.height,
        tag + ' 逻辑 y 越出 266 视频区: ' + (g.y + g.height)
      );
      // 直播没有进度条，物理 x 可以一直顶到 266（点播被限制在 240）
      const p = r.physical;
      assert.ok(isRectInsidePanel(p), tag + ' 不在面板内');
      assert.ok(p.x >= 0 && p.x + p.width <= PHYSICAL.width, tag + ' 物理 x 越出列');
      assert.ok(p.x + p.width <= LIVE_VIDEO_AREA.height, tag + ' 物理 x 越出 266 视频区');
      // 比例守恒
      const src = c[0] / c[1];
      const out = p.height / p.width;
      assert.ok(Math.abs(out - src) / src < 0.02, tag + ' 变形: src=' + src + ' out=' + out);
    }
  });

  test('screen: playVideoRects 第二参缺省/传 null 时仍走点播 240 高（向后兼容）', () => {
    const a = playVideoRects(640, 360);
    assert.deepStrictEqual(playVideoRects(640, 360, null), a);
    assert.deepStrictEqual(playVideoRects(640, 360, undefined), a);
  });

  // ---------------- native 管线源码契约（player.c 是 C，单测只能查文本） ----------------
  // 这几条防的都是「改了不报错、真机上画面直接没了」的静默故障。
  const csrc = fsx.readFileSync(pathx.join(__dirname, '..', 'native', 'csrc', 'player.c'), 'utf8');

  test('native: 面板率常量是 1497/25（59.88Hz），不能写成 60/1', () => {
    // 面板实测 59.88Hz（modetest -c: #0 480x960 59.88）。写 60/1 会差 0.2%，
    // 长跑里每 ~8s 多出一帧，表现为周期性错拍。
    assert.ok(/PENBILI_PANEL_RATE\s+"1497\/25"/.test(csrc), 'PENBILI_PANEL_RATE 必须是 "1497/25"');
    assert.ok(!/PENBILI_PANEL_RATE\s+"60\/1"/.test(csrc), '不能退化成 60/1');
  });

  test('native: caps 必须是一个 argv（拆开会拼出非法 caps）', () => {
    // 历史 bug：写成 argv "video/x-raw" + "framerate=1497/25" 两个元素，
    // gst-launch 用空格拼成 `video/x-raw framerate=1497/25`，
    // caps 语法要求逗号 → `could not parse caps`，整条管线不建，
    // 真机表现是「日志里 erroneous pipeline、屏幕停在上一帧」。
    assert.ok(
      /argv\[i\+\+\] = \(char \*\)"video\/x-raw,framerate=" PENBILI_PANEL_RATE;/.test(csrc),
      'framerate caps 必须与 video/x-raw 拼在同一个字符串里'
    );
    assert.ok(
      !/argv\[i\+\+\] = \(char \*\)"video\/x-raw";[\s\S]{0,200}argv\[i\+\+\] = \(char \*\)"framerate=/.test(
        csrc
      ),
      '不允许把 video/x-raw 与 framerate= 拆成两个 argv'
    );
  });

  test('native: kmssink 两条分支都带 skip-vsync=true', () => {
    // 原子驱动下 kmssink 的 vsync 等待是双份的，60fps 内容只跑到 57.45fps
    // （8s 素材耗时 8747ms；加 skip-vsync 后 8410ms / 60.19fps）。
    // fpsdisplaysink 分支（取证用）和直连 kmssink 分支必须一致，否则
    // 「开着诊断就流畅、关掉就卡」这种幽灵问题会回来。
    const n = (csrc.match(/skip-vsync=true/g) || []).length;
    assert.ok(n >= 2, 'skip-vsync=true 应出现 >= 2 次（fps 诊断分支 + 正常分支），实际 ' + n);
  });

  test('native: 归一化有排查开关，且默认开启', () => {
    // /tmp/vp_nonorm.on 存在 → 跳过 videorate 归一（对照旧行为）。
    // 判据取反：`access(...) != 0` 才是「默认开启」。
    assert.ok(
      /access\("\/tmp\/vp_nonorm\.on", F_OK\) != 0/.test(csrc),
      '归一化开关必须是 != 0（默认开启）'
    );
  });

  test('native: fps 解析必须吞掉小数点（29.97 不能变成 97）', () => {
    // 真机致命 bug（2026-10-31）：parse_fps_line 只向前扫数字，遇到 '.' 就停，
    // 于是 `29.97 fps` 被解析成 **97**。节拍器按 97fps 排程（10.3ms/帧）喂 30fps
    // 内容 → 画面 3.2 倍速快放，drift 飙到十几秒、skip 每秒几十次。
    // 凡是 29.97 / 59.94 的稿件全中招（B站大量番剧/影视是 23.976/29.97）。
    assert.ok(
      /q\[-1\] >= '0' && q\[-1\] <= '9'\) \|\| q\[-1\] == '\.'/.test(csrc) ||
        /\|\| q\[-1\] == '\.'/.test(csrc),
      "向前扫描必须包含 '.' 分支"
    );
    assert.ok(
      /double fv = atof\(q\)/.test(csrc),
      '必须用 atof 取带小数的帧率'
    );
    assert.ok(
      /\(int\)\(fv \+ 0\.5\)/.test(csrc),
      '必须四舍五入到整数（29.97→30、59.94→60）'
    );
  });

  test('native: 暂停必须同时冻结上屏进程 gst_pid', () => {
    // 真机 bug（用户反馈）：点暂停后**音频停了、画面还在放**。
    // 根因：视频是独立进程 `gst-launch-1.0 ... kmssink`，js_pause 只给 ff_pid 和
    // aplay_pid 发 SIGSTOP，kmssink 手里还压着 FIFO 里的帧，sync=true 会按 PTS
    // 继续 page-flip 直到吐完缓冲。
    /* ⚠️ 必须匹配带参数表的完整签名：indexOf('static JSValue js_pause') 会先命中
     * js_pauseRender（第 3616 行），拿到的函数体里当然没有 gst_pid。 */
    const pauseAt = csrc.indexOf('static JSValue js_pause(JSContext');
    const resumeAt = csrc.indexOf('static JSValue js_resume(JSContext');
    assert.ok(pauseAt > 0 && resumeAt > 0, 'js_pause / js_resume 都必须存在');
    const pauseBody = csrc.slice(pauseAt, resumeAt);
    assert.ok(
      /kill\(g_rd\.gst_pid, SIGSTOP\)/.test(pauseBody),
      'js_pause 必须给 g_rd.gst_pid 发 SIGSTOP'
    );
    const resumeBody = csrc.slice(resumeAt, csrc.indexOf('static JSValue', resumeAt + 10));
    assert.ok(
      /kill\(g_rd\.gst_pid, SIGCONT\)/.test(resumeBody),
      'js_resume 必须给 g_rd.gst_pid 发 SIGCONT（与 pause 配对）'
    );
  });

  test('native: 起播定格门存在、只对拆流生效、且有排查开关', () => {
    // 修「音画载入不同时」：首帧上屏后若音频还没开写（writer_bytes==0），
    // 画面必须定格等音频，而不是按名义帧率继续往前跑。
    // 关键约束：只对 DASH 拆流（audio_input[0]）生效 —— durl 单文件里音视频同进程，
    // 冻结视频读会反压 ffmpeg，音频就永远等不到，那才是真死锁。
    assert.ok(/PENBILI_HOLD_MAX_MS/.test(csrc), '必须有定格门超时上限');
    assert.ok(
      /s->writer_bytes <= 0[\s\S]{0,200}continue;/.test(csrc),
      '定格门必须在 writer_bytes<=0 时 continue（不读新帧）'
    );
    assert.ok(
      /s->audio_input\[0\][\s\S]{0,200}writer_bytes <= 0/.test(csrc),
      '定格门必须限定 audio_input[0]（DASH 拆流），否则 durl 会死锁'
    );
    assert.ok(
      /access\("\/tmp\/vp_nohold\.on", F_OK\) != 0/.test(csrc),
      '定格门要有 /tmp/vp_nohold.on 排查开关，且默认开启'
    );
  });

  test('native: 帧率上限 videorate 仍在归一化之前（先降帧再复制）', () => {
    // 顺序错了会先复制到 60 再丢到 30，白跑一倍像素。
    const capAt = csrc.indexOf('max-rate=%d');
    const normAt = csrc.indexOf('vp_nonorm.on');
    assert.ok(capAt > 0 && normAt > 0, '两处都必须存在');
    assert.ok(capAt < normAt, 'max-rate 的 videorate 必须排在归一化之前');
  });

  test('native: 迟到帧必须可丢（max-lateness 有限值 + qos=true 成组）', () => {
    // 真机 bug（用户反馈）：暂停几秒再恢复，画面「轻微卡顿」。
    // 取证（fpsdisplaysink 逐秒 current）：稳态 59.8，恢复后第 1 秒 7.0（一帧不出），
    // 第 2 秒 418.3（一秒涌出 400+ 帧），第 3 秒才回稳态。
    // 根因：SIGSTOP 期间 GstSystemClock 仍在走，恢复后暂停期间该播的 ~360 个 buffer
    // PTS 全部过期；旧配置 max-lateness=-1（永不判迟到）+ qos=false（不向上游报）
    // 让 kmssink 把过期帧全部照单翻页。
    // 修法：max-lateness=40（一帧 33ms 的 1.2 倍）+ qos=true。
    // 实测：旧配置峰值 417.84fps；新配置峰值 61.27fps 且**稳态 dropped 0**。
    assert.ok(
      /#define PENBILI_MAX_LATENESS_MS 40/.test(csrc),
      '必须有 PENBILI_MAX_LATENESS_MS 40'
    );
    /* ⚠️ 宏必须定义在 render_start 之前：曾放在第 2196 行（render_start 在第 800 行用它），
     * 编译直接报 `use of undeclared identifier`。 */
    const defineAt = csrc.indexOf('#define PENBILI_MAX_LATENESS_MS');
    const useAt = csrc.indexOf('PENBILI_MAX_LATENESS_MS)');
    assert.ok(defineAt > 0 && useAt > 0, '宏定义与使用都必须存在');
    assert.ok(defineAt < useAt, 'PENBILI_MAX_LATENESS_MS 必须定义在使用点之前');
    assert.ok(
      /no_late \? "false" : "true"/.test(csrc),
      'qos 必须默认 true（只有 /tmp/vp_nolate.on 才回退 false）'
    );
    assert.ok(
      /access\("\/tmp\/vp_nolate\.on", F_OK\) == 0/.test(csrc),
      '要有 /tmp/vp_nolate.on 排查开关回退旧行为'
    );
  });

  test('native: seek 落点补偿（关键帧回退导致的音画错位）', () => {
    // 真机 bug（用户反馈）：拖进度条从新位置起播后音画不同步。
    // 根因：`-c:v copy` 的 `-ss` 只能落在关键帧（本机间隔 5s），音频是解码输出能精确落点。
    // 实测 `-ss 155.366`：视频首包 -0.365s、音频首包 -0.001s ⇒ 画面永久领先 365ms。
    // 修法：把 |land| 换算成帧数，直接丢弃视频前 N 帧，使首帧上屏时内容位置 == start_ms。
    assert.ok(
      /seek_skip_frames/.test(csrc),
      '必须有 seek_skip_frames 字段（要丢弃的帧数）'
    );
    assert.ok(
      /s->seek_skip_frames = \(long\)\(\(double\)\(-land\) \* \(double\)s->fps \/ 1000\.0 \+ 0\.5\)/.test(csrc),
      '必须把落点毫秒换算成帧数（四舍五入）'
    );
    assert.ok(
      /s->video_base_ms = s->start_ms \+ land/.test(csrc),
      '内容时钟基线必须同步前移，否则 position 会从关键帧算起'
    );
    assert.ok(
      /access\("\/tmp\/vp_noseekskip\.on", F_OK\) == 0/.test(csrc),
      '要有 /tmp/vp_noseekskip.on 排查开关'
    );
    /* 丢弃分支必须真的消费掉 AU 并 continue（不写 FIFO），否则等于没丢。 */
    const skipAt = csrc.indexOf('if (s->seek_skip_frames > 0) {');
    assert.ok(skipAt > 0, '必须有丢弃分支');
    const skipBody = csrc.slice(skipAt, skipAt + 1600);
    assert.ok(/au_consume\(s, au_n\)/.test(skipBody), '丢弃分支必须消费掉该 AU');
    assert.ok(/continue;/.test(skipBody), '丢弃分支必须 continue（不走上屏路径）');
    /* spawn 时必须清零，否则断流重连会白丢上一轮的帧。 */
    assert.ok(
      /s->seek_land_valid = 0;[\s\S]{0,200}s->seek_skip_frames = 0;/.test(csrc),
      'spawn_ffmpeg 必须清零落点补偿状态'
    );
  });

  /* ==================== X7 Pro 适配回归 ==================== */
  const dp = await import('../src/services/device_profile.js');

  test('device: 两档常量表 = 真机定案值，且运行时按 env 选档（一个包支持两机）', () => {
    /* 【合并 PR #5 的取舍】PR 把两档写死并设 DEFAULT_DEVICE='x7p'，理由是
     * 「用户要求删掉自适应」。但那样一个包只能跑一种机型，换机器要改源码重打包。
     * 我们的发布模型是一个包同时支持 X6/X7，所以保留 env 探测，只把 PR 的
     * 两张常量表（含 barOverlay / swScale=2）吸收进来。
     *
     * 这里守两件事：
     *   ① 两张常量表的取值就是真机定案值；
     *   ② env 可信时按 env 选档，env 不可信时按机型预设回退。 */
    const x7 = dp.buildProfile({ name: 'x7p' });
    assert.strictEqual(x7.name, 'x7p');
    assert.strictEqual(x7.cfg.width, 936);
    assert.strictEqual(x7.cfg.height, 280);
    assert.strictEqual(x7.panelXOffset, 0, 'X7 的列偏移是 0（不是 (480-280)/2=100）');
    assert.strictEqual(x7.planeId, -1, 'X7 交给 kmssink 自选平面');
    assert.strictEqual(x7.swScale, 2, 'X7 走 videoscale 竖帧档（横帧档在本机是绿幕）');
    assert.strictEqual(x7.bufScale, 100);
    assert.strictEqual(x7.physical.height, 936, '物理面板行数 = 逻辑宽度');

    /* 运行时探测：env 报 936x280 → 就是 X7 Pro */
    const byEnv = dp.buildProfile({ env: { width: 936, height: 280, model: 'X7 Pro' } });
    assert.strictEqual(byEnv.name, 'x7p', 'env 可信时必须选 X7 Pro');
    assert.strictEqual(byEnv.source, 'env');
    assert.strictEqual(byEnv.cfg.width, 936);
    assert.strictEqual(byEnv.swScale, 2);

    /* env 报面板尺寸（480x960，宽高比 0.5 < 2.2）→ 整体丢弃，回退机型预设 */
    const panelOnly = dp.buildProfile({ env: { width: 480, height: 960, model: 'X6 Pro' } });
    assert.strictEqual(panelOnly.source, 'default', '不可信的 env 必须被丢弃');
    assert.strictEqual(panelOnly.cfg.width, 960, '回退 X6 Pro 的 960x266');
    assert.strictEqual(panelOnly.cfg.height, 266);
    assert.strictEqual(panelOnly.panelXOffset, 107);

    const x6 = dp.buildProfile({ name: 'x6p' });
    assert.strictEqual(x6.name, 'x6p');
    assert.strictEqual(x6.cfg.width, 960);
    assert.strictEqual(x6.cfg.height, 266);
    assert.strictEqual(x6.panelXOffset, 107, 'X6 的 107 是 3.5.5 起验证过的硬编码');
    assert.strictEqual(x6.planeId, 76);
    assert.strictEqual(x6.swScale, 0, 'X6 保持硬件缩放');
    assert.strictEqual(x6.barOverlay, false, 'X6 没有 add-borders 兜底，控制条不许浮在画面上');
    assert.strictEqual(x7.barOverlay, true, 'X7 控制条浮在画面上（矩形不扣 32px）');
    assert.strictEqual(x6.scale, 1);
    assert.strictEqual(x6.transpose, 2);
  });

  test('device: env 探测入口必须在（一个包支持两机的前提）', () => {
    /* PR #5 删掉了 readFalconEnv，并要求它 undefined。我们保留 ——
     * app.js / index.vue / diag.vue 都靠它拿到本机真实视口。 */
    assert.strictEqual(typeof dp.readFalconEnv, 'function', 'env 探测必须保留');
    /* A/B/C/D 档位（swScale/bufScale 的手工档）确实是 PR 要删的东西：
     * 它会让「这次正常、下次变扁」，我们也不保留。 */
    assert.strictEqual(dp.RATIO_MODES, undefined, 'A/B/C/D 手工档位必须删掉');
    assert.strictEqual(dp.cycleRatioMode, undefined);
    assert.strictEqual(dp.currentRatioMode, undefined);
    /* 档位按钮也必须从自检页消失，否则用户点了没反应 */
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'diag', 'diag.vue'), 'utf8');
    assert.ok(!/onRatioTap/.test(vue), '自检页的档位按钮必须删掉');
    /* 三个入口都必须把 env 传给 buildProfile，否则等于关掉了探测 */
    const app = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'app.js'), 'utf8');
    assert.ok(/buildProfile\(\{\s*env:\s*readFalconEnv\(\)\s*\}\)/.test(app),
      'app.js 必须把 env 传给 buildProfile');
    const page = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/buildProfile\(\{\s*env:\s*readFalconEnv\(\)\s*\}\)/.test(page),
      '首页必须把 env 传给 buildProfile');
  });

  test('device: swScale 只认机型表（A/B/C/D 档位必须删掉），显式 override 仍可修', () => {
    /* 【第二十四轮】swScale 只有两个合法值：
     *   X7 = 2（videoscale 竖帧，横帧档在本机是绿幕）
     *   X6 = 0（硬件缩放，0 拷贝）
     * 以前 storage 的 bili_device_profile 能改这些值 —— 那正是"这次正常、
     * 下次变扁"的来源（第十六轮 A/C 档留下 swScale=1 → 整片绿幕）。
     * 档位机制已删（RATIO_MODES undefined），但保留「显式 override」这条
     * 运维通道（它只在用户主动往 storage 写 JSON 时才生效，不是自动档位）。 */
    const x7 = dp.buildProfile({ name: 'x7p' });
    assert.strictEqual(x7.swScale, 2, 'X7 恒为 2');
    assert.strictEqual(x7.bufScale, 100, 'bufScale 默认 100');
    assert.strictEqual(x7.panelXOffset, 0, '列偏移恒为 0');
    const x6 = dp.buildProfile({ name: 'x6p' });
    assert.strictEqual(x6.swScale, 0, 'X6 恒为硬件缩放');
    assert.strictEqual(x6.bufScale, 100);
    assert.strictEqual(x6.panelXOffset, 107);
    assert.strictEqual(x6.barOverlay, false, 'X6 控制条浮在画面上有拉伸风险，必须占位');
    assert.strictEqual(x7.barOverlay, true, 'X7 控制条浮在画面上');
  });

  test('diag: 日志页降噪 + KMS 平面几何置顶（一张截图能定案）', () => {
    /* 第五轮真机日志页被 amixer/ECHILD 刷屏刷满，OPEN rect 完全看不到。 */
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'diag', 'diag.vue'), 'utf8');
    assert.ok(/logTail\(24000\)/.test(vue), '日志读取量必须放大，否则关键行被挤出窗口');
    assert.ok(/amixer\|ECHILD\|A2DP sink/.test(vue), '必须折叠音量探测噪音');
    assert.ok(/player\.kmsProbe\(\)/.test(vue) && /\[KMS\]/.test(vue),
      '必须把 KMS 摘要里的窗口名 / dst 几何插到日志页最前面');
    assert.ok(/OPEN\|rect:\|video:\|pad-added/.test(vue), '几何关键行必须置顶');
  });

  test('native: 不对源帧做固定裁切（回到原生比例）', () => {
    /* 用户定案：「为什么要裁切，直接原生比例」。
     *
     * v5~v7 用 `videocrop left=16 right=16 top=16 bottom=16` 切掉解码帧最外圈
     * 那条绿线。它治不了本：裁多少只能猜（8/16/32 视片源而定）、裁多了砍真画面、
     * 还要在 do_open 里配"建失败去掉裁切重建"（每次起播多赔一次管线构建，
     * 用户已反馈"打开视频慢了一些"）。绿线在源帧内容里，等比缩放只会把它
     * 一起缩小，裁剪只是把可见区域往里挪，换个尺寸又从别的边露出来。
     *
     * 现在管线回到最朴素的一条：源帧等比缩到窗口，pixel-aspect-ratio 钉 1:1。
     * 以后谁再想"裁一点消绿边"，先读 docs/player-chrome.md §24.13。 */
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    assert.strictEqual(src.indexOf('videocrop left=16 right=16 top=16 bottom=16'), -1,
      '不许再对源帧做固定四边裁切');
    assert.strictEqual(src.indexOf('has_videocrop'), -1, '不许再探测/插入源帧裁切插件');
    assert.strictEqual(src.indexOf('use_vcrop'), -1, '裁切开关必须整段删除，不能留死代码');
    assert.strictEqual(src.indexOf('retry WITHOUT crop'), -1,
      '没有裁切就不该有"去裁切重建"的兜底 —— 那是起播变慢的来源');
    /* 保留的那条：缩放后比例必须钉死 1:1，不许被源 PAR 拉变形 */
    assert.ok(src.indexOf('pixel-aspect-ratio=1/1') > 0, '输出必须钉方像素');
  });

  test('播放页: 播完保留视频洞，不弹「已播完」遮挡页', () => {
    /* 用户真机截图（2026-11-14 22:25）：「视频播完之后删除这个已播完的遮挡页」。
     * 旧 holeVisible 只管 playing/paused，一进 ended 就换成 .play-idle
     * （不透明底 + 居中「已播完」），整块画面被它盖掉。
     * 现在播完继续挖洞，KMS 平面的末帧留在屏上，进度条自己会显示 02:32/02:32。 */
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const m = vue.match(/holeVisible\(\)\s*\{([\s\S]*?)\n    \},/);
    assert.ok(m, '必须能找到 holeVisible');
    const body = m[1];
    assert.ok(body.indexOf("'ended'") > 0, 'ended 必须继续挖洞，让末帧留在屏上');
    assert.ok(body.indexOf("'playing'") > 0 && body.indexOf("'paused'") > 0,
      '播放/暂停态照旧挖洞');
    /* loading / error 仍要盖住（那是真的没有画面） */
    assert.strictEqual(body.indexOf("'loading'"), -1, 'loading 不许挖洞');
    assert.strictEqual(body.indexOf("'error'"), -1, 'error 不许挖洞');
  });

  test('native: 边缘绿只在紧排 buffer 上写黑（绝不碰 VideoMeta）', () => {
    /* 演进史（改之前先读 docs/video-tearing-2026-11-29.md §8）：
     *   v1 按 YUV(0,0,0) 判色             → 0 px（挂错层/判据不对）
     *   v2 复制内侧第 8 列（clamp）        → px 全命中，绿线仍在（绿是渐变的）
     *   v3 按 w*h*3/2 整帧读写             → stride≠width 时撕裂（160 宽那种）
     *   v4 GstVideoMeta(READ|WRITE) 写黑   → 首帧后整条链路停住（写映射卡死）
     *   v5 GstVideoMeta(READ) 只问布局     → 还是停住（连只读 map 都会卡）
     *   v6（本版）不碰 VideoMeta：只处理 size 恰好 w*h*3/2 的紧排 buffer
     *
     * 2026-11-29 屏摄：绿带宽约 11 个像素，所以 EDGE_FIX=12，只改「确实是绿」的
     * 像素写成 BT.601 黑 (16,128,128)，干净的边一像素不动。
     */
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    assert.ok(src.indexOf('edge_fix_green') > 0, '必须有边缘绿修正');
    assert.ok(src.indexOf('#define EDGE_FIX 12') > 0, '环宽 12（实测绿带 11px）');
    assert.ok(src.indexOf('edge_is_green') > 0, '必须只改「确实是绿」的像素');

    /* 真机两次栽在 VideoMeta 上：连只读 map 都会让 kmssink 拿不到 buffer。
     * 这里守死——出现任何 video-meta 调用即红。 */
    const fn = src.match(/static int edge_fix_green\([\s\S]*?\n\}/);
    assert.ok(fn, '必须能找到 edge_fix_green');
    assert.strictEqual(fn[0].indexOf('gst_video_meta_map'), -1,
      '不许再调用 gst_video_meta_map（真机会卡住整条链路）');
    assert.strictEqual(fn[0].indexOf('gst_buffer_get_video_meta'), -1,
      '不许再取 VideoMeta');
    assert.strictEqual(src.indexOf('pb2_vmeta_ok'), -1, 'video-meta 探测整段必须删净');
    assert.strictEqual(src.indexOf('PB2_MAP_READ'), -1, 'MAP 常量也要删净');

    /* 布局判据只有一条：size == w*h*3/2（紧排）才动手 */
    assert.ok(fn[0].indexOf('gst_buffer_get_size(vbuf)') > 0, '必须用 buffer size 判紧排');
    assert.ok(fn[0].indexOf('bufsize != total') > 0, 'padding 布局必须跳过');
    assert.ok(src.indexOf('edge fix SKIP padded layout') > 0, '跳过必须留日志');

    /* 索引按 width（紧排前提），写 BT.601 黑 */
    assert.ok(fn[0].indexOf('(size_t)row * (size_t)w + (size_t)col') > 0, 'Y 按 width 索引');
    assert.ok(fn[0].indexOf('(size_t)(row >> 1) * (size_t)w') > 0, 'UV 按 width 索引');
    assert.ok(fn[0].indexOf('yp[yi] = 16;') > 0, 'Y 写 16');
    assert.ok(fn[0].indexOf('uv[ui] = 128;') > 0 && fn[0].indexOf('uv[ui + 1] = 128;') > 0,
      'UV 必须一起写 128（黑不只是 Y 低）');
    assert.ok(fn[0].indexOf('if (fixed > 0) gst_buffer_fill') > 0,
      '没改到像素就一个字节都不写回');
    assert.strictEqual(fn[0].indexOf('yp[yi] = yp[syi]'), -1, '不许再复制内侧像素');

    /* 弹幕那条整帧写回也必须先过同样的紧排闸门 */
    assert.ok(src.indexOf('dm: SKIP padded layout') > 0, '弹幕也要按 size 判紧排');
    assert.strictEqual(src.indexOf('dm: SKIP stride=%d != width=%d'), -1,
      '旧的 stride 闸门依赖 VideoMeta，必须换掉');

    assert.ok(src.indexOf('video: edge fix %dx%d E=%d px=%d edge0=(%d,%d,%d)') > 0,
      '首帧日志必须带判据命中的样本值');

    /* 挂载点：kmssink 本体（ghost pad 上只有源帧） */
    assert.ok(src.indexOf('on_vsink_buffer') > 0, '必须有 kmssink sink pad 上的 probe');
    assert.ok(src.indexOf('gst_element_get_static_pad(g_w.vsink_el, "sink")') > 0,
      '必须挂在内部 vsink(kmssink) 元素的 sink pad');
    const ghost = src.match(/static int on_video_buffer\([\s\S]*?\n\}/);
    assert.ok(ghost, '必须能找到 ghost pad 的 on_video_buffer');
    assert.strictEqual(ghost[0].indexOf('edge_fix_green'), -1,
      '源帧 probe 不许做边缘处理（改 640x360 没用）');
    assert.strictEqual(src.indexOf('videocrop left=16'), -1, '仍然不许裁画面');
  });

  test('native: videoscale 必须 add-borders=false（RGA 不写信箱行 = 绿条）', () => {
    /* 3.5.29 真机：宿主环境 GST_VIDEO_CONVERT_USE_RGA=1，videoscale 走 RGA；
     * add-borders 默认 true，RGA 不填信箱行 → YUV(0,0,0) → 画面两侧绿条。 */
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    const fn = src.match(/static void video_post_rate_desc\([\s\S]*?\n\}/);
    assert.ok(fn, '必须能找到 video_post_rate_desc');
    assert.ok(fn[0].indexOf('" method=lanczos add-borders=false"') > 0, '默认档必须关补边');
    assert.ok(fn[0].indexOf('? " add-borders=false"') > 0, 'bilinear 回退档也必须关补边');
    assert.strictEqual(/"[^"\n]*add-borders=true/.test(fn[0]), false, '不许在管线串里打开补边');
  });

  test('native: videoscale 后必须 identity drop-allocation（RGA 不许直接写 kmssink 的带 pitch buffer）', () => {
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    const fn = src.match(/static void video_post_rate_desc\([\s\S]*?\n\}/);
    const n = (fn[0].match(/"identity drop-allocation=true ! "/g) || []).length;
    assert.strictEqual(n, 2, '普通与 cover 两条 videoscale 路径都要挡 allocation query');
  });

  test('native: kmssink probe 不许再调 edge_fix_green（3.5.33 真机：边缘黑点）', () => {
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    const fn = src.match(/static int on_vsink_buffer\([^;]*?\{[\s\S]*?\n\}/);
    assert.ok(fn, '必须能找到 on_vsink_buffer');
    assert.strictEqual(/\bedge_fix_green\s*\(\s*pad/.test(fn[0]), false, '不许再对画面补漆');
    assert.ok(fn[0].indexOf('dm_apply(pad, vb)') > 0, '弹幕仍要挂在这里');
  });

  test('layout: X7 右列输入行与左上返回键都必须落在列内（发送键点不到 / 返回键过小）', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/class="pinput-box" :style="L\.pinBox"/.test(vue), '输入框宽度必须按右列下发');
    assert.ok(/:style="L\.pinSend" @click="onSendReply"/.test(vue), '发送键宽度必须按右列下发');
    assert.ok(/class="pback" :style="L\.pback" @click="onIbarBack"/.test(vue), '返回键尺寸必须内联下发');
    assert.ok(/class="reply-head" :style="L\.replyHead"/.test(vue) && !/margin-left: auto/.test(fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8').match(/\.reply-time \{[^}]*\}/)[0]),
      '评论时间必须在卡片内（falcon 不认 margin-left:auto）');
    assert.ok(/class="desc-box" :style="L\.rightInner" @click="onDescTap"/.test(vue), '必须有可点的「展开简介」');
    assert.ok(/onDescTap\(\) \{\s*this\.descOpen = !this\.descOpen;/.test(vue), '展开键必须真的切换 descOpen');
  });

  test('interact: 换片段必须清掉位置毛刺防护（否则进度条停在上一段）', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const seg = vue.slice(vue.indexOf('async playSegment('), vue.indexOf('clearAutoChain() {'));
    assert.ok(/this\._lastGoodPos = 0;/.test(seg), 'playSegment 必须复位 _lastGoodPos');
    assert.ok(/this\._tickPos = -1;/.test(seg), 'playSegment 必须复位 _tickPos');
  });

  test('native: SET_RECT 面板偏移必须认 0（X7 panelOffset=0 不许回退成 107）', () => {
    /* 3.5.29 真机：OPEN <0,224,272,496>，SET_RECT 后变成 <108,224,...>，
     * 平面越出 280 宽面板，只剩 172 列 → 一侧花屏竖带、画面变小。 */
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    assert.strictEqual(src.indexOf('g_w.panel_x_offset > 0 ?'), -1,
      'panel_x_offset 的合法值包含 0，不许再用 > 0 判「没传」');
    assert.ok(src.indexOf('rx += (g_w.panel_x_offset >= 0 ? g_w.panel_x_offset : PB2_PANEL_X_OFFSET)') > 0,
      'SET_RECT 必须按 >= 0 使用 OPEN 时的偏移');
  });

  test('device: X7 16 网格收边后视频平面绝不越出面板（主页竖屏稿 288x160 花屏）', async () => {
    const dp = await import(pathx.join(__dirname, '..', 'src', 'services', 'device_profile.js').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));
    const p = dp.buildProfile({ env: { width: 936, height: 280, model: 'X7Pro' } });
    const boxes = [{ x: 0, y: 0, width: 936, height: 280 }, { x: 208, y: 0, width: 498, height: 280 }];
    const srcs = [[852, 480], [480, 852], [640, 480], [1080, 1080], [1920, 816], [720, 1280]];
    for (const b of boxes) for (const [w, h] of srcs) {
      const r = dp.playVideoRectsFor(w, h, p, false, b).physical;
      assert.ok(r.x >= 0 && r.x + r.width <= p.physical.width, `${w}x${h} 横向越界 ${JSON.stringify(r)}`);
      assert.ok(r.y >= 0 && r.y + r.height <= p.physical.height, `${w}x${h} 纵向越界 ${JSON.stringify(r)}`);
      assert.strictEqual(r.height % 16, 0);
      assert.strictEqual(r.width % 16, 0, `${w}x${h} 宽 ${r.width} 不是 16 的倍数`);
      assert.ok(Math.abs((r.width / r.height) / (h / w) - 1) <= 0.03, `${w}x${h} 比例偏差过大`);
    }
  });

  test('native: 禁止再引入 videobox —— v4 真机管线协商失败、播放失败', () => {
    /* 2026-11-14 20:45 真机：v4 用 videobox 补黑，结果直接「播放失败」
     * 且退不出应用。已整段回退，16 网格重新由 JS 收（画面缩一点但能播）。
     * 这条守卫防止以后又往管线里塞未经真机验证的元素。 */
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    assert.ok(src.indexOf('"videobox"') < 0, '不许再往管线里插 videobox');
    assert.ok(src.indexOf('videobox left=') < 0, 'line 里不许出现 videobox');
    assert.ok(src.indexOf('has_videobox') < 0, '探测函数也一并删掉');
    assert.ok(/rect aligned to even x\/y\/size/.test(src), 'normalize 回到偶数对齐（v3 基线）');
    assert.ok(src.indexOf('pad_x') < 0 && src.indexOf('pad_y') < 0, 'pad 字段必须删净');
  });

  test('device: X7 各种比例的物理矩形四边都必须在 16 网格上', () => {
    /* 真机三版迭代：
     *   只对齐偶数 → 绿线原样
     *   只对齐尺寸 16 → 横屏绿线从左侧跑到上下（起点 x=12 被驱动圆整）
     *   四边全 16 → 消失
     * 尺寸不能独立取整，否则 4:3 / 21:9 会被拉变形；这里同时守比例。 */
    const p = dp.buildProfile({ name: 'x7p' });
    const box = { x: p.videoArea.x, y: 0, width: p.videoArea.width, height: 280 };
    const cases = [[1920, 1080], [1080, 1920], [2560, 1080], [1440, 1080], [720, 1280], [3840, 2160]];
    for (const [w, h] of cases) {
      const r = dp.playVideoRectsFor(w, h, p, false, box).physical;
      /* 3.5.35：尺寸守 16 网格；起点只守偶数（16 网格起点会让沉浸态偏 4px，
       * 当年的绿线真因是 RGA + add-borders，3.5.29 已除） */
      for (const k of ['width', 'height']) {
        assert.strictEqual(r[k] % 16, 0, w + 'x' + h + ' 的 ' + k + '=' + r[k] + ' 不在 16 网格');
      }
      for (const k of ['x', 'y']) {
        assert.strictEqual(r[k] % 2, 0, w + 'x' + h + ' 的 ' + k + '=' + r[k] + ' 不是偶数');
      }
      const inRatio = Math.min(w, h) / Math.max(w, h);
      const outRatio = Math.min(r.width, r.height) / Math.max(r.width, r.height);
      assert.ok(Math.abs(outRatio - inRatio) <= 0.02,
        w + 'x' + h + ' 比例失真: ' + outRatio + ' vs ' + inRatio);
    }
    /* X6 是 kmssink 硬件缩放，不参与 16 收边（否则白白缩小画面） */
    const p6 = dp.buildProfile({ name: 'x6p' });
    const r6 = dp.playVideoRectsFor(1920, 1080, p6, false, null).physical;
    /* 3.5.12：中列吃满视口高，16:9 源 → 逻辑 473x266 → 物理 266x472。
     * X6 走 kmssink 硬件缩放，**不做 16 收边**（收边只会白白缩小画面）。 */
    assert.strictEqual(r6.width, 266);
    assert.strictEqual(r6.height, 472);
    assert.notStrictEqual(r6.height % 16, 0, 'X6 不许被收边到 16 网格');
  });

  test('device: 16:9 挖洞与下发矩形严格同源（画面必须铺满洞）', () => {
    const p = dp.buildProfile({ env: { width: 936, height: 280, model: 'X7 Pro' } });
    const box = { x: 0, y: 0, width: Math.min(936 - 320, Math.round(280 * 16 / 9)), height: 280 };
    assert.strictEqual(box.width, 498);
    const r = dp.playVideoRectsFor(640, 360, p, false, box);
    assert.deepStrictEqual(r.logical, { x: 0, y: 0, width: 498, height: 280 },
      '16:9 源适配到 16:9 洞必须零黑边、起点与洞一致');
    /* 【第二十九轮补】X7 走 videoscale + 自选 overlay 平面：物理矩形的
     * 四个数必须全部落在 16 网格上（**起点也要**，否则驱动圆整后 plane
     * 末尾几行没有 buffer 写入 = YUV 0 = 绿边）。
     * 尺寸不能独立取整 —— 那会把比例拉变形，所以守「四边 16 对齐 +
     * 比例误差 <=1.2%」。 */
    for (const k of ['width', 'height']) {
      assert.strictEqual(r.physical[k] % 16, 0,
        k + ' 必须在 16 网格上: ' + JSON.stringify(r.physical));
    }
    for (const k of ['x', 'y']) {
      assert.strictEqual(r.physical[k] % 2, 0, k + ' 必须是偶数: ' + JSON.stringify(r.physical));
    }
    const ratioIn = 280 / 498;
    const ratioOut = r.physical.width / r.physical.height;
    assert.ok(Math.abs(ratioOut - ratioIn) <= 0.03,
      '比例不许被取整拉变形（16 网格最多容忍 3%）: ' + ratioOut + ' vs ' + ratioIn);
    /* 3.5.32 起宽度 64 对齐（280 → 256），高度随比例缩，居中偏移最多多出 ~25px */
    assert.ok(Math.abs(r.physical.y - (936 - 498)) <= 32, '面板行方向按逻辑宽度反算 + 对齐补偿');
    /* 不传 box 时仍是首页播放区，老调用方行为不变 */
    const home = dp.playVideoRectsFor(640, 360, p, false);
    assert.strictEqual(home.logical.x > 200, true);
  });

  test('native: videoscale 目标必须按 rotate 互换、且宽高偶数对齐', () => {
    /* 真机教训（3.5.6）：mppvideodec rotation=270 只是旋转意图，videoscale
     * 看到的仍是横向帧。把横帧直接缩到旋转后的物理竖矩形 253x450，等于把
     * 16:9 拉成 9:16 —— 用户看到「视频被压扁，不同比例压扁程度不一样」。
     * 修法：目标宽高按 rotate 互换，并与 render-rectangle 一起偶数对齐。 */
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    const body = src.slice(src.indexOf('static void video_post_rate_desc'),
                           src.indexOf('static void on_pad_added'));
    assert.ok(/g_w\.rotate == 90 \|\| g_w\.rotate == 270/.test(body),
      'videoscale 必须按 rotate 互换目标宽高');
    assert.ok(/tw = w & ~1/.test(body) && /th = h & ~1/.test(body),
      '目标宽高必须偶数对齐（NV12 要求）');
    assert.ok(/sscanf\(g_w\.rect/.test(body),
      '目标必须来自真正下发的 render-rectangle，不能用 req->w/h（SET_RECT 会改）');
    assert.ok(/normalize_video_rect\("OPEN"\)/.test(src),
      'OPEN 时必须把 rect 对齐到偶数');
    assert.ok(/normalize_video_rect\("SET_RECT"\)/.test(src),
      'SET_RECT 后也必须对齐，否则键盘避让恢复又会差 1px');
  });

  test('player: swScale=2 必须能透传到 native（免打包回退开关）', () => {
    const src = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'services', 'player.js'), 'utf8');
    const body = src.slice(src.indexOf('function deviceArgs'),
                           src.indexOf('export async function openSession'));
    assert.ok(/sw >= 1 && sw <= 3 \? sw : 0/.test(body),
      'deviceArgs 必须放行 1/2/3（2=不互换、3=bilinear 回退），否则真机上没法免打包对照');
    const jsapi = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'jsapi_player2.c'), 'utf8');
    assert.ok(/req->swScale < 1 \|\| req->swScale > 3/.test(jsapi),
      'native 解析也必须保留 1/2/3 三档');
  });

  test('player: open 的第 19~22 位必须是 swScale / bufScale / cropX / cropY', () => {
    /* native: req->swScale = argc>=19 ? arg 18 : 0；
     *         req->bufScale = argc>=20 ? arg 19 : 100。
     * JS 少传一位就会让 native 静默回落到旧几何 —— X7 上又变成一小块画面。 */
    const src = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'player.js'), 'utf8');
    const body = src.slice(src.indexOf('function deviceArgs'), src.indexOf('export async function openSession'));
    assert.ok(/panelOffset/.test(body) && /planeId/.test(body) && /swScale/.test(body) && /bufScale/.test(body),
      'deviceArgs 必须同时下发 panelOffset/planeId/swScale/bufScale');
    assert.ok(/o\.cropX/.test(body) && /o\.cropY/.test(body),
      'deviceArgs 必须下发全屏 cover 裁切量 cropX/cropY');
    const m = body.match(/return \[([\s\S]*?)\];/);
    assert.ok(m, 'deviceArgs 必须是一个数组字面量');
    // 按顶层逗号计数：intOr(...) 内部也有逗号，不能数 intOr( 也不能直接 split(',')
    let depth = 0;
    let commas = 0;
    for (const ch of m[1]) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 0) commas++;
    }
    assert.strictEqual(commas + 1, 6, 'deviceArgs 必须是 6 个元素（第 17~22 位）');
    assert.ok(/\bsw\b/.test(m[1]), '第 19 位必须来自 o.swScale 归一后的 sw 变量');
    assert.ok(/sw >= 1 && sw <= 3 \? sw : 0/.test(m[1]),
      '第 19 位必须原样透传 0/1/2/3 四档（2=不互换、3=bilinear 回退）');
    assert.ok(/buf < 50 \? 50 : buf > 400 \? 400 : buf/.test(m[1]),
      '第 20 位必须把 bufScale 钳到 50..400');
  });

  test('native: bufScale 从 open 第 20 位贯通到 videoscale 目标与 info()', () => {
    const jsapi = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'jsapi_player2.c'), 'utf8');
    assert.ok(/argc >= 20.*argv, 19, 100/.test(jsapi),
      'open 必须读第 20 位，缺省 100（X6 行为不变）');
    assert.ok(/req->bufScale < 50 \|\| req->bufScale > 400/.test(jsapi),
      'native 必须自己再钳一次，防住伪造参数');
    assert.ok(/mk_int\(ctx, "bufScale", pb2_session_buf_scale\(\)/.test(jsapi),
      'info() 必须暴露生效值供自检页核对');
    const hdr = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.h'), 'utf8');
    assert.ok(/int bufScale;/.test(hdr), 'open 请求结构必须带上 bufScale');
    const ses = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    const body = ses.slice(ses.indexOf('static void video_post_rate_desc'),
                           ses.indexOf('static void on_pad_added'));
    assert.ok(/tw \* bs/.test(body) && /th \* bs/.test(body),
      'videoscale 目标必须按 bufScale 等比放大（宽高都乘，不能只改一边）');
    assert.ok(/buf_scale >= 50 && g_w\.buf_scale <= 400/.test(body),
      '倍率必须钳制，非法值回落 100');
    assert.ok(/normalize_video_rect\("OPEN"\)/.test(ses), 'OPEN 时矩形仍要偶数对齐');
    assert.ok(/req->bufScale >= 50 && req->bufScale <= 400/.test(ses),
      'do_open 必须把请求里的倍率落到会话状态');
    /* 放大只作用于 buffer，不能改 render-rectangle，否则矩形会越出面板 */
    assert.ok(!/snprintf\(g_w\.rect[\s\S]*?buf_scale/.test(body),
      'bufScale 不许改写 render-rectangle');
  });

  /* ==================== 弹性布局（3.6.1：吃掉右侧/底部黑边） ==================== */
  const lay = await import('../src/services/layout.js');

  test('layout: X6 Pro 960x266 与 3.5.5 的硬编码逐字段相同', () => {
    const L = lay.buildLayout(960, 266);
    assert.strictEqual(L.width, 960);
    assert.strictEqual(L.height, 266);
    assert.strictEqual(L.nav, 76);
    assert.strictEqual(L.content.width, 884);
    assert.strictEqual(L.grid.cols, 5);
    assert.strictEqual(L.grid.card, 166);
    assert.strictEqual(L.grid.width, 870);
    assert.strictEqual(L.grid.thumbH, 93);
    assert.strictEqual(L.play.left, 213);
    /* 【3.5.12】中列宽按 16:9 反算（用户 m19885：视频要铺满播放区）。
     * 266 * 16/9 ≈ 472.9 → 473，右列被压到 274 但仍高于 232 的下限。 */
    assert.strictEqual(L.play.mid, 473);
    assert.strictEqual(L.play.right, 274);
    assert.strictEqual(L.play.left + L.play.mid + L.play.right, 960);
    /* 中列**整列都是画面**（seekH 恒 0、不再从画面里扣一条控制条）。
     * 【3.5.32】进度条从右列顶部搬到左列（用户 m02342-1：要在播放键/±10s/
     * 字幕那一排的正上方），所以 barH 从右列预算挪进左列预算：
     * 左列自顶向下 = 进度条 30 + 信息卡 128 + 控制条 34 + 按钮区 74 = 266。
     * 信息卡从 158 缩到 128 是这次唯一的净损失 —— 简介已搬去右列（m02342-2），
     * 左列不再需要 38px 的简介滚动区。 */
    assert.strictEqual(L.play.videoH, 266);
    assert.strictEqual(L.play.seekH, 0);
    assert.strictEqual(L.play.barH, 30);
    assert.strictEqual(L.play.ctrlH, 34);
    assert.strictEqual(L.play.infoH, 128);
    assert.strictEqual(L.play.btnsH, 74);
    /* 左列四段必须严格吃掉视口高 —— 少一段就会在底部留黑，多一段就把
     * 按钮区顶出屏幕（.pleft 是 column 且不滚）。 */
    assert.strictEqual(L.play.barH + L.play.infoH + L.play.ctrlH + L.play.btnsH, 266);
    /* 右列现在只有评论体 + 输入框两段（进度条搬走了）。 */
    assert.strictEqual(L.play.rightBodyH, 240);
    assert.strictEqual(L.play.rightInputH, 26);
    assert.strictEqual(L.play.rightBodyH + L.play.rightInputH, 266);
    /* 轨道宽仍按「进度条所在列」算：现在它在左列，所以是 left - 16。 */
    assert.strictEqual(L.play.seekTrackW, 197);
    assert.strictEqual(L.article.bodyW, 896);
    assert.strictEqual(L.article.coverW, 880);
  });

  test('layout: X7 Pro 936x280 填满视口（三列和 = 936，两段高和 = 280）', () => {
    const L = lay.buildLayout(936, 280);
    assert.strictEqual(L.play.left + L.play.mid + L.play.right, 936);
    assert.strictEqual(L.play.videoH + L.play.seekH, 280);
    /* 【3.5.32】左列自顶向下：进度条 / 信息卡 / 控制条 / 按钮区，四段恒等。 */
    assert.strictEqual(L.play.barH + L.play.infoH + L.play.ctrlH + L.play.btnsH, 280);
    /* 右列只剩评论体 + 输入框，两段仍要正好吃掉视口高。 */
    assert.strictEqual(L.play.rightBodyH + L.play.rightInputH, 280);
    assert.ok(L.play.barH > 0, '左列进度条必须有高度');
    // 首页网格：5 列必须真正塞进内容区（这是「右侧 184px 黑边」的根因）
    assert.strictEqual(L.grid.cols, 5);
    assert.ok(L.grid.padLeft + L.grid.width <= L.content.width,
      '网格 ' + L.grid.width + ' 超出内容区 ' + L.content.width);
    assert.ok(L.content.width - L.grid.padLeft - L.grid.width < L.grid.card,
      '网格右侧不该再空出半列以上');
  });

  test('layout: 任意常见视口都不越界、不留半列黑边', () => {
    for (const [w, h] of [[960, 266], [936, 280], [960, 280], [1024, 300], [800, 260]]) {
      const L = lay.buildLayout(w, h);
      assert.ok(L.grid.padLeft + L.grid.width <= L.content.width + 1, w + 'x' + h + ' 网格越界');
      assert.strictEqual(L.play.left + L.play.mid + L.play.right, w);
      assert.strictEqual(L.play.videoH + L.play.seekH, h);
      assert.ok(L.play.videoW > 100 && L.play.videoH > 80);
    }
  });

  test('layout: 播放页挖洞尺寸与 native 视频区完全一致', () => {
    for (const [w, h, nm] of [[960, 266, 'x6p'], [936, 280, 'x7p']]) {
      const p = dp.buildProfile({ name: nm });
      const L = lay.buildLayout(w, h);
      assert.strictEqual(p.videoArea.x, L.play.left);
      assert.strictEqual(p.videoArea.width, L.play.videoW);
      assert.strictEqual(p.videoArea.height, L.play.videoH);
      assert.strictEqual(p.videoArea.height + L.play.seekH, h);
      /* 物理换算的基准必须与本机视口一致：X7 的面板行是 936 而不是 960。
       * 这两个值一旦写死成 960，视频平面就会相对挖洞整体偏移（真机表现为
       * 「画面贴在底部、上下被裁」）。 */
      assert.strictEqual(p.logical.width, w);
      assert.strictEqual(p.physical.height, w);
    }
  });

  test('probe: 自检页用自己的 16:9 洞算矩形（防止回退到首页/X6 常量）', () => {
    /* 真机教训（两次）：① 自检页曾经调用 screen.js 的 probeVideoRects
     * （X6 的 469x240），X7 上打出 `out=240x427`；② 后来改成
     * playVideoRectsFor 却仍借首页播放区（x=208 起、457x253），而自检页
     * 的洞是左侧整块 584x280 —— 画面偏在洞外、还小一圈，四档都占不满。
     * 现在洞按 16:9 定宽，并由页面把自己的洞传给 probe。 */
    const src = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'bili', 'probe.js'), 'utf8');
    assert.ok(!/probeVideoRects\s*\(/.test(src), 'probe.js 又用回了 X6 的 probeVideoRects');
    assert.ok(/playVideoRectsFor/.test(src), 'probe.js 必须用 playVideoRectsFor 算矩形');
    assert.ok(/c\.videoBox/.test(src), 'probe.js 必须用页面传进来的挖洞区，不能借首页播放区');
    assert.ok(/panelOffset:/.test(src), 'probe.js 必须下发 panelOffset');
    assert.ok(/planeId:/.test(src), 'probe.js 必须下发 planeId');
    assert.ok(/bufScale:/.test(src), 'probe.js 必须下发 bufScale');
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'diag', 'diag.vue'), 'utf8');
    assert.ok(/videoBox: this\.videoBox/.test(vue), '自检页必须把自己的洞传给 probe');
    assert.ok(/16\) \/ 9|16 \/ 9/.test(vue), '自检页洞必须是 16:9');
  });

  test('device: X6 Pro 新几何函数与旧 playVideoRects 逐字段相同', () => {
    const p = dp.buildProfile({ name: 'x6p' });
    for (const c of [[640, 360], [1920, 1080], [360, 640], [1280, 720]]) {
      /* 点播盒子高度跟着控制条走（3.5.6 第九轮 26→30 → 236），不再写死 240；
       * 这里守的是"新旧两套换算对同一个盒子结果完全相同"。 */
      const vod = { x: p.videoArea.x, y: p.videoArea.y, width: p.videoArea.width, height: p.videoArea.height };
      assert.deepStrictEqual(dp.playVideoRectsFor(c[0], c[1], p, false), playVideoRects(c[0], c[1], vod));
      /* 直播盒也走 profile（3.5.12 起点播/直播在中列上完全同框），这里比的
       * 仍是「screen.js 的数学模型」与「device_profile 的装箱」两条独立路径。 */
      assert.deepStrictEqual(
        dp.playVideoRectsFor(c[0], c[1], p, true),
        playVideoRects(c[0], c[1], p.liveVideoArea)
      );
    }
  });

  test('device: X7 Pro 各种画幅的矩形不越出 280 列 / 936 行', () => {
    const p = dp.buildProfile({ env: { width: 936, height: 280, model: '' } });
    for (const c of [[640, 360], [1920, 1080], [360, 640], [2560, 1080], [720, 1280]]) {
      for (const live of [false, true]) {
        const r = dp.playVideoRectsFor(c[0], c[1], p, live).physical;
        /* 【v5】竖屏为了放大到 288x160，允许超出 280 列最多 8px（画面内容压在
         * 相邻列边缘上，换来 25% 的画幅）；再多就是算错了。 */
        assert.ok(r.x >= 0 && r.x + r.width <= p.cfg.height + 8,
          'x 越界 ' + c + ' live=' + live + ' -> ' + JSON.stringify(r));
        assert.ok(r.y >= 0 && r.y + r.height <= p.physical.height,
          'y 越界 ' + c + ' live=' + live + ' -> ' + JSON.stringify(r));
        assert.ok(r.width > 0 && r.height > 0);
      }
    }
  });

  /* ==================== 播放控件几何（play_chrome） ==================== */
  const pc = await import('../src/services/play_chrome.js');

  test('play_chrome: 四段恒等（顶栏/视频/字幕/控制条）与拥挤时的压缩顺序', () => {
    /* 第十四轮：字幕带是单行 18（顶栏已删，字幕回到独立带子）。
     * 这里测的是 planBands 的分段能力本身，不传 ccH 就用默认值。 */
    const a = pc.planBands({ totalH: 280, chrome: true, cc: true, barH: 26, topH: 18 });
    assert.strictEqual(a.top, 18);
    assert.strictEqual(a.cc, pc.CC_BAND_H);
    assert.strictEqual(a.cc, 18);
    assert.strictEqual(a.bar, 26);
    assert.strictEqual(a.video, 218);
    assert.strictEqual(a.top + a.video + a.cc + a.bar, 280, '四段之和必须恒等于视口高');

    /* 收起控件：顶栏与控制条归零，视频洞吃掉这两段，字幕带留在最底部
     * （= 控制条原来的位置）—— 用户要求的「隐藏后字幕下移」。 */
    const b = pc.planBands({ totalH: 280, chrome: false, cc: true, barH: 26 });
    assert.strictEqual(b.top, 0);
    assert.strictEqual(b.bar, 0);
    assert.strictEqual(b.cc, 18);
    assert.strictEqual(b.video, 262);
    assert.strictEqual(b.top + b.video + b.cc + b.bar, 280);

    /* 再点一次（控件出现）：字幕带上移，视频洞让出顶栏与控制条 */
    const b2 = pc.planBands({ totalH: 280, chrome: true, cc: true, barH: 26 });
    assert.ok(b2.video < b.video && b2.cc === b.cc, '展开控件只让画面变小，字幕带高度不变');

    /* 直播：没有控件也没有字幕带，整列都是画面 */
    const c = pc.planBands({ totalH: 280, live: true, cc: true, chrome: true });
    assert.deepStrictEqual([c.top, c.cc, c.bar, c.video], [0, 0, 0, 280]);

    /* 极小视口：先压字幕带，再压顶栏，控制条最后才让（唯一操作入口） */
    const d = pc.planBands({ totalH: 130, chrome: true, cc: true, barH: 26, topH: 18 });
    assert.strictEqual(d.video, 80);
    assert.strictEqual(d.bar, 26, '控制条最后才让');
    assert.strictEqual(d.cc, 6, '先压字幕带');
    assert.strictEqual(d.top, 18);
    const e = pc.planBands({ totalH: 110, chrome: true, cc: true, barH: 26, topH: 18 });
    assert.strictEqual(e.cc, 0);
    assert.strictEqual(e.top, 4);
    assert.strictEqual(e.video, 80);
    assert.strictEqual(e.top + e.video + e.cc + e.bar, 110);
  });

  test('play_chrome: bandBox 只扣字幕带，不扣控制条（控制条浮在画面上）', () => {
    /* 【第二十四轮】参考系统播放器的 bottom-bar 浮在画面上，视频矩形不因
     * 控制条而缩短。这条断言守的就是"bar 参数不再参与扣减"。 */
    const box = pc.bandBox({ x: 10, y: 0, width: 457, height: 280 }, { top: 18, cc: 28, bar: 26 });
    assert.deepStrictEqual(box, { x: 10, y: 18, width: 457, height: 234 },
      '只扣 top(18) 和 cc(28)，bar(26) 不许扣');
    const withBar = pc.bandBox({ x: 10, y: 0, width: 457, height: 280 }, { top: 0, cc: 0, bar: 32 });
    assert.deepStrictEqual(withBar, { x: 10, y: 0, width: 457, height: 280 },
      '没有字幕时视频矩形就是中列全高（底部交给控制条覆盖）');
    const full = pc.bandBox({ x: 10, y: 0, width: 457, height: 280 }, { top: 0, cc: 0, bar: 0 });
    assert.deepStrictEqual(full, { x: 10, y: 0, width: 457, height: 280 });
    const tiny = pc.bandBox({ x: 0, y: 0, width: 400, height: 120 }, { top: 40, cc: 40, bar: 40 });
    assert.strictEqual(tiny.height, pc.CHROME_MIN_VIDEO, '再挤也不许压到 80 以下');
    /* 与 device_profile 串起来：盒子变小 → 物理矩形等比变小，且仍在面板内 */
    const p = dp.buildProfile({});
    const big = dp.playFrameFor(p, false, null);
    const small = dp.playFrameFor(p, false, box);
    assert.ok(small.physical.width < big.physical.width, '画面必须跟着盒子一起缩小');
    assert.ok(small.physical.y > big.physical.y, '顶栏让位后矩形整体下移');
  });

  test('play_chrome: 与 layout.js 串起来后四段仍恒等于视口高（X6/X7）', () => {
    const cases = [[960, 266], [936, 280]];
    for (let i = 0; i < cases.length; i++) {
      const w = cases[i][0];
      const h = cases[i][1];
      const num = lay.layoutStyles(lay.buildLayout(w, h)).num;
      assert.strictEqual(num.seekH, 0, '中列已没有控制条段（进度条搬去右列）');
      assert.ok(num.barH > 0, 'num.barH 必须存在（右列顶部常驻进度条）');
      const b = pc.planBands({
        totalH: num.height, chrome: true, cc: true,
        barH: 0, topH: 0, ccH: pc.CC_BAND_H
      });
      assert.strictEqual(b.top + b.video + b.cc + b.bar, h, w + 'x' + h + ' 四段必须等于视口高');
      assert.ok(b.video > 100, '正常视口下画面不能被挤没');
      /* 【3.5.12】中列只剩一个盒子：视频洞。native 矩形与洞逐像素同源 ——
       * 不再有"平面多画一条控制条、被半透明条盖住"的旧几何。 */
      const box = pc.bandBox({ x: 0, y: 0, width: num.videoW, height: num.height }, b);
      assert.strictEqual(box.height, b.video, '视频矩形 = 洞（没有控制条要盖了）');
      assert.strictEqual(box.y, b.top);
      assert.strictEqual(box.y + box.height + b.cc, h, '视频矩形 + 字幕带必须铺到中列底部');
    }
  });

  test('play_chrome: 控制条槽位守恒与轨道命中比例', () => {    const m = pc.barMetrics(469, { cc: true });
    assert.strictEqual(m.pad * 2 + m.play + m.time * 2 + m.cc + m.track + pc.BAR_GAP * 4, 469);
    assert.ok(m.track > 200 && m.track < 469);
    const n = pc.barMetrics(469, { cc: false });
    assert.ok(n.track > m.track, '没有字幕键时轨道更宽');
    assert.strictEqual(n.pad * 2 + n.play + n.time * 2 + n.track + pc.BAR_GAP * 3, 469);
    /* 第十四轮：控制条多了 ±10s（普通态 8 个槽位、全屏态再加返回 = 9 个）。
     * 宽度守恒必须把它们算进来 —— CSS 里每个子元素都有自己的 width + margin-left，
     * 少算一格就是「末尾全屏键被挤出可视区」那类事故。 */
    const p2 = pc.barMetrics(457, { cc: true, fs: true, step: 2 });
    assert.strictEqual(
      p2.pad * 2 + p2.play + p2.time * 2 + p2.cc + p2.fs + p2.track +
        p2.steps * p2.step + pc.BAR_GAP * 7, 457,
      '普通态 8 槽位 + 7 间距必须正好等于中列宽 457');
    const p3 = pc.barMetrics(936, { cc: true, fs: true, back: true, step: 2 });
    assert.strictEqual(
      p3.pad * 2 + p3.play + p3.time * 2 + p3.cc + p3.fs + p3.back + p3.track +
        p3.steps * p3.step + pc.BAR_GAP * 8, 936,
      '全屏态 9 槽位 + 8 间距必须正好等于视口宽 936');
    assert.strictEqual(pc.trackRatioFromX(0, m.track), 0);
    assert.strictEqual(pc.trackRatioFromX(m.track, m.track), 1);
    assert.strictEqual(pc.trackRatioFromX(m.track * 2, m.track), 1, '快速拖动跑出轨道要钳住');
    assert.strictEqual(pc.trackRatioFromX(-30, m.track), 0);
    assert.strictEqual(pc.trackRatioFromX(m.track / 2, m.track), 0.5);
    assert.strictEqual(pc.trackRatioFromX(NaN, m.track), null, '非数字触摸要能被忽略');
    assert.ok(pc.barMetrics(200, { cc: true }).track >= 40, '窄列也要留出可点的轨道');
  });

  test('play_chrome: 原生 seekbar 的刻度换算（0..1000 ⇄ 毫秒）', () => {
    /* 换掉 DOM 进度条之后，滑块位置只有两个来源：控件给的 0..1000 整数，
     * 以及页面每秒一次轮询出来的毫秒位置。两边刻度必须严格互逆，
     * 否则会出现「拖到 60% 松手、滑块又跳回 55%」这种看起来像丢帧的假象。 */
    assert.strictEqual(pc.SEEK_BAR_MAX, 1000);
    assert.strictEqual(pc.SEEK_TRACK_PX, 4);
    assert.strictEqual(pc.SEEK_HANDLE_PX, 12);
    assert.strictEqual(pc.SEEK_ACTIVE_COLOR, '#FF6699');
    assert.strictEqual(pc.SEEK_TRACK_COLOR, 'rgba(255,255,255,0.30)');
    assert.strictEqual(pc.SEEK_HANDLE_COLOR, '#FFFFFF');

    /* 毫秒 → value：两端必须落在 0 / 1000 上，中间单调。 */
    assert.strictEqual(pc.seekValueFromMs(0, 10000), 0);
    assert.strictEqual(pc.seekValueFromMs(5000, 10000), 500);
    assert.strictEqual(pc.seekValueFromMs(10000, 10000), 1000);
    assert.strictEqual(pc.seekValueFromMs(12000, 10000), 1000, '越过末尾要钳住');
    assert.strictEqual(pc.seekValueFromMs(-500, 10000), 0, '负数按 0');
    assert.strictEqual(pc.seekValueFromMs(3000, 0), 0, '时长未知（直播）不发 NaN');
    assert.strictEqual(pc.seekValueFromMs(NaN, 10000), 0);
    assert.ok(Number.isInteger(pc.seekValueFromMs(3333, 10000)), 'value 必须是整数');

    /* value → 比例：控件可能给字符串，非数字要被忽略（返回 null）。 */
    assert.strictEqual(pc.seekRatioFromValue(0), 0);
    assert.strictEqual(pc.seekRatioFromValue(1000), 1);
    assert.strictEqual(pc.seekRatioFromValue(500), 0.5);
    assert.strictEqual(pc.seekRatioFromValue('250'), 0.25, '字符串参数也要认');
    assert.strictEqual(pc.seekRatioFromValue(1500), 1, '越界钳到 1');
    assert.strictEqual(pc.seekRatioFromValue(-10), 0, '负值钳到 0');
    assert.strictEqual(pc.seekRatioFromValue(NaN), null);
    assert.strictEqual(pc.seekRatioFromValue(undefined), null);
    assert.strictEqual(pc.seekRatioFromValue(500, 500), 1, 'max 可为调用方覆盖');

    /* 真机回调不是裸数字，是 WX 风格的合成事件对象（2026-11-22 X6 Pro 实测）：
     *   {"detail":{"lvalue":0,"value":46},"type":"changing"}
     *   {"detail":{"lvalue":0,"value":1000},"type":"change"}
     * 早期实现直接 Number(参数) → NaN → 每个回调都被当非法值丢掉，
     * 真机现象是「滑块被手指拖走、松手又弹回原位，一行 seek 都不下发」。 */
    assert.strictEqual(pc.seekValueOf({ detail: { lvalue: 0, value: 452 }, type: 'changing' }), 452);
    assert.strictEqual(pc.seekValueOf({ detail: { lvalue: 0, value: 1000 }, type: 'change' }), 1000);
    assert.strictEqual(pc.seekValueOf({ value: 700 }), 700, '不带 detail 的变体也要认');
    assert.strictEqual(pc.seekValueOf({ detail: { value: '250' } }), 250, 'detail 里是字符串也要认');
    assert.strictEqual(pc.seekRatioFromValue({ detail: { value: 500 } }), 0.5, '事件对象要能一路算到比例');
    assert.strictEqual(pc.seekRatioFromValue({ detail: { value: 500 } }, 500), 1, '事件对象 + 自定义 max');
    assert.strictEqual(pc.seekValueOf(null), null);
    assert.strictEqual(pc.seekValueOf({}), null);
    assert.strictEqual(pc.seekValueOf({ detail: {} }), null);
    assert.strictEqual(pc.seekValueOf({ a: 1 }), null);

    /* 往返：拖动落点写回 value 之后再读回来，偏差不超过一格（1/1000）。 */
    for (const ms of [0, 1, 999, 5000, 9999, 10000]) {
      const v = pc.seekValueFromMs(ms, 10000);
      const back = pc.seekRatioFromValue(v);
      assert.ok(Math.abs(back - ms / 10000) <= 0.001, '往返偏差过大: ' + ms + ' → ' + back);
    }
  });

  /* 【第十九轮】全屏四块：左黑边 | 视频列 | 间隙 | 面板。
   * 这四个宽度是 DOM（.fs-pad / .pmid / .fs-panel）和 native 矩形共用的唯一来源，
   * 必须满足「和 === 视口宽」且「互不重叠」——第十五~十八轮的 UI 错乱就是
   * 这里靠 flex-grow + 动态 flex-direction，真机上方向没切、面板被挤出屏幕。 */
  /* 【第十九轮】全屏 = 用新矩形重开一路流。
   * 运行期改 render-rectangle 在 X7 上不可靠（videoscale 的 caps 建管线时定死），
   * 真机表现就是「进出全屏后画面被压扁」。重开走 OPEN，caps 从第一帧就正确。 */
  test('play_session: reopenSession 复用 open 参数、只换矩形与起点', async () => {
    const ps = await import('../src/services/play_session.js');
    const rect0 = { x: 100, y: 274, width: 253, height: 450 };
    const openArgs = {
      input: 'https://example.com/v.m4s', input2: 'https://example.com/a.m4s',
      durationMs: 60000, fps: 30, audio: true, transpose: 2, rect: rect0,
      panelOffset: 100, planeId: -1, swScale: 2, bufScale: 100,
      audioDevice: '', userAgent: 'UA', referer: 'https://bilibili.com',
      fpsCap: 30, isLive: false
    };
    let opened = null;
    let closed = 0;
    const ctx = {
      player: {
        stop: async () => { closed++; return { ok: true }; },
        release: async () => ({ ok: true }),
        openSession: async (o) => {
          opened = o;
          return { ok: true, outWidth: 1920, outHeight: 1080, fps: 30 };
        }
      }
    };
    const session = { openArgs: openArgs, rectPhysical: rect0 };
    const next = { x: 0, y: 243, width: 280, height: 498 };
    const r = await ps.reopenSession(ctx, session, 42500, next);
    assert.ok(r.ok, '重开必须成功');
    assert.strictEqual(closed >= 1, true, '重开前必须先 close（native 有 PLAYER_ALREADY_RUNNING）');
    assert.strictEqual(opened.startMs, 42500, '必须从当前位置续播，不能从头开始');
    assert.deepStrictEqual(opened.rect, next, '矩形必须换成新布局的');
    assert.strictEqual(opened.input, openArgs.input, 'URL 复用，不重新取流');
    assert.strictEqual(opened.input2, openArgs.input2, '音轨复用');
    assert.strictEqual(opened.swScale, 2, '设备参数复用');
    assert.deepStrictEqual(session.rectPhysical, next, '会话里的矩形要跟着更新（键盘避让会用）');

    /* 没有 open 参数（取流中的占位会话）必须明确失败，不能静默当成功 */
    const bad = await ps.reopenSession(ctx, {}, 0, next);
    assert.strictEqual(bad.ok, false);

    /* open 失败要带出错误码，调用方据此回滚 */
    const ctx2 = {
      player: {
        stop: async () => ({ ok: true }),
        release: async () => ({ ok: true }),
        openSession: async () => ({ ok: false, code: 'PLAYER_BAD_RECT', error: 'x' })
      }
    };
    const r2 = await ps.reopenSession(ctx2, { openArgs: openArgs }, 0, next);
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.code, 'PLAYER_BAD_RECT');
  });

  test('页面接线: 退后台关会话、回前台重开（绝不用 setVideoRect 改矩形）', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 真机反馈：「上滑打开状态栏 → 随便打开一个界面 → 回退视频以后就变扁了」。
     * 根因是上一版 onHide 用 setVideoRect(0,0,1,1) 藏平面、onShow 再 setVideoRect
     * 改回来 —— 两次都是**运行期改矩形**，videoscale 的 caps 只能靠重建管线去追，
     * 追不上画面就被压扁。
     *
     * 现在：onHide 直接关会话（用户最初的要求就是"打开状态栏时关闭视频"），
     * onShow 用 openArgs + 当前矩形重开一路 —— caps 与矩形从第一帧就一致。 */
    assert.ok(/onHide[\s\S]{0,1200}this\.hideForBackground\('onHide'\)/.test(vue),
      'onHide 必须走 hideForBackground');
    assert.ok(/onShow[\s\S]{0,600}this\.reopenForForeground\('onShow'\)/.test(vue),
      'onShow 必须走 reopenForForeground（且要在恢复播放之前）');
    assert.ok(/hideForBackground\(where\)[\s\S]{0,900}closeSession\(/.test(vue),
      '退后台必须真的关闭会话');
    assert.ok(/reopenForForeground\(where\)[\s\S]{0,1400}reopenSession\(/.test(vue),
      '回前台必须用 reopenSession 重开（不是 setVideoRect）');
    /* 两条老路径必须彻底消失：它们就是"变扁"的来源 */
    assert.ok(!/hideVideoPlane|restoreVideoPlane/.test(vue),
      '旧的"藏成 1x1 再恢复"必须删干净');
    /* 注意：评论输入法那条路径（input.open 前把平面藏成 1x1）暂时保留 ——
     * 输入法必须遮住视频，否则输入框看不见。它也是"改矩形"，但只在用户
     * 主动发评论时发生，与本次真机反馈的前后台路径不同，单独留观察。 */
  });

  test('沉浸态: 纯 UI 换装 + 互斥独立 v-if + 不透明清屏（3.5.13 起全屏下线）', () => {
    /* 【3.5.13】用户 m20514：主播放界面已经填满，全屏按钮与整块面板全部拆掉。
     * 现在的沉浸态是 ui.side —— 点画面把左右两列换成不透明黑占位，再点一次回来。
     *
     * 两条历史教训仍然有效：
     *   第二十八轮：falcon 对跨 <div>/<template> 的 v-else-if / v-else 链接不住，
     *               四条分支必须写显式互斥的独立 v-if（真机上全屏态时评论区
     *               v-else 照样渲染，和面板叠成一团）。
     *   第二十六轮：falcon 不主动清屏，透明占位擦不掉上一屏像素，必须不透明黑。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');

    // ① 左列 / 右栏一律用显式互斥的独立 v-if，不许再有跨标签 v-else 链
    assert.ok(/<template v-if="!ui\.side">/.test(vue), '左列信息栏必须是独立 v-if');
    assert.ok(/<template v-if="!ui\.side && interact\.visible">/.test(vue), '互动分支独立');
    assert.ok(/<template v-if="!ui\.side && !interact\.visible && favOverlay">/.test(vue), '收藏夹分支独立');
    assert.ok(/<template v-if="!ui\.side && !interact\.visible && !favOverlay">/.test(vue), '评论区分支独立');
    assert.ok(!/<template v-else-if="interact\.visible">/.test(vue), '不许退回 v-else-if 链');
    assert.ok(!/<template v-else-if="favOverlay">/.test(vue), '不许退回 v-else-if 链');
    assert.ok(!/<!-- 评论区（默认） -->\s*<template v-else>/.test(vue), '评论区不许用 v-else');
    assert.ok(/<div v-if="ui\.side" class="pside-fill"/.test(vue), '沉浸占位必须是独立 v-if');

    // ② 占位必须真的画不透明黑（透明 = 残留 = 错乱）；全屏那三组样式要删干净
    assert.ok(/\.pside-fill\s*\{[\s\S]{0,200}background-color:\s*#000000/.test(less),
      '.pside-fill 必须不透明黑底');
    assert.ok(!/\.pleft-fs\s*\{/.test(less) && !/\.fsp\s*\{/.test(less) && !/\.fs-clear\s*\{/.test(less),
      '全屏面板样式必须删干净（3.5.13 下线，留着就是死代码）');
    assert.ok(!/leftColStyle|rightColStyle/.test(vue), '不许再用内联透明覆盖容器底色');

    // ③ 沉浸态只平移不改尺寸：不重开流、不 cover、不参与分段几何
    const sideSeg = vue.slice(vue.indexOf('setSide(next)'), vue.indexOf('onTopBack()'));
    assert.ok(/applyVideoGeometry\(on \? 'side-on' : 'side-off'\)/.test(sideSeg),
      '进/出沉浸都要下发矩形（否则画面停在原来位置）');
    assert.ok(!/await reopenSession\(/.test(sideSeg), '沉浸切换不许重开流（那条路径真机没生效）');
    assert.ok(/full: false/.test(vue), 'bands() 的 full 恒 false（沉浸不改中列分段）');
    assert.ok(/full: this\.ui\.side === true/.test(vue), 'bandPx 的 full 必须跟着 ui.side');
    const rectSeg = vue.slice(vue.indexOf('async buildVideoRect'), vue.indexOf('async applyVideoGeometry'));
    assert.ok(!/coverFrameFor/.test(rectSeg) && !/playFull/.test(rectSeg), '矩形计算里不许出现全屏/cover');
    /* 【3.6.9】沉浸态**不再**换盒子：中列在沉浸态并没有动，换成视口等于把画面
     * 相对字幕带/控制条整体平移（真机「进入沉浸后播放器整体右移」）。 */
    assert.ok(!/ui\.side === true[\s\S]{0,120}p\.logical\.width/.test(rectSeg),
      '沉浸态不许再把信箱盒子换成整个视口：中列没动，换盒子就是整体偏移');
    assert.ok(/width: p\.videoArea\.width/.test(rectSeg),
      '两种状态必须共用中列盒子（进出沉浸一次 native 调用都不发）');
    const ps = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'services', 'play_session.js'), 'utf8');
    assert.ok(!/const areaBox = band\.full/.test(ps),
      '起播矩形不许再认沉浸态（否则起播时开关侧栏画面会跳 4~10px）');
    assert.ok(/const areaBox = \{[\s\S]{0,200}profile\.videoArea\.width/.test(ps),
      '起播与页面 buildVideoRect 必须共用同一个中列盒子');

    // ④ 全屏彻底消失：中列不再让位、进度条在右列常驻
    assert.ok(!/bar-hole/.test(vue), '中列不许再有底部控制条 / hole');
    assert.ok(!/playFull/.test(vue), 'playFull 必须彻底消失（连注释都不许留）');
    assert.ok(!/class="fsp/.test(vue) && !/fsPanel/.test(vue) && !/setFullscreen/.test(vue),
      '全屏面板 / 尺寸计算 / 状态机全部下线');
    assert.ok(/<div v-if="!isLivePlay" class="pright-bar"/.test(vue), '进度条仍然常驻右列顶部');
  });

  test('device: coverFrameFor 计算正确（能力保留，第二十八轮起全屏不再启用）', () => {
    const p = dp.buildProfile({ name: 'x7p' });
    const box = { x: 0, y: 0, width: p.cfg.width, height: p.cfg.height };
    const c = dp.coverFrameFor(1920, 1080, p, box);
    /* 全屏 cover 已不启用（§21），函数只作能力保留。矩形会被 v3 的 16 网格
     * 收到 272x928，这里只守"整屏量级 + 宽高互换"。 */
    /* 3.5.32：宽度 64 对齐（280 → 256），高度按比例随之缩 */
    assert.ok(Math.abs(c.physical.width - 280) <= 32, '宽度 = 视口高（物理宽高互换）');
    assert.ok(Math.abs(c.physical.height - 936) <= 96, '高度 = 视口宽');
    assert.strictEqual(c.physical.x % 2, 0);
    assert.strictEqual(c.physical.y % 2, 0);
    assert.ok(c.cropX > 0 && c.cropX < 200, '16:9 需要裁边且不能裁过头');
    assert.strictEqual(c.cropX % 2, 0, 'NV12 裁切量必须偶数');
    const wide = dp.coverFrameFor(3200, 900, p, box);
    assert.ok(wide.cropY > 0, '超宽片源改为裁上下');
    const tall = dp.coverFrameFor(1080, 1920, p, box);
    assert.strictEqual(tall.cropX + tall.cropY, 0, '竖屏片源不 cover（会裁掉 80%）');
    assert.ok(tall.physical.height < 936, '竖屏回落 contain，画面窄于视口');
  });

  test('进度条: 常驻评论区顶部，不再占中列像素（3.5.12）', () => {
    /* 【第二十七轮】用户澄清：「视频下方原先进度条的位置有黑边，左右不用管」。
     * 根因是第二十四~二十六轮把整条 v-if 掉了 —— falcon 不主动清屏，
     * 上一次那条半透明黑条的像素一直留在 fb 上。普通 rgba(0,0,0,0) div
     * （.pmid-tap）也擦不掉旧像素，只有 <hole> 会把这块 fb 交还视频平面。 */
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    /* 【3.5.12】用户 m19885：「进度条移至评论区的最上方，固定在上方，不随评论区
     * 滑动」。于是第二十七轮那套「底部恒有 DOM + 收起时用 <hole> 擦旧像素」整个
     * 作废 —— 中列不再有任何控件像素，也就不存在擦不掉的残留。
     * 这一条守三件事：① 条在评论区内部、列表之上；② 不跟 ui.chrome 联动；
     * ③ 条高来自 layout（playBar / num.barH），不是写死 px。 */
    assert.ok(/<div v-if="!isLivePlay" class="pright-bar" :style="rightBarStyle">/.test(vue),
      '进度条必须常驻评论区顶部（直播态没有进度条）');
    assert.ok(/rightBarStyle\(\)\s*\{\s*return this\.L\.playBar;/.test(vue),
      '条高必须来自 layout 的 playBar');
    assert.ok(/\.pright-bar\s*\{[\s\S]{0,400}@nav-background/.test(less),
      '.pright-bar 必须是不透明右列底色（背后没有画面可透）');
    assert.ok(!/bar-hole/.test(vue) && !/ctrlBarStyle/.test(vue),
      '中列那条控制条 / hole / ctrlBarStyle 必须一起删干净');
    assert.ok(!/class="pmid-tap"/.test(vue), '不许退回普通透明 div 占位');
    /* 顺序：进度条 → 分P页签 → 评论列表。顺序反了就是「跟着评论一起滚」。 */
    const iBar = vue.indexOf('class="pright-bar"');
    const iTabs = vue.indexOf('class="ep-tabs"');
    const iBody = vue.indexOf('class="pright-body"');
    assert.ok(iBar > 0 && iBar < iTabs && iTabs < iBody,
      '进度条必须在页签与列表之前（固定不滚）');
    assert.ok(!/ui\.chrome/.test(vue.slice(iBar, iBar + 400)),
      '进度条显隐不许跟控件收起联动');

    /* 几何恒定：videoBoxStyle / stageStyle 不许再跟着 chromeBarVisible 变，
     * 否则 280 洞 + 32 条 = 312 撑出中列，与 native 的 280 矩形不再同源。 */
    const getter = vue.slice(vue.indexOf('videoBoxStyle()'), vue.indexOf('ccBarStyle()'));
    assert.ok(!/chromeBarVisible/.test(getter), '视频洞尺寸不许跟控件显隐联动');
    assert.ok(/height: this\.bands\.video \+ 'px'/.test(getter), '视频洞恒等于 bands.video');
    const stage = vue.slice(vue.indexOf('stageStyle()'), vue.indexOf('seekTrackW()'));
    assert.ok(!/chromeBarVisible/.test(stage), 'stage 高度也不许跟控件显隐联动');

    const p = dp.buildProfile({});
    const num = lay.layoutStyles(lay.buildLayout(936, 280)).num;
    const nb = pc.planBands({
      totalH: num.height, chrome: true, cc: false,
      barH: 0, topH: 0, ccH: pc.CC_BAND_H
    });
    assert.strictEqual(nb.video + nb.cc + nb.bar, num.height, '三段恒等式');
    const box = pc.bandBox(
      { x: p.videoArea.x, y: p.videoArea.y, width: num.videoW, height: num.height }, nb);
    assert.strictEqual(box.height, num.height,
      '洞吃掉中列全高：native 矩形不再为任何控件让位');
    assert.ok(/playVideoRectsFor/.test(vue), '普通态仍 fit 到画面大小（不产生绿边）');
  });

  test('play_chrome: 全屏键占槽位后轨道宽度与命中测试同源', () => {
    const fs2 = pc.barMetrics(936, { cc: true, fs: true });
    assert.strictEqual(fs2.fs, pc.BAR_FS_W);
    assert.strictEqual(
      fs2.pad * 2 + fs2.play + fs2.time * 2 + fs2.cc + fs2.fs + fs2.track + pc.BAR_GAP * 5, 936,
      '六个槽位 + 五个间距必须正好等于中列宽');
    const noFs = pc.barMetrics(936, { cc: true });
    assert.strictEqual(noFs.fs, 0);
    assert.ok(fs2.track < noFs.track, '多一个全屏键，轨道必须让宽');
    /* 普通态 457 宽：加完全屏键还得留出能点的轨道 */
    const narrow = pc.barMetrics(457, { cc: true, fs: true });
    assert.ok(narrow.track >= 40 && narrow.track < 457 - 150);
    assert.strictEqual(pc.trackRatioFromX(narrow.track / 2, narrow.track), 0.5);
  });

  test('play_chrome: 静默自动收起只在"真在播 + 控件亮着"时计时（普通态也收）', () => {
    assert.strictEqual(pc.canAutoHide('playing', { full: true, chrome: true }), true);
    /* 【3.5.10】普通态也要收起 —— 用户要求「5 秒没操作就隐藏，点击播放区重新显示」。
     * 收起不会让画面变大：applyVideoGeometry 对 chrome-show/hide 一律跳过，
     * 视频矩形只由 bands 决定。 */
    assert.strictEqual(pc.canAutoHide('playing', { full: false, chrome: true }), true,
      '普通态同样自动收（几何恒定，不会跳变）');
    assert.strictEqual(pc.canAutoHide('playing', { chrome: false }), false,
      '已经收起了没什么可收');
    assert.strictEqual(pc.canAutoHide('paused', { chrome: true }), false,
      '暂停必须让用户看得到播放键');
    assert.strictEqual(pc.canAutoHide('loading', { chrome: true }), false);
    assert.strictEqual(pc.canAutoHide('ended', { chrome: true }), false);
    assert.strictEqual(
      pc.canAutoHide('playing', { chrome: true, busy: true }), false,
      '拖进度条 / 互动题面期间不许打断');
    assert.strictEqual(pc.AUTO_HIDE_MS, 5000, '用户明确要求 5 秒');
  });

  test('play_chrome: videoReserve 是页面与起播两条路径的唯一口径', () => {
    /* X6（barOverlay=false）：控制条不透明，必须占位 → 让出 cc + bar。 */
    assert.strictEqual(pc.videoReserve({ cc: 0, bar: 30 }, false), 30);
    assert.strictEqual(pc.videoReserve({ cc: 18, bar: 30 }, false), 48);
    /* X7（barOverlay=true）：控制条是半透明浮层 → 只让出 cc。 */
    assert.strictEqual(pc.videoReserve({ cc: 0, bar: 30 }, true), 0);
    assert.strictEqual(pc.videoReserve({ cc: 18, bar: 30 }, true), 18);
    /* 兼容只给 bottom 的旧调用（readBandPx 里字段名是 bottom）。 */
    assert.strictEqual(pc.videoReserve({ bottom: 18, bar: 30 }, false), 48);
    assert.strictEqual(pc.videoReserve(null, false), 0, '脏输入不许炸');
  });

  test('页面接线: 起播与热更新必须用同一个底部让位量（X6 不许差一条控制条）', () => {
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const ps = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'services', 'play_session.js'), 'utf8');
    /* 【3.5.10】3.5.9 的 bug：起播走 play_session 扣 bar、页面 buildVideoRect 不扣，
     * X6 上同一个 640x360 片子算出 236 高与 266 高两个矩形，来回跳。
     * 现在两边都必须调 videoReserve()。 */
    assert.ok(/videoReserve\(b, p\.barOverlay\)/.test(vue),
      '页面的 buildVideoRect 必须用 videoReserve(b, p.barOverlay)');
    assert.ok(/videoReserve\(\{ cc: band\.bottom, bar: band\.bar \}, profile\.barOverlay\)/.test(ps),
      '起播路径也必须用 videoReserve');
    /* 两处都不许再自己拼 bar 让位量。 */
    assert.ok(!/band\.bottom \+ \(profile\.barOverlay/.test(ps), '不许手写 bar 让位量');
    assert.ok(!/bandBox\(area, \{ top: b\.top, cc: b\.cc, bar: 0 \}\)/.test(vue),
      '页面不许再用不扣 bar 的旧口径');
  });

  test('页面接线: 普通态 5 秒收起控件，点画面恢复', () => {
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 注意：`this.scheduleAutoHide();` 里也含 "scheduleAutoHide()"，用裸 indexOf
     * 会定位到调用点而不是方法定义，必须锚定行首 + 花括号。 */
    const _s0 = vue.indexOf('\n    scheduleAutoHide() {');
    assert.ok(_s0 > 0, '必须能定位 scheduleAutoHide 方法定义');
    const seg = vue.slice(_s0, vue.indexOf('\n    clearAutoHide() {', _s0));
    assert.ok(!/if \(this\.playFull\) return;/.test(seg),
      '普通态也要计时（不许一进来就 return）');
    assert.ok(!/if \(this\.playFull && this\.play\.state === 'playing'\)/.test(seg),
      '回调不许再被 playFull 挡住');
    assert.ok(/if \(this\.play\.state === 'playing' && this\.ui\.chrome\) this\.setChrome\(false\)/.test(seg),
      '回调条件必须是「在播 + 控件亮着」');
    /* 点画面：3.5.13 起单击 = 切沉浸态（setSide），不是只切控件。
     * 双击仲裁必须还在，否则点一下就会暂停。 */
    const tapSeg = vue.slice(vue.indexOf('onVideoTap()'), vue.indexOf('onBarTap()'));
    assert.ok(/setSide\(!this\.ui\.side\)/.test(tapSeg),
      '单击播放区必须切沉浸态（左右两列藏/显）');
    assert.ok(/if \(now - \(this\._tapAt \|\| 0\) < 60\) return;/.test(tapSeg),
      '同一次物理点击会被 .pvideo 与 <hole> 各收一次，60ms 去重必须还在');
    assert.ok(/clearTimeout\(this\._tapT\)/.test(tapSeg) && /this\.onTogglePlay\(\);/.test(tapSeg),
      '双击必须改成暂停/播放');
    assert.ok(/\}, TAP_DELAY_MS\);/.test(tapSeg),
      '单击必须挂起 TAP_DELAY_MS 再执行（可单测的常量，不许写死魔法数）');
    /* 自动收起只动 chrome，绝不动 side —— 否则每 5 秒触发一次矩形平移。 */
    assert.ok(!/this\.setSide\(/.test(seg), '5 秒自动收起不许碰沉浸态');
  });

  test('页面接线: 开机必须补齐 buvid（缺它投币必 -401，点赞却正常）', () => {
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 【3.5.10】真机实测：同一个登录态、同一个 aid，
     *   like  → {"code":0}
     *   coin  → {"code":-401,"message":"非法访问"}
     * 差别只有 buvid3/buvid4（投币带风控决策 origin_scene=video_coin）。
     * 补上 buvid 后 coin 立刻 code=0。以前 fetchFinger 只有自检探针会调。 */
    assert.ok(/if \(!sess\.buvid3\)/.test(vue), '开机必须判断 buvid 是否缺失');
    assert.ok(/this\.client\.fetchFinger\(\)/.test(vue), '缺失时要用 fetchFinger 补');
    const seg = vue.slice(vue.indexOf('if (!sess.buvid3)'), vue.indexOf('if (sess.login && sess.login.SESSDATA)'));
    assert.ok(/buvid3: fp\.buvid3/.test(seg), '补齐后要写回 buvid3');
    assert.ok(/await saveSession\(sess\)/.test(seg), '补齐后必须落盘，否则下次开机又缺');
    assert.ok(/buvid 已补齐/.test(seg), '补齐要留日志');
    /* 未登录也要把匿名触点设进 cookie（风控只认 Cookie）。 */
    assert.ok(/if \(!\(sess\.login && sess\.login\.SESSDATA\) && sess\.buvid3\)/.test(vue),
      '未登录也要 setCookie(匿名触点)');
    /* -401 不能写成「未登录」：它是设备指纹缺失，和登录态无关。 */
    const cli = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'services', 'bili', 'client.js'), 'utf8');
    assert.ok(/case -401:/.test(cli), 'describeBiliCode 必须收录 -401');
    assert.ok(/buvid/.test(cli.slice(cli.indexOf('case -401:'), cli.indexOf('case -403:'))),
      '-401 的文案必须点明 buvid 缺失');
  });

  test('页面接线: 投币失败原因必须看得见（act.status 要有渲染点）', () => {
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 【3.5.10】用户报「投币用不了」，但页面上没有任何地方显示失败原因：
     * act.status 写了「已投满 2 枚」「需要登录后才能投币」，模板从不渲染。 */
    assert.ok(/pnoteText\(\)/.test(vue), '必须有 pnoteText computed');
    assert.ok(/return this\.act\.status \|\| ''/.test(vue), 'pnoteText 要在无播放提示时退回 act.status');
    assert.ok(/<text class="pnote">\{\{ pnoteText \}\}<\/text>/.test(vue),
      '左列提示行必须绑 pnoteText');
    /* 四个早退分支 + 成功/失败路径都要留日志，否则日志里查不到卡在哪。 */
    const coinSeg = vue.slice(vue.indexOf('async onAddCoin()'), vue.indexOf('async loadFavFolders()'));
    assert.ok(/coin skip: busy/.test(coinSeg), 'busy 分支要留日志');
    assert.ok(/coin skip: noaid/.test(coinSeg), 'noaid 分支要留日志（带原始值）');
    assert.ok(/coin skip: full/.test(coinSeg), 'full 分支要留日志（带 coin 值）');
    assert.ok(/coin skip: nocsrf/.test(coinSeg), 'nocsrf 分支要留日志');
    assert.ok(/coin post aid=/.test(coinSeg), '下发前要留一行 aid，方便对 HTTP 日志');
  });

  test('play_chrome: 时间码 0 也要出字（进度条卡在开头的半个症状）', () => {
    /* 控制条左边那格必须一直有字。用 feed.formatDuration 会返回空串 —— 真机上
     * 视频刚起播/暂停在 00:00 时那格是空白，看起来就是"进度条卡在开头"。 */
    assert.strictEqual(pc.formatClock(0), '00:00');
    assert.strictEqual(pc.formatClock(999), '00:00');
    assert.strictEqual(pc.formatClock(65000), '01:05');
    assert.strictEqual(pc.formatClock(3671000), '1:01:11');
    assert.strictEqual(pc.formatClock(-5000), '00:00', '负数（seek 后的黑帧位置）按 0');
    assert.strictEqual(pc.formatClock(NaN), '00:00');
    assert.strictEqual(pc.formatClock(60000 * 60), '1:00:00');
  });

  test('play_chrome: 控制条槽位在 pad=0 下恰好等于中列宽（全屏键不许被挤出去）', () => {
    /* 真机反馈「没有全屏按钮」。根因是宽度被算两次：.chrome-bar 的 CSS padding
     * 和 barMetrics 的 BAR_PAD_X 各扣一遍，若 falcon 的 width 含 padding，
     * 最后那个槽位就落到可视区外。现在约定 pad=0、CSS 也不留 padding，
     * 于是「子元素之和 === 中列宽」在两种盒模型下都成立。 */
    assert.strictEqual(pc.BAR_PAD_X, 0, '控制条不许再有额外内边距（会和 CSS padding 双算）');
    const cases = [457, 469, 936];
    for (let i = 0; i < cases.length; i++) {
      const w = cases[i];
      const a = pc.barMetrics(w, { cc: true, fs: true });
      assert.strictEqual(
        a.pad * 2 + a.play + a.time * 2 + a.cc + a.fs + a.track + pc.BAR_GAP * 5, w,
        w + ' 宽：六个槽位必须用满，一像素都不能多');
      const b = pc.barMetrics(w, { cc: false, fs: true });
      assert.strictEqual(
        b.pad * 2 + b.play + b.time * 2 + b.fs + b.track + pc.BAR_GAP * 4, w,
        w + ' 宽：没字幕键时同样守恒');
    }
    /* 30 的播放键要塞进 30 高的控制条：barH 的下限由 layout 保证，这里只守常量 */
    assert.ok(pc.BAR_PLAY_W >= 28, '播放键至少 28（真机反馈原来 24 太小）');
    assert.ok(pc.BAR_TIME_W >= 36 && pc.BAR_CC_W >= 28 && pc.BAR_FS_W >= 28);
  });

  test('index.vue: tick 里 seekWaiting 必须先声明后使用（TDZ 事故防回归）', () => {
    /* 3.5.6 第八轮真机事故：tick 里先读了本函数末尾才 let 声明的 seekWaiting，
     * 同作用域 TDZ → 每个 tick 都抛 ReferenceError，后半段（位置回写 / 字幕锚点 /
     * 末尾判据）整段不执行。一轮下来四个功能同时哑火，看着像四个独立的 bug。
     * 这条静态断言守着"声明必须在第一个使用点之前"这一条，以及 tick 的兜底。 */
    const v = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const decl = v.indexOf('let seekWaiting');
    const use = v.indexOf('if (!seekWaiting)');
    assert.ok(decl > 0, 'tick 里必须有 seekWaiting 的声明点');
    assert.ok(use > decl, '先声明后使用（let/const 有 TDZ，晚声明会让整段 tick 抛错）');
    assert.strictEqual(v.split('let seekWaiting').length, 2, '只允许一处声明（重复声明会 shadow）');
    assert.ok(v.indexOf('poll tick 异常') > 0,
      'tick() 必须挂 promise 兜底：任何抛错都要打点并让下一轮继续，不能静默吃掉后半段');
    /* 进度条不能靠 CSS padding 留白（会和 seekMetrics 双算，挤掉轨道）。
     * 【3.5.12】中列那条 .chrome-bar 已删，进度条搬进右列 .pright-bar。 */
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    const i = less.indexOf('.pright-bar {');
    assert.ok(i > 0, '.pright-bar 规则必须存在');
    const block = less.slice(i, i + 400);
    assert.ok(!/padding/.test(block), '.pright-bar 不许有 padding-left/right（宽度会双算）');
    assert.ok(/background-color:\s*@nav-background/.test(block),
      '右列进度条底色必须是右列底色（它是实心 UI 像素，背后没有画面）');
    assert.ok(!/\.chrome-bar\s*\{/.test(less) && !/\.bar-hole\s*\{/.test(less),
      '中列控制条与挖孔占位的样式必须删干净（3.5.12 起它们已无模板引用）');
  });

  /* ==================== 播放器资源（字幕 / 互动 / player v2） ==================== */
  const pv2 = await import('../src/services/bili/player_v2.js');
  const sub = await import('../src/services/bili/subtitle.js');
  const itv = await import('../src/services/bili/interactive.js');

  test('player/v2: 解析字幕轨道与互动 graph_version', () => {
    const d = {
      subtitle: {
        allow_submit: false, lan: 'zh-Hans',
        subtitles: [
          { lan: 'ai-zh', lan_doc: '中文', ai_status: 1, id: 1, subtitle_url: '//aisubtitle.hdslb.com/bfs/a.json' },
          { lan: 'en-US', lan_doc: 'English', ai_status: 0, id: 2, subtitle_url: 'https://i0.hdslb.com/bfs/b.json' },
          { lan: '', lan_doc: '', id: 3 } // 无效轨必须丢弃
        ]
      },
      interaction: { graph_version: 155446, id: 42 }
    };
    const r = pv2.parsePlayerV2(d);
    assert.strictEqual(r.subtitles.length, 2);
    assert.strictEqual(r.subtitles[0].lan, 'ai-zh');
    assert.strictEqual(r.subtitles[0].ai, true);
    assert.strictEqual(r.interactive, true);
    assert.strictEqual(r.graphVersion, 155446);
    assert.strictEqual(pv2.parsePlayerV2(null).interactive, false);
    assert.strictEqual(pv2.parsePlayerV2({ subtitle: {} }).subtitles.length, 0);
  });

  test('player/v2: -352 风控时用 WBI 签名回落 wbi/v2', async () => {
    const calls = [];
    const client = {
      request: async (path, query) => {
        calls.push({ path: path, query: query });
        if (path === '/x/player/v2') return { ok: false, stage: 'api', code: -352, message: '风控' };
        return { ok: true, code: 0, data: { interaction: { graph_version: 155446 } } };
      }
    };
    const r = await pv2.fetchPlayerV2(client, 'BV1UE411y7Wy', 127486603, {
      mixinKey: 'a'.repeat(32), nowSec: () => 1702204169
    });
    assert.ok(r.ok && r.interactive && r.graphVersion === 155446);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].path, '/x/player/wbi/v2');
    assert.ok(/w_rid=/.test(calls[1].query), '签名串必须原样透传');
    const bad = await pv2.fetchPlayerV2(client, 'nope', 1, {});
    assert.ok(!bad.ok && bad.stage === 'param');
  });

  test('subtitle: 协议相对 URL 归一化与域白名单', () => {
    const a = sub.normalizeSubtitleUrl('//aisubtitle.hdslb.com/bfs/x.json?auth_key=abc');
    assert.ok(a.ok && a.url.indexOf('https://aisubtitle.hdslb.com/') === 0);
    const b = sub.normalizeSubtitleUrl('http://i0.hdslb.com/a.json');
    assert.ok(b.ok && b.url.indexOf('https://i0.hdslb.com/') === 0);
    assert.ok(!sub.normalizeSubtitleUrl('https://evil.example.com/a.json').ok);
    assert.ok(!sub.normalizeSubtitleUrl('').ok);
    assert.ok(!sub.normalizeSubtitleUrl('https://hdslb.com/a b.json').ok);
  });

  test('subtitle: body 时轴解析、清洗与 cueAt 二分边界', () => {
    const p = sub.parseSubtitleBody({
      body: [
        { from: 2.5, to: 4.0, content: '第二句<br>换行' },
        { from: 0, to: 2, content: '第一句' },
        { from: 5, to: 5, content: '零时长' },
        { from: 8, to: 9, content: '   ' }
      ]
    });
    assert.ok(p.ok && p.count === 3, '空格/空文本必须丢弃');
    assert.strictEqual(p.cues[0].text, '第一句');
    assert.strictEqual(p.cues[1].text, '第二句 换行');
    assert.ok(p.cues[2].toMs >= p.cues[2].fromMs + 1200, 'to<=from 要给最小窗口');
    assert.strictEqual(sub.cueAt(p.cues, 0), '第一句');
    assert.strictEqual(sub.cueAt(p.cues, 1999), '第一句');
    assert.strictEqual(sub.cueAt(p.cues, 2500), '第二句 换行');
    assert.strictEqual(sub.cueAt(p.cues, 4500), '');
    assert.strictEqual(sub.cueAt([], 100), '');
    assert.ok(!sub.parseSubtitleBody({ body: [] }).ok);
  });

  test('subtitle: 选轨优先指定语言，其次中文，最后第一条', () => {
    const tracks = [
      { lan: 'en-US', lanDoc: 'English', url: 'https://i0.hdslb.com/en.json' },
      { lan: 'ai-zh', lanDoc: '中文', url: 'https://i0.hdslb.com/zh.json' }
    ];
    assert.strictEqual(sub.pickSubtitleTrack(tracks, 'en-US').lan, 'en-US');
    assert.strictEqual(sub.pickSubtitleTrack(tracks, '').lan, 'ai-zh');
    assert.strictEqual(sub.pickSubtitleTrack(tracks, 'ja-JP').lan, 'ai-zh');
    assert.strictEqual(sub.pickSubtitleTrack([], ''), null);
    assert.strictEqual(sub.normalizeSubtitleSettings({ on: true, lan: 'ai-zh' }).on, true);
  });

  test('subtitle: 候选池排序去重（同 cid 多版本 AI 产物都要列出）', () => {
    const tracks = [
      { lan: 'en-US', lanDoc: 'English', url: 'https://i0.hdslb.com/en.json' },
      { lan: 'ai-zh', lanDoc: '中文A', url: 'https://i0.hdslb.com/a.json' },
      { lan: 'ai-zh', lanDoc: '中文B', url: 'https://i0.hdslb.com/b.json' },
      { lan: 'ai-zh', lanDoc: '中文A重复', url: 'https://i0.hdslb.com/a.json' },
      { lan: 'ja', lanDoc: '日本語', url: '' }
    ];
    const r = sub.rankSubtitleTracks(tracks, '');
    assert.strictEqual(r.length, 3, '无 url 的轨道要丢掉、同 url 只留一次');
    assert.deepStrictEqual(r.map((t) => t.url), [
      'https://i0.hdslb.com/a.json',
      'https://i0.hdslb.com/b.json',
      'https://i0.hdslb.com/en.json'
    ]);
    const en = sub.rankSubtitleTracks(tracks, 'en-US');
    assert.strictEqual(en[0].lan, 'en-US', '指定语言必须排第一');
    assert.strictEqual(sub.rankSubtitleTracks([], 'zh').length, 0);
    assert.strictEqual(sub.pickSubtitleTrack(tracks, '').url, 'https://i0.hdslb.com/a.json');
  });

  test('subtitle: 指定语言是硬过滤 —— 选了中文就只剩中文，别的语言一个都不许跟', () => {
    /* 用户 m02085：设置里选着中文，播放器却出英文。
     * 根因是 want 只排序不过滤 + 页面按 dev 最小挑，英文产物 dev 0.01 也能顶掉中文 */
    const tracks = [
      { lan: 'en-US', lanDoc: 'English', url: 'https://i0.hdslb.com/en.json' },
      { lan: 'ai-zh', lanDoc: '中文A', url: 'https://i0.hdslb.com/a.json' },
      { lan: 'ai-zh', lanDoc: '中文B', url: 'https://i0.hdslb.com/b.json' },
      { lan: 'ja', lanDoc: '日本語', url: 'https://i0.hdslb.com/ja.json' }
    ];
    const zh = sub.rankSubtitleTracks(tracks, 'ai-zh');
    assert.deepStrictEqual(zh.map((t) => t.lan), ['ai-zh', 'ai-zh'],
      '硬过滤：候选里不许混进 en/ja');
    assert.deepStrictEqual(zh.map((t) => t.url),
      ['https://i0.hdslb.com/a.json', 'https://i0.hdslb.com/b.json'],
      '同语言的多条产物仍然全列（页面要靠覆盖度在其中挑准的）');
    const en = sub.rankSubtitleTracks(tracks, 'en-US');
    assert.deepStrictEqual(en.map((t) => t.lan), ['en-US'], '英文同理');
    /* 该语言一条都没有 → 退回完整候选表，不能把用户卡成没字幕 */
    const ja = sub.rankSubtitleTracks(tracks, 'ko');
    assert.strictEqual(ja.length, 4, '语言过期时必须退回全量候选');
    assert.strictEqual(ja[0].lan, 'ai-zh', '退回后仍按中文优先排');
    /* 空 want 等于「自动」：中文优先但全量保留 */
    assert.strictEqual(sub.rankSubtitleTracks(tracks, '').length, 4);
  });

  test('subtitle: subtitleLangOptions 按语言去重并给中文系排前面', () => {
    const tracks = [
      { lan: 'en-US', lanDoc: 'English', url: 'https://i0.hdslb.com/en.json' },
      { lan: 'ai-zh', lanDoc: '中文（自动生成）', url: 'https://i0.hdslb.com/a.json' },
      { lan: 'ai-zh', lanDoc: '中文（自动生成）', url: 'https://i0.hdslb.com/b.json' },
      { lan: 'ai-zh', lanDoc: '', url: 'https://i0.hdslb.com/c.json' },
      { lan: 'ja', lanDoc: '', url: '' }
    ];
    const opts = sub.subtitleLangOptions(tracks);
    assert.deepStrictEqual(opts.map((o) => o.lan), ['ai-zh', 'en-US'],
      '同语言只留一行、无 url 的丢掉、中文系在前');
    assert.strictEqual(opts[0].count, 3, 'ai-zh 挂了三条产物 → count=3');
    assert.strictEqual(opts[0].label, '中文（自动生成）', '优先用上游 lanDoc');
    assert.strictEqual(opts[1].label, 'English');
    /* lanDoc 为空时走内置表，不能把 ai-zh 这种代号直接糊到设置行上 */
    const bare = sub.subtitleLangOptions([{ lan: 'ai-zh', url: 'https://i0.hdslb.com/x.json' }]);
    assert.strictEqual(bare[0].label, '中文（AI）');
    const unknown = sub.subtitleLangOptions([{ lan: 'xx-YY', url: 'https://i0.hdslb.com/y.json' }]);
    assert.strictEqual(unknown[0].label, 'xx-YY', '表里没有的语言退回代号，不能显示空');
    assert.deepStrictEqual(sub.subtitleLangOptions([]), []);
    assert.deepStrictEqual(sub.subtitleLangOptions(null), []);
  });

  test('subtitle: 并列带宽 SUBTITLE_DEV_TIE —— dev 差一点点不算更准，先到的留着', () => {
    assert.strictEqual(sub.SUBTITLE_DEV_TIE, 0.05);
    assert.ok(sub.SUBTITLE_DEV_TIE < sub.SUBTITLE_FIT_GOOD,
      '带宽必须小于「够好」阈值，否则等于放弃比较');
    assert.ok(sub.SUBTITLE_DEV_TIE < sub.SUBTITLE_FIT_TOL / 4,
      '带宽必须远小于错片容差 0.30，真正的错挂产物（dev 差 0.35~0.9）才不会被放进来');
  });

  test('subtitle: subtitleFit 用覆盖度打分，取离 1.0 最近的候选', () => {
    const full = [];
    for (let i = 0; i < 60; i++) full.push({ fromMs: i * 2000, toMs: i * 2000 + 1900, text: 'x' + i });
    /* 铺满全片 → 通过，偏差应接近 0 */
    const ok = sub.subtitleFit(full, 119900);
    assert.strictEqual(ok.ok, true);
    assert.ok(ok.dev < 0.02);
    /* 字幕只覆盖到 2 分钟而片长 10 分钟 → 明显错片 */
    const short = sub.subtitleFit(full, 600000);
    assert.ok(!short.ok && short.reason === 'too-short');
    assert.ok(short.ratio < 0.3);
    /* 时间轴按别的片子算（超 2.1 倍）→ 判错 */
    assert.ok(!sub.subtitleFit(full, 50000).ok);
    /* 首句在第 5 分钟、片长 10 分钟 → 起点太晚 */
    const late = sub.subtitleFit([{ fromMs: 300000, toMs: 600000, text: 'x' }], 600000);
    assert.ok(!late.ok && late.reason === 'late-start');
    /* 真机实测 BV1j2sx6PE8p(73s) 的三个候选：0.78 / 1.56 / 4.19，
     * 只有 0.78 那条是这条音轨的，必须靠 dev 最小挑出来 */
    const c078 = [{ fromMs: 0, toMs: 56980, text: 'a' }];
    const c156 = [{ fromMs: 0, toMs: 113900, text: 'b' }];
    const c419 = [{ fromMs: 0, toMs: 306120, text: 'c' }];
    const d078 = sub.subtitleFit(c078, 73000);
    const d156 = sub.subtitleFit(c156, 73000);
    const d419 = sub.subtitleFit(c419, 73000);
    assert.ok(d078.ok && d078.dev < 0.25, '0.78 必须判合格');
    assert.ok(d419.dev > d156.dev && d156.dev > d078.dev, '打分必须能排出优劣');
    assert.ok(!d419.ok, '4.19 倍必须判错');
    /* 没有时长信息一律放行，不能让用户彻底没字幕 */
    assert.strictEqual(sub.subtitleFit(full, 0).ok, true);
    assert.strictEqual(sub.subtitleFit(full, 0).reason, 'no-duration');
    /* 空 cues */
    assert.ok(!sub.subtitleFit([], 120000).ok);
    /* 边界常量必须与页面注释一致 */
    assert.strictEqual(sub.SUBTITLE_FIT_MIN, 0.55);
    assert.strictEqual(sub.SUBTITLE_FIT_MAX, 2.1);
    assert.strictEqual(sub.SUBTITLE_FIT_TOL, 0.30);
    /* 短片上正确产物 dev 可达 0.22，阈值得容得下；错片 dev 0.52 必须被判掉 */
    assert.ok(sub.subtitleFit([{ fromMs: 0, toMs: 73000 * 0.78, text: 'x' }], 73000).ok,
      'ratio 0.78 的短片正确产物必须判合格');
    assert.ok(!sub.subtitleFit([{ fromMs: 0, toMs: 1716202 * 0.48, text: 'x' }], 1716202).ok,
      'ratio 0.48 的错挂产物必须判不合格');
    assert.ok(sub.SUBTITLE_FIT_GOOD < sub.SUBTITLE_FIT_TOL);
    /* 0.24 偏差的候选（实测是错的那版）不能被当成「够好」而提前收工 */
    assert.ok(sub.SUBTITLE_FIT_GOOD < 0.2, '提前收工阈值必须比错片的 0.24 更严');
  });

  test('页面接线: 长度证据极强时不因关键词弱而误杀正确字幕（3.5.25）', () => {
    const fs = require('fs');
    const path = require('path');
    const vue = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 真机回归（BV1mUnm6qEbu《领域展开！谁是最强狙击手？》，83s）：
     * 正确字幕 16 条、覆盖 0.97、偏差 0.03，但标题是玩梗的 —— 9 个标题关键词
     * 只命中 1 个（kw=0.111）。旧写法直接判不合格，用户看到「开着却没有字幕」。
     * 现在偏差 <= SUBTITLE_FIT_GOOD 时不看关键词。 */
    /* 真机反例 A（BV1mUnm6qEbu，83s 鬼畜稿，标题玩梗）：正确字幕 16 条、
     * 覆盖 0.97、偏差 0.02，但 9 个标题关键词只命中 1 个（kw=0.111）。
     * 一刀切会误杀 → 命中 >=1 且偏差 <= GOOD 时必须放行。 */
    assert.ok(/kwFit\.hit > 0 && fit\.dev <= SUBTITLE_FIT_GOOD/.test(vue),
      '命中至少一个关键词且偏差极小时要放行（否则玩梗标题的正确字幕被误杀）');
    /* 真机反例 B（BV1tVnb6UEmv，661s，池子里一份本片的都没有）：267 条那条
     * 覆盖 0.92、偏差 0.08 却 kw=0.000 → 「偏差小就放行」同样错。
     * 所以豁免必须同时要求「至少命中一个关键词」。 */
    assert.ok(/kwFit\.hit > 0/.test(vue),
      '偏差小时放行仍要求命中至少一个关键词，否则错挂产物会被放过');
  });

  test('页面接线: 每支视频进入时字幕默认关闭（3.5.26）', () => {
    const fs = require('fs');
    const path = require('path');
    const vue = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 用户 m25913：「改为每个视频进入默认关闭字幕，需要手动打开」。
     * 之前 cc.on 跨视频持久化，开关会显示成上一支的状态 —— 上游候选池是随机
     * 分桶的，挑不到合格产物时就成了「显示开却没有字幕」。 */
    const i = vue.indexOf('async onPlayItem(item)');
    assert.ok(i > 0, 'onPlayItem 必须存在');
    const seg = vue.slice(i, i + 2600);
    assert.ok(/this\.resetExtras\(\);/.test(seg), 'onPlayItem 里要先 resetExtras');
    assert.ok(/this\.cc\.on = false;/.test(seg),
      'onPlayItem 必须把字幕关掉（每支视频默认关闭）');
    /* 顺序也要对：先清场再关开关，否则 resetExtras 之后的赋值可能被覆盖 */
    assert.ok(seg.indexOf('this.resetExtras();') < seg.indexOf('this.cc.on = false;'),
      'cc.on=false 必须在 resetExtras 之后');
  });

  test('页面接线: 换视频要清矩形记忆（3.5.28 字幕键开着却被画面盖住）', () => {
    const fs = require('fs');
    const path = require('path');
    const vue = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 用户 m26519：「视频没有缩小上移，导致我看不到字幕，关闭重新打开后就正常了」。
     * _rectKey 用来防连点重复下发，但只在 teardown() 里清。换视频走的是
     * onPlayItem / playSegment（先 closeSession 再 openVideo），不经过 teardown，
     * 于是上一支视频扣过字幕带的矮矩形被残留下来：新视频点开字幕时算出的
     * 矩形正好等于它 → 被短路跳过 → native 平面停在整列高 → 字幕被 KMS 平面盖住。
     * 修法：两条起播路径成功后都清 _rectKey。 */
    for (const fn of ['async onPlayItem(item)', 'async playSegment(']) {
      const i = vue.indexOf(fn);
      assert.ok(i > 0, fn + ' 必须存在');
      /* onPlayItem 里 play.session 的赋值在 3000 字之后，窗口必须留够 */
      const seg = vue.slice(i, i + 6000);
      const j = seg.indexOf('this.play.session = r.session;');
      assert.ok(j >= 0, fn + ' 里必须赋值 play.session');
      const after = seg.slice(j, j + 1200);
      assert.ok(/this\._rectKey = '';/.test(after),
        fn + ' 起播成功后必须清 _rectKey（否则字幕带矩形变更会被误判为未变）');
    }
  });

  test('页面接线: 起播拉字幕要换池子重试（3.5.24 开着字幕却没有字幕）', () => {
    const fs = require('fs');
    const path = require('path');
    const vue = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 症状：上一支开着字幕，打开下一支时按钮仍显示「开」但画面没有字幕，
     * 关掉再打开才出。根因是起播只试了一轮池子，而上游分桶是随机的。
     * 修法：initExtras / reloadCc 都走 pullCcUntilGood，多轮换池子。 */
    assert.ok(/async pullCcUntilGood\(myGen, firstInfo\)/.test(vue),
      '必须有 pullCcUntilGood 这个多轮重试入口');
    assert.ok(/const CC_ROUND_MAX = 3;/.test(vue), '最多重试 3 轮');
    assert.ok(/await this\.pullCcUntilGood\(myGen, info\);/.test(vue),
      'initExtras 必须走重试流程，不能只 loadCcCues 一次');
    assert.ok(/if \(await this\.loadCcCues\(myGen, info\.subtitles\)\) return true;/.test(vue),
      '一轮真的拿到字幕才收工');
    /* loadCcCues 必须在成功路径返回 true、在各失败路径返回 false，
     * 重试流程靠这个返回值判断要不要换池子。 */
    const okTail = vue.indexOf("' first=' + (c0 ?");
    assert.ok(okTail > 0, '定位 loadCcCues 成功日志失败');
    assert.ok(/\breturn true;/.test(vue.slice(okTail, okTail + 700)),
      'loadCcCues 成功路径必须 return true');
  });

  test('页面接线: 字幕候选全不合格时不出字幕（3.5.22 上游字幕污染）', () => {
    const fs = require('fs');
    const path = require('path');
    const vue = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 实测 BV1VQsv6QEhV：30 次请求拿到 20 份互不相关的 AI 产物，
     * 最好那条 dev 也超阈值 —— 此时必须清空 cues 并给出可读原因，
     * 不能「退回首条」把错片塞给用户。 */
    /* 3.5.23 起「不合格」= 覆盖率不过 **或** 标题关键词命中率不过（good）。 */
    assert.ok(/if \(!best\.good\) \{/.test(vue), '必须有「候选全不合格」分支');
    assert.ok(/this\.cc\.cues = \[\];[\s\S]{0,200}?上游字幕与视频不符/.test(vue),
      '不合格时必须清空 cues 并说明原因');
    assert.ok(/const kwFit = subtitleKeywordFit\(r\.cues,/.test(vue),
      '3.5.23 必须调用标题关键词判据');
    assert.ok(/subtitleKeywordFit, SUBTITLE_KW_KEYS,/.test(vue),
      'SUBTITLE_KW_KEYS 必须从 subtitle.js 导入，否则运行期 ReferenceError');
    assert.ok(/const kwUsable = kwFit\.keys >= SUBTITLE_KW_KEYS;/.test(vue),
      '关键词判据可用性要单独判断（样本太少时一律放行）');
    assert.ok(/const kwBad = kwUsable && !kwFit\.ok &&/.test(vue),
      'kwBad 必须以 kwUsable 为前置条件');
    /* 3.6.5 起这个分支前面多了「已有关联可用的 cues 就保留」的早退，窗口要放宽 */
    const seg = vue.slice(vue.indexOf('if (!best.good) {'), vue.indexOf('if (!best.good) {') + 1300);
    assert.ok(/this\.cc\.cid = myCid;/.test(seg), '归属 cid 仍要记（避免下次误判为串片）');
    assert.ok(/return false;/.test(seg),
      '不合格分支必须早退（3.5.24 起返回 false），不落到下面写 cc.cues');
  });

  test('player/v2: 字幕分桶导致偶发空列表 → 多取几次合并候选', async () => {
    const seq = [[], [{ lan: 'ai-zh', lan_doc: '中文', subtitle_url: '//i0.hdslb.com/a.json' }],
      [{ lan: 'ai-zh', lan_doc: '中文2', subtitle_url: '//i0.hdslb.com/b.json' }]];
    let n = 0;
    const client = {
      request: async () => {
        const subs = seq[n] || [];
        n++;
        return { ok: true, code: 0, data: { subtitle: { subtitles: subs } } };
      }
    };
    const r = await pv2.fetchPlayerV2Tracks(client, 'BV1UE411y7Wy', 127486603,
      { gapMs: 1, tries: 3, wantTracks: 2 });
    assert.ok(r.ok, '至少一次成功就算成功');
    assert.strictEqual(r.tries, 3);
    assert.deepStrictEqual(r.subtitles.map((t) => t.url),
      ['//i0.hdslb.com/a.json', '//i0.hdslb.com/b.json'], '两版产物都要留作候选');
    /* 首次请求就拿到足够候选时不应白跑第二趟 */
    let m = 0;
    const client2 = {
      request: async () => {
        m++;
        return { ok: true, code: 0, data: { subtitle: { subtitles: [
          { lan: 'ai-zh', subtitle_url: '//i0.hdslb.com/a.json' },
          { lan: 'ai-zh', subtitle_url: '//i0.hdslb.com/b.json' }
        ] } } };
      }
    };
    const r2 = await pv2.fetchPlayerV2Tracks(client2, 'BV1UE411y7Wy', 127486603,
      { gapMs: 1, wantTracks: 2 });
    assert.strictEqual(m, 1, 'wantTracks 够了就收工');
    assert.strictEqual(r2.subtitles.length, 2);
    /* 请求本身失败（非空列表）时直接返回错误，不要叠加重试 */
    const client3 = { request: async () => ({ ok: false, stage: 'api', code: -403, message: '风控' }) };
    const r3 = await pv2.fetchPlayerV2Tracks(client3, 'BV1UE411y7Wy', 127486603, { gapMs: 1 });
    /* 默认轮数要够多：实测 6 轮才凑齐 4 个候选 */
    assert.strictEqual(pv2.PLAYER_V2_TRIES, 9);
    assert.strictEqual(pv2.PLAYER_V2_WANT, 8);
    assert.ok(!r3.ok && r3.code === -403);
    /* 参数非法沿用 fetchPlayerV2 的校验 */
    const r4 = await pv2.fetchPlayerV2Tracks(client3, 'nope', 1, { gapMs: 1 });
    assert.ok(!r4.ok && r4.stage === 'param');
  });

  test('页面接线: 字幕用候选池 + 覆盖度筛选（3.5.16 修「字幕对不上」）', () => {
    const fsx = require('fs');
    const pathx = require('path');
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/fetchPlayerV2Tracks/.test(vue), '页面必须走多候选拉取');
    assert.ok(/rankSubtitleTracks\(tracks, this\.cc\.lan\)/.test(vue), '候选要按语言排序');
    assert.ok(/subtitleFit\(r\.cues, durMs\)/.test(vue), '必须用覆盖度判定');
    /* 3.5.31：比大小要留并列带宽，否则 dev 0.00 vs 0.01 就能让选着中文的用户看到英文 */
    assert.ok(/fit\.dev < best\.fit\.dev - SUBTITLE_DEV_TIE/.test(vue),
      '候选按偏差选，但差不到 SUBTITLE_DEV_TIE 时保留先到的（候选表已按语言偏好排过序）');
    assert.ok(/const CC_TRY_MAX = 8;/.test(vue), '候选上限要够（实测同一 cid 产物池 >=6，取 4 会整池捞不到对的）');
    /* 全部候选都对不上时不能把字号 / cues 清空到用户没字幕 */
    const from = vue.indexOf('async loadCcCues(myGen, tracks)');
    const to = vue.indexOf('/* 上下让位量', from);
    assert.ok(from > 0 && to > from, '定位 loadCcCues 代码段失败');
    const seg = vue.slice(from, to);
    assert.ok(seg.indexOf('if (!best)') > 0, '要先兜住「一条都没下下来」');
    assert.ok(/this\.cc\.status = [^;]*'字幕可能与本视频不完全对应'/.test(seg),
      '对不上时要给出可见提示，而不是静默显示错的字幕');
  });

  test('页面接线: 没有 CC 轨道时「字幕」键不画（3.5.31）', () => {
    const fsx = require('fs');
    const pathx = require('path');
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 用户 m02085：没字幕的视频不要留一颗点了没反应的按钮 */
    assert.ok(/ccHasTracks\(\) \{[\s\S]{0,220}?this\.cc\.tracks\.length > 0/.test(vue),
      '判据要数轨道，不能数 cues（cues 要下载完才有，起播那几秒会是 0）');
    assert.ok(/this\.cc\.tracks\.length > 0 \|\| this\.cc\.loading/.test(vue),
      '加载中也要算「有」，否则左列宽度会跟着抖');
    assert.ok(/if \(this\.isLivePlay\) return false;/.test(vue), '直播没有 CC，不能显示');
    /* 左列与互动面板两颗键都要挂 v-if，且靠 flex-grow 自动补位 */
    assert.ok(/<div v-if="ccHasTracks" class="pctrl-btn" @click="onCcToggle">/.test(vue),
      '左列「字幕」键要按 ccHasTracks 收起');
    assert.ok(/<div v-if="ccHasTracks" class="ip-btn" @click="onCcToggle">/.test(vue),
      '互动面板那颗也要一起收（否则片段里留个死键）');
    /* 其余键不许写死宽度，否则收掉一颗后不会补位 */
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    const gi = less.indexOf('.pctrl-btn {');
    assert.ok(gi > 0, '找不到 .pctrl-btn 规则');
    const blk = less.slice(gi, less.indexOf('}', gi));
    assert.ok(/flex-grow:\s*1/.test(blk), '.pctrl-btn 必须 flex-grow:1 才能等分补位');
    assert.ok(!/(^|[^-])width:/.test(blk), '.pctrl-btn 不能写死 width，否则收掉一颗后不会补位');
  });

  test('页面接线: 字幕语言是可选列表 + 硬过滤（3.5.31）', () => {
    const fsx = require('fs');
    const pathx = require('path');
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/ccLangOptions\(\) \{[\s\S]{0,120}?subtitleLangOptions\(this\.cc\.tracks\)/.test(vue),
      '候选列表必须来自 subtitle.js 的纯函数（不在页面里手写去重）');
    assert.ok(/v-for="o in ccLangOptions"/.test(vue), '要真的渲染出一排候选');
    assert.ok(/onCcPickLang\(o\.lan\)/.test(vue), '点候选要落到 onCcPickLang');
    assert.ok(/async onCcPickLang\(lan\) \{[\s\S]{0,300}?this\.cc\.lan = next;/.test(vue),
      'onCcPickLang 要写 cc.lan（写进 storage 的也是它）');
    assert.ok(/this\.saveCcSettings\(\);/.test(vue), '语言偏好必须落盘，否则换片就丢');
    /* 老轮转入口不许再按 tracks 原序走（同语言多条会连点两次没变化） */
    assert.ok(!/findIndex\(\(t\) => t\.lan === this\.cc\.lan\)/.test(vue),
      '轮转要按语言走，不能按 tracks 原序');
    assert.ok(/const opts = subtitleLangOptions\(this\.cc\.tracks\)/.test(vue),
      'onCcLanTap 要改成按语言轮转');
    assert.ok(/SUBTITLE_DEV_TIE, subtitleLangOptions,/.test(vue),
      '两个新导出都要 import，否则运行期 ReferenceError');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    assert.ok(/\.mine-label-on\s*\{/.test(less), '选中行要有视觉区分');

  test('页面接线: 上游判死的稿件不出「字幕」键（3.6.2）', () => {
    const fsx = require('fs');
    const pathx = require('path');
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 用户 m05228：「这个视频就是没有字幕的，为什么还有字幕按钮」。
     * tracks 非空只代表上游挂了轨道条目，实测同一 cid 会挂 4~6 条属于别片子的
     * AI 产物，覆盖率/关键词判据全部拒掉之后键还留着就是死键。 */
    assert.ok(/dead: false/.test(vue), 'cc 状态要有 dead 字段');
    assert.ok(/ccHasTracks\(\) \{[\s\S]{0,220}?if \(this\.cc\.dead\) return false;/.test(vue),
      'ccHasTracks 要先看 dead，再数轨道');
    const iLoad = vue.indexOf('async loadCcCues(');
    const iPull = vue.indexOf('async pullCcUntilGood(');
    assert.ok(iLoad > 0 && iPull > iLoad, '定位 loadCcCues 失败');
    const seg = vue.slice(iLoad, iPull);
    assert.ok(/this\.cc\.dead = true;/.test(seg), '候选全部不合格时要置 dead');
    /* 用户手动重试要给一次机会：reloadCc 开头先撤销判死 */
    const iReload = vue.indexOf('async reloadCc(myGen) {');
    assert.ok(iReload > 0, '定位 reloadCc 失败');
    assert.ok(/this\.cc\.dead = false;/.test(vue.slice(iReload, iReload + 600)),
      'reloadCc 要撤销 dead，否则用户永远重试不了');
    /* resetExtras 换片要复位，否则上一支的死状态会带到下一支 */
    const iReset = vue.indexOf('resetExtras() {');
    assert.ok(iReset > 0, '定位 resetExtras 失败');
    assert.ok(/this\.cc\.dead = false;/.test(vue.slice(iReset, iReset + 1600)),
      '换片必须复位 dead');
    /* 判死原因要能露出来，不能被「已找到 N 条轨道」盖掉 */
    const iHint = vue.indexOf('ccSettingHint() {');
    assert.ok(iHint > 0, '定位 ccSettingHint 失败');
    assert.ok(/if \(this\.cc\.dead && this\.cc\.status\)/.test(vue.slice(iHint, iHint + 900)),
      'ccSettingHint 要把判死原因排在「已找到轨道」之前');
  });
  });

  test('页面接线: 字幕位置冻结时停止外推（3.5.16 修「字幕跑到画面前面」）', () => {
    const fsx = require('fs');
    const pathx = require('path');
    const vue = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 旧实现的死守卫：seekWaiting 在锚点段读取，但赋值在本函数更晚的地方，
     * 同一 tick 内恒为 false → 「seek 期间不更新锚点」从未生效。现在改用
     * 本 tick 早已算好的 seekBusy，外加「位置+帧数都没动」的硬判据。 */
    assert.ok(/const posStalled = this\._tickPos === posNow && this\._tickFrames === st\.frames;/.test(vue),
      '必须有「位置与帧数都没动 = 冻结」的判据');
    assert.ok(/frozen: st\.state !== 'playing' \|\| posStalled \|\| seekBusy \|\| seekWaiting/.test(vue),
      '冻结判据要同时覆盖缓冲/seek/非播放态');
    /* 字幕钟的外推必须有上限 */
    assert.ok(/const CC_EXTRAP_MAX_MS = \d+;/.test(vue), '外推上限要有常量');
    assert.ok(/Math\.min\(CC_EXTRAP_MAX_MS, Math\.max\(0, Date\.now\(\) - a\.at\)\)/.test(vue),
      '字幕钟必须夹住外推量');
    /* 代次提前返回不能把 loading 一直挂着 */
    const at = vue.indexOf('const rs = await Promise.all(tasks);');
    assert.ok(at > 0, '找不到并发下载段');
    const seg = vue.slice(at, at + 800);
    /* 【3.5.21】守卫从「仅代次」升级成「代次 + 请求序号」：同一 gen 内
     * initExtras 与 onCcToggle→reloadCc 会并发，只判 gen 挡不住晚到的旧请求。 */
    assert.ok(/if \(this\.gen !== myGen \|\| myReq !== this\.cc\.req\)/.test(seg),
      '并发下载回来必须同时校验代次与请求序号');
    assert.ok(/if \(myReq === this\.cc\.req\) this\.cc\.loading = false;/.test(seg),
      '只有仍是最新一发请求时才允许复位 loading');
    /* 【3.5.21 字幕串片】cues 必须记归属 cid，显示前校验它属于当前 session。 */
    assert.ok(/ccOwned\(\) \{[\s\S]{0,260}?this\.cc\.cid === cur/.test(vue),
      '必须有「cues 归属当前 cid」的判据');
    assert.ok(/if \(!this\.ccActive \|\| !this\.ccOwned\) return '';/.test(vue),
      'subtitleText 必须先过归属判据再取句子');
    assert.ok(/this\.cc\.cid = myCid;/.test(vue), '成功落库时必须记下 cid');
  });

  test('subtitle: 下载纯 JSON（无 code 字段）→ cues', async () => {
    const client = {
      getRawJson: async () => ({ ok: true, data: { body: [{ from: 1, to: 3, content: '你好' }] } })
    };
    const r = await sub.fetchSubtitleCues(client, '//aisubtitle.hdslb.com/bfs/a.json');
    assert.ok(r.ok && r.count === 1 && r.cues[0].text === '你好');
    const bad = await sub.fetchSubtitleCues(client, 'https://evil.example.com/a.json');
    assert.ok(!bad.ok && bad.stage === 'param');
  });

  /* ==================== 弹幕（3.5.14） ==================== */
  const dm = await import('../src/services/bili/danmaku.js');
  const dmFixturePath = require('path').join(__dirname, '..', 'api-mock', 'fixtures', 'dm_seg.bin');

  test('danmaku: 真实响应体（5863 条）解析出字段与 mode 分布', () => {
    const buf = require('fs').readFileSync(dmFixturePath);
    assert.strictEqual(buf.length, 1236855, 'fixture 大小写死在测试里，换了样本要一起改');
    const r = dm.parseSegReply(buf);
    assert.ok(r.ok, '解析必须成功: ' + r.message);
    assert.strictEqual(r.count, 5863);
    const modes = {};
    for (const d of r.list) modes[d.mode] = (modes[d.mode] || 0) + 1;
    assert.deepStrictEqual(modes, { 1: 2742, 4: 516, 5: 1743, 7: 862 },
      'mode 分布是样本指纹，改了解析器先确认不是错位');
    const first = r.list[0];
    for (const k of ['idStr', 'progress', 'mode', 'color', 'fontsize', 'text']) {
      assert.ok(k in first, '元素必须有 ' + k);
    }
    assert.ok(first.text.length > 0, '正文不许为空');
    const maxProg = r.list.reduce((m, d) => Math.max(m, d.progress), 0);
    assert.ok(maxProg > 300000 && maxProg < 400000, 'progress 是毫秒: ' + maxProg);
  });

  test('danmaku: 容错（非 protobuf / 空 / 截断）', () => {
    assert.ok(!dm.parseSegReply(null).ok);
    assert.ok(!dm.parseSegReply(new Uint8Array(0)).ok);
    assert.strictEqual(dm.parseSegReply(null).message, '响应为空');
    const html = Buffer.from('<!DOCTYPE html><html><body>error</body></html>');
    const r1 = dm.parseSegReply(html);
    assert.ok(!r1.ok && /魔数/.test(r1.message), 'HTML 必须被魔数挡住: ' + r1.message);
    /* 尾部截断：能解析多少算多少，不许抛异常 */
    const buf = require('fs').readFileSync(dmFixturePath);
    const r2 = dm.parseSegReply(buf.subarray(0, buf.length - 777));
    assert.ok(r2.ok && r2.count > 5000, '尾部截断仍应解析出大部分: ' + r2.count);
  });

  test('danmaku: 去重按 idStr，同内容不同 id 必须都留', () => {
    const list = [
      { idStr: '1', text: '一样的话' },
      { idStr: '2', text: '一样的话' },
      { idStr: '1', text: '重复的 id' }
    ];
    const seen = Object.create(null);
    const out = dm.dedupeByKey(list, seen);
    assert.strictEqual(out.length, 2, '按内容去重会吃掉真实重复弹幕');
    assert.deepStrictEqual(out.map((d) => d.idStr), ['1', '2']);
    assert.strictEqual(dm.dedupeByKey(list, seen).length, 0, '同一 seen 里不许重复通过');
  });

  test('danmaku: 分片下标、可见窗口、设置轮转', () => {
    assert.strictEqual(dm.SEG_MS, 360000);
    assert.deepStrictEqual(
      [0, 1, 359999, 360000, 720000].map(dm.segmentIndexAt),
      [1, 1, 1, 2, 3]
    );
    /* 滚动弹幕活 8s，顶部/底部固定弹幕活 4s */
    assert.strictEqual(dm.danmakuVisibleAt({ mode: 1, progress: 1000 }, 999), false);
    assert.strictEqual(dm.danmakuVisibleAt({ mode: 1, progress: 1000 }, 1000), true);
    assert.strictEqual(dm.danmakuVisibleAt({ mode: 1, progress: 1000 }, 8999), true);
    assert.strictEqual(dm.danmakuVisibleAt({ mode: 1, progress: 1000 }, 9000), false);
    assert.strictEqual(dm.danmakuVisibleAt({ mode: 5, progress: 1000 }, 4999), true);
    assert.strictEqual(dm.danmakuVisibleAt({ mode: 5, progress: 1000 }, 5000), false);
    assert.deepStrictEqual(dm.DM_MODES, ['off', 'full', 'half', 'quarter']);
    let m = 'off';
    for (const want of ['full', 'half', 'quarter', 'off']) {
      m = dm.nextDmMode(m);
      assert.strictEqual(m, want);
    }
    assert.strictEqual(dm.normalizeDmSettings(null).mode, dm.DM_MODE_DEFAULT);
    assert.strictEqual(dm.normalizeDmSettings({ mode: '乱写' }).mode, dm.DM_MODE_DEFAULT);
    /* 3.5.19 默认开启弹幕；3.5.20 默认档改为 1/4（全屏太遮画面） */
    assert.strictEqual(dm.DM_MODE_DEFAULT, 'quarter');
    assert.strictEqual(dm.normalizeDmSettings({ mode: 'quarter' }).mode, 'quarter');
  });

  test('danmaku: feed 文本按行、竖线换行清洗、超长截断', () => {
    const t = dm.buildFeedText([
      { idStr: '1', progress: 100, mode: 1, color: 16777215, fontsize: 25, text: 'a|b' },
      { idStr: '2', progress: 200, mode: 5, color: 255, fontsize: 18, text: 'c\nd' },
      { idStr: '3', progress: 300, mode: 1, color: 0, fontsize: 0, text: 'x'.repeat(200) }
    ]);
    const lines = t.split('\n');
    assert.strictEqual(lines.length, 3);
    const f = lines[0].split('|');
    assert.strictEqual(f.length, 6, '字段数必须正好 6（竖线是分隔符）');
    assert.strictEqual(f[5], 'ab', '竖线必须被清掉');
    assert.strictEqual(lines[1].split('|')[5], 'cd', '换行直接去掉（不是换空格，会多出一格宽度）');
    /* fontsize 原样带下去，钳位交给 native（它才知道缓冲区多大） */
    assert.strictEqual(lines[2].split('|')[4], '0');
    assert.ok(lines[2].split('|')[5].length <= 80, '超长正文必须截断');
  });

  test('danmaku: fetchSegment 拼参、失败分段、client 注入', async () => {
    const seen = [];
    const client = {
      getBinary: async (url) => {
        seen.push(url);
        return { ok: false, stage: 'http', httpStatus: 412, message: 'HTTP 412' };
      }
    };
    const bad = await dm.fetchSegment(client, { aid: 1, cid: 2, index: 3 });
    assert.ok(!bad.ok && bad.stage === 'http');
    assert.ok(/type=1/.test(seen[0]) && /oid=2/.test(seen[0]) &&
      /pid=1/.test(seen[0]) && /segment_index=3/.test(seen[0]), seen[0]);
    const miss = await dm.fetchSegment(null, { aid: 1, cid: 2, index: 3 });
    assert.ok(!miss.ok && miss.stage === 'client');
    const noArg = await dm.fetchSegment(client, { aid: 0, cid: 2, index: 3 });
    assert.ok(!noArg.ok && noArg.stage === 'param');
  });

  test('danmaku: 页面接线（左列开关 / 分片切换 / 关弹幕走 off / teardown 清 native）', () => {
    const fs = require('fs');
    const vue = fs.readFileSync(require('path').join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/class="pctrl-btn" @click="onDmToggle"/.test(vue), '左列必须有弹幕键');
    assert.ok(/onDmToggle\(\) \{/.test(vue) && /nextDmMode\(this\.dm\.mode\)/.test(vue),
      '必须走 nextDmMode 轮转');
    assert.ok(/player\.dmMode\(/.test(vue) && /player\.dmFeed\(/.test(vue) &&
      /player\.dmClear\(/.test(vue), '三个 native 导出都要接上');
    assert.ok(/tickDm\(/.test(vue) && /segmentIndexAt\(posMs\)/.test(vue),
      '跨分片必须靠 segmentIndexAt 判');
    /* 关弹幕时 native 第一行就 return，一个像素都不碰 —— 这是性能承诺 */
    assert.ok(/dm\.mode === 'off'/.test(vue), '关闭必须短路，不许照常渲染');
    assert.ok(/resetDm\(\)/.test(vue) && /this\.resetDm\(\);/.test(vue),
      'resetExtras 里必须清弹幕数据');
    assert.ok(/this\.clearDmNative\(\);/.test(vue), 'teardown 必须让 native 丢掉旧列表');
    assert.ok(/DM_SETTINGS_KEY/.test(vue) && /normalizeDmSettings/.test(vue),
      '模式必须持久化且脏数据回默认');
  });

  test('danmaku: 首次打开必有弹幕（3.5.27 拨开即按当前位置重喂 + 心跳自愈）', () => {
    const vue = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* ① 拨开开关时按**当前位置**挑分片。旧代码用 `dm.segIdx || 1`，
     * 在「播到第 2 片之后才开弹幕」时去拉 0~360s 那一片，当前时刻一条都
     * 命中不了 —— 表现就是「打开了却没有」，正是用户报的现象。 */
    assert.ok(/dmClockPos\(\) \{/.test(vue), '必须有时钟同源的位置函数');
    assert.ok(/segmentIndexAt\(this\.dmClockPos\(\)\)/.test(vue),
      '拨开开关必须按当前位置选分片');
    assert.ok(!/loadDmSegment\(this\.gen, this\.dm\.segIdx \|\| 1\)/.test(vue),
      '不许再用 dm.segIdx || 1 挑分片（会去拉第 1 片）');
    /* ② 拨开时无条件重喂：native 的表可能被 OPEN/RELEASE 清过，
     * 只看 list 是否为空会漏掉「本地有、native 没有」这种状态。 */
    assert.ok(/if \(this\.dm\.mode !== 'off'\) \{[\s\S]*?await this\.loadDmSegment\(this\.gen, segmentIndexAt\(this\.dmClockPos\(\)\)\);/.test(vue),
      '拨开开关必须无条件重喂，不是只在 list 为空时');
    /* ③ fed 标志区分「表是空的」和「还没喂进当前会话」 */
    assert.ok(/fed: false,/.test(vue) && /this\.dm\.fed = true;/.test(vue),
      '必须有 fed 标志');
    assert.ok(/if \(!this\.dm\.fed && this\.dm\.list\.length\) \{/.test(vue),
      'native 表被清后要能本地重喂');
    /* ④ 2s 心跳补推模式：RELEASE 会把 native 的 dm_mode 归零 */
    assert.ok(/this\._dmArmAt/.test(vue) && /this\.applyDmMode\(\)\.then/.test(vue),
      '模式心跳不能少');
  });

  test('danmaku: 字号档位（小/中/大）轮转、持久化与页面接线', () => {
    const vue = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 三档而不是滑杆：falcon 没有原生滑杆控件，轮转最不容易误触 */
    assert.deepStrictEqual(dm.DM_SIZES, ['small', 'mid', 'large']);
    assert.strictEqual(dm.nextDmSize('small'), 'mid');
    assert.strictEqual(dm.nextDmSize('mid'), 'large');
    assert.strictEqual(dm.nextDmSize('large'), 'small');
    assert.strictEqual(dm.nextDmSize('bogus'), 'mid', '脏值按中档处理（轮转起点）');

    /* 档位 → 屏幕逻辑像素。基准值就是屏幕上看到的像素：native 的
     * 「基准 × 缓冲区比例」与 kmssink 的「缓冲区缩到矩形」互为倒数 */
    assert.deepStrictEqual(dm.DM_SIZE_PX, { small: 16, mid: 22, large: 26 });
    assert.strictEqual(dm.dmSizePx('small'), 16);
    assert.strictEqual(dm.dmSizePx('mid'), 22);
    assert.strictEqual(dm.dmSizePx('large'), 26);
    assert.strictEqual(dm.dmSizePx('bogus'), dm.DM_SIZE_PX[dm.DM_SIZE_DEFAULT]);
    assert.ok(dm.DM_SIZE_PX.small < dm.DM_SIZE_PX.mid && dm.DM_SIZE_PX.mid < dm.DM_SIZE_PX.large);

    /* 【3.5.19】默认小档；脏数据整条退回「默认模式 + 小档」 */
    assert.strictEqual(dm.DM_SIZE_DEFAULT, 'small');
    assert.deepStrictEqual(dm.normalizeDmSettings(null),
      { version: dm.DM_SETTINGS_VERSION, mode: dm.DM_MODE_DEFAULT, size: 'small' });
    assert.strictEqual(dm.normalizeDmSettings({ mode: 'full', size: 'large' }).size, 'large');
    assert.strictEqual(dm.normalizeDmSettings({ mode: 'full', size: 'xx' }).size, 'small');

    /* 页面接线：data / 持久化 / 轮转方法 / 「我的」页那一行 */
    assert.ok(/mode: DM_MODE_DEFAULT/.test(vue), 'dm 状态初值要是默认模式（开启）');
    assert.ok(/size: DM_SIZE_DEFAULT/.test(vue), 'dm 状态要带 size 初值');
    assert.ok(/version: 2, mode: this\.dm\.mode, size: this\.dm\.size/.test(vue), '持久化要写 size');
    assert.ok(/this\.dm\.size = s\.size/.test(vue), '读回要还原 size');
    /* 3.6.9：档位仍是唯一来源，缩放只在它之上做「反向补偿」（见 dmFontPx） */
    assert.ok(/const base = dmSizePx\(this\.dm\.size\);/.test(vue), '字号基准唯一来源是档位');
    assert.ok(/onDmSizeToggle\(\)/.test(vue) && /nextDmSize\(this\.dm\.size\)/.test(vue));
    assert.ok(/class="mine-row"[^>]*@click="onDmSizeToggle"/.test(vue), '「我的」页要有字号行');
    assert.ok(/dmSizeText/.test(vue));
  });

  test('danmaku: native 导出表与命令码（player.js / queue.h / jsapi_player2.c 三方对齐）', () => {
    const fs = require('fs');
    const p = require('path');
    const root = p.join(__dirname, '..');
    const pj = fs.readFileSync(p.join(root, 'src', 'services', 'player.js'), 'utf8');
    assert.ok(/export async function dmFeed/.test(pj) && /callOptional\('dmFeed'/.test(pj));
    assert.ok(/export async function dmMode/.test(pj) && /callOptional\('dmMode'/.test(pj));
    assert.ok(/export async function dmClear/.test(pj) && /callOptional\('dmClear'/.test(pj));
    const qh = fs.readFileSync(p.join(root, 'native', 'csrc', 'core', 'queue.h'), 'utf8');
    assert.ok(/PB2_CMD_DM_FEED\s*=\s*14/.test(qh), 'DM_FEED 必须是 14（8 留给兼容，11 起递增）');
    assert.ok(/PB2_CMD_DM_MODE\s*=\s*15/.test(qh));
    assert.ok(/PB2_CMD_DM_CLEAR\s*=\s*16/.test(qh));
    const js = fs.readFileSync(p.join(root, 'native', 'csrc', 'jsapi_player2.c'), 'utf8');
    assert.ok(/X\("dmFeed", js_dm_feed, 1\)/.test(js), '导出表必须含 dmFeed');
    assert.ok(/X\("dmMode", js_dm_mode, 2\)/.test(js));
    assert.ok(/X\("dmClear", js_dm_clear, 0\)/.test(js));
    const bp = fs.readFileSync(p.join(root, 'native', 'build.ps1'), 'utf8');
    assert.ok(/video\\dm_overlay\.c/.test(bp), '新源文件必须加进 build.ps1 的 \$p2src');
    /* 两个构建脚本的源列表必须同步 —— 3.5.27 只改了 build.ps1，真机是拿
     * build-wsl.sh 出的包，于是 dm_overlay.c 没进 so，dm_shutdown 变成
     * UND，设备 dlopen 报 `undefined symbol: dm_shutdown`，JS 静默回退 v1，
     * 屏幕上「视频显示链断开」。 */
    const bw = fs.readFileSync(p.join(root, 'tools', 'build-wsl.sh'), 'utf8');
    assert.ok(bw.indexOf('video/dm_overlay.c') > 0,
      'build-wsl.sh 的 P2SRC 必须同步加 dm_overlay.c');
    assert.ok(bw.indexOf('符号完整性') > 0,
      'build-wsl.sh 必须留符号完整性守卫（本项目前缀的 UND 即失败）');
  });

  test('client: getRawJson 不按 code 判失败（字幕文件没有 code）', async () => {
    const seen = [];
    const c = createClient({
      get: async (url, opts) => {
        seen.push(url);
        return { result: '{"font_size":0.4,"body":[{"from":0,"to":1,"content":"x"}]}' };
      }
    });
    const r = await c.getRawJson('https://i0.hdslb.com/bfs/subtitle/a.json');
    assert.ok(r.ok && Array.isArray(r.data.body) && r.data.body.length === 1);
    assert.strictEqual(seen.length, 1);
  });

  test('interact: 解析上游 edgeinfo_v2 节点（含选项/变量/结局）', () => {
    const node = itv.parseEdgeInfo({
      title: '4', edge_id: 5556092, is_leaf: 0,
      story_list: [
        { node_id: 1, edge_id: 1, title: '片头', cid: 127486603, cursor: 0 },
        { node_id: 5556092, edge_id: 5556092, title: '4', cid: 125499378, is_current: 1, cursor: 15 }
      ],
      edges: {
        questions: [{
          type: 2, duration: -1, pause_video: 1,
          choices: [
            { id: 5556133, cid: 125499249, option: 'A 砍死萌新', platform_action: 'JUMP 5556133 125499249', condition: '$H7g_64_PG2EVS>=1.00 && $H7g_64_PG2EVS<=80.00', is_default: 1 },
            { id: 5556135, cid: 0, option: 'C 直接失败', platform_action: 'JUMP 5556135 125502707', condition: '' }
          ]
        }]
      },
      preload: { video: [{ aid: 73267982, cid: 125499249 }] },
      hidden_vars: [{ id_v2: '$H7g_64_PG2EVS', value: 97, type: 2 }]
    }, 0);
    assert.strictEqual(node.cid, 125499378, '当前片段 cid 取 story_list.is_current');
    assert.strictEqual(node.edgeId, 5556092);
    assert.strictEqual(node.choices.length, 2);
    assert.strictEqual(node.choices[1].cid, 125502707, 'cid 缺失时用 platform_action 的 JUMP 兜底');
    assert.strictEqual(node.choices[0].isDefault, true);
    assert.strictEqual(node.choices[0].condition.indexOf('$H7g'), 0);
    assert.strictEqual(node.preload.length, 1);
    assert.strictEqual(node.isLeaf, false);
  });

  test('interact: 真实 edgeinfo_v2 —— story_list 是回溯链，cid 必须听调用方', () => {
    /* 抓包来源：av73267982 / graph_version=1762245（2026-11-08 匿名请求）。
     * 用 edge_id=48360986 请求「1 第一循环」时，story_list 仍返回
     * 「0 片头 / cid=245682070 / is_current=1」—— 拿它当当前 cid 会永远重播上一段。 */
    const data = {
      title: '1 第一循环', edge_id: 48360986, is_leaf: 0,
      story_list: [{
        node_id: 1, edge_id: 1, title: '0 片头', cid: 245682070,
        start_pos: 27000, is_current: 1, cursor: 0
      }],
      edges: {
        questions: [{
          type: 2, duration: -1, pause_video: 1, start_time_r: 300,
          choices: [
            { id: 48360987, cid: 125501208, option: 'A 相信告示牌，继续向前', platform_action: 'JUMP 48360987 125501208', is_default: 1 },
            { id: 48360988, cid: 125502505, option: 'B 有动静？回头看一眼', platform_action: 'JUMP 48360988 125502505', native_action: '$lMQqQ994Sk=3.00;$Zh4JACIiId=$Zh4JACIiId+1.00' }
          ]
        }]
      }
    };
    const n = itv.parseEdgeInfo(data, 125501208);
    assert.strictEqual(n.cid, 125501208, 'cid 必须用正在播的那一段，不能信 story_list');
    assert.strictEqual(n.edgeId, 48360986);
    assert.strictEqual(n.question.type, 2);
    assert.strictEqual(n.question.pauseVideo, true);
    assert.strictEqual(n.question.autoJump, false);
    assert.strictEqual(n.question.leadMs, 3000, 'start_time_r=300 → 3.00s');
    assert.strictEqual(n.question.durationMs, 0, '-1 = 不限时');
    assert.strictEqual(n.choices[0].auto, false);
    /* 没有 fallback 时才退回 story_list（旧行为保底） */
    assert.strictEqual(itv.parseEdgeInfo(data, 0).cid, 245682070);
  });

  test('interact: type=0 自动跳转片段与题面窗口', () => {
    const n0 = itv.parseEdgeInfo({
      title: '12', edge_id: 12, is_leaf: 0,
      edges: {
        questions: [{
          type: 0, duration: -1, pause_video: 0,
          choices: [{ id: 48361012, cid: 125505222, option: 'A ', platform_action: 'JUMP 48361012 125505222', is_default: 1 }]
        }]
      }
    }, 125505222);
    assert.strictEqual(n0.question.autoJump, true);
    assert.strictEqual(n0.question.pauseVideo, false);
    assert.strictEqual(n0.choices[0].auto, true, '空文本选项不是给人点的');
    const plan0 = itv.segmentEndPlan(n0, itv.visibleChoices(n0, {}));
    assert.strictEqual(plan0.kind, 'auto');
    assert.strictEqual(plan0.choice.cid, 125505222);
    assert.strictEqual(plan0.delayMs, itv.AUTO_JUMP_DELAY_MS);
    /* 题面窗口：3s 提前量 / 10s 倒计时 / 单位与钳制 */
    assert.strictEqual(itv.questionLeadMs(300), 3000);
    assert.strictEqual(itv.questionLeadMs(0), itv.CHOICE_LEAD_MS);
    assert.strictEqual(itv.questionDurationMs(10000), 10000);
    assert.strictEqual(itv.questionDurationMs(10), itv.MIN_CHOICE_COUNTDOWN_MS);
    assert.strictEqual(itv.questionDurationMs(-1), 0);
    assert.strictEqual(itv.questionDurationMs(1), itv.MIN_CHOICE_COUNTDOWN_MS);
    assert.strictEqual(itv.shouldShowChoices(7000, 10000, 3000), true);
    assert.strictEqual(itv.shouldShowChoices(6999, 10000, 3000), false);
  });

  test('interact: 片段结束计划（结局 / 自动跳 / 暂停等选择 / 默认项）', () => {
    const q = (over) => itv.parseEdgeInfo({
      is_leaf: 0,
      edges: { questions: [Object.assign({ type: 2, duration: -1, pause_video: 1, start_time_r: 300 }, over || {})] }
    }, 1);
    const choice = { id: 2, cid: 22, option: 'B', isDefault: true };
    assert.deepStrictEqual(itv.segmentEndPlan({ isLeaf: 1 }, [choice]), { kind: 'leaf' });
    assert.deepStrictEqual(itv.segmentEndPlan(q(), [choice]), { kind: 'wait', choice: choice, countdownMs: 0 });
    assert.deepStrictEqual(itv.segmentEndPlan(q({ duration: 10000 }), [choice]), { kind: 'wait', choice: choice, countdownMs: 10000 });
    assert.deepStrictEqual(
      itv.segmentEndPlan(q({ pause_video: 0 }), [choice]),
      { kind: 'auto', choice: choice, delayMs: itv.AUTO_CHAIN_DELAY_MS }
    );
    assert.deepStrictEqual(itv.segmentEndPlan(q({ type: 0, pause_video: 0 }), [choice]).kind, 'auto');
    assert.deepStrictEqual(itv.segmentEndPlan(q(), []), { kind: 'wait', choice: null, countdownMs: 0 });
    /* 复合赋值兼容（真实稿目前只用 $x=$x+1.00） */
    const v = itv.applyNativeAction('$x+=2;$y*=3', { $x: 1, $y: 2 });
    assert.strictEqual(v.$x, 3);
    assert.strictEqual(v.$y, 6);
  });

  test('interact: 条件表达式（比较 / && / || / 未知变量 / 不可解析）', () => {
    const vars = { '$a': 50, '$b': 0 };
    assert.strictEqual(itv.evalCondition('$a>=1.00 && $a<=80.00', vars), true);
    assert.strictEqual(itv.evalCondition('$a>80 || $b==0', vars), true);
    assert.strictEqual(itv.evalCondition('$a<10 && $b!=0', vars), false);
    assert.strictEqual(itv.evalCondition('$missing==0', vars), true, '未知变量按 0 解析');
    assert.strictEqual(itv.evalCondition('', vars), true);
    assert.strictEqual(itv.evalCondition('this is not an expression @@', vars), true, '解析不了不能藏选项');
    assert.strictEqual(itv.evalExpression('2+3*4', {}), 14);
    assert.strictEqual(itv.evalExpression('(2+3)*4', {}), 20);
  });

  test('interact: native_action 赋值、累积与随机变量刷新', () => {
    const v1 = itv.applyNativeAction('$x=1;$y=$x+2', {});
    assert.strictEqual(v1.$x, 1);
    assert.strictEqual(v1.$y, 3);
    const v2 = itv.applyNativeAction('$y=$y+1', v1);
    assert.strictEqual(v2.$y, 4);
    assert.strictEqual(v1.$y, 3, '不能改入参');
    const merged = itv.mergeHiddenVars({ '$x': 9 }, [
      { id_v2: '$x', value: 0, type: 1 },
      { id_v2: '$r', value: 97, type: 2 }
    ]);
    assert.strictEqual(merged.$x, 9, '普通变量保留本地累积值');
    assert.strictEqual(merged.$r, 97);
    const merged2 = itv.mergeHiddenVars(merged, [{ id_v2: '$r', value: 12, type: 2 }]);
    assert.strictEqual(merged2.$r, 12, '随机值每节点刷新');
  });

  test('interact: 可见选项条件过滤、默认项、连播窗口与片段 item', () => {
    const node = {
      choices: [
        { id: 1, cid: 11, option: '低', condition: '$v>=1 && $v<=80', isHidden: false },
        { id: 2, cid: 22, option: '高', condition: '$v>=81', isHidden: false, isDefault: true },
        { id: 3, cid: 33, option: '隐藏', condition: '', isHidden: true }
      ]
    };
    const low = itv.visibleChoices(node, { $v: 50 });
    assert.deepStrictEqual(low.map((c) => c.id), [1]);
    assert.strictEqual(itv.defaultChoice(low), null);
    const high = itv.visibleChoices(node, { $v: 95 });
    assert.strictEqual(itv.defaultChoice(high).cid, 22);
    /* 条件全不满足时退回所有非隐藏项，不能把用户锁死 */
    assert.strictEqual(itv.visibleChoices({ choices: [node.choices[0]] }, { $v: 999 }).length, 1);
    assert.strictEqual(itv.shouldShowChoices(2000, 10000, 8000), true);
    assert.strictEqual(itv.shouldShowChoices(1000, 10000, 8000), false);
    assert.strictEqual(itv.shouldShowChoices(9999, 0), false);
    const item = itv.buildSegmentItem({ bvid: 'BV1UE411y7Wy', title: '互动' }, node, high[0]);
    assert.strictEqual(item.cid, 22);
    assert.strictEqual(item.useCid, true);
    assert.strictEqual(item.edgeId, 2);
  });

  test('interact: edgeinfo_v2 请求参数与失败归一', async () => {
    const seen = [];
    const client = {
      request: async (path, q) => {
        seen.push({ path: path, q: q });
        return { ok: true, code: 0, data: { title: '片头', edge_id: 1, edges: { questions: [] } } };
      }
    };
    const r = await itv.fetchEdgeInfo(client, 'BV1UE411y7Wy', 155446, 0);
    assert.ok(r.ok && r.node.title === '片头');
    assert.strictEqual(seen[0].path, '/x/stein/edgeinfo_v2');
    assert.strictEqual(seen[0].q.graph_version, 155446);
    assert.strictEqual(seen[0].q.edge_id, undefined, '0/留空 = 起始模块');
    const bad = await itv.fetchEdgeInfo(client, 'BV1UE411y7Wy', 0, 0);
    assert.ok(!bad.ok && bad.stage === 'param');
  });

  test('playurl: durl 回退也要带 timelength（互动片段时长）', () => {
    const r = parseHtml5Response({
      ok: true, code: 0,
      data: { timelength: 82000, durl: [{ url: 'https://upos.bilivideo.com/a.flv' }] }
    });
    assert.ok(r.ok);
    assert.strictEqual(r.durationMs, 82000);
  });

  test('device: 字幕保留带让物理视频矩形同步收窄', () => {
    const p = dp.buildProfile({ env: { width: 936, height: 280, model: 'X7 Pro' } });
    const full = dp.playVideoRectsFor(640, 360, p, false, null);
    const box = {
      x: p.videoArea.x, y: p.videoArea.y,
      width: p.videoArea.width, height: p.videoArea.height - sub.CC_BAR_H
    };
    const small = dp.playVideoRectsFor(640, 360, p, false, box);
    /* 3.5.32：宽度按 64 网格取，262 与 280 都落到 256，所以只要求「不变大」 */
    assert.ok(small.physical.width <= full.physical.width, '矩形必须跟着洞一起缩小（不许变大）');
    assert.ok(small.physical.height <= full.physical.height, '信箱适配后宽度也不许变大');
    assert.ok(small.physical.x >= 0 && small.physical.y >= 0, '缩小后仍在面板内');
  });

  test('页面接线: 字幕带/选项面板/连播入口都必须在主页落地', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    assert.ok(/planBands\(/.test(vue) && /videoBoxStyle/.test(vue), '中列四段几何必须由 planBands 驱动');
    assert.ok(/bandPx\(\)/.test(vue) && /applyVideoGeometry/.test(vue), '控件/字幕变化要热更新视频矩形');
    assert.ok(/handleSegmentEnd\(\)/.test(vue) && /scheduleAutoChain/.test(vue), '末尾要触发连播');
    assert.ok(/segmentEndPlan/.test(vue) && /startChoiceCountdown/.test(vue), '片尾按题型等选择/自动跳');
    assert.ok(/it\.visible = false/.test(vue) && /interact\.pending/.test(vue), '新片段不能一进来就抢评论区');
    assert.ok(/onChoiceTap/.test(vue) && /gotoEdge/.test(vue) && /onInteractBack/.test(vue), '每段选项/回退');
    assert.ok(/cc-bar/.test(vue) && /\.cc-bar/.test(less) && /\.ip-choice/.test(less));
    /* 悬浮控件：一条底部控制条（返回/播放/时间/轨道/±10s/字幕/全屏）。
     * 第十四轮删掉顶端那条 18px 标题带 —— 用户要「视频占满、进度条别占地方」，
     * 这块屏上省下的每一像素都直接变成画面宽度。标题在左列本来就有，
     * 暂停标记改由播放键（暂停态实心品牌粉）承载。 */
    assert.ok(/pright-bar/.test(vue) && /\.pright-bar/.test(less),
      '进度条要落地（3.5.12 起住评论区顶部，中列那条已删）');
    assert.ok(!/class="chrome-top"/.test(vue), '顶栏不许再回来（它吃掉 18px 画面高度）');
    assert.ok(/onVideoTap/.test(vue) && /setChrome\(/.test(vue), '单击画面显隐控件');
    /* 【3.5.11】底部条只剩「时间/轨道/时间」；播放/±10s/字幕/全屏搬到左列，
     * 全屏退出仍然只有右列面板的 .fsp-exit 一处。 */
    assert.ok(/pleft-ctrl/.test(vue) && /\.pleft-ctrl/.test(less), '左列控制条要落地');
    assert.ok(/pctrl-play/.test(vue) && /onSeekStep\(-10000\)/.test(vue) &&
      /onCcToggle/.test(vue),
      '播放/±10s/字幕都要在左列控制条里');
    /* 【3.5.13】全屏键与整块面板下线（用户 m20514：主界面已经填满）。
     * 剩下的 4 颗靠 .pctrl-btn 的 flex-grow:1 自动等分补位。 */
    assert.ok(!/onToggleFull/.test(vue) && !/class="pctrl-btn" @click="onToggleFull"/.test(vue),
      '全屏入口必须彻底移除');
    assert.ok(/\.pctrl-btn\s*\{[\s\S]{0,220}flex-grow:\s*1/.test(less),
      '剩下 4 颗必须靠 flex-grow 等分铺满左列（不许写回固定宽度）');
    assert.ok(!/cb-back/.test(vue), '底部条不许再有返回键（全屏退出只在右列面板）');
    /* 【3.5.11】±10s 搬到左列，底部条里不再有 .cb-step；
     * .cb-step 的样式这条也一并作废（左列改用 .pctrl-btn + .pctrl-t）。 */
    assert.ok(!/cb-step/.test(vue), '底部条不许再有 ±10s');
    assert.ok(/pctrl-t/.test(vue) && /\.pctrl-t/.test(less), '±10s 用左列的控制条按钮');
    assert.ok(/pctrl-play/.test(vue) && /\.pctrl-play/.test(less),
      '播放/暂停由左列 .pctrl-play 承载（中列那条控制条 3.5.12 已删）');
    assert.ok(/pl-tv/.test(vue) && /\.pl-tv/.test(less) && /startLoadingAnim/.test(vue), '加载动画要落地');
    const ps = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'play_session.js'), 'utf8');
    assert.ok(/item\.useCid/.test(ps), '播放链必须支持互动片段 cid 覆盖');
    assert.ok(/bandPx/.test(ps) && /bandBox/.test(ps), 'openVideo 必须把顶栏/字幕/控制条算进矩形');
    assert.ok(/band\.full/.test(ps), '沉浸态的信箱盒子必须从视口原点起（左右列让位）');
  });

  test('页面接线: 停滞看门狗走命名常量（三档阈值不许写回字面量）', () => {
    const ps = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 同一个 8000 原来在「息屏留证据」与「A/V 巡检」两处各写一遍、15000 在两处
     * 各写一遍 —— 改一处忘另一处就会留下「A/V 档比 hard 档还激进」这种自相矛盾的
     * 配置。三档统一成常量，改动点只剩常量本身。 */
    assert.ok(/const STALL_SILENT_MS = 8000;/.test(ps), '静默档 8s 必须成常量');
    assert.ok(/const RESYNC_GIVEUP_MS = 15000;/.test(ps), '重同步让位上限 15s 必须成常量');
    assert.ok(/const HARD_STALL_MS = 25000;/.test(ps), '双链路假死档 25s 必须成常量');
    assert.ok(/st\.videoStallMs > STALL_SILENT_MS/.test(ps), 'A/V 巡检必须用静默档常量');
    assert.ok(/st\.videoStallMs > HARD_STALL_MS/.test(ps), '假死档必须用常量');
    assert.ok(/\|\| 0\) > RESYNC_GIVEUP_MS\)/.test(ps), '两个看门狗的让位上限必须同源');
    assert.ok(!/st\.videoStallMs > 8000/.test(ps), '阈值不许留字面量（改一处忘一处就是 bug）');
    assert.ok(!/st\.videoStallMs > 25000/.test(ps), '阈值不许留字面量');
  });

  test('页面接线: 沉浸态（点画面藏/显侧栏 + 双击暂停）+ 六档跳转键', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    /* 【3.5.13】沉浸态：状态、占位、矩形、双击 —— 少一个就会出现"点了没反应"
     * 或"画面和挖洞错位"。 */
    assert.ok(/ui\.side/.test(vue) && /setSide\(next\)/.test(vue), '沉浸状态必须落在页面上');
    assert.ok(/\{ chrome: true, frame: 0, side: false \}/.test(vue), 'ui.side 初始必须 false');
    assert.ok(!/ui\.full/.test(vue) && !/playFull/.test(vue), '全屏状态必须彻底删除');
    /* 左右两列在沉浸态让位 = 换成不透明黑占位（不能 v-if 掉，否则中列会左移）。 */
    assert.ok(/<div v-if="ui\.side" class="pside-fill" :style="L\.playLeft">/.test(vue),
      '沉浸态左列必须保留宽度、只铺纯黑占位');
    assert.ok(/<div v-if="ui\.side" class="pside-fill" :style="L\.playRight">/.test(vue),
      '沉浸态右列必须保留宽度、只铺纯黑占位');
    /* 3.6.14：整页旋转预览已撤，左列回到「无条件渲染」。 */
    assert.ok(/<div v-if="mode === 'play'" class="pleft"/.test(vue),
      '左列容器在任何状态下都要渲染（宽度占位决定中列位置）');
    assert.ok(/exitFullForInteract/.test(vue), '互动题面出现必须先退沉浸（否则没有可点的地方）');
    assert.ok(/canAutoHide/.test(vue) && /scheduleAutoHide/.test(vue) && /clearAutoHide/.test(vue),
      '控件要能静默自动收起');
    /* 双击：仲裁窗口必须是有名字的常量，且走 onTogglePlay。 */
    assert.ok(/const TAP_DELAY_MS = 2[0-9]0;/.test(vue),
      '单击/双击仲裁窗口必须是 200~290ms 的命名常量（实测手感区间）');
    assert.ok(/this\._tapT = 0;/.test(vue), '_tapT 句柄必须初始化（否则第一击 clearTimeout(null)）');
    /* 字幕：独立的 18px 单行带 */
    assert.ok(/ccBarVisible/.test(vue) && /class="cc-bar"/.test(vue) && /\.cc-bar/.test(less),
      '字幕必须是独立的一条 18px 带子');
    assert.ok(/ccBarVisible\(\)\s*\{[\s\S]{0,120}return this\.bands\.cc > 0;/.test(vue),
      '字幕带的渲染条件只能看几何（bands.cc），不能看"当前有没有台词"');
    assert.ok(/\.cc-bar\s*\{[\s\S]*?background-color:\s*#000000/.test(less),
      '字幕带必须铺纯黑（空台词时也是它挡住上一屏）');
    /* 左列控制条：播放 / -10s / +10s / 字幕（全屏键 3.5.13 移除） */
    assert.ok(/onSeekStep\(-10000\)/.test(vue) && /onSeekStep\(10000\)/.test(vue), '±10s 跳转');
    assert.ok(!/onToggleFull/.test(vue), '全屏键必须移除');
    assert.ok(/class="pright-bar"/.test(vue) && !/cb-fs/.test(vue),
      '右列那条只有进度条本体，不许再有全屏键');
    assert.ok(/AUTO_HIDE_MS/.test(vue), '自动收起用统一常量');
  });

  test('页面接线: 几何恒定 —— 只有字幕带会改矩形，全屏与控件显隐一像素不动', () => {
    /* 真机第十轮证据：点一下隐藏进度条，画面变宽却被推到下半屏、底部被裁。
     * 根因不是 native 的 setRect 写得不对，而是 X7 的 videoscale 输出 caps 在
     * 起播时按 g_w.rect 定死，运行期改 render-rectangle 必然拿旧 buffer 贴新矩形。
     *
     * 【第二十一轮】全屏也加入"不许改矩形"的阵营：它只把控件挪到右列，
     * 中列几何（视频洞 / 字幕带 / 底部条占位）与普通态逐像素相同。
     * 于是 applyVideoGeometry 只剩唯一一个放行原因：cc（开/关字幕那 18px）。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    assert.ok(/topH: 0/.test(vue), '顶栏高度必须是 0（第十四轮删除）');
    assert.ok(/cc: this\.ccActive/.test(vue),
      '字幕带只在真有句子时占 18px（默认 0 高，画面最大）');
    /* 只查 bands() 函数体：canAutoHide 那处传 ui.chrome 是另一回事（它判要不要
     * 计时自动收起，跟几何无关）。 */
    assert.ok(!/bands\(\) \{[\s\S]{0,700}?ui\.chrome/.test(vue),
      '控件显隐不许进几何（它只换 DOM 内容，不改矩形）');
    assert.ok(!/bands\(\) \{[\s\S]{0,700}?fsSide/.test(vue),
      '全屏也不许进几何（唯一几何源是普通态那份）');
    assert.ok(/barH: 0/.test(vue),
      '中列不再有控制条段（进度条在左列，不参与中列分段）');
    assert.ok(/class="pstage"/.test(vue) && /\.pstage\s*\{/.test(less),
      '视频 + 字幕要成一组');
    /* 沉浸态只换左右两列的内容：两列纯黑占位，中列一个像素不动。 */
    assert.ok(/<div v-if="ui\.side" class="pside-fill"/.test(vue) && /\.pside-fill\s*\{/.test(less),
      '沉浸时左右列必须保留宽度、只铺纯黑占位（不能 v-if 掉，否则中列会左移）');
    assert.ok(/<div v-if="mode === 'play'" class="pleft"/.test(vue),
      '左列容器在全屏态也要渲染（宽度占位决定中列位置）');
    /* 【3.5.32】进度条搬到左列（用户 m02342-1：要压在播放键/±10s/字幕那一排上方）。
     * 类名仍叫 pright-bar（历史名，改它要连带 diag/less/多轮断言），
     * 但它现在的父级是 .pleft，位置断言改看左列。 */
    assert.ok(/<div v-if="!isLivePlay" class="pright-bar"/.test(vue),
      '进度条常驻（显隐只由直播态决定，跟 ui.chrome 无关）');
    /* 3.6.14：左列恢复无条件渲染，这里只认 class 锚点。 */
    const iLeft = vue.indexOf('class="pleft" :style="L.playLeft"');
    const iBar = vue.indexOf('class="pright-bar"');
    const iCtrl = vue.indexOf('class="pleft-ctrl"');
    assert.ok(iLeft > 0 && iBar > iLeft && iCtrl > iBar,
      '进度条必须排在左列容器之后、控制条之前（用户要求它在播放键正上方）');
    assert.ok(!/class="pright"[\s\S]{0,4000}?class="pright-bar"/.test(vue),
      '右列里不许再出现进度条');
    /* 轨道宽同源：原生控件宽度来自 barSlots → seekMetrics(左列宽) */
    assert.ok(/barSlots\(\) \{[\s\S]{0,160}seekMetrics\(this\.L\.num\.left\)/.test(vue),
      '轨道宽必须按进度条所在列（左列）的宽算');
    assert.ok(/<seekbar[\s\S]{0,240}?:style="trackStyle"/.test(vue),
      '原生 seekbar 的宽度必须走 trackStyle');
    assert.ok(/trackStyle\(\) \{[\s\S]{0,80}?this\.seekTrackW/.test(vue),
      'trackStyle 必须用 seekTrackW（= seekMetrics(右列宽)）');
    assert.ok(/onBarTap/.test(vue), 'onBarTap 保留（全屏面板与互动面板仍在用）');
    assert.ok(/const isCc = tag === 'cc'/.test(vue),
      '字幕带出现/消失是唯一允许改矩形的原因');
    assert.ok(!/isFull/.test(vue.slice(vue.indexOf('async applyVideoGeometry'), vue.indexOf('async applyVideoGeometry') + 1600)),
      'applyVideoGeometry 里不许再给 full-* 开绿灯');
  });

  test('页面接线: seek 后字幕锚点三处修法（3.5.32 拖进度条字幕不同步）', () => {
    /* 用户 m02342 的 bug：拖完进度条画面音频都对，字幕却还停在拖动前的位置，
     * 而且不会自己恢复。链路是三段各自漏一次：
     *   ① seekTo 松手瞬间把 positionMs 写成 goal，但字幕钟只认 _ccAnchor
     *      —— 锚点还是旧位置，250ms 的字幕钟继续按旧锚点外推；
     *   ② tick 用 st.positionMs 建锚点，而 seek 窗口内 native 报的还是老位置，
     *      每 tick 都把字幕摁回旧值（这才是「不自己恢复」的原因）；
     *   ③ native 确认落点后要按它报回来的位置解冻重锚。
     * 三条都在源码里，下面按「函数切片 + 位置序」锁住，改坏任何一条都会红。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    // 注意：'if (this.interact.active' 在文件更靠前处也出现过（互动面板初始化），
    // 必须从 posStalled 的位置往后找，否则 slice 出负数长度=空串。
    const iTick = vue.indexOf('const posStalled = ');
    const tick = vue.slice(iTick, vue.indexOf('if (this.interact.active', iTick));
    const seekFn = vue.slice(vue.indexOf('async seekTo(targetMs)'), vue.indexOf('async reopenAt(targetMs)'));
    const clock = vue.slice(vue.indexOf('this._ccClock = setInterval('), vue.indexOf('}, 250);'));
    assert.ok(tick.length > 200 && seekFn.length > 200 && clock.length > 200,
      '三个切片都要有内容 —— 锚点/seek/字幕钟源码被改名就会先在这里红');

    // ① tick：seek 窗口内锚点必须跟 play.positionMs（落点），不能跟 st.positionMs（旧位置）
    assert.ok(tick.indexOf('const anchorPos = seekBusy ?') >= 0,
      'tick 要按 seekBusy 选锚点来源');
    assert.ok(/anchorPos = seekBusy \? Math\.max\(0, Math\.floor\(this\.play\.positionMs \|\| 0\)\) : posNow;/.test(tick),
      'seek 窗口内锚点取 play.positionMs（落点），否则字幕被摁在旧位置');
    assert.ok(!/pos: st\.positionMs/.test(tick),
      'tick 里不许再拿 st.positionMs 建锚点（那是旧位置）');
    assert.ok(/pos: anchorPos,/.test(tick), '锚点对象必须用上面算好的 anchorPos');

    // ② seekTo：下发前按 goal 冻结重锚，顺序必须是 positionMs=goal → 重锚 → seekToAbsolute
    const iSetPos = seekFn.indexOf('this.play.positionMs = goal;');
    const iFreeze = seekFn.indexOf('this._ccAnchor = { pos: goal, at: Date.now(), frozen: true };');
    const iNative = seekFn.indexOf('await seekToAbsolute(');
    assert.ok(iSetPos > 0, 'seekTo 要先本地写落点');
    assert.ok(iFreeze > iSetPos, 'seekTo 必须在写落点之后重锚');
    assert.ok(iNative > iFreeze, '重锚要排在 seekToAbsolute 之前（否则起播那 500ms 里字幕超前）');

    // ③ seekTo：native 回报后用它的 positionMs 重锚，但**必须仍然冻结**（3.6.3）
    const iLand = seekFn.indexOf('this.play.positionMs = r.positionMs;');
    const iReanchor = seekFn.indexOf('this._ccAnchor = { pos: r.positionMs, at: Date.now(), frozen: true };');
    assert.ok(iLand > 0, 'seekTo 要把 native 报回来的位置写回');
    assert.ok(iReanchor > iLand, '落点确认后要用 r.positionMs 重锚');
    assert.ok(!/frozen: false/.test(seekFn),
      'seekTo 里不许再解冻：seekToAbsolute 的 ok 只代表 native 受理，画面还在重建（真机 1.2~1.8s 才出帧），' +
      '一解冻 250ms 字幕钟就抢跑。解冻统一交给 tick 的 seek 段');

    // ④ 字幕钟与弹幕钟都只认这一个锚点，不许各走一套
    assert.ok(/this\.tickDm\(this\._ccAnchor && !this\._ccAnchor\.frozen/.test(clock),
      '弹幕钟搭字幕钟这趟车，读同一个锚点');
    assert.ok(/const a = this\._ccAnchor;/.test(clock), '字幕钟直接读 _ccAnchor');
    assert.ok(/Math\.min\(CC_EXTRAP_MAX_MS/.test(clock), '外推必须有上限（卡顿时字幕会飞出去）');
    assert.ok(/dmClockPos\(\) \{[\s\S]{0,200}?this\._ccAnchor/.test(vue),
      'dmClockPos 也要读 _ccAnchor，不能只看 play.positionMs');

    // ⑤ 换片复位：resetExtras 必须把锚点置空，否则新片一起播就带着上一支的锚点外推
    const iReset = vue.indexOf('resetExtras() {');
    // 只取方法体开头 800 字：`_ccAnchor = null` 在第三行就出现，窗口收窄后
    // 别的同名方法（各 clearXxx）也清锚点就不会替它蒙对。
    const resetFn = vue.slice(iReset, iReset + 800);
    assert.ok(iReset > 0, 'resetExtras 必须存在');
    assert.ok(/this\._ccAnchor = null;/.test(resetFn) && resetFn.indexOf('this._ccAnchor = null;') < 300,
      'resetExtras 头部就要清 _ccAnchor');
    assert.ok(/this\._ccAnchor = null;/.test(resetFn),
      'resetExtras 必须清 _ccAnchor（换片不清会让新片按旧锚点外推）');
    assert.ok(/this\._tickPos = -1;/.test(resetFn) && /this\._tickFrames = -1;/.test(resetFn),
      '停滞判据的两个基线也要一起复位，否则首 tick 会被判成 posStalled');
  });

  test('页面接线: 关闭图文评论面板要一并退出评论详情（3.5.33 残留 bug）', () => {
    /* 用户 m02401-2 的评论详情页是「整块替换右列」，返回图文时必须退干净。
     * 播放态有 resetExtras() 兜底，图文态不走 openVideo，只能靠 closeComments()。
     * 漏了这一步的症状很具体：点「返回图文」再点图标栏开评论，面板一开直接
     * 是上一条的详情页，用户看不到评论列表 —— 看起来像评论列表丢了。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const fn = vue.slice(vue.indexOf('closeComments() {'), vue.indexOf('onIbarBack() {'));
    assert.ok(fn.length > 0 && fn.length < 2000, 'closeComments 切片要落在两个方法之间');
    assert.ok(fn.indexOf('this.replyDetail = null;') > 0,
      '关闭面板必须清 replyDetail，否则再开会直接进详情页');
    assert.ok(fn.indexOf('this.replyOpen = { root: 0') > 0,
      '关闭面板必须同时清 replyOpen（子回复缓存与展开进度）');
    const iOpen = fn.indexOf('this.commentsOpen = false;');
    const iDetail = fn.indexOf('this.replyDetail = null;');
    assert.ok(iOpen > 0 && iDetail > iOpen,
      '先置 commentsOpen=false 再清 replyDetail：中途若有渲染回调，看到的已经是关态');
  });

  test('页面接线: 没有简介的视频不显示简介框（3.6.0）', () => {
    /* 用户 m04389：「暂无简介的视频就干脆不显示简介框」。
     * 以前的写法是 playDesc() 里兜一句「（暂无简介）」，模板无条件渲染
     * .desc-box —— 结果是右列最上面一块只有四个字加「展开简介 ▼」的空卡。
     * 右列只有 274 宽、正文又要往下挤，这几十像素是右列里最贵的一段。
     * 现在门控在 hasDesc（去空白后非空），playDesc 本身不再造任何占位文案。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 判据落在 playDesc 的函数体上，不是整份文件：注释里提到「（暂无简介）」
     * 是在记录这段历史，不是还在渲染它 —— 整文件 includes 会把说明文字也算进去。 */
    const iPD = vue.indexOf('playDesc() {');
    assert.ok(iPD > 0, 'playDesc 必须存在');
    /* 切片只到「【3.6.0】简介框是否出现」那段注释之前：hasDesc 上方的注释
     * 本身就在讲「（暂无简介）」这个历史占位，算进切片会让断言永远红。 */
    const pdBody = vue.slice(iPD, vue.indexOf('【3.6.0】简介框是否出现', iPD));
    assert.ok(pdBody.length > 0 && pdBody.length < 800, 'playDesc 切片要落在两个 computed 之间');
    assert.ok(!pdBody.includes('暂无简介'),
      'playDesc 不许再造「（暂无简介）」占位：有了它 hasDesc 永远为真，门控等于没做');
    const iDesc = vue.indexOf('class="desc-box"');
    assert.ok(iDesc > 0, '右列简介框必须还在（只是多一个门控）');
    /* 3.6.11：竖屏模式的「评论」页不显示简介（简介搬到「详情」页），门控是
     * hasDesc + 页签，缺一不可。 */
    assert.ok(/<div v-if="hasDesc && \(!vpMode \|\| vpTab === 'desc'\)" class="desc-box"/.test(vue),
      '简介框必须由 hasDesc 门控（竖屏模式再看 vpTab），否则没有简介的稿件仍会画一块空卡');
    const fn = vue.slice(vue.indexOf('hasDesc() {'), vue.indexOf('hasDesc() {') + 400);
    assert.ok(/const d = this\.playDesc;/.test(fn), 'hasDesc 必须读 playDesc（保持单一真源，别另算一遍 session.desc）');
    assert.ok(/const t = d\.trim\(\);/.test(fn),
      '判据是去空白后非空：只填空格/换行的稿子与真没填等价，不能只看 typeof d === \'string\'');
    assert.ok(/DESC_PLACEHOLDER_RE\.test\(t\)/.test(fn),
      '还要滤掉「伪简介」（整段只有一个「-」或「——」）：真机上一大票稿件就是这样，渲染出来仍是一块只有短横的空卡，等于这个门控没做');
    const iRe = vue.indexOf('const DESC_PLACEHOLDER_RE =');
    assert.ok(iRe > 0, '伪简介正则必须作为常量提在文件顶部（别塞进 computed 里每帧重编）');
    const reLine = vue.slice(iRe, vue.indexOf('\n', iRe));
    assert.ok(reLine.indexOf('^[') > 0 && reLine.indexOf(']+$') > 0 && reLine.indexOf('\\s') > 0,
      '伪简介正则必须是「全是标点/空白」，任何含文字或数字的简介都不能被误判');
    const pd = vue.slice(vue.indexOf('playDesc() {'), vue.indexOf('playDesc() {') + 300);
    assert.ok(/return s\.desc \|\| '';/.test(pd), 'playDesc 只透出原文字段，不做展示层兜底');
    /* 【3.6.4】Bug2「点展开简介没反应、还是只 4 行」：falcon 的 lines 是 text 的
     * 创建期节点属性，同一个节点靠 :class 去掉 .desc-text-fold 撤不掉 lines:4，展开态
     * 永远 4 行。修法是折叠/展开两个独立 text 节点 + 不同 key（同 tag 的 v-if/v-else
     * 在 Vue2 里是原地 patch，只加 v-if 等于没拆）。 */
    const iFold = vue.indexOf('class="desc-text desc-text-fold"');
    assert.ok(iFold > 0, '折叠态 text 必须带 desc-text + desc-text-fold 两个类');
    const foldTag = vue.slice(vue.lastIndexOf('<text', iFold), iFold);
    assert.ok(/v-else/.test(foldTag) && /:key=/.test(foldTag),
      '折叠态必须是 v-else 分支且带独立 key（同 tag 的 v-if/v-else 会原地 patch，等于没拆）');
    const iOpenTag = vue.indexOf('class="desc-text">{{ playDesc }}');
    assert.ok(iOpenTag > 0, '展开态必须是独立的 text 节点（class 只有 desc-text 一个）');
    const openTag = vue.slice(vue.lastIndexOf('<text', iOpenTag), iOpenTag);
    /* 3.6.11：竖屏模式的「详情」页没有「展开简介」那一下，直接走展开态（全文交给 scroller）。 */
    assert.ok(/v-if="descOpen \|\| vpMode"/.test(openTag) && /:key=/.test(openTag),
      '展开态必须是 v-if="descOpen || vpMode" 且带另一个 key');
    assert.ok(!/desc-text-fold/.test(openTag), '展开态不许带 desc-text-fold（那就是 lines:4）');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    const iFoldCls = less.indexOf('.desc-text-fold {');
    assert.ok(iFoldCls > 0, '.desc-text-fold 必须存在');
    const foldBody = less.slice(iFoldCls, less.indexOf('}', iFoldCls));
    assert.ok(/lines: *4/.test(foldBody), '折叠态仍是 4 行（用户原话「只展示4行」）');
    const iOpenCls = less.indexOf('.desc-text {');
    assert.ok(iOpenCls > 0, '.desc-text 必须存在');
    const openBody = less.slice(iOpenCls, less.indexOf('}', iOpenCls));
    assert.ok(!/lines:/.test(openBody), '展开态 .desc-text 不许出现 lines —— 出现就又回到 Bug2');
  });

  test('页面接线: seek 等首帧期间不出字幕，两个分支都要按 native 位置重锚（3.6.1）', () => {
    /* 用户 m04652：「字幕和视频拖拽后还是不同步，画面会卡黑顿一下才出现，
     * 而字幕是直接出现的」。真机日志每条都是这个形状：
     *   seek 首帧到达 耗时=2017ms frames=0 pos=291239 target=291239 anchor=291239
     * 即 seek 一开始就把 _ccAnchor 钉在落点，而画面还在重建（frames=0）。
     * frozen 只禁外推、不禁「显示 anchor.pos 那一句」，所以字幕抢跑了。
     * 修法两条：① subtitleText 在 _seekNoteAt>0 时返回空串；
     *          ② 首帧到达 / 4s 超时两个分支都按 st.positionMs 重锚（不等下一 tick）。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const st = vue.slice(vue.indexOf('subtitleText() {'), vue.indexOf('ccStatusLine() {'));
    assert.ok(st.length > 0 && st.length < 2000, 'subtitleText 切片要落在两个 computed 之间');
    assert.ok(/if \(!this\.ccActive \|\| !this\.ccOwned\) return '';/.test(st),
      '原来的两道门（开着 / 归属本 cid）必须保留');
    assert.ok(/if \(this\._seekNoteAt > 0\) return '';/.test(st),
      'seek 等首帧期间必须不出字幕，否则画面还在黑屏字幕已经到落点了');
    assert.ok(st.indexOf('this._seekNoteAt > 0') < st.indexOf('cueAt('), 'seek 门要在取句之前');
    /* 【3.6.6 修「拖完进度条后字幕再也不出现」】subtitleText 是 computed，依赖只在
     * 求值那一刻采集。3.6.1 把 seek 门放在取句之前，seek 窗口里它提前 return ''，
     * 根本没读到 cc.posMs → cc.posMs 没进依赖表；_seekNoteAt 又是普通实例属性，
     * 归零不触发失效，之后 cc.posMs 每 250ms 变化也不在依赖里 → computed 永久返回
     * 缓存的空串，正式出帧后字幕再也不出来，直到关再开（cc.on 变化）才重新求值。
     * 所以必须**先读位置再判门**，让 cc.posMs 无论如何都进依赖表；取句也一样用它。 */
    assert.ok(/const ccPos = this\.cc\.posMs;/.test(st),
      'cc.posMs 必须在 seek 门之前读出来，否则 seek 之后 computed 不再依赖它，字幕永远不出来');
    assert.ok(st.indexOf('const ccPos = this.cc.posMs;') < st.indexOf('this._seekNoteAt > 0'),
      'cc.posMs 的读取必须在 seek 门之前（依赖采集时机）');
    assert.ok(/return cueAt\(this\.cc\.cues, ccPos \+ CC_LEAD_MS\);/.test(st),
      '取句要用提前读出的 ccPos，别在 return 里再读一次（那样门内分支仍然不依赖 cc.posMs）');
    /* 【3.6.3】真机日志每条都是「seek 首帧到达 耗时=1187~1838ms frames=0」——判据成立的
     * 那一刻 native 帧计数还是 0，画面根本还没出。原因是 session.c:4255 起 do_seek 收尾
     * 顺序 patch_position → patch_seek(0) → pb2_probe_reset()：pending 落回与帧计数归零
     * 同一瞬间，而 seekNoteDone 的 nearTarget 因位置被 patch 成落点恒真 → 提前 0.3~1.2s
     * 判完成 → 门禁解除 → 字幕先张嘴。probe_reset 保证帧计数从 0 起算，frames>0 就是
     * 新管线真出过帧，所以 tick 必须再压这一条硬判据。 */
    assert.ok(/const frameReady = Number\(st\.frames\) > 0;/.test(vue),
      'tick 的 seek 段必须要求新管线真的出过帧（frames>0），不能只靠 nearTarget');
    assert.ok(/frameReady &&/.test(vue), 'frameReady 必须真的参与 seekNoteDone 的判据（跨行 && 后跟 seekNoteDone）');
    assert.ok(/frameReady &&\s*\r?\n\s*seekNoteDone\(st,/.test(vue), 'frameReady 与 seekNoteDone 必须是同一个 if 的两个条件');
    /* 【3.6.3】「关字幕再开，字幕与画面不同步」：关着时 250ms 字幕钟把 cc.posMs 归零
     * 并早退，_ccAnchor 只在 1s tick 里重建 → 重开瞬间 ccActive 立刻为真，但 cc.posMs
     * 还是开关前的旧值（甚至 0），字幕按旧锚点张嘴。onCcToggle 必须自己重锚。 */
    const iTog = vue.indexOf('async onCcToggle() {');
    assert.ok(iTog > 0, 'onCcToggle 必须存在');
    /* 3.6.5 起 onCcToggle 里多了一次 readStatus 求新鲜位置，窗口放宽 */
    const togFn = vue.slice(iTog, iTog + 2600);
    assert.ok(/this\.cc\.posMs = nowPos;/.test(togFn),
      '重开字幕必须立刻把 cc.posMs 对齐当前播放位置（关着时字幕钟早退，它停在旧值）');
    assert.ok(/this\._ccAnchor = \{/.test(togFn),
      '重开字幕必须重建 _ccAnchor，否则按关闭前的旧锚点张嘴 = 关再开不同步');
    assert.ok(/const seekBusy = this\._seekNoteAt > 0;/.test(togFn),
      '重开的锚点在 seek 窗口内必须保持冻结，别让字幕追上还在重建的画面');
    const iCA = vue.indexOf('ccActive() {');
    const ca = vue.slice(iCA, iCA + 260);
    assert.ok(ca.length > 0 && ca.indexOf('_seekNoteAt') < 0,
      'ccActive 不许读 _seekNoteAt：字幕带高度跟着跳会让 native 重建管线');
    const iNote = vue.indexOf('if (this._seekNoteAt > 0) {');
    assert.ok(iNote > 0, 'tick 的 seek 段必须存在');
    const seg = vue.slice(iNote, iNote + 4600);
    const iDone = seg.indexOf('seekNoteDone(st,');
    const iTimeout = seg.indexOf('waited > SEEK_NOTE_TIMEOUT_MS');
    assert.ok(iDone > 0 && iTimeout > iDone, '两个分支的顺序不能被改动');
    const doneSeg = seg.slice(iDone, iTimeout);
    const timeoutSeg = seg.slice(iTimeout, iTimeout + 900);
    for (const pair of [['首帧到达', doneSeg], ['等首帧超时', timeoutSeg]]) {
      assert.ok(/this\._ccAnchor = \{/.test(pair[1]),
        pair[0] + '分支必须重锚，否则字幕停在 seekTo 写下的 goal 上（真机 target=163722 而 pos=529801）');
      assert.ok(/pos: Math\.max\(0, Math\.floor\(st\.positionMs \|\| 0\)\)/.test(pair[1]),
        pair[0] + '分支要用 native 报回来的 st.positionMs（关键帧对齐后的真落点），不能用 goal');
    }
  });

  test('subtitle: 弱关键词放行要有最低密度（3.6.1 字幕与视频完全不符）', () => {
    /* 用户 m04652：「字幕和视频完全不一样」。3.5.25 的规则②只看命中**个数**：
     * 命中 1 个 + 偏差小就放行。真机上被它放进来的是：
     *   245s 稿 kw=0.056(1/18) 开头「魔镜魔镜」
     *   481s 稿 kw=0.059(1/17) 开头「哈喽各位小可爱」
     * 而该救的玩梗稿是 1/9=0.111。所以门槛卡在两者之间。 */
    assert.ok(typeof sub.SUBTITLE_KW_WEAK === 'number', '必须导出 SUBTITLE_KW_WEAK');
    assert.ok(sub.SUBTITLE_KW_WEAK > 0.059 && sub.SUBTITLE_KW_WEAK < 0.111,
      '阈值必须在 1/17 与 1/9 之间（放走错挂、拦住正确都会立刻在真机复现）');
    assert.ok(sub.SUBTITLE_KW_WEAK < sub.SUBTITLE_KW_MIN,
      '弱门槛必须比强门槛(0.18)松，否则规则②就没存在意义了');
    const cuesOf = (s2) => [{ fromMs: 0, toMs: 1000, text: s2 }];
    const fit9 = sub.subtitleKeywordFit(cuesOf('一二'), '一二三四五六七八九十');
    const fit18 = sub.subtitleKeywordFit(cuesOf('一二'), '一二三四五六七八九十甲乙丙丁戊己庚辛壬');
    assert.strictEqual(fit9.keys, 9, '9 字标题应该出 9 个 bigram');
    assert.strictEqual(fit18.keys, 18, '19 字标题应该出 18 个 bigram');
    assert.ok(fit9.kw >= sub.SUBTITLE_KW_WEAK, '1/9=0.111 的玩梗稿必须过密度门（否则字幕键开着却没字幕）');
    assert.ok(fit18.kw < sub.SUBTITLE_KW_WEAK, '1/18=0.056 的错挂产物必须被密度门拦下');
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/kwFit\.hit > 0 && fit\.dev <= SUBTITLE_FIT_GOOD && kwFit\.kw >= SUBTITLE_KW_WEAK/.test(vue),
      'kwBad 的豁免必须同时要求命中个数、偏差、命中密度');
    assert.ok(/SUBTITLE_KW_KEYS, SUBTITLE_KW_WEAK,/.test(vue),
      'SUBTITLE_KW_WEAK 必须从 subtitle.js 一起导入，否则运行期 ReferenceError');
  });

  test('subtitle: subtitleUrlMatchesVideo 按 aid+cid 前缀识别本片与串片字幕', () => {
    const own = '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/117700240087503440294462060ddf856354475d4c5becf72f54db98fc?auth_key=1796051759';
    const other = '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/113193024229181259881729970c633883d8b27527f1cfb13d698aee55?auth_key=1796051759';
    const manual = '//i0.hdslb.com/bfs/subtitle/abc123.json';
    assert.strictEqual(sub.subtitleUrlMatchesVideo(own, 117700240087503, 44029446206), 'match');
    assert.strictEqual(sub.subtitleUrlMatchesVideo(other, 117700240087503, 44029446206), 'mismatch');
    assert.strictEqual(sub.subtitleUrlMatchesVideo(own, 0, 44029446206), 'match');
    assert.strictEqual(sub.subtitleUrlMatchesVideo(other, 0, 44029446206), 'mismatch');
    assert.strictEqual(sub.subtitleUrlMatchesVideo(manual, 117700240087503, 44029446206), 'unknown');
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/subtitleUrlMatchesVideo\(t\.url,\s*aidNum,\s*myCid\)/.test(vue),
      'loadCcCues 必须校验 aisubtitle URL 的 aid+cid 前缀');
    assert.ok(/this\.cc\.loading = false;\s*this\.cc\.dead = false;/.test(vue),
      'loadCcCues 成功落库后必须清除 cc.dead，否则前轮置死后按钮永不恢复');
    assert.ok(/this\._ccFinalRound = round >= CC_ROUND_MAX;/.test(vue),
      'pullCcUntilGood 必须仅在最后一轮允许置 cc.dead，避免重试途中按钮闪现又消失');
  });

  test('页面接线: 第十轮自检页有进度条与关键日志（用户反馈 diag 无法查 bug）', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'diag', 'diag.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'diag.less'), 'utf8');
    /* 【第十五轮】进度条从"面板里一条只读的细线"升级成视频列下面的
     * 真控制条（播放/暂停 + 时间 + 可拖轨道 + 全屏），面板里那条 dg-track
     * 已经删掉 —— 同一个页面上不需要两条进度条。 */
    assert.ok(/class="vd-bar"/.test(vue) && /\.vd-bar\s*\{/.test(less) && /\.vd-seek\s*\{/.test(less),
      '自检页必须有一条可见、可拖的播放进度条');
    assert.ok(!/dg-track/.test(vue), '面板里那条只读进度条该删（同页不要两条）');
    assert.ok(/player\.status\(\)/.test(vue) && /startStatusPoll/.test(vue) && /stopStatusPoll/.test(vue),
      '进度条必须由 native status() 每秒驱动，并在离页时停掉');
    assert.ok(/onVdChanging/.test(vue) && /onVdChange/.test(vue) && /player\.seek\(target\)/.test(vue),
      '进度条必须能拖、能 seek（否则测不了全屏后的定位）');
    assert.ok(/onVdFull/.test(vue) && /setVideoRect/.test(vue) && /class="vd-fs"/.test(vue),
      '自检页必须有全屏键，且真的下发 setVideoRect');
    assert.ok(/vdTrackW/.test(vue) && /seekRatioFromValue/.test(vue),
      '轨道宽与控件数值口径必须同源（都走 play_chrome）');
    assert.ok(/playStateText/.test(vue),
      '状态行（state / 位置 / 帧 / 生效矩形 / 缩放档）要落地');
    assert.ok(/onKeyToggle/.test(vue) && /SET_RECT\|OPEN rect\|overlay api/.test(vue),
      '日志页必须有「关键」过滤，能一次看到矩形/videoscale/chrome 现场');
    /* 【第十五轮】用户要「同时显示日志」：面板里常驻 3 行关键现场，
     * 不用退出到日志页也能看到 SET_RECT / rect / videoscale。 */
    assert.ok(/class="lv-body"/.test(vue) && /\.lv-line\s*\{/.test(less) && /v-for="\(ln, i\) in liveLog"/.test(vue),
      '关键日志必须常驻在自检页上（不能只藏在日志页里）');
    assert.ok(/startLogPoll/.test(vue) && /stopLogPoll/.test(vue) && /refreshLiveLog/.test(vue),
      '同屏日志要自己轮询，并且在离页时停掉');
  });

  test('页面接线: 第十六轮播放器控件按参考系统播放器数值重做，全屏只剩一个退出入口', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    const diagVue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'diag', 'diag.vue'), 'utf8');
    const diagLess = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'diag.less'), 'utf8');

    /* ① 【3.5.13】全屏整套下线（用户 m20514），退出口必须是 0 处 ——
     *    沉浸态靠"再点一下画面"退出，顶栏那颗返回键也会先退沉浸。 */
    const exits = (vue.match(/class="fsp-exit"/g) || []).length;
    assert.strictEqual(exits, 0, '全屏已下线，不许再有 fsp-exit 退出口');
    assert.ok(!/class="pleft-fs"/.test(vue) && !/\.pleft-fs\s*\{/.test(less),
      '全屏占位类必须删干净');
    assert.ok(!/class="cb-back"/.test(vue),
      '底部条不许再出现 cb-back（那是第二个「退出」的来源）');
    /* 【3.5.11】底部条已没有全屏键（搬到左列 pctrl-btn，且左列在全屏态整块不渲染），
     * 所以「第二个退出」物理上不可能出现；这里只守底部条不再有按钮。 */
    assert.ok(!/cb-fs/.test(vue) && !/cb-btn/.test(vue),
      '底部条只留进度条本体：不许再有 cb-btn / cb-fs');
    assert.ok(!/barMetrics\(this\.midW,\s*\{[^}]*back:/.test(vue),
      'barMetrics 不许再为返回键预留槽位（否则轨道短 33px、右边留一段点不到的空洞）');
    assert.ok(pc.BAR_BACK_W === 30 && pc.SEEK_KNOB_W === 12 && pc.BAR_TIME_W === 42,
      '控件槽位宽度必须与参考系统播放器的 time-current(42) / handle(12) 同值');

    /* ② 进度条逐值对齐参考系统播放器：轨道 4px + 30% 白、填充 #FF6699、滑块 12 白。
     *    原来是 10px 粗槽 + 16px 大点 + 一层暗白底 —— 真机照片里像"挖出来的槽"。 */
    /* 3.5.8 起样式改自适应单位：按「折回 960x266 设计画布后的 px」比较，
     * 这样守住「4px 轨道 / 12px 滑块」的语义，又不钉死单位。 */
    const pxOfSel = (sel, prop) => {
      const m = less.match(new RegExp('\\.' + sel + '\\s*\\{[^}]*\\n\\s*' + prop + '\\s*:\\s*([0-9.]+)(px|vw|vh)'));
      if (!m) return null;
      const v = parseFloat(m[1]);
      return m[2] === 'px' ? v : (m[2] === 'vw' ? v * 9.6 : v * 2.66);
    };
    /* 【3.5.30】进度条改成原生 <seekbar> 之后，轨道粗细 / 颜色 / 滑块直径不再是
     * CSS 的事 —— 它们是控件的 trackSize / handleSize / activeColor 属性，
     * 由 play_chrome 的 SEEK_* 常量经绑定传进去。这里守「值仍然是参考系统播放器
     * 那套」，并且守「不许再用 CSS 自己画轨道」（画了就会盖住原生那条细线）。 */
    assert.strictEqual(pc.SEEK_TRACK_PX, 4, 'trackSize 必须是 4（= 参考 seekbar）');
    assert.strictEqual(pc.SEEK_HANDLE_PX, 12, 'handleSize 必须是 12');
    assert.strictEqual(pc.SEEK_ACTIVE_COLOR, '#FF6699', 'activeColor 必须是 #FF6699');
    assert.strictEqual(pc.SEEK_TRACK_COLOR, 'rgba(255,255,255,0.30)', '轨道色必须是 30% 白');
    assert.strictEqual(pc.SEEK_HANDLE_COLOR, '#FFFFFF', '滑块必须是纯白');
    assert.ok(/:trackSize="seekTrackPx"/.test(vue) && /:handleSize="seekHandlePx"/.test(vue),
      '四个尺寸/颜色必须走绑定，不许在模板里写字面量');
    assert.ok(!/\.cb-line\s*\{/.test(less) && !/\.seek-fill\s*\{/.test(less) &&
      !/\.seek-knob\s*\{/.test(less),
      'DOM 版轨道/填充/滑块样式必须删干净（留着会盖住原生控件）');
    assert.ok(/\.pctrl-play\s*\{[\s\S]*?background-color:\s*@accent-play/.test(less),
      '播放键要恒粉（参考系统播放器的 play-btn 底不随播放状态变）');
    assert.ok(/\.pctrl-btn\s*\{[\s\S]*?background-color:\s*rgba\(255,\s*255,\s*255,\s*0\.08\)/.test(less),
      '左列控制键统一 8% 白底板（选中态才换品牌粉）');
    assert.ok(/<seekbar[\s\S]{0,240}?:style="trackStyle"/.test(vue) && /trackStyle\(\) \{[\s\S]{0,80}?this\.seekTrackW/.test(vue),
      '控件宽度必须来自 seekTrackW（右列宽算出来的轨道宽）');

    /* ③ 字幕带：参考系统播放器没有 CC，对齐它的文字层（纯白、单行、10px 边距） */
    const ccMl = pxOfSel('cc-text', 'margin-left');
    const ccFs = pxOfSel('cc-text', 'font-size');
    assert.ok(ccMl !== null && Math.abs(ccMl - 10) < 0.6,
      '字幕左边距必须是 10px，实测 ' + ccMl);
    assert.ok(ccFs !== null && Math.abs(ccFs - 13) < 0.6,
      '字幕字号必须是 13px（18px 带内不裁字），实测 ' + ccFs);

    /* ⑤ 沉浸占位块必须不透明：真机「UI 错乱、多个进度条」里那条多出来的
     *    进度条就是透明区域露出的上一屏 fb 残留（falcon 不主动清屏）。
     *    3.5.13 起左右列在沉浸态是 .pside-fill 纯黑占位，中列一直有人画。 */
    assert.ok(/\.pside-fill\s*\{[\s\S]*?background-color:\s*#000000/.test(less),
      '.pside-fill 必须铺纯黑，否则普通态的标题/简介残影会留在沉浸画面两侧');

    /* ④ 自检页右栏必须「上滚 + 下固定」：X7 上内容约 300px > 266~280px 视口，
     *    没有滚动容器时底部四个按钮永远点不到；按钮固定在滚动区之外，
     *    保证任何型号都能点到。 */
    assert.ok(/<scroller[^>]*class="panel-scroll"/.test(diagVue) && /class="panel-body"/.test(diagVue),
      '自检页右栏必须有滚动容器 + 内层内容（padding 不能加在滚动区上）');
    assert.ok(/\.panel-body\s*\{[\s\S]*?padding-left:/.test(diagLess),
      '右栏 padding 要落在 panel-body 上');
    assert.ok(/class="panel-foot"/.test(diagVue) && /\.panel-foot\s*\{[\s\S]*?flex-shrink:\s*0/.test(diagLess),
      '底部按钮行必须在滚动区之外固定（要的是"能点到"，不是"划到底才能点"）');
    assert.ok(/panelScrollStyle/.test(diagVue) && /H - this\.FOOT_H/.test(diagVue),
      'scroller 必须拿到确定高度（falcon 没有明确高度不滚）');
  });

  test('页面接线: 字幕原因放「我的 → CC 字幕」，播放器只留「字幕」', () => {
    /* 实测（2026-11-09）：同一个稿件 view 接口能列出 12 条字幕轨，但匿名
     * x/player/v2 返回 subtitle.subtitles=[]，view 里每条的 subtitle_url 也是
     * 空串 —— 「字幕根本无法显示」断在登录态，不在渲染。
     * 用户要求：播放器里不要解释，只保留控制条上的「字幕」二字；未登录与
     * 失败原因统一放到「我的 → CC 字幕」下面。 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    /* 播放器：不许再有提示条 */
    assert.ok(!/ccHint/.test(vue), '播放器里不许再出现字幕提示（ccHint 已移除）');
    assert.ok(!/cc-hint/.test(vue) && !/\.cc-hint\s*\{/.test(less), '提示样式也必须撤掉');
    assert.ok(!/onCcHintTap/.test(vue), '提示点击（退出播放去登录）不该再挂着');
    assert.ok(/>字幕</.test(vue), '控制条只留「字幕」二字');
    /* 设置页：原因、登录引导都写清楚 */
    assert.ok(/ccSettingHint\(\)/.test(vue), '「我的」要有字幕状态行');
    assert.ok(/未登录：B 站匿名接口不返回字幕地址/.test(vue), '未登录必须明说原因');
    assert.ok(/条字幕轨，但内容没取到/.test(vue), '有轨道但失败时给具体原因');
    assert.ok(/该稿件暂无 CC 字幕/.test(vue) && /字幕下载失败/.test(vue),
      '无轨道 / 下载失败两种状态都要落到设置页文案里');
    assert.ok(/\[cc\] player\/v2 tracks=/.test(vue), '轨道数与登录态必须进日志（真机判案用）');
  });

  test('play_chrome: 三种点播几何都恒等于视口高（第十轮）', () => {
    const num = lay.layoutStyles(lay.buildLayout(936, 280)).num;
    /* 【3.5.12】普通态：中列只剩「视频洞 + 字幕带」，整列 280 都是画面。 */
    const normal = pc.planBands({
      totalH: num.height, chrome: true, cc: false, barH: 0, topH: 0
    });
    assert.deepStrictEqual([normal.top, normal.cc, normal.bar, normal.video],
      [0, 0, 0, 280]);
    assert.strictEqual(normal.top + normal.video + normal.cc + normal.bar, 280);
    /* 控件显隐不改几何（收起时只是不再画控件） */
    const hidden = pc.planBands({
      totalH: num.height, chrome: true, cc: false, barH: 0, topH: 0
    });
    assert.deepStrictEqual(hidden, normal, '显隐前后几何必须逐字段相同');
    /* 全屏也只换左右两列的内容，中列一像素不动 */
    const full = pc.planBands({
      totalH: num.height, chrome: true, cc: false, barH: 0, topH: 0, full: true
    });
    assert.deepStrictEqual([full.top, full.video, full.cc, full.bar],
      [normal.top, normal.video, normal.cc, normal.bar], '全屏不许改中列几何');
  });

  test('device: describeProfile 含机型/偏移/平面/缩放/倍率诊断字段', () => {
    const s = dp.describeProfile(dp.buildProfile({ env: { width: 936, height: 280, model: '' } }));
    assert.ok(/x7p/.test(s) && /panelOffset=0/.test(s) && /planeId=auto/.test(s));
    assert.ok(/swScale=2/.test(s) && /bufScale=100/.test(s));
  });

  // ---- 作者主页（space.js）+ 代码审查修复回归单测 ----
  const sp = await import('../src/services/bili/space.js');

  test('space: parseSpaceCard 解析名片资料与头像域名归一', () => {
    const r = sp.parseSpaceCard({
      ok: true,
      code: 0,
      data: {
        card: {
          mid: '208259',
          name: '陈睿',
          face: 'http://i0.hdslb.com/bfs/face/abc.jpg',
          sign: '第一行\n第二行',
          level_info: { current_level: 6 },
          official_verify: { desc: 'bilibili董事长' }
        },
        following: true,
        archive_count: 42,
        follower: 1234567,
        like_num: 987654
      }
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.mid, 208259);
    assert.strictEqual(r.name, '陈睿');
    assert.strictEqual(r.face, 'http://archive.biliimg.com/bfs/face/abc.jpg');
    assert.strictEqual(r.sign, '第一行 第二行');
    assert.strictEqual(r.level, 6);
    assert.strictEqual(r.follower, 1234567);
    assert.strictEqual(r.following, true);
    assert.strictEqual(r.archiveCount, 42);
    assert.strictEqual(r.likeNum, 987654);
    assert.strictEqual(r.official, 'bilibili董事长');
    const bad = sp.parseSpaceCard({ ok: true, code: 0, data: { card: {} } });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.stage, 'parse');
  });

  test('space: normalizeSpaceVideo / parseSpaceVideos 解析投稿列表与分页', () => {
    const res = sp.parseSpaceVideos({
      ok: true,
      code: 0,
      data: {
        list: {
          vlist: [
            {
              bvid: 'BV1xx411c7mD',
              aid: 170001,
              title: '测试投稿\n标题',
              pic: 'https://i1.hdslb.com/bfs/archive/xyz.jpg',
              author: 'UP测试',
              mid: 12345,
              length: '12:34',
              play: 54321,
              created: 1700000000
            },
            { bvid: 'INVALID', title: '应丢弃' }
          ]
        },
        page: { pn: 1, ps: 20, count: 35 }
      }
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].bvid, 'BV1xx411c7mD');
    assert.strictEqual(res.items[0].upMid, 12345);
    assert.strictEqual(res.items[0].durationSec, 754);
    assert.strictEqual(res.items[0].view, 54321);
    assert.strictEqual(res.items[0].cover, 'http://archive.biliimg.com/bfs/archive/xyz.jpg');
    assert.strictEqual(res.noMore, false);
    assert.strictEqual(res.total, 35);
    const lastPage = sp.parseSpaceVideos({
      ok: true,
      code: 0,
      data: { list: { vlist: [res.items[0]] }, page: { pn: 2, ps: 20, count: 35 } }
    });
    assert.strictEqual(lastPage.noMore, true);
  });

  test('space: fetchSpaceVideos 带 WBI 签名请求与参数校验', async () => {
    const calls = [];
    const fakeClient = {
      request: async (path, query) => {
        calls.push({ path, query });
        return {
          ok: true,
          code: 0,
          data: {
            list: {
              vlist: [
                { bvid: 'BV1xx411c7mD', title: '视频1', pic: '//i0.hdslb.com/bfs/archive/a.jpg', author: 'A', mid: 99, length: '01:00', play: 100 }
              ]
            },
            page: { pn: 1, ps: 20, count: 1 }
          }
        };
      }
    };
    const key = '0123456789abcdef0123456789abcdef';
    const r = await sp.fetchSpaceVideos(fakeClient, key, 99, { pn: 1, order: 'click', nowSec: 1700000000 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].path, sp.SPACE_ARC_URL);
    assert.ok(/mid=99/.test(calls[0].query) && /order=click/.test(calls[0].query) && /w_rid=[0-9a-f]{32}/.test(calls[0].query));
    const badWbi = await sp.fetchSpaceVideos(fakeClient, 'bad', 99);
    assert.strictEqual(badWbi.ok, false);
    assert.strictEqual(badWbi.stage, 'wbi');
    assert.strictEqual(sp.isSpaceRateLimited({ ok: false, stage: 'transport', message: 'HTTP 412' }), true);
    assert.strictEqual(sp.isSpaceRateLimited({ ok: false, stage: 'api', code: -412 }), true);
    assert.strictEqual(sp.isSpaceRateLimited({ ok: true }), false);
  });

  test('space: modifyRelation 关注/取消关注与业务错误码翻译', async () => {
    const calls = [];
    const fakeClient = {
      postForm: async (path, form) => {
        calls.push({ path, form });
        if (/fid=1\b/.test(form)) return { ok: false, stage: 'api', code: 22001, message: 'err' };
        return { ok: true, code: 0, data: null };
      }
    };
    const r1 = await sp.modifyRelation(fakeClient, { fid: 208259, on: true, csrf: 'abc123' });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.following, true);
    assert.strictEqual(calls[0].path, sp.RELATION_MODIFY_URL);
    assert.ok(/fid=208259&act=1&re_src=11&csrf=abc123/.test(calls[0].form));
    const r2 = await sp.modifyRelation(fakeClient, { fid: 208259, on: false, csrf: 'abc123' });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.following, false);
    assert.ok(/act=2/.test(calls[1].form));
    const rSelf = await sp.modifyRelation(fakeClient, { fid: 1, on: true, csrf: 'abc123' });
    assert.strictEqual(rSelf.ok, false);
    assert.ok(/不能对自己/.test(rSelf.message));
    const rNoLogin = await sp.modifyRelation(fakeClient, { fid: 208259, on: true, csrf: '' });
    assert.strictEqual(rNoLogin.ok, false);
    assert.strictEqual(rNoLogin.stage, 'param');
  });

  test('页面接线: 播放页点击作者头像/名称进入作者主页 + 缺陷回归守卫', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    /* 播放页作者行父子均绑 @click="openSpaceFromPlay" */
    assert.ok(/<div (v-if="!vpMode" )?class="pup-row" @click="openSpaceFromPlay">/.test(vue),
      'pup-row 必须绑定点击进入作者主页（竖屏模式里它让位给右列「详情」页的 UP 行）');
    assert.ok(/<image[^>]*class="pup-face"[^>]*@click="openSpaceFromPlay"/.test(vue), 'pup-face 必须绑定点击（falcon 不保证冒泡）');
    assert.ok(/<text class="pup" @click="openSpaceFromPlay">/.test(vue), 'pup 名称必须绑定点击');
    /* 作者主页模板与样式 */
    assert.ok(/v-if="mode === 'space'"/.test(vue), '必须存在 mode === space 作者主页视图');
    assert.ok(/onToggleFollow/.test(vue) && /setSpaceOrder/.test(vue) && /onPlayFromSpace/.test(vue),
      '作者主页需接通关注、排序、点击投稿播放');
    assert.ok(/\.sp-head\s*\{/.test(less) && /\.sp-face\s*\{/.test(less) && /\.sp-follow\s*\{/.test(less),
      'base.less 必须包含 sp- 前缀样式');
    /* Bug 回归：loadDot0/1/2 必须在 computed 段，不得落在 methods 段 */
    const iComputed = vue.indexOf('computed: {');
    const iCreated = vue.indexOf('async created() {');
    const iLoadDot0 = vue.indexOf('loadDot0() {');
    assert.ok(iLoadDot0 > iComputed && iLoadDot0 < iCreated,
      'loadDot0 必须在 computed 段（放 methods 会导致 :class="loadDot0" 传入函数对象）');
    /* Bug 回归：onBack 必须清理加载动画与定时器并校验 gen */
    const iOnBack = vue.indexOf('async onBack() {');
    const onBackBody = vue.slice(iOnBack, vue.indexOf('async openSpaceFromPlay()', iOnBack));
    assert.ok(/stopLoadingAnim\(\)/.test(onBackBody) && /if \(this\.gen !== myGen\) return;/.test(onBackBody),
      'onBack 必须停止加载动画并在 await closeSession 后校验 gen');
  });

  test('页面接线: 评论区点击用户头像/名称进入用户主页', () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    /* 播放页与图文页：评论列表头像和昵称均直绑 openSpaceFromReply，不与外层 reply-item 嵌套 @click */
    const listFaceMatches = vue.match(/<image[^>]*class="reply-face"[^>]*@click="openSpaceFromReply\(rp\)"/g) || [];
    const listNameMatches = vue.match(/<text[^>]*class="reply-name"[^>]*@click="openSpaceFromReply\(rp\)"[^>]*>/g) || [];
    const listUserDivs = vue.match(/<div[^>]*class="reply-user"[^>]*@click="openSpaceFromReply\(rp\)"[^>]*>/g) || [];
    const detailHeadDivs = vue.match(/<div[^>]*class="rv-head"[^>]*@click="openSpaceFromReply\(replyDetail\)"[^>]*>/g) || [];
    const childUserDivs = vue.match(/<div[^>]*class="reply-child-user"[^>]*@click="openSpaceFromReply\(ch\)"[^>]*>/g) || [];
    assert.strictEqual(listUserDivs.length, 2, '评论列表头像+名称须由 div.reply-user 承载 @click');
    assert.strictEqual(detailHeadDivs.length, 2, '评论详情头部须由 div.rv-head 承载 @click');
    assert.strictEqual(childUserDivs.length, 2, '子回复名称须由 div.reply-child-user 承载 @click');
    assert.strictEqual(listFaceMatches.length, 2, '播放页与图文页评论列表头像均须绑 openSpaceFromReply(rp)');
    assert.strictEqual(listNameMatches.length, 2, '播放页与图文页评论列表名称均须绑 openSpaceFromReply(rp)');
    assert.ok(!/<div class="reply-item" @click="openReplyDetail\(rp\)">/.test(vue),
      'reply-item 外层不得嵌套 @click（避免 falcon 冒泡误进详情）');
    /* 播放页与图文页：评论详情主楼头像/名称 + 子回复名称均直绑 openSpaceFromReply */
    const detailFaceMatches = vue.match(/<image[^>]*class="rv-face"[^>]*@click="openSpaceFromReply\(replyDetail\)"/g) || [];
    const detailNameMatches = vue.match(/<text class="rv-name" @click="openSpaceFromReply\(replyDetail\)">/g) || [];
    const childNameMatches = vue.match(/<text class="reply-name" @click="openSpaceFromReply\(ch\)">/g) || [];
    assert.strictEqual(detailFaceMatches.length, 2, '播放页与图文页评论详情头像均须绑 openSpaceFromReply(replyDetail)');
    assert.strictEqual(detailNameMatches.length, 2, '播放页与图文页评论详情名称均须绑 openSpaceFromReply(replyDetail)');
    assert.strictEqual(childNameMatches.length, 2, '播放页与图文页子回复名称均须绑 openSpaceFromReply(ch)');
    /* openSpaceFromReply 播放态必须先释放 KMS 视频平面（teardownPlayForSpace）再 openSpace */
    const iFn = vue.indexOf('async openSpaceFromReply(rp) {');
    assert.ok(iFn > 0, '必须定义 openSpaceFromReply 方法');
    const fnBody = vue.slice(iFn, vue.indexOf('async openSpace(opts)', iFn));
    assert.ok(/teardownPlayForSpace\(\)/.test(fnBody), '播放态从评论进入用户主页前必须释放 KMS 视频平面');
    assert.ok(/this\._spaceBackMode = 'article'/.test(fnBody), '图文态从评论进入用户主页须记录返回到 article');
  });

  test('play_chrome & 页面接线: 双指调整视频大小（缩放几何/触控去抖/KMS矩形同步）', () => {
    /* 1. 纯函数缩放比例钳位与吸附（普通态限制 1.0，全屏态开放大倍率放大） */
    assert.strictEqual(pc.clampVideoScale(NaN), 1);
    assert.strictEqual(pc.clampVideoScale(0.1), pc.VIDEO_SCALE_MIN);
    assert.strictEqual(pc.clampVideoScale(1.8), pc.VIDEO_SCALE_MAX);
    assert.strictEqual(pc.clampVideoScale(3.5, true), 3.5);
    assert.strictEqual(pc.clampVideoScale(0.624), 0.62);
    assert.strictEqual(pc.snapVideoScale(0.97), 1);
    assert.strictEqual(pc.snapVideoScale(1.02, true), 1);
    assert.strictEqual(pc.snapVideoScale(2.4, true), 2.4);
    assert.strictEqual(pc.snapVideoScale(0.75), 0.75);

    /* 2. scaleVideoBox：普通态居中受限于原盒，全屏态支持放大与双指平移 */
    const baseBox = { x: 213, y: 0, width: 473, height: 266 };
    const fullBox = pc.scaleVideoBox(baseBox, 1);
    assert.deepStrictEqual(fullBox, baseBox);
    const halfBox = pc.scaleVideoBox(baseBox, 0.5);
    assert.strictEqual(halfBox.width, 237);
    assert.strictEqual(halfBox.height, 133);
    assert.strictEqual(halfBox.x, 331);
    assert.strictEqual(halfBox.y, 67);
    assert.ok(halfBox.x >= baseBox.x && halfBox.x + halfBox.width <= baseBox.x + baseBox.width);
    assert.ok(halfBox.y >= baseBox.y && halfBox.y + halfBox.height <= baseBox.y + baseBox.height);
    const zoomedFull = pc.scaleVideoBox({ x: 0, y: 0, width: 960, height: 266 }, 2, { full: true, panX: 50, panY: -20 });
    assert.strictEqual(zoomedFull.width, 1920);
    assert.strictEqual(zoomedFull.height, 532);
    assert.strictEqual(zoomedFull.x, -430);
    assert.strictEqual(zoomedFull.y, -153);
    /* playVideoRectsFor / logicalRectToPhysicalRect 须保留负坐标，供 DRM 平面硬件裁切平移 */
    const negPhys = dp.playVideoRectsFor(1920, 1080, dp.buildProfile({ name: 'x6p' }), false, zoomedFull).physical;
    assert.ok(negPhys.x < 0 && negPhys.y < 0 && negPhys.width === 532 && negPhys.height === 946);

    /* 3. videoHoleLayout 与全屏平移钳位 */
    const hl1 = pc.videoHoleLayout(473, 266, 1, { uiSide: false });
    assert.strictEqual(hl1.holeW, 473);
    assert.strictEqual(hl1.holeH, 266);
    assert.strictEqual(hl1.left + hl1.holeW + hl1.right, 473);
    assert.strictEqual(hl1.top + hl1.holeH + hl1.bot, 266);
    const hlHalf = pc.videoHoleLayout(473, 266, 0.5, { uiSide: false });
    assert.strictEqual(hlHalf.left + hlHalf.holeW + hlHalf.right, 473);
    assert.strictEqual(hlHalf.top + hlHalf.holeH + hlHalf.bot, 266);
    assert.ok(hlHalf.top > 0 && hlHalf.bot > 0 && hlHalf.left > 0 && hlHalf.right > 0);
    const hlSide = pc.videoHoleLayout(473, 266, 0.5, { uiSide: true, viewportW: 960, midX: 213 });
    assert.strictEqual(hlSide.left + hlSide.holeW + hlSide.right, 473);
    assert.strictEqual(hlSide.left, 148);
    const hlPan = pc.videoHoleLayout(473, 266, 2.0, { uiSide: true, viewportW: 960, midX: 213, panX: 300, panY: 50 });
    assert.strictEqual(hlPan.left + hlPan.holeW + hlPan.right, 473);
    assert.strictEqual(hlPan.top + hlPan.holeH + hlPan.bot, 266);
    const panBound = pc.clampVideoPan(9999, -9999, { full: true, viewportW: 960, boxH: 266, scale: 2, fitW: 473, fitH: 266 });
    assert.ok(panBound.x < 9999 && panBound.y > -9999);
    assert.deepStrictEqual(pc.clampVideoPan(100, 100, { full: false }), { x: 0, y: 0 });
    /* 3.6.7：自由平移 —— 画面中心可拖到带的边缘（vw/2、vh/2），
     * 并且永远不小于相册式下限（放大后能看完整张图）。 */
    assert.deepStrictEqual(
      pc.clampVideoPan(9999, 9999, { full: true, viewportW: 960, boxH: 266, scale: 1, fitW: 473, fitH: 266 }),
      { x: 480, y: 133 }
    );
    assert.deepStrictEqual(
      pc.clampVideoPan(-9999, 9999, { full: true, viewportW: 960, boxH: 266, scale: 2, fitW: 473, fitH: 266 }),
      { x: -480, y: 133 }
    );
    /* 4x 时相册式（528）比 vw/2（468）更宽，取相册式 —— 保证看到画面边角 */
    assert.deepStrictEqual(
      pc.clampVideoPan(-9999, 0, { full: true, viewportW: 936, viewportH: 280, scale: 4, fitW: 498, fitH: 280 }),
      { x: -528, y: 0 }
    );
    /* direction=270：逻辑平移 (dx,dy) → 物理 (dy,-dx)，X7 上手指横划不能变成竖移 */
    assert.deepStrictEqual(pc.panToPhysical(30, -12, 2), { x: -12, y: -30 });
    assert.deepStrictEqual(pc.panToPhysical(30, -12, 0), { x: 30, y: -12 });

    /* 4. 双指距离、缩放与中心锚点平移计算 */
    assert.deepStrictEqual(pc.extractTouchPoint({ screenX: 120, screenY: 80, pageX: 10, pageY: 20 }), { x: 120, y: 80 });
    assert.deepStrictEqual(pc.extractTouchPoint({ pageX: 30, pageY: 40 }), { x: 30, y: 40 });
    assert.strictEqual(pc.pinchScaleFromPoints({ x: 100, y: 100 }, { x: 200, y: 100 }, 200, 1), 0.5);
    assert.strictEqual(pc.pinchScaleFromPoints({ x: 100, y: 100 }, { x: 300, y: 100 }, 100, 0.5), 1);
    assert.strictEqual(pc.pinchScaleFromPoints({ x: 100, y: 100 }, { x: 300, y: 100 }, 100, 2, true), 4);
    assert.deepStrictEqual(
      pc.pinchPanFromPoints({ x: 400, y: 100 }, { x: 450, y: 120 }, { x: 10, y: 5 }, 2, 2, { x: 480, y: 133 }),
      { x: 60, y: 25 }
    );

    /* 5. 页面接线检查：touchstart/touchmove/touchend/touchcancel + 全屏自由缩放平移 + 退全屏复位 + 普通态提示 */
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    assert.ok(/@touchstart="onVideoTS"/.test(vue) && /@touchmove="onVideoTM"/.test(vue) &&
      /@touchend="onVideoTE"/.test(vue) && /@touchcancel="onVideoTC"/.test(vue),
      '视频区与 hole 必须绑定完整的四态触摸事件');
    assert.ok(/videoHoleLayout\.holeStyle/.test(vue) && /class="pvideo-pad"/.test(vue) &&
      /\.pvideo-mid\s*\{/.test(less) && /\.pvideo-pad\s*\{/.test(less),
      '缩小时须渲染纯黑填充块避免透出旧帧像素');
    assert.ok(/scaleVideoBox\(fit\.physical, this\.videoScale, \{/.test(vue),
      'buildVideoRect 必须在**基准物理矩形**上做缩放（再交给 playVideoRectsFor 会被 alignPlane16 收回面板，放大永远无效）');
    assert.ok(/panToPhysical\(this\.videoPanX, this\.videoPanY, p\.transpose\)/.test(vue),
      '平移必须按**面板** transpose 换算：拖的是平面矩形，内容朝哪躺都不改「手往右推画面往右走」');
    assert.ok(/const isZoom = tag === 'zoom';/.test(vue),
      'applyVideoGeometry 必须放行 zoom 矩形热更新');
    /* 【3.6.9 竖屏模式】竖屏稿件：解码器转 0 + 宽高互换 → 铺满中列 */
    const psVp = fsx.readFileSync(
      pathx.join(__dirname, '..', 'src', 'services', 'play_session.js'), 'utf8');
    assert.ok(/vpRotFor\(width, height, live\)/.test(vue) && /return h > w \+ 2;/.test(vue),
      '竖屏判定必须是「高比宽大 2 以上」（B 站偶尔给 1px 误差的方片）');
    assert.ok(/const vpRot = this\.vpRotFor\(s\.width, s\.height, s\.live === true\);/.test(vue) &&
      /const fw = vpRot \? \(s\.height \|\| 360\) : \(s\.width \|\| 640\);/.test(vue),
      'buildVideoRect 在竖屏模式下必须把 fit 用的宽高互换（否则矩形还是 157x280 的竖缝）');
    assert.ok(/transpose: vpRot[\s\S]{0,160}ctx\.vpTranspose/.test(psVp),
      '竖屏模式的 transpose 必须来自页面 vpTranspose()（0 / 180 两个方向都由它决定）');
    const pj = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'player.js'), 'utf8');
    assert.ok(/o\.transpose === 0 \|\| o\.transpose === 2 \|\| o\.transpose === 3/.test(pj),
      'player.buildOpenArgs 必须放行 transpose 0（旧实现会把 0 改成 1）');
    const sessVp = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    assert.ok(/if \(t == 0\) return 0;/.test(sessVp),
      'native rotation_for_transpose 必须支持 0（rotation=0 交给 mppvideodec）');
    assert.ok(/onVpRotateToggle/.test(vue) && /bili_vp_rotate/.test(vue),
      '设置页要有竖屏模式开关，且持久化到 bili_vp_rotate');
    /* 3.6.10：jsapi 的 transpose 钳位曾把 0 → 1（rotation 90）。竖屏源被解码成横帧
     * 再塞进竖矩形：一边压扁 3 倍、一边多转 90°（90+面板90=180）—— 真机「被压扁
     * 且旋转了 180 度」就是这一条。 */
    const jsapiVp = fsx.readFileSync(
      pathx.join(__dirname, '..', 'native', 'csrc', 'jsapi_player2.c'), 'utf8');
    assert.ok(/if \(transpose < 0 \|\| transpose > 3\) transpose = 1;/.test(jsapiVp),
      'jsapi open() 必须放行 transpose 0：旧钳位 <1→1 会把竖屏模式变成 rotation 90（压扁 + 180°）');
    /* 3.6.11 竖屏模式的界面（用户手绘稿）：返回+标题 | 视频 | UP主+简介 | 评论·详情 */
    assert.ok(/vpMode\(\) \{[\s\S]{0,220}this\.vpRotFor\(s\.width, s\.height, s\.live === true\)/.test(vue),
      'vpMode 必须由「当前会话是不是竖屏稿」判定，不能由开关单独决定');
    /* 3.6.14 回退：3.6.12 的整页旋转探针与 3.6.13 的「设计竖排 → 物理横排」竖屏页
     * 都已撤掉（真机上一个没生效、一个没变化）。这里锁的是「撤干净」，不是「做到了」——
     * 谁把 .vpui / vpuiTest / .vp-page / VP_CHAR 加回来，先看 ARCHITECTURE 8.6.5。
     * 竖屏界面本身仍是 3.6.11 那一套（右列页签 + UP 行 + 详情/评论两页）。 */
    assert.ok(!/vpui|VPUI|pvpui/.test(vue) && !/vpui/.test(less),
      '3.6.12 的整页旋转探针必须完全撤掉（rotate 在 falcon 上不生效）');
    assert.ok(!/class="vp-page"|vp-tab2|VP_CHAR/.test(vue) && !/\.vp-page|\.vp-tab2/.test(less),
      '3.6.13 的竖屏页（设计竖排 → 物理横排）必须完全撤掉');
    assert.ok(/<div v-if="mode === 'play'" class="pleft"/.test(vue) &&
      /<text class="ptitle">\{\{ infoTitle \}\}<\/text>/.test(vue),
      '回退后左列必须无条件渲染，标题也要回到左列（3.6.11 的样子）');
    assert.ok(/class="vp-tabs"/.test(vue) && /class="vp-up"/.test(vue) &&
      /\.vp-tabs\s*\{/.test(less) && /\.vp-up\s*\{/.test(less),
      '竖屏模式必须有「详情 / 评论」页签条与详情页的 UP 行（手绘稿最右边那两格）');
    assert.ok(/this\.vpTab === 'reply' \? this\.L\.num\.rightInputH : 0/.test(vue),
      '右列高度账必须跟着页签走：评论页让出输入框，详情页让出整块（280 = 正文 + 输入 + 24 页签）');
    assert.ok(/v-if="vpMode \|\| epTabNow === 'reply'"/.test(vue),
      '竖屏模式固定走「评论页」骨架（分P/合集页签让位），否则页签条会落在骨架外面');
    assert.ok(/VP_FLIP_KEY/.test(vue) && /onVpFlipToggle/.test(vue) &&
      /return this\.vp\.flip === true \? 3 : 0;/.test(vue),
      '方向要能翻：bili_vp_flip + 设置行（0 与 180 都是「再转 90°」，只是朝上的边相反）');
    assert.ok(/player\.setVideoZoom/.test(vue) && /setZoom/.test(
      fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'services', 'player.js'), 'utf8')),
      '缩放必须走 setZoom（crop meta + overlay，不 seek），不能复用 setRect');
    assert.ok(/请全屏后再放大/.test(vue),
      '普通播放态双指放大超出 100% 时须提示用户进入全屏');
    const sideSeg2 = vue.slice(vue.indexOf('setSide(next)'), vue.indexOf('onTopBack()'));
    assert.ok(/this\.videoScale = 1;[\s\S]{0,80}this\.videoPanX = 0;[\s\S]{0,80}this\.videoPanY = 0;/.test(sideSeg2),
      '退出全屏恢复正常播放时必须复位缩放和平移');
    assert.ok(/_pinchSuppressUntil/.test(vue.slice(vue.indexOf('onVideoTap()'), vue.indexOf('onBarTap()'))),
      '双指松手后的合成 click 不得误触发单击沉浸或双击暂停');
    assert.ok(/class="pvideo-pad"[^>]*@click="onVideoTap"/.test(vue),
      '缩小时黑边填充区也必须绑定 onVideoTap');
    const sessC = fsx.readFileSync(pathx.join(__dirname, '..', 'native', 'csrc', 'session', 'session.c'), 'utf8');
    assert.ok(/videocrop name=vcrop/.test(sessC) && /compute_clip_and_crop/.test(sessC),
      '硬件缩放路径须通过 compute_clip_and_crop + videocrop 将目标矩形裁剪到面板范围内，避免 VOP2 YUV 奇数源坐标拒帧卡死');

    /* 6. 3.6.6 无感缩放：ZOOM 只改 dest + 每帧 crop meta，绝不 seek */
    const jsapi2 = fsx.readFileSync(pathx.join(__dirname, '..', 'native', 'csrc', 'jsapi_player2.c'), 'utf8');
    assert.ok(/PB2_CMD_ZOOM/.test(sessC) && /case PB2_CMD_ZOOM/.test(sessC),
      'native 必须有独立的 ZOOM 命令（不能复用 SET_RECT 的 seek 重建）');
    assert.ok(/on_zoom_crop/.test(sessC) && /gst_buffer_add_video_crop_meta/.test(sessC) &&
      /gst_buffer_make_writable/.test(sessC),
      'ZOOM 必须靠 GstVideoCropMeta 做源裁剪（caps/buffer 一个都不动）');
    assert.ok(/compute_zoom_view\(/.test(sessC),
      'ZOOM 必须有「越出面板 → 面板内 dest + buffer 内 crop」的几何换算');
    assert.ok(/X\("setZoom", js_set_zoom, 4\)/.test(jsapi2) && /js_set_zoom/.test(jsapi2),
      'jsapi 必须导出 setZoom(x,y,w,h)');
    /* 3.6.7：可见带必须在 ZOOM 之前下发（面板 480 列里 UI 只占 280 列） */
    /* 3.6.8 诊断：用户没有 adb，缩放路径必须能回传到页面 */
    assert.ok(/X\("zoomStat", js_zoom_stat, 0\)/.test(jsapi2) && /pb2_session_zoom_stat/.test(sessC),
      'native 必须导出 zoomStat()：缩放走哪条路要能回到页面（用户没有 adb）');
    assert.ok(/refreshZoomStat/.test(vue) && /player\.zoomStat/.test(vue),
      '页面松手后必须读一次 zoomStat，异常时把后缀贴在「画面大小 xx%」后面');
    /* 3.6.8 兜底：没有 crop-meta 时也不能"什么都不做" */
    assert.ok(/zoom_apply_nocrop/.test(sessC),
      '没有 crop-meta 时必须退化成"只改 dest 等比收边"，不能像 3.6.7 那样静止不动');
    assert.ok(/RTLD_DEFAULT, "gst_buffer_get_video_crop_meta"/.test(sessC),
      'dlsym 必须有 RTLD_DEFAULT 兜底：soname 对不上时整条 crop 链路会静默失效');
    /* 3.6.9：弹幕是烧进视频帧的，平面一放大它就跟着放大（真机「弹幕变形」） */
    assert.ok(/if \(!\(prof && prof\.swScale\)\) return base;/.test(vue),
      '只允许对「平面缩放」机型（swScale≠0）做补偿：X6P 走 SET_RECT，native 的缓冲区/矩形换算已经保持屏幕字号');
    assert.ok(/const px = Math\.round\(base \/ s \/ 2\) \* 2;/.test(vue),
      '弹幕字号必须按缩放倍数反向补偿：烧帧的弹幕会被平面一起放大，不补偿就是「放大以后弹幕变形」');
    assert.ok(/async syncDmFont\(\)/.test(vue) && /this\.syncDmFont\(\)/.test(vue),
      '缩放结束/归位时要把补偿后的字号补发一次（手势中不发，native 每次改字号都会清泳道）');
    assert.ok(/if \(px === this\._dmFontSent\) return;/.test(vue),
      '字号没变不许重复下发 dmMode：每发一次都会清字形缓存与泳道，20Hz 发等于弹幕不停重排');
    assert.ok(/X\("setZoomView", js_set_zoom_view, 4\)/.test(jsapi2) &&
      /js_set_zoom_view/.test(jsapi2),
      'jsapi 必须导出 setZoomView(x,y,w,h)：可见带比面板窄，按面板裁会让放大后的画面偏出去');
    assert.ok(/buildZoomViewRect\(area, p\)/.test(vue) &&
      /logicalRectToPhysicalRect\(area, p\.logical, p\.physical\)/.test(vue),
      '可见带必须与视频矩形同源（logicalRectToPhysicalRect），不能自己再写一份旋转变换');
    assert.ok(vue.indexOf('await this.syncZoomView(r.view)') > 0 &&
      vue.indexOf('await this.syncZoomView(r.view)') < vue.indexOf('const send = zoomCmd ? player.setVideoZoom'),
      '可见带必须先于 setVideoZoom 下发');
    /* ZOOM 分支里不能出现 seek_pending：出现就说明又回到「手指一动黑两三秒」 */
    const zoomSeg = sessC.slice(sessC.indexOf('case PB2_CMD_ZOOM'), sessC.indexOf('case PB2_CMD_DM_FEED'));
    assert.ok(/overlay_apply_rect_str\(g_w\.zoom_rect\)/.test(zoomSeg),
      'ZOOM 必须走 overlay 改 dest（不重建平面）');
    /* 3.6.7：dest 与「会话基准矩形」必须分开存，否则一次缩放会让后面的
     * SET_RECT 误判成"换盒子"而白白重建（2~3 秒黑屏） */
    assert.ok(!/snprintf\(g_w\.rect,/.test(zoomSeg),
      'ZOOM 绝不能写 g_w.rect：那是 caps 与 size_same 比较的基准');
    assert.ok(/snprintf\(g_w\.zoom_rect,/.test(zoomSeg), 'ZOOM 的 dest 必须写 g_w.zoom_rect');
    /* 3.6.7：dest 裁到「可见带」而不是整块面板 —— 面板 480 列里 UI 只占 280 列 */
    assert.ok(/PB2_CMD_ZOOM_VIEW/.test(sessC) && /case PB2_CMD_ZOOM_VIEW/.test(sessC),
      'native 必须有 ZOOM_VIEW：可见带比面板窄，按面板裁会让放大后的画面偏出去');
    assert.ok(/g_w\.zv_w/.test(sessC) && /x0 = \(rx > vx0\)/.test(sessC),
      'compute_zoom_view 必须按可见带裁 dest');
    const liveStart = zoomSeg.indexOf('pb2_crop_meta_ready() && pb2_overlay_fn()');
    const liveEnd = zoomSeg.indexOf('} else {', liveStart);
    assert.ok(liveStart > 0 && liveEnd > liveStart, 'ZOOM 必须有 live/fallback 两个分支');
    assert.ok(zoomSeg.slice(liveStart, liveEnd).indexOf('g_w.seek_pending = 1') < 0,
      'ZOOM 主路径（overlay + crop meta 可用）里绝不能再投递 seek —— 那是 2~3 秒黑屏的根');
    /* 3.6.7：连兜底分支也不许 seek。宁可这一帧不动，也不能把一个手势变成一次重建 */
    assert.ok(zoomSeg.indexOf('g_w.seek_pending = 1') < 0,
      'ZOOM 的任何分支都不许投递 seek（老固件只做 dest-only，绝不重建）');
  });

  test('space: MY_SPACE_ORDERS 在「最多播放」右侧包含「观看历史」', () => {
    const idxClick = sp.MY_SPACE_ORDERS.findIndex((o) => o.id === 'click');
    const idxHist = sp.MY_SPACE_ORDERS.findIndex((o) => o.id === 'history');
    assert.ok(idxClick >= 0 && idxHist === idxClick + 1, '观看历史必须紧邻最多播放右侧');
    assert.strictEqual(sp.MY_SPACE_ORDERS[idxHist].label, '观看历史');
  });

  test('space: parseCloudHistory & fetchCloudHistory 云端观看历史解析、分页与未登录', async () => {
    const unauth = sp.parseCloudHistory({ ok: false, code: -101, stage: 'api', message: '未登录' });
    assert.strictEqual(unauth.ok, false);
    assert.strictEqual(unauth.stage, 'unauthorized');

    const res = sp.parseCloudHistory({
      ok: true,
      code: 0,
      data: {
        cursor: { max: 987654, view_at: 1700001234, business: 'archive', ps: 20 },
        list: [
          {
            title: '云端历史测试视频',
            cover: 'https://i0.hdslb.com/bfs/archive/hist1.jpg',
            author_name: '测试作者',
            author_mid: 45678,
            view_at: 1700002000,
            progress: 125,
            duration: 600,
            history: { oid: 987654, bvid: 'BV1xx411c7mD', cid: 334455, business: 'archive' }
          },
          {
            title: '非稿件专栏',
            covers: ['https://i0.hdslb.com/bfs/article/a.jpg'],
            history: { oid: 123, bvid: '', business: 'article' }
          }
        ]
      }
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].bvid, 'BV1xx411c7mD');
    assert.strictEqual(res.items[0].cid, 334455);
    assert.strictEqual(res.items[0].aid, 987654);
    assert.strictEqual(res.items[0].up, '测试作者');
    assert.strictEqual(res.items[0].upMid, 45678);
    assert.strictEqual(res.items[0].progress, 125);
    assert.strictEqual(res.items[0].viewAt, 1700002000);
    assert.strictEqual(res.items[0].source, 'cloud-history');
    assert.strictEqual(res.items[0].cover, 'http://archive.biliimg.com/bfs/archive/hist1.jpg');
    assert.deepStrictEqual(res.cursor, { max: 987654, viewAt: 1700001234, business: 'archive' });
    assert.strictEqual(res.noMore, false);

    const calls = [];
    const fakeClient = {
      request: async (path, query) => {
        calls.push({ path, query });
        return { ok: true, code: 0, data: { cursor: { max: 0, view_at: 0, business: '' }, list: [] } };
      }
    };
    const r1 = await sp.fetchCloudHistory(fakeClient);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.noMore, true);
    assert.strictEqual(calls[0].path, sp.HISTORY_CURSOR_URL);
    assert.strictEqual(calls[0].query.type, 'archive');
    assert.strictEqual(calls[0].query.max, undefined);

    await sp.fetchCloudHistory(fakeClient, { max: 111, viewAt: 222, business: 'archive' });
    assert.strictEqual(calls[1].query.max, 111);
    assert.strictEqual(calls[1].query.view_at, 222);
    assert.strictEqual(calls[1].query.business, 'archive');
  });

  test('页面接线: 我的改为B站个人主页+退出确认弹窗+云端观看历史，设置包含全部软件配置与关于', async () => {
    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    const less = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'styles', 'base.less'), 'utf8');
    const imgMod = await import('../src/services/imgurl.js');
    const mineBlock = vue.slice(
      vue.indexOf("v-else-if=\"tab === 'mine' && mineView === 'info'\""),
      vue.indexOf("v-else-if=\"tab === 'setting'\"")
    );
    const settingBlock = vue.slice(
      vue.indexOf("v-else-if=\"tab === 'setting'\""),
      vue.indexOf('<!-- 扫码视图')
    );
    assert.ok(/未登录 B 站账号/.test(mineBlock) && /@click="onGoLogin"/.test(mineBlock),
      '「我的」未登录时须明确提示未登录并提供扫码登录入口');
    assert.ok(/@click="onTapMineLogout"/.test(mineBlock) && />退出登录</.test(mineBlock),
      '「我的」个人主页右侧原关注位置须改为退出登录按钮');
    assert.ok(!/openSettings/.test(mineBlock) && !/mine-about/.test(mineBlock),
      '「我的」不再放置软件设置入口与关于信息');
    assert.ok(/v-else-if="tab === 'mine' && mineView === 'logout'"/.test(vue) &&
      /确认退出登录？/.test(vue) && /@click="onCancelLogout"/.test(vue) && /@click="onConfirmLogout"/.test(vue),
      '点击退出登录须弹出二次确认弹窗（取消 / 确认退出）');
    assert.ok(/mySpaceOrders/.test(mineBlock) && /setMySpaceOrder/.test(mineBlock) && /fetchCloudHistory/.test(vue),
      '「我的」须展示排序与云端观看历史标签');
    assert.ok(/onRefreshProfile/.test(settingBlock) && /onCheckUpdateTap/.test(settingBlock) &&
      /mine-about/.test(settingBlock) && !/播放历史/.test(settingBlock),
      '「设置」须承载全部软件配置/刷新登录态/更新/关于，不再包含播放历史视频列表');
    assert.ok(/\.mine-confirm-card\s*\{/.test(less) && /\.sp-logout-btn\s*\{/.test(less),
      'base.less 须包含退出登录按钮与确认弹窗样式');
    assert.strictEqual(
      imgMod.normalizeImageUrl('http://i0.hdslb.com/bfs/face/4498bf69fe91033873b315339b44ade6fa64d5c9.webp'),
      'http://archive.biliimg.com/bfs/face/4498bf69fe91033873b315339b44ade6fa64d5c9.webp@128w_128h.jpg'
    );
  });

  test('space: reportHistory 云端观看进度上报（参数校验 + form 构造 + 接线守卫）', async () => {
    const calls = [];
    const fakeClient = {
      postForm: async (path, form, opts) => {
        calls.push({ path, form, opts });
        return { ok: true, code: 0 };
      }
    };
    const rBad = await sp.reportHistory(fakeClient, { aid: 0, cid: 123, csrf: 'abc' });
    assert.strictEqual(rBad.ok, false);
    assert.strictEqual(rBad.stage, 'param');
    const rNoLogin = await sp.reportHistory(fakeClient, { aid: 100, cid: 200, csrf: '' });
    assert.strictEqual(rNoLogin.ok, false);
    assert.strictEqual(rNoLogin.stage, 'param');

    const rOk = await sp.reportHistory(fakeClient, { aid: 170001, cid: 334455, progress: 87.9, csrf: 'tok_x' });
    assert.strictEqual(rOk.ok, true);
    assert.strictEqual(rOk.progress, 87);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].path, sp.HISTORY_REPORT_URL);
    assert.ok(/aid=170001/.test(calls[0].form) && /cid=334455/.test(calls[0].form) &&
      /progress=87/.test(calls[0].form) && /csrf=tok_x/.test(calls[0].form) && /platform=android/.test(calls[0].form));

    const rDone = await sp.reportHistory(fakeClient, { aid: 170001, cid: 334455, progress: -1, csrf: 'tok_x' });
    assert.strictEqual(rDone.ok, true);
    assert.strictEqual(rDone.progress, -1);
    assert.ok(/progress=-1/.test(calls[1].form));

    const vue = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'pages', 'index', 'index.vue'), 'utf8');
    assert.ok(/syncCloudHistory\(/.test(vue) && /syncCurrentPlaybackHistory\(/.test(vue) &&
      /reportHistory\(/.test(vue) && /HISTORY_REPORT_INTERVAL_MS/.test(vue),
      '播放起播、心跳、暂停、定位、播完与返回均须触发云端观看历史同步');
  });

}

main().then(
  async () => {
    // 等全部异步用例落定（含看门狗），再汇总退出
    try {
      await Promise.all(pending);
    } catch (e) {
      /* 单测失败已计入 failed */
    }
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed > 0 ? 1 : 0);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
