import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './storage.js';

const DB_PATH = path.join(DATA_DIR, 'sigma-memory.db');

let dbInstance = null;

function ensureDbDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function getMemoryDb() {
  if (dbInstance) return dbInstance;
  ensureDbDir();
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS kv_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Conversation',
      summary TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      project_tech TEXT NOT NULL DEFAULT '',
      project_files_json TEXT NOT NULL DEFAULT '[]',
      active_task TEXT NOT NULL DEFAULT '',
      decisions_json TEXT NOT NULL DEFAULT '[]',
      pending_questions_json TEXT NOT NULL DEFAULT '[]',
      suggestions_json TEXT NOT NULL DEFAULT '[]',
      errors_json TEXT NOT NULL DEFAULT '[]',
      last_action_json TEXT NOT NULL DEFAULT 'null',
      last_code_json TEXT NOT NULL DEFAULT 'null',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT '',
      code_blocks_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      is_follow_up INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conv_id ON messages(conversation_id, id);

    CREATE TABLE IF NOT EXISTS long_term_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      key_topic TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      conversation_id TEXT NOT NULL DEFAULT '',
      hit_count INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ltm_category ON long_term_memories(category);

    CREATE TABLE IF NOT EXISTS corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_phrase TEXT NOT NULL,
      normalized_trigger TEXT NOT NULL,
      wrong_interpretation TEXT NOT NULL DEFAULT '',
      correct_meaning TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT 'general',
      target_value TEXT NOT NULL DEFAULT '',
      applies_to_action TEXT NOT NULL DEFAULT 'any',
      strength INTEGER NOT NULL DEFAULT 1,
      use_count INTEGER NOT NULL DEFAULT 0,
      is_negative_rule INTEGER NOT NULL DEFAULT 0,
      confirmed INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_corrections_norm ON corrections(normalized_trigger);

    CREATE TABLE IF NOT EXISTS multi_step_tasks (
      id TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      task_type TEXT NOT NULL DEFAULT 'universal',
      source TEXT NOT NULL DEFAULT 'orb',
      chat_id TEXT NOT NULL DEFAULT '',
      reply_to_msg_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      plan_json TEXT NOT NULL DEFAULT '[]',
      current_step_index INTEGER NOT NULL DEFAULT 0,
      result_summary TEXT NOT NULL DEFAULT '',
      error_reason TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_mst_status ON multi_step_tasks(status, created_at);
  `);
  dbInstance = db;
  return db;
}

function safeJsonParse(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function hydrateConversation(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    summary: row.summary || '',
    projectName: row.project_name || '',
    projectTech: row.project_tech || '',
    projectFiles: safeJsonParse(row.project_files_json, []),
    activeTask: row.active_task || '',
    decisions: safeJsonParse(row.decisions_json, []),
    pendingQuestions: safeJsonParse(row.pending_questions_json, []),
    suggestions: safeJsonParse(row.suggestions_json, []),
    errors: safeJsonParse(row.errors_json, []),
    lastAction: safeJsonParse(row.last_action_json, null),
    lastCode: safeJsonParse(row.last_code_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function getMeta(key, fallback = '') {
  const db = getMemoryDb();
  const row = db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(key, value) {
  const db = getMemoryDb();
  db.prepare(
    'INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

export function createConversationRecord(title = 'New Conversation') {
  const db = getMemoryDb();
  const id = `conv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  const cleanTitle = String(title || 'New Conversation').trim().slice(0, 80) || 'New Conversation';
  db.prepare(
    'INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)'
  ).run(id, cleanTitle, now, now);
  setMeta('active_conversation_id', id);
  return getConversationById(id);
}

export function getConversationById(id) {
  if (!id) return null;
  const db = getMemoryDb();
  const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  return hydrateConversation(row);
}

export function getOrCreateActiveConversation() {
  const activeId = getMeta('active_conversation_id', '');
  const existing = getConversationById(activeId);
  if (existing) return existing;

  const db = getMemoryDb();
  const latest = db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC LIMIT 1').get();
  if (latest) {
    setMeta('active_conversation_id', latest.id);
    return hydrateConversation(latest);
  }
  return createConversationRecord('Sigma Session');
}

export function setActiveConversationId(id) {
  const conv = getConversationById(id);
  if (!conv) return null;
  setMeta('active_conversation_id', conv.id);
  return conv;
}

export function updateConversationRecord(id, patch = {}) {
  const current = getConversationById(id);
  if (!current) return null;
  const db = getMemoryDb();
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE conversations SET
      title = ?,
      summary = ?,
      project_name = ?,
      project_tech = ?,
      project_files_json = ?,
      active_task = ?,
      decisions_json = ?,
      pending_questions_json = ?,
      suggestions_json = ?,
      errors_json = ?,
      last_action_json = ?,
      last_code_json = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    patch.title ?? current.title,
    patch.summary ?? current.summary,
    patch.projectName ?? current.projectName,
    patch.projectTech ?? current.projectTech,
    JSON.stringify(patch.projectFiles ?? current.projectFiles),
    patch.activeTask ?? current.activeTask,
    JSON.stringify(patch.decisions ?? current.decisions),
    JSON.stringify(patch.pendingQuestions ?? current.pendingQuestions),
    JSON.stringify(patch.suggestions ?? current.suggestions),
    JSON.stringify(patch.errors ?? current.errors),
    JSON.stringify(patch.lastAction !== undefined ? patch.lastAction : current.lastAction),
    JSON.stringify(patch.lastCode !== undefined ? patch.lastCode : current.lastCode),
    now,
    id
  );
  return getConversationById(id);
}

