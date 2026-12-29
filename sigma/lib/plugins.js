import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getSettings, ROOT_DIR, updateSettings } from './storage.js';

export const PLUGINS_DIR = path.join(ROOT_DIR, 'plugins');

let loadedPlugins = [];
let lastSignature = '';

export function getLoadedPluginCount() {
  return loadedPlugins.length;
}

export async function loadPlugins(force = false) {
  if (!fs.existsSync(PLUGINS_DIR)) {
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  }
  const files = fs
    .readdirSync(PLUGINS_DIR)
    .filter((f) => f.endsWith('.js') && !f.startsWith('_'))
    .sort();

  const fileMtimes = files.map((file) => {
    const fullPath = path.join(PLUGINS_DIR, file);
    const mtime = Math.trunc(fs.statSync(fullPath).mtimeMs);
    return { file, fullPath, mtime };
  });
  const signature = fileMtimes.map((f) => `${f.file}:${f.mtime}`).join('|');
  if (!force && signature === lastSignature) return loadedPlugins;

  const next = [];
  for (const { file, fullPath, mtime } of fileMtimes) {
    try {
      const url = `${pathToFileURL(fullPath).href}?t=${mtime}`;
      const mod = await import(url);
      const plugin = mod.default || mod.plugin || mod;
      if (plugin && typeof plugin.match === 'function') {
        next.push({
          name: String(plugin.name || file.replace(/^\d+-|\.js$/g, '')).trim(),
          version: String(plugin.version || '1.0.0'),
          description: String(plugin.description || ''),
          commands: Array.isArray(plugin.commands) ? plugin.commands : [],
          file,
          match: plugin.match
        });
      }
    } catch (err) {
      console.error(`[Plugin Load Error] ${file}: ${err.message}`);
    }
  }
  loadedPlugins = next;
  lastSignature = signature;
  return loadedPlugins;
}

export async function listPlugins() {
  const plugins = await loadPlugins();
  const disabled = new Set((getSettings().disabledPlugins || []).map((n) => String(n).toLowerCase()));
  return plugins.map((p) => ({
    name: p.name,
    version: p.version,
    description: p.description,
    commands: p.commands,
    file: p.file,
    enabled: !disabled.has(p.name.toLowerCase())
  }));
}

export async function setPluginEnabled(nameQuery, enabled) {
  const plugins = await loadPlugins();
  const q = String(nameQuery || '').trim().toLowerCase();
  const match = plugins.find(
    (p) => p.name.toLowerCase() === q || p.file.toLowerCase() === q || p.name.toLowerCase().includes(q)
  );
  if (!match) return null;

  const current = new Set((getSettings().disabledPlugins || []).map((n) => String(n).toLowerCase()));
  if (enabled) current.delete(match.name.toLowerCase());
  else current.add(match.name.toLowerCase());
  updateSettings({ disabledPlugins: [...current] });
  return { ...match, enabled };
}

export async function runPluginMatch(input, context = {}) {
  const plugins = await loadPlugins();
  const disabled = new Set((getSettings().disabledPlugins || []).map((n) => String(n).toLowerCase()));
  for (const plugin of plugins) {
    if (disabled.has(plugin.name.toLowerCase())) continue;
    try {
      const res = await plugin.match(input, context);
      if (res && res.reply) {
        return { ...res, plugin: plugin.name };
      }
    } catch (err) {
      return { reply: `Plugin "${plugin.name}" error: ${err.message}`, action: 'plugin_error', plugin: plugin.name };
    }
  }
  return null;
}
