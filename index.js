/**
 * qqgm-monitor：AI 调用监控（token/成本、延迟 P50/P95/P99、失败/重试、单消息 span）。
 *
 * 依赖主插件 1.5.0 的 sdk.events；不解析日志、不改主插件。
 * 存储用 Node 24 内置 node:sqlite。
 */
const path = require('node:path');
const { Schema } = require('koishi');
const { MonitorDb } = require('./lib/db');
const {
  normalizeUsage,
  computeCost,
  summary,
  messageDetail,
  daily,
} = require('./lib/metrics');
const { summaryText, groupText, messageText, tokens, money, priceConfigured } = require('./lib/format');
const { fetchBalance, detectProvider } = require('./lib/billing');
const { createPricing } = require('./lib/pricing');

const name = 'qqgm-monitor';
const inject = [];

const Config = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('启用监控。关闭后不再订阅事件，也不写数据库。'),
  dbFile: Schema.string().default('data/qqgm-monitor.sqlite')
    .description('SQLite 文件（相对 Koishi 数据目录）。'),
  retentionDays: Schema.natural().min(1).max(3650).default(30)
    .description('原始明细保留天数；更早的按天汇总后删除。'),
  priceInputPerM: Schema.number().min(0).default(0)
    .description('输入价格（元/百万 token）；0 表示只统计 token 不算钱。'),
  priceOutputPerM: Schema.number().min(0).default(0)
    .description('输出价格（元/百万 token）。'),
  priceCachePerM: Schema.number().min(0).default(0)
    .description('缓存命中价格（元/百万 token）；留 0 时默认按输入价。'),
  priceSource: Schema.union([
    Schema.const('auto').description('自动：内置官方价 + LiteLLM 在线价目表'),
    Schema.const('builtin').description('只用内置官方价（DeepSeek / Moonshot）'),
    Schema.const('off').description('关闭自动匹配，只用上面的手动单价'),
  ]).default('auto')
    .description('自动计费来源；手动 pricing 表始终最优先。'),
  usdToCny: Schema.number().min(0).default(7.2)
    .description('LiteLLM 价目表是美元价，按这个汇率换算成人民币。'),
  priceRefreshHours: Schema.natural().min(1).max(720).default(24)
    .description('在线价目表刷新间隔（小时）。'),
  pricing: Schema.array(Schema.object({
    model: Schema.string().required()
      .description('模型名；支持 deepseek-* 这种通配。'),
    input: Schema.number().min(0).default(0)
      .description('输入价（元/百万 token，缓存未命中）。'),
    output: Schema.number().min(0).default(0)
      .description('输出价（元/百万 token）。'),
    cache: Schema.number().min(0).default(0)
      .description('缓存命中价（元/百万 token）；0 表示按输入价。'),
  })).role('table').default([])
    .description('手动覆盖指定模型的价格，优先于自动匹配。'),
  balanceProvider: Schema.union([
    Schema.const('auto').description('自动识别（DeepSeek / OpenRouter / Moonshot / SiliconFlow）'),
    Schema.const('deepseek').description('DeepSeek：GET /user/balance'),
    Schema.const('openrouter').description('OpenRouter：GET /api/v1/credits'),
    Schema.const('moonshot').description('Moonshot：GET /v1/users/me/balance'),
    Schema.const('siliconflow').description('SiliconFlow：GET /v1/user/info'),
    Schema.const('none').description('不查询余额，只按 token 单价估算'),
  ]).default('auto')
    .description('余额/消耗查询厂家；不支持的 API 选 none 或看提示。'),
  debug: Schema.boolean().default(false)
    .description('打印每次写入/查询的调试日志。'),
});

function todayRange() {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return { from, to: from + 86400_000 };
}

function daysRange(days) {
  const to = Date.now() + 1;
  return { from: to - Math.max(1, days) * 86400_000, to };
}

function isAdmin(sdk, session) {
  const allowed = (sdk && sdk.config && sdk.config.allowedUserIds || []).map(String);
  if (allowed.includes(String(session && session.userId))) return true;
  const roles = (session && session.author && session.author.roles) || [];
  return roles.includes('owner') || roles.includes('admin');
}

