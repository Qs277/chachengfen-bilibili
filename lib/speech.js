'use strict';

// 按账号汇总公开发言：扫描指定视频（或 UP 主近期投稿）的评论区（主评论 + 楼中楼）与弹幕池，按目标 UID 过滤。
// 说明：B 站没有公开的“按账号拉取全部评论”接口，只能以视频为粒度扫描后汇总。

const bili = require('./bili');
const session = require('./session');
const { crc32Str } = require('./crc32');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PAGE_SIZE = 20;
const MAX_TOP_PAGES = 35; // 单视频主评论最多扫描 700 条
const MAX_SUB_ROOTS = 35; // 单视频最多展开 35 个楼中楼根评论
const POOL_LIMIT = 2; // 评论分页并发数（压低并发，避免触发风控）
const THROTTLE_MS = 600; // 全局请求间隔（更保守，防止触发 412 风控）

let nextSlot = 0;
let riskUntil = 0; // 触发 412 风控后的冷却截止时间
async function throttle(minInterval = THROTTLE_MS) {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + minInterval + Math.floor(Math.random() * 60);
  const wait = slot - now;
  if (wait > 0) await bili.sleep(wait);
}

async function getJson(url) {
  if (Date.now() < riskUntil) {
    throw Object.assign(new Error('B站暂时限制了请求（412 风控），请等 1–2 分钟后再试'), { risk: true });
  }
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    await throttle();
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Referer: 'https://www.bilibili.com/',
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* 风控时可能返回 HTML */ }
      if (res.status === 412 || (j && (j.code === -412 || j.code === -352 || j.code === -799))) {
        throw Object.assign(new Error('B站暂时限制了请求（412 风控），请等 1–2 分钟后再试'), { risk: true });
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!j) throw new Error('接口返回异常页面');
      return j;
    } catch (e) {
      lastErr = e;
      if (e.risk) {
        riskUntil = Date.now() + 20000; // 风控冷却，避免继续硬刷
        if (attempt === 0) await bili.sleep(2500);
      } else {
        await bili.sleep(600 * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const n = Math.min(limit, items.length);
  const worker = async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        results[i] = { __error: e };
      }
    }
  };
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

function commentItem(base, r, isSub, rootRpid) {
  return {
    type: isSub ? 'subComment' : 'comment',
    bvid: base.bvid,
    title: base.title,
    rpid: String(r.rpid),
    root: String(rootRpid || r.rpid),
    text: r.content?.message || '',
    ctime: r.ctime || 0,
    like: r.like || 0,
    isSub: Boolean(isSub),
  };
}

