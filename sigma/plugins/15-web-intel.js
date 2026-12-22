import fs from 'node:fs';
import path from 'node:path';
import { openSafeUrl } from '../lib/actions.js';
import { DATA_DIR } from '../lib/storage.js';
import {
  askPluginGemini,
  readDataJson,
  userNameOf,
  writeDataJson
} from '../lib/ultron-utils.js';

const BOUNTIES_FILE = 'bounties.json';
const RESEARCH_DIR = path.join(DATA_DIR, 'research');

function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Ultron Web Intel: URL/YouTube Summarizer, Deep Research Reports, Bounty Tracker & Flight Finder.
 */
export default {
  name: 'web-intel',
  version: '1.0.0',
  description: 'Ultron Web & YouTube page summarizer, Deep Research report builder, Bug Bounty/Earnings tracker, and Flight search assistant.',
  commands: [
    'summarize url https://example.com',
    'summarize youtube https://youtube.com/watch?v=...',
    'deep research edge computing architectures',
    'add bounty HackerOne XSS report $250',
    'list bounties',
    'find flights MAA to BLR'
  ],

  async match(input, context = {}) {
    const clean = String(input || '').trim();
    const lower = clean.toLowerCase();
    const userName = userNameOf(context);

    // 1. Web / YouTube Summarizer
    const urlSumMatch = clean.match(/^(?:summarize|read)\s+(?:(?:the\s+)?(?:url|webpage|website|article|youtube(?:\s+video)?)|yt)\s+(https?:\/\/\S+)$/i);
    if (urlSumMatch) {
      const targetUrl = urlSumMatch[1];
      try {
        const res = await fetch(targetUrl, {
          signal: AbortSignal.timeout(12000),
          headers: { 'User-Agent': 'SigmaWebIntel/1.0' }
        });
        if (!res.ok) return { reply: `Failed to fetch URL (HTTP ${res.status}).`, action: 'error' };
        const html = await res.text();
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const title = titleMatch ? stripHtmlTags(titleMatch[1]) : targetUrl;
        const body = stripHtmlTags(html).slice(0, 9000);
        const summary = await askPluginGemini(
          context,
          `Summarize the webpage "${title}" (${targetUrl}) concisely in 4 bullet points:\n\n${body}`
        );
        return {
          reply: summary || `Fetched "${title}": ${body.slice(0, 600)}`,
          action: 'url_summarized',
          verified: true
        };
      } catch (err) {
        return { reply: `Could not read ${targetUrl}: ${err.message}`, action: 'error' };
      }
    }

    // 2. Deep Research Engine
    const researchMatch = clean.match(/^(?:deep\s+research|research\s+report)\s+(?:on\s+|about\s+)?(.+)$/i);
    if (researchMatch) {
      const topic = researchMatch[1].trim();
      let ddgSnippet = '';
      let wikiSnippet = '';
      try {
        const [ddgRes, wikiRes] = await Promise.all([
          fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(topic)}&format=json&no_html=1`, { signal: AbortSignal.timeout(6000) }),
          fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic.replace(/\s+/g, '_'))}`, { signal: AbortSignal.timeout(6000) })
        ]);
        if (ddgRes.ok) {
          const ddg = await ddgRes.json();
          ddgSnippet = ddg.AbstractText || '';
        }
        if (wikiRes.ok) {
          const wiki = await wikiRes.json();
          wikiSnippet = wiki.extract || '';
        }
      } catch {}

      const report = await askPluginGemini(
        context,
        `Produce a crisp Deep Research briefing on "${topic}" covering: Overview, Key Concepts, Real-World Applications, and Actionable Next Steps.\nReference context:\n${wikiSnippet}\n${ddgSnippet}`
      );
      const finalText = report || wikiSnippet || ddgSnippet || `No live reference snippets returned for "${topic}".`;
      if (!fs.existsSync(RESEARCH_DIR)) fs.mkdirSync(RESEARCH_DIR, { recursive: true });
      const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'topic';
      const outFile = path.join(RESEARCH_DIR, `${slug}.md`);
      fs.writeFileSync(outFile, `# Deep Research: ${topic}\n\n${finalText}\n`, 'utf8');
      return {
        reply: `Research report saved (${path.basename(outFile)}):\n${finalText.slice(0, 1200)}`,
        action: 'deep_research_done',
        verified: true
      };
    }

    // 3. Bounty Hunter Tracker
    const addBountyMatch = clean.match(/^(?:add|log)\s+bounty\s+(\S+)\s+(.+?)(?:\s+\$?(\d+(?:\.\d+)?))?$/i);
    if (addBountyMatch) {
      const platform = addBountyMatch[1].trim();
      const title = addBountyMatch[2].trim();
      const reward = Number(addBountyMatch[3] || 0);
      const bounties = readDataJson(BOUNTIES_FILE, []);
      const entry = {
        id: `b-${bounties.length + 1}`,
        platform,
        title,
        rewardUsd: reward,
        status: 'open',
        createdAt: new Date().toISOString()
      };
      bounties.unshift(entry);
      writeDataJson(BOUNTIES_FILE, bounties);
      return {
        reply: `Logged bounty ${entry.id} on ${platform}: "${title}"${reward ? ` (\$${reward})` : ''}, ${userName}.`,
        action: 'bounty_added',
        verified: true
      };
    }

    if (/^(?:list\s+bounties|bounty\s+(?:status|summary))$/i.test(lower)) {
      const bounties = readDataJson(BOUNTIES_FILE, []);
      const total = bounties.reduce((s, b) => s + Number(b.rewardUsd || 0), 0);
      return {
        reply: bounties.length
          ? `Bounties (${bounties.length}, total \$${total}): ${bounties.slice(0, 6).map((b) => `${b.id} [${b.platform}] ${b.title} (\$${b.rewardUsd}) [${b.status}]`).join(' | ')}`
          : `No bounties logged yet, ${userName}. Add one via: add bounty HackerOne IDOR report $200`,
        action: 'bounties_listed',
        verified: true
      };
    }

    const doneBountyMatch = clean.match(/^(?:complete|close|win)\s+bounty\s+(\S+)$/i);
    if (doneBountyMatch) {
      const id = doneBountyMatch[1].trim().toLowerCase();
      const bounties = readDataJson(BOUNTIES_FILE, []);
      const found = bounties.find((b) => b.id.toLowerCase() === id);
      if (!found) return { reply: `Bounty "${id}" not found.`, action: 'error' };
      found.status = 'paid';
      writeDataJson(BOUNTIES_FILE, bounties);
      return { reply: `Marked bounty ${found.id} (${found.title}) as PAID.`, action: 'bounty_completed', verified: true };
    }

    // 4. Flight Finder
    const flightMatch = clean.match(/^(?:find|search|check)\s+flights?\s+(?:from\s+)?([a-z0-9 ]+?)\s+to\s+([a-z0-9 ]+?)(?:\s+on\s+(.+))?$/i);
    if (flightMatch) {
      const from = flightMatch[1].trim();
      const to = flightMatch[2].trim();
      const dateStr = (flightMatch[3] || '').trim();
      const q = encodeURIComponent(`Flights from ${from} to ${to}${dateStr ? ` on ${dateStr}` : ''}`);
      await openSafeUrl(`https://www.google.com/travel/flights?q=${q}`);
      return {
        reply: `Opened Google Flights search from ${from} to ${to}${dateStr ? ` (${dateStr})` : ''}, ${userName}.`,
        action: 'flights_opened',
        verified: true
      };
    }

    return null;
  }
};
