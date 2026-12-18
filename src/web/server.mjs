// yam web：把 yam 的对象（role / workspace / 会话）和 pi 的 RPC 接到浏览器。
//
// 这个模块不认识 pi 的内部实现，只通过 `--mode rpc` 的 JSONL 协议说话。
// 它不存自己的状态：进程全在内存，重启就等于什么都没发生过。唯一的例外是
// <home>/.token——那是个 key，不是状态：落盘才能重启后还认同一批 cookie / 老 URL。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { list, paths, prepareWorkspace, roleFileOf, roleAgentsOf, findExe, init, generatedId, remove, META } from '../commands.mjs';
import { loadProfile, normalizeProfile } from '../profile.mjs';
import { renderRolePrompt, renderWorkspaceRules } from '../render.mjs';
import { parseYaml } from '../yaml.mjs';
import { AgentHub } from './agents.mjs';
import { MAX_BYTES, dirFor, storedName, safeName, insideStore, removeFile, mimeOf, previewTypeOf, isImage, isViewable } from './attachments.mjs';
// render.js 是纯计算（不碰 DOM），预览/会话名这边也用它，别各写一套正则。
import { stripAttachmentPaths, setAttachmentRoot } from './public/render.js';
// entry 链 -> 时间流消息：和连着 agent 时（get_entries）共用同一份折叠。
import { foldEntries, withoutImageData, slimTranscript } from './timeline.mjs';
import { listWatches } from '../watch.mjs';
import { daemonStatus, listWatchesCached } from '../watchd.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
// /api/file 单次最多回这么多：给自己看的预览，不需要几个 G 的东西
const MAX_VIEW_BYTES = 64 * 1024 * 1024;
// 这条路由什么文件都可能回，所以一律 sandbox：就算被诱骗打开 html/svg，也跑不了脚本
const SANDBOX_CSP = "sandbox; default-src 'none'";
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// 控制台 token 存在 <home>/.token：第一次生成，之后每次重启都读回来。
// 不换 token 才谈得上「cookie 缓存 token」——浏览器那份 cookie 不分端口、也不跟着
// 进程走，token 一换，开着的标签页和收藏的 URL 就一起作废。要换 token，删掉这个文件。
// 12 字节 hex：只绑本机、只给自己用，够。
const TOKEN_RE = /^[0-9a-f]{24}$/;

