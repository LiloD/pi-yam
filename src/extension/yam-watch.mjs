import fs from 'node:fs';
import path from 'node:path';
import { inboxFile, readUnread, ackEvents, formatEventsMessage } from '../inbox.mjs';
import { agentMailboxId, formatAgentMessages } from '../message.mjs';
import { homeFrom } from '../home.mjs';
import { workspaceNameOfEnv } from '../runtime.mjs';

function homeOf() {
  return homeFrom({}, process.env);
}

function messageDetails(events) {
  const first = events[0];
  return {
    eventIds: events.map((e) => e.id),
    msgId: first.id,
    from: first.from,
    label: first.label ?? null,
    attention: events.some((e) => e.attention),
    data: first.data ?? null,
    messages: events,
  };
}

export default function yamWatchExtension(pi) {
  let cleanup = null;

  pi.on('session_start', async (_event, ctx) => {
    if (cleanup) cleanup();

    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (!sessionId) return;

    const home = homeOf();
    const workspace = workspaceNameOfEnv(process.env);
    const streams = [{ id: sessionId, mode: 'watch' }];
    if (workspace) streams.push({ id: agentMailboxId(workspace, sessionId), mode: 'message' });
    const basenames = new Set(streams.map((s) => path.basename(inboxFile(home, s.id))));
    const dir = path.dirname(inboxFile(home, sessionId));
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}

    let stopped = false;
    let watcher = null;
    let debounce = null;
    let kick = null;
    let busy = false;
    let again = false;

    const deliverStream = (stream) => {
      const res = readUnread(home, stream.id);
      if (!res.events.length) {
        if (res.offset !== res.prevOffset) ackEvents(home, stream.id, { offset: res.offset, ids: [], identity: res.identity });
        return false;
      }
      const ids = res.events.map((e) => e.id);
      try {
        if (stream.mode === 'watch') {
          const watchIds = [...new Set(res.events.map((e) => e.watchId))];
          pi.sendMessage(
            {
              customType: 'yam-watch',
              content: formatEventsMessage(res.events),
              display: true,
              details: { eventIds: ids, watchIds },
            },
            { deliverAs: 'followUp', triggerTurn: true },
          );
        } else {
          pi.sendMessage(
            {
              customType: 'yam-msg',
              content: formatAgentMessages(res.events),
              display: true,
              details: messageDetails(res.events),
            },
            { deliverAs: 'followUp', triggerTurn: true },
          );
        }
      } catch {
        return false;
      }
      ackEvents(home, stream.id, { offset: res.offset, ids, identity: res.identity });
      return res.hasMore;
    };

    const deliver = async () => {
      if (stopped) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          for (const stream of streams) {
            if (deliverStream(stream)) again = true;
          }
        } while (again && !stopped);
      } catch {
      } finally {
        busy = false;
      }
    };

    const schedule = () => {
      if (stopped || debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        deliver();
      }, 25);
      debounce.unref?.();
    };

    try {
      watcher = fs.watch(dir, (_evt, name) => {
        if (!name) return;
        if (basenames.has(String(name))) schedule();
      });
      watcher.on('error', () => {});
      watcher.unref?.();
    } catch {
      watcher = null;
    }

    const pollMs = Math.max(20, Number(process.env.YAM_WATCH_POLL_MS) || 2000);
    const timer = setInterval(() => deliver(), pollMs);
    timer.unref?.();

    const stop = () => {
      stopped = true;
      if (debounce) clearTimeout(debounce);
      if (kick) clearTimeout(kick);
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {}
    };
    cleanup = () => {
      stop();
      cleanup = null;
    };

    kick = setTimeout(() => deliver(), 0);
    kick.unref?.();
  });

  pi.on('session_shutdown', () => {
    if (cleanup) cleanup();
  });
}