async function scanVideo(video, midNum, targetHash, limits) {
  const maxTopPages = (limits && limits.maxTopPages) || MAX_TOP_PAGES;
  const maxSubRoots = (limits && limits.maxSubRoots) || MAX_SUB_ROOTS;
  const items = [];
  const stats = {
    danmakuScanned: 0, danmakuMatched: 0,
    topComments: 0, topPages: 0, subRootsTotal: 0, subRootsScanned: 0, subScanned: 0,
    matchedComments: 0, truncated: false, errors: 0, rateLimited: false,
  };

  // ---- 1) 弹幕：直接按 CRC32(UID) 匹配 midHash ----
  try {
    const dm = await bili.getDanmaku(video.cid, video.duration);
    stats.danmakuScanned = dm.list.length;
    for (const d of dm.list) {
      if (d.hash === targetHash) {
        stats.danmakuMatched++;
        items.push({
          type: 'danmaku', bvid: video.bvid, title: video.title,
          text: d.text, ctime: d.ctime, progress: d.progress,
        });
      }
    }
  } catch (e) {
    stats.errors++;
  }

  // ---- 2) 主评论（reply/main 游标分页；mode=3 时 next 即页序号，可并发拉取） ----
  let first;
  try {
    first = await getJson(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${video.aid}&mode=3&next=0&ps=${PAGE_SIZE}`);
  } catch (e) {
    if (e.risk) throw Object.assign(new Error(e.message), { status: 429 });
    const err = new Error(`获取视频《${video.title}》评论区失败：${e.message}`);
    err.status = 502;
    throw err;
  }
  if (first.code !== 0) {
    // 评论区关闭 / 无权限等，跳过该视频的评论，不影响其它视频
    stats.errors++;
    return { items, stats };
  }
  const allCount = first.data?.cursor?.all_count || 0;
  const estimatePages = Math.max(1, Math.ceil(allCount / PAGE_SIZE));
  const scanPages = Math.min(estimatePages + 1, maxTopPages);
  stats.topPages = scanPages;
  let reachedEnd = Boolean(first.data?.cursor?.is_end);

  const roots = [];
  const seenRpid = new Set();
  const addRoot = (r) => {
    if (!r) return;
    const id = String(r.rpid);
    if (seenRpid.has(id)) return;
    seenRpid.add(id);
    roots.push(r);
  };
  for (const r of first.data?.replies || []) addRoot(r);

  const pageNoList = [];
  for (let next = 2; next <= scanPages; next++) pageNoList.push(next);
  const restPages = await pool(pageNoList, POOL_LIMIT, async (next) => {
    const j = await getJson(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${video.aid}&mode=3&next=${next}&ps=${PAGE_SIZE}`);
    if (j.code !== 0) return null;
    return { replies: j.data?.replies || [], isEnd: Boolean(j.data?.cursor?.is_end) };
  });
  for (const page of restPages) {
    if (!page || page.__error) {
      stats.errors++;
      if (page && page.__error && page.__error.risk) { stats.rateLimited = true; stats.truncated = true; }
      continue;
    }
    for (const r of page.replies) addRoot(r);
    if (page.isEnd) reachedEnd = true;
  }
  if (!reachedEnd) stats.truncated = true;
  stats.topComments = roots.length;

  const subRoots = [];
  for (const r of roots) {
    if (Number(r.member?.mid ?? r.mid) === midNum) {
      items.push(commentItem(video, r, false, r.rpid));
      stats.matchedComments++;
    }
    if ((r.rcount || 0) > 0) subRoots.push(String(r.rpid));
  }
  stats.subRootsTotal = subRoots.length;
  if (subRoots.length > maxSubRoots) {
    subRoots.length = maxSubRoots;
    stats.truncated = true;
  }
  stats.subRootsScanned = subRoots.length;

  // ---- 3) 楼中楼回复 ----
  if (subRoots.length) {
    const subResults = await pool(subRoots, POOL_LIMIT, async (root) => {
      const firstSub = await getJson(`https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${video.aid}&root=${root}&ps=${PAGE_SIZE}&pn=1`);
      if (firstSub.code !== 0) return [];
      const out = (firstSub.data?.replies || []).filter(Boolean);
      const count = firstSub.data?.page?.count || 0;
      const totalPages = Math.ceil(count / PAGE_SIZE);
      if (totalPages > 1) {
        const rest = [];
        for (let pn = 2; pn <= totalPages; pn++) rest.push(pn);
        const pages = await Promise.all(rest.map((pn) =>
          getJson(`https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${video.aid}&root=${root}&ps=${PAGE_SIZE}&pn=${pn}`).catch(() => null)
        ));
        for (const j of pages) {
          if (j && j.code === 0) for (const r of j.data?.replies || []) if (r) out.push(r);
        }
      }
      return out;
    });
    for (const sub of subResults) {
      if (!Array.isArray(sub)) {
        stats.errors++;
        if (sub && sub.__error && sub.__error.risk) { stats.rateLimited = true; stats.truncated = true; }
        continue;
      }
      for (const r of sub) {
        stats.subScanned++;
        if (Number(r.member?.mid ?? r.mid) === midNum) {
          items.push(commentItem(video, r, true, r.root || r.parent || r.rpid));
          stats.matchedComments++;
        }
      }
    }
  }

  return { items, stats };
}

const speechCache = new Map();

