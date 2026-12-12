import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { MonitorDb } = require('../lib/db.js');
const {
  normalizeUsage,
  computeCost,
  summary,
  messageDetail,
} = require('../lib/metrics.js');
const { summaryText, messageText } = require('../lib/format.js');

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'qqgm-monitor-'));
  return {
    db: new MonitorDb(join(dir, 'test.sqlite')),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('usage 归一化覆盖 OpenAI/Gemini', () => {
  assert.deepEqual(normalizeUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_cache_hit_tokens: 50,
    completion_tokens_details: { reasoning_tokens: 5 },
  }), { prompt: 100, completion: 20, cache: 50, reasoning: 5 });

  assert.deepEqual(normalizeUsage({
    promptTokenCount: 80,
    candidatesTokenCount: 10,
    cachedContentTokenCount: 30,
  }), { prompt: 80, completion: 10, cache: 30, reasoning: 0 });
});

test('成本按缓存价和输出价拆分', () => {
  const usage = { prompt: 1_000_000, completion: 500_000, cache: 500_000, reasoning: 0 };
  const cost = computeCost(usage, {
    priceInputPerM: 2,
    priceOutputPerM: 8,
    priceCachePerM: 0.5,
  }, 'm');
  // (1M-0.5M)*2 + 0.5M*0.5 + 0.5M*8 = 1 + 0.25 + 4
  assert.equal(Number(cost.toFixed(2)), 5.25);
});

test('成功/失败/超时都进统计，并算出分位', () => {
  const { db, cleanup } = tempDb();
  try {
    const now = Date.now();
    db.recordMessage({ traceId: 't1', groupId: 'g1', userId: 'u1', messageId: 'm1', at: now });
    db.recordStart({ callId: 'c1', traceId: 't1', kind: 'reply', groupId: 'g1', model: 'm', at: now });
    db.recordEnd({
      callId: 'c1', traceId: 't1', kind: 'reply', groupId: 'g1',
      startedAt: now, endedAt: now + 100, modelMs: 100, status: 'ok',
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
      finishReason: 'stop',
    }, { prompt: 1000, completion: 100, cache: 0, reasoning: 0 }, 0.01);
    db.recordRendered({ traceId: 't1', renderedMs: 20, chars: 10 });
    db.recordSent({ traceId: 't1', groupId: 'g1', ok: true, sendMs: 30, e2eMs: 150, at: now + 200 });

    db.recordMessage({ traceId: 't2', groupId: 'g1', userId: 'u1', messageId: 'm2', at: now + 300 });
    db.recordStart({ callId: 'c2', traceId: 't2', kind: 'reply', groupId: 'g1', model: 'm', at: now + 300 });
    db.recordEnd({
      callId: 'c2', traceId: 't2', kind: 'reply', groupId: 'g1',
      startedAt: now + 300, endedAt: now + 900, modelMs: 600, status: 'error',
      errorKind: 'timeout', retries: 2,
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    }, { prompt: 0, completion: 0, cache: 0, reasoning: 0 }, 0);

    db.recordRendered({ traceId: 't2', renderedMs: 40, chars: 0 });
    db.recordSent({ traceId: 't2', groupId: 'g1', ok: false, sendMs: 0, e2eMs: 900, at: now + 1200 });

    db.flush();
    const data = summary(db, { from: 0, to: Date.now() + 10000 });
    assert.equal(data.calls, 2);
    assert.equal(data.ok, 1);
    assert.equal(data.fail, 1);
    assert.equal(data.timeout, 1);
    assert.equal(data.retries, 2);
    assert.equal(data.prompt_tokens, 1000);
    assert.ok(data.e2e.p50 >= 150);
    assert.ok(data.model.p95 >= 600);
    assert.ok(data.overhead.p50 >= 0);
    assert.match(summaryText(data), /失败 1（失败率 50.0%；超时 1/);

    const detail = messageDetail(db, 't1');
    assert.ok(detail);
    assert.equal(detail.calls.length, 1);
    assert.equal(detail.calls[0].status, 'ok');
    assert.match(messageText(detail), /E2E/);
  } finally {
    db.close();
    cleanup();
  }
});

test('没有数据时 summary 是零值，文本不报错', () => {
  const { db, cleanup } = tempDb();
  try {
    const data = summary(db, { from: 0, to: Date.now() });
    assert.equal(data.calls, 0);
    assert.equal(data.cache_hit_rate, 0);
    assert.equal(summaryText(data), '今天还没有 AI 调用数据。');
  } finally {
    db.close();
    cleanup();
  }
});

test('summary 计算全局与分群缓存命中率，并在文本输出中展示', () => {
  const { db, cleanup } = tempDb();
  try {
    const t = Date.now();
    db.recordStart({ callId: 'c1', traceId: 't1', kind: 'reply', groupId: 'g1', model: 'deepseek-chat', at: t });
    db.recordEnd({
      callId: 'c1', traceId: 't1', kind: 'reply', groupId: 'g1',
      startedAt: t, endedAt: t + 100, modelMs: 100, status: 'ok',
    }, { prompt: 1000, completion: 100, cache: 750, reasoning: 0 }, 0.01);
    db.recordStart({ callId: 'c2', traceId: 't2', kind: 'reply', groupId: 'g2', model: 'deepseek-chat', at: t + 200 });
    db.recordEnd({
      callId: 'c2', traceId: 't2', kind: 'reply', groupId: 'g2',
      startedAt: t + 200, endedAt: t + 300, modelMs: 100, status: 'ok',
    }, { prompt: 1000, completion: 100, cache: 250, reasoning: 0 }, 0.01);
    db.flush();

    const data = summary(db, { from: t - 1000, to: t + 5000 });
    assert.equal(data.cache_hit_rate, 0.5);
    const g1 = data.groups.find((g) => g.group_id === 'g1');
    const g2 = data.groups.find((g) => g.group_id === 'g2');
    assert.equal(g1.cache_hit_rate, 0.75);
    assert.equal(g2.cache_hit_rate, 0.25);
    const text = summaryText(data);
    assert.match(text, /命中率 50\.0%/);
    assert.match(text, /缓存命中 75\.0%/);
  } finally {
    db.close();
    cleanup();
  }
});
