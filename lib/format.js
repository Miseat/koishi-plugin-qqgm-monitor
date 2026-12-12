/** 文本格式化：给指令输出用，控制长度，并把 Pxx/阶段讲清楚。 */

function ms(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}s`;
}

function tokens(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function money(value) {
  const n = Number(value) || 0;
  if (n >= 1) return `¥${n.toFixed(2)}`;
  if (n >= 0.01) return `¥${n.toFixed(3)}`;
  return `¥${n.toFixed(4)}`;
}

function pct(part, total) {
  const n = Number(total) || 0;
  if (!n) return '0%';
  return `${((Number(part) || 0) / n * 100).toFixed(1)}%`;
}

function dayLabel(from) {
  const d = new Date(from);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function failureText(s) {
  const other = Math.max(0, s.fail - s.timeout - s.parse_fail);
  return `失败 ${s.fail}（失败率 ${pct(s.fail, s.calls)}；超时 ${s.timeout} / 解析 ${s.parse_fail} / 其他 ${other}）`;
}

function priceConfigured(config) {
  if (Number(config && config.priceInputPerM) > 0) return true;
  if (Number(config && config.priceOutputPerM) > 0) return true;
  if (Array.isArray(config && config.pricing) && config.pricing.length) return true;
  return !config || config.priceSource !== 'off';
}

function costLine(s, config) {
  if (!priceConfigured(config)) {
    return '成本：自动计费已关闭且没有手动单价；打开 priceSource 或填 priceInputPerM / priceOutputPerM 后可估算';
  }
  return `成本：${money(s.cost)}（按模型单价自动估算）`;
}

function providerName(provider) {
  return {
    deepseek: 'DeepSeek',
    openrouter: 'OpenRouter',
    moonshot: 'Moonshot',
    siliconflow: 'SiliconFlow',
  }[provider] || provider || '当前 API';
}

function balanceLine(billing, spend) {
  if (!billing) return '';
  if (!billing.supported) {
    if (billing.reason === 'disabled') return '账户：未启用余额查询（只按 token 估算）';
    if (billing.reason === 'unknown') return '账户：未识别 API 厂家，请在监控配置选择对应厂家（或选 none）';
    return '账户：当前 API 不支持余额查询';
  }
  if (!billing.ok) return `账户：余额查询失败（${billing.error}）`;
  if (!billing.balances.length) return '账户：厂家未返回余额';
  const parts = billing.balances.map((item) => {
    const unit = item.currency === 'USD' ? '$' : '¥';
    return `${unit}${item.total.toFixed(2)}（赠金 ${unit}${item.granted.toFixed(2)} / 充值 ${unit}${item.toppedUp.toFixed(2)}）`;
  });
  let line = `账户：${providerName(billing.provider)} 余额 ${parts.join('；')}`;
  if (spend && spend.samples >= 2) {
    const unit = spend.currency === 'USD' ? '$' : '¥';
    const diff = Number(spend.spend) || 0;
    if (diff >= 0) {
      line += ` | 今日账户消耗约 ${unit}${diff.toFixed(2)}（余额 ${unit}${Number(spend.first).toFixed(2)} → ${unit}${Number(spend.last).toFixed(2)}）`;
    } else {
      line += ` | 今日余额增加 ${unit}${Math.abs(diff).toFixed(2)}（可能充值）`;
    }
  } else {
    line += ' | 今日消耗：样本不足（下次查询后计算）';
  }
  return line;
}

function pLine(label, p) {
  return `${label} P50 ${ms(p.p50)} / P95 ${ms(p.p95)} / P99 ${ms(p.p99)}`;
}

function stageLines(s) {
  if (!s.replyMessages) return ['延迟：暂无回复消息样本（只有模型调用）'];
  return [
    '延迟（P50=一半请求比它快；P95=95% 比它快；P99=99% 比它快）',
    `延迟样本：${s.replyMessages} 条回复（按消息统计，不含记忆/主动话题调用）`,
    `处理 E2E（收到消息→回复发出，扣除拟人延迟） P50 ${ms(s.e2e.p50)} / P95 ${ms(s.e2e.p95)} / P99 ${ms(s.e2e.p99)}`,
    `  ├ 排队/触发 ${pLine('', s.queue).trim()}`,
    `  ├ 模型调用 ${pLine('', s.model).trim()}`,
    `  ├ 渲染/过滤 ${pLine('', s.render).trim()}`,
    `  └ 发送 ${pLine('', s.send).trim()}`,
    `非模型开销（排队+渲染+发送，处理 E2E - 模型） P50 ${ms(s.overhead.p50)} / P95 ${ms(s.overhead.p95)} / P99 ${ms(s.overhead.p99)}`,
  ];
}

function summaryText(s, billing, config, spend) {
  if (!s.calls) return '今天还没有 AI 调用数据。';
  const lines = [
    `今日（${dayLabel(s.from)}）`,
    `调用 ${s.calls} | 成功率 ${pct(s.ok, s.calls)} | ${failureText(s)} | 重试 ${s.retries}`,
    `Token ${tokens(s.prompt_tokens + s.completion_tokens)}（入 ${tokens(s.prompt_tokens)} / 出 ${tokens(s.completion_tokens)} / 缓存 ${tokens(s.cache_tokens)}，命中率 ${pct(s.cache_tokens, s.prompt_tokens)} / 推理 ${tokens(s.reasoning_tokens)}）`,
    costLine(s, config),
    ...stageLines(s),
  ];
  if (s.groups.length) {
    lines.push('分群概览（失败率 / 缓存命中率）：');
    for (const item of s.groups.slice(0, 5)) {
      const cost = priceConfigured(config) ? money(item.cost) : '成本未配置';
      const cachePct = pct(item.cache_tokens || 0, item.prompt_tokens || 0);
      lines.push(`- ${item.group_id}：${item.calls} 次 / 失败 ${item.fail}（${pct(item.fail, item.calls)}） / 缓存命中 ${cachePct} / ${tokens(item.tokens)} token / ${cost}`);
    }
  }
  const account = balanceLine(billing, spend);
  if (account) lines.push(account);
  if (s.memory) lines.push(`记忆写入：${s.memory} 次`);
  return lines.join('\n');
}

function groupText(s, billing, config, spend) {
  if (!s.calls) return `群 ${s.groupId} 今天还没有调用数据。`;
  const lines = [
    `群 ${s.groupId}（今日 ${dayLabel(s.from)}）`,
    `调用 ${s.calls} | 成功率 ${pct(s.ok, s.calls)} | ${failureText(s)} | 重试 ${s.retries}`,
    `Token ${tokens(s.prompt_tokens + s.completion_tokens)}（入 ${tokens(s.prompt_tokens)} / 出 ${tokens(s.completion_tokens)} / 缓存 ${tokens(s.cache_tokens)}，命中率 ${pct(s.cache_tokens, s.prompt_tokens)}）`,
    costLine(s, config),
  ];
  const account = balanceLine(billing, spend);
  if (account) lines.push(account);
  return lines.join('\n');
}

function messageText(detail, config) {
  if (!detail) return '没有找到这条 trace。';
  const { message, calls } = detail;
  const lines = [`消息 ${detail.traceId}`];
  const modelMs = calls.reduce((sum, call) => sum + (Number(call.model_ms) || 0), 0);
  if (message) {
    const at = new Date(message.received_at).toLocaleString('zh-CN', { hour12: false });
    const render = Number(message.rendered_ms) || 0;
    const send = Number(message.send_ms) || 0;
    const e2e = Math.max(0, (Number(message.e2e_ms) || 0) - (Number(message.human_delay_ms) || 0));
    const queue = Math.max(0, e2e - modelMs - render - send);
    lines.push(`群 ${message.group_id || '-'} / 用户 ${message.user_id || '-'} / ${at}`);
    lines.push(`处理 E2E ${ms(e2e)}（排队 ${ms(queue)} / 模型 ${ms(modelMs)} / 渲染 ${ms(render)} / 发送 ${ms(send)}）| 发送${message.ok ? '成功' : '失败'} | ${message.chars || 0} 字`);
  } else {
    lines.push('没有消息事件（主动话题或私聊调用）');
  }
  lines.push(`模型调用 ${calls.length} 次：`);
  for (const call of calls.slice(0, 8)) {
    const usage = `in ${tokens(call.prompt_tokens)} / out ${tokens(call.completion_tokens)} / cache ${tokens(call.cache_tokens)}`;
    const cost = priceConfigured(config) ? money(call.cost) : '成本未配置';
    lines.push(`- ${call.kind} ${call.status} ${ms(call.model_ms)} | ${usage} | ${cost}${call.error_kind ? ` | ${call.error_kind}` : ''}`);
  }
  return lines.join('\n');
}

module.exports = {
  ms,
  tokens,
  money,
  pct,
  summaryText,
  groupText,
  messageText,
  priceConfigured,
};
