// Calibration round trip:
//   1. take the reference topology and change it into a hidden "production" (slower services,
//      different pods, a slower database, more traffic),
//   2. "measure" production by simulating it, the way you'd export metrics from a peak hour,
//   3. calibrate the untouched template against those measurements,
//   4. check that the simulator now reproduces the measurements, and that the hidden parameters
//      were recovered.
//   npx tsx scripts/check-calibration.ts
import { Simulator } from '../src/engine/sim';
import { blankTopology, newEdge, newNode, referenceTopology } from '../src/engine/presets';
import { calibrate, parseCalibrationCsv, templateCsv, verifyCalibration } from '../src/engine/calibrate';
import { mean } from '../src/engine/dist';
import { defaultLayer } from '../src/engine/traffic';
import type { Dist, Topology } from '../src/engine/types';

const template = referenceTopology('en');
const truth: Topology = JSON.parse(JSON.stringify(template));
const node = (t: Topology, id: string) => t.nodes.find((n) => n.id === id)!;
const scale = (d: Dist, k: number): Dist => (d.dist === 'lognormal' ? { ...d, median: d.median * k, p99: d.p99 * k } : d);

node(truth, 'client').params.traffic = { base: defaultLayer('constant', { rps: 620 }), overlays: [] };
node(truth, 'product').params.serviceTime = scale(node(truth, 'product').params.serviceTime as Dist, 1.8);
node(truth, 'product').params.cpuFraction = 0.45;
node(truth, 'product').params.instances = 8;
node(truth, 'order').params.serviceTime = scale(node(truth, 'order').params.serviceTime as Dist, 0.7);
node(truth, 'order').params.instances = 4;
node(truth, 'order').params.cpuFraction = 0.5;
node(truth, 'pg').params.readTime = scale(node(truth, 'pg').params.readTime as Dist, 1.5);
node(truth, 'pg').params.writeTime = scale(node(truth, 'pg').params.writeTime as Dist, 1.5);
node(truth, 'redis').params.opLatency = scale(node(truth, 'redis').params.opLatency as Dist, 2);

// "measure production"
const sim = new Simulator(truth, 101);
sim.advance(15_000); sim.drainSnapshots();
sim.advance(90_000);
const snaps = sim.drainSnapshots();
const avg = (id: string, f: (s: (typeof snaps)[0]['nodes'][string]) => number) => snaps.reduce((a, s) => a + f(s.nodes[id]), 0) / snaps.length;
const meanLat = (id: string) => {
  const c = snaps.reduce((a, s) => a + s.nodes[id].ok + s.nodes[id].err, 0);
  return snaps.reduce((a, s) => a + (s.nodes[id].mean ?? 0) * (s.nodes[id].ok + s.nodes[id].err), 0) / c;
};
const P = (id: string) => node(truth, id).params;
const csv = [
  'name,type,qps,avg_ms,p99_ms,cpu_util,pods,cores_per_pod,threads_per_pod,db_pool_per_pod,max_connections,hit_ratio',
  `User traffic,client,${avg('client', (s) => s.arr).toFixed(0)}`,
  `API Gateway,gateway,${avg('gw', (s) => s.arr).toFixed(0)},${meanLat('gw').toFixed(1)}`,
  `Catalog service,service,${avg('product', (s) => s.arr).toFixed(0)},${meanLat('product').toFixed(1)},,${avg('product', (s) => s.cpu).toFixed(3)},${P('product').instances},${P('product').cpuCores ?? 2},,`,
  `Orders service,service,${avg('order', (s) => s.arr).toFixed(0)},${meanLat('order').toFixed(1)},,${avg('order', (s) => s.cpu).toFixed(3)},${P('order').instances},${P('order').cpuCores ?? 2},,`,
  `Postgres,database,${avg('pg', (s) => s.arr).toFixed(0)},${meanLat('pg').toFixed(2)}`,
  `Redis,cache,${avg('redis', (s) => s.arr).toFixed(0)},${mean(P('redis').opLatency as Dist).toFixed(3)}`,
].join('\n');
console.log('--- measured CSV ---\n' + csv);

