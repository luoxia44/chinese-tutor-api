// server.js — entry point. Static file serving + JSON API that orchestrates the four
// decoupled modules (voice / companion / memory / avatar-via-data). Zero npm deps: built-in http.
// ≙ the role of ConversationViewModel (orchestration) + app routing in SwiftUI (SPEC §6.1).
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';

import { config, ROOT } from './config.js';
import { CompanionRepository } from './core/companions/CompanionRepository.js';
import { assembleSystemPrompt, describeLevel } from './core/prompt/PromptAssembler.js';
import { MemoryStore, hydrateMemory } from './core/memory/MemoryStore.js';
import { createBrain } from './core/llm/Brain.js';
import { createVoiceEngine } from './core/voice/VoiceEngine.js';
import { Summarizer } from './core/llm/Summarizer.js';
import { Coach } from './core/llm/Coach.js';
import { Hinter } from './core/llm/Hinter.js';
import { streamMiniMaxSentences } from './core/llm/streamChat.js';
import { attachRealtime, VOICE_FOR } from './core/realtime/QwenRealtimeProxy.js';
import { synthesizePhrase, phraseTtsAvailable } from './core/voice/QwenPhraseTts.js';
import { privacyHtml, termsHtml, supportHtml } from './legal.js';
import { collectStats, adminHtml } from './admin.js';
import { recordEvent } from './core/Events.js';

const brain = createBrain();
const voice = createVoiceEngine();
const summarizer = new Summarizer();
const coach = new Coach();
const hinter = new Hinter();

// ── 点读发音（/api/tts）的缓存与限流 ──
// 进程内存就够：同一句话被反复点的概率很高（闪卡、任务示范句人人都一样），
// 重启丢了也只是多合成一次。千问回的是 wav，一句 90–170KB，150 条封顶二十几 MB。
const TTS_MAX_CHARS = 80;
const TTS_CACHE_MAX = 150;
const TTS_DAILY = 200;            // 每台设备每天最多新合成这么多句（命中缓存的不算）
const ttsCache = new Map();
const ttsQuota = new Map();       // userId → { day, n }
function ttsAllow(userId) {
  const day = new Date().toISOString().slice(0, 10);
  if (ttsQuota.size > 20000) ttsQuota.clear(); // 防止被随机 userId 撑爆内存
  const q = ttsQuota.get(userId);
  if (!q || q.day !== day) { ttsQuota.set(userId, { day, n: 1 }); return true; }
  if (q.n >= TTS_DAILY) return false;
  q.n += 1; return true;
}

const PUBLIC = resolve(ROOT, 'public');
const AVATARS = resolve(ROOT, 'avatars');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

