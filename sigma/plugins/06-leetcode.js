import { openSafeUrl } from '../lib/actions.js';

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
  description: 'SIGMA LeetCode QuickStart: Daily Challenge, random practice problems, and interview hints',
  commands: ['leetcode daily', 'open leetcode daily', 'leetcode medium', 'leetcode hint'],

  async match(input, { isMobile, askGemini } = {}) {
    const clean = input.trim();
    const lower = clean.toLowerCase().replace(/[.!?]+$/, '');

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

    const openDaily = /^(?:open|solve|launch)\s+(?:leetcode\s+)?daily(?:\s+challenge)?$/i.test(lower);
    const getDaily = /^(?:leetcode\s+daily|daily\s+challenge|leetcode\s+challenge|today'?s?\s+leetcode)$/i.test(lower);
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
        await openSafeUrl(p.url);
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
