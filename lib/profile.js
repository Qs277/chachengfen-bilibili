'use strict';

// 成分画像：聚合公开资料 + 规则画像 + 可选大模型解读（OpenAI 兼容接口）

const bili = require('./bili');

const profileCache = new Map();
const UID16_SPLIT = 2097152;

function fmtNum(n) {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

function fmtDate(tsSec) {
  if (!tsSec) return '';
  const d = new Date(tsSec * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function llmConfig() {
  const key = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '';
  const base = (process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.LLM_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  return { enabled: Boolean(key), key, base, model };
}

function uidTypeOf(mid) {
  if (mid >= 1e15) return 'uid16';
  return 'short';
}

async function buildProfile(mid) {
  const key = String(mid);
  if (profileCache.has(key)) return profileCache.get(key);
  if (!/^\d{1,17}$/.test(key)) throw new Error('UID 格式不正确');

  const user = await bili.getUserCard(mid, { throttleMs: 0 });
  if (!user) throw Object.assign(new Error('该账号不存在或已注销'), { status: 404 });
  const videos = await bili.getUserVideos(mid, 6);

  const uidType = uidTypeOf(user.mid);
  let regTs = null;
  if (uidType === 'uid16') regTs = Math.floor(user.mid / UID16_SPLIT);

  const tags = [];
  tags.push(`Lv${user.level}`);
  if (user.fans >= 1e6) tags.push('百万粉UP主');
  else if (user.fans >= 1e4) tags.push('万粉UP主');
  else if (user.fans >= 1e3) tags.push('千粉UP主');
  else if (user.fans >= 100) tags.push('百粉用户');
  else tags.push('普通用户');
  tags.push(user.archiveCount > 0 ? `投稿 ${user.archiveCount}` : '未投稿');
  if (user.likeNum >= 1e4) tags.push(`获赞 ${fmtNum(user.likeNum)}`);
  if (uidType === 'uid16') tags.push(regTs ? `注册于 ${new Date(regTs * 1000).getFullYear()}年` : '16位新UID');
  else tags.push('短UID老账号');

  const uidDesc = uidType === 'uid16'
    ? `16 位新 UID（约注册于 ${fmtDate(regTs)}）`
    : '短 UID 老账号';
  const parts = [];
  parts.push(`${user.name}（UID ${user.mid}），${uidDesc}，B站等级 Lv${user.level}，粉丝 ${fmtNum(user.fans)}、关注 ${fmtNum(user.following)}，累计投稿 ${user.archiveCount} 个视频、获赞 ${fmtNum(user.likeNum)}。`);
  if (user.sign) parts.push(`个人简介：「${user.sign}」。`);
  if (videos.length) parts.push(`最近投稿：《${videos[0].title}》${videos.length > 1 ? ` 等 ${videos.length} 条` : ''}。`);

  const profile = {
    user,
    uidType,
    regTs,
    homeUrl: `https://space.bilibili.com/${user.mid}`,
    tags,
    summary: parts.join(''),
    videos,
  };
  profileCache.set(key, profile);
  return profile;
}

async function aiSummarize(mid) {
  const cfg = llmConfig();
  if (!cfg.enabled) return { enabled: false, summary: null };

  const profile = await buildProfile(mid);
  const u = profile.user;
  const payload = {
    nickname: u.name,
    uid: String(u.mid),
    uid_type: profile.uidType === 'uid16' ? '16位新UID' : '短UID老账号',
    estimated_reg_date: profile.regTs ? fmtDate(profile.regTs) : '未知',
    level: u.level,
    signature: u.sign || '（空）',
    fans: u.fans,
    following: u.following,
    video_count: u.archiveCount,
    total_likes: u.likeNum,
    recent_video_titles: profile.videos.map(v => v.title),
    rule_tags: profile.tags,
  };

  const system = [
    '你是中文互联网公开资料整理助手，要根据给定的 B 站用户公开资料写一段客观、中性的“成分画像”。',
    '要求：1) 只依据提供的数据，不编造事实；2) 不推断政治立场、民族、宗教等敏感属性，不贬损、不贴负面标签；',
    '3) 可概括账号类型、活跃程度、内容领域（仅在投稿标题足以支持时），并指出显眼特征；',
    '4) 用中文写 100~160 字的一段话，结尾加「关键词：a / b / c」给 2~4 个中性关键词。',
  ].join('');

  try {
    const res = await fetch(`${cfg.base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.5,
        max_tokens: 400,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: JSON.stringify(payload, null, 2) },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { enabled: true, summary: null, error: `大模型接口返回 ${res.status}${body ? '：' + body.slice(0, 120) : ''}` };
    }
    const j = await res.json();
    const text = j?.choices?.[0]?.message?.content?.trim();
    if (!text) return { enabled: true, summary: null, error: '大模型返回内容为空' };
    return { enabled: true, summary: text };
  } catch (e) {
    return { enabled: true, summary: null, error: '调用大模型失败：' + (e.message || e) };
  }
}

module.exports = { buildProfile, aiSummarize, llmConfig, fmtNum };
