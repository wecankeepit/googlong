import { readFileSync } from "node:fs";
import { cpus, release, version } from "node:os";

export function machine(): Record<string, unknown> {
  const said = (f: string) => {
    try {
      return readFileSync(f, "utf8").trim().slice(0, 200);
    } catch {
      return null;
    }
  };
  const ms = (f: () => number) => {
    const t = performance.now();
    const x = f();
    return { ms: +(performance.now() - t).toFixed(1), x };
  };
  const sum = ms(() => {
    let x = 1;
    for (let i = 0; i < 20_000_000; i++) x = (Math.imul(x, 1_103_515_245) + 12_345) | 0;
    return x;
  });
  const a = new Uint32Array(4 * 1024 * 1024);
  const walk = ms(() => {
    let at = 1;
    let x = 0;
    for (let i = 0; i < 1_000_000; i++) {
      at = (Math.imul(at, 1_664_525) + 1_013_904_223) >>> 0;
      const k = at >>> 10;
      x = (x + a[k]) | 0;
      a[k] = i;
    }
    return x;
  });
  const all = cpus();
  return { kernel: release(), kernelVersion: version(), procVersion: said("/proc/version"), cpu: all[0]?.model ?? null, cpus: all.length, node: process.version, arithmeticMs: sum.ms, memoryMs: walk.ms };
}