/**
 * @param {string} mid 目标账号 UID
 * @param {{bvid?: string, upMid?: string, limit?: number}} opts
 */
async function scanSpeech(mid, opts) {
  const midNum = Number(mid);
  const targetHash = crc32Str(String(mid)).toString(16).padStart(8, '0');
  const cacheKey = JSON.stringify({ mid: String(mid), bvid: opts.bvid || null, upMid: opts.upMid || null, limit: opts.limit || 0 });
  if (speechCache.has(cacheKey)) return speechCache.get(cacheKey);

  const t0 = Date.now();
  let target = null;
  try { target = await bili.getUserCard(mid, { throttleMs: 0 }); } catch (e) { /* 忽略，仅用于展示 */ }
  if (target === null) throw Object.assign(new Error('该 UID 在 B 站不存在或已注销'), { status: 404 });

  // 组织待扫描视频列表
  let videoRefs = [];
  let upInfo = null;
  if (opts.bvid) {
    const v = await bili.getVideo(opts.bvid);
    videoRefs = [{ bvid: v.bvid }];
  } else if (opts.upMid) {
    try { upInfo = await bili.getUserCard(opts.upMid, { throttleMs: 0 }); } catch (e) { upInfo = null; }
    const limit = Math.min(10, Math.max(1, Number(opts.limit) || 5));
    const list = await bili.getUserVideos(opts.upMid, limit);
    videoRefs = (list || []).slice(0, limit).map(v => ({ bvid: v.bvid }));
    if (!videoRefs.length) throw Object.assign(new Error('该 UP 主没有可扫描的公开投稿'), { status: 404 });
  } else {
    throw Object.assign(new Error('请指定视频 BV 号或 UP 主'), { status: 400 });
  }

  // 逐个视频拉取详情（多数会被 bili 缓存命中）
  const videos = [];
  for (const ref of videoRefs) {
    try {
      const v = await bili.getVideo(ref.bvid);
      videos.push({ bvid: v.bvid, aid: v.aid, cid: v.cid, duration: v.duration, title: v.title });
    } catch (e) {
      // 单个视频信息获取失败则跳过
    }
  }
  if (!videos.length) throw Object.assign(new Error('没有找到可扫描的视频'), { status: 404 });

  const allItems = [];
  const total = {
    videoCount: videos.length,
    danmakuScanned: 0, danmakuMatched: 0,
    topComments: 0, subScanned: 0, matchedComments: 0,
    truncated: false, errors: 0, rateLimited: false,
  };
  const perVideo = [];
  for (const video of videos) {
    const { items, stats } = await scanVideo(video, midNum, targetHash);
    allItems.push(...items);
    total.danmakuScanned += stats.danmakuScanned;
    total.danmakuMatched += stats.danmakuMatched;
    total.topComments += stats.topComments;
    total.subScanned += stats.subScanned;
    total.matchedComments += stats.matchedComments;
    total.truncated = total.truncated || stats.truncated;
    total.errors += stats.errors;
    total.rateLimited = total.rateLimited || stats.rateLimited;
    perVideo.push({
      bvid: video.bvid, title: video.title,
      danmakuMatched: stats.danmakuMatched, matchedComments: stats.matchedComments,
      truncated: stats.truncated,
    });
    if (stats.rateLimited) break; // 已被B站限流，不再继续扫描后续视频
  }

  allItems.sort((a, b) => b.ctime - a.ctime);
  const result = {
    target: { mid: target.mid, name: target.name, face: target.face },
    scope: {
      type: opts.bvid ? 'video' : 'up',
      up: upInfo ? { mid: upInfo.mid, name: upInfo.name } : null,
      videos: videos.map(v => ({ bvid: v.bvid, title: v.title })),
    },
    stats: { ...total, topScanned: total.topComments, elapsedMs: Date.now() - t0 },
    items: allItems.slice(0, 800),
    itemsTotal: allItems.length,
  };
  // 仅缓存完整成功的结果，失败/被限流的结果不缓存，方便用户稍后重试
  if (!total.rateLimited && total.errors === 0) speechCache.set(cacheKey, result);
  return result;
}

