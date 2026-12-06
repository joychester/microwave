// Copying components on the canvas: Ctrl+D duplicates the selection, Ctrl+C then Ctrl+V copies and pastes
// it, and the inspector has a Duplicate button. Every parameter is copied; connections are copied only
// between components that are copied together, so a copied gateway + service pair keeps its call (with
// its timeout, retries and route prefix) but nothing gets wired into the existing call chain by surprise.
import { NODE_SPECS } from '../engine/specs';
import type { EdgeCfg, NodeCfg, Topology } from '../engine/types';
import { LEVELS } from '../game/levels';
import { useGame } from './game';
import { useStore } from './store';

interface Snapshot { nodes: NodeCfg[]; edges: EdgeCfg[] }
let clip: Snapshot | null = null;

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** The selected components plus the connections among them, as they are now. */
function snapshot(t: Topology, ids: string[]): Snapshot | null {
  const set = new Set(ids);
  const nodes = t.nodes.filter((n) => set.has(n.id));
  if (!nodes.length) return null;
  return { nodes: clone(nodes), edges: clone(t.edges.filter((e) => set.has(e.from) && set.has(e.to))) };
}

/** Component types the current challenge level doesn't allow (none outside challenge mode). */
function blockedTypes(): Set<string> {
  const g = useGame.getState();
  if (g.mode !== 'challenge') return new Set();
  const level = LEVELS.find((l) => l.id === g.levelId);
  if (!level) return new Set();
  const all = new Set<string>(Object.keys(NODE_SPECS));
  for (const ty of level.allowedComponents) all.delete(ty);
  return all;
}

function place(snap: Snapshot): { ok: boolean; added: number; skipped: string[] } {
  const st = useStore.getState();
  const zh = st.lang === 'zh';
  const t = st.topology;
  const blocked = blockedTypes();
  const skipped = snap.nodes.filter((n) => blocked.has(n.type)).map((n) => n.name);
  const src = snap.nodes.filter((n) => !blocked.has(n.type));
  if (!src.length) {
    st.showToast(zh ? '本关不能添加这类组件，没有复制' : 'This level doesn’t allow these components; nothing was copied', 'warn');
    return { ok: false, added: 0, skipped };
  }
  // new names: "Orders" → "Orders 2", "Orders 2" → "Orders 3", skipping names already taken
  const names = new Set(t.nodes.map((n) => n.name));
  const ids = new Set(t.nodes.map((n) => n.id));
  const nameFor = (name: string) => {
    const base = name.replace(/ \d+$/, '');
    let i = 2;
    while (names.has(`${base} ${i}`)) i++;
    const nm = `${base} ${i}`;
    names.add(nm);
    return nm;
  };
  const idFor = (type: string) => {
    let id = '';
    do id = `${type}-${Math.random().toString(36).slice(2, 7)}`; while (ids.has(id));
    ids.add(id);
    return id;
  };
  // place the copy just below the originals, moving further down until it lands on free space
  const minY = Math.min(...src.map((n) => n.y)), maxY = Math.max(...src.map((n) => n.y));
  let dy = maxY - minY + 220;
  const clash = (d: number) => src.some((n) => t.nodes.some((m) => Math.abs(m.x - n.x) < 260 && Math.abs(m.y - (n.y + d)) < 160));
  for (let k = 0; k < 20 && clash(dy); k++) dy += 160;

  const map = new Map<string, string>();
  const nodes: NodeCfg[] = src.map((n) => {
    const id = idFor(n.type);
    map.set(n.id, id);
    return { ...clone(n), id, name: nameFor(n.name), y: n.y + dy };
  });
  const edges: EdgeCfg[] = snap.edges
    .filter((e) => map.has(e.from) && map.has(e.to))
    .map((e) => {
      const from = map.get(e.from)!, to = map.get(e.to)!;
      let id = `${from}->${to}`;
      while (t.edges.some((x) => x.id === id)) id = `${id}-${Math.random().toString(36).slice(2, 5)}`;
      return { ...clone(e), id, from, to };
    });
  st.addComponents(nodes, edges);
  const one = nodes.length === 1;
  const msg = zh
    ? (one ? `已复制为“${nodes[0].name}”` : `已复制 ${nodes.length} 个组件和它们之间的 ${edges.length} 条连线`)
    : (one ? `Copied as “${nodes[0].name}”` : `Copied ${nodes.length} components and the ${edges.length} connections between them`);
  const skip = skipped.length ? (zh ? `；本关不能添加的 ${skipped.join('、')} 没有复制` : `; ${skipped.join(', ')} not copied (not allowed in this level)`) : '';
  st.showToast(msg + skip, skipped.length ? 'warn' : 'info', {
    label: zh ? '撤销' : 'Undo',
    run: () => useStore.getState().removeNodes(nodes.map((n) => n.id), { quiet: true }),
  });
  return { ok: true, added: nodes.length, skipped };
}

/** Duplicate these components (and the connections among them) right away. */
export function duplicateNodes(ids: string[]) {
  const snap = snapshot(useStore.getState().topology, ids);
  if (snap) place(snap);
}

/** Remember these components for a later paste. */
export function copyNodes(ids: string[]): boolean {
  const snap = snapshot(useStore.getState().topology, ids);
  if (!snap) return false;
  clip = snap;
  const st = useStore.getState();
  const zh = st.lang === 'zh';
  const n = snap.nodes.length;
  st.showToast(zh ? (n === 1 ? `已复制“${snap.nodes[0].name}”，按 Ctrl+V 粘贴` : `已复制 ${n} 个组件，按 Ctrl+V 粘贴`) : (n === 1 ? `Copied “${snap.nodes[0].name}”; press Ctrl+V to paste` : `Copied ${n} components; press Ctrl+V to paste`));
  return true;
}

/** Paste what was copied last (it can be pasted more than once). */
export function pasteNodes(): boolean {
  if (!clip) return false;
  place(clip);
  return true;
}
