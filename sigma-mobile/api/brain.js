import {
  createPrivateBrainGist,
  isBrainAuthorized,
  readBrainGist,
  resolveBrainCreds,
  writeBrainGist
} from './_gist.js';
import { mergeContactsIntoState, processCommonBrain } from './_brain.js';

function sendCors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, x-sigma-pin, x-sigma-gist-token, x-sigma-gist-id, x-gemini-key'
  );
  res.setHeader('Cache-Control', 'no-store');
}

export default async function handler(req, res) {
  sendCors(req, res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const creds = resolveBrainCreds(req, body);

  if (!isBrainAuthorized(creds, req)) {
    res.status(401).json({ error: 'Invalid Sigma PIN' });
    return;
  }

  try {
    if (req.method === 'GET') {
      if (!creds.token || !creds.gistId) {
        res.status(200).json({
          ok: true,
          configured: false,
          hasServerEnv: Boolean(process.env.SIGMA_GIST_TOKEN && process.env.SIGMA_GIST_ID),
          requiresPin: Boolean(process.env.SIGMA_PIN)
        });
        return;
      }
      const state = await readBrainGist(creds);
      res.status(200).json({
        ok: true,
        configured: true,
        updatedAt: state.updatedAt,
        profile: state.profile,
        contactsCount: state.contacts.length,
        notesCount: state.notes.length,
        tasksCount: state.tasks.length,
        pcStatus: state.pcStatus,
        contacts: req.query?.full === '1' ? state.contacts : undefined,
        notes: req.query?.full === '1' ? state.notes : undefined,
        tasks: req.query?.full === '1' ? state.tasks : undefined
      });
      return;
    }

    if (req.method === 'POST') {
      const action = String(body.action || 'command');

      if (action === 'create_gist') {
        const created = await createPrivateBrainGist(creds.token, body.initialState || {});
        res.status(201).json({ ok: true, ...created });
        return;
      }

      if (action === 'transcribe') {
        const b64 = String(body.audioBase64 || '').trim();
        const mime = String(body.mimeType || 'audio/wav').trim();
        if (!b64 || !creds.geminiApiKey) {
          res.status(400).json({ error: 'Missing audio or Gemini API key' });
          return;
        }
        const gRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${encodeURIComponent(creds.geminiApiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: 'Transcribe the spoken user voice command accurately as plain text only. If silent or noise only, return empty string.' },
                    { inlineData: { mimeType: mime, data: b64 } }
                  ]
                }
              ]
            })
          }
        );
        const gJson = await gRes.json().catch(() => ({}));
        const transcript = String(gJson?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
        res.status(200).json({ ok: gRes.ok, transcript });
        return;
      }

      if (!creds.token || !creds.gistId) {
        res.status(400).json({ error: 'Missing GitHub Gist token or gistId' });
        return;
      }

      const state = await readBrainGist(creds);

      if (action === 'command') {
        const out = await processCommonBrain(body.input, state, {
          source: body.source || 'phone',
          mode: body.mode || 'phone',
          geminiApiKey: creds.geminiApiKey
        });
        if (out.stateDirty) {
          await writeBrainGist(creds, state);
        }
        res.status(200).json({
          ok: true,
          reply: out.reply,
          action: out.action || 'brain',
          phoneAction: out.phoneAction || null,
          timer: out.timer || null,
          pcQueued: Boolean(out.pcQueued),
          contactsCount: state.contacts.length
        });
        return;
      }

      if (action === 'import_contacts') {
        const summary = mergeContactsIntoState(state, Array.isArray(body.contacts) ? body.contacts : []);
        await writeBrainGist(creds, state);
        res.status(200).json({ ok: true, ...summary });
        return;
      }

      if (action === 'push_backup') {
        let changed = false;
        if (body.profile && typeof body.profile === 'object' && Object.keys(body.profile).length) {
          state.profile = { ...state.profile, ...body.profile };
          changed = true;
        }
        if (Array.isArray(body.contacts) && body.contacts.length) {
          mergeContactsIntoState(state, body.contacts);
          changed = true;
        }
        if (Array.isArray(body.notes) && !state.notes.length) {
          state.notes = body.notes.slice(0, 60);
          changed = true;
        }
        if (Array.isArray(body.tasks) && !state.tasks.length) {
          state.tasks = body.tasks.slice(0, 60);
          changed = true;
        }
        if (changed) await writeBrainGist(creds, state);
        res.status(200).json({
          ok: true,
          contactsCount: state.contacts.length,
          profileName: state.profile?.name || '',
          notes: state.notes,
          tasks: state.tasks,
          contacts: state.contacts
        });
        return;
      }

      if (action === 'poll_pc') {
        const queued = state.pendingPcActions.splice(0, state.pendingPcActions.length);
        if (body.pcStatus) {
          state.pcStatus = { ...body.pcStatus, updatedAt: new Date().toISOString() };
        }
        if (queued.length || body.pcStatus) {
          await writeBrainGist(creds, state);
        }
        res.status(200).json({
          ok: true,
          pendingPcActions: queued,
          contacts: state.contacts,
          notes: state.notes,
          tasks: state.tasks,
          profile: state.profile
        });
        return;
      }

      if (action === 'poll_phone') {
        const queued = state.pendingPhoneActions.splice(0, state.pendingPhoneActions.length);
        if (queued.length) {
          await writeBrainGist(creds, state);
        }
        res.status(200).json({ ok: true, pendingPhoneActions: queued, pcStatus: state.pcStatus });
        return;
      }

      res.status(400).json({ error: `Unknown brain action: ${action}` });
      return;
    }

    res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Brain error' });
  }
}