// ---------- 全站大搜索：候选视频池 + 批量扫描 ----------
function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, '');
}

async function sourceGet(url) {
  await bili.sleep(400);
  try {
    return await session.getJson(url);
  } catch {
    return null;
  }
}

async function collectCandidates(keyword, limit, report) {
  const pools = [];
  if (keyword) {
    report({ stage: 'collect', message: `正在搜索关键词「${keyword}」相关视频…`, done: 0, total: limit, perVideo: [] });
    const arr = [];
    const seen = new Set();
    for (let page = 1; page <= 2; page++) {
      const j = await sourceGet(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(keyword)}&page=${page}`);
      const list = j && j.code === 0 && j.data && Array.isArray(j.data.result) ? j.data.result : [];
      for (const it of list) {
        const bvid = String(it.bvid || '');
        if (/^BV[0-9A-Za-z]{10}$/.test(bvid) && !seen.has(bvid)) {
          seen.add(bvid);
          arr.push({ bvid, title: stripTags(it.title), source: '关键词搜索' });
        }
      }
      if (list.length < 20) break;
    }
    if (arr.length) pools.push(arr);
  }
  report({ stage: 'collect', message: '正在获取全站排行榜…', done: 0, total: limit, perVideo: [] });
  const rj = await sourceGet('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all');
  if (rj && rj.code === 0 && rj.data && Array.isArray(rj.data.list)) {
    pools.push(rj.data.list.filter((v) => v && v.bvid).map((v) => ({ bvid: v.bvid, title: v.title || '', source: '全站排行榜' })));
  }
  report({ stage: 'collect', message: '正在获取热门视频…', done: 0, total: limit, perVideo: [] });
  const pj = await sourceGet('https://api.bilibili.com/x/web-interface/popular?ps=24&pn=1');
  if (pj && pj.code === 0 && pj.data && Array.isArray(pj.data.list)) {
    pools.push(pj.data.list.filter((v) => v && v.bvid).map((v) => ({ bvid: v.bvid, title: v.title || '', source: '热门' })));
  }
  // 轮流从各来源取，保证候选来源多样化
  const out = [];
  const used = new Set();
  let progressed = true;
  while (out.length < limit && progressed) {
    progressed = false;
    for (const pool of pools) {
      const next = pool.find((x) => !used.has(x.bvid));
      if (next) {
        used.add(next.bvid);
        out.push(next);
        progressed = true;
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

/**
 * 全站大搜索：从关键词搜索结果 + 全站排行榜 + 热门收集候选视频，逐个扫描评论区和弹幕
 * @param {string} mid 目标账号 UID
 * @param {{keyword?: string, limit?: number, shouldStop?: () => boolean}} opts
 * @param {(p: object) => void} onProgress
 */
async function scanGlobal(mid, opts, onProgress) {
  const midNum = Number(mid);
  const targetHash = crc32Str(String(mid)).toString(16).padStart(8, '0');
  const limit = Math.min(20, Math.max(1, Number(opts && opts.limit) || 10));
  const keyword = String((opts && opts.keyword) || '').trim().slice(0, 40);
  const t0 = Date.now();
  const report = (p) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(p); } catch { /* ignore */ }
  };
  let target = null;
  try { target = await bili.getUserCard(mid, { throttleMs: 0 }); } catch { target = null; }
  if (target === null) throw Object.assign(new Error('该 UID 在 B 站不存在或已注销'), { status: 404 });

  const candidates = await collectCandidates(keyword, limit, report);
  if (!candidates.length) throw Object.assign(new Error('没有收集到候选视频（B站榜单/搜索接口暂时不可用）'), { status: 502 });

  const perVideo = [];
  const allItems = [];
  const total = {
    videoCount: 0, videosPlanned: candidates.length,
    danmakuScanned: 0, danmakuMatched: 0,
    topComments: 0, subScanned: 0, matchedComments: 0,
    truncated: false, errors: 0, rateLimited: false,
  };
  let videosScanned = 0;
  let stopped = false;

  for (let i = 0; i < candidates.length; i++) {
    if (opts && opts.shouldStop && opts.shouldStop()) { stopped = true; break; }
    const c = candidates[i];
    report({ stage: 'scan', message: `正在扫描第 ${i + 1}/${candidates.length} 个视频`, done: videosScanned, total: candidates.length, current: { bvid: c.bvid, title: c.title }, perVideo: perVideo.slice() });
    let video;
    try {
      const v = await bili.getVideo(c.bvid);
      video = { bvid: v.bvid, aid: v.aid, cid: v.cid, duration: v.duration, title: v.title || c.title };
    } catch (e) {
      total.errors++;
      perVideo.push({ bvid: c.bvid, title: c.title, source: c.source, danmakuMatched: 0, matchedComments: 0, error: '视频信息获取失败' });
      continue;
    }
    let stats;
    let items;
    try {
      // 每个视频限制在 12 页主评论（约 240 条）+ 12 个楼中楼，控制总耗时与风控风险
      const r = await scanVideo(video, midNum, targetHash, { maxTopPages: 12, maxSubRoots: 12 });
      stats = r.stats;
      items = r.items;
    } catch (e) {
      total.errors++;
      if (e.risk) {
        total.rateLimited = true;
        perVideo.push({ bvid: video.bvid, title: video.title, source: c.source, danmakuMatched: 0, matchedComments: 0, rateLimited: true });
        break;
      }
      perVideo.push({ bvid: video.bvid, title: video.title, source: c.source, danmakuMatched: 0, matchedComments: 0, error: e.message || '扫描失败' });
      continue;
    }
    allItems.push(...items);
    videosScanned++;
    total.videoCount = videosScanned;
    total.danmakuScanned += stats.danmakuScanned;
    total.danmakuMatched += stats.danmakuMatched;
    total.topComments += stats.topComments;
    total.subScanned += stats.subScanned;
    total.matchedComments += stats.matchedComments;
    total.truncated = total.truncated || stats.truncated;
    total.errors += stats.errors;
    total.rateLimited = total.rateLimited || stats.rateLimited;
    perVideo.push({
      bvid: video.bvid, title: video.title, source: c.source,
      danmakuScanned: stats.danmakuScanned, topComments: stats.topComments,
      danmakuMatched: stats.danmakuMatched, matchedComments: stats.matchedComments,
      rateLimited: stats.rateLimited,
    });
    report({ stage: 'scan', message: `已扫描 ${videosScanned}/${candidates.length} 个视频`, done: videosScanned, total: candidates.length, current: null, perVideo: perVideo.slice() });
    if (total.rateLimited) break;
  }

  if (total.rateLimited && videosScanned === 0) {
    throw Object.assign(new Error('B站暂时限制了请求（412 风控），请等 1–2 分钟后再试'), { status: 429 });
  }
  if (stopped) total.truncated = true;

  allItems.sort((a, b) => b.ctime - a.ctime);
  report({ stage: 'done', message: '扫描完成', done: videosScanned, total: candidates.length, current: null, perVideo: perVideo.slice() });
  return {
    target: { mid: target.mid, name: target.name, face: target.face },
    scope: {
      type: 'global',
      keyword,
      stopped,
      videos: perVideo.map((v) => ({
        bvid: v.bvid, title: v.title, source: v.source,
        matched: (v.matchedComments || 0) + (v.danmakuMatched || 0),
        error: v.error || '',
        rateLimited: Boolean(v.rateLimited),
      })),
      candidatesTotal: candidates.length,
    },
    stats: { ...total, topScanned: total.topComments, elapsedMs: Date.now() - t0 },
    items: allItems.slice(0, 800),
    itemsTotal: allItems.length,
  };
}

module.exports = { scanSpeech, scanGlobal };
