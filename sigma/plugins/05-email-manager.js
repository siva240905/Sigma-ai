import tls from 'node:tls';
import { openSafeUrl } from '../lib/actions.js';

function quoteImap(str) {
  return `"${String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function createImapClient({ host, port = 993, user, pass }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host }, () => {
      let buffer = '';
      let tagNum = 0;
      let current = null;

      const sendCmd = (cmd) =>
        new Promise((resCmd, rejCmd) => {
          const tag = `a${++tagNum}`;
          current = { tag, chunks: [], resCmd, rejCmd };
          socket.write(`${tag} ${cmd}\r\n`);
        });

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\r\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!current) continue;
          current.chunks.push(line);
          if (line.startsWith(`${current.tag} `)) {
            const done = current;
            current = null;
            if (line.includes(`${done.tag} OK`)) done.resCmd(done.chunks.join('\n'));
            else done.rejCmd(new Error(line));
          }
        }
      });

      socket.on('error', (err) => {
        if (current) current.rejCmd(err);
        reject(err);
      });

      (async () => {
        await sendCmd(`LOGIN ${quoteImap(user)} ${quoteImap(pass)}`);
        await sendCmd('SELECT INBOX');
        resolve({
          sendCmd,
          close: () => {
            try { socket.write('a999 LOGOUT\r\n'); } catch {}
            socket.end();
          }
        });
      })().catch((err) => {
        socket.destroy();
        reject(err);
      });
    });
    socket.setTimeout(10000, () => {
      socket.destroy();
      reject(new Error('IMAP connection timed out'));
    });
  });
}

function parseHeaders(rawBlock) {
  const from = (rawBlock.match(/^From:\s*(.+)$/im)?.[1] || 'Unknown').trim();
  const subject = (rawBlock.match(/^Subject:\s*(.+)$/im)?.[1] || '(No Subject)').trim();
  const date = (rawBlock.match(/^Date:\s*(.+)$/im)?.[1] || '').trim();
  return { from, subject, date };
}

async function fetchImapEmails({ settings, unreadOnly = false, limit = 5 }) {
  const host = settings.imapHost || (settings.smtpHost?.includes('gmail') ? 'imap.gmail.com' : 'imap.gmail.com');
  const user = settings.smtpEmail;
  const pass = settings.imapPassword || settings.smtpPassword;
  const client = await createImapClient({ host, port: 993, user, pass });
  try {
    const searchRaw = await client.sendCmd(unreadOnly ? 'SEARCH UNSEEN' : 'SEARCH ALL');
    const searchLine = searchRaw.split('\n').find((l) => l.startsWith('* SEARCH')) || '';
    const ids = searchLine.replace('* SEARCH', '').trim().split(/\s+/).filter(Boolean);
    const totalMatches = ids.length;
    if (!ids.length) return { totalMatches: 0, messages: [] };

    const latestIds = ids.slice(-limit).reverse();
    const fetchRaw = await client.sendCmd(
      `FETCH ${latestIds.join(',')} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`
    );
    const parts = fetchRaw.split(/\*\s+\d+\s+FETCH/i).slice(1);
    const messages = parts.map((p) => parseHeaders(p)).filter((m) => m.subject || m.from);
    return { totalMatches, messages };
  } finally {
    client.close();
  }
}

function rankImportantEmails(messages) {
  const priorityRx = /\b(interview|placement|infosys|prodesk|offer|shortlist|urgent|college|exam|otp|payment|deadline)\b/i;
  return [...messages].sort((a, b) => Number(priorityRx.test(b.subject)) - Number(priorityRx.test(a.subject)));
}

export default {
  name: 'email-manager',
  version: '1.0.0',
  description: 'Read inbox, find unread messages, summarize important emails, and voice email dispatch',
  commands: ['read emails', 'find unread messages', 'summarize important emails', 'send email to <name>'],

  async match(input, { settings, isMobile, askGemini } = {}) {
    const clean = input.trim();
    const lower = clean.toLowerCase().replace(/[.!?]+$/, '');

    const isUnread = /\b(unread|unseen)\s+(e-?mails?|messages?|mails?)|find\s+unread\b/.test(lower);
    const isSummarize = /\b(summarize|summary|important)\b.*\b(e-?mails?|inbox|messages?)\b|\bsummarize\s+important\b/.test(lower);
    const isRead = /\b(read|check|show|list|get)\s+(?:my\s+|latest\s+|recent\s+)?(?:e-?mails?|inbox|mails?)\b/.test(lower);

    if (!isUnread && !isSummarize && !isRead) return null;

    const hasImap = Boolean(settings?.smtpEmail && (settings?.imapPassword || settings?.smtpPassword));
    if (!hasImap) {
      const targetUrl = isUnread
        ? 'https://mail.google.com/mail/u/0/#search/is%3Aunread'
        : isSummarize
          ? 'https://mail.google.com/mail/u/0/#search/is%3Aimportant+OR+is%3Aunread'
          : 'https://mail.google.com/mail/u/0/#inbox';
      if (isMobile) {
        return {
          reply: `Opening ${isUnread ? 'unread Gmail messages' : 'Gmail inbox'} on your phone. (Add an App Password in Settings for voice inbox summaries.)`,
          action: 'plugin_email_mobile',
          phoneAction: { type: 'open_url', label: 'Gmail Inbox', url: targetUrl, androidPackage: 'com.google.android.gm' }
        };
      }
      await openSafeUrl(targetUrl);
      return {
        reply: `Opened ${isUnread ? 'unread Gmail search' : 'Gmail inbox'} in your browser, ${settings?.userName || 'Sivakumar'}. Save an App Password in Settings if you want Sigma to read and summarize emails directly here.`,
        action: 'plugin_email_web'
      };
    }

    try {
      const { totalMatches, messages } = await fetchImapEmails({
        settings,
        unreadOnly: isUnread || isSummarize,
        limit: isSummarize ? 8 : 5
      });

      if (!messages.length) {
        return {
          reply: isUnread || isSummarize ? 'Zero unread emails in your inbox right now!' : 'Your inbox appears empty.',
          action: 'plugin_email_empty'
        };
      }

      if (isSummarize) {
        const ranked = rankImportantEmails(messages);
        if (askGemini && settings?.geminiApiKey) {
          const listText = ranked.map((m, i) => `${i + 1}. From: ${m.from} | Subject: ${m.subject}`).join('\n');
          const summary = await askGemini(
            `Summarize the most important emails below for Sivakumar in 2-4 crisp bullet points:\n${listText}`
          ).catch(() => '');
          if (summary) {
            return { reply: `Important Emails (${totalMatches} unread):\n${summary}`, action: 'plugin_email_summary' };
          }
        }
        return {
          reply: `Top priority unread emails (${totalMatches} unread): ${ranked.slice(0, 4).map((m) => `"${m.subject}" from ${m.from}`).join(' | ')}`,
          action: 'plugin_email_summary'
        };
      }

      const label = isUnread ? `Unread emails (${totalMatches})` : 'Latest inbox emails';
      return {
        reply: `${label}: ${messages.map((m, i) => `${i + 1}. ${m.subject} (${m.from})`).join(' | ')}`,
        action: isUnread ? 'plugin_email_unread' : 'plugin_email_read'
      };
    } catch (err) {
      return {
        reply: `Could not read inbox via IMAP (${err.message}). Opening Gmail web inbox is available when App Password isn't set.`,
        action: 'plugin_email_error'
      };
    }
  }
};
