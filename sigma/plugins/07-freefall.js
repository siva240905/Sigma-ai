import { captureScreenContext } from '../lib/screen.js';
import { createConfirmation } from '../lib/task-monitor.js';
import { askGeminiVisionJson, grantScreenPermission, isScreenAuthorized } from '../lib/actions.js';
import { runFreefallInput as runInput, runSigmaPointer } from '../lib/jiwa.js';
import { updateSettings } from '../lib/storage.js';

const REPEAT_WINDOW_MS = 15000;
const NOTCH_WHEEL = 120; // Windows WHEEL_DELTA per notch
let lastScroll = null; // { at, dy }
let sigmaPointerState = { visible: false, pinned: false, hasTarget: false, x: 960, y: 540, movedAt: 0 };

function updateSigmaPointerState(res, { targeted = false } = {}) {
  if (res && typeof res.x === 'number' && typeof res.y === 'number') {
    sigmaPointerState = {
      visible: res.visible !== false,
      pinned: typeof res.pinned === 'boolean' ? res.pinned : sigmaPointerState.pinned,
      hasTarget: targeted ? true : sigmaPointerState.hasTarget,
      x: res.x,
      y: res.y,
      movedAt: Date.now()
    };
  }
}

function isSensitiveTarget(text) {
  return /\b(delete|remove|trash|erase|pay|buy|checkout|purchase|transfer|submit|send|confirm|password|uninstall)\b/i.test(text);
}

function stripCodeFences(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n?```$/);
  return m ? m[1] : s;
}

export function isAutoSolveTypeCommand(text) {
  const s = String(text || '').trim().toLowerCase().replace(/[.!?]+$/, '').trim();
  const stripped = s.replace(/^(?:please|can you|could you|now)\s+/i, '').trim();
  if (/^auto[\s-]+type(?:\s+(?:it|this|that|the\s+(?:answer|solution|code)))?$/.test(stripped)) return true;
  if (/^(?:type|write|paste|enter|put)\s+(?:it|that)(?:\s+(?:in|into|on)\s+.+)?$/.test(stripped)) return true;
  if (
    /^(?:(?:auto[\s-]+)?(?:type|write|enter|fill(?:\s+in)?|paste|put|insert)\s+(?:the\s+|a\s+|that\s+|this\s+)?(?:complete\s+|correct\s+|working\s+|right\s+|optimized\s+|full\s+|exact\s+)?(?:solution|answer|answers|code|program|logic|function|reply)(?:\s+(?:for|to|of)\s+(?:this|the)(?:\s+(?:problem|question|task|exercise|quiz|mail|email|form))?)?(?:\s+(?:in|into|on)\s+.+)?|solve\s+(?:this(?:\s+(?:problem|question|task|code|one))?\s+)?(?:and\s+)?(?:auto[\s-]+)?(?:type|write|fill|paste|enter|put)(?:\s+(?:it|the\s+(?:solution|answer|code))?)?|(?:complete|finish)\s+(?:this\s+)?(?:code|solution|function))$/.test(
      stripped
    )
  ) {
    return true;
  }
  return false;
}

export async function solveAndTypeOnScreen(userCmd, ctx, settings) {
  const winLabel = ctx?.activeWindow?.title
    ? `${ctx.activeWindow.processName ? `[${ctx.activeWindow.processName}] ` : ''}${ctx.activeWindow.title}`
    : 'Windows Desktop';
  const prompt = [
    `User request: "${userCmd}"`,
    `Active Window: ${winLabel}`,
    ctx.ocrText ? `Visible OCR text:\n${ctx.ocrText.slice(0, 2200)}` : '',
    `Inspect the visible problem, question, form, or code editor on the screen.`,
    `Generate the exact, working solution/code/answer to type directly into the visible editor or answer box.`,
    `If a code editor (e.g. LeetCode, HackerRank, VS Code) is visible, match the exact selected language (Java, Python, C++, JS, etc.) and exact starter class/function signature shown on screen, and return the COMPLETE ready-to-compile code in "textToType" with "replaceExisting": true.`,
    `Do NOT wrap "textToType" in markdown code fences (\`\`\`), and do NOT put explanations inside "textToType". Put a short 1-sentence summary in "explanation".`,
    `Return JSON only: {"canSolve": boolean, "editorFound": boolean, "editorX": number, "editorY": number, "editorLabel": string, "replaceExisting": boolean, "language": string, "textToType": string, "explanation": string}.`,
    `Use normalized coordinates editorX (0..1000 left-to-right) and editorY (0..1000 top-to-bottom) pointing inside the editable code area or text input box (NOT on problem text or Run/Submit buttons).`
  ]
    .filter(Boolean)
    .join('\n\n');

  const res = await askGeminiVisionJson(
    {
      imageBase64: ctx.imageBase64,
      mimeType: 'image/jpeg',
      prompt,
      systemText:
        'You are a precise coding & screen-automation assistant. Solve what is visible on screen accurately and return clean raw code/text ready to paste into the target editor.'
    },
    settings
  );

  const cleanText = stripCodeFences(res?.textToType || '').trim();
  if (!res?.canSolve || !cleanText) {
    return {
      ok: false,
      explanation: res?.explanation || 'Could not determine a problem or answer box on screen to type into.'
    };
  }

  let px = null;
  let py = null;
  if (res?.editorFound && Number.isFinite(Number(res.editorX)) && Number.isFinite(Number(res.editorY))) {
    const bounds = ctx.captureBounds || { left: 0, top: 0, width: ctx.width || 1920, height: ctx.height || 1080 };
    px = Math.round(bounds.left + (Math.max(0, Math.min(1000, Number(res.editorX))) / 1000) * bounds.width);
    py = Math.round(bounds.top + (Math.max(0, Math.min(1000, Number(res.editorY))) / 1000) * bounds.height);
  }

  return {
    ok: true,
    x: px,
    y: py,
    editorLabel: String(res?.editorLabel || 'editor'),
    replaceExisting: Boolean(res?.replaceExisting),
    language: String(res?.language || ''),
    textToType: cleanText,
    explanation: String(res?.explanation || '')
  };
}

