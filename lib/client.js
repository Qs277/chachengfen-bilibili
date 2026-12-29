'use strict';

// B 站客户端功能层：相关推荐、排行榜、用户搜索、UP 空间、动态、历史、收藏、关注、
// 稍后再看，以及登录后的互动操作（点赞、投币、收藏、关注、发评论、发弹幕）

const crypto = require('node:crypto');
const bili = require('./bili');
const session = require('./session');

const WBI_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 20, 44, 17, 39, 30, 40,
  5, 42, 22, 12, 11, 19, 6, 38, 14, 28, 7, 29, 25, 13, 24, 41, 26, 1, 9, 21, 16, 33, 37, 34,
  36, 4, 48, 49, 51, 52, 54, 55, 56, 57, 59, 60, 61, 62, 63,
];

let wbiCache = null;

async function getWbiKey() {
  if (wbiCache && Date.now() - wbiCache.ts < 3600e3) return wbiCache.key;
  const j = await session.getJson('https://api.bilibili.com/x/web-interface/nav');
  const img = j.data && j.data.wbi_img;
  if (!img) throw new Error('无法获取 WBI 签名密钥');
  const a = String(img.img_url).split('/').pop().split('.')[0];
  const b = String(img.sub_url).split('/').pop().split('.')[0];
  const raw = a + b;
  const key = WBI_TAB.map((n) => raw[n % raw.length]).join('').slice(0, 32);
  wbiCache = { key, ts: Date.now() };
  return key;
}

function signQuery(params, key) {
  const o = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const query = Object.keys(o)
    .filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== '')
    .sort()
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(o[k]).replace(/[!'()*]/g, '')))
    .join('&');
  const w = crypto.createHash('md5').update(query + key).digest('hex');
  return query + '&w_rid=' + w;
}

async function wbiGet(path, params) {
  const key = await getWbiKey();
  return session.getJson('https://api.bilibili.com' + path + '?' + signQuery(params || {}, key));
}

function needLogin() {
  if (!session.isLoggedIn()) throw Object.assign(new Error('请先登录 B 站账号'), { status: 401 });
}

async function formPost(path, params) {
  needLogin();
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') body.set(k, String(v));
  }
  body.set('csrf', session.getCookie('bili_jct'));
  const res = await session.biliFetch('https://api.bilibili.com' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://www.bilibili.com',
      Accept: 'application/json, text/plain, */*',
    },
    body: body.toString(),
  });
  let j;
  try { j = await res.json(); } catch { throw new Error('B 站接口返回异常'); }
  if (j.code !== 0) throw Object.assign(new Error(j.message || `操作失败（${j.code}）`), { status: 400 });
  return j.data || {};
}

function mapArchive(v) {
  const stat = v.stat || {};
  return {
    bvid: v.bvid,
    title: v.title || '',
    pic: bili.fixUrl(v.pic || v.cover || ''),
    duration: typeof v.duration === 'number' ? v.duration : 0,
    pubdate: v.pubdate || v.pubtime || 0,
    owner: {
      mid: v.owner?.mid || v.upper?.mid || v.mid || 0,
      name: v.owner?.name || v.upper?.name || v.author || '',
      face: bili.fixUrl(v.owner?.face || v.upper?.face || ''),
    },
    stat: {
      view: stat.view ?? v.play ?? v.cnt_info?.play ?? 0,
      danmaku: stat.danmaku ?? v.video_review ?? v.cnt_info?.danmaku ?? 0,
    },
  };
}

// ---------- 公开内容 ----------
async function related(bvid) {
  const j = await session.getJson('https://api.bilibili.com/x/web-interface/archive/related?bvid=' + encodeURIComponent(bvid));
  if (j.code !== 0) throw new Error(j.message || '获取相关推荐失败');
  return (j.data || []).filter((v) => v.bvid && String(v.bvid).startsWith('BV')).slice(0, 24).map((v) => mapArchive(v));
}

