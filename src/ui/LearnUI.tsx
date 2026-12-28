import { useEffect, useRef, useState } from 'react';
import { LESSONS, PLANNED, lessonById } from '../learn/lessons';
import { dyn, type BarGroup, type CurvePoint, type Step } from '../learn/types';
import type { Text } from '../engine/types';
import { useStore } from './store';
import { isUnlocked, useGame } from './game';
import { LEVELS } from '../game/levels';
import { LevelGrid, Stars, totalStars } from './GameUI';
import { lessonCtx, useLearn } from './learn';
import { useLang, useT } from './i18n';
import { fmtLatency, fmtPct } from './format';

/** How long the lessons take, from the shortest to the longest, e.g. "8–16". */
const MIN_RANGE = (() => {
  const ms = LESSONS.map((l) => l.minutes);
  const lo = Math.min(...ms), hi = Math.max(...ms);
  return lo === hi ? `${lo}` : `${lo}–${hi}`;
})();

/** **bold** spans inside a line. */
function inline(text: string) {
  const parts = text.split(/\*\*(.+?)\*\*/);
  return parts.length === 1 ? text : parts.map((p, i) => (i % 2 ? <strong key={i}>{p}</strong> : p));
}

/** Paragraphs separated by blank lines; lines starting with "•" become a list, and a paragraph whose
 *  first line is followed by "•" lines is that line with a list under it. **bold** marks emphasis. */
function Prose({ text }: { text: string }) {
  const blocks = text.split(/\n\n+/).filter((b) => b.trim());
  const bullet = (ln: string) => ln.trim().startsWith('•');
  const list = (lines: string[], key: number) => (
    <ul key={key} className="lg-list">{lines.map((ln, j) => <li key={j}>{inline(ln.replace(/^\s*•\s*/, ''))}</li>)}</ul>
  );
  return (
    <>
      {blocks.map((b, i) => {
        const lines = b.split('\n');
        if (lines.every(bullet)) return list(lines, i);
        if (lines.length > 1 && !bullet(lines[0]) && lines.slice(1).every(bullet)) {
          return (
            <div key={i} className="lg-sub">
              <p className="lg-sub-head">{inline(lines[0])}</p>
              {list(lines.slice(1), 0)}
            </div>
          );
        }
        return <p key={i}>{inline(b)}</p>;
      })}
    </>
  );
}

