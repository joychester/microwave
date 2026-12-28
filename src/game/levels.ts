// Challenge levels. Each level is a starting topology, a traffic curve, a fault
// schedule, constraints (SLO + cost budget) and a few locks that keep the puzzle honest.
import { referenceTopology, threeTierTopology } from '../engine/presets';
import { EDGE_SPECS, NODE_SPECS, defaultParams, edgeDefaultsFor } from '../engine/specs';
import { L, type FailureSpec, type Lang, type NodeType, type Params, type Text, type Topology } from '../engine/types';

const ln = (median: number, p99: number) => ({ dist: 'lognormal' as const, median, p99 });

export interface LevelFault {
  at: number; // level seconds
  spec: Omit<FailureSpec, 'id'>;
  label: Text;
  telegraph: number; // seconds of warning shown in the HUD (0 = surprise)
}

/** Why a run was lost. */
export type FailReason = 'errors' | 'cost' | 'lag' | 'loss' | 'dlq';

export interface Level {
  id: string;
  num: number;
  title: Text;
  story: Text;
  tips: Text[];
  difficulty: 1 | 2 | 3 | 4 | 5;
  make: (lang: Lang) => Topology;
  duration: number; // seconds
  /** Latency is judged at `pct` (p95 unless a level says otherwise), the same percentile the lessons and
   *  the workbench use, so what the player sees in the top bar and on the cards is what gets scored. */
  slo: { avail: number; lat: number; pct?: 'p95' | 'p99' };
  budget: number; // max average $/h
  errorBudgetFactor: number; // allowed failures = (1 - avail) × expected requests × factor
  traffic: [number, number][]; // [t, rps] piecewise linear
  faults: LevelFault[];
  chaos?: { from: number; every: [number, number]; telegraph: number };
  allowedComponents: NodeType[];
  lockedNodes: string[]; // node ids the player cannot edit or delete
  lockedParams: Partial<Record<NodeType, string[]>>;
  newNodeDefaults: Partial<Record<NodeType, Params>>;
  lagGoal?: { nodeId: string; max: number };
  /** Messages the queue may drop over the whole run (its "drop" policy) before the level is lost. */
  lossGoal?: { nodeId: string; max: number };
  /** at most this many good messages may end up in the queue's dead-letter queue (only bad ones belong there) */
  dlqGoal?: { nodeId: string; max: number };
  /** Lessons that teach what this level needs, shown on the result screen win or lose. `when` lists the
   *  failure reasons that put a lesson first; `kinds`, the fault that cost most, goes before that. */
  lessons: { id: string; why: Text; when?: FailReason[]; kinds?: string[] }[];
}

// ------------------------------------------------------------------ topologies
function scaleOutTopo(lang: Lang): Topology {
  const t = threeTierTopology(lang);
  t.name = lang === 'en' ? 'Level 1: First scale-out' : '第 1 关：第一次扩容';
  const api = t.nodes.find((n) => n.id === 'api')!;
  api.params = { ...api.params, instances: 2, workers: 40, serviceTime: ln(8, 50), cpuCores: 2 };
  const db = t.nodes.find((n) => n.id === 'db')!;
  db.params = { ...db.params, workers: 16 };
  t.nodes.find((n) => n.id === 'client')!.params.sloP99 = 300;
  return t;
}

function dbReliefTopo(lang: Lang): Topology {
  const t = threeTierTopology(lang);
  t.name = lang === 'en' ? 'Level 2: Take load off the DB' : '第 2 关：给数据库减压';
  const api = t.nodes.find((n) => n.id === 'api')!;
  api.params = { ...api.params, instances: 4, workers: 50, serviceTime: ln(5, 30) };
  const db = t.nodes.find((n) => n.id === 'db')!;
  db.params = { ...db.params, workers: 6, readTime: ln(3, 30), writeTime: ln(5, 40), readRatio: 0.9, maxConnections: 300 };
  db.x = 1060;
  return t;
}

