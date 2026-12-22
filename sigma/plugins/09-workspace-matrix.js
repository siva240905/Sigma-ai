import {
  openSafeUrl,
  processAssistantInput,
  resolveAndOpenApp,
  runShellCommand
} from '../lib/actions.js';
import { getState } from '../lib/storage.js';
import { getTelemetry } from '../lib/telemetry.js';
import {
  askPluginGemini,
  readDataJson,
  userNameOf,
  writeDataJson
} from '../lib/ultron-utils.js';

const PRESETS_FILE = 'workspace_presets.json';
const PROTOCOLS_FILE = 'protocols.json';

const BUILTIN_WORKSPACES = {
  coding: {
    label: 'Coding Overdrive',
    apps: ['Visual Studio Code', 'Windows Terminal'],
    urls: ['https://github.com', 'https://chatgpt.com']
  },
  gaming: {
    label: 'Gaming Overdrive',
    apps: ['Steam', 'Discord'],
    urls: []
  },
  research: {
    label: 'Deep Research Desk',
    apps: [],
    urls: [
      'https://scholar.google.com',
      'https://en.wikipedia.org',
      'https://www.perplexity.ai'
    ]
  },
  cyber_audit: {
    label: 'Cyber Audit Lab',
    apps: ['Windows Terminal'],
    urls: ['https://cve.mitre.org', 'https://www.shodan.io']
  },
  chill: {
    label: 'Chill & Entertainment',
    apps: ['Spotify'],
    urls: ['https://www.youtube.com']
  },
  creative: {
    label: 'Creative Studio',
    apps: [],
    urls: ['https://www.canva.com', 'https://www.figma.com']
  }
};

function normalizeWorkspaceKey(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (/^(coding|overdrive|dev|developer|programming)$/.test(lower)) return 'coding';
  if (/^(gaming|game|overdrive gaming)$/.test(lower)) return 'gaming';
  if (/^(study|research|deep research)$/.test(lower)) return 'research';
  if (/^(cyber\s*audit|security|pentest)$/.test(lower)) return 'cyber_audit';
  if (/^(chill|movie|relax|entertainment)$/.test(lower)) return 'chill';
  if (/^(creative|video\s*editing|design)$/.test(lower)) return 'creative';
  return lower.replace(/\s+/g, '_');
}

async function launchWorkspace(preset, userName) {
  const opened = [];
  for (const app of preset.apps || []) {
    try {
      await resolveAndOpenApp(app);
      opened.push(app);
    } catch {}
  }
  for (const url of preset.urls || []) {
    try {
      await openSafeUrl(url);
      opened.push(new URL(url).hostname);
    } catch {}
  }
  return {
    reply: `Deployed ${preset.label || 'workspace'}, ${userName}: launched ${opened.length ? opened.join(', ') : 'environment'}.`,
    action: 'workspace_launched',
    verified: true
  };
}

/**
 * Ultron Workspace Matrix, Custom Presets, Automation Protocols, War Room & Chronos Briefing.
 */
