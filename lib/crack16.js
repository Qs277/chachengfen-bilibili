'use strict';

// 16 位 UID 反查：中间相遇枚举 [3e15, 4e15) 范围内的十进制原像，再按 UID 结构筛选。
// UID 结构：mid = (秒级时间戳 << 21) | (0x800 + 序号)，低 21 位落在 [0x800, 0xFFF]。
// 前缀（前 8 位数字）索引表只构建一次，常驻 SharedArrayBuffer，后续查询直接复用。

const { Worker } = require('node:worker_threads');
const os = require('node:os');
const path = require('node:path');
const { rawCrcStr, shift } = require('./crc32');

const PREFIX_LO = 30000000; // 3.0e15
const PREFIX_HI = 39999999; // 3.9999999999999999e15
const SLOTS = 1 << 25;
const MASK = SLOTS - 1;
const NUM_BLOCKS = 100; // 后缀 8 位数字按前两位分 100 块

let tableSab = null;

function ensureTable() {
  if (tableSab) return tableSab;
  const t0 = Date.now();
  const sab = new SharedArrayBuffer(SLOTS * 8);
  const keys = new Int32Array(sab, 0, SLOTS);
  const vals = new Int32Array(sab, SLOTS * 4, SLOTS);
  for (let p = PREFIX_LO; p <= PREFIX_HI; p++) {
    const key = shift(rawCrcStr('' + p, 0xFFFFFFFF), 8) | 0;
    // 开放寻址：相同 key 允许多条记录（不同前缀 CRC 可能碰撞），查找时会全部检查
    let slot = (Math.imul(key, 0x9E3779B1) >>> 7) & MASK;
    while (keys[slot] !== 0) slot = (slot + 1) & MASK;
    keys[slot] = key;
    vals[slot] = p;
  }
  tableSab = sab;
  console.log(`[crack16] 16位UID前缀表构建完成，用时 ${((Date.now() - t0) / 1000).toFixed(2)}s`);
  return sab;
}

/**
 * @param {number[]} targets 32 位无符号 midHash 数组
 * @returns {Promise<number[][]>} 每个 hash 对应的结构化候选 mid（未做账号存在性校验）
 */
function crack16(targets) {
  const sab = ensureTable();
  return new Promise((resolve, reject) => {
    const nWorkers = Math.max(1, Math.min(NUM_BLOCKS, os.cpus().length));
    let remaining = nWorkers;
    let settled = false;
    const hits = targets.map(() => []);
    for (let w = 0; w < nWorkers; w++) {
      const blocks = [];
      for (let b = w; b < NUM_BLOCKS; b += nWorkers) blocks.push(b);
      const wk = new Worker(path.join(__dirname, 'crack16-worker.js'), {
        workerData: { sab, targets, blocks },
      });
      wk.on('message', (m) => {
        for (let i = 0; i < targets.length; i++) hits[i].push(...m.hits[i]);
      });
      wk.on('error', (e) => {
        if (!settled) { settled = true; reject(e); }
      });
      wk.on('exit', (code) => {
        if (settled) return;
        if (--remaining === 0) { settled = true; resolve(hits); }
        else if (code !== 0) { settled = true; reject(new Error('反查线程异常退出（code=' + code + '）')); }
      });
    }
  });
}

module.exports = { crack16 };
