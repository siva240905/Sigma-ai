import os from 'node:os';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { getSettings, getState, ROOT_DIR, updateSettings } from './lib/storage.js';
import { bringOrbToFront, openHudInDesktopBrowser, processAssistantInput, testElevenLabsVoice } from './lib/actions.js';
import { getPhoneClientCount, startServer, triggerSigmaShutdown } from './server.js';
import { importContactsFromFile, syncGoogleContacts } from './lib/google-contacts.js';
import { pushPcDataToCloudBrain, setupCloudBrain, syncCloudBrainOnce } from './lib/cloud-brain.js';
import { listPlugins, loadPlugins, setPluginEnabled } from './lib/plugins.js';

const settings = getSettings();
const port = Number(process.env.SIGMA_PORT || settings.port || 4242);
const httpsPort = Number(process.env.SIGMA_HTTPS_PORT || settings.httpsPort || 4443);

const C = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  dim: '\x1b[90m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  bold: '\x1b[1m'
};

let rl = null;
let serverOwned = false;

function getLanUrls(protocol = 'http', targetPort = port) {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`${protocol}://${net.address}:${targetPort}/phone`);
      }
    }
  }
  return urls;
}

function printBanner() {
  const cur = getSettings();
  const phoneHttpsUrls = getLanUrls('https', httpsPort);
  const phoneHttpUrls = getLanUrls('http', port);
  console.clear();
  console.log(`${C.cyan}${C.bold}  ========================================${C.reset}`);
  console.log(`${C.cyan}${C.bold}    SIGMA // COMMAND PROMPT + ORB + PHONE${C.reset}`);
  console.log(`${C.cyan}${C.bold}  ========================================${C.reset}`);
  console.log(`${C.dim}  Orb URL  : http://127.0.0.1:${port}/`);
  console.log(`  Phone Mic: ${phoneHttpsUrls.join(' , ') || `https://<PC-IP>:${httpsPort}/phone`}  (HTTPS for Mic)`);
  console.log(`  Phone URL: ${phoneHttpUrls.join(' , ') || `http://<PC-IP>:${port}/phone`}  |  PIN: ${cur.phonePin}`);
  console.log(`  AI Brain : ${(cur.brainMode || 'auto').toUpperCase()} (Cloud: ${cur.geminiApiKey ? cur.geminiModel : 'none'} | Offline Ollama: ${cur.ollamaModel || 'qwen2.5:1.5b'})`);
  console.log(`  Email    : ${cur.emailMode || 'gmail'} (${getState().contacts.length} contacts)`);
  console.log(`  Commands : brain auto|gemini|ollama | overlay | new chat | chats | plugins | setup | exit${C.reset}\n`);
}

function formatBrainTag(result) {
  if (result?.brainUsed === 'gemini') return 'SIGMA · GEMINI';
  if (result?.brainUsed === 'ollama') return `SIGMA · OLLAMA (${result.brainModel || 'qwen2.5:1.5b'})`;
  return 'SIGMA';
}

function redrawPrompt() {
  if (rl) rl.prompt(true);
}

async function bootServerOrAttach() {
  try {
    await startServer({
      port,
      quiet: true,
      onCommand: (input, result, source) => {
        if (source === 'cli') return;
        const tag = source === 'phone' ? 'PHONE' : 'ORB';
        process.stdout.write(`\n${C.yellow}[${tag}] > ${input}${C.reset}\n`);
        process.stdout.write(`${C.green}[${formatBrainTag(result)}] ${result.reply}${C.reset}\n`);
        redrawPrompt();
      }
    });
    serverOwned = true;
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      try {
        const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
        if (!Array.isArray(health?.capabilities) || !health.capabilities.includes('freefall')) {
          await fetch(`http://127.0.0.1:${port}/api/command`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ input: 'close sigma', source: 'cli' })
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 700));
          await startServer({
            port,
            quiet: true,
            onCommand: (input, result, source) => {
              if (source === 'cli') return;
              const tag = source === 'phone' ? 'PHONE' : 'ORB';
              process.stdout.write(`\n${C.yellow}[${tag}] > ${input}${C.reset}\n`);
              process.stdout.write(`${C.green}[SIGMA] ${result.reply}${C.reset}\n`);
              redrawPrompt();
            }
          });
          serverOwned = true;
          return;
        }
      } catch {}
      console.log(`${C.dim}  Attached to running Sigma Orb server on port ${port}.${C.reset}\n`);
    } else {
      throw err;
    }
  }
}

