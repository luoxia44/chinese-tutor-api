// QwenPhraseTts — 单句点读发音，走阿里百炼的 qwen3-tts-flash。
//
// 为什么不用 MiniMax：线上只配了 DASHSCOPE_API_KEY（通话走千问实时），没有 MiniMax 的 key。
// 好处是音色跟通话里是同一套名字，用户回看时听到的还是那个人。
//
// 实测（2026-12）：
//   - 返回的是一个临时 wav 链接（24kHz 单声道，一句话 90–170KB），要再下载一次。
//   - 实时音色里的 Tina / Harvey 在这个模型上不存在，下面映射到最接近的。
//   - 并发一高就回 429，所以失败时等一下重试一次。
//   - 没有语速参数。慢速由客户端播放器变速实现，不用为慢速再合成一遍。
import { config } from '../../config.js';

const URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const MODEL = process.env.QWEN_TTS_MODEL || 'qwen3-tts-flash';
const VOICE_MAP = { Tina: 'Cherry', Harvey: 'Ethan' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 千问回的 wav 是流式写出来的：RIFF 和 data 两处长度都是 0x7FFFFFxx 的占位值，不是真实长度。
// 浏览器能容忍，iOS 的 AVPlayer 不一定——所以在这里把两处长度改成真实值再下发。
function fixWavHeader(buf) {
  if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF') return buf;
  const di = buf.indexOf('data', 12, 'latin1');
  if (di < 0 || di + 8 > buf.length) return buf;
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.writeUInt32LE(buf.length - di - 8, di + 4);
  return buf;
}
const toAudio = (buf) => ({ audioBase64: fixWavHeader(buf).toString('base64'), mime: 'audio/wav' });

export const phraseTtsAvailable = () => !!config.qwen.apiKey;

/** @returns {Promise<{audioBase64:string, mime:string}|null>} */
export async function synthesizePhrase(text, realtimeVoice) {
  const voice = VOICE_MAP[realtimeVoice] || realtimeVoice || 'Serena';
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(URL, {
      method: 'POST',
      signal: AbortSignal.timeout(9000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.qwen.apiKey },
      body: JSON.stringify({ model: MODEL, input: { text, voice, language_type: 'Chinese' } }),
    });
    if (r.status === 429 && attempt === 0) { await sleep(800); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`qwen tts ${r.status}: ${String(j.message || '').slice(0, 160)}`);
    const a = j.output && j.output.audio;
    if (a && a.data) return toAudio(Buffer.from(a.data, 'base64'));
    if (!a || !a.url) return null;
    const d = await fetch(a.url, { signal: AbortSignal.timeout(9000) });
    if (!d.ok) throw new Error('qwen tts download ' + d.status);
    return toAudio(Buffer.from(await d.arrayBuffer()));
  }
  return null;
}