function poisonTopo(lang: Lang): Topology {
  const zh = lang !== 'en';
  const node = (id: string, type: NodeType, name: string, x: number, y: number, p: Params = {}) =>
    ({ id, type, name, x, y, params: { ...defaultParams(NODE_SPECS[type].params), ...p } });
  const edge = (from: string, to: string, fromT: NodeType, toT: NodeType, p: Params = {}) =>
    ({ id: `${from}->${to}`, from, to, params: { ...edgeDefaultsFor(fromT, toT), ...p } });
  return {
    name: zh ? '第 5 关：毒消息' : 'Level 5: Poison messages',
    nodes: [
      node('client', 'client', zh ? '用户流量' : 'User traffic', 0, 0, { rps: 150, sloP99: 300 }),
      node('order', 'service', zh ? '订单服务' : 'Orders', 300, 0, { instances: 3 }),
      node('kafka', 'queue', 'Kafka', 600, 0, { partitions: 12, consumers: 6, onFail: 'retry', retryDelay: 1000 }),
      // sends texts and emails: mostly waiting on the providers
      node('notify', 'service', zh ? '通知服务' : 'Notifications', 900, 0, { instances: 2, serviceTime: ln(20, 80), cpuFraction: 0.2 }),
    ],
    edges: [
      edge('client', 'order', 'client', 'service'),
      edge('order', 'kafka', 'service', 'queue'),
      edge('kafka', 'notify', 'queue', 'service'),
    ],
  };
}

function fanoutTopo(lang: Lang): Topology {
  const zh = lang !== 'en';
  const node = (id: string, type: NodeType, name: string, x: number, y: number, p: Params = {}) =>
    ({ id, type, name, x, y, params: { ...defaultParams(NODE_SPECS[type].params), ...p } });
  const edge = (from: string, to: string, fromT: NodeType, toT: NodeType, p: Params = {}) =>
    ({ id: `${from}->${to}`, from, to, params: { ...edgeDefaultsFor(fromT, toT), ...p } });
  // the home page asks six services at once (same call order) and waits for all of them. Two staggered
  // columns: the lines to the far one run through the gaps of the near one
  const parts: [string, string, string][] = [
    ['product', '商品', 'Products'], ['price', '价格', 'Prices'], ['stock', '库存', 'Stock'],
    ['user', '用户', 'Users'], ['coupon', '优惠券', 'Coupons'], ['reco', '推荐', 'Recommendations'],
  ];
  const nodes = [
    node('client', 'client', zh ? '用户流量' : 'User traffic', 0, 0, { rps: 300, sloP99: 300, sloPct: 'p95' }),
    node('home', 'service', zh ? '首页聚合' : 'Home page', 320, 0, { instances: 4, serviceTime: ln(3, 12) }),
    ...parts.map(([id, z, e], i) => node(id, 'service', zh ? `${z}服务` : e, i % 2 ? 960 : 690, (i - 2.5) * 100, id === 'reco'
      // a bigger model shipped yesterday: long garbage-collection pauses
      ? { instances: 3, serviceTime: ln(10, 40), gcEnabled: true, gcInterval: 6, gcPause: ln(1000, 1400) }
      : { instances: 2, serviceTime: ln(8, 30) })),
  ];
  return {
    name: zh ? '第 6 关：首页偶尔很慢' : 'Level 6: A sometimes-slow home page',
    nodes,
    edges: [
      edge('client', 'home', 'client', 'service'),
      ...parts.map(([id], i) => ({ ...edge('home', id, 'service', 'service', { order: 0 }), ...(i % 2 ? { bend: 160 } : {}) })),
    ],
  };
}

function ref(lang: Lang, zh: string, en: string): Topology {
  const t = referenceTopology(lang, { payment: false, pricing: false });
  t.name = lang === 'en' ? en : zh;
  return t;
}

