import fs from 'node:fs';
import path from 'node:path';
import { runShellCommand } from '../lib/actions.js';
import { runSigmaPointer } from '../lib/jiwa.js';
import { ROOT_DIR } from '../lib/storage.js';
import { runPythonScript, spawnPythonDaemon, userNameOf } from '../lib/ultron-utils.js';

const GESTURE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'ultron_gestures.py');
const SFX_SCRIPT = path.join(ROOT_DIR, 'scripts', 'ultron_sfx.py');

let gestureDaemon = null;

/**
 * Ultron Project Minority Touchless Gestures, Audio Matrix SFX & Wallpaper Customizer.
 */
export default {
  name: 'spatial-audio',
  version: '1.0.0',
  description: 'Ultron Project Minority webcam hand-gesture controls, Audio Matrix procedural sci-fi SFX synthesizer, and desktop wallpaper setter.',
  commands: [
    'start gestures',
    'stop gestures',
    'gesture status',
    'list sound effects',
    'play sfx repulsor',
    'play sfx sonar',
    'set wallpaper C:\\path\\wallpaper.jpg'
  ],

  async match(input, context = {}) {
    const clean = String(input || '')
      .trim()
      .replace(/^(?:hey\s+sigma|sigma|please|can\s+you|could\s+you)\s+/i, '')
      .replace(/[.!?]+$/, '')
      .trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Project Minority Touchless Gestures
    if (
      /^(?:(?:start|enable|activate|turn\s+on)\s+(?:the\s+)?(?:(?:hand\s+)?gestures?|air\s+mouse|sigma\s+mouse|hand\s+mouse)(?:\s+control)?|(?:gesture|air\s+mouse|sigma\s+mouse)(?:\s+control)?\s+on)$/i.test(
        lower
      )
    ) {
      if (gestureDaemon && gestureDaemon.exitCode === null) {
        return { reply: `Touchless hand gesture control is already running, ${userName}.`, action: 'gestures_already_on' };
      }
      const port = Number(context.settings?.port || 4242);
      const proc = spawnPythonDaemon(GESTURE_SCRIPT, [String(port)]);
      gestureDaemon = proc;
      let stdoutBuf = '';
      let stderrBuf = '';
      const startup = await new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        };
        const timer = setTimeout(() => finish({ ok: proc.exitCode === null, timeout: true }), 8000);
        proc.stdout.on('data', (chunk) => {
          const text = chunk.toString();
          stdoutBuf += text;
          for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            try {
              const evt = JSON.parse(line);
              if (evt.ready) finish({ ok: true });
              else if (evt.event && evt.label) {
                runSigmaPointer({
                  op: 'ripple',
                  ...(typeof evt.x === 'number' && typeof evt.y === 'number' ? { x: evt.x, y: evt.y } : {}),
                  label: evt.label,
                  autoHideMs: 2400
                }).catch(() => {});
              }
            } catch {}
          }
        });
        proc.stderr.on('data', (chunk) => { stderrBuf += chunk.toString(); });
        proc.once('exit', (code) => {
          if (gestureDaemon === proc) gestureDaemon = null;
          finish({ ok: false, code });
        });
      });
      if (!startup.ok || proc.exitCode !== null) {
        gestureDaemon = null;
        const reason = stderrBuf.trim() || stdoutBuf.trim() || 'check camera availability';
        return { reply: `Could not start webcam Air Mouse daemon (${reason}).`, action: 'error' };
      }
      runSigmaPointer({ op: 'show', label: 'AIR MOUSE READY', autoHideMs: 2200 }).catch(() => {});
      return {
        reply: `Sigma Air Mouse activated, ${userName}: 1-finger moves cursor, pinch clicks/double-clicks/drags, thumb+middle pinch right-clicks, 2-finger slides scroll or swipe left/right, 3-finger zooms or switches tabs, open palm wakes Sigma (PC lock disabled).`,
        action: 'gestures_started',
        verified: true
      };
    }

    if (
      /^(?:(?:stop|disable|deactivate|turn\s+off)\s+(?:the\s+)?(?:hand\s+|air\s+)?(?:gestures?|mouse)(?:\s+control)?|gesture(?:\s+control)?\s+off)$/i.test(
        lower
      )
    ) {
      if (!gestureDaemon || gestureDaemon.exitCode !== null) {
        gestureDaemon = null;
        return { reply: `Touchless gesture control is not currently active, ${userName}.`, action: 'gestures_already_off' };
      }
      try { gestureDaemon.kill(); } catch {}
      gestureDaemon = null;
      runSigmaPointer({ op: 'hide' }).catch(() => {});
      return { reply: `Stopped Sigma Air Mouse & hand gesture tracking, ${userName}.`, action: 'gestures_stopped', verified: true };
    }

    if (/^(?:check\s+)?gesture(?:\s+control)?\s+status$/i.test(lower)) {
      const running = Boolean(gestureDaemon && gestureDaemon.exitCode === null);
      return {
        reply: `Touchless Gesture Daemon is ${running ? 'ACTIVE' : 'OFF'}.`,
        action: 'gesture_status',
        verified: true
      };
    }

    // 2. Audio Matrix Procedural SFX Synthesizer
    if (/^(?:list|show)\s+(?:sound\s+effects|sfx)$/i.test(lower)) {
      const { parsed } = await runPythonScript(SFX_SCRIPT, ['list'], { parseJson: true, timeout: 8000 });
      const list = parsed?.effects || ['repulsor', 'sonar', 'alarm', 'bass', 'servo', 'glitch', 'boot'];
      return {
        reply: `Audio Matrix SFX effects: ${list.join(', ')}. Say "play sfx <name>".`,
        action: 'sfx_listed',
        verified: true
      };
    }

    const sfxMatch = clean.match(/^(?:play\s+(?:sfx|sound\s+effect)|sfx)\s+([a-z0-9_-]+)$/i);
    if (sfxMatch) {
      const effect = sfxMatch[1].toLowerCase();
      try {
        const { parsed } = await runPythonScript(SFX_SCRIPT, [effect], { parseJson: true, timeout: 10000 });
        return {
          reply: parsed?.ok ? `Played Audio Matrix effect "${parsed.effect}".` : `SFX failed: ${parsed?.error || 'unknown effect'}.`,
          action: 'sfx_played',
          verified: Boolean(parsed?.ok)
        };
      } catch (err) {
        return { reply: `Audio Matrix error: ${err.message}`, action: 'error' };
      }
    }

    // 3. Desktop Wallpaper Changer
    const wallMatch = clean.match(/^(?:set|change)\s+(?:desktop\s+)?wallpaper\s+(?:to\s+)?["']?(.+?)["']?$/i);
    if (wallMatch) {
      const imgPath = path.resolve(wallMatch[1].trim());
      if (!fs.existsSync(imgPath)) return { reply: `Image file not found: ${imgPath}`, action: 'error' };
      const esc = imgPath.replace(/'/g, "''");
      const ps = `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class Wall { [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int SystemParametersInfo(int uAction, int uParam, string lpvParam, int fuWinIni); }'; [Wall]::SystemParametersInfo(20, 0, '${esc}', 3)`;
      await runShellCommand(ps);
      return { reply: `Applied desktop wallpaper ${path.basename(imgPath)}, ${userName}.`, action: 'wallpaper_set', verified: true };
    }

    return null;
  }
};
