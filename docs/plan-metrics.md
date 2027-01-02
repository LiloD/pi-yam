# Plan 过程指标（仪表盘与基线）

一份会话级、只看「计划机制有没有被用/被遵守/有没有噪声」的统计，不是任务成败评测。口径定义在 `src/plan-metrics.mjs` 文件头，纯函数 `planMetrics(entries)` 同时被 Web 服务端、CLI 和测试使用。

## 看哪里

- **Web**：选中会话后主区域固定有一个「计划」tab（`#tab-plan` / `#pane-plan`）。打开即显示当前主会话的指标（在子 agent 只读视图里点它会离开子 agent 回到主会话），随 SSE 事件与 2 秒轮询自动刷新（服务端按会话文件 `ino/size/mtime` 缓存，文件没变时一次 stat 就返回）。
- **CLI**：把 Pi 会话 JSONL 拿去统计（默认扫 `~/.pi/agent/sessions`）：
  ```bash
  node scripts/plan-metrics.mjs            # 只列有 plan 快照的会话
  node scripts/plan-metrics.mjs --all      # 全部会话
  node scripts/plan-metrics.mjs --json     # 结构化输出
  node scripts/plan-metrics.mjs <路径...>  # 指定 .jsonl 或目录
  ```
- **服务端接口**：`GET /api/ws/:id/plan-metrics?session=<会话文件>`（root 会话）或 `?subagent=<子 agent id>`；返回 `{ ws, file, pending, version, metrics }`。

## 指标口径（v1）

输入是一份 Pi 会话 JSONL 解析出的 entries；只统计当前分支（从最后一个带 `id` 的 entry 沿 `parentId` 回溯），fork 出去的旁支不算。compaction 只是往分支上追加一条 `type: "compaction"` 条目，压缩前的消息仍在分支链上，指标跳过该条目并继续统计（压缩前后都计入，不会清零）。

| 分组 | 指标 | 计算 |
|---|---|---|
| 会话概览 | 模型请求 `requests` | assistant 消息条数 |
| | 用户轮 `userTurns` | `role = user` 消息条数 |
| | 工具调用 `toolCalls` / `planToolCalls` | assistant content 里 `type=toolCall` 的块数；名字为 `plan_upsert`（或旧 `progress_write`）的另计 |
| | tokens / cost | assistant 消息 `usage` 累加（input/output/cacheRead/cacheWrite/reasoning/totalTokens 与 cost.total） |
| | 时长 `durationMs` | 分支上最早到最晚消息（含 custom_message）时间戳之差 |
| | settle 续轮 `settleEntries` | 分支上 `customType` 为 `yam-plan-settle` / 旧 `yam-progress-settle` 的隐藏 `custom_message` 条数；reminder 是请求级注入不落盘，统计不到 |
| 计划活动 | 计划数 `planCount` / `planIds` | 出现过的非空 `plan_id` 去重数（旧会话没有 id 时有非空快照记 1） |
| | 快照数 `snapshots` / `deletes` | 成功 `plan_upsert` 快照总数（含 codemode 嵌套、旧名）；空 `steps` 快照另计 delete |
| | 失败调用 `failedCalls` | `toolName` 为 plan 工具且 `isError = true` 的 toolResult 数 |
| | 首次建计划 `firstPlanAfterRequests` | 第一个非空快照之前（含产出它那次请求）的 assistant 消息数；1 = 第一个模型请求就列了计划 |
| | 清空 `cleared` | 最新快照是空清单 |
| 最新计划 | `latestPlan.*` | 最后一份非空快照的 goal/planId 与步骤计数：`totalSteps / done / inProgress / blocked / pending`，验证分布 `passed / failed / skipped / unverified`，done 的细分 `donePassed / doneFailed / doneSkipped / doneUnverified`，`blockedWithoutNote` |
| 变更与漂移 | 提示级变更 `changes.notices` / `events` | 同一 `plan_id` 相邻非空快照间 `diffPlans` 的 `notice` 级变更数与发生次数；换 `plan_id`、清空、普通推进/新增/重排不算 |
| | 静默改计划 `silentNotices` / `silentEvents` | 上述变更里两次快照之间**没有** `role = user` 消息的部分（`hasNewUserMessage = false`） |
| | 用户消息后的调整 `userNotices` / `userEvents` | 两次快照之间有用户消息的 notice 变更 |
| | 细项 | `reopened`（done → 非 done）、`removed`（删步骤）、`goalChanged`、`contentChanged`、`verificationDowngraded` |
| | `recentChanges` | 最近 8 次 notice 变更（时间、planId、有无新用户消息、`planChangeText` 文本） |
| 全部计划时间线 | `plans.timeline` | 按出现顺序把当前分支上的每个计划归组：`planId / goal / createdRequest / lastUpdatedRequest / snapshots`，最终步骤与验证统计（同 `latestPlan.*` 字段），`progress`（每次快照的 `{ request, timestamp, done, total, inProgress, blocked }` 轨迹），`changes`（该计划自己的 notice 变更），`cleared`（被清空，空 steps 快照归到它之前最后一份非空计划上）与 `status` |

