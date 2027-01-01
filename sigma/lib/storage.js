import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');

const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const BRIEFINGS_FILE = path.join(DATA_DIR, 'briefings.json');
const PROFILE_FILE = path.join(DATA_DIR, 'profile.json');

const DEFAULT_SETTINGS = {
  assistantName: 'Sigma',
  userName: 'Sir',
  geminiApiKey: '',
  geminiModel: 'gemini-3.1-flash-lite',
  usePipecatVoice: true,
  pipecatModel: 'models/gemini-live-1',
  pipecatVoice: 'Charon',
  ttsEnabled: true,
  speechLang: 'ta-IN',
  accentColor: '#22d3ee',
  voiceName: '',
  elevenLabsApiKey: '',
  elevenLabsVoiceId: '',
  elevenLabsModel: 'eleven_flash_v2_5',
  screenPermissionGranted: false,
  whatsappCallScreeningEnabled: false,
  sigmaAutoAttend: false,
  disabledPlugins: [],
  wakeWordEnabled: false,
  localWakeEnabled: false,
  clapWakeEnabled: false,
  clapCount: 1,
  clapSensitivity: 'medium',
  inactivityTimeoutSec: 60,
  city: '',
  githubUrl: '',
  emailMode: 'gmail',
  smtpEmail: '',
  smtpPassword: '',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 587,
  bindHost: '0.0.0.0',
  phonePin: '',
  cloudBrainUrl: '',
  gistToken: '',
  gistId: '',
  googleClientId: '',
  googleClientSecret: '',
  googleRefreshToken: '',
  googleLastSyncAt: '',
  notifySecret: '',
  gmailImapEnabled: false,
  gmailImapEmail: '',
  gmailImapAppPassword: '',
  gmailLastUid: 0,
  telegramBotEnabled: false,
  telegramBotToken: '',
  telegramUserId: '',
  port: 4242,
  httpsPort: 4443
};

const DEFAULT_STATE = {
  notes: [],
  tasks: [],
  contacts: [],
  history: []
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

const jsonCache = new Map();

function readJson(filePath, fallback) {
  ensureDataDir();
  try {
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify(fallback, null, 2), 'utf8');
      const copy = structuredClone(fallback);
      jsonCache.set(filePath, { mtimeMs: fs.statSync(filePath).mtimeMs, data: copy });
      return copy;
    }
    const mtimeMs = fs.statSync(filePath).mtimeMs;
    const cached = jsonCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.data;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    jsonCache.set(filePath, { mtimeMs, data: parsed });
    return parsed;
  } catch {
    return structuredClone(fallback);
  }
}

function writeJson(filePath, data) {
  ensureDataDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  try {
    jsonCache.set(filePath, { mtimeMs: fs.statSync(filePath).mtimeMs, data });
  } catch {
    jsonCache.delete(filePath);
  }
}

export function getSettings() {
  const saved = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
  let dirty = false;
  if (!saved.phonePin) {
    saved.phonePin = String(Math.floor(1000 + Math.random() * 9000));
    dirty = true;
  }
  if (!saved.notifySecret) {
    saved.notifySecret = crypto.randomBytes(6).toString('hex');
    dirty = true;
  }
  if (dirty) {
    writeJson(SETTINGS_FILE, { ...DEFAULT_SETTINGS, ...saved });
  }
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    geminiApiKey: saved.geminiApiKey || process.env.GEMINI_API_KEY || ''
  };
}

export function updateSettings(patch) {
  const current = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
  const next = { ...DEFAULT_SETTINGS, ...current, ...patch };
  writeJson(SETTINGS_FILE, next);
  return next;
}

export function getState() {
  const state = readJson(STATE_FILE, DEFAULT_STATE);
  return {
    notes: Array.isArray(state.notes) ? state.notes : [],
    tasks: Array.isArray(state.tasks) ? state.tasks : [],
    contacts: Array.isArray(state.contacts) ? state.contacts : [],
    history: Array.isArray(state.history) ? state.history : []
  };
}

export function saveState(next) {
  writeJson(STATE_FILE, next);
  return next;
}

export function addNote(text) {
  const state = getState();
  const note = {
    id: `note-${Date.now()}`,
    text: text.trim(),
    createdAt: new Date().toISOString()
  };
  state.notes.unshift(note);
  saveState(state);
  return note;
}

export function deleteNote(id) {
  const state = getState();
  const before = state.notes.length;
  state.notes = state.notes.filter((n) => n.id !== id);
  saveState(state);
  return state.notes.length < before;
}

export function addTask(title) {
  const state = getState();
  const task = {
    id: `task-${Date.now()}`,
    title: title.trim(),
    done: false,
    createdAt: new Date().toISOString()
  };
  state.tasks.unshift(task);
  saveState(state);
  return task;
}

