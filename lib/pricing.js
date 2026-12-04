/**
 * 自动计费：按模型名智能匹配厂家价格。
 *
 * 所有价格统一换算成“元 / 百万 token”。
 * 优先级（从高到低）：
 *   1. config.pricing 手动表（在 metrics.computeCost 里处理）
 *   2. config.priceInputPerM / priceOutputPerM 全局单价
 *   3. 本模块：DeepSeek 官方价 / Moonshot 官方价 / LiteLLM 在线价目表
 *
 * DeepSeek 官方价是峰谷价，按北京时间（UTC+8）周一至周五 9:00-12:00、14:00-18:00 计高峰；
 * 中国法定节假日暂按普通工作日处理，如需要可在 config.pricing 里手动覆盖。
 */
const fs = require('node:fs');
const path = require('node:path');

const LITELLM_URLS = [
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
  'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
];
const LITELLM_URL = LITELLM_URLS[0];

// [空闲价, 高峰价]，单位：元 / 百万 token
const DEEPSEEK = {
  flash: {
    input: [1, 2],
    output: [4, 8],
    cache: [0.02, 0.04],
  },
  pro: {
    input: [4.5, 9],
    output: [13.5, 27],
    cache: [0.15, 0.3],
  },
};

const MOONSHOT = {
  'moonshot-v1-8k': { input: 2, output: 10 },
  'moonshot-v1-32k': { input: 5, output: 20 },
  'moonshot-v1-128k': { input: 10, output: 30 },
};

function normalizeModel(model) {
  let value = String(model || '').trim().toLowerCase();
  if (!value) return '';
  if (value.includes('/')) value = value.split('/').pop();
  return value;
}

/** 北京时间周一至周五 9:00-12:00、14:00-18:00 为 DeepSeek 高峰时段。 */
function isDeepSeekPeak(at = Date.now()) {
  const date = new Date(Number(at) + 8 * 3600_000);
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return (minutes >= 9 * 60 && minutes < 12 * 60)
    || (minutes >= 14 * 60 && minutes < 18 * 60);
}

function deepseekFamily(model) {
  const key = normalizeModel(model);
  if (!key.startsWith('deepseek')) return '';
  if (/(^|[-_.])pro($|[-_.])/.test(key) || /reasoner/.test(key)) return 'pro';
  if (/flash/.test(key) || /^deepseek-chat/.test(key)) return 'flash';
  return '';
}

/** 内置官方价；匹配不到返回 null。 */
function resolveBuiltin(model, at = Date.now()) {
  const key = normalizeModel(model);
  const family = deepseekFamily(key);
  if (family) {
    const price = DEEPSEEK[family];
    const index = isDeepSeekPeak(at) ? 1 : 0;
    return {
      input: price.input[index],
      output: price.output[index],
      cache: price.cache[index],
      currency: 'CNY',
      source: `builtin:deepseek-${family}`,
    };
  }
  const moon = key.match(/^moonshot-v1-(8|32|128)k(?:-vision-preview)?$/);
  if (moon) {
    const price = MOONSHOT[`moonshot-v1-${moon[1]}k`];
    return { ...price, cache: price.input, currency: 'CNY', source: `builtin:moonshot-v1-${moon[1]}k` };
  }
  return null;
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 把 LiteLLM 的“美元 / token”原始表整理成可查找的索引。 */
function indexRemote(raw) {
  const byKey = new Map();
  const push = (key, item) => {
    const list = byKey.get(key);
    if (list) list.push(item);
    else byKey.set(key, [item]);
  };
  for (const [key, info] of Object.entries(raw || {})) {
    if (!info || typeof info !== 'object') continue;
    if (info.mode && info.mode !== 'chat') continue;
    const input = numberOrNull(info.input_cost_per_token);
    const output = numberOrNull(info.output_cost_per_token);
    if (input == null || output == null || (input === 0 && output === 0)) continue;
    const cache = numberOrNull(info.cache_read_input_token_cost);
    const item = {
      input,
      output,
      cache: cache == null ? input : cache,
      provider: String(info.litellm_provider || key.split('/')[0] || ''),
    };
    const lower = key.toLowerCase();
    push(lower, item);
    const short = normalizeModel(lower);
    if (short && short !== lower) push(short, item);
  }
  return byKey;
}

function readCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || !data.models) return null;
    const byKey = new Map();
    for (const [key, item] of Object.entries(data.models)) {
      const list = byKey.get(key);
      if (list) list.push(item);
      else byKey.set(key, [item]);
    }
    return { fetchedAt: Number(data.fetchedAt) || 0, byKey };
  } catch {
    return null;
  }
}

