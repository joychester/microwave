// "Where it went wrong": splits a finished run at each fault and traffic surge, and says how much of
// the error budget, latency, backlog and dead letters fell in each stretch. A stretch runs from its
// event to the next one, so what an earlier fault left behind counts towards the later one.
import { L, type Text } from '../engine/types';
import type { FailReason, Level, LevelFault } from './levels';
import type { RunState } from './rules';

export interface Stretch {
  at: number; // second it starts
  kind?: string; // the fault behind it, if any
  label: Text;
  budget: number; // share of the whole error budget spent, 0..1
  failures: number;
  slow: number; // seconds over the latency SLO
  lag: number; // change in the backlog
  dlq: number; // good messages dead-lettered
  dropped: number;
  cause?: string; // commonest failure cause
}

/** Traffic counts as an event only when it moves fast; a slow creep is part of the background. */
const SURGE = 5; // requests/s gained or lost per second

export function breakdown(level: Level, faults: LevelFault[], run: RunState): Stretch[] {
  const events: { at: number; label: Text; kind?: string }[] = faults.map((f) => ({ at: f.at, label: f.label, kind: f.spec.kind }));
  // a scripted fault's end is worth its own stretch: what still fails after it is the design's doing.
  // Chaos faults overlap the next one, so there only the starts split the run.
  if (!level.chaos) for (const f of faults) if (f.spec.duration_s > 0) events.push({ at: Math.round(f.at + f.spec.duration_s + f.spec.recovery_s), label: L(`${f.label.zh}：结束后`, `${f.label.en}: after it ended`) });
  for (let i = 1; i < level.traffic.length; i++) {
    const [t0, v0] = level.traffic[i - 1], [t1, v1] = level.traffic[i];
    if (Math.abs(v1 - v0) / Math.max(1, t1 - t0) >= SURGE) events.push({ at: t0, label: v1 > v0 ? L(`流量涨到 ${v1}/s`, `Traffic climbs to ${v1}/s`) : L(`流量回落到 ${v1}/s`, `Traffic falls back to ${v1}/s`) });
  }
  events.push({ at: 0, label: L('开局，还没出事', 'Start, before anything happens') });
  events.sort((a, b) => a.at - b.at);
  // two events in the same second share a stretch
  const starts = events.filter((e) => e.at < run.seconds).reduce<{ at: number; label: Text; kind?: string }[]>((out, e) => {
    const last = out[out.length - 1];
    if (last && last.at === e.at) last.label = e.at === 0 ? e.label : L(`${last.label.zh}；${e.label.zh}`, `${last.label.en}; ${e.label.en}`);
    else out.push({ ...e });
    return out;
  }, []);
  return starts.map((e, i) => {
    const end = starts[i + 1]?.at ?? run.seconds;
    const secs = run.log.slice(e.at, end);
    const causes: Record<string, number> = {};
    for (const s of secs) for (const [k, n] of Object.entries(s.causes)) causes[k] = (causes[k] ?? 0) + n;
    const sum = (f: (s: RunState['log'][number]) => number) => secs.reduce((a, s) => a + f(s), 0);
    const failures = sum((s) => s.fail);
    return {
      at: e.at, kind: e.kind, label: e.label, failures, budget: failures / run.allowed,
      slow: sum((s) => (s.slow ? 1 : 0)), dlq: sum((s) => s.dlq), dropped: sum((s) => s.dropped),
      lag: (run.log[end - 1]?.lag ?? 0) - (run.log[e.at - 1]?.lag ?? 0),
      cause: Object.entries(causes).sort((a, b) => b[1] - a[1])[0]?.[0],
    };
  });
}

/** What a stretch is judged by, given why the run was lost (the error budget when it was won). */
export function costOfStretch(s: Stretch, reason?: FailReason): number {
  return reason === 'lag' ? s.lag : reason === 'dlq' ? s.dlq : reason === 'loss' ? s.dropped : s.failures;
}

/** The fault kind behind the costliest stretch, to pick which lesson to suggest first. */
export function costliestKind(level: Level, faults: LevelFault[], run: RunState, reason?: FailReason): string | undefined {
  const rows = breakdown(level, faults, run);
  return rows.reduce((a, b) => (costOfStretch(b, reason) > costOfStretch(a, reason) ? b : a)).kind;
}