const { rows, errors } = parseCalibrationCsv(csv);
if (errors.length) console.log('parse notes:', errors.map((e) => e.en));
const res = calibrate(template, rows, { source: 'check-calibration' });
console.log(`\nconverged=${res.converged} iterations=${res.iterations} unmatched=${res.unmatched.map((r) => r.name).join(',') || '-'}`);
console.log('--- changes ---');
for (const c of res.changes) console.log(`${c.nodeName.padEnd(16)} ${c.what.en.padEnd(24)} ${c.from} → ${c.to}`);
console.log('--- warnings ---');
for (const w of res.warnings) console.log(`${w.nodeName ?? ''}: ${w.text.en}`);

const v = verifyCalibration(res.topology, res.matches);
console.log('--- verification (simulated vs measured) ---');
for (const l of v.lines) console.log(`${l.nodeName.padEnd(16)} ${l.metric.padEnd(9)} measured=${l.measured.toFixed(3).padStart(9)} sim=${l.simulated.toFixed(3).padStart(9)} err=${(l.error * 100).toFixed(1)}%`);
console.log(`median error ${(v.medianError * 100).toFixed(1)}%, max ${(v.maxError * 100).toFixed(1)}%`);

const got = (id: string) => node(res.topology, id).params;
const measuredAvg = (name: string) => rows.find((r) => r.name === name)?.avg_ms ?? 0;
const cpuMs = (p: Record<string, unknown>) => mean(p.serviceTime as Dist) * Number(p.cpuFraction);
// Own processing time is what's left after subtracting downstream calls. When downstream calls dominate
// (Orders waits on a payment provider), a small absolute error is a large relative one, so it also passes
// when the error is within 3% of the component's measured response time.
const recovered: [string, number, number, number][] = [
  ['Catalog own time', mean(got('product').serviceTime as Dist), mean(P('product').serviceTime as Dist), measuredAvg('Catalog service')],
  ['Catalog CPU/req', cpuMs(got('product')), cpuMs(P('product')), 0],
  ['Orders own time', mean(got('order').serviceTime as Dist), mean(P('order').serviceTime as Dist), measuredAvg('Orders service')],
  ['Orders CPU/req', cpuMs(got('order')), cpuMs(P('order')), 0],
  ['Postgres read', mean(got('pg').readTime as Dist), mean(P('pg').readTime as Dist), 0],
];
console.log('--- recovered vs hidden truth ---');
let bad = 0;
for (const [label, a, b, total] of recovered) {
  const e = Math.abs(a - b) / b;
  const ofTotal = total > 0 ? Math.abs(a - b) / total : Infinity;
  const pass = e <= 0.2 || ofTotal <= 0.03;
  if (!pass) bad++;
  console.log(`${label.padEnd(18)} recovered=${a.toFixed(3).padStart(8)} truth=${b.toFixed(3).padStart(8)} err=${(e * 100).toFixed(1)}%${isFinite(ofTotal) ? ` (${(ofTotal * 100).toFixed(1)}% of measured response time)` : ''}${pass ? '' : '  <-- FAIL'}`);
}
console.log('\n--- template CSV for the reference topology ---\n' + templateCsv(template));

