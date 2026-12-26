// The stored-settings migration, and the default that made the whole thing necessary.
//
// Every one of 356 cached searches ran Exa's router while the adapter carried a comment saying
// keyword was the default — because the default lived in the client and said "auto". A default
// in one place and a comment in another is how that goes unnoticed for a week.
import { strict as assert } from "node:assert";
import { exaTypeFor } from "../src/exa.ts";
import { DEFAULT_SETTINGS } from "../src/types.ts";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

t("a stored \"auto\" becomes keyword", () => {
  assert.equal(exaTypeFor("auto"), "keyword");
});

t("a stored \"fast\" becomes keyword too", () => {
  // Also routing: Exa documents it as reduced latency over streamlined models, never as a named
  // retrieval mode.
  assert.equal(exaTypeFor("fast"), "keyword");
});

t("a stored \"neural\" is left alone", () => {
  // An explicit choice of a real mode. The migration exists to remove routing, not choice.
  assert.equal(exaTypeFor("neural"), "neural");
});

t("settings with no type at all get keyword", () => {
  assert.equal(exaTypeFor(undefined), "keyword");
  assert.equal(exaTypeFor(null), "keyword");
});

t("the shipped default is keyword, and the schema moved so stored settings migrate", () => {
  // The default is the thing that was actually wrong; a migration that never runs fixes nothing.
  assert.equal(DEFAULT_SETTINGS.type, "keyword");
  assert.ok(DEFAULT_SETTINGS.schema >= 17, `schema is ${DEFAULT_SETTINGS.schema}, below the bump`);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
