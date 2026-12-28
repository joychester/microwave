// Lesson 4: databases and connection pools. A service with idle CPU is slow because its threads wait
// for database connections; size the pool with Little's law; a bigger pool adds nothing; when the
// database slows down, a small pool is what keeps it working; and that only holds while a connection
// stays taken for as long as its query runs, which a call timeout can break.
import { blankTopology, newEdge, newNode } from '../../engine/presets';
import { L, type Lang, type Topology } from '../../engine/types';
import { fmtAvail, fmtLatency, fmtPct } from '../../ui/format';
import type { BarGroup, Lesson, LessonCtx, Measure, PredictOption, Step } from '../types';
import { edgeBetween, firstOfType, mainService, reveal, trafficRate } from '../helpers';

const LOAD = 300; // 100/s per instance
const INSTANCES = 3;
const SMALL = 2; // below the ~2 connections each instance keeps busy, so requests wait for one
const FIX = 10;
const BIG = 100;
const SLOW = 2; // queries twice as slow: the database runs at its limit

const SHORT = 100; // ms: a call timeout below what a query takes on the slowed database

/** What happens to a connection after its call times out, in the order the lesson tries them. */
const MODES = [
  { value: 'release', label: L('立即归还', 'Returned') },
  { value: 'hold', label: L('占住到查询结束', 'Held to query end') },
  { value: 'reconnect', label: L('断开重连', 'Reopened') },
];

const CANCEL = { value: 'cancel', label: L('取消查询', 'Query cancelled') };

const ln = (median: number, p99: number) => ({ dist: 'lognormal' as const, median, p99 });

const rps = trafficRate;
const db = (c: LessonCtx) => firstOfType(c, 'database');
const dbEdge = (c: LessonCtx) => edgeBetween(c, mainService(c), db(c));
const pool = (c: LessonCtx) => Number(dbEdge(c)?.params.poolSize ?? 20);
const timeout = (c: LessonCtx) => Number(dbEdge(c)?.params.timeout ?? 0);
const onTimeout = (c: LessonCtx) => String(dbEdge(c)?.params.onTimeout ?? 'release');
const mode = (c: LessonCtx) => MODES.findIndex((o) => o.value === onTimeout(c));
const m = (c: LessonCtx, k: string): Measure | undefined => c.meas[k];
const x = (v: number) => `${v >= 10 ? v.toFixed(0) : v.toFixed(1)}×`;

const slowFault = (c: LessonCtx) => {
  const d = db(c);
  return d ? c.failures.find((f) => f.nodeId === d.id && f.kind === 'slowQuery' && (f.end < 0 || f.end > c.now * 1000)) : undefined;
};
const slowAtTwo = (c: LessonCtx) => slowFault(c)?.params.multiplier === SLOW;

/** Point at a field of the service → database connection, selecting the connection first. */
function pointAtEdge(c: LessonCtx, param: string): string | null {
  const e = dbEdge(c);
  if (!e) return null;
  return c.selection?.kind === 'edge' && c.selection.id === e.id ? `.inspector [data-param="${param}"]` : `.fe-label[data-edge="${e.id}"]`;
}
const pointAtPool = (c: LessonCtx, target: number) => (pool(c) === target ? null : pointAtEdge(c, 'poolSize'));
function pointAtDbFault(c: LessonCtx): string | null {
  const d = db(c);
  if (!d) return null;
  return c.selection?.kind === 'node' && c.selection.id === d.id ? '.inspector [data-fault="slowQuery"]' : `.react-flow__node[data-id="${d.id}"] .sn`;
}

/** Where the trouble shows up in a measurement: 0.5 = service CPU, 1.5 = the database, 2.5 = neither (waiting on connections). */
function bottleneckCode(c: LessonCtx, mm: Measure): number {
  const s = mainService(c), d = db(c);
  if (s && (mm.nodes[s.id]?.cpu ?? 0) >= 0.85) return 0.5;
  if (d && (mm.nodes[d.id]?.util ?? 0) >= 0.85) return 1.5;
  return 2.5;
}

const WHERE_OPTIONS: PredictOption[] = [
  { label: L('微服务的 CPU 不够', 'The service is short of CPU'), range: [0, 1] },
  { label: L('数据库本身忙不过来', 'The database itself is overloaded'), range: [1, 2] },
  { label: L('服务拿不到数据库连接', 'The service can\'t get database connections'), range: [2, 3] },
];
const BIG_OPTIONS: PredictOption[] = [
  // the measured value is p95(pool 100) ÷ p95(pool 10)
  { label: L('明显变快', 'Clearly faster'), range: [0, 0.8] },
  { label: L('差不多', 'About the same'), range: [0.8, 1.25] },
  { label: L('变慢', 'Slower'), range: [1.25, Infinity] },
];
const INCIDENT_OPTIONS: PredictOption[] = [
  // the measured value is availability(pool 10) − availability(pool 100)
  { label: L(`连接池 ${BIG} 扛得更好`, `Pool ${BIG} copes better`), range: [-Infinity, -0.15] },
  { label: L('差不多', 'About the same'), range: [-0.15, 0.15] },
  { label: L(`连接池 ${FIX} 扛得更好`, `Pool ${FIX} copes better`), range: [0.15, Infinity] },
];

