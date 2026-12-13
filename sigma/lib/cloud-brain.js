import {
  getProfile,
  getSettings,
  getState,
  importContactsBulk,
  updateProfile,
  updateSettings
} from './storage.js';
import { formatTelemetrySummary, getTelemetry } from './telemetry.js';

const GIST_FILENAME = 'sigma-brain.json';

let loopTimer = null;
let syncInFlight = false;

async function directGistRead(token, gistId) {
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sigma-PC-Client'
    }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || `GitHub Gist error (${res.status})`);
  const file = data?.files?.[GIST_FILENAME] || Object.values(data?.files || {})[0];
  let content = file?.content || '';
  if (file?.truncated && file?.raw_url) {
    content = await fetch(file.raw_url, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Sigma-PC-Client' }
    }).then((r) => r.text());
  }
  return JSON.parse(content || '{}');
}

async function directGistWrite(token, gistId, payload) {
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'PATCH',
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sigma-PC-Client',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2)
        }
      }
    })
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.message || `GitHub Gist write error (${res.status})`);
  }
}

export async function createPrivateBrainGist(token) {
  const state = getState();
  const profile = getProfile();
  const initialPayload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    profile,
    contacts: state.contacts || [],
    notes: state.notes || [],
    tasks: state.tasks || [],
    memory: [],
    pendingPcActions: [],
    pendingPhoneActions: [],
    pcStatus: null
  };
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sigma-PC-Client',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      description: 'Sigma AI Shared Brain (Private)',
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(initialPayload, null, 2)
        }
      }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || `Gist create failed (${res.status})`);
  return { gistId: data.id, htmlUrl: data.html_url };
}

export async function pushPcDataToCloudBrain() {
  const s = getSettings();
  const state = getState();
  const profile = getProfile();
  if (!s.gistToken || !s.gistId) {
    throw new Error('GitHub Gist Token and Gist ID are required. Run "brain setup" first.');
  }

  if (s.cloudBrainUrl) {
    const url = `${s.cloudBrainUrl.replace(/\/+$/, '')}/api/brain`;
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: {
        'Content-Type': 'application/json',
        'x-sigma-pin': s.phonePin || '',
        'x-sigma-gist-token': s.gistToken,
        'x-sigma-gist-id': s.gistId
      },
      body: JSON.stringify({
        action: 'push_backup',
        profile,
        contacts: state.contacts,
        notes: state.notes,
        tasks: state.tasks
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `Cloud Brain error (${res.status})`);
    return data;
  }

  const current = await directGistRead(s.gistToken, s.gistId);
  const next = {
    version: 1,
    ...current,
    profile: { ...(current.profile || {}), ...profile },
    contacts: state.contacts,
    notes: current.notes?.length ? current.notes : state.notes,
    tasks: current.tasks?.length ? current.tasks : state.tasks
  };
  await directGistWrite(s.gistToken, s.gistId, next);
  return { ok: true, contactsCount: next.contacts.length, profileName: next.profile?.name || '' };
}

export async function pushPhoneActionToCloud(payload) {
  const s = getSettings();
  if (!s.gistToken || !s.gistId) return false;
  try {
    const current = await directGistRead(s.gistToken, s.gistId);
    const list = Array.isArray(current.pendingPhoneActions) ? current.pendingPhoneActions : [];
    list.push({ id: `ph-${Date.now()}`, ...payload });
    current.pendingPhoneActions = list.slice(-20);
    await directGistWrite(s.gistToken, s.gistId, current);
    return true;
  } catch {
    return false;
  }
}

export async function syncCloudBrainOnce({ onCommand, onQueuedExecution } = {}) {
  if (syncInFlight) return { skipped: true };
  const s = getSettings();
  if (!s.gistId || (!s.gistToken && !s.cloudBrainUrl)) return { configured: false };

  syncInFlight = true;
  try {
    const telemetry = await getTelemetry().catch(() => null);
    const pcStatus = telemetry ? { summary: formatTelemetrySummary(telemetry) } : null;
    let brainData = null;

    if (s.cloudBrainUrl) {
      const url = `${s.cloudBrainUrl.replace(/\/+$/, '')}/api/brain`;
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': 'application/json',
          'x-sigma-pin': s.phonePin || '',
          'x-sigma-gist-token': s.gistToken || '',
          'x-sigma-gist-id': s.gistId || ''
        },
        body: JSON.stringify({ action: 'poll_pc', pcStatus })
      });
      if (res.ok) brainData = await res.json();
    } else if (s.gistToken) {
      const current = await directGistRead(s.gistToken, s.gistId);
      const pending = Array.isArray(current.pendingPcActions) ? current.pendingPcActions : [];
      if (pending.length || pcStatus) {
        current.pendingPcActions = [];
        if (pcStatus) current.pcStatus = { ...pcStatus, updatedAt: new Date().toISOString() };
        await directGistWrite(s.gistToken, s.gistId, current);
      }
      brainData = {
        pendingPcActions: pending,
        contacts: current.contacts,
        profile: current.profile
      };
    }

    if (brainData) {
      if (Array.isArray(brainData.contacts) && brainData.contacts.length) {
        importContactsBulk(brainData.contacts);
      }
      if (brainData.profile && Object.keys(brainData.profile).length && !getProfile()?.name) {
        updateProfile(brainData.profile);
      }
      for (const item of brainData.pendingPcActions || []) {
        if (item?.input && onCommand) {
          const result = await onCommand(item.input, { source: 'cloud' });
          if (onQueuedExecution) onQueuedExecution(item.input, result);
        }
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    syncInFlight = false;
  }
}

export function startCloudBrainLoop({ onCommand, onQueuedExecution } = {}) {
  stopCloudBrainLoop();
  const s = getSettings();
  if (!s.gistId && !s.cloudBrainUrl) return;
  syncCloudBrainOnce({ onCommand, onQueuedExecution }).catch(() => {});
  loopTimer = setInterval(() => {
    syncCloudBrainOnce({ onCommand, onQueuedExecution }).catch(() => {});
  }, 12000);
  loopTimer.unref?.();
}

export function stopCloudBrainLoop() {
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
}

export async function setupCloudBrain({ token, cloudBrainUrl = '', gistId = '' }) {
  const cleanToken = String(token || '').trim();
  const cleanUrl = String(cloudBrainUrl || '').trim().replace(/\/+$/, '');
  let finalGistId = String(gistId || '').trim();
  if (!finalGistId) {
    const created = await createPrivateBrainGist(cleanToken);
    finalGistId = created.gistId;
  }
  updateSettings({
    gistToken: cleanToken,
    gistId: finalGistId,
    cloudBrainUrl: cleanUrl
  });
  const backup = await pushPcDataToCloudBrain();
  return { gistId: finalGistId, cloudBrainUrl: cleanUrl, ...backup };
}
