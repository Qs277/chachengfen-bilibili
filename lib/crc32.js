'use strict';

// CRC-32 (IEEE, reflected, poly 0xEDB88320) plus meet-in-the-middle preimage for decimal strings.
// 背景：B 站弹幕的 midHash = CRC32(十进制发送者 UID 字符串)。

const POLY = 0xEDB88320;
const TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (POLY ^ (c >>> 1)) : (c >>> 1);
  TABLE[i] = c >>> 0;
}

function step(crc, byte) {
  return (TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8)) >>> 0;
}

function rawCrcStr(str, init) {
  let c = init;
  for (let i = 0; i < str.length; i++) c = step(c, str.charCodeAt(i));
  return c >>> 0;
}

function crc32Str(str) {
  return (rawCrcStr(str, 0xFFFFFFFF) ^ 0xFFFFFFFF) >>> 0;
}

// ---- GF(2) 线性移位矩阵：shift(reg, n) = 在 reg 后追加 n 个 0 字节 ----
function matApply(cols, v) {
  let out = 0;
  let i = 0;
  while (v) {
    if (v & 1) out ^= cols[i];
    v >>>= 1;
    i++;
  }
  return out >>> 0;
}

const MATS = (() => {
  let cur = new Array(32);
  for (let i = 0; i < 32; i++) cur[i] = step(1 << i, 0);
  const mats = [];
  for (let p = 0; p < 6; p++) {
    mats.push(cur);
    cur = cur.map(c => matApply(cur, c));
  }
  return mats;
})();

function shift(reg, nBytes) {
  let bit = 0;
  while (nBytes) {
    if (nBytes & 1) reg = matApply(MATS[bit], reg);
    nBytes >>= 1;
    bit++;
  }
  return reg >>> 0;
}

const POW10 = [1];
for (let i = 1; i <= 10; i++) POW10.push(POW10[i - 1] * 10);

/**
 * 找出所有十进制表示（长度 1..maxLen，无前导零）的 CRC32 原像。
 * 做法：把数字串拆成前缀 k 位 + 后缀 n 位，利用 CRC 线性性做中间相遇。
 */
function mitmDecimal(target, maxLen = 10) {
  target = target >>> 0;
  const out = new Set();
  const tAdj = (target ^ 0xFFFFFFFF) >>> 0;

  for (let L = 1; L <= maxLen; L++) {
    const k = Math.floor(L / 2);
    if (k === 0) {
      for (let d = 1; d < 10; d++) {
        if (crc32Str('' + d) === target) out.add(d);
      }
      continue;
    }
    const n = L - k;
    const pLo = k === 1 ? 1 : POW10[k - 1];
    const pHi = POW10[k];

    // 前缀表：key = shift(rawCrc(prefix, init), n 字节)
    const pMap = new Map();
    for (let p = pLo; p < pHi; p++) {
      const key = shift(rawCrcStr('' + p, 0xFFFFFFFF), n);
      if (!pMap.has(key)) pMap.set(key, p);
    }

    // 枚举后缀（n 位，允许前导零），寻找 tAdj ^ rawCrc(suffix, 0) 对应的前缀
    const qCount = POW10[n];
    for (let q = 0; q < qCount; q++) {
      let qs = '' + q;
      while (qs.length < n) qs = '0' + qs;
      const need = (tAdj ^ rawCrcStr(qs, 0)) >>> 0;
      const p = pMap.get(need);
      if (p !== undefined) {
        const mid = p * POW10[n] + q;
        if (crc32Str('' + mid) === target) out.add(mid);
      }
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

module.exports = { TABLE, step, rawCrcStr, crc32Str, shift, mitmDecimal };
