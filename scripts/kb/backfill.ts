/**
 * One-off: ingest articles the daily refresh can no longer see. The feed only
 * covers recent weeks; the sitemap lists the full archive but carries no dates, so
 * every unknown article has to be fetched to find the ones in range.
 *
 * Idempotent: stored articles are skipped, and re-running resumes embedding.
 * Run: npm run kb:backfill -- --since 2026-10-05 [--dry-run]
 */
import { articleSlug } from '@/lib/parseAnswer';
import * as db from '@/lib/db';
import { embedStaleArticles } from '@/lib/embedArticles';
import { fetchArticleBody, listSitemapArticles, persistArticles, type Article } from '@/lib/scraper';

const FETCH_CONCURRENCY = 8;
const EMBED_WINDOW_MS = 61_000; // Voyage free tier: 3 requests per minute

async function main() {
  const args = process.argv.slice(2);
  const since = Date.parse(args[args.indexOf('--since') + 1] ?? '');
  const dryRun = args.includes('--dry-run');
  if (!args.includes('--since') || Number.isNaN(since)) {
    throw new Error('Usage: npm run kb:backfill -- --since YYYY-MM-DD [--dry-run]');
  }
  if (!dryRun && !db.isDbConfigured()) {
    throw new Error('DATABASE_URL (or POSTGRES_URL) is required unless --dry-run is set');
  }

  const stored = new Set((await db.getArticles()).map((a) => articleSlug(a.url)));
  const unknown = (await listSitemapArticles()).filter((c) => !stored.has(c.slug));
  console.log(`${stored.size} stored; checking dates of ${unknown.length} other articles`);

  const inRange: Article[] = [];
  let failed = 0;
  for (let i = 0; i < unknown.length; i += FETCH_CONCURRENCY) {
    const batch = await Promise.all(unknown.slice(i, i + FETCH_CONCURRENCY).map(fetchArticleBody));
    for (const a of batch) {
      if (!a.title || !a.body) failed++;
      else if (Date.parse(a.pubDate) >= since) inRange.push(a);
    }
  }
  inRange.sort((a, b) => Date.parse(b.pubDate) - Date.parse(a.pubDate));
  for (const a of inRange) console.log(`  ${a.pubDate.slice(0, 10)}  ${a.title}`);
  console.log(`${inRange.length} article(s) to ingest, ${failed} could not be read`);
  if (dryRun) return;

  let backlog = 0;
  if (inRange.length > 0) {
    backlog = (await persistArticles(inRange)).embedBacklog;
  } else {
    backlog = (await embedStaleArticles(await db.getArticles())).backlog;
  }
  while (backlog > 0) {
    console.log(`${backlog} article(s) left to embed; waiting for the rate limit`);
    await new Promise((resolve) => setTimeout(resolve, EMBED_WINDOW_MS));
    const run = await embedStaleArticles(await db.getArticles());
    if (run.embedded === 0 && run.backlog > 0) {
      throw new Error(`Embedding stalled with ${run.backlog} left; re-run to resume`);
    }
    backlog = run.backlog;
  }
  console.log('Backfill complete');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
