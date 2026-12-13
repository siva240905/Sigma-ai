import { getTelemetry } from '../lib/telemetry.js';
import { addBriefing, getState } from '../lib/storage.js';

const telemetry = await getTelemetry(true);
const state = getState();
const pendingTasks = state.tasks.filter((t) => !t.done);

const alerts = [];
if (telemetry.cpu.usagePercent >= 85) {
  alerts.push(`High CPU load (${telemetry.cpu.usagePercent}%)`);
}
if (telemetry.memory.usagePercent >= 85) {
  alerts.push(`High memory usage (${telemetry.memory.usagePercent}%)`);
}
for (const d of telemetry.disks || []) {
  if (d.TotalGB > 0 && d.FreeGB / d.TotalGB < 0.1) {
    alerts.push(`Low disk space on ${d.DeviceID} (${d.FreeGB}GB free)`);
  }
}

const diskSummary = (telemetry.disks || [])
  .map((d) => `${d.DeviceID} ${d.FreeGB}/${d.TotalGB}GB free`)
  .join(', ');

const summary = [
  `CPU ${telemetry.cpu.usagePercent}%`,
  `RAM ${telemetry.memory.usedGB}/${telemetry.memory.totalGB}GB (${telemetry.memory.usagePercent}%)`,
  diskSummary ? `Disks: ${diskSummary}` : null,
  `Pending tasks: ${pendingTasks.length}`,
  alerts.length ? `Alerts: ${alerts.join('; ')}` : 'All vitals nominal'
]
  .filter(Boolean)
  .join(' | ');

const briefing = addBriefing({
  title: alerts.length ? 'Sigma System Alert' : 'Sigma Periodic Check',
  summary,
  status: alerts.length ? 'warn' : 'ok',
  source: 'automation'
});

console.log(JSON.stringify({ ok: true, alerts, pendingTasks: pendingTasks.length, briefing }, null, 2));