// ------------------------------------------------------------------ levels
export const LEVELS: Level[] = [
  {
    id: 'scale-out', num: 1, difficulty: 1,
    title: L('第一次扩容', 'First scale-out'),
    lessons: [
      { id: 'l02-utilization', when: ['errors'], why: L('利用率越接近 100%，延迟涨得越快。流量涨到 900/s 之前要先留够余量。', 'The closer utilization gets to 100%, the faster latency climbs. Leave headroom before traffic reaches 900/s.') },
      { id: 'l03-scaling', when: ['cost'], why: L('加实例和加核各有什么效果、各花多少钱。', 'What adding instances and adding cores each buy you, and what each costs.') },
    ],
    story: L(
      '新功能上线了，运营在第 60 秒开始推广，流量会从 300/s 涨到 900/s。API 服务现在只有 2 个实例。',
      'A new feature just shipped. Marketing starts promoting it at 60 s and traffic climbs from 300/s to 900/s. The API service has only 2 instances.',
    ),
    tips: [
      L('选中“API 服务”，增加实例数，盯着卡片上的 CPU 利用率。', 'Select “API service”, add instances and watch its CPU utilization.'),
      L('也可以打开“自动扩缩容”，但冷启动要 30 秒，要提前准备。', 'Or turn on autoscaling, but cold starts take 30 s, so get ahead of the ramp.'),
      L('实例越多越贵。想拿 3 颗星，就别扩太多。', 'More instances cost more. For 3 stars, don’t overprovision.'),
    ],
    make: scaleOutTopo,
    duration: 180,
    slo: { avail: 0.99, lat: 300 },
    budget: 2.2,
    errorBudgetFactor: 1.5,
    traffic: [[0, 300], [60, 300], [110, 900], [180, 900]],
    faults: [],
    allowedComponents: [],
    lockedNodes: ['client', 'lb', 'db'],
    lockedParams: {},
    newNodeDefaults: {},
  },
  {
    id: 'db-relief', num: 2, difficulty: 2,
    title: L('给数据库减压', 'Take load off the DB'),
    lessons: [
      { id: 'l05-cache', why: L('90% 是读：缓存能把大部分查询挡在数据库前面。', '90% are reads: a cache keeps most queries away from the database.') },
      { id: 'l04-db-pool', why: L('数据库为什么会扛不住，并行数和连接池怎么限制它的吞吐。', 'Why the database runs out, and how parallel executions and connection pools cap its throughput.') },
    ],
    story: L(
      '数据库快扛不住了，DBA 说这周不能动它。流量还会从 500/s 涨到 900/s，而 90% 的查询都是读。',
      'The database is close to its limit and the DBA says it can’t be touched this week. Traffic will grow from 500/s to 900/s, and 90% of queries are reads.',
    ),
    tips: [
      L('从左侧拖一个“缓存”到画布上。', 'Drag a Cache from the left onto the canvas.'),
      L('选中“API 服务 → MySQL”这条连线，按 Delete 删掉。', 'Select the “API service → MySQL” edge and press Delete.'),
      L('连接“API 服务 → 缓存”和“缓存 → MySQL”。缓存未命中时会回源到数据库。', 'Connect “API service → Cache” and “Cache → MySQL”. Misses fall through to the database.'),
    ],
    make: dbReliefTopo,
    duration: 180,
    slo: { avail: 0.99, lat: 400 },
    budget: 2.4,
    errorBudgetFactor: 1.5,
    traffic: [[0, 500], [60, 500], [90, 900], [180, 900]],
    faults: [],
    allowedComponents: ['cache'],
    lockedNodes: ['client', 'lb', 'db'],
    lockedParams: { cache: ['hitRatio', 'hotKeyShare', 'hitMode'] },
    newNodeDefaults: { cache: { hitRatio: 0.9, shards: 4 } },
  },
  {
    id: 'retry-storm', num: 3, difficulty: 3,
    title: L('重试风暴', 'Retry storm'),
    lessons: [
      { id: 'l07-retries', why: L('依赖变慢时，重试会把流量放大好几倍；超时、退避和熔断能把它控制住。', 'When a dependency slows down, retries multiply the traffic; timeouts, backoff and circuit breakers keep it in check.') },
    ],
    story: L(
      '第 45 秒，商品服务的一个依赖会变慢，商品服务整体慢 3 倍，持续 60 秒。预算不够你把它扩到 3 倍。',
      'At 45 s a dependency slows the Catalog service down 3× for 60 seconds. The budget won’t let you triple its capacity.',
    ),
    tips: [
      L('订单服务调用商品服务时会重试 2 次，客户端还会再重试一次。重试会把负载放大。', 'Orders retries Catalog twice and clients retry once more. Retries multiply the load.'),
      L('试试在“订单服务 → 商品服务”上开熔断器，并选“降级返回默认值”。', 'Try a circuit breaker on “Orders service → Catalog service” with “Return a fallback”.'),
      L('减少重试次数、或者给商品服务设置排队超时丢弃，也能保护它。', 'Fewer retries, or a queue timeout on the Catalog service, also protect it.'),
    ],
    make: (lang) => ref(lang, '第 3 关：重试风暴', 'Level 3: Retry storm'),
    duration: 150,
    slo: { avail: 0.99, lat: 800 },
    budget: 5.0,
    errorBudgetFactor: 3,
    traffic: [[0, 500], [150, 500]],
    faults: [{
      at: 45, telegraph: 15,
      label: L('商品服务变慢 3 倍', 'Catalog service 3× slower'),
      spec: { nodeId: 'product', kind: 'slow', params: { multiplier: 3 }, duration_s: 60, recovery_s: 0 },
    }],
    allowedComponents: [],
    lockedNodes: ['client'],
    lockedParams: {},
    newNodeDefaults: {},
  },
  {
    id: 'black-friday', num: 4, difficulty: 4,
    title: L('黑色星期五', 'Black Friday'),
    lessons: [
      { id: 'l08-queues', when: ['lag', 'loss'], why: L('消费跟不上写入时积压会越堆越多：怎么看积压、怎么加消费能力。', 'When consumers fall behind, the backlog keeps growing: how to read it and how to add consuming capacity.') },
      { id: 'l06-autoscale', when: ['cost', 'errors'], why: L('流量涨到 3 倍时按需扩容，又不让平均成本超预算。', 'Scale with a 3× surge without pushing the average cost over budget.') },
    ],
    story: L(
      '大促来了。流量在 2 分钟内涨到平时的 3 倍，坚持一分钟后回落。订单事件全部进 Kafka，结束时积压要低于 2000 条。',
      'The sale is on. Traffic triples within two minutes, holds for a minute, then drops. Every order event goes through Kafka, and the backlog must be under 2,000 at the end.',
    ),
    tips: [
      L('先打开“容量分析”，把目标流量设成 1500/s，看看谁会先撑不住。', 'Open the Capacity tab and set the target to 1500/s to see what breaks first.'),
      L('自动扩缩容可以省钱，但冷启动有延迟；关键服务可以先预留一些实例。', 'Autoscaling saves money but cold starts lag; pre-provision the critical services.'),
      L('Kafka 的有效并行度受分区数限制，消费者再多也没用。', 'Kafka parallelism is capped by partitions, so extra consumers alone won’t help.'),
    ],
    make: (lang) => ref(lang, '第 4 关：黑色星期五', 'Level 4: Black Friday'),
    duration: 240,
    slo: { avail: 0.995, lat: 600 },
    budget: 8.0,
    errorBudgetFactor: 2,
    traffic: [[0, 500], [30, 500], [60, 1000], [120, 1500], [180, 1500], [205, 600], [240, 600]],
    faults: [],
    allowedComponents: [],
    lockedNodes: ['client'],
    lockedParams: {},
    newNodeDefaults: {},
    lagGoal: { nodeId: 'kafka', max: 2000 },
  },
  {
    id: 'poison', num: 5, difficulty: 4,
    title: L('毒消息', 'Poison messages'),
    lessons: [
      { id: 'l08-queues', when: ['lag', 'loss'], why: L('反复失败的消息会卡住整个分区；死信队列把它们挪开，又不丢消息。重试占着消费者时，还要算够消费能力。', 'Messages that keep failing block their whole partition; a dead-letter queue moves them aside without losing them. Retries hold consumers, so count your consuming capacity.') },
      { id: 'l07-retries', when: ['dlq'], why: L('临时故障要靠重试撑过去：重试的总时长要比故障长，退避让它用更少的次数做到。', 'Transient faults are ridden out by retrying: the retries have to span longer than the fault, and backoff gets there with fewer tries.') },
    ],
    story: L(
      '每个订单都经过 Kafka 交给通知服务，发短信和邮件。团队怕丢通知，把"反复失败的消息"设成了一直重试。今天订单服务要发新版本，而短信服务商最近也不太稳，时不时会断一小会儿。结束时 Kafka 积压要低于 1000 条，一条通知都不能丢，进死信队列的正常通知也不能超过 50 条：那些客户同样没收到通知。',
      'Every order goes through Kafka to the notification service, which sends texts and emails. Afraid of losing notifications, the team set Messages that keep failing to Retry forever. Today the orders service ships a new version, and the SMS provider has been flaky lately, dropping out for short spells. The Kafka backlog must be under 1,000 at the end, not a single notification may be lost, and no more than 50 good notifications may end up in the dead-letter queue: those customers never got theirs either.',
    ),
    tips: [
      L('积压在涨，先看消费者在干什么：是忙不过来，还是卡住了？', 'The backlog is growing: are the consumers too busy, or stuck?'),
      L('看看通知服务：流量很低，却一直在报错。消费者加得再多，碰到同一种坏消息也会一个个卡住。', 'Look at the notification service: little traffic, yet it keeps failing. However many consumers you add, each one gets stuck on the same kind of bad message.'),
      L('坏消息重试多少次都没用，短信商断线时的失败却等一等就好。Kafka → 通知服务这条线上的"最多尝试次数"和"退避"，决定一条消息要等多久才被当成坏消息。', 'A bad message fails however often it is retried, while failures during a provider blip go away if you wait. Max attempts and backoff on the Kafka → Notifications line decide how long a message gets before it counts as bad.'),
      L('重试的时候消费者也被占着：消费者数不要超过分区数，留够消费能力把积压消化掉。', 'Consumers are tied up while they retry: keep consumers within the partition count and leave enough capacity to work off the backlog.'),
    ],
    make: poisonTopo,
    duration: 240,
    slo: { avail: 0.999, lat: 300 },
    budget: 1.6,
    errorBudgetFactor: 2,
    traffic: [[0, 150], [240, 150]],
    faults: [
      { at: 45, spec: { nodeId: 'kafka', kind: 'poison', params: { share: 0.003 }, duration_s: 0, recovery_s: 0 }, label: L('订单服务发布了新版本', 'The orders service shipped a new version'), telegraph: 10 },
      // a transient outage: every send fails for 10 s, then works again
      { at: 150, spec: { nodeId: 'notify', kind: 'errorSpike', params: { rate: 1 }, duration_s: 10, recovery_s: 0 }, label: L('短信服务商断线 10 秒', 'The SMS provider drops out for 10 s'), telegraph: 0 },
    ],
    allowedComponents: [],
    lockedNodes: ['client'],
    lockedParams: {},
    newNodeDefaults: {},
    lagGoal: { nodeId: 'kafka', max: 1000 },
    lossGoal: { nodeId: 'kafka', max: 0 },
    dlqGoal: { nodeId: 'kafka', max: 50 },
  },
  {
    id: 'fanout', num: 6, difficulty: 4,
    title: L('首页偶尔很慢', 'A sometimes-slow home page'),
    lessons: [
      { id: 'l07-retries', why: L('同时调用好几个服务时，最慢的那个决定整页的耗时（扇出），超时要按这个来设。', 'When a page waits on several services, the slowest one sets the page’s time (fan-out); set timeouts with that in mind.') },
      { id: 'l02-utilization', why: L('平均延迟不高，不代表 p95 也不高：排队会让少数请求特别慢。', 'A low average doesn’t mean a low p95: queueing makes a few requests very slow.') },
    ],
    story: L(
      '首页同时调用 6 个服务，等它们全部返回再拼页面。昨天推荐服务上线了更大的模型，从今天起首页时快时慢，偶尔还报错。每个服务的平均延迟看起来都不高。守住 p95 300ms，失败的请求不超过约 1%。',
      'The home page calls six services at once and waits for all of them before building the page. Yesterday the recommendations service shipped a bigger model, and since then the home page is sometimes fast, sometimes slow, with the odd error. Every service\u2019s average latency looks fine. Hold p95 at 300ms and keep failures to about 1% of requests.',
    ),
    tips: [
      L('首页要等 6 个服务里最慢的那个。看看谁的 p95 最高。', 'The home page waits for the slowest of six. See whose p95 is highest.'),
      L('它不是一直慢，是偶尔停顿一下。加实例能让停顿变少吗？', 'It isn\u2019t slow all the time, it stalls now and then. Will more instances make the stalls rarer?'),
      L('首页没有推荐也能用。', 'The home page works without recommendations.'),
    ],
    make: fanoutTopo,
    duration: 180,
    slo: { avail: 0.999, lat: 300 },
    budget: 4.5,
    errorBudgetFactor: 11,
    traffic: [[0, 300], [180, 300]],
    faults: [],
    allowedComponents: [],
    lockedNodes: ['client'],
    lockedParams: { service: ['gcEnabled', 'gcInterval', 'gcPause', 'serviceTime', 'cpuFraction'] },
    newNodeDefaults: {},
  },
  {
    id: 'chaos', num: 7, difficulty: 5,
    title: L('混沌猴子', 'Chaos monkey'),
    lessons: [
      { id: 'l07-retries', when: ['errors'], kinds: ['slow', 'errorSpike'], why: L('商品服务一变慢，等它的订单服务也会被拖垮：靠熔断和降级把故障挡在一处。', 'When Catalog slows down, Orders waits on it and goes down too: circuit breakers and fallbacks keep the fault in one place.') },
      { id: 'l05-cache', when: ['errors'], kinds: ['flush', 'slowQuery'], why: L('Redis 一清空，请求全部涌向 Postgres：缓存失效时数据库要扛得住。', 'When Redis is flushed, every read lands on Postgres: the database has to survive a cold cache.') },
      { id: 'l08-queues', when: ['lag'], why: L('消费跟不上写入，积压就会越堆越多：怎么算够消费能力。', 'When consumers fall behind, the backlog keeps growing: how to size consuming capacity.') },
    ],
    story: L(
      '混沌猴子被放出来了。每隔半分钟左右就会制造一次故障，只提前 5 秒预警。每局的顺序都不同，但商品服务变慢和 Redis 被清空一定会来。流量还会慢慢涨到 800/s，结束时 Kafka 积压要低于 5000 条。',
      'The chaos monkey is loose. Roughly every half minute it breaks something, with only 5 seconds of warning. The order changes every time, but a slow Catalog service and a flushed Redis always come. Traffic also creeps up to 800/s, and the Kafka backlog must be under 5,000 at the end.',
    ),
    tips: [
      L('5 秒来不及补救，防护要提前配好。先想清楚：商品服务变慢时，谁在等它？', 'Five seconds is too short to react, so set up defenses first. Start with: when Catalog slows down, who is waiting for it?'),
      L('订单服务 → 商品服务这条线：打开熔断器，并把“熔断时”改成降级返回。默认是返回错误，订单照样会失败。', 'On the Orders → Catalog line, turn on the circuit breaker and set When open to the fallback. By default it returns an error, so orders still fail.'),
      L('Redis 清空后，读请求都会打到 Postgres：给它多一些主库并行数，再给商品服务设排队超时，别让请求越堆越久。', 'After a Redis flush, reads all hit Postgres: give it more parallel executions, and set a queue timeout on Catalog so requests don’t pile up.'),
      L('流量涨到 800/s 时，Kafka 的消费者够不够？没有故障也看一眼积压。各服务也要多留一个实例的余量。', 'Are there enough Kafka consumers at 800/s? Check the backlog even when nothing is broken. Keep a spare instance on each service too.'),
    ],
    make: (lang) => ref(lang, '第 7 关：混沌猴子', 'Level 7: Chaos monkey'),
    duration: 240,
    slo: { avail: 0.99, lat: 800 },
    budget: 7.0,
    errorBudgetFactor: 7,
    lagGoal: { nodeId: 'kafka', max: 5000 },
    traffic: [[0, 500], [60, 500], [180, 800], [240, 800]],
    faults: [],
    chaos: { from: 25, every: [25, 38], telegraph: 5 },
    allowedComponents: [],
    lockedNodes: ['client'],
    lockedParams: {},
    newNodeDefaults: {},
  },
];

