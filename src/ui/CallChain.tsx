// The selected traffic source's call chain as an indented list: which components its requests reach,
// in which order each one makes its calls, under which condition (path, cache miss, probability,
// split) and at what estimated rate. The same estimate the canvas highlights, written out for checking
// line by line against what the design is meant to do.
import type { EdgeCfg, NodeCfg } from '../engine/types';
import { fmtPct, fmtRate } from './format';
import { useLang, useT } from './i18n';
import { circled, useFlow } from './flowPreview';
import { useStore } from './store';
import { Glyph } from './Glyph';

const MAX_DEPTH = 12;

export function CallChain({ clientId }: { clientId: string }) {
  const t = useT();
  const lang = useLang();
  const on = useFlow((f) => f.on);
  const est = useFlow((f) => f.est);
  const topology = useStore((s) => s.topology);
  const select = useStore((s) => s.select);
  if (!on) return <p className="chain-note">{t('画布左下角的“预估流量”已关闭，打开后可以在这里看调用链。', 'Estimated traffic is off (bottom left of the canvas). Turn it on to see the call chain here.')}</p>;
  const src = est?.sources[clientId];
  if (!est || !src) return null;
  const nodes = new Map(topology.nodes.map((n) => [n.id, n]));
  const outs = new Map<string, EdgeCfg[]>();
  for (const e of topology.edges) { if (!outs.has(e.from)) outs.set(e.from, []); outs.get(e.from)!.push(e); }
  const order = (e: EdgeCfg) => Number(e.params.order ?? 0);

  const conds = (e: EdgeCfg, from: NodeCfg): string[] => {
    const c: string[] = [];
    const p = e.params;
    if (from.type === 'cache') c.push(t('未命中时', 'on miss'));
    if (p.match) c.push(String(p.match));
    if (p.choice) c.push(t('互斥分流', 'split'));
    const prob = Number(p.probability ?? 1);
    if (prob < 1) c.push(t(`概率 ${fmtPct(prob)}`, `${fmtPct(prob)} of requests`));
    const cpr = Math.round(Number(p.callsPerRequest ?? 1));
    if (cpr > 1) c.push(t(`每请求 ${cpr} 次`, `${cpr}× per request`));
    if (p.async) c.push(t('异步', 'async'));
    return c;
  };

  const branch = (id: string, depth: number, trail: Set<string>): React.ReactNode => {
    const from = nodes.get(id)!;
    const list = (outs.get(id) ?? []).filter((e) => (src.edge[e.id] ?? 0) > 0 && nodes.has(e.to)).sort((a, b) => order(a) - order(b));
    const drop = src.dropped[id] ?? 0;
    if (!list.length && !drop) return null;
    return (
      <ul className="chain-list">
        {list.map((e) => {
          const to = nodes.get(e.to)!;
          const step = est.step[e.id];
          const loop = trail.has(to.id);
          return (
            <li key={e.id}>
              <div className="chain-row">
                {step !== undefined && <span className="chain-step" title={t(`第 ${step} 步`, `Step ${step}`)}>{circled(step)}</span>}
                {conds(e, from).map((c) => <span key={c} className="chain-cond">{c}</span>)}
                <button type="button" className="chain-node" onClick={() => select({ kind: 'node', id: to.id })} title={t('选中这个组件', 'Select this component')}>
                  <Glyph type={to.type} size={13} />{to.name}
                </button>
                <span className="chain-rate">≈{fmtRate(src.edge[e.id])}/s</span>
              </div>
              {loop ? <p className="chain-warn">{t('又回到了上游组件（循环调用）', 'Calls back into an upstream component (a loop)')}</p>
                : depth < MAX_DEPTH ? branch(to.id, depth + 1, new Set([...trail, to.id])) : null}
            </li>
          );
        })}
        {drop > 0 && <li><p className="chain-warn">{from.type === 'gateway'
          ? t(`≈${fmtRate(drop)}/s 在这里没有匹配的路由，会失败`, `≈${fmtRate(drop)}/s match no route here and fail`)
          : t(`≈${fmtRate(drop)}/s 在这里没有后端可转发，会失败`, `≈${fmtRate(drop)}/s have no backend here and fail`)}</p></li>}
      </ul>
    );
  };

  const root = nodes.get(clientId);
  if (!root) return null;
  const tree = branch(clientId, 0, new Set([clientId]));
  return (
    <div className="chain" lang={lang}>
      <p className="chain-note">{t('按当前设计估算，不含重试和失败。圆圈数字是调用顺序，同号并行。画布上只高亮这个流量源的路径。', 'Estimated from the current design, without retries or failures. Circled numbers are the call order; the same number runs in parallel. The canvas highlights just this source’s path.')}</p>
      {tree ?? <p className="chain-warn">{t('这个流量源还没有连到任何组件。', 'This traffic source isn’t connected to anything yet.')}</p>}
    </div>
  );
}
