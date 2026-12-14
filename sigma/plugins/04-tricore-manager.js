import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../lib/storage.js';

const TRICORE_FILE = path.join(DATA_DIR, 'tricore.json');

function readItems() {
  try {
    if (!fs.existsSync(TRICORE_FILE)) return [];
    const data = JSON.parse(fs.readFileSync(TRICORE_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveItems(items) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TRICORE_FILE, JSON.stringify(items, null, 2), 'utf8');
}

export default {
  name: 'tricore-manager',
  version: '1.0.0',
  description: 'Track TriCore Technologies client deliverables & tasks (Web Dev, UI/UX, Video Editing, Design)',
  commands: ['tricore add <task>', 'tricore list', 'tricore done <number>'],

  async match(input) {
    const clean = input.trim();
    const addMatch = clean.match(/^tricore\s+add\s+(.+)$/i);
    if (addMatch) {
      const items = readItems();
      const item = { id: items.length + 1, title: addMatch[1].trim(), done: false, createdAt: new Date().toISOString() };
      items.push(item);
      saveItems(items);
      return { reply: `TriCore task #${item.id} added: "${item.title}".`, action: 'plugin_tricore_add' };
    }

    if (/^tricore\s+list$/i.test(clean)) {
      const items = readItems();
      if (!items.length) return { reply: 'No TriCore deliverables logged yet. Add one via: tricore add Build cyberpunk hero section', action: 'plugin_tricore_list' };
      const open = items.filter((i) => !i.done);
      const summary = open.length
        ? open.map((i) => `#${i.id} ${i.title}`).join(' | ')
        : 'All TriCore deliverables marked complete!';
      return { reply: `TriCore Technologies (${open.length} open / ${items.length} total): ${summary}`, action: 'plugin_tricore_list' };
    }

    const doneMatch = clean.match(/^tricore\s+done\s+(\d+)$/i);
    if (doneMatch) {
      const id = Number(doneMatch[1]);
      const items = readItems();
      const hit = items.find((i) => i.id === id);
      if (!hit) return { reply: `TriCore task #${id} not found.`, action: 'plugin_tricore_miss' };
      hit.done = true;
      saveItems(items);
      return { reply: `Marked TriCore task #${id} ("${hit.title}") complete!`, action: 'plugin_tricore_done' };
    }

    return null;
  }
};