// Chaos monkey's menu. `core` faults can end an unprepared run on their own, so every attempt has them.
const CHAOS: { label: Text; core?: boolean; spec: Omit<FailureSpec, 'id'> }[] = [
  { label: L('订单服务实例宕机', 'Orders service instance crash'), spec: { nodeId: 'order', kind: 'instanceDown', params: { count: 1 }, duration_s: 30, recovery_s: 0 } },
  { label: L('商品服务变慢 4 倍', 'Catalog service 4× slower'), core: true, spec: { nodeId: 'product', kind: 'slow', params: { multiplier: 4 }, duration_s: 20, recovery_s: 0 } },
  { label: L('Redis 被清空', 'Redis flushed'), core: true, spec: { nodeId: 'redis', kind: 'flush', params: {}, duration_s: 3, recovery_s: 45 } },
  { label: L('Postgres 慢查询', 'Postgres slow queries'), spec: { nodeId: 'pg', kind: 'slowQuery', params: { multiplier: 4 }, duration_s: 15, recovery_s: 0 } },
  { label: L('履约服务 2 个实例宕机', 'Two Fulfillment instances crash'), spec: { nodeId: 'fulfill', kind: 'instanceDown', params: { count: 2 }, duration_s: 30, recovery_s: 0 } },
  { label: L('Kafka 消费者崩溃', 'Kafka consumers crash'), spec: { nodeId: 'kafka', kind: 'consumerCrash', params: { count: 3 }, duration_s: 30, recovery_s: 0 } },
  { label: L('商品服务错误率飙升', 'Catalog service error spike'), spec: { nodeId: 'product', kind: 'errorSpike', params: { rate: 0.15 }, duration_s: 20, recovery_s: 0 } },
  { label: L('Postgres 主从切换', 'Postgres failover'), spec: { nodeId: 'pg', kind: 'failover', params: {}, duration_s: 4, recovery_s: 0 } },
];