export function toggleTask(id, done) {
  const state = getState();
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return null;
  task.done = typeof done === 'boolean' ? done : !task.done;
  saveState(state);
  return task;
}

export function deleteTask(id) {
  const state = getState();
  const before = state.tasks.length;
  state.tasks = state.tasks.filter((t) => t.id !== id);
  saveState(state);
  return state.tasks.length < before;
}

export function addContact({ name, email = '', phone = '' }) {
  const state = getState();
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim();
  const rawPhone = String(phone || '').trim();
  const validPhone = rawPhone.replace(/[^\d]/g, '').length >= 7 ? rawPhone : '';
  const existing = state.contacts.find((c) => c.name.toLowerCase() === cleanName.toLowerCase());
  if (existing) {
    if (cleanEmail) existing.email = cleanEmail;
    if (validPhone) existing.phone = validPhone;
    saveState(state);
    return existing;
  }
  const contact = {
    id: `contact-${Date.now()}`,
    name: cleanName,
    email: cleanEmail,
    phone: validPhone,
    createdAt: new Date().toISOString()
  };
  state.contacts.unshift(contact);
  saveState(state);
  return contact;
}

export function importContactsBulk(items = []) {
  const state = getState();
  let added = 0;
  let updated = 0;
  const digitsOnly = (v) => String(v || '').replace(/[^\d]/g, '');

  for (const raw of items) {
    const cleanName = String(raw?.name || '').trim();
    const cleanEmail = String(raw?.email || '').trim();
    const rawPhone = String(raw?.phone || '').trim();
    const cleanPhone = digitsOnly(rawPhone).length >= 7 ? rawPhone : '';
    if (!cleanName || (!cleanEmail && !cleanPhone)) continue;

    const targetDigits = digitsOnly(cleanPhone).slice(-10);
    const existing = state.contacts.find((c) => {
      if (c.name.toLowerCase() === cleanName.toLowerCase()) return true;
      if (cleanEmail && c.email && c.email.toLowerCase() === cleanEmail.toLowerCase()) return true;
      if (targetDigits && c.phone && digitsOnly(c.phone).slice(-10) === targetDigits) return true;
      return false;
    });

    if (existing) {
      let changed = false;
      if (cleanEmail && existing.email !== cleanEmail) {
        existing.email = cleanEmail;
        changed = true;
      }
      if (cleanPhone && existing.phone !== cleanPhone) {
        existing.phone = cleanPhone;
        changed = true;
      }
      if (changed) updated++;
    } else {
      state.contacts.push({
        id: `contact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone,
        createdAt: new Date().toISOString()
      });
      added++;
    }
  }

  if (added > 0 || updated > 0) {
    saveState(state);
  }
  return { added, updated, total: added + updated, contactsCount: state.contacts.length };
}

export function deleteContact(id) {
  const state = getState();
  const before = state.contacts.length;
  state.contacts = state.contacts.filter((c) => c.id !== id);
  saveState(state);
  return state.contacts.length < before;
}

function normalizeContactMatch(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function findContact(query) {
  const q = normalizeContactMatch(query);
  if (!q) return null;
  const contacts = getState().contacts;
  const qFirst = q.split(/\s+/)[0];
  return (
    contacts.find((c) => normalizeContactMatch(c.name) === q) ||
    contacts.find((c) => {
      const cn = normalizeContactMatch(c.name);
      return cn && (cn.startsWith(q) || q.startsWith(cn));
    }) ||
    contacts.find((c) => {
      const cn = normalizeContactMatch(c.name);
      return cn && (cn.includes(q) || q.includes(cn));
    }) ||
    contacts.find((c) => normalizeContactMatch(c.name).split(/\s+/)[0] === qFirst) ||
    null
  );
}

export function appendHistory(entry) {
  const state = getState();
  state.history.unshift({
    id: `hist-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ...entry
  });
  state.history = state.history.slice(0, 20);
  saveState(state);
}

export function getBriefings() {
  const data = readJson(BRIEFINGS_FILE, []);
  return Array.isArray(data) ? data : [];
}

export function addBriefing({ title, summary, status = 'ok', source = 'manual' }) {
  const briefings = getBriefings();
  const item = {
    id: `brief-${Date.now()}`,
    title: title || 'Sigma Briefing',
    summary: summary || '',
    status,
    source,
    createdAt: new Date().toISOString()
  };
  briefings.unshift(item);
  writeJson(BRIEFINGS_FILE, briefings.slice(0, 15));
  return item;
}

export function getProfile() {
  const data = readJson(PROFILE_FILE, {});
  return data && typeof data === 'object' ? data : {};
}

export function updateProfile(patch = {}) {
  const next = { ...getProfile(), ...patch, updatedAt: new Date().toISOString() };
  writeJson(PROFILE_FILE, next);
  return next;
}