async function ranking(rid) {
  const r = Number(rid) || 0;
  const j = await session.getJson(`https://api.bilibili.com/x/web-interface/ranking/v2?rid=${r}&type=all`);
  if (j.code !== 0) throw new Error(j.message || '获取排行榜失败');
  return (j.data?.list || []).map((v) => mapArchive(v));
}

async function searchUser(keyword, page) {
  const p = Math.max(1, Number(page) || 1);
  const j = await session.getJson(`https://api.bilibili.com/x/web-interface/search/type?search_type=bili_user&keyword=${encodeURIComponent(keyword)}&page=${p}`);
  if (j.code !== 0) throw new Error(j.message || '搜索用户失败');
  const list = (j.data?.result || []).map((u) => ({
    mid: u.mid,
    uname: u.uname,
    face: bili.fixUrl(u.upic || u.pic || ''),
    fans: u.fans || 0,
    videos: u.videos || 0,
    level: u.level || 0,
    sign: u.usign || '',
    verified: u.official_verify?.desc || '',
    archiveCount: u.archives || 0,
  }));
  return { list, numResults: j.data?.numResults || list.length, numPages: j.data?.numPages || 1, page: p };
}

async function space(mid) {
  const user = await bili.getUserCard(mid, { throttleMs: 0 });
  if (!user) throw Object.assign(new Error('该账号不存在或已注销'), { status: 404 });
  let videos = await bili.getUserVideos(mid, 30);
  if (!videos.length) {
    // 老接口失败时退回短列表
    const fallback = await bili.getUserVideos(mid, 6);
    if (fallback.length) videos = fallback;
  }
  let followed = false;
  let isLogin = false;
  if (session.isLoggedIn()) {
    isLogin = true;
    try { followed = await isFollowing(mid); } catch { /* ignore */ }
  }
  return {
    user,
    videos: videos.map((v) => ({
      bvid: v.bvid, title: v.title, pic: v.pic, duration: v.duration, pubdate: v.pubdate,
      owner: { mid: user.mid, name: user.name, face: user.face },
      stat: { view: v.view, danmaku: 0 },
    })),
    followed,
    isLogin,
    homeUrl: `https://space.bilibili.com/${user.mid}`,
    uidType: Number(mid) >= 1e15 ? 'uid16' : 'short',
  };
}

// ---------- 登录态内容 ----------
async function relationRaw(fid) {
  const j = await session.getJson(`https://api.bilibili.com/x/relation?fid=${encodeURIComponent(fid)}`);
  if (j.code !== 0) throw new Error(j.message || '获取关注关系失败');
  return j.data || {};
}

async function isFollowing(fid) {
  const d = await relationRaw(fid);
  const attr = Number(d.attribute) || 0;
  return attr === 2 || attr === 6;
}

async function followState(fid) {
  const d = await relationRaw(fid);
  const attr = Number(d.attribute) || 0;
  return { followed: attr === 2 || attr === 6, follower: d.follower || 0 };
}

async function videoState(bvid, mid) {
  if (!session.isLoggedIn()) return { isLogin: false, liked: false, coined: 0, followed: false };
  const out = { isLogin: true, liked: false, coined: 0, followed: false };
  await Promise.all([
    session.getJson('https://api.bilibili.com/x/web-interface/archive/has/like?bvid=' + encodeURIComponent(bvid))
      .then((j) => { if (j.code === 0) out.liked = Number(j.data) === 1; }).catch(() => {}),
    session.getJson('https://api.bilibili.com/x/web-interface/archive/coins?bvid=' + encodeURIComponent(bvid))
      .then((j) => { if (j.code === 0) out.coined = Number(j.data?.multiply) || 0; }).catch(() => {}),
    mid ? isFollowing(mid).then((v) => { out.followed = v; }).catch(() => {}) : Promise.resolve(),
  ]);
  return out;
}

