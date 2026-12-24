import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the Anthropic SDK (no live calls) and the DB layer (control source of truth).
const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({ default: vi.fn(() => ({ messages: { create: createMock } })) }));

const db = vi.hoisted(() => ({
  getArticles: vi.fn(), getKnownSummaries: vi.fn(), upsertArticles: vi.fn(), pruneToLatest: vi.fn(),
  readMeta: vi.fn(), writeMeta: vi.fn(),
  slugFromUrl: (u: string) => (u.match(/\/resources\/articles\/([^/?#]+)/)?.[1] ?? u),
}));
vi.mock('@/lib/db', () => db);

const embedArticles = vi.hoisted(() => ({ embedStaleArticles: vi.fn() }));
vi.mock('@/lib/embedArticles', () => embedArticles);

const digestMod = vi.hoisted(() => ({ digestStaleArticles: vi.fn() }));
vi.mock('@/lib/digest', () => digestMod);

const ORIGIN = 'https://claude.com';
const articleRow = (slug: string) => ({
  title: `T ${slug}`, url: `${ORIGIN}/resources/articles/${slug}`, pubDate: '2026-06-10T09:00:00.000Z',
  description: 'd', body: 'b', summary: 's', heroImage: '',
});

function htmlResponse(body: string, ok = true, status = 200): Response {
  return { ok, status, text: () => Promise.resolve(body) } as unknown as Response;
}
function indexHtml() {
  return `<!doctype html><html><body><main>
    <article><a href="/resources/articles/post-a">Post A</a><time datetime="2026-06-10T09:00:00.000Z">x</time></article>
  </main></body></html>`;
}
function articleHtml() {
  const ld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'BlogPosting', headline: 'Post A', datePublished: '2026-06-10T09:00:00.000Z', description: 'JSON-LD desc.' }] };
  return `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head>
    <body><main><p>Body paragraph.</p></main></body></html>`;
}
function makeFetchMock() {
  return vi.fn((input: string | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === `${ORIGIN}/resources/articles`) return Promise.resolve(htmlResponse(indexHtml()));
    return Promise.resolve(htmlResponse(articleHtml()));
  });
}
async function freshScraper() { vi.resetModules(); return import('./scraper'); }

beforeEach(() => {
  vi.restoreAllMocks();
  createMock.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'Canned.' }] });
  db.getArticles.mockReset().mockResolvedValue([]);
  db.getKnownSummaries.mockReset().mockResolvedValue(new Map());
  db.upsertArticles.mockReset().mockResolvedValue(undefined);
  db.pruneToLatest.mockReset().mockResolvedValue(undefined);
  db.readMeta.mockReset().mockResolvedValue({ lastSuccessfulFetch: null, lastError: null });
  db.writeMeta.mockReset().mockResolvedValue(undefined);
  embedArticles.embedStaleArticles.mockReset().mockResolvedValue({ embedded: 0, backlog: 0 });
  digestMod.digestStaleArticles.mockReset().mockResolvedValue({ digested: 0, failed: 0 });
});
afterEach(() => vi.unstubAllGlobals());

