'use strict';

// 通过 Chromium 远程调试协议（CDP）读取应用窗口 Profile 里的 B 站登录态。
// 桌面启动器以 --remote-debugging-port=9333 打开独立窗口；应用内打开 B 站官方登录页完成登录后，
// 这里直接从浏览器 Cookie 存储读取 SESSDATA 等凭证，不依赖扫码轮询接口。

const CDP_PORT = Number(process.env.CD_LOGIN_PORT || 9333);
const BASE = `http://127.0.0.1:${CDP_PORT}`;

async function version() {
  try {
    const res = await fetch(BASE + '/json/version', { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function isAvailable() {
  const v = await version();
  return Boolean(v && v.webSocketDebuggerUrl);
}

function wsCall(wsUrl, method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      return reject(e);
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('CDP 调用超时')), timeoutMs || 5000);
    ws.addEventListener('open', () => {
      try { ws.send(JSON.stringify({ id: 1, method, params: params || {} })); } catch (e) { finish(reject, e); }
    });
    ws.addEventListener('message', (ev) => {
      try {
        const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        const m = JSON.parse(raw);
        if (m.id === 1) {
          if (m.error) finish(reject, new Error(m.error.message || 'CDP 错误'));
          else finish(resolve, m.result || {});
        }
      } catch { /* ignore */ }
    });
    ws.addEventListener('error', () => finish(reject, new Error('CDP 连接失败')));
    ws.addEventListener('close', () => finish(reject, new Error('CDP 连接已关闭')));
  });
}

/** 读取应用浏览器 Profile 中 bilibili.com 域下的全部有效 Cookie */
async function getBiliCookies() {
  const v = await version();
  if (!v || !v.webSocketDebuggerUrl) return null;
  const r = await wsCall(v.webSocketDebuggerUrl, 'Storage.getCookies', {}, 5000);
  const list = Array.isArray(r.cookies) ? r.cookies : [];
  const chosen = new Map();
  for (const c of list) {
    if (!c || !c.name || !c.value) continue;
    const domain = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (domain !== 'bilibili.com' && !domain.endsWith('.bilibili.com')) continue;
    if (c.expires && c.expires > 0 && c.expires * 1000 < Date.now()) continue;
    // 同一名字优先保留 .bilibili.com 主域下的值
    const prev = chosen.get(c.name);
    const prio = (x) => (String(x.domain || '') === '.bilibili.com' ? 2 : String(x.domain || '').includes('www.bilibili.com') ? 1 : 0);
    if (!prev || prio(c) > prio(prev)) chosen.set(c.name, c);
  }
  return Array.from(chosen.values()).map((c) => ({ name: c.name, value: c.value, domain: c.domain }));
}

/** 登录成功后关闭应用内打开的 B 站登录窗口 */
async function closeLoginPages() {
  const v = await version();
  if (!v || !v.webSocketDebuggerUrl) return;
  try {
    const t = await wsCall(v.webSocketDebuggerUrl, 'Target.getTargets', {}, 4000);
    const targets = (t.targetInfos || []).filter((x) => x.type === 'page' && /bilibili\.com/i.test(x.url || '') && !/127\.0\.0\.1|localhost/i.test(x.url || ''));
    for (const x of targets) {
      try { await wsCall(v.webSocketDebuggerUrl, 'Target.closeTarget', { targetId: x.targetId }, 3000); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

module.exports = { isAvailable, getBiliCookies, closeLoginPages };
