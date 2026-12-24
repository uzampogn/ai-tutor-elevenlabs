import postgres from 'postgres';
import type { Article } from './scraper';
import { slugFromUrl } from './slug';
import type { ArticleDigest } from './types';

export interface ArticleRow extends Article {
  hash: string;
}
export interface KbMeta {
  lastSuccessfulFetch: number | null; // epoch ms
  lastError: string | null;
  /** Stale articles left unembedded by the last ingest run (embedding-health flag). */
  embedBacklog: number;
}

// Accept DATABASE_URL (explicit) or POSTGRES_URL — the latter is what the Supabase Vercel
// integration auto-provisions for the pooled connection, so it works with no manual aliasing.
const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
// Supabase transaction pooler (port 6543) is serverless-safe. `prepare: false` is REQUIRED there:
// transaction-mode pooling hands each query a different backend, so prepared statements can't be
// reused. `max: 1` keeps per-instance connections minimal; the client is module-scoped so warm
// invocations reuse it.
// Created on first query, not at import: `next build` imports every route, and in CI
// `vercel pull` supplies `[SENSITIVE]` in place of the real URL, which postgres() rejects.
let client: postgres.Sql | null = null;
function getClient(connectionString: string): postgres.Sql {
  client ??= postgres(connectionString, { prepare: false, max: 1, idle_timeout: 20, connect_timeout: 10 });
  return client;
}

