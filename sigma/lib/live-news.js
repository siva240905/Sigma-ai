import { getProfile } from './storage.js';

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isNewsHeadlineRequest(text) {
  const lower = String(text || '').toLowerCase().trim();
  return /\b(latest\s+news|today'?s?\s+news|present\s+news|breaking\s+news|current\s+news|top\s+news|headlines|news\s+update|current\s+affairs|news\s+(?:about|on|in|for)\b)\b|^news$/i.test(lower);
}

export function isCurrentOrNewsQuery(text) {
  const lower = String(text || '').toLowerCase().trim();
  if (isNewsHeadlineRequest(lower)) return true;
  return /\b(current|currently|present|presently|incumbent|now|today|latest|recent|recently|newest|2026|2027|who\s+is\s+(?:the\s+)?(?:cm|chief\s+minister|pm|prime\s+minister|president|governor|vice\s+president|mayor|ceo|captain|coach|winner|champion)|election|sworn\s+in|won\s+the|score|standings|price\s+of|gold\s+rate|petrol\s+price)\b/i.test(lower);
}

export function getRegionHint(settings = {}) {
  const profile = getProfile();
  const city = String(settings.city || '').trim();
  const text = `${city} ${profile?.summaryText || ''} ${profile?.college || ''} ${profile?.hometown || ''}`.toLowerCase();
  if (/tamil\s*nadu|coimbatore|tirupur|madurai|chennai/i.test(text)) return 'Tamil Nadu';
  if (/india|delhi|mumbai|bengaluru|hyderabad/i.test(text)) return 'India';
  return 'Tamil Nadu';
}

export function normalizeLiveSearchQuery(rawQuery, regionHint = 'Tamil Nadu') {
  let q = String(rawQuery || '')
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/^(?:hey\s+|hi\s+|ok\s+|okay\s+)?sigma[,:\s]+/i, '')
    .replace(/^(?:can you tell me|tell me|what is|who is|who was|who are|give me|show me)\s+/i, '')
    .replace(/\b(?:right now|at present|nowadays)\b/gi, '')
    .replace(/\bcm\b/gi, 'Chief Minister')
    .replace(/\bpm\b/gi, 'Prime Minister')
    .replace(/\btn\b/gi, 'Tamil Nadu');

  if (!isNewsHeadlineRequest(rawQuery)) {
    q = q
      .replace(/^(?:the|a|an)\s+/i, '')
      .replace(/\b(?:the\s+)?(?:current|currently|present|presently|incumbent)\b/gi, '');
  }

  q = q.replace(/\s+/g, ' ').trim();

  if (/\bchief minister\b/i.test(q) && !/\b(tamil nadu|kerala|karnataka|andhra|telangana|delhi|maharashtra|uttar pradesh|west bengal|gujarat|bihar|odisha|india|of\s+[a-z]{3,})\b/i.test(q)) {
    q = `${q} of ${regionHint}`;
  } else if (/\bprime minister\b/i.test(q) && !/\bof\s+[a-z]{3,}\b/i.test(q)) {
    q = `${q} of India`;
  }
  return q || 'India latest news';
}

async function fetchGoogleNewsRss(query, isTopHeadlines = false) {
  const cleanQ = String(query || '')
    .replace(/^(?:latest|today'?s?|present|breaking|current|top)\s+news(?:\s+(?:about|on|in|for))?\s*/i, '')
    .trim();
  const useTop = isTopHeadlines && (!cleanQ || /^(?:news|headlines|today|present|india)$/i.test(cleanQ));
  const url = useTop
    ? 'https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en'
    : `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQ || query)}&hl=en-IN&gl=IN&ceid=IN:en`;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(4000),
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SigmaAssistant/1.0' }
  });
  if (!res.ok) return [];
  const xml = await res.text();
  const items = [];
  const re = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>(?:[\s\S]*?<source[^>]*>([\s\S]*?)<\/source>)?/g;
  for (const m of xml.matchAll(re)) {
    const fullTitle = decodeEntities(m[1]);
    const pubDate = decodeEntities(m[2]);
    let source = decodeEntities(m[3] || '');
    let title = fullTitle;
    if (!source && fullTitle.includes(' - ')) {
      const idx = fullTitle.lastIndexOf(' - ');
      source = fullTitle.slice(idx + 3).trim();
      title = fullTitle.slice(0, idx).trim();
    }
    if (title) items.push({ title, source: source || 'Google News', pubDate });
    if (items.length >= 5) break;
  }
  return items;
}

