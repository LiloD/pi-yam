# 代码评审工作流（示例 prompt template）

把这份文件放到 coordinator/dev role 的 `prompts/review-workflow.md`，然后用户可以在
Pi 里用 `/review-workflow` 显式调用。workspace 里需要已经声明一个 review agent：

```bash
yam init repo-dev my-task --agent dev=repo-dev --agent review=code-reviewer
# 或给已有 workspace 加：
yam agent add my-task review=code-reviewer
```

执行步骤：

1. 确认当前改动范围和基线 commit，写清楚这次要评审什么。
2. 用 `yam msg review --label "评审请求" --data '{"round":1,"base":"<base>","head":"<head>"}' "<请求说明>"` 发给 review agent。
3. 收到 review agent 的回复后，按 finding 处理；修复后只把增量改动发回 review，`data.round` 递增。
4. 最多 3 轮；第 3 轮仍有 blocking 时停下，把决定权交给人。
5. 不要把评审请求发给自己，也不要自动进入无限修复循环。