export function listConversationRecords(limit = 25) {
  const db = getMemoryDb();
  const activeId = getMeta('active_conversation_id', '');
  const rows = db.prepare(`
    SELECT c.*,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
    FROM conversations c
    ORDER BY c.updated_at DESC
    LIMIT ?
  `).all(limit);

  return rows.map((r) => ({
    ...hydrateConversation(r),
    messageCount: Number(r.message_count || 0),
    isActive: r.id === activeId
  }));
}

export function deleteConversationRecord(id) {
  const db = getMemoryDb();
  const info = db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  if (getMeta('active_conversation_id', '') === id) {
    const next = db.prepare('SELECT id FROM conversations ORDER BY updated_at DESC LIMIT 1').get();
    if (next?.id) {
      setMeta('active_conversation_id', next.id);
    } else {
      createConversationRecord('Sigma Session');
    }
  }
  return info.changes > 0;
}

export function appendConversationMessage({
  conversationId,
  role,
  content,
  action = '',
  codeBlocks = [],
  metadata = {},
  isFollowUp = false
}) {
  const db = getMemoryDb();
  const cleanContent = String(content || '').trim();
  if (!cleanContent || !conversationId) return null;

  // Rule 8: Avoid storing duplicate consecutive messages
  const last = db
    .prepare('SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1')
    .get(conversationId);
  if (last && last.role === role && last.content === cleanContent) {
    return { duplicate: true, id: last.id };
  }

  const now = new Date().toISOString();
  const res = db.prepare(`
    INSERT INTO messages (conversation_id, role, content, action, code_blocks_json, metadata_json, is_follow_up, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    conversationId,
    role,
    cleanContent,
    String(action || ''),
    JSON.stringify(codeBlocks || []),
    JSON.stringify(metadata || {}),
    isFollowUp ? 1 : 0,
    now
  );
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
  return { id: Number(res.lastInsertRowid), duplicate: false };
}

export function getConversationMessages(conversationId, limit = 30) {
  const db = getMemoryDb();
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC
  `).all(conversationId, limit);

  return rows.map((r) => ({
    id: r.id,
    conversationId: r.conversation_id,
    role: r.role,
    content: r.content,
    action: r.action,
    codeBlocks: safeJsonParse(r.code_blocks_json, []),
    metadata: safeJsonParse(r.metadata_json, {}),
    isFollowUp: Boolean(r.is_follow_up),
    createdAt: r.created_at
  }));
}

