import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT_DIR, findContact, getSettings, updateSettings } from './storage.js';
import { captureScreenContext } from './screen.js';
import { runFreefallInput, runSigmaPointer } from './jiwa.js';
import { completeTask, taskEvents, updateTask } from './task-monitor.js';

const execFileAsync = promisify(execFile);
const WA_CALL_SCRIPT = path.join(ROOT_DIR, 'scripts', 'whatsapp_call.py');

let deps = {
  focusWhatsAppWindow: null,
  isScreenAuthorized: null,
  askGeminiVisionJson: null,
  transcribeAudioWithGemini: null,
  synthesizeSpeechToFile: null,
  speakFallback: null,
  broadcastEvent: null
};

let screeningTimer = null;
let screeningPollBusy = false;
let lastScreenedCallKey = '';
let lastScreenedAt = 0;

export function configureWhatsAppCallDeps(nextDeps = {}) {
  deps = { ...deps, ...nextDeps };
}

export function parseWhatsAppCallCommand(rawInput) {
  const clean = String(rawInput || '').trim();
  const lower = clean.toLowerCase().replace(/[.!?]+$/, '').trim();

  if (
    /^(?:please\s+|can you\s+|could you\s+)?(?:turn\s+on|enable|activate|start)\s+(?:the\s+)?whatsapp\s+call\s+screen(?:ing)?$/i.test(
      lower
    )
  ) {
    return { kind: 'screening_toggle', enable: true };
  }
  if (
    /^(?:please\s+|can you\s+|could you\s+)?(?:turn\s+off|disable|deactivate|stop)\s+(?:the\s+)?whatsapp\s+call\s+screen(?:ing)?$/i.test(
      lower
    )
  ) {
    return { kind: 'screening_toggle', enable: false };
  }
  if (/^(?:whatsapp\s+)?call\s+screen(?:ing)?\s+status$/i.test(lower)) {
    return { kind: 'screening_status' };
  }

  if (/^(?:answer|accept|pick\s+up)\s+(?:the\s+)?(?:whatsapp\s+)?call$/i.test(lower)) {
    return { kind: 'call_control', action: 'answer' };
  }
  if (/^(?:decline|reject|ignore|dismiss)\s+(?:the\s+)?(?:whatsapp\s+)?call$/i.test(lower)) {
    return { kind: 'call_control', action: 'decline' };
  }
  if (/^(?:end|hang\s*up|cut|disconnect)\s+(?:the\s+)?(?:whatsapp\s+)?call$/i.test(lower)) {
    return { kind: 'call_control', action: 'end' };
  }

  // Matches:
  // "call Mummy on WhatsApp and convey the message that I'll be skipping dinner tonight"
  // "call Varun on WhatsApp and tell him I am late"
  // "WhatsApp call Mummy and say good morning"
  // "call Daddy on WhatsApp"
  let m = clean.match(
    /^(?:please\s+|can you\s+|could you\s+)?(?:make\s+a\s+)?(?:call|dial|ring)\s+(?:to\s+)?(.+?)\s+(?:on|via|through|in)\s+whatsapp(?:\s+(.+))?$/i
  );
  if (!m) {
    m = clean.match(
      /^(?:please\s+|can you\s+|could you\s+)?whatsapp\s+(?:voice\s+|audio\s+)?call\s+(?:to\s+)?(.+)$/i
    );
  }
  if (!m) return null;

  let toPart = String(m[1] || '').trim();
  let rest = String(m[2] || '').trim();

  if (!rest) {
    const splitRelay = toPart.match(
      /^(.+?)\s+(?:and\s+(?:convey|tell|say|inform|let\s+(?:him|her|them)\s+know|pass\s+(?:along|on))|to\s+(?:convey|tell|say|inform)|saying|with\s+(?:the\s+)?message)\s+(.+)$/i
    );
    if (splitRelay) {
      toPart = splitRelay[1].trim();
      rest = splitRelay[2].trim();
    }
  } else {
    rest = rest
      .replace(
        /^(?:and\s+(?:convey|tell|say|inform|let\s+(?:him|her|them)\s+know|pass\s+(?:along|on))|to\s+(?:convey|tell|say|inform)|saying|with\s+(?:the\s+)?message)\s+/i,
        ''
      )
      .trim();
  }

  const relayMessage = rest
    .replace(/^(?:the\s+)?message\s*(?:that\s+)?/i, '')
    .replace(/^(?:him|her|them)\s+(?:that\s+)?/i, '')
    .replace(/^that\s+/i, '')
    .replace(/[.!?]+$/, '')
    .trim();

  const recipient = toPart
    .replace(/^(?:my\s+|the\s+)?(?:friend|frnd|colleague|buddy)\s+(?=\S)/i, '')
    .replace(/[.!?]+$/, '')
    .trim();

  if (!recipient) return null;
  return { kind: 'place_call', toQuery: recipient, relayMessage };
}

