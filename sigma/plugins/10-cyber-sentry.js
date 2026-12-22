import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runShellCommand } from '../lib/actions.js';
import { DATA_DIR, ROOT_DIR } from '../lib/storage.js';
import { readDataJson, runPythonScript, userNameOf, writeDataJson } from '../lib/ultron-utils.js';

const execFileAsync = promisify(execFile);
const VISION_SCRIPT = path.join(ROOT_DIR, 'scripts', 'ultron_vision.py');
const SENTRY_FILE = 'sentry_state.json';

function probeTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

function inspectTlsCertificate(host, port = 443) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host, port, servername: host, rejectUnauthorized: false, timeout: 5000 },
      () => {
        const cert = socket.getPeerCertificate();
        const authorized = socket.authorized;
        socket.end();
        resolve({ cert, authorized });
      }
    );
    socket.on('error', reject);
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error('TLS inspection timed out'));
    });
  });
}

/**
 * Ultron Cyber Sentry: Network/Port Audit, DNS/SSL Check, Defender/Firewall Audit & Webcam Face ID.
 */
export default {
  name: 'cyber-sentry',
  version: '1.0.0',
  description: 'Ultron Cyber Sentry: open-port audit, DNS/SSL inspection, Windows security check, and OpenCV Webcam Biometric Face ID.',
  commands: [
    'network audit',
    'check port 4242',
    'dns lookup github.com',
    'check ssl github.com',
    'security audit',
    'enroll face',
    'verify face',
    'webcam snap',
    'sentry mode on'
  ],

  async match(input, context = {}) {
    const clean = String(input || '')
      .trim()
      .replace(/^(?:hey\s+sigma|sigma|please|can\s+you|could\s+you)\s+/i, '')
      .replace(/[.!?]+$/, '')
      .trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Network / Open Ports Auditor
    if (/^(?:network\s+audit|scan\s+(?:open\s+)?ports|open\s+ports|listening\s+ports|active\s+connections)$/i.test(lower)) {
      const ps = `Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -First 15 LocalAddress,LocalPort,OwningProcess | ForEach-Object { $p=(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName; "$($_.LocalPort):$p" }`;
      const out = await runShellCommand(ps);
      let ports = [...new Set((out.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
      if (!ports.length) {
        const netOut = await execFileAsync('netstat', ['-ano'], { timeout: 6000, windowsHide: true }).catch(() => ({ stdout: '' }));
        ports = [...new Set(
          String(netOut.stdout || '')
            .split(/\r?\n/)
            .filter((l) => /\bLISTENING\b/i.test(l))
            .map((l) => {
              const parts = l.trim().split(/\s+/);
              const addr = parts[1] || '';
              const pid = parts[parts.length - 1] || '';
              const port = addr.split(':').pop();
              return port ? `${port} (PID ${pid})` : '';
            })
            .filter(Boolean)
        )];
      }
      return {
        reply: ports.length
          ? `Network audit — top listening TCP ports: ${ports.slice(0, 12).join(', ')}.`
          : `No listening TCP ports detected, ${userName}.`,
        action: 'network_audit',
        verified: ports.length > 0
      };
    }

    const checkPortMatch = clean.match(/^check\s+port\s+(\d{1,5})(?:\s+on\s+([a-z0-9.-]+))?$/i);
    if (checkPortMatch) {
      const port = Number(checkPortMatch[1]);
      const host = checkPortMatch[2] || '127.0.0.1';
      if (port < 1 || port > 65535) return { reply: 'Port must be between 1 and 65535.', action: 'error' };
      const open = await probeTcpPort(host, port);
      return {
        reply: `Port ${port} on ${host} is ${open ? 'OPEN (reachable)' : 'CLOSED / filtered'}, ${userName}.`,
        action: 'port_probe',
        verified: true
      };
    }

    // 2. DNS Lookup & Ping
    const dnsMatch = clean.match(/^(?:dns\s+lookup|resolve\s+dns|nslookup)\s+([a-z0-9.-]+)$/i);
    if (dnsMatch) {
      const host = dnsMatch[1].trim();
      try {
        const [v4, mx] = await Promise.all([
          dns.resolve4(host).catch(() => []),
          dns.resolveMx(host).catch(() => [])
        ]);
        return {
          reply: `DNS for ${host}: A=[${v4.join(', ') || 'none'}]${mx.length ? `, MX=[${mx.slice(0, 3).map((m) => m.exchange).join(', ')}]` : ''}.`,
          action: 'dns_lookup',
          verified: true
        };
      } catch (err) {
        return { reply: `DNS lookup failed for ${host}: ${err.message}`, action: 'error' };
      }
    }

    const pingMatch = clean.match(/^ping\s+(?:host\s+)?([a-z0-9.-]+)$/i);
    if (pingMatch) {
      const host = pingMatch[1].trim();
      try {
        const { stdout } = await execFileAsync('ping', ['-n', '2', host], { timeout: 6000, windowsHide: true });
        const avgMatch = stdout.match(/Average\s*=\s*(\d+ms)/i) || stdout.match(/time[=<](\d+ms)/i);
        return {
          reply: `Ping ${host}: ${avgMatch ? `latency ${avgMatch[1]}` : 'reachable'}.`,
          action: 'ping_host',
          verified: true
        };
      } catch {
        return { reply: `Ping to ${host} failed or timed out, ${userName}.`, action: 'ping_host' };
      }
    }

    // 3. SSL Certificate Inspection
    const sslMatch = clean.match(/^(?:check\s+ssl|ssl\s+(?:expiry|cert|status))\s+(?:https?:\/\/)?([a-z0-9.-]+)(?::(\d+))?$/i);
    if (sslMatch) {
      const host = sslMatch[1].trim();
      const port = Number(sslMatch[2] || 443);
      try {
        const { cert, authorized } = await inspectTlsCertificate(host, port);
        const daysLeft = cert?.valid_to
          ? Math.round((Date.parse(cert.valid_to) - Date.now()) / 86400000)
          : null;
        return {
          reply: `SSL for ${host}: ${authorized ? 'trusted' : 'unverified'}, issuer "${cert?.issuer?.O || cert?.issuer?.CN || 'Unknown'}", expires ${cert?.valid_to || 'N/A'}${daysLeft !== null ? ` (${daysLeft} days left)` : ''}.`,
          action: 'ssl_checked',
          verified: true
        };
      } catch (err) {
        return { reply: `SSL check failed for ${host}: ${err.message}`, action: 'error' };
      }
    }

    // 4. Local Security & Firewall / Defender Audit
    if (/^(?:security\s+audit|firewall\s+status|defender\s+status|startup\s+apps)$/i.test(lower)) {
      if (/^startup\s+apps$/i.test(lower)) {
        const ps = `Get-CimInstance Win32_StartupCommand -ErrorAction SilentlyContinue | Select-Object -First 10 Name,Location | ForEach-Object { $_.Name }`;
        const out = await runShellCommand(ps);
        const apps = (out.stdout || '').split(/\r?\n/).filter(Boolean);
        return {
          reply: apps.length ? `Startup programs: ${apps.join(', ')}.` : `No startup entries detected, ${userName}.`,
          action: 'startup_apps',
          verified: true
        };
      }
      const ps = `$fw=(Get-NetFirewallProfile -ErrorAction SilentlyContinue | Where-Object {$_.Enabled -eq 'True'} | Measure-Object).Count; $mp=Get-MpComputerStatus -ErrorAction SilentlyContinue; "FirewallProfiles=$fw|DefenderRTP=$($mp.RealTimeProtectionEnabled)|Antivirus=$($mp.AntivirusEnabled)"`;
      const out = await runShellCommand(ps);
      return {
        reply: `System Security Audit (${userName}): ${out.stdout || 'Firewall & Defender queried'}.`,
        action: 'security_audit',
        verified: Boolean(out.stdout)
      };
    }

    // 5. Webcam Biometric Face ID & Snapshots (via ultron_vision.py)
    if (
      /^(?:(?:face\s+|id\s+)?(?:enroll|register|save)\s+(?:my\s+|the\s+)?(?:face|space|face\s+id|id)|(?:face(?:\s+id)?)\s+(?:enroll|register|save))$/i.test(
        lower
      )
    ) {
      try {
        const { parsed } = await runPythonScript(VISION_SCRIPT, ['enroll', DATA_DIR], { parseJson: true, timeout: 25000 });
        return {
          reply: parsed?.ok
            ? `Biometric Face ID enrolled (${parsed.samples} samples saved), ${userName}.`
            : `Face enrollment failed: ${parsed?.error || 'no webcam/face detected'}.`,
          action: 'face_enroll',
          verified: Boolean(parsed?.ok)
        };
      } catch (err) {
        return { reply: `Biometric module error: ${err.message}`, action: 'error' };
      }
    }

    if (/^(?:verify|check|scan|authenticate)\s+(?:my\s+)?(?:face|space)(?:\s+id)?$|^face\s+(?:id|unlock|verify)$/i.test(lower)) {
      try {
        const { parsed } = await runPythonScript(VISION_SCRIPT, ['verify', DATA_DIR], { parseJson: true, timeout: 25000 });
        if (!parsed?.ok) return { reply: `Face verification failed: ${parsed?.error || 'unknown error'}.`, action: 'error' };
        if (parsed.face_detected === false) {
          return {
            reply: `No face was visible in front of the webcam, ${userName}. Look at the camera and try again.`,
            action: 'face_verify',
            verified: false
          };
        }
        const simPct = Math.round(Number(parsed.similarity ?? parsed.score ?? 0) * 100);
        const thrPct = Math.round(Number(parsed.threshold ?? 0.78) * 100);
        return {
          reply: parsed.matched
            ? `Identity verified (${simPct}% match), welcome back ${userName}.`
            : `Face mismatch (${simPct}% similarity, threshold ${thrPct}%). Intruder alert logged.`,
          action: 'face_verify',
          verified: Boolean(parsed.matched)
        };
      } catch (err) {
        return { reply: `Face verification error: ${err.message}`, action: 'error' };
      }
    }

    if (/^(?:take\s+(?:a\s+)?)?(?:webcam\s+snap|webcam\s+photo|camera\s+snap|camera\s+photo|sentry\s+snapshot|snap\s+webcam)$/i.test(lower)) {
      try {
        const { parsed } = await runPythonScript(VISION_SCRIPT, ['snap', DATA_DIR], { parseJson: true, timeout: 20000 });
        return {
          reply: parsed?.ok
            ? `Webcam snapshot captured cleanly to ${parsed.path}, ${userName}.`
            : `Webcam snapshot failed: ${parsed?.error || 'camera unavailable'}.`,
          action: 'webcam_snap',
          verified: Boolean(parsed?.ok)
        };
      } catch (err) {
        return { reply: `Webcam capture failed: ${err.message}`, action: 'error' };
      }
    }

    if (/^(?:face\s+status|biometric\s+status|check\s+face\s+status)$/i.test(lower)) {
      const { parsed } = await runPythonScript(VISION_SCRIPT, ['status', DATA_DIR], { parseJson: true, timeout: 10000 });
      return {
        reply: parsed?.enrolled
          ? `Face ID is enrolled (${parsed.samples} biometric samples stored).`
          : `No Face ID enrolled yet, ${userName}. Say "enroll face" to capture your profile.`,
        action: 'face_status',
        verified: true
      };
    }

    if (/^(?:clear|reset|delete|remove)\s+(?:my\s+)?face(?:\s+profile|\s+id)?$/i.test(lower)) {
      const { parsed } = await runPythonScript(VISION_SCRIPT, ['clear', DATA_DIR], { parseJson: true, timeout: 10000 });
      return {
        reply: parsed?.ok ? `Cleared saved Face ID profile, ${userName}.` : 'Could not clear Face ID profile.',
        action: 'face_clear',
        verified: Boolean(parsed?.ok)
      };
    }

    // 6. Auto-Sentry State Toggle
    const sentryMatch = clean.match(/^(?:sentry\s+mode|auto\s+sentry)\s+(on|off|status)$/i);
    if (sentryMatch) {
      const mode = sentryMatch[1].toLowerCase();
      const state = readDataJson(SENTRY_FILE, { enabled: false, updatedAt: null });
      if (mode === 'status') {
        return {
          reply: `Auto-Sentry is ${state.enabled ? 'ACTIVE' : 'STANDBY'}${state.updatedAt ? ` (since ${state.updatedAt})` : ''}.`,
          action: 'sentry_status',
          verified: true
        };
      }
      const enabled = mode === 'on';
      writeDataJson(SENTRY_FILE, { enabled, updatedAt: new Date().toISOString() });
      return {
        reply: `Auto-Sentry ${enabled ? 'activated — perimeter biometric & port checks ready' : 'deactivated'}, ${userName}.`,
        action: 'sentry_toggle',
        verified: true
      };
    }

    return null;
  }
};
