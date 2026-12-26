/**
 * Which Exa retrieval mode to use, from whatever the settings hold.
 *
 * The same rule the server applies, deliberately duplicated in one line rather than shared
 * through a module the bundler would have to reach across: anything that is not an explicitly
 * named retrieval mode becomes keyword, because the alternative is Exa's router — and routing is
 * the thing being rejected. `neural` survives because it names a real mode and the user is about
 * to want it.
 *
 * Used both for the stored-settings migration and as the value sent with a search, so a saved
 * `auto` from before schema 17 cannot come back through either door.
 */
import type { ExaType } from "./types";

export function exaTypeFor(stored: unknown): ExaType {
  return stored === "neural" ? "neural" : "keyword";
}