async function runWhatsAppUia(mode = 'read_state', targetHint = '') {
  const safeHint = String(targetHint || '').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 40);
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
    '$waRootPids = @(Get-Process | Where-Object { $_.ProcessName -match "^WhatsApp" } | ForEach-Object { $_.Id })',
    '$wvPids = @(Get-CimInstance Win32_Process -Filter "Name = \'msedgewebview2.exe\'" | Where-Object { $waRootPids -contains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })',
    '$allWaPids = @($waRootPids + $wvPids | Select-Object -Unique)',
    '$root = [System.Windows.Automation.AutomationElement]::RootElement',
    '$winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)',
    '$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)',
    '$cBtn = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
    '$cTxt = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)',
    '$cHdr = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Header)',
    '$cTit = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TitleBar)',
    '$elemCond = New-Object System.Windows.Automation.OrCondition($cBtn, $cTxt, $cHdr, $cTit)',
    '$texts = New-Object System.Collections.Generic.List[string]',
    '$buttons = New-Object System.Collections.Generic.List[object]',
    '$callWinBounds = $null',
    '$foundWins = 0',
    'foreach ($w in $wins) {',
    '  $wn = [string]$w.Current.Name',
    '  $wp = [int]$w.Current.ProcessId',
    `  $matchTitle = ($wn -match "WhatsApp|Voice call|Video call")${safeHint ? ` -or ($wn -match [regex]::Escape("${safeHint}"))` : ''}`,
    '  if (-not $matchTitle -and ($allWaPids -notcontains $wp)) { continue }',
    '  $foundWins++',
    '  $wrc = $w.Current.BoundingRectangle',
    '  if (-not $wrc.IsEmpty -and ($wn -match "call" -or ($wrc.Width -lt 950 -and $wrc.Height -gt 240 -and $foundWins -gt 1))) {',
    '    $callWinBounds = @([int]$wrc.Left, [int]$wrc.Top, [int]$wrc.Right, [int]$wrc.Bottom)',
    '  }',
    '  $all = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $elemCond)',
    '  $lim = [Math]::Min($all.Count, 220)',
    '  for ($i = 0; $i -lt $lim; $i++) {',
    '    $el = $all.Item($i)',
    '    $nm = ([string]$el.Current.Name).Trim()',
    '    if (-not $nm) { continue }',
    '    $ct = $el.Current.ControlType.ProgrammaticName',
    '    if ($ct -eq "ControlType.Button") {',
    '      $rc = $el.Current.BoundingRectangle',
    '      if (-not $rc.IsEmpty -and $rc.Width -gt 8 -and $rc.Height -gt 8) {',
    '        $buttons.Add(@{ name=$nm; x=[int]($rc.Left + $rc.Width/2); y=[int]($rc.Top + $rc.Height/2); left=[int]$rc.Left; top=[int]$rc.Top; right=[int]$rc.Right; bottom=[int]$rc.Bottom })',
    '      }',
    '    } else {',
    '      if ($nm.Length -le 90) { $texts.Add($nm) }',
    '    }',
    '  }',
    '}',
    `[PSCustomObject]@{ mode='${mode}'; windowCount=$foundWins; callWinBounds=$callWinBounds; texts=@($texts | Select-Object -Unique | Select-Object -First 60); buttons=@($buttons) } | ConvertTo-Json -Compress -Depth 4`
  ].join('; ');

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { timeout: 6500, windowsHide: true }
    );
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
    return {
      windowCount: Number(parsed.windowCount || 0),
      callWinBounds: Array.isArray(parsed.callWinBounds) ? parsed.callWinBounds : null,
      texts: Array.isArray(parsed.texts) ? parsed.texts : [],
      buttons: Array.isArray(parsed.buttons) ? parsed.buttons : []
    };
  } catch {
    return { windowCount: 0, callWinBounds: null, texts: [], buttons: [] };
  }
}

