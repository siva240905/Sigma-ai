import tls from 'node:tls';
import { getSettings, updateSettings } from './storage.js';
import { hasOtpContent, receiveNotification } from './notifications.js';

const GMAIL_IMAP_HOST = 'imap.gmail.com';
const GMAIL_IMAP_PORT = 993;
const CHECK_INTERVAL_MS = 2 * 60 * 1000;

let pollTimer = null;
let lastCheckAt = 0;
let lastCheckResult = { ok: false, status: 'Not checked yet', checkedAt: 0 };
const seenMessageKeys = new Set();

export function validateAppPassword(raw = '') {
  const compact = String(raw || '').replace(/\s+/g, '').trim();
  if (!compact) {
    return {
      valid: false,
      compact: '',
      error: 'Gmail App Password இல்ல. Google Account -> Security -> App passwords-ல 16-letter App Password உருவாக்கி போடுங்க.'
    };
  }
  if (!/^[a-zA-Z]{16}$/.test(compact)) {
    return {
      valid: false,
      compact: '',
      error: 'Normal password வேண்டாம் bro! Google-ல தர்ற 16-letter App Password மட்டும் போடுங்க (spaces இருந்தா பரவாயில்லை).'
    };
  }
  return { valid: true, compact };
}

export function decodeMimeWords(str = '') {
  return String(str || '')
    .replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, _charset, enc, payload) => {
      try {
        if (enc.toUpperCase() === 'B') {
          return Buffer.from(payload, 'base64').toString('utf8');
        }
        const qp = payload
          .replace(/_/g, ' ')
          .replace(/=([0-9A-Fa-f]{2})/g, (_h, hex) => String.fromCharCode(parseInt(hex, 16)));
        return Buffer.from(qp, 'latin1').toString('utf8');
      } catch {
        return payload;
      }
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyEmailImportance({ from = '', subject = '', headers = '', snippet = '' } = {}) {
  const fromStr = decodeMimeWords(from).trim();
  const subStr = decodeMimeWords(subject).trim();
  const hdrLow = String(headers || '').toLowerCase();
  const bodyStr = String(snippet || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const combined = `${fromStr} ${subStr} ${bodyStr}`;

  // Urgent / security / OTP / financial / travel always important even if noreply
  if (hasOtpContent(combined)) {
    return { category: 'important', reason: 'otp_or_security' };
  }
  if (
    /\b(?:security\s*alert|new\s*sign[- ]?in|password\s*(?:changed|reset)|payment\s*(?:failed|received|debited|credited)|invoice|receipt|flight|ticket|pnr|interview|offer\s*letter|urgent|action\s*required|account\s*suspended|bank\s*alert)\b/i.test(
      combined
    )
  ) {
    return { category: 'important', reason: 'critical_alert' };
  }

  // Promo / newsletter / automated bulk checks -> keep SILENT
  const hasBulkHeader =
    /^list-unsubscribe:/m.test(hdrLow) ||
    /^precedence:\s*(?:bulk|list|junk)/m.test(hdrLow) ||
    /^auto-submitted:\s*auto-/m.test(hdrLow);
  const looksPromoText =
    /\b(?:unsubscribe|sale|discount|% ?off|flat \d+%|coupon|promo|promotion|newsletter|digest|deals?|limited\s*time|shop\s*now|flash\s*sale|cashback|win\s+a|black\s*friday|mega\s*offer)\b/i.test(
      combined
    );
  const looksBulkSender =
    /\b(?:newsletter|marketing|promo|promotions|offers|deals|digest|notifications@|updates@)\b/i.test(
      fromStr
    );

  if (looksPromoText || (hasBulkHeader && looksBulkSender)) {
    return { category: 'promo', reason: looksPromoText ? 'promo_keywords' : 'bulk_headers' };
  }
  if (hasBulkHeader && /\b(?:noreply|no-reply|donotreply|mailer)\b/i.test(fromStr)) {
    return { category: 'promo', reason: 'automated_bulk' };
  }

  return { category: 'important', reason: 'direct_or_relevant' };
}

class SimpleImapClient {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = '';
    this.tagSeq = 0;
    this.pending = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = tls.connect({ host: this.host, port: this.port, servername: this.host });
      this.socket = sock;
      sock.setEncoding('utf8');
      sock.setTimeout(12000);

      let greeted = false;
      const cleanup = () => {
        sock.removeAllListeners('error');
        sock.removeAllListeners('timeout');
      };

      sock.on('timeout', () => {
        const err = new Error('Gmail IMAP timeout');
        if (this.pending) {
          this.pending.reject(err);
          this.pending = null;
        }
        if (!greeted) {
          greeted = true;
          cleanup();
          reject(err);
        }
        try { sock.destroy(); } catch {}
      });

      sock.on('error', (err) => {
        if (this.pending) {
          this.pending.reject(err);
          this.pending = null;
        }
        if (!greeted) {
          greeted = true;
          cleanup();
          reject(err);
        }
      });

      sock.on('data', (chunk) => {
        this.buffer += chunk;
        if (!greeted) {
          const idx = this.buffer.indexOf('\r\n');
          if (idx !== -1) {
            const line = this.buffer.slice(0, idx);
            this.buffer = this.buffer.slice(idx + 2);
            greeted = true;
            if (line.startsWith('* OK') || line.startsWith('* PREAUTH')) {
              resolve();
            } else {
              reject(new Error(`Unexpected IMAP greeting: ${line}`));
            }
          }
          return;
        }
        this.processPending();
      });
    });
  }

  processPending() {
    if (!this.pending) return;
    const { tag, resolve, reject } = this.pending;
    // Match completion line `<tag> OK|NO|BAD ...` at line start + CRLF
    const re = new RegExp(`(?:^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`);
    const match = re.exec(this.buffer);
    if (!match) return;
    const endIdx = match.index + match[0].length;
    const full = this.buffer.slice(0, endIdx);
    this.buffer = this.buffer.slice(endIdx);
    this.pending = null;
    const status = match[1];
    if (status === 'OK') {
      resolve(full);
    } else {
      reject(new Error(match[0].trim()));
    }
  }

  command(cmd) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error('IMAP socket closed'));
        return;
      }
      this.tagSeq += 1;
      const tag = `S${this.tagSeq}`;
      this.pending = { tag, resolve, reject };
      this.socket.write(`${tag} ${cmd}\r\n`);
      this.processPending();
    });
  }

  close() {
    try { this.socket?.end(); } catch {}
    try { this.socket?.destroy(); } catch {}
  }
}

