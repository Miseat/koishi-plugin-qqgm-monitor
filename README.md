# @nestim/koishi-plugin-qqgm-monitor

> **这是主插件 [`@nestim/koishi-plugin-qq-group-manager`](https://github.com/Miseat/koishi-plugin-qq-group-manager) 的附属插件。**
> 主插件负责群管与 AI 调用；本插件只订阅它通过 `qqgmSdk.events` 发出的事件并落库统计。
> 需要先安装并启用主插件（>= 1.5.0，推荐 1.7.2+）。

AI 调用监控插件：Token/成本、延迟分位、失败率、余额、单消息 span。

**不解析日志、不改主插件**：订阅 SDK v1 的 `ai.request.*` / `ai.reply.*` 事件，写入 SQLite。

## 相关插件

| 插件 | 作用 |
| --- | --- |
| [`@nestim/koishi-plugin-qq-group-manager`](https://github.com/Miseat/koishi-plugin-qq-group-manager) | **主插件**：群管、消息管控、记忆、AI 回复、识图、定时提醒 |
| **[`@nestim/koishi-plugin-qqgm-monitor`](https://github.com/Miseat/koishi-plugin-qqgm-monitor)** | **本插件**：监控与计费 |
| [`@nestim/koishi-plugin-qqgm-webui`](https://github.com/Miseat/koishi-plugin-qqgm-webui) | 图形化管理台：总览/监控页直接读本插件的数据 |
| [`@nestim/koishi-plugin-qqgm-sqlite`](https://github.com/Miseat/koishi-plugin-qqgm-sqlite) | 统一数据库（记忆/黑名单/词库），监控数据不并入 |
| [`@nestim/koishi-plugin-qqgm-chat-style`](https://github.com/Miseat/koishi-plugin-qqgm-chat-style) | 聊天风格 |
| [`@nestim/koishi-plugin-qqgm-meme`](https://github.com/Miseat/koishi-plugin-qqgm-meme) | 表情包 |
| [`@nestim/koishi-plugin-qqgm-private`](https://github.com/Miseat/koishi-plugin-qqgm-private) | 私聊回复与主动私发 |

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

- **成本**：优先按 `pricing` 手动表；没有手动价时自动匹配：
  - DeepSeek 官方峰谷价（`deepseek-flash` / `deepseek-v4-pro`，按北京时间高峰/空闲自动切换）；
  - Moonshot 官方价（`moonshot-v1-8k/32k/128k`）；
  - 其他模型按模型名从 LiteLLM 公共价目表匹配，按 `usdToCny` 汇率换算成人民币；
  - 都匹配不到时显示“成本未配置”，可手动填 `priceInputPerM / priceOutputPerM` 或 `pricing` 表覆盖。
- **余额**：选 `balanceProvider` 对应厂家后查询真实账户余额并记录快照；余额只是参考，成本不再依赖余额差。
- 支持：DeepSeek、OpenRouter、Moonshot、SiliconFlow；其他 API 选 `none`，只按 token 自动估算。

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
| 自动计费 | `auto` | `auto` / `builtin` / `off` |
| 美元汇率 | `7.2` | LiteLLM 美元价换算人民币 |
| 价目表刷新 | `24` | 在线价目表刷新间隔（小时） |
| 手动价格表 | `[]` | 按模型覆盖，支持 `deepseek-*` 通配 |
| 输入价格 | `0` | 元/百万 token；0 表示交给自动匹配 |
| 输出价格 | `0` | 元/百万 token |
| 缓存价格 | `0` | 元/百万 token；0 时按输入价 |
| 余额查询厂家 | `auto` | `auto` / `deepseek` / `openrouter` / `moonshot` / `siliconflow` / `none` |

## 依赖

- 主插件 `>= 1.5.0`（提供 `qqgmSdk.events`）
- 未找到 SDK 时插件会等待 `ready` 并给出日志，不影响主插件运行

## 开源

MIT。
