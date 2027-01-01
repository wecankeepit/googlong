// Puts the free models' client beside the built functions: wikiware/free.js as it stands in ../functions-wikiware, with the site's own
// public settings. One copy in git, and the grader and the prompt box ask the gateway the same way.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const from = new URL("../../functions-wikiware/", import.meta.url);
const to = new URL("../lib/free/", import.meta.url);
const { site, gateway } = createRequire(import.meta.url)(new URL("wikiware.settings.js", from).pathname);
mkdirSync(to, { recursive: true });
copyFileSync(new URL("wikiware/free.js", from), new URL("free.js", to));
writeFileSync(new URL("package.json", to), '{ "type": "commonjs" }\n');
writeFileSync(new URL("settings.js", to), `module.exports = ${JSON.stringify({ site, gateway })};\n`);
// This codebase holds no sealing words: what shows the gateway who asks is FREE_MODELS_KEY, made from them (src/freeModels.ts).
writeFileSync(new URL("secret.js", to), "module.exports = () => \"\";\n");
