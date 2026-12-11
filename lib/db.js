/**
 * qqgm-monitor 的 SQLite 存储。
 *
 * 用 Node 24 内置 node:sqlite，零原生依赖；WAL + 批量事务，
 * 写入在事件循环里排队，不阻塞 AI 回复。
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  group_id TEXT,
  user_id TEXT,
  model TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  model_ms INTEGER,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  cache_tokens INTEGER DEFAULT 0,
  reasoning_tokens INTEGER DEFAULT 0,
  cost REAL DEFAULT 0,
  status TEXT DEFAULT 'pending',
  error_kind TEXT,
  finish_reason TEXT,
  retries INTEGER DEFAULT 0,
  degraded INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_calls_started ON calls(started_at);
CREATE INDEX IF NOT EXISTS idx_calls_group ON calls(group_id, started_at);
CREATE INDEX IF NOT EXISTS idx_calls_trace ON calls(trace_id);

CREATE TABLE IF NOT EXISTS messages (
  trace_id TEXT PRIMARY KEY,
  group_id TEXT,
  user_id TEXT,
  message_id TEXT,
  received_at INTEGER NOT NULL,
  rendered_ms INTEGER,
  send_ms INTEGER,
  e2e_ms INTEGER,
  human_delay_ms INTEGER DEFAULT 0,
  chars INTEGER DEFAULT 0,
  ok INTEGER,
  idle INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at);

CREATE TABLE IF NOT EXISTS daily (
  day TEXT NOT NULL,
  group_id TEXT NOT NULL DEFAULT '',
  calls INTEGER DEFAULT 0,
  ok INTEGER DEFAULT 0,
  fail INTEGER DEFAULT 0,
  timeout INTEGER DEFAULT 0,
  parse_fail INTEGER DEFAULT 0,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  cache_tokens INTEGER DEFAULT 0,
  reasoning_tokens INTEGER DEFAULT 0,
  cost REAL DEFAULT 0,
  retries INTEGER DEFAULT 0,
  PRIMARY KEY(day, group_id)
);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  scope_kind TEXT,
  scope_id TEXT,
  category TEXT,
  chars INTEGER DEFAULT 0,
  removed INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_memories_at ON memories(at);

CREATE TABLE IF NOT EXISTS balance_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  currency TEXT,
  total REAL
);
CREATE INDEX IF NOT EXISTS idx_balance_at ON balance_snapshots(at);

CREATE TABLE IF NOT EXISTS moderation_actions (
  action_id TEXT PRIMARY KEY,
  ticket_id TEXT,
  at INTEGER NOT NULL,
  source TEXT NOT NULL,
  group_id TEXT,
  user_id TEXT,
  user_name TEXT,
  message_id TEXT,
  snippet TEXT,
  action TEXT NOT NULL,
  deleted INTEGER DEFAULT 0,
  duration_min INTEGER DEFAULT 0,
  reason TEXT,
  status TEXT DEFAULT 'executed',
  approver_id TEXT,
  dry_run INTEGER DEFAULT 0,
  trace_id TEXT,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mod_at ON moderation_actions(at);
CREATE INDEX IF NOT EXISTS idx_mod_group ON moderation_actions(group_id, at);
`;

class MonitorDb {
  constructor(file) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec(SCHEMA);
    // 老库迁移：messages 增加拟人延迟列；已存在时忽略。
    try { this.db.exec('ALTER TABLE messages ADD COLUMN human_delay_ms INTEGER DEFAULT 0'); } catch { /* 已存在 */ }
    this.queue = [];
    this.timer = null;
    this.closed = false;
    this.statements = new Map();
  }

  stmt(sql) {
    let item = this.statements.get(sql);
    if (!item) {
      item = this.db.prepare(sql);
      this.statements.set(sql, item);
    }
    return item;
  }

  enqueue(fn) {
    if (this.closed) return;
    this.queue.push(fn);
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 250);
    this.timer.unref?.();
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.queue.length || this.closed) return;
    const batch = this.queue.splice(0);
    try {
      this.db.exec('BEGIN');
      for (const fn of batch) fn();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  recordStart(payload) {
    this.enqueue(() => {
      this.stmt(`
        INSERT OR REPLACE INTO calls(call_id, trace_id, kind, group_id, user_id, model, started_at, status)
        VALUES(?,?,?,?,?,?,?, 'pending')
      `).run(
        String(payload.callId || ''),
        String(payload.traceId || ''),
        String(payload.kind || 'reply'),
        payload.groupId ? String(payload.groupId) : null,
        payload.userId ? String(payload.userId) : null,
        payload.model ? String(payload.model) : null,
        Number(payload.at || Date.now()),
      );
    });
  }

  recordEnd(payload, usage, cost) {
    this.enqueue(() => {
      this.stmt(`
        UPDATE calls SET
          ended_at=?, model_ms=?, prompt_tokens=?, completion_tokens=?, cache_tokens=?, reasoning_tokens=?,
          cost=?, status=?, error_kind=?, finish_reason=?, retries=?, degraded=?
        WHERE call_id=?
      `).run(
        Number(payload.endedAt || Date.now()),
        Number(payload.modelMs || 0),
        usage.prompt,
        usage.completion,
        usage.cache,
        usage.reasoning,
        cost,
        String(payload.status || 'ok'),
        payload.errorKind || null,
        payload.finishReason || null,
        Number(payload.retries || 0),
        payload.degradedToText ? 1 : 0,
        String(payload.callId || ''),
      );
      // 没有 start（插件重启/丢事件）时补一行，保证失败也进统计
      this.stmt(`
        INSERT OR IGNORE INTO calls(call_id, trace_id, kind, group_id, user_id, model, started_at, ended_at,
          model_ms, prompt_tokens, completion_tokens, cache_tokens, reasoning_tokens, cost, status, error_kind,
          finish_reason, retries, degraded)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        String(payload.callId || ''),
        String(payload.traceId || ''),
        String(payload.kind || 'reply'),
        payload.groupId ? String(payload.groupId) : null,
        null,
        payload.model ? String(payload.model) : null,
        Number(payload.startedAt || payload.endedAt || Date.now()),
        Number(payload.endedAt || Date.now()),
        Number(payload.modelMs || 0),
        usage.prompt,
        usage.completion,
        usage.cache,
        usage.reasoning,
        cost,
        String(payload.status || 'ok'),
        payload.errorKind || null,
        payload.finishReason || null,
        Number(payload.retries || 0),
        payload.degradedToText ? 1 : 0,
      );
    });
  }

  recordMessage(payload) {
    this.enqueue(() => {
      this.stmt(`
        INSERT INTO messages(trace_id, group_id, user_id, message_id, received_at)
        VALUES(?,?,?,?,?)
        ON CONFLICT(trace_id) DO UPDATE SET
          group_id=excluded.group_id, user_id=excluded.user_id, message_id=excluded.message_id
      `).run(
        String(payload.traceId || ''),
        payload.groupId ? String(payload.groupId) : null,
        payload.userId ? String(payload.userId) : null,
        payload.messageId ? String(payload.messageId) : null,
        Number(payload.at || Date.now()),
      );
    });
  }

  recordRendered(payload) {
    this.enqueue(() => {
      this.stmt(`
        UPDATE messages SET rendered_ms=?, chars=? WHERE trace_id=?
      `).run(
        Number(payload.renderedMs || 0),
        Number(payload.chars || 0),
        String(payload.traceId || ''),
      );
    });
  }

  recordSent(payload) {
    this.enqueue(() => {
      const traceId = String(payload.traceId || '');
      const at = Number(payload.at || Date.now());
      const e2e = Number(payload.e2eMs || 0);
      this.stmt(`
        INSERT INTO messages(trace_id, group_id, user_id, received_at, send_ms, e2e_ms, ok, human_delay_ms)
        VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(trace_id) DO UPDATE SET
          send_ms=excluded.send_ms, e2e_ms=excluded.e2e_ms, ok=excluded.ok,
          human_delay_ms=excluded.human_delay_ms
      `).run(
        traceId,
        payload.groupId ? String(payload.groupId) : null,
        null,
        at - e2e,
        Number(payload.sendMs || 0),
        e2e,
        payload.ok ? 1 : 0,
        Math.max(0, Number(payload.humanDelayMs || 0)),
      );
    });
  }

  recordMemory(payload) {
    this.enqueue(() => {
      this.stmt(`
        INSERT INTO memories(at, scope_kind, scope_id, category, chars, removed)
        VALUES(?,?,?,?,?,?)
      `).run(
        Number(payload.at || Date.now()),
        payload.scopeKind ? String(payload.scopeKind) : null,
        payload.scopeId ? String(payload.scopeId) : null,
        payload.category ? String(payload.category) : null,
        Number(payload.chars || 0),
        Number(payload.removed || 0),
      );
    });
  }

  recordBalance(payload) {
    this.enqueue(() => {
      this.stmt(`
        INSERT INTO balance_snapshots(at, currency, total) VALUES(?,?,?)
      `).run(
        Number(payload.at || Date.now()),
        String(payload.currency || 'CNY'),
        Number(payload.total || 0),
      );
    });
  }

  /** 今日余额快照的首尾差，近似账户消耗（含充值时会为负）。 */
  balanceToday(from, to) {
    const rows = this.all(
      'SELECT at, currency, total FROM balance_snapshots WHERE at>=? AND at<? ORDER BY at',
      [from, to],
    );
    if (!rows.length) return null;
    const first = rows[0];
    const last = rows[rows.length - 1];
    return {
      currency: last.currency || first.currency || 'CNY',
      first: first.total,
      last: last.total,
      spend: first.total - last.total,
      samples: rows.length,
    };
  }

  /**
   * 给还没有成本的历史调用按当前价目表回填，返回更新条数。
   * 只处理仍在明细表里的记录；已归档到 daily 的旧数据不重算。
   */
  recalcZeroCosts(costOf) {
    this.flush();
    const rows = this.db.prepare(`
      SELECT call_id, model, started_at, prompt_tokens, completion_tokens, cache_tokens
      FROM calls
      WHERE cost=0 AND (prompt_tokens>0 OR completion_tokens>0)
    `).all();
    if (!rows.length) return 0;
    const update = this.db.prepare('UPDATE calls SET cost=? WHERE call_id=?');
    let changed = 0;
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        const cost = Number(costOf(row));
        if (Number.isFinite(cost) && cost > 0) {
          update.run(cost, row.call_id);
          changed += 1;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return changed;
  }

  recordModerationAction(payload) {
    this.enqueue(() => {
      const at = Number(payload.at || Date.now());
      const actionId = String(payload.actionId || `mod-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
      this.stmt(`
        INSERT OR REPLACE INTO moderation_actions(
          action_id, ticket_id, at, source, group_id, user_id, user_name,
          message_id, snippet, action, deleted, duration_min, reason,
          status, approver_id, dry_run, trace_id, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        actionId,
        payload.ticketId ? String(payload.ticketId) : null,
        at,
        String(payload.source || 'ai'),
        payload.groupId ? String(payload.groupId) : null,
        payload.userId ? String(payload.userId) : null,
        payload.userName ? String(payload.userName) : null,
        payload.messageId ? String(payload.messageId) : null,
        payload.snippet ? String(payload.snippet).slice(0, 200) : null,
        String(payload.action || 'warn'),
        payload.deleted ? 1 : 0,
        Number(payload.durationMin || 0),
        payload.reason ? String(payload.reason).slice(0, 300) : null,
        String(payload.status || 'executed'),
        payload.approverId ? String(payload.approverId) : null,
        payload.dryRun ? 1 : 0,
        payload.traceId ? String(payload.traceId) : null,
        at,
      );
    });
  }

  recordModerationApproval(payload) {
    this.enqueue(() => {
      const updatedAt = Number(payload.at || Date.now());
      const status = String(payload.status || 'approved');
      const approverId = payload.approverId ? String(payload.approverId) : null;
      if (payload.actionId) {
        this.stmt(`
          UPDATE moderation_actions
          SET status=?, approver_id=COALESCE(?, approver_id), updated_at=?
          WHERE action_id=?
        `).run(status, approverId, updatedAt, String(payload.actionId));
      } else if (payload.ticketId) {
        this.stmt(`
          UPDATE moderation_actions
          SET status=?, approver_id=COALESCE(?, approver_id), updated_at=?
          WHERE ticket_id=?
        `).run(status, approverId, updatedAt, String(payload.ticketId));
      }
    });
  }

  listModerationActions({ groupId = '', limit = 50, since = 0 } = {}) {
    this.flush();
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    if (groupId) {
      return this.db.prepare(`
        SELECT * FROM moderation_actions
        WHERE group_id=? AND at>=?
        ORDER BY at DESC LIMIT ?
      `).all(String(groupId), Number(since) || 0, max);
    }
    return this.db.prepare(`
      SELECT * FROM moderation_actions
      WHERE at>=?
      ORDER BY at DESC LIMIT ?
    `).all(Number(since) || 0, max);
  }

  all(sql, params = []) {
    this.flush();
    return this.db.prepare(sql).all(...params);
  }

  get(sql, params = []) {
    this.flush();
    return this.db.prepare(sql).get(...params);
  }

  exec(sql) {
    this.flush();
    this.db.exec(sql);
  }

  prune(retentionDays) {
    const days = Math.max(1, Number(retentionDays) || 30);
    const cutoff = Date.now() - days * 86400_000;
    this.enqueue(() => {
      this.stmt(`
        INSERT INTO daily(day, group_id, calls, ok, fail, timeout, parse_fail,
          prompt_tokens, completion_tokens, cache_tokens, reasoning_tokens, cost, retries)
        SELECT date(started_at/1000, 'unixepoch', 'localtime'), COALESCE(group_id, ''),
          COUNT(*),
          SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END),
          SUM(CASE WHEN status!='ok' THEN 1 ELSE 0 END),
          SUM(CASE WHEN error_kind='timeout' THEN 1 ELSE 0 END),
          SUM(CASE WHEN error_kind='empty' THEN 1 ELSE 0 END),
          SUM(prompt_tokens), SUM(completion_tokens), SUM(cache_tokens), SUM(reasoning_tokens), SUM(cost), SUM(retries)
        FROM calls WHERE started_at < ?
        GROUP BY date(started_at/1000, 'unixepoch', 'localtime'), COALESCE(group_id, '')
        ON CONFLICT(day, group_id) DO UPDATE SET
          calls=excluded.calls, ok=excluded.ok, fail=excluded.fail,
          timeout=excluded.timeout, parse_fail=excluded.parse_fail,
          prompt_tokens=excluded.prompt_tokens, completion_tokens=excluded.completion_tokens,
          cache_tokens=excluded.cache_tokens, reasoning_tokens=excluded.reasoning_tokens,
          cost=excluded.cost, retries=excluded.retries
      `).run(cutoff);
      this.stmt('DELETE FROM calls WHERE started_at < ?').run(cutoff);
      this.stmt('DELETE FROM messages WHERE received_at < ?').run(cutoff);
      this.stmt('DELETE FROM moderation_actions WHERE at < ?').run(cutoff);
    });
  }

  close() {
    this.flush();
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }
}

module.exports = { MonitorDb };