const MODE_OPTIONS: PredictOption[] = [
  // the measured value is the index in MODES of the one that kept most requests working
  ...MODES.map((o, i) => ({ label: o.label, range: [i, i + 1] as [number, number] })),
  { label: L('都差不多', 'All about the same'), range: [MODES.length, MODES.length + 1] },
];
function bestMode(c: LessonCtx): number {
  const v = MODES.map((_, i) => m(c, `t${i}`)?.avail ?? 0);
  return Math.max(...v) - Math.min(...v) < 0.1 ? MODES.length : v.indexOf(Math.max(...v));
}

function make(lang: Lang): Topology {
  const topo = blankTopology(lang);
  topo.name = L('第 4 课：数据库与连接池', 'Lesson 4: databases and connection pools')[lang];
  const client = topo.nodes[0];
  client.params = { ...client.params, rps: LOAD };
  const svc = newNode('service', client.x + 360, client.y, topo.nodes, lang);
  svc.params = { ...svc.params, instances: INSTANCES };
  const pg = newNode('database', svc.x + 360, svc.y, [...topo.nodes, svc], lang);
  pg.name = 'Postgres';
  pg.params = { ...pg.params, readTime: ln(15, 60), writeTime: ln(30, 120) };
  topo.nodes.push(svc, pg);
  topo.edges.push(newEdge(client, svc, topo.edges));
  const e = newEdge(svc, pg, topo.edges);
  e.params = { ...e.params, poolSize: SMALL };
  topo.edges.push(e);
  return topo;
}

function bars(c: LessonCtx, step: Step): BarGroup[] {
  const groups: BarGroup[] = [];
  const b = m(c, 'base'), f = m(c, 'fix'), g = m(c, 'big');
  const p95Row = (mm: Measure, size: number) => ({ label: L(`连接池 ${size}`, `Pool ${size}`), value: mm.p95, text: fmtLatency(mm.p95), bad: mm.avail < 0.99 });
  // 2 vs 10 and 10 vs 100 in separate charts: the 2-second bar would flatten the other two
  if (b && f) groups.push({ title: L(`${LOAD}/s 时的 p95 延迟：连接池太小`, `p95 at ${LOAD}/s: pool too small`), rows: [p95Row(b, SMALL), p95Row(f, FIX)] });
  if (f && g) groups.push({ title: L(`${LOAD}/s 时的 p95 延迟：连接池再开大`, `p95 at ${LOAD}/s: an even bigger pool`), rows: [p95Row(f, FIX), p95Row(g, BIG)] });
  const hi = m(c, `q${BIG}`), lo = m(c, `q${FIX}`);
  if (hi && lo) groups.push({
    title: L(`数据库变慢 ${SLOW} 倍时的可用性`, `Availability with queries ${SLOW}× slower`),
    max: 1,
    rows: [
      { label: L(`连接池 ${BIG}`, `Pool ${BIG}`), value: hi.avail, text: fmtAvail(hi.avail), bad: hi.avail < 0.5 },
      { label: L(`连接池 ${FIX}`, `Pool ${FIX}`), value: lo.avail, text: fmtAvail(lo.avail), bad: lo.avail < 0.5 },
    ],
  });
  const tried = [...MODES, CANCEL].flatMap((o, i) => { const t = m(c, i < MODES.length ? `t${i}` : 'cancel'); return t ? [{ label: o.label, avail: t.avail }] : []; });
  if (lo && tried.length) groups.push({
    title: L(`数据库变慢时，调用超时从 500ms 改成 ${SHORT}ms`, `Slow database: call timeout cut from 500ms to ${SHORT}ms`),
    max: 1,
    rows: [{ label: L('超时 500ms', '500ms timeout'), avail: lo.avail }, ...tried]
      .map((r) => ({ label: r.label, value: r.avail, text: fmtAvail(r.avail), bad: r.avail < 0.5 })),
  });
  // while working through the lesson, show only the latest comparison; in the wrap-up, all of them
  return step.id === 'done' ? groups : groups.slice(-1);
}