function writeCache(file, fetchedAt, byKey) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const models = {};
    for (const [key, list] of byKey) models[key] = list;
    fs.writeFileSync(file, JSON.stringify({ fetchedAt, models }), 'utf8');
  } catch {
    /* 缓存写不进去不影响计费 */
  }
}

function createPricing({
  config = {},
  logger = null,
  provider = 'unknown',
  cacheFile = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const source = ['auto', 'builtin', 'off'].includes(config.priceSource) ? config.priceSource : 'auto';
  const usdToCny = Number(config.usdToCny) > 0 ? Number(config.usdToCny) : 7.2;
  const refreshMs = Math.max(1, Number(config.priceRefreshHours) || 24) * 3600_000;

  let remote = new Map();
  let fetchedAt = 0;
  let loading = null;

  if (cacheFile) {
    const cached = readCache(cacheFile);
    if (cached) {
      remote = cached.byKey;
      fetchedAt = cached.fetchedAt;
    }
  }

  const resolveRemote = (model) => {
    if (!remote.size) return null;
    const full = String(model || '').trim().toLowerCase();
    const short = normalizeModel(full);
    const candidates = [];
    if (full) candidates.push(...(remote.get(full) || []));
    if (short && short !== full) candidates.push(...(remote.get(short) || []));
    if (!candidates.length) return null;
    const hit = candidates.find((item) => item.provider && item.provider === provider) || candidates[0];
    return {
      input: hit.input * 1e6 * usdToCny,
      output: hit.output * 1e6 * usdToCny,
      cache: hit.cache * 1e6 * usdToCny,
      currency: 'CNY',
      source: `litellm:${hit.provider || 'unknown'}`,
    };
  };

  const load = async () => {
    if (source === 'off') return { ok: false, reason: 'disabled' };
    if (source === 'builtin') return { ok: false, reason: 'builtin-only' };
    if (!fetchImpl) return { ok: false, reason: 'no-fetch' };
    if (Date.now() - fetchedAt < refreshMs && remote.size) {
      return { ok: true, cached: true, models: remote.size };
    }
    let lastError = null;
    for (const url of LITELLM_URLS) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
      try {
        const response = await fetchImpl(url, controller ? { signal: controller.signal } : {});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const raw = await response.json();
        const indexed = indexRemote(raw);
        if (!indexed.size) throw new Error('价目表为空');
        remote = indexed;
        fetchedAt = Date.now();
        if (cacheFile) writeCache(cacheFile, fetchedAt, remote);
        logger?.info?.(`自动价目表已更新：${remote.size} 个模型键（${new URL(url).host}）`);
        return { ok: true, models: remote.size };
      } catch (error) {
        lastError = error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    logger?.warn?.(`自动价目表拉取失败，沿用内置价/缓存：${String(lastError && lastError.message || lastError)}`);
    return { ok: false, reason: String(lastError && lastError.message || lastError) };
  };

  return {
    provider,
    get source() { return source; },
    refresh() {
      if (!loading) loading = load().finally(() => { loading = null; });
      return loading;
    },
    /** 返回 { input, output, cache, currency, source }，单位元/百万 token；未知返回 null。 */
    resolve(model, at = Date.now()) {
      if (source === 'off') return null;
      const builtin = resolveBuiltin(model, at);
      if (provider === 'deepseek' || provider === 'moonshot') {
        return builtin || resolveRemote(model);
      }
      return resolveRemote(model) || builtin;
    },
  };
}

module.exports = {
  createPricing,
  resolveBuiltin,
  normalizeModel,
  isDeepSeekPeak,
  DEEPSEEK,
  MOONSHOT,
  LITELLM_URL,
  LITELLM_URLS,
};
