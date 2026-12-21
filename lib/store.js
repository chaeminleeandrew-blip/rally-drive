// RALLY DRIVE — Vercel Serverless API backed by Upstash Redis (Vercel Marketplace "Upstash for Redis", Free plan).
// No npm dependencies: talks to the Upstash REST API directly with the built-in fetch.
//
// Routes (all under /api):
//   GET  /api/load           -> { shop, leaderboard, player? }
//   GET  /api/me             -> { player, leaderboard }
//   POST /api/nickname       -> { nickname } => { player, leaderboard }
//   POST /api/match          -> { won, diff, max_rally, perfects, is_ranked, is_duel, opponent_id } => { player, leaderboard, reward }
//   POST /api/buy            -> { item_id } => { player }
//   POST /api/duel/enter     -> charges the 30 coin entry fee => { player }
//   POST /api/duel/matchmake -> finds a waiting opponent or opens a room => { duel, matched }
//   GET  /api/duel/poll?code=... -> { duel }
//   POST /api/duel/cancel    -> { code } => { ok: true }
//   POST /api/duel/create    -> opens a room with a 4-digit code => { duel }
//   POST /api/duel/join      -> { code } => { duel }
//   POST /api/duel/sync      -> { code, score, best_rally, finished } => { duel }
//   GET  /api/health         -> { ok, db }
//
// The web client identifies a player with the X-User-Id header (a persistent UUID kept in localStorage).

const crypto = require('crypto');

const SHOP_ITEMS = [
  // Rackets
  { id: 'racket_red', type: 'racket', name: '클래식 레드', price: 0, color: '#ef4444', perk: '기본 밸런스', stat: { power: 1.0, spin: 1.0, stam: 1.0 } },
  { id: 'racket_carbon', type: 'racket', name: '카본 블랙', price: 120, color: '#1e293b', perk: '스매시 파워 +8%', stat: { power: 1.08, spin: 1.0, stam: 1.0 } },
  { id: 'racket_neon', type: 'racket', name: '네온 퍼플', price: 220, color: '#a855f7', perk: '톱스핀/횡회전 +12%', stat: { power: 1.02, spin: 1.12, stam: 1.0 } },
  { id: 'racket_gold', type: 'racket', name: '챔피언 골드', price: 380, color: '#f59e0b', perk: '스태미나 회복 +20%', stat: { power: 1.05, spin: 1.05, stam: 1.2 } },
  { id: 'racket_gm', type: 'racket', name: '👑 GM 레전드', price: 0, gmOnly: true, color: '#ffd426', perk: 'GM 전용 · 파워+150% 회전+180% 무한스태미나', stat: { power: 2.50, spin: 2.80, stam: 3.50 } },
  // Balls
  { id: 'ball_white', type: 'ball', name: '3성 화이트', price: 0, color: '#ffffff', perk: '기본 공인구' },
  { id: 'ball_cyan', type: 'ball', name: '네온 시안', price: 90, color: '#38bdf8', perk: '시원한 시안 잔상' },
  { id: 'ball_gold', type: 'ball', name: '골든 스타', price: 180, color: '#ffd426', perk: '황금빛 궤적' },
  { id: 'ball_fire', type: 'ball', name: '파이어볼', price: 300, color: '#ff4d5e', perk: '불꽃 스파크 궤적' },
  // Tables
  { id: 'table_blue', type: 'table', name: '프로 코발트', price: 0, top: '#114bc4', bot: '#2979ff', side: '#082463', perk: '기본 아레나' },
  { id: 'table_green', type: 'table', name: '에메랄드 마스터', price: 150, top: '#065f46', bot: '#10b981', side: '#064e3b', perk: '클래식 그린 코트' },
  { id: 'table_dark', type: 'table', name: '미드나잇 골드', price: 280, top: '#18181b', bot: '#3f3f46', side: '#09090b', perk: '블랙 코트' },
  { id: 'table_cyber', type: 'table', name: '사이버 바이올렛', price: 350, top: '#4c1d95', bot: '#7c3aed', side: '#2e1065', perk: '네온 퍼플 코트' },
];

const DEFAULT_INVENTORY = ['racket_red', 'ball_white', 'table_blue'];
const PLAYERS_SET_KEY = 'rd:players';
const DUELS_KEY = 'rd:duels';
const DUEL_WAITING_TTL = 120; // seconds — stale waiting rooms are dropped (same as the Flask backend)
const DUEL_ROOM_TTL = 7200; // seconds — finished/abandoned rooms are dropped after 2 hours
const DUEL_ENTRY_FEE = 30;

const REST_URL = String(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REST_TOKEN = String(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '');

const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || '');
const GOOGLE_CLIENT_SECRET = String(process.env.GOOGLE_CLIENT_SECRET || '');
const AUTH_SECRET = String(process.env.AUTH_SECRET || '');
const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
const SESSION_COOKIE = 'rd_session';
const STATE_COOKIE = 'rd_oauth_state';

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Upstash Redis REST ---
async function redisCmd(...args) {
  if (!REST_URL || !REST_TOKEN) {
    throw new Error('Redis 환경변수(KV_REST_API_URL / KV_REST_API_TOKEN)가 없습니다.');
  }
  const res = await fetch(REST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args.map((a) => String(a))),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(`Redis HTTP ${res.status}`);
  }
  if (data.error) {
    throw new Error(`Redis error: ${data.error}`);
  }
  return data.result;
}

// Short distributed lock so concurrent write requests cannot clobber each other's JSON documents.
async function withLock(name, fn) {
  const key = `rd:lock:${name}`;
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let locked = false;
  for (let i = 0; i < 40; i++) {
    const r = await redisCmd('SET', key, token, 'NX', 'PX', '4000');
    if (r === 'OK') {
      locked = true;
      break;
    }
    await sleep(50 + Math.floor(Math.random() * 70));
  }
  if (!locked) throw new Error('잠시 후 다시 시도해 주세요. (lock timeout)');
  try {
    return await fn();
  } finally {
    try {
      await redisCmd('DEL', key);
    } catch (_) {}
  }
}

// --- Helpers ---
function getTier(xp) {
  if (xp >= 2500) return 'Grandmaster';
  if (xp >= 1800) return 'Master';
  if (xp >= 1200) return 'Diamond';
  if (xp >= 800) return 'Platinum';
  if (xp >= 450) return 'Gold';
  if (xp >= 200) return 'Silver';
  return 'Bronze';
}

function toInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clampNonNeg(v, fallback = 0) {
  return Math.max(0, toInt(v, fallback));
}