export function upsertLongTermMemory({ category, keyTopic, content, tags = '', conversationId = '', incrementHit = true }) {
  const db = getMemoryDb();
  const cleanTopic = String(keyTopic || '').trim().slice(0, 140);
  const cleanContent = String(content || '').trim().slice(0, 1500);
  if (!cleanTopic || !cleanContent) return null;

  const now = new Date().toISOString();
  const existing = db
    .prepare('SELECT id, hit_count, content FROM long_term_memories WHERE category = ? AND lower(key_topic) = lower(?) LIMIT 1')
    .get(category, cleanTopic);

  if (existing) {
    const nextHits = incrementHit ? Number(existing.hit_count || 1) + 1 : Number(existing.hit_count || 1);
    db.prepare(
      'UPDATE long_term_memories SET content = ?, tags = ?, conversation_id = ?, hit_count = ?, updated_at = ? WHERE id = ?'
    ).run(cleanContent, String(tags || ''), conversationId, nextHits, now, existing.id);
    return { id: existing.id, updated: true, hitCount: nextHits };
  }

  const info = db.prepare(`
    INSERT INTO long_term_memories (category, key_topic, content, tags, conversation_id, hit_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(category, cleanTopic, cleanContent, String(tags || ''), conversationId, now, now);
  return { id: Number(info.lastInsertRowid), updated: false, hitCount: 1 };
}

export function searchLongTermMemories(query = '', { limit = 10, categories = [] } = {}) {
  const db = getMemoryDb();
  let rows;
  if (Array.isArray(categories) && categories.length) {
    const placeholders = categories.map(() => '?').join(',');
    rows = db
      .prepare(`SELECT * FROM long_term_memories WHERE category IN (${placeholders}) ORDER BY hit_count DESC, updated_at DESC LIMIT 120`)
      .all(...categories);
  } else {
    rows = db.prepare('SELECT * FROM long_term_memories ORDER BY hit_count DESC, updated_at DESC LIMIT 150').all();
  }

  const tokens = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9_.+-]+/)
    .filter((t) => t.length >= 2);

  if (!tokens.length) {
    return rows.slice(0, limit);
  }

  const scored = rows.map((row) => {
    const hay = `${row.key_topic} ${row.content} ${row.tags} ${row.category}`.toLowerCase();
    let score = Math.min(3, Number(row.hit_count || 1) * 0.25);
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 3;
    }
    if (row.category === 'preference') score += 1.5;
    if (row.category === 'project') score += 1.2;
    return { row, score };
  });

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.row);
}

export function getMemoryStats() {
  const db = getMemoryDb();
  const convCount = db.prepare('SELECT COUNT(*) AS c FROM conversations').get()?.c || 0;
  const msgCount = db.prepare('SELECT COUNT(*) AS c FROM messages').get()?.c || 0;
  const ltmCount = db.prepare('SELECT COUNT(*) AS c FROM long_term_memories').get()?.c || 0;
  const corrCount = db.prepare('SELECT COUNT(*) AS c FROM corrections WHERE confirmed = 1').get()?.c || 0;
  const topCommands = db
    .prepare("SELECT key_topic, hit_count FROM long_term_memories WHERE category = 'command' ORDER BY hit_count DESC LIMIT 5")
    .all();
  return {
    dbPath: DB_PATH,
    conversations: Number(convCount),
    messages: Number(msgCount),
    longTermMemories: Number(ltmCount),
    corrections: Number(corrCount),
    topCommands
  };
}

function hydrateCorrection(row) {
  if (!row) return null;
  return {
    id: row.id,
    triggerPhrase: row.trigger_phrase,
    normalizedTrigger: row.normalized_trigger,
    wrongInterpretation: row.wrong_interpretation || '',
    correctMeaning: row.correct_meaning,
    targetType: row.target_type || 'general',
    targetValue: row.target_value || '',
    appliesToAction: row.applies_to_action || 'any',
    strength: Number(row.strength || 1),
    useCount: Number(row.use_count || 0),
    isNegativeRule: Boolean(row.is_negative_rule),
    confirmed: Boolean(row.confirmed),
    lastUsedAt: row.last_used_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function upsertCorrectionRecord({
  triggerPhrase,
  normalizedTrigger,
  wrongInterpretation = '',
  correctMeaning,
  targetType = 'general',
  targetValue = '',
  appliesToAction = 'any',
  isNegativeRule = false,
  confirmed = true
}) {
  const db = getMemoryDb();
  const cleanTrigger = String(triggerPhrase || '').trim().slice(0, 140);
  const norm = String(normalizedTrigger || '').trim().slice(0, 140);
  const cleanMeaning = String(correctMeaning || '').trim().slice(0, 400);
  const cleanTarget = String(targetValue || '').trim().slice(0, 300);
  if (!norm || !cleanMeaning) return null;

  const now = new Date().toISOString();
  const existing = db
    .prepare(
      'SELECT * FROM corrections WHERE normalized_trigger = ? AND (target_type = ? OR applies_to_action = ? OR is_negative_rule = ?) ORDER BY strength DESC LIMIT 1'
    )
    .get(norm, targetType, appliesToAction, isNegativeRule ? 1 : 0);

  if (existing) {
    const nextStrength = Number(existing.strength || 1) + 1;
    const prevWrong = existing.wrong_interpretation || '';
    const mergedWrong = String(wrongInterpretation || prevWrong || '').trim().slice(0, 300);
    db.prepare(`
      UPDATE corrections SET
        trigger_phrase = ?,
        wrong_interpretation = ?,
        correct_meaning = ?,
        target_type = ?,
        target_value = ?,
        applies_to_action = ?,
        strength = ?,
        is_negative_rule = ?,
        confirmed = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      cleanTrigger || existing.trigger_phrase,
      mergedWrong,
      cleanMeaning,
      targetType || existing.target_type,
      cleanTarget || existing.target_value,
      appliesToAction || existing.applies_to_action,
      nextStrength,
      isNegativeRule ? 1 : 0,
      confirmed ? 1 : 0,
      now,
      existing.id
    );
    const updatedRow = db.prepare('SELECT * FROM corrections WHERE id = ?').get(existing.id);
    return {
      id: existing.id,
      updated: true,
      repeatedMistake: true,
      previousWrong: prevWrong,
      strength: nextStrength,
      row: hydrateCorrection(updatedRow)
    };
  }

  const info = db.prepare(`
    INSERT INTO corrections (
      trigger_phrase, normalized_trigger, wrong_interpretation, correct_meaning,
      target_type, target_value, applies_to_action, strength, use_count,
      is_negative_rule, confirmed, last_used_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, '', ?, ?)
  `).run(
    cleanTrigger || norm,
    norm,
    String(wrongInterpretation || '').trim().slice(0, 300),
    cleanMeaning,
    targetType || 'general',
    cleanTarget,
    appliesToAction || 'any',
    isNegativeRule ? 1 : 0,
    confirmed ? 1 : 0,
    now,
    now
  );
  const newId = Number(info.lastInsertRowid);
  const row = db.prepare('SELECT * FROM corrections WHERE id = ?').get(newId);
  return {
    id: newId,
    updated: false,
    repeatedMistake: false,
    previousWrong: '',
    strength: 1,
    row: hydrateCorrection(row)
  };
}

