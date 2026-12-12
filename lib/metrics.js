/** 指标归一化、成本与百分位查询。 */

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeUsage(usage) {
  const u = usage || {};
  return {
    prompt: num(u.prompt_tokens ?? u.promptTokenCount ?? u.input_tokens),
    completion: num(u.completion_tokens ?? u.candidatesTokenCount ?? u.output_tokens),
    cache: num(
      u.prompt_cache_hit_tokens
      ?? u.cachedContentTokenCount
      ?? (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens),
    ),
    reasoning: num(
      (u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens)
      ?? u.reasoning_tokens,
    ),
  };
}

/** 手动价格表：完全匹配优先，其次支持 deepseek-* 这种通配。 */
function findManualPrice(prices, model) {
  const name = String(model || '');
  const exact = prices.find((item) => item && String(item.model) === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  return prices.find((item) => {
    const pattern = String(item && item.model || '').toLowerCase();
    if (!pattern.includes('*')) return false;
    const [prefix, suffix] = pattern.split('*');
    return lower.startsWith(prefix) && lower.endsWith(suffix || '');
  });
}

/**
 * 价格按“每百万 token”配置；缓存价只作用于 cache 那部分。
 * auto 为 pricing.js 的解析器，返回元/百万 token。
 */
function computeCost(usage, config, model, at = Date.now(), auto = null) {
  const prices = Array.isArray(config.pricing) ? config.pricing : [];
  const hit = findManualPrice(prices, model);
  const globalConfigured = Number(config.priceInputPerM) > 0
    || Number(config.priceOutputPerM) > 0
    || Number(config.priceCachePerM) > 0;
  let unit = null;
  if (hit) {
    const inputPerM = Number(hit.input ?? config.priceInputPerM ?? 0);
    unit = {
      input: inputPerM / 1e6,
      output: Number(hit.output ?? config.priceOutputPerM ?? 0) / 1e6,
      cache: Number(hit.cache ?? config.priceCachePerM ?? inputPerM) / 1e6,
    };
  } else if (globalConfigured) {
    const inputPerM = Number(config.priceInputPerM) || 0;
    unit = {
      input: inputPerM / 1e6,
      output: (Number(config.priceOutputPerM) || 0) / 1e6,
      cache: (Number(config.priceCachePerM) || inputPerM) / 1e6,
    };
  } else if (auto && typeof auto.resolve === 'function') {
    const price = auto.resolve(model, at);
    if (price) {
      unit = {
        input: Number(price.input) / 1e6,
        output: Number(price.output) / 1e6,
        cache: Number(price.cache ?? price.input) / 1e6,
      };
    }
  }
  if (!unit) unit = { input: 0, output: 0, cache: 0 };
  const billable = Math.max(0, usage.prompt - usage.cache);
  return billable * unit.input + usage.cache * unit.cache + usage.completion * unit.output;
}

function whereCalls({ from, to, groupId }) {
  let sql = 'started_at>=? AND started_at<?';
  const params = [from, to];
  if (groupId) {
    sql += ' AND group_id=?';
    params.push(String(groupId));
  }
  return { sql, params };
}

function whereMessages({ from, to, groupId }) {
  let sql = 'received_at>=? AND received_at<?';
  const params = [from, to];
  if (groupId) {
    sql += ' AND group_id=?';
    params.push(String(groupId));
  }
  return { sql, params };
}

function percentile(db, table, column, where, params, p) {
  const count = db.get(
    `SELECT COUNT(*) n FROM ${table} WHERE ${where} AND ${column} IS NOT NULL`,
    params,
  ).n;
  if (!count) return null;
  const offset = Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1));
  const row = db.get(
    `SELECT ${column} v FROM ${table} WHERE ${where} AND ${column} IS NOT NULL ORDER BY ${column} LIMIT 1 OFFSET ?`,
    [...params, offset],
  );
  return row ? row.v : null;
}

function percentiles(db, table, column, where, params) {
  return {
    p50: percentile(db, table, column, where, params, 0.5),
    p95: percentile(db, table, column, where, params, 0.95),
    p99: percentile(db, table, column, where, params, 0.99),
  };
}

function overheadPercentiles(db, { from, to, groupId }) {
  let where = 'm.received_at>=? AND m.received_at<?';
  const params = [from, to];
  if (groupId) {
    where += ' AND m.group_id=?';
    params.push(String(groupId));
  }
  const base = `FROM messages m LEFT JOIN (
      SELECT trace_id, SUM(model_ms) model_ms FROM calls GROUP BY trace_id
    ) c ON c.trace_id=m.trace_id
    WHERE ${where} AND m.e2e_ms IS NOT NULL`;
  const count = db.get(`SELECT COUNT(*) n ${base}`, params).n;
  if (!count) return { p50: null, p95: null, p99: null };
  const at = (p) => {
    const offset = Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1));
    const row = db.get(
      `SELECT m.e2e_ms - COALESCE(c.model_ms,0) v ${base} ORDER BY v LIMIT 1 OFFSET ?`,
      [...params, offset],
    );
    return row ? Math.max(0, row.v) : null;
  };
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

