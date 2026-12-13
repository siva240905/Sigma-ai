const GIST_FILENAME = 'sigma-brain.json';

export function extractGistId(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  const match = clean.match(/([a-f0-9]{20,64})$/i);
  return match ? match[1] : clean.split('/').pop();
}

export function resolveBrainCreds(req, body = {}) {
  const token = String(
    req.headers['x-sigma-gist-token'] || body.gistToken || process.env.SIGMA_GIST_TOKEN || ''
  ).trim();
  const gistId = extractGistId(
    req.headers['x-sigma-gist-id'] || body.gistId || process.env.SIGMA_GIST_ID || ''
  );
  const geminiApiKey = String(
    req.headers['x-gemini-key'] || body.geminiApiKey || process.env.GEMINI_API_KEY || ''
  ).trim();
  const pin = String(
    req.headers['x-sigma-pin'] || req.query?.pin || body.pin || ''
  ).trim();

  return { token, gistId, geminiApiKey, pin };
}

export function isBrainAuthorized(creds, req = null) {
  const requiredPin = String(process.env.SIGMA_PIN || '').trim();
  if (!requiredPin) return true;
  if (creds.pin === requiredPin) return true;
  // Allow client-supplied GitHub credentials without requiring Vercel server PIN
  if (req?.headers?.['x-sigma-gist-token'] && req?.headers?.['x-sigma-gist-id']) return true;
  return false;
}

export function defaultBrainState() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    profile: {},
    contacts: [],
    notes: [],
    tasks: [],
    memory: [],
    pendingPcActions: [],
    pendingPhoneActions: [],
    pcStatus: null
  };
}

function normalizeBrainState(raw) {
  const base = defaultBrainState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    profile: raw.profile && typeof raw.profile === 'object' ? raw.profile : {},
    contacts: Array.isArray(raw.contacts) ? raw.contacts : [],
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    memory: Array.isArray(raw.memory) ? raw.memory.slice(-16) : [],
    pendingPcActions: Array.isArray(raw.pendingPcActions) ? raw.pendingPcActions : [],
    pendingPhoneActions: Array.isArray(raw.pendingPhoneActions) ? raw.pendingPhoneActions : []
  };
}

export async function createPrivateBrainGist(token, initialData = defaultBrainState()) {
  if (!token) throw new Error('GitHub token (with gist scope) is required.');
  const payload = normalizeBrainState(initialData);
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sigma-AI-Brain',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      description: 'Sigma AI Shared Brain (Private)',
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(payload, null, 2)
        }
      }
    })
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.message || `Failed to create Gist (${res.status})`);
  }
  return { gistId: data.id, htmlUrl: data.html_url };
}

export async function readBrainGist({ token, gistId }) {
  if (!token || !gistId) {
    throw new Error('GitHub Gist credentials (token and gistId) are not configured.');
  }
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sigma-AI-Brain'
    }
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.message || `Failed to read Gist (${res.status})`);
  }
  const file = data?.files?.[GIST_FILENAME] || Object.values(data?.files || {})[0];
  let content = file?.content || '';
  if (file?.truncated && file?.raw_url) {
    content = await fetch(file.raw_url, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Sigma-AI-Brain' }
    }).then((r) => r.text());
  }
  try {
    return normalizeBrainState(JSON.parse(content || '{}'));
  } catch {
    return defaultBrainState();
  }
}

export async function writeBrainGist({ token, gistId }, state) {
  if (!token || !gistId) {
    throw new Error('GitHub Gist credentials (token and gistId) are not configured.');
  }
  const next = normalizeBrainState({ ...state, updatedAt: new Date().toISOString() });
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sigma-AI-Brain',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(next, null, 2)
        }
      }
    })
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.message || `Failed to update Gist (${res.status})`);
  }
  return next;
}
