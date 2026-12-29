'use strict';

// midHash → 发送者 UID 反查编排：
// 1) 老 UID（≤10 位十进制）直接中间相遇求 CRC32 原像，再校验账号是否存在；
// 2) 没有老 UID 命中时，走 16 位新 UID 结构化枚举 + 存在性校验（命中即停）。

const { mitmDecimal } = require('./crc32');
const { crack16 } = require('./crack16');
const bili = require('./bili');

const SHORT_MAX = 2200000000; // 老 UID 空间上限（2026 年约 21 亿）
const UID16_MIN_TS = 1650000000; // 16 位 UID 出现时间下界（实测 2022-10 起）
const UID16_SPLIT = 2097152; // 2^21

const resultCache = new Map();
const shortCache = new Map();

function decodeUid16(mid) {
  return { ts: Math.floor(mid / UID16_SPLIT), low: mid % UID16_SPLIT };
}

async function resolveHash(hashHex) {
  const hex = String(hashHex || '').toLowerCase().padStart(8, '0');
  if (!/^[0-9a-f]{8}$/.test(hex)) throw new Error('midHash 格式不正确');
  if (resultCache.has(hex)) return resultCache.get(hex);

  const hash = parseInt(hex, 16) >>> 0;
  const t0 = Date.now();
  const stats = { shortCandidates: 0, shortChecked: 0, uid16Candidates: 0, uid16Checked: 0 };

  // ---- 1) 老 UID ----
  let shortCands = shortCache.get(hex);
  if (!shortCands) {
    shortCands = mitmDecimal(hash, 10).filter(m => m >= 1 && m <= SHORT_MAX);
    shortCache.set(hex, shortCands);
  }
  stats.shortCandidates = shortCands.length;

  const shortExisting = [];
  if (shortCands.length) {
    stats.shortChecked = shortCands.length;
    const users = await Promise.all(shortCands.map(mid => bili.getUserCard(mid, { throttleMs: 55 })));
    shortCands.forEach((mid, i) => {
      if (users[i]) shortExisting.push({ mid, uidType: 'short', regTs: null, user: users[i] });
    });
  }
  if (shortExisting.length) {
    const result = { hash: hex, strategy: 'short', candidates: shortExisting, stats, elapsedMs: Date.now() - t0 };
    resultCache.set(hex, result);
    return result;
  }

  // ---- 2) 16 位新 UID ----
  const nowTs = Math.floor(Date.now() / 1000) + 3600;
  const raw = await crack16([hash]);
  const cands = raw[0]
    .map(mid => ({ mid, ...decodeUid16(mid) }))
    .filter(c => c.ts >= UID16_MIN_TS && c.ts <= nowTs)
    .sort((a, b) => a.low - b.low);
  stats.uid16Candidates = cands.length;

  const uid16Existing = [];
  const BATCH = 3;
  outer:
  for (let i = 0; i < cands.length; i += BATCH) {
    const batch = cands.slice(i, i + BATCH);
    stats.uid16Checked += batch.length;
    let users;
    try {
      users = await Promise.all(batch.map(c => bili.getUserCard(c.mid, { throttleMs: 55 })));
    } catch (e) {
      e.message = '校验候选账号时触发B站接口限制，请稍后重试（' + e.message + '）';
      throw e;
    }
    for (let k = 0; k < batch.length; k++) {
      if (users[k]) {
        uid16Existing.push({ mid: batch[k].mid, uidType: 'uid16', regTs: batch[k].ts, user: users[k] });
        break outer;
      }
    }
  }

  const result = {
    hash: hex,
    strategy: uid16Existing.length ? 'uid16' : 'none',
    candidates: uid16Existing,
    stats,
    elapsedMs: Date.now() - t0,
  };
  resultCache.set(hex, result);
  return result;
}

module.exports = { resolveHash, decodeUid16 };