// ---------------------------------------------------------------- Learn hub: lessons + challenges
export function LearnHub() {
  const t = useT();
  const lang = useLang();
  const listOpen = useLearn((l) => l.listOpen);
  const tab = useLearn((l) => l.tab);
  const setTab = useLearn((l) => l.setTab);
  const close = useLearn((l) => l.closeList);
  const start = useLearn((l) => l.start);
  const pickLevel = useLearn((l) => l.pickLevel);
  const completed = useLearn((l) => l.completed);
  const active = useLearn((l) => l.active);
  const current = useLearn((l) => l.lessonId);
  const mode = useGame((g) => g.mode);
  const phase = useGame((g) => g.phase);
  const progress = useGame((g) => g.progress);
  const exitChallenge = useGame((g) => g.exitChallenge);
  // the challenge's own "levels" step shows this hub too
  const inSelect = mode === 'challenge' && phase === 'select';
  useEffect(() => { if (inSelect) setTab('challenges'); }, [inSelect, setTab]);
  if (!listOpen && !inSelect) return null;
  const dismiss = () => { close(); if (inSelect) exitChallenge(); };
  const done = LESSONS.filter((l) => completed[l.id]).length;
  const stars = totalStars(progress);
  return (
    <div className="gm-scrim" onClick={(e) => { if (e.target === e.currentTarget) dismiss(); }}>
      <div className="gm gm--learn" role="dialog" aria-modal="true" aria-labelledby="learn-h">
        <header className="gm-head">
          <div>
            <h2 id="learn-h">{t('学习', 'Learn')}</h2>
            <p>{tab === 'lessons'
              ? t(`每课一个主题：先预测，再动手，看实测数字。每课 ${MIN_RANGE} 分钟，建议按顺序学。适合写过后端服务、想系统理解性能的开发者。`, `One topic per lesson: predict, try it, see the numbers. Each takes ${MIN_RANGE} minutes; going in order works best. For developers who have built backend services and want a solid grasp of performance.`)
              : t('没有提示，自己诊断：守住 SLO，控制成本，在故障中活下来。每关最多 3 颗星。', 'No hints: diagnose it yourself. Hold the SLO, keep costs down, survive the outages. Up to 3 stars per level.')}</p>
          </div>
          <button type="button" className="btn btn--ghost" onClick={dismiss}>{inSelect ? t('返回工作台', 'Back to the workbench') : t('关闭', 'Close')}</button>
        </header>
        <div className="hub-tabs" role="tablist" aria-label={t('学习内容', 'Learning content')}>
          <button type="button" role="tab" aria-selected={tab === 'lessons'} className={tab === 'lessons' ? 'is-on' : ''} onClick={() => setTab('lessons')}>
            {t('课程', 'Lessons')}<span className="hub-count">{done} / {LESSONS.length + PLANNED.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'challenges'} className={tab === 'challenges' ? 'is-on' : ''} onClick={() => setTab('challenges')}>
            {t('挑战', 'Challenges')}<span className="hub-count"><Stars n={Math.min(3, stars)} size={12} />{stars} / {LEVELS.length * 3}</span>
          </button>
        </div>
        {tab === 'lessons' ? (
          <>
            <ol className="ls-list">
              {LESSONS.map((l) => {
                const isDone = completed[l.id];
                const here = active && current === l.id;
                return (
                  <li key={l.id} className={`ls${isDone ? ' is-done' : ''}`}>
                    <span className="ls-num">{isDone ? '✓' : l.num}</span>
                    <div className="ls-main">
                      <div className="ls-title">{l.title[lang]}</div>
                      <p className="ls-sum">{l.summary[lang]}</p>
                    </div>
                    <span className="ls-min">{t(`约 ${l.minutes} 分钟`, `${l.minutes} min`)}</span>
                    <button type="button" className="btn btn--primary" onClick={() => start(l.id)}>
                      {here ? t('重新开始', 'Start over') : isDone ? t('再学一次', 'Do it again') : t('开始', 'Start')}
                    </button>
                  </li>
                );
              })}
              {PLANNED.map((l) => (
                <li key={l.id} className="ls is-soon">
                  <span className="ls-num">{l.num}</span>
                  <div className="ls-main">
                    <div className="ls-title">{l.title[lang]}</div>
                    <p className="ls-sum">{l.summary[lang]}</p>
                  </div>
                  <span className="ls-min">{t('即将推出', 'Coming soon')}</span>
                </li>
              ))}
            </ol>
            <p className="ls-note">{t('开始一课或一关时，当前工作台会先保存起来；退出后原样恢复。', 'Starting a lesson or a level saves your current workbench; it comes back when you leave.')}</p>
          </>
        ) : (
          <LevelGrid onPick={pickLevel} />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- first visit
export function Welcome() {
  const t = useT();
  const show = useLearn((l) => l.welcome);
  const start = useLearn((l) => l.start);
  const dismiss = useLearn((l) => l.dismissWelcome);
  if (!show) return null;
  return (
    <div className="gm-scrim">
      <div className="gm gm--welcome" role="dialog" aria-modal="true" aria-labelledby="wel-h">
        <h2 id="wel-h">{t('欢迎使用 Microwave', 'Welcome to Microwave')}</h2>
        <p>{t('在这里搭建微服务系统，加流量、注入故障，看它在哪里、怎么撑不住。', 'Build a microservice system, add traffic, inject faults, and see where and how it gives way.')}</p>
        <p>{t(`第一次用的话，建议从第 1 课开始：约 ${LESSONS[0].minutes} 分钟，边做边学会这个工具。`, `If this is your first time, start with lesson 1: about ${LESSONS[0].minutes} minutes, and you learn the tool as you go.`)}</p>
        <div className="wel-actions">
          <button type="button" className="btn btn--primary" onClick={() => start(LESSONS[0].id)}>{t('从第 1 课开始', 'Start lesson 1')}</button>
          <button type="button" className="btn btn--ghost" onClick={dismiss}>{t('直接进入工作台', 'Go to the workbench')}</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the lesson's live chart
/** Average latency against traffic, one point per measured level, drawn as the learner measures them. */
function LessonCurve({ points }: { points: CurvePoint[] }) {
  const t = useT();
  const W = 340, H = 168, x0 = 40, x1 = W - 12, y0 = 14, yb = H - 26;
  const xs = points.map((p) => p.x);
  const xmin = Math.min(...xs) - 10, xmax = Math.max(...xs) + 10;
  const top = Math.max(60, ...points.map((p) => p.y)) * 1.18;
  const step = top > 400 ? 200 : top > 200 ? 100 : top > 100 ? 50 : 20;
  const X = (v: number) => x0 + ((v - xmin) / (xmax - xmin)) * (x1 - x0);
  const Y = (v: number) => yb - (v / top) * (yb - y0);
  const ticks: number[] = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  return (
    <figure className="lg-curve">
      <figcaption>{t('平均延迟随流量的变化（你测到的点）', 'Average latency vs traffic (your measurements)')}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('平均延迟随流量变化的曲线', 'Average latency against traffic')}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={x0} x2={x1} y1={Y(v)} y2={Y(v)} className="lgc-grid" />
            <text x={x0 - 6} y={Y(v) + 3.5} textAnchor="end" className="lgc-axis">{v}</text>
          </g>
        ))}
        <line x1={x0} x2={x1} y1={yb} y2={yb} className="lgc-base" />
        <polyline points={points.map((p) => `${X(p.x)},${Y(p.y)}`).join(' ')} className="lgc-line" />
        {points.map((p) => (
          <g key={p.x}>
            <circle cx={X(p.x)} cy={Y(p.y)} r={4} className={p.cpu >= 0.85 ? 'lgc-dot is-hot' : 'lgc-dot'}>
              <title>{t(`${p.x}/s：平均 ${fmtLatency(p.y)}，CPU ${fmtPct(p.cpu)}`, `${p.x}/s: average ${fmtLatency(p.y)}, CPU ${fmtPct(p.cpu)}`)}</title>
            </circle>
            <text x={X(p.x)} y={yb + 14} textAnchor="middle" className="lgc-axis">{p.x}</text>
          </g>
        ))}
        <text x={x0} y={H - 1} className="lgc-unit">{t('流量（请求/秒）', 'Traffic (req/s)')}</text>
        <text x={x0 - 34} y={y0 - 4} className="lgc-unit">ms</text>
      </svg>
    </figure>
  );
}

/** Measured setups side by side, one horizontal bar each, labelled at the end. */
function LessonBars({ group }: { group: BarGroup }) {
  const lang = useLang();
  const max = group.max ?? Math.max(...group.rows.map((r) => r.value), 1e-9);
  return (
    <figure className="lg-bars">
      <figcaption>{group.title[lang]}</figcaption>
      {group.rows.map((r) => (
        <div key={r.label.en} className="lgb-row">
          <span className="lgb-label">{r.label[lang]}</span>
          <span className="lgb-track"><i className={r.bad ? 'is-bad' : ''} style={{ width: `${Math.max(1.5, Math.min(100, (r.value / max) * 100))}%` }} /></span>
          <span className={`lgb-val${r.bad ? ' is-bad' : ''}`}>{r.text}</span>
        </div>
      ))}
    </figure>
  );
}

// ---------------------------------------------------------------- guide card
export function LessonGuide() {
  const t = useT();
  const lang = useLang();
  const l = useLearn();
  // re-render on store changes so dynamic text stays current
  useStore((s) => s.latest);
  useStore((s) => s.topology);
  const running = useStore((s) => s.running);
  // a new step starts at its top, not where the last one was scrolled to
  const card = useRef<HTMLElement>(null);
  useEffect(() => { if (card.current) card.current.scrollTop = 0; }, [l.lessonId, l.step, l.review]);
  const lesson = lessonById(l.lessonId);
  if (!l.active || !lesson) return null;
  const step = lesson.steps[l.step];
  const c = lessonCtx();
  const tx = (v: Text) => v[lang];
  const last = l.step === lesson.steps.length - 1;
  const curve = lesson.curve ? lesson.curve(c) : [];
  const bars = lesson.bars ? lesson.bars(c, step).filter((g) => g.rows.length >= 2) : [];
  const challenge = lesson.challenge ? LEVELS.find((v) => v.id === lesson.challenge) : undefined;
  const back = l.returnLevel ? LEVELS.find((v) => v.id === l.returnLevel) : undefined;
  const head = t(`第 ${lesson.num} 课 · ${lesson.title.zh}`, `Lesson ${lesson.num} · ${lesson.title.en}`);

  if (l.collapsed) {
    return (
      <button type="button" className="lg lg--min" onClick={() => l.setCollapsed(false)}>
        <span>{head}</span>
        <span className="lg-count">{l.step + 1} / {lesson.steps.length}</span>
      </button>
    );
  }

  return (
    <section ref={card} className="lg" aria-label={t('课程引导', 'Lesson guide')} aria-live="polite">
      <header className="lg-head">
        <div className="lg-kicker">{head}</div>
        <button type="button" className="icon-btn" aria-label={t('收起', 'Collapse')} onClick={() => l.setCollapsed(true)}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 9l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </header>
      <div className="lg-dots" aria-label={t(`第 ${l.step + 1} 步，共 ${lesson.steps.length} 步`, `Step ${l.step + 1} of ${lesson.steps.length}`)}>
        {lesson.steps.map((s, i) => {
          const cls = `${i < l.step ? 'is-done' : i === l.step ? 'is-on' : ''}${i === l.review ? ' is-review' : ''}`;
          return i < l.step
            ? <button key={s.id} type="button" className={cls} onClick={() => l.setReview(i)}
                aria-label={t(`回看第 ${i + 1} 步：${s.title.zh}`, `Look back at step ${i + 1}: ${s.title.en}`)} title={tx(s.title)} />
            : <i key={s.id} className={cls} />;
        })}
      </div>
      {l.review !== null ? <ReviewStep lessonId={lesson.id} index={l.review} /> : <>
      <h3 className="lg-title">{tx(step.title)}</h3>
      <div className="lg-body"><Prose text={tx(dyn(step.body, c))} /></div>
      {curve.length >= 2 && <LessonCurve points={curve} />}
      {bars.map((g) => <LessonBars key={g.title.en} group={g} />)}

      {step.kind === 'predict' && (
        <div className="lg-options" role="group" aria-label={t('你的预测', 'Your prediction')}>
          {step.options.map((o, i) => (
            <button key={i} type="button" className="lg-opt" onClick={() => l.answer(step.id, i)}>{tx(o.label)}</button>
          ))}
        </div>
      )}

      {step.kind === 'do' && !l.stepDone && step.hold && l.since !== null && (
        <div className="lg-hold">
          <div className="lg-bar"><i style={{ width: `${Math.min(100, (l.held / step.hold) * 100)}%` }} /></div>
          <span>{running ? t(`已观察 ${Math.floor(l.held)} / ${step.hold} 秒`, `Watched ${Math.floor(l.held)} of ${step.hold} s`) : l.held > 0 ? t('仿真已暂停，点"运行"继续', 'Paused. Press Run to continue') : t('点"运行"开始计时', 'Press Run to start the clock')}</span>
        </div>
      )}

      {step.kind === 'do' && l.stepDone && (
        <div className="lg-feedback">
          <div className="lg-ok">{t('完成', 'Done')}</div>
          {step.feedback && <Prose text={tx(dyn(step.feedback, c))} />}
          <WindowNote step={step} live />
        </div>
      )}

      <footer className="lg-foot">
        {last ? (
          <>
            {back && <button type="button" className="btn btn--go" onClick={() => l.pickLevel(back.id)}>{t(`回到挑战第 ${back.num} 关：${back.title.zh}`, `Back to level ${back.num}: ${back.title.en}`)}</button>}
            <button type="button" className={`btn ${back ? 'btn--ghost' : 'btn--primary'}`} onClick={() => l.exit(true)}>{t('用这个拓扑继续自由实验', 'Keep experimenting here')}</button>
            {challenge && challenge.id === back?.id ? null : challenge && isUnlocked(challenge.id, useGame.getState().progress)
              ? <button type="button" className="btn btn--ghost" onClick={() => l.pickLevel(challenge.id)}>{t(`去挑战第 ${challenge.num} 关`, `Try level ${challenge.num}`)}</button>
              : <button type="button" className="btn btn--ghost" onClick={() => l.openList('challenges')}>
                  {challenge ? t(`看看挑战关卡（推荐第 ${challenge.num} 关，还没解锁）`, `See the challenges (level ${challenge.num} is recommended, not unlocked yet)`) : t('看看挑战关卡', 'See the challenges')}
                </button>}
            <button type="button" className="btn btn--ghost" onClick={() => l.openList('lessons')}>{t('课程列表', 'Lessons')}</button>
            <button type="button" className="btn btn--ghost" onClick={() => l.exit(false)}>{t('退出并恢复工作台', 'Leave and restore my workbench')}</button>
          </>
        ) : step.kind === 'read' || (step.kind === 'do' && l.stepDone) ? (
          <button type="button" className="btn btn--primary" onClick={() => l.next()}>{t('下一步', 'Next')}</button>
        ) : step.kind === 'do' ? (
          <button type="button" className="link" onClick={l.skip}>{t('跳过这一步', 'Skip this step')}</button>
        ) : null}
        {l.step > 0 && <button type="button" className="link lg-back" onClick={() => l.setReview(l.step - 1)}>{t('上一步', 'Back')}</button>}
        {!last && <button type="button" className="link lg-restart" onClick={l.restart}>{t('重新开始本课', 'Restart lesson')}</button>}
      </footer>
      </>}
    </section>
  );
}

/** Says which window a step's measured numbers cover, since the top bar shows the last 5 seconds and
 *  keeps changing after the step is done. `live` adds a button to pause and compare. */
function WindowNote({ step, live }: { step: Step; live?: boolean }) {
  const t = useT();
  const running = useStore((s) => s.running);
  if (step.kind !== 'do' || !step.hold || (!step.measure && !step.sweep)) return null;
  const settle = step.settle ?? 0;
  const secs = Math.max(1, Math.round(step.hold - settle));
  const span = secs >= 120 ? t(`${Math.round(secs / 60)} 分钟`, `${Math.round(secs / 60)} minutes`) : t(`${secs} 秒`, `${secs} seconds`);
  return (
    <p className="lg-window">
      {t(`这一步的数字是最后 ${span}的统计`, `This step's numbers cover its last ${span}`)}
      {settle > 0 && t(`（改动后的前 ${settle} 秒是过渡，不计入）`, ` (the first ${settle} s after the change are a transition and not counted)`)}
      {t('。顶栏和卡片显示的是最近 5 秒，仿真继续运行后会和这里不同。', '. The top bar and cards show the last 5 seconds, so they drift from these as the simulation keeps running.')}
      {live && running && <> <button type="button" className="link" onClick={() => useStore.getState().pause()}>{t('暂停，对照一下', 'Pause to compare')}</button></>}
    </p>
  );
}

/** Read-only look back at an earlier step: its text as it read then, the learner's prediction, the measured feedback.
 *  The simulation keeps going; nothing on the workbench is rewound. */
function ReviewStep({ lessonId, index }: { lessonId: string; index: number }) {
  const t = useT();
  const lang = useLang();
  const l = useLearn();
  const lesson = lessonById(lessonId)!;
  const step = lesson.steps[index];
  const snap = l.snaps[index];
  const tx = (v: Text) => v[lang];
  const body = snap?.body ?? dyn(step.body, lessonCtx());
  const picked = step.kind === 'predict' ? l.answers[step.id] : undefined;
  return (
    <>
      <div className="lg-review">
        <span>{t(`正在回看第 ${index + 1} 步，课程进度仍在第 ${l.step + 1} 步`, `Looking back at step ${index + 1}; the lesson is still on step ${l.step + 1}`)}</span>
      </div>
      <h3 className="lg-title">{tx(step.title)}</h3>
      <div className="lg-body"><Prose text={tx(body)} /></div>
      {step.kind === 'predict' && (
        <ul className="lg-options lg-options--past" aria-label={t('当时的选项', 'The options')}>
          {step.options.map((o, i) => (
            <li key={i} className={`lg-opt${i === picked ? ' is-picked' : ''}`}>
              {tx(o.label)}{i === picked && <span className="lg-picked">{t('你的预测', 'Your prediction')}</span>}
            </li>
          ))}
        </ul>
      )}
      {step.kind === 'do' && (snap?.feedback
        ? <div className="lg-feedback"><div className="lg-ok">{t('完成', 'Done')}</div><Prose text={tx(snap.feedback)} /><WindowNote step={step} /></div>
        : !snap?.feedback && step.feedback && <p className="lg-note">{t('这一步当时跳过了，没有实测结果。', 'You skipped this step, so there is no measured result.')}</p>)}
      <footer className="lg-foot">
        <button type="button" className="btn btn--primary" onClick={() => l.setReview(null)}>{t('回到当前步骤', 'Back to the current step')}</button>
        {index > 0 && <button type="button" className="link" onClick={() => l.setReview(index - 1)}>{t('上一步', 'Back')}</button>}
        <button type="button" className="link" onClick={() => l.setReview(index + 1 < l.step ? index + 1 : null)}>{t('下一步', 'Next')}</button>
      </footer>
    </>
  );
}

// ---------------------------------------------------------------- pointing at the UI
interface Spot { x: number; y: number; w: number; h: number }

/** Game-tutorial style pointer: a pulsing ring around the target and a bouncing arrow next to it. */
export function LessonHighlight() {
  const active = useLearn((l) => l.active);
  const lessonId = useLearn((l) => l.lessonId);
  const stepIdx = useLearn((l) => l.step);
  const done = useLearn((l) => l.stepDone);
  const collapsed = useLearn((l) => l.collapsed);
  const reviewing = useLearn((l) => l.review !== null);
  const [spot, setSpot] = useState<Spot | null>(null);
  useEffect(() => {
    setSpot(null);
    if (!active || reviewing) return;
    const step = lessonById(lessonId)?.steps[stepIdx];
    const target = done ? step?.afterHighlight : step?.highlight;
    if (!target) return;
    let el: Element | null = null;
    let last = '';
    let raf = 0;
    let tick = 0;
    const loop = () => {
      // look the target up a few times a second (it can appear later, e.g. after a selection)
      if (tick++ % 20 === 0) {
        const sel = dyn(target, lessonCtx());
        const next = sel ? document.querySelector(sel) : null;
        if (next !== el) {
          el = next;
          // in the side panel, bring the field to the middle: at the very edge it is easy to miss
          if (el) el.scrollIntoView({ block: el.closest('.inspector') ? 'center' : 'nearest', behavior: 'smooth' });
        }
      }
      const r = el?.getBoundingClientRect();
      const visible = !!r && r.width > 0 && r.height > 0;
      const key = visible ? `${Math.round(r!.left)},${Math.round(r!.top)},${Math.round(r!.width)},${Math.round(r!.height)}` : '';
      if (key !== last) {
        last = key;
        setSpot(visible ? { x: r!.left, y: r!.top, w: r!.width, h: r!.height } : null);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [active, lessonId, stepIdx, done, reviewing]);
  if (!spot || collapsed) return null;
  const pad = 6;
  // arrow to the right of targets in the left component bar, below targets at the top of the window, otherwise above
  const side = spot.x + spot.w < 160 ? 'right' : spot.y < 90 ? 'below' : 'above';
  return (
    <div className="hl-layer" aria-hidden="true">
      <div className="hl-ring" style={{ left: spot.x - pad, top: spot.y - pad, width: spot.w + pad * 2, height: spot.h + pad * 2 }} />
      <div className="hl-ring hl-ring--wave" style={{ left: spot.x - pad, top: spot.y - pad, width: spot.w + pad * 2, height: spot.h + pad * 2 }} />
      <div className={`hl-arrow hl-arrow--${side}`} style={side === 'right' ? { left: spot.x + spot.w + pad + 6, top: spot.y + spot.h / 2 } : { left: spot.x + spot.w / 2, top: side === 'below' ? spot.y + spot.h + pad + 6 : spot.y - pad - 6 }}>
        <svg width="26" height="30" viewBox="0 0 26 30"><path d="M13 29 2 15h7V1h8v14h7z" /></svg>
      </div>
    </div>
  );
}
