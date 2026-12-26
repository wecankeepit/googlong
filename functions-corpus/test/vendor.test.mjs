// The probe's client is the listing's client: src/vendor must be exactly what functions/src makes now.
//
// The paired control compares a request from the cloud with the same request from a home address.
// That comparison means nothing if the cloud half's client has drifted from the listing's, and a
// vendored copy drifts silently — so this regenerates it from functions/src and compares.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { ALLOW_NAMES, APP_SRC, COUNT_NAMES, STAGE_NAMES, EXTRACT_NAMES, PUBLISH_NAMES, REWRITES, LISTING_NAMES, MANIFEST_NAMES, MAP_NAMES, PARTS_NAMES, VENDOR_DIR, extract, vendoredFiles } from "../scripts/vendor-archive-client.mjs";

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

t("src/vendor is exactly what functions/src makes now", () => {
  for (const [name, want] of Object.entries(vendoredFiles())) {
    const got = readFileSync(resolve(VENDOR_DIR, name), "utf8");
    assert.ok(got === want, `src/vendor/${name} differs from functions/src: run \`npm run build\``);
  }
});

t("domains.ts is vendored whole, byte for byte after its two-line header", () => {
  const got = readFileSync(resolve(VENDOR_DIR, "domains.ts"), "utf8");
  assert.equal(got.split("\n").slice(2).join("\n"), readFileSync(resolve(APP_SRC, "domains.ts"), "utf8"));
});

t("from listing.ts, exactly the five declarations the query needs, each verbatim", () => {
  const got = readFileSync(resolve(VENDOR_DIR, "wayback-query.ts"), "utf8");
  const listing = readFileSync(resolve(APP_SRC, "listing.ts"), "utf8");
  for (const n of LISTING_NAMES) assert.match(got, new RegExp(`(const|function|interface) ${n}\\b`), n);
  // Every non-comment line of the vendored file occurs in listing.ts as written.
  for (const line of got.split("\n").slice(2).filter((l) => l.trim() && !/^\s*(\/\/|\*|\/\*)/.test(l))) {
    assert.ok(listing.includes(line), `not in functions/src/listing.ts: ${line}`);
  }
  assert.ok(!/^import /m.test(got), "the extracted declarations import nothing");
});

// The control: the comparison can see a difference. A one-character change upstream must fail it.
t("the map's rows: joinPages, MapPage and ManifestRow from domainMap.ts and ManifestLine from clone.ts, each verbatim; scope.ts whole", () => {
  const got = readFileSync(resolve(VENDOR_DIR, "map-rows.ts"), "utf8");
  const src = readFileSync(resolve(APP_SRC, "domainMap.ts"), "utf8") + readFileSync(resolve(APP_SRC, "clone.ts"), "utf8");
  for (const n of [...MAP_NAMES, ...MANIFEST_NAMES]) assert.match(got, new RegExp(`(const|function|interface|type) ${n}\\b`), n);
  // Every line past the generated imports occurs in the two sources as written.
  const body = got.split("\n").slice(2).filter((l) => l.trim() && !/^import /.test(l));
  for (const line of body) assert.ok(src.includes(line), `not in functions/src: ${line}`);
  assert.equal(readFileSync(resolve(VENDOR_DIR, "scope.ts"), "utf8").split("\n").slice(2).join("\n"), readFileSync(resolve(APP_SRC, "scope.ts"), "utf8"));
});

t("the allowlist: ALLOWED_EMAILS and requireAllowed from common.ts, verbatim, and nothing that initialises Firebase", () => {
  const got = readFileSync(resolve(VENDOR_DIR, "allow.ts"), "utf8");
  const common = readFileSync(resolve(APP_SRC, "common.ts"), "utf8");
  for (const n of ALLOW_NAMES) assert.match(got, new RegExp(`(const|function) ${n}\\b`), n);
  for (const line of got.split("\n").slice(2).filter((l) => l.trim() && !/^import /.test(l))) assert.ok(common.includes(line), `not in common.ts: ${line}`);
  assert.deepEqual(got.split("\n").filter((l) => /^import /.test(l)), ['import { HttpsError } from "firebase-functions/v2/https";']);
  assert.ok(!/initializeApp|getFirestore/.test(got));
});

