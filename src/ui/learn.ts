// Learning-mode controller: runs a lesson's steps against the live store.
import { create } from 'zustand';
import type { Text, Topology } from '../engine/types';
import { lessonById } from '../learn/lessons';
import { dyn, sweepNext, type LessonCtx, type Measure, type NodeMeasure, type SplitMeasure } from '../learn/types';
import { mainService } from '../learn/helpers';
import { useStore } from './store';
import { useGame } from './game';
import { DURATIONS, useRuns } from './runs';
import { useLimit } from './limit';
import { pooledPct } from './format';

const LS_PROGRESS = 'simbench.learn.v1';
const LS_BACKUP = 'simbench.learn.backup.v1';
const LS_WELCOME = 'simbench.welcome.v1';
/** The learner's own run length, put back when the lesson ends (lessons run long, so they use the maximum). */
const LS_DURATION = 'simbench.learn.duration.v1';
const LESSON_DURATION = DURATIONS[DURATIONS.length - 1];

function load<T>(k: string, d: T): T {
  try { const r = localStorage.getItem(k); return r ? (JSON.parse(r) as T) : d; } catch { return d; }
}
function save(k: string, v: unknown) {
  try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ }
}

interface LearnState {
  /** A lesson is running (the workbench belongs to it). */
  active: boolean;
  /** The Learn hub (lessons + challenges) is open. */
  listOpen: boolean;
  tab: 'lessons' | 'challenges';
  /** First-visit welcome is showing. */
  welcome: boolean;
  lessonId: string | null;
  step: number;
  /** The current step's condition is met (do steps) and its feedback is showing. */
  stepDone: boolean;
  /** Sim second at which the current step's condition started holding. */
  since: number | null;
  /** Seconds the condition has held so far, for the progress line. */
  held: number;
  answers: Record<string, number>;
  meas: Record<string, Measure>;
  completed: Record<string, boolean>;
  /** The challenge level a lesson was opened from (its result screen), to offer the way back at the end. */
  returnLevel: string | null;
  backup: Topology | null;
  collapsed: boolean;
  /** Read-only look back at an earlier step (its index), or null on the current step. The simulation is not rewound. */
  review: number | null;
  /** What each finished step said when the learner left it, so a look back shows the numbers measured then. */
  snaps: Record<number, StepSnap>;

  openList: (tab?: 'lessons' | 'challenges') => void;
  setTab: (tab: 'lessons' | 'challenges') => void;
  /** Leave any lesson and open a challenge level's brief. */
  pickLevel: (id: string) => void;
  closeList: () => void;
  start: (id: string) => void;
  /** Opens a lesson from a challenge's result screen, remembering the level to come back to. */
  startFromLevel: (lessonId: string, levelId: string) => void;
  restart: () => void;
  next: () => void;
  skip: () => void;
  answer: (stepId: string, i: number) => void;
  /** Leave the lesson. `keep` leaves its topology on the workbench; otherwise the workbench from before comes back. */
  exit: (keep?: boolean) => void;
  dismissWelcome: () => void;
  setCollapsed: (v: boolean) => void;
  /** Look back at an earlier step, or null to return to the current one. */
  setReview: (i: number | null) => void;
}

export interface StepSnap { body: Text; feedback?: Text }

