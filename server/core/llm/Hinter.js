// Hinter — 通话中的"我该说什么"提示。
//
// 动机（2026-12 的后台数据）：326 台打过电话的设备里，只有 131 台把 2 分钟免费额度用完，
// 平均通话 116 秒，86% 的人只打过一通。也就是说大多数人第一通电话没聊满两分钟就挂了。
// 搜 "learn chinese" 进来的多半是初学者，对面一开口全是中文，接不上话就走。
// 提示不替用户说话，只给 3 句此刻能接的话（带翻译），让他自己念出来。
//
// 和 Coach 的红线一致：角色本身绝不在通话中打断纠错。提示是用户主动点的。
import { config } from '../../config.js';

const LANG_NAME = { en: 'English', es: 'Spanish', ja: 'Japanese', ko: 'Korean', fr: 'French', pt: 'Portuguese' };
const MAX_HINTS = 3;
const MAX_ZH = 40;
const CJK = /[一-鿿]/;

const prompt = (c, langName) => `你在帮一个正在学中文的外国人打电话练口语。对方是 AI 角色「${c.name.zh}」，场景：${c.scenario.contextSetup || c.scenario.topic || ''}。
学习者水平：HSK ${c.level.hsk}。他现在卡住了，不知道接什么。

根据对话的最后几句，给出 ${MAX_HINTS} 句他此刻可以说的话：
- 必须是对 AI 最后一句话的自然回应，三句的意图要不同（比如：直接回答 / 反问一句 / 把话题往前推）。
- 用 HSK ${c.level.hsk} 以内的词，每句不超过 ${Math.max(6, Math.min(16, c.level.constraints.maxSentenceLength + 2))} 个字，口语化，像真人会说的。
- 不要给"请再说一遍""我听不懂"这类万能句。
- 三句都必须是「学习者」这一方说的话，站在他的身份上（比如他是顾客，就不要写出店员才会问的"要什么口味？""加糖吗？"）。反问只能问对方本人的事或向对方提要求。
- tr 是这句话的${langName}翻译。

只输出 JSON：{"hints":[{"zh":"…","tr":"…"}]}
IMPORTANT: every "tr" value must be written in ${langName}, never in Chinese.`;

export class Hinter {
  constructor(cfg = config.summarizer) { this.cfg = cfg; }

  /** @returns {Promise<{zh:string, tr:string}[]>} 拿不到就返回 []，客户端有自己的兜底句 */
  async suggest({ companion, transcript = [], lang = 'en' } = {}) {
    if (!this.cfg.apiKey || !companion) return [];
    const turns = (Array.isArray(transcript) ? transcript : [])
      .filter((m) => m && String(m.content || '').trim())
      .slice(-6)
      .map((m) => `${m.role === 'user' ? '学习者' : 'AI'}：${String(m.content).slice(0, 200)}`);
    // 一句都还没说：就接角色的开场白
    if (!turns.length) turns.push('AI：' + companion.scenario.openingLine.zh);
    // 实测 qwen-flash 偶尔会回一个空数组或坏掉的 JSON；通话中用户正等着，值得立刻再问一次
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const hints = await this._once(companion, turns, lang, attempt ? 0.2 : 0.5);
        if (hints.length) return hints;
        console.warn('[hint] 空结果，第 %d 次', attempt + 1);
      } catch (e) {
        console.warn('[hint] 第 %d 次失败: %s', attempt + 1, e.message);
      }
    }
    return [];
  }

  async _once(companion, turns, lang, temperature) {
      const res = await fetch(this.cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify({
          model: this.cfg.model,
          messages: [
            { role: 'system', content: prompt(companion, LANG_NAME[lang] || 'English') },
            { role: 'user', content: turns.join('\n') },
          ],
          temperature,
          max_tokens: 300,
        }),
        signal: AbortSignal.timeout(8000), // 通话中等不起：8 秒没回来就让客户端用兜底句
      });
      if (!res.ok) throw new Error('hint ' + res.status);
      const text = (await res.json())?.choices?.[0]?.message?.content || '{}';
      const raw = JSON.parse((text.match(/\{[\s\S]*\}/) || ['{}'])[0]);
      const seen = new Set();
      return (Array.isArray(raw.hints) ? raw.hints : [])
        .map((h) => ({ zh: String((h && h.zh) || '').trim().slice(0, MAX_ZH), tr: String((h && h.tr) || '').trim().slice(0, 120) }))
        .filter((h) => CJK.test(h.zh) && !seen.has(h.zh) && seen.add(h.zh))
        // 翻译被模型写成中文时宁可不显示（看不懂的翻译等于没有）
        .map((h) => (lang !== 'ja' && CJK.test(h.tr) ? { zh: h.zh, tr: '' } : h))
        .slice(0, MAX_HINTS);
  }
}
