// 浏览器通知：agent 跑完一轮、而人不在看着这一页的时候，用系统通知喊一声。
//
// 只认一个判据——页面 hidden。可见时不提醒：消息就在眼前，再响一声是噪音。
// 这和 unread.mjs 里 watching() 的口径是同一个，通知和未读小圆点不会互相打架。
//
// 只要 Chrome / Firefox 桌面版：桌面浏览器允许页面直接 new Notification()，
// 不用 Service Worker。移动端 Chrome 必须要 SW，这里按"弹不出来就安静地不弹"处理。

// 回复预览的长度：通知里只有一行位置，超过就换行了，所以宁短勿长。
// 这是“多数情况下不换行”，不是硬保证——宽度由系统字号和通知中心宽度决定。
export const PREVIEW_LIMIT = 24;

// 能不能弹。三个条件任何一个不满足都安静地什么都不做，所以拆成纯函数好单测。
export function shouldNotify({ supported, permission, hidden } = {}) {
  if (!supported) return false;
  if (permission !== 'granted') return false;
  return Boolean(hidden);
}

// 通知正文：把回复压成一行。
//
// 只留第一句——它通常就是结论。代码块整段换成标记：通知里看代码没有意义，
// 还容易把正文挤没。
export function previewOf(text, limit = PREVIEW_LIMIT) {
  let s = String(text == null ? '' : text);
  s = s.replace(/```[\s\S]*?(?:```|$)/g, ' [代码] ');
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/[*_`#>]+/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  // 只留第一句。英文句点不参与切分：缩写和小数点太多，切错比不切难看得多。
  const first = /^[^。！？!?]*[。！？!?]/.exec(s);
  if (first) s = first[0];
  // 按码点截，别把 emoji 劈成半个
  const chars = Array.from(s);
  if (chars.length <= limit) return s;
  return `${chars.slice(0, limit).join('').trimEnd()}…`;
}

// 通知标题：会话名。名字通常就是用户提的那句话，比"agent 完成了"有用得多。
export function titleOf(name, ws) {
  const t = String(name == null ? '' : name)
    .replace(/\s+/g, ' ')
    .trim();
  if (t) return t;
  return ws ? `yam · ${ws}` : 'yam';
}

// 真弹一条。浏览器不支持、权限没给、或者没安全上下文（非 localhost）都会抛，
// 一律当作“这次没有通知”，不影响页面其它部分。
export function showNotification({ title, body = '', tag, onClick } = {}) {
  try {
    if (typeof Notification === 'undefined') return null;
    if (Notification.permission !== 'granted') return null;
    // tag 一样就替换掉上一条：同一条会话连着跑几轮，通知中心不该堆一摞。
    // icon 只能用位图：Chromium 不认 SVG 图标，所以旁边放了一份从 logo.svg 转的 PNG。
    const n = new Notification(title || 'yam', { body, tag, icon: '/logo-192.png' });
    n.onclick = () => {
      try {
        window.focus();
      } catch {}
      try {
        onClick?.();
      } catch {}
      n.close();
    };
    return n;
  } catch {
    return null;
  }
}

// 借用户点"发送"的这一下问一次权限。
//
// 浏览器要求权限请求必须由用户手势发起，而"刚发完消息、等一下会跑完"是用户
// 最容易理解这个框的时刻。只问一次：之后浏览器自己记住，拒了页面里再也改不回来。
export function askPermission() {
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'default') return;
    const p = Notification.requestPermission();
    // 老一点的实现是回调式、返回 undefined；两种都接一下
    Promise.resolve(p).catch(() => {});
  } catch {}
}
