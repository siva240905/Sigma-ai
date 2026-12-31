import {
  appendConversationMessage,
  createConversationRecord,
  deleteConversationRecord,
  getConversationById,
  getConversationMessages,
  getMemoryStats,
  getOrCreateActiveConversation,
  listConversationRecords,
  searchLongTermMemories,
  setActiveConversationId,
  updateConversationRecord,
  upsertLongTermMemory
} from './memory-db.js';
import { getProfile } from './storage.js';
import { formatLearnedRulesForPrompt } from './learning-memory.js';

let profileSeeded = false;

export function ensureMemoryInitialized() {
  if (!profileSeeded) {
    profileSeeded = true;
    try {
      const stats = getMemoryStats();
      if (stats.longTermMemories === 0) {
        const profile = getProfile();
        if (profile?.summaryText) {
          upsertLongTermMemory({
            category: 'preference',
            keyTopic: 'User Profile & Learning Style',
            content: profile.summaryText.slice(0, 1200),
            tags: 'profile,preferences,education',
            incrementHit: false
          });
        }
        if (Array.isArray(profile?.projects)) {
          for (const proj of profile.projects.slice(0, 8)) {
            upsertLongTermMemory({
              category: 'project',
              keyTopic: String(proj).split(/[—:-]/)[0].trim().slice(0, 80),
              content: String(proj),
              tags: 'portfolio,project',
              incrementHit: false
            });
          }
        }
      }
    } catch {}
  }
  return getOrCreateActiveConversation();
}

export function extractCodeBlocks(text) {
  const blocks = [];
  const rx = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let m;
  while ((m = rx.exec(String(text || ''))) !== null) {
    blocks.push({
      language: (m[1] || 'text').toLowerCase(),
      code: m[2].trim()
    });
  }
  return blocks;
}

export function extractFileNames(text) {
  const found = new Set();
  const rx = /\b([a-zA-Z0-9_-]+\.(?:html|css|js|jsx|ts|tsx|py|java|json|sql|md|ps1|bat|txt))\b/gi;
  let m;
  while ((m = rx.exec(String(text || ''))) !== null) {
    found.add(m[1]);
  }
  return [...found].slice(0, 12);
}

