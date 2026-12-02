import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const plugin = require('../index.js');

class Bus {
  constructor() {
    this.handlers = new Map();
  }

  on(event, handler) {
    const set = this.handlers.get(event) || new Set();
    set.add(handler);
    this.handlers.set(event, set);
    return () => set.delete(handler);
  }

  emit(event, payload) {
    for (const handler of this.handlers.get(event) || []) handler(payload);
  }
}

test('订阅 SDK 事件并写入 SQLite，stats msg 可查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqgm-monitor-int-'));
  const file = join(dir, 'monitor.sqlite');
  const bus = new Bus();
  const sdk = {
    version: '1.0.0',
    config: { allowedUserIds: [] },
    hooks: { version: 4 },
    events: bus,
  };
  const commands = [];
  const disposers = [];
  const ctx = {
    baseDir: dir,
    logger: () => ({ info() {}, warn() {} }),
    root: { get: (key) => (key === 'qqgmSdk' ? sdk : null) },
    on: (event, fn) => {
      if (event === 'dispose') disposers.push(fn);
    },
    command: (name) => ({
      action(fn) {
        commands.push({ name, fn });
        return this;
      },
    }),
  };

  plugin.apply(ctx, { dbFile: 'monitor.sqlite', retentionDays: 30 });
  try {
    const now = Date.now();
    bus.emit('message.received', {
      traceId: 't1', groupId: 'g1', userId: 'u1', messageId: 'm1', at: now,
    });
    bus.emit('ai.request.start', {
      traceId: 't1', callId: 'c1', kind: 'reply', groupId: 'g1', model: 'm', at: now,
    });
    bus.emit('ai.request.end', {
      traceId: 't1', callId: 'c1', kind: 'reply', groupId: 'g1', model: 'm',
      startedAt: now, endedAt: now + 100, modelMs: 100, status: 'ok',
      usage: { prompt_tokens: 10, completion_tokens: 2 }, finishReason: 'stop', retries: 0,
    });
    bus.emit('ai.reply.rendered', { traceId: 't1', renderedMs: 20, chars: 5 });
    bus.emit('ai.reply.sent', { traceId: 't1', ok: true, sendMs: 30, e2eMs: 150, at: now + 200 });

    await new Promise((resolve) => setTimeout(resolve, 400));

    const db = new DatabaseSync(file);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM calls').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1);
    const call = db.prepare('SELECT * FROM calls').get();
    assert.equal(call.status, 'ok');
    assert.equal(call.prompt_tokens, 10);
    db.close();

    const stats = commands.find((item) => String(item.name).startsWith('stats'));
    assert.ok(stats, '应注册 stats 指令');
    const sent = [];
    const session = {
      userId: '1',
      author: { roles: ['owner'] },
      send: async (text) => sent.push(text),
    };
    await stats.fn({ session }, 'msg', 't1');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /E2E/);
    assert.match(sent[0], /in 10/);
  } finally {
    for (const fn of disposers) fn();
    rmSync(dir, { recursive: true, force: true });
  }
});