async function fetchWikipediaCurrentFact(query) {
  const srUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=2`;
  const srRes = await fetch(srUrl, {
    signal: AbortSignal.timeout(3800),
    headers: { 'User-Agent': 'SigmaAssistant/1.0' }
  });
  if (!srRes.ok) return null;
  const srJson = await srRes.json();
  const topTitle = srJson?.query?.search?.[0]?.title;
  if (!topTitle) return null;

  const exUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&titles=${encodeURIComponent(topTitle)}&format=json`;
  const exRes = await fetch(exUrl, {
    signal: AbortSignal.timeout(3800),
    headers: { 'User-Agent': 'SigmaAssistant/1.0' }
  });
  if (!exRes.ok) return null;
  const exJson = await exRes.json();
  const page = Object.values(exJson?.query?.pages || {})[0];
  const extract = String(page?.extract || '').trim();
  if (!extract) return null;

  const sentences = extract.split(/(?<=[.!?])\s+/).filter(Boolean);
  const currentSentences = sentences.filter((s) =>
    /\b(incumbent|current|currently|present|since|2025|2026|2027|assumed office|sworn in|succeeded)\b/i.test(s)
  );
  const picked = currentSentences.length ? currentSentences.slice(-2) : sentences.slice(0, 2);
  return {
    title: topTitle,
    summary: picked.join(' ').trim(),
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(topTitle.replace(/\s+/g, '_'))}`
  };
}

export async function fetchLiveContextForQuery(rawQuery, settings = {}) {
  const regionHint = getRegionHint(settings);
  const normalized = normalizeLiveSearchQuery(rawQuery, regionHint);
  const wantsNews = isNewsHeadlineRequest(rawQuery);

  const [news, wiki] = await Promise.all([
    fetchGoogleNewsRss(normalized, wantsNews).catch(() => []),
    wantsNews ? Promise.resolve(null) : fetchWikipediaCurrentFact(normalized).catch(() => null)
  ]);

  const lines = [];
  if (wiki?.summary) {
    lines.push(`[Wikipedia — ${wiki.title}]: ${wiki.summary}`);
  }
  if (news.length) {
    lines.push('[Recent News Headlines]:');
    for (const item of news.slice(0, 4)) {
      lines.push(`- ${item.title} (${item.source}, ${item.pubDate})`);
    }
  }

  return {
    query: normalized,
    wantsNews,
    wiki,
    news,
    contextText: lines.join('\n')
  };
}

export function buildLiveAnswerFallback(rawQuery, liveCtx) {
  if (!liveCtx) return '';
  if (liveCtx.wantsNews || (!liveCtx.wiki && liveCtx.news.length)) {
    if (!liveCtx.news.length) return '';
    const sources = [...new Set(liveCtx.news.slice(0, 4).map((n) => n.source))].join(', ');
    const bullets = liveCtx.news
      .slice(0, 4)
      .map((n, i) => `${i + 1}. ${n.title} (${n.source})`)
      .join(' ');
    return `Here are today's latest headlines according to ${sources}: ${bullets}`;
  }

  if (liveCtx.wiki?.summary) {
    const newsHint = liveCtx.news[0]
      ? ` Recent coverage from ${liveCtx.news[0].source} also reports: "${liveCtx.news[0].title}".`
      : '';
    return `According to Wikipedia (${liveCtx.wiki.title}): ${liveCtx.wiki.summary}${newsHint}`;
  }
  return '';
}
