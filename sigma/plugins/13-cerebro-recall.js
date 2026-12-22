import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transcribeAudioWithGemini } from '../lib/actions.js';
import { DATA_DIR, ROOT_DIR } from '../lib/storage.js';
import {
  askPluginGemini,
  readDataJson,
  spawnPythonDaemon,
  userNameOf,
  writeDataJson
} from '../lib/ultron-utils.js';

const CEREBRO_DB = path.join(DATA_DIR, 'cerebro_graph.db');
const IDEAS_FILE = 'cerebro_ideas.json';
const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');
const AUDIO_SCRIPT = path.join(ROOT_DIR, 'scripts', 'ultron_audio.py');
const EMBED_DIM = 192;

let dbInstance = null;
let activeRecorder = null;

function getDb() {
  if (dbInstance) return dbInstance;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(CEREBRO_DB);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      kind TEXT DEFAULT 'entity',
      content TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_label ON nodes(label);
    CREATE TABLE IF NOT EXISTS edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      src_label TEXT NOT NULL,
      relation TEXT NOT NULL,
      dst_label TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS embeddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref_key TEXT UNIQUE NOT NULL,
      kind TEXT DEFAULT 'fact',
      text TEXT NOT NULL,
      vector TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  dbInstance = db;
  return db;
}

