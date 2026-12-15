// Low-frequency process snapshots are lower bounds: short-lived children can disappear between samples.
export function monitor(pid: number) {
  const cpu = new Map<number, number>();
  let peakKiB = 0,
    samples = 0;
  function sample() {
    const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,rss=,time="], {
      timeout: 3000,
    });
    if (ps.exitCode !== 0) return;
    const rows = ps.stdout
      .toString()
      .trim()
      .split("\n")
      .map((s) => s.trim().split(/\s+/));
    const tree = new Set([pid]);
    for (let previous = 0; previous !== tree.size;) {
      previous = tree.size;
      for (const [id, parent] of rows)
        if (tree.has(Number(parent))) tree.add(Number(id));
    }
    let rss = 0;
    for (const [id, , memory, time] of rows) {
      if (!tree.has(Number(id))) continue;
      rss += Number(memory);
      const seconds = time.split(":").reduce((v, s) => v * 60 + Number(s), 0);
      cpu.set(Number(id), seconds);
    }
    samples++;
    peakKiB = Math.max(peakKiB, rss);
  }
  sample();
  const seconds = () => [...cpu.values()].reduce((a, b) => a + b, 0);
  const initial = seconds();
  const timer = setInterval(sample, 1000);
  return {
    idle() {
      sample();
      return seconds() - initial;
    },
    stop() {
      clearInterval(timer);
      sample();
      return {
        peakKiB,
        samples,
        observedProcesses: cpu.size,
        cpuSeconds: seconds(),
      };
    },
  };
}
