const { OpenAI } = require('openai');

function textModelConfig(preferredModel) {
  return {
    apiKey: process.env.AI_TEXT_API_KEY || process.env.OPENAI_API_KEY || '',
    baseURL: process.env.AI_TEXT_BASE_URL || process.env.DASHSCOPE_BASE_URL || undefined,
    model: preferredModel || process.env.AI_TEXT_MODEL || 'deepseek-chat',
  };
}

function responseObject(content) {
  if (typeof content !== 'string') return null;
  const text = content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let value;
  try { value = JSON.parse(text); }
  catch {
    const start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { value = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

async function requestTextObject(config, body, { timeout, timeoutCode, maxRetries, signal }) {
  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL, maxRetries });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  try {
    const result = await client.chat.completions.create({ ...body, model: config.model }, { signal: requestSignal, timeout });
    return responseObject(result.choices?.[0]?.message?.content);
  } catch (error) {
    signal?.throwIfAborted();
    if (controller.signal.aborted || error?.name === 'APIConnectionTimeoutError') {
      throw Object.assign(new Error(timeoutCode), { status: 504 });
    }
    throw error;
  } finally { clearTimeout(timer); }
}

module.exports = { textModelConfig, requestTextObject };
