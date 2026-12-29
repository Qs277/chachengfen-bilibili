'use strict';

// B 站公开 Web API 封装（仅使用游客态即可访问的接口）

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchJson(url, timeoutMs = 15000) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: REFERER, Accept: 'application/json, text/plain, */*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 412) throw Object.assign(new Error('HTTP 412 风控'), { risk: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await sleep(600);
    }
  }
  throw lastErr;
}

async function fetchBinary(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: REFERER },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------------- 视频 ----------------

function parseBvid(input) {
  const m = String(input || '').match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : null;
}

const videoCache = new Map();

async function getVideo(bvid) {
  if (videoCache.has(bvid)) return videoCache.get(bvid);
  const j = await fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  if (j.code !== 0 || !j.data) {
    throw new Error(j.code === -400 || j.code === -404 ? '视频不存在或 BV 号有误' : `获取视频信息失败：${j.message || j.code}`);
  }
  const d = j.data;
  const video = {
    bvid: d.bvid,
    aid: d.aid,
    cid: d.cid,
    title: d.title,
    desc: d.desc || '',
    pic: fixUrl(d.pic),
    duration: d.duration || 0,
    pubdate: d.pubdate || 0,
    owner: { mid: d.owner?.mid, name: d.owner?.name, face: fixUrl(d.owner?.face) },
    stat: {
      view: d.stat?.view || 0,
      danmaku: d.stat?.danmaku || 0,
      reply: d.stat?.reply || 0,
      like: d.stat?.like || 0,
    },
    pages: (d.pages || []).map(p => ({ cid: p.cid, page: p.page, part: p.part || '', duration: p.duration || 0 })),
  };
  videoCache.set(bvid, video);
  return video;
}

function fixUrl(u) {
  if (!u) return '';
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('http://')) return 'https://' + u.slice(7);
  return u;
}

// ---------------- 弹幕 ----------------

// 极简 protobuf wire 解码：只取需要的字段
function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  let b;
  do {
    if (pos >= buf.length) throw new Error('protobuf varint EOF');
    b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  return [Number(result), pos];
}

function parseDmSeg(buf) {
  const elems = [];
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = key >> 3;
    const wire = key & 7;
    if (wire === 0) {
      [, pos] = readVarint(buf, pos);
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const sub = buf.subarray(pos, pos + len);
      pos += len;
      if (field === 1) elems.push(parseDmElem(sub));
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new Error('protobuf: unsupported wire type ' + wire);
    }
  }
  return elems;
}

function parseDmElem(buf) {
  const e = { progressMs: 0, mode: 1, color: 0xffffff, midHash: 0, content: '', ctime: 0, idStr: '' };
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = key >> 3;
    const wire = key & 7;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      if (field === 2) e.progressMs = v;
      else if (field === 3) e.mode = v;
      else if (field === 5) e.color = v;
      else if (field === 8) e.ctime = v;
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const sub = buf.subarray(pos, pos + len);
      pos += len;
      if (field === 6) e.midHash = parseInt(sub.toString('latin1').trim(), 16) >>> 0;
      else if (field === 7) e.content = sub.toString('utf8');
      else if (field === 12) e.idStr = sub.toString('utf8');
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return e;
}

function normalizeDm(e) {
  return {
    progress: Math.round(e.progressMs / 100) / 10, // 秒，保留 1 位小数
    mode: e.mode,
    color: e.color,
    ctime: e.ctime,
    hash: (e.midHash >>> 0).toString(16).padStart(8, '0'),
    text: e.content,
  };
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseDmXml(xml) {
  const out = [];
  const re = /<d p="([^"]+)">([\s\S]*?)<\/d>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const f = m[1].split(',');
    if (f.length < 8) continue;
    out.push(normalizeDm({
      progressMs: Math.round(parseFloat(f[0]) * 1000),
      mode: parseInt(f[1], 10) || 1,
      color: parseInt(f[3], 10) || 0xffffff,
      ctime: parseInt(f[4], 10) || 0,
      midHash: parseInt(f[6], 16) >>> 0,
      content: decodeXmlEntities(m[2]),
    }));
  }
  return out;
}

const danmakuCache = new Map();

