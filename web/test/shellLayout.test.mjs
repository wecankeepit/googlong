// The shell's arithmetic (src/shell/layout.ts): the search bar belongs to the top panel, so an open T is
// never shorter than its search row (PLAN, "The search bar belongs to T").
import { strict as assert } from "node:assert";
import { closesAt, constrain, defaultSize } from "../src/shell/layout.ts";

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
const vp = (height, width = 1837) => ({ width, height });
const S = (o) => ({ L: 0, T: 0, R: 0, B: 0, ...o });
const mins = { T: 64 };

t("control: without a least size, B pushing T leaves half a search bar, or none", () => {
  assert.equal(constrain(S({ T: 63, B: 572 }), vp(600), { winner: "B" }).T, 28);
  assert.equal(constrain(S({ T: 63, B: 600 }), vp(520), { winner: "B" }).T, 0);
});
t("whoever wins, an open T keeps its search row and the two never overlap", () => {
  for (const winner of [undefined, "T", "B", "L", "R"])
    for (const h of [916, 700, 600, 520, 440, 300, 120])
      for (const T of [1, 34, 64, 229, 417, 900])
        for (const B of [0, 120, 533, 5000]) {
          const r = constrain(S({ T, B }), vp(h), { winner, mins });
          assert.ok(r.T >= 64, `T ${r.T} at ${JSON.stringify({ winner, h, T, B })}`);
          assert.ok(r.T + r.B <= h && r.B >= 0, `overlap at ${JSON.stringify({ winner, h, T, B, r })}`);
        }
});
t("a panel following its content (no winner) takes only the room T leaves", () => {
  assert.deepEqual(constrain(S({ T: 200, B: 5000 }), vp(600), { mins }), S({ T: 200, B: 400 }));
});
t("a reader dragging B still pushes T, down to its search row", () => {
  assert.deepEqual(constrain(S({ T: 200, B: 450 }), vp(600), { winner: "B", mins, held: "B" }), S({ T: 150, B: 450 }));
  assert.deepEqual(constrain(S({ T: 200, B: 590 }), vp(600), { winner: "B", mins, held: "B" }), S({ T: 64, B: 536 }));
});
t("a closed T stays closed, and B may then have the whole window", () => {
  assert.deepEqual(constrain(S({ B: 5000 }), vp(600), { winner: "B", mins }), S({ B: 600 }));
});
t("T under the pointer may pass below its row, and closes under half of it", () => {
  assert.equal(constrain(S({ T: 20 }), vp(600), { winner: "T", mins, held: "T" }).T, 20);
  assert.equal(closesAt(31, 64), true);
  assert.equal(closesAt(32, 64), false);
  assert.equal(closesAt(15), true);
  assert.equal(closesAt(16), false);
});
t("a window shorter than the search row does not break", () => {
  assert.deepEqual(constrain(S({ T: 63, B: 100 }), vp(40), { winner: "B", mins }), S({ T: 40 }));
});
t("L and R are as they were: the winner pushes, else R gives way", () => {
  assert.deepEqual(constrain(S({ L: 400, R: 400 }), vp(600, 600), { winner: "R", mins }), S({ L: 200, R: 400 }));
  assert.deepEqual(constrain(S({ L: 400, R: 400 }), vp(600, 600), { mins }), S({ L: 400, R: 200 }));
  assert.equal(defaultSize("L", vp(916)), 400);
});

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("shellLayout: all passed");
