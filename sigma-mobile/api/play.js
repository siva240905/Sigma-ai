function parseFirstYouTubeVideo(html) {
  const match = String(html || '').match(
    /"videoRenderer":\{"videoId":"([a-zA-Z0-9_-]{11})".*?"title":\{"runs":\[\{"text":"((?:\\.|[^"\\])+)"/
  );
  if (!match) return null;
  let title = match[2];
  try {
    title = JSON.parse(`"${title}"`);
  } catch {}
  return {
    videoId: match[1],
    title,
    watchUrl: `https://www.youtube.com/watch?v=${match[1]}`
  };
}

export default async function handler(req, res) {
  const q = String(req.query?.q || '').trim();
  if (!q) {
    res.status(400).json({ error: 'Query q required' });
    return;
  }
  try {
    const ytRes = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    const html = await ytRes.text();
    const video = parseFirstYouTubeVideo(html);
    if (!video) {
      res.status(404).json({ error: 'No playable song found' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(video);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Lookup failed' });
  }
}