export const useLearn = create<LearnState>((set, get) => ({
  active: false,
  listOpen: false,
  tab: 'lessons',
  welcome: false,
  lessonId: null,
  step: 0,
  stepDone: false,
  since: null,
  held: 0,
  answers: {},
  meas: {},
  completed: load(LS_PROGRESS, {} as Record<string, boolean>),
  returnLevel: null,
  backup: null,
  collapsed: false,
  review: null,
  snaps: {},

  openList: (tab) => set({ listOpen: true, welcome: false, ...(tab ? { tab } : {}) }),
  setTab: (tab) => set({ tab }),
  pickLevel: (id) => {
    if (get().active) get().exit(false); // put the learner's own workbench back first
    set({ listOpen: false });
    const g = useGame.getState();
    if (g.mode !== 'challenge') g.enterChallenge();
    useGame.getState().openLevel(id);
  },
  closeList: () => set({ listOpen: false }),
  start: (id) => {
    const lesson = lessonById(id);
    if (!lesson) return;
    const st = useStore.getState();
    if (useGame.getState().mode === 'challenge') useGame.getState().exitChallenge();
    let backup = get().backup;
    if (!get().active) {
      backup = useStore.getState().topology;
      save(LS_BACKUP, backup);
      save(LS_DURATION, useRuns.getState().duration);
    }
    // every lesson runs with the long run length, also when one lesson follows another
    // (lesson 1 has the learner shorten it, and that must not carry over)
    useRuns.getState().setDuration(LESSON_DURATION);
    st.pause();
    st.setScenario(null);
    st.setTopology(lesson.make(st.lang), { reset: true });
    st.setSpeed(lesson.speed ?? 5);
    st.select(null);
    set({ active: true, listOpen: false, welcome: false, returnLevel: null, lessonId: id, step: 0, stepDone: false, since: null, held: 0, answers: {}, meas: {}, backup, collapsed: false, review: null, snaps: {} });
    save(LS_WELCOME, true);
    evaluate();
  },
  startFromLevel: (lessonId, levelId) => {
    get().start(lessonId);
    if (get().lessonId === lessonId) set({ returnLevel: levelId });
  },
  restart: () => { const id = get().lessonId; const back = get().returnLevel; if (id) { get().start(id); set({ returnLevel: back }); } },
  next: () => {
    const lesson = lessonById(get().lessonId);
    if (!lesson) return;
    const cur = get().step;
    const from = lesson.steps[cur];
    if (from && get().active) {
      // freeze what the step said (its text can quote live measurements) before moving on
      const c = lessonCtx();
      const snap: StepSnap = { body: dyn(from.body, c) };
      if (from.kind === 'do' && from.feedback && get().stepDone) snap.feedback = dyn(from.feedback, c);
      set({ snaps: { ...get().snaps, [cur]: snap } });
    }
    const step = Math.min(cur + 1, lesson.steps.length - 1);
    set({ step, stepDone: false, since: null, held: 0, review: null });
    if (step === lesson.steps.length - 1) {
      const completed = { ...get().completed, [lesson.id]: true };
      save(LS_PROGRESS, completed);
      set({ completed });
    }
    evaluate();
  },
  skip: () => get().next(),
  answer: (stepId, i) => {
    set({ answers: { ...get().answers, [stepId]: i } });
    get().next();
  },
  exit: (keep = false) => {
    const b = get().backup;
    set({ active: false, returnLevel: null, lessonId: null, step: 0, stepDone: false, since: null, held: 0, backup: null, listOpen: false, review: null, snaps: {} });
    save(LS_BACKUP, null);
    restoreDuration();
    const st = useStore.getState();
    st.pause();
    if (!keep && b) st.setTopology(b, { reset: true });
  },
  dismissWelcome: () => { save(LS_WELCOME, true); set({ welcome: false }); },
  setCollapsed: (v) => set({ collapsed: v }),
  setReview: (i) => set({ review: i === null || i >= get().step || i < 0 ? null : i, collapsed: false }),
}));

export function learnActive(): boolean {
  return useLearn.getState().active;
}

export function lessonCtx(): LessonCtx {
  const s = useStore.getState();
  const l = useLearn.getState();
  return {
    lang: s.lang, topo: s.topology, selection: s.selection, running: s.running,
    now: s.latest?.t ?? 0, failures: s.failures, latest: s.latest, dockOpen: s.dockOpen, dockTab: s.dockTab,
    speed: s.speed, duration: useRuns.getState().duration, runActive: !!useRuns.getState().acc, report: useRuns.getState().reports[0] ?? null,
    meas: l.meas, answers: l.answers,
    limitRunning: useLimit.getState().phase !== 'idle', limit: useLimit.getState().results[0] ?? null,
  };
}

