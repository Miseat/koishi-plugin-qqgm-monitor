/** 文本格式化：给指令输出用，控制长度。 */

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

function pLine(label, p) {
  return `${label} P50 ${ms(p.p50)} / P95 ${ms(p.p95)} / P99 ${ms(p.p99)}`;
}

function dayLabel(from) {
  const d = new Date(from);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function failureText(s) {
  const other = Math.max(0, s.fail - s.timeout - s.parse_fail);
  return `失败 ${s.fail}（超时 ${s.timeout} / 解析 ${s.parse_fail} / 其他 ${other}）`;
}

function summaryText(s) {
  if (!s.calls) return '今天还没有 AI 调用数据。';
  const lines = [
    `今日（${dayLabel(s.from)}）`,
    `调用 ${s.calls} | 成功 ${s.ok} | ${failureText(s)} | 重试 ${s.retries}`,
    `Token ${tokens(s.prompt_tokens + s.completion_tokens)}（入 ${tokens(s.prompt_tokens)} / 出 ${tokens(s.completion_tokens)} / 缓存 ${tokens(s.cache_tokens)} / 推理 ${tokens(s.reasoning_tokens)}）| 成本 ${money(s.cost)}`,
    pLine('E2E', s.e2e),
    pLine('模型', s.model),
    pLine('调度+渲染', s.overhead),
  ];
  if (s.groups.length) {
    lines.push('分群 Top：');
    for (const item of s.groups.slice(0, 5)) {
      lines.push(`- ${item.group_id}：${item.calls} 次 / ${tokens(item.tokens)} token / ${money(item.cost)}`);
    }
  }
  if (s.memory) lines.push(`记忆写入：${s.memory} 次`);
  return lines.join('\n');
}

function groupText(s) {
  if (!s.calls) return `群 ${s.groupId} 今天还没有调用数据。`;
  return [
    `群 ${s.groupId}（今日 ${dayLabel(s.from)}）`,
    `调用 ${s.calls} | 成功 ${s.ok} | ${failureText(s)} | 重试 ${s.retries}`,
    `Token ${tokens(s.prompt_tokens + s.completion_tokens)}（入 ${tokens(s.prompt_tokens)} / 出 ${tokens(s.completion_tokens)}）| 成本 ${money(s.cost)}`,
    pLine('E2E', s.e2e),
    pLine('模型', s.model),
    pLine('调度+渲染', s.overhead),
  ].join('\n');
}

function messageText(detail) {
  if (!detail) return '没有找到这条 trace。';
  const { message, calls } = detail;
  const lines = [`消息 ${detail.traceId}`];
  if (message) {
    const at = new Date(message.received_at).toLocaleString('zh-CN', { hour12: false });
    lines.push(`群 ${message.group_id || '-'} / 用户 ${message.user_id || '-'} / ${at}`);
    lines.push(`E2E ${ms(message.e2e_ms)}（渲染 ${ms(message.rendered_ms)} / 发送 ${ms(message.send_ms)}）| 发送${message.ok ? '成功' : '失败'} | ${message.chars || 0} 字`);
  } else {
    lines.push('没有消息事件（主动话题或私聊调用）');
  }
  lines.push(`模型调用 ${calls.length} 次：`);
  for (const call of calls.slice(0, 8)) {
    const usage = `in ${tokens(call.prompt_tokens)} / out ${tokens(call.completion_tokens)} / cache ${tokens(call.cache_tokens)}`;
    lines.push(`- ${call.kind} ${call.status} ${ms(call.model_ms)} | ${usage} | ${money(call.cost)}${call.error_kind ? ` | ${call.error_kind}` : ''}`);
  }
  return lines.join('\n');
}

module.exports = {
  ms,
  tokens,
  money,
  summaryText,
  groupText,
  messageText,
};