async function runSetupWizard() {
  const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));
  console.log(`${C.cyan}--- Quick Sigma Setup (press Enter to keep current) ---${C.reset}`);
  const cur = getSettings();
  const userName = await ask(`Your Name [${cur.userName}]: `);
  const geminiApiKey = await ask(`Gemini API Key [${cur.geminiApiKey ? 'saved' : 'none'}]: `);
  const emailMode = await ask(`Email Mode (gmail/mailto/smtp) [${cur.emailMode}]: `);
  const patch = {};
  if (userName) patch.userName = userName;
  if (geminiApiKey) patch.geminiApiKey = geminiApiKey;
  if (['gmail', 'mailto', 'smtp'].includes(emailMode)) patch.emailMode = emailMode;
  if (patch.emailMode === 'smtp' || (!patch.emailMode && cur.emailMode === 'smtp')) {
    const smtpEmail = await ask(`SMTP Email [${cur.smtpEmail || 'none'}]: `);
    const smtpPassword = await ask(`SMTP App Password [${cur.smtpPassword ? 'saved' : 'none'}]: `);
    if (smtpEmail) patch.smtpEmail = smtpEmail;
    if (smtpPassword) patch.smtpPassword = smtpPassword;
  }
  updateSettings(patch);
  console.log(`${C.green}Settings saved.${C.reset}\n`);
}