function defaultNickname(uid) {
  const short = uid.length >= 4 ? uid.slice(-4).toUpperCase() : 'HERO';
  return `플레이어_${short}`;
}

function playerKey(uid) {
  return `rd:player:${uid}`;
}

function normalizePlayer(raw, uid) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validIds = new Set(SHOP_ITEMS.map((i) => i.id));
  let inv = Array.isArray(src.inventory)
    ? src.inventory.filter((id) => typeof id === 'string' && validIds.has(id))
    : [];
  for (const id of DEFAULT_INVENTORY) {
    if (!inv.includes(id)) inv.push(id);
  }
  let autoEquipGm = false;
  if (uid === 'g_113626968009866642210' && !inv.includes('racket_gm')) {
    inv.push('racket_gm');
    autoEquipGm = true;
  }
  const eqRaw = src.equipped && typeof src.equipped === 'object' ? src.equipped : {};
  const pick = (val, type, fallback) => {
    const item = SHOP_ITEMS.find((i) => i.id === val && i.type === type);
    return item && inv.includes(val) ? val : fallback;
  };
  const nick =
    typeof src.nickname === 'string' && src.nickname.trim()
      ? src.nickname.trim().slice(0, 14)
      : defaultNickname(uid);
  const dw = src.diff_wins && typeof src.diff_wins === 'object' ? src.diff_wins : {};
  const skRaw = src.skills && typeof src.skills === 'object' ? src.skills : {};
  const normSkill = (s) => {
    const xp = clampNonNeg(s && s.xp, 0);
    return { xp, lv: 1 + Math.floor(xp / 100) };
  };
  return {
    user_id: uid,
    nickname: nick,
    xp: clampNonNeg(src.xp, 100),
    coins: clampNonNeg(src.coins, 60),
    wins: clampNonNeg(src.wins, 0),
    losses: clampNonNeg(src.losses, 0),
    best_rally: clampNonNeg(src.best_rally, 0),
    diff_wins: {
      easy: clampNonNeg(dw.easy, 0),
      normal: clampNonNeg(dw.normal, 0),
      hard: clampNonNeg(dw.hard, 0),
      impossible: clampNonNeg(dw.impossible, 0),
    },
    pvp_wins: clampNonNeg(src.pvp_wins, 0),
    pvp_losses: clampNonNeg(src.pvp_losses, 0),
    skills: {
      forehand: normSkill(skRaw.forehand),
      backhand: normSkill(skRaw.backhand),
      spin: normSkill(skRaw.spin),
    },
    club_id: typeof src.club_id === 'string' ? src.club_id.slice(0, 40) : '',
    inventory: inv,
    equipped: {
      racket: autoEquipGm ? 'racket_gm' : pick(eqRaw.racket, 'racket', 'racket_red'),
      ball: pick(eqRaw.ball, 'ball', 'ball_white'),
      table: pick(eqRaw.table, 'table', 'table_blue'),
    },
    created_at: clampNonNeg(src.created_at, nowSec()),
    updated_at: clampNonNeg(src.updated_at, nowSec()),
  };
}

function playerOut(p) {
  return {
    user_id: p.user_id,
    nickname: p.nickname,
    xp: p.xp,
    tier: getTier(p.xp),
    coins: p.coins,
    wins: p.wins,
    losses: p.losses,
    best_rally: p.best_rally,
    diff_wins: { ...p.diff_wins },
    pvp_wins: p.pvp_wins,
    pvp_losses: p.pvp_losses,
    skills: {
      forehand: { ...p.skills.forehand },
      backhand: { ...p.skills.backhand },
      spin: { ...p.skills.spin },
    },
    club_id: p.club_id || '',
    is_bot: false,
    bot_diff: p.xp >= 1200 ? 'hard' : 'normal',
    bot_drive: 0.65,
    inventory: p.inventory.slice(),
    equipped: { ...p.equipped },
    // Aliases matching the original Flask backend's player spec
    owned_items: p.inventory.slice(),
    equipped_paddle: p.equipped.racket,
    equipped_ball: p.equipped.ball,
    equipped_table: p.equipped.table,
  };
}

async function readPlayer(uid) {
  const s = await redisCmd('GET', playerKey(uid));
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object') return normalizePlayer(parsed, uid);
  } catch (_) {}
  return null;
}

async function savePlayer(p) {
  p.updated_at = nowSec();
  await redisCmd('SET', playerKey(p.user_id), JSON.stringify(p));
  await redisCmd('SADD', PLAYERS_SET_KEY, p.user_id);
}

async function ensurePlayer(uid, defaultNick) {
  let p = await readPlayer(uid);
  if (!p) {
    p = normalizePlayer({ xp: 100, coins: 60 }, uid);
    if (defaultNick) {
      const nick = String(defaultNick).trim().slice(0, 14);
      if (nick) p.nickname = nick;
    }
    await savePlayer(p);
  }
  return p;
}

async function getLeaderboard() {
  const ids = await redisCmd('SMEMBERS', PLAYERS_SET_KEY);
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const list = ids.filter((id) => typeof id === 'string' && id).slice(0, 1000);
  const vals = await redisCmd('MGET', ...list.map((id) => playerKey(id)));
  const players = [];
  (vals || []).forEach((s, i) => {
    if (!s) return;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') players.push(normalizePlayer(parsed, list[i]));
    } catch (_) {}
  });
  players.sort((a, b) => {
    if (b.xp !== a.xp) return b.xp - a.xp;
    if (b.best_rally !== a.best_rally) return b.best_rally - a.best_rally;
    return a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0;
  });
  return players.slice(0, 50).map((p, idx) => ({
    rank: idx + 1,
    user_id: p.user_id,
    nickname: p.nickname,
    xp: p.xp,
    tier: getTier(p.xp),
    wins: p.wins,
    losses: p.losses,
    best_rally: p.best_rally,
    diff_wins: { ...p.diff_wins },
    pvp_wins: p.pvp_wins,
    pvp_losses: p.pvp_losses,
    is_bot: false,
    bot_diff: p.xp >= 1200 ? 'hard' : 'normal',
    bot_drive: 0.65,
  }));
}

// --- Visit / play counters (for the arena ad slots) ---
function kstDate() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

async function recordVisit() {
  const d = kstDate();
  try {
    await redisCmd('INCR', 'rd:stats:visits_total');
    await redisCmd('INCR', `rd:stats:visits:${d}`);
  } catch (_) {}
}

async function recordPlay() {
  const d = kstDate();
  try {
    await redisCmd('INCR', 'rd:stats:plays_total');
    await redisCmd('INCR', `rd:stats:plays:${d}`);
  } catch (_) {}
}