export function listCorrectionRecords({ includeUnconfirmed = false, limit = 100 } = {}) {
  const db = getMemoryDb();
  const rows = includeUnconfirmed
    ? db.prepare('SELECT * FROM corrections ORDER BY strength DESC, use_count DESC, updated_at DESC LIMIT ?').all(limit)
    : db.prepare('SELECT * FROM corrections WHERE confirmed = 1 ORDER BY strength DESC, use_count DESC, updated_at DESC LIMIT ?').all(limit);
  return rows.map(hydrateCorrection);
}

export function getCorrectionRecordById(id) {
  if (!id) return null;
  const db = getMemoryDb();
  const row = db.prepare('SELECT * FROM corrections WHERE id = ?').get(Number(id));
  return hydrateCorrection(row);
}

export function markCorrectionUsed(id) {
  if (!id) return false;
  const db = getMemoryDb();
  const now = new Date().toISOString();
  const info = db.prepare('UPDATE corrections SET use_count = use_count + 1, last_used_at = ?, updated_at = ? WHERE id = ?').run(now, now, Number(id));
  return info.changes > 0;
}

export function confirmCorrectionRecord(id) {
  if (!id) return false;
  const db = getMemoryDb();
  const now = new Date().toISOString();
  const info = db.prepare('UPDATE corrections SET confirmed = 1, updated_at = ? WHERE id = ?').run(now, Number(id));
  return info.changes > 0;
}

export function deleteCorrectionRecord(id) {
  if (!id) return false;
  const db = getMemoryDb();
  const info = db.prepare('DELETE FROM corrections WHERE id = ?').run(Number(id));
  return info.changes > 0;
}