// ───────────────────────── helpers ─────────────────────────
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}
async function serveStatic(res, baseDir, relPath, fallbackIndex = false) {
  let filePath = resolve(baseDir, '.' + normalize('/' + relPath));
  if (!filePath.startsWith(baseDir)) return sendJson(res, 403, { error: 'forbidden' });
  try {
    let s = await stat(filePath).catch(() => null);
    if ((!s || s.isDirectory()) && fallbackIndex) filePath = resolve(baseDir, 'index.html');
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

// 清理 LLM 回复：去掉括号注释、英文/拼音为主的行（Text-01 爱乱加，提速又干净）
function cleanReply(s) {
  if (!s) return s;
  s = s.replace(/[（(][^）)]*[）)]/g, ' ');     // 去掉 (…) / （…） 注释
  s = s.split(/\n+/).map((l) => l.trim()).filter((t) => {
    if (!t) return false;
    const ascii = (t.match(/[A-Za-z]/g) || []).length;
    const han = (t.match(/[一-鿿]/g) || []).length;
    return han >= ascii;                          // 中文不少于英文才保留（滤掉翻译/拼音行）
  }).join(' ');
  return s.replace(/\s+/g, ' ').trim();
}

// ───────────────────────── API ─────────────────────────
async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === 'GET' && p === '/api/config') {
    return sendJson(res, 200, { engine: config.engine, brain: brain.name, voice: voice.name });
  }

  // 通话中的"我该说什么"：根据最近几句对话给 3 句可以接的话
  if (req.method === 'POST' && p === '/api/hint') {
    const { companionId, transcript, lang = 'en' } = await readBody(req);
    const c = CompanionRepository.byId(companionId);
    if (!c) return sendJson(res, 404, { error: 'companion not found' });
    return sendJson(res, 200, { hints: await hinter.suggest({ companion: c, transcript, lang }) });
  }

  // 点一下听发音：知识本 / 闪卡 / 收获屏 / 角色详情页里的任何一句中文。
  // 用角色自己的音色念——用户在通话里听到的是谁，回看时就还是谁。
  // 这是个公开接口而且每次合成都花钱，所以三道闸：只收短的中文句子、每台设备每天有上限、同一句话只合成一次。
  if (req.method === 'POST' && p === '/api/tts') {
    const { userId = '', companionId, text } = await readBody(req);
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > TTS_MAX_CHARS || !/[一-鿿]/.test(clean)) return sendJson(res, 400, { error: 'bad_text' });
    if (!userId || typeof userId !== 'string' || userId.length > 64) return sendJson(res, 400, { error: 'bad_user' });
    const c = CompanionRepository.byId(companionId);
    // 线上走千问（跟通话同一套音色）；本地只配了 MiniMax 时退回 MiniMax
    const useQwen = phraseTtsAvailable();
    const voiceId = useQwen ? (c ? VOICE_FOR(c) : 'Serena') : ((c && c.voiceId) || 'female-tianmei');
    const key = voiceId + '|' + clean;
    const hit = ttsCache.get(key);
    if (hit) { ttsCache.delete(key); ttsCache.set(key, hit); return sendJson(res, 200, { audio: hit }); } // 命中的挪到队尾 = LRU
    if (!ttsAllow(userId)) return sendJson(res, 429, { error: 'daily_limit' });
    try {
      const audio = useQwen ? await synthesizePhrase(clean, voiceId) : await voice.synthesize(clean, voiceId, { speechRate: 'normal' });
      if (!audio || !audio.audioBase64) return sendJson(res, 502, { error: 'tts_empty' });
      ttsCache.set(key, audio);
      if (ttsCache.size > TTS_CACHE_MAX) ttsCache.delete(ttsCache.keys().next().value);
      return sendJson(res, 200, { audio });
    } catch (e) {
      console.warn('[tts] phrase synth failed:', e.message);
      return sendJson(res, 502, { error: 'tts_failed' });
    }
  }

  // 漏斗埋点 + 客户端报错。永远回 204：埋点失败不该让客户端有任何感知
  if (req.method === 'POST' && p === '/api/event') {
    try { recordEvent(await readBody(req)); } catch {}
    res.writeHead(204); return res.end();
  }

  if (req.method === 'GET' && p === '/api/companions') {
    return sendJson(res, 200, { companions: CompanionRepository.summaries() });
  }

  if (req.method === 'GET' && p.startsWith('/api/companions/')) {
    const id = decodeURIComponent(p.split('/').pop());
    const c = CompanionRepository.byId(id);
    return c ? sendJson(res, 200, c) : sendJson(res, 404, { error: 'companion not found' });
  }

  // Start a session: returns sessionId, the opening line (+ audio), and what memory was injected.
  if (req.method === 'POST' && p === '/api/session/start') {
    const { userId = 'demo-user', companionId } = await readBody(req);
    const c = CompanionRepository.byId(companionId);
    if (!c) return sendJson(res, 404, { error: 'companion not found' });

    const memoryBlock = MemoryStore.buildInjection(userId, companionId);
    const systemPrompt = assembleSystemPrompt(c, memoryBlock);
    const sessionId = randomUUID();

    let audio = null;
    try {
      audio = await voice.synthesize(c.scenario.openingLine.zh, c.voiceId, { speechRate: c.level.constraints.speechRate });
    } catch (e) {
      console.warn('[tts] opening line synth failed:', e.message);
    }

    return sendJson(res, 200, {
      sessionId,
      opening: c.scenario.openingLine,
      audio,
      memoryInjected: memoryBlock,
      level: describeLevel(c),
      systemPromptPreview: systemPrompt, // shown in a "debug" drawer; great for the level-diff demo
    });
  }

  // One dialogue turn. Client holds the running transcript and sends it each time (stateless server).
  if (req.method === 'POST' && p === '/api/chat') {
    const { userId = 'demo-user', companionId, history = [] } = await readBody(req);
    const c = CompanionRepository.byId(companionId);
    if (!c) return sendJson(res, 404, { error: 'companion not found' });

    const memoryBlock = MemoryStore.buildInjection(userId, companionId);
    const systemPrompt = assembleSystemPrompt(c, memoryBlock);

    let reply;
    try {
      reply = await brain.reply(systemPrompt, history);
      reply = cleanReply(reply) || reply;
    } catch (e) {
      console.error('[brain] reply failed:', e.message);
      return sendJson(res, 502, { error: 'brain_failed', detail: e.message });
    }

    let audio = null;
    try {
      audio = await voice.synthesize(reply, c.voiceId, { speechRate: c.level.constraints.speechRate });
    } catch (e) {
      console.warn('[tts] synth failed:', e.message);
    }
    return sendJson(res, 200, { reply, audio });
  }

  // 流式对话（仅 minimax）：LLM 边生成边逐句 TTS，SSE 推前端 → 打电话实时感
  if (req.method === 'POST' && p === '/api/chat-stream') {
    const { userId = 'demo-user', companionId, history = [] } = await readBody(req);
    const c = CompanionRepository.byId(companionId);
    if (!c) return sendJson(res, 404, { error: 'companion not found' });
    if (config.engine !== 'minimax') return sendJson(res, 400, { error: 'stream_requires_minimax' });

    const memoryBlock = MemoryStore.buildInjection(userId, companionId);
    const systemPrompt = assembleSystemPrompt(c, memoryBlock);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (o) => { try { res.write('data: ' + JSON.stringify(o) + '\n\n'); } catch (e) {} };
    try {
      let spoken = '';
      await streamMiniMaxSentences(config.minimax, systemPrompt, history, async (sentence) => {
        const clean = cleanReply(sentence);
        if (!clean) return;                         // 跳过英文/拼音/括号注释句
        spoken += clean;
        let audio = null;
        try { audio = await voice.synthesize(clean, c.voiceId, { speechRate: c.level.constraints.speechRate }); }
        catch (e) { /* 单句合成失败则只发文本 */ }
        send({ type: 'sentence', text: clean, audio: audio && audio.audioBase64, mime: audio && audio.mime });
      });
      send({ type: 'done', reply: spoken });
    } catch (e) {
      console.error('[chat-stream]', e.message);
      send({ type: 'error', detail: e.message });
    }
    res.end();
    return;
  }

  // End session → summarize (async-style, but we await so the client gets the result to show)
  // → merge into memory. Verifies acceptance #3 on the *next* session.
  if (req.method === 'POST' && p === '/api/session/end') {
    const { sessionId = randomUUID(), userId = 'demo-user', companionId, transcript = [], durationSec = 0, locale = '', tz = '', lang = 'en' } = await readBody(req);
    if (!companionId) return sendJson(res, 400, { error: 'companionId required' });

    // 记录设备粗粒度地区（看板按国家/时区拆分，判断广告投放效果）。只存语言标签和时区名。
    if (locale || tz) {
      const prof = MemoryStore.getProfile(userId);
      if ((locale && prof.locale !== locale) || (tz && prof.tz !== tz)) {
        if (locale) prof.locale = String(locale).slice(0, 20);
        if (tz) prof.tz = String(tz).slice(0, 40);
        MemoryStore.saveProfile(prof);
      }
    }

    // 总结（记忆）和点评（知识本）是两次独立的 qwen-flash 调用 —— 并行跑，
    // 挂断后用户在等这个响应才看到收获屏，串行会白白多等一秒。
    const [summary, coaching] = await Promise.all([
      summarizer.summarize({ sessionId, userId, companionId, transcript, durationSec }),
      coach.analyze({ transcript, lang }),
    ]);

    // Pull out-of-band profile signals from the summarizer into the user profile.
    if (summary._preferredName || (summary._interests && summary._interests.length)) {
      const profile = MemoryStore.getProfile(userId);
      if (summary._preferredName && !profile.preferredName) profile.preferredName = summary._preferredName;
      // ⚠️ 兴趣必须和事实一样按角色隔离。第一版只隔离了 facts，兴趣仍是一个全局数组，
      // 结果广场舞李阿姨会知道用户跟 Vivian 聊过什么——用户看到的就是每个角色顶着
      // 同一串兴趣列表。兴趣本来就是从具体对话里提取的，跟事实没有区别。
      const known = new Set(profile.interests.map((x) => (typeof x === 'string' ? x : x && x.text)));
      for (const i of summary._interests || []) {
        if (i && !known.has(i)) { profile.interests.push({ text: i, companionId }); known.add(i); }
      }
      MemoryStore.saveProfile(profile);
    }
    delete summary._preferredName;
    delete summary._interests;

    if (durationSec) MemoryStore.addUsageSec(userId, durationSec); // 累计免费额度用量（服务端口径）
    const { profile, rel } = MemoryStore.applySessionSummary(userId, companionId, summary);
    // 点评里"可以说得更地道"的条目进知识本；win 只在本次收获屏出现，不入库（夸奖不需要复习）
    const added = MemoryStore.addNotebookEntries(userId, { companionId, sessionId, fixes: coaching.fixes });
    return sendJson(res, 200, {
      summary, coaching, notebookAdded: added.length,
      profileFacts: profile.facts.length, sessions: rel.sessionSummaries.length,
    });
  }

  // 已用免费秒数（客户端启动时同步，取 max(本地,服务端)，防清本地数据重置免费额度）
  if (req.method === 'GET' && p === '/api/usage') {
    const userId = url.searchParams.get('userId') || 'demo-user';
    // comp=true → 白名单用户，客户端据此解锁无限对话（见 billing.loadBilling）
    return sendJson(res, 200, { usedSec: MemoryStore.getUsageSec(userId), comp: config.compUsers.has(userId) });
  }

  // ── 知识本：跨对话累积的"更地道的说法" ──
  if (req.method === 'GET' && p === '/api/notebook') {
    const userId = url.searchParams.get('userId') || 'demo-user';
    return sendJson(res, 200, MemoryStore.getNotebook(userId));
  }
  if (req.method === 'POST' && p === '/api/notebook/mastered') {
    const { userId = 'demo-user', id, mastered = true } = await readBody(req);
    if (!id) return sendJson(res, 400, { error: 'id required' });
    return sendJson(res, 200, MemoryStore.setNotebookMastered(userId, id, mastered));
  }
  if (req.method === 'POST' && p === '/api/notebook/delete') {
    const { userId = 'demo-user', id } = await readBody(req);
    if (!id) return sendJson(res, 400, { error: 'id required' });
    return sendJson(res, 200, MemoryStore.deleteNotebookEntry(userId, id));
  }

  // ── Memory management (SPEC §4.4: 查看/删除) ──
  if (req.method === 'GET' && p === '/api/memory') {
    const userId = url.searchParams.get('userId') || 'demo-user';
    return sendJson(res, 200, MemoryStore.getAllForUser(userId));
  }
  if (req.method === 'POST' && p === '/api/memory/delete-fact') {
    const { userId = 'demo-user', factText } = await readBody(req);
    return sendJson(res, 200, MemoryStore.deleteFact(userId, factText));
  }
  if (req.method === 'POST' && p === '/api/memory/forget-companion') {
    const { userId = 'demo-user', companionId } = await readBody(req);
    MemoryStore.forgetCompanion(userId, companionId);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/memory/forget-all') {
    const { userId = 'demo-user' } = await readBody(req);
    MemoryStore.forgetEverything(userId);
    return sendJson(res, 200, { ok: true });
  }
  // 设置用户称呼（引导时填）→ AI 通话时会叫这个名字
  if (req.method === 'POST' && p === '/api/profile') {
    const { userId = 'demo-user', name } = await readBody(req);
    const profile = MemoryStore.getProfile(userId);
    profile.preferredName = (name || '').trim().slice(0, 24);
    MemoryStore.saveProfile(profile);
    return sendJson(res, 200, { ok: true, preferredName: profile.preferredName });
  }

  return sendJson(res, 404, { error: 'unknown endpoint' });
}

