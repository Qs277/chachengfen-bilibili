'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const bili = require('./lib/bili');
const session = require('./lib/session');
const { resolveHash } = require('./lib/crack');
const { buildProfile, aiSummarize, llmConfig } = require('./lib/profile');
const { scanSpeech, scanGlobal } = require('./lib/speech');
const client = require('./lib/client');
const cdp = require('./lib/cdp');

const PORT = Number(process.env.PORT || 5178);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function normMember(r) {
  const m = r.member || {};
  return {
    mid: Number(m.mid || r.mid || 0),
    uname: m.uname || m.name || '',
    face: bili.fixUrl(m.face || ''),
    level: m.level_info?.current_level ?? 0,
  };
}

// 评论区接口：携带 buvid Cookie 会被 B 站降级为仅返回 3 条，这里用匿名请求
const globalSpeechJobs = new Map();

async function plainJson(u) {
  const res = await fetch(u, {
    headers: {
      'User-Agent': session.UA,
      Referer: 'https://www.bilibili.com/',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* B站风控时可能返回 HTML 页面 */ }
  if (res.status === 412 || (j && (j.code === -412 || j.code === -352 || j.code === -799))) {
    throw Object.assign(new Error('B站暂时限制了请求（412 风控），请等 1–2 分钟后再试'), { status: 429 });
  }
  if (!j) throw Object.assign(new Error('B站接口返回异常（非 JSON），请稍后重试'), { status: 502 });
  return j;
}

function normReply(r) {
  const mem = normMember(r);
  const rootId = Number(r.root) ? r.root : (r.rpid_str || r.rpid);
  return {
    rpid: String(r.rpid_str || r.rpid),
    root: String(r.root_str && Number(r.root_str) ? r.root_str : rootId),
    mid: mem.mid, uname: mem.uname, face: mem.face, level: mem.level,
    content: r.content?.message || '',
    ctime: r.ctime || 0,
    like: r.like || 0,
    rcount: r.rcount || 0,
    replies: (r.replies || []).filter(Boolean).map(x => ({
      rpid: String(x.rpid_str || x.rpid || ''),
      mid: Number(x.mid || x.member?.mid || 0),
      uname: x.member?.uname || '',
      face: bili.fixUrl(x.member?.face || ''),
      content: x.content?.message || '',
      ctime: x.ctime || 0,
      like: x.like || 0,
    })),
  };
}

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === 'GET' && p === '/api/health') {
    const me = await session.getMe();
    return sendJson(res, 200, { ok: true, llm: llmConfig().enabled, login: me.isLogin });
  }

  // ---------- 登录态 ----------
  if (req.method === 'GET' && p === '/api/me') {
    return sendJson(res, 200, await session.getMe());
  }
  if (req.method === 'POST' && p === '/api/login/qr') {
    return sendJson(res, 200, await session.qrGenerate());
  }
  if (req.method === 'GET' && p === '/api/login/qr/poll') {
    const key = String(url.searchParams.get('key') || '');
    if (!key) return sendJson(res, 400, { error: '缺少二维码 key' });
    return sendJson(res, 200, await session.qrPoll(key));
  }
  if (req.method === 'POST' && p === '/api/logout') {
    return sendJson(res, 200, await session.logout());
  }
  // 桌面独立窗口模式：检测是否可通过 CDP 自动读取应用内官方登录页的登录态
  if (req.method === 'GET' && p === '/api/login/web/available') {
    return sendJson(res, 200, { available: await cdp.isAvailable() });
  }
  // 应用内官方登录页登录完成后，从浏览器 Profile 同步 Cookie 并校验登录态
  if (req.method === 'POST' && p === '/api/login/cookie-sync') {
    if (!(await cdp.isAvailable())) return sendJson(res, 200, { status: 'unavailable' });
    try {
      const cookies = await cdp.getBiliCookies();
      const n = session.importCookies(cookies || []);
      const me = await session.getMe();
      if (me.isLogin) {
        try { await cdp.closeLoginPages(); } catch { /* ignore */ }
        return sendJson(res, 200, { status: 'ok', me });
      }
      return sendJson(res, 200, { status: 'waiting', cookieCount: n });
    } catch (e) {
      return sendJson(res, 200, { status: 'waiting', error: e.message || '同步失败' });
    }
  }

  // ---------- 首页 / 搜索 ----------
  if (req.method === 'GET' && p === '/api/home') {
    const pn = Math.max(1, parseInt(url.searchParams.get('pn') || '1', 10) || 1);
    const j = await session.getJson(`https://api.bilibili.com/x/web-interface/popular?ps=24&pn=${pn}`);
    if (j.code !== 0) throw new Error(j.message || '获取推荐失败');
    const rawList = (j.data?.list || []).slice();
    if (url.searchParams.get('shuffle') === '1') {
      for (let i = rawList.length - 1; i > 0; i--) {
        const k = Math.floor(Math.random() * (i + 1));
        [rawList[i], rawList[k]] = [rawList[k], rawList[i]];
      }
    }
    const list = rawList.map(v => ({
      bvid: v.bvid,
      title: v.title,
      pic: bili.fixUrl(v.pic || ''),
      owner: { mid: v.owner?.mid || 0, name: v.owner?.name || '', face: bili.fixUrl(v.owner?.face || '') },
      duration: v.duration || 0,
      pubdate: v.pubdate || 0,
      tname: v.tname || '',
      stat: { view: v.stat?.view || 0, danmaku: v.stat?.danmaku || 0 },
    }));
    return sendJson(res, 200, { list, noMore: Boolean(j.data?.no_more) });
  }

  if (req.method === 'GET' && p === '/api/search') {
    const keyword = String(url.searchParams.get('keyword') || '').trim();
    if (!keyword) return sendJson(res, 400, { error: '请输入搜索关键词' });
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const j = await session.getJson(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(keyword)}&page=${page}`);
    if (j.code !== 0) throw new Error(j.message || '搜索失败');
    const list = (j.data?.result || []).map(it => ({
      bvid: it.bvid,
      title: stripHtml(it.title),
      pic: bili.fixUrl(it.pic || ''),
      author: it.author || '',
      mid: it.mid || 0,
      play: it.play || 0,
      danmaku: it.video_review || 0,
      duration: it.duration || '',
      pubdate: it.pubdate || 0,
      description: stripHtml(it.description || ''),
    }));
    return sendJson(res, 200, { list, numResults: j.data?.numResults || list.length, numPages: j.data?.numPages || 1, page });
  }

  // ---------- 视频详情 / 播放地址 / 弹幕 / 评论 ----------
  if (req.method === 'GET' && p === '/api/danmaku') {
    const bvid = bili.parseBvid(url.searchParams.get('bvid'));
    if (!bvid) return sendJson(res, 400, { error: '请输入正确的 B 站视频链接或 BV 号' });
    const video = await bili.getVideo(bvid);
    const cid = Number(url.searchParams.get('cid') || 0) || video.cid;
    let duration = video.duration;
    const page = (video.pages || []).find(x => x.cid === cid);
    if (page && page.duration) duration = page.duration;
    const { list, source } = await bili.getDanmaku(cid, duration);
    return sendJson(res, 200, { video, cid, danmaku: list, source });
  }

  if (req.method === 'GET' && p === '/api/playurl') {
    const bvid = bili.parseBvid(url.searchParams.get('bvid'));
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    const video = await bili.getVideo(bvid);
    const cid = Number(url.searchParams.get('cid') || 0) || video.cid;
    const qn = String(url.searchParams.get('qn') || '64');
    const j = await session.getJson(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=${qn}&fnval=1&platform=html5&high_quality=1`);
    if (j.code !== 0) throw new Error('获取播放地址失败：' + (j.message || j.code));
    const durl = j.data?.durl || [];
    const segments = durl.map(d => {
      const urls = [d.url, ...(d.backup_url || [])].filter(Boolean);
      return { length: d.length, size: d.size, src: '/api/stream?' + urls.map(u => 'u=' + encodeURIComponent(u)).join('&') };
    });
    return sendJson(res, 200, { quality: j.data?.quality || 0, format: j.data?.format || '', segments });
  }

  if (req.method === 'GET' && p === '/api/stream') {
    const urls = url.searchParams.getAll('u');
    if (!urls.length) return sendJson(res, 400, { error: '缺少视频地址' });
    let lastErr = null;
    for (const raw of urls) {
      let target;
      try { target = new URL(raw); } catch { continue; }
      if (!/^https?:$/.test(target.protocol)) continue;
      if (!/(^|\.)(bilivideo\.com|bilivideo\.cn|akamaized\.net|bilibili\.com)$/i.test(target.hostname)) continue;
      const controller = new AbortController();
      const connectTimer = setTimeout(() => controller.abort(), 12000);
      let upstream;
      try {
        upstream = await fetch(target, {
          headers: {
            'User-Agent': session.UA,
            Referer: 'https://www.bilibili.com/',
            Origin: 'https://www.bilibili.com',
            Range: req.headers.range || 'bytes=0-',
          },
          signal: controller.signal,
        });
      } catch (e) {
        clearTimeout(connectTimer);
        lastErr = e;
        continue;
      }
      clearTimeout(connectTimer);
      if (!upstream.ok && upstream.status !== 206) {
        controller.abort();
        lastErr = new Error('HTTP ' + upstream.status);
        continue;
      }
      const h = {
        'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      for (const k of ['content-length', 'content-range']) {
        const v = upstream.headers.get(k);
        if (v) h[k] = v;
      }
      res.writeHead(upstream.status, h);
      const stream = Readable.fromWeb(upstream.body);
      // 客户端拖动/关闭页面时中断上游，避免继续下载；任何流错误只结束当前响应，绝不影响服务
      res.on('close', () => { try { controller.abort(); } catch { /* ignore */ } });
      stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
      return;
    }
    return sendJson(res, 502, { error: '视频流获取失败：' + (lastErr?.message || '地址不可用') });
  }

  if (req.method === 'GET' && p === '/api/comments') {
    const bvid = bili.parseBvid(url.searchParams.get('bvid'));
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    const video = await bili.getVideo(bvid);
    const next = String(url.searchParams.get('next') || '0');
    const mode = String(url.searchParams.get('mode') || '3');
    const j = await plainJson(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${video.aid}&mode=${mode}&next=${encodeURIComponent(next)}&ps=20`);
    if (j.code !== 0) {
      return sendJson(res, 200, {
        cursor: { next: 0, isEnd: true, allCount: 0 }, replies: [], closed: true,
        message: j.message || '',
      });
    }
    const c = j.data?.cursor || {};
    const replies = (j.data?.replies || []).filter(Boolean).map(normReply);
    return sendJson(res, 200, {
      cursor: { next: c.next ?? 0, isEnd: Boolean(c.is_end), allCount: c.all_count || 0 },
      replies,
    });
  }

  if (req.method === 'GET' && p === '/api/replies') {
    const bvid = bili.parseBvid(url.searchParams.get('bvid'));
    const root = String(url.searchParams.get('root') || '');
    if (!bvid || !root) return sendJson(res, 400, { error: '参数不正确' });
    const video = await bili.getVideo(bvid);
    const pn = Math.max(1, parseInt(url.searchParams.get('pn') || '1', 10) || 1);
    const j = await plainJson(`https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${video.aid}&root=${encodeURIComponent(root)}&ps=20&pn=${pn}`);
    const list = (j.code === 0 ? j.data?.replies || [] : []).filter(Boolean).map(normReply);
    const count = j.code === 0 ? (j.data?.page?.count || 0) : 0;
    return sendJson(res, 200, { replies: list, count, page: pn, isEnd: pn * 20 >= count });
  }

  // ---------- 客户端扩展：推荐 / 排行 / 用户 / 空间 / 动态 / 我的 ----------
  if (req.method === 'GET' && p === '/api/related') {
    const bvid = bili.parseBvid(url.searchParams.get('bvid'));
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    return sendJson(res, 200, { list: await client.related(bvid) });
  }
  if (req.method === 'GET' && p === '/api/ranking') {
    return sendJson(res, 200, { list: await client.ranking(url.searchParams.get('rid')) });
  }
  if (req.method === 'GET' && p === '/api/search/user') {
    const keyword = String(url.searchParams.get('keyword') || '').trim();
    if (!keyword) return sendJson(res, 400, { error: '请输入搜索关键词' });
    return sendJson(res, 200, await client.searchUser(keyword, url.searchParams.get('page')));
  }
  if (req.method === 'GET' && p === '/api/space') {
    const mid = String(url.searchParams.get('mid') || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: 'UID 格式不正确' });
    return sendJson(res, 200, { space: await client.space(mid) });
  }
  if (req.method === 'GET' && p === '/api/video/state') {
    const bvid = bili.parseBvid(url.searchParams.get('bvid'));
    const mid = String(url.searchParams.get('mid') || '');
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    return sendJson(res, 200, { state: await client.videoState(bvid, /^\d{1,17}$/.test(mid) ? mid : '') });
  }
  if (req.method === 'GET' && p === '/api/relation') {
    const mid = String(url.searchParams.get('mid') || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: 'UID 格式不正确' });
    if (!session.isLoggedIn()) return sendJson(res, 200, { state: { followed: false, follower: 0, isLogin: false } });
    return sendJson(res, 200, { state: Object.assign({ isLogin: true }, await client.followState(mid)) });
  }
  if (req.method === 'GET' && p === '/api/fav/folders') {
    return sendJson(res, 200, await client.favFolders());
  }
  if (req.method === 'GET' && p === '/api/fav/content') {
    const mediaId = String(url.searchParams.get('mediaId') || '');
    if (!/^\d+$/.test(mediaId)) return sendJson(res, 400, { error: '收藏夹 ID 不正确' });
    return sendJson(res, 200, await client.favContent(mediaId, url.searchParams.get('pn')));
  }
  if (req.method === 'GET' && p === '/api/history') {
    return sendJson(res, 200, await client.history(
      url.searchParams.get('max'), url.searchParams.get('viewAt'), url.searchParams.get('business')
    ));
  }
  if (req.method === 'GET' && p === '/api/toview') {
    return sendJson(res, 200, await client.toview());
  }
  if (req.method === 'GET' && p === '/api/followings') {
    return sendJson(res, 200, await client.followings(url.searchParams.get('pn')));
  }
  if (req.method === 'GET' && p === '/api/dynamic') {
    return sendJson(res, 200, await client.dynamicFeed(url.searchParams.get('offset') || ''));
  }
  if (req.method === 'POST' && p === '/api/like') {
    const body = await readBody(req);
    const bvid = bili.parseBvid(body.bvid);
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    return sendJson(res, 200, await client.like(bvid, Boolean(body.on)));
  }
  if (req.method === 'POST' && p === '/api/coin') {
    const body = await readBody(req);
    const bvid = bili.parseBvid(body.bvid);
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    return sendJson(res, 200, await client.coin(bvid, body.multiply));
  }
  if (req.method === 'POST' && p === '/api/fav') {
    const body = await readBody(req);
    const bvid = bili.parseBvid(body.bvid);
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    const video = await bili.getVideo(bvid);
    if (body.del) {
      return sendJson(res, 200, await client.favDel(video.aid, body.mediaIds));
    }
    return sendJson(res, 200, await client.favAdd(video.aid, body.mediaIds));
  }
  if (req.method === 'POST' && p === '/api/follow') {
    const body = await readBody(req);
    const mid = String(body.mid || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: 'UID 格式不正确' });
    return sendJson(res, 200, await client.follow(mid, Boolean(body.on)));
  }
  if (req.method === 'POST' && p === '/api/comment') {
    const body = await readBody(req);
    const bvid = bili.parseBvid(body.bvid);
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    return sendJson(res, 200, await client.addComment(bvid, body.message, body.root, body.parent));
  }
  if (req.method === 'POST' && p === '/api/danmaku/send') {
    const body = await readBody(req);
    const bvid = bili.parseBvid(body.bvid);
    if (!bvid) return sendJson(res, 400, { error: 'BV 号不正确' });
    return sendJson(res, 200, await client.sendDanmaku(bvid, Number(body.cid) || 0, body.msg, body.progress, body.color));
  }

  // ---------- 弹幕溯源 / 成分 / 发言汇总 ----------
  if (req.method === 'POST' && p === '/api/resolve') {
    const body = await readBody(req);
    const hash = String(body.hash || '').toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(hash)) return sendJson(res, 400, { error: '弹幕 midHash 格式不正确' });
    const result = await resolveHash(hash);
    return sendJson(res, 200, { result });
  }

  if (req.method === 'GET' && p === '/api/profile') {
    const mid = String(url.searchParams.get('mid') || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: 'UID 格式不正确' });
    const profile = await buildProfile(mid);
    return sendJson(res, 200, { profile });
  }

  if (req.method === 'POST' && p === '/api/summary') {
    const body = await readBody(req);
    const mid = String(body.mid || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: 'UID 格式不正确' });
    const result = await aiSummarize(mid);
    return sendJson(res, 200, result);
  }

  // 全站大搜索：后台任务 + 进度轮询
  if (req.method === 'POST' && p === '/api/speech/global') {
    const body = await readBody(req);
    const mid = String(body.mid || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: '目标账号 UID 格式不正确' });
    const keyword = String(body.keyword || '').trim().slice(0, 40);
    const limit = Math.min(20, Math.max(1, parseInt(body.limit, 10) || 10));
    // 清理 30 分钟前的旧任务
    const nowTs = Date.now();
    for (const [k, j] of globalSpeechJobs) {
      if (j.state !== 'running' && nowTs - (j.finishedAt || j.createdAt) > 30 * 60 * 1000) globalSpeechJobs.delete(k);
    }
    const job = {
      id: 'g' + nowTs.toString(36) + Math.random().toString(36).slice(2, 7),
      state: 'running',
      createdAt: nowTs,
      finishedAt: 0,
      cancelRequested: false,
      progress: { stage: 'collect', message: '正在收集候选视频…', done: 0, total: 0, current: null, perVideo: [] },
      result: null,
      error: '',
    };
    globalSpeechJobs.set(job.id, job);
    scanGlobal(mid, { keyword, limit, shouldStop: () => job.cancelRequested }, (prog) => {
      job.progress = prog;
    }).then((result) => {
      job.result = result;
      job.state = 'done';
    }).catch((e) => {
      job.error = e.message || '全站大搜索失败';
      job.state = 'error';
    }).finally(() => {
      job.finishedAt = Date.now();
    });
    return sendJson(res, 200, { id: job.id });
  }
  if (req.method === 'GET' && p === '/api/speech/global/status') {
    const id = String(url.searchParams.get('id') || '');
    const job = globalSpeechJobs.get(id);
    if (!job) return sendJson(res, 404, { error: '搜索任务不存在或已过期' });
    return sendJson(res, 200, {
      id: job.id,
      state: job.state,
      progress: job.progress,
      result: job.result,
      error: job.error,
      elapsedMs: Date.now() - job.createdAt,
    });
  }
  if (req.method === 'POST' && p === '/api/speech/global/cancel') {
    const body = await readBody(req);
    const job = globalSpeechJobs.get(String(body.id || ''));
    if (job && job.state === 'running') job.cancelRequested = true;
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && p === '/api/speech') {
    const mid = String(url.searchParams.get('mid') || '');
    if (!/^\d{1,17}$/.test(mid)) return sendJson(res, 400, { error: '目标账号 UID 格式不正确' });
    const bvidRaw = url.searchParams.get('bvid');
    const upRaw = url.searchParams.get('upMid');
    const limit = Math.min(10, Math.max(1, parseInt(url.searchParams.get('limit') || '5', 10) || 5));
    let result;
    if (bvidRaw) {
      const bvid = bili.parseBvid(bvidRaw);
      if (!bvid) return sendJson(res, 400, { error: '视频 BV 号或链接不正确' });
      result = await scanSpeech(mid, { bvid });
    } else if (upRaw) {
      const upMid = String(upRaw).replace(/[^\d]/g, '');
      if (!upMid) return sendJson(res, 400, { error: 'UP 主 UID 不正确' });
      result = await scanSpeech(mid, { upMid, limit });
    } else {
      return sendJson(res, 400, { error: '请指定视频 BV 号或 UP 主' });
    }
    return sendJson(res, 200, { result });
  }

  return sendJson(res, 404, { error: '接口不存在' });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET') {
      serveStatic(req, res, url);
    } else {
      res.writeHead(405);
      res.end('Method Not Allowed');
    }
  } catch (e) {
    const status = e.status || 502;
    const msg = e.name === 'TimeoutError' ? '请求 B 站接口超时，请检查网络后重试' : (e.message || '服务异常');
    if (!res.headersSent) sendJson(res, status, { error: msg });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`查成分工具（B站版）已启动： http://${HOST}:${PORT}`);
  console.log(llmConfig().enabled ? 'AI 解读：已配置大模型' : 'AI 解读：未配置（设置 LLM_API_KEY / OPENAI_API_KEY 后可启用）');
  session.getMe().then(me => {
    console.log(me.isLogin ? `B站登录态：已登录（${me.uname}）` : 'B站登录态：未登录（可在应用内扫码登录）');
  }).catch(() => {});
});
