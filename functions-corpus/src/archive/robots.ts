/**
 * robots.txt, read and honoured by the worker before it fetches from a publisher's own host (contract
 * home-fetch §10.3; RFC 9309). onebrowser enforces that robots.txt was asked for; honouring its rules
 * is ours. The group for our product token (`googlong-corpus`) if the file has one, else `*`; within it
 * the longest matching rule wins, and an allow wins a tie. `*` matches any run of characters and a
 * trailing `$` anchors the end. No group, or no matching rule, allows.
 */

/** The product token our User-Agent leads with (`ARCHIVE_UA`). */
export const ROBOTS_TOKEN = "googlong-corpus";
/** How long a host's robots.txt is trusted, as onebrowser's robots-first record (§10.3). */
export const ROBOTS_TTL_MS = 24 * 3_600_000;

export interface Rule {
  allow: boolean;
  path: string;
}
export interface Group {
  agents: string[];
  rules: Rule[];
}

export function parseRobots(text: string): Group[] {
  const groups: Group[] = [];
  let cur: Group | null = null;
  // A run of user-agent lines opens one group; a rule after them closes the run.
  let inAgents = false;
  for (const raw of text.split(/\r?\n|\r/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (!cur || !inAgents) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      inAgents = true;
    } else if (field === "allow" || field === "disallow") {
      inAgents = false;
      if (!cur) continue;
      // An empty disallow allows everything: it is no rule.
      if (field === "disallow" && value === "") continue;
      cur.rules.push({ allow: field === "allow", path: value });
    } else {
      inAgents = false;
    }
  }
  return groups;
}

/** The rules that apply to `token`: every group naming it (case-insensitive), else every `*` group. */
export function rulesFor(groups: readonly Group[], token = ROBOTS_TOKEN): Rule[] {
  const t = token.toLowerCase();
  const mine = groups.filter((g) => g.agents.includes(t));
  return (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const re = new RegExp(`^${body.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}${anchored ? "$" : ""}`);
  return re.test(path);
}

/** Whether `pathAndQuery` may be fetched under `rules`. */
export function allowed(rules: readonly Rule[], pathAndQuery: string): boolean {
  let best: Rule | null = null;
  for (const r of rules) {
    if (!matches(r.path, pathAndQuery)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best ? best.allow : true;
}

/** A host's robots.txt as last read: its status and, for a 200, its text. */
export interface RobotsEntry {
  at: number;
  status: number;
  text?: string;
}

/** Where the worker keeps each host's robots.txt between children (main.ts: a file a host under the worker's home). */
export interface RobotsCache {
  get(host: string): RobotsEntry | null;
  set(host: string, e: RobotsEntry): void;
}

export function memRobotsCache(): RobotsCache & { m: Map<string, RobotsEntry> } {
  const m = new Map<string, RobotsEntry>();
  return { m, get: (h) => m.get(h) ?? null, set: (h, e) => void m.set(h, e) };
}

/** What an entry says of a host's paths: a 200's rules; any other 4xx, none (RFC 9309 2.3.1.3). */
export function rulesOfEntry(e: RobotsEntry): Rule[] {
  return e.status === 200 && e.text !== undefined ? rulesFor(parseRobots(e.text)) : [];
}
