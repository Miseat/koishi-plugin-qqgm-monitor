import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fetchBalance, detectProvider } = require('../lib/billing.js');

function fakeResponse(payload) {
  return { ok: true, json: async () => payload };
}

test('厂家识别', () => {
  assert.equal(detectProvider({ aiBaseUrl: 'https://api.deepseek.com/v1' }), 'deepseek');
  assert.equal(detectProvider({ aiBaseUrl: 'https://openrouter.ai/api/v1' }), 'openrouter');
  assert.equal(detectProvider({ aiBaseUrl: 'https://api.moonshot.cn/v1' }), 'moonshot');
  assert.equal(detectProvider({ aiBaseUrl: 'https://api.siliconflow.cn/v1' }), 'siliconflow');
  assert.equal(detectProvider({ aiBaseUrl: 'https://example.com' }), 'unknown');
});

test('DeepSeek 余额解析', async () => {
  const value = await fetchBalance({
    aiApiKey: 'sk-deepseek-test',
    aiBaseUrl: 'https://api.deepseek.com',
  }, 'deepseek', async () => fakeResponse({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' }],
  }));
  assert.equal(value.ok, true);
  assert.equal(value.provider, 'deepseek');
  assert.equal(value.balances[0].total, 12.34);
  assert.equal(value.balances[0].granted, 2);
});

test('OpenRouter 余额 = credits - usage', async () => {
  const value = await fetchBalance({
    aiApiKey: 'sk-or-test',
  }, 'openrouter', async () => fakeResponse({
    data: { total_credits: 20, total_usage: 5 },
  }));
  assert.equal(value.ok, true);
  assert.equal(value.balances[0].total, 15);
  assert.equal(value.balances[0].currency, 'USD');
});

test('Moonshot / SiliconFlow 解析', async () => {
  const moonshot = await fetchBalance({
    aiApiKey: 'sk-moon-test',
  }, 'moonshot', async () => fakeResponse({
    data: { available_balance: 8, voucher_balance: 3, cash_balance: 5 },
  }));
  assert.equal(moonshot.balances[0].total, 8);
  assert.equal(moonshot.balances[0].granted, 3);

  const silicon = await fetchBalance({
    aiApiKey: 'sk-sf-test',
  }, 'siliconflow', async () => fakeResponse({
    data: { totalBalance: 6.5 },
  }));
  assert.equal(silicon.balances[0].total, 6.5);
});

test('不支持的厂家/关闭查询有明确原因', async () => {
  assert.deepEqual(await fetchBalance({ aiBaseUrl: 'https://example.com' }, 'auto'), {
    supported: false,
    reason: 'unknown',
    provider: 'unknown',
  });
  assert.deepEqual(await fetchBalance({}, 'none'), { supported: false, reason: 'disabled' });
});
