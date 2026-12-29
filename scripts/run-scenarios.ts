// Headless scenario runner: sanity-checks the engine and prints a time series summary.
//   npx tsx scripts/run-scenarios.ts [scenarioId]
import { Simulator } from '../src/engine/sim';
import { analyze } from '../src/engine/analysis';
import { SCENARIOS, TOPOLOGY_PRESETS, blankTopology, newEdge, newNode } from '../src/engine/presets';
import { defaultLayer } from '../src/engine/traffic';
import type { NodeCfg, Snapshot, Topology } from '../src/engine/types';

const only = process.argv[2];
const runFor = Number(process.argv[3] ?? 200);

function summarize(snaps: Snapshot[], ids: string[]) {
  for (let i = 0; i < snaps.length; i += 10) {
    const w = snaps.slice(i, i + 10);
    const req = w.reduce((s, x) => s + x.sys.req, 0);
    const ok = w.reduce((s, x) => s + x.sys.ok, 0);
    const p99 = Math.max(...w.map((x) => x.sys.p99));
    const amp = w.reduce((s, x) => s + x.sys.amplification, 0) / w.length;
    const last = w[w.length - 1];
    const parts = ids.map((id) => {
      const n = last.nodes[id];
      if (!n) return '';
      const ex = n.extra.lag !== undefined ? ` lag${n.extra.lag}` : n.extra.hitRatio !== undefined ? ` hit${(n.extra.hitRatio * 100).toFixed(0)}` : n.extra.conns !== undefined ? ` c${n.extra.conns}` : '';
      return `${id}:u${(n.util * 100).toFixed(0)}/cpu${(n.cpu * 100).toFixed(0)} q${n.queue} i${n.instances}${ex} e${n.err}`;
    });
    const causes = Object.entries(last.sys.causes).map(([k, v]) => `${k}=${v}`).join(',');
    console.log(`t=${String(w[0].t).padStart(4)} rps=${(req / w.length).toFixed(0).padStart(5)} avail=${(ok / Math.max(1, req) * 100).toFixed(2).padStart(6)}% p99=${p99.toFixed(0).padStart(6)}ms amp=${amp.toFixed(2)} | ${parts.join(' ')} ${causes}`);
  }
}

const topoMake = () => TOPOLOGY_PRESETS[0].make('en');
const a = analyze(topoMake());
console.log('=== analysis ===');
for (const n of a.nodes) console.log(`${n.name.padEnd(12)} λ=${n.lambda.toFixed(0).padStart(5)} util=${(n.util * 100).toFixed(0)}% (${n.utilKind.en}) R=${n.latency.toFixed(1)}ms ${n.note?.en ?? ''}`);
console.log(`bottleneck=${a.bottleneck?.name} maxRps=${a.maxRps.toFixed(0)} e2e=${a.e2eLatency.toFixed(1)}ms`);

const ids = ['gw', 'product', 'order', 'redis', 'pg', 'kafka', 'fulfill'];
for (const sc of [{ id: 'baseline', label: 'baseline', failure: null as null | (typeof SCENARIOS)[0]['failure'] }, ...SCENARIOS]) {
  if (only && sc.id !== only) continue;
  const preset = TOPOLOGY_PRESETS.find((p) => p.id === (sc as { topology?: string }).topology) ?? TOPOLOGY_PRESETS[0];
  const sim = new Simulator(preset.make('en'), 11);
  const t0 = Date.now();
  sim.advance(60_000);
  if (sc.failure) sim.inject({ ...sc.failure, id: 'f1' });
  sim.advance(runFor * 1000);
  const ms = Date.now() - t0;
  console.log(`\n=== ${typeof sc.label === 'string' ? sc.label : sc.label.en} (${ms}ms wall for ${runFor}s sim) ===`);
  summarize(sim.drainSnapshots(), preset.id === 'payment' ? ['gw', 'checkout', 'pg', 'pay'] : ids);
  for (const e of sim.drainEvents().slice(0, 25)) console.log(`  [${e.t.toFixed(0)}s] ${e.text.en}`);
}

// Deadline propagation: the same overload with the deadline passed on and not, straight to a service,
// behind a load balancer, down a chain of four, and next to work nobody waits for (a queue).
function overloaded(shape: 'direct' | 'lb' | 'chain' | 'queue', on: boolean): { t: Topology; slow: string; queue?: string } {
  const t = blankTopology('en');
  const add = (type: 'service' | 'lb' | 'queue', params = {}) => { const n = newNode(type, 0, 0, t.nodes, 'en'); n.params = { ...n.params, ...params }; t.nodes.push(n); return n; };
  const link = (a: NodeCfg, b: NodeCfg, params = {}) => { const e = newEdge(a, b, t.edges); e.params = { ...e.params, ...params }; t.edges.push(e); };
  const svc = () => add('service', { instances: 4, cpuCores: 2 });
  const client = t.nodes[0];
  client.params = { ...client.params, traffic: { base: defaultLayer('constant', { rps: 300 }), overlays: [] }, passDeadline: on };
  if (shape === 'queue') {
    // the consumer is the slow one here: its messages must not be dropped as late
    const front = svc(), q = add('queue', { consumers: 60, partitions: 60 }), back = svc();
    link(client, front, { timeout: 200 }); link(front, q, { timeout: 200 }); link(q, back, { timeout: 5000 });
    return { t, slow: back.id, queue: q.id };
  }
  let prev = client;
  for (let i = 0; i < (shape === 'chain' ? 4 : 2); i++) {
    const s = svc();
    if (shape === 'lb') { const lb = add('lb'); link(prev, lb, { timeout: 1000 }); link(lb, s, { timeout: 1000 }); } else link(prev, s, { timeout: 1000 });
    prev = s;
  }
  return { t, slow: prev.id };
}
if (!only) {
  console.log('\n=== deadline passed on ===');
  let bad = 0;
  for (const shape of ['direct', 'lb', 'chain', 'queue'] as const) {
    const avail: number[] = [], wasted: number[] = [], out: number[] = [];
    for (const on of [false, true]) {
      const { t, slow, queue } = overloaded(shape, on);
      const sim = new Simulator(t, 7);
      sim.advance(20_000);
      sim.inject({ id: 'f', nodeId: slow, kind: 'slow', params: { multiplier: 3.5 }, duration_s: 0, recovery_s: 0 });
      sim.advance(35_000); sim.drainSnapshots(); sim.advance(75_000);
      const sn = sim.drainSnapshots(), sum = (f: (x: Snapshot) => number) => sn.reduce((a, x) => a + f(x), 0);
      avail.push(sum((x) => x.sys.ok) / sum((x) => x.sys.ok + x.sys.fail));
      wasted.push(sum((x) => x.nodes[slow].wasted) / sn.length);
      out.push(queue ? sum((x) => x.nodes[queue].extra.consumed ?? 0) / sn.length : 0);
    }
    const pass = shape === 'queue' ? Math.abs(out[1] - out[0]) / out[0] < 0.05 && avail[1] > 0.99 : avail[1] > avail[0] + 0.3 && wasted[1] < wasted[0] * 0.7;
    if (!pass) bad++;
    console.log(`${shape.padEnd(7)} avail off=${(avail[0] * 100).toFixed(1)}% on=${(avail[1] * 100).toFixed(1)}%  wasted off=${wasted[0].toFixed(0)}/s on=${wasted[1].toFixed(0)}/s${shape === 'queue' ? `  consumed off=${out[0].toFixed(0)}/s on=${out[1].toFixed(0)}/s` : ''}${pass ? '' : '  <-- FAIL'}`);
  }
  if (bad) process.exit(1);
}