t("a corpus of parts: selectVersion and the version's shapes from clone.ts, each verbatim", () => {
  const got = readFileSync(resolve(VENDOR_DIR, "clone-parts.ts"), "utf8");
  const clone = readFileSync(resolve(APP_SRC, "clone.ts"), "utf8");
  for (const n of PARTS_NAMES) assert.match(got, new RegExp(`(const|function|interface) ${n}\\b`), n);
  for (const line of got.split("\n").slice(2).filter((l) => l.trim() && !/^import /.test(l))) assert.ok(clone.includes(line), `not in clone.ts: ${line}`);
});

t("control: a changed upstream module is caught", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "vendor-"));
  const changed = resolve(dir, "listing.ts");
  copyFileSync(resolve(APP_SRC, "listing.ts"), changed);
  const text = readFileSync(changed, "utf8");
  // A line of the query (S14: it no longer collapses); the control would pass vacuously if the line were not there.
  assert.ok(text.includes('filter: "statuscode:2[0-9][0-9]"'), "the control's target is in listing.ts");
  writeFileSync(changed, text.replace('filter: "statuscode:2[0-9][0-9]"', 'filter: "statuscode:2[0-9][0-9] "'));
  assert.notEqual(extract(changed, LISTING_NAMES), extract(resolve(APP_SRC, "listing.ts"), LISTING_NAMES));
  assert.throws(() => extract(changed, [...LISTING_NAMES, "noSuchDeclaration"]), /not found/);
});

t("the corpus cloner's extraction and publish: clone.ts's and common.ts's declarations, each verbatim", () => {
  const src = readFileSync(resolve(APP_SRC, "clone.ts"), "utf8") + readFileSync(resolve(APP_SRC, "common.ts"), "utf8");
  for (const [file, names] of [["extract.ts", [...EXTRACT_NAMES, ...COUNT_NAMES]], ["publish.ts", PUBLISH_NAMES]]) {
    const got = readFileSync(resolve(VENDOR_DIR, file), "utf8");
    for (const n of names) assert.match(got, new RegExp(`(const|function|interface|type) ${n}\\b`), `${file}: ${n}`);
    for (const line of got.split("\n").slice(2).filter((l) => l.trim() && !/^import /.test(l))) assert.ok(src.includes(line), `${file}, not in functions/src: ${line}`);
  }
});

t("the listing's Wayback stage: waybackStep and what it needs from listing.ts, each verbatim; wayback.ts whole", () => {
  const got = readFileSync(resolve(VENDOR_DIR, "wayback-stage.ts"), "utf8");
  const listing = readFileSync(resolve(APP_SRC, "listing.ts"), "utf8");
  for (const n of STAGE_NAMES) assert.match(got, new RegExp(`(const|function|interface|type) ${n}\\b`), n);
  for (const line of got.split("\n").slice(2).filter((l) => l.trim() && !/^import /.test(l))) assert.ok(listing.includes(line), `not in listing.ts: ${line}`);
  assert.equal(readFileSync(resolve(VENDOR_DIR, "wayback.ts"), "utf8").split("\n").slice(2).join("\n"), readFileSync(resolve(APP_SRC, "wayback.ts"), "utf8"));
});

t("objectStore.ts whole, and corpusLayout.ts whole but for its one rewritten import", () => {
  assert.equal(readFileSync(resolve(VENDOR_DIR, "objectStore.ts"), "utf8").split("\n").slice(2).join("\n"), readFileSync(resolve(APP_SRC, "objectStore.ts"), "utf8"));
  let want = readFileSync(resolve(APP_SRC, "corpusLayout.ts"), "utf8");
  for (const [a, b] of REWRITES["corpusLayout.ts"]) {
    assert.ok(want.includes(a), `the rewrite's source line is gone upstream: ${a}`);
    want = want.replace(a, b);
  }
  assert.equal(readFileSync(resolve(VENDOR_DIR, "corpusLayout.ts"), "utf8").split("\n").slice(2).join("\n"), want);
});

t("the same undici, Readability and linkedom: pinned here to the versions functions/ locks", () => {
  const appLock = JSON.parse(readFileSync(resolve(APP_SRC, "../package-lock.json"), "utf8"));
  const here = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const hereLock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  for (const dep of ["undici", "@mozilla/readability", "linkedom"]) {
    const app = appLock.packages[`node_modules/${dep}`].version;
    assert.equal(here.dependencies[dep], app, dep);
    assert.equal(hereLock.packages[`node_modules/${dep}`].version, app, dep);
  }
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
