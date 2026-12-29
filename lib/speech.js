'use strict';

// 按账号汇总公开发言：扫描指定视频（或 UP 主近期投稿）的评论区（主评论 + 楼中楼）与弹幕池，按目标 UID 过滤。
// 说明：B 站没有公开的“按账号拉取全部评论”接口，只能以视频为粒度扫描后汇总。

const bili = require('./bili');
const { crc32Str } = require('./crc32');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PAGE_SIZE = 20;
const MAX_TOP_PAGES = 120; // 单视频主评论最多扫描 2400 条
const MAX_SUB_ROOTS = 300; // 单视频最多展开 300 个楼中楼根评论
const POOL_LIMIT = 5; // 评论分页并发数

let nextSlot = 0;
async function throttle(minInterval = 45) {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + minInterval;
  const wait = slot - now;
  if (wait > 0) await bili.sleep(wait);
}

async function getJson(url) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    await throttle(45);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Accept: 'application/json, text/plain, */*' },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 412) throw Object.assign(new Error('HTTP 412 风控'), { risk: true });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      if (j.code === -412 || j.code === -352 || j.code === -799) throw Object.assign(new Error('触发B站风控'), { risk: true });
      return j;
    } catch (e) {
      lastErr = e;
      await bili.sleep(400 * (attempt + 1));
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

async function scanVideo(video, midNum, targetHash) {
  const items = [];
  const stats = {
    danmakuScanned: 0, danmakuMatched: 0,
    topComments: 0, topPages: 0, subRootsTotal: 0, subRootsScanned: 0, subScanned: 0,
    matchedComments: 0, truncated: false, errors: 0,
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
  const scanPages = Math.min(estimatePages + 1, MAX_TOP_PAGES);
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
    if (!page) { stats.errors++; continue; }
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
  if (subRoots.length > MAX_SUB_ROOTS) {
    subRoots.length = MAX_SUB_ROOTS;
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
      if (!Array.isArray(sub)) { stats.errors++; continue; }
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
    truncated: false, errors: 0,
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
    perVideo.push({
      bvid: video.bvid, title: video.title,
      danmakuMatched: stats.danmakuMatched, matchedComments: stats.matchedComments,
      truncated: stats.truncated,
    });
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
  speechCache.set(cacheKey, result);
  return result;
}

module.exports = { scanSpeech };