// The transaction pooler also cannot handle PIPELINED queries: when more queries are in
// flight than pool connections, postgres.js pipelines the overflow onto a busy socket and
// the connection wedges forever (observed in prod as 60s/300s FUNCTION_INVOCATION_TIMEOUT
// on the first Promise.all([getArticles(), readMeta()]) — see fix/kb-pooler-pipelining-wedge).
// Serialize every query through a promise chain so in-flight never exceeds `max: 1`.
// `sql` keeps the tagged-template call shape — null when unconfigured, so every export
// no-ops (pure live-scrape fallback).
let queue: Promise<unknown> = Promise.resolve();
const sql = url
  ? (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> => {
      const run = queue.then(() => getClient(url)(strings, ...(values as never[])));
      queue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    }
  : null;

/**
 * True when a connection string is configured (DATABASE_URL / POSTGRES_URL).
 * Callers that only do work worth persisting (e.g. the ingest digest step) can
 * skip it entirely rather than compute results this module would discard.
 */
export function isDbConfigured(): boolean {
  return sql !== null;
}

export { slugFromUrl };

let schemaReady: Promise<void> | null = null;
export async function ensureSchema(): Promise<void> {
  if (!sql) return;
  if (!schemaReady) {
    schemaReady = (async () => {
      await sql`CREATE TABLE IF NOT EXISTS articles (
        slug TEXT PRIMARY KEY, hash TEXT NOT NULL DEFAULT '', title TEXT NOT NULL,
        url TEXT NOT NULL, pub_date TIMESTAMPTZ, description TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
        hero_image TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
      await sql`CREATE TABLE IF NOT EXISTS kb_meta (
        id INT PRIMARY KEY DEFAULT 1, last_successful_fetch TIMESTAMPTZ, last_error TEXT,
        CONSTRAINT kb_meta_singleton CHECK (id = 1)
      )`;
      await sql`ALTER TABLE kb_meta ADD COLUMN IF NOT EXISTS embed_backlog INT NOT NULL DEFAULT 0`;
      await sql`ALTER TABLE articles ADD COLUMN IF NOT EXISTS digest JSONB`;
      await sql`ALTER TABLE articles ADD COLUMN IF NOT EXISTS digest_hash TEXT NOT NULL DEFAULT ''`;
    })();
  }
  return schemaReady;
}

/** Render a number[] as a pgvector text literal; bind with `${...}::vector`. */
export function toSqlVector(vec: number[]): string {
  return `[${vec.join(',')}]`;
}

// Vector layer (spec/rag-retrieval-citations). Guarded separately from the base
// schema: if pgvector is unavailable (extension not enabled / no permission),
// retrieval degrades to "off" without breaking the articles table. Dims must
// match EMBEDDING_DIMS in embeddings.ts (1024, voyage-3.5-lite).
// No vector index on purpose: ~24 rows — revisit at ~1k rows (backlog #1).
let vectorReady: Promise<boolean> | null = null;
async function ensureVectorSchema(): Promise<boolean> {
  if (!sql) return false;
  await ensureSchema();
  if (!vectorReady) {
    vectorReady = (async () => {
      try {
        await sql`CREATE EXTENSION IF NOT EXISTS vector`;
        await sql`ALTER TABLE articles ADD COLUMN IF NOT EXISTS embedding vector(1024)`;
        await sql`ALTER TABLE articles ADD COLUMN IF NOT EXISTS embedded_hash TEXT NOT NULL DEFAULT ''`;
        return true;
      } catch (err) {
        console.error('[db] pgvector unavailable; retrieval disabled:', err);
        return false;
      }
    })();
  }
  return vectorReady;
}

export interface SimilarArticleRow extends Article {
  slug: string;
  similarity: number;
}

/** slug → embedded_hash for every row ('' = never embedded). */
export async function getEmbeddingStates(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!sql) return map;
  if (!(await ensureVectorSchema())) return map;
  const rows = (await sql`SELECT slug, embedded_hash FROM articles`) as Row[];
  for (const r of rows) map.set(String(r.slug), String(r.embedded_hash ?? ''));
  return map;
}

export async function updateEmbeddings(
  rows: { slug: string; embedding: number[]; embeddedHash: string }[],
): Promise<void> {
  if (!sql || rows.length === 0) return;
  if (!(await ensureVectorSchema())) return;
  for (const r of rows) {
    await sql`UPDATE articles SET embedding = ${toSqlVector(r.embedding)}::vector,
      embedded_hash = ${r.embeddedHash} WHERE slug = ${r.slug}`;
  }
}

// Digest layer (brain/02-backlog/22-persist-article-digests). Plain columns on
// the base schema — no extension needed, so they live in ensureSchema() rather
// than a guarded block like the vector layer.

/** slug → digest_hash for every row ('' = never digested). */
export async function getDigestStates(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!sql) return map;
  await ensureSchema();
  const rows = (await sql`SELECT slug, digest_hash FROM articles`) as Row[];
  for (const r of rows) map.set(String(r.slug), String(r.digest_hash ?? ''));
  return map;
}

export async function updateDigests(
  rows: { slug: string; digest: ArticleDigest; digestHash: string }[],
): Promise<void> {
  if (!sql || rows.length === 0) return;
  await ensureSchema();
  for (const r of rows) {
    // `::text::jsonb`, not `::jsonb`: postgres.js sees a jsonb-cast parameter and
    // JSON-encodes the bound value, so a pre-stringified object lands as a jsonb
    // *string* ("{\"tldr\":…}") that reads back as a string. Casting through text
    // forces the server to parse the literal into a jsonb object. Verified against
    // the live DB with jsonb_typeof() — a mocked-postgres test can't catch this.
    await sql`UPDATE articles SET digest = ${JSON.stringify(r.digest)}::text::jsonb,
      digest_hash = ${r.digestHash} WHERE slug = ${r.slug}`;
  }
}

/** url → persisted digest, for every article that has one. */
export async function getDigests(): Promise<Record<string, ArticleDigest>> {
  const out: Record<string, ArticleDigest> = {};
  if (!sql) return out;
  await ensureSchema();
  const rows = (await sql`SELECT url, digest FROM articles WHERE digest IS NOT NULL`) as Row[];
  for (const r of rows) out[String(r.url)] = r.digest as ArticleDigest;
  return out;
}

/** Top-k articles by cosine similarity to `vec` (unfiltered; caller applies the floor). */
export async function similarArticles(vec: number[], k: number): Promise<SimilarArticleRow[]> {
  if (!sql) return [];
  if (!(await ensureVectorSchema())) return [];
  const v = toSqlVector(vec);
  const rows = (await sql`
    SELECT slug, title, url, pub_date, description, body, summary, hero_image,
           1 - (embedding <=> ${v}::vector) AS similarity
    FROM articles WHERE embedding IS NOT NULL
    ORDER BY embedding <=> ${v}::vector
    LIMIT ${k}`) as Row[];
  return rows.map((r) => ({
    ...rowToArticle(r),
    slug: String(r.slug),
    similarity: Number(r.similarity),
  }));
}

type Row = Record<string, unknown>;
function rowToArticle(r: Row): Article {
  const pd = r.pub_date as string | Date | null;
  return {
    title: String(r.title ?? ''),
    url: String(r.url ?? ''),
    pubDate: pd ? new Date(pd).toISOString() : '',
    description: String(r.description ?? ''),
    body: String(r.body ?? ''),
    summary: String(r.summary ?? ''),
    heroImage: String(r.hero_image ?? ''),
  };
}

export async function getArticles(): Promise<Article[]> {
  if (!sql) return [];
  await ensureSchema();
  const rows = (await sql`
    SELECT slug, hash, title, url, pub_date, description, body, summary, hero_image
    FROM articles ORDER BY pub_date DESC NULLS LAST`) as Row[];
  return rows.map(rowToArticle);
}

export async function getKnownSummaries(): Promise<Map<string, { hash: string; summary: string }>> {
  const map = new Map<string, { hash: string; summary: string }>();
  if (!sql) return map;
  await ensureSchema();
  const rows = (await sql`SELECT slug, hash, summary FROM articles WHERE hash <> ''`) as Row[];
  for (const r of rows) map.set(String(r.slug), { hash: String(r.hash), summary: String(r.summary) });
  return map;
}

export async function upsertArticles(rows: ArticleRow[]): Promise<void> {
  if (!sql || rows.length === 0) return;
  await ensureSchema();
  for (const a of rows) {
    await sql`
      INSERT INTO articles (slug, hash, title, url, pub_date, description, body, summary, hero_image, updated_at)
      VALUES (${slugFromUrl(a.url)}, ${a.hash}, ${a.title}, ${a.url}, ${a.pubDate || null},
              ${a.description}, ${a.body}, ${a.summary}, ${a.heroImage}, now())
      ON CONFLICT (slug) DO UPDATE SET
        hash = EXCLUDED.hash, title = EXCLUDED.title, url = EXCLUDED.url,
        pub_date = EXCLUDED.pub_date, description = EXCLUDED.description, body = EXCLUDED.body,
        summary = EXCLUDED.summary, hero_image = EXCLUDED.hero_image, updated_at = now()`;
  }
}

/** Keep the `keep` newest articles by publish date (dateless last) and delete the rest. */
export async function pruneToLatest(keep: number): Promise<void> {
  if (!sql) return;
  await ensureSchema();
  await sql`DELETE FROM articles WHERE slug NOT IN (
    SELECT slug FROM articles ORDER BY pub_date DESC NULLS LAST, slug LIMIT ${keep})`;
}

export async function readMeta(): Promise<KbMeta> {
  if (!sql) return { lastSuccessfulFetch: null, lastError: null, embedBacklog: 0 };
  await ensureSchema();
  const rows = (await sql`SELECT last_successful_fetch, last_error, embed_backlog FROM kb_meta WHERE id = 1`) as Row[];
  if (rows.length === 0) return { lastSuccessfulFetch: null, lastError: null, embedBacklog: 0 };
  const r = rows[0];
  return {
    lastSuccessfulFetch: r.last_successful_fetch ? new Date(r.last_successful_fetch as string).getTime() : null,
    lastError: (r.last_error as string | null) ?? null,
    embedBacklog: Number(r.embed_backlog ?? 0),
  };
}

export async function writeMeta(patch: { lastSuccessfulFetch?: number | null; lastError?: string | null; embedBacklog?: number }): Promise<void> {
  if (!sql) return;
  await ensureSchema();
  const current = await readMeta();
  const nextFetch = patch.lastSuccessfulFetch !== undefined ? patch.lastSuccessfulFetch : current.lastSuccessfulFetch;
  const nextError = patch.lastError !== undefined ? patch.lastError : current.lastError;
  const nextBacklog = patch.embedBacklog !== undefined ? patch.embedBacklog : current.embedBacklog;
  const tsIso = nextFetch != null ? new Date(nextFetch).toISOString() : null;
  await sql`
    INSERT INTO kb_meta (id, last_successful_fetch, last_error, embed_backlog)
    VALUES (1, ${tsIso}, ${nextError}, ${nextBacklog})
    ON CONFLICT (id) DO UPDATE SET
      last_successful_fetch = EXCLUDED.last_successful_fetch, last_error = EXCLUDED.last_error,
      embed_backlog = EXCLUDED.embed_backlog`;
}
