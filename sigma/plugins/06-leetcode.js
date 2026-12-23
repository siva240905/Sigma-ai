import {
  grantScreenPermission,
  isScreenAuthorized,
  openSafeUrl
} from '../lib/actions.js';
import { runFreefallInput, runSigmaPointer } from '../lib/jiwa.js';
import { captureScreenContext } from '../lib/screen.js';
import { createConfirmation, updateTask } from '../lib/task-monitor.js';
import { locateUiElement, solveAndTypeOnScreen } from './07-freefall.js';

const DAILY_QUERY = `query questionOfToday {
  activeDailyCodingChallengeQuestion {
    date
    link
    question {
      questionFrontendId
      title
      titleSlug
      difficulty
      acRate
      topicTags { name }
    }
  }
}`;

const RANDOM_QUERY = `query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
  problemsetQuestionList: questionList(categorySlug: $categorySlug, limit: $limit, skip: $skip, filters: $filters) {
    questions: data {
      questionFrontendId
      title
      titleSlug
      difficulty
      acRate
      topicTags { name }
    }
  }
}`;

let lastChallenge = null;

async function queryLeetCode(query, variables = {}) {
  const res = await fetch('https://leetcode.com/graphql', {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com' },
    body: JSON.stringify({ query, variables })
  });
  if (!res.ok) throw new Error(`LeetCode HTTP ${res.status}`);
  return res.json();
}

export async function getLeetCodeDaily() {
  const data = await queryLeetCode(DAILY_QUERY);
  const daily = data?.data?.activeDailyCodingChallengeQuestion;
  if (!daily?.question) throw new Error('Could not fetch LeetCode daily problem');
  const q = daily.question;
  const problem = {
    date: daily.date,
    id: q.questionFrontendId,
    title: q.title,
    difficulty: q.difficulty,
    acRate: Math.round(Number(q.acRate || 0) * 10) / 10,
    tags: (q.topicTags || []).map((t) => t.name),
    url: `https://leetcode.com${daily.link || `/problems/${q.titleSlug}/`}`
  };
  lastChallenge = problem;
  return problem;
}

async function getRandomLeetCode(difficulty = '') {
  const filters = difficulty ? { difficulty: difficulty.toUpperCase() } : {};
  const skip = Math.floor(Math.random() * 120);
  const data = await queryLeetCode(RANDOM_QUERY, { categorySlug: '', limit: 10, skip, filters });
  const list = data?.data?.problemsetQuestionList?.questions || [];
  const q = list[Math.floor(Math.random() * list.length)];
  if (!q) throw new Error('No LeetCode problem returned');
  const problem = {
    id: q.questionFrontendId,
    title: q.title,
    difficulty: q.difficulty,
    acRate: Math.round(Number(q.acRate || 0) * 10) / 10,
    tags: (q.topicTags || []).map((t) => t.name),
    url: `https://leetcode.com/problems/${q.titleSlug}/`
  };
  lastChallenge = problem;
  return problem;
}