function loadOrCreateToken(file, { quiet = false } = {}) {
  // 三种情况要分开：“内容坏了”（可以重写）、“还不存在”（可以建）、
  // “在但读不了”（权限 / 被占用 / 是个目录）：后者根本不该去覆盖。
  const read = () => {
    try {
      const saved = fs.readFileSync(file, 'utf8').trim();
      return { token: TOKEN_RE.test(saved) ? saved : null };
    } catch (e) {
      return { error: e };
    }
  };

  const fresh = crypto.randomBytes(12).toString('hex');
  const degrade = (why) => {
    // home 写不进去 / 被占了，就别把控制台一起弄挂：这次用内存里的 token。
    if (!quiet) console.warn(`yam web: ${why}，这次只在内存里用 token（重启会换一个）。`);
    return { token: fresh, reused: false };
  };

  const saved = read();
  if (saved.token) {
    // 能收紧就收紧（Windows 上 chmod 基本是空操作，不为它报错）。
    // 只动普通文件：软链就顺着别人走，改的是别人的权限。
    try {
      if (fs.lstatSync(file).isFile()) fs.chmodSync(file, 0o600);
    } catch {}
    return { token: saved.token, reused: true };
  }
  if (saved.error && saved.error.code !== 'ENOENT') {
    return degrade(`读不了 ${file}（${saved.error.message}）`);
  }

  const tmp = `${file}.${process.pid}.tmp`;
  // 先写临时文件、再用 link 占位：文件以完整内容“一下子”出现，另一个进程
  // EEXIST 之后读到的绝不会是半截。不支持硬链的文件系统（FAT / 部分网络盘）
  // 退回普通的独占创建，那时才又回到“可能读到半截”的老窗口。
  const createExclusive = (bytes) => {
    try {
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      try {
        fs.linkSync(tmp, file);
        return true;
      } catch (e) {
        if (e.code === 'EEXIST') return false;
      }
    } finally {
      // 写一半失败也别在 home 里留 .token.<pid>.tmp 这种垃圾
      fs.rmSync(tmp, { force: true });
    }
    try {
      fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  };

  // 文件在但内容是坏的（截断、手改过、或者是个软链）：用临时文件 + rename 换掉这个
  // 目录项本身。rename 换的是 .token 这个名字，不跟着软链写过去，也不会让人读到半截。
  const replaceWith = (bytes) => {
    try {
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (createExclusive(fresh)) return { token: fresh, reused: false };
    // 另一个 yam web 抢先建了：用它的，否则先起的那个 URL 立刻就作废了
    const theirs = read().token;
    if (theirs) return { token: theirs, reused: true };
    replaceWith(fresh);
    return { token: fresh, reused: false };
  } catch (e) {
    return degrade(`写不了 ${file}（${e.message}）`);
  }
}

export async function serve({
  home,
  port = 7777,
  pi,
  idleMs = 60 * 60_000,
  sessionRoot,
  handleSignals = true,
  quiet = false,
  // 心跳间隔：默认 20s；测试里调小，才能不必真的等 20 秒
  beatMs = 20_000,
  // 把 /api/events 的响应拖后这么多毫秒。只给测试用：要复现“换了连接、还没 open
  // 就把 prompt 发出去”那个窗口，否则 localhost 上新连接总是快得看不见。
  eventsDelayMs = 0,
  // “用系统程序打开”那个动作。只给测试用：真去开资源管理器会把测试机刷满窗口。
  open = openExternal,
} = {}) {
  const root = path.resolve(home);
  setAttachmentRoot(paths(root).attachments);
  const exe = pi || findExe('pi');
  if (!exe) throw new Error('找不到 pi 可执行文件。先安装 Pi，或用 --pi <path> 指定。');
  const sessionsRoot = sessionRoot || path.join(os.homedir(), '.pi', 'agent', 'sessions');

  const tokenFile = path.join(root, '.token');
  const { token, reused: tokenReused } = loadOrCreateToken(tokenFile, { quiet });
  const clients = new Set();
  const hub = new AgentHub({
    pi: exe,
    home: root,
    idleMs,
    onEvent: (ev) => {
      // 用户说一句话，只有这里能立刻知道：会话顺序靠它，不靠文件 mtime。
      if (ev.type === 'message_end' && ev.message?.role === 'user') notePrompt(ev.sessionFile, ev.message.timestamp);
      broadcast(Object.assign({ ws: ev.ws }, ev));
    },
  });

  function broadcast(ev) {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {}
    }
  }

  // ---- 认证：只绑本机，token 进 cookie。没有 token 的请求一律 401 ----

  function authorized(req, url) {
    if (url.searchParams.get('t') === token) return true;
    if (req.headers['x-yam-token'] === token) return true;
    const cookie = req.headers.cookie || '';
    return cookie.split(';').some((c) => c.trim() === `yam=${token}`);
  }

  // port 可能是 0（让系统分配），所以同源判断里用实际端口。
  let actualPort = port;

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // curl / 非浏览器
    return origin === `http://127.0.0.1:${actualPort}` || origin === `http://localhost:${actualPort}`;
  }

  // ---- 只读的 yam 视图 ----

  const wsDir = (id) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) throw new Error('非法 id');
    return path.join(paths(root).workspaces, id);
  };

  function readMeta(dir) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8'));
    } catch {
      return null;
    }
  }

  // 给人看的路径：在用户目录里就用 ~ 缩一下（yam home 默认就是 ~/.yam）。
  // 只用于显示，判断和读写一律用真路径。
  function tilde(p) {
    const home = os.homedir();
    const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
    if (fold(p) === fold(home)) return '~';
    if (fold(p).startsWith(fold(home) + path.sep)) return `~${p.slice(home.length)}`;
    return p;
  }

  // pi 的会话目录按 cwd 编码：先去掉开头的分隔符，再把每个 ':' '\' '/' 换成 '-'，两头加 '--'。
  // 少了"去掉开头分隔符"这一步，POSIX 上会多出一个 '-'（---Users-…），整个目录就找不到了。
  function sessionDir(dir) {
    let real = dir;
    try {
      real = fs.realpathSync.native(dir);
    } catch {}
    return path.join(sessionsRoot, encodeSessionDir(real));
  }

  // 会话文件是外部（pi）写的 append-only 真相源，yam 只在旁边看、改不动它。
  // 所以真正的问题是「怎么便宜地知道它变了」：答案只有 stat，但解析内容（找最后一条
  // user 消息的时间）比 stat 贵四个数量级，于是只在 size/ino/mtime 变了时才整文件重读。
  //
  // 不做增量读：一次请求里通常只有 0~1 个文件变了，整读一遍最省心，也避开了
  // 「半行 / UTF-8 被切成两半 / 文件被 pi 的 atomic publish 整个换掉」这些麻烦。
  const sessionCache = new Map(); // 会话文件绝对路径 -> 扫描结果
  const profileCache = new Map(); // profile.yaml -> 解析结果（按 inode/mtime/size 失效）
  const watchCache = new Map(); // watchd 的 listWatchesCached 用
  const messageIndexCache = new Map(); // 会话文件绝对路径 -> 按行/块定位索引（懒取正文/图片用）
  // 只读历史的派生结果缓存：key 是会话文件真实路径，用 ino/size/mtime 判断失效。
  // 大文件的 8 MB JSONL 每次点开都重新读 + 逐行 parse 太贵（而且还是同步阻塞），
  // 内容没变就直接回上次拼好的 JSON 串，不需要再 fold / slim 一遍。
  const transcriptCache = new Map(); // 会话文件绝对路径 -> { ino, size, mtime, version, json, bytes }
  const TRANSCRIPT_CACHE_MAX = 32 * 1024 * 1024; // 缓存上限：别为几十条大历史把内存撑爆
  let transcriptCacheBytes = 0;
  function dropTranscript(key) {
    const old = transcriptCache.get(key);
    if (!old) return;
    transcriptCacheBytes -= old.bytes || 0;
    transcriptCache.delete(key);
  }
  function pruneTranscriptCache() {
    while (transcriptCacheBytes > TRANSCRIPT_CACHE_MAX && transcriptCache.size > 1) {
      const [oldest] = transcriptCache.keys();
      dropTranscript(oldest);
    }
  }

  const EMPTY_SCAN = { size: 0, mtime: 0, id: null, name: null, preview: '', messages: 0 };

  // 对外的形状：只放前端要用的，内部的 ino/headerAt/lastPromptAt 别塞给浏览器。
  function listItem(file, scan) {
    const s = scan || EMPTY_SCAN;
    return { file, size: s.size, mtime: s.mtime, id: s.id, name: s.name, preview: s.preview, messages: s.messages };
  }

  function forgetSession(file) {
    const want = fold(file);
    for (const key of sessionCache.keys()) if (fold(key) === want) sessionCache.delete(key);
    for (const key of [...messageIndexCache.keys()]) if (fold(key) === want) messageIndexCache.delete(key);
    for (const key of [...transcriptCache.keys()]) if (fold(key) === want) dropTranscript(key);
  }

  // 侧栏里那条会话显示的名字：起过的名 → 第一条用户消息（和前端显示的规矩一致）。
  // 分叉时拿它当父标题用。
  function sessionTitle(file) {
    const s = file ? scanSession(file) : null;
    return s ? s.name || s.preview || '' : '';
  }

  // 改名交给 pi 写：它握着会话文件，自己接得上会话树。
  async function nameSession(agent, raw) {
    const name = normalizeSessionName(raw);
    if (!agent?.rpc || !name) return null;
    const res = await agent.rpc.request('set_session_name', { name }).catch((err) => ({ success: false, error: err.message }));
    if (!res?.success) return null;
    setCachedName(agent.sessionFile, name);
    return name;
  }

  // 改名之后先把缓存里的名字换掉：pi 那边可能还没落盘，界面不该闪回旧名字。
  // 等文件真的长出来了，下一轮整读会再确认一次。
  function setCachedName(file, name) {
    const want = fold(file);
    for (const [key, s] of sessionCache) if (fold(key) === want) s.name = name;
  }

  function forgetDir(sdir) {
    for (const key of sessionCache.keys()) if (path.dirname(key) === sdir) sessionCache.delete(key);
    for (const key of [...messageIndexCache.keys()]) if (path.dirname(key) === sdir) messageIndexCache.delete(key);
    for (const key of [...transcriptCache.keys()]) if (path.dirname(key) === sdir) dropTranscript(key);
  }

  // 把一条 session entry 的统计结果叠进 scanSession 的 out（全量 / 增量共用同一套规则）。
  function applyScanEntry(e, out) {
    if (e.type === 'session') {
      out.id = e.id ?? out.id;
      const at = Date.parse(e.timestamp);
      if (Number.isFinite(at)) out.headerAt = at;
      return;
    }
    // 改名也是往末尾追加一条 session_info，整读自然就看到了。
    // 和 pi 一样：最后一条 session_info 生效，空名字表示清掉标题。
    if (e.type === 'session_info') {
      out.name = (e.name || '').trim() || null;
      return;
    }
    if (e.type !== 'message') return;
    out.messages += 1;
    if (e.message?.role !== 'user') return;
    if (!out.preview) out.preview = stripAttachmentPaths(textOf(e.message.content)).slice(0, 160);
    // user 消息自己带毫秒时间戳；顶层那个是 ISO 字符串，兜底用。
    const at = typeof e.message.timestamp === 'number' ? e.message.timestamp : Date.parse(e.timestamp);
    if (Number.isFinite(at) && at > out.lastPromptAt) out.lastPromptAt = at;
  }

  function scanLinesInto(text, out) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue; // 正在写入的半行（或坏行）
      }
      applyScanEntry(e, out);
    }
  }

  function scanSession(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      forgetSession(file);
      return null;
    }
    const hit = sessionCache.get(file);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) return hit;

    // 追加写是常态（agent 干活时一直往后追加）：同一个 inode、文件只变长时，
    // 从上次读完的完整行字节偏移接着读新增那几 KB，别为了几个新字段把整份 9MB 重读重解析。
    if (hit && typeof hit.offset === 'number' && hit.ino === st.ino && st.size >= hit.offset) {
      const out = { ...hit, ino: st.ino, size: st.size, mtime: st.mtimeMs };
      let fd;
      let buf = Buffer.alloc(Math.max(0, st.size - hit.offset));
      try {
        fd = fs.openSync(file, 'r');
        let read = 0;
        while (read < buf.length) {
          const n = fs.readSync(fd, buf, read, buf.length - read, hit.offset + read);
          if (!n) break;
          read += n;
        }
        if (read !== buf.length) buf = buf.subarray(0, read);
      } catch {
        forgetSession(file);
        return null;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
      const lastNl = buf.lastIndexOf(10); // 只消费写到换行结束的完整行，尾部半行留着下次再读
      if (lastNl >= 0) {
        scanLinesInto(buf.subarray(0, lastNl + 1).toString('utf8'), out);
        out.offset = hit.offset + lastNl + 1;
      } else {
        out.offset = hit.offset;
      }
      sessionCache.set(file, out);
      return out;
    }

    const out = {
      ino: st.ino,
      size: st.size,
      mtime: st.mtimeMs,
      offset: 0,
      id: null,
      headerAt: 0,
      lastPromptAt: 0,
      name: null,
      preview: '',
      messages: 0,
    };
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      forgetSession(file);
      return null;
    }
    scanLinesInto(buf.toString('utf8'), out);
    const lastNl = buf.lastIndexOf(10);
    out.offset = lastNl >= 0 ? lastNl + 1 : 0;
    sessionCache.set(file, out);
    return out;
  }

  // 事件比文件新（message_end 到达时 jsonl 可能还没落盘），所以只往前推，绝不往回写。
  function notePrompt(file, at) {
    if (!file || typeof at !== 'number' || !Number.isFinite(at)) return;
    const s = scanSession(file);
    if (s && at > s.lastPromptAt) s.lastPromptAt = at;
  }

  // 排序键：最后一条 user 消息的时间；从没发过言的会话（空会话、fork 出来的）退到创建时间。
  // 只有用户发消息才会动它 —— agent 在后台跑多少轮 tool call 都不影响顺序。
  const sortAtOf = (s) => Math.max(s.headerAt || 0, s.lastPromptAt || 0);

  function listSessions(dir, limit = 30) {
    const sdir = sessionDir(dir);
    let names;
    try {
      names = fs.readdirSync(sdir);
    } catch {
      return { total: 0, items: [] };
    }
    const files = names.filter((n) => n.endsWith('.jsonl'));

    // 目录里已经没有的会话要从缓存里清掉，不然删掉的文件会一直挂在侧栏。
    const live = new Set(files.map((n) => fold(path.join(sdir, n))));
    for (const key of sessionCache.keys()) {
      if (path.dirname(key) === sdir && !live.has(fold(key))) sessionCache.delete(key);
    }
    for (const key of [...transcriptCache.keys()]) {
      if (path.dirname(key) === sdir && !live.has(fold(key))) dropTranscript(key);
    }

    // 排序要覆盖全部会话（只读前 N 个排不出正确顺序），所以这里是全量 stat、按需读内容。
    const items = [];
    for (const n of files) {
      const file = path.join(sdir, n);
      const scan = scanSession(file);
      if (scan) items.push({ file, scan });
    }
    // 键相等时按文件名倒序：文件名前缀就是创建时间，顺序钉死，不会随机跳。
    items.sort((a, b) => sortAtOf(b.scan) - sortAtOf(a.scan) || (a.file < b.file ? 1 : -1));
    return { total: items.length, items: items.slice(0, limit).map((it) => listItem(it.file, it.scan)) };
  }

  // profile 只在文件变化时重新读+解析：/api/state 每 15 秒会把所有 role / workspace 都走一遍。
  function profileInfo(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      return { error: err.message || String(err) };
    }
    const key = `${st.ino}:${st.mtimeMs}:${st.size}`;
    const hit = profileCache.get(file);
    if (hit && hit.key === key) return hit;
    let rec;
    try {
      rec = { key, profile: loadProfile(file) };
    } catch (err) {
      rec = { key, error: err.message || String(err) };
    }
    profileCache.set(file, rec);
    if (profileCache.size > 128) profileCache.delete(profileCache.keys().next().value);
    return rec;
  }

  function roleList() {
    const dirs = paths(root).roles;
    let names = [];
    try {
      names = fs.readdirSync(dirs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    return names.map((name) => {
      const file = path.join(dirs, name, 'profile.yaml');
      const info = profileInfo(file);
      if (info.error) return { name, file, error: info.error };
      const profile = info.profile;
      return {
        name,
        file,
        id: profile.id,
        resources: profile.resources.map((r) => ({ id: r.id, root: r.root, exists: fs.existsSync(r.root) })),
      };
    });
  }

  // 资源现在的配置在 role 里，不在 workspace 里：meta 只存 role，读一次 profile 就知道了。
  function resourcesOf(meta) {
    if (!meta) return [];
    const info = profileInfo(roleFileOf(root, meta.role));
    if (info.error) return [];
    return info.profile.resources.map((r) => ({ id: r.id, path: r.root }));
  }

  // agent 拿到的两份 AGENTS.md：role 那份进系统提示，workspace 那份由 pi 按 cwd 自动加载。
  // meta.role 是磁盘上的内容：非法（比如 ../..）就当没有，别让它把路径带出 home。
  function agentsFilesOf(dir) {
    let role = null;
    try {
      const meta = readMeta(dir);
      role = meta ? roleAgentsOf(root, meta.role) : null;
    } catch {
      role = null;
    }
    return { role, workspace: path.join(dir, 'AGENTS.md') };
  }

  // sessionLimit：要列几条会话。工作区列表（/api/state）只要最近几条，
  // 进了某个工作区要看得更远，所以让它由调用方决定，不要扫两遍。
  function workspaceRow(row, sessionLimit = 12) {
    const meta = readMeta(row.workspace);
    const resources = resourcesOf(meta);
    const sessions = listSessions(row.workspace, sessionLimit);
    const agents = hub.wsAgents(row.instance);
    // 每条会话要知道两件事：有没有 agent 挂着、这个 agent 是不是正在干活
    const agentOf = new Map(agents.filter((a) => a.sessionFile).map((a) => [fold(a.sessionFile), a]));
    const items = sessions.items.map((s) => {
      const a = agentOf.get(fold(s.file));
      return { ...s, attached: Boolean(a), streaming: Boolean(a?.streaming) };
    });
    // 连着的会话可能落在这批之外（用户接的是条老会话）：补进列表，
    // 否则收起后"只列连着的"会把正在跑的那条藏掉。
    const known = new Set(items.map((s) => fold(s.file)));
    for (const a of agents) {
      if (!a.sessionFile || known.has(fold(a.sessionFile))) continue;
      known.add(fold(a.sessionFile));
      items.push({
        ...listItem(a.sessionFile, scanSession(a.sessionFile)),
        attached: true,
        streaming: Boolean(a.streaming),
      });
    }
    return {
      id: row.instance,
      role: row.role,
      dir: row.workspace,
      resources,
      sessions: { count: sessions.total, items },
      agent: { count: agents.length, running: agents.length > 0, streaming: agents.some((a) => a.streaming) },
      error: meta ? null : `${row.workspace} 里没有 ${META}`,
    };
  }

  function state(onlyWs = null) {
    let rows = [];
    try {
      rows = list({ home: root });
    } catch {}
    if (onlyWs) rows = rows.filter((r) => r.instance === onlyWs);
    return {
      home: root,
      pi: exe,
      // 附件上限由服务端说了算：前端拿它来提前拦，别两边各写一个 25MB
      maxAttachmentBytes: MAX_BYTES,
      roles: roleList(),
      // 注意别写成 rows.map(workspaceRow)：数组的 map 会把下标当第二个参数传进去，
      // 而第二个参数是「要列几条会话」，第 0 个 workspace 就变成 0 条了。
      workspaces: rows.map((row) => workspaceRow(row)),
    };
  }

  function detail(id) {
    const dir = wsDir(id);
    if (!fs.existsSync(dir)) throw new Error(`没有这个 workspace: ${id}`);
    const meta = readMeta(dir);
    const row = workspaceRow({ instance: id, role: meta?.role || '?', workspace: dir }, 30);
    const agents = hub.wsAgents(id);
    return {
      ...row,
      agents,
      // AGENTS.md 不在这里读：切会话用不上它，等真点开那个 tab 再走 /file 接口取。
      // 直接复用上面那次扫描的结果（已经带好 attached / streaming），不再单独扫一遍。
      sessionsList: row.sessions.items,
      // 和 /tree 回来的 path 用同一种写法（realpath）：profile 里的 root 是手写的，
      // 可能是短路径（C:\\Users\\ZHIZHU~1\\...）或正斜杠，前端拿它对不上 crumbs。
      roots: [
        { id: 'workspace', path: realish(dir) },
        ...resourcesOf(meta).map((r) => ({ id: r.id, path: realish(r.path) })),
      ],
    };
  }

  // ---- watch 面板 ----
  // watch 的状态都在磁盘上（daemon 独立进程写），每次请求现读即可；
  // 这里只按 owner.workspaceId 过滤，不把别的 workspace 的 watch 混进来。
  function watchesOf(id) {
    const watches = listWatchesCached(root, watchCache)
      .filter(({ spec }) => spec.owner?.workspaceId === id)
      .map(({ spec, state }) => ({
        id: spec.id,
        instanceId: spec.instanceId || null,
        createdAt: spec.createdAt || null,
        note: spec.note || '',
        owner: {
          sessionId: spec.owner?.sessionId || null,
          sessionFile: spec.owner?.sessionFile || null,
          workspaceId: spec.owner?.workspaceId || null,
        },
        check: {
          argv: spec.check?.argv || [],
          cwd: spec.check?.cwd || spec.owner?.workspaceDir || null,
          everyMs: spec.check?.everyMs ?? null,
          timeoutMs: spec.check?.timeoutMs ?? null,
          mode: spec.check?.mode || 'each',
          ttlMs: spec.check?.ttlMs ?? null,
          maxFailures: spec.check?.maxFailures ?? null,
        },
        state: {
          phase: state.phase,
          summary: state.summary ?? null,
          seq: state.seq ?? 0,
          fires: state.fires ?? 0,
          lastTickAt: state.lastTickAt ?? null,
          nextTickAt: state.nextTickAt ?? null,
          lastExit: state.lastExit ?? null,
          lastMs: state.lastMs ?? null,
          lastFireAt: state.lastFireAt ?? null,
          consecutiveFailures: state.consecutiveFailures ?? 0,
          lastError: state.lastError ?? null,
          finishedAt: state.finishedAt ?? null,
        },
      }));
    return { ws: id, daemon: daemonStatus(root), watches };
  }

  // ---- 只读文件浏览 ----
  // 只看 workspace 目录和它引用的资源根：这个页面能驱动 agent 跑命令，
  // 不能再变成一个任意读盘的接口。

  // 同一个目录的另一种写法（短路径 / 正斜杠）会让前端的比较全部落空，
  // 所以对外给的路径一律走一遍 realpath；目录没了就退回原样，让 /tree 去报错。
  const realish = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };

  function browseRoots(dir) {
    const meta = readMeta(dir);
    const roots = [];
    for (const p of [dir, ...resourcesOf(meta).map((r) => r.path)]) {
      try {
        roots.push(fs.realpathSync.native(p));
      } catch {}
    }
    return [...new Set(roots)];
  }

  const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

  function browsePath(dir, raw) {
    const roots = browseRoots(dir);
    if (!roots.length) throw new Error('workspace 不存在');
    const target = raw ? path.resolve(raw) : roots[0];
    let real;
    try {
      real = fs.realpathSync.native(target);
    } catch {
      throw new Error(`路径不存在: ${target}`);
    }
    const inside = roots.some((r) => fold(real) === fold(r) || fold(real).startsWith(fold(r) + path.sep));
    if (!inside) throw new Error('路径不在这个 workspace 的范围内');
    return real;
  }

  function treeOf(dir, raw) {
    const real = browsePath(dir, raw);
    if (!fs.statSync(real).isDirectory()) throw new Error('不是目录');
    let names;
    try {
      names = fs.readdirSync(real, { withFileTypes: true });
    } catch (err) {
      throw new Error(`读不了目录: ${err.message}`);
    }
    const entries = [];
    let cut = false;
    for (const d of names) {
      // .git 不算条目：它既不该占名额，也不该被算进“还有更多”
      if (d.name === '.git') continue;
      if (entries.length >= 400) {
        cut = true;
        break;
      }
      const full = path.join(real, d.name);
      let st = null;
      try {
        st = fs.statSync(full);
      } catch {}
      entries.push({ name: d.name, dir: d.isDirectory(), size: st?.size ?? 0, path: full });
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    const roots = browseRoots(dir);
    const crumbs = [];
    let cur = real;
    for (;;) {
      crumbs.unshift({ name: path.basename(cur) || cur, path: cur, display: tilde(cur) });
      if (roots.some((r) => fold(r) === fold(cur))) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return { path: real, crumbs, entries, truncated: cut };
  }

  // 会话名的一个 record 只能这么长，两条写入路（pi 写 / 自己写）用同一套清洗。
  function normalizeSessionName(raw) {
    return String(raw ?? '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  // 改名用的是 pi 自己的格式：往会话文件末尾追加一条 session_info。
  // 不自己发明字段，pi 的 /name、--name 写的也是这个，下次 `pi -r` 能看到。
  function appendSessionName(file, raw) {
    const name = normalizeSessionName(raw);
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n').filter((l) => l.trim());
    // parentId 接在当前最后一个条目上，别在会话树里留一条断开的枝。
    let parentId = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]);
        if (e.id) {
          parentId = e.id;
          break;
        }
      } catch {}
    }
    const entry = {
      type: 'session_info',
      id: crypto.randomBytes(4).toString('hex'),
      parentId,
      timestamp: new Date().toISOString(),
      name,
    };
    const prefix = text === '' || text.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(file, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');
    return name;
  }

  const MAX_PREVIEW = 512 * 1024;

  function fileOf(dir, raw) {
    const real = browsePath(dir, raw);
    const st = fs.statSync(real);
    if (st.isDirectory()) throw new Error('这是目录');
    const fd = fs.openSync(real, 'r');
    try {
      const len = Math.min(st.size, MAX_PREVIEW);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      const data = buf.subarray(0, n);
      const binary = data.includes(0);
      return {
        path: real,
        // 显示用的路径（用户目录下用 ~ 缩短）；判断、打开、缓存一律用上面的真路径
        display: tilde(real),
        size: st.size,
        truncated: st.size > n,
        binary,
        text: binary ? '' : data.toString('utf8'),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  // ---- 动作 ----

  async function startAgent(id, { session, fresh = false, snapshot = true } = {}) {
    const dir = wsDir(id);
    const real = fs.realpathSync.native(dir);
    // 已经连着的会话直接复用，不重新渲染 AGENTS.md（那是在写盘），也不重新走启动准备。
    const existing = fresh ? null : hub.findFor(id, session || null);
    if (existing) return snapshot ? hub.snapshotOf(existing.key) : hub.status(existing);
    // 和 up 走同一条准备逻辑：把两份 AGENTS.md 重新渲染一遍再起 pi。
    const { roleAgents } = prepareWorkspace(root, real);
    // 不指定会话时明确接最近一条（除非要求新开）：否则两个进程都用 -c 会落到同一个
    // 会话文件上，而 pi 的会话文件没有锁，谁后写谁的分支就丢了。
    const target = session || (fresh ? null : listSessions(dir, 1).items[0]?.file) || null;
    return hub.start({ ws: id, dir: real, session: target, fresh, roleAgents, snapshot });
  }

  function agentKey(id, session) {
    const a = hub.findFor(id, session || null);
    if (!a) throw new Error('这个会话还没连上 agent');
    return a.key;
  }

  // 会话文件必须在这个 workspace 的会话目录里：不然 transcript / 删除都成了任意读删文件。
  function sessionPathOf(dir, file) {
    const sdir = sessionDir(dir);
    let real, sdirReal;
    try {
      real = fs.realpathSync.native(path.resolve(file));
      sdirReal = fs.realpathSync.native(sdir);
    } catch {
      throw new Error('会话文件不存在');
    }
    if (!fold(real).startsWith(fold(sdirReal) + path.sep)) throw new Error('不是这个 workspace 的会话文件');
    return real;
  }

  // 会话文件按行定位索引：展开工具输出/思考、懒加载图片时，不必每次把 9MB 文件
  // 整读 + split 一遍，只按 (role, ts, call, block, kind) 找行，再只读那一行。
  // 索引本身随文件追加增量维护；文件被替换 / 截断时重扫。
  const MESSAGE_INDEX_MAX = 16;

  function indexTsKey(ts) {
    if (ts === null || ts === undefined || ts === '') return '';
    const n = Number(ts);
    return Number.isFinite(n) ? String(n) : '';
  }

  function messageIndexKey({ role, ts, call, block, kind }) {
    return `${role}\u0000${indexTsKey(ts)}\u0000${call || ''}\u0000${block}\u0000${kind}`;
  }

  function indexEntryInto(map, e, offset, end) {
    if (e?.type !== 'message') return;
    const m = e.message;
    if (!m || !Array.isArray(m.content) || !m.role) return;
    const role = m.role;
    const ts = m.timestamp;
    const call = m.toolCallId ? String(m.toolCallId) : '';
    for (let bi = 0; bi < m.content.length; bi++) {
      const b = m.content[bi];
      if (!b) continue;
      let kind = null;
      if (b.type === 'image') kind = 'image';
      else if (b.type === 'text' || b.type === 'thinking') kind = 'text';
      if (!kind) continue;
      const slot = { offset, end };
      map.set(messageIndexKey({ role, ts, call, block: bi, kind }), slot);
      if (call) map.set(messageIndexKey({ role, ts, call: '', block: bi, kind }), slot);
    }
  }

  function indexBufferLines(buf, baseOffset, map) {
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(10, start);
      const end = nl >= 0 ? nl : buf.length;
      if (end > start) {
        const line = buf.toString('utf8', start, end);
        if (line.trim()) {
          try {
            indexEntryInto(map, JSON.parse(line), baseOffset + start, baseOffset + (nl >= 0 ? nl + 1 : end));
          } catch {}
        }
      }
      if (nl < 0) break;
      start = nl + 1;
    }
  }

  function consumedLineBytes(buf) {
    const nl = buf.lastIndexOf(10);
    return nl >= 0 ? nl + 1 : 0;
  }

  function putMessageIndex(file, rec) {
    messageIndexCache.delete(file);
    messageIndexCache.set(file, rec);
    while (messageIndexCache.size > MESSAGE_INDEX_MAX) messageIndexCache.delete(messageIndexCache.keys().next().value);
  }

  function readFileRange(file, offset, length) {
    const buf = Buffer.alloc(length);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      let read = 0;
      while (read < length) {
        const n = fs.readSync(fd, buf, read, length - read, offset + read);
        if (!n) break;
        read += n;
      }
      return read === length ? buf : buf.subarray(0, read);
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  function messageIndexAt(file, st) {
    const hit = messageIndexCache.get(file);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) {
      messageIndexCache.delete(file);
      messageIndexCache.set(file, hit);
      return hit;
    }
    if (hit && hit.ino === st.ino && st.size >= hit.offset) {
      const delta = readFileRange(file, hit.offset, Math.max(0, st.size - hit.offset));
      if (delta.length) indexBufferLines(delta, hit.offset, hit.map);
      hit.offset += consumedLineBytes(delta);
      hit.size = st.size;
      hit.mtime = st.mtimeMs;
      putMessageIndex(file, hit);
      return hit;
    }
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    const map = new Map();
    indexBufferLines(buf, 0, map);
    const rec = { ino: st.ino, size: st.size, mtime: st.mtimeMs, offset: consumedLineBytes(buf), map };
    putMessageIndex(file, rec);
    return rec;
  }

  // 读 pi 的会话文件渲染只读历史：不启动进程也能看。
  // 返回 JSON 串（命中缓存时直接原样回）或 unchanged 的小对象；调用方交给 json() 即可。
  function transcriptOf(dir, file, { v = '' } = {}) {
    const real = sessionPathOf(dir, file);
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      throw new Error('读不了会话文件');
    }
    const version = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = transcriptCache.get(real);
    if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtime === st.mtimeMs) {
      // 前端轮询带着上次的 version 来：没变就回一句 unchanged，连正文都不用传。
      if (v && v === hit.version) return { file: real, version, unchanged: true };
      // 把命中项挪到末尾：Map 的插入顺序就是 LRU 的新旧顺序。
      transcriptCache.delete(real);
      transcriptCache.set(real, hit);
      return hit.json;
    }

    const entries = [];
    let buf;
    try {
      buf = fs.readFileSync(real);
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    const indexMap = new Map();
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(10, start);
      const end = nl >= 0 ? nl : buf.length;
      if (end > start) {
        const line = buf.toString('utf8', start, end);
        if (line.trim()) {
          try {
            const e = JSON.parse(line);
            entries.push(e);
            indexEntryInto(indexMap, e, start, nl >= 0 ? nl + 1 : end);
          } catch {}
        }
      }
      if (nl < 0) break;
      start = nl + 1;
    }
    // 顺手把这次整读得到的行索引留下：后面懒展开正文/图片就不用再读一遍整文件。
    putMessageIndex(real, { ino: st.ino, size: st.size, mtime: st.mtimeMs, offset: consumedLineBytes(buf), map: indexMap });

    // 注意父链：往后翻是"活动分支"，别把已经分叉出去的旧分支也铺出来。
    // 折叠逻辑和连着 agent 时（get_entries）共用一份，两边才不会漂。
    // 图片的 base64、折叠着的工具输出/思考正文都不出进程（见 timeline.mjs）。
    const messages = slimTranscript(withoutImageData(foldEntries(entries)));
    const payload = { file: real, messages, total: entries.length, version };
    const json = JSON.stringify(payload);
    dropTranscript(real);
    transcriptCache.set(real, { ino: st.ino, size: st.size, mtime: st.mtimeMs, version, json, bytes: json.length });
    transcriptCacheBytes += json.length;
    pruneTranscriptCache();
    if (v && v === version) return { file: real, version, unchanged: true };
    return json;
  }

  // 会话里的图片块 / 文本块按需取（展开折叠组、懒加载正文时才来要）。
  // 定位靠 (角色, 消息时间戳, 第几块)：这三样都在 foldEntries 交出去的 message 上，
  // 前端不用知道 entry id；toolCallId 有就顺带比对一下，同毫秒的并发消息也能分开。
  function messageBlockOf(file, { role, ts, block, call, kind }) {
    if (!role || !Number.isInteger(block) || block < 0) return null;
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    const idx = messageIndexAt(file, st);
    const slot = idx.map.get(messageIndexKey({ role, ts, call: call || '', block, kind }));
    if (!slot) return null;
    let line;
    try {
      line = readFileRange(file, slot.offset, Math.max(0, slot.end - slot.offset)).toString('utf8');
    } catch (err) {
      throw new Error(`读不了会话文件: ${err.message}`);
    }
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return null;
    }
    if (e?.type !== 'message') return null;
    const m = e.message;
    if (!m || m.role !== role) return null;
    if (Number.isFinite(ts) && m.timestamp !== ts) return null;
    if (call && m.toolCallId !== call) return null;
    const b = Array.isArray(m.content) ? m.content[block] : null;
    if (!b) return null;
    if (kind === 'image') return b.type === 'image' && typeof b.data === 'string' ? b : null;
    if (kind === 'text') return b.type === 'text' || b.type === 'thinking' ? b : null;
    return null;
  }

  function imageBlockOf(file, loc) {
    return messageBlockOf(file, { ...loc, kind: 'image' });
  }

  function textBlockOf(file, loc) {
    return messageBlockOf(file, { ...loc, kind: 'text' });
  }

  // ---- HTTP ----

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const parts = url.pathname.split('/').filter(Boolean);
    const json = (code, obj) => {
      const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };

    if (!sameOrigin(req)) return json(403, { error: '跨站请求被拒绝' });
    if (!authorized(req, url)) {
      return json(401, { error: '缺少 token。用启动时打印的那个 URL 打开。' });
    }
    // 只要这次是靠 ?t 或 x-yam-token 过的，就把 cookie 校准成当前这个 token。
    //
    // 为什么要每请求都校：<img>（文件预览、消息里的 ![](path)、附件缩略图）发不了请求头，
    // 只能靠 cookie；而 cookie 是“每个主机一份”的，不分端口，上一次 yam web 留下的旧 token
    // 会被一起带到新端口上——接口全走 header 所以看着好好的，只有图片一律 401。
    // 这里看的是原样的 cookie 串，别用 parse 后的结果：`yam=a; yam=b` 也要盖掉。
    if (!(req.headers.cookie || '').split(';').some((c) => c.trim() === `yam=${token}`)) {
      res.setHeader('Set-Cookie', `yam=${token}; Path=/; HttpOnly; SameSite=Strict`);
    }

    try {
      // 静态文件（含 vendor/ 这种多级路径）
      if (req.method === 'GET' && parts[0] !== 'api') {
        return sendFile(res, parts.length === 0 ? 'index.html' : parts.join('/'));
      }

      if (parts[0] !== 'api') return json(404, { error: 'not found' });

      if (req.method === 'GET' && parts[1] === 'state') return json(200, state(url.searchParams.get('ws') || null));

      if (req.method === 'GET' && parts[1] === 'events') {
        req.on('close', () => clients.delete(res));
        const open = () => {
          if (res.destroyed || res.writableEnded) return; // 拖的那会儿客户端已经走了
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          });
          res.write(': yam\n\n');
          clients.add(res);
        };
        if (eventsDelayMs > 0) setTimeout(open, eventsDelayMs);
        else open();
        return;
      }

      if (parts[1] === 'roles') {
        if (req.method === 'GET' && parts[2]) {
          const file = path.join(paths(root).roles, parts[2], 'profile.yaml');
          if (!fs.existsSync(file)) return json(404, { error: `找不到 role: ${parts[2]}` });
          return json(200, { name: parts[2], file, yaml: fs.readFileSync(file, 'utf8') });
        }
        if (req.method === 'POST' && parts[2] === 'preview') {
          const body = await readJson(req);
          try {
            const profile = normalizeProfile(parseYaml(body.yaml || ''), path.join(paths(root).roles, body.name || 'preview', 'profile.yaml'));
            const md = renderRolePrompt({
              role: profile.id,
              prompt: profile.prompt,
              append: profile.append,
              resources: profile.resources,
            });
            return json(200, { ok: true, md, workspace: renderWorkspaceRules() });
          } catch (err) {
            return json(200, { ok: false, error: err.message });
          }
        }
        if (req.method === 'PUT' && parts[2]) {
          const body = await readJson(req);
          const file = path.join(paths(root).roles, parts[2], 'profile.yaml');
          normalizeProfile(parseYaml(body.yaml || ''), file); // 先校验，别把坏配置落盘
          fs.writeFileSync(file, body.yaml, 'utf8');
          profileCache.delete(file);
          // 该 role 下的 workspace 立刻用新配置重渲染。
          const affected = [];
          for (const row of list({ home: root })) {
            if (row.role !== parts[2]) continue;
            try {
              prepareWorkspace(root, row.workspace);
              affected.push({ id: row.instance, ok: true });
            } catch (err) {
              affected.push({ id: row.instance, ok: false, error: err.message });
            }
          }
          return json(200, { ok: true, affected });
        }
      }

      // 附件原样回给浏览器（token 在 cookie 里，<img src> 直接能用）。
      if (req.method === 'GET' && parts[1] === 'attachment') {
        const file = insideStore(root, url.searchParams.get('path'));
        if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(404, { error: '附件不在了' });
        res.writeHead(200, {
          'content-type': mimeOf(file),
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',
          // 图片内联预览，别的当下载：别让粘进来的 html 在 yam 的源里跑起来
          'content-disposition': `${isViewable(file) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
        });
        return fs.createReadStream(file).pipe(res);
      }

      // 任意本地文件原样回给浏览器：markdown 里的 ![](path) 靠这条才看得见图。
      //
      // 和上面的 /api/attachment 是两件事：那条是"给模型看的"持久附件，只认附件库；
      // 这条是"给人看的"——模型在回复里指向磁盘上哪个文件就看哪个，不去挑目录。
      // 安全边界是：yam web 只绑 127.0.0.1 + 要 token + nosniff + CSP sandbox + 大小上限。
      // CSP sandbox 是关键：html/图片以外的文件就算被误导打开，也不能在 yam 的源里跑脚本。
      if (req.method === 'GET' && parts[1] === 'file') {
        const raw = url.searchParams.get('path') || '';
        // 只认绝对路径；UNC（\\server\share）也不收，别把网络共享卷进来
        if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || !path.isAbsolute(raw) || /^[\\/]{2}/.test(raw)) {
          return json(400, { error: '需要绝对路径' });
        }
        let file;
        let st;
        try {
          file = fs.realpathSync.native(raw);
          st = fs.statSync(file);
        } catch {
          return json(404, { error: '文件不在了' });
        }
        if (!st.isFile()) return json(403, { error: '不是普通文件' });
        if (st.size > MAX_VIEW_BYTES) return json(413, { error: '文件太大，不预览' });
        // 版本号 = mtime + ctime + 大小：文件一改 URL 就变，浏览器不会拿旧图糊弄你。
        // 带上 ctime 是为了盖住「同样大小、还把 mtime 写回去」那种改写
        // （cp -p / rsync -t）—— 写回 mtime 本身就是一次元数据改动，ctime 会跟着变。
        // 没带版本号的请求先回 302（不缓存），带版本的那份才 immutable。
        const version = `${Math.round(st.mtimeMs)}-${Math.round(st.ctimeMs)}-${st.size}`;
        if (url.searchParams.get('v') !== version) {
          const next = new URLSearchParams({ path: file, v: version });
          // 跳转不能把 token 弄丢：<img> 的 URL 上就靠它过鉴权，丢了就成 401 碎图。
          if (url.searchParams.get('t') === token) next.set('t', token);
          res.writeHead(302, {
            location: `?${next}`,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': SANDBOX_CSP,
          });
          return res.end();
        }
        res.writeHead(200, {
          'content-type': previewTypeOf(file),
          'x-content-type-options': 'nosniff',
          'content-security-policy': SANDBOX_CSP,
          'cache-control': 'private, max-age=31536000, immutable',
        });
        return fs.createReadStream(file).pipe(res);
      }

      if (parts[1] === 'workspaces') {
        if (req.method === 'GET' && parts[2] === 'suggest') {
          const role = url.searchParams.get('role');
          if (!role) return json(400, { error: '缺少 role' });
          return json(200, { id: generatedId(paths(root), role) });
        }
        if (req.method === 'POST' && !parts[2]) {
          const body = await readJson(req);
          if (!body.role) return json(400, { error: '缺少 role' });
          if (body.id && !/^[a-z0-9][a-z0-9._-]*$/.test(body.id)) {
            return json(400, { error: 'id 只能用小写字母、数字、. _ -，且以字母或数字开头' });
          }
          const r = init({ home: root, role: body.role, as: body.id || undefined });
          return json(200, {
            instance: r.instance,
            workspace: r.workspace,
            created: r.created,
            rows: r.rows,
          });
        }
        // 删 workspace：先把它名下的 agent 停掉，再整个目录删掉。
        if (req.method === 'DELETE' && parts[2]) {
          const id = decodeURIComponent(parts[2]);
          await hub.stopWs(id);
          // workspace 没了，它名下那些会话的缓存也就没人要了。
          forgetDir(sessionDir(wsDir(id)));
          remove({ home: root, instance: id });
          return json(200, { deleted: true });
        }
      }

      if (parts[1] === 'ws' && parts[2]) {
        const id = decodeURIComponent(parts[2]);
        // 所有 /api/ws/<id>/... 都从这里进：id 直接拼路径，先挡掉 ../ 这类写法
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) return json(400, { error: '非法 id' });
        const action = parts[3];
        if (req.method === 'GET' && !action) return json(200, detail(id));
        if (req.method === 'GET' && action === 'sessions') return json(200, listSessions(wsDir(id)));
        if (req.method === 'GET' && action === 'tree') return json(200, treeOf(wsDir(id), url.searchParams.get('path')));
        if (req.method === 'GET' && action === 'file') return json(200, fileOf(wsDir(id), url.searchParams.get('path')));
        // agent 到底被交了什么：两份文本一次拿全（role 那份进系统提示，workspace 那份按 cwd）。
        // 前端“AGENTS.md”那个 tab 靠这条，不必再自己拼两份路径去读。
        if (req.method === 'GET' && action === 'watches') return json(200, watchesOf(id));
        if (req.method === 'GET' && action === 'agents') {
          const files = agentsFilesOf(wsDir(id));
          const read = (file) => {
            if (!file) return null;
            try {
              // size 用文件的真实字节数：文本解码过一道，非法 UTF-8 会被换成 U+FFFD（3 字节）
              return { path: file, display: tilde(file), size: fs.statSync(file).size, text: fs.readFileSync(file, 'utf8') };
            } catch {
              return null;
            }
          };
          return json(200, { role: read(files.role), workspace: read(files.workspace) });
        }
        if (req.method === 'GET' && action === 'transcript') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          return json(200, transcriptOf(wsDir(id), file, { v: url.searchParams.get('v') || '' }));
        }
        // 展开折叠组时来取被截断的完整文本（工具输出 / 思考）。
        if (req.method === 'GET' && action === 'session-text') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);
          const rawTs = url.searchParams.get('ts');
          const b = textBlockOf(real, {
            role: url.searchParams.get('role') || '',
            ts: rawTs == null || rawTs === '' ? NaN : Number(rawTs),
            block: Number(url.searchParams.get('block')),
            call: url.searchParams.get('call') || '',
          });
          if (!b) return json(404, { error: '这段内容找不到了（会话被压缩或改写过？）' });
          const text = b.type === 'thinking' ? b.thinking ?? b.text ?? '' : b.text ?? '';
          return json(200, { text });
        }
        // 展开折叠组时来取一张图：快照 / 历史里带的只有 mimeType 和体积。
        if (req.method === 'GET' && action === 'session-image') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file); // 越界会抛，别让这里变成任意读
          // 没给 ts / 给了空串：当成"不按时间过滤"。别写成 Number(get(...)) ——
          // Number(null) 和 Number('') 都是 0，会把所有消息都过滤掉。
          const rawTs = url.searchParams.get('ts');
          const b = imageBlockOf(real, {
            role: url.searchParams.get('role') || '',
            ts: rawTs == null || rawTs === '' ? NaN : Number(rawTs),
            block: Number(url.searchParams.get('block')),
            call: url.searchParams.get('call') || '',
          });
          if (!b) return json(404, { error: '这张图找不到了（会话被压缩或改写过？）' });
          const buf = Buffer.from(b.data, 'base64');
          res.writeHead(200, {
            'content-type': b.mimeType || 'application/octet-stream',
            'content-length': buf.length,
            'x-content-type-options': 'nosniff',
            'content-security-policy': SANDBOX_CSP,
            // 同一条消息的第几块是确定的，重展开不必再下一遍
            'cache-control': 'private, max-age=31536000, immutable',
          });
          return res.end(buf);
        }
        if (req.method === 'POST' && action === 'open') {
          const body = await readJson(req);
          // AGENTS.md 那个 tab 要看的两份文本里，role 那份不在 workspace 里（在 ~/.yam/roles/<role>/），
          // 走不了 browsePath 那套“只能开 workspace 范围内”。所以按 which 认这两个已知文件；
          // 其余情况仍旧只按路径、只认 workspace 范围。
          if (body.which !== undefined) {
            if (body.which !== 'role' && body.which !== 'workspace') {
              return json(400, { error: 'which 只能是 role 或 workspace' });
            }
            const file = agentsFilesOf(wsDir(id))[body.which];
            if (!file || !fs.existsSync(file)) return json(404, { error: '这份 AGENTS.md 不在了' });
            open(file);
            return json(200, { ok: true, path: file });
          }
          const real = browsePath(wsDir(id), body.path);
          open(real);
          return json(200, { ok: true, path: real });
        }
        if (req.method === 'POST' && action === 'start') {
          const body = await readJson(req).catch(() => ({}));
          const snap = await startAgent(id, { session: body.session, fresh: Boolean(body.fresh) });
          // 前端手里已经有同一版本的完整消息（比如刚从别的会话切回来，期间事件也跟上了）：
          // 只回当前状态/live，不再把 1.5MB messages 重新序列化 + 传一遍。
          if (body.v && snap?.version && snap.version === body.v) {
            const { messages: _messages, ...rest } = snap;
            return json(200, { ...rest, unchanged: true });
          }
          return json(200, snap);
        }
        // reload：重新渲染 AGENTS.md，把这个会话的连接重建一次（其他会话不受影响）。
        if (req.method === 'POST' && action === 'reload') {
          const body = await readJson(req).catch(() => ({}));
          const a = hub.findFor(id, body.session || null);
          if (a) await hub.stop(a.key);
          return json(200, await startAgent(id, { session: body.session }));
        }
        if (req.method === 'POST' && action === 'stop') {
          const body = await readJson(req).catch(() => ({}));
          if (body.all) {
            await hub.stopWs(id);
            return json(200, { stopped: true });
          }
          const a = body.key ? hub.agents.get(body.key) : hub.findFor(id, body.session || null);
          if (!a) return json(200, { stopped: false });
          await hub.stop(a.key);
          return json(200, { stopped: true });
        }
        // 用量统计：pi 的 get_session_stats，包含 contextWindow 和已用百分比。
        if (req.method === 'GET' && action === 'stats') {
          const key = url.searchParams.get('key') || '';
          const a = key ? hub.agents.get(key) : hub.findFor(id, url.searchParams.get('session') || null);
          if (!a) return json(200, { connected: false });
          try {
            return json(200, { connected: true, ...(await hub.stats(a.key)) });
          } catch (err) {
            return json(200, { connected: false, error: err.message });
          }
        }
        // 粘进输入框的文件先传上来：原样落盘，回一个路径，发送时把路径拼进消息。
        if (req.method === 'POST' && action === 'attachment') {
          if (!fs.existsSync(wsDir(id))) return json(404, { error: `没有这个 workspace: ${id}` });
          const buf = await readBinary(req, MAX_BYTES);
          if (!buf.length) return json(400, { error: '附件是空的' });
          const dir = dirFor(root, id, url.searchParams.get('session'), url.searchParams.get('draft'));
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, storedName(url.searchParams.get('name') || 'file'));
          fs.writeFileSync(file, buf);
          return json(200, {
            path: file,
            name: safeName(url.searchParams.get('name') || 'file'),
            size: buf.length,
            image: isImage(file),
            // 这里故意不回 url：<img> 发不了请求头，地址必须由客户端拼（带 token）。
            // 之前回过的那个 url 没 token，只要 cookie 不对就是碎图。
          });
        }
        // 发送前又把附件去掉了：把刚传的那份也删掉，别留垃圾。
        if (req.method === 'DELETE' && action === 'attachment') {
          const file = insideStore(root, url.searchParams.get('path'));
          const rel = file ? path.relative(path.join(root, 'attachments'), file) : '';
          if (!file || !rel || rel.startsWith('..') || rel.split(path.sep)[0] !== id) {
            return json(400, { error: '不是这个 workspace 的附件' });
          }
          return json(200, { deleted: removeFile(root, file) });
        }
        if (req.method === 'POST' && action === 'prompt') {
          const body = await readJson(req);
          if (!body.message || !String(body.message).trim()) return json(400, { error: '消息是空的' });
          // 已经连上就直接发；没连就先连——发消息本身就是"要一个 agent"的信号。
          const existing = body.key ? hub.agents.get(body.key) : null;
          // prompt 只用到 key/sessionFile；这里不要先拉一整份快照（紧接着 prompt 还会把它作废）。
          const agent = existing || (await startAgent(id, { session: body.session, fresh: Boolean(body.fresh), snapshot: false }));
          // 从某条自己发过的消息分叉：先让 pi 把这条会话分出去（新会话文件 + 进程搬过去），
          // 再把这句话发出去。合成一个请求，免得"fork 成功、prompt 失败"留下一条空分支。
          let key = agent.key;
          if (body.forkAt) {
            // 分叉出来的会话历史是从父会话拄的，第一条用户消息一样 → 侧栏里两条会同名。
            // 叫 `fork - <父标题>`，一眼看出来是从哪条分出来的。父会话还没标题（没起名也没
            // 问过话）就不乱起。
            const parentTitle = sessionTitle(agent.sessionFile);
            try {
              key = (await hub.fork(key, body.forkAt)).key;
            } catch (err) {
              return json(400, { error: err.message });
            }
            if (parentTitle) await nameSession(hub.agents.get(key), `fork - ${parentTitle}`);
          }
          let d;
          try {
            d = await hub.prompt(key, String(body.message));
          } catch (err) {
            // 分叉已经生效了（进程已经在新会话上）：把新会话一并回给前端，
            // 让它切过去、把没发出去的文字放回输入框；否则用户会停在旧会话里重试，
            // 一重试又在旧会话上“分叉”一次，多出一条没人用的会话。
            const a = hub.agents.get(key) || agent;
            return json(500, { error: err.message, key, sessionFile: a.sessionFile });
          }
          const a = hub.agents.get(key) || agent;
          return json(200, { key, sessionFile: a.sessionFile, disposition: d.disposition });
        }
        // 手动压缩：pi 的 compact 命令。只对已经连着的 agent 做——
        // 没连的时候没进程可压，前端也不会给这个入口。
        if (req.method === 'POST' && action === 'compact') {
          const body = await readJson(req).catch(() => ({}));
          // 注意别用 agentKey()：找不到时它是抛，会把这里变成 500
          const a = (body.key && hub.agents.get(body.key)) || hub.findFor(id, body.session || null);
          if (!a) return json(409, { error: '这个会话还没连上 agent' });
          try {
            // 失败原因会原样带回去（会话太短 / 已经压过了），前端直接当 banner 显示。
            return json(200, await hub.compact(a.key, body.instructions ? String(body.instructions) : undefined));
          } catch (err) {
            return json(400, { error: err.message });
          }
        }
        if (req.method === 'POST' && action === 'abort') {
          const body = await readJson(req).catch(() => ({}));
          const key = body.key || agentKey(id, body.session);
          return json(200, await hub.abort(key));
        }
        // 改名：连着 agent 的时候交给 pi 写，没连着时自己往文件末尾追加。
        // pi 是文件的所有者，边跑边写也只有它能正确接上会话树（session_info 的
        // parentId 会挪动 leaf，拿一个过时的 parentId 去写会让上下文走错分支）。
        if (req.method === 'POST' && action === 'rename') {
          const body = await readJson(req);
          if (!body.session) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), body.session);
          // 同一个文件可能一边是 realpath、一边是符号链接的写法（macOS 的 /var → /private/var）。
          const sameFile = (a) => {
            if (!a) return false;
            try {
              return fold(fs.realpathSync.native(a)) === fold(real);
            } catch {
              return fold(a) === fold(real);
            }
          };
          const name = normalizeSessionName(body.name);
          const agent = hub.listByWs(id).find((a) => sameFile(a.sessionFile));
          if (agent?.rpc) {
            const res = await agent.rpc
              .request('set_session_name', { name })
              .catch((err) => ({ success: false, error: err.message }));
            if (!res?.success) return json(500, { error: res?.error || '改名失败' });
          } else {
            appendSessionName(real, name);
          }
          setCachedName(real, name);
          return json(200, { ok: true, name });
        }
        if (req.method === 'DELETE' && action === 'session') {
          const file = url.searchParams.get('session');
          if (!file) return json(400, { error: '缺少 session 参数' });
          const real = sessionPathOf(wsDir(id), file);
          // 这条会话要是连着 agent，先断开再删，免得进程还握着它。
          const agent = hub.listByWs(id).find((a) => a.sessionFile && fold(a.sessionFile) === fold(real));
          if (agent) await hub.stop(agent.key);
          fs.unlinkSync(real);
          forgetSession(real);
          // 附件是按会话存的，会话删了它们也就没人引用了
          const key = path.basename(real, '.jsonl');
          if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) {
            fs.rmSync(path.join(root, 'attachments', id, key), { recursive: true, force: true });
          }
          return json(200, { deleted: true });
        }
      }

      return json(404, { error: 'not found' });
    } catch (err) {
      return json(500, { error: err.message || String(err), code: err.code || null });
    }
  }

  function sendFile(res, name) {
    const file = path.join(PUBLIC, name);
    const rel = path.relative(PUBLIC, file);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    });
  });

  // 心跳：SSE 长时间没数据时，中间的代理/系统会掐连接。
  // 发成真事件而不是注释行（`: ping`）：注释行浏览器会收下但直接吞掉，页面看不见，
  // 就只能拿“业务事件有多久没来”猜连接死没死（agent 空闲时全是误判）。
  // 发成真事件后，页面安静 60s 就等于“连着丢了三次心跳”，是真断了。
  const beat = setInterval(() => {
    const line = `data: ${JSON.stringify({ type: 'heartbeat' })}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {}
    }
  }, beatMs);
  beat.unref();

  // 测试里用 port: 0 要一个临时端口。别直接 listen(0)：Windows 的动态端口段可能落在
  // 1024-15000，里面有一批 Node 自带 fetch（undici）拒连的"危险端口"（6000、6665-6669、
  // 6697、10080…），一旦分到，连着几条测试都会报 “fetch failed: bad port”，
  // 看起来像是别的地方坏了。自己挑高位端口，撞上了再换一个。
  const bind = (p) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', resolve);
    });
  if (port === 0) {
    for (let attempt = 0; ; attempt++) {
      try {
        await bind(20000 + Math.floor(Math.random() * 30000));
        break;
      } catch (err) {
        // EACCES：Windows 上有些区间被 Hyper-V / 保留端口占着，随机撞上就换一个
        if ((err.code !== 'EADDRINUSE' && err.code !== 'EACCES') || attempt >= 20) throw err;
      }
    }
  } else {
    await bind(port);
  }
  actualPort = server.address().port;

  const url = `http://127.0.0.1:${actualPort}/?t=${token}`;
  if (!quiet) {
    console.log(`yam web  ${url}`);
    console.log(`  home  ${root}`);
    // token 落在盘上，得让人知道它在哪、怎么换（只有这一个入口）
    console.log(`  token ${tokenFile}${tokenReused ? '（复用）' : '（新生成，删掉可换）'}`);
    console.log(`  pi    ${exe}`);
    console.log('  Ctrl+C 退出（同时会停掉所有在跑的 agent）');
  }

  const shutdown = async () => {
    clearInterval(beat);
    hub.dispose();
    for (const res of clients) {
      try {
        res.end();
      } catch {}
    }
    await hub.stopAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  if (handleSignals) {
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }

  // 启动只打印 URL：自己按需粘到浏览器里。以前这里抢过 stdin（→ raw 模式）等一个 Enter
  // 再把 URL 交给系统，等于把终端从 Ctrl+C 手里接过去、还多一条子进程路径；
  // 这不是控制台该管的事，删掉。
  return { server, url, hub, port: actualPort, token, shutdown };
}

