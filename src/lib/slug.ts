/**
 * Canonical article slug: the DB primary key and the join key for embeddings,
 * digests and citation chips. Client-safe (no server imports).
 *
 * claude.com moved posts from /blog/<slug> to /resources/articles/<slug> in
 * Oct 2026, keeping the slugs. Both shapes must resolve to the same slug so rows
 * stored under the old URLs stay the same article.
 */
export function slugFromUrl(url: string): string {
  const m = url.match(/\/(?:blog|resources\/articles)\/([^/?#]+)/);
  return m ? m[1] : url;
}