async function getVisits() {
  const d = kstDate();
  try {
    const vals = await redisCmd(
      'MGET',
      'rd:stats:visits_total',
      'rd:stats:plays_total',
      `rd:stats:visits:${d}`,
      `rd:stats:plays:${d}`
    );
    const n = (v) => Math.max(0, toInt(v, 0));
    return {
      total: n(vals && vals[0]),
      plays_total: n(vals && vals[1]),
      today: n(vals && vals[2]),
      plays_today: n(vals && vals[3]),
      date: d,
    };
  } catch (_) {
    return { total: 0, plays_total: 0, today: 0, plays_today: 0, date: d };
  }
}

// --- Google OAuth session (HMAC-signed, HttpOnly cookie) ---
function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(v); } catch (_) { out[k] = v; }
  });
  return out;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s + pad, 'base64').toString('utf8');
}

function signSession(payload) {
  const data = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(data).digest();
  return `${data}.${b64url(sig)}`;
}

function verifySessionToken(token) {
  if (!token || !AUTH_SECRET) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = b64url(crypto.createHmac('sha256', AUTH_SECRET).update(data).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(b64urlDecode(data));
    if (!payload || typeof payload !== 'object' || !payload.sub) return null;
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function getSession(req) {
  if (!req) return null;
  if (Object.prototype.hasOwnProperty.call(req, '__rdSession')) return req.__rdSession;
  const cookies = parseCookies(req.headers ? req.headers.cookie : '');
  const headerToken = req.headers ? String(req.headers['x-session-token'] || '').trim() : '';
  const sess = verifySessionToken(cookies[SESSION_COOKIE] || headerToken);
  req.__rdSession = sess || null;
  return req.__rdSession;
}

function accountOut(req) {
  const s = getSession(req);
  if (!s) return null;
  return {
    provider: 'google',
    name: s.name || '',
    email: s.email || '',
    picture: s.picture || '',
  };
}

function getRedirectUri(req) {
  const h = (req && req.headers) || {};
  const host = String(h['x-forwarded-host'] || h.host || 'rally-drive.vercel.app').split(',')[0].trim();
  const proto = String(h['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return `${proto}://${host}/api/auth/callback`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function htmlAuthError(res, clearStateCookie, message) {
  const html = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>RALLY DRIVE 로그인</title><body style="font-family:sans-serif;background:#140b2e;color:#fff;text-align:center;padding:48px 20px"><h2>로그인 실패</h2><p>${escapeHtml(message)}</p><p><a style="color:#8b7bff" href="/">돌아가기</a></p></body></html>`;
  res.statusCode = 400;
  if (clearStateCookie) res.setHeader('Set-Cookie', clearStateCookie);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(html);
}

async function handleAuthGoogle(req, res) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !AUTH_SECRET) {
    return send(res, 500, { error: 'Google 로그인이 아직 설정되지 않았어요. (서버 환경변수 누락)' });
  }
  const now = Math.floor(Date.now() / 1000);
  const state = signSession({
    sub: 'oauth_state',
    nonce: crypto.randomBytes(12).toString('hex'),
    iat: now,
    exp: now + 600,
  });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: getRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
    access_type: 'online',
  });
  res.statusCode = 302;
  res.setHeader('Set-Cookie', `${STATE_COOKIE}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  res.end();
}

async function handleAuthCallback(req, res, query) {
  const cookies = parseCookies(req.headers ? req.headers.cookie : '');
  const code = String(query.code || '');
  const state = String(query.state || '');
  const savedState = cookies[STATE_COOKIE];
  const clearState = `${STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

  if (query.error) {
    return htmlAuthError(res, clearState, `Google 로그인이 취소되었어요. (${String(query.error)})`);
  }
  const verifiedState = verifySessionToken(state);
  const stateOk = Boolean(
    code &&
    state &&
    ((savedState && state === savedState) || (verifiedState && verifiedState.sub === 'oauth_state'))
  );
  if (!stateOk) {
    return htmlAuthError(res, clearState, '로그인 상태 검증에 실패했어요. 다시 시도해 주세요.');
  }
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !AUTH_SECRET) {
    return htmlAuthError(res, clearState, '서버에 Google 로그인 설정이 없어요.');
  }

  let tokenData = null;
  try {
    const tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: getRedirectUri(req),
        grant_type: 'authorization_code',
      }).toString(),
    });
    tokenData = await tr.json().catch(() => null);
    if (!tr.ok || !tokenData || !tokenData.access_token) {
      return htmlAuthError(res, clearState, 'Google 토큰 교환에 실패했어요. 다시 시도해 주세요.');
    }
  } catch (_) {
    return htmlAuthError(res, clearState, 'Google 토큰 교환 중 오류가 발생했어요.');
  }

  let info = null;
  try {
    const ur = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    info = await ur.json().catch(() => null);
    if (!ur.ok || !info || !info.sub) info = null;
  } catch (_) { info = null; }
  if (!info || !info.sub) {
    try {
      const ur = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      info = await ur.json().catch(() => null);
    } catch (_) { info = null; }
  }
  if (!info || !info.sub) {
    return htmlAuthError(res, clearState, 'Google 사용자 정보를 가져오지 못했어요.');
  }

  const sub = String(info.sub).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 50);
  if (!sub) return htmlAuthError(res, clearState, 'Google 사용자 정보가 올바르지 않아요.');

  const now = Math.floor(Date.now() / 1000);
  const session = {
    sub,
    name: String(info.name || '').slice(0, 60),
    email: String(info.email || '').slice(0, 120),
    picture: String(info.picture || '').slice(0, 400),
    iat: now,
    exp: now + SESSION_MAX_AGE,
  };
  const token = signSession(session);
  const cookieSession = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`;

  // First login: create the player profile with the Google account name as the default nickname.
  try { await ensurePlayer(`g_${sub}`, session.name); } catch (_) {}

  res.statusCode = 302;
  res.setHeader('Set-Cookie', [cookieSession, clearState]);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', `/#rd_token=${encodeURIComponent(token)}`);
  res.end();
}

async function handleAuthLogout(req, res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return send(res, 200, { ok: true });
}

async function handleVisit(req, res) {
  await recordVisit();
  const visits = await getVisits();
  return send(res, 200, { visits });
}

// --- Duel rooms (stored as one JSON document so a single GET/SET keeps them consistent under the lock) ---
async function readDuels() {
  const s = await redisCmd('GET', DUELS_KEY);
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) {}
  return {};
}

async function saveDuels(duels) {
  await redisCmd('SET', DUELS_KEY, JSON.stringify(duels));
}

function cleanDuels(duels, now) {
  for (const code of Object.keys(duels)) {
    const d = duels[code];
    if (!d || typeof d !== 'object') {
      delete duels[code];
      continue;
    }
    const updated = toInt(d.updated_at, 0);
    if (d.status === 'waiting' && updated < now - DUEL_WAITING_TTL) {
      delete duels[code];
    } else if (updated < now - DUEL_ROOM_TTL) {
      delete duels[code];
    }
  }
  return duels;
}

function newDuelCode(duels) {
  for (let i = 0; i < 100; i++) {
    const code = String(1000 + Math.floor(Math.random() * 9000));
    if (!duels[code]) return code;
  }
  return String(1000 + (Date.now() % 9000));
}

function makeDuel(code, hostId, hostName, now) {
  return {
    code,
    host_id: hostId,
    host_name: hostName,
    guest_id: null,
    guest_name: null,
    host_score: 0,
    guest_score: 0,
    host_sets: 0,
    guest_sets: 0,
    host_rally: 0,
    guest_rally: 0,
    host_x: 0,
    guest_x: 0,
    host_swing: null,
    guest_swing: null,
    last_shot: null,
    point_event: null,
    status: 'waiting',
    updated_at: now,
  };
}

function duelOut(d) {
  return {
    code: String(d.code),
    host_id: d.host_id,
    host_name: d.host_name,
    guest_id: d.guest_id || null,
    guest_name: d.guest_name || null,
    host_score: toInt(d.host_score, 0),
    guest_score: toInt(d.guest_score, 0),
    host_sets: toInt(d.host_sets, 0),
    guest_sets: toInt(d.guest_sets, 0),
    host_rally: toInt(d.host_rally, 0),
    guest_rally: toInt(d.guest_rally, 0),
    host_x: Number(d.host_x) || 0,
    guest_x: Number(d.guest_x) || 0,
    host_swing: d.host_swing || null,
    guest_swing: d.guest_swing || null,
    last_shot: d.last_shot || null,
    point_event: d.point_event || null,
    status: d.status || 'waiting',
    updated_at: toInt(d.updated_at, 0),
  };
}

// --- HTTP helpers ---
function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  const raw = await new Promise((resolve) => {
    let buf = '';
    req.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 100000) req.destroy();
    });
    req.on('end', () => resolve(buf));
    req.on('error', () => resolve(''));
  });
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function getUid(req) {
  // Signed-in Google account first: user_id = g_{sub}
  const sess = getSession(req);
  if (sess && sess.sub) {
    const gid = `g_${String(sess.sub).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 50)}`;
    if (/^g_[A-Za-z0-9_-]{1,50}$/.test(gid)) return gid;
  }
  // Guest: persistent browser UUID sent as X-User-Id
  const headers = req.headers || {};
  let raw = headers['x-user-id'];
  if (Array.isArray(raw)) raw = raw[0];
  const uid = String(raw || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(uid)) return null;
  return uid;
}

