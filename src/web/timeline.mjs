// 会话 entry 链 -> 时间流消息。
//
// 两条路径共用这一份折叠：没有 agent 时读会话文件，连着 agent 时问 pi 的 get_entries。
// 各写一套迟早会漂——一边铺全文、一边铺压缩后的投影，用户看到的就是"历史忽长忽短"。
//
// 为什么用 entry 而不是 get_messages：get_messages 是"模型此刻看到的上下文"（压缩后的投影），
// entry 链是"这个会话里发生过什么"。时间流要的是后者。

// 压缩标记的形状跟 pi 投影里的 compactionSummary 保持一致，前端一套渲染就够。
const markerOf = (entry) => ({
  role: 'compactionSummary',
  summary: entry.summary || '',
  tokensBefore: entry.tokensBefore || 0,
  timestamp: Date.parse(entry.timestamp) || 0,
});

const inConversation = (m) => m && m.role !== 'system' && m.role !== 'custom';

export function foldEntries(entries, leafId) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map(list.filter((e) => e.id).map((e) => [e.id, e]));

  // 只走活动分支：pi 的 entry 是棵树，往后翻会翻到已经分叉出去的旧分支。
  // leafId 由 get_entries 给；读文件时没有它，退化成"最后一条带 id 的 entry"。
  // seen 防环：父链被写坏（a→b→a）时不能把整个请求挂死。按对象比，不靠 id。
  const seen = new Set();
  let leaf = (leafId && byId.get(leafId)) || [...list].reverse().find((e) => e.id);
  const chain = [];
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf);
    chain.push(leaf);
    leaf = leaf.parentId ? byId.get(leaf.parentId) : null;
  }
  chain.reverse();

  const messages = [];
  for (const e of chain) {
    // 压缩不是一条消息，但它是时间流里的一件大事：如实摆出来，
    // 否则用户只会觉得"老消息凭空少了一截"。
    if (e.type === 'compaction') {
      messages.push(markerOf(e));
      continue;
    }
    if (e.type !== 'message') continue;
    if (!inConversation(e.message)) continue;
    messages.push(e.message);
  }
  return messages;
}