// 必须和 pi 的 getDefaultSessionDirPath 一模一样，否则整个会话列表都是空的。
// pi 的写法：`--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
export function encodeSessionDir(cwd) {
  return `--${String(cwd).replace(/^[/\\]/, '').replace(/[:\\/]/g, '-')}--`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  return '';
}

// 附件是原始字节，不套 JSON/base64：浏览器直接把 File 当 body 发上来最省事。
function readBinary(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0; // 超了就别再攒内存，剩下的读掉丢开
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => (tooBig ? reject(new Error(`文件太大（上限 ${Math.round(limit / 1024 / 1024)}MB）`)) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      chunks.push(d);
      size += d.length;
      if (size > 4_000_000) reject(new Error('请求体太大'));
    });
    req.on('end', () => {
      try {
        // 拼完再解码：一个中文字符可能被 TCP 切在两个 chunk 里，逐块 toString 会坏。
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`JSON 解析失败: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

// 交给系统的那个命令。单独抽出来是为了能测，也是因为这里有个绕不开的坑：
//
// **Windows 上绝不能传 windowsHide**。那个开关只是给控制台程序藏窗口用的，
// 它会通过 STARTUPINFO 的 wShowWindow=SW_HIDE 传给子进程——explorer 拿到它，
// 新开的文件夹窗口就是“不可见”的：Alt+Tab 里列得出来、点不过去、也关不掉，
// 而任务管理器里只有那个早已退出的 explorer，看着像幽灵。用户看到的就是“点了没反应”。
//
// 所以“交给系统”只有这一条路：文件、目录都走它。以前控制台还单开过另一套
// `cmd /c start "" <url>` + windowsHide，两个毛病都不该有：
//   - cmd 会把参数再解析一遍（pi 的 open-browser 注释里写着，`&` `|` `^` 都能下手）；
//   - 同一个 windowsHide 还能让 cmd 卡在一个看不见的对话框上不退——
//     于是桌面多一个“切不过去、也关不掉”的窗口，正是上面那种幽灵。
// （按 Enter 开浏览器那个功能一起去掉了：启动只打印 URL。）
//
// explorer 比 cmd start 少一层引号解析；它成功时也可能返回 1，所以不看退出码。
export function openCommandFor(target, platform = process.platform) {
  const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  return { cmd, args: [target], options: { stdio: 'ignore', detached: true } };
}

function openExternal(target) {
  const { cmd, args, options } = openCommandFor(target);
  try {
    spawn(cmd, args, options).unref();
  } catch {}
}