export async function locateUiElement(targetDesc, ctx, settings) {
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
    'create a pointer for sigma / sigma pointer on / off',
    'scroll down / up',
    'switch tab / previous tab',
    'zoom in / zoom out',
    'click <button or link>',
    'type <text>',
    'cursor on <element> / guide me to <element>'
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

    // 0. SIGMA Second Pointer Overlay (dedicated independent pointer; wakes on command by default)
    const isPinPointer = /^(?:pin|keep)\s+(?:the\s+)?(?:sigma\s+)?(?:pointer|cursor)(?:\s+on|\s+visible)?$/.test(lower);
    if (
      isPinPointer ||
      /^(?:(?:create|add|make|give|spawn|start|enable|show|turn\s+on|open)\s+(?:(?:me|sigma)\s+(?:for\s+)?)?(?:a\s+|an\s+|another\s+|second\s+|new\s+)?(?:sigma\s+)?(?:pointer|cursor)(?:\s+for\s+sigma)?|(?:second|another)\s+(?:sigma\s+)?(?:pointer|cursor)(?:\s+for\s+sigma)?|(?:sigma\s+)?(?:pointer|cursor)\s+(?:on|start|show))$/.test(
        lower
      )
    ) {
      updateSettings({ sigmaPointerEnabled: true });
      const res = await runSigmaPointer({
        op: 'show',
        label: isPinPointer ? 'SIGMA PINNED' : 'SIGMA POINTER',
        pinned: isPinPointer,
        autoHideMs: isPinPointer ? 0 : 2500
      });
      updateSigmaPointerState(res);
      return {
        reply: isPinPointer
          ? `Pinned SIGMA's second pointer on screen at (${sigmaPointerState.x}, ${sigmaPointerState.y}), ${settings.userName}.`
          : `SIGMA pointer is ready, ${settings.userName} — it wakes up automatically when you command SIGMA and hides when idle. Try "cursor on <button>", "click <button>", or "pin sigma pointer".`,
        action: 'plugin_sigma_pointer_on',
        verified: Boolean(res?.ok)
      };
    }

    if (
      /^(?:(?:hide|close|remove|stop|disable|turn\s+off|unpin)\s+(?:the\s+)?(?:sigma\s+)?(?:pointer|cursor)(?:\s+for\s+sigma)?|(?:sigma\s+)?(?:pointer|cursor)\s+(?:off|hide))$/.test(
        lower
      )
    ) {
      updateSettings({ sigmaPointerEnabled: false });
      const res = await runSigmaPointer({ op: 'hide' });
      sigmaPointerState.visible = false;
      sigmaPointerState.pinned = false;
      return {
        reply: `Hid SIGMA's second pointer, ${settings.userName}. Say "sigma pointer on" to re-enable auto-wake anytime.`,
        action: 'plugin_sigma_pointer_off',
        verified: Boolean(res?.ok)
      };
    }

    // 1. Instant Hotkeys (no LLM call, ~30ms)
    const hotkeyMap = [
      [/^(?:(?:go|switch|change|move)\s+(?:to\s+)?(?:the\s+)?next\s+tab|(?:switch|change|next)\s+(?:the\s+)?tab)$/, 'ctrl+tab', 'Switched to next tab.'],
      [/^(?:(?:go|switch|change|move)\s+(?:to\s+)?(?:the\s+)?(?:previous|prev)\s+tab|(?:switch|change)\s+(?:to\s+)?(?:back|previous|prev)\s+tab)$/, 'ctrl+shift+tab', 'Switched to previous tab.'],
      [/^(?:switch|change)\s+(?:to\s+)?(?:the\s+)?(?:other\s+|next\s+|last\s+)?(?:window|app|application)$/, 'alt+tab', 'Switched window.'],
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
      /^scroll(?:\s+(up|down))?(?:\s+(?:by\s+)?(\d{1,2})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+(?:little\s+)?bit|a\s+lot|more))?$/
    );
    const pageScrollMatch = lower.match(/^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(half|a|one|two|three|\d{1,2})\s+(?:full\s+|whole\s+)?(?:page|screen)s?$/) ||
      lower.match(/^page\s+(up|down)$/);

    if (scrollMatch || pageScrollMatch) {
      let dir = 'down';
      let notches = 4;
      if (scrollMatch) {
        dir = scrollMatch[1] || 'down';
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

    // 3. Bare Pointer Click (at SIGMA pointer when active/requested, or OS cursor)
    const bareClickMatch = lower.match(
      /^(?:(double|right)[\s-]+)?(?:(?:sigma\s+)?click(?:\s+(?:with\s+sigma|here|there))?|click\s+(?:with\s+sigma|there))$/
    );
    if (bareClickMatch) {
      const mod = bareClickMatch[1];
      const useSigmaPtr =
        /\b(?:sigma|there)\b/.test(lower) ||
        (sigmaPointerState.hasTarget && Date.now() - sigmaPointerState.movedAt < 25000);
      const payload = {
        action: 'click',
        button: mod === 'right' ? 'right' : 'left',
        count: mod === 'double' ? 2 : 1,
        ...(useSigmaPtr ? { x: sigmaPointerState.x, y: sigmaPointerState.y, restore_cursor: true } : {})
      };
      const pos = await runInput(payload);
      await runSigmaPointer({
        op: 'ripple',
        x: pos.x,
        y: pos.y,
        label: `${mod ? mod.toUpperCase() + ' ' : ''}CLICKED`,
        autoHideMs: 1800
      }).catch(() => {});
      return {
        reply: `${mod ? `${mod} ` : ''}Clicked${useSigmaPtr ? ' with SIGMA pointer' : ''} at (${pos.x}, ${pos.y}).`,
        action: 'plugin_freefall_click',
        verified: true
      };
    }

    // 4. Direct Curved Pointer Moves ("move sigma pointer left/right", "move mouse left/right", "move cursor to 500 300")
    const dirMoveMatch = lower.match(
      /^(?:please\s+)?(?:move|slide|glide)\s+(?:the\s+)?(sigma\s+(?:mouse|cursor|pointer)|mouse|cursor|pointer)\s+(left|right|up|down|center|middle)(?:\s+(\d+))?$/
    );
    if (dirMoveMatch) {
      const noun = dirMoveMatch[1];
      const dir = dirMoveMatch[2];
      const delta = Math.max(40, Math.min(800, Number(dirMoveMatch[3] || 240)));
      const useSigma = noun.includes('sigma') || !noun.includes('mouse');
      if (useSigma) {
        const ptrPayload =
          dir === 'center' || dir === 'middle'
            ? { op: 'move_rel', center: true, label: 'SIGMA', autoHideMs: 2200 }
            : {
                op: 'move_rel',
                dx: dir === 'left' ? -delta : dir === 'right' ? delta : 0,
                dy: dir === 'up' ? -delta : dir === 'down' ? delta : 0,
                label: 'SIGMA',
                autoHideMs: 2200
              };
        const mv = await runSigmaPointer(ptrPayload);
        updateSigmaPointerState(mv, { targeted: true });
        return {
          reply: `Moved SIGMA pointer smoothly to (${mv.x}, ${mv.y}).`,
          action: 'plugin_sigma_pointer_move',
          verified: Boolean(mv?.ok)
        };
      }
      const payload =
        dir === 'center' || dir === 'middle'
          ? { action: 'move_rel', center: true }
          : {
              action: 'move_rel',
              dx: dir === 'left' ? -delta : dir === 'right' ? delta : 0,
              dy: dir === 'up' ? -delta : dir === 'down' ? delta : 0
            };
      const mv = await runInput(payload);
      return {
        reply: `Moved mouse smoothly to (${mv.x}, ${mv.y}).`,
        action: 'plugin_freefall_move',
        verified: Boolean(mv.ok)
      };
    }

    const coordMoveMatch = lower.match(
      /^(?:please\s+)?(?:move|point)\s+(?:the\s+)?(sigma\s+(?:mouse|cursor|pointer)|mouse|cursor|pointer)?\s*(?:to|at)?\s*(\d{1,4})[,\s]+(\d{1,4})$/
    );
    if (coordMoveMatch) {
      const noun = String(coordMoveMatch[1] || '');
      const tx = Number(coordMoveMatch[2]);
      const ty = Number(coordMoveMatch[3]);
      const useSigma = noun.includes('sigma') || !noun.includes('mouse');
      if (useSigma) {
        const mv = await runSigmaPointer({ op: 'move', x: tx, y: ty, label: 'SIGMA', ripple: true, autoHideMs: 2200 });
        updateSigmaPointerState(mv, { targeted: true });
        return {
          reply: `Moved SIGMA pointer smoothly to (${tx}, ${ty}).`,
          action: 'plugin_sigma_pointer_move',
          verified: Boolean(mv?.ok)
        };
      }
      await runInput({ action: 'move', x: tx, y: ty });
      return {
        reply: `Moved mouse smoothly to (${tx}, ${ty}).`,
        action: 'plugin_freefall_move',
        verified: true
      };
    }

    // 5. Auto-Solve & Type Answer / Code Directly on Screen ("type solution for this problem", "type the answer", "solve and type")
    if (isAutoSolveTypeCommand(clean)) {
      const executeAutoSolveType = async () => {
        const ctx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 1920 });
        const solved = await solveAndTypeOnScreen(clean, ctx, settings);
        if (!solved.ok) {
          return { reply: solved.explanation, action: 'plugin_freefall_miss', verified: false };
        }
        if (solved.x !== null && solved.y !== null) {
          const ptr = await runSigmaPointer({
            op: 'move',
            x: solved.x,
            y: solved.y,
            label: `Typing ${solved.language || 'Answer'}`.slice(0, 24),
            ripple: true,
            autoHideMs: 2600
          }).catch(() => null);
          if (ptr?.ok) {
            updateSigmaPointerState(ptr, { targeted: true });
            await new Promise((r) => setTimeout(r, 220));
          }
        }
        await runInput({
          action: 'paste',
          ...(solved.x !== null && solved.y !== null ? { x: solved.x, y: solved.y, restore_cursor: true } : {}),
          replace_all: solved.replaceExisting,
          text: solved.textToType
        });
        const where = solved.x !== null ? ` into ${solved.editorLabel} (${solved.x}, ${solved.y})` : ' into active window';
        const langTag = solved.language ? `${solved.language} ` : '';
        return {
          reply: `Typed the ${langTag}solution${where}, ${settings.userName}. ${solved.explanation}`.trim(),
          action: 'plugin_freefall_auto_solve_type',
          verified: true
        };
      };

      if (!isScreenAuthorized(settings, { screenAuthorized })) {
        const cfm = createConfirmation({
          taskId,
          kind: 'screen_permission',
          prompt: `Allow SIGMA to see your screen and type the solution for "${clean}"?`,
          execute: async () => {
            if (!isScreenAuthorized()) grantScreenPermission({ persist: false });
            return executeAutoSolveType();
          }
        });
        return {
          reply: `Permission needed: Allow SIGMA to see your screen to solve and type this? Reply "yes", "always allow", or "cancel".`,
          action: 'awaiting_confirmation',
          pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
        };
      }

      return executeAutoSolveType();
    }

    // 5b. Direct Literal Typing (when no target field specified and not a solve-request)
    const directTypeMatch = !isAutoSolveTypeCommand(clean) && clean.match(/^(?:please\s+)?type\s+["']?(.+?)["']?$/i);
    if (directTypeMatch && !/\s+(?:in|into|on)\s+(?:the\s+|my\s+)?\S+/i.test(directTypeMatch[1])) {
      const textToType = directTypeMatch[1].trim();
      if (textToType && !/^(?:of|is|are|for|a\s+mail|email|message|sms|reply\s+to)\b/i.test(textToType)) {
        await runInput({ action: 'type', text: textToType });
        return { reply: `Typed "${textToType.slice(0, 60)}".`, action: 'plugin_freefall_type', verified: true };
      }
    }

    // 6. Screen-Grounded Click / Type-in-Field / Guide Mode (Curved SIGMA Second Pointer Motion)
    const guideMatch = clean.match(
      /^(?:please\s+)?(?:guide\s+me\s+to|point(?:\s+(?:at|to|on))?|pointer(?:\s+(?:at|to|on|over))?|sigma\s+(?:pointer|cursor)(?:\s+(?:at|to|on|over))?|(?:move\s+(?:the\s+)?)?(?:sigma\s+)?(?:cursor|mouse|pointer|crusher|curser)\s+(?:at|to|on|tone|over)|hover(?:\s+(?:at|to|on|over))?|where\s+is|highlight)\s+(.+)$/i
    );
    const clickTypeMatch = clean.match(
      /^(?:please\s+)?(?:(double|right)[\s-]+)?(?:sigma\s+)?(?:click|tap|press\s+(?:the\s+)?(?:button\s+)?)\s+(.+?)(?:\s+and\s+type\s+(.+))?$/i
    );
    const typeInMatch = clean.match(/^(?:please\s+)?type\s+["']?(.+?)["']?\s+(?:in|into|on)\s+(?:the\s+)?(.+)$/i);

    const isGuide = Boolean(guideMatch);
    let targetDesc = (guideMatch?.[1] || clickTypeMatch?.[2] || typeInMatch?.[2] || '')
      .trim()
      .replace(/^(?:on|at|to|the)\s+/i, '')
      .trim();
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
      const ctx = await captureScreenContext({ scope: 'full', includeOcr: true, maxWidth: 1920 });
      const loc = await locateUiElement(targetDesc, ctx, settings);
      if (!loc.found) {
        return { reply: loc.explanation, action: 'plugin_freefall_miss', verified: false };
      }

      if (isGuide) {
        const ptr = await runSigmaPointer({
          op: 'move',
          x: loc.x,
          y: loc.y,
          label: loc.label.slice(0, 22),
          ripple: true,
          autoHideMs: 2400
        }).catch(() => null);
        if (ptr?.ok) {
          updateSigmaPointerState(ptr, { targeted: true });
        } else {
          await runInput({ action: 'move', x: loc.x, y: loc.y });
        }
        return {
          reply: `Pointed SIGMA pointer to "${loc.label}" at (${loc.x}, ${loc.y}). ${loc.explanation}`,
          action: 'plugin_freefall_guide',
          verified: true
        };
      }

      const needsConfirm = loc.risk === 'sensitive' || isSensitiveTarget(`${targetDesc} ${followType}`);
      const performClickAndType = async () => {
        const ptr = await runSigmaPointer({
          op: 'move',
          x: loc.x,
          y: loc.y,
          label: `Clicking ${loc.label}`.slice(0, 24),
          ripple: true,
          autoHideMs: 2200
        }).catch(() => null);
        if (ptr?.ok) {
          updateSigmaPointerState(ptr, { targeted: true });
          await new Promise((r) => setTimeout(r, 250));
        }
        await runInput({
          action: 'click',
          x: loc.x,
          y: loc.y,
          button: clickButton,
          count: clickCount,
          restore_cursor: Boolean(ptr?.ok)
        });
        if (followType) {
          await new Promise((r) => setTimeout(r, 140));
          await runInput({ action: 'type', text: followType });
          return {
            reply: `SIGMA clicked "${loc.label}" (${loc.x}, ${loc.y}) and typed "${followType.slice(0, 40)}".`,
            action: 'plugin_freefall_click_type',
            verified: true
          };
        }
        return {
          reply: `${clickCount === 2 ? 'Double-clicked' : clickButton === 'right' ? 'Right-clicked' : 'SIGMA clicked'} "${loc.label}" at (${loc.x}, ${loc.y}).`,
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
          if (!isScreenAuthorized()) grantScreenPermission({ persist: false });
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