export default {
  name: 'workspace-matrix',
  version: '1.0.0',
  description: 'Ultron Workspace Matrix, custom presets, chained protocols, war-room layouts, multi-monitor list, and Chronos proactive briefing.',
  commands: [
    'coding mode',
    'gaming mode',
    'research mode',
    'cyber audit mode',
    'save preset Focus as vscode, github.com',
    'list presets',
    'create protocol Morning as check cpu ; open youtube',
    'run protocol Morning',
    'deploy war room React hooks',
    'list monitors',
    'chronos briefing'
  ],

  async match(input, context = {}) {
    const clean = String(input || '').trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Natural / mood aliases for coding / gaming / audit
    if (/^(?:i\s+feel\s+like\s+coding|aaj\s+coding\s+ka\s+man\s+hai|let'?s\s+code|time\s+to\s+code)$/i.test(lower)) {
      return launchWorkspace(BUILTIN_WORKSPACES.coding, userName);
    }
    if (/^(?:gametime|let'?s\s+play\s+games|time\s+to\s+game)$/i.test(lower)) {
      return launchWorkspace(BUILTIN_WORKSPACES.gaming, userName);
    }
    if (/^(?:ready\s+to\s+audit|start\s+cyber\s+audit)$/i.test(lower)) {
      return launchWorkspace(BUILTIN_WORKSPACES.cyber_audit, userName);
    }

    // 2. Built-in or saved workspace mode switch
    const modeMatch = clean.match(
      /^(?:please\s+)?(?:activate|launch|start|open|switch\s+to|enable)?\s*(coding|overdrive|dev|gaming|study|research|cyber\s*audit|security|chill|movie|relax|creative|video\s+editing)\s+(?:mode|workspace|setup|environment)$/i
    );
    if (modeMatch) {
      const key = normalizeWorkspaceKey(modeMatch[1]);
      const customPresets = readDataJson(PRESETS_FILE, {});
      const preset = customPresets[key] || BUILTIN_WORKSPACES[key];
      if (preset) return launchWorkspace(preset, userName);
    }

    // 3. Custom Presets CRUD
    const savePresetMatch = clean.match(/^save\s+(?:workspace\s+)?preset\s+([a-z0-9 _-]+?)\s+(?:as|with|=|:)\s+(.+)$/i);
    if (savePresetMatch) {
      const name = savePresetMatch[1].trim();
      const key = normalizeWorkspaceKey(name);
      const items = savePresetMatch[2].split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
      const apps = [];
      const urls = [];
      for (const item of items) {
        if (/^https?:\/\//i.test(item)) urls.push(item);
        else if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(item)) urls.push(`https://${item}`);
        else apps.push(item);
      }
      const presets = readDataJson(PRESETS_FILE, {});
      presets[key] = { label: name, apps, urls, createdAt: new Date().toISOString() };
      writeDataJson(PRESETS_FILE, presets);
      return {
        reply: `Saved workspace preset "${name}" (${apps.length} apps, ${urls.length} URLs), ${userName}. Load it with "load preset ${name}".`,
        action: 'workspace_preset_saved',
        verified: true
      };
    }

    if (/^(?:list|show)\s+(?:workspace\s+)?presets$/i.test(lower)) {
      const custom = readDataJson(PRESETS_FILE, {});
      const builtinNames = Object.keys(BUILTIN_WORKSPACES).map((k) => `${k} (built-in)`);
      const customNames = Object.keys(custom).map((k) => `${custom[k]?.label || k} (custom)`);
      return {
        reply: `Workspace presets: ${[...builtinNames, ...customNames].join(', ')}.`,
        action: 'workspace_presets_listed'
      };
    }

    const loadPresetMatch = clean.match(/^(?:load|run|open|launch)\s+(?:workspace\s+)?preset\s+([a-z0-9 _-]+)$/i);
    if (loadPresetMatch) {
      const key = normalizeWorkspaceKey(loadPresetMatch[1]);
      const custom = readDataJson(PRESETS_FILE, {});
      const preset = custom[key] || BUILTIN_WORKSPACES[key];
      if (!preset) {
        return { reply: `Preset "${loadPresetMatch[1].trim()}" not found, ${userName}.`, action: 'workspace_preset_missing' };
      }
      return launchWorkspace(preset, userName);
    }

    // 4. Protocol Macros (chained multi-step commands)
    if (/^(?:list|show)\s+protocols$/i.test(lower)) {
      const protocols = readDataJson(PROTOCOLS_FILE, {});
      const keys = Object.keys(protocols);
      return {
        reply: keys.length
          ? `Saved automation protocols: ${keys.map((k) => `${protocols[k].name} (${protocols[k].steps.length} steps)`).join(', ')}.`
          : `No custom protocols saved yet, ${userName}. Create one with: create protocol Morning as open notepad ; open youtube.`,
        action: 'protocols_listed'
      };
    }

    const createProtocolMatch = clean.match(/^(?:create|save|add)\s+protocol\s+([a-z0-9 _-]+?)\s+(?:as|=|:|to)\s+(.+)$/i);
    if (createProtocolMatch) {
      const name = createProtocolMatch[1].trim();
      const key = name.toLowerCase().replace(/\s+/g, '_');
      const steps = createProtocolMatch[2].split(/\s*(?:;|&&|\bthen\b)\s*/i).map((s) => s.trim()).filter(Boolean);
      if (!steps.length) {
        return { reply: `Provide at least one step separated by ";" or "then", ${userName}.`, action: 'error' };
      }
      const protocols = readDataJson(PROTOCOLS_FILE, {});
      protocols[key] = { name, steps, createdAt: new Date().toISOString() };
      writeDataJson(PROTOCOLS_FILE, protocols);
      return {
        reply: `Saved protocol "${name}" with ${steps.length} step${steps.length > 1 ? 's' : ''}: ${steps.join(' -> ')}.`,
        action: 'protocol_saved',
        verified: true
      };
    }

    const delProtocolMatch = clean.match(/^(?:delete|remove)\s+protocol\s+([a-z0-9 _-]+)$/i);
    if (delProtocolMatch) {
      const key = delProtocolMatch[1].trim().toLowerCase().replace(/\s+/g, '_');
      const protocols = readDataJson(PROTOCOLS_FILE, {});
      if (!protocols[key]) return { reply: `Protocol "${delProtocolMatch[1].trim()}" does not exist.`, action: 'protocol_missing' };
      delete protocols[key];
      writeDataJson(PROTOCOLS_FILE, protocols);
      return { reply: `Deleted protocol "${delProtocolMatch[1].trim()}", ${userName}.`, action: 'protocol_deleted', verified: true };
    }

    const runProtocolMatch = clean.match(/^(?:run|execute|activate|trigger)\s+protocol\s+([a-z0-9 _-]+)$/i);
    if (runProtocolMatch && !context._inProtocol) {
      const key = runProtocolMatch[1].trim().toLowerCase().replace(/\s+/g, '_');
      const protocols = readDataJson(PROTOCOLS_FILE, {});
      const proto = protocols[key];
      if (!proto) {
        return { reply: `Protocol "${runProtocolMatch[1].trim()}" not found, ${userName}.`, action: 'protocol_missing' };
      }
      const outputs = [];
      for (const step of proto.steps.slice(0, 8)) {
        const res = await processAssistantInput(step, { ...context, _inProtocol: true });
        outputs.push(res?.reply || step);
      }
      return {
        reply: `Executed protocol "${proto.name}" (${outputs.length} steps): ${outputs.join(' | ')}`,
        action: 'protocol_executed',
        verified: true
      };
    }

    // 5. War Room Display (launch topic research panes + list monitors)
    const warRoomMatch = clean.match(/^(?:deploy\s+|open\s+|start\s+)?war\s+room(?:\s+(?:for|on|about)\s+|\s+)?(.+)?$/i);
    if (warRoomMatch) {
      const topic = (warRoomMatch[1] || 'system monitoring').trim();
      const q = encodeURIComponent(topic);
      await openSafeUrl(`https://www.google.com/search?q=${q}`);
      await openSafeUrl(`https://github.com/search?q=${q}`);
      await openSafeUrl(`https://stackoverflow.com/search?q=${q}`);
      return {
        reply: `War Room deployed for "${topic}", ${userName}: opened Google, GitHub, and StackOverflow panels.`,
        action: 'war_room_deployed',
        verified: true
      };
    }

    if (/^(?:list|show|check)\s+monitors(?:\s+layout)?$/i.test(lower)) {
      const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { "$($_.DeviceName)|$($_.Bounds.Width)x$($_.Bounds.Height)|Primary=$($_.Primary)" }`;
      const out = await runShellCommand(ps);
      const lines = (out.stdout || '').split(/\r?\n/).filter(Boolean);
      return {
        reply: lines.length
          ? `Connected displays (${lines.length}): ${lines.join(' ; ')}`
          : `Could not enumerate monitors, ${userName}.`,
        action: 'monitors_listed',
        verified: lines.length > 0
      };
    }

    // 6. Chronos Proactive Briefing & Next-Step Advisor
    if (/^(?:chronos\s+briefing|what\s+should\s+i\s+do\s+next|suggest\s+next\s+task|daily\s+focus)$/i.test(lower)) {
      const state = getState();
      const pendingTasks = (state.tasks || []).filter((t) => !t.done);
      const tel = await getTelemetry(false);
      const hour = new Date().getHours();
      const block = hour < 12 ? 'morning focus block' : hour < 17 ? 'afternoon build block' : 'evening review block';
      let aiSuggestion = '';
      if (context.settings?.geminiApiKey) {
        aiSuggestion = await askPluginGemini(
          context,
          `Give a crisp 2-sentence Chronos tactical recommendation for ${userName} during their ${block}. Pending tasks: ${pendingTasks.slice(0, 5).map((t) => t.title).join('; ') || 'none'}. CPU ${tel.cpu}%, RAM ${tel.ramPercent}%, Battery ${tel.battery?.percent ?? 'AC'}%.`
        );
      }
      const fallback = pendingTasks.length
        ? `Chronos (${block}): You have ${pendingTasks.length} pending tasks, starting with "${pendingTasks[0].title}". PC health is CPU ${tel.cpu}%, RAM ${tel.ramPercent}%.`
        : `Chronos (${block}): Task queue is clear and PC is healthy (CPU ${tel.cpu}%, RAM ${tel.ramPercent}%). Good time to launch "coding mode" or solve today's LeetCode challenge.`;
      return {
        reply: aiSuggestion || fallback,
        action: 'chronos_briefing',
        verified: true
      };
    }

    return null;
  }
};