export function extractTechStack(text, existing = '') {
  const techs = new Set(
    String(existing || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const candidates = [
    ['HTML', /\bhtml5?\b/i],
    ['CSS', /\bcss3?\b/i],
    ['JavaScript', /\b(javascript|js)\b/i],
    ['TypeScript', /\b(typescript|ts)\b/i],
    ['React', /\breact\b/i],
    ['Node.js', /\bnode(\.js)?\b/i],
    ['Python', /\bpython\b/i],
    ['FastAPI', /\bfastapi\b/i],
    ['Flask', /\bflask\b/i],
    ['SQLite', /\bsqlite\b/i],
    ['MongoDB', /\bmongodb\b/i],
    ['Tailwind', /\btailwind\b/i],
    ['Java', /\bjava\b/i]
  ];
  for (const [label, rx] of candidates) {
    if (rx.test(String(text || ''))) techs.add(label);
  }
  return [...techs].slice(0, 8).join(', ');
}

function inferProjectName(input, currentName = '') {
  const clean = String(input || '').trim();
  const buildMatch = clean.match(
    /(?:create|build|make|design|write|develop)\s+(?:a\s+|an\s+|the\s+)?(.+?)(?:\s+(?:with|using|in|for|on)\b|$)/i
  );
  if (buildMatch && buildMatch[1].length >= 3 && buildMatch[1].length <= 60) {
    const candidate = buildMatch[1].replace(/^(?:new|simple|modern|minimal|responsive)\s+/i, '').trim();
    if (candidate && !/^(?:it|that|this|same|code|file|responsive|dark|animated)\b/i.test(candidate)) {
      return candidate;
    }
  }
  return currentName;
}

export function analyzeFollowUp(input, conv, recentMessages = []) {
  const raw = String(input || '').trim();
  const lower = raw.toLowerCase().replace(/[.!?]+$/, '').trim();

  const isContinue = /^(?:continue|go on|keep going|proceed|finish it|finish that|complete it|next step|next part|more)(?:\s+from.*)?$/i.test(lower);
  const isRepeatSame = /^(?:do the same|same thing|repeat that|repeat it|run that again|try again|same again)$/i.test(lower);
  const hasAnaphora = /\b(it|that|this|those|them|same project|same page|same file|previous code|above code|last code|earlier)\b/i.test(lower);
  const isModificationVerb = /^(?:add|make|change|modify|update|fix|improve|refactor|style|animate|center|remove|convert|optimize|implement|connect|apply|use|put|keep|turn)\b/i.test(lower);

  const hasPriorCode = Boolean(conv?.lastCode?.code);
  const hasPriorProject = Boolean(conv?.projectName || conv?.projectFiles?.length);
  const hasHistory = recentMessages.length > 0;

  const isCodingFollowUp = Boolean(
    hasHistory &&
      (hasPriorCode || hasPriorProject) &&
      (isContinue || isModificationVerb || hasAnaphora) &&
      !/\b(notepad|chrome|youtube|whatsapp|gmail|leetcode|lead\s*code|leet\s*code|workflow|bluetooth|volume|brightness|battery|pc performance|lock pc|shutdown|gestures?|air mouse|sigma mouse|hand mouse|webcam|face|voice|owner lock|telegram|pair|ollama|local ai|orb theme|humanoid|remind|bounty|bounties|cerebro|protocol|preset|monitors?|purge|temp|recycle|downloads?|desktop|documents?|folders?|files?|wallpaper|sfx|sound effects?|steam|adb|clipboard|process|lights?|room theme|war room|sentry|ports?|ssl|dns|meeting|evolved tools?)\b/i.test(lower)
  );

  const isFollowUp = Boolean(
    hasHistory && (isContinue || isRepeatSame || hasAnaphora || isCodingFollowUp || lower.split(/\s+/).length <= 5 && isModificationVerb)
  );

  return {
    isFollowUp,
    isContinue,
    isRepeatSame,
    isCodingFollowUp,
    hasAnaphora,
    hasPriorCode,
    hasPriorProject,
    referencedAction: conv?.lastAction || null,
    referencedCode: conv?.lastCode || null,
    pendingQuestion: conv?.pendingQuestions?.slice(-1)?.[0] || ''
  };
}

export function buildContextForGemini(input, conversationId = '') {
  const conv = conversationId ? getConversationById(conversationId) : ensureMemoryInitialized();
  const recentMessages = getConversationMessages(conv.id, 24);
  const analysis = analyzeFollowUp(input, conv, recentMessages);
  const ltm = searchLongTermMemories(`${input} ${conv.projectName} ${conv.projectTech}`, { limit: 8 });
  const learnedRulesText = formatLearnedRulesForPrompt(input, 6);

  const workingMemoryLines = [
    `Active Conversation: "${conv.title}" (ID: ${conv.id})`,
    conv.summary ? `Conversation Summary: ${conv.summary}` : '',
    conv.projectName ? `Current Project: ${conv.projectName}${conv.projectTech ? ` [${conv.projectTech}]` : ''}` : '',
    conv.projectFiles?.length ? `Project Files: ${conv.projectFiles.join(', ')}` : '',
    conv.activeTask ? `Active Task: ${conv.activeTask}` : '',
    conv.decisions?.length ? `Decisions Already Made: ${conv.decisions.slice(-5).join(' | ')}` : '',
    conv.suggestions?.length ? `Recent Suggestions Given: ${conv.suggestions.slice(-3).join(' | ')}` : '',
    conv.pendingQuestions?.length ? `Pending Question from Sigma: ${conv.pendingQuestions.slice(-1)[0]}` : '',
    conv.errors?.length ? `Recent Errors / Issues: ${conv.errors.slice(-3).join(' | ')}` : '',
    conv.lastAction ? `Previous Action Executed: ${conv.lastAction.action} (for "${conv.lastAction.input}")` : '',
    learnedRulesText ? `User Corrections & Rules (STRICT PRIORITY):\n${learnedRulesText}` : '',
    ltm.length
      ? `Long-Term Persistent Memory:\n${ltm.map((m) => `- [${m.category}] ${m.key_topic}: ${m.content}`).join('\n')}`
      : ''
  ].filter(Boolean);

  if (conv.lastCode?.code) {
    workingMemoryLines.push(
      `Latest Code Artifact (${conv.lastCode.language || 'code'}):\n\`\`\`${conv.lastCode.language || ''}\n${conv.lastCode.code.slice(0, 5000)}\n\`\`\``
    );
  }

  const followUpHints = [];
  if (analysis.isContinue) {
    followUpHints.push('User said "continue" — resume directly from where your previous response left off without repeating earlier content.');
  }
  if (analysis.isCodingFollowUp || (analysis.hasAnaphora && conv.lastCode?.code)) {
    followUpHints.push('User is modifying/extending the existing code or project in this conversation. Apply changes cleanly to the existing implementation instead of restarting from scratch, preserve filenames/structure, and return complete updated code in markdown code fences.');
  }
  if (analysis.isRepeatSame && conv.lastAction) {
    followUpHints.push(`User said "${input}" referring to previous action "${conv.lastAction.input}" (${conv.lastAction.action}).`);
  }

  // Convert stored messages into Gemini alternating contents
  const historyTurns = [];
  for (const msg of recentMessages) {
    const role = msg.role === 'user' ? 'user' : 'model';
    const text = msg.content.slice(0, 2600);
    if (historyTurns.length && historyTurns[historyTurns.length - 1].role === role) {
      historyTurns[historyTurns.length - 1].parts[0].text += `\n${text}`;
    } else {
      historyTurns.push({ role, parts: [{ text }] });
    }
  }
  if (historyTurns.length && historyTurns[0].role !== 'user') {
    historyTurns.shift();
  }

  return {
    conversation: conv,
    analysis,
    recentMessages,
    longTermMemories: ltm,
    workingMemoryText: workingMemoryLines.join('\n'),
    followUpGuidance: followUpHints.join(' '),
    historyTurns
  };
}

export function recordTurn({
  conversationId = '',
  userInput,
  assistantReply,
  action = '',
  isFollowUp = false,
  verified = true,
  error = ''
}) {
  const conv = conversationId ? getConversationById(conversationId) : ensureMemoryInitialized();
  const userBlocks = extractCodeBlocks(userInput);
  const assistantBlocks = extractCodeBlocks(assistantReply);

  appendConversationMessage({
    conversationId: conv.id,
    role: 'user',
    content: userInput,
    action: '',
    codeBlocks: userBlocks,
    isFollowUp
  });

  appendConversationMessage({
    conversationId: conv.id,
    role: 'assistant',
    content: assistantReply,
    action,
    codeBlocks: assistantBlocks,
    metadata: { verified },
    isFollowUp
  });

  const combinedText = `${userInput}\n${assistantReply}`;
  const files = [...new Set([...(conv.projectFiles || []), ...extractFileNames(combinedText)])].slice(0, 15);
  const tech = extractTechStack(combinedText, conv.projectTech);
  const projectName = inferProjectName(userInput, conv.projectName);

  // Extract latest code artifact if code blocks were generated
  let nextCode = conv.lastCode;
  if (assistantBlocks.length) {
    const joined = assistantBlocks.map((b) => b.code).join('\n\n').slice(0, 6000);
    nextCode = {
      language: assistantBlocks[0].language || 'text',
      code: joined,
      files,
      updatedAt: new Date().toISOString()
    };
  }

  // Extract decisions / preferences / corrections
  const decisions = [...(conv.decisions || [])];
  if (/\b(use|always|prefer|switch to|go with|save|remember|keep|no,|instead use)\b/i.test(userInput)) {
    decisions.push(userInput.slice(0, 140));
    if (decisions.length > 8) decisions.shift();
  }

  if (/\b(i prefer|always use|remember that|my favorite|don't use|never use)\b/i.test(userInput)) {
    upsertLongTermMemory({
      category: 'preference',
      keyTopic: userInput.slice(0, 80),
      content: userInput,
      tags: tech || 'preference',
      conversationId: conv.id
    });
  }

  if (projectName && (tech || files.length || assistantBlocks.length)) {
    upsertLongTermMemory({
      category: 'project',
      keyTopic: projectName,
      content: `Project "${projectName}" using ${tech || 'standard stack'}${files.length ? ` (files: ${files.join(', ')})` : ''}. Latest update: ${userInput.slice(0, 140)}`,
      tags: `${tech},${files.join(',')}`,
      conversationId: conv.id
    });
  }

  if (decisions.length && /\b(use|decide|prefer|switch to|architecture|database|theme)\b/i.test(userInput)) {
    upsertLongTermMemory({
      category: 'decision',
      keyTopic: `${projectName || 'General'}: ${userInput.slice(0, 60)}`,
      content: `${userInput} -> ${String(assistantReply).split('\n')[0].slice(0, 180)}`,
      tags: tech || 'decision',
      conversationId: conv.id
    });
  }

  // Track pending questions & suggestions
  const pendingQuestions = /\?\s*$/.test(String(assistantReply).trim())
    ? [String(assistantReply).trim().split(/(?<=[.!?])\s+/).slice(-1)[0].slice(0, 220)]
    : [];

  const suggestions = [...(conv.suggestions || [])];
  if (/\b(suggest|recommend|you can|next step|try)\b/i.test(assistantReply)) {
    suggestions.push(String(assistantReply).replace(/```[\s\S]*?```/g, '[code]').slice(0, 180));
    if (suggestions.length > 5) suggestions.shift();
  }

  // Track errors & recoveries
  const errors = [...(conv.errors || [])];
  if (error || verified === false || action === 'error') {
    const errTxt = `${userInput.slice(0, 60)}: ${error || String(assistantReply).slice(0, 140)}`;
    errors.push(errTxt);
    if (errors.length > 5) errors.shift();
  } else if (errors.length && /\b(fix|fixed|worked|resolved|done)\b/i.test(combinedText)) {
    upsertLongTermMemory({
      category: 'error_fix',
      keyTopic: errors[errors.length - 1].slice(0, 80),
      content: `Resolved via "${userInput}" -> ${String(assistantReply).slice(0, 180)}`,
      tags: tech || 'fix',
      conversationId: conv.id
    });
  }

  // Track frequent commands & completed tasks
  if (action && !['greeting', 'unmatched', 'error', 'ai', 'gemini'].includes(action) && verified !== false) {
    upsertLongTermMemory({
      category: 'command',
      keyTopic: userInput.toLowerCase().slice(0, 80),
      content: `Command "${userInput}" (${action})`,
      tags: action,
      conversationId: conv.id
    });
    if (!/^(time|date|weather)$/i.test(action)) {
      upsertLongTermMemory({
        category: 'task',
        keyTopic: userInput.slice(0, 80),
        content: `Completed: ${String(assistantReply).slice(0, 200)}`,
        tags: action,
        conversationId: conv.id
      });
    }
  }

  // Auto-title on first substantive prompt
  let nextTitle = conv.title;
  if (conv.title === 'New Conversation' || conv.title === 'Sigma Session') {
    nextTitle = (projectName || userInput).replace(/\s+/g, ' ').trim().slice(0, 52);
  }

  const cleanPlainReply = String(assistantReply).replace(/```[\s\S]*?```/g, '[code updated]').replace(/\s+/g, ' ').trim();
  const nextSummary = `${projectName ? `[${projectName}] ` : ''}Last: "${userInput.slice(0, 70)}" -> ${cleanPlainReply.slice(0, 140)}`;

  upsertLongTermMemory({
    category: 'summary',
    keyTopic: `Conversation: ${nextTitle}`,
    content: nextSummary,
    tags: `${projectName},${tech}`,
    conversationId: conv.id,
    incrementHit: false
  });

  return updateConversationRecord(conv.id, {
    title: nextTitle,
    summary: nextSummary,
    projectName,
    projectTech: tech,
    projectFiles: files,
    activeTask: userInput.slice(0, 120),
    decisions,
    pendingQuestions,
    suggestions,
    errors,
    lastAction: {
      input: userInput,
      action,
      verified,
      timestamp: new Date().toISOString()
    },
    lastCode: nextCode
  });
}

export function buildSpokenSummary(reply) {
  const raw = String(reply || '').trim();
  if (!raw.includes('```') && raw.length <= 420) return raw;
  const withoutCode = raw
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutCode.length >= 18) {
    return withoutCode.slice(0, 340);
  }
  return 'Code updated cleanly. Check the SIGMA overlay for the full implementation.';
}

export function startNewConversationSession(title = 'New Conversation') {
  return createConversationRecord(title);
}

export function switchConversationSession(idOrQuery) {
  const q = String(idOrQuery || '').trim();
  if (!q) return null;
  const direct = getConversationById(q);
  if (direct) return setActiveConversationId(direct.id);

  const list = listConversationRecords(50);
  const idx = Number(q);
  if (Number.isInteger(idx) && idx >= 1 && idx <= list.length) {
    return setActiveConversationId(list[idx - 1].id);
  }
  const lower = q.toLowerCase();
  const found = list.find(
    (c) => c.title.toLowerCase().includes(lower) || c.projectName.toLowerCase().includes(lower) || c.summary.toLowerCase().includes(lower)
  );
  return found ? setActiveConversationId(found.id) : null;
}

export function getConversationOverview(conversationId = '') {
  const conv = conversationId ? getConversationById(conversationId) : ensureMemoryInitialized();
  const messages = getConversationMessages(conv.id, 40);
  return {
    conversation: conv,
    messages,
    stats: getMemoryStats()
  };
}

export {
  deleteConversationRecord,
  listConversationRecords,
  searchLongTermMemories,
  getMemoryStats
};
