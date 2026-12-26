// The cube engine (facets.ts `cubeRows`, `prepare(rows, pathLevels)`): the same answer as the row
// engine, value for value, for every question inside the cube's resolution, and a refusal
// (`NeedsFiles`) past it. Imported by facets.test.mjs; also run by
// functions-corpus/scripts/cube-equality.mjs over paulgraham.com's real map and fda.gov's synthetic size.
import { strict as assert } from "node:assert";

/** Equal, with sums of non-integers (age) allowed to differ by the order they were added in. */
export function sameAnswer(a, b, at = "answer") {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isInteger(a) && Number.isInteger(b)) assert.equal(a, b, at);
    else assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${at}: ${a} vs ${b}`);
    return;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    assert.equal(a, b, at);
    return;
  }
  assert.equal(Array.isArray(a), Array.isArray(b), `${at}: array`);
  const ka = Object.keys(a).filter((k) => a[k] !== undefined).sort();
  const kb = Object.keys(b).filter((k) => b[k] !== undefined).sort();
  assert.deepEqual(ka, kb, `${at}: keys`);
  for (const k of ka) sameAnswer(a[k], b[k], `${at}.${k}`);
}

/**
 * The questions: the default view (url:1, files) and the others a reader reaches in a click or two,
 * each facet kind at each depth the cube answers, each measure, a zoom (`within`, "N more" included),
 * and a small budget so folding is exercised.
 */
export function cubeViews(top) {
  const views = [
    { name: "default: url:1 by files", path: [{ kind: "url", depth: 1 }], measure: "files" },
    { name: "url:2 by bytes", path: [{ kind: "url", depth: 2 }], measure: "bytes" },
    { name: "time:2 then source:1 by files", path: [{ kind: "time", depth: 2 }, { kind: "source", depth: 1 }], measure: "files" },
    { name: "mime:2 by bytes", path: [{ kind: "mime", depth: 2 }], measure: "bytes" },
    { name: "source:2 then mime:1 by age", path: [{ kind: "source", depth: 2 }, { kind: "mime", depth: 1 }], measure: "age" },
    { name: "cloned:2 then length by tokens", path: [{ kind: "text", depth: 2 }, { kind: "length", depth: 1 }], measure: "tokens" },
    { name: "url:1 then time:1 by depth", path: [{ kind: "url", depth: 1 }, { kind: "time", depth: 1 }], measure: "depth" },
    { name: "url:2 folded to 12 tiles", path: [{ kind: "url", depth: 2 }], measure: "files", budget: 12 },
  ];
  if (top) {
    views.push({ name: `within ${top.v} at url:1, url:1`, path: [{ kind: "url", depth: 1 }], measure: "files", within: [[[{ k: "url", d: 1, v: top.v }]]] });
    views.push({ name: `within "not ${top.v}" at url:1, mime:1`, path: [{ kind: "mime", depth: 1 }], measure: "bytes", within: [[[{ k: "url", d: 1, not: [top.v] }]]] });
  }
  return views;
}

/** The files a drill-down reads (facets.ts `drillRead`), taken from rows held in memory: what the corpus reads from Parquet. */
export function drillFrom(f, rows, within) {
  const read = f.drillRead(within);
  if (!read) return { rows, paths: rows.map((r) => r.p) };
  return {
    rows: rows.filter((r) => read.rows.some((x) => `${r.h}${r.p}`.startsWith(x))),
    paths: rows.filter((r) => r.p.startsWith(read.paths)).map((r) => r.p),
  };
}

/**
 * Every view equal between the row engine and the cube's at `cut`; a view the cube refuses
 * (`NeedsFiles`) is answered from the files a drill-down reads (`drillDataset`) and must be equal too.
 * `records`: the cube goes through its file records (`cubeRecord`, JSON, `cubeRowOf`) first.
 */
export function compareCube(f, rows, cut, { records = false } = {}) {
  const t0 = performance.now();
  let cube = f.cubeRows(rows, cut);
  if (records) cube = JSON.parse(JSON.stringify(cube.map(f.cubeRecord))).map(f.cubeRowOf);
  const t1 = performance.now();
  const rowDs = f.prepare(rows);
  const cubeDs = f.prepare(cube, cut);
  const t2 = performance.now();
  const first = f.facetTree(rowDs, [{ kind: "url", depth: 1 }], "files");
  const top = first.root.k?.find((k) => !k.o && k.f > 1);
  const out = [];
  for (const v of cubeViews(top)) {
    const a0 = performance.now();
    const a = f.facetTree(rowDs, v.path, v.measure, v.within ?? [], v.budget);
    const a1 = performance.now();
    let b;
    try {
      b = f.facetTree(cubeDs, v.path, v.measure, v.within ?? [], v.budget);
    } catch (e) {
      if (!(e instanceof f.NeedsFiles)) throw e;
      const d = drillFrom(f, rows, v.within ?? []);
      const d0 = performance.now();
      const drilled = f.facetTree(f.drillDataset(d.rows, d.paths, cubeDs), v.path, v.measure, v.within ?? [], v.budget);
      const d1 = performance.now();
      sameAnswer(drilled, a, `${v.name} (drilled)`);
      out.push({ view: v.name, tiles: a.tiles, rowMs: +(a1 - a0).toFixed(1), cube: "needs files", drillRows: d.rows.length, drillPaths: d.paths.length, drillMs: +(d1 - d0).toFixed(1) });
      continue;
    }
    const a2 = performance.now();
    sameAnswer(b, a, v.name);
    out.push({ view: v.name, tiles: a.tiles, rowMs: +(a1 - a0).toFixed(1), cubeMs: +(a2 - a1).toFixed(1) });
  }
  return { cube, files: rows.length, cubeRows: cube.length, buildMs: +(t1 - t0).toFixed(0), prepareMs: +(t2 - t1).toFixed(0), views: out };
}

export async function cubeCases(t, f) {
  const row = (h, p, o = {}) => ({ h, p, u: `https://${h}${p}`, a: 1, cc: 1, wb: 0, sm: 0, m: "2024-05", sl: null, cm: null, w: null, v: 0, k: null, ts: null, bl: 100, mt: "text/html", ...o });
  const rows = [
    row("ex.com", "/"),
    row("ex.com", "/about.html", { wb: 1, m: "2023-01" }),
    row("ex.com", "/a/"),
    row("ex.com", "/a/x.html", { w: 800, cm: "2024-06", k: 1000, ts: "cc", sl: "2024-09", sm: 1 }),
    row("ex.com", "/a/y.html", { w: 9000, cm: "2024-06", k: 12000, ts: "wb" }),
    row("ex.com", "/a/b/c.html", { bl: null }),
    row("ex.com", "/a/b/d.html", { mt: null, mg: 1, cc: 0, sm: 1, m: null, sl: "2022-02" }),
    row("ex.com", "/a/b/e/f.pdf", { mt: null, mg: 1, cc: 0, sm: 1, m: null }),
    row("ex.com", "/a/b/e/g.doc", { mt: null, mg: 1, cc: 0, sm: 1, m: null }),
    row("ex.com", "/a/b/?q=1", { mt: "unknown" }),
    row("ex.com", "/img/1.png", { mt: "image/png", bl: 5000 }),
    row("ex.com", "/img/2.png", { mt: "image/png", bl: 7000 }),
    ...Array.from({ length: 24 }, (_, i) => row("ex.com", `/n/${i}/p.html`, { m: `201${i % 3}-0${1 + (i % 2)}` })),
    ...Array.from({ length: 6 }, (_, i) => row("ex.com", `/d/e/${i}/x.html`, { bl: 10 * i })),
    row("other.org", "/z/q.html"),
    row("other.org", "/z/r/s.html", { a: 0, cc: 0, w: 100, cm: "2025-01", ts: null }),
  ];

  const M1 = { path: 1, time: 2 };
  const M2 = { path: 2, time: 2 };
  const Y1 = { path: 1, time: 1 };
  const T0 = { path: 0, time: 2 };

  await t("cube: every view the cube answers equals the row engine's, at 1 and 2 path levels; the rest equal through a drill-down", () => {
    // ex.com holds 42 of 44 files, so it is hoisted: URL level 1 is its first path level.
    const one = compareCube(f, rows, M1);
    const two = compareCube(f, rows, M2);
    assert.ok(two.cubeRows < rows.length && one.cubeRows < two.cubeRows);
    // At one path level the cube answers URL level 1 and refuses level 2 and a zoom into a level-1 group.
    assert.deepEqual(one.views.filter((v) => v.cube).map((v) => v.view), ["url:2 by bytes", "url:2 folded to 12 tiles", "within ex.com/n/ at url:1, url:1"]);
    assert.deepEqual(two.views.filter((v) => v.cube), []);
    // The zooms ran, and the folded view folded.
    assert.equal(two.views.length, 10);
    assert.ok(f.facetTree(f.prepare(rows), [{ kind: "url", depth: 2 }], "files", [], 12).folded.groups > 0);
  });

  await t("cube: one row a key, the first file standing for the rest, with their sums", () => {
    const cube = f.cubeRows(rows, M1);
    assert.equal(cube.reduce((s, c) => s + c.g.n, 0), rows.length);
    // The row keeps its key's path; a URL only while it stands for one file.
    const n = cube.filter((c) => c.p === "/n/");
    assert.equal(n.reduce((s, c) => s + c.g.n, 0), 24);
    assert.ok(n.every((c) => (c.g.n === 1) === (c.u !== "")));
    // The .pdf and the .doc with no type are both documents by their address, and differ in whether
    // they can hold text, so they are two rows, each carrying its class.
    const docs = cube.filter((c) => c.p === "/a/" && c.mg === 1 && c.g.cl === "document");
    assert.deepEqual(docs.map((c) => c.g.tx).sort(), [0, 1]);
  });

  await t("cube: a level past its resolution, a zoom past it, and the URL list need the files", () => {
    // Without the hoist (ex.com under 90% of the files), URL level 1 is the host: one path level answers to level 2.
    const spread = [...rows, ...Array.from({ length: 6 }, (_, i) => row("other.org", `/x/${i}.html`))];
    const ds = f.prepare(f.cubeRows(spread, M1), M1);
    assert.equal(ds.hoist, null);
    assert.equal(ds.res, 2);
    compareCube(f, spread, M1);
    f.facetTree(ds, [{ kind: "url", depth: 2 }], "files");
    assert.throws(() => f.facetTree(ds, [{ kind: "url", depth: 3 }], "files"), f.NeedsFiles);
    assert.throws(() => f.facetTree(ds, [{ kind: "url", depth: 1 }], "files", [[[{ k: "url", d: 3, v: "ex.com/a/b/" }]]]), f.NeedsFiles);
    assert.throws(() => f.facetUrls(ds, [], 10), f.NeedsFiles);
    // A zoom to a level-2 group shares level 2, so its first drawn level is 3: the files are needed.
    assert.throws(() => f.facetTree(ds, [{ kind: "url", depth: 1 }], "files", [[[{ k: "url", d: 2, v: "ex.com/a/" }]]]), f.NeedsFiles);
  });

  await t("cube: a year cube answers time:1 and refuses months; a cube of no path answers months and refuses URL levels", () => {
    const y = compareCube(f, rows, Y1, { records: true });
    assert.deepEqual(y.views.filter((v) => v.cube).map((v) => v.view), ["url:2 by bytes", "time:2 then source:1 by files", "url:2 folded to 12 tiles", "within ex.com/n/ at url:1, url:1"]);
    const tc = compareCube(f, rows, T0, { records: true });
    assert.ok(tc.cubeRows < y.cubeRows || tc.cubeRows <= rows.length);
    // The hoisted host's URL level 1 is a path level: a cube of no path refuses every URL question, and answers the rest.
    assert.deepEqual(tc.views.filter((v) => !v.cube).map((v) => v.view), ["time:2 then source:1 by files", "mime:2 by bytes", "source:2 then mime:1 by age", "cloned:2 then length by tokens"]);
    // Through their records, at every cut, the same.
    for (const cut of [M1, M2]) compareCube(f, rows, cut, { records: true });
    const spread = [...rows, ...Array.from({ length: 6 }, (_, i) => row("other.org", `/x/${i}.html`))];
    for (const cut of [M1, Y1, T0]) compareCube(f, spread, cut, { records: true });
  });

  await t("drill-down: what it reads covers the zoom's files and every host's paths under the zoom's directory", () => {
    assert.equal(f.drillRead([]), null);
    assert.equal(f.drillRead([[[{ k: "mime", d: 1, v: "page" }]]]), null);
    assert.deepEqual(f.drillRead([[[{ k: "url", d: 1, v: "ex.com/a/" }]]]), { rows: ["ex.com/a/"], paths: "/a/" });
    // Two tiles under different parents: their rows each, and the paths under what they share.
    assert.deepEqual(f.drillRead([[[{ k: "url", d: 2, v: "ex.com/a/b/" }], [{ k: "url", d: 2, v: "ex.com/a/c.html?x=1" }]]]), { rows: ["ex.com/a/b/", "ex.com/a/c.html"], paths: "/a/" });
    // The last layer of URL tiles wins; a layer with a "not" step or another kind is passed over.
    assert.deepEqual(f.drillRead([[[{ k: "url", d: 1, v: "ex.com/a/" }]], [[{ k: "mime", d: 1, v: "page" }]]]), { rows: ["ex.com/a/"], paths: "/a/" });
    assert.deepEqual(f.drillRead([[[{ k: "url", d: 1, v: "ex.com/a/" }]], [[{ k: "url", d: 2, not: ["ex.com/a/b/"] }]]]), { rows: ["ex.com/a/"], paths: "/a/" });
    // Tiles on two hosts share only the root.
    assert.deepEqual(f.drillRead([[[{ k: "url", d: 1, v: "ex.com/" }], [{ k: "url", d: 1, v: "other.org/" }]]]), { rows: ["ex.com/", "other.org/"], paths: "/" });
    // A zoom that crosses hosts: other.org also has /z/, so the exact mark must count it. Equal to the row engine.
    const both = [...rows, row("ex.com", "/z/q.html"), row("ex.com", "/z/t/u.html"), ...Array.from({ length: 6 }, (_, i) => row("other.org", `/z/r/${i}.html`))];
    const rowDs = f.prepare(both);
    const cubeDs = f.prepare(f.cubeRows(both, M1), M1);
    for (const within of [[[[{ k: "url", d: 1, v: "ex.com/z/" }]]], [[[{ k: "url", d: 1, v: "ex.com/a/" }], [{ k: "url", d: 2, v: "ex.com/n/3/" }]]]]) {
      const d = drillFrom(f, both, within);
      for (const path of [[{ kind: "url", depth: 2 }], [{ kind: "url", depth: 1 }, { kind: "time", depth: 2 }]]) {
        sameAnswer(f.facetTree(f.drillDataset(d.rows, d.paths, cubeDs), path, "files", within), f.facetTree(rowDs, path, "files", within), JSON.stringify(within));
      }
      const urls = f.facetUrls(f.drillDataset(d.rows, d.paths, cubeDs), within, 5);
      assert.deepEqual(urls, f.facetUrls(rowDs, within, 5));
    }
  });

  await t("cube: the row engine's answers are unchanged when no row is weighted", () => {
    const ds = f.prepare(rows);
    assert.equal(ds.cum, undefined);
    assert.equal(ds.res, undefined);
    assert.equal(ds.files, rows.length);
  });
}
