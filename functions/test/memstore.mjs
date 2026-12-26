// An object store in memory, the shape of functions/src/objectStore.ts, for offline tests.
export function memStore() {
  const m = new Map();
  const reads = [];
  return {
    m,
    reads,
    async read(p) {
      reads.push(p);
      return m.has(p) ? m.get(p) : null;
    },
    async write(p, d) {
      m.set(p, Buffer.isBuffer(d) ? d : Buffer.from(d, "utf8"));
    },
    async list(prefix) {
      return [...m.keys()].filter((k) => k.startsWith(prefix));
    },
    async remove(p) {
      m.delete(p);
    },
  };
}
