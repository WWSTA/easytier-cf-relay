/**
 * KV 审计存储：事件记录（连接/路由/互联/摘要等）+ 管理端黑名单。
 *
 * 设计（针对 Cloudflare 免费额度的成本控制）：
 * 1. 键值布局 —— 每类信息只占一条 KV 键（v1.4.1 起前缀为项目名，旧前缀仅迁移读取）：
 *    - 记录：easytier-cf-relay:<room>:rec:<type>（v1.7 A3 房间段，默认 room=global），
 *      type ∈ groups|peers|routes|peercenter|sockets|digests|admin
 *    - 黑名单：easytier-cf-relay:bl:<cat>（全局键，无房间段——边缘层在房间解析前读取），
 *      cat ∈ peer|group|digest|socket
 *    - 额度 shed 标记：easytier-cf-relay:shed:active（全局键，v1.7 A5，值 'true'/'false'）
 *    - 记录查询支持 type=all：跨类型按 id（全局时序）倒序合并，无需额外 KV 键
 * 2. 三级写入路径：
 *    - 事件发生 → 仅写内存（零成本）；
 *    - alarm 周期（15s）→ 脏数据刷入 DO storage（SQLite，免费额度充裕，防休眠丢失）；
 *    - KV 镜像 → 按 RECORD_FLUSH_MS（默认 10 分钟）节流，仅写脏键。
 *    KV 免费额度 1000 写/天：默认间隔下每键最多 144 写/天，典型小网络
 *    （每天几十次连接波动）实际写入远低于该值。
 * 3. 读取路径：管理端查询直接读内存；仅冷启动且 DO storage 为空时回读 KV
 *    （每键一次，全生命周期最多一次）。Worker 入口的边缘黑名单拦截只读
 *    bl:socket 一条键（BL_SOCKET_KV_KEY），被拒连接不唤醒 DO。
 * 4. 管理端审计（登录/操作）为硬设置（wrangler.toml ADMIN_AUDIT），
 *    管理页不可关闭；六类数据记录可由管理页单独开关并设置上限。
 *    v1.3.0 起不再记录"查看"事件（管理页 10s 自动刷新会刷屏且徒增写入）。
 * 5. 黑名单分四类（peer/group/digest/socket），管理操作（踢出/删除分组/
 *    删除摘要/断开连接）自动记录进对应类别；接入拦截分两层：
 *    Worker 入口边缘层（仅 socket/IP 类，KV 直读）+ DO 握手/升级层（权威兜底）。
 * 6. 黑名单拒绝不再产生 peers 记录（被拉黑客户端会不断重连，逐条记录会
 *    刷爆记录列表并浪费写入额度）；拒绝次数改由 room.js 计数器统计。
 */

import {
  KV_WRITE_DAILY_BUDGET, KV_SKIP_ORDER,
  GLOBAL_BL_FLUSH_MS, GLOBAL_BL_FLUSH_MAX_MS,
} from './constants.js';

const RECORD_TYPES = ['groups', 'peers', 'routes', 'peercenter', 'sockets', 'digests', 'admin'];
const RUNTIME_TYPES = ['groups', 'peers', 'routes', 'peercenter', 'sockets', 'digests'];
const BLACKLIST_CATS = ['peer', 'group', 'digest', 'socket'];

const STATE_KEY = 'audit_state';
/** v1.4.1：KV 键前缀由 et-relay: 更名为项目名 easytier-cf-relay: */
const KV_PREFIX = 'easytier-cf-relay:';
/** 旧前缀（v1.4.0 及之前）：仅用于一次性迁移读取，绝不写入 */
const LEGACY_KV_PREFIX = 'et-relay:';
/** 已完成旧前缀探测的部署级标记；存在时新房间不再重复 22 次迁移读 */
const AUDIT_MIGRATION_KEY = KV_PREFIX + 'meta:audit-migration-v1';
/**
 * socket（客户端 IP）黑名单的 KV 键：Worker 入口边缘拦截只读这一条键，
 * 命中直接 403，不唤醒 Durable Object（省 DO 请求与时长计费）。
 */
export const BL_SOCKET_KV_KEY = KV_PREFIX + 'bl:socket';
/**
 * 额度 shed 标记键（v1.7 A5）：全局键（无房间段）——Worker 入口边缘层读同键，
 * 激活时对新 WS 升级直接 429（已建立的 Hibernation 会话不吃 Worker 请求额度，
 * 存量 mesh 不受影响）。值为 JSON 布尔（true/false）。
 */
export const SHED_KV_KEY = KV_PREFIX + 'shed:active';
/**
 * 边缘独立 shed 键（v1.7.1 生产实测修复）：Worker 边缘层独立检查写此键
 * （带 expirationTtl 自过期，见 constants.js SHED_EDGE_KV_TTL_SEC）——
 * DO 在写 shed:active 前已死亡（突刺越限）时边缘防线仍成立，且不依赖
 * DO alarm 链存活即可自愈。边缘层只写 true；清除权归 DO（setShedFlag(false)
 * 时 best-effort 删除本键，手动清除与 85% 滞回解除都即时释放边缘）。
 */
export const SHED_EDGE_KV_KEY = KV_PREFIX + 'shed:edge';
/** 手动清除时间 tombstone：拒绝观察时间早于它的在途 edge 激活写回 */
export const SHED_CLEARED_KV_KEY = KV_PREFIX + 'shed:cleared-at';
/**
 * 多房间镜像收到控制端推送后优先于 KV 读数的窗口：KV 逐键最终一致，推送后的
 * 旧读数可能晚到；窗口内以推送为准，窗口外才重新采信 KV（覆盖最长约 60s 传播）。
 */
const SHED_PUSH_HOLD_MS = 90_000;
/** 管理端审计：同一 IP 的登录记录折叠窗口 */
const LOGIN_DEDUP_MS = 10 * 60_000;

/** 摘要抢占嫌疑（squat-suspect）记录的去重窗口与去重表上限 */
const SQUAT_DEDUP_MS = 10 * 60_000;
const SQUAT_DEDUP_MAX = 512;

/** 黑名单类别与记录类别的合法值归一化（peer 为数字，其余为字符串） */
function normValue(cat, value) {
  if (cat === 'peer') return Number(value);
  return String(value ?? '');
}

/**
 * UTC 日戳（YYYY-MM-DD）：KV 写日预算（v1.7 A4）与 kill 日计数（v1.7 D5，
 * room.js）共用的重置锚点。
 */