function hashToken(token, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function computeEmbedding(text) {
  const vec = new Array(EMBED_DIM).fill(0);
  const clean = String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
  const words = clean.split(/\s+/).filter(Boolean);
  for (const w of words) {
    vec[hashToken(w, 1) % EMBED_DIM] += 2.0;
    for (let i = 0; i <= w.length - 3; i++) {
      vec[hashToken(w.slice(i, i + 3), 7) % EMBED_DIM] += 0.6;
    }
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

function cosineSim(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length && i < b.length; i++) dot += a[i] * b[i];
  return dot;
}

function addCerebroFact(text, kind = 'fact') {
  const db = getDb();
  const refKey = `${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
  const vec = computeEmbedding(text);
  db.prepare('INSERT INTO embeddings (ref_key, kind, text, vector) VALUES (?, ?, ?, ?)').run(
    refKey,
    kind,
    text,
    JSON.stringify(vec)
  );
  return refKey;
}

function linkCerebroNodes(src, relation, dst) {
  const db = getDb();
  db.prepare('INSERT OR IGNORE INTO nodes (label, kind) VALUES (?, ?)').run(src.toLowerCase(), 'entity');
  db.prepare('INSERT OR IGNORE INTO nodes (label, kind) VALUES (?, ?)').run(dst.toLowerCase(), 'entity');
  db.prepare('INSERT INTO edges (src_label, relation, dst_label) VALUES (?, ?, ?)').run(
    src.toLowerCase(),
    relation.toLowerCase(),
    dst.toLowerCase()
  );
  addCerebroFact(`${src} ${relation} ${dst}`, 'relation');
}

function queryCerebro(queryText, limit = 5) {
  const db = getDb();
  const qVec = computeEmbedding(queryText);
  const rows = db.prepare('SELECT text, kind, vector FROM embeddings ORDER BY id DESC LIMIT 400').all();
  const scored = rows
    .map((r) => {
      try {
        return { text: r.text, kind: r.kind, score: cosineSim(qVec, JSON.parse(r.vector)) };
      } catch {
        return null;
      }
    })
    .filter((x) => x && x.score > 0.08)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  const tokens = String(queryText || '').toLowerCase().split(/\s+/).filter((t) => t.length > 2);
  const edges = db.prepare('SELECT src_label, relation, dst_label FROM edges ORDER BY id DESC LIMIT 120').all();
  const relHits = edges.filter((e) => tokens.some((t) => e.src_label.includes(t) || e.dst_label.includes(t))).slice(0, 5);
  return { scored, relHits };
}

/**
 * Ultron Project Cerebro Knowledge Graph + Vector RAG, Idea Incubator & Meeting Scribe.
 */
export default {
  name: 'cerebro-recall',
  version: '1.0.0',
  description: 'Ultron Project Cerebro SQLite knowledge graph & semantic recall, Idea Incubator, and live Meeting Scribe audio transcription.',
  commands: [
    'remember graph Varun works_with Sivakumar',
    'remember fact Next interview is at 10 AM Friday',
    'query cerebro Varun',
    'cerebro metrics',
    'save idea Build voice-controlled AI portfolio',
    'list ideas',
    'start meeting',
    'stop meeting'
  ],

  async match(input, context = {}) {
    const clean = String(input || '').trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Cerebro Metrics
    if (/^(?:cerebro\s+metrics|cerebro\s+status|knowledge\s+graph\s+stats)$/i.test(lower)) {
      const db = getDb();
      const nodes = db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
      const edges = db.prepare('SELECT COUNT(*) AS c FROM edges').get().c;
      const embeds = db.prepare('SELECT COUNT(*) AS c FROM embeddings').get().c;
      const ideas = readDataJson(IDEAS_FILE, []).length;
      return {
        reply: `Project Cerebro Metrics: ${nodes} entities, ${edges} relationships, ${embeds} vector memories, ${ideas} incubated ideas.`,
        action: 'cerebro_metrics',
        verified: true
      };
    }

    // 2. Link / Remember graph relation or fact
    const graphLinkMatch = clean.match(/^(?:remember\s+graph|link\s+knowledge|graph\s+link)\s+(\S+)\s+(\S+)\s+(.+)$/i);
    if (graphLinkMatch) {
      linkCerebroNodes(graphLinkMatch[1], graphLinkMatch[2], graphLinkMatch[3]);
      return {
        reply: `Linked in Cerebro graph: [${graphLinkMatch[1]}] -(${graphLinkMatch[2]})-> [${graphLinkMatch[3]}].`,
        action: 'cerebro_linked',
        verified: true
      };
    }

    const factMatch = clean.match(/^remember\s+fact[:\s]+(.+)$/i);
    if (factMatch) {
      addCerebroFact(factMatch[1].trim(), 'fact');
      return { reply: `Stored in Cerebro semantic memory, ${userName}.`, action: 'cerebro_fact_saved', verified: true };
    }

    // 3. Semantic + Graph Query
    const queryMatch = clean.match(/^(?:query\s+cerebro|recall\s+(?:knowledge|memory)|search\s+cerebro)\s+(.+)$/i);
    if (queryMatch) {
      const q = queryMatch[1].trim();
      const { scored, relHits } = queryCerebro(q);
      if (!scored.length && !relHits.length) {
        return { reply: `Cerebro has no matching memories for "${q}" yet, ${userName}.`, action: 'cerebro_empty', verified: true };
      }
      const parts = [];
      if (relHits.length) parts.push(`Graph: ${relHits.map((r) => `${r.src_label} ${r.relation} ${r.dst_label}`).join(' ; ')}`);
      if (scored.length) parts.push(`Matches: ${scored.map((s) => `${s.text} (${Math.round(s.score * 100)}%)`).join(' | ')}`);
      return { reply: parts.join(' || '), action: 'cerebro_queried', verified: true };
    }

    // 4. Idea Incubator
    const saveIdeaMatch = clean.match(/^(?:save|add|incubate)\s+idea[:\s]+(.+)$/i);
    if (saveIdeaMatch) {
      const text = saveIdeaMatch[1].trim();
      const ideas = readDataJson(IDEAS_FILE, []);
      ideas.unshift({ id: `idea-${Date.now()}`, text, createdAt: new Date().toISOString() });
      writeDataJson(IDEAS_FILE, ideas);
      addCerebroFact(`Idea: ${text}`, 'idea');
      return { reply: `Incubated idea #${ideas.length}: "${text}", ${userName}.`, action: 'idea_saved', verified: true };
    }

    if (/^(?:list|show)\s+ideas$/i.test(lower)) {
      const ideas = readDataJson(IDEAS_FILE, []);
      return {
        reply: ideas.length
          ? `Incubated ideas (${ideas.length}): ${ideas.slice(0, 8).map((i, idx) => `${idx + 1}. ${i.text}`).join(' | ')}`
          : `No ideas incubated yet, ${userName}.`,
        action: 'ideas_listed',
        verified: true
      };
    }

    // 5. Meeting Scribe (live microphone record + Gemini transcription)
    if (/^(?:start|begin)\s+(?:meeting(?:\s+scribe)?|audio\s+scribe|meeting\s+recording)$/i.test(lower)) {
      if (activeRecorder && activeRecorder.proc && activeRecorder.proc.exitCode === null) {
        return { reply: `Meeting Scribe is already recording to ${path.basename(activeRecorder.wavPath)}, ${userName}.`, action: 'meeting_already_active' };
      }
      if (!fs.existsSync(MEETINGS_DIR)) fs.mkdirSync(MEETINGS_DIR, { recursive: true });
      const wavPath = path.join(MEETINGS_DIR, `meeting_${Date.now()}.wav`);
      const proc = spawnPythonDaemon(AUDIO_SCRIPT, [wavPath]);
      let initErr = '';
      proc.stderr.on('data', (d) => { initErr += d.toString(); });
      activeRecorder = { proc, wavPath, startedAt: new Date().toISOString() };
      return {
        reply: `Meeting Scribe started recording microphone audio, ${userName}. Say "stop meeting" when done to transcribe and extract action items.${initErr ? ` (${initErr.trim()})` : ''}`,
        action: 'meeting_started',
        verified: true
      };
    }

    if (/^(?:stop|end|finish)\s+(?:meeting(?:\s+scribe)?|audio\s+scribe|meeting\s+recording)$/i.test(lower)) {
      if (!activeRecorder) {
        return { reply: `No active meeting recording right now, ${userName}.`, action: 'meeting_none' };
      }
      const { proc, wavPath } = activeRecorder;
      activeRecorder = null;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2500);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
        try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
      });
      if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 256) {
        return { reply: `Meeting Scribe stopped, but no audible WAV frames were captured.`, action: 'meeting_empty' };
      }
      const b64 = fs.readFileSync(wavPath).toString('base64');
      let transcript = '';
      try {
        transcript = await transcribeAudioWithGemini(b64, 'audio/wav');
      } catch (err) {
        return { reply: `Saved recording to ${path.basename(wavPath)}, but transcription failed: ${err.message}`, action: 'meeting_saved_no_transcript' };
      }
      const mdPath = wavPath.replace(/\.wav$/i, '.md');
      const notes = transcript
        ? await askPluginGemini(context, `Summarize this meeting transcript into concise key points and action items:\n\n${transcript}`)
        : '';
      fs.writeFileSync(mdPath, `# Meeting Transcript\n\n${transcript}\n\n## Summary\n\n${notes}\n`, 'utf8');
      if (transcript) addCerebroFact(`Meeting (${new Date().toLocaleDateString()}): ${notes || transcript.slice(0, 400)}`, 'meeting');
      return {
        reply: notes
          ? `Meeting transcribed & saved (${path.basename(mdPath)}):\n${notes}`
          : `Meeting transcribed (${path.basename(mdPath)}): ${transcript}`,
        action: 'meeting_transcribed',
        verified: true
      };
    }

    return null;
  }
};
