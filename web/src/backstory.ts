/**
 * Stopping one backstory from being written several times over.
 *
 * The per-domain and per-channel backstories are cached on the server by (language, name), but
 * the client enriches six hits at once. When a key is cold, six hits from one channel all miss
 * the cache together and each buys its own sentence: in one SERP, FOX News carried three
 * different backstories and FOX Business two. It is wasted money, and worse, the same station
 * described three different ways on one page reads like a bug — which it is.
 *
 * The fix is ordering, not locking: the first hit of a key goes ahead, and any other hit of the
 * same key waits for it to finish before asking. By then the cache is warm and they all get the
 * same sentence for free.
 */
import type { SearchResultItem } from "./types";

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The backstory this result would ask for, or null when it asks for none.
 *
 * Mirrors what the server actually caches per kind — domain for pages, channel for video and
 * broadcast, show for podcasts, author for books, venue for papers. A key that does not match
 * the server's would serialise the wrong hits: harmless, but it would leave the real duplicate
 * calls in place, which is the entire point.
 */
export function backstoryKey(r: SearchResultItem): string | null {
  const at = (prefix: string, v: string | undefined | null) => (v ? `${prefix}:${norm(v)}` : null);
  switch (r.kind) {
    case "video":
    case "broadcast":
    case "audio":
      return at("channel", r.channel);
    case "podcast":
      return at("show", r.show);
    case "book":
      return at("author", r.author);
    // A paper's backstory is its venue. Papers without one are either resolver links, which get
    // a per-page venue sentence that is not shared with anything, or domain-keyed — rare enough
    // that it is not worth keeping a copy of the server's resolver list in sync here.
    case "paper":
      return at("venue", r.venue);
    default:
      return at("domain", r.domain);
  }
}

/**
 * Runs work, letting the first caller for a key finish before any later caller starts.
 *
 * Later callers are not blocked on each other — once the leader has settled the cache is warm,
 * so they may all proceed at once. The leader releases in a `finally`, because a follower left
 * waiting on a call that threw would never enrich at all.
 */
export class KeyGate {
  private leaders = new Map<string, Promise<void>>();

  async run<T>(key: string | null, work: () => Promise<T>): Promise<T> {
    if (!key) return work();
    const leader = this.leaders.get(key);
    if (leader) {
      await leader;
      return work();
    }
    let release!: () => void;
    this.leaders.set(key, new Promise<void>((resolve) => (release = resolve)));
    try {
      return await work();
    } finally {
      release();
    }
  }
}
