'use strict';

// 16 位 UID 反查的并行后缀扫描 worker（数据表由主线程构建在 SharedArrayBuffer 中）

const { parentPort, workerData } = require('node:worker_threads');
const { step } = require('./crc32');

const SLOTS = 1 << 25;
const MASK = SLOTS - 1;
const { sab, targets, blocks } = workerData;
const keys = new Int32Array(sab, 0, SLOTS);
const vals = new Int32Array(sab, SLOTS * 4, SLOTS);

const tAdj = targets.map(t => (t ^ 0xFFFFFFFF) >>> 0);
const hits = targets.map(() => []);
const nowTs = Math.floor(Date.now() / 1000) + 3600;

function leaf(B, q) {
  for (let i = 0; i < tAdj.length; i++) {
    const need = (tAdj[i] ^ B) >>> 0;
    const key = need | 0;
    let slot = (Math.imul(key, 0x9E3779B1) >>> 7) & MASK;
    while (keys[slot] !== 0) {
      if (keys[slot] === key) {
        const mid = vals[slot] * 1e8 + q;
        const low = mid % 2097152;
        if (low >= 0x800 && low < 0x1000) {
          const ts = Math.floor(mid / 2097152);
          if (ts > 1600000000 && ts < nowTs) hits[i].push(mid);
        }
      }
      slot = (slot + 1) & MASK;
    }
  }
}

for (const b of blocks) {
  const d1 = Math.floor(b / 10);
  const d2 = b % 10;
  const c1 = step(0, 48 + d1);
  const c2 = step(c1, 48 + d2);
  const baseQ = b * 1000000;
  for (let d3 = 0; d3 < 10; d3++) {
    const c3 = step(c2, 48 + d3);
    for (let d4 = 0; d4 < 10; d4++) {
      const c4 = step(c3, 48 + d4);
      for (let d5 = 0; d5 < 10; d5++) {
        const c5 = step(c4, 48 + d5);
        for (let d6 = 0; d6 < 10; d6++) {
          const c6 = step(c5, 48 + d6);
          for (let d7 = 0; d7 < 10; d7++) {
            const c7 = step(c6, 48 + d7);
            const q = baseQ + d3 * 100000 + d4 * 10000 + d5 * 1000 + d6 * 100 + d7 * 10;
            for (let d8 = 0; d8 < 10; d8++) {
              leaf(step(c7, 48 + d8), q + d8);
            }
          }
        }
      }
    }
  }
}

parentPort.postMessage({ hits });