export function utcDayStamp(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * KV 预算牺牲序的保留优先级（v1.7 A4）：值越小越优先保留写入。
 * 牺牲序（KV_SKIP_ORDER）内的键最后保留（预算耗尽时最先被跳），
 * 其余 rec:*（含 admin 硬审计）优先于牺牲序键；bl:* 不参与排序（永不跳）。
 */
function keepRank(kvKey) {
  const i = KV_SKIP_ORDER.indexOf(kvKey);
  return i === -1 ? -1 : i;
}

/**
 * v1.7 A3：审计记录键房间段清洗——房间 id 进 KV 键，空值回退 global。
 * （房间 id 来自 ROOM_ID / ROOM_HEADER / ROOM_QUERY，原样入键即可保证
 * 不同房间键不同；不解析回房间号，无需转义。）
 */
function normRoomId(roomId) {
  const r = String(roomId ?? '').trim();
  return r || 'global';
}

/**
 * IP 打码（v1.6.0 C4 数据最小化，AUDIT_IP_MASK）：
 * - IPv4 保留 /16 前缀：`1.2.3.4` → `1.2.x.x`（含 IPv4-mapped IPv6 `::ffff:1.2.3.4`）；
 * - IPv6 保留前 4 组：`2001:db8:1234:5678::1` → `2001:db8:1234:5678:x`。
 * 仅作用于【记录展示】——黑名单存储、踢人拉黑、边缘层 KV 拦截均使用完整 IP，
 * 不受影响（打码只在 record() 写入时发生）。
 */
export function maskIp(ip) {
  const s = String(ip ?? '');
  if (!s) return s;
  if (s.includes('.')) {
    const m = s.match(/(\d{1,3}\.\d{1,3})\./);
    return m ? `${m[1]}.x.x` : 'x';
  }
  if (s.includes(':')) {
    // 展开 '::' 折叠后取前 4 组（/64 前缀）：fe80::1 → fe80:0:0:0:x，2001:db8::8:8 → 2001:db8:0:0:x
    const h = s.split('::');
    const head = h[0] ? h[0].split(':') : [];
    const tail = h.length > 1 && h[1] ? h[1].split(':') : [];
    const fill = h.length > 1 ? Math.max(0, 8 - head.length - tail.length) : 0;
    const groups = head.concat(Array(fill).fill('0'), tail);
    const first4 = groups.slice(0, 4).join(':');
    return first4 ? `${first4}:x` : 'x';
  }
  return 'x';
}

export class AuditStore {
  /**
   * @param {object} opts
   *   - kv: KV namespace binding（env.AUDIT_KV，可为 null → 仅 DO storage）
   *   - storage: Durable Object storage
   *   - flushMs: KV 镜像最小间隔（RECORD_FLUSH_MS）
   *   - defaultLimit: 各类记录默认上限（RECORD_DEFAULT_LIMIT）
   *   - blacklistLimit: 各类黑名单上限（BLACKLIST_LIMIT，硬设置）
   *   - adminAudit: 管理端审计硬开关（ADMIN_AUDIT）
   *   - adminAuditLimit: 管理端审计上限（ADMIN_AUDIT_LIMIT，硬设置）
   *   - ipMask: 记录 IP 打码（AUDIT_IP_MASK，v1.6.0 C4；黑名单不受影响）
   *   - retentionDays: 记录留存天数（AUDIT_RETENTION_DAYS，0=不限，v1.6.0 C4）
   *   - shedReadOnly: 多房间非控制实例为 true——全局 shed 键只读镜像，绝不写 KV
   *   - log: logger
   */
  constructor(opts = {}) {
    this.kv = opts.kv || null;
    this.globalWriter = typeof opts.globalWriter === 'function' ? opts.globalWriter : null;
    this.shedReadOnly = opts.shedReadOnly === true;
    this._globalBlOps = [];
    // 多房间待同步压缩状态：cat -> {clear, adds:Map<value,entry>, removes:Set<value>}。
    // 只记录本房间操作，绝不把本地旧镜像 merge 回控制实例（避免删除/清空后复活）。
    this._globalBlState = new Map();
    this._lastGlobalFlushAt = 0;
    this._lastGlobalOpAt = 0;
    this._globalFlushInterval = GLOBAL_BL_FLUSH_MS;
    this._globalFlushGen = 0;
    this._globalFlushInFlight = false;
    this._globalKvRetry = false;
    this.storage = opts.storage || null;
    this.flushMs = Number(opts.flushMs) > 0 ? Number(opts.flushMs) : 600_000;
    this.defaultLimit = Number(opts.defaultLimit) > 0 ? Number(opts.defaultLimit) : 100;
    this.blacklistLimit = Number(opts.blacklistLimit) > 0 ? Number(opts.blacklistLimit) : 1000;
    this.adminAudit = opts.adminAudit !== false;
    this.adminAuditLimit = Number(opts.adminAuditLimit) > 0 ? Number(opts.adminAuditLimit) : 200;
    this.ipMask = opts.ipMask === true;
    this.retentionDays = Number(opts.retentionDays) > 0 ? Math.floor(Number(opts.retentionDays)) : 0;
    /**
     * v1.7 A3：审计记录 KV 键房间段（rec 键 = easytier-cf-relay:<room>:rec:<type>）。
     * 默认 'global'（env ROOM_ID）；ROOM_HEADER/QUERY 分片时由 room.fetch 在
     * audit.init 之前 setRoomId 覆盖（此后写入/恢复都落在对应房间键上）。
     * 黑名单键（bl:*）不带房间段——边缘层读 bl:socket 发生在房间解析之前，
     * 且 socket(IP) 黑名单语义跨房间（同一肇事 IP 对任何房间都拦截）。
     */
    this.roomId = normRoomId(opts.roomId);
    // v1.7 C5：默认桩补 info——迁移路径（:167）与 reloadBlacklists 的 log.info
    // 在无 logger 注入时不再抛 TypeError 被 catch 误吞（后者会误置降级态）
    this.log = opts.log || { warn: () => {}, debug: () => {}, info: () => {} };

    /** v1.7 D5：宿主 room 计数器引用（kvWriteFailed / kvWriteBudgetSkipped 上报；可空） */
    this.counters = opts.counters || null;
    /**
     * v1.7 C5：黑名单降级态——init 时 KV 恢复失败（配额/异常）置位。
     * 置位期间本实例内存黑名单可能不完整（fail-open 窗口显式化），
     * room alarm 按 60s 节流调用 reloadBlacklists() 重试，成功即清除。
     */
    this.blDegraded = false;
    /** v1.7 A4：KV 写日预算（尝试口径；UTC 日重置；随 audit 状态持久化） */
    this.kvBudget = { date: utcDayStamp(), used: 0 };
    /**
     * v1.7 A5：额度 shed 激活态（本 DO 内存视图）。真源 = KV shed 键 +
     * audit_state 快照双份（KV 不可用时 DO storage 仍可恢复）；
     * room 层只读本字段做 DO 升级拒绝与统计展示。
     */
    this.shedActive = false;
    this.shedDay = '';
    this.shedEdgeActive = false; // 易失边缘状态，绝不写入 audit_state 延长 TTL
    this.shedClearedAt = 0;
    this._shedEpoch = 0;
    // 最近一次显式状态转换时刻（写入者单调推进）/ 镜像最近一次收到推送的时刻。
    this._shedChangedAt = 0;
    this._shedPushAt = 0;
    /**
     * v1.7 复核修复：shed 键 KV 镜像待重试标记——写失败（KV 异常）后置位，
     * room 每轮 shed 检查调用 retryShedKvIfDirty() 幂等重写（否则一次瞬时
     * 失败会让边缘层整天读不到标记）。
     */
    this.shedKvDirty = false;
    this._shedClearPending = false; // tombstone 或 edge delete 失败时，后续检查必须补做

    /** @type {Map<string, object[]>} type -> 记录数组（旧→新） */
    this.records = new Map(RECORD_TYPES.map((t) => [t, []]));
    /** @type {Map<string, object[]>} cat -> 黑名单条目（旧→新） */
    this.blacklist = new Map(BLACKLIST_CATS.map((c) => [c, []]));
    // 多房间控制端黑名单版本；冷启动仅有 KV 镜像时未知，首次同步以 0 为基线。
    this.blVersion = null;
    // 控制端降级期间冻结跨房间发布；恢复后仅推进一次版本，由房间全量同步收敛。
    this._blRepublishPending = false;
    /** 运行时记录配置（管理页可改）：type -> {on:boolean, limit:number} */
    this.config = {};
    for (const t of RUNTIME_TYPES) this.config[t] = { on: true, limit: this.defaultLimit };

    this.seq = 0;                 // 记录/黑名单条目 id 计数器（持久化）
    this._loaded = false;
    this._storageDirty = false;   // 需要刷 DO storage
    this._kvDirty = new Set();    // 需要镜像到 KV 的键名（rec:xxx / bl:xxx）
    this._lastKvFlush = 0;
    this._storageReadFailed = false;
    this._degradedBlOps = new Map(); // cat -> {clear:boolean, values:Map<value,'add'|'remove'>}
    this._degradedRecOps = new Map(); // type -> {clear:boolean, ids:Set<number>}
    this._lastLoginByIp = new Map(); // ip -> ts（登录去重）
    // 摘要抢占嫌疑去重：key "网络名|ip" -> ts，
    // 定长 FIFO 防无界增长（与 _lastLoginByIp 同类内存去重）
    this._squatDedup = new Map();
  }

  /**
   * v1.7 A3：KV 键拼接收口——rec 键插房间段，bl 键保持全局（见 constructor 注释）。
   * @param {string} shortKey 'rec:<type>' 或 'bl:<cat>'（_kvDirty 内的短键形态）
   */
  _kvKey(shortKey) {
    return KV_PREFIX + (shortKey.startsWith('rec:') ? this.roomId + ':' + shortKey : shortKey);
  }

  /**
   * v1.7 A3：分片部署的房间段更新。必须在 audit.init()（KV 恢复读键）之前
   * 调用才对恢复生效（room.fetch 首包先解析房间再惰性 init）；init 之后变更
   * 仅影响后续写入键名——恢复数据仍来自先前房间的键，打 warn 提示（分片
   * 部署建议仅用 ROOM_ID 配置房间，避免 header/query 动态房间跨 DO 代际）。
   */
  setRoomId(roomId) {
    const r = normRoomId(roomId);
    if (r === this.roomId) return;
    const wasLoaded = this._loaded;
    this.roomId = r;
    if (wasLoaded) {
      this.log.warn(`audit roomId changed to "${r}" after init; restored data came from the previous room's keys`);
    }
  }

  /**
   * v1.7 A5：额度 shed 标记翻转（全局键，无房间段；边缘层读同键）。
   * 过渡即写（不走 10 分钟 flush 节奏——激活延迟要求分钟级内生效）；
   * KV 写计入 A4 日预算（尝试口径）但【永不牺牲】：shed 激活恰是额度告急
   * 场景，标记写不出去等于没有防线。同时随 audit_state 快照持久化（KV
   * 不可用时 DO storage 仍可恢复）。
   * @param {boolean} active
   * @returns {boolean} 是否发生状态变化
   */
  async setShedFlag(active) {
    const next = active === true;
    // 清除必须是幂等主动操作：本地 false 不能证明 KV 的 edge/active 也为 false。
    const forceEdgeClear = next === false;
    if (next === true && this.shedActive) return false;
    this._shedEpoch += 1;
    const changed = next !== this.shedActive;
    if (changed) {
      this.shedActive = next;
      this.shedDay = next ? utcDayStamp() : '';
      this._storageDirty = true;
    }
    // 每次显式转换单调推进；多房间镜像据此丢弃乱序/迟到的同步消息。
    this._shedChangedAt = Math.max(Date.now(), (this._shedChangedAt || 0) + 1);
    if (next === false) {
      this.shedClearedAt = this._shedChangedAt;
      this.shedEdgeActive = false;
      if (this.kv && !this.shedReadOnly) this._shedClearPending = true;
    }
    if ((changed || forceEdgeClear) && !this.shedReadOnly) await this._writeShedKv();
    if (next === false) await this._flushShedClearIfPending();
    return changed || forceEdgeClear;
  }

  /**
   * v1.7 复核修复：shed 键 KV 镜像实际写入。
   * - KV put 只接受 string/ArrayBuffer/View/Stream——**布尔值会抛类型错误**
   *   （此前直接写 `next` 被 catch 吞掉：shedActive 只在 DO 内存生效，
   *   边缘层 lookupShedFlag 永远读不到，A5 边缘 429 实际失效）；
   * - 写字符串 'true'/'false'，读侧 get(key,'json') 仍得到布尔；
   * - 失败置 shedKvDirty，由 room 的下一轮检查幂等重试。
   */
  async _writeShedKv() {
    if (!this.kv || this.shedReadOnly) return;
    try {
      this._ensureBudgetDay(Date.now());
      await this.kv.put(SHED_KV_KEY, this.shedActive ? 'true' : 'false');
      this.kvBudget.used += 1;
      this.shedKvDirty = false;
    } catch (e) {
      this.kvBudget.used += 1; // 尝试口径：失败同样占用配额
      this.shedKvDirty = true;
      if (this.counters) this.counters.kvWriteFailed += 1;
      this.log.warn(`shed flag kv write failed: ${e.message}`);
    }
  }

  async _flushShedClearIfPending() {
    if (!this._shedClearPending || this.shedActive || !this.kv || this.shedReadOnly) return;
    this._ensureBudgetDay(this.shedClearedAt);
    let complete = true;
    // 两项都幂等；任一失败保留下轮重试，另一项成功也不丢重试标记。
    try {
      await this.kv.put(SHED_CLEARED_KV_KEY, String(this.shedClearedAt));
      this.kvBudget.used += 1;
    } catch (e) {
      this.kvBudget.used += 1;
      complete = false;
      this.log.warn(`shed clear tombstone write failed: ${e.message}`);
    }
    try {
      await this.kv.delete(SHED_EDGE_KV_KEY);
      this.kvBudget.used += 1;
    } catch (e) {
      this.kvBudget.used += 1;
      complete = false;
      this.log.warn(`shed edge flag kv delete failed: ${e.message}`);
    }
    if (complete) this._shedClearPending = false;
  }

  /** shed 主键与清除 tombstone/边缘键的失败重试；非脏时零开销。 */
  async retryShedKvIfDirty() {
    if (!this.kv || this.shedReadOnly) return;
    if (this.shedKvDirty) await this._writeShedKv();
    await this._flushShedClearIfPending();
  }

  /**
   * 多房间镜像：仅内存应用控制端状态（全局 shed 键由控制实例独写）。
   * changedAt 单调：早于“已应用的转换”或“已知的最近一次清除”（含经 KV 得知的
   * 清除）的消息一律丢弃——乱序/迟到/重放都不能把状态翻回清除之前。
   * edge 镜像只被“比已知更新的一次清除”解除，普通状态查询不能解除 edge shed。
   */
  applyShedState(active, changedAt = 0, clearedAt = 0) {
    const at = Number(changedAt) || 0;
    if (at < Math.max(this._shedChangedAt || 0, this.shedClearedAt || 0)) return false;
    const next = active === true;
    let applied = false;
    if (next !== this.shedActive) {
      this.shedActive = next;
      this.shedDay = next ? utcDayStamp() : '';
      this._storageDirty = true;
      applied = true;
    }
    const clearAt = Number(clearedAt) || 0;
    if (!next && clearAt > (this.shedClearedAt || 0)) {
      this.shedClearedAt = clearAt;
      this.shedEdgeActive = false;
      applied = true;
    }
    this._shedChangedAt = Math.max(this._shedChangedAt || 0, at);
    this._shedPushAt = Date.now();
    this._shedEpoch += 1;
    return applied;
  }

  // -------------------------------------------------------------------
  // 初始化 / 持久化
  // -------------------------------------------------------------------

  async init() {
    if (this._loaded || !this.storage) return;
    this._loaded = true;
    let saved = null;
    try {
      saved = await this.storage.get(STATE_KEY);
    } catch (e) {
      // 读失败不是“确认空”：禁止旧 KV 回填后再覆盖可能更新的 DO storage。
      this._storageReadFailed = true;
      this.blDegraded = true;
      this.seq = Math.max(this.seq, Date.now() * 1000);
      this.log.warn(`audit storage read failed; KV restore/write blocked until retry: ${e.message}`);
      return;
    }
    if (saved) {
      this._loadSnapshot(saved);
      await this._restoreShedFlags();
      return;
    }
    if (this.kv) await this._restoreColdFromKv();
  }

  async _restoreShedFlags() {
    if (!this.kv) return;
    const [active, edge, cleared] = await Promise.allSettled([
      this.kv.get(SHED_KV_KEY, 'json'),
      this.kv.get(SHED_EDGE_KV_KEY, 'json'),
      this.kv.get(SHED_CLEARED_KV_KEY, 'json'),
    ]);
    const activeValue = active.status === 'fulfilled' ? active.value : null;
    const edgeValue = edge.status === 'fulfilled' ? edge.value : null;
    const clearedValue = cleared.status === 'fulfilled' ? Number(cleared.value) || 0 : this.shedClearedAt || 0;
    if (this.shedReadOnly) {
      // 镜像只读：清除时间戳只增不减，旧读数不能把已知的新清除时间拉回去。
      this.shedClearedAt = Math.max(this.shedClearedAt || 0, clearedValue);
      const observedAt = Number(edgeValue?.observedAt) || 0;
      this.shedEdgeActive = edgeValue === true || (edgeValue?.active === true && observedAt >= this.shedClearedAt);
      if (active.status !== 'fulfilled') return; // 读失败维持上次值（fail-last-value）
      const kvActive = activeValue === true || activeValue?.active === true;
      // 刚收到推送：KV 可能仍是推送前的旧值，短窗口内推送优先。
      if (Date.now() - (this._shedPushAt || 0) < SHED_PUSH_HOLD_MS && kvActive !== this.shedActive) return;
      if (kvActive) {
        if (!this.shedActive) {
          this.shedActive = true;
          this._storageDirty = true;
          this._shedEpoch += 1;
        }
        if (!this.shedDay) this.shedDay = utcDayStamp();
        return;
      }
      // KV=false：仅当清除时间戳不早于本镜像最后一次应用的转换时才采信；否则是
      // 早于该次激活的旧读数——不能用它解除 shed，更不能把 true 当“写丢失”写回 KV。
      if (this.shedActive && this.shedClearedAt >= (this._shedChangedAt || 0)) {
        this.shedActive = false;
        this.shedDay = '';
        this._storageDirty = true;
        this._shedEpoch += 1;
      }
      return;
    }
    this.shedClearedAt = clearedValue;
    if (activeValue === true || activeValue?.active === true) {
      this.shedActive = true;
      if (!this.shedDay) this.shedDay = utcDayStamp();
    }
    if (active.status === 'fulfilled' && this.shedActive !== (activeValue === true || activeValue?.active === true)) {
      this.shedKvDirty = true;
    }
    const observedAt = Number(edgeValue?.observedAt) || 0;
    this.shedEdgeActive = edgeValue === true || (edgeValue?.active === true && observedAt >= this.shedClearedAt);
  }

  async _restoreColdFromKv() {
    try {
      const migrationDone = await this.kv.get(AUDIT_MIGRATION_KEY, 'json') === true;
      const recKnown = new Set();
      const blKnown = new Set();
      for (const t of RECORD_TYPES) {
        const value = await this.kv.get(this._kvKey('rec:' + t), 'json');
        if (value !== null && !Array.isArray(value)) throw new Error(`invalid rec shape: ${t}`);
        if (Array.isArray(value)) {
          this.records.set(t, value);
          recKnown.add(t);
        }
      }
      for (const c of BLACKLIST_CATS) {
        const value = await this.kv.get(this._kvKey('bl:' + c), 'json');
        if (value !== null && !Array.isArray(value)) throw new Error(`invalid bl shape: ${c}`);
        if (Array.isArray(value)) {
          this.blacklist.set(c, value);
          blKnown.add(c);
        }
      }
      if (!migrationDone) {
        for (const t of RECORD_TYPES) {
          if (recKnown.has(t)) continue; // [] 也是明确当前状态，不回退旧键
          const value = await this.kv.get(KV_PREFIX + 'rec:' + t, 'json');
          if (Array.isArray(value)) {
            this.records.set(t, value);
            recKnown.add(t);
            this._kvDirty.add('rec:' + t);
          }
        }
        if (recKnown.size === 0) {
          for (const t of RECORD_TYPES) {
            const value = await this.kv.get(LEGACY_KV_PREFIX + 'rec:' + t, 'json');
            if (Array.isArray(value)) {
              this.records.set(t, value);
              recKnown.add(t);
              this._kvDirty.add('rec:' + t);
            }
          }
        }
        for (const c of BLACKLIST_CATS) {
          if (blKnown.has(c)) continue;
          const value = await this.kv.get(LEGACY_KV_PREFIX + 'bl:' + c, 'json');
          if (Array.isArray(value)) {
            this.blacklist.set(c, value);
            blKnown.add(c);
            this._kvDirty.add('bl:' + c);
          }
        }
      }
      for (const [type, values] of this.records) {
        for (const row of values) if (Number.isFinite(row.id)) this.seq = Math.max(this.seq, row.id);
      }
      for (const [cat, values] of this.blacklist) {
        for (const row of values) if (Number.isFinite(row.id)) this.seq = Math.max(this.seq, row.id);
      }
      // KV 镜像没有控制端版本元数据；房间首轮必须向控制端拉全量，不能伪造版本。
      this.blVersion = null;
      this._storageDirty = true;
      if (!migrationDone) {
        try {
          await this.kv.put(AUDIT_MIGRATION_KEY, 'true');
          this.kvBudget.used += 1;
        } catch (e) {
          this.kvBudget.used += 1;
          this.log.warn(`audit migration marker write failed: ${e.message}`);
        }
      }
    } catch (e) {
      this.blDegraded = true;
      this.seq = Math.max(this.seq, Date.now() * 1000);
      this._storageDirty = false;
      for (const key of Array.from(this._kvDirty)) if (key.startsWith('rec:') || key.startsWith('bl:')) this._kvDirty.delete(key);
      this.log.warn(`audit kv restore failed; degraded retry required: ${e.message}`);
    }
    await this._restoreShedFlags();
  }

  _loadSnapshot(saved) {
    this.seq = Number(saved.seq) || 0;
    this.blVersion = Number.isInteger(saved.blVersion) && saved.blVersion >= 0 ? saved.blVersion : null;
    this._blRepublishPending = this._blRepublishPending || saved.blRepublishPending === true;
    for (const t of RECORD_TYPES) {
      const arr = saved.records && saved.records[t];
      if (Array.isArray(arr)) this.records.set(t, arr);
    }
    for (const c of BLACKLIST_CATS) {
      const arr = saved.blacklist && saved.blacklist[c];
      if (Array.isArray(arr)) this.blacklist.set(c, arr);
    }
    if (saved.config && typeof saved.config === 'object') {
      for (const t of RUNTIME_TYPES) {
        const c = saved.config[t];
        if (c && typeof c === 'object') {
          this.config[t] = {
            on: c.on !== false,
            limit: Number(c.limit) > 0 ? Math.floor(Number(c.limit)) : this.defaultLimit,
          };
        }
      }
    }
    // v1.7 A4：KV 写日预算恢复——跨 UTC 日恢复直接按今天重置（used 不跨日累计）
    if (saved.kvBudget && typeof saved.kvBudget === 'object') {
      const d = utcDayStamp();
      const date = String(saved.kvBudget.date || '');
      this.kvBudget = date === d
        ? { date, used: Number(saved.kvBudget.used) || 0 }
        : { date: d, used: 0 };
    }
    // v1.7 A5：先恢复快照，再由 init 的 _restoreShedFlags 读取 KV active/edge/cleared-at；
    // 快照可能滞后，KV 真值与清除 tombstone 共同决定最终状态。
    this.shedActive = saved.shed === true;
    this.shedDay = this.shedActive ? String(saved.shedDay || '') : '';
  }

  _snapshot() {
    const records = {};
    for (const [t, arr] of this.records) records[t] = arr;
    const blacklist = {};
    for (const [c, arr] of this.blacklist) blacklist[c] = arr;
    // v1.7 A5：shed 态入快照（KV 不可用时 DO storage 恢复兜底）
    return {
      v: 1, seq: this.seq, records, blacklist, config: this.config, kvBudget: this.kvBudget,
      shed: this.shedActive, shedDay: this.shedDay, blVersion: this.blVersion,
      blRepublishPending: this._blRepublishPending === true,
    };
  }

  /** v1.7 A4：KV 写日预算的 UTC 日惰性重置（flush 写路径入口调用） */
  _ensureBudgetDay(now = Date.now()) {
    const d = utcDayStamp(now);
    if (this.kvBudget.date !== d) {
      this.kvBudget.date = d;
      this.kvBudget.used = 0;
      this._storageDirty = true;
    }
  }

  /**
   * 刷盘：DO storage（脏即写）+ KV 镜像（节流或 force）。
   * @param {number} now
   * @param {object} [opts] {forceKv:boolean} 管理端操作后立即镜像黑名单等
   */
  async flush(now = Date.now(), opts = {}) {
    // storage 读失败期间内存不是权威全量：禁止把空/部分快照、KV 或全局镜像回写，
    // 直到 reloadBlacklists 成功恢复权威基线并应用降级窗口操作。
    if (this._storageReadFailed) return;
    if (!this.storage) return;
    if (this._storageDirty) {
      try {
        await this.storage.put(STATE_KEY, this._snapshot());
        this._storageDirty = false;
        if (!this.kv) {
          this._degradedBlOps.clear();
          this._degradedRecOps.clear();
        }
      } catch (e) {
        this.log.warn(`audit flush to storage failed: ${e.message}`);
      }
    }
    // 无 KV 部署没有镜像键作为触发源：按独立节流直接协调 pending 操作。
    if (!this.kv && this.globalWriter && this._globalBlOps.length > 0
        && !this._globalFlushInFlight
        && (opts.forceKv || now - this._lastGlobalFlushAt >= this._globalFlushInterval)) {
      await this._flushGlobalBlacklist([]);
    }
    if (!this.kv || this._kvDirty.size === 0) return;
    const kvRetry = this._globalKvRetry;
    this._globalKvRetry = false;
    if (!opts.forceKv && !kvRetry && now - this._lastKvFlush < this.flushMs) return;
    this._lastKvFlush = now;
    this._ensureBudgetDay(now);
    // v1.7 A4：KV 写日预算门禁——预算内全写；超预算按牺牲序跳 rec 键，
    // bl:* 黑名单键永不跳（安全语义优先于预算）。跳过键保持脏标记，
    // 次日 UTC 重置（或预算释放）后由下一轮 flush 自动补写。
    let budgetLeft = Math.max(0, KV_WRITE_DAILY_BUDGET - this.kvBudget.used);
    const all = Array.from(this._kvDirty);
    this._kvDirty.clear();
    const allowed = [];
    const skipped = [];
    if (all.length > budgetLeft) {
      const bl = [];
      const rec = [];
      for (const k of all) (k.startsWith('bl:') ? bl : rec).push(k);
      rec.sort((a, b) => keepRank(a) - keepRank(b));
      for (const k of rec) {
        if (budgetLeft > 0) { allowed.push(k); budgetLeft -= 1; }
        else skipped.push(k);
      }
      allowed.push(...bl);
    } else {
      allowed.push(...all);
    }
    if (skipped.length > 0) {
      for (const k of skipped) this._kvDirty.add(k);
      if (this.counters) this.counters.kvWriteBudgetSkipped += skipped.length;
      this.log.warn(
        `kv write budget exhausted (${this.kvBudget.used}/${KV_WRITE_DAILY_BUDGET}), ` +
        `skipped: ${skipped.join(', ')}`
      );
    }
    if (this.globalWriter) {
      const coordinated = allowed.filter((key) => key.startsWith('bl:'));
      if (coordinated.length) {
        for (const key of coordinated) allowed.splice(allowed.indexOf(key), 1);
        await this._flushGlobalBlacklist(coordinated);
      }
    }
    // v1.4.1：分批写 KV——免费计划单次调用同时打开的连接数上限为 6，
    // 脏键最多 11 个（7 记录 + 4 黑名单），一次性 Promise.all 会触发排队。
    // v1.7 D5：失败按批回滚脏标记 + kvWriteFailed 计数；预算按「尝试」计
    // （失败请求同样占用 KV 配额口径，防重试风暴双计）。
    const CHUNK = 6;
    for (let i = 0; i < allowed.length; i += CHUNK) {
      const batch = allowed.slice(i, i + CHUNK);
      const results = await Promise.allSettled(batch.map((k) => this.kv.put(
        this._kvKey(k),
        JSON.stringify(k.startsWith('rec:') ? this.records.get(k.slice(4)) : this.blacklist.get(k.slice(3)))
      )));
      this.kvBudget.used += batch.length;
      const failed = [];
      for (let j = 0; j < results.length; j += 1) {
        if (results[j].status === 'rejected') {
          this._kvDirty.add(batch[j]);
          failed.push(batch[j]);
        } else if (batch[j].startsWith('bl:')) {
          this._degradedBlOps.delete(batch[j].slice(3));
        } else if (batch[j].startsWith('rec:')) {
          this._degradedRecOps.delete(batch[j].slice(4));
        }
      }
      if (failed.length) {
        if (this.counters) this.counters.kvWriteFailed += failed.length;
        this.log.warn(`audit kv writes failed; retrying only failed keys: ${failed.join(', ')}`);
      }
    }
  }

  async _flushGlobalBlacklist(keys) {
    if (this._globalFlushInFlight) {
      if (keys.length > 0) {
        for (const key of keys) this._kvDirty.add(key);
        this._globalKvRetry = true;
      }
      return;
    }
    this._globalFlushInFlight = true;
    const genAtSend = this._globalFlushGen;
    const pending = this._globalBlOps.slice();
    const admin = Array.from(this._globalBlState.values()).some((state) => state.admin === true);
    try {
      // 即使没有待同步操作，也唤醒一次控制实例完成权威迁移/重试；绝不回灌本地镜像。
      const result = await this.globalWriter(pending, admin);
      if (genAtSend === this._globalFlushGen) {
        this._globalBlOps = [];
        this._globalBlState.clear();
        const version = Number(result && result.version);
        if (Number.isInteger(version) && version >= 0
          && (this.blVersion === null || version > this.blVersion)) {
          this.blVersion = version;
          this._storageDirty = true;
        }
        if (keys.length > 0) {
          this.kvBudget.used += keys.length;
          for (const key of keys) this._kvDirty.delete(key);
          for (const cat of BLACKLIST_CATS) this._kvDirty.delete('bl:' + cat);
        }
        this._globalKvRetry = false;
        if (Date.now() - this._lastGlobalOpAt >= GLOBAL_BL_FLUSH_MAX_MS) {
          this._globalFlushInterval = GLOBAL_BL_FLUSH_MS;
        } else {
          this._globalFlushInterval = Math.min(
            this._globalFlushInterval * 2, GLOBAL_BL_FLUSH_MAX_MS,
          );
        }
      } else {
        // 发送期间有新操作：保留当前压缩态与脏键，下一轮重发。
        this._globalFlushInterval = Math.min(
          this._globalFlushInterval * 2, GLOBAL_BL_FLUSH_MAX_MS,
        );
      }
      this._lastGlobalFlushAt = Date.now();
    } catch (e) {
      if (keys.length > 0) {
        this.kvBudget.used += keys.length;
        for (const key of keys) this._kvDirty.add(key);
        if (this.counters) this.counters.kvWriteFailed += keys.length;
      }
      this._lastGlobalFlushAt = Date.now();
      this._globalFlushInterval = Math.min(
        this._globalFlushInterval * 2, GLOBAL_BL_FLUSH_MAX_MS,
      );
      this.log.warn(`coordinated blacklist write pending: ${e.message}`);
    } finally {
      this._globalFlushInFlight = false;
    }
  }

  isDirty() {
    return this._storageDirty || this._kvDirty.size > 0;
  }

  /**
   * v1.7 复核修复：是否存在「可立即写入」的脏数据。
   * A4 预算耗尽后被跳过的 rec 键会常驻 _kvDirty 等待次日——isDirty() 因此恒真，
   * 若直接用于 alarm 排程会把空闲房间从 idle 退避（300s）拉回 15s 节奏（≈5,760
   * 请求/天，与 A4/A5 的省额度目标相反）。本方法在预算耗尽日忽略此类键
   *（bl:* 仍可写故仍算可写），跨日重置后由 idle 节奏的 flush 自动补齐。
   */
  hasFlushableDirty(now = Date.now()) {
    if (this._storageDirty) return true;
    if (!this.kv && this.globalWriter && this._globalBlOps.length > 0
        && !this._globalFlushInFlight
        && now - this._lastGlobalFlushAt >= this._globalFlushInterval) {
      return true;
    }
    if (this._kvDirty.size === 0 || !this.kv) return false;
    // 与 flush 的重试门控一致：尚未到 RECORD_FLUSH_MS 的脏键不能唤醒 15s 高频 alarm。
    if (now - this._lastKvFlush < this.flushMs) return false;
    const today = utcDayStamp(now);
    const exhausted = this.kvBudget.date === today && this.kvBudget.used >= KV_WRITE_DAILY_BUDGET;
    if (!exhausted) return true;
    for (const k of this._kvDirty) if (k.startsWith('bl:')) return true;
    return false;
  }

  // -------------------------------------------------------------------
  // 记录（六类数据记录 + 管理端审计）
  // -------------------------------------------------------------------

  /**
   * 追加一条记录。持久化由 alarm 周期 / 管理端操作完成后的统一 flush 负责。
   * @param {string} type RECORD_TYPES 之一
   * @param {object} ev {event:'join'|'leave'|..., ...明细}
   */
  record(type, ev) {
    if (!RECORD_TYPES.includes(type)) return;
    if (type === 'admin') {
      if (!this.adminAudit) return; // 硬开关（wrangler.toml），管理页不可关闭
    } else {
      const cfg = this.config[type];
      if (!cfg || !cfg.on) return; // 管理页可单独开关
    }
    const limit = type === 'admin' ? this.adminAuditLimit : this.config[type].limit;
    const arr = this.records.get(type);
    this.seq += 1;
    // v1.6.0 C4：AUDIT_IP_MASK 开启时记录内 IP 打码（仅记录展示；黑名单仍完整 IP）
    const ev2 = this.ipMask && ev && typeof ev.ip === 'string' ? { ...ev, ip: maskIp(ev.ip) } : ev;
    arr.push({ id: this.seq, ts: Date.now(), ...ev2 });
    if (arr.length > limit) arr.splice(0, arr.length - limit);
    this._storageDirty = true;
    this._kvDirty.add('rec:' + type);
  }

  /**
   * 摘要抢占嫌疑记录：同网络名出现不同摘要的
   * 握手被拒事件——可能是先到者正常接入，也可能是恶意抢占（堵门）。
   * 按「网络名|ip」10 分钟窗口去重：持续攻击至多每天每来源几条记录
   *（免费额度零压力），其余由 room 层计数器观测。归入 digests 记录类，
   * 受「记录设置」既有开关控制，无新 KV 键。
   * @param {{networkName:string, digest?:string, ip?:string}} ev
   */
  recordSquatSuspect(ev) {
    const key = `${ev && ev.networkName || ''}|${ev && ev.ip || ''}`;
    const now = Date.now();
    const last = this._squatDedup.get(key) || 0;
    if (now - last < SQUAT_DEDUP_MS) return;
    // 定长 FIFO：超过上限清最旧键（Map 保持插入序），防内存无界增长
    if (this._squatDedup.size >= SQUAT_DEDUP_MAX) {
      const first = this._squatDedup.keys().next().value;
      this._squatDedup.delete(first);
    }
    this._squatDedup.set(key, now);
    this.record('digests', { event: 'squat-suspect', ...ev });
  }

  /**
   * 记录留存清理（v1.6.0 C4，AUDIT_RETENTION_DAYS）：按 ts 删除过期记录。
   * 仅清理 6 类运行记录——admin 为硬审计，不受留存策略影响。
   * 挂靠 alarm()（调用方自行节流，建议至多每小时一次）；清理后标记脏，
   * 由下一轮 flush 同步到 DO storage 与 KV 镜像。旧记录不回填打码。
   * @param {number} now 当前毫秒时间戳
   * @returns {number} 删除条数（retention 关闭时返回 0）
   */
  pruneExpired(now = Date.now()) {
    if (!this.retentionDays) return 0;
    const cutoff = now - this.retentionDays * 86_400_000;
    let removed = 0;
    for (const type of RUNTIME_TYPES) {
      const arr = this.records.get(type);
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const kept = arr.filter((r) => typeof r.ts !== 'number' || r.ts >= cutoff);
      if (kept.length !== arr.length) {
        this.records.set(type, kept);
        removed += arr.length - kept.length;
        this._storageDirty = true;
        this._kvDirty.add('rec:' + type);
      }
    }
    return removed;
  }

  /**
   * 分页查询记录。
   * @param {string} type RECORD_TYPES 之一，或 'all'（跨类型合并：
   *        每条附带 type 字段，按全局 id 倒序即时间倒序，admin 硬记录一并展示）
   */
  listRecords(type, offset = 0, limit = 50) {
    if (type === 'all') {
      const merged = [];
      for (const t of RECORD_TYPES) {
        for (const r of this.records.get(t) || []) merged.push({ ...r, type: t });
      }
      merged.sort((a, b) => b.id - a.id);
      return {
        total: merged.length,
        offset,
        limit,
        items: merged.slice(offset, offset + limit),
      };
    }
    if (!RECORD_TYPES.includes(type)) return { total: 0, items: [] };
    const arr = this.records.get(type) || [];
    const items = arr.slice().reverse(); // 最新在前
    return {
      total: items.length,
      offset,
      limit,
      items: items.slice(offset, offset + limit),
    };
  }

  /**
   * 删除记录（单个/批量/清空）。admin 类记录不可通过管理页删除（硬审计）。
   * type='all' 时按 id 跨类型删除（ids='all' 清空全部六类数据记录），admin 永不删除。
   */
  deleteRecords(type, ids) {
    if (ids !== 'all' && (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id) || id <= 0))) {
      return { ok: false, error: 'bad_ids' };
    }
    if (type === 'all') {
      let removed = 0;
      if (ids === 'all') {
        for (const t of RUNTIME_TYPES) {
          const arr = this.records.get(t);
          removed += arr.length;
          arr.length = 0;
          this._recOperation(t, 'all');
          this._touch('rec:' + t);
        }
        return { ok: true, removed };
      }
      const wanted = new Set((ids || []).map(Number));
      for (const t of RUNTIME_TYPES) {
        const arr = this.records.get(t);
        let changed = false;
        for (let i = arr.length - 1; i >= 0; i--) {
          if (wanted.has(arr[i].id)) {
            this._recOperation(t, [arr[i].id]);
            arr.splice(i, 1);
            removed += 1;
            changed = true;
          }
        }
        if (changed) this._touch('rec:' + t);
      }
      return { ok: true, removed };
    }
    if (!RECORD_TYPES.includes(type)) return { ok: false, error: 'bad_type' };
    if (type === 'admin') return { ok: false, error: 'admin_audit_immutable' };
    const arr = this.records.get(type);
    if (ids === 'all') {
      const n = arr.length;
      arr.length = 0;
      this._recOperation(type, 'all');
      this._touch('rec:' + type);
      return { ok: true, removed: n };
    }
    const wanted = new Set(ids);
    const before = arr.length;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (wanted.has(arr[i].id)) {
        this._recOperation(type, [arr[i].id]);
        arr.splice(i, 1);
      }
    }
    const removed = before - arr.length;
    if (removed > 0) this._touch('rec:' + type);
    return { ok: true, removed };
  }

  /** 运行时记录配置（管理页开关 + 上限） */
  getConfig() {
    return {
      types: this.config,
      adminAudit: this.adminAudit,           // 只读展示
      adminAuditLimit: this.adminAuditLimit, // 只读展示
      kvEnabled: !!this.kv,
      flushMs: this.flushMs,
      blacklistLimit: this.blacklistLimit,
      counts: this._counts(),
    };
  }

  setConfig(types) {
    if (!types || typeof types !== 'object' || Array.isArray(types)) return { ok: false, error: 'types required' };
    for (const t of RUNTIME_TYPES) {
      const c = types[t];
      if (c === undefined) continue;
      if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, error: `bad_config:${t}` };
      if (c.on !== undefined && typeof c.on !== 'boolean') return { ok: false, error: `bad_on:${t}` };
      if (c.limit !== undefined && (!Number.isInteger(c.limit) || c.limit <= 0)) {
        return { ok: false, error: `bad_limit:${t}` };
      }
    }
    let estimatedBytes = this.adminAuditLimit * 256;
    for (const t of RUNTIME_TYPES) {
      const requested = types[t] && types[t].limit !== undefined
        ? Math.min(10_000, types[t].limit)
        : this.config[t].limit;
      estimatedBytes += requested * 256;
    }
    if (estimatedBytes > 4 * 1024 * 1024) return { ok: false, error: 'limits_too_large' };
    for (const t of RUNTIME_TYPES) {
      const c = types[t];
      if (!c) continue;
      const cur = this.config[t];
      if (c.on !== undefined) cur.on = c.on;
      if (c.limit !== undefined) cur.limit = Math.min(10_000, c.limit);
      const arr = this.records.get(t);
      if (arr.length > cur.limit) {
        arr.splice(0, arr.length - cur.limit);
        this._kvDirty.add('rec:' + t);
      }
    }
    this._storageDirty = true;
    return { ok: true, types: this.config };
  }

  _counts() {
    const counts = {};
    let total = 0;
    for (const t of RECORD_TYPES) {
      counts[t] = this.records.get(t).length;
      total += counts[t];
    }
    counts._total = total;
    return counts;
  }

  // -------------------------------------------------------------------
  // 黑名单（分四类，每类一条 KV 键）
  // -------------------------------------------------------------------

  _globalPendingCount() {
    let count = 0;
    for (const state of this._globalBlState.values()) count += state.adds.size + state.removes.size;
    return count;
  }

  _globalValueTracked(cat, value) {
    const state = this._globalBlState.get(cat);
    return !!(state && (state.adds.has(String(value)) || state.removes.has(String(value))));
  }

  /** 协调器持续故障时也要有界；满额只拒绝“新值”，不静默丢弃待同步的解封操作。 */
  _globalPendingFull(cat, value) {
    if (!this.globalWriter || this._globalValueTracked(cat, value)) return false;
    return this._globalPendingCount() >= this.blacklistLimit * 8;
  }

  _queueGlobalOp(operation) {
    if (!this.globalWriter) return;
    const cat = String(operation.cat || '');
    if (!BLACKLIST_CATS.includes(cat)) return;
    let state = this._globalBlState.get(cat);
    if (operation.op === 'clear') {
      state = {
        clear: true, adds: new Map(), removes: new Set(),
        admin: state?.admin === true || operation.origin === 'admin',
      };
    } else {
      if (!state) state = { clear: false, adds: new Map(), removes: new Set(), admin: false };
      state.admin = state.admin || operation.origin === 'admin';
      if (operation.op === 'add') {
        const value = String(operation.entry.value);
        state.adds.set(value, { ...operation.entry });
        state.removes.delete(value);
        // 容量淘汰的值不再回灌全局；待新增集合因此不会超过本地各类上限。
        const local = new Set(this.blacklist.get(cat).map((entry) => String(entry.value)));
        for (const pending of state.adds.keys()) {
          if (!local.has(pending)) state.adds.delete(pending);
        }
      } else if (operation.op === 'remove') {
        const value = String(operation.value);
        state.removes.add(value);
        state.adds.delete(value);
      } else {
        return;
      }
    }
    this._globalBlState.set(cat, state);

    // 每次实际入队推进代次；发送期间新增的操作不会被旧批次成功回包清掉。
    const t = Date.now();
    if (t - (this._lastGlobalOpAt || 0) >= GLOBAL_BL_FLUSH_MAX_MS) {
      this._globalFlushInterval = GLOBAL_BL_FLUSH_MS;
    }
    this._lastGlobalOpAt = t;
    this._globalFlushGen += 1;

    // 每类压缩为 clear + 最新新增集合 + 待解封集合，最多 3 个操作。
    const operations = [];
    for (const [key, pending] of this._globalBlState) {
      if (pending.clear) operations.push({ op: 'clear', cat: key });
      if (pending.adds.size) {
        operations.push({ op: 'merge', cat: key, entries: [...pending.adds.values()] });
      }
      if (pending.removes.size) {
        operations.push({ op: 'remove', cat: key, values: [...pending.removes] });
      }
    }
    this._globalBlOps = operations;
  }

  _blOperation(cat, value, operation) {
    if (!this.blDegraded && !this._storageReadFailed) return;
    const ops = this._degradedBlOps.get(cat) || { clear: false, values: new Map() };
    ops.values.set(String(value), operation);
    this._degradedBlOps.set(cat, ops);
  }

  _recOperation(type, ids = null) {
    if (!this.blDegraded && !this._storageReadFailed) return;
    const ops = this._degradedRecOps.get(type) || { clear: false, ids: new Set() };
    if (ids === 'all') { ops.clear = true; ops.ids.clear(); }
    else for (const id of ids || []) ops.ids.add(Number(id));
    this._degradedRecOps.set(type, ops);
  }

  blacklistAdd(cat, value, extra = {}) {
    if (!BLACKLIST_CATS.includes(cat)) return { ok: false, error: 'bad_cat' };
    const v = normValue(cat, value);
    if (cat === 'peer') {
      if (!Number.isInteger(v) || v <= 0) return { ok: false, error: 'bad_value' };
    } else if (!v) {
      return { ok: false, error: 'bad_value' };
    }
    if (this._globalPendingFull(cat, v)) {
      return { ok: false, error: 'global_pending_full', pendingGlobal: true };
    }
    const arr = this.blacklist.get(cat);
    const existing = arr.find((e) => e.value === v);
    if (existing) { // 已在黑名单：刷新时间/原因
      existing.ts = Date.now();
      if (extra.reason) existing.reason = String(extra.reason);
      this._blOperation(cat, v, 'add');
      this._queueGlobalOp({ op: 'add', cat, entry: { ...existing }, origin: extra.origin });
      this._touch('bl:' + cat);
      return { ok: true, existed: true, id: existing.id, pendingGlobal: !!this.globalWriter };
    }
    this.seq += 1;
    const entry = {
      id: this.seq,
      value: v,
      ts: Date.now(),
      reason: String(extra.reason || ''),
      // peer 封禁始终全局；sourceGroup 仅说明来源，不参与匹配作用域。
      ...(extra.sourceGroup != null || extra.groupKey != null ? { sourceGroup: String(extra.sourceGroup ?? extra.groupKey) } : {}),
      ...(extra.networkName != null ? { networkName: extra.networkName } : {}),
    };
    arr.push(entry);
    if (arr.length > this.blacklistLimit) {
      const evicted = arr.length - this.blacklistLimit;
      arr.splice(0, evicted);
      if (this.counters) this.counters.blacklistEvicted = (this.counters.blacklistEvicted || 0) + evicted;
      this.log.warn(`blacklist capacity eviction: cat=${cat} count=${evicted} limit=${this.blacklistLimit}`);
    }
    this._blOperation(cat, v, 'add');
    this._queueGlobalOp({ op: 'add', cat, entry: { ...entry }, origin: extra.origin });
    this._touch('bl:' + cat);
    return { ok: true, existed: false, id: entry.id, pendingGlobal: !!this.globalWriter };
  }

  blacklistRemove(cat, ids, extra = {}) {
    if (!BLACKLIST_CATS.includes(cat)) return { ok: false, error: 'bad_cat' };
    if (ids !== 'all' && (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id) || id <= 0))) {
      return { ok: false, error: 'bad_ids' };
    }
    const arr = this.blacklist.get(cat);
    if (ids === 'all') {
      const n = arr.length;
      const values = arr.map((e) => String(e.value));
      arr.length = 0;
      if (this.blDegraded || this._storageReadFailed) {
        this._degradedBlOps.set(cat, { clear: true, values: new Map() });
      }
      this._queueGlobalOp({ op: 'clear', cat, origin: extra.origin });
      if (n > 0) this._touch('bl:' + cat);
      return { ok: true, removed: n, values, pendingGlobal: !!this.globalWriter };
    }
    const wanted = new Set(ids);
    if (this.globalWriter) {
      const fresh = new Set();
      for (const entry of arr) {
        const value = String(entry.value);
        if (wanted.has(entry.id) && !this._globalValueTracked(cat, value)) fresh.add(value);
      }
      if (this._globalPendingCount() + fresh.size > this.blacklistLimit * 8) {
        return { ok: false, error: 'global_pending_full', pendingGlobal: true };
      }
    }
    const before = arr.length;
    const values = [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (wanted.has(arr[i].id)) {
        const value = String(arr[i].value);
        values.push(value);
        this._blOperation(cat, value, 'remove');
        this._queueGlobalOp({ op: 'remove', cat, value, origin: extra.origin });
        arr.splice(i, 1);
      }
    }
    const removed = before - arr.length;
    if (removed > 0) this._touch('bl:' + cat);
    return { ok: true, removed, values, pendingGlobal: !!this.globalWriter };
  }

  blacklistHas(cat, value) {
    const v = normValue(cat, value);
    return (this.blacklist.get(cat) || []).some((e) => e.value === v);
  }

  listBlacklist(cat, offset = 0, limit = 50) {
    if (!BLACKLIST_CATS.includes(cat)) return { total: 0, items: [] };
    const items = (this.blacklist.get(cat) || []).slice().reverse();
    return { total: items.length, offset, limit, items: items.slice(offset, offset + limit) };
  }

  blacklistCounts() {
    const counts = {};
    let total = 0;
    for (const c of BLACKLIST_CATS) {
      counts[c] = this.blacklist.get(c).length;
      total += counts[c];
    }
    counts._total = total;
    return counts;
  }

  /** 控制端全量镜像整体替换；调用方保证本地没有待同步操作。绝不排队或写 KV。 */
  applyGlobalBlacklistState(version, arrays) {
    const v = Number(version);
    if (!Number.isInteger(v) || v < 0 || !arrays || typeof arrays !== 'object') return false;
    for (const cat of BLACKLIST_CATS) if (!Array.isArray(arrays[cat])) return false;
    for (const cat of BLACKLIST_CATS) {
      const rows = [];
      for (const row of arrays[cat].slice(-this.blacklistLimit)) {
        if (!row || typeof row !== 'object') continue;
        const value = normValue(cat, row.value);
        if ((cat === 'peer' && (!Number.isInteger(value) || value <= 0)) || (cat !== 'peer' && !value)) continue;
        const copy = { ...row, value };
        copy.id = Number(row.id) || 0;
        copy.ts = Number(row.ts) || 0;
        rows.push(copy);
        this.seq = Math.max(this.seq, copy.id);
      }
      this.blacklist.set(cat, rows);
    }
    this.blVersion = v;
    this._storageDirty = true;
    return true;
  }

  _applyMirrorEntry(cat, entry) {
    if (!BLACKLIST_CATS.includes(cat) || !entry || entry.value === undefined) return;
    const value = normValue(cat, entry.value);
    if ((cat === 'peer' && (!Number.isInteger(value) || value <= 0)) || (cat !== 'peer' && !value)) return;
    const arr = this.blacklist.get(cat);
    const copy = { ...entry, value, id: Number(entry.id) || 0, ts: Number(entry.ts) || Date.now() };
    if (!(copy.id > 0)) copy.id = ++this.seq;
    this.seq = Math.max(this.seq, copy.id);
    const index = arr.findIndex((row) => row.value === value);
    if (index >= 0) arr[index] = copy;
    else arr.push(copy);
    if (arr.length > this.blacklistLimit) arr.splice(0, arr.length - this.blacklistLimit);
  }

  /** 控制端管理操作加速推送：只应用权威操作与版本，不产生任何回写操作。 */
  applyGlobalOps(version, operations) {
    const v = Number(version);
    if (!Number.isInteger(v) || v < 0 || !Array.isArray(operations)) return false;
    if (this.blVersion !== null && v <= this.blVersion) return false;
    for (const operation of operations.slice(0, 8192)) {
      const cat = String(operation.cat || '');
      if (!BLACKLIST_CATS.includes(cat)) continue;
      if (operation.op === 'merge' && Array.isArray(operation.entries)) {
        for (const entry of operation.entries.slice(0, this.blacklistLimit)) this._applyMirrorEntry(cat, entry);
      } else if (operation.op === 'add') {
        this._applyMirrorEntry(cat, operation.entry);
      } else if (operation.op === 'remove') {
        const values = new Set((Array.isArray(operation.values) ? operation.values : [operation.value]).map(String));
        const arr = this.blacklist.get(cat);
        for (let i = arr.length - 1; i >= 0; i -= 1) {
          if (values.has(String(arr[i].value))) arr.splice(i, 1);
        }
      } else if (operation.op === 'clear') {
        this.blacklist.get(cat).length = 0;
      }
    }
    this.blVersion = v;
    this._storageDirty = true;
    return true;
  }

  /**
   * v1.7 C5：黑名单降级恢复——init 时 KV 恢复失败（配额/异常）后由 room alarm
   * 按 60s 节流调用本方法重试，成功即清除降态。与内存已有条目按 value 合并
   * （降级窗口内管理端新增不丢失），恢复出的条目由下一轮 flush 回写 DO storage。
   * @returns {boolean} 是否成功完成一次恢复尝试（无异常即 true，含无数据可恢复）
   */
  async reloadBlacklists() {
    if (!this.blDegraded) return false;
    const memoryBlacklist = new Map(Array.from(this.blacklist, ([cat, rows]) => [cat, rows.slice()]));
    const memoryRecords = new Map(Array.from(this.records, ([type, rows]) => [type, rows.slice()]));
    const degradedSeq = this.seq;
    let saved = null;
    if (this._storageReadFailed) {
      try {
        saved = await this.storage.get(STATE_KEY);
        this._storageReadFailed = false;
        if (saved) this._loadSnapshot(saved); // storage 成功时它是权威基线，禁止旧 KV 覆盖
      } catch (e) {
        this.log.warn(`audit storage retry failed: ${e.message}`);
        return false;
      }
    }
    if (!this.kv && !saved) return false;
    try {
      const migrationDone = this.kv ? await this.kv.get(AUDIT_MIGRATION_KEY, 'json') === true : true;
      for (const cat of BLACKLIST_CATS) {
        let restored;
        if (saved) restored = Array.isArray(saved.blacklist?.[cat]) ? saved.blacklist[cat] : [];
        else {
          let value = await this.kv.get(this._kvKey('bl:' + cat), 'json');
          if (value === null && !migrationDone) value = await this.kv.get(LEGACY_KV_PREFIX + 'bl:' + cat, 'json');
          if (value !== null && !Array.isArray(value)) throw new Error(`invalid bl shape: ${cat}`);
          restored = value || [];
        }
        const ops = this._degradedBlOps.get(cat) || { clear: false, values: new Map() };
        const memory = memoryBlacklist.get(cat) || [];
        let merged;
        if (ops.clear) {
          merged = memory.filter((row) => ops.values.get(String(row.value)) === 'add');
        } else {
          merged = restored.slice();
          const have = new Set(merged.map((row) => String(row.value)));
          for (const row of memory) {
            if (!have.has(String(row.value))) { merged.push(row); have.add(String(row.value)); }
          }
          merged = merged.filter((row) => ops.values.get(String(row.value)) !== 'remove');
        }
        this.blacklist.set(cat, merged);
        this._kvDirty.add('bl:' + cat);
      }
      for (const type of RECORD_TYPES) {
        let restored;
        if (saved) restored = Array.isArray(saved.records?.[type]) ? saved.records[type] : [];
        else {
          let value = await this.kv.get(this._kvKey('rec:' + type), 'json');
          if (value === null && !migrationDone) {
            value = await this.kv.get(KV_PREFIX + 'rec:' + type, 'json');
            if (value === null) value = await this.kv.get(LEGACY_KV_PREFIX + 'rec:' + type, 'json');
          }
          if (value !== null && !Array.isArray(value)) throw new Error(`invalid rec shape: ${type}`);
          restored = value || [];
        }
        const ops = this._degradedRecOps.get(type) || { clear: false, ids: new Set() };
        const memory = memoryRecords.get(type) || [];
        let merged;
        if (ops.clear) {
          merged = memory.slice();
        } else {
          // 降级窗口的新记录与权威历史按 id 求并集；高水位 seq 防止新 id 与历史冲突。
          const byId = new Map();
          for (const row of restored) byId.set(Number(row.id), row);
          for (const row of memory) byId.set(Number(row.id), row);
          merged = Array.from(byId.values()).sort((a, b) => Number(a.id) - Number(b.id));
        }
        if (ops.ids.size) merged = merged.filter((row) => !ops.ids.has(Number(row.id)));
        const limit = type === 'admin' ? this.adminAuditLimit : this.config[type].limit;
        this.records.set(type, merged.slice(-limit));
        this._kvDirty.add('rec:' + type);
      }
      this.seq = Math.max(this.seq, degradedSeq, Number(saved?.seq) || 0);
      for (const rows of this.records.values()) for (const row of rows) this.seq = Math.max(this.seq, Number(row.id) || 0);
      for (const rows of this.blacklist.values()) for (const row of rows) this.seq = Math.max(this.seq, Number(row.id) || 0);
      this._storageDirty = true;
      this.blDegraded = false;
      if (!migrationDone && this.kv) {
        try { await this.kv.put(AUDIT_MIGRATION_KEY, 'true'); this.kvBudget.used += 1; }
        catch (e) { this.kvBudget.used += 1; this.log.warn(`audit migration marker write failed: ${e.message}`); }
      }
      await this._restoreShedFlags();
      this.log.info('audit restore recovered without reviving degraded-window deletions');
      return true;
    } catch (e) {
      this.log.warn(`audit reload failed: ${e.message}`);
      return false;
    }
  }

  /**
   * 接入拦截判定：IP（连接建立即拦）/ peerId / 网络名（分组与摘要两类）。
   * digest 类 v1.4.2 起支持「网络名:摘要」完整粒度（删分组/删摘要注册时写入），
   * 同时回退匹配纯网络名（存量数据与管理端手工拉黑）。
   * @param {{ip?:string, peerId?:number, networkName?:string, digestHex?:string}} q
   * @returns {{blocked:boolean, cat?:string, value?:string|number}}
   */
  checkAccess({ ip, peerId, networkName, digestHex }) {
    if (ip && this.blacklistHas('socket', ip)) return { blocked: true, cat: 'socket', value: ip };
    if (peerId != null && this.blacklistHas('peer', peerId)) {
      return { blocked: true, cat: 'peer', value: peerId };
    }
    if (networkName) {
      // digest 类：先匹配完整「网络名:摘要」（新粒度），回退纯网络名（存量/手工）
      const full = digestHex ? `${networkName}:${digestHex}` : null;
      const digestHit = (full && this.blacklistHas('digest', full))
        ? full
        : (this.blacklistHas('digest', networkName) ? networkName : null);
      if (digestHit) {
        return { blocked: true, cat: 'digest', value: digestHit };
      }
      if (this.blacklistHas('group', networkName)) {
        return { blocked: true, cat: 'group', value: networkName };
      }
    }
    return { blocked: false };
  }

  // -------------------------------------------------------------------
  // 管理端审计（登录 / 操作）
  // -------------------------------------------------------------------

  /**
   * 管理端已鉴权请求入口：登录去重记录 + 操作明细记录。
   * v1.3.0 起"查看"（view）不再产生记录——管理页 10s 自动刷新会持续刷屏，
   * 且每条都会产生 DO storage/KV 写入；查看类请求仅触发登录去重判定。
   */
  adminTouch(ip, kind, detail) {
    const now = Date.now();
    const lastLogin = this._lastLoginByIp.get(ip) || 0;
    if (now - lastLogin > LOGIN_DEDUP_MS) {
      if (!this._lastLoginByIp.has(ip) && this._lastLoginByIp.size >= 512) {
        this._lastLoginByIp.delete(this._lastLoginByIp.keys().next().value);
      }
      this._lastLoginByIp.set(ip, now);
      this.record('admin', { event: 'login', ip });
    }
    if (kind === 'view') return; // 查看不记录（v1.3.0）
    this.record('admin', { event: kind || 'op', ip, ...(detail || {}) });
  }

  // -------------------------------------------------------------------

  _touch(kvKey) {
    this._storageDirty = true;
    this._kvDirty.add(kvKey);
  }
}