function imapQuote(str) {
  return `"${String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function parseHeaderField(block, field) {
  const re = new RegExp(`^${field}:\\s*(.+?)(?=\\r\\n[^\\s]|\\r\\n\\r\\n|$)`, 'ims');
  const m = block.match(re);
  return m ? decodeMimeWords(m[1].replace(/\r\n[ \t]+/g, ' ')) : '';
}

function extractReadableSnippet(rawFetch) {
  const idx = rawFetch.indexOf('BODY[TEXT]');
  if (idx === -1) return '';
  let tail = rawFetch.slice(idx);
  const firstLine = tail.indexOf('\r\n');
  if (firstLine !== -1) tail = tail.slice(firstLine + 2);
  tail = tail
    .replace(/--[A-Za-z0-9_=-]{6,}.*$/gm, ' ')
    .replace(/Content-[A-Za-z-]+:[^\r\n]*/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return tail.slice(0, 180);
}

export async function checkGmailNow({ silent = false } = {}) {
  const settings = getSettings();
  const email = String(settings.gmailImapEmail || settings.smtpEmail || '').trim();
  const passRaw = String(settings.gmailImapAppPassword || settings.smtpPassword || '').trim();

  if (!email) {
    lastCheckResult = { ok: false, status: 'Gmail email configure ஆகல', checkedAt: Date.now() };
    return lastCheckResult;
  }
  const passCheck = validateAppPassword(passRaw);
  if (!passCheck.valid) {
    lastCheckResult = { ok: false, status: passCheck.error, checkedAt: Date.now() };
    return lastCheckResult;
  }

  const client = new SimpleImapClient(GMAIL_IMAP_HOST, GMAIL_IMAP_PORT);
  try {
    await client.connect();
    await client.command(`LOGIN ${imapQuote(email)} ${imapQuote(passCheck.compact)}`);
    await client.command('SELECT INBOX');

    const lastUid = Number(settings.gmailLastUid || 0);
    const searchRes = await client.command('UID SEARCH UNSEEN');
    const searchLine = searchRes
      .split(/\r?\n/)
      .find((l) => l.startsWith('* SEARCH')) || '';
    const uids = searchLine
      .replace('* SEARCH', '')
      .trim()
      .split(/\s+/)
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0);

    let maxUidSeen = lastUid;
    let processed = 0;
    let importantCount = 0;
    let promoCount = 0;

    // On very first run without stored UID, only inspect up to newest 3 unseen mails so inbox backlog doesn't spam TTS
    const targetUids = (lastUid > 0 ? uids.filter((u) => u > lastUid) : uids.slice(-3));

    for (const uid of targetUids) {
      if (uid > maxUidSeen) maxUidSeen = uid;
      const key = `${email}:${uid}`;
      if (seenMessageKeys.has(key)) continue;
      seenMessageKeys.add(key);
      if (seenMessageKeys.size > 300) {
        const first = seenMessageKeys.values().next().value;
        seenMessageKeys.delete(first);
      }

      const fetchRes = await client.command(
        `UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT LIST-UNSUBSCRIBE PRECEDENCE AUTO-SUBMITTED)] BODY.PEEK[TEXT]<0.900>)`
      );
      const from = parseHeaderField(fetchRes, 'From') || 'Gmail';
      const senderName = from.replace(/<[^>]+>/g, '').replace(/"/g, '').trim() || 'Gmail';
      const subject = parseHeaderField(fetchRes, 'Subject') || '(No Subject)';
      const snippet = extractReadableSnippet(fetchRes);

      const cls = classifyEmailImportance({
        from,
        subject,
        headers: fetchRes,
        snippet
      });
      processed += 1;

      if (cls.category === 'promo') {
        promoCount += 1;
        await receiveNotification({
          app: 'Gmail',
          title: senderName,
          text: `${subject} [promo]`,
          source: 'gmail',
          important: false,
          silent: true
        });
      } else {
        importantCount += 1;
        await receiveNotification({
          app: 'Gmail',
          title: senderName,
          text: subject,
          source: 'gmail',
          important: true,
          silent
        });
      }
    }

    if (maxUidSeen > lastUid) {
      updateSettings({ gmailLastUid: maxUidSeen });
    }
    try { await client.command('LOGOUT'); } catch {}

    lastCheckAt = Date.now();
    lastCheckResult = {
      ok: true,
      status: processed
        ? `${importantCount} முக்கியமான மெயில், ${promoCount} promo (silent)`
        : 'புது முக்கியமான மெயில் இல்ல',
      processed,
      importantCount,
      promoCount,
      checkedAt: lastCheckAt
    };
    return lastCheckResult;
  } catch (err) {
    lastCheckResult = {
      ok: false,
      status: `Gmail IMAP error: ${err.message || err}`,
      checkedAt: Date.now()
    };
    return lastCheckResult;
  } finally {
    client.close();
  }
}

export function getGmailMonitorStatus() {
  const s = getSettings();
  return {
    enabled: Boolean(s.gmailImapEnabled),
    email: String(s.gmailImapEmail || s.smtpEmail || '').trim(),
    hasAppPassword: validateAppPassword(s.gmailImapAppPassword || s.smtpPassword || '').valid,
    lastCheckAt,
    lastCheckResult
  };
}

export function startGmailMonitorLoop() {
  stopGmailMonitorLoop();
  const s = getSettings();
  if (!s.gmailImapEnabled) return;
  // Delay initial background check slightly so startup stays snappy
  setTimeout(() => {
    const cur = getSettings();
    if (cur.gmailImapEnabled) checkGmailNow().catch(() => {});
  }, 8000);
  pollTimer = setInterval(() => {
    const cur = getSettings();
    if (cur.gmailImapEnabled) {
      checkGmailNow().catch(() => {});
    }
  }, CHECK_INTERVAL_MS);
}

export function stopGmailMonitorLoop() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