function percentileOf(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function tri(values) {
  if (!values.length) return { p50: null, p95: null, p99: null };
  return { p50: percentileOf(values, 0.5), p95: percentileOf(values, 0.95), p99: percentileOf(values, 0.99) };
}

/**
 * 按“一条回复消息”拆阶段（均为处理耗时，不含拟人延迟）：
 *   e2e = 收到→发出 - human_delay_ms
 *   model = 该 trace 下所有 reply 调用的模型耗时
 *   queue = e2e - model - render - send（触发/排队/组装）
 *   render = 输出过滤/表情等
 *   send = 发送耗时
 * 只用有 message 的 trace，保证各阶段能对上。
 */
function stageStats(db, { from, to, groupId }) {
  let where = 'm.received_at>=? AND m.received_at<?';
  const params = [from, to];
  if (groupId) {
    where += ' AND m.group_id=?';
    params.push(String(groupId));
  }
  const rows = db.all(`
    SELECT m.e2e_ms, m.rendered_ms, m.send_ms, m.human_delay_ms, c.model_ms
    FROM messages m
    LEFT JOIN (
      SELECT trace_id, SUM(model_ms) model_ms FROM calls WHERE kind='reply' GROUP BY trace_id
    ) c ON c.trace_id=m.trace_id
    WHERE ${where} AND m.e2e_ms IS NOT NULL
  `, params);

  const e2e = [];
  const model = [];
  const queue = [];
  const render = [];
  const send = [];
  const overhead = [];
  for (const row of rows) {
    const human = Math.max(0, Number(row.human_delay_ms) || 0);
    const total = Math.max(0, (Number(row.e2e_ms) || 0) - human);
    const m = Math.max(0, Number(row.model_ms) || 0);
    const s = Math.max(0, Number(row.send_ms) || 0);
    // 旧版主插件把 rendered_ms 记成“从开始到渲染完成”，会包含模型时间；夹到剩余区间，兼容旧数据
    const r = Math.min(Math.max(0, Number(row.rendered_ms) || 0), Math.max(0, total - m - s));
    e2e.push(total);
    model.push(m);
    render.push(r);
    send.push(s);
    queue.push(Math.max(0, total - m - r - s));
    overhead.push(Math.max(0, total - m));
  }
  return {
    count: rows.length,
    e2e: tri(e2e),
    model: tri(model),
    queue: tri(queue),
    render: tri(render),
    send: tri(send),
    overhead: tri(overhead),
  };
}

function cacheHitRate(cacheTokens, promptTokens) {
  const prompt = Number(promptTokens) || 0;
  const cache = Number(cacheTokens) || 0;
  if (prompt <= 0) return 0;
  return Number(Math.max(0, Math.min(1, cache / prompt)).toFixed(4));
}

function summary(db, { from, to, groupId }) {
  const callsWhere = whereCalls({ from, to, groupId });
  const agg = db.get(`
    SELECT
      COUNT(*) calls,
      COALESCE(SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END),0) ok,
      COALESCE(SUM(CASE WHEN status!='ok' THEN 1 ELSE 0 END),0) fail,
      COALESCE(SUM(CASE WHEN error_kind='timeout' THEN 1 ELSE 0 END),0) timeout,
      COALESCE(SUM(CASE WHEN error_kind='empty' THEN 1 ELSE 0 END),0) parse_fail,
      COALESCE(SUM(prompt_tokens),0) prompt_tokens,
      COALESCE(SUM(completion_tokens),0) completion_tokens,
      COALESCE(SUM(cache_tokens),0) cache_tokens,
      COALESCE(SUM(reasoning_tokens),0) reasoning_tokens,
      COALESCE(SUM(cost),0) cost,
      COALESCE(SUM(retries),0) retries
    FROM calls WHERE ${callsWhere.sql}
  `, callsWhere.params);

  const failures = db.all(`
    SELECT error_kind, COUNT(*) n FROM calls
    WHERE ${callsWhere.sql} AND status!='ok'
    GROUP BY error_kind ORDER BY n DESC
  `, callsWhere.params);

  const messagesWhere = whereMessages({ from, to, groupId });
  const stages = stageStats(db, { from, to, groupId });
  const groups = db.all(`
    SELECT group_id, COUNT(*) calls,
      COALESCE(SUM(CASE WHEN status!='ok' THEN 1 ELSE 0 END),0) fail,
      COALESCE(SUM(prompt_tokens),0) prompt_tokens,
      COALESCE(SUM(cache_tokens),0) cache_tokens,
      COALESCE(SUM(prompt_tokens+completion_tokens),0) tokens,
      COALESCE(SUM(cost),0) cost
    FROM calls
    WHERE ${callsWhere.sql} AND group_id IS NOT NULL AND group_id!=''
    GROUP BY group_id ORDER BY calls DESC LIMIT 8
  `, callsWhere.params).map((g) => ({
    ...g,
    cache_hit_rate: cacheHitRate(g.cache_tokens, g.prompt_tokens),
  }));

  const memory = db.get(
    'SELECT COUNT(*) n FROM memories WHERE at>=? AND at<?',
    [from, to],
  ).n;

  return {
    from,
    to,
    groupId: groupId || '',
    ...agg,
    cache_hit_rate: cacheHitRate(agg.cache_tokens, agg.prompt_tokens),
    failures,
    groups,
    memory,
    replyMessages: stages.count,
    ...stages,
  };
}

function messageDetail(db, traceId) {
  const id = String(traceId || '').trim();
  if (!id) return null;
  const message = db.get('SELECT * FROM messages WHERE trace_id=?', [id]);
  const calls = db.all('SELECT * FROM calls WHERE trace_id=? ORDER BY started_at', [id]);
  if (!message && !calls.length) return null;
  return { traceId: id, message, calls };
}

function daily(db, { from, to, groupId }) {
  const where = whereCalls({ from, to, groupId });
  return db.all(`
    SELECT date(started_at/1000, 'unixepoch', 'localtime') day,
      COUNT(*) calls,
      COALESCE(SUM(prompt_tokens),0) prompt_tokens,
      COALESCE(SUM(completion_tokens),0) completion_tokens,
      COALESCE(SUM(cost),0) cost
    FROM calls WHERE ${where.sql}
    GROUP BY day ORDER BY day
  `, where.params);
}

module.exports = {
  num,
  cacheHitRate,
  normalizeUsage,
  computeCost,
  summary,
  messageDetail,
  daily,
};