function nickForUid(req, uid) {
  const s = getSession(req);
  if (s && uid === `g_${s.sub}` && s.name) return s.name;
  return null;
}

function wantUid(req, res) {
  const uid = getUid(req);
  if (!uid || !uid.startsWith('g_')) {
    send(res, 401, { error: 'Google 로그인이 필요합니다.' });
    return null;
  }
  return uid;
}

// --- Route handlers ---
async function handleLoad(req, res) {
  const uid = getUid(req);
  let player = null;
  if (uid && uid.startsWith('g_')) {
    const p = await ensurePlayer(uid, nickForUid(req, uid));
    player = playerOut(p);
  }
  const leaderboard = await getLeaderboard();
  const visits = await getVisits();
  const clubs = await listClubs();
  return send(res, 200, { shop: SHOP_ITEMS, leaderboard, clubs, player, account: accountOut(req), visits });
}

async function handleMe(req, res) {
  const uid = getUid(req);
  const leaderboard = await getLeaderboard();
  const visits = await getVisits();
  const clubs = await listClubs();
  if (!uid || !uid.startsWith('g_')) {
    return send(res, 200, { player: null, leaderboard, clubs, account: null, visits });
  }
  const p = await ensurePlayer(uid, nickForUid(req, uid));
  return send(res, 200, { player: playerOut(p), leaderboard, clubs, account: accountOut(req), visits });
}

async function handleNickname(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const body = await readBody(req);
  const nick = String(body.nickname == null ? '' : body.nickname).trim().slice(0, 14);
  if (!nick) return send(res, 400, { error: '닉네임을 입력해 주세요.' });
  const defaultNick = nickForUid(req, uid);
  const player = await withLock(`p:${uid}`, async () => {
    const p = await ensurePlayer(uid, defaultNick);
    p.nickname = nick;
    await savePlayer(p);
    return p;
  });
  const leaderboard = await getLeaderboard();
  return send(res, 200, { player: playerOut(player), leaderboard });
}

async function handleMatch(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const body = await readBody(req);
  const won = Boolean(body.won);
  const maxRally = clampNonNeg(body.max_rally, 0);
  const perfects = clampNonNeg(body.perfects, 0);
  const diff = String(body.diff || 'normal');
  const isRanked = Boolean(body.is_ranked);
  const isDuel = Boolean(body.is_duel);
  const opponentId = typeof body.opponent_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.opponent_id)
    ? body.opponent_id
    : null;

  const diffMult = { easy: 1.0, normal: 1.35, hard: 1.8, impossible: 2.4 }[diff] || 1.2;
  let baseXp = won ? 35 : 12;
  if ((isRanked || isDuel) && won) baseXp += 30;
  const xpGain = Math.floor((baseXp + maxRally * 1.5 + perfects * 3) * diffMult);
  const coinGain = isDuel ? (won ? 60 : 0) : (won ? 30 : 0);

  const defaultNick = nickForUid(req, uid);
  const updated = await withLock(`p:${uid}`, async () => {
    const p = await ensurePlayer(uid, defaultNick);
    p.xp += xpGain;
    p.coins += coinGain;
    if (won) p.wins += 1;
    else p.losses += 1;
    if (isDuel || isRanked) {
      if (won) p.pvp_wins += 1;
      else p.pvp_losses += 1;
    } else if (won && ['easy', 'normal', 'hard', 'impossible'].includes(diff)) {
      p.diff_wins[diff] = (p.diff_wins[diff] || 0) + 1;
    }
    p.best_rally = Math.max(p.best_rally, maxRally);
    await savePlayer(p);
    return p;
  });
  await recordPlay();

  // Ranked win against another real player: that rival loses a little XP (same as the Flask backend).
  if (isRanked && won && opponentId && opponentId !== uid) {
    try {
      await withLock(`p:${opponentId}`, async () => {
        const rival = await readPlayer(opponentId);
        if (!rival) return;
        rival.xp = Math.max(50, rival.xp - 15);
        rival.losses += 1;
        await savePlayer(rival);
      });
    } catch (_) {}
  }

  const leaderboard = await getLeaderboard();
  return send(res, 200, {
    player: playerOut(updated),
    leaderboard,
    reward: { xp: xpGain, coins: coinGain },
  });
}

