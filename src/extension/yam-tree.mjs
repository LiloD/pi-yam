const GOTO_COMMAND = 'yam-goto';
const GOTO_ENTRY_TYPE = 'yam-session-tree-goto';
const LABEL_COMMAND = 'yam-label';
const LABEL_MAX = 40;

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function editorTextOf(entry) {
  if (!entry) return undefined;
  if (entry.type === 'message' && entry.message?.role === 'user') return contentText(entry.message.content);
  if (entry.type === 'custom_message') return contentText(entry.content);
  return null;
}

function normalizeLabel(raw) {
  return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
}

export default function yamTreeExtension(pi) {
  pi.registerCommand(LABEL_COMMAND, {
    description: '给会话树节点设置/清除标签（Web Tree tab 使用）',
    handler: async (args, ctx) => {
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(String(args ?? '').trim());
      const targetId = match?.[1] || '';
      if (!targetId) {
        ctx.ui.notify('缺少节点 id（用法：/yam-label <节点id> [标签]）', 'error');
        return;
      }
      const label = normalizeLabel(match?.[2]);
      if ([...label].length > LABEL_MAX) {
        ctx.ui.notify(`标签最多 ${LABEL_MAX} 个字`, 'warning');
        return;
      }
      if (!ctx.sessionManager.getEntry?.(targetId)) {
        ctx.ui.notify(`节点不存在：${targetId}`, 'error');
        return;
      }
      try {
        pi.setLabel(targetId, label || undefined);
      } catch (err) {
        ctx.ui.notify(`设置标签失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });

  pi.registerCommand(GOTO_COMMAND, {
    description: '切换当前会话的分支到指定节点（Web Tree tab 使用）',
    handler: async (args, ctx) => {
      const targetId = String(args ?? '').trim().split(/\s+/)[0] || '';
      if (!targetId) {
        ctx.ui.notify('缺少节点 id', 'error');
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify('当前正在运行或压缩，等这一轮结束再切换分支', 'warning');
        return;
      }
      const oldLeaf = ctx.sessionManager.getLeafId();
      const hadDraft = Boolean(String(ctx.ui.getEditorText?.() ?? '').trim());
      // RPC 模式的 navigateTree 只返回 cancelled，编辑器文本需要扩展自己从目标 entry 取。
      const targetText = editorTextOf(ctx.sessionManager.getEntry?.(targetId));
      let result;
      try {
        result = await ctx.navigateTree(targetId, { summarize: false });
      } catch (err) {
        ctx.ui.notify(`切换分支失败：${err instanceof Error ? err.message : String(err)}`, 'error');
        return;
      }
      if (result?.cancelled) {
        ctx.ui.notify('切换分支被取消', 'warning');
        return;
      }
      const newLeaf = ctx.sessionManager.getLeafId();
      const editorText = typeof targetText === 'string' ? targetText : result?.editorText;
      if (newLeaf !== oldLeaf || typeof targetText === 'string' || editorText) {
        try {
          pi.appendEntry(GOTO_ENTRY_TYPE, { targetId, leafId: newLeaf, fromLeafId: oldLeaf });
        } catch (err) {
          ctx.ui.notify(`切换分支后落盘失败：${err instanceof Error ? err.message : String(err)}`, 'error');
          return;
        }
      }
      if (editorText) {
        if (!hadDraft) {
          ctx.ui.setEditorText(editorText);
          ctx.ui.notify('已切到这条消息之前，修改后发送会开新分支', 'info');
        } else {
          ctx.ui.notify('已切到这条消息之前；输入框已有草稿，未覆盖', 'info');
        }
      }
    },
  });
}
