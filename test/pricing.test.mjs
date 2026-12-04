import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createPricing,
  resolveBuiltin,
  normalizeModel,
  isDeepSeekPeak,
} = require('../lib/pricing.js');
const { computeCost } = require('../lib/metrics.js');

const PEAK = Date.UTC(2026, 11, 4, 2, 0); // 周五北京时间 10:00
const OFF_PEAK = Date.UTC(2026, 11, 4, 5, 0); // 周五北京时间 13:00

test('DeepSeek 峰谷价与旧模型名匹配', () => {
  assert.equal(isDeepSeekPeak(PEAK), true);
  assert.equal(isDeepSeekPeak(OFF_PEAK), false);

  const peak = resolveBuiltin('deepseek-flash', PEAK);
  assert.equal(peak.input, 2);
  assert.equal(peak.output, 8);
  assert.equal(peak.cache, 0.04);

  const off = resolveBuiltin('deepseek-flash', OFF_PEAK);
  assert.equal(off.input, 1);
  assert.equal(off.output, 4);

  assert.equal(resolveBuiltin('deepseek-v4-flash-vision-exp', PEAK).input, 2);
  assert.equal(resolveBuiltin('deepseek-v4-pro', PEAK).output, 27);
  assert.equal(normalizeModel('deepseek-ai/DeepSeek-V4.1-Flash-1017'), 'deepseek-v4.1-flash-1017');
});

test('Moonshot 官方价', () => {
  const price = resolveBuiltin('moonshot-v1-32k', PEAK);
  assert.equal(price.input, 5);
  assert.equal(price.output, 20);
  assert.equal(price.cache, 5);
  assert.equal(resolveBuiltin('moonshot-v1-8k-vision-preview', PEAK).output, 10);
});

test('computeCost 自动使用峰谷价', () => {
  const auto = { resolve: (model, at) => resolveBuiltin(model, at) };
  const cost = computeCost(
    { prompt: 2_000_000, completion: 1_000_000, cache: 1_000_000, reasoning: 0 },
    {},
    'deepseek-flash',
    PEAK,
    auto,
  );
  // 1M 未命中 × 2 + 1M 缓存 × 0.04 + 1M 输出 × 8
  assert.equal(Number(cost.toFixed(2)), 10.04);
});

test('手动表支持通配，且优先于自动价', () => {
  const auto = { resolve: () => resolveBuiltin('deepseek-flash', PEAK) };
  const cost = computeCost(
    { prompt: 1_000_000, completion: 1_000_000, cache: 0, reasoning: 0 },
    { pricing: [{ model: 'deepseek-*', input: 3, output: 6, cache: 1 }] },
    'deepseek-v4-pro',
    PEAK,
    auto,
  );
  assert.equal(cost, 9);
});

test('LiteLLM 在线价目表按汇率换算，可注入 fetch', async () => {
  const pricing = createPricing({
    config: { priceSource: 'auto', usdToCny: 7.2 },
    provider: 'openrouter',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        'vendor/some-model': {
          input_cost_per_token: 0.0000005,
          output_cost_per_token: 0.000002,
          cache_read_input_token_cost: 0.0000001,
          litellm_provider: 'openrouter',
          mode: 'chat',
        },
        'vendor/embedding': {
          input_cost_per_token: 0.0000001,
          output_cost_per_token: 0,
          mode: 'embedding',
        },
      }),
    }),
  });
  assert.equal((await pricing.refresh()).ok, true);
  const price = pricing.resolve('some-model', PEAK);
  // 0.5 美元/M × 7.2
  assert.equal(Number(price.input.toFixed(2)), 3.6);
  assert.equal(Number(price.output.toFixed(2)), 14.4);
  assert.equal(price.currency, 'CNY');
  assert.equal(pricing.resolve('embedding', PEAK), null);
});

test('未知模型返回 null，关闭自动计费也不报错', () => {
  assert.equal(resolveBuiltin('gpt-4o-mini', PEAK), null);
  const off = createPricing({ config: { priceSource: 'off' } });
  assert.equal(off.resolve('deepseek-flash', PEAK), null);
});
