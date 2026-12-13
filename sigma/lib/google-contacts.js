import fs from 'node:fs';
import { getSettings, importContactsBulk, updateSettings } from './storage.js';

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const clean = String(text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function firstMultiValue(val) {
  return String(val || '')
    .split(':::')
    .map((s) => s.trim())
    .find(Boolean) || '';
}

export function parseGoogleCsv(csvText) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (pred) => headers.findIndex(pred);

  const nameIdx = idx((h) => h === 'name');
  const firstIdx = idx((h) => h === 'first name' || h === 'given name');
  const middleIdx = idx((h) => h === 'middle name' || h === 'additional name');
  const lastIdx = idx((h) => h === 'last name' || h === 'family name');
  const nickIdx = idx((h) => h === 'nickname');
  const orgIdx = idx((h) => h === 'organization name' || h === 'organization 1 - name');
  const phoneIndices = headers
    .map((h, i) => (/^phone\b.*value$|^phone$|^mobile$/.test(h) ? i : -1))
    .filter((i) => i >= 0);
  const emailIndices = headers
    .map((h, i) => (/^e-?mail\b.*value$|^e-?mail$|^email$/.test(h) ? i : -1))
    .filter((i) => i >= 0);

  const contacts = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const parts = [firstIdx, middleIdx, lastIdx]
      .filter((i) => i >= 0)
      .map((i) => (cols[i] || '').trim())
      .filter(Boolean);
    const fullName =
      (nameIdx >= 0 ? (cols[nameIdx] || '').trim() : '') ||
      parts.join(' ') ||
      (nickIdx >= 0 ? (cols[nickIdx] || '').trim() : '') ||
      (orgIdx >= 0 ? (cols[orgIdx] || '').trim() : '');

    let phone = '';
    for (const pi of phoneIndices) {
      phone = firstMultiValue(cols[pi]);
      if (phone) break;
    }
    let email = '';
    for (const ei of emailIndices) {
      email = firstMultiValue(cols[ei]);
      if (email) break;
    }
    if (fullName && (phone || email)) {
      contacts.push({ name: fullName, phone, email });
    }
  }
  return contacts;
}

export function parseVcf(vcfText) {
  const unfolded = String(vcfText || '')
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '');
  const cards = unfolded.split(/END:VCARD/i);
  const contacts = [];

  for (const card of cards) {
    if (!/BEGIN:VCARD/i.test(card)) continue;
    const lines = card.split(/\r?\n/);
    let fn = '';
    let nFallback = '';
    let phone = '';
    let email = '';

    for (const rawLine of lines) {
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = rawLine.slice(0, colonIdx).toUpperCase().replace(/^ITEM\d+\./, '');
      const val = rawLine.slice(colonIdx + 1).trim();
      if (!val) continue;

      if (key === 'FN' || key.startsWith('FN;')) {
        fn = val;
      } else if ((key === 'N' || key.startsWith('N;')) && !nFallback) {
        const parts = val.split(';').map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 2) nFallback = `${parts[1]} ${parts[0]}`.trim();
        else if (parts[0]) nFallback = parts[0];
      } else if ((key === 'TEL' || key.startsWith('TEL;')) && !phone) {
        phone = val;
      } else if ((key === 'EMAIL' || key.startsWith('EMAIL;')) && !email) {
        email = val;
      }
    }

    const name = (fn || nFallback).trim();
    if (name && (phone || email)) {
      contacts.push({ name, phone, email });
    }
  }
  return contacts;
}

export function importContactsFromText(rawText, fileName = '') {
  const content = String(rawText || '');
  const isVcf = /\.vcf$/i.test(fileName) || /BEGIN:VCARD/i.test(content);
  const parsed = isVcf ? parseVcf(content) : parseGoogleCsv(content);
  return {
    format: isVcf ? 'vcf' : 'csv',
    parsedCount: parsed.length,
    ...importContactsBulk(parsed)
  };
}

export function importContactsFromFile(filePath) {
  const resolved = String(filePath || '').trim().replace(/^["']|["']$/g, '');
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  return importContactsFromText(raw, resolved);
}

export function getGoogleAuthUrl(redirectUri) {
  const s = getSettings();
  if (!s.googleClientId || !s.googleClientSecret) {
    throw new Error('Google OAuth Client ID and Secret are not configured yet.');
  }
  const params = new URLSearchParams({
    client_id: s.googleClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/contacts.readonly',
    access_type: 'offline',
    prompt: 'consent'
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGoogleAuthCode(code, redirectUri) {
  const s = getSettings();
  if (!s.googleClientId || !s.googleClientSecret) {
    throw new Error('Google OAuth Client ID and Secret are required.');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: s.googleClientId,
      client_secret: s.googleClientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    })
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error_description || data.error || `OAuth failed (${res.status})`);
  }
  if (data.refresh_token) {
    updateSettings({ googleRefreshToken: data.refresh_token });
  }
  return syncGoogleContacts(data.access_token);
}

async function fetchGoogleAccessToken() {
  const s = getSettings();
  if (!s.googleClientId || !s.googleClientSecret || !s.googleRefreshToken) {
    throw new Error('Google Contacts OAuth is not connected yet.');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: s.googleClientId,
      client_secret: s.googleClientSecret,
      refresh_token: s.googleRefreshToken,
      grant_type: 'refresh_token'
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Token refresh failed (${res.status})`);
  }
  return data.access_token;
}

export async function syncGoogleContacts(initialAccessToken = '') {
  const accessToken = initialAccessToken || (await fetchGoogleAccessToken());
  const collected = [];
  let nextPageToken = '';

  do {
    const qs = new URLSearchParams({
      personFields: 'names,phoneNumbers,emailAddresses',
      pageSize: '1000'
    });
    if (nextPageToken) qs.set('pageToken', nextPageToken);

    const res = await fetch(`https://people.googleapis.com/v1/people/me/connections?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data?.error?.message || `Google People API failed (${res.status})`);
    }
    for (const person of data.connections || []) {
      const name = person.names?.[0]?.displayName || '';
      const phone = person.phoneNumbers?.[0]?.value || '';
      const email = person.emailAddresses?.[0]?.value || '';
      if (name && (phone || email)) {
        collected.push({ name, phone, email });
      }
    }
    nextPageToken = data.nextPageToken || '';
  } while (nextPageToken);

  const summary = importContactsBulk(collected);
  updateSettings({ googleLastSyncAt: new Date().toISOString() });
  return {
    fetched: collected.length,
    ...summary
  };
}