`plans.events`：当前分支上每次成功 `plan_upsert` 快照一条事件（含清空快照），按出现顺序：`{ timestamp, request, planId, goal, cleared, steps, changes }`；`steps` 是该快照的步骤明细（id/content/status/verification/note），`changes` 是这次快照触发的 notice 变更文案与 `hasNewUserMessage`。Web 的「计划」tab 用它在「计划时间线」区按快照事件从新到旧画垂直时间线（状态点、状态标题 + 目标同行的 header、中文日期、变更、步骤卡片；不显示请求序号与完成计数），原来的「全部计划时间线」卡片视图已移除；chat 时间线里的计划卡摘要复用 `planEventHeadHtml`、展开体步骤卡复用 `planStepsRailHtml`（与计划 tab 时间线同一套节点内容与样式）。

`plans.timeline[].status` 取值：`complete`（最后快照全部 done）、`cleared`（没做完就被清空）、`superseded`（没做完就出现新计划）、`active`（最后一份非空计划且还没全 done）。清空后同一 `plan_id` 又出现非空快照时按同一计划继续（同一条时间线，取消 `cleared` 标记），notice 变更跨清空按「上一份非空快照 → 这次非空快照」比较。旧会话没有 `plan_id` 时 `planId` 为空串，靠 `isNewPlanBoundary` 用「旧计划全部完成 + 出现新/改内容步骤」切分。

## 真实会话基线（2026-12-28，本机 `~/.pi/agent/sessions`）

`node scripts/plan-metrics.mjs` 输出摘要（68 个会话，22 个有 plan 快照）：

- 建计划的会话 22/68（32%）；22 个里第 1 个请求就建表的 0 个，第 2–5 个请求建表 3 个，第 6 个及以后 19 个——说明「先列计划再动手」的 guideline 实际触发偏晚，多数是干到一半才建表。
- 计划快照 233 个（非空 230，清空 3），失败调用 8 次；提示级变更 70 条，其中静默改计划 24 条（34%）。
- 最新计划 done 步骤 102 个：验证 passed 98（96%）/ failed 0 / skipped 4（4%）/ 未验证 0。`failed` 为 0 值得留意：可能是真没失败，也可能是模型倾向只写 passed（验证字段是模型自填，口径只能看格式合规，测不到内容真实性）。
- settle 落盘 11 条，涉及 8 个会话。
- tokens：有计划会话 789.9M / 全部 1785.8M；请求 4303 / 9032（单臂观测，不能当因果结论：模型是自选用不用 plan）。

## 局限

- **单臂观测**：没有对照组，不能回答「plan 模式是否提升了任务成功率」；有计划会话的成功率差异只是选择偏差。
- **样本小、任务混杂**：上表只适合当基线趋势看，不能做统计推断。
- **verification 只测格式**：`passed/failed/skipped` 与 `summary` 是模型自己写的，没有绑定真实工具输出，测不出「内容诚实」。
- **reminder 不可观测**：它是请求级注入、不落盘；只有 settle 落盘的隐藏消息可数。
- 想验证效果需要在任务集上做配对 A/B（开/关 plan，多 seed，配对检验），过程指标可直接作为那套报告的分析层。
