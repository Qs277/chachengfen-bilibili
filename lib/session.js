'use strict';

// 应用内登录会话：本地 Cookie Jar + 持久化 + B站扫码登录 + 登录态检测（nav）

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DATA_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), 'ChachengfenApp');
const SESSION_FILE = path.join(DATA_DIR, 'session.json');

const cookies = new Map();
let loaded = false;
let buvidPromise = null;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    for (const [k, v] of Object.entries(j.cookies || {})) cookies.set(k, v);
  } catch { /* 首次运行无会话文件 */ }
}

function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    for (const [k, v] of cookies) obj[k] = v;
    fs.writeFileSync(SESSION_FILE, JSON.stringify({ cookies: obj, updatedAt: Date.now() }));
  } catch { /* ignore */ }
}

function cookieHeader() {
  load();
  return Array.from(cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function captureSetCookies(res) {
  try {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (!list || !list.length) return;
    for (const line of list) {
      const pair = line.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (!v || /expires=Thu, 01 Jan 1970/i.test(line)) cookies.delete(k);
      else cookies.set(k, v);
    }
    save();
  } catch { /* ignore */ }
}

async function ensureBuvid() {
  load();
  if (cookies.has('buvid3')) return;
  if (buvidPromise) return buvidPromise;
  buvidPromise = (async () => {
    try {
      const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(10000),
      });
      const j = await res.json();
      if (j.code === 0 && j.data) {
        if (j.data.b_3) cookies.set('buvid3', j.data.b_3);
        if (j.data.b_4) cookies.set('buvid4', j.data.b_4);
        save();
      }
    } catch { /* ignore */ } finally {
      buvidPromise = null;
    }
  })();
  return buvidPromise;
}

/** 带 Cookie / UA / Referer 的 B 站请求（自动吸收 Set-Cookie） */
async function biliFetch(url, opts = {}) {
  await ensureBuvid();
  const headers = Object.assign(
    { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Accept: 'application/json, text/plain, */*' },
    opts.headers || {}
  );
  const ck = cookieHeader();
  if (ck && !headers.Cookie) headers.Cookie = ck;
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers,
    ...(opts.body ? { body: opts.body } : {}),
    signal: opts.timeout ? AbortSignal.timeout(opts.timeout) : AbortSignal.timeout(15000),
  });
  if (opts.captureCookies !== false) captureSetCookies(res);
  return res;
}

async function getJson(url, opts = {}) {
  const res = await biliFetch(url, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`B站接口返回异常（HTTP ${res.status}）`);
  }
}

/** 检测当前应用内登录态 */
async function getMe() {
  await ensureBuvid();
  try {
    const j = await getJson('https://api.bilibili.com/x/web-interface/nav');
    if (j.code === 0 && j.data) {
      const d = j.data;
      return {
        isLogin: Boolean(d.isLogin),
        mid: d.mid || 0,
        uname: d.uname || '',
        face: d.face || '',
        level: d.level_info?.current_level ?? 0,
        vip: d.vipStatus === 1,
        coin: typeof d.money === 'number' ? d.money : null,
      };
    }
  } catch { /* ignore */ }
  return { isLogin: false, mid: 0, uname: '', face: '', level: 0, vip: false };
}

async function qrGenerate() {
  await ensureBuvid();
  const j = await getJson('https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-site-header&web_location=333.1007');
  if (j.code !== 0 || !j.data) throw new Error(j.message || '生成登录二维码失败');
  return { url: j.data.url, qrcode_key: j.data.qrcode_key };
}

async function qrPoll(qrcodeKey) {
  await ensureBuvid();
  const j = await getJson(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}&source=main-fe-site-header`, {
    headers: { Origin: 'https://www.bilibili.com', Referer: 'https://www.bilibili.com/' },
  });
  const code = j.data?.code;
  if (code === 0) {
    // 扫码成功的凭证主要放在 data.url 的查询参数里（crossDomain 链接），响应头 Set-Cookie 不一定下发
    try {
      const cross = new URL(j.data.url);
      for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']) {
        const v = cross.searchParams.get(k);
        if (v) cookies.set(k, v);
      }
      if (j.data.refresh_token) cookies.set('ac_refresh_token', j.data.refresh_token);
    } catch { /* url 异常时仍尝试用已捕获的 Set-Cookie */ }
    save();
    let me = await getMe();
    if (!me.isLogin && j.data && j.data.url) {
      // 兜底：跟随 crossDomain 链接，吸收它下发的 Set-Cookie
      try { await biliFetch(j.data.url, { captureCookies: true }); save(); me = await getMe(); } catch { /* ignore */ }
    }
    if (!me.isLogin) return { status: 'error', message: '扫码成功但登录态写入失败，请刷新二维码重试' };
    return { status: 'ok', me };
  }
  if (code === 86101) return { status: 'waiting' };
  if (code === 86090) return { status: 'scanned' };
  if (code === 86038) return { status: 'expired' };
  return { status: 'error', message: j.message || `code ${code}` };
}

async function logout() {
  for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']) cookies.delete(k);
  save();
  return { isLogin: false };
}

/** 从浏览器 Profile 读取到的 Cookie 列表导入会话（仅限登录相关与设备标识字段） */
function importCookies(list) {
  load();
  const allow = new Set([
    'SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid',
    'buvid3', 'buvid4', 'b_nut', '_uuid', 'buvid_fp', 'b_lsid',
    'CURRENT_FNVAL', 'CURRENT_QUALITY', 'home_feed_column',
  ]);
  let n = 0;
  for (const c of list || []) {
    if (!c || !c.name || !c.value) continue;
    if (!allow.has(c.name) && !/^buvid/i.test(c.name)) continue;
    cookies.set(c.name, c.value);
    n += 1;
  }
  if (n) save();
  return n;
}

function getCookie(name) {
  load();
  return cookies.get(name) || '';
}
function isLoggedIn() {
  load();
  return Boolean(cookies.get('SESSDATA') && cookies.get('bili_jct'));
}

module.exports = { UA, load, getJson, biliFetch, getMe, qrGenerate, qrPoll, logout, getCookie, isLoggedIn, importCookies };
