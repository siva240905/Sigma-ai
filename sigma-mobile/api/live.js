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

async function fetchNews(q, topHeadlines) {
  const cleanQ = String(q || '')
    .replace(/^(?:latest|today'?s?|present|breaking|current|top)\s+news(?:\s+(?:about|on|in|for))?\s*/i, '')
    .trim();
  const useTop = topHeadlines && (!cleanQ || /^(?:news|headlines|today|present|india)$/i.test(cleanQ));
  const url = useTop
    ? 'https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en'
    : `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQ || q)}&hl=en-IN&gl=IN&ceid=IN:en`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(4500),
    headers: { 'User-Agent': 'Mozilla/5.0 SigmaMobile/1.0' }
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

async function fetchWiki(q) {
  const srUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=2`;
  const srRes = await fetch(srUrl, {
    signal: AbortSignal.timeout(4000),
    headers: { 'User-Agent': 'SigmaMobile/1.0' }
  });
  if (!srRes.ok) return null;
  const srJson = await srRes.json();
  const topTitle = srJson?.query?.search?.[0]?.title;
  if (!topTitle) return null;

  const exUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&titles=${encodeURIComponent(topTitle)}&format=json`;
  const exRes = await fetch(exUrl, {
    signal: AbortSignal.timeout(4000),
    headers: { 'User-Agent': 'SigmaMobile/1.0' }
  });
  if (!exRes.ok) return null;
  const exJson = await exRes.json();
  const page = Object.values(exJson?.query?.pages || {})[0];
  const extract = String(page?.extract || '').trim();
  if (!extract) return null;
  const sentences = extract.split(/(?<=[.!?])\s+/).filter(Boolean);
  const current = sentences.filter((s) =>
    /\b(incumbent|current|currently|present|since|2025|2026|2027|assumed office|sworn in|succeeded)\b/i.test(s)
  );
  return {
    title: topTitle,
    summary: (current.length ? current.slice(-2) : sentences.slice(0, 2)).join(' ').trim()
  };
}

export default async function handler(req, res) {
  const q = String(req.query?.q || '').trim();
  const wantsNews = req.query?.news === '1';
  if (!q) {
    res.status(400).json({ error: 'Query q required' });
    return;
  }
  try {
    const [news, wiki] = await Promise.all([
      fetchNews(q, wantsNews).catch(() => []),
      wantsNews ? Promise.resolve(null) : fetchWiki(q).catch(() => null)
    ]);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, query: q, news, wiki });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Live lookup failed' });
  }
}