/** All faults for one attempt: fixed ones plus a fresh chaos draw. Chaos deals from a shuffled menu: the
 *  core faults always come, the rest fill the remaining slots, and nothing comes twice, so attempts
 *  differ in order and timing but not much in difficulty. */
export function planFaults(level: Level, rand: () => number = Math.random): LevelFault[] {
  const out = [...level.faults];
  if (level.chaos) {
    const shuffle = <T,>(a: T[]) => {
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      return a;
    };
    const times: number[] = [];
    for (let t = level.chaos.from; t < level.duration - 20; t += level.chaos.every[0] + rand() * (level.chaos.every[1] - level.chaos.every[0])) times.push(Math.round(t));
    const deck = shuffle([...CHAOS.filter((c) => c.core), ...shuffle(CHAOS.filter((c) => !c.core))].slice(0, times.length));
    // the backlog is judged at the end, so a consumer crash needs a slot after it to recover in
    const z = deck.length - 1;
    if (z > 0 && deck[z].spec.kind === 'consumerCrash') [deck[z - 1], deck[z]] = [deck[z], deck[z - 1]];
    deck.forEach((c, i) => out.push({ at: times[i], telegraph: level.chaos!.telegraph, label: c.label, spec: c.spec }));
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The latency percentile a level is scored at. */
export const sloPct = (level: Level): 'p95' | 'p99' => level.slo.pct ?? 'p95';

export function trafficAt(level: Level, t: number): number {
  const c = level.traffic;
  if (t <= c[0][0]) return c[0][1];
  for (let i = 1; i < c.length; i++) {
    if (t <= c[i][0]) {
      const [t0, v0] = c[i - 1];
      const [t1, v1] = c[i];
      return v0 + ((v1 - v0) * (t - t0)) / Math.max(1e-9, t1 - t0);
    }
  }
  return c[c.length - 1][1];
}

export function expectedRequests(level: Level): number {
  let sum = 0;
  for (let t = 0; t < level.duration; t++) sum += trafficAt(level, t + 0.5);
  return sum;
}

export function isParamLocked(level: Level | null, nodeId: string, type: NodeType, key: string): boolean {
  if (!level) return false;
  if (level.lockedNodes.includes(nodeId)) return true;
  return level.lockedParams[type]?.includes(key) ?? false;
}

export { EDGE_SPECS, NODE_SPECS, defaultParams, edgeDefaultsFor };