// --- Training mode & Club (Clan) system ---
const CLUBS_SET_KEY = 'rd:clubs';
function clubKey(id) { return `rd:club:${id}`; }
function clubCodeKey(code) { return `rd:club_code:${code}`; }
function clubChatKey(id) { return `rd:club_chat:${id}`; }

function genClubCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

async function readClub(id) {
  if (!id) return null;
  const raw = await redisCmd('GET', clubKey(id));
  if (!raw) return null;
  try {
    const c = JSON.parse(raw);
    return c && typeof c === 'object' ? c : null;
  } catch (_) { return null; }
}

async function saveClub(c) {
  await redisCmd('SET', clubKey(c.id), JSON.stringify(c));
  await redisCmd('SADD', CLUBS_SET_KEY, c.id);
}

async function addClubXp(clubId, xpDelta) {
  if (!clubId || !xpDelta) return;
  try {
    await withLock(`club:${clubId}`, async () => {
      const c = await readClub(clubId);
      if (!c) return;
      c.total_xp = clampNonNeg((c.total_xp || 0) + xpDelta, 0);
      await saveClub(c);
    });
  } catch (_) {}
}

async function handleTraining(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const body = await readBody(req);
  const hits = Math.min(200, clampNonNeg(body.hits, 0));
  const maxCombo = Math.min(200, clampNonNeg(body.max_combo, 0));
  const fhXp = Math.min(250, clampNonNeg(body.fh_xp, 0));
  const bhXp = Math.min(250, clampNonNeg(body.bh_xp, 0));
  const spinXp = Math.min(250, clampNonNeg(body.spin_xp, 0));
  const totalXp = Math.min(400, fhXp + bhXp + spinXp);
  const coinGain = Math.min(60, Math.floor(hits / 2) + (maxCombo >= 10 ? 5 : 0));

  const updated = await withLock(`p:${uid}`, async () => {
    const p = await ensurePlayer(uid);
    p.skills.forehand.xp += fhXp;
    p.skills.forehand.lv = 1 + Math.floor(p.skills.forehand.xp / 100);
    p.skills.backhand.xp += bhXp;
    p.skills.backhand.lv = 1 + Math.floor(p.skills.backhand.xp / 100);
    p.skills.spin.xp += spinXp;
    p.skills.spin.lv = 1 + Math.floor(p.skills.spin.xp / 100);
    p.xp += totalXp;
    p.coins += coinGain;
    p.best_rally = Math.max(p.best_rally, maxCombo);
    await savePlayer(p);
    return p;
  });
  await recordPlay();
  if (updated.club_id && totalXp > 0) {
    await addClubXp(updated.club_id, totalXp);
  }
  const leaderboard = await getLeaderboard();
  return send(res, 200, {
    player: playerOut(updated),
    leaderboard,
    reward: { xp: totalXp, coins: coinGain, fh_xp: fhXp, bh_xp: bhXp, spin_xp: spinXp },
  });
}

async function listClubs() {
  const ids = await redisCmd('SMEMBERS', CLUBS_SET_KEY);
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const list = ids.filter((x) => typeof x === 'string' && x).slice(0, 100);
  const vals = await redisCmd('MGET', ...list.map((id) => clubKey(id)));
  const clubs = [];
  (vals || []).forEach((s) => {
    if (!s) return;
    try {
      const c = JSON.parse(s);
      if (c && c.id) {
        clubs.push({
          id: c.id,
          name: c.name,
          code: c.code,
          owner_id: c.owner_id || '',
          owner_name: c.owner_name || '',
          gm_eligible: c.owner_id === 'g_113626968009866642210' || c.owner_id === 'g_103104138997326026153',
          member_count: Array.isArray(c.members) ? c.members.length : 0,
          total_xp: clampNonNeg(c.total_xp, 0),
        });
      }
    } catch (_) {}
  });
  clubs.sort((a, b) => b.total_xp - a.total_xp || b.member_count - a.member_count);
  return clubs;
}

async function getClubChat(clubId) {
  if (!clubId) return [];
  const raw = await redisCmd('LRANGE', clubChatKey(clubId), '-40', '-1');
  if (!Array.isArray(raw)) return [];
  const msgs = [];
  for (const s of raw) {
    try {
      const m = JSON.parse(s);
      if (m && m.text) msgs.push(m);
    } catch (_) {}
  }
  return msgs;
}

