import fs from 'node:fs';
import path from 'node:path';
import { inboxFile, readUnread, ackEvents, formatEventsMessage, readDelivered, markDelivered } from '../inbox.mjs';
import { agentMailboxId, formatAgentMessages } from '../message.mjs';
import { homeFrom } from '../home.mjs';
import { workspaceMetaOf, taskOfAgentSession, tasksOfAgentSession, recordTaskSession, isValidTaskId } from '../tasks.mjs';
import { workspaceNameOfEnv } from '../agents.mjs';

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
    const streams = [];
    const basenames = new Set();
    const workspace = workspaceNameOfEnv(process.env);
    const agent = process.env.YAM_AGENT || null;
    const sessionFile = ctx?.sessionManager?.getSessionFile?.() || null;
    const meta = workspace && agent ? workspaceMetaOf(home, workspace) : null;
    const isDefaultAgent = Boolean(meta && agent === meta.defaultAgent);

    const addStream = (stream) => {
      if (streams.some((s) => s.id === stream.id)) return false;
      streams.push(stream);
      basenames.add(path.basename(inboxFile(home, stream.id)));
      return true;
    };

    addStream({ id: sessionId, mode: 'watch' });

    let envTask = process.env.YAM_TASK || null;
    if (!isValidTaskId(envTask)) envTask = null;
    let taskId = envTask;
    if (workspace && agent) {
      if (!taskId) taskId = taskOfAgentSession(home, workspace, agent, sessionId);
      if (!taskId) taskId = tasksOfAgentSession(home, workspace, agent, sessionId, sessionFile)[0] || null;
      if (taskId) {
        try {
          recordTaskSession(home, workspace, {
            taskId,
            agent,
            sessionId,
            sessionFile,
            mainAgent: meta?.defaultAgent,
          });
        } catch {}
      }
    }

    let boundTask = taskId;

    const addTaskStream = (tid) => {
      if (!workspace || !agent || !isValidTaskId(tid)) return false;
      return addStream({ id: agentMailboxId(workspace, agent, tid), mode: 'message', task: tid });
    };

    const bindTask = (tid) => {
      if (!workspace || !agent || !isValidTaskId(tid)) return false;
      if (boundTask && boundTask !== tid) return false;
      if (!boundTask) boundTask = tid;
      return addTaskStream(tid);
    };

    if (workspace && agent) {
      if (taskId) addTaskStream(taskId);
      addStream({
        id: agentMailboxId(workspace, agent),
        mode: 'message',
        task: null,
        general: true,
        cursorId: `${sessionId}:general:${workspace}:${agent}`,
      });
    }

    const syncTaskStreams = () => {
      if (!workspace || !agent) return false;
      const taskIds = tasksOfAgentSession(home, workspace, agent, sessionId, sessionFile);
      let added = false;
      if (!taskIds.length) {
        if (boundTask && addTaskStream(boundTask)) added = true;
        return added;
      }
      if (isDefaultAgent && !boundTask) {
        for (const tid of taskIds) if (addTaskStream(tid)) added = true;
        return added;
      }
      if (!boundTask) {
        if (bindTask(taskIds[0])) added = true;
        for (const tid of taskIds.slice(1)) if (addTaskStream(tid)) added = true;
        return added;
      }
      if (addTaskStream(boundTask)) added = true;
      return added;
    };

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
      const cursorOpts = stream.cursorId ? { cursorId: stream.cursorId } : {};
      const res = readUnread(home, stream.id, cursorOpts);
      if (!res.events.length) {
        if (res.offset !== res.prevOffset) ackEvents(home, stream.id, { offset: res.offset, ids: [], ...cursorOpts });
        return { more: false, sent: false, failed: false };
      }
      const scannedIds = res.events.map((e) => e.id);
      const delivered = stream.general ? readDelivered(home, stream.id) : null;
      const sourceEvents = delivered ? res.events.filter((e) => !delivered.has(e.id)) : res.events;
      let events = sourceEvents;

      try {
        if (stream.mode === 'message' && stream.general && workspace && agent) {
          if (boundTask) {
            events = sourceEvents.filter((e) => !e.task || e.task === boundTask);
          } else if (isDefaultAgent) {
            const ownTask = isValidTaskId(sessionId) ? sessionId : null;
            events = sourceEvents.filter((e) => !e.task || (ownTask && e.task === ownTask));
            if (events.length && ownTask) {
              recordTaskSession(home, workspace, {
                taskId: ownTask,
                agent,
                sessionId,
                sessionFile,
                mainAgent: meta?.defaultAgent,
              });
              if (addTaskStream(ownTask)) again = true;
            }
          } else {
            const firstTask =
              sourceEvents.find((e) => typeof e.task === 'string' && isValidTaskId(e.task))?.task || null;
            if (firstTask) {
              recordTaskSession(home, workspace, {
                taskId: firstTask,
                agent,
                sessionId,
                sessionFile,
                mainAgent: meta?.defaultAgent,
              });
              if (bindTask(firstTask)) again = true;
              events = sourceEvents.filter((e) => !e.task || e.task === firstTask);
            }
          }
        } else if (stream.mode === 'message' && stream.task) {
          events = sourceEvents.filter((e) => !e.task || e.task === stream.task);
        }

        if (!events.length) {
          ackEvents(home, stream.id, { offset: res.offset, ids: scannedIds, ...cursorOpts });
          return { more: res.hasMore, sent: false, failed: false };
        }

        if (stream.mode === 'watch') {
          const watchIds = [...new Set(events.map((e) => e.watchId))];
          pi.sendMessage(
            {
              customType: 'yam-watch',
              content: formatEventsMessage(events),
              display: true,
              details: { eventIds: events.map((e) => e.id), watchIds },
            },
            { deliverAs: 'followUp', triggerTurn: true },
          );
        } else {
          pi.sendMessage(
            {
              customType: 'yam-msg',
              content: formatAgentMessages(events),
              display: true,
              details: messageDetails(events),
            },
            { deliverAs: 'followUp', triggerTurn: true },
          );
        }
        if (stream.general) {
          markDelivered(
            home,
            stream.id,
            events.map((e) => e.id),
          );
        }
      } catch {
        return { more: false, sent: false, failed: true };
      }
      ackEvents(home, stream.id, { offset: res.offset, ids: scannedIds, ...cursorOpts });
      return { more: res.hasMore, sent: true, failed: false };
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
          syncTaskStreams();
          let failed = false;
          for (const stream of [...streams]) {
            const result = deliverStream(stream);
            if (result.more) again = true;
            if (result.failed) failed = true;
          }
          if (failed) break;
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
        const base = String(name);
        if (base.endsWith('.cursor.json')) return;
        if (basenames.has(base) || base.endsWith('.jsonl')) schedule();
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
