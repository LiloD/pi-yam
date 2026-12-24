---
description: 用 code-review preset 跑一轮 code review，并按需复用 reviewer 复审
argument-hint: "[review 范围或重点；空则默认看当前相对 main 的全部改动]"
---
对当前改动做一轮 code review；如果是修复后的复审，优先复用已有 reviewer。

范围与重点：${ARGUMENTS:-当前相对 main 的全部改动}

流程：

1. 先用 `subagent_list` 查看当前 subagent 树里的已有成员和可用 preset。
   - 把上面的范围与重点填进 preset 参数：`scope` 用用户给的范围（没给就用 `git diff main...HEAD`），`focus` 用用户给的重点（没给可省略，使用 preset 默认清单）。
   - 首次 review：用 `subagent_create({ preset: "code-review", args: { scope, focus }, name: "review-*" })`；不要手写审查规则。
   - 修复后复审：找到已有的同职责 reviewer，用 `subagent_send({ agent: "review-*", preset: "code-review", args: { scope, prior: "上一轮 findings" } })` 复用原会话；不要新建 `review2-*`。
   - 只有确实需要全新独立视角或全新范围时，才新建 reviewer。
2. 并行派发后继续做其他工作；只剩等待结果时结束本轮，不要轮询或 sleep；完成后结果会自动送回。
3. 汇总各 reviewer 的结果并去重，给出本轮结论：哪些问题已修复、哪些仍存在、下一步建议。
