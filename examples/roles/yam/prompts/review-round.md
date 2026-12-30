---
description: 用 subagent 跑一轮 code review 或修复后复审（同职责 reviewer 优先复用）
argument-hint: "[review 范围或重点；空则默认看当前相对 main 的全部改动]"
---
对当前改动做一轮 code review；如果是修复后的复审，优先复用已有的同职责 reviewer。

范围与重点：$ARGUMENTS

流程：

1. 先用 `subagent_list` 查看当前 subagent 树里已有的成员、id 和可用 agent_type。
   - 如果 Agent types 里有 `code-review`，首次 review 用 `subagent_create({ agent_type: "code-review", args: { scope, focus }, name: "review-*" })`；复审用 `subagent_send({ id: "<创建返回的 id>", agent_type: "code-review", args: { scope, prior: "上一轮 findings", message: "可选补充说明" } })`，不要手写规则。
   - 首次 review（没有可用 `code-review` 时）：用 `subagent_create({ args: { message: "完整任务" }, name: "review-*" })` 新建 general reviewer（按模块拆成少量并行 reviewer）。
   - 修复后复审：如果已有同职责 reviewer（如 `review-lifecycle`、`review-web`），用 `subagent_send({ id: "<成员 id>", args: { message: "复审任务" } })` 给它们发复审任务；**不要**把同一职责新建成 `review2-*`、`review3-*`。
   - 只有确实需要全新独立视角，或出现了全新的审查范围时，才新建 reviewer。
2. 用 general/自由任务时，每个 reviewer 的 `args.message` 必须写清：
   - 只读审查：不要修改文件、不要做 git 写操作、不要启动长期服务。
   - 审查范围与重点（模块、文件、commit 或相对 main 的 diff）。
   - 输出格式：按 Critical / High / Medium / Low 列出问题；每条给 文件:行号、问题、触发条件/时序或边界场景、影响、修复方向；最后说明覆盖模块与未覆盖点。
   - 复审时额外要求：逐条验证上一轮 findings 是否已修复、是否引入回归；不扩大 scope、不引入新决定。
3. 并行派发/发送后继续做其他有用工作；只剩等待结果时结束本轮，不要轮询或 sleep；子 agent 完成后结果会自动送回。
4. 汇总各 reviewer 的结果并去重，给出本轮结论：哪些问题已修复、哪些仍存在、下一步建议。需要看某个 reviewer 的完整 session，可在 Web 主会话上方的 subagents 条里点开只读查看。
