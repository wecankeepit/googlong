// The default Firebase app when a request carries a sign-in token (src/app.ts; PLAN, "The corpus callables
// failed for every signed-in request"). Each case is its own process: an app, once made, stays.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack ?? e.message}`);
  }
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SDK = join(root, "node_modules/firebase-functions/lib/common/app.js");
/** What a handler does: `signed` first makes the app firebase-functions checks a token with. */
const run = (signed, ready) =>
  execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `
      import { createRequire } from "node:module";
      import { getApps, initializeApp } from "firebase-admin/app";
      import { getFirestore } from "firebase-admin/firestore";
      ${signed ? `createRequire(import.meta.url)(${JSON.stringify(SDK)}).getApp();` : ""}
      ${ready}
      try { getFirestore(); console.log("ok " + getApps().map((a) => a.name).join(",")); } catch (e) { console.log("threw " + e.message); }`],
    { cwd: root, encoding: "utf8", env: { ...process.env, GCLOUD_PROJECT: "demo-app-test", FIREBASE_CONFIG: JSON.stringify({ projectId: "demo-app-test" }) } }
  ).trim();
const ENSURE = `await (await import(${JSON.stringify(join(root, "lib/app.js"))})).ensureApp();`;
const OLD = "if (!getApps().length) initializeApp();";

await t("control: the old guard fails after a token was checked, and only then", () => {
  assert.match(run(true, OLD), /^threw The default Firebase app does not exist/);
  assert.equal(run(false, OLD), "ok [DEFAULT]");
});
await t("ensureApp makes the default app with and without a token, and once", () => {
  assert.equal(run(true, ENSURE), "ok __FIREBASE_FUNCTIONS_SDK__,[DEFAULT]");
  assert.equal(run(false, ENSURE), "ok [DEFAULT]");
  assert.equal(run(true, ENSURE + ENSURE), "ok __FIREBASE_FUNCTIONS_SDK__,[DEFAULT]");
});
await t("no other file here makes an app", () => {
  const src = join(root, "src");
  const files = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
  assert.ok(files.includes("app.ts") && files.length > 40, "the walk sees the sources");
  assert.deepEqual(files.filter((f) => f !== "app.ts" && /\binitializeApp\s*\(|getApps\s*\(/.test(readFileSync(join(src, f), "utf8"))), []);
});

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("app: all passed");
