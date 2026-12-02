# @nestim/koishi-plugin-qqgm-monitor

AI 调用监控插件，配合 [`@nestim/koishi-plugin-qq-group-manager`](https://github.com/Miseat/koishi-plugin-qq-group-manager) **>= 1.5.0** 使用。

**不解析日志、不改主插件**：订阅 SDK v1 的 `ai.request.*` / `ai.reply.*` 事件，写入 SQLite。

## 指标

| 类别 | 内容 |
| --- | --- |
| Token / 成本 | 总计、分群、单条消息；输入/输出/缓存/推理分开 |
| 延迟 | 端到端、模型调用、调度+渲染 overhead；P50 / P95 / P99 |
| 失败 | 超时率、解析失败率、HTTP/网络错误、重试次数；失败调用也计入 |
| 单消息 | `[stats] msg <traceId>` 查看 queue/model/render/send span |

## 指令

```text
[stats]                  今日总计（含失败率/成本/余额）
[stats] here             当前群（只能在群里用）
[stats] group            当前群；私聊里显示分群 Top
[stats] group 1103369527 指定群
[stats] msg <traceId>    单条消息详情
[stats] daily            最近 7 天
[stats] p95 7d           最近 7 天分位
```

需要主人/管理员/账号白名单权限。

## 延迟口径

`P50 / P95 / P99` 是分位数：P50 = 一半请求比它快（中位数）；P95 = 95% 请求比它快；P99 = 99% 请求比它快。

- **E2E**：收到消息 → 回复发出；
- **排队/触发**：扣掉模型、渲染、发送后的剩余；
- **模型调用**：该条回复 trace 下所有 `reply` 模型调用（含修订）；
- **渲染/过滤**：输出过滤、表情插件等；
- **发送**：调用 OneBot 发送；
- **非模型开销**：E2E - 模型（排队 + 渲染 + 发送）。

只统计有回复消息的 trace，保证各阶段能对上；记忆整理/主动话题的模型调用不计入延迟样本，但计入 token 和失败统计。

## 余额与成本

- **成本**：按 token 单价估算。默认单价是 0，所以显示“成本未配置”，不是 API 不支持；在配置里填 `priceInputPerM / priceOutputPerM` 即可。
- **余额**：选 `balanceProvider` 对应厂家后查询真实账户余额，并记录快照，显示“今日账户消耗约 ¥X（余额 A → B）”。
- 支持：DeepSeek、OpenRouter、Moonshot、SiliconFlow；其他 API 选 `none`，只按 token 估算。

## 存储

- `data/qqgm-monitor.sqlite`（可配置）
- Node 24 内置 `node:sqlite`，WAL，零原生依赖
- 原始明细默认 30 天，更早按天汇总后删除
- 失败/超时/空响应也会写 `calls`，不会“只统计成功”

## 配置

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| 启用 | `true` | 关闭后不订阅事件 |
| 数据库文件 | `data/qqgm-monitor.sqlite` | 相对 Koishi 数据目录 |
| 明细保留天数 | `30` | 更早按天汇总 |
| 输入价格 | `0` | 元/百万 token；0 表示只统计 token |
| 输出价格 | `0` | 元/百万 token |
| 缓存价格 | `0` | 元/百万 token；0 时按输入价 |
| 余额查询厂家 | `auto` | `auto` / `deepseek` / `openrouter` / `moonshot` / `siliconflow` / `none` |

## 依赖

- 主插件 `>= 1.5.0`（提供 `qqgmSdk.events`）
- 未找到 SDK 时插件会等待 `ready` 并给出日志，不影响主插件运行

## 开源

MIT。