async function favFolders() {
  needLogin();
  const me = await session.getMe();
  if (!me.isLogin) throw Object.assign(new Error('登录状态已失效，请重新登录'), { status: 401 });
  const j = await session.getJson(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${me.mid}`);
  if (j.code !== 0) throw new Error(j.message || '获取收藏夹失败');
  return {
    list: (j.data?.list || []).map((f) => ({ id: f.id, title: f.title, mediaCount: f.media_count || 0, attr: f.attr || 0 })),
  };
}

async function favContent(mediaId, pn) {
  const p = Math.max(1, Number(pn) || 1);
  const j = await session.getJson(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(mediaId)}&pn=${p}&ps=20&platform=web`);
  if (j.code !== 0) throw new Error(j.message || '获取收藏夹内容失败');
  const medias = (j.data?.medias || []).filter((m) => m && m.bvid && (m.type === 2 || !m.type)).map((m) => mapArchive(m));
  return {
    info: { title: j.data?.info?.title || '', mediaCount: j.data?.info?.media_count || 0 },
    medias,
    page: p,
    hasMore: Boolean(j.data?.has_more),
  };
}

async function history(max, viewAt, business) {
  needLogin();
  const j = await session.getJson(`https://api.bilibili.com/x/web-interface/history/cursor?max=${encodeURIComponent(max || 0)}&view_at=${encodeURIComponent(viewAt || 0)}&business=${encodeURIComponent(business || 'archive')}&ps=24`);
  if (j.code !== 0) throw new Error(j.message || '获取历史记录失败');
  const list = (j.data?.list || [])
    .filter((it) => it && it.history && it.history.bvid && (!it.history.business || it.history.business === 'archive'))
    .map((it) => ({
      bvid: it.history.bvid,
      title: it.title || '',
      pic: bili.fixUrl(it.cover || it.covers?.[0] || ''),
      duration: it.duration || 0,
      progress: it.progress || 0,
      viewAt: it.view_at || 0,
      author: it.author_name || '',
      device: it.device_name || '',
    }));
  const c = j.data?.cursor || {};
  return { list, cursor: { max: c.max || 0, viewAt: c.view_at || 0, business: c.business || 'archive' } };
}

async function toview() {
  needLogin();
  let j;
  try {
    j = await wbiGet('/x/v2/history/toview/web', {});
    if (j.code !== 0) j = await session.getJson('https://api.bilibili.com/x/v2/history/toview/web');
  } catch {
    j = await session.getJson('https://api.bilibili.com/x/v2/history/toview/web');
  }
  if (j.code !== 0) throw new Error(j.message || '获取稍后再看失败');
  const list = (j.data?.list || []).filter((it) => it && it.bvid && String(it.bvid).startsWith('BV')).map((it) => ({
    bvid: it.bvid,
    title: it.title || '',
    pic: bili.fixUrl(it.cover || it.pic || ''),
    duration: it.duration || 0,
    progress: it.progress || 0,
    author: it.owner?.name || it.author || '',
    viewAt: it.add_at || 0,
  }));
  return { list, count: j.data?.count || list.length };
}

async function followings(pn) {
  needLogin();
  const me = await session.getMe();
  if (!me.isLogin) throw Object.assign(new Error('登录状态已失效，请重新登录'), { status: 401 });
  const p = Math.max(1, Number(pn) || 1);
  const j = await session.getJson(`https://api.bilibili.com/x/relation/followings?vmid=${me.mid}&pn=${p}&ps=24&order=desc&order_type=attention`);
  if (j.code !== 0) throw new Error(j.message || '获取关注列表失败');
  return {
    list: (j.data?.list || []).map((u) => ({ mid: u.mid, uname: u.uname || '', face: bili.fixUrl(u.face || ''), sign: u.sign || '' })),
    total: j.data?.total || 0,
    page: p,
  };
}

