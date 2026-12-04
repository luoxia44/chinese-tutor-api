// Events.js — 轻量漏斗埋点 + 客户端报错。
//
// 为什么要它：/admin 原来的漏斗从"打过电话"才开始算，装机之后、第一通电话之前
// 发生了什么（引导页走没走完、麦克风连没连上、看没看到付费墙）完全是黑的。
// App Store 那边 576 个下载只换来 4 个订阅，不知道人是在哪一步走的就没法修。
//
// 只记"每台设备第一次做某件事的时间"和次数，不记内容。一个文件，跟记忆文件
// 放同一个目录，于是自动享受 Upstash 备份和启动恢复。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config.js';
import { backupFile } from './memory/RemoteBackup.js';

const DIR = resolve(ROOT, 'data', 'memory');
const FILE = '_events.json';
const PATH = resolve(DIR, FILE);

// 白名单：客户端传别的名字一律丢掉，免得这个公开接口被塞进任意键
export const FUNNEL = [
  ['app_open', 'Opened the app'],
  ['onboard_done', 'Finished onboarding'],
  ['tips_done', 'Finished the how-to'],
  ['call_start', 'Tapped call'],
  ['call_connected', 'Call connected'],
  ['call_30s', 'Talked 30s+'],
  ['paywall_view', 'Saw the paywall'],
  ['purchase_tap', 'Tapped a plan'],
  ['purchase_ok', 'Subscribed'],
];
const EXTRA = ['call_fail', 'js_error', 'hint_tap', 'trial_start', 'review_start', 'review_done', 'winback_view', 'winback_keep', 'cancel_reason', 'tts_play', 'transcript_open', 'recap_again', 'shop_open', 'shop_buy', 'quest_claim', 'chest_open', 'freeze_used'];
const KNOWN = new Set([...FUNNEL.map((f) => f[0]), ...EXTRA]);
// 挽留卡上"为什么取消"的固定选项。只收这几个值，不收自由文本
const REASONS = new Set(['price', 'time', 'progress', 'bugs', 'trying']);
const MAX_ERRORS = 80;

let db = null;
let timer = null;

function loadDb() {
  if (db) return db;
  try { db = JSON.parse(readFileSync(PATH, 'utf8')); } catch { db = null; }
  if (!db || typeof db !== 'object') db = {};
  if (!db.users || typeof db.users !== 'object') db.users = {};
  if (!Array.isArray(db.errors)) db.errors = [];
  return db;
}

// 攒 5 秒再落盘：app_open 这类事件一启动就来好几条，没必要每条都写一次文件和 Redis
function flushSoon() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
      const body = JSON.stringify(db);
      writeFileSync(PATH, body);
      backupFile(FILE, body);
    } catch (e) { console.warn('[events] flush failed:', e.message); }
  }, 5000);
}

export function recordEvent({ userId, ev, v, msg, old }) {
  if (!userId || typeof userId !== 'string' || userId.length > 64 || !KNOWN.has(ev)) return false;
  const d = loadDb();
  const u = d.users[userId] || (d.users[userId] = {});
  const now = Date.now();
  const e = u[ev] || (u[ev] = { first: now, n: 0 });
  e.n += 1; e.last = now;
  if (v) u.v = String(v).slice(0, 16);
  // 埋点上线前就装了 App 的老用户：第一次上报时已经过了引导页，算进漏斗会把前几步的转化率拉低
  if (old) u.old = true;
  if ((ev === 'js_error' || ev === 'call_fail') && msg) {
    d.errors.push({ t: now, uid: userId.slice(0, 12), ev, v: u.v || '', msg: String(msg).slice(0, 400) });
    if (d.errors.length > MAX_ERRORS) d.errors = d.errors.slice(-MAX_ERRORS);
  }
  if (ev === 'cancel_reason' && REASONS.has(msg)) {
    if (!d.reasons || typeof d.reasons !== 'object') d.reasons = {};
    // 一台设备只记最后一次的理由：同一个人反复取消不该把某个理由刷高
    if (u.reason && d.reasons[u.reason] > 0) d.reasons[u.reason] -= 1;
    u.reason = msg;
    d.reasons[msg] = (d.reasons[msg] || 0) + 1;
  }
  flushSoon();
  return true;
}

// 面板用：每一步有多少台设备做过；days 限定"第一次打开 App 在最近 N 天内"的那批人
export function eventStats(days = 0) {
  const d = loadDb();
  const since = days ? Date.now() - days * 86400e3 : 0;
  const cohort = Object.values(d.users).filter((u) => !u.old && u.app_open && u.app_open.first >= since);
  const funnel = FUNNEL.map(([k, label]) => ({ label, value: cohort.filter((u) => u[k]).length }));
  const count = (k) => cohort.filter((u) => u[k]).length;
  // 同样的报错归并计数，最常见的排前面
  const byMsg = new Map();
  for (const e of d.errors) {
    const key = e.ev + ' · ' + e.msg.split('\n')[0].slice(0, 140);
    const cur = byMsg.get(key) || { key, n: 0, last: 0, v: e.v };
    cur.n += 1; if (e.t > cur.last) { cur.last = e.t; cur.v = e.v; }
    byMsg.set(key, cur);
  }
  return {
    cohort: cohort.length,
    funnel,
    callFail: count('call_fail'),
    jsError: count('js_error'),
    hintTap: count('hint_tap'),
    trialStart: count('trial_start'),
    reviewStart: count('review_start'),
    reviewDone: count('review_done'),
    winbackView: count('winback_view'),
    winbackKeep: count('winback_keep'),
    ttsPlay: count('tts_play'),
    transcriptOpen: count('transcript_open'),
    recapAgain: count('recap_again'),
    shopOpen: count('shop_open'), shopBuy: count('shop_buy'), questClaim: count('quest_claim'), chestOpen: count('chest_open'), freezeUsed: count('freeze_used'),
    cancelReasons: d.reasons || {},
    errors: [...byMsg.values()].sort((a, b) => b.n - a.n).slice(0, 15),
  };
}
