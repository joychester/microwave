// Lesson 10: capacity planning, the closing lesson. A realistic system (load balancer, API, Redis,
// Postgres) has to hold a sale at 3× today's peak. The learner estimates with the Capacity tab,
// measures with Find the limit, applies a plan for 900/s and checks it; then breaks the plan's
// assumption (the cache hit ratio drops on sale day), re-plans, and drills an instance crash at the
// peak, where the headroom holds but the health check decides how many requests fail first.
import { analyze } from '../../engine/analysis';
import { costPerHour } from '../../engine/cost';
import { blankTopology, newEdge, newNode } from '../../engine/presets';
import { L, type Lang, type NodeCfg, type Topology } from '../../engine/types';
import { fmtAvail, fmtLatency, fmtPct } from '../../ui/format';
import type { BarGroup, Lesson, LessonCtx, Measure, PredictOption } from '../types';
import { reveal } from '../helpers';

const TODAY = 300;
const SALE = 900; // 3× today
const TARGET = 0.7;
const HIT = 0.7, HIT_SALE = 0.5;
const API = 3, DB_WORKERS = 8, POOL = 20;
const HC_FAST = 2;

const byType = (c: LessonCtx, type: string): NodeCfg | undefined => c.topo.nodes.find((n) => n.type === type);
const client = (c: LessonCtx) => byType(c, 'client');
const lb = (c: LessonCtx) => byType(c, 'lb');
const api = (c: LessonCtx) => byType(c, 'service');
const redis = (c: LessonCtx) => byType(c, 'cache');
const pg = (c: LessonCtx) => byType(c, 'database');
const rps = (c: LessonCtx) => Number(client(c)?.params.rps ?? 0);
const hit = (c: LessonCtx) => Number(redis(c)?.params.hitRatio ?? NaN);
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const m = (c: LessonCtx, k: string): Measure | undefined => c.meas[k];
/** The busiest component in the estimate for the current setup, and its utilization. */
const estimate = (c: LessonCtx) => analyze(c.topo);
/** The current setup holds the sale at the target utilization, by the estimate. */
const planned = (c: LessonCtx) => rps(c) === SALE && (estimate(c).bottleneck?.util ?? 1) <= TARGET + 0.05;
const apiDown = (c: LessonCtx) => {
  const a = api(c);
  return a ? c.failures.find((f) => f.nodeId === a.id && f.kind === 'instanceDown' && (f.end < 0 || f.end > c.now * 1000)) : undefined;
};
const cost = (c: LessonCtx) => (c.latest ? costPerHour(c.topo, c.latest.nodes).total : NaN);
const money = (x: number) => `$${x.toFixed(2)}`;
/** The first drill's fault, so the second drill needs a fresh crash. */
let drillFault = '';

const runOrNull = (c: LessonCtx) => (c.running ? null : '[data-learn="run"]');
const nodeField = (c: LessonCtx, n: NodeCfg | undefined, sel: string) =>
  !n ? null : c.selection?.kind === 'node' && c.selection.id === n.id ? `.inspector ${sel}` : `.react-flow__node[data-id="${n.id}"] .sn`;
const capField = (c: LessonCtx, sel: string) => (c.dockOpen && c.dockTab === 'capacity' ? sel : '[data-learn="dock-capacity"]');

const LIMIT_OPTIONS: PredictOption[] = [
  // the measured value is the limit found, as a multiple of today's traffic
  { label: L('约 1.5 倍', 'About 1.5×'), range: [-Infinity, 1.75] },
  { label: L('约 2 倍', 'About 2×'), range: [1.75, 2.5] },
  { label: L('3 倍以上', '3× or more'), range: [2.5, Infinity] },
];
const HIT_OPTIONS: PredictOption[] = [
  // the measured value is availability
  { label: L('还扛得住', 'It still holds'), range: [0.99, Infinity] },
  { label: L('会出一些错（可用性 90% 以上）', 'Some errors (above 90% availability)'), range: [0.9, 0.99] },
  { label: L('大量失败（可用性 90% 以下）', 'Many failures (below 90% availability)'), range: [-Infinity, 0.9] },
];
const DRILL_OPTIONS: PredictOption[] = [
  // the measured value is availability over the 30 seconds after the crash
  { label: L('几乎不受影响（99% 以上）', 'Hardly affected (above 99%)'), range: [0.99, Infinity] },
  { label: L('出一些错（80%–99%）', 'Some errors (80%–99%)'), range: [0.8, 0.99] },
  { label: L('大量失败（80% 以下）', 'Many failures (below 80%)'), range: [-Infinity, 0.8] },
];