async function handleClub(req, res) {
  if (String(req.method || 'GET').toUpperCase() === 'GET') {
    const clubs = await listClubs();
    const uid = getUid(req);
    let p = null;
    let myClub = null;
    let messages = [];
    if (uid && uid.startsWith('g_')) {
      p = await ensurePlayer(uid, nickForUid(req, uid));
      if (p.club_id) {
        myClub = await readClub(p.club_id);
        if (myClub) {
          messages = await getClubChat(myClub.id);
        } else {
          await withLock(`p:${uid}`, async () => {
            const cur = await readPlayer(uid);
            if (cur) { cur.club_id = ''; await savePlayer(cur); }
          });
          p.club_id = '';
        }
      }
    }
    return send(res, 200, { clubs, my_club: myClub, messages, player: p ? playerOut(p) : null });
  }

  const uid = wantUid(req, res);
  if (!uid) return;
  const p = await ensurePlayer(uid);

  const body = await readBody(req);
  const action = String(body.action || '').trim().toLowerCase();

  if (action === 'create') {
    const name = String(body.name || '').trim().slice(0, 18);
    if (name.length < 2) return send(res, 400, { error: '클럽 이름은 2글자 이상이어야 해요.' });
    if (p.club_id) {
      await withLock(`club:${p.club_id}`, async () => {
        const old = await readClub(p.club_id);
        if (old && Array.isArray(old.members)) {
          old.members = old.members.filter((m) => m.user_id !== uid);
          await saveClub(old);
        }
      });
    }
    let code = genClubCode();
    for (let i = 0; i < 5; i++) {
      const exists = await redisCmd('GET', clubCodeKey(code));
      if (!exists) break;
      code = genClubCode();
    }
    const clubId = `club_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const club = {
      id: clubId,
      name,
      code,
      owner_id: uid,
      owner_name: p.nickname,
      members: [{ user_id: uid, nickname: p.nickname, xp: p.xp }],
      gm_gift_ids: [],
      total_xp: p.xp,
      created_at: nowSec(),
    };
    await saveClub(club);
    await redisCmd('SET', clubCodeKey(code), clubId);
    const updated = await withLock(`p:${uid}`, async () => {
      const cur = await ensurePlayer(uid);
      cur.club_id = clubId;
      await savePlayer(cur);
      return cur;
    });
    const sysMsg = JSON.stringify({
      id: `m_${Date.now()}`,
      user_id: 'system',
      nickname: 'CLUB',
      text: `${p.nickname}님이 '${name}' 클럽을 만들었어요! (초대코드: ${code})`,
      ts: Date.now(),
    });
    await redisCmd('RPUSH', clubChatKey(clubId), sysMsg);
    const clubs = await listClubs();
    const messages = await getClubChat(clubId);
    return send(res, 200, { my_club: club, messages, clubs, player: playerOut(updated) });
  }

  if (action === 'join') {
    const code = String(body.code || '').trim().toUpperCase();
    const directId = String(body.club_id || '').trim();
    const targetId = directId || (code ? await redisCmd('GET', clubCodeKey(code)) : null);
    if (!targetId) return send(res, 404, { error: '초대코드에 맞는 클럽을 찾지 못했어요.' });
    if (p.club_id && p.club_id !== targetId) {
      await withLock(`club:${p.club_id}`, async () => {
        const old = await readClub(p.club_id);
        if (old && Array.isArray(old.members)) {
          old.members = old.members.filter((m) => m.user_id !== uid);
          await saveClub(old);
        }
      });
    }
    let giftRank = 0;
    const joined = await withLock(`club:${targetId}`, async () => {
      const c = await readClub(targetId);
      if (!c) return null;
      if (!Array.isArray(c.members)) c.members = [];
      if (!Array.isArray(c.gm_gift_ids)) c.gm_gift_ids = [];
      if (!c.members.some((m) => m.user_id === uid)) {
        c.members.push({ user_id: uid, nickname: p.nickname, xp: p.xp });
        c.total_xp = clampNonNeg((c.total_xp || 0) + p.xp, 0);
      }
      if (
        (c.owner_id === 'g_113626968009866642210' || c.owner_id === 'g_103104138997326026153') &&
        uid !== 'g_113626968009866642210' &&
        uid !== 'g_103104138997326026153' &&
        !c.gm_gift_ids.includes(uid) &&
        c.gm_gift_ids.length < 5
      ) {
        c.gm_gift_ids.push(uid);
        giftRank = c.gm_gift_ids.length;
      }
      await saveClub(c);
      return c;
    });
    if (!joined) return send(res, 404, { error: '클럽 정보를 불러오지 못했어요.' });
    const updated = await withLock(`p:${uid}`, async () => {
      const cur = await ensurePlayer(uid);
      cur.club_id = targetId;
      if (giftRank > 0) {
        if (!cur.inventory.includes('racket_gm')) cur.inventory.push('racket_gm');
        cur.equipped.racket = 'racket_gm';
      }
      await savePlayer(cur);
      return cur;
    });
    const joinText = giftRank > 0
      ? `🎉 선착순 이벤트(${giftRank}/5)! ${p.nickname}님이 히든 라켓 [👑 GM 레전드]를 획득했어요!`
      : `${p.nickname}님이 클럽에 들어왔어요! 👋`;
    const joinMsg = JSON.stringify({
      id: `m_${Date.now()}`,
      user_id: 'system',
      nickname: 'CLUB',
      text: joinText,
      ts: Date.now(),
    });
    await redisCmd('RPUSH', clubChatKey(targetId), joinMsg);
    await redisCmd('LTRIM', clubChatKey(targetId), '-50', '-1');
    const clubs = await listClubs();
    const messages = await getClubChat(targetId);
    return send(res, 200, { my_club: joined, messages, clubs, player: playerOut(updated) });
  }

  if (action === 'leave') {
    if (p.club_id) {
      await withLock(`club:${p.club_id}`, async () => {
        const c = await readClub(p.club_id);
        if (c && Array.isArray(c.members)) {
          c.members = c.members.filter((m) => m.user_id !== uid);
          await saveClub(c);
        }
      });
    }
    const updated = await withLock(`p:${uid}`, async () => {
      const cur = await ensurePlayer(uid);
      cur.club_id = '';
      await savePlayer(cur);
      return cur;
    });
    const clubs = await listClubs();
    return send(res, 200, { my_club: null, messages: [], clubs, player: playerOut(updated) });
  }

  if (action === 'delete') {
    const targetId = String(body.club_id || '').trim();
    if (!targetId) return send(res, 400, { error: '삭제할 클럽 ID가 필요해요.' });
    const c = await readClub(targetId);
    if (!c) return send(res, 404, { error: '클럽을 찾을 수 없어요.' });
    if (c.owner_id !== uid && uid !== 'g_113626968009866642210') {
      return send(res, 403, { error: '삭제 권한이 없어요.' });
    }
    await redisCmd('SREM', CLUBS_SET_KEY, targetId);
    await redisCmd('DEL', clubKey(targetId));
    if (c.code) await redisCmd('DEL', clubCodeKey(c.code));
    await redisCmd('DEL', clubChatKey(targetId));
    if (Array.isArray(c.members)) {
      for (const m of c.members) {
        if (!m || !m.user_id) continue;
        await withLock(`p:${m.user_id}`, async () => {
          const cur = await readPlayer(m.user_id);
          if (cur && cur.club_id === targetId) {
            cur.club_id = '';
            await savePlayer(cur);
          }
        });
      }
    }
    const clubs = await listClubs();
    return send(res, 200, { deleted: targetId, clubs });
  }

  if (action === 'chat') {
    if (!p.club_id) return send(res, 400, { error: '먼저 클럽에 가입해 주세요.' });
    const text = String(body.text || '').trim().slice(0, 160);
    if (!text) return send(res, 400, { error: '메시지를 입력해 주세요.' });
    const msg = JSON.stringify({
      id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      user_id: uid,
      nickname: p.nickname,
      text,
      ts: Date.now(),
    });
    await redisCmd('RPUSH', clubChatKey(p.club_id), msg);
    await redisCmd('LTRIM', clubChatKey(p.club_id), '-50', '-1');
    const messages = await getClubChat(p.club_id);
    const myClub = await readClub(p.club_id);
    return send(res, 200, { my_club: myClub, messages });
  }

  return send(res, 400, { error: '지원하지 않는 클럽 요청이에요.' });
}

async function handleBuy(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const body = await readBody(req);
  const itemId = String(body.item_id || '');
  const item = SHOP_ITEMS.find((i) => i.id === itemId);
  if (!item) return send(res, 404, { error: '상품을 찾을 수 없어요.' });
  const defaultNick = nickForUid(req, uid);

  const outcome = await withLock(`p:${uid}`, async () => {
    const p = await ensurePlayer(uid, defaultNick);
    if (p.inventory.includes(itemId)) {
      p.equipped[item.type] = itemId;
      await savePlayer(p);
      return { player: p };
    }
    if (p.coins < item.price) return { error: '코인이 부족해요.' };
    p.coins -= item.price;
    p.inventory.push(itemId);
    p.equipped[item.type] = itemId;
    await savePlayer(p);
    return { player: p };
  });

  if (outcome.error) return send(res, 400, { error: outcome.error });
  return send(res, 200, { player: playerOut(outcome.player) });
}

async function handleDuelEnter(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const defaultNick = nickForUid(req, uid);
  const outcome = await withLock(`p:${uid}`, async () => {
    const p = await ensurePlayer(uid, defaultNick);
    if (p.coins < DUEL_ENTRY_FEE) return { error: '참가비 30코인이 부족해요.' };
    p.coins -= DUEL_ENTRY_FEE;
    await savePlayer(p);
    return { player: p };
  });
  if (outcome.error) return send(res, 400, { error: outcome.error });
  return send(res, 200, { player: playerOut(outcome.player) });
}

async function handleDuelMatchmake(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const p = await ensurePlayer(uid, nickForUid(req, uid));
  const now = nowSec();

  const result = await withLock('duels', async () => {
    const duels = cleanDuels(await readDuels(), now);

    // 1) Join another player's waiting room if there is one.
    const waiting = Object.values(duels)
      .filter((d) => d && d.status === 'waiting' && d.host_id !== uid)
      .sort((a, b) => toInt(b.updated_at, 0) - toInt(a.updated_at, 0))[0];
    if (waiting) {
      waiting.guest_id = uid;
      waiting.guest_name = p.nickname;
      waiting.status = 'active';
      waiting.updated_at = now;
      await saveDuels(duels);
      return { duel: duelOut(waiting), matched: true };
    }

    // 2) Refresh own waiting room if one exists.
    const own = Object.values(duels).find((d) => d && d.status === 'waiting' && d.host_id === uid);
    if (own) {
      own.host_name = p.nickname;
      own.updated_at = now;
      await saveDuels(duels);
      return { duel: duelOut(own), matched: false };
    }

    // 3) Otherwise open a new room with a 4-digit code.
    const code = newDuelCode(duels);
    duels[code] = makeDuel(code, uid, p.nickname, now);
    await saveDuels(duels);
    return { duel: duelOut(duels[code]), matched: false };
  });

  return send(res, 200, result);
}

async function handleDuelPoll(req, res, query) {
  const code = String(query.code || '').trim();
  if (!code) return send(res, 400, { error: '방 코드가 필요합니다.' });
  const duels = await readDuels();
  const d = duels[code];
  if (!d) return send(res, 404, { error: '방을 찾을 수 없어요.' });
  return send(res, 200, { duel: duelOut(d) });
}

async function handleDuelCancel(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const body = await readBody(req);
  const code = String(body.code || '').trim();
  await withLock('duels', async () => {
    const duels = await readDuels();
    const d = duels[code];
    if (d && d.host_id === uid && d.status === 'waiting') {
      delete duels[code];
      await saveDuels(duels);
    }
  });
  return send(res, 200, { ok: true });
}

async function handleDuelCreate(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const p = await ensurePlayer(uid, nickForUid(req, uid));
  const now = nowSec();
  const duel = await withLock('duels', async () => {
    const duels = cleanDuels(await readDuels(), now);
    const code = newDuelCode(duels);
    duels[code] = makeDuel(code, uid, p.nickname, now);
    await saveDuels(duels);
    return duelOut(duels[code]);
  });
  return send(res, 200, { duel });
}

async function handleDuelJoin(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const p = await ensurePlayer(uid, nickForUid(req, uid));
  const body = await readBody(req);
  const code = String(body.code || '').trim();
  if (!code) return send(res, 400, { error: '방 번호를 입력해 주세요.' });
  const now = nowSec();

  const outcome = await withLock('duels', async () => {
    const duels = await readDuels();
    const d = duels[code];
    if (!d) return { status: 404, error: '방 번호를 찾을 수 없어요.' };
    if (d.status === 'finished') return { status: 409, error: '이미 종료된 방이에요.' };
    if (d.host_id !== uid && !d.guest_id) {
      d.guest_id = uid;
      d.guest_name = p.nickname;
      d.status = 'active';
      d.updated_at = now;
      await saveDuels(duels);
    }
    return { duel: duelOut(d) };
  });

  if (outcome.error) return send(res, outcome.status || 400, { error: outcome.error });
  return send(res, 200, { duel: outcome.duel });
}

async function handleDuelSync(req, res) {
  const uid = wantUid(req, res);
  if (!uid) return;
  const body = await readBody(req);
  const code = String(body.code || '').trim();
  if (!code) return send(res, 400, { error: '방 번호가 필요합니다.' });

  const metaKey = `rd:duel_meta:${code}`;
  const liveKey = `rd:duel_live:${code}`;

  let metaRaw = await redisCmd('GET', metaKey);
  let meta = null;
  if (metaRaw) {
    try { meta = JSON.parse(metaRaw); } catch (_) {}
  }
  if (!meta) {
    const duels = await readDuels();
    const d = duels[code];
    if (!d) return send(res, 404, { error: '방이 종료되었어요.' });
    meta = {
      code: String(d.code),
      host_id: d.host_id,
      host_name: d.host_name,
      guest_id: d.guest_id || null,
      guest_name: d.guest_name || null,
      status: d.status || 'active',
    };
    await redisCmd('SET', metaKey, JSON.stringify(meta), 'EX', String(DUEL_ROOM_TTL));
  }

  const isHost = meta.host_id === uid;
  const isGuest = meta.guest_id === uid;
  const role = isHost ? 'host' : 'guest';

  const hsetArgs = [];
  if (isHost || isGuest) {
    if (Number.isFinite(Number(body.x))) {
      const px = Math.max(-1.2, Math.min(1.2, Number(body.x)));
      hsetArgs.push(`${role}_x`, String(px));
    }
    if (body.score !== undefined) hsetArgs.push(`${role}_score`, String(clampNonNeg(body.score, 0)));
    if (body.sets !== undefined) hsetArgs.push(`${role}_sets`, String(clampNonNeg(body.sets, 0)));
    if (body.best_rally !== undefined) hsetArgs.push(`${role}_rally`, String(clampNonNeg(body.best_rally, 0)));
    if (body.shot && typeof body.shot === 'object') {
      const shot = body.shot;
      hsetArgs.push('last_shot', JSON.stringify({
        seq: toInt(shot.seq, 0),
        by: role,
        ts: toInt(shot.ts, Date.now()),
        x: Number(shot.x) || 0,
        y: Number(shot.y) || 0.3,
        z: Number(shot.z) || 0,
        vx: Number(shot.vx) || 0,
        vy: Number(shot.vy) || 0,
        vz: Number(shot.vz) || 0,
        spin: Number(shot.spin) || 0,
        sideSpin: Number(shot.sideSpin) || 0,
        color: String(shot.color || '#ffffff'),
        isServeFirstBounce: Boolean(shot.isServeFirstBounce),
        isEndSmash: Boolean(shot.isEndSmash),
        label: shot.label ? String(shot.label).slice(0, 32) : '',
      }));
    }
    if (body.point_event && typeof body.point_event === 'object') {
      const pe = body.point_event;
      hsetArgs.push('point_event', JSON.stringify({
        seq: toInt(pe.seq, 0),
        by: role,
        winner: pe.winner === 'host' ? 'host' : 'guest',
        host_score: clampNonNeg(pe.host_score, 0),
        guest_score: clampNonNeg(pe.guest_score, 0),
        host_sets: clampNonNeg(pe.host_sets, 0),
        guest_sets: clampNonNeg(pe.guest_sets, 0),
        server: pe.server === 'guest' ? 'guest' : 'host',
      }));
    }
    if (body.finished) hsetArgs.push('status', 'finished');
  }

  if (hsetArgs.length > 0) {
    await Promise.all([
      redisCmd('HSET', liveKey, ...hsetArgs),
      redisCmd('EXPIRE', liveKey, String(DUEL_ROOM_TTL)),
    ]);
  }

  const rawList = await redisCmd('HGETALL', liveKey);
  const live = {};
  if (Array.isArray(rawList)) {
    for (let i = 0; i < rawList.length - 1; i += 2) {
      live[rawList[i]] = rawList[i + 1];
    }
  }

  let lastShot = null;
  if (live.last_shot) {
    try { lastShot = JSON.parse(live.last_shot); } catch (_) {}
  }
  let pointEvent = null;
  if (live.point_event) {
    try { pointEvent = JSON.parse(live.point_event); } catch (_) {}
  }

  return send(res, 200, {
    duel: {
      code: meta.code,
      host_id: meta.host_id,
      host_name: meta.host_name,
      guest_id: meta.guest_id,
      guest_name: meta.guest_name,
      host_score: toInt(live.host_score, 0),
      guest_score: toInt(live.guest_score, 0),
      host_sets: toInt(live.host_sets, 0),
      guest_sets: toInt(live.guest_sets, 0),
      host_rally: toInt(live.host_rally, 0),
      guest_rally: toInt(live.guest_rally, 0),
      host_x: Number(live.host_x) || 0,
      guest_x: Number(live.guest_x) || 0,
      last_shot: lastShot,
      point_event: pointEvent,
      status: live.status || meta.status || 'active',
      updated_at: nowSec(),
    },
  });
}

// --- Entry point ---
// Vercel exposes three thin function files that delegate here:
//   api/[route].js       -> /api/load, /api/me, /api/nickname, /api/match, /api/buy, /api/visit, /api/health
//   api/duel/[action].js -> /api/duel/enter, matchmake, poll, cancel, create, join, sync
//   api/auth/[action].js -> /api/auth/google, callback, logout
// (A single top-level catch-all does not match nested paths on Vercel's plain Functions runtime.)
async function route(req, res) {
  try {
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const query = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    // Path under /api/ (works for both /api/<route> and the catch-all [...path] parameter)
    let sub = '';
    const m = url.pathname.match(/^\/api(?:\/(.*))?$/);
    if (m) {
      sub = (m[1] || '').replace(/\/+$/, '');
    } else if (req.query && req.query.path) {
      sub = Array.isArray(req.query.path) ? req.query.path.join('/') : String(req.query.path);
    }
    sub = sub.toLowerCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      res.end();
      return;
    }

    if (sub === '' || sub === 'health') {
      return send(res, 200, { ok: true, service: 'rally-drive-api', db: Boolean(REST_URL && REST_TOKEN) });
    }
    if (sub === 'load' && method === 'GET') return await handleLoad(req, res);
    if (sub === 'me' && method === 'GET') return await handleMe(req, res);
    if (sub === 'nickname' && method === 'POST') return await handleNickname(req, res);
    if (sub === 'match' && method === 'POST') return await handleMatch(req, res);
    if (sub === 'training' && method === 'POST') return await handleTraining(req, res);
    if (sub === 'club' && (method === 'GET' || method === 'POST')) return await handleClub(req, res);
    if (sub === 'buy' && method === 'POST') return await handleBuy(req, res);
    if (sub === 'visit' && method === 'POST') return await handleVisit(req, res);
    if (sub === 'auth/google' && method === 'GET') return await handleAuthGoogle(req, res);
    if (sub === 'auth/callback' && method === 'GET') return await handleAuthCallback(req, res, query);
    if (sub === 'auth/logout' && method === 'POST') return await handleAuthLogout(req, res);
    if (sub === 'duel/enter' && method === 'POST') return await handleDuelEnter(req, res);
    if (sub === 'duel/matchmake' && method === 'POST') return await handleDuelMatchmake(req, res);
    if (sub === 'duel/poll' && method === 'GET') return await handleDuelPoll(req, res, query);
    if (sub === 'duel/cancel' && method === 'POST') return await handleDuelCancel(req, res);
    if (sub === 'duel/create' && method === 'POST') return await handleDuelCreate(req, res);
    if (sub === 'duel/join' && method === 'POST') return await handleDuelJoin(req, res);
    if (sub === 'duel/sync' && method === 'POST') return await handleDuelSync(req, res);

    return send(res, 404, { error: '존재하지 않는 API예요.' });
  } catch (err) {
    return send(res, 500, {
      error: '서버 오류가 발생했어요.',
      detail: err && err.message ? String(err.message) : String(err),
    });
  }
}

module.exports = { route, SHOP_ITEMS };
