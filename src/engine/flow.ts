// Design-time flow estimate: where each traffic source's requests go, at what rate, and in which
// order each component makes its calls. Pure arithmetic over the topology (no simulation), so it can
// be recomputed whenever the design changes. It follows the simulator's routing rules (gateway
// longest-prefix routes, weighted LB / client splits, call groups by order, path-scoped calls,
// exclusive choices, call probability, calls per request, cache misses, queue consumer groups) but
// leaves out everything that depends on load: retries, timeouts, failures, circuit breakers.
import { steadyHit } from './cachemodel';
import { EDGE_SPECS, NODE_SPECS, withDefaults } from './specs';
import { evalProgram, isProgram } from './traffic';
import type { NodeType, Params, Topology } from './types';

export interface FlowPart {
  /** requests/s arriving at each component */
  node: Record<string, number>;
  /** calls/s along each edge (calls per request included) */
  edge: Record<string, number>;
  /** requests/s a gateway or load balancer has nowhere to send (no matching route, no backend) */
  dropped: Record<string, number>;
}

export interface FlowEstimate extends FlowPart {
  /** the same, for each traffic source on its own */
  sources: Record<string, FlowPart>;
  /** edge id -> its step in the caller's call sequence (1-based); only for callers with two or more steps */
  step: Record<string, number>;
  /** cache id -> the steady hit ratio used */
  hit: Record<string, number>;
  /** the busiest edge, for scaling line widths */
  peak: number;
}

interface OutE { id: string; to: string; p: Params }

const part = (): FlowPart => ({ node: {}, edge: {}, dropped: {} });
const add = (m: Record<string, number>, k: string, v: number) => { m[k] = (m[k] ?? 0) + v; };
const num = (p: Params, k: string) => Number(p[k]);

function weightShare(e: OutE, set: OutE[]): number {
  if (set.length <= 1) return 1;
  const tot = set.reduce((s, x) => s + Math.max(0, num(x.p, 'weight')), 0);
  return tot > 0 ? Math.max(0, num(e.p, 'weight')) / tot : 1 / set.length;
}

/** The client's request path mix as (path, share) pairs; one '/' path when it has none. */
export function mixOf(p: Params): { path: string; share: number }[] {
  const rows = String(p.mix ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [path, w] = s.split(':');
    return { path: path.trim() || '/', w: Number(w ?? 1) || 0 };
  });
  const tot = rows.reduce((s, r) => s + r.w, 0);
  if (!rows.length || tot <= 0) return [{ path: '/', share: 1 }];
  return rows.map((r) => ({ path: r.path, share: r.w / tot }));
}

export function estimateFlow(topo: Topology, tSec = 0): FlowEstimate {
  const nodes = new Map(topo.nodes.map((n) => [n.id, { type: n.type as NodeType, p: withDefaults(NODE_SPECS[n.type].params, n.params) }]));
  const outs = new Map<string, OutE[]>();
  for (const e of topo.edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) continue;
    if (!outs.has(e.from)) outs.set(e.from, []);
    outs.get(e.from)!.push({ id: e.id, to: e.to, p: withDefaults(EDGE_SPECS, e.params) });
  }
  // call groups: same order = parallel, different orders run one after another
  const groups = new Map<string, OutE[][]>();
  const step: Record<string, number> = {};
  for (const [id, os] of outs) {
    const sorted = os.slice().sort((a, b) => num(a.p, 'order') - num(b.p, 'order'));
    const gs: OutE[][] = [];
    let cur = NaN;
    for (const e of sorted) {
      if (num(e.p, 'order') !== cur) { gs.push([]); cur = num(e.p, 'order'); }
      gs[gs.length - 1].push(e);
    }
    groups.set(id, gs);
    const t = nodes.get(id)!.type;
    if ((t === 'service' || t === 'cache') && gs.length > 1) gs.forEach((g, i) => g.forEach((e) => { step[e.id] = i + 1; }));
  }
  const hit: Record<string, number> = {};
  for (const [id, n] of nodes) if (n.type === 'cache') hit[id] = Math.max(0, Math.min(1, steadyHit(n.p)));

  const total = part();
  const sources: Record<string, FlowPart> = {};

  const visit = (id: string, rate: number, path: string, depth: number, src: FlowPart) => {
    if (depth > 30 || rate <= 1e-9) return;
    const n = nodes.get(id);
    if (!n) return;
    add(total.node, id, rate); add(src.node, id, rate);
    const os = outs.get(id) ?? [];
    const send = (e: OutE, r: number, p: string) => {
      if (r <= 1e-9) return;
      add(total.edge, e.id, r); add(src.edge, e.id, r);
      visit(e.to, r, p, depth + 1, src);
    };
    const drop = (r: number) => { add(total.dropped, id, r); add(src.dropped, id, r); };
    switch (n.type) {
      case 'gateway': {
        const routes = os.filter((e) => path.startsWith(String(e.p.match ?? '')));
        if (!routes.length) { drop(rate); break; }
        const best = Math.max(...routes.map((e) => String(e.p.match ?? '').length));
        const tied = routes.filter((e) => String(e.p.match ?? '').length === best);
        for (const e of tied) send(e, rate * weightShare(e, tied), path);
        break;
      }
      case 'lb':
        if (!os.length) { drop(rate); break; }
        for (const e of os) send(e, rate * weightShare(e, os), path);
        break;
      case 'service':
      case 'cache': {
        const base = n.type === 'cache' ? rate * (1 - (hit[id] ?? 0)) : rate;
        for (const g of groups.get(id) ?? []) {
          const calls = g.filter((e) => path.startsWith(String(e.p.match ?? '')));
          const choice = calls.filter((e) => e.p.choice);
          for (const e of calls) {
            const share = e.p.choice ? weightShare(e, choice) : 1;
            const prob = Math.max(0, Math.min(1, num(e.p, 'probability')));
            send(e, base * share * prob * Math.max(1, Math.round(num(e.p, 'callsPerRequest'))), path);
          }
        }
        break;
      }
      case 'queue':
        // every outgoing line is a consumer group that reads every message
        for (const e of os) send(e, rate, '/consume');
        break;
    }
  };

  for (const n of topo.nodes) {
    if (n.type !== 'client') continue;
    const p = nodes.get(n.id)!.p;
    const rps = Math.max(0, isProgram(p.traffic) ? evalProgram(p.traffic, tSec) : num(p, 'rps'));
    const src = (sources[n.id] = part());
    add(total.node, n.id, rps); add(src.node, n.id, rps);
    const os = outs.get(n.id) ?? [];
    for (const e of os) {
      const r = rps * weightShare(e, os);
      if (r <= 1e-9) continue;
      add(total.edge, e.id, r); add(src.edge, e.id, r);
      for (const m of mixOf(p)) visit(e.to, r * m.share, m.path, 1, src);
    }
  }
  const peak = Object.values(total.edge).reduce((m, v) => Math.max(m, v), 0);
  return { ...total, sources, step, hit, peak };
}