const ln = (median: number, p99: number) => ({ dist: 'lognormal' as const, median, p99 });

function make(lang: Lang): Topology {
  const topo = blankTopology(lang);
  topo.name = L('第 10 课：容量规划', 'Lesson 10: capacity planning')[lang];
  const cl = topo.nodes[0];
  cl.params = { ...cl.params, rps: TODAY, sloAvail: 0.999, sloPct: 'p95', sloP99: 300 };
  delete cl.params.traffic;
  const x = cl.x, y = cl.y;
  const b = newNode('lb', x + 280, y, topo.nodes, lang);
  b.name = L('负载均衡', 'Load balancer')[lang];
  topo.nodes.push(b);
  const a = newNode('service', x + 560, y, topo.nodes, lang);
  a.name = 'API';
  a.params = { ...a.params, instances: API };
  topo.nodes.push(a);
  const r = newNode('cache', x + 860, y, topo.nodes, lang);
  r.name = 'Redis';
  r.params = { ...r.params, hitMode: 'fixed', hitRatio: HIT };
  topo.nodes.push(r);
  const d = newNode('database', x + 1160, y, topo.nodes, lang);
  d.name = 'Postgres';
  // every query that reaches it is a cache miss, so a read
  d.params = { ...d.params, workers: DB_WORKERS, readRatio: 1, readTime: ln(15, 60) };
  topo.nodes.push(d);
  topo.edges.push(newEdge(cl, b, topo.edges));
  topo.edges.push(newEdge(b, a, topo.edges));
  topo.edges.push(newEdge(a, r, topo.edges));
  const o = newEdge(r, d, topo.edges);
  o.params = { ...o.params, poolSize: POOL };
  topo.edges.push(o);
  return topo;
}

function bars(c: LessonCtx): BarGroup[] {
  const groups: BarGroup[] = [];
  const rows = ([
    ['planned', L('按计划，命中率 70%', 'As planned, 70% hit ratio')],
    ['hitdrop', L('命中率掉到 50%', 'Hit ratio down to 50%')],
    ['replanned', L('按新假设重新规划', 'Re-planned for the new assumption')],
    ['drill', L('挂一个实例，健康检查 10 秒', 'One instance down, 10 s health check')],
    ['drill2', L('挂一个实例，健康检查 2 秒', 'One instance down, 2 s health check')],
  ] as const).map(([k, label]) => [m(c, k), label] as const).filter(([mm]) => !!mm) as [Measure, { zh: string; en: string }][];
  if (rows.length > 1) {
    groups.push({
      title: L(`${SALE}/s 下的可用性`, `Availability at ${SALE}/s`),
      max: 1,
      rows: rows.map(([mm, label]) => ({ label, value: mm.avail, text: fmtAvail(mm.avail), bad: mm.avail < 0.999 })),
    });
  }
  return groups;
}

