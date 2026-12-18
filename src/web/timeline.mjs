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
    if (e.type === 'custom_message') {
      // pi 扩展通过 sendMessage 塞进来的消息（yam-watch 的触发通知就走这条）。
      // 存盘时是 custom_message entry，live 事件里是 role=custom 的 message；
      // 只把 yam-watch 放进时间流，其它 custom 消息保持原来的忽略行为（比如图片粘贴预览），
      // 免得给消息下标/高亮锚点引入变化。
      if (e.display === false || e.customType !== 'yam-watch') continue;
      messages.push({
        role: 'custom',
        customType: e.customType,
        content: e.content,
        display: e.display,
        details: e.details,
        timestamp: Date.parse(e.timestamp) || 0,
      });
      continue;
    }
    if (e.type !== 'message') continue;
    if (!inConversation(e.message)) continue;
    messages.push(e.message);
  }
  return messages;
}

// 消息里的图片是内联 base64：pi 的 read 工具读一张图，就把整张图写成
// { type: 'image', data: '<base64>', mimeType } 记进会话文件（jsonl 是纯文本，只能内联）。
// 一条看图多的会话随便就几十 MB——但时间流从来不渲染工具结果里的图
// （render.js 只认 text 块），这几十 MB 却要过 RPC 管道 -> HTTP -> 浏览器 JSON.parse 三道。
//
// 所以出进程之前把 data 换成体积：前端照旧只看到那行文本，真要显示图的时候
// 按 (角色, 消息时间戳, 块序号) 走 GET /api/ws/<id>/session-image 回来取那一张
// （mimeType / bytes 都还留着）。
const bytesOfBase64 = (data) => Math.round((data.length * 3) / 4); // 4 个 base64 字符 = 3 字节

export function stripImageData(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return message;
  let hit = false;
  const slim = content.map((b) => {
    if (b?.type !== 'image' || typeof b.data !== 'string') return b;
    hit = true;
    const { data, ...rest } = b;
    return { ...rest, bytes: bytesOfBase64(data) };
  });
  // 没图就别造新对象：这类消息占了绝大多数，少一次分配
  return hit ? { ...message, content: slim } : message;
}

export function withoutImageData(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map(stripImageData);
}

// 工具输出 / 思考的正文默认都折在 <details> 里，首屏不显示；而这一份会话里它们占了
// 95% 的体积。和图片一样，出进程前只留预览：长文本截到 PREVIEW_CHARS 并标 truncated，
// 真展开时再按 (角色, 消息时间戳, 块序号) 走 /session-text 回来取完整那段。
// 已经拿到 toolResult 的 toolCall 也只留标题用的 brief：原始参数不再展示，没必要过网。
export const PREVIEW_CHARS = 240;

export function briefOfToolCall(block) {
  if (typeof block?.brief === 'string') return block.brief;
  const arg = block?.arguments ?? block?.input ?? {};
  const brief = typeof arg === 'string' ? arg : arg.command ?? arg.path ?? arg.pattern ?? JSON.stringify(arg);
  return String(brief).slice(0, 160);
}

const truncateBlock = (b, field, text) => {
  if (text.length <= PREVIEW_CHARS) return b;
  return { ...b, [field]: text.slice(0, PREVIEW_CHARS), truncated: true, chars: text.length };
};

export function slimMessage(message, answered) {
  const content = message?.content;
  if (!Array.isArray(content)) return message;
  let hit = false;
  const slim = content.map((b) => {
    if (!b || typeof b !== 'object') return b;
    if (message.role === 'toolResult' && b.type === 'text' && typeof b.text === 'string') {
      const next = truncateBlock(b, 'text', b.text);
      if (next !== b) hit = true;
      return next;
    }
    if (message.role === 'assistant' && b.type === 'thinking') {
      const field = typeof b.thinking === 'string' ? 'thinking' : typeof b.text === 'string' ? 'text' : null;
      if (!field) return b;
      const next = truncateBlock(b, field, b[field]);
      if (next !== b) hit = true;
      return next;
    }
    if (message.role === 'assistant' && b.type === 'toolCall' && b.id && answered.has(b.id)) {
      if (b.arguments === undefined && b.input === undefined && typeof b.brief === 'string') return b;
      const { arguments: _arguments, input: _input, ...rest } = b;
      hit = true;
      return { ...rest, brief: briefOfToolCall(b) };
    }
    return b;
  });
  return hit ? { ...message, content: slim } : message;
}

export function slimTranscript(messages) {
  if (!Array.isArray(messages)) return messages;
  const answered = new Set();
  for (const m of messages) {
    if (m?.role === 'toolResult' && m.toolCallId) answered.add(m.toolCallId);
  }
  return messages.map((m) => slimMessage(m, answered));
}
