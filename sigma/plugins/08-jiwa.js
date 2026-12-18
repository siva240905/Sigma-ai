import { shellExecute } from '../lib/actions.js';
import {
  attachRememberedFileToDialog,
  clearRememberedFile,
  deleteWorkflowDefinition,
  getRememberedFile,
  getUserFolder,
  loadWorkflows,
  parseExtendedShortcut,
  parseWindowCommand,
  pickTaskFileDialog,
  runFreefallInput,
  saveScreenshotToDisk,
  selectTaskFileByName
} from '../lib/jiwa.js';

export default {
  name: 'jiwa',
  version: '1.0.0',
  description: 'Jiwa desktop suite: window snapping, saved screenshots, task file attach, extended shortcuts, folders, and workflows',
  commands: [
    'snap chrome left / vscode right',
    'minimize / maximize / restore <app>',
    'show desktop / switch apps',
    'take screenshot / screenshot to desktop',
    'select file <name> / attach file',
    'reopen closed tab / address bar / find on page / scroll to top',
    'save workflow <name>: <step1> | <step2> / run workflow <name>'
  ],
  async match(input, { isMobile }) {
    if (isMobile) return null;
    const clean = String(input || '').trim();
    const lower = clean.toLowerCase().replace(/[.!?]+$/, '').trim();

    if (/^wait$/i.test(lower)) {
      await new Promise((r) => setTimeout(r, 450));
      return { reply: 'Waited briefly.', action: 'plugin_jiwa_wait', verified: true };
    }

    // 1. User Folders ("open downloads", "open desktop", "open pictures")
    const folderMatch = lower.match(/^(?:open|launch|show)\s+(?:my\s+)?(desktop|downloads|documents|pictures|videos)(?:\s+folder)?$/);
    if (folderMatch) {
      const folderPath = getUserFolder(folderMatch[1]);
      if (folderPath) {
        await shellExecute('explorer.exe', [folderPath]);
        return { reply: `Opened ${folderMatch[1]} folder.`, action: `plugin_jiwa_folder:${folderMatch[1]}`, verified: true };
      }
    }

    // 2. Screenshot to disk & remembered file
    const shotFolder = lower.match(/^(?:take\s+(?:a\s+)?|save\s+(?:a\s+)?)?screenshot(?:\s+(?:to|in|on)\s+(?:my\s+)?(desktop|downloads|pictures|documents))?$/);
    if (shotFolder) {
      const saved = await saveScreenshotToDisk(shotFolder[1] || '');
      return {
        reply: `Saved screenshot ${saved.name} (${saved.path}) and remembered it for "attach file".`,
        action: 'plugin_jiwa_screenshot',
        verified: true
      };
    }

    // 3. Task File Memory (select / choose / attach / current / clear)
    if (/^(?:what(?:'s| is)\s+(?:the\s+)?current\s+file|remembered\s+file|active\s+file|screenshot\s+locat(?:ed|ion)|where\s+is\s+(?:the\s+)?screenshot)$/i.test(lower)) {
      const f = getRememberedFile();
      return {
        reply: f ? `Remembered file: ${f.name} (${f.path}).` : 'No screenshot or file remembered in this session yet. Screenshots save to Pictures\\Sigma.',
        action: 'plugin_jiwa_file_info'
      };
    }
    if (/^(?:clear|forget)\s+(?:the\s+)?(?:remembered\s+|selected\s+)?file$/i.test(lower)) {
      clearRememberedFile();
      return { reply: 'Cleared remembered task file from memory (file kept on disk).', action: 'plugin_jiwa_file_clear' };
    }
    const selMatch = clean.match(/^(?:select|pick|remember)\s+file\s+(.+)$/i);
    if (selMatch) {
      const found = selectTaskFileByName(selMatch[1]);
      if (!found) return { reply: `Could not find "${selMatch[1].trim()}" in Desktop, Downloads, Documents, or Pictures.`, action: 'plugin_jiwa_file_miss', verified: false };
      return { reply: `Selected "${found.name}" (${found.path}). Say "attach file" inside any Open dialog.`, action: 'plugin_jiwa_file_select', verified: true };
    }
    if (/^(?:choose|select|pick)\s+(?:a\s+)?file$/i.test(lower)) {
      const picked = await pickTaskFileDialog();
      if (!picked) return { reply: 'File selection cancelled.', action: 'plugin_jiwa_file_cancel', verified: false };
      return { reply: `Selected "${picked.name}" (${picked.path}). Say "attach file" when ready.`, action: 'plugin_jiwa_file_pick', verified: true };
    }
    if (/^(?:attach\s+(?:the\s+|this\s+)?(?:file|screenshot)|insert\s+(?:the\s+)?(?:file|screenshot))$/i.test(lower)) {
      const res = await attachRememberedFileToDialog();
      if (!res.ok) return { reply: res.error || 'Could not attach file.', action: 'plugin_jiwa_attach_miss', verified: false };
      return { reply: `Attached "${res.file}" to the open file dialog.`, action: 'plugin_jiwa_attach_file', verified: true };
    }

    // 4. Window Control (snap left/right, minimize/maximize/restore, show desktop, switch apps, close window)
    const winCmd = parseWindowCommand(lower);
    if (winCmd) {
      const res = await runFreefallInput({ action: 'window_op', op: winCmd.op, app: winCmd.app });
      if (!res.ok) return { reply: res.error || `Window command failed.`, action: 'plugin_jiwa_window_miss', verified: false };
      return {
        reply: `Executed ${winCmd.op.replace('_', ' ')} on ${res.target || 'window'}.`,
        action: `plugin_jiwa_window:${winCmd.op}`,
        verified: true
      };
    }

    // 5. Extended Jiwa Keyboard Shortcuts & Chords
    const chord = parseExtendedShortcut(lower);
    if (chord) {
      const res = await runFreefallInput({ action: 'press', chord });
      return {
        reply: `Pressed ${chord}${res.target ? ` on ${res.target}` : ''}.`,
        action: `plugin_jiwa_shortcut:${chord}`,
        verified: true
      };
    }

    // 6. Workflow Listing & Deletion
    if (/^list\s+workflows?$/i.test(lower)) {
      const all = Object.values(loadWorkflows());
      if (!all.length) return { reply: 'No saved workflows yet. Save one via: save workflow standup: open chrome | open gmail', action: 'plugin_jiwa_workflows' };
      return {
        reply: `Saved workflows (${all.length}): ${all.map((w) => `${w.name} [${w.steps.join(' -> ')}]`).join('; ')}.`,
        action: 'plugin_jiwa_workflows'
      };
    }
    const delWf = clean.match(/^delete\s+workflow\s+(.+)$/i);
    if (delWf) {
      const ok = deleteWorkflowDefinition(delWf[1]);
      return {
        reply: ok ? `Deleted workflow "${delWf[1].trim()}".` : `Workflow "${delWf[1].trim()}" not found.`,
        action: 'plugin_jiwa_workflow_delete',
        verified: ok
      };
    }

    return null;
  }
};
