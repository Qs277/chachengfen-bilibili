'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  me: null,
  llm: false,
  home: { list: [], pn: 0, noMore: false, loaded: false, loading: false, mode: 'popular', rid: 0 },
  search: { kw: '', page: 0, numPages: 1, list: [], loaded: false, loading: false, type: 'video' },
  watch: {
    seq: 0, bvid: '', cid: 0, video: null, danmaku: [], dmList: [],
    dmOn: true, viewActive: false, tab: 'comments', qn: 64,
    actions: { isLogin: false, liked: false, coined: 0, followed: false, faved: false },
    comments: { next: 0, isEnd: false, allCount: 0, loaded: false, loading: false, replies: [] },
  },
  dynamic: { items: [], offset: '', hasMore: true, loaded: false, loading: false },
  my: {
    tab: 'history', reload: true,
    history: { list: [], cursor: null },
    fav: { folders: null, current: null, currentTitle: '', content: [], pn: 1, hasMore: false },
    followings: { list: [], page: 0, total: 0 },
    toview: { list: [] },
  },
  space: { mid: '', data: null },
  fav: { bvid: '', busy: false },
  speechScope: 'video',
  speechJob: { id: null, timer: null },
  pendingSpeech: null,
  float: { open: false, seq: 0, mid: 0 },
  view: 'home',
};