export function clearCorrectionRecords() {
  const db = getMemoryDb();
  const info = db.prepare('DELETE FROM corrections').run();
  return info.changes;
}

function hydrateMultiStepTask(row) {
  if (!row) return null;
  return {
    id: row.id,
    goal: row.goal,
    taskType: row.task_type || 'universal',
    source: row.source || 'orb',
    chatId: row.chat_id || '',
    replyToMsgId: row.reply_to_msg_id || '',
    status: row.status || 'queued',
    plan: safeJsonParse(row.plan_json, []),
    currentStepIndex: Number(row.current_step_index || 0),
    resultSummary: row.result_summary || '',
    errorReason: row.error_reason || '',
    payload: safeJsonParse(row.payload_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function createMultiStepTaskRecord({
  id = '',
  goal,
  taskType = 'universal',
  source = 'orb',
  chatId = '',
  replyToMsgId = '',
  status = 'queued',
  plan = [],
  payload = {}
}) {
  const db = getMemoryDb();
  const taskId = id || `mst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO multi_step_tasks (
      id, goal, task_type, source, chat_id, reply_to_msg_id,
      status, plan_json, current_step_index, result_summary, error_reason,
      payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', '', ?, ?, ?)
  `).run(
    taskId,
    String(goal || '').trim().slice(0, 500),
    String(taskType || 'universal'),
    String(source || 'orb'),
    String(chatId || ''),
    String(replyToMsgId || ''),
    String(status || 'queued'),
    JSON.stringify(plan || []),
    JSON.stringify(payload || {}),
    now,
    now
  );
  return getMultiStepTaskById(taskId);
}

export function getMultiStepTaskById(id) {
  if (!id) return null;
  const db = getMemoryDb();
  const row = db.prepare('SELECT * FROM multi_step_tasks WHERE id = ?').get(String(id));
  return hydrateMultiStepTask(row);
}

export function updateMultiStepTaskRecord(id, patch = {}) {
  const cur = getMultiStepTaskById(id);
  if (!cur) return null;
  const db = getMemoryDb();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE multi_step_tasks SET
      task_type = ?,
      status = ?,
      plan_json = ?,
      current_step_index = ?,
      result_summary = ?,
      error_reason = ?,
      payload_json = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    patch.taskType ?? cur.taskType,
    patch.status ?? cur.status,
    JSON.stringify(patch.plan ?? cur.plan),
    Number.isFinite(Number(patch.currentStepIndex)) ? Number(patch.currentStepIndex) : cur.currentStepIndex,
    patch.resultSummary ?? cur.resultSummary,
    patch.errorReason ?? cur.errorReason,
    JSON.stringify(patch.payload ?? cur.payload),
    now,
    String(id)
  );
  return getMultiStepTaskById(id);
}

export function getActiveRunningMultiStepTask() {
  const db = getMemoryDb();
  const row = db.prepare("SELECT * FROM multi_step_tasks WHERE status = 'running' ORDER BY updated_at DESC LIMIT 1").get();
  return hydrateMultiStepTask(row);
}

export function getNextQueuedMultiStepTask() {
  const db = getMemoryDb();
  const row = db.prepare("SELECT * FROM multi_step_tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1").get();
  return hydrateMultiStepTask(row);
}

export function listInterruptedMultiStepTasks() {
  const db = getMemoryDb();
  const rows = db.prepare("SELECT * FROM multi_step_tasks WHERE status = 'running' ORDER BY created_at ASC").all();
  return rows.map(hydrateMultiStepTask);
}

export function listRecentMultiStepTasks(limit = 10) {
  const db = getMemoryDb();
  const rows = db.prepare('SELECT * FROM multi_step_tasks ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map(hydrateMultiStepTask);
}

export function cancelAllActiveMultiStepTasksDb(reason = 'Cancelled by new command') {
  const db = getMemoryDb();
  const now = new Date().toISOString();
  const info = db
    .prepare("UPDATE multi_step_tasks SET status = 'cancelled', error_reason = ?, updated_at = ? WHERE status IN ('running', 'queued')")
    .run(String(reason || 'Cancelled'), now);
  return info.changes;
}