describe('getClaudeArticles — DB-first', () => {
  it('serves fresh DB rows without scraping or summarizing', async () => {
    db.getArticles.mockResolvedValue([articleRow('post-a')]);
    db.readMeta.mockResolvedValue({ lastSuccessfulFetch: Date.now(), lastError: null });
    const fetchMock = makeFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const { getClaudeArticles } = await freshScraper();
    const out = await getClaudeArticles();
    expect(out).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('self-heals on an empty DB: scrapes, summarizes, persists, returns rows', async () => {
    db.getArticles.mockResolvedValue([]); // empty → self-heal
    vi.stubGlobal('fetch', makeFetchMock());
    const { getClaudeArticles } = await freshScraper();
    const out = await getClaudeArticles();
    expect(out.length).toBeGreaterThan(0);
    expect(createMock).toHaveBeenCalled();
    expect(db.upsertArticles).toHaveBeenCalled();
    expect(db.writeMeta).toHaveBeenCalledWith(expect.objectContaining({ lastError: null }));
  });

  it('self-heals when the DB is stale (older than the threshold)', async () => {
    db.getArticles.mockResolvedValue([articleRow('post-a')]);
    db.readMeta.mockResolvedValue({ lastSuccessfulFetch: Date.now() - 27 * 60 * 60 * 1000, lastError: null });
    const fetchMock = makeFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const { getClaudeArticles } = await freshScraper();
    await getClaudeArticles();
    expect(fetchMock).toHaveBeenCalled(); // 27h > 26h threshold → scraped
  });

  it('collapses two concurrent cold reads into a single scrape (single-flight)', async () => {
    db.getArticles.mockResolvedValue([]);
    const fetchMock = makeFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const { getClaudeArticles } = await freshScraper();
    await Promise.all([getClaudeArticles(), getClaudeArticles()]);
    const indexCalls = fetchMock.mock.calls.filter(([u]) => String(u) === `${ORIGIN}/resources/articles`);
    expect(indexCalls).toHaveLength(1);
  });

  it('on scrape failure serves last-good DB rows, records the error, and keeps the clock', async () => {
    db.getArticles.mockResolvedValue([articleRow('post-a')]); // last-good lives in the DB now
    db.readMeta.mockResolvedValue({ lastSuccessfulFetch: 0, lastError: null }); // 0 = never → forces self-heal
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('network'))));
    const { getClaudeArticles, getIngestionStatus } = await freshScraper();
    const out = await getClaudeArticles();
    expect(out).toHaveLength(1); // served from DB, not []
    expect(db.writeMeta).toHaveBeenCalledWith(expect.objectContaining({ lastError: expect.any(String) }));
    expect(getIngestionStatus().lastError).toBeTruthy();
  });

  it('embeds stale articles after persisting (force path)', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    const scraper = await freshScraper();
    await scraper.getClaudeArticles({ force: true });
    expect(embedArticles.embedStaleArticles).toHaveBeenCalledTimes(1);
    const arg = embedArticles.embedStaleArticles.mock.calls[0][0];
    expect(arg[0]).toMatchObject({ url: 'https://claude.com/resources/articles/post-a' });
  });

  it('a successful scrape hands the upserted rows to digestStaleArticles', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    const scraper = await freshScraper();
    await scraper.getClaudeArticles({ force: true });
    expect(digestMod.digestStaleArticles).toHaveBeenCalledTimes(1);
    const rows = digestMod.digestStaleArticles.mock.calls[0][0];
    expect(rows).toEqual(db.upsertArticles.mock.calls[0][0]);
  });

  it('getIngestionStatus reflects kb_meta after a DB-hit read', async () => {
    // 30 min ago: within the 26h stale threshold, so this is a fresh DB hit (no
    // self-heal). Anchored to Date.now() so the test is clock-independent.
    const ts = Date.now() - 30 * 60 * 1000;
    db.getArticles.mockResolvedValue([articleRow('post-a')]);
    db.readMeta.mockResolvedValue({ lastSuccessfulFetch: ts, lastError: null });
    const fetchMock = makeFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const { getClaudeArticles, getIngestionStatus } = await freshScraper();
    await getClaudeArticles();
    const s = getIngestionStatus();
    expect(fetchMock).not.toHaveBeenCalled(); // DB hit, not a self-heal scrape
    expect(s.count).toBe(1);
    expect(s.lastSuccessfulFetch).toBe(new Date(ts).toISOString());
    expect(s.lastError).toBeNull();
  });
});

