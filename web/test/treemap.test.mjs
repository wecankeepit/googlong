// The map's layout (web/src/treemap.ts): areas in proportion, inside the box, no overlap, stable.
import { strict as assert } from "node:assert";
import { squarify } from "../src/treemap.ts";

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

const EPS = 1e-6;
const box = { x: 0, y: 0, w: 640, h: 240 };
const sizes = [18330, 9000, 4000, 2500, 2500, 1200, 600, 300, 40, 7, 1];
const items = sizes.map((size, i) => ({ key: `k${i}`, size }));

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > EPS && h > EPS ? w * h : 0;
}

t("each tile's area is its share of the box", () => {
  const tiles = squarify(items, box);
  const total = sizes.reduce((a, b) => a + b, 0);
  assert.equal(tiles.length, items.length);
  for (const tile of tiles) {
    const want = (sizes[tile.index] / total) * box.w * box.h;
    assert.ok(Math.abs(tile.w * tile.h - want) < 1e-6 * box.w * box.h, `${tile.key}: ${tile.w * tile.h} vs ${want}`);
  }
  const sum = tiles.reduce((a, r) => a + r.w * r.h, 0);
  assert.ok(Math.abs(sum - box.w * box.h) < 1e-6, "the tiles fill the box");
});

t("every tile lies inside the box, and no two overlap", () => {
  for (const b of [box, { x: 10, y: 20, w: 360, h: 160 }, { x: 0, y: 0, w: 50, h: 400 }]) {
    const tiles = squarify(items, b);
    for (const r of tiles) {
      assert.ok(r.x >= b.x - EPS && r.y >= b.y - EPS && r.x + r.w <= b.x + b.w + EPS && r.y + r.h <= b.y + b.h + EPS, `${r.key} outside`);
      assert.ok(r.w >= 0 && r.h >= 0);
    }
    for (let i = 0; i < tiles.length; i++) for (let j = i + 1; j < tiles.length; j++) assert.equal(overlap(tiles[i], tiles[j]), 0, `${tiles[i].key} overlaps ${tiles[j].key}`);
  }
});

t("the output is in input order, and the same input gives the same picture", () => {
  const shuffled = [items[3], items[0], items[7], items[1]];
  const tiles = squarify(shuffled, box);
  assert.deepEqual(tiles.map((r) => r.key), ["k3", "k0", "k7", "k1"]);
  assert.deepEqual(squarify(shuffled, box), tiles);
  // Equal sizes keep their input order in the layout too.
  const ties = squarify([{ key: "a", size: 1 }, { key: "b", size: 1 }, { key: "c", size: 1 }], box);
  assert.ok(ties[0].x <= ties[1].x && ties[1].x <= ties[2].x);
});

t("a zero, negative or non-numeric size gets no tile; the rest still fill the box", () => {
  const tiles = squarify([{ key: "z", size: 0 }, { key: "a", size: 3 }, { key: "n", size: -2 }, { key: "x", size: NaN }, { key: "b", size: 1 }], box);
  assert.deepEqual(tiles.map((r) => r.key), ["a", "b"]);
  assert.ok(Math.abs(tiles[0].w * tiles[0].h - 0.75 * box.w * box.h) < 1e-6);
  assert.deepEqual(squarify([{ key: "z", size: 0 }], box), []);
  assert.deepEqual(squarify([], box), []);
  assert.deepEqual(squarify(items, { x: 0, y: 0, w: 0, h: 100 }), [], "an unmeasured box draws nothing");
});

t("a single node is the whole box", () => {
  assert.deepEqual(squarify([{ key: "only", size: 42 }], box), [{ key: "only", index: 0, ...box }]);
});

t("squarified: no tile is a sliver when it need not be", () => {
  const even = squarify(Array.from({ length: 16 }, (_, i) => ({ key: i, size: 1 })), { x: 0, y: 0, w: 400, h: 400 });
  for (const r of even) assert.ok(Math.max(r.w / r.h, r.h / r.w) < 2.01, `aspect ${r.w}x${r.h}`);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall passing");