// ───────────────────────── router ─────────────────────────
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // CORS：允许 Expo/RN-web(:8090) 等跨源前端调用后端 API/立绘
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    // 运营数据面板：/admin?k=<ADMIN_KEY>（未配 ADMIN_KEY 则关闭，避免公网裸奔）
    if (url.pathname === '/admin') {
      const key = process.env.ADMIN_KEY || '';
      if (!key) { res.writeHead(404); return res.end('not found'); }
      // 密钥也可以放在 x-admin-key 请求头里：脚本读数据时不必把它写进 URL（URL 会进日志和浏览器历史）
      if (url.searchParams.get('k') !== key && req.headers['x-admin-key'] !== key) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('unauthorized'); }
      const stats = collectStats();
      if (url.searchParams.get('format') === 'json') return sendJson(res, 200, stats);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(adminHtml(stats));
    }
    if (url.pathname === '/privacy' || url.pathname === '/terms' || url.pathname === '/support') {
      const html = url.pathname === '/privacy' ? privacyHtml() : url.pathname === '/terms' ? termsHtml() : supportHtml();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/avatars/')) {
      return await serveStatic(res, AVATARS, url.pathname.replace('/avatars/', ''));
    }
    return await serveStatic(res, PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname, true);
  } catch (e) {
    console.error('[server] unhandled:', e);
    sendJson(res, 500, { error: 'internal', detail: e.message });
  }
});

attachRealtime(server, '/ws/realtime');

// 先从云端恢复记忆再对外服务（Render 免费档磁盘临时，重启即空；未配 Upstash 时是 no-op）
await hydrateMemory();

server.listen(config.port, () => {
  console.log(`\n  AI 中文口语陪练 (Phase 0 prototype)`);
  console.log(`  ▶ http://localhost:${config.port}`);
  console.log(`  engine: ${config.engine}  | brain: ${brain.name}  | voice: ${voice.name}\n`);
});
