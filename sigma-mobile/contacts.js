const CONTACTS_KEY = 'sigma_mobile_contacts_v1';

export function getContacts() {
  try {
    const raw = localStorage.getItem(CONTACTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveContacts(list) {
  localStorage.setItem(CONTACTS_KEY, JSON.stringify(list));
}

export function clearContacts() {
  localStorage.removeItem(CONTACTS_KEY);
}

export function normalizeContactMatch(value) {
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
  const contacts = getContacts();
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

export function importContactsBulk(items = []) {
  const contacts = getContacts();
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
    const existing = contacts.find((c) => {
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
      contacts.push({
        id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone
      });
      added++;
    }
  }

  if (added > 0 || updated > 0) saveContacts(contacts);
  return { added, updated, total: added + updated, contactsCount: contacts.length };
}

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
  return String(val || '').split(':::').map((s) => s.trim()).find(Boolean) || '';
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
  const phoneIndices = headers.map((h, i) => (/^phone\b.*value$|^phone$|^mobile$/.test(h) ? i : -1)).filter((i) => i >= 0);
  const emailIndices = headers.map((h, i) => (/^e-?mail\b.*value$|^e-?mail$|^email$/.test(h) ? i : -1)).filter((i) => i >= 0);

  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const parts = [firstIdx, middleIdx, lastIdx].filter((i) => i >= 0).map((i) => (cols[i] || '').trim()).filter(Boolean);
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
    if (fullName && (phone || email)) out.push({ name: fullName, phone, email });
  }
  return out;
}

export function parseVcf(vcfText) {
  const unfolded = String(vcfText || '').replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
  const cards = unfolded.split(/END:VCARD/i);
  const out = [];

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

      if (key === 'FN' || key.startsWith('FN;')) fn = val;
      else if ((key === 'N' || key.startsWith('N;')) && !nFallback) {
        const parts = val.split(';').map((p) => p.trim()).filter(Boolean);
        nFallback = parts.length >= 2 ? `${parts[1]} ${parts[0]}`.trim() : parts[0] || '';
      } else if ((key === 'TEL' || key.startsWith('TEL;')) && !phone) phone = val;
      else if ((key === 'EMAIL' || key.startsWith('EMAIL;')) && !email) email = val;
    }

    const name = (fn || nFallback).trim();
    if (name && (phone || email)) out.push({ name, phone, email });
  }
  return out;
}

export function importContactsFromText(rawText, fileName = '') {
  const content = String(rawText || '');
  const isVcf = /\.vcf$/i.test(fileName) || /BEGIN:VCARD/i.test(content);
  const parsed = isVcf ? parseVcf(content) : parseGoogleCsv(content);
  return { format: isVcf ? 'vcf' : 'csv', parsedCount: parsed.length, ...importContactsBulk(parsed) };
}
