import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { captureScreenContext } from '../lib/screen.js';
import { ROOT_DIR } from '../lib/storage.js';
import { loadPlugins, PLUGINS_DIR } from '../lib/plugins.js';
import {
  askPluginGemini,
  resolvePythonExecutable,
  userNameOf
} from '../lib/ultron-utils.js';

const execFileAsync = promisify(execFile);

const FORBIDDEN_TOOL_PATTERNS = [
  /rm\s+-rf\s+[\/\\]/i,
  /format-volume|diskpart/i,
  /reg\s+delete\s+hklm/i,
  /\.ssh[\/\\]id_/i
];

function findGitRoot(explicitDir = '') {
  const candidates = [
    explicitDir ? path.resolve(explicitDir) : '',
    ROOT_DIR,
    path.resolve(ROOT_DIR, '..'),
    process.cwd()
  ].filter(Boolean);
  for (const dir of candidates) {
    let cur = dir;
    for (let i = 0; i < 4; i++) {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return '';
}

async function runGit(args, cwd) {
  const { stdout, stderr } = await execFileAsync('git', args, { cwd, timeout: 15000, windowsHide: true });
  return String(stdout || stderr || '').trim();
}

function slugifyToolName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

/**
 * Ultron Dev Forge: Git Engineer, Code Architect, Screen Error Triage, Script Runner & Project Prometheus Self-Evolution.
 */
export default {
  name: 'dev-forge',
  version: '1.0.0',
  description: 'Ultron Dev Forge: Git assistant, code generator/explainer, screen bug triage, script runner, and Project Prometheus live tool creation.',
  commands: [
    'git status',
    'git log',
    'git diff',
    'git commit "fix bug"',
    'write python code for binary search',
    'debug screen error',
    'explain code S:\\project\\sigma\\server.js',
    'run script S:\\path\\test.py',
    'evolve tool uuid generator to generate UUID v4 strings',
    'list evolved tools'
  ],

  async match(input, context = {}) {
    const clean = String(input || '').trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Git Engineer
    const gitMatch = clean.match(/^git\s+(status|diff|log|branches|branch|push|pull|commit(?:\s+["']?(.+?)["']?)?)(?:\s+in\s+["']?(.+?)["']?)?$/i);
    if (gitMatch) {
      const sub = gitMatch[1].split(/\s+/)[0].toLowerCase();
      const repoDir = findGitRoot(gitMatch[3] || '');
      if (!repoDir) {
        return {
          reply: `No Git repository found in ${ROOT_DIR}, ${userName}. Specify one via: git status in C:\\path\\to\\repo`,
          action: 'git_no_repo'
        };
      }
      try {
        if (sub === 'status') {
          const out = await runGit(['status', '-s'], repoDir);
          return { reply: out ? `Git status (${path.basename(repoDir)}): ${out.split(/\r?\n/).slice(0, 12).join(' | ')}` : `Working tree clean in ${path.basename(repoDir)}.`, action: 'git_status', verified: true };
        }
        if (sub === 'diff') {
          const out = await runGit(['diff', '--stat'], repoDir);
          return { reply: out ? `Git diff stat: ${out.replace(/\r?\n/g, ' | ')}` : `No unstaged diff in ${path.basename(repoDir)}.`, action: 'git_diff', verified: true };
        }
        if (sub === 'log') {
          const out = await runGit(['log', '-n', '5', '--oneline'], repoDir);
          return { reply: out ? `Recent commits: ${out.split(/\r?\n/).join(' | ')}` : 'No commits yet.', action: 'git_log', verified: true };
        }
        if (sub === 'branch' || sub === 'branches') {
          const out = await runGit(['branch', '--show-current'], repoDir);
          return { reply: `Current branch in ${path.basename(repoDir)}: ${out || 'detached HEAD'}.`, action: 'git_branch', verified: true };
        }
        if (sub === 'commit') {
          const msg = (gitMatch[2] || 'Sigma automated checkpoint').replace(/^["']|["']$/g, '').trim();
          await runGit(['add', '-A'], repoDir);
          const out = await runGit(['commit', '-m', msg], repoDir);
          return { reply: `Committed in ${path.basename(repoDir)}: ${out.split(/\r?\n/)[0]}`, action: 'git_commit', verified: true };
        }
        if (sub === 'push' || sub === 'pull') {
          const out = await runGit([sub], repoDir);
          return { reply: `Git ${sub} complete: ${out || 'up to date'}.`, action: `git_${sub}`, verified: true };
        }
      } catch (err) {
        return { reply: `Git ${sub} error: ${err.message}`, action: 'error' };
      }
    }

    // 2. Code Architect (explicitly skip UI auto-solve & "type/write X in <app>" commands for 07-freefall)
    if (!/\b(?:in|into|on)\s+(?:the\s+|my\s+)?\S+/i.test(clean) && !/solution|answer|leetcode|problem/i.test(lower)) {
      const codeGenMatch = clean.match(/^(?:write|generate)\s+([a-z0-9#+]+)\s+(?:code|script|function|snippet)\s+(?:for|to)\s+(.+)$/i);
      if (codeGenMatch) {
        const lang = codeGenMatch[1];
        const task = codeGenMatch[2];
        const reply = await askPluginGemini(context, `Provide clean, production-ready ${lang} code to ${task}, followed by a 1-sentence explanation.`);
        if (reply) return { reply, action: 'code_generated', verified: true };
      }
    }

    // 3. Bug Triage on Active Screen Error
    if (/^(?:debug\s+screen\s+error|triage\s+error|fix\s+error\s+on\s+screen)$/i.test(lower)) {
      const screen = await captureScreenContext({ scope: 'active', includeOcr: true });
      const ocrText = (screen?.ocrText || '').slice(0, 4000);
      if (!ocrText) return { reply: `No readable error text captured on the active window, ${userName}.`, action: 'bug_triage_empty' };
      const analysis = await askPluginGemini(
        context,
        `Analyze the error visible in this active window OCR text and give: (1) root cause, (2) exact fix steps.\n\nOCR:\n${ocrText}`
      );
      return { reply: analysis || `Captured screen error text:\n${ocrText.slice(0, 500)}`, action: 'bug_triaged', verified: true };
    }

    // 4. Explain local source file
    const explainMatch = clean.match(/^explain\s+(?:code|file)\s+["']?(.+?)["']?$/i);
    if (explainMatch) {
      const filePath = path.resolve(explainMatch[1].trim());
      if (!fs.existsSync(filePath)) return { reply: `File not found: ${filePath}`, action: 'error' };
      const src = fs.readFileSync(filePath, 'utf8').slice(0, 9000);
      const reply = await askPluginGemini(context, `Explain how ${path.basename(filePath)} works concisely in bullet points:\n\n${src}`);
      return { reply: reply || `Loaded ${path.basename(filePath)} (${src.length} chars), but Gemini explanation is unavailable.`, action: 'code_explained', verified: true };
    }

    // 5. Run local Python or Node script
    const runMatch = clean.match(/^run\s+(?:(python|node|js)\s+)?script\s+["']?(.+?)["']?$/i);
    if (runMatch) {
      const target = path.resolve(runMatch[2].trim());
      if (!fs.existsSync(target)) return { reply: `Script not found: ${target}`, action: 'error' };
      const ext = path.extname(target).toLowerCase();
      const exe = ext === '.py' || runMatch[1]?.toLowerCase() === 'python' ? resolvePythonExecutable() : process.execPath;
      try {
        const { stdout, stderr } = await execFileAsync(exe, [target], { timeout: 20000, windowsHide: true });
        return {
          reply: `Script ${path.basename(target)} exited cleanly. Output: ${(stdout || stderr || '(no output)').trim().slice(0, 800)}`,
          action: 'script_executed',
          verified: true
        };
      } catch (err) {
        return { reply: `Script ${path.basename(target)} failed: ${err.message}`, action: 'error' };
      }
    }

    // 6. Project Prometheus — Self-Evolving Live Plugins
    if (/^(?:list|show)\s+evolved\s+tools$/i.test(lower)) {
      const files = fs.existsSync(PLUGINS_DIR)
        ? fs.readdirSync(PLUGINS_DIR).filter((f) => f.startsWith('90-evolved-') && f.endsWith('.js'))
        : [];
      return {
        reply: files.length ? `Evolved Sigma tools (${files.length}): ${files.join(', ')}` : `No evolved tools installed yet, ${userName}.`,
        action: 'evolved_tools_listed',
        verified: true
      };
    }

    const removeEvolvedMatch = clean.match(/^(?:remove|delete)\s+evolved\s+tool\s+([a-z0-9 _-]+)$/i);
    if (removeEvolvedMatch) {
      const slug = slugifyToolName(removeEvolvedMatch[1]);
      const filePath = path.join(PLUGINS_DIR, `90-evolved-${slug}.js`);
      if (!fs.existsSync(filePath)) return { reply: `Evolved tool "${slug}" not found.`, action: 'error' };
      fs.unlinkSync(filePath);
      await loadPlugins(true);
      return { reply: `Removed evolved tool "${slug}" and reloaded plugins, ${userName}.`, action: 'evolved_tool_removed', verified: true };
    }

    const evolveMatch = clean.match(/^(?:evolve\s+tool|create\s+sigma\s+tool)\s+([a-z0-9 _-]+?)\s+(?:to|for|that)\s+(.+)$/i);
    if (evolveMatch) {
      const rawName = evolveMatch[1].trim();
      const slug = slugifyToolName(rawName);
      const spec = evolveMatch[2].trim();
      if (!slug) return { reply: 'Please provide an alphanumeric tool name.', action: 'error' };
      const codeRaw = await askPluginGemini(
        context,
        `Write ONLY a valid Node.js ES module for a Sigma plugin (no markdown fences). Export default { name: "evolved-${slug}", version: "1.0.0", description: "${spec.replace(/"/g, '')}", commands: ["..."], async match(input, context) { ... } }. Task: ${spec}. Never invoke destructive commands. Return null when input does not match.`
      );
      const code = String(codeRaw || '').replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '').trim();
      if (!code || !code.includes('export default')) {
        return { reply: `Project Prometheus could not generate valid module code for "${rawName}".`, action: 'error' };
      }
      if (FORBIDDEN_TOOL_PATTERNS.some((re) => re.test(code))) {
        return { reply: `Project Prometheus blocked generated code for safety policy violation.`, action: 'error' };
      }
      const targetPath = path.join(PLUGINS_DIR, `90-evolved-${slug}.js`);
      fs.writeFileSync(targetPath, code + '\n', 'utf8');
      try {
        await execFileAsync(process.execPath, ['--check', targetPath], { timeout: 5000, windowsHide: true });
        await loadPlugins(true);
        return {
          reply: `Project Prometheus synthesized, syntax-checked, and hot-loaded "${rawName}" (${path.basename(targetPath)}), ${userName}.`,
          action: 'tool_evolved',
          verified: true
        };
      } catch (err) {
        try { fs.unlinkSync(targetPath); } catch {}
        return { reply: `Generated tool "${rawName}" failed syntax verification and was rolled back: ${err.message}`, action: 'error' };
      }
    }

    return null;
  }
};
