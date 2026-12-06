// The design-time flow preview on the canvas: estimated requests/s on every card and line while
// there is no measured data, the call order on each fan-out, and, with a traffic source selected,
// only that source's path highlighted. The estimate is recomputed only when something that changes
// the flow changes (components, lines, their parameters), never on moves or renames.
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { estimateFlow, type FlowEstimate, type FlowPart } from '../engine/flow';
import { useStore } from './store';

const LS = 'microwave.flowPreview';

interface FlowState {
  est: FlowEstimate | null;
  on: boolean;
  setOn: (on: boolean) => void;
}

export const useFlow = create<FlowState>((set) => ({
  est: null,
  on: (() => { try { return localStorage.getItem(LS) !== 'off'; } catch { return true; } })(),
  setOn: (on) => {
    try { localStorage.setItem(LS, on ? 'on' : 'off'); } catch { /* ignore */ }
    set({ on });
  },
}));

/** Keeps the estimate in step with the design. Mounted once, by the canvas. */
export function useFlowEstimate() {
  const topology = useStore((s) => s.topology);
  const key = useMemo(() => JSON.stringify([
    topology.nodes.map((n) => [n.id, n.type, n.params]),
    topology.edges.map((e) => [e.id, e.from, e.to, e.params]),
  ]), [topology.nodes, topology.edges]);
  useEffect(() => {
    // the first estimate right away, later ones once the edits settle
    const h = setTimeout(() => useFlow.setState({ est: estimateFlow(useStore.getState().topology) }), useFlow.getState().est ? 400 : 0);
    return () => clearTimeout(h);
  }, [key]);
}

/** The traffic source whose path is highlighted: the selected component, when it is one. */
export function useFocusSource(): string | null {
  const on = useFlow((f) => f.on);
  return useStore((s) => {
    if (!on || s.selection?.kind !== 'node') return null;
    const id = s.selection.id;
    return s.topology.nodes.find((n) => n.id === id)?.type === 'client' ? id : null;
  });
}

/** The estimate shown: the focused source's own share, or everyone's. */
export function useShownFlow(): FlowPart | null {
  const est = useFlow((f) => (f.on ? f.est : null));
  const focus = useFocusSource();
  if (!est) return null;
  return focus ? est.sources[focus] ?? null : est;
}

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
export const circled = (n: number) => (n >= 1 && n <= 20 ? CIRCLED[n - 1] : `(${n})`);
