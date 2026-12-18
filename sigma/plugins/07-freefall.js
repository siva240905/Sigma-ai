import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT_DIR } from '../lib/storage.js';
import { captureScreenContext } from '../lib/screen.js';
import { createConfirmation } from '../lib/task-monitor.js';
import { askGeminiVisionJson, grantScreenPermission, isScreenAuthorized } from '../lib/actions.js';

const execFileAsync = promisify(execFile);
const INPUT_SCRIPT = path.join(ROOT_DIR, 'scripts', 'freefall_input.py');

const REPEAT_WINDOW_MS = 15000;
const NOTCH_WHEEL = 120; // Windows WHEEL_DELTA per notch
let lastScroll = null; // { at, dy }

async function runInput(payload) {
  const { stdout } = await execFileAsync('python', [INPUT_SCRIPT, JSON.stringify(payload)], {
    timeout: 8000,
    windowsHide: true
  });
  return JSON.parse(String(stdout || '{}').trim() || '{}');
}

function isSensitiveTarget(text) {
  return /\b(delete|remove|trash|erase|pay|buy|checkout|purchase|transfer|submit|send|confirm|password|uninstall)\b/i.test(text);
}

async function locateUiElement(targetDesc, ctx, settings) {
  const winLabel = ctx?.activeWindow?.title
    ? `${ctx.activeWindow.processName ? `[${ctx.activeWindow.processName}] ` : ''}${ctx.activeWindow.title}`
    : 'Windows Desktop';
  const prompt = [
    `Find the UI element matching: "${targetDesc}"`,
    `Active Window: ${winLabel}`,
    ctx.ocrText ? `Visible OCR text:\n${ctx.ocrText.slice(0, 1800)}` : '',
    `Return JSON only: {"found": boolean, "x": number, "y": number, "label": string, "risk": "safe"|"sensitive", "explanation": string}.`,
    `Use normalized coordinates x (0..1000 left-to-right) and y (0..1000 top-to-bottom) pointing at the exact center of the button, link, icon, or input field.`
  ]
    .filter(Boolean)
    .join('\n\n');

  const res = await askGeminiVisionJson(
    {
      imageBase64: ctx.imageBase64,
      mimeType: 'image/jpeg',
      prompt,
      systemText: 'You are a precise UI grounding engine. Return exact 0..1000 normalized screen coordinates in JSON.'
    },
    settings
  );

  if (!res?.found || !Number.isFinite(Number(res.x)) || !Number.isFinite(Number(res.y))) {
    return { found: false, label: targetDesc, explanation: res?.explanation || `Could not locate "${targetDesc}" on screen.` };
  }

  const bounds = ctx.captureBounds || { left: 0, top: 0, width: ctx.width || 1920, height: ctx.height || 1080 };
  const px = Math.round(bounds.left + (Math.max(0, Math.min(1000, Number(res.x))) / 1000) * bounds.width);
  const py = Math.round(bounds.top + (Math.max(0, Math.min(1000, Number(res.y))) / 1000) * bounds.height);
  return {
    found: true,
    x: px,
    y: py,
    label: String(res.label || targetDesc),
    risk: res.risk === 'sensitive' ? 'sensitive' : 'safe',
    explanation: String(res.explanation || '')
  };
}

