import { EventEmitter } from 'node:events';

export const taskEvents = new EventEmitter();
taskEvents.setMaxListeners(40);

const activeTasks = new Map();
const recentTasks = [];
const pendingConfirmations = new Map();

let globalStatus = 'Idle';
let globalAction = 'Standing by';

export function getMonitorSnapshot() {
  const active = [...activeTasks.values()];
  const pending = [...pendingConfirmations.values()].map((c) => ({
    id: c.id,
    taskId: c.taskId,
    kind: c.kind,
    prompt: c.prompt,
    createdAt: c.createdAt
  }));
  return {
    status: globalStatus,
    currentAction: globalAction,
    activeTasks: active,
    recentTasks: recentTasks.slice(0, 8),
    pendingConfirmations: pending
  };
}

export function setOverlayStatus(status, currentAction = '') {
  globalStatus = status || 'Idle';
  if (currentAction) globalAction = currentAction;
  taskEvents.emit('status', {
    status: globalStatus,
    currentAction: globalAction,
    activeCount: activeTasks.size,
    timestamp: Date.now()
  });
}

export function createTask(title, source = 'overlay') {
  const id = `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const task = {
    id,
    title: String(title || 'Sigma Task').slice(0, 120),
    source,
    status: 'Thinking',
    progress: 12,
    currentAction: 'Analyzing request...',
    verified: null,
    recoveryAttempted: false,
    error: '',
    reply: '',
    startedAt: new Date().toISOString(),
    finishedAt: null
  };
  activeTasks.set(id, task);
  setOverlayStatus('Thinking', task.currentAction);
  taskEvents.emit('task', { ...task });
  return task;
}

export function updateTask(id, patch = {}) {
  const task = activeTasks.get(id);
  if (!task) return null;
  Object.assign(task, patch);
  setOverlayStatus(task.status, task.currentAction);
  taskEvents.emit('task', { ...task });
  return task;
}

export function completeTask(id, { reply = '', verified = true, error = '', recoveryAttempted = false, currentAction = '' } = {}) {
  const task = activeTasks.get(id);
  if (!task) return null;
  activeTasks.delete(id);

  const isErr = Boolean(error) || verified === false;
  task.status = isErr ? 'Error' : 'Task Completed';
  task.progress = 100;
  task.verified = verified;
  task.recoveryAttempted = recoveryAttempted;
  task.error = error || '';
  task.reply = reply || '';
  task.currentAction = currentAction || (isErr ? error || 'Task verification failed' : 'Verified complete');
  task.finishedAt = new Date().toISOString();

  recentTasks.unshift({ ...task });
  if (recentTasks.length > 15) recentTasks.length = 15;

  const nextActive = [...activeTasks.values()][0];
  if (nextActive) {
    setOverlayStatus(nextActive.status, nextActive.currentAction);
  } else {
    setOverlayStatus(task.status, task.currentAction);
  }
  taskEvents.emit('task', { ...task });
  return task;
}

export function createConfirmation({ taskId = '', kind = 'action', prompt, execute, onDeny = null }) {
  const id = `cfm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const entry = {
    id,
    taskId,
    kind,
    prompt,
    execute,
    onDeny,
    createdAt: new Date().toISOString()
  };
  pendingConfirmations.set(id, entry);
  if (taskId) {
    updateTask(taskId, {
      status: 'Awaiting Permission',
      progress: 45,
      currentAction: prompt
    });
  } else {
    setOverlayStatus('Awaiting Permission', prompt);
  }
  taskEvents.emit('confirmation', {
    id: entry.id,
    taskId: entry.taskId,
    kind: entry.kind,
    prompt: entry.prompt,
    createdAt: entry.createdAt
  });
  return entry;
}

export function getLatestPendingConfirmation() {
  const list = [...pendingConfirmations.values()];
  return list.length ? list[list.length - 1] : null;
}

export function dismissConfirmation(id) {
  const entry = id ? pendingConfirmations.get(id) : getLatestPendingConfirmation();
  if (!entry) return false;
  pendingConfirmations.delete(entry.id);
  return true;
}

export async function resolveConfirmation(id, approved, extra = {}) {
  const entry = id ? pendingConfirmations.get(id) : getLatestPendingConfirmation();
  if (!entry) return { found: false, reply: 'No pending confirmation found.' };
  pendingConfirmations.delete(entry.id);

  if (!approved) {
    if (typeof entry.onDeny === 'function') {
      const denyRes = await entry.onDeny(extra);
      if (entry.taskId) {
        completeTask(entry.taskId, {
          reply: denyRes?.reply || 'Action cancelled by user.',
          verified: denyRes?.verified !== false,
          currentAction: 'Updated per user'
        });
      } else {
        setOverlayStatus('Idle', denyRes?.reply || 'Updated per user');
      }
      return { found: true, approved: false, ...(denyRes || {}) };
    }
    if (entry.taskId) {
      completeTask(entry.taskId, {
        reply: 'Action cancelled by user.',
        verified: false,
        error: 'Cancelled by user',
        currentAction: 'Cancelled'
      });
    } else {
      setOverlayStatus('Idle', 'Cancelled by user');
    }
    return { found: true, approved: false, reply: 'Action cancelled.' };
  }

  if (entry.taskId) {
    updateTask(entry.taskId, {
      status: 'Working',
      progress: 70,
      currentAction: 'Permission granted — executing...'
    });
  }
  const result = await entry.execute();
  if (entry.taskId) {
    completeTask(entry.taskId, {
      reply: result.reply,
      verified: result.verified !== false,
      error: result.verified === false ? result.reply : '',
      recoveryAttempted: Boolean(result.recoveryAttempted),
      currentAction: result.verified === false ? 'Verification failed' : 'Verified complete'
    });
  }
  return { found: true, approved: true, ...result };
}
