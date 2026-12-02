/**
 * 账户余额查询：只接明确提供余额接口的厂家，其余明确提示“不支持”。
 *
 * 支持：
 *   deepseek     GET https://api.deepseek.com/user/balance
 *   openrouter   GET https://openrouter.ai/api/v1/credits
 *   moonshot     GET https://api.moonshot.cn/v1/users/me/balance
 *   siliconflow  GET https://api.siliconflow.cn/v1/user/info
 *
 * 单次成本仍按 token 单价估算；余额是账户剩余，不是单次账单。
 */
let cache = { at: 0, key: '', value: null };
const CACHE_MS = 60_000;

function detectProvider(config) {
  const base = String(config && config.aiBaseUrl || '').toLowerCase();
  if (base.includes('api.deepseek.com')) return 'deepseek';
  if (base.includes('openrouter.ai')) return 'openrouter';
  if (base.includes('api.moonshot.cn')) return 'moonshot';
  if (base.includes('api.siliconflow.cn')) return 'siliconflow';
  return 'unknown';
}

function pickData(payload) {
  if (payload && payload.data && typeof payload.data === 'object') return payload.data;
  return payload || {};
}

async function requestJson(url, key, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch (error) {
    return { ok: false, error: controller.signal.aborted ? '查询超时' : String(error && error.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

function normalize(provider, payload) {
  if (provider === 'deepseek') {
    const data = payload || {};
    const balances = Array.isArray(data.balance_infos)
      ? data.balance_infos.map((item) => ({
        currency: String(item.currency || 'CNY'),
        total: Number(item.total_balance || 0),
        granted: Number(item.granted_balance || 0),
        toppedUp: Number(item.topped_up_balance || 0),
      }))
      : [];
    return { supported: true, ok: true, provider, balances };
  }
  if (provider === 'openrouter') {
    const data = pickData(payload);
    const credits = Number(data.total_credits || 0);
    const usage = Number(data.total_usage || 0);
    return {
      supported: true,
      ok: true,
      provider,
      balances: [{ currency: 'USD', total: credits - usage, granted: 0, toppedUp: credits }],
    };
  }
  if (provider === 'moonshot') {
    const data = pickData(payload);
    return {
      supported: true,
      ok: true,
      provider,
      balances: [{
        currency: 'CNY',
        total: Number(data.available_balance ?? data.total_balance ?? 0),
        granted: Number(data.voucher_balance || 0),
        toppedUp: Number(data.cash_balance || 0),
      }],
    };
  }
  if (provider === 'siliconflow') {
    const data = pickData(payload);
    const total = Number(data.totalBalance ?? data.balance ?? data.chargeBalance ?? 0);
    return {
      supported: true,
      ok: true,
      provider,
      balances: [{ currency: 'CNY', total, granted: 0, toppedUp: total }],
    };
  }
  return { supported: false, reason: 'unknown', provider };
}

async function fetchBalance(config, provider = 'auto', fetchImpl = globalThis.fetch) {
  const chosen = String(provider || 'auto').toLowerCase();
  if (chosen === 'none') return { supported: false, reason: 'disabled' };
  const actual = chosen === 'auto' ? detectProvider(config) : chosen;
  if (!['deepseek', 'openrouter', 'moonshot', 'siliconflow'].includes(actual)) {
    return { supported: false, reason: 'unknown', provider: actual };
  }
  const key = String(config && config.aiApiKey || '').trim();
  if (!key) return { supported: true, ok: false, provider: actual, error: '未配置 aiApiKey' };

  const cacheKey = `${actual}|${key.slice(-8)}`;
  if (cache.value && cache.key === cacheKey && Date.now() - cache.at < CACHE_MS) return cache.value;

  const endpoints = {
    deepseek: 'https://api.deepseek.com/user/balance',
    openrouter: 'https://openrouter.ai/api/v1/credits',
    moonshot: 'https://api.moonshot.cn/v1/users/me/balance',
    siliconflow: 'https://api.siliconflow.cn/v1/user/info',
  };
  const res = await requestJson(endpoints[actual], key, fetchImpl);
  if (!res.ok) {
    return { supported: true, ok: false, provider: actual, error: res.error };
  }
  const value = normalize(actual, res.data);
  cache = { at: Date.now(), key: cacheKey, value };
  return value;
}

module.exports = { fetchBalance, detectProvider };
