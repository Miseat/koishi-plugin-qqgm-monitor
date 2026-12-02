# 更新日志

本文件记录所有值得注意的变更。版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 1.0.2

### 改进

- `[stats]` 改为前置中间件：命中后不再把统计指令传给 AI，避免统计和聊天回复同时出现。

## 1.0.1

### 改进

- 支持 `[stats]` 方括号写法（`[stats] group 123` / `[stats] msg <trace>` / `[stats] p95 7d`），
  和 `stats` 指令共用同一套输出与权限检查。

## 1.0.0

### 首个版本

- 订阅主插件 SDK v1 事件：`message.received` / `ai.request.start/end` / `ai.reply.rendered/sent` / `memory.committed`
- SQLite 存储（Node 24 内置 `node:sqlite`，WAL，批量事务）
- token/成本：总计、分群、单条消息
- 延迟：E2E / 模型 / overhead，P50/P95/P99
- 失败：超时、解析失败、HTTP/网络错误、重试；失败调用也计入
- 指令：`[stats]` / `[stats] group` / `[stats] msg` / `[stats] daily` / `[stats] p95`
- 原始明细 30 天，更早按天汇总