function apply(ctx, config) {
  if (config.enabled === false) return;
  const logger = ctx.logger('qqgm-monitor');
  const file = path.resolve(ctx.baseDir || process.cwd(), String(config.dbFile || 'data/qqgm-monitor.sqlite'));

  let db;
  try {
    db = new MonitorDb(file);
  } catch (error) {
    logger.warn(`SQLite 初始化失败，监控不启用：${String(error)}`);
    return;
  }
  logger.info(`数据库 ${file}`);

  const findSdk = () => {
    try {
      return ctx.root.get('qqgmSdk');
    } catch {
      return null;
    }
  };

  const offs = [];
  let mounted = false;
  let pruneTimer = null;
  let balanceTimer = null;
  let pricingTimer = null;
  let pricing = null;

  /** 查一次余额、落快照，并算今日余额差（近似账户消耗）。 */
  const refreshBilling = async () => {
    const sdk = findSdk();
    let billing = null;
    try {
      billing = await fetchBalance(sdk && sdk.config, config.balanceProvider);
    } catch {
      billing = null;
    }
    if (billing && billing.ok) {
      for (const item of billing.balances || []) {
        db.recordBalance({ at: Date.now(), currency: item.currency, total: item.total });
      }
    }
    const range = todayRange();
    return {
      billing,
      spend: billing && billing.ok ? db.balanceToday(range.from, range.to) : null,
    };
  };

  const on = (event, handler) => {
    const sdk = findSdk();
    if (!sdk || !sdk.events || typeof sdk.events.on !== 'function') return false;
    offs.push(sdk.events.on(event, handler));
    return true;
  };

  const mount = (sdk) => {
    mounted = true;

    const provider = config.balanceProvider === 'auto'
      ? detectProvider(sdk.config)
      : config.balanceProvider;
    pricing = createPricing({
      config,
      logger,
      provider,
      cacheFile: path.join(ctx.baseDir || process.cwd(), 'data/qqgm-monitor-prices.json'),
    });
    const recalcCosts = () => {
      try {
        const changed = db.recalcZeroCosts((row) => computeCost({
          prompt: row.prompt_tokens || 0,
          completion: row.completion_tokens || 0,
          cache: row.cache_tokens || 0,
          reasoning: 0,
        }, config, row.model, row.started_at, pricing));
        if (changed) logger.info(`已按当前价目表回填 ${changed} 条历史调用的成本`);
      } catch (error) {
        logger.warn(`历史成本回填失败：${String(error)}`);
      }
    };
    const refreshPricing = () => pricing.refresh()
      .then(() => recalcCosts(), () => recalcCosts());
    refreshPricing();
    pricingTimer = setInterval(refreshPricing, Math.max(1, Number(config.priceRefreshHours) || 24) * 3600_000);
    pricingTimer.unref?.();

    on('message.received', (payload) => {
      if (config.debug) logger.info(`[event] message ${payload.traceId}`);
      db.recordMessage(payload);
    });
    on('ai.request.start', (payload) => {
      db.recordStart(payload);
    });
    on('ai.request.end', (payload) => {
      const usage = normalizeUsage(payload.usage);
      const at = payload.startedAt || payload.endedAt || Date.now();
      const cost = computeCost(usage, config, payload.model, at, pricing);
      if (config.debug) {
        logger.info(`[event] model ${payload.kind} ${payload.status} ${payload.modelMs}ms in=${usage.prompt} out=${usage.completion}`);
      }
      db.recordEnd(payload, usage, cost);
    });
    on('ai.reply.rendered', (payload) => {
      db.recordRendered(payload);
    });
    on('ai.reply.sent', (payload) => {
      db.recordSent(payload);
    });
    on('memory.committed', (payload) => {
      db.recordMemory(payload);
    });
    on('moderation.action', (payload) => {
      if (config.debug) logger.info(`[event] moderation.action ${payload.source} ${payload.action} group=${payload.groupId}`);
      db.recordModerationAction(payload);
    });
    on('moderation.approval', (payload) => {
      if (config.debug) logger.info(`[event] moderation.approval ${payload.ticketId} ${payload.status}`);
      db.recordModerationApproval(payload);
    });

    db.prune(config.retentionDays);
    pruneTimer = setInterval(() => db.prune(config.retentionDays), 6 * 3600_000);
    pruneTimer.unref?.();
    refreshBilling().catch(() => {});
    balanceTimer = setInterval(() => refreshBilling().catch(() => {}), 3600_000);
    balanceTimer.unref?.();

    logger.info(`已订阅 ${offs.length} 个 SDK 事件 | 明细保留 ${config.retentionDays} 天 | 手动价 入${config.priceInputPerM}/出${config.priceOutputPerM} | 自动计费 ${config.priceSource}（${provider}）`);
    if (config.debug) logger.info(`[debug] sdk=${sdk.version || '-'} hooks=${sdk.hooks && sdk.hooks.version}`);
  };

  const tryMount = () => {
    if (mounted) return true;
    const sdk = findSdk();
    if (!sdk || !sdk.events || typeof sdk.events.on !== 'function') return false;
    mount(sdk);
    return true;
  };

  if (!tryMount()) {
    ctx.on('ready', () => {
      if (!tryMount()) {
        logger.warn('未找到 qqgmSdk 事件总线：请确认主插件 >= 1.5.0 且已启用');
      }
    });
  }

  const runStats = async (session, sub, arg) => {
    if (!isAdmin(findSdk(), session)) {
      await session.send('只有主人/管理员可以查看监控。');
      return;
    }
    const sdk = findSdk();
    const key = String(sub || '').toLowerCase();
    const { billing, spend } = await refreshBilling();

    if (key === 'msg' && arg) {
      await session.send(messageText(messageDetail(db, arg), config));
      return;
    }

    if (key === 'group' && arg) {
      const range = todayRange();
      const data = summary(db, { ...range, groupId: arg });
      await session.send(groupText(data, billing, config, spend));
      return;
    }

    if (key === 'here' || (key === 'group' && !arg)) {
      const gid = String(session && session.guildId || '');
      if (gid) {
        const range = todayRange();
        const data = summary(db, { ...range, groupId: gid });
        await session.send(groupText(data, billing, config, spend));
        return;
      }
      if (key === 'here') {
        await session.send('请在群里使用 [stats] here。');
        return;
      }
    }

    if (key === 'group') {
      const range = todayRange();
      const data = summary(db, { ...range });
      if (!data.groups.length) {
        await session.send('今天还没有分群数据。');
        return;
      }
      const lines = ['今日分群失败率：'];
      for (const item of data.groups) {
        const cost = priceConfigured(config) ? money(item.cost) : '成本未配置';
        lines.push(`- ${item.group_id}：${item.calls} 次 / 失败 ${item.fail}（${((item.fail / Math.max(1, item.calls)) * 100).toFixed(1)}%） / ${tokens(item.tokens)} token / ${cost}`);
      }
      await session.send(lines.join('\n'));
      return;
    }

    if (key === 'daily') {
      const rows = daily(db, daysRange(7));
      if (!rows.length) {
        await session.send('最近 7 天没有数据。');
        return;
      }
      const lines = ['最近 7 天：'];
      for (const row of rows) {
        lines.push(`- ${row.day}：${row.calls} 次 / ${tokens(row.prompt_tokens + row.completion_tokens)} token / ${money(row.cost)}`);
      }
      await session.send(lines.join('\n'));
      return;
    }

    if (key === 'mod' || key === 'moderation') {
      const gid = arg ? String(arg) : String(session && session.guildId || '');
      const rows = db.listModerationActions({ groupId: gid, limit: 10 });
      if (!rows.length) {
        await session.send(gid ? `群 ${gid} 暂无管控记录。` : '暂无管控记录。');
        return;
      }
      const lines = [gid ? `群 ${gid} 最近 ${rows.length} 条管控记录：` : `最近 ${rows.length} 条管控记录：`];
      for (const r of rows) {
        const dt = new Date(r.at).toLocaleString('zh-CN', { hour12: false });
        const tag = `${r.source === 'ai' ? 'AI' : '规则'}${r.dry_run ? '/演练' : ''}`;
        const dur = r.duration_min ? ` ${r.duration_min}m` : '';
        const ticket = r.ticket_id ? ` #${r.ticket_id}` : '';
        const approver = r.approver_id ? ` 审批:${r.approver_id}` : '';
        lines.push(`- [${dt}] [${tag}] ${r.user_name || r.user_id} → ${r.action}${dur}${ticket} (${r.status}${approver})：${r.reason || '-'}`);
      }
      await session.send(lines.join('\n'));
      return;
    }

    if (key === 'p95') {
      const days = Math.max(1, Math.min(90, parseInt(String(arg || '7').replace(/\D/g, ''), 10) || 7));
      const data = summary(db, daysRange(days));
      await session.send(`${days} 天：\n${summaryText(data, billing, config, spend)}`);
      return;
    }

    const data = summary(db, todayRange());
    await session.send(summaryText(data, billing, config, spend));
  };

  ctx.command('stats [sub] [arg]', '查看 AI 调用统计')
    .action(({ session }, sub, arg) => runStats(session, sub, arg));

  // 兼容方括号写法：[stats] / [stats] msg <trace> / [stats] group 123
  const onBracketStats = async (session) => {
    const text = String(session && session.content || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[CQ:[^\]]+\]/g, ' ')
      .trim();
    const match = /^\[stats\](?:\s+([\s\S]*))?$/i.exec(text);
    if (!match) return false;
    const parts = String(match[1] || '').trim().split(/\s+/).filter(Boolean);
    await runStats(session, parts[0], parts[1]);
    return true;
  };
  if (typeof ctx.middleware === 'function') {
    // 前置换行：命中 [stats] 后不再往下传，避免 AI 把统计指令当聊天回复
    ctx.middleware(async (session, next) => {
      if (await onBracketStats(session)) return;
      return next();
    }, true);
  } else {
    ctx.on('message', (session) => {
      onBracketStats(session).catch((error) => logger.warn(`[stats] ${String(error)}`));
    });
  }

  ctx.on('dispose', () => {
    for (const off of offs) {
      try { off(); } catch { /* ignore */ }
    }
    offs.length = 0;
    mounted = false;
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    if (balanceTimer) {
      clearInterval(balanceTimer);
      balanceTimer = null;
    }
    db.close();
  });
}

module.exports = { name, inject, Config, apply };