export const lesson10: Lesson = {
  id: 'l10-capacity',
  num: 10,
  title: L('容量规划', 'Capacity planning'),
  summary: L('估算、压测、规划、验证、演练：把前 9 课串成一次完整的大促准备。', 'Estimate, load-test, plan, verify, drill: the first nine lessons put together to get ready for a sale.'),
  minutes: 16,
  challenge: 'chaos',
  speed: 5,
  make,
  bars,
  steps: [
    {
      id: 'questions',
      kind: 'read',
      title: L('一次大促准备', 'Getting ready for a sale'),
      body: L(
        `画布上是一个接近真实的系统：负载均衡 → API（${API} 个实例）→ Redis 缓存（命中率 ${fmtPct(HIT)}）→ Postgres。今天的高峰是每秒 ${TODAY} 个请求。\n\n三个月后有一场大促，预计高峰是今天的 **3 倍**，每秒 ${SALE} 个。SLO 是可用性 99.9%、p95 不超过 300ms，而且**挂一个实例也要扛住**。\n\n容量规划要回答五个问题：\n\n• 需求有多大：峰值多少、会不会再涨。\n• 现在能扛多少。\n• 瓶颈在哪：先撞墙的是哪个组件。\n• 要加多少：留多少余量，挂一个实例还够不够（N+1）。\n• 花多少钱。\n\n这一课会用到工作台里两样还没用过的工具：底部的"容量分析"和"找上限"。`,
        `On the canvas is a realistic system: load balancer → API (${API} instances) → Redis cache (${fmtPct(HIT)} hit ratio) → Postgres. Today's peak is ${TODAY} requests a second.\n\nIn three months there's a sale, with a peak expected at **3×** today's, ${SALE} a second. The SLO is 99.9% availability and p95 within 300ms, and it must **survive losing an instance**.\n\nCapacity planning answers five questions:\n\n• How much demand: the peak, and whether it will grow.\n• How much the system takes today.\n• Where the bottleneck is: which component hits the wall first.\n• How much to add: how much headroom, and whether it still holds with one instance down (N+1).\n• What it costs.\n\nThis lesson uses two tools you haven't touched yet, both at the bottom: Capacity, and Find the limit.`,
      ),
    },
    {
      id: 'predict-limit',
      kind: 'predict',
      title: L('先预测', 'Predict first'),
      body: L(
        `按第 2 课的经验，每个组件的利用率最好不超过 ${fmtPct(TARGET)}。守住这一点，现在的系统最多能扛今天流量的几倍？`,
        `As lesson 2 suggested, keep every component at or below ${fmtPct(TARGET)} utilization. Holding to that, how many times today's traffic can the system take now?`,
      ),
      options: LIMIT_OPTIONS,
    },
    {
      id: 'estimate',
      kind: 'do',
      title: L('先估算', 'Estimate first'),
      body: L(
        '点开底部的"容量分析"标签。最上面一句话告诉你第一个瓶颈是谁、入口流量到多少时它会到 100%；下面的表格是每个组件的估算利用率。',
        'Open the Capacity tab at the bottom. The first sentence names the first bottleneck and the incoming traffic at which it reaches 100%; the table below estimates each component’s utilization.',
      ),
      highlight: (c) => (c.dockOpen && c.dockTab === 'capacity' ? null : '[data-learn="dock-capacity"]'),
      check: (c) => c.dockOpen && c.dockTab === 'capacity' && rps(c) === TODAY,
      hold: 0,
      feedback: (c) => {
        const a = estimate(c);
        const b = a.bottleneck;
        if (!b || !isFinite(a.maxRps)) return L('', '');
        const at = a.maxRps * TARGET;
        return {
          zh: `估算说：第一个瓶颈是 **${b.name}**，今天的利用率约 ${fmtPct(b.util)}，入口流量到 ${Math.round(a.maxRps)}/s 时到 100%。按 ${fmtPct(TARGET)} 算，大约能扛 ${Math.round(at)}/s，是今天的 ${(at / TODAY).toFixed(1)} 倍。\n\n这些都是公式算出来的：第 2 课的利用率定律、第 4 课的"连接数 = 速率 × 时间"、第 5 课的"落到数据库的量 = 请求 × 未命中率"。几毫秒就算完，但它只算平均值。`,
          en: `The estimate: the first bottleneck is **${b.name}**, at about ${fmtPct(b.util)} today, reaching 100% at ${Math.round(a.maxRps)}/s of incoming traffic. At ${fmtPct(TARGET)} that is about ${Math.round(at)}/s, ${(at / TODAY).toFixed(1)}× today.\n\nAll of it comes from formulas: lesson 2's utilization law, lesson 4's connections = rate × time, lesson 5's load on the database = requests × miss ratio. It takes milliseconds, but it only deals in averages.`,
        };
      },
    },
    {
      id: 'limit',
      kind: 'do',
      title: L('再压测', 'Then load-test'),
      body: L(
        `估算要用实测来验证。"容量分析"里往下有一块"用仿真找上限"：判定标准保持"利用率上限"、不超过 ${fmtPct(TARGET)}，点"开始找上限"。它会一档一档加大流量，直到有组件超过 ${fmtPct(TARGET)}，再在上限保持一分钟确认。按 5 倍速大约要半分钟。`,
        `An estimate needs checking against a measurement. Further down the Capacity tab is Find the limit by simulation: keep the criterion at Utilization cap, at most ${fmtPct(TARGET)}, and press Find the limit. It raises the traffic step by step until some component goes over ${fmtPct(TARGET)}, then holds at the limit for a minute to confirm. At 5× it takes about half a minute.`,
      ),
      highlight: (c) => (c.limitRunning ? null : capField(c, '[data-learn="limit-start"]')),
      check: (c) => !c.limitRunning && !!c.limit && c.limit.criterion === 'util' && near(c.limit.threshold, TARGET) && !!c.limit.limitScale && rps(c) === TODAY,
      hold: 0,
      feedback: (c) => {
        const r = c.limit;
        if (!r || !r.limitScale) return L('', '');
        const x = r.limitRps / Math.max(1, r.baseRps);
        const rv = reveal(c, 'predict-limit', x, LIMIT_OPTIONS);
        const est = estimate(c).maxRps * TARGET;
        const who = r.ranking[0]?.name ?? '';
        return {
          zh: `实测上限是 **${Math.round(r.limitRps)}/s**，今天的 ${x.toFixed(1)} 倍，先到 ${fmtPct(TARGET)} 的是 ${who}。估算是 ${Math.round(est)}/s，两者很接近。${rv.zh}\n\n离大促要的 ${SALE}/s 还差一大截。`,
          en: `The measured limit is **${Math.round(r.limitRps)}/s**, ${x.toFixed(1)}× today, with ${who} reaching ${fmtPct(TARGET)} first. The estimate was ${Math.round(est)}/s: very close. ${rv.en}\n\nThat is far short of the ${SALE}/s the sale needs.`,
        };
      },
    },
    {
      id: 'why-both',
      kind: 'read',
      title: L('估算和压测各管什么', 'What estimates and load tests are for'),
      body: L(
        `这次估算和实测几乎一样，因为瓶颈 API 吃的是 CPU，利用率随流量线性增长，公式算得很准。但别指望每次都这样：\n\n• **估算**快、便宜，改个参数马上出结果，适合比较方案、定方向。但它只看平均值，看不到尾延迟、连接池排队、重试放大这些（第 4、7 课）。\n• **压测**慢、贵，但量的是真实行为，用来拍板。\n• **两者对不上的地方，就是要深挖的地方**：要么模型漏了什么，要么系统里有你不知道的瓶颈。\n\n下面用估算做规划，再用实测验证。`,
        `This time the estimate and the measurement nearly match, because the bottleneck, the API, uses CPU, whose utilization grows in proportion to traffic, so the formula is accurate. Don't count on that every time:\n\n• **Estimates** are fast and cheap, with an answer as soon as you change a setting: good for comparing options and choosing a direction. But they only see averages, not tail latency, pool queueing or retry amplification (lessons 4 and 7).\n• **Load tests** are slow and costly, but they measure real behaviour: use them to decide.\n• **Where the two disagree is where to dig**: either the model is missing something, or the system has a bottleneck you didn't know about.\n\nNext: plan with the estimate, then verify by measuring.`,
      ),
    },
    {
      id: 'plan',
      kind: 'do',
      title: L('做规划', 'Make the plan'),
      body: L(
        `在"容量分析"的规划区里，"目标流量"填 ${SALE}，"目标利用率"保持 ${fmtPct(TARGET)}，下面的表格会算出每个组件要多少资源。点"应用规划"：它会按表格改配置，并把入口流量设成 ${SALE}/s。然后点"运行"，观察 30 秒。`,
        `In the Capacity tab's planner, set Target traffic to ${SALE} and keep Target utilization at ${fmtPct(TARGET)}; the table works out what each component needs. Press Apply plan: it changes the settings to match and sets incoming traffic to ${SALE}/s. Then press Run and watch for 30 seconds.`,
      ),
      highlight: (c) => (!planned(c) ? capField(c, '[data-learn="cap-apply"]') : runOrNull(c)),
      check: (c) => planned(c) && near(hit(c), HIT) && !apiDown(c) && !c.limitRunning && !!c.limit,
      hold: 30,
      settle: 5,
      measure: 'planned',
      feedback: (c) => {
        const p = m(c, 'planned');
        if (!p) return L('', '');
        const a = api(c), d = pg(c), r = redis(c);
        return {
          zh: `规划把 API 从 ${API} 个实例加到 ${a?.params.instances}，Postgres 的主库并行执行数（主库同一时刻能真正执行的查询数，现实中靠升级实例规格来提高）从 ${DB_WORKERS} 调到 ${d?.params.workers}，还把 Redis 的分片从 6 减到 ${r?.params.shards}（用不了那么多，省钱）。\n\n${SALE}/s 下可用性 ${fmtAvail(p.avail)}、p95 ${fmtLatency(p.p95)}，成本约每小时 ${money(cost(c))}。按计划扛住了。`,
          en: `The plan took the API from ${API} instances to ${a?.params.instances}, Postgres from ${DB_WORKERS} parallel executions on the primary (how many queries it can actually run at once; in production you raise it with a bigger instance) to ${d?.params.workers}, and trimmed Redis from 6 shards to ${r?.params.shards} (more than it needs, so it saves money).\n\nAt ${SALE}/s: ${fmtAvail(p.avail)} availability, p95 ${fmtLatency(p.p95)}, about ${money(cost(c))} an hour. It holds as planned.`,
        };
      },
    },
    {
      id: 'predict-hit',
      kind: 'predict',
      title: L('再预测', 'Predict again'),
      body: L(
        `这份规划假设缓存命中率是 ${fmtPct(HIT)}。可大促当天上了很多新品，新品还没进缓存，命中率可能掉到 ${fmtPct(HIT_SALE)}（第 5 课）。按刚才的规划，还扛得住吗？`,
        `The plan assumed a ${fmtPct(HIT)} cache hit ratio. But on sale day there are many new products not yet in the cache, and the hit ratio may drop to ${fmtPct(HIT_SALE)} (lesson 5). Does the plan still hold?`,
      ),
      options: HIT_OPTIONS,
    },
    {
      id: 'hitdrop',
      kind: 'do',
      title: L('假设变了', 'The assumption breaks'),
      body: L(
        `点击 Redis，把"命中率"改成 ${Math.round(HIT_SALE * 100)}%，观察 30 秒。`,
        `Click Redis, set Hit ratio to ${Math.round(HIT_SALE * 100)}%, and watch for 30 seconds.`,
      ),
      highlight: (c) => (near(hit(c), HIT_SALE) ? runOrNull(c) : nodeField(c, redis(c), '[data-param="hitRatio"]')),
      check: (c) => rps(c) === SALE && near(hit(c), HIT_SALE) && !apiDown(c) && !!m(c, 'planned'),
      hold: 30,
      settle: 5,
      measure: 'hitdrop',
      feedback: (c) => {
        const h = m(c, 'hitdrop'), d = pg(c);
        if (!h || !d) return L('', '');
        const rv = reveal(c, 'predict-hit', h.avail, HIT_OPTIONS);
        const dbU = h.nodes[d.id];
        return {
          zh: `可用性跌到 **${fmtAvail(h.avail)}**，Postgres 的利用率 ${fmtPct(Math.max(dbU?.util ?? 0, dbU?.cpu ?? 0))}。${rv.zh}\n\n命中率只降了 20 个点，落到数据库的查询却从每秒 ${Math.round(SALE * (1 - HIT))} 个涨到 ${Math.round(SALE * (1 - HIT_SALE))} 个，多了 ${Math.round(((1 - HIT_SALE) / (1 - HIT) - 1) * 100)}%。规划给数据库留的余量根本不够。`,
          en: `Availability drops to **${fmtAvail(h.avail)}**, with Postgres at ${fmtPct(Math.max(dbU?.util ?? 0, dbU?.cpu ?? 0))}. ${rv.en}\n\nThe hit ratio fell only 20 points, yet queries reaching the database went from ${Math.round(SALE * (1 - HIT))} to ${Math.round(SALE * (1 - HIT_SALE))} a second, ${Math.round(((1 - HIT_SALE) / (1 - HIT) - 1) * 100)}% more. The headroom the plan left the database is nowhere near enough.`,
        };
      },
    },
    {
      id: 'assumptions',
      kind: 'read',
      title: L('规划只对它的假设负责', 'A plan is only as good as its assumptions'),
      body: L(
        `估算本身没算错，错的是输入。容量规划里最容易出事的，往往不是公式，而是假设：\n\n• **峰值倍数**：大促是 3 倍，还是 5 倍？\n• **流量结构**：搜索和下单的比例会不会变（第 9 课）？\n• **缓存命中率**：新品、冷启动、缓存清空（第 5 课）。\n• **单个请求的成本**：新版本会不会让每个请求多花 20% 的 CPU？\n\n所以做规划时，要把关键假设**往坏的方向压一压**：命中率掉 20 个点、峰值多 50%，系统还扛不扛得住？扛不住的地方，要么多留余量，要么准备好预案（限流、降级、提前预热缓存）。`,
        `The estimate wasn't wrong; its input was. In capacity planning what goes wrong is usually not the formula but the assumptions:\n\n• **The peak multiple**: is the sale 3×, or 5×?\n• **The traffic mix**: will the share of searches and orders shift (lesson 9)?\n• **The cache hit ratio**: new products, cold starts, a flushed cache (lesson 5).\n• **The cost of one request**: will the new release use 20% more CPU per request?\n\nSo when you plan, **push the key assumptions toward the bad side**: with 20 points less hit ratio or a 50% bigger peak, does it still hold? Where it doesn't, leave more headroom or have a plan ready (rate limiting, fallbacks, warming the cache beforehand).`,
      ),
    },
    {
      id: 'replan',
      kind: 'do',
      title: L('按新假设重新规划', 'Re-plan for the new assumption'),
      body: L(
        `回到"容量分析"，"目标流量"填 ${SALE}，再点一次"应用规划"。这次估算用的是 ${fmtPct(HIT_SALE)} 的命中率。观察 30 秒。`,
        `Back in the Capacity tab, set Target traffic to ${SALE} and press Apply plan again. This time the estimate uses the ${fmtPct(HIT_SALE)} hit ratio. Watch for 30 seconds.`,
      ),
      highlight: (c) => (!planned(c) ? capField(c, '[data-learn="cap-apply"]') : runOrNull(c)),
      check: (c) => planned(c) && near(hit(c), HIT_SALE) && !apiDown(c) && !!m(c, 'hitdrop'),
      hold: 30,
      settle: 10,
      measure: 'replanned',
      feedback: (c) => {
        const p = m(c, 'replanned'), d = pg(c);
        if (!p || !d) return L('', '');
        return {
          zh: `Postgres 的主库并行执行数调到了 ${d.params.workers}，可用性回到 ${fmtAvail(p.avail)}、p95 ${fmtLatency(p.p95)}。成本约每小时 ${money(cost(c))}。`,
          en: `Postgres now has ${d.params.workers} parallel executions on the primary; availability is back to ${fmtAvail(p.avail)}, p95 ${fmtLatency(p.p95)}. About ${money(cost(c))} an hour.`,
        };
      },
    },
    {
      id: 'predict-drill',
      kind: 'predict',
      title: L('再预测', 'Predict again'),
      body: L(
        `最后一项要求：挂一个实例也要扛住。高峰时 API 突然挂掉一个实例，接下来 30 秒的可用性会是多少？`,
        `The last requirement: survive losing an instance. At the peak, one API instance suddenly crashes. What will availability be over the next 30 seconds?`,
      ),
      options: DRILL_OPTIONS,
    },
    {
      id: 'drill',
      kind: 'do',
      title: L('故障演练', 'Failure drill'),
      body: L(
        '点击 API，在"故障注入"里找到"实例宕机"，数量 1、持续时长保持 60 秒，点"注入"。观察 30 秒。',
        'Click the API, find Instance crash under Fault injection, keep the count at 1 and the duration at 60 seconds, and press Inject. Watch for 30 seconds.',
      ),
      highlight: (c) => (apiDown(c) ? runOrNull(c) : nodeField(c, api(c), '[data-fault="instanceDown"]')),
      check: (c) => {
        const f = apiDown(c);
        return !!f && planned(c) && near(hit(c), HIT_SALE) && !!m(c, 'replanned');
      },
      hold: 30,
      measure: 'drill',
      feedback: (c) => {
        const d = m(c, 'drill'), a = api(c), r = m(c, 'replanned');
        const f = apiDown(c);
        if (f) drillFault = f.id;
        if (!d || !a) return L('', '');
        const rv = reveal(c, 'predict-drill', d.avail, DRILL_OPTIONS);
        const n = Number(a.params.instances);
        const before = r?.nodes[a.id], live = c.latest?.nodes[a.id];
        const uBefore = before ? Math.max(before.util, before.cpu) : NaN, uNow = live ? Math.max(live.util, live.cpu) : NaN;
        const l = lb(c);
        const hcI = Number(l?.params.hcInterval ?? 10), hcT = Number(l?.params.hcThreshold ?? 3);
        return {
          zh: `这 30 秒的可用性是 ${fmtAvail(d.avail)}。${rv.zh}\n\n**容量是够的**：剩下 ${n - 1} 个实例接住了全部流量，API 利用率从 ${fmtPct(uBefore)} 升到 ${fmtPct(uNow)}，这就是 ${fmtPct(TARGET)} 余量的用处。出错是因为负载均衡**还不知道它挂了**：健康检查每 ${hcI} 秒一次、连续失败 ${hcT} 次才把它摘掉，这 ${hcI * hcT} 秒左右里，大约 1/${n} 的请求还在往死掉的实例上发。`,
          en: `Availability over these 30 seconds: ${fmtAvail(d.avail)}. ${rv.en}\n\n**Capacity was enough**: the remaining ${n - 1} instances took all the traffic, with the API going from ${fmtPct(uBefore)} to ${fmtPct(uNow)}: that is what ${fmtPct(TARGET)} headroom is for. The errors came because the load balancer **didn't know yet**: it checks every ${hcI} seconds and removes an instance after ${hcT} failures in a row, so for about ${hcI * hcT} seconds roughly 1 in ${n} requests still went to the dead instance.`,
        };
      },
    },
    {
      id: 'drill2',
      kind: 'do',
      title: L('更快发现故障', 'Notice failures sooner'),
      body: L(
        `点击"负载均衡"，把"健康检查间隔"改成 ${HC_FAST} 秒。等上一次宕机结束（60 秒）后，再给 API 注入一次"实例宕机"，观察 30 秒。`,
        `Click the load balancer and set Check interval to ${HC_FAST} seconds. Once the last crash is over (60 seconds), inject another Instance crash on the API and watch for 30 seconds.`,
      ),
      highlight: (c) => {
        if (Number(lb(c)?.params.hcInterval ?? 10) !== HC_FAST) return nodeField(c, lb(c), '[data-param="hcInterval"]');
        const f = apiDown(c);
        return f && f.id !== drillFault ? runOrNull(c) : f ? null : nodeField(c, api(c), '[data-fault="instanceDown"]');
      },
      check: (c) => {
        const f = apiDown(c);
        return !!f && f.id !== drillFault && Number(lb(c)?.params.hcInterval) === HC_FAST && planned(c) && near(hit(c), HIT_SALE) && !!m(c, 'drill');
      },
      hold: 30,
      measure: 'drill2',
      feedback: (c) => {
        const d1 = m(c, 'drill'), d2 = m(c, 'drill2');
        if (!d1 || !d2) return L('', '');
        return {
          zh: `同样挂一个实例，这次 30 秒的可用性是 **${fmtAvail(d2.avail)}**（上次 ${fmtAvail(d1.avail)}）。坏实例几秒内就被摘掉了。\n\n健康检查也不是越快越好：太敏感时，一次网络抖动就会把好实例摘掉，剩下的实例压力骤增，反而可能引发连锁故障。一般把"间隔 × 次数"控制在几秒到十几秒。`,
          en: `The same crash, and this time availability over 30 seconds is **${fmtAvail(d2.avail)}** (${fmtAvail(d1.avail)} before). The dead instance was removed within seconds.\n\nFaster isn't always better, though: too sensitive a check removes healthy instances on a network blip, piling load on the rest and possibly setting off a cascade. Interval × failures of a few seconds to a dozen or so is usual.`,
        };
      },
    },
    {
      id: 'cost',
      kind: 'read',
      title: L('算一下钱', 'Count the cost'),
      body: (c) => {
        const now = cost(c);
        const base = costPerHour(make(c.lang)).total;
        const month = 730;
        return {
          zh: `今天的配置每小时约 ${money(base)}，大促配置每小时约 ${money(now)}。一个月按 ${month} 小时算：\n\n• 按大促配置常年开着：每月约 ${money(now * month)}。\n• 平时用今天的配置，大促前一天扩上去、结束后缩回：每月约 ${money(base * month + (now - base) * 48)}（大促按两天算）。\n\n大促是能提前知道的，所以用第 6 课讲的**定时扩缩容**提前扩好，别等自动扩缩容在高峰时现场追。另外别忘了数据库：它的并行数和副本通常不能像实例那样随时加减，要提前改好、压测过。`,
          en: `Today's setup costs about ${money(base)} an hour, the sale setup about ${money(now)}. Over a ${month}-hour month:\n\n• Leaving the sale setup on all year: about ${money(now * month)} a month.\n• Today's setup normally, scaled up the day before the sale and back after: about ${money(base * month + (now - base) * 48)} a month (counting two days for the sale).\n\nA sale is known in advance, so scale up ahead with **scheduled scaling** from lesson 6 rather than leaving autoscaling to catch up at the peak. And don't forget the database: its parallelism and replicas usually can't be changed on the fly like instances, so change them early and load-test them.`,
        };
      },
    },
    {
      id: 'done',
      kind: 'read',
      title: L('小结', 'Wrap-up'),
      body: L(
        `**容量规划是一个循环，不是一次计算**：\n\n• **估算**：用公式快速算出瓶颈和需要的资源，比较方案。\n• **压测**：用实测验证估算，对不上的地方深挖。\n• **把假设往坏处压**：命中率、峰值倍数、流量结构、单请求成本，看哪个一变就扛不住。\n• **留余量、演练故障**：${fmtPct(TARGET)} 左右的利用率给 N+1 留出空间；健康检查决定故障时先丢多少请求。\n• **算钱**：能预知的高峰提前扩、事后缩。\n• **上线后校准**：用生产环境的真实监控数据（每个请求的 CPU、命中率、查询时间）去修正模型里的假设，每次大促后复盘一次，下一次的规划就会更准。\n\n到这里，10 节课就学完了。挑战模式里的关卡不给提示，可以去检验一下自己。`,
        `**Capacity planning is a loop, not a calculation**:\n\n• **Estimate**: use formulas to find the bottleneck and the resources needed quickly, and compare options.\n• **Load-test**: check the estimate by measuring, and dig where they disagree.\n• **Push the assumptions toward the bad side**: hit ratio, peak multiple, traffic mix, cost per request; see which one breaks it.\n• **Leave headroom and drill failures**: about ${fmtPct(TARGET)} utilization leaves room for N+1; the health check decides how many requests fail before a dead instance is removed.\n• **Count the cost**: scale up ahead of a known peak and back down after.\n• **Calibrate after launch**: use real production monitoring (CPU per request, hit ratio, query times) to correct the model's assumptions, and review after every sale so the next plan is closer.\n\nThat completes all 10 lessons. The levels in Challenges give no hints: try them to test yourself.`,
      ),
    },
  ],
};
