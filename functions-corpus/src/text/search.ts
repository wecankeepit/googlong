/**
 * The public search behind the text pages: `keywordSearch` through a version's index only. A version
 * with no index is refused, not scanned: a scan reads every page's text for one request, which is not
 * a cost to offer the public (PLAN, "Agent pages", "Cost and abuse").
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Reader } from "../vendor/corpusLayout.js";
import { keywordSearch, KeywordRefused, type KeywordAnswer } from "../read/keywordSearch.js";
import { readVersionIndex } from "../read/tiers.js";
import { TextRefused } from "./pages.js";

export async function publicSearch(o: { c: DuckDBConnection; reader: Reader; indexDir: (segment: string) => string; localize?: (segments: string[]) => Promise<void>; domain: string; version: number; query: string; page: number }): Promise<KeywordAnswer> {
  if (!(await readVersionIndex(o.reader, o.domain, o.version))) throw new TextRefused(`Version ${o.version} of ${o.domain} has no search index, so it is browsed by address here, not searched.`);
  try {
    return await keywordSearch(o);
  } catch (e) {
    if (e instanceof KeywordRefused) throw new TextRefused(e.message);
    throw e;
  }
}
