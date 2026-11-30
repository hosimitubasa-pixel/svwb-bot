// LLM provider：OpenAI 兼容接口（DeepSeek 等）。
//
// 只做一件事：发请求、收文本、超时中止。不做任何重试——
// 重试会吃光回合预算，超时由调用方降级到启发式（见 docs/architecture.md 第 4 节）。

import { config } from '../../config.js';

/**
 * @param {{system: string, user: string, timeoutMs?: number}} opts
 * @returns {Promise<{text: string, latencyMs: number, model: string}>}
 * @throws 网络错误 / 超时 / 非 2xx / 缺 key
 */
export async function chatJSON({ system, user, timeoutMs = config.timeBudget.llm }) {
  const { apiKey, baseUrl, model, temperature, maxTokens } = config.llm;
  if (!apiKey) throw new Error('missing_api_key');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' }, // 强制 JSON，避免解析失败
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`http_${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content ?? '';
    if (!text) throw new Error('empty_completion');

    return { text, latencyMs: Date.now() - t0, model };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`llm_timeout_${timeoutMs}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