function classifyWhatsAppCallState(uia, extraOcrText = '') {
  const texts = (uia.texts || []).map((t) => String(t));
  const buttons = (uia.buttons || []).map((b) => ({ ...b, name: String(b.name || '') }));
  const btnNames = buttons.map((b) => b.name).join(' | ');
  const combinedText = [texts.join(' | '), String(extraOcrText || '').replace(/\s+/g, ' ').trim()].filter(Boolean).join(' | ');
  // Call timer starts at 00:00 / 00:01.. (strictly not hh:mm AM/PM chat message times)
  const timerMatch = combinedText.match(/(?:^|[\s|])(0\d:[0-5]\d)(?=$|[\s|])(?!\s*(?:am|pm))/i);
  const hasTimer = Boolean(timerMatch);
  const endBtn = buttons.find((b) => /\b(?:end\s*call|leave\s*call|hang\s*up|end)\b/i.test(b.name));
  const hasCallUiControls = Boolean(
    endBtn || /\b(?:mute|unmute|speaker|microphone|turn\s+on\s+video|share\s+screen|add\s+participant)\b/i.test(btnNames)
  );
  const acceptBtn = buttons.find((b) => /\b(?:accept|answer|join)\b/i.test(b.name));
  const declineBtn = buttons.find((b) => /\b(?:decline|reject|ignore)\b/i.test(b.name));
  const isRingingWord = /\b(?:calling|ringing|connecting|dialing|inviting)\b/i.test(combinedText);

  if (/\bincoming\b/i.test(combinedText) || (acceptBtn && declineBtn)) {
    const caller =
      texts.find(
        (t) =>
          t.length >= 2 &&
          !/whatsapp|incoming|voice call|video call|encrypted|accept|answer|decline|reject/i.test(t)
      ) || 'Unknown caller';
    return { status: 'incoming', caller, acceptBtn, declineBtn, hasCallUiControls, texts, buttons };
  }
  if (/\b(?:no answer|declined|call ended|unavailable|busy|missed|couldn't connect|could not connect)\b/i.test(combinedText)) {
    return { status: 'ended', reason: combinedText.slice(0, 140), endBtn, hasCallUiControls, texts, buttons };
  }
  if (hasTimer && !isRingingWord) {
    return { status: 'connected', timer: timerMatch[1], endBtn, hasCallUiControls, texts, buttons };
  }
  if (isRingingWord) {
    return { status: 'ringing', endBtn, hasCallUiControls, texts, buttons };
  }
  if (hasCallUiControls || uia.callWinBounds) {
    return { status: 'active_call_ui', endBtn, hasCallUiControls, texts, buttons };
  }
  return { status: uia.windowCount > 0 ? 'idle' : 'closed', endBtn, hasCallUiControls, texts, buttons };
}

async function openContactChatInWhatsApp(toQuery, displayName) {
  if (!deps.focusWhatsAppWindow) throw new Error('WhatsApp window helper not configured');
  const waWin = await deps.focusWhatsAppWindow();
  if (!waWin?.ok) {
    throw new Error('Could not open WhatsApp Desktop window. Ensure WhatsApp is installed and signed in.');
  }
  await new Promise((r) => setTimeout(r, 260));

  await runFreefallInput({ action: 'press', chord: 'ctrl+f' });
  await new Promise((r) => setTimeout(r, 140));
  await runFreefallInput({ action: 'press', chord: 'ctrl+a' });
  await runFreefallInput({ action: 'press', chord: 'bs' });
  await new Promise((r) => setTimeout(r, 80));
  await runFreefallInput({ action: 'paste', text: toQuery });
  await new Promise((r) => setTimeout(r, 900));

  let openedByVision = false;
  const settings = getSettings();
  if (deps.isScreenAuthorized?.(settings) && settings.geminiApiKey && deps.askGeminiVisionJson) {
    try {
      const ctx = await captureScreenContext({ scope: 'active', includeOcr: true });
      if (ctx?.imageBase64) {
        const prompt = [
          `This is WhatsApp Desktop after searching "${toQuery}".`,
          `Locate the TOP matching chat result row in the left Chats list for "${toQuery}" (NOT the search box).`,
          ctx.ocrText ? `Visible OCR:\n${ctx.ocrText.slice(0, 1000)}` : '',
          `Return JSON only: {"found": boolean, "x": number, "y": number}. Normalized 0..1000 coordinates.`
        ].filter(Boolean).join('\n');
        const loc = await deps.askGeminiVisionJson(
          { imageBase64: ctx.imageBase64, mimeType: 'image/jpeg', prompt, systemText: 'Locate WhatsApp search result chat row.' },
          settings
        );
        if (loc?.found && Number.isFinite(Number(loc.x)) && Number.isFinite(Number(loc.y))) {
          const bounds = ctx.captureBounds || { left: 0, top: 0, width: ctx.width || 1920, height: ctx.height || 1080 };
          const px = Math.round(bounds.left + (Math.max(0, Math.min(1000, Number(loc.x))) / 1000) * bounds.width);
          const py = Math.round(bounds.top + (Math.max(0, Math.min(1000, Number(loc.y))) / 1000) * bounds.height);
          await runSigmaPointer({ op: 'move', x: px, y: py, label: `Chat: ${displayName}`.slice(0, 24), ripple: true, autoHideMs: 2000 }).catch(() => {});
          await runFreefallInput({ action: 'click', x: px, y: py, restore_cursor: false });
          openedByVision = true;
        }
      }
    } catch {}
  }
  if (!openedByVision) {
    await runFreefallInput({ action: 'press', chord: 'down' });
    await new Promise((r) => setTimeout(r, 90));
    await runFreefallInput({ action: 'press', chord: 'enter' });
  }
  await new Promise((r) => setTimeout(r, 600));
  return waWin;
}

async function clickVoiceCallButton(waWin, displayName) {
  const settings = getSettings();
  const uia = await runWhatsAppUia('find_voice_call');
  const voiceBtn = uia.buttons.find(
    (b) => /\b(?:voice|audio)\s*call\b/i.test(b.name) && !/\bvideo\b/i.test(b.name)
  );
  if (voiceBtn) {
    await runSigmaPointer({
      op: 'move',
      x: voiceBtn.x,
      y: voiceBtn.y,
      label: `Calling ${displayName}`.slice(0, 24),
      ripple: true,
      autoHideMs: 2200
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    await runFreefallInput({ action: 'click', x: voiceBtn.x, y: voiceBtn.y, restore_cursor: true });
    return { clicked: true, method: 'uia', label: voiceBtn.name };
  }

  if (deps.isScreenAuthorized?.(settings) && settings.geminiApiKey && deps.askGeminiVisionJson) {
    try {
      const ctx = await captureScreenContext({ scope: 'active', includeOcr: false });
      if (ctx?.imageBase64) {
        const loc = await deps.askGeminiVisionJson(
          {
            imageBase64: ctx.imageBase64,
            mimeType: 'image/jpeg',
            prompt:
              'Locate ONLY the telephone/audio Voice Call icon button in the top-right header bar of the active WhatsApp chat (NOT the video camera icon and NOT the search icon). Return JSON only: {"found": boolean, "x": number, "y": number} normalized 0..1000.',
            systemText: 'Find the WhatsApp audio call button coordinates.'
          },
          settings
        );
        if (loc?.found && Number.isFinite(Number(loc.x)) && Number.isFinite(Number(loc.y))) {
          const bounds = ctx.captureBounds || { left: 0, top: 0, width: ctx.width || 1920, height: ctx.height || 1080 };
          const px = Math.round(bounds.left + (Math.max(0, Math.min(1000, Number(loc.x))) / 1000) * bounds.width);
          const py = Math.round(bounds.top + (Math.max(0, Math.min(1000, Number(loc.y))) / 1000) * bounds.height);
          await runSigmaPointer({ op: 'move', x: px, y: py, label: `Calling ${displayName}`.slice(0, 24), ripple: true, autoHideMs: 2200 }).catch(() => {});
          await runFreefallInput({ action: 'click', x: px, y: py, restore_cursor: true });
          return { clicked: true, method: 'vision' };
        }
      }
    } catch {}
  }

  if (Array.isArray(waWin?.bounds) && waWin.bounds.length === 4) {
    const [wl, wt, wr, wb] = waWin.bounds;
    if (wr - wl > 360 && wb - wt > 200) {
      const px = Math.round(wr - 96);
      const py = Math.round(wt + 62);
      await runSigmaPointer({ op: 'move', x: px, y: py, label: `Calling ${displayName}`.slice(0, 24), ripple: true, autoHideMs: 2200 }).catch(() => {});
      await runFreefallInput({ action: 'click', x: px, y: py, restore_cursor: true });
      return { clicked: true, method: 'geometry' };
    }
  }
  return { clicked: false };
}

export function buildRelaySpeech({ displayName, userName, relayMessage }) {
  const cleanMsg = String(relayMessage || '').trim().replace(/[.!?]+$/, '');
  const who = String(userName || 'the user').trim();
  const target = String(displayName || 'there').trim();
  if (!cleanMsg) {
    return `Hello ${target}, this is Sigma, ${who}'s assistant calling on ${who}'s behalf.`;
  }
  const normalized = cleanMsg
    .replace(/\bI'll\b/gi, 'he will')
    .replace(/\bI am\b/gi, 'he is')
    .replace(/\bI'm\b/gi, 'he is')
    .replace(/\bI will\b/gi, 'he will')
    .replace(/\bI\b/g, 'he')
    .replace(/\bmy\b/gi, 'his');
  return `Hello ${target}, this is Sigma, ${who}'s assistant. I'm just calling to let you know on ${who}'s behalf that ${normalized}.`;
}

async function runWhatsAppPython(args, timeoutMs = 45000) {
  try {
    return await execFileAsync('python', [WA_CALL_SCRIPT, ...args], { timeout: timeoutMs, windowsHide: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return execFileAsync('py', ['-3', WA_CALL_SCRIPT, ...args], { timeout: timeoutMs, windowsHide: true });
    }
    throw err;
  }
}

async function speakTextIntoCall(text) {
  const settings = getSettings();
  if (deps.synthesizeSpeechToFile) {
    let audioPath = null;
    try {
      audioPath = await deps.synthesizeSpeechToFile(text, settings.voiceName || '');
      if (audioPath && fs.existsSync(audioPath)) {
        const { stdout } = await runWhatsAppPython(['--mode', 'speak_wav', '--wav', audioPath], 45000);
        const res = JSON.parse(String(stdout || '{}').trim() || '{}');
        if (res.ok) return true;
      }
    } catch {} finally {
      if (audioPath) {
        try { fs.unlinkSync(audioPath); } catch {}
      }
    }
  }
  if (deps.speakFallback) {
    return deps.speakFallback(text, settings.voiceName || '');
  }
  return false;
}

async function listenForCallReply(timeoutSec = 7.5) {
  try {
    const { stdout } = await runWhatsAppPython(
      ['--mode', 'listen_reply', '--timeout', String(timeoutSec)],
      Math.round((timeoutSec + 10) * 1000)
    );
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
    if (parsed.transcript) {
      return { heard: true, transcript: parsed.transcript };
    }
    if (parsed.heard && parsed.audioBase64 && deps.transcribeAudioWithGemini) {
      const tx = await deps.transcribeAudioWithGemini(parsed.audioBase64, 'audio/wav').catch(() => '');
      return { heard: Boolean(tx), transcript: String(tx || '').trim() };
    }
    return { heard: Boolean(parsed.heard), transcript: '' };
  } catch {
    return { heard: false, transcript: '' };
  }
}

export async function hangUpWhatsAppCall(targetHint = '') {
  const uia = await runWhatsAppUia('find_end_call', targetHint);
  const classified = classifyWhatsAppCallState(uia);
  if (classified.endBtn) {
    await runSigmaPointer({
      op: 'move',
      x: classified.endBtn.x,
      y: classified.endBtn.y,
      label: 'Ending call',
      ripple: true,
      autoHideMs: 1800
    }).catch(() => {});
    await runFreefallInput({ action: 'click', x: classified.endBtn.x, y: classified.endBtn.y, restore_cursor: true });
    return { ok: true, ended: true };
  }
  if (Array.isArray(uia.callWinBounds) && uia.callWinBounds.length === 4) {
    const [cl, ct, cr, cb] = uia.callWinBounds;
    if (cr - cl > 180 && cb - ct > 180) {
      const px = Math.round((cl + cr) / 2);
      const py = Math.round(cb - 44);
      await runSigmaPointer({ op: 'move', x: px, y: py, label: 'Ending call', ripple: true, autoHideMs: 1600 }).catch(() => {});
      await runFreefallInput({ action: 'click', x: px, y: py, restore_cursor: true });
      return { ok: true, ended: true };
    }
  }
  return { ok: false, ended: false };
}

export async function handleWhatsAppCallControl(action) {
  const uia = await runWhatsAppUia('call_control');
  const state = classifyWhatsAppCallState(uia);
  if (action === 'answer' && state.acceptBtn) {
    await runFreefallInput({ action: 'click', x: state.acceptBtn.x, y: state.acceptBtn.y, restore_cursor: true });
    return { ok: true, reply: 'Answered the incoming WhatsApp call.' };
  }
  if (action === 'decline' && state.declineBtn) {
    await runFreefallInput({ action: 'click', x: state.declineBtn.x, y: state.declineBtn.y, restore_cursor: true });
    return { ok: true, reply: 'Declined the incoming WhatsApp call.' };
  }
  if (action === 'end' && state.endBtn) {
    await runFreefallInput({ action: 'click', x: state.endBtn.x, y: state.endBtn.y, restore_cursor: true });
    return { ok: true, reply: 'Ended the WhatsApp call.' };
  }
  return { ok: false, reply: `No active WhatsApp ${action} button was found on screen.` };
}

export async function executeWhatsAppAiCall({ toQuery, relayMessage = '', isMobile = false, taskId = null } = {}) {
  const settings = getSettings();
  const cleanTo = String(toQuery || '').trim().replace(/^(?:my\s+|the\s+)/i, '').replace(/[.!?]+$/, '');
  const contact = findContact(cleanTo);
  const contactCleanName = String(contact?.name || '')
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')
    .trim();
  const displayName = contactCleanName || cleanTo || 'contact';
  const searchQuery = cleanTo || contactCleanName || displayName;

  if (isMobile) {
    const rawDigits = (contact?.phone || cleanTo).replace(/[^\d]/g, '');
    const url = rawDigits.length >= 7 ? `https://wa.me/${rawDigits}` : 'https://wa.me/';
    return {
      reply: `Opening WhatsApp on your phone to call ${displayName}, ${settings.userName}.`,
      action: 'whatsapp_mobile_call',
      phoneAction: { type: 'open_url', label: `WhatsApp ${displayName}`, url, androidPackage: 'com.whatsapp' },
      verified: true
    };
  }

  // Step 1: Open chat and click Voice Call button
  if (taskId) updateTask(taskId, { status: 'Working', progress: 22, currentAction: `Opening WhatsApp & calling ${displayName}...` });
  const waWin = await openContactChatInWhatsApp(searchQuery, displayName);
  const callClick = await clickVoiceCallButton(waWin, displayName);
  if (!callClick.clicked) {
    return {
      reply: `Opened ${displayName}'s WhatsApp chat, but could not locate the Voice Call button automatically, ${settings.userName}.`,
      action: 'whatsapp_call_button_miss',
      verified: false
    };
  }

  // Step 2: Wait for recipient to answer (UIA + active-window OCR dual monitoring)
  if (taskId) updateTask(taskId, { status: 'Working', progress: 45, currentAction: `Ringing ${displayName} on WhatsApp...` });
  let connected = false;
  let endReason = '';
  const ringStartedAt = Date.now();
  let sawRingingUi = false;
  let quietActiveUiStreak = 0;

  while (Date.now() - ringStartedAt < 42000) {
    await new Promise((r) => setTimeout(r, 850));
    const [uia, screenCtx] = await Promise.all([
      runWhatsAppUia('poll_call', displayName),
      captureScreenContext({ scope: 'active', includeOcr: true }).catch(() => null)
    ]);
    const ocrText = String(screenCtx?.ocrText || '');
    const st = classifyWhatsAppCallState(uia, ocrText);
    console.log('[WhatsApp Call] Poll:', {
      status: st.status,
      timer: st.timer || '',
      hasControls: st.hasCallUiControls,
      callWinBounds: uia.callWinBounds,
      texts: st.texts.slice(0, 6),
      ocr: ocrText.replace(/\s+/g, ' ').trim().slice(0, 90)
    });

    if (st.status === 'connected') {
      connected = true;
      break;
    }
    if (st.status === 'ringing') {
      sawRingingUi = true;
      quietActiveUiStreak = 0;
      continue;
    }
    if (st.status === 'ended') {
      endReason = 'Call was declined or unanswered.';
      break;
    }
    if (st.status === 'active_call_ui') {
      if (sawRingingUi) {
        quietActiveUiStreak += 1;
        if (quietActiveUiStreak >= 2) {
          connected = true;
          break;
        }
      }
      continue;
    }
    if (sawRingingUi && st.status === 'idle') {
      endReason = 'Call window closed before answering.';
      break;
    }
  }

  if (!connected) {
    await hangUpWhatsAppCall(displayName).catch(() => {});
    return {
      reply: `WhatsApp call to ${displayName} did not connect (${endReason || 'no answer within 42s'}), ${settings.userName}.`,
      action: 'whatsapp_call_no_answer',
      verified: false
    };
  }

  // Small settle delay so recipient audio channel opens cleanly
  await new Promise((r) => setTimeout(r, 650));

  // Step 3: Speak AI relay message directly into the call
  const spokenMsg = buildRelaySpeech({
    displayName,
    userName: settings.userName,
    relayMessage
  });
  if (taskId) updateTask(taskId, { status: 'Working', progress: 70, currentAction: `Speaking message to ${displayName}...` });
  await speakTextIntoCall(spokenMsg);

  // Step 4: Listen for recipient's reply
  let replyText = '';
  if (relayMessage) {
    if (taskId) updateTask(taskId, { status: 'Working', progress: 85, currentAction: `Listening for ${displayName}'s reply...` });
    const heard = await listenForCallReply(7.5);
    replyText = heard.transcript || '';
    if (heard.heard) {
      await speakTextIntoCall('Very well, thank you.');
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  // Step 5: End the call cleanly & report
  if (taskId) updateTask(taskId, { status: 'Working', progress: 96, currentAction: 'Ending WhatsApp call...' });
  await hangUpWhatsAppCall(displayName).catch(() => {});

  const summary = relayMessage
    ? `Message relayed to ${displayName}, ${settings.userName}.${replyText ? ` ${displayName} replied: "${replyText}".` : ''}`
    : `Completed WhatsApp call with ${displayName}, ${settings.userName}.`;

  if (taskId) {
    completeTask(taskId, { reply: summary, verified: true, currentAction: 'Message relayed' });
  }
  return {
    reply: summary,
    action: 'whatsapp_call_relayed',
    verified: true
  };
}

export function startWhatsAppCallScreening() {
  if (screeningTimer) return true;
  screeningTimer = setInterval(async () => {
    if (screeningPollBusy) return;
    const settings = getSettings();
    if (!settings.whatsappCallScreeningEnabled) {
      stopWhatsAppCallScreening();
      return;
    }
    screeningPollBusy = true;
    try {
      const uia = await runWhatsAppUia('screen_poll');
      const st = classifyWhatsAppCallState(uia);
      if (st.status === 'incoming') {
        const key = `${st.caller}`.toLowerCase();
        if (key !== lastScreenedCallKey || Date.now() - lastScreenedAt > 18000) {
          lastScreenedCallKey = key;
          lastScreenedAt = Date.now();
          const msg = `Incoming WhatsApp call from ${st.caller}. Say "answer call" or "decline call".`;
          deps.broadcastEvent?.('whatsapp_screen', {
            caller: st.caller,
            message: msg,
            timestamp: Date.now()
          });
          taskEvents.emit('status', {
            status: 'Working',
            currentAction: msg,
            activeCount: 1,
            timestamp: Date.now()
          });
          if (settings.ttsEnabled && deps.speakFallback) {
            deps.speakFallback(msg, settings.voiceName || '').catch(() => {});
          }
        }
      }
    } catch {} finally {
      screeningPollBusy = false;
    }
  }, 1800);
  screeningTimer.unref?.();
  return true;
}

export function stopWhatsAppCallScreening() {
  if (screeningTimer) {
    clearInterval(screeningTimer);
    screeningTimer = null;
  }
  lastScreenedCallKey = '';
}

export function getWhatsAppScreeningStatus() {
  return {
    enabled: Boolean(getSettings().whatsappCallScreeningEnabled),
    running: Boolean(screeningTimer)
  };
}

export function setWhatsAppScreeningEnabled(enabled) {
  updateSettings({ whatsappCallScreeningEnabled: Boolean(enabled) });
  if (enabled) startWhatsAppCallScreening();
  else stopWhatsAppCallScreening();
  return getWhatsAppScreeningStatus();
}