export default {
  name: 'leetcode',
  version: '1.0.0',
  description: 'SIGMA LeetCode QuickStart & 4-Step Auto-Solver Workflow: Daily Challenge, Chrome solve & submit, random problems, and interview hints',
  commands: [
    'run workflow leetcode solving',
    'solve leetcode daily workflow',
    'leetcode daily',
    'open leetcode daily',
    'leetcode medium',
    'leetcode hint'
  ],

  async match(input, context = {}) {
    const { isMobile, askGemini, settings = {}, taskId = '', screenAuthorized } = context;
    const clean = input.trim();
    const lower = clean
      .toLowerCase()
      .replace(/^(?:please\s+|can\s+you\s+|could\s+you\s+)+/i, '')
      .replace(/[.!?]+$/, '')
      .trim()
      .replace(/\blead\s*code\b|\bleet\s+code\b/g, 'leetcode');
    const browserMatch = lower.match(/\b(?:in|on|with|using)\s+(?:google\s+)?(chrome|brave|edge)\b/i);
    const reqBrowser = browserMatch ? (browserMatch[1].toLowerCase() === 'edge' ? 'msedge' : browserMatch[1].toLowerCase()) : '';
    const lowerNoBrowser = lower.replace(/\s+(?:in|on|with|using)\s+(?:google\s+)?(?:chrome|brave(?:\s+browser)?|microsoft\s+edge|edge)\b/gi, '').trim();

    // 4-Step Automated LeetCode Solving Workflow (Open Chrome -> Daily Question & Solve -> Type Answer -> Submit)
    if (
      !isMobile &&
      /^(?:(?:start|run|execute|launch|do)?\s*(?:the\s+)?(?:leetcode(?:\s+daily)?\s+solv(?:e|ing)(?:\s+workflow)?|solve\s+(?:today'?s?\s+)?(?:daily\s+)?leetcode(?:\s+daily)?(?:\s+(?:question|problem))?(?:\s+(?:workflow|and\s+submit))?|leetcode\s+workflow))$/i.test(
        lowerNoBrowser
      )
    ) {
      const targetBrowser = reqBrowser || 'chrome';
      const executeWorkflow = async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const stepsDone = [];

        // Step 1: Open LeetCode in Chrome
        if (taskId) updateTask(taskId, { status: 'Working', progress: 18, currentAction: `Step 1/4: Opening LeetCode in ${targetBrowser}...` });
        await openSafeUrl('https://leetcode.com/problemset/', { browser: targetBrowser });
        stepsDone.push(`1. Opened LeetCode in ${targetBrowser}`);
        await sleep(3600);

        // Step 2: Click Daily Question (with GraphQL Daily URL fallback) and open problem page
        if (taskId) updateTask(taskId, { status: 'Working', progress: 38, currentAction: 'Step 2/4: Opening Daily Question...' });
        const homeCtx = await captureScreenContext({ scope: 'full', includeOcr: true });
        const dailyBtn = await locateUiElement(
          'Daily Coding Challenge icon, calendar date badge, or Daily Question card/button on LeetCode',
          homeCtx,
          settings
        ).catch(() => ({ found: false }));

        if (dailyBtn?.found) {
          await runSigmaPointer({ op: 'move', x: dailyBtn.x, y: dailyBtn.y, label: 'Daily Question', ripple: true, autoHideMs: 2200 }).catch(() => {});
          await sleep(200);
          await runFreefallInput({ action: 'click', x: dailyBtn.x, y: dailyBtn.y, restore_cursor: false });
          stepsDone.push(`2a. Clicked Daily Question (${dailyBtn.x}, ${dailyBtn.y})`);
          await sleep(4000);
        } else {
          const daily = await getLeetCodeDaily();
          await openSafeUrl(daily.url, { browser: targetBrowser });
          stepsDone.push(`2a. Opened Daily Challenge #${daily.id} (${daily.title}) in ${targetBrowser}`);
          await sleep(4200);
        }

        // Step 2b & 3: Read problem on screen, solve it, click editor, and type the answer
        if (taskId) updateTask(taskId, { status: 'Working', progress: 62, currentAction: 'Step 3/4: Solving & typing answer into editor...' });
        const problemCtx = await captureScreenContext({ scope: 'full', includeOcr: true });
        const solved = await solveAndTypeOnScreen(
          'Solve this LeetCode problem and write complete compilable code into the visible code editor',
          problemCtx,
          settings
        );
        if (!solved?.ok) {
          return {
            reply: `${stepsDone.join(' -> ')} -> Stopped at Step 3: ${solved?.explanation || 'Could not locate problem or editor on screen.'}`,
            action: 'plugin_leetcode_workflow_partial',
            verified: false
          };
        }
        if (solved.x !== null && solved.y !== null) {
          await runSigmaPointer({
            op: 'move',
            x: solved.x,
            y: solved.y,
            label: `Typing ${solved.language || 'Code'}`.slice(0, 24),
            ripple: true,
            autoHideMs: 2600
          }).catch(() => {});
          await sleep(220);
        }
        await runFreefallInput({
          action: 'paste',
          ...(solved.x !== null && solved.y !== null ? { x: solved.x, y: solved.y, restore_cursor: true } : {}),
          replace_all: solved.replaceExisting,
          text: solved.textToType
        });
        stepsDone.push(`3. Typed ${solved.language || 'solution'} code into editor`);
        await sleep(1000);

        // Step 4: Locate and click the Submit button
        if (taskId) updateTask(taskId, { status: 'Working', progress: 86, currentAction: 'Step 4/4: Clicking Submit button...' });
        const submitCtx = await captureScreenContext({ scope: 'full', includeOcr: true });
        const submitBtn = await locateUiElement(
          'green Submit button in the LeetCode top/editor toolbar (not Run button)',
          submitCtx,
          settings
        ).catch(() => ({ found: false }));

        if (!submitBtn?.found) {
          return {
            reply: `${stepsDone.join(' -> ')} -> Typed solution, but could not locate the Submit button on screen.`,
            action: 'plugin_leetcode_workflow_partial',
            verified: false
          };
        }
        await runSigmaPointer({ op: 'move', x: submitBtn.x, y: submitBtn.y, label: 'Clicking Submit', ripple: true, autoHideMs: 2200 }).catch(() => {});
        await sleep(220);
        await runFreefallInput({ action: 'click', x: submitBtn.x, y: submitBtn.y, restore_cursor: true });
        stepsDone.push(`4. Clicked Submit (${submitBtn.x}, ${submitBtn.y})`);

        return {
          reply: `Completed LeetCode solving workflow, ${settings.userName || 'Sir'}: ${stepsDone.join(' -> ')}.`,
          action: 'plugin_leetcode_solve_workflow',
          verified: true
        };
      };

      if (!isScreenAuthorized(settings, { screenAuthorized })) {
        const cfm = createConfirmation({
          taskId,
          kind: 'screen_permission',
          prompt: 'Allow SIGMA to see your screen to run the 4-step LeetCode solving workflow?',
          execute: async () => {
            if (!isScreenAuthorized()) grantScreenPermission({ persist: false });
            return executeWorkflow();
          }
        });
        return {
          reply: 'Permission needed: Allow SIGMA to see your screen to solve and submit LeetCode? Reply "yes", "always allow", or "cancel".',
          action: 'awaiting_confirmation',
          pendingConfirmation: { id: cfm.id, prompt: cfm.prompt, kind: cfm.kind }
        };
      }

      return executeWorkflow();
    }

    if (/^(?:leetcode\s+hint|hint\s+leetcode|explain\s+daily)$/i.test(lower)) {
      const p = lastChallenge || (await getLeetCodeDaily());
      if (askGemini) {
        const hint = await askGemini(
          `Give an intuition hint (no full code) for LeetCode #${p.id} "${p.title}" (${p.difficulty}, tags: ${p.tags.join(', ')}) using CONCEPT -> SIMPLE EXPLANATION -> EXAMPLE -> TRICK.`
        ).catch(() => '');
        if (hint) return { reply: hint, action: 'plugin_leetcode_hint' };
      }
      return {
        reply: `Hint for #${p.id} "${p.title}" (${p.difficulty}): Focus on ${p.tags.join(', ') || 'core DSA patterns'}. Link: ${p.url}`,
        action: 'plugin_leetcode_hint'
      };
    }

    const openDaily = /^(?:open|solve|launch)\s+(?:(?:today'?s?\s+)?(?:daily\s+)?(?:leetcode\s+)?daily|daily\s+leetcode)(?:\s+challenge)?$/i.test(lowerNoBrowser);
    const getDaily = /^(?:leetcode\s+daily|daily\s+(?:leetcode\s+)?challenge|leetcode\s+challenge|today'?s?\s+leetcode)$/i.test(lowerNoBrowser);
    if (openDaily || getDaily) {
      const p = await getLeetCodeDaily();
      const summary = `LeetCode Daily Challenge (${p.date}): #${p.id} "${p.title}" [${p.difficulty} • AC ${p.acRate}% • ${p.tags.join(', ')}] -> ${p.url}`;
      if (openDaily) {
        if (isMobile) {
          return {
            reply: summary,
            action: 'plugin_leetcode_daily_mobile',
            phoneAction: { type: 'open_url', label: `LeetCode #${p.id}`, url: p.url }
          };
        }
        await openSafeUrl(p.url, reqBrowser ? { browser: reqBrowser } : {});
      }
      return { reply: summary, action: 'plugin_leetcode_daily' };
    }

    const randMatch = lower.match(/^leetcode\s+(random|easy|medium|hard)$/);
    if (randMatch) {
      const diff = randMatch[1] === 'random' ? '' : randMatch[1];
      const p = await getRandomLeetCode(diff);
      return {
        reply: `LeetCode ${p.difficulty}: #${p.id} "${p.title}" [AC ${p.acRate}% • ${p.tags.join(', ')}] -> ${p.url}`,
        action: 'plugin_leetcode_random',
        phoneAction: isMobile ? { type: 'open_url', label: `LeetCode #${p.id}`, url: p.url } : undefined
      };
    }

    return null;
  }
};