async function getDanmaku(cid, duration) {
  const key = String(cid);
  if (danmakuCache.has(key)) return danmakuCache.get(key);

  // 两路弹幕源取并集（各有覆盖盲区）：protobuf 分段接口 + XML 弹幕池
  const merged = new Map();
  const add = (item) => {
    const k = `${item.progress}|${item.ctime}|${item.text}`;
    if (!merged.has(k)) merged.set(k, item);
  };
  let segCountOk = 0;

  try {
    const segCount = Math.max(1, Math.min(60, Math.ceil((duration || 0) / 360)));
    for (let i = 1; i <= segCount; i++) {
      const buf = await fetchBinary(`https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${cid}&segment_index=${i}`);
      if (!buf.length) continue;
      const elems = parseDmSeg(buf);
      segCountOk += elems.length;
      for (const e of elems) add(normalizeDm(e));
    }
  } catch (e) {
    // 忽略分段接口失败，继续尝试 XML
  }

  try {
    const xml = await fetchBinary(`https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`);
    for (const item of parseDmXml(xml.toString('utf8'))) add(item);
  } catch (e) {
    if (merged.size === 0) throw new Error('获取弹幕失败：' + (e.message || e));
  }

  const list = Array.from(merged.values()).sort((a, b) => a.progress - b.progress);
  const result = { list, source: segCountOk ? 'segment+xml' : 'xml' };
  if (list.length > 0) danmakuCache.set(key, result);
  return result;
}

// ---------------- 用户公开资料 ----------------

const cardCache = new Map(); // mid -> card | null
let nextSlot = 0;

// 并发安全的全局节流：保证任意两次请求的发起时间至少间隔 minInterval
async function throttle(minInterval = 80) {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + minInterval;
  const wait = slot - now;
  if (wait > 0) await sleep(wait);
}

/**
 * 获取用户公开名片；账号不存在（-404）返回 null；风控/网络异常抛错。
 * 带内存缓存与全局限速，避免触发风控。
 */
async function getUserCard(mid, { throttleMs = 80 } = {}) {
  const key = String(mid);
  if (cardCache.has(key)) return cardCache.get(key);

  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    await throttle(throttleMs);
    try {
      const j = await fetchJson(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(key)}`);
      if (j.code === 0 && j.data && j.data.card) {
        const c = j.data.card;
        const card = {
          mid: Number(c.mid),
          name: c.name || '',
          face: fixUrl(c.face || ''),
          sign: c.sign || '',
          sex: c.sex || '保密',
          level: c.level_info?.current_level ?? 0,
          fans: c.fans ?? j.data.follower ?? 0,
          following: c.attention ?? (typeof j.data.following === 'number' ? j.data.following : 0),
          archiveCount: j.data.archive_count ?? 0,
          articleCount: j.data.article_count ?? 0,
          likeNum: j.data.like_num ?? 0,
          birthday: c.birthday || '',
          place: c.place || '',
        };
        cardCache.set(key, card);
        return card;
      }
      if (j.code === -404) {
        cardCache.set(key, null);
        return null;
      }
      if (j.code === -412 || j.code === -352 || j.code === -799) {
        throw Object.assign(new Error('触发B站风控'), { risk: true });
      }
      throw new Error(`获取用户信息失败：${j.message || j.code}`);
    } catch (e) {
      lastErr = e;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr;
}

const videosCache = new Map();

async function getUserVideos(mid, limit = 6) {
  const key = String(mid) + ':' + limit;
  if (videosCache.has(key)) return videosCache.get(key);
  try {
    const j = await fetchJson(
      `https://api.bilibili.com/x/series/recArchivesByKeywords?mid=${encodeURIComponent(String(mid))}&keywords=&ps=${limit}&pn=1`
    );
    const archives = j.code === 0 ? j.data?.archives || [] : [];
    const videos = archives.slice(0, limit).map(a => ({
      bvid: a.bvid,
      title: a.title,
      pubdate: a.pubdate || 0,
      duration: a.duration || 0,
      view: a.stat?.view ?? 0,
      pic: fixUrl(a.pic || ''),
    }));
    videosCache.set(key, videos);
    return videos;
  } catch (e) {
    return [];
  }
}

module.exports = {
  sleep,
  fixUrl,
  parseBvid,
  getVideo,
  getDanmaku,
  getUserCard,
  getUserVideos,
  _internals: { parseDmSeg, parseDmXml, crcTest: null },
};