async function handleLine(rawLine) {
  const line = rawLine.trim();
  if (!line) {
    redrawPrompt();
    return;
  }
  const lower = line.toLowerCase();

  if (lower === 'clear' || lower === 'cls') {
    printBanner();
    redrawPrompt();
    return;
  }

  if (lower === 'orb' || lower === 'overlay' || lower === 'come front') {
    if (serverOwned) {
      await bringOrbToFront({ activate: true, topmost: true, ensureOpen: true, port });
    } else {
      await fetch(`http://127.0.0.1:${port}/api/orb/front`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activate: true, topmost: true, ensureOpen: true })
      }).catch(() => {});
    }
    console.log(`${C.green}[SIGMA] Sigma Orb is in front (Always-On-Top).${C.reset}`);
    redrawPrompt();
    return;
  }

  if (lower === 'wake on' || lower === 'wake off') {
    const enabled = lower === 'wake on';
    updateSettings({ wakeWordEnabled: enabled });
    console.log(`${C.green}[SIGMA] Wake word ("Sigma") ${enabled ? 'enabled' : 'disabled'}.${C.reset}`);
    redrawPrompt();
    return;
  }

  if (lower === 'phone') {
    const cur = getSettings();
    const httpsUrls = getLanUrls('https', httpsPort);
    const httpUrls = getLanUrls('http', port);
    console.log(`${C.cyan}[PHONE MIC (HTTPS)] ${httpsUrls.join(' , ') || `https://<PC-IP>:${httpsPort}/phone`}${C.reset}`);
    console.log(`${C.cyan}[PHONE HTTP]        ${httpUrls.join(' , ') || `http://<PC-IP>:${port}/phone`} | PIN: ${cur.phonePin} | Connected: ${getPhoneClientCount()}${C.reset}`);
    redrawPrompt();
    return;
  }

  const pinMatch = line.match(/^pin\s+(\d{4,6})$/i);
  if (pinMatch) {
    updateSettings({ phonePin: pinMatch[1] });
    console.log(`${C.green}[SIGMA] Updated Phone PIN to ${pinMatch[1]}.${C.reset}`);
    redrawPrompt();
    return;
  }

  if (lower === 'clap on' || lower === 'clap off') {
    const enabled = lower === 'clap on';
    updateSettings({ clapWakeEnabled: enabled });
    console.log(`${C.green}[SIGMA] Clap wake ${enabled ? 'enabled' : 'disabled'} (reload Orb to apply).${C.reset}`);
    redrawPrompt();
    return;
  }

  if (/^tts\s+(?:on|off|yes|no|enable|disable|mute|unmute|status)$/i.test(lower)) {
    // Route through handleCommand / server when attached so live Orb/Phone sync via SSE
    if (!serverOwned) {
      const res = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: line, source: 'cli' })
      }).then((r) => r.json()).catch(() => null);
      if (res?.reply) {
        console.log(`${C.green}[SIGMA] ${res.reply}${C.reset}`);
        redrawPrompt();
        return;
      }
    }
    const enabled = /\b(on|yes|enable|unmute)\b/i.test(lower);
    if (/\bstatus\b/i.test(lower)) {
      console.log(`${C.green}[SIGMA] Voice TTS is ${getSettings().ttsEnabled ? 'ON' : 'OFF'}.${C.reset}`);
    } else {
      updateSettings({ ttsEnabled: enabled });
      console.log(`${C.green}[SIGMA] Voice TTS ${enabled ? 'enabled' : 'disabled'}.${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower === 'voice setup') {
    const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));
    const cur = getSettings();
    console.log(`${C.cyan}--- ElevenLabs Voice Setup ---${C.reset}`);
    const vid = await ask(`ElevenLabs Voice ID [${cur.elevenLabsVoiceId || 'none'}]: `);
    const key = await ask(`ElevenLabs API Key [${cur.elevenLabsApiKey ? 'saved' : 'none'}]: `);
    const patch = {};
    if (vid) patch.elevenLabsVoiceId = vid;
    if (key) patch.elevenLabsApiKey = key;
    const saved = updateSettings(patch);
    console.log(`${C.green}[SIGMA] Voice ID: ${saved.elevenLabsVoiceId || 'system'} | ElevenLabs Key: ${saved.elevenLabsApiKey ? 'saved' : 'not set'}.${C.reset}`);
    if (saved.elevenLabsApiKey && saved.elevenLabsVoiceId) {
      const check = await testElevenLabsVoice(saved);
      console.log(check.ok ? `${C.green}[SIGMA] ElevenLabs test OK (${check.bytes} bytes audio).${C.reset}\n` : `${C.yellow}[WARN] ElevenLabs check failed (${check.status}): ${check.error}${C.reset}\n`);
    } else {
      console.log('');
    }
    redrawPrompt();
    return;
  }

  if (lower === 'contacts setup' || lower === 'google contacts setup') {
    const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));
    const cur = getSettings();
    const redirectUri = `http://127.0.0.1:${port}/api/google/contacts/callback`;
    console.log(`${C.cyan}--- Google Contacts OAuth Setup ---${C.reset}`);
    console.log(`${C.dim}Redirect URI to add in Google Cloud Console: ${redirectUri}${C.reset}`);
    console.log(`${C.dim}(Alternative: export Google CSV/vCard from contacts.google.com and run: import contacts <filePath>)${C.reset}`);
    const clientId = await ask(`Google Client ID [${cur.googleClientId ? 'saved' : 'none'}]: `);
    const clientSecret = await ask(`Google Client Secret [${cur.googleClientSecret ? 'saved' : 'none'}]: `);
    const patch = {};
    if (clientId) patch.googleClientId = clientId;
    if (clientSecret) patch.googleClientSecret = clientSecret;
    const saved = updateSettings(patch);
    if (saved.googleClientId && saved.googleClientSecret) {
      const authUrl = `http://127.0.0.1:${port}/api/google/contacts/auth`;
      console.log(`${C.green}[SIGMA] Opening Google sign-in: ${authUrl}${C.reset}`);
      execFile('cmd.exe', ['/c', 'start', '', authUrl], { windowsHide: true }, () => {});
    } else {
      console.log(`${C.yellow}[SIGMA] Client ID and Secret are both needed for OAuth sync.${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower === 'contacts sync' || lower === 'google contacts sync') {
    try {
      const summary = await syncGoogleContacts();
      console.log(`${C.green}[SIGMA] Synced Google Contacts: +${summary.added} new, ${summary.updated} updated (${summary.contactsCount} total).${C.reset}`);
    } catch (err) {
      console.log(`${C.yellow}[ERROR] ${err.message}${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower.startsWith('import contacts ')) {
    const filePath = line.slice(16).trim();
    try {
      const summary = importContactsFromFile(filePath);
      console.log(`${C.green}[SIGMA] Imported ${summary.added} new, ${summary.updated} updated from ${summary.format.toUpperCase()} (${summary.contactsCount} total).${C.reset}`);
    } catch (err) {
      console.log(`${C.yellow}[ERROR] ${err.message}${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower === 'brain setup') {
    const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));
    const cur = getSettings();
    console.log(`${C.cyan}--- Sigma Shared Cloud Brain Setup (Vercel + Private GitHub Gist) ---${C.reset}`);
    console.log(`${C.dim}Create a GitHub Token with "gist" scope at https://github.com/settings/tokens${C.reset}`);
    const token = (await ask(`GitHub Token [${cur.gistToken ? 'keep saved' : 'required'}]: `)) || cur.gistToken;
    const cloudBrainUrl = (await ask(`Vercel Sigma Mobile URL [${cur.cloudBrainUrl || 'optional'}]: `)) || cur.cloudBrainUrl;
    const gistId = (await ask(`Existing Gist ID (leave blank to auto-create private Gist) [${cur.gistId || 'auto'}]: `)) || cur.gistId;
    if (!token) {
      console.log(`${C.yellow}[SIGMA] GitHub Token is required.${C.reset}`);
      redrawPrompt();
      return;
    }
    try {
      const res = await setupCloudBrain({ token, cloudBrainUrl, gistId });
      console.log(`${C.green}[SIGMA] Shared Brain connected! Private Gist ID: ${res.gistId}${C.reset}`);
      console.log(`${C.green}[SIGMA] Uploaded profile (${res.profileName || 'Sivakumar'}) & ${res.contactsCount} contacts.${C.reset}`);
      console.log(`${C.cyan}[NEXT] Add these in Vercel Env Vars (or Sigma Mobile SETUP):${C.reset}`);
      console.log(`  SIGMA_GIST_ID    = ${res.gistId}`);
      console.log(`  SIGMA_GIST_TOKEN = <your-github-token>`);
      console.log(`  SIGMA_PIN        = ${cur.phonePin || '3757'}`);
      console.log(`  GEMINI_API_KEY   = <your-gemini-key>`);
    } catch (err) {
      console.log(`${C.yellow}[ERROR] ${err.message}${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower === 'brain sync') {
    try {
      const pushed = await pushPcDataToCloudBrain();
      await syncCloudBrainOnce({ onCommand: (cmd, ctx) => processAssistantInput(cmd, ctx) });
      console.log(`${C.green}[SIGMA] Shared Brain synced (${pushed.contactsCount} contacts).${C.reset}`);
    } catch (err) {
      console.log(`${C.yellow}[ERROR] ${err.message}${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower === 'brain status') {
    const cur = getSettings();
    console.log(`${C.cyan}[BRAIN] Gist ID: ${cur.gistId || 'not set'} | Token: ${cur.gistToken ? 'saved' : 'not set'} | Vercel URL: ${cur.cloudBrainUrl || 'not set'}${C.reset}`);
    redrawPrompt();
    return;
  }

  if (lower === 'plugins') {
    const items = await listPlugins();
    console.log(`${C.cyan}--- Sigma Plugins (${items.length}) ---${C.reset}`);
    for (const p of items) {
      console.log(`  ${p.enabled ? C.green + '[ON ]' : C.yellow + '[OFF]'} ${p.name.padEnd(16)} ${C.dim}${p.description} (${p.commands.slice(0, 2).join(', ')})${C.reset}`);
    }
    redrawPrompt();
    return;
  }

  if (lower.startsWith('plugin on ') || lower.startsWith('plugin off ')) {
    const enabled = lower.startsWith('plugin on ');
    const query = line.slice(enabled ? 10 : 11).trim();
    const updated = await setPluginEnabled(query, enabled);
    console.log(updated ? `${C.green}[SIGMA] Plugin "${updated.name}" ${updated.enabled ? 'enabled' : 'disabled'}.${C.reset}` : `${C.yellow}[SIGMA] Plugin "${query}" not found.${C.reset}`);
    redrawPrompt();
    return;
  }

  if (lower === 'plugins reload') {
    const items = await loadPlugins(true);
    console.log(`${C.green}[SIGMA] Reloaded ${items.length} plugins.${C.reset}`);
    redrawPrompt();
    return;
  }

  if (lower === 'setup') {
    await runSetupWizard();
    redrawPrompt();
    return;
  }

  if (lower === 'exit' || lower === 'quit') {
    if (serverOwned) {
      triggerSigmaShutdown();
      return;
    }
    await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST' }).catch(() => {});
    process.exit(0);
  }

  try {
    const sendHttpCmd = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: line, source: 'cli' })
      });
      return res.json();
    };
    let result;
    if (serverOwned) {
      result = await processAssistantInput(line);
    } else {
      try {
        result = await sendHttpCmd();
      } catch {
        // Server stopped externally: reclaim port & start server cleanly, or re-attach
        await bootServerOrAttach();
        result = serverOwned ? await processAssistantInput(line) : await sendHttpCmd();
      }
    }
    console.log(`${C.green}[${formatBrainTag(result)}] ${result.reply}${C.reset}`);
    if (result.shutdownSigma) {
      if (serverOwned) triggerSigmaShutdown();
      else setTimeout(() => process.exit(0), 1400);
      return;
    }
  } catch (err) {
    console.log(`${C.yellow}[ERROR] ${err.message}${C.reset}`);
  }
  redrawPrompt();
}

await bootServerOrAttach();
printBanner();

// Start tray icon after CLI has bound port 4242 so CLI owns the server & logs Orb commands
execFile(
  'wscript.exe',
  [path.join(ROOT_DIR, 'scripts', 'sigma-tray.vbs')],
  { windowsHide: true },
  () => {}
);
if (serverOwned) {
  openHudInDesktopBrowser(port, 'orb').catch(() => {});
} else {
  fetch(`http://127.0.0.1:${port}/api/orb/front`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activate: false, topmost: true, ensureOpen: true })
  }).catch(() => {});
}

rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: `${C.cyan}SIGMA> ${C.reset}`
});

rl.on('line', handleLine);
rl.on('close', () => process.exit(0));
rl.prompt();