// The same round trip on one service at rising CPU: the busier the baseline, the more of the measured
// response time is queueing for a core, which must not end up in the processing time. "no CPU column"
// is the harder case: the CPU share is left at the template's value.
console.log('--- one service + Postgres, calibrated at different loads ---');
let badLoad = 0;
const ln = (median: number, p99: number): Dist => ({ dist: 'lognormal', median, p99 });
function pair(rps: number, svc: Record<string, unknown>, db: Record<string, unknown>, algorithm?: string): Topology {
  const t = blankTopology('en');
  const s = newNode('service', 300, 0, t.nodes, 'en');
  const d = newNode('database', 600, 0, [...t.nodes, s], 'en');
  s.name = 'Orders'; d.name = 'Postgres';
  s.params = { ...s.params, instances: 4, cpuCores: 2, ...svc } as typeof s.params;
  d.params = { ...d.params, ...db } as typeof d.params;
  t.nodes[0].params = { ...t.nodes[0].params, traffic: { base: defaultLayer('constant', { rps }), overlays: [] } };
  t.nodes.push(s, d);
  t.edges.push(newEdge(s, d, t.edges));
  if (algorithm) {
    const lb = newNode('lb', 150, 0, t.nodes, 'en');
    lb.params = { ...lb.params, algorithm };
    t.nodes.push(lb);
    t.edges.push(newEdge(t.nodes[0], lb, t.edges));
    t.edges.push(newEdge(lb, s, t.edges));
  } else t.edges.push(newEdge(t.nodes[0], s, t.edges));
  return t;
}
function measure(t: Topology, seed: number) {
  const m = new Simulator(t, seed);
  m.advance(15_000); m.drainSnapshots();
  m.advance(195_000);
  const sn = m.drainSnapshots();
  const of = (i: number) => {
    const xs = sn.map((x) => x.nodes[t.nodes[i].id]), n = xs.reduce((a, x) => a + x.ok + x.err, 0);
    return { qps: xs.reduce((a, x) => a + x.arr, 0) / xs.length, cpu: xs.reduce((a, x) => a + x.cpu, 0) / xs.length, lat: xs.reduce((a, x) => a + (x.mean ?? 0) * (x.ok + x.err), 0) / n };
  };
  return { svc: of(1), db: of(2) };
}
// Straight to the service (instances picked at random), then behind each load-balancing policy, which
// queue less at the same load.
const runs: [number, string | undefined][] = [100, 200, 250, 300, 340].map((rps) => [rps, undefined]);
for (const algo of ['round_robin', 'least_conn', 'p2c', 'random']) runs.push([200, algo], [300, algo], [340, algo]);
for (const [rps, algo] of runs) {
  const real = measure(pair(rps, { serviceTime: ln(24, 90), cpuFraction: 0.7 }, { readTime: ln(7, 45), writeTime: ln(12, 60) }, algo), 9);
  for (const withCpu of algo ? [true] : [true, false]) {
    const text = [
      'name,type,qps,avg_ms,cpu_util',
      `Orders,service,${real.svc.qps.toFixed(0)},${real.svc.lat.toFixed(1)},${withCpu ? real.svc.cpu.toFixed(3) : ''}`,
      `Postgres,database,${real.db.qps.toFixed(0)},${real.db.lat.toFixed(2)},`,
    ].join('\n');
    const c = calibrate(pair(rps, {}, {}, algo), parseCalibrationCsv(text).rows);
    const got = measure(c.topology, 29);
    const e = Math.abs(got.svc.lat - real.svc.lat) / real.svc.lat;
    const own = mean(c.topology.nodes[1].params.serviceTime as Dist);
    const pass = c.converged && e <= 0.15;
    if (!pass) badLoad++;
    console.log(`${(algo ?? 'direct').padEnd(11)} cpu ${(real.svc.cpu * 100).toFixed(0)}% ${withCpu ? 'with CPU column' : 'no CPU column  '} measured=${real.svc.lat.toFixed(1).padStart(5)}ms sim=${got.svc.lat.toFixed(1).padStart(5)}ms err=${(e * 100).toFixed(1)}% own time=${own.toFixed(1)}ms (truth ${mean(ln(24, 90)).toFixed(1)}ms) iterations=${c.iterations}${pass ? '' : '  <-- FAIL'}`);
  }
}
const ok = v.medianError < 0.1 && bad === 0 && badLoad === 0;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
