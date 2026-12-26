export interface Collection {
  id: "eot";
  name: string;
  /** What a person may read about it. */
  about: string;
  /** Its crawls, newest first, each with its own index. */
  crawls: readonly string[];
  /** Where a record's `filename` is read from, without credentials. */
  base: string;
  /** The folder of a crawl's index: `cluster.summary` and the blocks it names. */
  index(crawl: string): string;
  /** Whether it may hold the domain's pages: one it does not cover is never asked. */
  covers(domain: string): boolean;
}

const EOT_BASE = "https://eotarchive.s3.amazonaws.com/";
export const EOT: Collection = {
  id: "eot",
  name: "End of Term Web Archive",
  about: "https://eotarchive.org/",
  crawls: ["EOT-2024", "EOT-2020", "EOT-2016", "EOT-2012", "EOT-2008", "EOT-2004"],
  base: EOT_BASE,
  index: (crawl) => `${EOT_BASE}eot-index/collections/${crawl}/indexes/`,
  covers: (domain) => /\.(gov|mil)$/.test(domain),
};
export const COLLECTIONS: readonly Collection[] = [EOT];

export const collectionsFor = (domain: string) => COLLECTIONS.filter((c) => c.covers(domain));
export const collectionOfCrawl = (crawl: string | undefined): Collection | null => COLLECTIONS.find((c) => c.crawls.includes(crawl ?? "")) ?? null;
/** The collection a record's file is in, by its path (`crawl-data/EOT-2016/…`); null for Common Crawl's. */
export const collectionOfFile = (file: string): Collection | null => collectionOfCrawl(/^crawl-data\/([^/]+)\//.exec(file)?.[1]);