// ---------- 工具 ----------
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtNum(n) {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function fmtDate(tsSec) {
  if (!tsSec) return '';
  const d = new Date(tsSec * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fmtAgo(tsSec) {
  if (!tsSec) return '';
  const diff = Date.now() / 1000 - tsSec;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return fmtDate(tsSec);
}
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}
async function api(url, options) {
  const res = await fetch(url, options || {});
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`服务返回异常（HTTP ${res.status}）`); }
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

// ---------- 视图切换与路由 ----------
function showView(name) {
  state.view = name;
  state.watch.viewActive = name === 'watch';
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${name}`));
  const navKey = name === 'search' ? 'search' : name;
  $$('.side-item').forEach((b) => b.classList.toggle('active', b.dataset.view === navKey));
  if (name !== 'watch') {
    const v = $('#videoEl');
    if (v && !v.paused) v.pause();
  }
}
function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}
function route() {
  const h = location.hash || '#/home';
  let m;
  if ((m = h.match(/^#\/watch\/(BV[0-9A-Za-z]{10})/i))) {
    showView('watch');
    goWatch(m[1]);
  } else if ((m = h.match(/^#\/space\/(\d{1,17})/))) {
    showView('space');
    loadSpace(m[1]);
  } else if ((m = h.match(/^#\/search\/(.+)$/))) {
    showView('search');
    let kw = m[1];
    try { kw = decodeURIComponent(kw); } catch { /* keep */ }
    if (!state.search.loaded || state.search.kw !== kw) doSearch(kw);
  } else if (h.startsWith('#/dynamic')) {
    showView('dynamic');
    loadDynamic(state.dynamic.loaded ? false : true);
  } else if (h.startsWith('#/my')) {
    showView('my');
    enterMy();
  } else if (h.startsWith('#/speech')) {
    showView('speech');
    enterSpeech();
  } else {
    showView('home');
    ensureHome();
  }
}

// ---------- 登录态 ----------
function renderUserArea() {
  const me = state.me;
  const el = $('#topUser');
  if (me && me.isLogin) {
    el.innerHTML = `
      <img class="user-ava" src="${esc(me.face)}" referrerpolicy="no-referrer" alt="" title="进入个人中心" style="cursor:pointer" />
      <span class="user-name" title="${esc(me.uname)}" style="cursor:pointer">${esc(me.uname)}</span>
      <button class="btn-ghost" id="logoutBtn">退出</button>`;
  } else {
    el.innerHTML = `<button class="btn-login" id="loginBtn">登录 B 站</button>`;
  }
}
function afterLogin() {
  refreshMe();
  renderCommentHint();
  if (state.view === 'watch') refreshWatchActions();
  else if (state.view === 'space') loadSpace(state.space.mid);
  else if (state.view === 'my') { state.my.reload = true; enterMy(); }
  else if (state.view === 'dynamic') loadDynamic(true);
}
async function refreshMe() {
  try {
    state.me = await api('/api/me');
  } catch {
    state.me = { isLogin: false };
  }
  renderUserArea();
}

let loginPollTimer = null;
let loginKey = '';
let loginPolling = false;
let webPollTimer = null;
let webPolling = false;
let webLoginAvailable = false;

function clearLoginPoll() {
  if (loginPollTimer) { clearInterval(loginPollTimer); loginPollTimer = null; }
  loginPolling = false;
}
function clearWebPoll() {
  if (webPollTimer) { clearInterval(webPollTimer); webPollTimer = null; }
  webPolling = false;
}
function finishLogin(me, tip) {
  clearLoginPoll();
  clearWebPoll();
  if (!me || !me.isLogin) {
    const st = $('#qrStatus');
    st.className = 'qr-status err';
    st.textContent = '登录态写入失败，请刷新二维码或重试';
    $('#qrRefresh').classList.remove('hidden');
    return;
  }
  state.me = me;
  const st = $('#qrStatus');
  st.className = 'qr-status ok';
  st.textContent = tip || `登录成功，欢迎 ${me.uname || ''}！`;
  $('#qrBox').classList.add('dim');
  toast('已登录 B 站：' + (me.uname || ''));
  setTimeout(closeLogin, 900);
  afterLogin();
}
async function openLogin() {
  $('#loginModal').classList.remove('hidden');
  $('#qrRefresh').classList.add('hidden');
  const webArea = $('#webLoginArea');
  const divider = $('#loginDivider');
  const webBtn = $('#webLoginBtn');
  const ws = $('#webLoginStatus');
  webArea.classList.remove('hidden');
  divider.classList.remove('hidden');
  webLoginAvailable = false;
  try {
    const av = await api('/api/login/web/available');
    webLoginAvailable = Boolean(av.available);
  } catch { webLoginAvailable = false; }
  if (webLoginAvailable) {
    webBtn.disabled = false;
    webBtn.textContent = '打开 B 站官方登录页（推荐）';
    ws.className = 'qr-status';
    ws.textContent = '支持扫码 / 密码 / 短信登录，登录完成后会自动识别';
  } else {
    webBtn.disabled = true;
    webBtn.textContent = '官方登录页自动识别（未启用）';
    ws.className = 'qr-status err';
    ws.textContent = '需要先完全关闭旧的应用窗口，再用桌面「一键启动.bat」重新打开；也可以先用下方二维码登录';
  }
  await newLoginQr();
}
function closeLogin() {
  clearLoginPoll();
  clearWebPoll();
  $('#loginModal').classList.add('hidden');
  loginKey = '';
}
async function pollWebLogin() {
  if ($('#loginModal').classList.contains('hidden')) { clearWebPoll(); return; }
  if (webPolling) return;
  webPolling = true;
  try {
    const j = await api('/api/login/cookie-sync', { method: 'POST' });
    const ws = $('#webLoginStatus');
    if (j.status === 'ok') {
      finishLogin(j.me, `登录成功，欢迎 ${j.me.uname || ''}！`);
    } else if (j.status === 'unavailable') {
      clearWebPoll();
      ws.className = 'qr-status err';
      ws.textContent = '自动识别不可用，请直接用下方二维码登录，或重启桌面「一键启动.bat」';
    } else if (ws && !/登录成功/.test(ws.textContent)) {
      ws.className = 'qr-status scanned';
      ws.textContent = '等待登录完成…（在已打开的 B 站页面里完成登录即可，会自动识别）';
    }
  } catch { /* 下一轮重试 */ } finally {
    webPolling = false;
  }
}
function startWebLogin() {
  if (!webLoginAvailable) return;
  const ws = $('#webLoginStatus');
  const w = window.open('https://passport.bilibili.com/login', 'ccf_bili_login', 'width=520,height=720,left=220,top=60');
  if (!w) {
    ws.className = 'qr-status err';
    ws.textContent = '弹出窗口被拦截，请允许弹窗后重试，或使用下方二维码登录';
    return;
  }
  ws.className = 'qr-status scanned';
  ws.textContent = '已打开 B 站官方登录窗口，请在新窗口里完成登录（扫码 / 密码 / 短信均可），完成后会自动识别…';
  clearWebPoll();
  webPollTimer = setInterval(pollWebLogin, 1500);
}
async function newLoginQr() {
  clearLoginPoll();
  loginKey = '';
  const box = $('#qrBox'), st = $('#qrStatus');
  box.classList.remove('dim');
  box.innerHTML = '正在生成…';
  st.className = 'qr-status';
  st.textContent = '正在生成登录二维码…';
  $('#qrRefresh').classList.add('hidden');
  try {
    const j = await api('/api/login/qr', { method: 'POST' });
    loginKey = j.qrcode_key;
    const qr = qrcode(0, 'M');
    qr.addData(j.url);
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    st.textContent = '请打开 B 站手机客户端扫码登录';
    loginPollTimer = setInterval(pollLogin, 2000);
  } catch (e) {
    box.innerHTML = '生成失败';
    st.className = 'qr-status err';
    st.textContent = e.message || '生成二维码失败';
    $('#qrRefresh').classList.remove('hidden');
  }
}
async function pollLogin() {
  if ($('#loginModal').classList.contains('hidden')) { clearLoginPoll(); return; }
  if (loginPolling || !loginKey) return;
  loginPolling = true;
  try {
    const j = await api('/api/login/qr/poll?key=' + encodeURIComponent(loginKey));
    const st = $('#qrStatus');
    if (j.status === 'ok') {
      finishLogin(j.me, `登录成功，欢迎 ${j.me.uname || ''}！`);
    } else if (j.status === 'scanned') {
      st.className = 'qr-status scanned';
      st.textContent = '已扫码，请在手机上点「确认登录」';
    } else if (j.status === 'expired') {
      clearLoginPoll();
      st.className = 'qr-status err';
      st.textContent = '二维码已过期，请点击刷新';
      $('#qrRefresh').classList.remove('hidden');
    } else if (j.status === 'waiting') {
      st.className = 'qr-status';
      st.textContent = '请打开 B 站手机客户端扫码登录';
    } else {
      st.className = 'qr-status err';
      st.textContent = '登录异常：' + (j.message || '未知错误');
    }
  } catch (e) {
    const st = $('#qrStatus');
    st.textContent = '轮询失败：' + (e.message || '网络异常');
  } finally {
    loginPolling = false;
  }
}

// ---------- 首页 / 搜索 ----------
function vcardHtml(v) {
  const pic = v.pic ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(v.pic)}" alt="" />` : '';
  const dur = typeof v.duration === 'number' ? fmtDuration(v.duration) : (v.duration || '');
  const up = v.owner ? v.owner.name : (v.author || '');
  const view = v.owner ? (v.stat && v.stat.view) : v.play;
  const dm = v.owner ? (v.stat && v.stat.danmaku) : v.danmaku;
  return `
    <article class="vcard" data-bvid="${esc(v.bvid)}">
      <div class="vcover">${pic}${dur ? `<span class="vdur">${esc(dur)}</span>` : ''}</div>
      <div class="vtitle" title="${esc(v.title)}">${esc(v.title)}</div>
      <div class="vmeta">
        <span>UP ${esc(up)}</span>
        <span>${fmtNum(view)} 播放</span>
        <span>${fmtNum(dm)} 弹幕</span>
      </div>
    </article>`;
}
async function ensureHome() {
  if (!state.home.loaded && !state.home.loading) loadHome(false);
}
function setHomeMode(mode, rid) {
  const h = state.home;
  h.mode = mode;
  if (rid !== undefined) h.rid = Number(rid) || 0;
  h.pn = 0; h.noMore = false; h.loaded = false;
  $('#rankRid').classList.toggle('hidden', mode !== 'ranking');
  $$('#homeTabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.home === mode));
  loadHome(false);
}
async function loadHome(more, refresh) {
  const h = state.home;
  if (h.loading) return;
  h.loading = true;
  const btn = $('#homeMore');
  const refreshBtn = $('#homeRefresh');
  btn.disabled = true;
  btn.textContent = '加载中…';
  if (refreshBtn) { refreshBtn.disabled = true; if (refresh) refreshBtn.classList.add('spinning'); }
  if (!more) $('#homeGrid').innerHTML = `<div class="loading-block">正在加载${h.mode === 'ranking' ? '排行榜' : '推荐视频'}…</div>`;
  try {
    if (h.mode === 'ranking') {
      btn.classList.add('hidden');
      const j = await api('/api/ranking?rid=' + h.rid);
      h.list = j.list || [];
      h.loaded = true;
      h.noMore = true;
      $('#homeGrid').innerHTML = h.list.length
        ? h.list.map(vcardHtml).join('')
        : '<div class="empty-block"><b>排行榜暂时没有数据</b></div>';
      if (refresh) toast('排行榜已刷新');
    } else {
      let pn;
      if (refresh) {
        // 换一批：随机换一个不同的热门页并打乱顺序，模拟客户端大厅刷新
        const pool = [1, 2, 3, 4, 5].filter((x) => x !== h.pn);
        pn = pool[Math.floor(Math.random() * pool.length)] || 1;
      } else {
        pn = h.pn + 1;
      }
      const j = await api(`/api/home?pn=${pn}${refresh ? '&shuffle=1' : ''}`);
      h.pn = pn;
      h.list = more ? h.list.concat(j.list) : j.list;
      h.loaded = true;
      h.noMore = Boolean(j.noMore) || !j.list.length;
      $('#homeGrid').innerHTML = h.list.length
        ? h.list.map(vcardHtml).join('')
        : '<div class="empty-block"><b>暂无推荐视频</b>请稍后重试</div>';
      btn.classList.toggle('hidden', h.noMore);
      if (refresh) toast('已刷新大厅');
    }
  } catch (e) {
    if (refresh) {
      if (h.list.length) $('#homeGrid').innerHTML = h.list.map(vcardHtml).join('');
      else $('#homeGrid').innerHTML = `<div class="empty-block"><b>加载失败</b>${esc(e.message)}</div>`;
      toast('刷新失败：' + e.message);
    } else if (!more) {
      $('#homeGrid').innerHTML = `<div class="empty-block"><b>加载失败</b>${esc(e.message)}</div>`;
    } else {
      toast('加载失败：' + e.message);
    }
  } finally {
    h.loading = false;
    btn.disabled = false;
    btn.textContent = '加载更多';
    if (refreshBtn) { refreshBtn.disabled = false; refreshBtn.classList.remove('spinning'); }
  }
}
function ucardHtml(u) {
  return `
    <article class="ucard">
      <img class="u-ava" referrerpolicy="no-referrer" src="${esc(u.face)}" alt="" data-space-mid="${u.mid}" />
      <div class="u-main">
        <div class="u-name"><button data-space-mid="${u.mid}">${esc(u.uname)}</button>${u.level ? `<span class="lv">Lv${u.level}</span>` : ''}${u.verified ? `<span class="tag">${esc(u.verified)}</span>` : ''}</div>
        <div class="u-sign">${esc(u.sign || '这个人很神秘，什么都没有写')}</div>
        <div class="u-meta"><span>粉丝 ${fmtNum(u.fans)}</span><span>投稿 ${fmtNum(u.videos)}</span></div>
        <div class="u-btns">
          <button class="btn-mini" data-space-mid="${u.mid}">TA 的空间</button>
          <button class="btn-mini" data-float-mid="${u.mid}" data-float-name="${esc(u.uname)}">看成分</button>
        </div>
      </div>
    </article>`;
}
async function doSearch(kw, more) {
  const s = state.search;
  if (s.loading) return;
  s.loading = true;
  const btn = $('#searchMore');
  if (!more) {
    s.kw = kw; s.page = 0; s.list = []; s.loaded = false;
    $('#searchHeading').textContent = `搜索：${kw}`;
    $('#searchSub').textContent = '正在搜索…';
    $('#searchGrid').className = s.type === 'user' ? 'user-grid' : 'video-grid';
    $('#searchGrid').innerHTML = '<div class="loading-block">正在搜索…</div>';
    btn.classList.add('hidden');
  } else {
    btn.disabled = true;
    btn.textContent = '加载中…';
  }
  try {
    const nextPage = s.page + 1;
    if (s.type === 'user') {
      const j = await api(`/api/search/user?keyword=${encodeURIComponent(kw)}&page=${nextPage}`);
      s.page = j.page;
      s.numPages = j.numPages || 1;
      s.list = more ? s.list.concat(j.list) : j.list;
      s.loaded = true;
      $('#searchSub').textContent = `UP 主 · 共约 ${fmtNum(j.numResults)} 个结果 · 第 ${s.page} / ${s.numPages} 页`;
      $('#searchGrid').className = 'user-grid';
      $('#searchGrid').innerHTML = s.list.length
        ? s.list.map(ucardHtml).join('')
        : '<div class="empty-block"><b>没有找到相关 UP 主</b>换个关键词试试</div>';
      btn.classList.toggle('hidden', s.page >= s.numPages || !j.list.length);
    } else {
      const j = await api(`/api/search?keyword=${encodeURIComponent(kw)}&page=${nextPage}`);
      s.page = j.page;
      s.numPages = j.numPages || 1;
      s.list = more ? s.list.concat(j.list) : j.list;
      s.loaded = true;
      $('#searchSub').textContent = `共约 ${fmtNum(j.numResults)} 条结果 · 第 ${s.page} / ${s.numPages} 页`;
      $('#searchGrid').className = 'video-grid';
      $('#searchGrid').innerHTML = s.list.length
        ? s.list.map(vcardHtml).join('')
        : '<div class="empty-block"><b>没有找到相关视频</b>换个关键词试试</div>';
      btn.classList.toggle('hidden', s.page >= s.numPages || !j.list.length);
    }
  } catch (e) {
    if (!more) {
      $('#searchSub').textContent = '';
      $('#searchGrid').innerHTML = `<div class="empty-block"><b>搜索失败</b>${esc(e.message)}</div>`;
    } else toast('加载失败：' + e.message);
  } finally {
    s.loading = false;
    btn.disabled = false;
    btn.textContent = '加载更多';
  }
}

// ---------- 观看页 ----------
function playerMsg(msg) {
  const el = $('#playerMsg');
  if (!msg) { el.classList.add('hidden'); return; }
  el.textContent = msg;
  el.classList.remove('hidden');
}
function resetPlayer() {
  stopDanmaku();
  const v = $('#videoEl');
  try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
  $('#dmLayer').innerHTML = '';
  resetPlayerUI();
  $('#plazaCount').textContent = '';
  playerMsg('正在加载视频…');
  $('#watchActions').innerHTML = '';
  $('#relatedList').innerHTML = '<div class="hint" style="padding:10px 0">加载中…</div>';
  $('#commentInput').value = '';
  const c = state.watch.comments;
  c.next = 0; c.isEnd = false; c.allCount = 0; c.loaded = false; c.loading = false; c.replies = [];
  $('#commentList').innerHTML = '';
  $('#commentCount').textContent = '';
  $('#loadMoreComments').classList.add('hidden');
  $('#plazaFeed').innerHTML = '';
  $('#watchDanmakuList').innerHTML = '';
  $('#dmFilterInput').value = '';
  $('#pagesRow').classList.add('hidden');
  $('#pagesRow').innerHTML = '';
  setWatchTab('comments');
}
async function goWatch(bvid, cid) {
  bvid = String(bvid || '');
  if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) { toast('无效的视频 BV 号'); return; }
  const token = ++state.watch.seq;
  state.watch.bvid = bvid;
  state.watch.cid = cid || 0;
  state.watch.video = null;
  state.watch.danmaku = [];
  state.watch.dmList = [];
  resetPlayer();
  $('#watchTitle').textContent = '加载中…';
  $('#watchMeta').innerHTML = '';
  $('#watchOwner').innerHTML = '';
  $('#watchDesc').textContent = '';
  try {
    const data = await api(`/api/danmaku?bvid=${bvid}${cid ? '&cid=' + cid : ''}`);
    if (token !== state.watch.seq) return;
    state.watch.video = data.video;
    state.watch.cid = data.cid;
    state.watch.danmaku = data.danmaku || [];
    renderWatchInfo(data.video, data.cid);
    setupDanmaku();
    renderCommentHint();
    refreshWatchActions();
    loadComments(true);
    loadRelated(bvid, token);
    loadPlayurl(bvid, data.cid, token, { qn: state.watch.qn });
  } catch (e) {
    if (token !== state.watch.seq) return;
    playerMsg('加载失败：' + (e.message || '未知错误'));
  }
}
function renderWatchInfo(v, cid) {
  $('#watchTitle').textContent = v.title || '';
  $('#watchMeta').innerHTML = `
    <span>播放 <b>${fmtNum(v.stat?.view)}</b></span>
    <span>弹幕 <b>${fmtNum(v.stat?.danmaku)}</b></span>
    <span>${fmtDate(v.pubdate)} 发布</span>
    <span>${esc(v.bvid)}</span>`;
  const o = v.owner || {};
  $('#watchOwner').innerHTML = `
    <img class="owner-ava" referrerpolicy="no-referrer" src="${esc(o.face || '')}" alt="" />
    <div><div class="owner-name">${esc(o.name || '')}</div><span class="owner-tag">UP 主 · UID ${esc(o.mid || '')}</span></div>
    <div class="owner-btns">
      <button class="btn-mini primary" data-owner-mid="${esc(o.mid || '')}" data-owner-name="${esc(o.name || '')}">看 UP 主成分</button>
      <button class="btn-mini" data-owner-space="${esc(o.mid || '')}">TA 的空间</button>
      <a class="btn-mini" href="https://space.bilibili.com/${esc(o.mid || '')}" target="_blank" rel="noopener">B站空间 ↗</a>
    </div>`;
  $('#watchDesc').textContent = v.desc || '（这个视频没有简介）';
  const pages = v.pages || [];
  const row = $('#pagesRow');
  if (pages.length > 1) {
    row.innerHTML = pages.map((p) => `<button class="page-chip ${p.cid === cid ? 'active' : ''}" data-cid="${p.cid}" title="${esc(p.part)}">P${p.page} · ${esc(p.part || '')}</button>`).join('');
    row.classList.remove('hidden');
  } else {
    row.classList.add('hidden');
    row.innerHTML = '';
  }
}
async function switchPage(cid) {
  const bvid = state.watch.bvid;
  if (!bvid || cid === state.watch.cid) return;
  const token = ++state.watch.seq;
  state.watch.cid = cid;
  stopDanmaku();
  $('#dmLayer').innerHTML = '';
  playerMsg('正在切换分 P…');
  $('#pagesRow').querySelectorAll('.page-chip').forEach((b) => b.classList.toggle('active', Number(b.dataset.cid) === cid));
  try {
    const data = await api(`/api/danmaku?bvid=${bvid}&cid=${cid}`);
    if (token !== state.watch.seq) return;
    state.watch.cid = data.cid;
    state.watch.danmaku = data.danmaku || [];
    setupDanmaku();
    loadPlayurl(bvid, data.cid, token, { qn: state.watch.qn });
  } catch (e) {
    if (token === state.watch.seq) playerMsg('切换失败：' + e.message);
  }
}
async function loadPlayurl(bvid, cid, token, opts) {
  const o = opts || {};
  const qn = o.qn || state.watch.qn || 64;
  playerMsg('正在获取视频流…');
  try {
    const j = await api(`/api/playurl?bvid=${bvid}&cid=${cid}&qn=${qn}`);
    if (token !== state.watch.seq) return;
    const segs = j.segments || [];
    if (!segs.length) throw new Error('没有可用的视频流');
    const q = j.quality || 0;
    setQualityLabel(q);
    const v = $('#videoEl');
    v.src = segs[0].src;
    v.load();
    try { v.playbackRate = PLAYER.rate; } catch { /* ignore */ }
    if (o.keepTime > 0) {
      const t = o.keepTime;
      const once = () => { try { v.currentTime = t; } catch { /* ignore */ } v.removeEventListener('loadedmetadata', once); };
      v.addEventListener('loadedmetadata', once);
    }
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    if (token === state.watch.seq) playerMsg('视频播放失败：' + (e.message || '未知错误'));
  }
}
function renderWatchActions() {
  const v = state.watch.video;
  if (!v) return;
  const a = state.watch.actions;
  const st = v.stat || {};
  const likeCount = (st.like || 0) + (a.liked ? 1 : 0);
  $('#watchActions').innerHTML = `
    <button class="act-btn ${a.liked ? 'active' : ''}" data-act="like"><span class="ico">👍</span>${a.liked ? '已赞' : '赞'} ${fmtNum(likeCount)}</button>
    <button class="act-btn ${a.coined ? 'active' : ''}" data-act="coin"><span class="ico">🪙</span>${a.coined ? '已投币' : '投币'}</button>
    <button class="act-btn ${a.faved ? 'active' : ''}" data-act="fav"><span class="ico">★</span>${a.faved ? '已收藏' : '收藏'}</button>
    <button class="act-btn ${a.followed ? 'active' : ''}" data-act="follow"><span class="ico">＋</span>${a.followed ? '已关注' : '关注 UP 主'}</button>`;
}
async function refreshWatchActions() {
  const v = state.watch.video;
  if (!v || !state.watch.bvid) return;
  const mid = v.owner && v.owner.mid;
  if (!state.me || !state.me.isLogin) {
    state.watch.actions = { isLogin: false, liked: false, coined: 0, followed: false, faved: false };
    renderWatchActions();
    return;
  }
  try {
    const j = await api(`/api/video/state?bvid=${encodeURIComponent(state.watch.bvid)}&mid=${mid || ''}`);
    state.watch.actions = Object.assign({ faved: false }, j.state);
  } catch { /* 保持默认状态 */ }
  renderWatchActions();
}
function renderCommentHint() {
  const el = $('#commentLoginHint');
  if (!el) return;
  el.textContent = state.me && state.me.isLogin
    ? `以 ${state.me.uname} 的身份发布评论`
    : '登录后可发表评论与弹幕（右上角「登录 B 站」）';
}
async function loadRelated(bvid, token) {
  try {
    const j = await api('/api/related?bvid=' + encodeURIComponent(bvid));
    if (token !== state.watch.seq) return;
    const list = j.list || [];
    $('#relatedList').innerHTML = list.length
      ? list.map((r) => `
        <div class="rel-item" data-bvid="${esc(r.bvid)}">
          <div class="rel-cover">${r.pic ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(r.pic)}" alt="" />` : ''}${r.duration ? `<span class="vdur">${fmtDuration(r.duration)}</span>` : ''}</div>
          <div class="rel-info">
            <div class="rel-title" title="${esc(r.title)}">${esc(r.title)}</div>
            <div class="rel-meta"><span>UP ${esc(r.owner?.name || '')}</span><span>${fmtNum(r.stat?.view)} 播放</span></div>
          </div>
        </div>`).join('')
      : '<div class="hint" style="padding:10px 0">暂无相关推荐</div>';
  } catch {
    if (token === state.watch.seq) $('#relatedList').innerHTML = '<div class="hint" style="padding:10px 0">相关推荐加载失败</div>';
  }
}
async function openFavModal() {
  if (!state.me || !state.me.isLogin) { openLogin(); return; }
  const bvid = state.watch.bvid;
  if (!bvid) return;
  state.fav.bvid = bvid;
  $('#favModal').classList.remove('hidden');
  const listEl = $('#favList');
  const refreshBtn = $('#favFoldersRefresh');
  listEl.innerHTML = '<div class="loading-block" style="padding:18px 0">正在读取收藏夹…</div>';
  refreshBtn.classList.add('hidden');
  try {
    const j = await api('/api/fav/folders');
    renderFavList(j.list || []);
  } catch (e) {
    listEl.innerHTML = `<div class="hint" style="padding:10px 0">读取收藏夹失败：${esc(e.message)}</div>`;
    refreshBtn.classList.remove('hidden');
  }
}
function renderFavList(list) {
  const el = $('#favList');
  el.innerHTML = list.length
    ? list.map((f) => `<button class="fav-item" data-fav-id="${f.id}" data-fav-title="${esc(f.title)}"><span class="fav-item-title">${esc(f.title)}</span><span class="fav-item-count">${f.mediaCount} 个视频</span></button>`).join('')
    : '<div class="hint" style="padding:10px 0">还没有收藏夹，请先在 B 站创建收藏夹。</div>';
}
async function doFavTo(item) {
  if (state.fav.busy) return;
  state.fav.busy = true;
  item.classList.add('busy');
  try {
    await api('/api/fav', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bvid: state.fav.bvid, mediaIds: [Number(item.dataset.favId)] }),
    });
    state.watch.actions.faved = true;
    renderWatchActions();
    $('#favModal').classList.add('hidden');
    toast(`已收藏到「${item.dataset.favTitle}」`);
    state.my.fav.folders = null;
  } catch (e) {
    toast('收藏失败：' + e.message);
  } finally {
    state.fav.busy = false;
    item.classList.remove('busy');
  }
}

// ---------- 客户端风格播放器控制器 ----------
const PLAYER = { duration: 0, rate: 1, dmOpacity: 1, dmFontSize: 17, dmArea: 100, dmSpeed: 1, hideTimer: 0, dragging: false, bound: false };
function setQualityLabel(q) {
  const key = q >= 64 ? 64 : q >= 32 ? 32 : 16;
  const btn = $('#pcQualityBtn');
  if (btn) btn.textContent = key === 64 ? '720P' : key === 32 ? '480P' : '360P';
  $$('#qualityPanel .pop-opt').forEach((b) => b.classList.toggle('active', Number(b.dataset.qn) === key));
}
function updatePlayUI() {
  const v = $('#videoEl');
  if (!v) return;
  const paused = v.paused || v.ended;
  const icon = $('#pcPlayIcon');
  if (icon) icon.setAttribute('d', paused ? 'M7 5v14l12-7z' : 'M7 5h4v14H7zM13 5h4v14h-4z');
  const hasVideo = Boolean(v.currentSrc) && v.readyState >= 1;
  const center = $('#playerCenter');
  if (center) center.classList.toggle('hidden', !(hasVideo && paused));
}
function updateTimeUI() {
  const v = $('#videoEl');
  if (!v) return;
  const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
  PLAYER.duration = dur;
  const cur = v.currentTime || 0;
  const timeEl = $('#pcTime');
  if (timeEl) timeEl.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
  const pct = dur > 0 ? Math.min(100, Math.max(0, cur / dur * 100)) : 0;
  const played = $('#pcPlayed');
  if (played) played.style.width = pct + '%';
  const buf = $('#pcBuf');
  if (buf) {
    let end = 0;
    try { const b = v.buffered; if (b && b.length) end = b.end(b.length - 1); } catch { /* ignore */ }
    buf.style.width = (dur > 0 ? Math.min(100, end / dur * 100) : 0) + '%';
  }
}
function updateVolumeUI() {
  const v = $('#videoEl');
  if (!v) return;
  const eff = v.muted ? 0 : v.volume;
  const sl = $('#pcVolume');
  if (sl) sl.value = eff;
  const btn = $('#pcMuteBtn');
  if (btn) btn.classList.toggle('muted', eff === 0);
  const wave = $('#pcVolWave');
  if (wave) wave.style.display = eff === 0 ? 'none' : 'inline';
}
function showControls() {
  const box = $('#playerBox');
  if (box) box.classList.remove('hide-controls');
  clearTimeout(PLAYER.hideTimer);
  PLAYER.hideTimer = 0;
}
function scheduleHideControls() {
  clearTimeout(PLAYER.hideTimer);
  PLAYER.hideTimer = setTimeout(() => {
    const v = $('#videoEl');
    const anyPopoverOpen = ['#dmSetPanel', '#ratePanel', '#qualityPanel'].some((s) => !$(s).classList.contains('hidden'));
    if (state.view === 'watch' && v && !v.paused && !PLAYER.dragging && !anyPopoverOpen) {
      $('#playerBox').classList.add('hide-controls');
    }
  }, 2600);
}
let noticeTimer = 0;
function showNotice(text) {
  const el = $('#playerNotice');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => el.classList.add('hidden'), 1600);
}
function closeAllPanels(except) {
  ['#dmSetPanel', '#ratePanel', '#qualityPanel'].forEach((s) => {
    if (s !== except) $(s).classList.add('hidden');
  });
}
function resetPlayerUI() {
  $('#playerLoading').classList.add('hidden');
  $('#playerCenter').classList.add('hidden');
  $('#playerNotice').classList.add('hidden');
  closeAllPanels();
  showControls();
  updateTimeUI();
  updatePlayUI();
  updateVolumeUI();
}
function togglePlay() {
  const v = $('#videoEl');
  if (!v || !v.getAttribute('src')) { toast('还没有加载视频'); return; }
  if (v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
  else v.pause();
}
function toggleFullscreen() {
  const card = $('#playerCard');
  if (!card) return;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (card.requestFullscreen) card.requestFullscreen().catch(() => toast('当前窗口无法进入全屏'));
}
async function togglePip() {
  const v = $('#videoEl');
  if (!v) return;
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else if (document.pictureInPictureEnabled && v.requestPictureInPicture) await v.requestPictureInPicture();
    else toast('当前浏览器不支持画中画');
  } catch { toast('进入画中画失败'); }
}
function bindPlayerControls() {
  if (PLAYER.bound) return;
  PLAYER.bound = true;
  const v = $('#videoEl');
  const box = $('#playerBox');

  v.addEventListener('loadedmetadata', updateTimeUI);
  v.addEventListener('durationchange', updateTimeUI);
  v.addEventListener('timeupdate', updateTimeUI);
  v.addEventListener('progress', updateTimeUI);
  v.addEventListener('play', () => { updatePlayUI(); closeAllPanels(); scheduleHideControls(); });
  v.addEventListener('playing', () => { $('#playerLoading').classList.add('hidden'); updatePlayUI(); scheduleHideControls(); });
  v.addEventListener('pause', () => { updatePlayUI(); showControls(); });
  v.addEventListener('ended', () => { updatePlayUI(); showControls(); });
  v.addEventListener('waiting', () => { if (v.currentSrc) $('#playerLoading').classList.remove('hidden'); });
  v.addEventListener('canplay', () => { $('#playerLoading').classList.add('hidden'); updatePlayUI(); });
  v.addEventListener('volumechange', updateVolumeUI);
  v.addEventListener('ratechange', () => {
    const btn = $('#pcRateBtn');
    if (btn) btn.textContent = v.playbackRate.toFixed(2).replace(/0$/, '') + 'x';
  });

  // 画面点击：单击暂停/播放，双击全屏（延迟 220ms 区分）
  let clickTimer = 0;
  v.addEventListener('click', () => {
    if (clickTimer) return;
    clickTimer = setTimeout(() => { clickTimer = 0; togglePlay(); }, 220);
  });
  v.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    if (clickTimer) { clearTimeout(clickTimer); clickTimer = 0; }
    toggleFullscreen();
  });

  $('#pcPlayBtn').addEventListener('click', togglePlay);
  $('#centerPlayBtn').addEventListener('click', (ev) => { ev.stopPropagation(); togglePlay(); });

  // 鼠标活动显示 / 自动隐藏控制栏
  box.addEventListener('mousemove', () => {
    const hidden = box.classList.contains('hide-controls');
    showControls();
    if (hidden || !v.paused) scheduleHideControls();
  });
  box.addEventListener('mouseleave', () => {
    clearTimeout(PLAYER.hideTimer);
    PLAYER.hideTimer = setTimeout(() => {
      const anyPopoverOpen = ['#dmSetPanel', '#ratePanel', '#qualityPanel'].some((s) => !$(s).classList.contains('hidden'));
      if (state.view === 'watch' && !v.paused && !anyPopoverOpen) box.classList.add('hide-controls');
    }, 900);
  });

  // 进度条：悬停时间提示 + 拖动跳转
  const prog = $('#pcProgress');
  const tip = $('#pcTip');
  const ratioAt = (ev) => {
    const rect = prog.getBoundingClientRect();
    return { rect, ratio: Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width)) };
  };
  const updateTip = (ev) => {
    const { rect, ratio } = ratioAt(ev);
    const dur = PLAYER.duration || 0;
    tip.textContent = fmtTime(ratio * dur);
    tip.style.left = Math.min(rect.width - 24, Math.max(24, ev.clientX - rect.left)) + 'px';
  };
  const seekTo = (ev) => {
    const { ratio } = ratioAt(ev);
    if (PLAYER.duration > 0) {
      try { v.currentTime = ratio * PLAYER.duration; } catch { /* ignore */ }
      updateTimeUI();
    }
  };
  prog.addEventListener('mousemove', updateTip);
  prog.addEventListener('pointerdown', (ev) => {
    if (!PLAYER.duration) return;
    ev.preventDefault();
    PLAYER.dragging = true;
    prog.classList.add('dragging');
    try { prog.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    updateTip(ev);
    seekTo(ev);
  });
  prog.addEventListener('pointermove', (ev) => {
    if (!PLAYER.dragging) return;
    updateTip(ev);
    seekTo(ev);
  });
  const endDrag = (ev) => {
    if (!PLAYER.dragging) return;
    PLAYER.dragging = false;
    prog.classList.remove('dragging');
    try { prog.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    if (!v.paused) scheduleHideControls();
  };
  prog.addEventListener('pointerup', endDrag);
  prog.addEventListener('pointercancel', endDrag);

  // 音量
  $('#pcVolume').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    v.volume = val;
    v.muted = val === 0;
    updateVolumeUI();
  });
  $('#pcMuteBtn').addEventListener('click', () => {
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) v.volume = 0.5;
    updateVolumeUI();
  });

  // 弹幕 / 倍速 / 清晰度 面板
  const togglePanel = (sel, btn) => {
    const panel = $(sel);
    const willOpen = panel.classList.contains('hidden');
    closeAllPanels(willOpen ? sel : null);
    panel.classList.toggle('hidden', !willOpen);
    if (willOpen) { showControls(); clearTimeout(PLAYER.hideTimer); }
    if (btn) btn.classList.toggle('active', willOpen);
  };
  $('#pcDmSetBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePanel('#dmSetPanel'); });
  $('#pcRateBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePanel('#ratePanel'); });
  $('#pcQualityBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePanel('#qualityPanel'); });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.pc-popover') && !e.target.closest('#pcDmSetBtn, #pcRateBtn, #pcQualityBtn')) closeAllPanels();
  });

  $('#ratePanel').addEventListener('click', (e) => {
    const b = e.target.closest('.pop-opt');
    if (!b) return;
    PLAYER.rate = Number(b.dataset.rate) || 1;
    v.playbackRate = PLAYER.rate;
    $$('#ratePanel .pop-opt').forEach((x) => x.classList.toggle('active', x === b));
    $('#pcRateBtn').textContent = b.textContent;
    closeAllPanels();
    showNotice('播放速度 ' + b.textContent);
  });
  $('#qualityPanel').addEventListener('click', (e) => {
    const b = e.target.closest('.pop-opt');
    if (!b) return;
    const qn = Number(b.dataset.qn) || 64;
    state.watch.qn = qn;
    setQualityLabel(qn);
    closeAllPanels();
    showNotice('已切换清晰度：' + b.textContent);
    if (state.watch.bvid && state.watch.cid) {
      loadPlayurl(state.watch.bvid, state.watch.cid, state.watch.seq, { qn, keepTime: v.currentTime || 0 });
    }
  });
  $('#dmOpacity').addEventListener('input', (e) => {
    PLAYER.dmOpacity = Number(e.target.value) || 1;
    $('#dmLayer').style.opacity = PLAYER.dmOpacity;
  });
  $('#dmFontsize').addEventListener('input', (e) => {
    PLAYER.dmFontSize = Number(e.target.value) || 17;
    $( '#dmLayer').style.fontSize = PLAYER.dmFontSize + 'px';
  });
  $('#dmArea').addEventListener('change', (e) => {
    PLAYER.dmArea = Number(e.target.value) || 100;
    $('#dmLayer').innerHTML = '';
  });
  $('#dmSpeed').addEventListener('input', (e) => {
    PLAYER.dmSpeed = Number(e.target.value) || 1;
  });

  // 画中画 / 全屏
  $('#pcPipBtn').addEventListener('click', togglePip);
  $('#pcFsBtn').addEventListener('click', toggleFullscreen);

  // 快捷键（观看页、非输入状态）
  document.addEventListener('keydown', (e) => {
    if (state.view !== 'watch') return;
    if (!location.hash.startsWith('#/watch/')) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if ($('#loginModal') && !$('#loginModal').classList.contains('hidden')) return;
    if ($('#favModal') && !$('#favModal').classList.contains('hidden')) return;
    const key = e.key;
    if (key === ' ' || key === 'Spacebar') {
      if (t && t.closest && t.closest('button')) return;
      e.preventDefault();
      togglePlay();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault();
      const v2 = $('#videoEl');
      const d = PLAYER.duration || v2.duration || 0;
      if (d > 0) v2.currentTime = Math.min(d, Math.max(0, (v2.currentTime || 0) + (key === 'ArrowLeft' ? -5 : 5)));
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      e.preventDefault();
      const v2 = $('#videoEl');
      const delta = key === 'ArrowUp' ? 0.1 : -0.1;
      v2.muted = false;
      v2.volume = Math.min(1, Math.max(0, v2.volume + delta));
      updateVolumeUI();
      showNotice(`音量 ${Math.round(v2.volume * 100)}%`);
    } else if (key === 'f' || key === 'F') {
      toggleFullscreen();
    } else if (key === 'm' || key === 'M') {
      v.muted = !v.muted;
      if (!v.muted && v.volume === 0) v.volume = 0.5;
      updateVolumeUI();
    } else if (key === 'd' || key === 'D') {
      const cb = $('#dmToggle');
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change'));
    }
  });
}

// ---------- 弹幕引擎 ----------
const DM = { raf: 0, lastT: 0, lastIdx: 0, lanes: [], laneCursor: 0 };
function colorHex(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '#ffffff';
  return '#' + ((n >>> 0) & 0xffffff).toString(16).padStart(6, '0');
}
function stopDanmaku() {
  if (DM.raf) cancelAnimationFrame(DM.raf);
  DM.raf = 0;
}
function setupDanmaku() {
  stopDanmaku();
  const list = (state.watch.danmaku || []).slice().sort((a, b) => a.progress - b.progress);
  state.watch.dmList = list;
  DM.lastT = 0;
  DM.lastIdx = 0;
  DM.lanes = [];
  DM.laneCursor = 0;
  $('#dmLayer').innerHTML = '';
  $('#dmLayer').classList.toggle('hidden', !state.watch.dmOn);
  $('#plazaCount').textContent = `共 ${list.length} 条`;
  renderPlazaInitial(list);
  renderDanmakuTab();
  DM.raf = requestAnimationFrame(dmTick);
}
function dmTick() {
  DM.raf = requestAnimationFrame(dmTick);
  if (!state.watch.viewActive) return;
  const v = $('#videoEl');
  const list = state.watch.dmList;
  if (!v || !list.length) return;
  const t = v.currentTime || 0;
  if (Math.abs(t - DM.lastT) > 1.5) {
    // 拖动了进度条：清屏并重新定位
    DM.lastT = t;
    $('#dmLayer').innerHTML = '';
    DM.lanes = [];
    let lo = 0, hi = list.length;
    const target = t - 0.3;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].progress < target) lo = mid + 1; else hi = mid;
    }
    DM.lastIdx = lo;
  }
  DM.lastT = t;
  if (v.paused || !state.watch.dmOn) return;
  let guard = 0;
  while (DM.lastIdx < list.length && list[DM.lastIdx].progress <= t && guard < 30) {
    const dm = list[DM.lastIdx++];
    guard += 1;
    if (!dm.text || !dm.hash) continue;
    if (t - dm.progress > 1.2) continue;
    spawnDanmaku(dm);
  }
}
function spawnDanmaku(dm) {
  const layer = $('#dmLayer');
  const W = layer.clientWidth, H = layer.clientHeight;
  if (!W || !H || layer.childElementCount > 45) return;
  const laneH = PLAYER.dmFontSize + 10;
  const laneCount = Math.max(3, Math.floor((H * (PLAYER.dmArea / 100) - 6) / laneH));
  const now = performance.now();
  if (DM.lanes.length !== laneCount) DM.lanes = new Array(laneCount).fill(0);
  let lane = -1;
  for (let i = 0; i < laneCount; i++) {
    const idx = (DM.laneCursor + i) % laneCount;
    if ((DM.lanes[idx] || 0) <= now) { lane = idx; break; }
  }
  if (lane < 0) return;
  DM.laneCursor = (lane + 1) % laneCount;
  DM.lanes[lane] = now + 2100;
  const el = document.createElement('div');
  el.className = 'dm-fly';
  el.textContent = dm.text;
  el.style.top = (lane * laneH + 2) + 'px';
  el.style.fontSize = PLAYER.dmFontSize + 'px';
  el.style.lineHeight = (PLAYER.dmFontSize + 6) + 'px';
  const col = colorHex(dm.color);
  if (col !== '#ffffff') el.style.color = col;
  layer.appendChild(el);
  const tw = el.offsetWidth || dm.text.length * 16;
  const speed = (135 + Math.random() * 40) * PLAYER.dmSpeed;
  try {
    const anim = el.animate(
      [{ transform: `translateX(${W}px)` }, { transform: `translateX(${-tw - 6}px)` }],
      { duration: (W + tw) / speed * 1000, easing: 'linear' }
    );
    anim.onfinish = () => el.remove();
  } catch {
    setTimeout(() => el.remove(), 6000);
  }
  el.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openFloatForDanmaku(dm);
  });
  pushPlaza(dm);
}
function renderPlazaInitial(list) {
  const feed = $('#plazaFeed');
  const rows = list
    .map((dm, i) => ({ dm, i }))
    .filter((x) => x.dm.text)
    .slice(0, 24)
    .reverse()
    .map((x) => `<button class="plaza-row" data-idx="${x.i}" title="${esc(x.dm.text)}"><span class="pt">${fmtTime(x.dm.progress)}</span><span class="px">${esc(x.dm.text)}</span><span class="pwho">看成分</span></button>`)
    .join('');
  feed.innerHTML = rows || '<div class="hint" style="padding:14px 6px">这个视频暂时抓不到弹幕</div>';
  feed.scrollTop = 0;
}
function pushPlaza(dm) {
  if (state.view !== 'watch') return;
  const feed = $('#plazaFeed');
  if (feed.firstElementChild && feed.firstElementChild.classList.contains('hint')) feed.innerHTML = '';
  const prevTop = feed.scrollTop;
  const btn = document.createElement('button');
  btn.className = 'plaza-row live';
  btn.title = dm.text;
  btn.innerHTML = `<span class="pt">${fmtTime(dm.progress)}</span><span class="px">${esc(dm.text)}</span><span class="pwho">看成分</span>`;
  btn.addEventListener('click', () => openFloatForDanmaku(dm));
  feed.insertBefore(btn, feed.firstChild);
  // 停留在顶部时自动跟随最新弹幕；用户向下滚看历史时保持当前浏览位置
  if (prevTop > 2) feed.scrollTop = prevTop;
  while (feed.childElementCount > 36) feed.removeChild(feed.lastChild);
}
function renderDanmakuTab() {
  const list = state.watch.dmList || [];
  const kw = ($('#dmFilterInput').value || '').trim().toLowerCase();
  const rows = [];
  for (let i = 0; i < list.length && rows.length < 300; i++) {
    const dm = list[i];
    if (!dm.text) continue;
    if (kw && !dm.text.toLowerCase().includes(kw)) continue;
    rows.push(`<button class="plaza-row" data-idx="${i}"><span class="pt">${fmtTime(dm.progress)}</span><span class="px">${esc(dm.text)}</span><span class="pwho">看成分</span></button>`);
  }
  const note = kw ? `筛选到 ${rows.length} 条（最多显示 300 条）` : `共 ${list.length} 条弹幕，按时间排序（最多显示前 300 条）`;
  $('#watchDanmakuList').innerHTML = `<div class="hint" style="padding:4px 6px 8px">${note}</div>` + (rows.join('') || '<div class="hint" style="padding:12px 6px">没有匹配的弹幕</div>');
}
function setWatchTab(tab) {
  state.watch.tab = tab;
  $$('#watchTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#tab-comments').classList.toggle('hidden', tab !== 'comments');
  $('#tab-danmaku').classList.toggle('hidden', tab !== 'danmaku');
  if (tab === 'danmaku') renderDanmakuTab();
}

// ---------- 评论 ----------
function subReplyHtml(r) {
  return `<div class="c-reply"><button class="c-name" data-mid="${r.mid}" data-name="${esc(r.uname)}">${esc(r.uname)}</button>：${esc(r.content)}</div>`;
}
function commentHtml(r) {
  const preview = (r.replies || []).map(subReplyHtml).join('');
  const moreBtn = r.rcount > (r.replies || []).length
    ? `<button class="c-more" data-root="${esc(r.root)}" data-count="${r.rcount}">共 ${r.rcount} 条回复，点击查看</button>`
    : '';
  return `
    <div class="comment-item">
      <img class="c-ava" referrerpolicy="no-referrer" src="${esc(r.face)}" alt="" data-mid="${r.mid}" data-name="${esc(r.uname)}" />
      <div class="c-body">
        <div class="c-head">
          <button class="c-name" data-mid="${r.mid}" data-name="${esc(r.uname)}">${esc(r.uname)}</button>
          ${r.level ? `<span class="lv">Lv${r.level}</span>` : ''}
          <span class="c-time">${fmtAgo(r.ctime)}</span>
        </div>
        <div class="c-text">${esc(r.content)}</div>
        <div class="c-actions">
          <span>👍 ${fmtNum(r.like)}</span>
          <button class="c-act" data-mid="${r.mid}" data-name="${esc(r.uname)}">查看成分</button>
          ${r.rcount ? `<span>💬 ${r.rcount}</span>` : ''}
        </div>
        ${(preview || moreBtn) ? `<div class="c-replies" data-root-box="${esc(r.root)}">${preview}${moreBtn}</div>` : ''}
      </div>
    </div>`;
}
async function loadComments(reset) {
  const c = state.watch.comments;
  const bvid = state.watch.bvid;
  const token = state.watch.seq;
  if (c.loading) return;
  if (reset) {
    c.next = 0; c.isEnd = false; c.loaded = false; c.allCount = 0; c.replies = [];
    $('#commentList').innerHTML = '<div class="c-closed" id="commentLoading">正在加载评论…</div>';
    $('#loadMoreComments').classList.add('hidden');
  }
  if (c.isEnd && c.loaded) return;
  c.loading = true;
  const btn = $('#loadMoreComments');
  btn.disabled = true;
  btn.textContent = '加载中…';
  try {
    const j = await api(`/api/comments?bvid=${bvid}&next=${encodeURIComponent(c.next)}`);
    if (token !== state.watch.seq) return;
    c.loaded = true;
    c.next = j.cursor.next;
    c.isEnd = j.cursor.isEnd;
    if (j.cursor.allCount) c.allCount = j.cursor.allCount;
    $('#commentCount').textContent = c.allCount ? `(${fmtNum(c.allCount)})` : '';
    const loadingEl = $('#commentLoading');
    if (loadingEl) loadingEl.remove();
    if (!j.replies.length && !$('#commentList').children.length) {
      const why = j.closed
        ? `这个视频暂时没有可显示的评论${j.message ? '（' + esc(j.message) + '）' : '（可能评论未开放或接口限制）'}`
        : '这个视频暂时没有评论';
      $('#commentList').innerHTML = `<div class="c-closed">${why}</div>`;
    } else {
      $('#commentList').insertAdjacentHTML('beforeend', j.replies.map(commentHtml).join(''));
    }
    btn.classList.toggle('hidden', c.isEnd || !j.replies.length);
  } catch (e) {
    if (token === state.watch.seq) {
      const msg = e.message || '网络异常';
      toast('评论加载失败：' + msg);
      if (!$('#commentList .comment-item')) {
        $('#commentList').innerHTML = `<div class="c-closed">评论加载失败：${esc(msg)}<br><button class="btn-mini" id="retryComments" style="margin-top:10px">重新加载评论</button></div>`;
      }
    }
  } finally {
    c.loading = false;
    btn.disabled = false;
    btn.textContent = '加载更多评论';
  }
}
async function expandReplies(root, box, count) {
  const bvid = state.watch.bvid;
  const token = state.watch.seq;
  box.innerHTML = '<div class="hint">正在加载回复…</div>';
  try {
    const j = await api(`/api/replies?bvid=${bvid}&root=${encodeURIComponent(root)}`);
    if (token !== state.watch.seq) return;
    const html = (j.replies || []).map(subReplyHtml).join('') || '<div class="hint">回复加载失败或已删除</div>';
    const note = count > (j.replies || []).length ? `<div class="hint">共 ${count} 条回复，仅展示前 ${(j.replies || []).length} 条</div>` : '';
    box.innerHTML = html + note;
  } catch (e) {
    box.innerHTML = `<div class="hint">加载回复失败：${esc(e.message || '')}</div>`;
  }
}

// ---------- 成分浮窗 ----------
function openFloat() {
  $('#floatWidget').classList.remove('hidden');
  $('#fwToggle').classList.add('hidden');
  state.float.open = true;
}
function closeFloat() {
  $('#floatWidget').classList.add('hidden');
  $('#fwToggle').classList.remove('hidden');
  state.float.open = false;
}
function fwLoading(title, html) {
  openFloat();
  $('#fwTitle').textContent = title;
  $('#fwBody').innerHTML = `<div class="fw-loading"><span class="pulse"></span>${html}</div>`;
}
function fwError(msg) {
  $('#fwTitle').textContent = '成分浮窗';
  $('#fwBody').innerHTML = `<div class="fw-err">读取失败：${esc(msg || '未知错误')}</div><div class="fw-hint">请检查网络后重试，或换一条弹幕 / 评论再试。</div>`;
}
async function openFloatForDanmaku(dm) {
  if (!dm.hash) { toast('这条弹幕缺少哈希，无法反查'); return; }
  const seq = ++state.float.seq;
  const shortText = dm.text.length > 22 ? dm.text.slice(0, 22) + '…' : dm.text;
  fwLoading('定位弹幕发送者…',
    `正在反查这条弹幕的主人…<div class="fw-quote">“${esc(shortText)}”</div><div class="fw-hint">短 UID 毫秒级完成；16 位新 UID 需要几秒。</div>`);
  try {
    const data = await api('/api/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hash: dm.hash }),
    });
    if (seq !== state.float.seq) return;
    const r = data.result;
    const cand = r.candidates && r.candidates[0];
    if (!cand) {
      $('#fwTitle').textContent = '未找到发送者';
      $('#fwBody').innerHTML = `
        <div class="fw-quote">“${esc(shortText)}”</div>
        <div class="fw-empty"><p>没有匹配到仍然存在的 B 站账号，可能账号已注销，或这条弹幕的哈希比较特殊。</p></div>
        <div class="fw-hint">耗时 ${(r.elapsedMs / 1000).toFixed(2)}s · 候选 ${r.candidates.length} 个</div>`;
      return;
    }
    state.float.mid = cand.mid;
    $('#fwTitle').textContent = '定位成功，读取资料…';
    const strategy = r.strategy === 'uid16' ? '16位新 UID' : '短 UID 老账号';
    await loadFloatProfile(cand.mid, seq, {
      note: `来自弹幕「${shortText}」 · ${strategy} · ${(r.elapsedMs / 1000).toFixed(2)}s`,
    });
  } catch (e) {
    if (seq === state.float.seq) fwError(e.message);
  }
}
async function openFloatForMid(mid, name, note) {
  if (!mid) { toast('该用户没有可用的 UID'); return; }
  const seq = ++state.float.seq;
  state.float.mid = mid;
  fwLoading(name ? `${name}` : '读取公开资料…', '正在读取该账号的公开资料…');
  await loadFloatProfile(mid, seq, { note: note || '' });
}
async function loadFloatProfile(mid, seq, opt) {
  try {
    const j = await api('/api/profile?mid=' + encodeURIComponent(mid));
    if (seq !== state.float.seq) return;
    renderFloatProfile(j.profile, opt || {});
    if (state.llm) loadFloatAI(mid, seq);
  } catch (e) {
    if (seq === state.float.seq) fwError(e.message);
  }
}
function renderFloatProfile(p, opt) {
  const u = p.user;
  $('#fwTitle').textContent = (u.name || '成分') + ' 的成分';
  const videosHtml = (p.videos && p.videos.length)
    ? `<div class="fw-sub">近期投稿</div><div class="fw-videos">${p.videos.map((v) => `
        <a class="fw-video" href="https://www.bilibili.com/video/${esc(v.bvid)}" target="_blank" rel="noopener">
          <span>${esc(v.title)}</span><em>${fmtDate(v.pubdate)} · ${fmtNum(v.view)} 播放</em>
        </a>`).join('')}</div>`
    : `<div class="fw-sub">近期投稿</div><div class="fw-hint">TA 目前没有公开的投稿视频。</div>`;
  const aiHtml = state.llm
    ? `<div class="fw-ai"><div class="fw-sub">AI 解读</div><div id="fwAiBody" class="fw-hint"><span class="pulse"></span>AI 正在阅读公开资料并生成解读…</div></div>`
    : '';
  $('#fwBody').innerHTML = `
    ${opt.note ? `<div class="fw-note">${esc(opt.note)}</div>` : ''}
    <div class="fw-user">
      <img class="fw-avatar" referrerpolicy="no-referrer" src="${esc(u.face || '')}" alt="" />
      <div class="fw-user-main">
        <div class="fw-name">${esc(u.name || '')}${u.level ? `<span class="lv">Lv${u.level}</span>` : ''}</div>
        <div class="fw-uid">UID ${esc(u.mid)}</div>
      </div>
    </div>
    <div class="tags">${(p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
    <div class="fw-summary">${esc(p.summary || '')}</div>
    <div class="fw-stats">
      <div><b>${fmtNum(u.fans)}</b><span>粉丝</span></div>
      <div><b>${fmtNum(u.following)}</b><span>关注</span></div>
      <div><b>${fmtNum(u.archiveCount)}</b><span>投稿</span></div>
      <div><b>${fmtNum(u.likeNum)}</b><span>获赞</span></div>
    </div>
    ${videosHtml}
    ${aiHtml}
    <div class="fw-actions-row">
      <button class="btn-mini primary" id="fwSpeechBtn" data-mid="${esc(u.mid)}">汇总 TA 的公开发言</button>
      <button class="btn-mini" id="fwSpaceBtn" data-mid="${esc(u.mid)}">TA 的空间</button>
      <a class="btn-mini" href="${esc(p.homeUrl || ('https://space.bilibili.com/' + u.mid))}" target="_blank" rel="noopener">B站主页 ↗</a>
    </div>`;
}
async function loadFloatAI(mid, seq) {
  try {
    const j = await api('/api/summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mid }),
    });
    if (seq !== state.float.seq) return;
    const body = $('#fwAiBody');
    if (!body) return;
    if (j.enabled && j.summary) body.innerHTML = `<div class="fw-ai-text">${esc(j.summary)}</div>`;
    else if (j.enabled) body.innerHTML = `<div class="fw-hint">AI 解读生成失败：${esc(j.error || '未知错误')}</div>`;
    else body.innerHTML = '<div class="fw-hint">服务端未启用 AI 解读。</div>';
  } catch (e) {
    if (seq !== state.float.seq) return;
    const body = $('#fwAiBody');
    if (body) body.innerHTML = `<div class="fw-hint">AI 解读生成失败：${esc(e.message || '未知错误')}</div>`;
  }
}

// ---------- 浮窗拖拽 ----------
function initFloatDrag() {
  const widget = $('#floatWidget');
  const head = $('#fwDrag');
  let drag = null;
  head.addEventListener('mousedown', (ev) => {
    if (ev.target.closest('button')) return;
    const rect = widget.getBoundingClientRect();
    drag = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top };
    ev.preventDefault();
  });
  document.addEventListener('mousemove', (ev) => {
    if (!drag) return;
    const w = widget.offsetWidth, h = widget.offsetHeight;
    let left = Math.min(Math.max(0, ev.clientX - drag.dx), Math.max(0, window.innerWidth - w));
    let top = Math.min(Math.max(0, ev.clientY - drag.dy), Math.max(0, window.innerHeight - 42));
    widget.style.left = left + 'px';
    widget.style.top = top + 'px';
    widget.style.right = 'auto';
    widget.style.bottom = 'auto';
  });
  document.addEventListener('mouseup', () => {
    if (!drag) return;
    drag = null;
    const rect = widget.getBoundingClientRect();
    try { localStorage.setItem('ccf_float_pos', JSON.stringify({ left: rect.left, top: rect.top })); } catch { /* ignore */ }
  });
  try {
    const saved = JSON.parse(localStorage.getItem('ccf_float_pos') || 'null');
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      widget.style.left = Math.min(Math.max(0, saved.left), Math.max(0, window.innerWidth - 100)) + 'px';
      widget.style.top = Math.min(Math.max(0, saved.top), Math.max(0, window.innerHeight - 60)) + 'px';
      widget.style.right = 'auto';
      widget.style.bottom = 'auto';
    }
  } catch { /* ignore */ }
}

// ---------- 发言汇总 ----------
function setSpeechScope(scope) {
  state.speechScope = scope;
  $$('#speechScope .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.scope === scope));
  const isGlobal = scope === 'global';
  $('#speechLimitField').style.display = (scope === 'up' || isGlobal) ? 'flex' : 'none';
  const limLabel = $('#speechLimitLabel');
  if (limLabel) limLabel.textContent = scope === 'up' ? '扫描 UP 主近期投稿数' : '扫描候选视频数';
  const tip = $('#speechGlobalTip');
  if (tip) tip.classList.toggle('hidden', !isGlobal);
  if (isGlobal) {
    $('#speechTargetLabel').textContent = '候选来源关键词（可选）';
    $('#speechTarget').placeholder = '留空 = 全站排行榜 + 热门；填写则优先扫该关键词搜到的视频';
  } else if (scope === 'up') {
    $('#speechTargetLabel').textContent = 'UP 主 UID / 空间链接';
    $('#speechTarget').placeholder = '例如 391031993 或 space.bilibili.com/391031993';
  } else {
    $('#speechTargetLabel').textContent = '视频 BV 号 / 链接';
    $('#speechTarget').placeholder = '例如 BV1GV1ZzUEDn';
  }
  const sbtn = $('#speechBtn');
  if (sbtn && !sbtn.disabled) sbtn.textContent = isGlobal ? '开始全站大搜索' : '开始汇总';
}
function enterSpeech() {
  const p = state.pendingSpeech;
  state.pendingSpeech = null;
  if (p) {
    $('#speechMid').value = p.mid;
    if (p.bvid) {
      setSpeechScope('video');
      $('#speechTarget').value = p.bvid;
    } else if (p.upMid) {
      setSpeechScope('up');
      $('#speechTarget').value = p.upMid;
    } else if (state.watch.bvid && !$('#speechTarget').value.trim()) {
      setSpeechScope('video');
      $('#speechTarget').value = state.watch.bvid;
    }
    if ($('#speechTarget').value.trim()) runSpeech();
    else toast('已带入 UID，请填写要扫描的视频或切换 UP 主范围');
  } else if (!$('#speechTarget').value.trim() && state.watch.bvid) {
    setSpeechScope('video');
    $('#speechTarget').value = state.watch.bvid;
  }
}
function goSpeechFor(mid) {
  const bvid = state.watch.bvid || '';
  state.pendingSpeech = { mid: String(mid), bvid, upMid: bvid ? '' : String(mid) };
  navigate('#/speech');
}
function stopGlobalSpeechPoll() {
  if (state.speechJob.timer) {
    clearInterval(state.speechJob.timer);
    state.speechJob.timer = null;
  }
  state.speechJob.id = null;
}
function renderGlobalProgress(p) {
  const box = $('#speechResult');
  const done = Number(p.done) || 0;
  const total = Number(p.total) || 0;
  const pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
  const cur = p.current;
  const rows = (p.perVideo || []).slice().reverse().map((v) => {
    const hits = (v.matchedComments || 0) + (v.danmakuMatched || 0);
    const right = v.error ? `<span class="warn">${esc(v.error)}</span>`
      : v.rateLimited ? '<span class="warn">触发限流，已停止</span>'
      : hits > 0 ? `<b>${hits}</b> 条命中` : '0 命中';
    return `<div class="gprog-row"><span>《${esc(v.title || v.bvid)}》</span><span>${right}</span></div>`;
  }).join('');
  box.innerHTML = `
    <div class="panel gprog">
      <div class="gprog-head"><span>${esc(p.message || '正在全站大搜索…')}</span><button class="btn-ghost btn-mini" id="globalStopBtn">停止搜索</button></div>
      <div class="gprog-bar"><i style="width:${pct}%"></i></div>
      <div class="gprog-sub">${total ? `已完成 ${done} / ${total} 个候选视频` : '正在收集候选视频'}${cur ? ` · 当前：第 ${done + 1} 个《${esc(cur.title || cur.bvid)}》` : ''} · 每个视频约 30–60 秒</div>
      ${rows ? `<div class="gprog-list">${rows}</div>` : ''}
    </div>`;
}
async function startGlobalSpeech(mid) {
  const keyword = $('#speechTarget').value.trim();
  const limit = Number($('#speechLimit').value) || 10;
  const btn = $('#speechBtn');
  const box = $('#speechResult');
  const oldId = state.speechJob.id;
  stopGlobalSpeechPoll();
  if (oldId) {
    fetch('/api/speech/global/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: oldId }) }).catch(() => {});
  }
  btn.disabled = true;
  btn.textContent = '搜索中…';
  box.innerHTML = '<div class="speech-loading"><span class="pulse"></span>正在启动全站大搜索…</div>';
  try {
    const j = await api('/api/speech/global', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mid, keyword, limit }),
    });
    const jobId = j.id;
    state.speechJob.id = jobId;
    renderGlobalProgress({ message: '正在收集候选视频…', done: 0, total: 0, perVideo: [] });
    state.speechJob.timer = setInterval(async () => {
      if (state.speechJob.id !== jobId) return;
      try {
        const st = await api('/api/speech/global/status?id=' + encodeURIComponent(jobId));
        if (state.speechJob.id !== jobId) return;
        if (st.state === 'running') {
          renderGlobalProgress(st.progress || {});
          return;
        }
        stopGlobalSpeechPoll();
        btn.disabled = false;
        btn.textContent = '开始全站大搜索';
        if (st.state === 'done' && st.result) renderSpeech(st.result);
        else box.innerHTML = `<div class="empty-block"><b>全站大搜索失败</b>${esc(st.error || '未知错误')}</div>`;
      } catch (e) {
        stopGlobalSpeechPoll();
        btn.disabled = false;
        btn.textContent = '开始全站大搜索';
        box.innerHTML = `<div class="empty-block"><b>全站大搜索失败</b>${esc(e.message || '网络异常')}</div>`;
      }
    }, 1500);
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '开始全站大搜索';
    box.innerHTML = `<div class="empty-block"><b>启动失败</b>${esc(e.message || '未知错误')}</div>`;
  }
}
async function runSpeech() {
  const mid = $('#speechMid').value.trim();
  if (!/^\d{1,17}$/.test(mid)) { toast('请输入正确的目标账号 UID'); $('#speechMid').focus(); return; }
  const scope = state.speechScope;
  if (scope === 'global') {
    startGlobalSpeech(mid);
    return;
  }
  stopGlobalSpeechPoll();
  let qs = `mid=${encodeURIComponent(mid)}`;
  let scopeDesc = '';
  if (scope === 'video') {
    const m = $('#speechTarget').value.trim().match(/BV[0-9A-Za-z]{10}/);
    if (!m) { toast('请输入正确的视频 BV 号或链接'); $('#speechTarget').focus(); return; }
    qs += `&bvid=${encodeURIComponent(m[0])}`;
    scopeDesc = `视频 ${m[0]}`;
  } else {
    const m = $('#speechTarget').value.trim().match(/\d{2,17}/);
    if (!m) { toast('请输入正确的 UP 主 UID 或空间链接'); $('#speechTarget').focus(); return; }
    qs += `&upMid=${encodeURIComponent(m[0])}&limit=${encodeURIComponent($('#speechLimit').value)}`;
    scopeDesc = `UP 主 ${m[0]} 的近期投稿`;
  }
  const btn = $('#speechBtn');
  const box = $('#speechResult');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  box.innerHTML = `<div class="speech-loading"><span class="pulse"></span>正在扫描 ${esc(scopeDesc)} 的评论区和弹幕池并筛选该账号发言…<span class="step-hint">评论多的视频可能需要几十秒</span></div>`;
  try {
    const data = await api(`/api/speech?${qs}`);
    renderSpeech(data.result);
  } catch (e) {
    box.innerHTML = `<div class="empty-block"><b>汇总失败</b>${esc(e.message || '未知错误')}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '开始汇总';
  }
}
function renderSpeech(res) {
  const box = $('#speechResult');
  const s = res.stats;
  const t = res.target;
  const items = res.items || [];
  const scopeLine = res.scope.type === 'global'
    ? `全站大搜索${res.scope.keyword ? `（关键词「${esc(res.scope.keyword)}」）` : '（全站排行榜 + 热门）'} · 候选 ${res.scope.candidatesTotal || (res.scope.videos || []).length} 个视频${res.scope.stopped ? ' · 已手动停止' : ''}`
    : res.scope.type === 'up'
      ? `UP 主「${esc(res.scope.up ? res.scope.up.name : '')}」的 ${res.scope.videos.length} 个近期投稿`
      : `视频《${esc((res.scope.videos[0] || {}).title || '')}》`;
  const globalVideos = res.scope.type === 'global' && (res.scope.videos || []).length
    ? `<details class="gdetails"><summary>查看已扫描的 ${res.scope.videos.length} 个候选视频</summary><div class="gprog-list">${res.scope.videos.map((v) => `<div class="gprog-row"><span>《${esc(v.title || v.bvid)}》${v.source ? ` · ${esc(v.source)}` : ''}${v.error ? ' · ' + esc(v.error) : ''}${v.rateLimited ? ' · 被限流跳过' : ''}</span><span>${v.matched ? `<b>${v.matched}</b> 条命中` : '0 命中'}</span></div>`).join('')}</div></details>`
    : '';
  const badgeOf = (it) => (it.type === 'danmaku' ? ['弹幕', 'danmaku'] : it.type === 'subComment' ? ['楼中楼回复', 'subcomment'] : ['评论', 'comment']);
  const rows = items.map((it) => {
    const [label, cls] = badgeOf(it);
    const url = it.type === 'danmaku'
      ? `https://www.bilibili.com/video/${esc(it.bvid)}`
      : `https://www.bilibili.com/video/${esc(it.bvid)}#reply${esc(it.rpid)}`;
    return `
      <div class="speech-item">
        <div class="speech-item-head">
          <span class="speech-badge ${cls}">${label}</span>
          <span>${fmtDate(it.ctime)}</span>
          <a class="speech-video" href="https://www.bilibili.com/video/${esc(it.bvid)}" target="_blank" rel="noopener" title="${esc(it.title)}">《${esc(it.title)}》</a>
          ${it.type === 'danmaku' ? `<span class="mono">${fmtTime(it.progress)}</span>` : ''}
          <a class="speech-origin" href="${url}" target="_blank" rel="noopener">原处 ↗</a>
        </div>
        <div class="speech-text">${esc(it.text)}</div>
      </div>`;
  }).join('');
  box.innerHTML = `
    <div class="speech-summary">
      <div class="speech-summary-main">找到 <b>${res.itemsTotal}</b> 条 <b>${esc(t.name)}</b>（UID ${t.mid}）的公开发言：弹幕 <b>${s.danmakuMatched}</b> 条，评论 <b>${s.matchedComments}</b> 条（含楼中楼）。</div>
      <div class="speech-summary-sub">范围：${scopeLine} · 共扫描主评论 ${s.topComments} 条、楼中楼 ${s.subScanned} 条、弹幕 ${s.danmakuScanned} 条 · 耗时 ${(s.elapsedMs / 1000).toFixed(1)}s${s.rateLimited ? ' · <span class="warn">触发B站限流，结果不完整，请等 1–2 分钟后重试</span>' : ''}${s.truncated ? ' · <span class="warn">部分视频评论过多已截断或提前停止</span>' : ''}${s.errors ? ` · <span class="warn">有 ${s.errors} 次请求失败</span>` : ''}</div>
      ${globalVideos}
    </div>
    ${items.length
      ? `<div class="speech-list">${rows}</div>`
      : '<div class="empty-block"><b>没有找到该账号的发言</b>在所选范围内，评论区（主评论 + 楼中楼）和弹幕池里都没有出现这个 UID 的发言。</div>'}
    ${res.itemsTotal > items.length ? `<div class="match-summary">仅展示最新 ${items.length} 条（共 ${res.itemsTotal} 条）。</div>` : ''}`;
}

// ---------- 关注动态 ----------
function dynCardHtml(it) {
  const pics = (it.pics || []).length
    ? `<div class="dyn-pics">${it.pics.map((src) => `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(src)}" alt="" />`).join('')}</div>`
    : '';
  const arch = it.archive
    ? `<div class="dyn-arch" data-bvid="${esc(it.archive.bvid)}">
        ${it.archive.pic ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(it.archive.pic)}" alt="" />` : '<div class="dyn-arch-img-empty"></div>'}
        <div class="dyn-arch-info">
          <div class="dyn-arch-title">${esc(it.archive.title)}</div>
          ${it.archive.desc ? `<div class="dyn-arch-desc">${esc(it.archive.desc)}</div>` : ''}
          <div class="rel-meta">${it.archive.durationText ? `<span>${esc(it.archive.durationText)}</span>` : ''}${it.archive.play ? `<span>${esc(it.archive.play)} 播放</span>` : ''}</div>
        </div>
      </div>`
    : '';
  const typeTag = it.type === 'DYNAMIC_TYPE_AV' ? '投稿视频' : it.type === 'DYNAMIC_TYPE_FORWARD' ? '转发动态' : it.type === 'DYNAMIC_TYPE_DRAW' ? '图文' : it.type === 'DYNAMIC_TYPE_WORD' ? '动态' : '';
  return `
    <article class="dyn-card">
      <div class="dyn-head">
        <img class="dyn-ava" referrerpolicy="no-referrer" src="${esc(it.author.face)}" alt="" data-space-mid="${it.author.mid}" style="cursor:pointer" />
        <div class="dyn-who">
          <div class="dyn-name" data-space-mid="${it.author.mid}">${esc(it.author.name)}${typeTag ? `<span class="tag" style="margin-left:6px;height:19px;font-size:11px">${typeTag}</span>` : ''}</div>
          <div class="dyn-time">${esc(it.pubText || fmtAgo(it.pubTs))}</div>
        </div>
      </div>
      ${it.text ? `<div class="dyn-text">${esc(it.text)}</div>` : ''}
      ${pics}
      ${arch}
      <div class="dyn-stat"><span>👍 ${fmtNum(it.stat.like)}</span><span>💬 ${fmtNum(it.stat.comment)}</span><span>↗ ${fmtNum(it.stat.forward)}</span></div>
    </article>`;
}
async function loadDynamic(force) {
  const d = state.dynamic;
  if (d.loading) return;
  if (!state.me || !state.me.isLogin) {
    d.loaded = false;
    $('#dynamicList').innerHTML = `<div class="my-login-tip"><h3>登录后查看关注动态</h3><p>扫码登录 B 站后，这里会显示你关注的 UP 主最新动态</p><button class="btn-primary" data-open-login>登录 B 站</button></div>`;
    $('#dynamicMore').classList.add('hidden');
    return;
  }
  if (!force && d.loaded && !d.offset) return;
  d.loading = true;
  const btn = $('#dynamicMore');
  btn.disabled = true;
  if (force) {
    d.items = []; d.offset = ''; d.hasMore = true;
    $('#dynamicList').innerHTML = '<div class="loading-block">正在加载关注动态…</div>';
  } else {
    btn.textContent = '加载中…';
  }
  try {
    const j = await api('/api/dynamic?offset=' + encodeURIComponent(force ? '' : d.offset || ''));
    d.items = force ? j.items : d.items.concat(j.items);
    d.offset = j.offset || '';
    d.hasMore = Boolean(j.hasMore);
    d.loaded = true;
    $('#dynamicList').innerHTML = d.items.length
      ? d.items.map(dynCardHtml).join('')
      : '<div class="empty-block"><b>暂时没有关注动态</b>去首页关注几个喜欢的 UP 主吧</div>';
    btn.classList.toggle('hidden', !d.hasMore || !d.items.length);
  } catch (e) {
    if (force) $('#dynamicList').innerHTML = `<div class="empty-block"><b>动态加载失败</b>${esc(e.message)}</div>`;
    else toast('加载失败：' + e.message);
  } finally {
    d.loading = false;
    btn.disabled = false;
    btn.textContent = '加载更多动态';
  }
}

// ---------- 个人中心 ----------
function enterMy() {
  const me = state.me;
  if (!me || !me.isLogin) {
    $('#myHead').classList.add('hidden');
    $('#myTabs').classList.add('hidden');
    $('#myPanel').innerHTML = `<div class="my-login-tip"><h3>登录 B 站后查看个人中心</h3><p>历史记录、收藏夹、关注列表、稍后再看都会显示在这里</p><button class="btn-primary" data-open-login>登录 B 站</button></div>`;
    return;
  }
  $('#myHead').classList.remove('hidden');
  $('#myTabs').classList.remove('hidden');
  $('#myHead').innerHTML = `
    <img class="my-ava" referrerpolicy="no-referrer" src="${esc(me.face)}" alt="" />
    <div>
      <div class="my-name">${esc(me.uname)}${me.level ? `<span class="lv">Lv${me.level}</span>` : ''}${me.vip ? '<span class="tag">大会员</span>' : ''}</div>
      <div class="my-uid">UID ${esc(me.mid)}</div>
    </div>
    ${me.coin != null ? `<div class="my-coin">硬币 <b>${me.coin}</b></div>` : ''}`;
  if (state.my.reload) {
    state.my.fav.current = null;
    state.my.fav.folders = null;
    state.my.history = { list: [], cursor: null };
    state.my.followings = { list: [], page: 0, total: 0 };
    state.my.toview = { list: [] };
    state.my.reload = false;
  }
  renderMyTabs();
  loadMyTab(state.my.tab, true);
}
function renderMyTabs() {
  $$('#myTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.my === state.my.tab));
}
function loadMyTab(tab, force) {
  state.my.tab = tab;
  renderMyTabs();
  const box = $('#myPanel');
  if (tab === 'history') {
    if (force || !state.my.history.list.length) loadHistory(true);
    else renderHistory();
  } else if (tab === 'fav') {
    if (state.my.fav.current) loadFavContent(state.my.fav.current, true);
    else if (force || !state.my.fav.folders) loadFavFolders();
    else renderFavFolders();
  } else if (tab === 'followings') {
    if (force || !state.my.followings.list.length) loadFollowings(true);
    else renderFollowings();
  } else if (tab === 'toview') {
    loadToview();
  }
  if (box.scrollIntoView) { /* 保持位置 */ }
}
function rowCardHtml(it) {
  const dur = it.duration ? fmtDuration(it.duration) : '';
  const pct = it.duration && it.progress ? Math.min(100, Math.round(it.progress / it.duration * 100)) : 0;
  return `
    <div class="row-card" data-bvid="${esc(it.bvid)}">
      <div class="row-cover">${it.pic ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(it.pic)}" alt="" />` : ''}${dur ? `<span class="vdur">${dur}</span>` : ''}</div>
      <div class="row-info">
        <div class="row-title">${esc(it.title)}</div>
        <div class="row-meta">
          ${it.author ? `<span>UP ${esc(it.author)}</span>` : ''}
          ${it.viewAt ? `<span>${fmtAgo(it.viewAt)}</span>` : ''}
          ${it.progress ? `<span>看到 ${fmtTime(it.progress)}</span>` : ''}
          ${it.device ? `<span>${esc(it.device)}</span>` : ''}
        </div>
        ${it.duration ? `<div class="progress-bar"><i style="width:${pct || 100}%"></i></div>` : ''}
      </div>
    </div>`;
}
async function loadHistory(reset) {
  const h = state.my.history;
  const box = $('#myPanel');
  if (reset) {
    h.list = []; h.cursor = null;
    box.innerHTML = '<div class="loading-block">正在加载历史记录…</div>';
  } else {
    const btn = $('#myHistoryMore');
    if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
  }
  const c = h.cursor || { max: 0, viewAt: 0, business: 'archive' };
  try {
    const j = await api(`/api/history?max=${encodeURIComponent(c.max)}&viewAt=${encodeURIComponent(c.viewAt)}&business=${encodeURIComponent(c.business)}`);
    h.list = reset ? j.list : h.list.concat(j.list);
    h.cursor = j.cursor;
    renderHistory(reset);
  } catch (e) {
    if (reset) box.innerHTML = `<div class="empty-block"><b>历史记录加载失败</b>${esc(e.message)}</div>`;
    else toast('加载失败：' + e.message);
  }
}
function renderHistory(reset) {
  const h = state.my.history;
  const box = $('#myPanel');
  if (!h.list.length) {
    box.innerHTML = '<div class="empty-block"><b>还没有观看历史</b>看几个视频后这里会出现你的足迹</div>';
    return;
  }
  const more = h.cursor && (h.cursor.max || h.cursor.viewAt)
    ? '<div class="more-wrap"><button id="myHistoryMore" class="btn-ghost">加载更多</button></div>'
    : '';
  box.innerHTML = `<div class="list-rows">${h.list.map(rowCardHtml).join('')}</div>${more}`;
}
async function loadFavFolders() {
  const f = state.my.fav;
  const box = $('#myPanel');
  if (!f.folders) box.innerHTML = '<div class="loading-block">正在加载收藏夹…</div>';
  try {
    const j = await api('/api/fav/folders');
    f.folders = j.list || [];
    renderFavFolders();
  } catch (e) {
    box.innerHTML = `<div class="empty-block"><b>收藏夹加载失败</b>${esc(e.message)}</div>`;
  }
}
function renderFavFolders() {
  const list = state.my.fav.folders || [];
  $('#myPanel').innerHTML = list.length
    ? `<div class="folder-grid">${list.map((x) => `
        <button class="folder-card" data-folder="${x.id}" data-folder-title="${esc(x.title)}">
          <span class="folder-ico">★</span>
          <span><div class="folder-title">${esc(x.title)}</div><div class="folder-meta">${x.mediaCount} 个视频</div></span>
        </button>`).join('')}</div>`
    : '<div class="empty-block"><b>还没有收藏夹</b>去收藏几个喜欢的视频吧</div>';
}
async function loadFavContent(mediaId, reset) {
  const f = state.my.fav;
  const box = $('#myPanel');
  if (reset) {
    f.content = []; f.pn = 1;
    box.innerHTML = '<div class="loading-block">正在加载收藏夹内容…</div>';
  }
  try {
    const j = await api(`/api/fav/content?mediaId=${encodeURIComponent(mediaId)}&pn=${reset ? 1 : f.pn + 1}`);
    f.content = reset ? j.medias : f.content.concat(j.medias);
    if (!reset) f.pn += 1;
    f.hasMore = Boolean(j.hasMore);
    if (j.info && j.info.title) f.currentTitle = j.info.title;
    renderFavContent();
  } catch (e) {
    if (reset) box.innerHTML = `<div class="empty-block"><b>加载失败</b>${esc(e.message)}</div>`;
    else toast('加载失败：' + e.message);
  }
}
function renderFavContent() {
  const f = state.my.fav;
  const head = `<div class="fav-back"><button class="btn-ghost" id="favBack">← 返回收藏夹</button><b>${esc(f.currentTitle || '')}</b><span class="hint">已加载 ${f.content.length} 个视频</span></div>`;
  const grid = f.content.length
    ? `<div class="video-grid">${f.content.map(vcardHtml).join('')}</div>`
    : '<div class="empty-block"><b>这个收藏夹是空的</b></div>';
  const more = f.hasMore ? '<div class="more-wrap"><button id="favMore" class="btn-ghost">加载更多</button></div>' : '';
  $('#myPanel').innerHTML = head + grid + more;
}
async function loadFollowings(reset) {
  const f = state.my.followings;
  const box = $('#myPanel');
  if (reset) {
    f.list = []; f.page = 0; f.total = 0;
    box.innerHTML = '<div class="loading-block">正在加载关注列表…</div>';
  }
  try {
    const j = await api('/api/followings?pn=' + (f.page + 1));
    f.list = reset ? j.list : f.list.concat(j.list);
    f.page += 1;
    f.total = j.total || f.total || 0;
    renderFollowings();
  } catch (e) {
    if (reset) box.innerHTML = `<div class="empty-block"><b>加载失败</b>${esc(e.message)}</div>`;
    else toast('加载失败：' + e.message);
  }
}
function renderFollowings() {
  const f = state.my.followings;
  if (!f.list.length) {
    $('#myPanel').innerHTML = '<div class="empty-block"><b>还没有关注任何 UP 主</b></div>';
    return;
  }
  const more = f.list.length < f.total ? '<div class="more-wrap"><button id="myFollowMore" class="btn-ghost">加载更多</button></div>' : '';
  $('#myPanel').innerHTML = `<div class="hint" style="margin-bottom:10px">共关注 ${f.total} 位 UP 主（已加载 ${f.list.length} 位）</div>
    <div class="follow-grid">${f.list.map((u) => `
      <div class="follow-card">
        <img class="u-ava" style="width:42px;height:42px;flex:0 0 42px" referrerpolicy="no-referrer" src="${esc(u.face)}" alt="" data-space-mid="${u.mid}" />
        <div class="u-main">
          <div class="u-name"><button data-space-mid="${u.mid}">${esc(u.uname)}</button></div>
          <div class="u-sign">${esc(u.sign || '这个人很神秘，什么都没有写')}</div>
          <div class="u-btns">
            <button class="btn-mini" data-space-mid="${u.mid}">TA 的空间</button>
            <button class="btn-mini" data-float-mid="${u.mid}" data-float-name="${esc(u.uname)}">看成分</button>
          </div>
        </div>
      </div>`).join('')}</div>${more}`;
}
async function loadToview() {
  const t = state.my.toview;
  const box = $('#myPanel');
  box.innerHTML = '<div class="loading-block">正在加载稍后再看…</div>';
  try {
    const j = await api('/api/toview');
    t.list = j.list || [];
    box.innerHTML = t.list.length
      ? `<div class="list-rows">${t.list.map(rowCardHtml).join('')}</div>`
      : '<div class="empty-block"><b>稍后再看是空的</b>在 B 站客户端或网页里点「稍后再看」的视频会出现在这里</div>';
  } catch (e) {
    box.innerHTML = `<div class="empty-block"><b>稍后再看加载失败</b>${esc(e.message)}</div>`;
  }
}

// ---------- UP 主空间 ----------
async function loadSpace(mid) {
  const sp = state.space;
  sp.mid = String(mid);
  sp.data = null;
  $('#spaceHead').innerHTML = '<div class="loading-block" style="padding:20px;width:100%">正在读取 UP 主空间…</div>';
  $('#spaceGrid').innerHTML = '';
  $('#spaceMore').classList.add('hidden');
  try {
    const j = await api('/api/space?mid=' + encodeURIComponent(mid));
    if (sp.mid !== String(mid)) return;
    sp.data = j.space;
    renderSpace();
  } catch (e) {
    if (sp.mid === String(mid)) $('#spaceHead').innerHTML = `<div class="empty-block" style="width:100%"><b>空间加载失败</b>${esc(e.message)}</div>`;
  }
}
function renderSpace() {
  const d = state.space.data;
  if (!d) return;
  const u = d.user;
  $('#spaceHead').innerHTML = `
    <img class="space-ava" referrerpolicy="no-referrer" src="${esc(u.face || '')}" alt="" />
    <div class="space-main">
      <div class="space-name">${esc(u.name || '')}${u.level ? `<span class="lv">Lv${u.level}</span>` : ''}<span class="tag">${d.uidType === 'uid16' ? '16位新 UID' : '短 UID 老账号'}</span></div>
      <div class="space-uid">UID ${esc(u.mid)}</div>
      <div class="space-sign">${esc(u.sign || '这个人很神秘，什么都没有写')}</div>
      <div class="space-stats">
        <span><b>${fmtNum(u.fans)}</b><span>粉丝</span></span>
        <span><b>${fmtNum(u.following)}</b><span>关注</span></span>
        <span><b>${fmtNum(u.archiveCount)}</b><span>投稿</span></span>
        <span><b>${fmtNum(u.likeNum)}</b><span>获赞</span></span>
      </div>
    </div>
    <div class="space-btns">
      <button class="act-btn ${d.followed ? 'active' : ''}" id="spaceFollowBtn" data-mid="${u.mid}" data-followed="${d.followed ? '1' : '0'}">${d.followed ? '已关注' : '＋ 关注'}</button>
      <button class="btn-mini" data-space-float="${u.mid}" data-space-name="${esc(u.name || '')}">看 TA 的成分</button>
      <button class="btn-mini" data-space-speech="${u.mid}">汇总 TA 的公开发言</button>
      <a class="btn-mini" href="${esc(d.homeUrl)}" target="_blank" rel="noopener">B站空间 ↗</a>
    </div>`;
  const videos = d.videos || [];
  $('#spaceGrid').innerHTML = videos.length
    ? videos.map(vcardHtml).join('')
    : '<div class="empty-block"><b>暂无公开投稿</b>这个 UP 主还没有公开视频</div>';
}

// ---------- 事件绑定 ----------
function bindEvents() {
  window.addEventListener('hashchange', route);

  // 侧栏导航
  $$('.side-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.dataset.view;
      if (v === 'home') navigate('#/home');
      else if (v === 'watch') {
        if (state.watch.bvid) navigate('#/watch/' + state.watch.bvid);
        else { toast('先到首页或搜索里选一个视频，再来看当前视频广场'); }
      } else if (v === 'search') {
        const inp = $('#globalSearch');
        inp.focus();
        if (state.search.kw) navigate('#/search/' + encodeURIComponent(state.search.kw));
        else toast('在顶部输入关键词后回车搜索');
      } else if (v === 'dynamic') navigate('#/dynamic');
      else if (v === 'my') navigate('#/my');
      else if (v === 'speech') navigate('#/speech');
    });
  });

  // 顶部搜索
  const startSearch = () => {
    const kw = $('#globalSearch').value.trim();
    if (!kw) { toast('请输入搜索关键词'); return; }
    navigate('#/search/' + encodeURIComponent(kw));
  };
  $('#globalSearchBtn').addEventListener('click', startSearch);
  $('#globalSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') startSearch(); });

  // 登录 / 退出 / 个人中心
  $('#topUser').addEventListener('click', async (e) => {
    if (e.target.closest('#loginBtn')) { openLogin(); return; }
    if (e.target.closest('.user-ava') || e.target.closest('.user-name')) { navigate('#/my'); return; }
    if (e.target.closest('#logoutBtn')) {
      try {
        await api('/api/logout', { method: 'POST' });
        state.me = { isLogin: false };
        renderUserArea();
        toast('已退出 B 站登录');
        if (state.view === 'my' || state.view === 'dynamic') route();
        if (state.view === 'watch') { refreshWatchActions(); renderCommentHint(); }
        if (state.view === 'space') loadSpace(state.space.mid);
      } catch (err) { toast('退出失败：' + err.message); }
    }
  });
  $('#loginClose').addEventListener('click', closeLogin);
  $('#webLoginBtn').addEventListener('click', startWebLogin);
  $('#qrRefresh').addEventListener('click', newLoginQr);
  $('#loginModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeLogin(); });

  // 首页 / 搜索卡片点击与加载更多
  const cardClick = (e) => {
    const card = e.target.closest('.vcard');
    if (card && card.dataset.bvid) navigate('#/watch/' + card.dataset.bvid);
  };
  $('#homeGrid').addEventListener('click', cardClick);
  $('#homeMore').addEventListener('click', () => loadHome(true));
  $('#homeRefresh').addEventListener('click', () => loadHome(false, true));
  $('#homeTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (b && b.dataset.home !== state.home.mode) setHomeMode(b.dataset.home);
  });
  $('#rankRid').addEventListener('change', (e) => setHomeMode('ranking', Number(e.target.value)));
  $('#searchGrid').addEventListener('click', (e) => {
    const sp = e.target.closest('[data-space-mid]');
    if (sp) { navigate('#/space/' + sp.dataset.spaceMid); return; }
    const fl = e.target.closest('[data-float-mid]');
    if (fl) { openFloatForMid(Number(fl.dataset.floatMid), fl.dataset.floatName || '', '来自搜索结果'); return; }
    cardClick(e);
  });
  $('#searchType').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b || b.dataset.type === state.search.type) return;
    state.search.type = b.dataset.type;
    $$('#searchType .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.type === state.search.type));
    if (state.search.kw) doSearch(state.search.kw);
  });
  $('#searchMore').addEventListener('click', () => { if (state.search.kw) doSearch(state.search.kw, true); });

  // 观看页：播放器事件
  const video = $('#videoEl');
  video.addEventListener('canplay', () => playerMsg(''));
  video.addEventListener('playing', () => playerMsg(''));
  video.addEventListener('error', () => {
    if (state.watch.bvid && video.getAttribute('src')) playerMsg('视频加载失败：可能是 CDN 节点受限或网络波动，切换视频或稍后重试');
  });
  $('#dmToggle').addEventListener('change', (e) => {
    state.watch.dmOn = e.target.checked;
    $('#dmLayer').classList.toggle('hidden', !state.watch.dmOn);
  });

  // 观看页：UP 主成分 / 空间 / 分P / 互动 / 相关推荐 / 清晰度 / 发弹幕 / 发评论
  $('#watchOwner').addEventListener('click', (e) => {
    const sp = e.target.closest('[data-owner-space]');
    if (sp) { navigate('#/space/' + sp.dataset.ownerSpace); return; }
    const b = e.target.closest('[data-owner-mid]');
    if (b) openFloatForMid(Number(b.dataset.ownerMid), b.dataset.ownerName, '来自当前视频的 UP 主');
  });
  $('#watchActions').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || !state.watch.video) return;
    if (!state.me || !state.me.isLogin) { openLogin(); return; }
    const act = btn.dataset.act;
    const v = state.watch.video;
    const bvid = state.watch.bvid;
    const mid = v.owner && v.owner.mid;
    if (act === 'like') {
      const target = !state.watch.actions.liked;
      try {
        await api('/api/like', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bvid, on: target }) });
        state.watch.actions.liked = target;
        renderWatchActions();
        toast(target ? '已点赞' : '已取消点赞');
      } catch (err) { toast('操作失败：' + err.message); }
    } else if (act === 'coin') {
      if (state.watch.actions.coined > 0) { toast('已经给这个视频投过币了'); return; }
      try {
        await api('/api/coin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bvid, multiply: 1 }) });
        state.watch.actions.coined = 1;
        renderWatchActions();
        toast('投币成功（-1 硬币）');
      } catch (err) { toast('投币失败：' + err.message); }
    } else if (act === 'fav') {
      openFavModal();
    } else if (act === 'follow') {
      if (!mid) return;
      const target = !state.watch.actions.followed;
      try {
        await api('/api/follow', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mid, on: target }) });
        state.watch.actions.followed = target;
        renderWatchActions();
        toast(target ? `已关注 ${v.owner.name}` : '已取消关注');
      } catch (err) { toast('操作失败：' + err.message); }
    }
  });
  $('#pagesRow').addEventListener('click', (e) => {
    const b = e.target.closest('.page-chip');
    if (b) switchPage(Number(b.dataset.cid));
  });
  $('#relatedList').addEventListener('click', (e) => {
    const it = e.target.closest('.rel-item[data-bvid]');
    if (it) navigate('#/watch/' + it.dataset.bvid);
  });
  bindPlayerControls();
  const sendDanmakuNow = async () => {
    if (!state.me || !state.me.isLogin) { openLogin(); return; }
    const inp = $('#dmSendInput');
    const msg = inp.value.trim();
    if (!msg) { toast('请输入弹幕内容'); inp.focus(); return; }
    if (!state.watch.bvid || !state.watch.cid) { toast('还没有加载视频'); return; }
    const btn = $('#dmSendBtn');
    btn.disabled = true;
    try {
      await api('/api/danmaku/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bvid: state.watch.bvid, cid: state.watch.cid, msg, progress: Math.round(($('#videoEl').currentTime || 0) * 1000) }),
      });
      inp.value = '';
      toast('弹幕已发送');
    } catch (err) {
      toast('弹幕发送失败：' + err.message);
    } finally {
      btn.disabled = false;
    }
  };
  $('#dmSendBtn').addEventListener('click', sendDanmakuNow);
  $('#dmSendInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDanmakuNow(); });
  $('#commentSend').addEventListener('click', async () => {
    if (!state.me || !state.me.isLogin) { openLogin(); return; }
    const inp = $('#commentInput');
    const msg = inp.value.trim();
    if (!msg) { toast('请输入评论内容'); inp.focus(); return; }
    if (!state.watch.bvid) { toast('还没有打开视频'); return; }
    const btn = $('#commentSend');
    btn.disabled = true;
    try {
      await api('/api/comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bvid: state.watch.bvid, message: msg }),
      });
      inp.value = '';
      toast('评论已发布');
      loadComments(true);
      if (state.watch.video) state.watch.video.stat.reply = (state.watch.video.stat.reply || 0) + 1;
    } catch (err) {
      toast('评论发布失败：' + err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('#commentInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') $('#commentSend').click();
  });

  // 观看页：Tab
  $('#watchTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (b) setWatchTab(b.dataset.tab);
  });
  $('#loadMoreComments').addEventListener('click', () => loadComments(false));
  // 评论：点名字 / 头像 / 查看成分 / 展开回复
  $('#commentList').addEventListener('click', (e) => {
    if (e.target.id === 'retryComments') { loadComments(true); return; }
    const more = e.target.closest('.c-more');
    if (more) {
      const box = more.closest('.c-replies');
      expandReplies(more.dataset.root, box, Number(more.dataset.count) || 0);
      return;
    }
    const who = e.target.closest('[data-mid]');
    if (who) openFloatForMid(Number(who.dataset.mid), who.dataset.name || '', '来自评论区');
  });
  // 弹幕筛选与弹幕列表点击
  $('#dmFilterInput').addEventListener('input', renderDanmakuTab);
  const plazaClick = (e) => {
    const row = e.target.closest('.plaza-row[data-idx]');
    if (!row) return;
    const dm = state.watch.dmList[Number(row.dataset.idx)];
    if (dm) openFloatForDanmaku(dm);
  };
  $('#plazaFeed').addEventListener('click', plazaClick);
  $('#watchDanmakuList').addEventListener('click', plazaClick);

  // 浮窗控制
  $('#fwClose').addEventListener('click', closeFloat);
  $('#fwMin').addEventListener('click', () => {
    const w = $('#floatWidget');
    w.classList.toggle('minimized');
    $('#fwMin').textContent = w.classList.contains('minimized') ? '+' : '–';
  });
  $('#fwToggle').addEventListener('click', () => {
    openFloat();
    if (!$('#fwBody').innerHTML.trim()) {
      $('#fwTitle').textContent = '成分浮窗';
      $('#fwBody').innerHTML = '<div class="fw-hint">点击画面上飘过的弹幕、弹幕广场里的任意一条，或评论区里的用户，就能在这里查看 TA 的成分卡片。</div>';
    }
  });
  $('#fwBody').addEventListener('click', (e) => {
    const sp = e.target.closest('#fwSpaceBtn');
    if (sp) {
      const mid = sp.dataset.mid;
      if (state.float.open) closeFloat();
      navigate('#/space/' + mid);
      return;
    }
    const btn = e.target.closest('#fwSpeechBtn');
    if (btn) {
      const mid = btn.dataset.mid;
      if (state.float.open) closeFloat();
      goSpeechFor(mid);
    }
  });

  // 收藏夹选择弹窗
  $('#favClose').addEventListener('click', () => $('#favModal').classList.add('hidden'));
  $('#favModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) $('#favModal').classList.add('hidden'); });
  $('#favFoldersRefresh').addEventListener('click', openFavModal);
  $('#favList').addEventListener('click', (e) => {
    const item = e.target.closest('.fav-item');
    if (item) doFavTo(item);
  });

  // 关注动态
  $('#dynamicRefresh').addEventListener('click', () => loadDynamic(true));
  $('#dynamicMore').addEventListener('click', () => loadDynamic(false));
  $('#dynamicList').addEventListener('click', (e) => {
    if (e.target.closest('[data-open-login]')) { openLogin(); return; }
    const sp = e.target.closest('[data-space-mid]');
    if (sp) { navigate('#/space/' + sp.dataset.spaceMid); return; }
    const ar = e.target.closest('[data-bvid]');
    if (ar) navigate('#/watch/' + ar.dataset.bvid);
  });

  // 个人中心
  $('#myTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (b && b.dataset.my !== state.my.tab) {
      state.my.tab = b.dataset.my;
      loadMyTab(state.my.tab, false);
    }
  });
  $('#myPanel').addEventListener('click', (e) => {
    if (e.target.closest('[data-open-login]')) { openLogin(); return; }
    if (e.target.closest('#favBack')) {
      state.my.fav.current = null;
      renderFavFolders();
      return;
    }
    if (e.target.closest('#favMore')) {
      loadFavContent(state.my.fav.current, false);
      return;
    }
    if (e.target.closest('#myHistoryMore')) { loadHistory(false); return; }
    if (e.target.closest('#myFollowMore')) { loadFollowings(false); return; }
    const folder = e.target.closest('.folder-card');
    if (folder) {
      state.my.fav.current = Number(folder.dataset.folder);
      state.my.fav.currentTitle = folder.dataset.folderTitle || '';
      loadFavContent(state.my.fav.current, true);
      return;
    }
    const sp = e.target.closest('[data-space-mid]');
    if (sp) { navigate('#/space/' + sp.dataset.spaceMid); return; }
    const fl = e.target.closest('[data-float-mid]');
    if (fl) { openFloatForMid(Number(fl.dataset.floatMid), fl.dataset.floatName || '', '来自关注列表'); return; }
    const row = e.target.closest('[data-bvid]');
    if (row) navigate('#/watch/' + row.dataset.bvid);
  });

  // UP 主空间
  $('#spaceHead').addEventListener('click', async (e) => {
    if (e.target.closest('[data-space-float]')) {
      openFloatForMid(Number(e.target.closest('[data-space-float]').dataset.spaceFloat),
        e.target.closest('[data-space-float]').dataset.spaceName || '', '来自 UP 主空间');
      return;
    }
    const sb = e.target.closest('[data-space-speech]');
    if (sb) {
      const mid = sb.dataset.spaceSpeech;
      state.pendingSpeech = { mid, bvid: '', upMid: mid };
      navigate('#/speech');
      return;
    }
    const fb = e.target.closest('#spaceFollowBtn');
    if (fb) {
      if (!state.me || !state.me.isLogin) { openLogin(); return; }
      const followed = fb.dataset.followed === '1';
      fb.disabled = true;
      try {
        await api('/api/follow', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mid: fb.dataset.mid, on: !followed }) });
        await loadSpace(state.space.mid);
        toast(!followed ? '关注成功' : '已取消关注');
      } catch (err) { toast('操作失败：' + err.message); fb.disabled = false; }
      return;
    }
  });
  $('#spaceGrid').addEventListener('click', (e) => {
    const card = e.target.closest('.vcard');
    if (card && card.dataset.bvid) navigate('#/watch/' + card.dataset.bvid);
  });

  // 发言汇总
  $('#speechScope').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (b) setSpeechScope(b.dataset.scope);
  });
  $('#speechBtn').addEventListener('click', runSpeech);
  $('#speechResult').addEventListener('click', async (e) => {
    if (e.target.id !== 'globalStopBtn') return;
    const id = state.speechJob.id;
    if (!id) return;
    e.target.disabled = true;
    e.target.textContent = '正在停止…';
    try {
      await api('/api/speech/global/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    } catch { /* ignore */ }
  });
  $('#speechTarget').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSpeech(); });
  $('#speechMid').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#speechTarget').focus(); });
}

// ---------- 初始化 ----------
async function init() {
  bindEvents();
  initFloatDrag();
  setSpeechScope('video');
  refreshMe();
  try {
    const h = await api('/api/health');
    state.llm = Boolean(h.llm);
    $('#sideAi').textContent = state.llm ? 'AI 解读：已配置' : 'AI 解读：未配置（可选）';
  } catch {
    $('#sideAi').textContent = 'AI 解读：服务检测失败';
  }
  if (!location.hash) {
    try { history.replaceState(null, '', '#/home'); } catch { location.hash = '#/home'; }
  }
  route();
  setTimeout(() => $('#globalSearch') && $('#globalSearch').focus(), 100);
}

init();
