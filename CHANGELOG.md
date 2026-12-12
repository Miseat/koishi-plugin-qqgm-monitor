# 更新日志

本文件记录所有值得注意的变更。版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 1.3.0-1（实验预发布）

### 新增

- `summary()` 新增全局 `cache_hit_rate` 与分群 `prompt_tokens` / `cache_tokens` / `cache_hit_rate` 指标；
- `[stats]` 与 `[stats] group <群号>` 指令输出同步展示总缓存命中率与分群缓存命中率。

### 兼容性

- 复用已有 `calls` / `daily_stats` 的 `cache_tokens` 与 `prompt_tokens` 列，无需改库迁移；实验分支 `exp/v1.3`，可按 tag `v1.3.0-1` 回滚。

## 1.2.0

### 新增

- SQLite 新增 `moderation_actions` 表，订阅主插件 1.8.0 的 `moderation.action` 与 `moderation.approval` 事件，持久化记录规则粗筛、AI 管控动作、演练模式标记与踢人审批结果；
- 新增 `[stats] mod [群号]` 命令，群内可查看最近管控操作与审批记录。

### 兼容性

- 老库启动时自动建表，无需手动迁移；配套主插件 `1.8.0` 与 WebUI `1.1.0`。

### 测试

- 全量测试通过。

## 1.2.0-1（实验预发布）

> 实验分支 `exp/v1.8` 服务器验收版本，配套主插件 `1.8.0-1`。

### 新增

- SQLite 新增 `moderation_actions` 表，订阅主插件 `moderation.action` 与 `moderation.approval` 事件，持久化记录规则粗筛、AI 管控动作、演练模式标记与踢人审批结果；
- 新增 `[stats] mod [群号]` 命令，群内可查看最近管控操作与审批记录。

## 1.1.1

### 改进

- 延迟口径改为「处理 E2E」：读取主插件 `ai.reply.sent` 的 `humanDelayMs`，从 E2E 中扣除拟人延迟后再算 P50/P95/P99；
- `messages` 表新增 `human_delay_ms`，老库启动时自动迁移，旧数据按 0 处理。

## 1.1.0

### 新增

- 自动计费：按模型名智能匹配价格，不再要求手填单价。
  - DeepSeek 官方峰谷价（`deepseek-flash` / `deepseek-v4-pro`，北京时间自动切换）；
  - Moonshot 官方价；
  - 其他模型从 LiteLLM 公共价目表匹配并按汇率换算；
  - 手动 `pricing` 表支持通配符，优先级最高。
- 启动时自动回填明细表中尚未计费的历史调用（已归档到 daily 的旧数据不重算）。

## 1.0.4

### 修复

- 兼容主插件 1.5.3 的 `renderedMs` 新口径（实际渲染/过滤耗时）；
- 对旧数据把渲染耗时夹到 `E2E - 模型 - 发送` 区间，避免出现“渲染 + 模型 > E2E”的负数排队。

## 1.0.3

### 改进

- 延迟输出解释 P50/P95/P99 含义，并按消息拆成 **排队/触发、模型、渲染、发送** 四段；显示延迟样本数。
- 失败率：总计 + 分群；`[stats] group` 在群里默认显示当前群，新增 `[stats] here`。
- 余额/消耗：
  - 新增 `balanceProvider`：`auto` / `deepseek` / `openrouter` / `moonshot` / `siliconflow` / `none`；
  - 余额快照 + 今日余额差，显示“今日账户消耗约 ¥X”；
  - 未配置 token 单价时明确显示“成本未配置”，不再只显示 ¥0；
  - 不支持的 API 明确提示，不再假装有数据。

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
