/**
 * A squarified treemap layout (Bruls, Huizing and van Wijk, 2000), written here rather than taken
 * from a library: the map in the bottom panel needs one level of tiles at a time, and this is all
 * of it. Pure, so `web/test/treemap.test.mjs` can hold it to its promises:
 *
 * - each tile's area is its share of the box's area, in proportion to its size;
 * - every tile lies inside the box, and no two overlap;
 * - the output is in the input's order, whatever order the layout placed them in;
 * - an item of size zero (or negative, or not a number) gets no tile, rather than a sliver.
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Tile<K> extends Box {
  key: K;
  /** The item's position in the input. */
  index: number;
}

interface Item<K> {
  key: K;
  index: number;
  area: number;
}

/** The worst aspect ratio in a row laid along a side of length `side`. */
function worst<K>(row: Item<K>[], side: number): number {
  let sum = 0;
  let max = 0;
  let min = Infinity;
  for (const r of row) {
    sum += r.area;
    if (r.area > max) max = r.area;
    if (r.area < min) min = r.area;
  }
  const s2 = side * side;
  const sum2 = sum * sum;
  return Math.max((s2 * max) / sum2, sum2 / (s2 * min));
}

/** Lay one row against the shorter side of `rect`; returns the tiles and what is left of `rect`. */
function layRow<K>(row: Item<K>[], rect: Box, last: boolean): { tiles: Tile<K>[]; rest: Box } {
  const sum = row.reduce((a, r) => a + r.area, 0);
  const tiles: Tile<K>[] = [];
  if (rect.w >= rect.h) {
    // A column on the left, as wide as the row's area needs over the full height.
    const width = last ? rect.w : Math.min(rect.w, sum / rect.h);
    let y = rect.y;
    row.forEach((r, i) => {
      const h = i === row.length - 1 ? rect.y + rect.h - y : (r.area / sum) * rect.h;
      tiles.push({ key: r.key, index: r.index, x: rect.x, y, w: width, h });
      y += h;
    });
    return { tiles, rest: { x: rect.x + width, y: rect.y, w: rect.w - width, h: rect.h } };
  }
  const height = last ? rect.h : Math.min(rect.h, sum / rect.w);
  let x = rect.x;
  row.forEach((r, i) => {
    const w = i === row.length - 1 ? rect.x + rect.w - x : (r.area / sum) * rect.w;
    tiles.push({ key: r.key, index: r.index, x, y: rect.y, w, h: height });
    x += w;
  });
  return { tiles, rest: { x: rect.x, y: rect.y + height, w: rect.w, h: rect.h - height } };
}

export function squarify<K>(items: readonly { key: K; size: number }[], box: Box): Tile<K>[] {
  if (!(box.w > 0) || !(box.h > 0)) return [];
  const kept = items
    .map((it, index) => ({ key: it.key, index, size: it.size }))
    .filter((it) => Number.isFinite(it.size) && it.size > 0);
  if (kept.length === 0) return [];
  const total = kept.reduce((a, it) => a + it.size, 0);
  const scale = (box.w * box.h) / total;
  // Largest first, ties in input order: the same input always gives the same picture.
  const queue: Item<K>[] = kept
    .sort((a, b) => b.size - a.size || a.index - b.index)
    .map((it) => ({ key: it.key, index: it.index, area: it.size * scale }));

  const out: Tile<K>[] = [];
  let rect: Box = { ...box };
  let row: Item<K>[] = [];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const side = Math.min(rect.w, rect.h);
    if (row.length === 0 || worst([...row, item], side) <= worst(row, side)) {
      row.push(item);
      continue;
    }
    const laid = layRow(row, rect, false);
    out.push(...laid.tiles);
    rect = laid.rest;
    row = [item];
  }
  out.push(...layRow(row, rect, true).tiles);
  return out.sort((a, b) => a.index - b.index);
}