describe('ingest: discovery and retention', () => {
  const INDEX = `${ORIGIN}/resources/articles`;
  const rss = (slugs: string[]) =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>Claude</title>${slugs
      .map((s) => `<item><title>Feed &amp; ${s}</title><link>${INDEX}/${s}</link>
        <pubDate>Mon, 21 Dec 2026 19:34:45 GMT</pubDate></item>`)
      .join('')}</channel></rss>`;
  /** Route by exact URL; anything unlisted is an article page. */
  function stubSite(pages: Record<string, Response>) {
    vi.stubGlobal('fetch', vi.fn((u: string | URL) =>
      Promise.resolve(pages[String(u)] ?? htmlResponse(articleHtml()))));
  }
  const upserted = () => db.upsertArticles.mock.calls[0][0] as { url: string; title: string; body: string }[];

  it('records an error and keeps the clock when the site yields no articles', async () => {
    // Regression: the Oct 2026 /blog move produced 200s with zero matching links.
    const last = Date.now() - 3_600_000;
    db.getArticles.mockResolvedValue([articleRow('old')]);
    db.readMeta.mockResolvedValue({ lastSuccessfulFetch: last, lastError: null });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSite({
      [INDEX]: htmlResponse('<main><a href="/moved-again/x">X</a></main>'),
      [`${INDEX}/rss.xml`]: htmlResponse('<html></html>'),
    });
    const { getClaudeArticles, getIngestionStatus } = await freshScraper();
    const out = await getClaudeArticles({ force: true });
    expect(out.map((a) => a.url)).toEqual([articleRow('old').url]);
    expect(db.writeMeta).toHaveBeenCalledTimes(1);
    expect(db.writeMeta).toHaveBeenCalledWith({ lastError: expect.stringContaining('no articles') });
    expect(getIngestionStatus().lastSuccessfulFetch).toBe(new Date(last).toISOString());
  });

  it('ingests the union of feed and index, once per article', async () => {
    stubSite({
      [INDEX]: htmlResponse(indexHtml()),
      [`${INDEX}/rss.xml`]: htmlResponse(rss(['post-a', 'feed-only'])),
    });
    const { getClaudeArticles } = await freshScraper();
    await getClaudeArticles({ force: true });
    expect(upserted().map((r) => r.url).sort()).toEqual([`${INDEX}/feed-only`, `${INDEX}/post-a`]);
    expect(upserted().find((r) => r.url.endsWith('feed-only'))?.title).toBe('Feed & feed-only');
  });

  it('still ingests from the feed when the index page is down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSite({
      [INDEX]: htmlResponse('', false, 500),
      [`${INDEX}/rss.xml`]: htmlResponse(rss(['feed-only'])),
    });
    const { getClaudeArticles, getIngestionStatus } = await freshScraper();
    await getClaudeArticles({ force: true });
    expect(upserted()).toHaveLength(1);
    expect(getIngestionStatus().lastError).toBeNull();
  });

  it('serves stored articles that this run did not discover', async () => {
    db.getArticles.mockResolvedValue([articleRow('post-a'), articleRow('aged-out')]);
    vi.stubGlobal('fetch', makeFetchMock());
    const { getClaudeArticles, getIngestionStatus } = await freshScraper();
    const out = await getClaudeArticles({ force: true });
    expect(out.map((a) => a.url)).toContain(articleRow('aged-out').url);
    expect(getIngestionStatus().count).toBe(2);
  });

  it('caps the knowledge base at the 50 newest articles', async () => {
    // 55 posts, one per day: post-01 is the oldest, post-55 the newest.
    const slugs = Array.from({ length: 55 }, (_, i) => `post-${String(i + 1).padStart(2, '0')}`);
    const dated = (day: number) => {
      const ld = { '@type': 'BlogPosting', headline: 'P', datePublished: new Date(Date.UTC(2026, 9, day)).toISOString() };
      return htmlResponse(`<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head>
        <body><main><p>Body ${day}.</p></main></body></html>`);
    };
    stubSite({
      [INDEX]: htmlResponse('', false, 500),
      [`${INDEX}/rss.xml`]: htmlResponse(rss(slugs)),
      ...Object.fromEntries(slugs.map((s, i) => [`${INDEX}/${s}`, dated(i + 1)])),
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { getClaudeArticles } = await freshScraper();
    const out = await getClaudeArticles({ force: true });
    const kept = upserted().map((r) => r.url.split('/').pop());
    expect(kept).toHaveLength(50);
    expect(kept[0]).toBe('post-55');
    expect(kept.at(-1)).toBe('post-06');
    expect(createMock).toHaveBeenCalledTimes(50); // the 5 oldest are never summarized
    expect(db.pruneToLatest).toHaveBeenCalledWith(50);
    expect(out).toHaveLength(50);
  });

  it('does not overwrite a stored article when its page fails to load', async () => {
    db.getKnownSummaries.mockResolvedValue(new Map([['post-a', { hash: 'h', summary: 's' }]]));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSite({
      [INDEX]: htmlResponse(indexHtml()),
      [`${INDEX}/rss.xml`]: htmlResponse(rss(['feed-only'])),
      [`${INDEX}/post-a`]: htmlResponse('', false, 503),
    });
    const { getClaudeArticles } = await freshScraper();
    await getClaudeArticles({ force: true });
    expect(upserted().map((r) => r.url)).toEqual([`${INDEX}/feed-only`]);
  });

  it('takes card titles from the heading and keeps page furniture out of the body', async () => {
    stubSite({
      [INDEX]: htmlResponse(`<main><a href="/resources/articles/post-a"><span>Article Dec 21, 2026</span>
        <h3>Real Title</h3><p>Blurb</p></a></main>`),
      [`${INDEX}/post-a`]: htmlResponse(`<body><nav><p>Crumbs</p></nav><main><article><p>Real text.</p>
        <section class="RelatedPosts-module__root"><p>Explore more</p><a href="/x"><p>Newest post</p></a></section>
        </article><section><div class="NewsletterDeveloper__card"><p>Subscribe</p></div></section></main></body>`),
    });
    const { getClaudeArticles } = await freshScraper();
    await getClaudeArticles({ force: true });
    expect(upserted()[0]).toMatchObject({ title: 'Real Title', body: 'Real text.' });
  });
});
