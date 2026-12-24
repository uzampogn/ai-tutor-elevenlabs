/**
 * Drain the embedding backlog in one go. The daily refresh embeds only
 * EMBED_MAX_PER_RUN articles per run, so a large catch-up would otherwise take
 * weeks to become retrievable.
 *
 * Embeds only articles whose stored embedding is missing or out of date
 * (model + content hash); already-embedded articles cost no API call.
 * Idempotent: re-run to resume.
 * Run: npm run kb:embed
 */
import * as db from '@/lib/db';
import { embedStaleArticles } from '@/lib/embedArticles';
import { embeddingsEnabled } from '@/lib/embeddings';

const EMBED_WINDOW_MS = 61_000; // Voyage free tier: 3 requests per minute

async function main() {
  if (!db.isDbConfigured() || !embeddingsEnabled()) {
    throw new Error('DATABASE_URL (or POSTGRES_URL) and VOYAGE_API_KEY are required');
  }
  for (;;) {
    const run = await embedStaleArticles(await db.getArticles());
    if (run.backlog === 0) break;
    if (run.embedded === 0) throw new Error(`Embedding stalled with ${run.backlog} left; re-run to resume`);
    console.log(`${run.backlog} article(s) left to embed; waiting for the rate limit`);
    await new Promise((resolve) => setTimeout(resolve, EMBED_WINDOW_MS));
  }
  console.log('Embedding complete');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