export default {
  name: 'freefall',
  version: '1.0.0',
  description: 'Freefall Talk-It-Clicks: instant scroll/tab/zoom/hotkey control + visual click/type/guide',
  commands: [
    'scroll down / up',
    'next tab / previous tab',
    'zoom in / zoom out',
    'click <button or link>',
    'type <text>',
    'guide me to <element>'
  ],

  async match(input, { settings, isMobile, taskId, screenAuthorized } = {}) {
    if (isMobile) return null;

    const clean = String(input || '').trim();
    const lower = clean
      .toLowerCase()
      .replace(/^(?:please\s+|can you\s+|could you\s+)+/i, '')
      .replace(/\s+please[.!?]*$/i, '')
      .replace(/[.!?]+$/, '')
      .trim();

    if (!lower) return null;

    // 1. Instant Hotkeys (no LLM call, ~30ms)
    const hotkeyMap = [
      [/^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?next\s+tab$/, 'ctrl+tab', 'Switched to next tab.'],
      [/^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(?:previous|prev)\s+tab$/, 'ctrl+shift+tab', 'Switched to previous tab.'],
      [/^(?:open\s+)?(?:a\s+)?new\s+tab$/, 'ctrl+t', 'Opened a new tab.'],
      [/^close\s+(?:the\s+|this\s+|current\s+)?tab$/, 'ctrl+w', 'Closed current tab.'],
      [/^zoom\s+in$/, 'ctrl+=', 'Zoomed in.'],
      [/^zoom\s+out$/, 'ctrl+-', 'Zoomed out.'],
      [/^(?:go\s+)?back$|^go\s+back\s+a\s+page$/, 'alt+left', 'Navigated back.'],
      [/^go\s+forward$/, 'alt+right', 'Navigated forward.'],
      [/^(?:reload|refresh)(?:\s+(?:the|this)\s+page)?$/, 'ctrl+r', 'Reloaded current page.'],
      [/^(?:find|find\s+(?:on|in)\s+(?:this\s+|the\s+)?page|(?:open|show)\s+(?:the\s+)?find(?:\s+bar)?)$/, 'ctrl+f', 'Opened find bar.'],
      [/^undo$/, 'ctrl+z', 'Undid last action.']
    ];
    for (const [rx, chord, msg] of hotkeyMap) {
      if (rx.test(lower)) {
        await runInput({ action: 'press', chord });
        return { reply: msg, action: 'plugin_freefall_hotkey', verified: true };
      }
    }

    const pressMatch = lower.match(/^press\s+(?:the\s+)?(.+?)(?:\s+keys?)?$/);
    if (pressMatch && !/\b(?:button|link|icon|menu)\b/.test(pressMatch[1])) {
      const chord = pressMatch[1].trim().replace(/\s*\+\s*/g, '+').replace(/\s+/g, '+');
      await runInput({ action: 'press', chord });
      return { reply: `Pressed ${chord}.`, action: 'plugin_freefall_press', verified: true };
    }

    // 2. Instant Scroll & 15s Repeat
    const scrollMatch = lower.match(
      /^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,2})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+(?:little\s+)?bit|a\s+lot|more))?$/
    );
    const pageScrollMatch = lower.match(/^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(half|a|one|two|three|\d{1,2})\s+(?:full\s+|whole\s+)?(?:page|screen)s?$/) ||
      lower.match(/^page\s+(up|down)$/);

    if (scrollMatch || pageScrollMatch) {
      let dir = 'down';
      let notches = 4;
      if (scrollMatch) {
        dir = scrollMatch[1];
        if (scrollMatch[2]) notches = Math.max(1, Math.min(30, Number(scrollMatch[2])));
        else if (scrollMatch[3]?.includes('lot')) notches = 9;
        else if (scrollMatch[3]) notches = 2;
      } else if (pageScrollMatch) {
        dir = pageScrollMatch[1] || 'down';
        const q = pageScrollMatch[2];
        if (q === 'half') notches = 5;
        else if (!q || q === 'a' || q === 'one') notches = 9;
        else if (q === 'two') notches = 18;
        else if (q === 'three') notches = 27;
        else notches = Math.max(1, Math.min(30, Number(q) * 9));
      }
      const dy = (dir === 'up' ? 1 : -1) * notches * NOTCH_WHEEL;
      await runInput({ action: 'scroll', dy });
      lastScroll = { at: Date.now(), dy };
      return { reply: `Scrolled ${dir}.`, action: 'plugin_freefall_scroll', verified: true };
    }

    const repeatMatch = lower.match(/^(again|a little more|another page|one more page|another one)$/);
    if (repeatMatch && lastScroll && Date.now() - lastScroll.at <= REPEAT_WINDOW_MS) {
      const scale = repeatMatch[1].includes('little') ? 0.5 : 1.0;
      const dy = Math.round(lastScroll.dy * scale);
      await runInput({ action: 'scroll', dy });
      lastScroll = { at: Date.now(), dy: lastScroll.dy };
      return { reply: 'Repeated scroll.', action: 'plugin_freefall_repeat', verified: true };
    }

    // 3. Bare Pointer Click (at current cursor)
    const bareClickMatch = lower.match(/^(?:(double|right)[\s-]+)?click(?:\s+(?:here|there))?$/);
    if (bareClickMatch) {
      const mod = bareClickMatch[1];
      const payload = {
        action: 'click',
        button: mod === 'right' ? 'right' : 'left',
        count: mod === 'double' ? 2 : 1
      };
      const pos = await runInput(payload);
      return {
        reply: `${mod ? `${mod} ` : ''}Clicked at (${pos.x}, ${pos.y}).`,
        action: 'plugin_freefall_click',
        verified: true
      };
    }

    // 4. Direct Curved Pointer Moves ("move mouse left/right/up/down", "move cursor to 500 300", "move mouse to center")
    const dirMoveMatch = lower.match(
      /^(?:please\s+)?(?:move|slide|glide)\s+(?:the\s+)?(?:mouse|cursor|pointer)\s+(left|right|up|down|center|middle)(?:\s+(\d+))?$/
    );
    if (dirMoveMatch) {
      const dir = dirMoveMatch[1];
      const delta = Math.max(40, Math.min(800, Number(dirMoveMatch[2] || 240)));
      const cur = await runInput({ action: 'pointer' });
      let tx = Number(cur.x || 960);
      let ty = Number(cur.y || 540);
      if (dir === 'left') tx = Math.max(5, tx - delta);
      else if (dir === 'right') tx = tx + delta;
      else if (dir === 'up') ty = Math.max(5, ty - delta);
      else if (dir === 'down') ty = ty + delta;
      else {
        const ctx = await captureScreenContext({ scope: 'full', includeOcr: false }).catch(() => null);
        tx = Math.round((ctx?.width || 1920) / 2);
        ty = Math.round((ctx?.height || 1080) / 2);
      }
      await runInput({ action: 'move', x: tx, y: ty });
      return {
        reply: `Moved cursor smoothly to (${tx}, ${ty}).`,
        action: 'plugin_freefall_move',
        verified: true
      };
    }

    const coordMoveMatch = lower.match(
      /^(?:please\s+)?(?:move|point)\s+(?:the\s+)?(?:mouse|cursor|pointer)?\s*(?:to|at)?\s*(\d{1,4})[,\s]+(\d{1,4})$/
    );
    if (coordMoveMatch) {
      const tx = Number(coordMoveMatch[1]);
      const ty = Number(coordMoveMatch[2]);
      await runInput({ action: 'move', x: tx, y: ty });
      return {
        reply: `Moved cursor smoothly to (${tx}, ${ty}).`,
        action: 'plugin_freefall_move',
        verified: true
      };
    }

    // 5. Direct Typing (when no target field specified)
    const directTypeMatch = clean.match(/^(?:please\s+)?type\s+["']?(.+?)["']?$/i);
    if (directTypeMatch && !/\s+(?:in|into|on)\s+(?:the\s+|my\s+)?\S+/i.test(directTypeMatch[1])) {
      const textToType = directTypeMatch[1].trim();
      if (textToType && !/^(?:of|is|are|for|a\s+mail|email|message|sms|reply\s+to)\b/i.test(textToType)) {
        await runInput({ action: 'type', text: textToType });
        return { reply: `Typed "${textToType.slice(0, 60)}".`, action: 'plugin_freefall_type', verified: true };
      }
    }

    // 6. Screen-Grounded Click / Type-in-Field / Guide Mode (Curved Human Pointer Motion)
    const guideMatch = clean.match(
      /^(?:please\s+)?(?:guide\s+me\s+to|point(?:\s+(?:at|to|on))?|pointer(?:\s+(?:at|to|on|over))?|(?:move\s+(?:the\s+)?)?(?:cursor|mouse|pointer|crusher|curser)\s+(?:at|to|on|tone|over)|hover(?:\s+(?:at|to|on|over))?|where\s+is|highlight)\s+(.+)$/i
    );
    const clickTypeMatch = clean.match(
      /^(?:please\s+)?(?:(double|right)[\s-]+)?(?:click|tap|press\s+(?:the\s+)?(?:button\s+)?)\s+(.+?)(?:\s+and\s+type\s+(.+))?$/i
    );
    const typeInMatch = clean.match(/^(?:please\s+)?type\s+["']?(.+?)["']?\s+(?:in|into|on)\s+(?:the\s+)?(.+)$/i);

    const isGuide = Boolean(guideMatch);
    let targetDesc = (guideMatch?.[1] || clickTypeMatch?.[2] || typeInMatch?.[2] || '').trim();
    const followType = (clickTypeMatch?.[3] || typeInMatch?.[1] || '').trim();
    const clickButton = clickTypeMatch?.[1] === 'right' ? 'right' : 'left';
    const clickCount = clickTypeMatch?.[1] === 'double' ? 2 : 1;

    if (typeInMatch && !guideMatch && !clickTypeMatch) {
      if (/^(?:of|is|are|for)\b/i.test(followType) && !/^["']/.test(clean.slice(5).trim())) {
        targetDesc = '';
      }
    }

    if (!targetDesc || /^(?:a|an|the)?\s*$/i.test(targetDesc)) return null;

    const executeGrounded = async () => {
      const ctx = await captureScreenContext({ scope: 'full', includeOcr: true });
      const loc = await locateUiElement(targetDesc, ctx, settings);
      if (!loc.found) {
        return { reply: loc.explanation, action: 'plugin_freefall_miss', verified: false };
      }

      if (isGuide) {
        await runInput({ action: 'move', x: loc.x, y: loc.y });
        return {
          reply: `Pointed cursor to "${loc.label}" at (${loc.x}, ${loc.y}). ${loc.explanation}`,
          action: 'plugin_freefall_guide',
          verified: true
        };
      }

      const needsConfirm = loc.risk === 'sensitive' || isSensitiveTarget(`${targetDesc} ${followType}`);
      const performClickAndType = async () => {
        await runInput({ action: 'click', x: loc.x, y: loc.y, button: clickButton, count: clickCount });
        if (followType) {
          await new Promise((r) => setTimeout(r, 140));
          await runInput({ action: 'type', text: followType });
          return {
            reply: `Clicked "${loc.label}" (${loc.x}, ${loc.y}) and typed "${followType.slice(0, 40)}".`,
            action: 'plugin_freefall_click_type',
            verified: true
          };
        }
        return {
          reply: `${clickCount === 2 ? 'Double-clicked' : clickButton === 'right' ? 'Right-clicked' : 'Clicked'} "${loc.label}" at (${loc.x}, ${loc.y}).`,
          action: 'plugin_freefall_click',
          verified: true
        };
      };

      if (needsConfirm) {
        const cfm = createConfirmation({
          taskId,
          kind: 'freefall_safety',
          prompt: `Confirm action: Click "${loc.label}"${followType ? ` and type "${followType}"` : ''}?`,
          execute: performClickAndType
        });
        return {
          reply: `Safety check: Confirm clicking "${loc.label}"? Reply "yes" or "cancel".`,
          action: 'awaiting_confirmation',
          pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
        };
      }

      return performClickAndType();
    };

    if (!isScreenAuthorized(settings, { screenAuthorized })) {
      const cfm = createConfirmation({
        taskId,
        kind: 'screen_permission',
        prompt: `Allow SIGMA Freefall to inspect your screen and locate "${targetDesc}"?`,
        execute: async () => {
          grantScreenPermission({ persist: false });
          return executeGrounded();
        }
      });
      return {
        reply: `Permission needed: Allow SIGMA to see your screen to ${isGuide ? 'locate' : 'click'} "${targetDesc}"? Reply "yes", "always allow", or "cancel".`,
        action: 'awaiting_confirmation',
        pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
      };
    }

    return executeGrounded();
  }
};