/** Averages over the snapshots after `from` (sim seconds). */
function measure(from: number): Measure {
  const s = useStore.getState();
  const snaps = s.history.filter((x) => x.t > from);
  const c = lessonCtx();
  const svc = mainService(c);
  const n = Math.max(1, snaps.length);
  let req = 0, ok = 0, done = 0, latSum = 0, cpu = 0;
  const nodes: Record<string, NodeMeasure & { latW: number; hitN: number }> = {};
  const causes: Record<string, number> = {};
  for (const x of snaps) {
    const d = x.sys.ok + x.sys.fail;
    req += x.sys.req; ok += x.sys.ok; done += d; latSum += x.sys.mean * d;
    if (svc) cpu += x.nodes[svc.id]?.cpu ?? 0;
    for (const [id, ns] of Object.entries(x.nodes)) {
      const a = (nodes[id] ??= { util: 0, cpu: 0, lat: 0, conns: 0, arr: 0, hit: 0, inst: 0, instMax: 0, err: 0, wasted: 0, lag: 0, out: 0, latW: 0, hitN: 0 });
      const running = ns.instances + (ns.extra.starting ?? 0);
      a.inst += running; a.instMax = Math.max(a.instMax, running);
      a.util += ns.util; a.cpu += ns.cpu; a.conns += ns.extra.conns ?? 0; a.arr += ns.arr;
      a.err += ns.err; a.wasted += ns.wasted; a.lag += ns.extra.lag ?? 0; a.out += ns.extra.consumed ?? 0;
      const hr = ns.extra.hitRatio;
      if (hr !== undefined && isFinite(hr)) { a.hit += hr; a.hitN++; }
      // latency weighted by completions, ignoring seconds with none
      const w = ns.ok + ns.err;
      if (ns.mean !== undefined && isFinite(ns.mean) && w > 0) { a.lat += ns.mean * w; a.latW += w; }
    }
    for (const [k, v] of Object.entries(x.sys.causes)) causes[k] = (causes[k] ?? 0) + v;
  }
  const perNode: Record<string, NodeMeasure> = {};
  for (const [id, a] of Object.entries(nodes)) perNode[id] = { util: a.util / n, cpu: a.cpu / n, lat: a.latW > 0 ? a.lat / a.latW : 0, conns: a.conns / n, arr: a.arr / n, hit: a.hitN > 0 ? a.hit / a.hitN : NaN, inst: a.inst / n, instMax: a.instMax, err: a.err / n, wasted: a.wasted / n, lag: a.lag / n, out: a.out / n };
  for (const k of Object.keys(causes)) causes[k] /= n;
  // p95 of every request in the window, not an average of per-second p95s
  const pooled = pooledPct(snaps.map((x) => x.sys.hist));
  const p95 = pooled ? pooled.p95 : snaps.reduce((a, x) => a + x.sys.p95, 0) / n;
  // the same per traffic-source line and request path
  const split: Record<string, SplitMeasure> = {};
  const keys = new Set(snaps.flatMap((x) => Object.keys(x.sys.split ?? {})));
  for (const k of keys) {
    const xs = snaps.map((x) => x.sys.split?.[k]).filter((v): v is NonNullable<typeof v> => !!v);
    const sOk = xs.reduce((a, v) => a + v.ok, 0), sDone = sOk + xs.reduce((a, v) => a + v.fail, 0);
    const sp = pooledPct(xs.map((v) => v.hist));
    split[k] = { rps: sDone / n, avail: sDone > 0 ? sOk / sDone : 1, p95: sp ? sp.p95 : NaN };
  }
  return { rps: req / n, avg: done > 0 ? latSum / done : 0, p95, avail: done > 0 ? ok / done : 1, cpu: cpu / n, instances: Number(svc?.params.instances ?? 0), nodes: perNode, causes, split };
}

/** Checks the current step against the store; called on every relevant change. */
function evaluate() {
  const l = useLearn.getState();
  if (!l.active || l.stepDone) return;
  const lesson = lessonById(l.lessonId);
  const step = lesson?.steps[l.step];
  if (!step || step.kind !== 'do') return;
  const c = lessonCtx();
  const sw = step.sweep;
  const target = sw ? sweepNext(sw, l.meas) : undefined;
  if (sw && target === undefined) {
    useLearn.setState({ stepDone: true });
    return;
  }
  const ok = step.check(c) && (!sw || sw.value(c) === target);
  if (!ok) {
    if (l.since !== null || l.held) useLearn.setState({ since: null, held: 0 });
    return;
  }
  if (!step.hold) {
    useLearn.setState({ stepDone: true });
    return;
  }
  const now = c.latest?.t ?? 0;
  let since = l.since;
  // Start counting from the next second; a reset (time going backwards) starts over.
  if (since === null || now < since) {
    useLearn.setState({ since: now, held: 0 });
    return;
  }
  const held = now - since;
  if (held >= step.hold) {
    const key = sw ? `${sw.key}${target}` : step.measure;
    const meas = key ? { ...l.meas, [key]: measure(since + (step.settle ?? 0)) } : l.meas;
    if (sw && sweepNext(sw, meas) !== undefined) {
      // this setting is measured; wait for the next one
      useLearn.setState({ meas, since: null, held: 0 });
      return;
    }
    useLearn.setState({ stepDone: true, held: step.hold, meas });
  } else if (held !== l.held) {
    useLearn.setState({ held });
  }
}

useStore.subscribe((s, prev) => {
  if (!useLearn.getState().active) return;
  if (s.latest !== prev.latest || s.topology !== prev.topology || s.selection !== prev.selection || s.failures !== prev.failures || s.dockTab !== prev.dockTab || s.dockOpen !== prev.dockOpen || s.speed !== prev.speed || s.running !== prev.running) evaluate();
});

function restoreDuration() {
  const d = load<number | null>(LS_DURATION, null);
  if (d !== null && DURATIONS.includes(d)) useRuns.getState().setDuration(d);
  save(LS_DURATION, null);
}

// A lesson interrupted by a reload: put the learner's own workbench and run length back.
restoreDuration();
const pending = load<Topology | null>(LS_BACKUP, null);
if (pending && Array.isArray(pending.nodes)) {
  save(LS_BACKUP, null);
  useStore.getState().setTopology(pending, { reset: true });
}
// First visit: offer lesson 1.
if (!load(LS_WELCOME, false) && !pending) useLearn.setState({ welcome: true });

// the run length lives in the runs store; a lesson step can ask for it (lesson 1)
useLimit.subscribe((x, prev) => { if (x.phase !== prev.phase || x.results !== prev.results) evaluate(); });
useRuns.subscribe((r, prev) => { if (r.duration !== prev.duration || r.reports !== prev.reports || !!r.acc !== !!prev.acc) evaluate(); });
