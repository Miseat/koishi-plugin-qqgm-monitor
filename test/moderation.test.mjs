import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MonitorDb } = require('../lib/db.js');

test('MonitorDb: 记录管控操作、更新踢人审批状态与按群查询', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-mon-mod-'));
  const file = path.join(dir, 'monitor.sqlite');
  const db = new MonitorDb(file);
  try {
    db.recordModerationAction({
      actionId: 'act-1',
      ticketId: 'K101',
      at: Date.now(),
      source: 'ai',
      groupId: '10001',
      userId: '20002',
      userName: '广告号',
      messageId: 'msg-1',
      snippet: '加我绿泡泡',
      action: 'propose_kick',
      deleted: true,
      durationMin: 0,
      reason: '谐音引流广告',
      status: 'pending_approval',
      dryRun: false,
      traceId: 'act-1',
    });

    let rows = db.listModerationActions({ groupId: '10001', limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending_approval');
    assert.equal(rows[0].ticket_id, 'K101');

    db.recordModerationApproval({
      actionId: 'act-1',
      ticketId: 'K101',
      status: 'approved',
      approverId: '99999',
    });

    rows = db.listModerationActions({ groupId: '10001', limit: 10 });
    assert.equal(rows[0].status, 'approved');
    assert.equal(rows[0].approver_id, '99999');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