async function dynamicFeed(offset) {
  needLogin();
  const j = await wbiGet('/x/polymer/web-dynamic/v1/feed/all', { offset: offset || '', type: 'all', platform: 'web' });
  if (j.code !== 0) throw new Error(j.message || '获取关注动态失败');
  const items = (j.data?.items || [])
    .filter((it) => it && it.type && it.type !== 'DYNAMIC_TYPE_LIVE_RCMD')
    .map((it) => {
      const mod = it.modules || {};
      const a = mod.module_author || {};
      const dyn = mod.module_dynamic || {};
      const major = dyn.major || {};
      const arch = major.archive || null;
      let text = (dyn.desc && dyn.desc.text) || '';
      if (!text && dyn.title) text = dyn.title;
      const pics = ((major.draw && major.draw.items) || []).map((p) => bili.fixUrl(p.src || '')).filter(Boolean).slice(0, 6);
      const archive = arch && arch.bvid ? {
        bvid: arch.bvid,
        title: arch.title || '',
        pic: bili.fixUrl(arch.cover || ''),
        desc: arch.desc || '',
        durationText: arch.duration_text || '',
        play: arch.stat?.play || '',
      } : null;
      const st = mod.module_stat || {};
      return {
        id: it.id_str || String(it.id || ''),
        type: it.type || '',
        author: { mid: a.mid || 0, name: a.name || '', face: bili.fixUrl(a.face || '') },
        pubTs: a.pub_ts || 0,
        pubText: a.pub_time || '',
        text,
        archive,
        pics,
        stat: { like: st.like?.count || 0, comment: st.comment?.count || 0, forward: st.forward?.count || 0 },
      };
    });
  return { items, offset: j.data?.offset || '', hasMore: Boolean(j.data?.has_more) };
}

// ---------- 互动操作（写） ----------
async function like(bvid, on) {
  await formPost('/x/web-interface/archive/like', { bvid, like: on ? 1 : 2 });
  return { ok: true, liked: Boolean(on) };
}

async function coin(bvid, multiply) {
  const n = Math.min(2, Math.max(1, Number(multiply) || 1));
  await formPost('/x/web-interface/coin/add', { bvid, multiply: n, select_like: 0 });
  return { ok: true, multiply: n };
}

async function favAdd(aid, mediaIds) {
  const ids = Array.isArray(mediaIds) ? mediaIds.join(',') : String(mediaIds || '');
  if (!ids) throw Object.assign(new Error('请选择收藏夹'), { status: 400 });
  await formPost('/x/v3/fav/resource/deal', { rid: aid, type: 2, add_media_ids: ids });
  return { ok: true };
}

async function favDel(aid, mediaIds) {
  const ids = Array.isArray(mediaIds) ? mediaIds.join(',') : String(mediaIds || '');
  await formPost('/x/v3/fav/resource/deal', { rid: aid, type: 2, del_media_ids: ids });
  return { ok: true };
}

async function follow(fid, on) {
  await formPost('/x/relation/modify', { fid, act: on ? 1 : 2, re_src: 11 });
  return { ok: true, followed: Boolean(on) };
}

async function addComment(bvid, message, root, parent) {
  const msg = String(message || '').trim();
  if (!msg) throw Object.assign(new Error('评论内容不能为空'), { status: 400 });
  const video = await bili.getVideo(bvid);
  const params = { type: 1, oid: video.aid, message: msg, plat: 1 };
  if (root) { params.root = root; params.parent = parent || root; }
  await formPost('/x/v2/reply/add', params);
  return { ok: true };
}

async function sendDanmaku(bvid, cid, msg, progressMs, color) {
  const text = String(msg || '').trim();
  if (!text) throw Object.assign(new Error('弹幕内容不能为空'), { status: 400 });
  if (text.length > 100) throw Object.assign(new Error('弹幕太长了（最多 100 字）'), { status: 400 });
  const video = await bili.getVideo(bvid);
  await formPost('/x/v2/dm/post', {
    type: 1,
    oid: cid || video.cid,
    msg: text,
    progress: Math.max(0, Math.round(Number(progressMs) || 0)),
    color: Number(color) || 16777215,
    fontsize: 25,
    mode: 1,
    bvid: video.bvid,
    plat: 1,
  });
  return { ok: true };
}

module.exports = {
  related, ranking, searchUser, space,
  videoState, favFolders, favContent, history, toview, followings, dynamicFeed, followState,
  like, coin, favAdd, favDel, follow, addComment, sendDanmaku,
};