export const lesson04: Lesson = {
  id: 'l04-db-pool',
  num: 4,
  title: L('数据库与连接池', 'Databases and connection pools'),
  summary: L('服务 CPU 很闲，却因为等数据库连接而又慢又报错。用利特尔定律定连接池大小，再看看为什么连接池不是越大越好、调用超时后连接该怎么处理。', 'A service with idle CPU is slow and failing because it waits for database connections. Size the pool with Little\'s law, then see why a bigger pool isn\'t better and what to do with a connection after its call times out.'),
  minutes: 15,
  challenge: 'db-relief',
  speed: 5,
  make,
  bars,
  steps: [
    {
      id: 'predict-where',
      kind: 'predict',
      title: L('先预测', 'Predict first'),
      body: L(
        `起点已经搭好："用户流量"每秒发 ${LOAD} 个请求给一个有 ${INSTANCES} 个实例的微服务，每个请求都要查一次 Postgres。服务和数据库之间的连线上有一个**"连接池"：每个实例最多同时占用几个数据库连接**。\n\n运行起来后你会看到：微服务的 CPU 不到一半，用户请求却很慢，还在报错。先猜一下，问题最可能出在哪？`,
        `The starting point is ready: the traffic source sends ${LOAD} requests a second to a service with ${INSTANCES} instances, and every request runs one query on Postgres. The connection between the service and the database has a **connection pool: how many database connections each instance can use at once**.\n\nOnce it runs you will see the service using under half its CPU while user requests are slow and failing. Guess first: where is the problem most likely to be?`,
      ),
      options: WHERE_OPTIONS,
    },
    {
      id: 'base',
      kind: 'do',
      title: L('运行并观察', 'Run it and look'),
      body: L(
        '点"运行"，观察 20 秒。留意微服务卡片底部的条：它显示 CPU 和线程里更忙的那个；如果是线程更忙，旁边还会写出 CPU 是多少。',
        'Press Run and watch for 20 seconds. Look at the bar at the bottom of the service card: it shows whichever is busier, CPU or threads; when it is threads, the CPU figure is shown beside it.',
      ),
      highlight: (c) => (c.running ? null : '[data-learn="run"]'),
      check: (c) => rps(c) === LOAD && pool(c) === SMALL && !slowFault(c),
      hold: 20,
      settle: 5,
      measure: 'base',
      feedback: (c) => {
        const b = m(c, 'base'), s = mainService(c), d = db(c);
        if (!b || !s || !d) return L('', '');
        const sn = b.nodes[s.id], dn = b.nodes[d.id];
        const rejected = (b.causes.rejected ?? 0) > 1;
        return {
          zh: `微服务 CPU 只有 ${fmtPct(sn?.cpu ?? 0)}，线程却占满了（${fmtPct(sn?.util ?? 0)}）；数据库的执行利用率只有 ${fmtPct(dn?.util ?? 0)}。可用性 ${fmtAvail(b.avail)}，p95 ${fmtLatency(b.p95)}。${rejected ? '失败原因主要是"队列满拒绝"：线程都在等数据库连接，新请求连排队的位置都没有了。' : ''}\n\n${reveal(c, 'predict-where', bottleneckCode(c, b), WHERE_OPTIONS).zh}`,
          en: `Service CPU is only ${fmtPct(sn?.cpu ?? 0)}, yet its threads are full (${fmtPct(sn?.util ?? 0)}); the database is executing at only ${fmtPct(dn?.util ?? 0)}. Availability ${fmtAvail(b.avail)}, p95 ${fmtLatency(b.p95)}.${rejected ? ' Most failures are "Queue full": every thread is waiting for a database connection, so new requests have nowhere left to wait.' : ''}\n\n${reveal(c, 'predict-where', bottleneckCode(c, b), WHERE_OPTIONS).en}`,
        };
      },
    },
    {
      id: 'little',
      kind: 'read',
      title: L('连接池该多大', 'How big should the pool be'),
      body: (c) => {
        const b = m(c, 'base'), d = db(c);
        const q = b && d ? b.nodes[d.id]?.lat ?? 0 : 0;
        const per = LOAD / INSTANCES;
        const need = (per * q) / 1000;
        const ok = q > 0;
        return {
          zh: `每个请求在等连接的时候，一直占着服务的一个线程。连接不够，线程就被一个个占住；**线程占满了，CPU 再闲也接不了新请求**。\n\n需要多少连接，可以用第 2 课学过的利特尔定律（L = λ × W）算：**同时在用的连接数 ≈ 每秒查询数 × 每次查询的时间**。${ok ? `每个实例每秒查 ${per} 次，刚才测到每次查询约 ${fmtLatency(q)}（点 Postgres，检查器里的"平均"就是这个量，那里显示的是最近 5 秒），所以平均要 ${per} × ${fmtLatency(q)} ≈ ${need.toFixed(1)} 个连接同时在用。` : ''}连接池只有 ${SMALL} 个，${ok && need > SMALL ? '平均都不够，' : ''}再加上请求是随机到达的，经常一下子来好几个，就只能排队。\n\n所以**连接池要按平均值再留几倍余量**。下一步把它设成 ${FIX}。`,
          en: `While a request waits for a connection it keeps one of the service's threads. With too few connections the threads fill up one by one, and **once they are all taken the service can't accept new requests however idle its CPU is**.\n\nLittle's law from lesson 2 (L = λ × W) tells you how many connections you need: **connections in use ≈ queries per second × time per query**. ${ok ? `Each instance runs ${per} queries a second and you measured about ${fmtLatency(q)} per query (click Postgres: Avg in the inspector is the same quantity, over the last 5 s), so on average ${per} × ${fmtLatency(q)} ≈ ${need.toFixed(1)} connections are in use at once.` : ''} The pool has only ${SMALL}${ok && need > SMALL ? ', not even enough on average,' : ''} and requests arrive at random, often several at once, so they queue.\n\nSo **size the pool at a few times the average**. Next, set it to ${FIX}.`,
        };
      },
    },
    {
      id: 'fix',
      kind: 'do',
      title: L('调大连接池', 'Enlarge the pool'),
      body: L(
        `点击微服务和 Postgres 之间那条连线上的标签，在右侧"连接池"分组里把"每实例连接池大小"改成 ${FIX}。保持运行，观察 20 秒。\n\n改完的头几秒，数字可能先变差再好转：之前堆积的请求要先排空。这是正常的，课程会等稳定以后才开始计数。`,
        `Click the label on the line between the service and Postgres, and under Connection pool on the right set Pool size per instance to ${FIX}. Keep it running and watch for 20 seconds.\n\nFor the first few seconds after the change the numbers may get worse before they get better, while the requests that piled up drain. That is normal; the lesson only starts counting once things settle.`,
      ),
      highlight: (c) => pointAtPool(c, FIX) ?? (c.running ? null : '[data-learn="run"]'),
      check: (c) => rps(c) === LOAD && pool(c) === FIX && !slowFault(c),
      hold: 20,
      settle: 6,
      measure: 'fix',
      feedback: (c) => {
        const b = m(c, 'base'), f = m(c, 'fix'), s = mainService(c);
        if (!b || !f || !s) return L('', '');
        return {
          zh: `可用性 ${fmtAvail(f.avail)}，p95 从 ${fmtLatency(b.p95)} 降到 ${fmtLatency(f.p95)}，线程占用从 ${fmtPct(b.nodes[s.id]?.util ?? 0)} 降到 ${fmtPct(f.nodes[s.id]?.util ?? 0)}。**没加一台机器，只是让请求不再排队等连接**。`,
          en: `Availability ${fmtAvail(f.avail)}, p95 down from ${fmtLatency(b.p95)} to ${fmtLatency(f.p95)}, threads busy down from ${fmtPct(b.nodes[s.id]?.util ?? 0)} to ${fmtPct(f.nodes[s.id]?.util ?? 0)}. **Not a single machine added: requests just no longer queue for a connection**.`,
        };
      },
    },
    {
      id: 'predict-big',
      kind: 'predict',
      title: L('再预测', 'Predict again'),
      body: L(
        `既然调大有用，那把连接池再开大到 ${BIG} 呢？p95 会怎样？`,
        `If a bigger pool helped, what about ${BIG}? What happens to p95?`,
      ),
      options: BIG_OPTIONS,
    },
    {
      id: 'big',
      kind: 'do',
      title: L('开到很大', 'Make it huge'),
      body: L(`把"每实例连接池大小"改成 ${BIG}，观察 20 秒。\n\n改完的头几秒，数字可能先变差再好转：之前堆积的请求要先排空。这是正常的，课程会等稳定以后才开始计数。`, `Set Pool size per instance to ${BIG} and watch for 20 seconds.\n\nFor the first few seconds after the change the numbers may get worse before they get better, while the requests that piled up drain. That is normal; the lesson only starts counting once things settle.`),
      highlight: (c) => pointAtPool(c, BIG),
      check: (c) => rps(c) === LOAD && pool(c) === BIG && !slowFault(c),
      hold: 20,
      settle: 5,
      measure: 'big',
      feedback: (c) => {
        const f = m(c, 'fix'), g = m(c, 'big');
        if (!f || !g) return L('', '');
        const r = g.p95 / f.p95;
        return {
          zh: `p95 ${fmtLatency(g.p95)}，连接池 ${FIX} 时是 ${fmtLatency(f.p95)}，约为它的 ${x(r)}。${reveal(c, 'predict-big', r, BIG_OPTIONS).zh}\n\n**连接只要够用就行，多出来的只是闲着**。平时看不出连接池开大有什么坏处，下一步看数据库出问题的时候。`,
          en: `p95 is ${fmtLatency(g.p95)} against ${fmtLatency(f.p95)} with a pool of ${FIX}, about ${x(r)}. ${reveal(c, 'predict-big', r, BIG_OPTIONS).en}\n\n**Connections only need to be enough; the extra ones sit idle**. On a normal day a huge pool looks harmless. Next, see what happens when the database has trouble.`,
        };
      },
    },
    {
      id: 'predict-incident',
      kind: 'predict',
      title: L('数据库变慢了', 'The database slows down'),
      body: L(
        `假设某个查询的执行计划变了，所有查询都慢了 ${SLOW} 倍，数据库一下子满负荷。这时连接池 ${BIG} 和连接池 ${FIX}，哪个扛得更好？`,
        `Say a query plan changes and every query becomes ${SLOW}× slower, so the database is suddenly at full load. Which copes better then: a pool of ${BIG} or a pool of ${FIX}?`,
      ),
      options: INCIDENT_OPTIONS,
    },
    {
      id: 'incident',
      kind: 'do',
      title: L('注入慢查询', 'Inject slow queries'),
      body: (c) => {
        const next = !m(c, `q${BIG}`) ? BIG : FIX;
        const done = (m(c, `q${BIG}`) ? 1 : 0) + (m(c, `q${FIX}`) ? 1 : 0);
        return {
          zh: `点击 Postgres，在"故障注入"里找到"慢查询"，把倍数改成 ${SLOW}、持续时长改成 0（一直生效），点"注入"。连接池保持 ${BIG} 观察 20 秒；测完后把连接池改回 ${FIX}，故障不要结束，再观察 20 秒。${done < 2 ? `现在请把连接池设为 ${next}（已完成 ${done} / 2）。` : '两种连接池都测完了。'}`,
          en: `Click Postgres, find Slow queries under Fault injection, set the multiplier to ${SLOW} and Lasts to 0 (stays on), and press Inject. Watch 20 seconds with the pool at ${BIG}; then, without ending the fault, set the pool back to ${FIX} and watch another 20 seconds. ${done < 2 ? `Set the pool to ${next} now (${done} of 2 done).` : 'Both pool sizes are measured.'}`,
        };
      },
      highlight: (c) => (!slowAtTwo(c) ? pointAtDbFault(c) : pointAtPool(c, !m(c, `q${BIG}`) ? BIG : FIX)),
      check: (c) => rps(c) === LOAD && slowAtTwo(c),
      sweep: { values: [BIG, FIX], key: 'q', value: pool },
      hold: 20,
      // switching to the smaller pool first drains the queries already piled up in the database
      settle: 8,
      feedback: (c) => {
        const hi = m(c, `q${BIG}`), lo = m(c, `q${FIX}`), d = db(c);
        if (!hi || !lo || !d) return L('', '');
        const diff = lo.avail - hi.avail;
        return {
          zh: `连接池 ${BIG}：可用性 ${fmtAvail(hi.avail)}。连接池 ${FIX}：可用性 ${fmtAvail(lo.avail)}。${reveal(c, 'predict-incident', diff, INCIDENT_OPTIONS).zh}`,
          en: `Pool ${BIG}: availability ${fmtAvail(hi.avail)}. Pool ${FIX}: availability ${fmtAvail(lo.avail)}. ${reveal(c, 'predict-incident', diff, INCIDENT_OPTIONS).en}`,
        };
      },
    },
    {
      id: 'why-valve',
      kind: 'read',
      title: L('连接池也是一道阀门', 'The pool is also a valve'),
      body: (c) => {
        const hi = m(c, `q${BIG}`), d = db(c);
        const conns = hi && d ? Math.round(hi.nodes[d.id]?.conns ?? 0) : 0;
        return {
          zh: `数据库同时只能执行有限个查询（这里主库是 16 个），多出来的在数据库里排队。\n\n连接池 ${BIG} 时，3 个实例一共可以塞进几百个查询${conns ? `，刚才数据库上的连接一度有 ${conns} 个` : ''}。队伍太长，每个查询都要等很久，超过了服务调用数据库的超时（500ms），服务早就放弃了，数据库却还在执行这些没人要的查询。**数据库忙到 100%，做的几乎全是无用功**，所以几乎全部失败。\n\n连接池 ${FIX} 时，最多 30 个查询进数据库，队伍短，查询能在超时前完成；多出来的请求在服务这一侧就被快速拒绝。还是有失败，但大部分请求能成功。\n\n所以：**连接池按利特尔定律留出余量就够了，不是越大越好**。还有一条和第 3 课相关的规则：**实例数 × 每实例连接池大小，不能超过数据库扛得住的量**（并行能力和最大连接数）。服务水平扩展时，数据库的连接数也跟着翻倍，所以扩实例时要相应调小每个实例的连接池，或者在中间加连接代理（例如 PgBouncer）。`,
          en: `A database can only execute so many queries at once (16 on this primary); the rest wait inside the database.\n\nWith a pool of ${BIG}, 3 instances can push hundreds of queries in${conns ? `; the database had ${conns} connections open just now` : ''}. The line gets so long that each query waits past the service's 500ms timeout for database calls. The service has already given up, but the database keeps executing queries nobody wants. **It is 100% busy doing almost entirely wasted work**, so almost everything fails.\n\nWith a pool of ${FIX}, at most 30 queries enter the database, the line stays short, and queries finish before the timeout; extra requests are turned away quickly on the service side. Some still fail, but most succeed.\n\nSo: **size the pool with Little's law plus headroom; bigger isn't better**. And a rule that ties back to lesson 3: **instances × pool size per instance must stay within what the database can take** (its parallel executions and max connections). Scaling the service out multiplies the connections to the database, so when you add instances, shrink each instance's pool or put a connection proxy (such as PgBouncer) in between.`,
        };
      },
    },
    {
      id: 'predict-timeout',
      kind: 'predict',
      title: L('把超时改短会怎样', 'What if the timeout is shorter'),
      body: L(
        `数据库还在变慢。有人提议："既然查询慢，就把超时从 500ms 改成 ${SHORT}ms，早点放弃，别让请求干等。"\n\n可是服务放弃以后，**数据库并不知道，那条查询还在执行**。它占用的那个连接怎么办？有三种处理方式：\n\n• **立即归还**：连接马上给下一个请求用。\n• **占住到查询结束**：查询真正执行完，连接才能再用。\n• **断开重连**：扔掉旧连接，马上建一个新的。\n\n超时改短以后，哪种方式能让最多的请求成功？`,
        `The database is still slow. Someone suggests: "Queries are slow, so cut the timeout from 500ms to ${SHORT}ms. Give up early instead of keeping requests waiting."\n\nBut when the service gives up, **the database doesn't know, and the query keeps running**. What happens to the connection it was using? There are three ways to handle it:\n\n• **Returned**: the next request uses the connection at once.\n• **Held to query end**: the connection is usable again only when the query has really finished.\n• **Reopened**: drop the old connection and open a new one right away.\n\nWith the shorter timeout, which one lets the most requests succeed?`,
      ),
      options: MODE_OPTIONS,
    },
    {
      id: 'timeout',
      kind: 'do',
      title: L('试三种处理方式', 'Try all three'),
      body: (c) => {
        const next = MODES.findIndex((_, i) => !m(c, `t${i}`));
        const n = next < 0 ? MODES.length : next;
        return {
          zh: `故障不要结束，连接池保持 ${FIX}。点击微服务和 Postgres 之间那条连线上的标签，先把"超时"改成 ${SHORT}，再到"连接池"分组里依次试"调用超时后，连接怎么办"的三个选项，每个观察 20 秒。${next < 0 ? '三种都测完了。' : `\n\n现在请选"${MODES[next].label.zh}"（已完成 ${n} / ${MODES.length}）。`}`,
          en: `Leave the fault on and the pool at ${FIX}. Click the label on the line between the service and Postgres, set Timeout to ${SHORT}, then under Connection pool try the three choices of "After a call times out, its connection is" in turn, watching 20 seconds each. ${next < 0 ? 'All three are measured.' : `\n\nChoose "${MODES[next].label.en}" now (${n} of ${MODES.length} done).`}`,
        };
      },
      highlight: (c) => {
        if (!slowAtTwo(c)) return pointAtDbFault(c);
        if (pool(c) !== FIX) return pointAtPool(c, FIX);
        if (timeout(c) !== SHORT) return pointAtEdge(c, 'timeout');
        const next = MODES.findIndex((_, i) => !m(c, `t${i}`));
        if (next >= 0 && mode(c) !== next) return pointAtEdge(c, 'onTimeout');
        return c.running ? null : '[data-learn="run"]';
      },
      check: (c) => rps(c) === LOAD && slowAtTwo(c) && pool(c) === FIX && timeout(c) === SHORT,
      sweep: { values: MODES.map((_, i) => i), key: 't', value: mode },
      hold: 20,
      // time for the queries piled up under the previous choice to drain
      settle: 8,
      feedback: (c) => {
        const t = MODES.map((_, i) => m(c, `t${i}`)), lo = m(c, `q${FIX}`);
        if (t.some((v) => !v) || !lo) return L('', '');
        const rv = reveal(c, 'predict-timeout', bestMode(c), MODE_OPTIONS);
        const row = (lang: Lang) => MODES.map((o, i) => `${o.label[lang]} ${fmtAvail(t[i]!.avail)}`).join(lang === 'zh' ? '，' : ', ');
        return {
          zh: `可用性：${row('zh')}。超时还是 500ms 的时候是 ${fmtAvail(lo.avail)}。${rv.zh}`,
          en: `Availability: ${row('en')}. With the 500ms timeout it was ${fmtAvail(lo.avail)}. ${rv.en}`,
        };
      },
    },
    {
      id: 'why-timeout',
      kind: 'read',
      title: L('超时让阀门漏了', 'The timeout made the valve leak'),
      body: (c) => {
        const d = db(c), rel = m(c, 't0'), hold = m(c, 't1'), re = m(c, 't2');
        const lat = (mm?: Measure) => (mm && d ? mm.nodes[d.id]?.lat ?? 0 : 0);
        const conns = re && d ? Math.round(re.nodes[d.id]?.conns ?? 0) : 0;
        const got = lat(rel) > 0 && lat(hold) > 0;
        return {
          zh: `连接池能当阀门，靠的是**一个连接同时只对应一条正在执行的查询**。\n\n• **立即归还**：旧查询还在跑，连接已经给了别人，新查询又进去了。连接数看着还是 30，数据库里的查询却越积越多${got ? `，每条平均要 ${fmtLatency(lat(rel))}，远超 ${SHORT}ms` : ''}，于是几乎全部超时。\n• **断开重连**：旧连接要到查询结束才真正关闭，新连接又马上补上${conns > 30 ? `，数据库上平均有 ${conns} 个连接，超过了 3 × ${FIX} = 30` : ''}。阀门同样漏了，只是建新连接要花点时间，漏得慢一些。\n• **占住到查询结束**：数据库里最多 30 条查询${got ? `，每条平均 ${fmtLatency(lat(hold))}` : ''}，阀门没有漏，所以保住的请求最多。代价是连接更快被占满，新请求在服务这一侧排队或被拒绝。\n\n**但三种都不如不改超时**。查询在变慢的数据库上，连排队本来就要 100ms 左右，${SHORT}ms 的超时让很多快要完成的查询白做了。\n\n实际工作中：\n\n• 真实的驱动和连接池多半是"占住"或"断开重连"，取决于用的是哪种超时，值得查一下自己用的是哪种。"立即归还"是简化的假设，这里用它看阀门完全失效的样子。\n\n问题的根子是服务放弃了，数据库却不知道。那如果告诉它呢？下一步试试。`,
          en: `The pool works as a valve because **each connection stands for one query that is still running**.\n\n• **Returned**: the old query is still running, but its connection already went to someone else, so another query gets in. The connection count still reads 30 while queries pile up inside the database${got ? `, averaging ${fmtLatency(lat(rel))} each, far past ${SHORT}ms` : ''}, so almost everything times out.\n• **Reopened**: the old connection only closes for good when its query ends, and a new one takes its place at once${conns > 30 ? `: the database had ${conns} connections on average, more than 3 × ${FIX} = 30` : ''}. The valve leaks here too, only more slowly, because opening a connection takes a moment.\n• **Held to query end**: at most 30 queries are in the database${got ? `, averaging ${fmtLatency(lat(hold))} each` : ''}. The valve holds, so the most requests succeed. The price is that the pool fills up sooner, and new requests wait or are turned away on the service side.\n\n**But none of the three beats leaving the timeout alone**. On the slowed database a query takes about 100ms anyway, queueing included, so a ${SHORT}ms timeout throws away many queries that were nearly done.\n\nIn real systems:\n\n• Most real drivers and pools either hold or reopen, depending on which kind of timeout you use; it is worth checking which one yours does. "Returned" is a simplification, used here to show the valve failing completely.\n\nThe root of it is that the service gave up and the database doesn't know. So what if you tell it? Try that next.`,
        };
      },
    },
    {
      id: 'cancel',
      kind: 'do',
      title: L('让数据库也停下来', 'Make the database stop too'),
      body: L(
        `故障、连接池 ${FIX}、超时 ${SHORT}ms 都不变，把"调用超时后，连接怎么办"改成"取消查询"，观察 20 秒。\n\n现在服务一超时，就会通知数据库：还在排队的查询直接撤掉，正在执行的马上停下，然后连接才归还。`,
        `Keep the fault, the pool of ${FIX} and the ${SHORT}ms timeout, set "After a call times out, its connection is" to "Query cancelled", and watch for 20 seconds.\n\nNow a timeout also tells the database: a query still waiting in line is dropped, one already running stops at once, and only then is the connection returned.`,
      ),
      highlight: (c) => {
        if (!slowAtTwo(c)) return pointAtDbFault(c);
        if (pool(c) !== FIX) return pointAtPool(c, FIX);
        if (timeout(c) !== SHORT) return pointAtEdge(c, 'timeout');
        if (onTimeout(c) !== CANCEL.value) return pointAtEdge(c, 'onTimeout');
        return c.running ? null : '[data-learn="run"]';
      },
      check: (c) => rps(c) === LOAD && slowAtTwo(c) && pool(c) === FIX && timeout(c) === SHORT && onTimeout(c) === CANCEL.value,
      hold: 20,
      settle: 8,
      measure: 'cancel',
      feedback: (c) => {
        const k = m(c, 'cancel'), hold = m(c, 't1'), lo = m(c, `q${FIX}`);
        if (!k || !hold || !lo) return L('', '');
        return {
          zh: `可用性 ${fmtAvail(k.avail)}，同样是 ${SHORT}ms 超时，占住到查询结束只有 ${fmtAvail(hold.avail)}。**数据库不再做没人要的查询，省下来的时间都给了还有人等的请求**。\n\n和不改超时相比：可用性 ${fmtAvail(k.avail)} 对 ${fmtAvail(lo.avail)}，p95 ${fmtLatency(k.p95)} 对 ${fmtLatency(lo.p95)}。所以短超时不是不能用，而是**要和取消查询一起用**：多放弃一些慢查询，换来用户不用久等。`,
          en: `Availability ${fmtAvail(k.avail)}; with the same ${SHORT}ms timeout, holding the connection gave only ${fmtAvail(hold.avail)}. **The database no longer works on queries nobody wants, and the time saved goes to requests someone is still waiting for**.\n\nAgainst leaving the timeout alone: availability ${fmtAvail(k.avail)} vs ${fmtAvail(lo.avail)}, p95 ${fmtLatency(k.p95)} vs ${fmtLatency(lo.p95)}. So a short timeout can work, **as long as it cancels the query too**: you give up on a few more slow queries, and users don't wait long.`,
        };
      },
    },
    {
      id: 'cancel-real',
      kind: 'read',
      title: L('实际工作中怎么做', 'Doing this for real'),
      body: L(
        '取消查询一般有两种做法：\n\n• **数据库自己计时**：设语句超时（例如 PostgreSQL 的 statement_timeout，MySQL 对 SELECT 有 max_execution_time），比服务的超时略短。服务就算崩溃了，数据库也会按时停下。\n• **服务通知数据库**：驱动在超时后发一个取消请求（例如 JDBC 的 setQueryTimeout）。\n\n两点提醒：\n\n• 只设网络层的超时（例如 JDBC 的 socketTimeout）通常只会断开连接，**查询还在数据库里跑**，也就是刚才的"断开重连"。\n• 工作台把取消当成马上生效。真实的写操作取消后还要回滚，会多花一点时间。',
        'There are two common ways to cancel a query:\n\n• **The database keeps the time**: set a statement timeout (PostgreSQL\'s statement_timeout, or max_execution_time for SELECTs in MySQL) slightly shorter than the service\'s. The database stops on time even if the service has crashed.\n• **The service tells the database**: the driver sends a cancel request after its timeout (such as JDBC\'s setQueryTimeout).\n\nTwo cautions:\n\n• A network-level timeout on its own (such as JDBC\'s socketTimeout) usually just drops the connection while **the query keeps running in the database**: the "Reopened" case you just saw.\n• The workbench treats cancelling as immediate. A real write also has to roll back, which takes a little longer.',
      ),
    },
    {
      id: 'done',
      kind: 'read',
      title: L('小结', 'Wrap-up'),
      body: L(
        '记住四点：\n\n• **CPU 很闲却很慢时，看线程和连接**：请求可能都在等数据库连接。\n• **连接池大小 ≈ 每秒查询数 × 每次查询时间，再留几倍余量**（利特尔定律）。\n• **连接池不是越大越好。**数据库变慢时，小一点的连接池能限制涌进数据库的查询，让它继续做有用的事；所有实例的连接加起来，要在数据库扛得住的范围内。\n• **服务超时了，数据库里的查询不会自动停**。出故障时别急着把超时改短；要改，就让数据库同时取消查询。\n\n还想试的话：保持取消查询，把连接池改回 100，和前面几乎全部失败的那次比一比。退出课程前，也可以在 Postgres 的"慢查询"那里点"结束"，看看系统怎么恢复。',
        'Four things to remember:\n\n• **When CPU is idle but requests are slow, look at threads and connections**: requests may all be waiting for a database connection.\n• **Pool size ≈ queries per second × time per query, plus a few times headroom** (Little\'s law).\n• **A bigger pool isn\'t better.** When the database slows down, a smaller pool limits how many queries flood in, so it keeps doing useful work; and the connections of all instances together must stay within what the database can take.\n• **When the service times out, the query in the database doesn\'t stop by itself.** Don\'t rush to shorten the timeout during an incident; if you do, have the database cancel the query as well.\n\nOne more thing to try: keep cancelling on, set the pool back to 100, and compare with the time nearly everything failed. Before leaving, you can also press End on Slow queries for Postgres and watch the system recover.',
      ),
    },
  ],
};
