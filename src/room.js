/**
 * RelayRoom —— 承载 EasyTier WebSocket 中继的 Durable Object。
 *
 * 核心设计（针对旧实现的修复）：
 * 1. WebSocket Hibernation API：acceptWebSocket + alarm 清扫，全程无 setInterval。
 *    DO 可在无事件时休眠，时长计费趋近于零；这是 teleseon/icesoulhanxi 未做到的
 *    （teleseon 用 setInterval 心跳导致 DO 永不休眠）。
 * 2. 幽灵节点三重防线：
 *    a) 握手超时：连接后 HANDSHAKE_TIMEOUT_MS 内未完成握手 -> 关闭；
 *    b) 空闲超时：PEER_IDLE_TIMEOUT_MS（> 客户端最大 ping 间隔 32s）无任何消息 -> 关闭；
 *    c) 主动探活：空闲超过 SERVER_PING_IDLE_MS 时服务端发 Ping，半开连接会因
 *       写失败触发 close 事件而被立即清理（比等超时快得多）。
 * 3. 同 peerId 重连：旧连接被新连接顶替时立即关闭旧连接（4000）。
 * 4. lastSeen 双通道：运行时内存值（权威）+ 节流 attachment 同步兜底，
 *    休眠唤醒后仍能正确判定空闲；未调用平台 auto-timestamp API。
 * 5. 房间状态（peer 信息、摘要注册表、服务端身份）持久化到 DO storage，
 *    休眠/重启后路由信息立即恢复。
 */
import {
  PacketType, HeaderFlags, MAX_FORWARD_COUNTER, MAGIC, VERSION,
  SERVER_FEATURES,
  ROUTE_INFO_TTL_MS, ROUTE_INFO_UNREACHABLE_MS, GROUP_AUTO_DELETE_MS,
  MAX_SYNC_ITEMS, MAX_ROUTE_INFO_BYTES, MAX_ROUTES_PER_GROUP, MAX_DIRECT_PEERS_REPORT,
  PEER_CENTER_MAX_TOTAL,
  FULL_RESYNC_COOLDOWN_MS, MAX_NETWORK_NAME_BYTES, WS_CLOSE, KV_WRITE_DAILY_BUDGET,
  ROUTE_SYNC_BURST_BYTES, ROUTE_SYNC_RATE_BYTES_PER_SEC,
  FREE_DAILY_REQUESTS,
  RPC_MERGER_TTL_MS,
  SHED_ACTIVATE_RATIO, SHED_RESUME_RATIO, SHED_CHECK_MS,
  AUTO_BLACKLIST_KILLS, AUTO_BLACKLIST_WINDOW_MS, AUTO_BLACKLIST_WINDOW_MAX_IPS,
  ROOM_HEADER_INTERNAL, GLOBAL_CONTROL_ROOM_ID,
} from './constants.js';
import { parseHeader, buildPacket, bumpForward, payloadOf } from './packet.js';
import { PeerManager, resolveGroupKey } from './peer_manager.js';
import { AuditStore, utcDayStamp } from './audit.js';
import {
  protoTypes, buildRpcRequest, encodeRoutePush, handleRpcRequest, handleRpcResponse,
} from './rpc.js';
import { toU64Long, randomU64Long } from './proto.js';
import { bytesToHex, randomBytes } from './siphash.js';

const WS_OPEN = 1;
const STATE_KEY = 'room_state';
/** v1.7 D5：kill 日计数持久化键（UTC 日重置，挂 flush/alarm 节奏） */
const KILLS_KEY = 'kills_today';
/** v1.7 A5：自计数持久化键（UTC 日重置）；v1.7.1 修复起所有模式都落盘（DO 计费口径估算的权威来源） */
const SELF_COUNT_KEY = 'self_count';
/** v1.7.1 修复：自计数落盘节流（alarm 内 ≥60s 一次，控制 DO SQLite 行写入量） */
const SELF_COUNT_PERSIST_MS = 60_000;
const BOOT_KEY = 'room_boot';
/** 多房间控制实例：最近一次手动清除时刻（房间镜像据此复位自计数；重启后仍可补发） */
const SHED_MANUAL_CLEAR_KEY = 'shed_manual_clear';
const ATTACH_SYNC_INTERVAL_MS = 5000;
const RETRY_AFTER_SEC = '60'; // 403/429 响应建议客户端退避时长（秒）

// 账号级真实额度（v1.6.0 A6）：GraphQL Analytics API 查询结果的 DO storage 缓存
// v1.7.1 修复：缓存键升级 v2——旧版 quota_cache 可能缓存了
// doRequests=null/doOk=false 的 analytics 失败形状；升级后若复用会让额度卡
// 在 TTL 内继续显示“DO 不可用”，与同页自计数估算矛盾。旧键自然废弃。
const QUOTA_CACHE_KEY = 'quota_cache_v2';
const QUOTA_CACHE_MS = 5 * 60_000;   // 成功结果缓存 5 分钟（防管理页 30s 自动刷新打爆 API）
const QUOTA_FAIL_CACHE_MS = 60_000;  // 失败结果缓存 1 分钟（避免高频重试）
// v1.7.1 修复：FREE_DAILY_REQUESTS 移至 constants.js（Workers/DO 双墙各 100k/天），
// 供本模块与 Worker 边缘层独立 shed 检查共用。

// Analytics Engine 趋势（v1.6.0 A5/D2）：打点与查询结果的缓存
const AE_DOT_INTERVAL_MS = 60_000;   // 每 ≥60s 一个数据点（空闲退避时随 alarm 变稀疏）
const TRENDS_CACHE_MS = 5 * 60_000;  // AE SQL 查询结果缓存
const TRENDS_BUCKET_SEC = { '24h': 900, '7d': 3600 }; // 24h→15min 桶（96 点）、7d→1h 桶（168 点）

function str(env, key, def) {
  const v = env && env[key];
  return v === undefined || v === null || v === '' ? def : String(v);
}

/** 无额外分配地计算 UTF-8 字节数；BYTES 防线与文本帧计量共用同一口径。 */
export function utf8ByteLength(value) {
  const s = String(value ?? '');
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length
      && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Worker 与 DO 共用的 WebSocket 路径规范化：trim、补前导 /、去尾部 /。 */
export function normalizeWsPath(value) {
  if (!value) return '';
  let path = String(value).trim();
  if (!path) return '';
  if (!path.startsWith('/')) path = '/' + path;
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

/** 房间名事实校验：安全 ASCII、≤128 UTF-8 字节、非保留控制实例名；非法返回空串。 */
function validRoomId(value) {
  const s = String(value ?? '').trim();
  return s && /^[A-Za-z0-9._-]+$/.test(s) && utf8ByteLength(s) <= 128 && s !== GLOBAL_CONTROL_ROOM_ID ? s : '';
}

/**
 * 房间 id 解析（v1.7 A3 自 index.js 收口到本模块：审计 KV 键房间段与 DO 命名
 * 必须同源——单一事实源在 room.js，Worker 入口 import 复用，零循环依赖）。
 * 优先级：Header > Query 参数 > env 默认值。
 * v1.7 复核修复：统一 trim + 长度上限（KV 键 512 字节约束）——空/超长/纯空白
 * 值回落默认，避免「Worker 用 ' ' 建 DO、审计段却归一成 global」的错位。
 */
export function resolveRoomIdEx(request, url, env) {
  const pick = validRoomId;
  const headerName = str(env, 'ROOM_HEADER', '');
  const queryName = str(env, 'ROOM_QUERY', '');
  const dynamic = !!(headerName || queryName);
  if (queryName.toLowerCase() === 'token' || headerName.toLowerCase() === ROOM_HEADER_INTERNAL) {
    return { room: '', reason: 'invalid' };
  }
  const fallback = pick(str(env, 'ROOM_ID', 'global')) || 'global';
  if (!dynamic) return { room: fallback, reason: '' };

  // 动态分片必须显式限定有限租户集合；缺失/超大白名单时 fail-closed，绝不把
  // 公网输入直接交给 idFromName，也绝不悄悄并入默认房间造成租户串数据。
  const allowed = new Set(str(env, 'ROOM_ALLOWLIST', '').split(',')
    .map((v) => pick(v)).filter(Boolean));
  if (allowed.size === 0 || allowed.size > 128) return { room: '', reason: 'invalid' };
  if (headerName) {
    const raw = request.headers.get(headerName);
    if (raw != null && String(raw).trim()) {
      const value = pick(raw);
      return value && allowed.has(value)
        ? { room: value, reason: '' }
        : { room: '', reason: 'invalid' };
    }
  }
  if (queryName) {
    const raw = url.searchParams.get(queryName);
    if (raw != null && String(raw).trim()) {
      const value = pick(raw);
      return value && allowed.has(value)
        ? { room: value, reason: '' }
        : { room: '', reason: 'invalid' };
    }
  }
  // 区分“调用方未选房间”与“显式房间非法”：前者可给管理端可操作的 400 提示。
  return allowed.has(fallback)
    ? { room: fallback, reason: '' }
    : { room: '', reason: 'absent' };
}

export function resolveRoomId(request, url, env) {
  return resolveRoomIdEx(request, url, env).room;
}

function bool(env, key, def) {
  const v = str(env, key, def ? '1' : '0');
  return v === '1' || v === 'true' || v === 'yes';
}

function int(env, key, def) {
  const v = Number(str(env, key, String(def)));
  return Number.isFinite(v) && v > 0 ? v : def;
}

/** 同 int，但允许 0（用于"0=禁用"类配置） */
function intOrZero(env, key, def) {
  const raw = str(env, key, '');
  if (raw === '') return def;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : def;
}

export function buildConfig(env) {
  // 启动期可感知的问题（如配置项解析失败）：由 RelayRoom 构造器在 logger 就绪后逐条 warn
  const warnings = [];
  let networkSecrets = null;
  let networkSecretsError = '';
  const raw = str(env, 'NETWORK_SECRETS', '');
  if (raw) {
    try {
      networkSecrets = JSON.parse(raw);
      if (!networkSecrets || typeof networkSecrets !== 'object' || Array.isArray(networkSecrets)) {
        networkSecrets = null;
        networkSecretsError = 'NETWORK_SECRETS 不是 JSON 对象';
        warnings.push('NETWORK_SECRETS 不是 JSON 对象：为防安全配置失效，所有握手将被拒绝');
      }
    } catch {
      networkSecrets = null;
      networkSecretsError = 'NETWORK_SECRETS 不是合法 JSON';
      warnings.push('NETWORK_SECRETS 不是合法 JSON：为防安全配置失效，所有握手将被拒绝');
    }
  }
  // 趋势 SQL 的 AE 数据集名（须与 [[analytics_engine_datasets]] 的 dataset 一致；
  // AE 绑定无法在运行时读取自身 dataset 名，wrangler 未写 dataset 时默认取 Worker 名）。
  // 仅允许字母数字与 - _，非法值回退默认，防止拼坏 SQL
  const aeDataset = /^[A-Za-z0-9_-]+$/.test(str(env, 'AE_DATASET', ''))
    ? str(env, 'AE_DATASET', '')
    : 'easytier-cf-relay';
  return {
    serverPeerId: int(env, 'SERVER_PEER_ID', 10000001) >>> 0,
    serverNetworkName: str(env, 'SERVER_NETWORK_NAME', 'public_server'),
    serverHostname: str(env, 'SERVER_HOSTNAME', 'easytier-cf-relay'),
    serverVersionStr: str(env, 'SERVER_VERSION_STR', 'easytier-cf-relay/1.7.1'),
    // 房间 id 的 env 级默认（v1.7 A3）：DO 命名由 index.js resolveRoomId 解析
    // （Header > Query > 此值）；本值还决定审计 KV 键的房间段。未分片部署恒为
    // 'global'（ROOM_HEADER/QUERY 未配置时 resolveRoomId 也落到此值，两处同源）。
    roomId: str(env, 'ROOM_ID', 'global'),
    wsPaths: str(env, 'WS_PATHS', '').split(',').map(normalizeWsPath).filter(Boolean),
    avoidRelayData: bool(env, 'AVOID_RELAY_DATA', true),
    relayData: bool(env, 'RELAY_DATA', true),
    maxPeersPerRoom: int(env, 'MAX_PEERS_PER_ROOM', 64),
    // 单 IP 并发连接上限（v1.4.1）：防单 IP 用普通握手占满房间（0 = 关闭）。
    // 仅 DO 升级层权威检查（边缘层无状态无法计数）；同 NAT 多节点共享出口 IP，
    // 默认 6 兼顾绝大多数场景。
    maxConnsPerIp: intOrZero(env, 'MAX_CONNS_PER_IP', 6),
    // 单连接消息速率上限（v1.5，事前限流）：每连接每秒消息数，持续超限断开
    // （4008 rate limited）。EasyTier 心跳 8s 1 个、路由同步爆发每秒数十个，
    // 默认 50 非常宽裕；0 = 关闭
    msgRateLimitPerSec: intOrZero(env, 'MSG_RATE_LIMIT_PER_SEC', 50),
    // 每分组 peer 上限（v1.5）：单个网络分组的在线节点数上限，防单网络吃满
    // 整个房间影响其它网络；0 = 不限（仅受房间总上限约束）
    maxPeersPerGroup: intOrZero(env, 'MAX_PEERS_PER_GROUP', 32),
    maxMessageBytes: int(env, 'MAX_MESSAGE_BYTES', 131072),
    handshakeTimeoutMs: int(env, 'HANDSHAKE_TIMEOUT_MS', 15000),
    peerIdleTimeoutMs: int(env, 'PEER_IDLE_TIMEOUT_MS', 75000),
    serverPingIdleMs: int(env, 'SERVER_PING_IDLE_MS', 40000),
    sweepIntervalMs: int(env, 'SWEEP_INTERVAL_MS', 15000),
    // 空闲退避（v1.4.0）：房间无连接且无脏数据时的 alarm 间隔（0 = 关闭，退回 sweepIntervalMs）
    sweepIdleIntervalMs: intOrZero(env, 'SWEEP_IDLE_INTERVAL_MS', 300_000),
    strictDigest: bool(env, 'STRICT_DIGEST', true),
    logLevel: str(env, 'LOG_LEVEL', 'info'),
    networkSecrets,
    networkSecretsError,
    // 幽灵节点老化（官方 clear_expired_peer 语义，见 constants.js 注释）
    routeInfoTtlMs: int(env, 'ROUTE_INFO_TTL_MS', ROUTE_INFO_TTL_MS),
    routeInfoUnreachableMs: int(env, 'ROUTE_INFO_UNREACHABLE_MS', ROUTE_INFO_UNREACHABLE_MS),
    // 空分组自动删除宽限（0 = 关闭）
    groupAutoDeleteMs: intOrZero(env, 'GROUP_AUTO_DELETE_MS', GROUP_AUTO_DELETE_MS),
    // ---- 资源滥用防线（语义见 constants.js；0 = 关闭该防线）----
    // 上限自洽不变量：maxRoutesPerGroup × maxRouteInfoBytes < maxMessageBytes，
    // 违反时构造函数日志 warn（合法全量推送可能被出站硬闸丢弃）。
    maxSyncItems: intOrZero(env, 'MAX_SYNC_ITEMS', MAX_SYNC_ITEMS),
    maxRouteInfoBytes: intOrZero(env, 'MAX_ROUTE_INFO_BYTES', MAX_ROUTE_INFO_BYTES),
    maxRoutesPerGroup: intOrZero(env, 'MAX_ROUTES_PER_GROUP', MAX_ROUTES_PER_GROUP),
    maxDirectPeersReport: intOrZero(env, 'MAX_DIRECT_PEERS_REPORT', MAX_DIRECT_PEERS_REPORT),
    peerCenterMaxTotal: intOrZero(env, 'PEER_CENTER_MAX_TOTAL', PEER_CENTER_MAX_TOTAL),
    fullResyncCooldownMs: intOrZero(env, 'FULL_RESYNC_COOLDOWN_MS', FULL_RESYNC_COOLDOWN_MS),
    routeSyncBurstBytes: intOrZero(env, 'ROUTE_SYNC_BURST_BYTES', ROUTE_SYNC_BURST_BYTES),
    routeSyncRateBytesPerSec: intOrZero(env, 'ROUTE_SYNC_RATE_BYTES_PER_SEC', ROUTE_SYNC_RATE_BYTES_PER_SEC),
    maxNetworkNameBytes: intOrZero(env, 'MAX_NETWORK_NAME_BYTES', MAX_NETWORK_NAME_BYTES),
    // ---- KV 审计（记录 / 黑名单）----
    recordFlushMs: int(env, 'RECORD_FLUSH_MS', 600_000),
    recordDefaultLimit: int(env, 'RECORD_DEFAULT_LIMIT', 100),
    blacklistLimit: int(env, 'BLACKLIST_LIMIT', 1000),
    adminAudit: bool(env, 'ADMIN_AUDIT', true), // 硬设置：管理端审计不可由管理页关闭
    adminAuditLimit: int(env, 'ADMIN_AUDIT_LIMIT', 200),
    // 审计数据最小化（v1.6.0 C4）：
    // - AUDIT_IP_MASK：记录内客户端 IP 打码（1.2.x.x / IPv6 前 4 组），
    //   仅影响记录展示，黑名单/踢人/边缘拦截仍用完整 IP；0 = 关闭（默认）
    auditIpMask: bool(env, 'AUDIT_IP_MASK', false),
    // - AUDIT_RETENTION_DAYS：记录留存天数，alarm 每小时清理一次过期记录
    //   （admin 硬审计豁免）；0 = 不限（默认）
    auditRetentionDays: intOrZero(env, 'AUDIT_RETENTION_DAYS', 0),
    // ---- 账号级真实额度（v1.6.0 A6，全部可选：不配置则管理页回退自观测估算）----
    cfAccountId: str(env, 'CF_ACCOUNT_ID', ''),
    // CF_API_TOKEN 必须 wrangler secret put（最小权限 Account Analytics: Read），
    // 绝不写入 toml 明文、绝不下发浏览器/日志/审计
    cfApiToken: str(env, 'CF_API_TOKEN', ''),
    cfScriptName: str(env, 'CF_SCRIPT_NAME', 'easytier-cf-relay'),
    aeDataset,
    warnings,
  };
}

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function makeLogger(level) {
  const threshold = LOG_LEVELS[level] ?? 20;
  const log = (lv, prefix, msg) => {
    if (LOG_LEVELS[lv] >= threshold) console.log(`[${prefix}] ${msg}`);
  };
  return {
    debug: (m) => log('debug', 'debug', m),
    info: (m) => log('info', 'info', m),
    warn: (m) => log('warn', 'warn', m),
    error: (m) => log('error', 'err', m),
  };
}

/**
 * 带超时的出站 fetch（额度查询 5s / AE 查询 8s / DO 维度查询 5s 共用）：
 * 超时 abort，调用方负责解析响应。v1.7.1 修复：自 RelayRoom 方法提为模块级，
 * 供导出的 fetchWorkersDailyRequests（Worker 边缘层独立 shed 检查复用）共用。
 */
async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** DO stub 调用的有界等待：超时只放弃等待，不取消底层调用；定时器必定清理。 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Workers 维度日聚合查询（v1.7.1 修复）：Worker 免费额度是账号级 HTTP 请求墙，
 * 该维度的 analytics 数字可直接作为配额用量（不存在 DO 消息 20:1 口径问题）。
 * 导出供 Worker 边缘层独立 shed 检查复用（只信 Workers 墙；DO 墙由 DO 自计数负责）。
 * @returns {Promise<{ok: boolean, requests?: number, subrequests?: number, errors?: number, error?: string, sinceIso?: string, untilIso?: string}>}
 */
export async function fetchWorkersDailyRequests(account, token, now) {
  const untilDate = new Date(now);
  const since = new Date(Date.UTC(
    untilDate.getUTCFullYear(), untilDate.getUTCMonth(), untilDate.getUTCDate()
  ));
  // Date 维度（官方示例 date_gt: "2023-05-23"）：UTC 日窗按 YYYY-MM-DD 传入
  const sinceDay = since.toISOString().slice(0, 10);
  const untilDay = untilDate.toISOString().slice(0, 10);
  // 不限 dimensions 即全维度聚合；limit 10000 避免行集被截断
  const dailyQuery = `query($account: String!, $since: Date!, $until: Date!) {
    viewer { accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptiveGroups(
        limit: 10000,
        filter: { date_geq: $since, date_leq: $until }
      ) { sum { requests subrequests errors } }
    } }
  }`;
  // v1.7.1 生产实测（2026-12-26）：`workersInvocationsAdaptiveGroups` 在 GraphQL
  // schema 中不存在（"unknown field"）——额度卡的小时桶回退一直靠它活着，而边缘
  // 独立 shed 检查此前只查日聚合，导致该防线在生产始终不可用。这里补同款回退。
  const hourlyQuery = `query($account: String!, $since: Time!, $until: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(
        limit: 1000,
        filter: { datetime_geq: $since, datetime_leq: $until },
        orderBy: [datetimeHour_ASC]
      ) { dimensions { datetimeHour } sum { requests subrequests errors } }
    } }
  }`;
  const run = async (query, variables, field) => {
    try {
      const res = await fetchWithTimeout('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      }, 5000);
      const j = await res.json();
      if (!res.ok || (j.errors && j.errors.length)) {
        const msg = (j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${res.status}`;
        return { ok: false, error: String(msg).slice(0, 200) };
      }
      const rows = j && j.data && j.data.viewer && j.data.viewer.accounts
        && j.data.viewer.accounts[0] && j.data.viewer.accounts[0][field];
      if (!Array.isArray(rows)) {
        return { ok: false, error: 'unexpected graphql shape' };
      }
      let requests = 0; let subrequests = 0; let errors = 0;
      for (const row of rows) {
        const s = (row && row.sum) || {};
        requests += Number(s.requests) || 0;
        subrequests += Number(s.subrequests) || 0;
        errors += Number(s.errors) || 0;
      }
      return {
        ok: true, requests, subrequests, errors,
        sinceIso: since.toISOString(), untilIso: untilDate.toISOString(),
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
    }
  };
  const daily = await run(dailyQuery, { account, since: sinceDay, until: untilDay }, 'workersInvocationsAdaptiveGroups');
  if (daily.ok) return daily;
  const hourly = await run(hourlyQuery, {
    account, since: since.toISOString(), until: untilDate.toISOString(),
  }, 'workersInvocationsAdaptive');
  if (hourly.ok) return hourly;
  return {
    ok: false,
    error: `${daily.error || 'daily unavailable'}; fallback: ${hourly.error || 'unavailable'}`.slice(0, 200),
  };
}

export class RelayRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.config = buildConfig(env);
    const namedRoom = String(state && state.id && state.id.name || '').trim();
    this.namedRoomId = namedRoom || '';
    this.isGlobalControl = namedRoom === GLOBAL_CONTROL_ROOM_ID;
    // 命名 DO 的身份比请求参数更接近平台事实源；Hibernation 首事件不经过 fetch 也不会错房。
    if (namedRoom && utf8ByteLength(namedRoom) <= 128) this.config.roomId = namedRoom;
    this.multiRoom = !!(str(env, 'ROOM_HEADER', '') || str(env, 'ROOM_QUERY', ''));
    this.log = makeLogger(this.config.logLevel);
    for (const w of this.config.warnings || []) this.log.warn(w);
    // 上限自洽检查（资源滥用防线，见 constants.js 注释）：仅提醒不阻断，
    // 防止运维改大条目上限后合法全量推送被出站硬闸误丢
    if (this.config.maxRoutesPerGroup > 0 && this.config.maxRouteInfoBytes > 0
        && this.config.maxRoutesPerGroup * this.config.maxRouteInfoBytes >= this.config.maxMessageBytes) {
      this.log.warn(
        `cap mismatch: MAX_ROUTES_PER_GROUP(${this.config.maxRoutesPerGroup}) x ` +
        `MAX_ROUTE_INFO_BYTES(${this.config.maxRouteInfoBytes}) >= ` +
        `MAX_MESSAGE_BYTES(${this.config.maxMessageBytes}) — 合法全量推送可能触发出站硬闸，请调小前两者或调大 MAX_MESSAGE_BYTES`
      );
    }
    this.pm = new PeerManager(this.config);
    // KV 审计：记录（每类一条 KV 键，v1.7 A3 起带房间段）+ 黑名单（每类一条 KV 键）
    this.audit = new AuditStore({
      kv: env && env.AUDIT_KV ? env.AUDIT_KV : null,
      storage: state.storage,
      flushMs: this.config.recordFlushMs,
      defaultLimit: this.config.recordDefaultLimit,
      blacklistLimit: this.config.blacklistLimit,
      adminAudit: this.config.adminAudit,
      adminAuditLimit: this.config.adminAuditLimit,
      ipMask: this.config.auditIpMask,
      retentionDays: this.config.auditRetentionDays,
      roomId: this.config.roomId,
      // 多房间：全局 shed 键由控制实例独写；其余房间只读镜像，绝不把内存态写回 KV。
      shedReadOnly: this.multiRoom && !this.isGlobalControl,
      globalWriter: this.multiRoom && !this.isGlobalControl
        ? (operations, admin) => this._writeGlobalBlacklist(operations, admin)
        : null,
      log: this.log,
    });
    this.types = protoTypes();
    this.counters = {
      msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0,
      forwards: 0, connsTotal: 0, errors: 0, forgeries: 0,
      // 黑名单拦截次数（v1.3.0：拒绝不再逐条写记录，改由计数器观测；
      // 边缘层【Worker 入口】拒绝的连接不会到达 DO，不在此计数）
      blRejected: 0,
      // 单 IP 并发上限拦截次数（v1.4.1，DO 升级层口径）
      ipLimited: 0,
      // 单连接速率限制断开次数（v1.5，DO 层口径）
      rateLimited: 0,
      // 分组节点上限拒绝次数（v1.5，DO 层口径）
      groupLimited: 0,
      // ---- 资源滥用防线计数（全部为内存计数，零写入开销）----
      // 单帧路由条目数超限整帧拒绝次数（MAX_SYNC_ITEMS，4009）
      routeFlooded: 0,
      // 单条条目超字节上限丢弃次数（MAX_ROUTE_INFO_BYTES）
      routeOversized: 0,
      // 分组条目总数超限拒绝次数（MAX_ROUTES_PER_GROUP）
      routeCapped: 0,
      // 路由变更字节预算不足而推迟广播的帧数（状态保留，由后续窗口/alarm 收敛）
      routeSyncDeferred: 0,
      // 出站单帧超过 MAX_MESSAGE_BYTES 丢弃次数（触发即说明状态被异常注入）
      outboundDropped: 0,
      // GetGlobalPeerMap 全量响应冷却拦截次数（每连接 1s 一次）
      peerMapCooled: 0,
      // 会话重置（强制全量重推）冷却拦截次数（每连接 1s 一次）
      resyncCooled: 0,
      // 摘要抢占嫌疑次数（同网络名不同摘要；记录按「网络名+IP」去重节流）
      squatSuspect: 0,
      // 落盘降级次数（超预算丢 raw / 裁剪条目）
      flushDegraded: 0,
      // ---- 额度韧性可观测（v1.7 A4/C5/D5，全部内存计数零写入开销）----
      // KV 镜像写失败次数（按失败批内键数计；配额/网络异常时增长，失败键下轮重试）
      kvWriteFailed: 0,
      // KV 写日预算跳过键次（KV_WRITE_DAILY_BUDGET=900 耗尽时按牺牲序跳低优 rec 键）
      kvWriteBudgetSkipped: 0,
      // 今日 kill 计数（DO 口径：4008 速率限流断开 + DO 层黑名单握手拒绝；
      // 边缘层 403 不经过 DO 不计数；UTC 日重置，DO storage 持久化随 DO 重启保留）
      killsToday: 0,
      // RPC 分片重组完成次数（v1.7 B9：官方客户端大 RPC 自动切片，本端收齐重组）
      rpcPieceMerged: 0,
      // RPC 分片校验拒绝/超预算/超限淘汰次数（v1.7 B9：total_pieces 越界等畸形分片流）
      rpcPieceDropped: 0,
      // 限流违规自动临时拉黑次数（v1.7 C4：观察窗触发 blacklistAdd socket 类）
      autoBlacklisted: 0,
      // 转发放行次数（v1.7 B10：from ≠ 连接身份且被声称身份非直连——官方多跳
      // 转发语义；确证伪造走 forgeries，本计数只记合法转发放行）
      forwardedFrom: 0,
      sessionCapped: 0,
      connVersionEvicted: 0,
      peerMapTruncated: 0,
      blacklistEvicted: 0,
    };
    // v1.7 D5：AuditStore 上报 KV 写失败/预算跳过到宿主计数器
    // （audit 先于 counters 构造，构造后补挂引用）
    this.audit.counters = this.counters;
    this.startedAt = Date.now();
    this.instanceId = bytesToHex(randomBytes(8)); // AE 计数器实例代次；DO 重启后必须更换
    this._dirty = false;
    this._flushTier = 0; // 0 完整 / 1 去 raw / 2 裁剪；从上次成功档位继续，避免重复失败
    this._storageFlushAt = 0;
    // v1.7 B9：RPC 分片重组在途事务表（官方 PacketMerger；经 _rpcCtx 供 rpc 层读写）
    this.rpcMerger = new Map();
    this._pendingBroadcast = new Map(); // groupKey -> Set<excludePeerId>；无 setTimeout/setInterval
    this._lastBroadcastFlushAt = 0;
    this._alarmShortenPromise = null;
    this._selfReports = new Map(); // 仅多房间保留控制实例使用：roomId -> {date,usage,at}
    // v1.7 D5：kill 日计数持久化锚点 / v1.7 C5：黑名单降级重试节流锚点
    this._killsDirty = false;
    this._killsDate = null;
    this._lastBlReloadAt = 0;
    this._lastBlRepublishAt = 0;
    this._blSyncInFlight = false;
    this._controlFetchTimeoutMs = 5000; // 仅供测试注入，不读 env
    // v1.7 A3：审计 init 惰性化锚点——audit.init()（KV 恢复读键）必须在房间段
    // 就位后执行：fetch() 先解析房间（setRoomId）再触发本 promise；
    // 构造期的 _init 不再直接 init 审计（alarm 等无请求路径的 flush 对未初始化
    // 审计是自然 no-op：_kvDirty/_storageDirty 均为空）。
    this._auditInitPromise = null;
    // v1.7 A5：额度 shed 检查锚点（15 分钟门控）+ 无凭证自计数（UTC 日重置，
    // killsToday 同款持久化三件套；多 isolate 有误差——宁误 shed，管理页可手动清除）
    this._lastShedCheckAt = 0;
    this._quotaRetryAt = 0;
    this._quotaRetries = 0;
    this._shedActivatedHere = false;
    // 多房间：控制实例记录最近手动清除时刻；房间镜像记录已应用的手动清除与最近兜底同步时刻。
    this._manualClearedAt = 0;
    this._manualClearSeen = 0;
    this._lastShedSyncAt = 0;
    this._selfCount = { date: utcDayStamp(), msgs: 0, billableMsgs: 0, conns: 0, alarms: 0, http: 0 };
    this._selfCountDirty = false;
    this._lastSelfCountPersistAt = 0;
    // v1.7 C4：限流违规观察窗（ip -> 4008 断开时间戳数组；10 分钟滑动窗，
    // DO 内存不持久化——DO 重启清窗可接受，自动拉黑本身持久于黑名单）
    this._killWindow = new Map();
    this._initPromise = this._init().catch((e) => {
      this.log.error(`init failed: ${e && e.stack || e}`);
    });
  }

  async _init() {
    // 1) 恢复休眠前已存在的 socket（attachment 带回元数据）
    for (const ws of this.state.getWebSockets()) {
      this._restoreSocket(ws);
    }
    // 2) 载入持久化状态
    try {
      const saved = await this.state.storage.get(STATE_KEY);
      if (saved) this.pm.loadPersisted(saved);
    } catch (e) {
      this.log.warn(`load state failed: ${e.message}`);
    }
    // 3) 运行时长：持久化房间创建时间（DO 休眠唤醒/重建后不重置）
    try {
      const boot = await this.state.storage.get(BOOT_KEY);
      if (boot && Number(boot.bootAt) > 0) {
        this.startedAt = Number(boot.bootAt);
      } else {
        await this.state.storage.put(BOOT_KEY, { bootAt: this.startedAt });
      }
    } catch (e) {
      this.log.warn(`load boot time failed: ${e.message}`);
    }
    // 多房间控制实例：状态视图的 changedAt 以本次启动为基线（单调），并恢复最近
    // 一次手动清除时刻——重启后的房间兜底同步仍能拿到完整视图。
    if (this.isGlobalControl) {
      this.audit._shedChangedAt = Date.now();
      try {
        this._manualClearedAt = Number(await this.state.storage.get(SHED_MANUAL_CLEAR_KEY)) || 0;
      } catch { /* 无记录按 0 起算 */ }
    }
    // 4) 审计存储初始化已惰性化（v1.7 A3）——audit.init() 由 _ensureAuditInit()
    //    在房间段就位（fetch 解析房间之后）触发；PeerManager 事件挂接不依赖它。
    // v1.7 D5：kill 日计数恢复（UTC 日重置；DO 重启不丢当日计数）
    this._killsDate = utcDayStamp();
    try {
      const k = await this.state.storage.get(KILLS_KEY);
      if (k && k.date === this._killsDate && Number(k.count) >= 0) {
        this.counters.killsToday = Number(k.count);
      }
    } catch { /* 恢复失败按 0 起算 */ }
    // v1.7 A5：自计数恢复（UTC 日重置；DO 重启不丢当日计费口径估算）。
    // v1.7.1 修复：新增 billableMsgs/http 字段，旧形状缺省按 0 兼容
    // （billableMsgs 缺失时用 msgs 兜底，宁可略高估）。
    try {
      const sc = await this.state.storage.get(SELF_COUNT_KEY);
      if (sc && sc.date === utcDayStamp()) {
        const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
        this._selfCount = {
          date: sc.date,
          msgs: num(sc.msgs),
          billableMsgs: num(sc.billableMsgs ?? sc.msgs),
          conns: num(sc.conns),
          alarms: num(sc.alarms),
          http: num(sc.http),
        };
      }
    } catch { /* 恢复失败按 0 起算 */ }
    this.pm.onEvent = (ev) => this._onPmEvent(ev);
    // 5) 确保清扫 alarm 存在
    await this._ensureAlarm();
  }

  /**
   * v1.7 A3：审计初始化（惰性、单次）——KV 恢复读键以「调用时刻的房间段」为准，
   * 因此必须在 fetch() 解析房间（audit.setRoomId）之后调用。构造期不再直接
   * init，避免分片部署（ROOM_HEADER/QUERY）在房间未知时从默认房间键恢复。
   */
  async _ensureAuditInit() {
    if (!this._auditInitPromise) {
      this._auditInitPromise = this.audit.init().catch((e) => {
        this.log.warn(`audit init failed: ${e && e.message}`);
      });
    }
    await this._auditInitPromise;
  }

  /** PeerManager 事件 → KV 审计记录 */
  _onPmEvent(ev) {
    if (!ev || !ev.kind) return;
    switch (ev.kind) {
      case 'routes-add-batch':
        // 审计记录按帧聚合（额度保护）：单帧新增条目过多时合并为一条记录，
        // 防洪泛帧挤爆 routes 记录环（100 条/类）——正常小帧仍逐条记录（route-add）
        this.audit.record('routes', {
          event: 'add-batch', groupKey: ev.groupKey, count: ev.count,
          ...(ev.reporter != null ? { reporter: ev.reporter } : {}),
        });
        break;
      case 'route-add':
        this.audit.record('routes', {
          event: 'add', groupKey: ev.groupKey, peerId: ev.peerId,
          source: ev.source, ...(ev.replaced ? { replaced: ev.replaced } : {}),
        });
        break;
      case 'route-remove':
        this.audit.record('routes', {
          event: 'remove', groupKey: ev.groupKey, peerId: ev.peerId, reason: ev.reason,
        });
        break;
      case 'group-remove':
        this.audit.record('groups', {
          event: 'delete', groupKey: ev.groupKey, networkName: ev.networkName,
          cause: ev.cause, routeInfos: ev.routeInfos,
        });
        break;
      case 'pc-report':
        this.audit.record('peercenter', { event: 'add', groupKey: ev.groupKey, peerId: ev.peerId });
        break;
      case 'pc-remove':
        this.audit.record('peercenter', {
          event: 'remove', groupKey: ev.groupKey, peerId: ev.peerId, cause: ev.cause,
        });
        break;
      case 'session-capped':
        this.counters.sessionCapped += 1;
        break;
      case 'conn-version-evicted':
        this.counters.connVersionEvicted += Number(ev.count) || 0;
        break;
      default:
        break;
    }
  }

  _controlStub() {
    if (!this.env.RELAY_ROOM) throw new Error('RELAY_ROOM binding missing');
    return this.env.RELAY_ROOM.get(this.env.RELAY_ROOM.idFromName(GLOBAL_CONTROL_ROOM_ID));
  }

  /** 多房间白名单（与 resolveRoomId 同一校验、去重；不含控制实例）。 */
  _allowlistedRooms() {
    const out = [];
    const seen = new Set();
    for (const raw of str(this.env, 'ROOM_ALLOWLIST', '').split(',')) {
      const id = validRoomId(raw);
      if (id && !seen.has(id)) { seen.add(id); out.push(id); }
    }
    return out;
  }

  _roomStub(roomId) {
    if (!this.env.RELAY_ROOM) throw new Error('RELAY_ROOM binding missing');
    return this.env.RELAY_ROOM.get(this.env.RELAY_ROOM.idFromName(roomId));
  }

  /** 控制实例的权威 shed 状态视图（仅内存，无 I/O）。 */
  _shedStateView() {
    return {
      active: this.audit.shedActive === true,
      changedAt: this.audit._shedChangedAt || 0,
      clearedAt: this.audit.shedClearedAt || 0,
      manualClearedAt: this._manualClearedAt || 0,
    };
  }

  /** 房间镜像应用控制端状态（仅内存；全局 KV 键由控制实例独写）。 */
  _applyShedState(state) {
    if (!this.multiRoom || this.isGlobalControl || !state || typeof state.active !== 'boolean') return false;
    const applied = this.audit.applyShedState(state.active, state.changedAt, state.clearedAt);
    const manual = Number(state.manualClearedAt) || 0;
    if (manual > this._manualClearSeen) {
      // 与单房间手动清除同语义：管理员明确接受风险，自计数从 0 重新累计。
      this._manualClearSeen = manual;
      this._selfCount = { date: utcDayStamp(), msgs: 0, billableMsgs: 0, conns: 0, alarms: 0, http: 0 };
      this._selfCountDirty = true;
    }
    this._shedActivatedHere = false;
    return applied;
  }

  async _pushShed(roomId, state) {
    try {
      const response = await withTimeout(this._roomStub(roomId).fetch(new Request('https://do/internal/shed/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [ROOM_HEADER_INTERNAL]: roomId },
        body: JSON.stringify(state),
      })), this._controlFetchTimeoutMs, 'shed push');
      if (response.ok) return true;
      this.log.warn(`shed state push rejected room=${roomId} status=${response.status}`);
    } catch (e) {
      this.log.warn(`shed state push failed room=${roomId}: ${e && e.message}`);
    }
    return false;
  }

  /**
   * 控制实例在每次状态转换后向白名单房间推送（尽力而为的加速路径）。
   * 官方未说明 DO 互调是否计入子请求上限（Free 50/次），且同时待响应的出站连接
   * 上限 6：故目标房间先推（管理页所在房间确定性生效）、其余并发 ≤4、限时、逐房间
   * 容错。漏推的房间由兜底同步收敛（上报响应 / KV 镜像 / 惰性拉取），正确性不依赖广播。
   */
  async _pushShedState(targetRoomId = '') {
    const rooms = this._allowlistedRooms();
    const state = this._shedStateView();
    let ok = 0;
    const target = rooms.includes(targetRoomId) ? targetRoomId : '';
    if (target && await this._pushShed(target, state)) ok += 1;
    const rest = rooms.filter((roomId) => roomId !== target);
    const deadline = Date.now() + 1500;
    let index = 0;
    const worker = async () => {
      while (index < rest.length && Date.now() < deadline) {
        const roomId = rest[index];
        index += 1;
        if (await this._pushShed(roomId, state)) ok += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rest.length) }, () => worker()));
    if (ok < rooms.length) {
      this.log.warn(`shed state push partial: ${ok}/${rooms.length} (rooms converge via fallback sync)`);
    }
    return { total: rooms.length, ok };
  }

  /**
   * 房间镜像的兜底同步：仅当本房间仍认为 shed 开启时才向控制实例拉取（内存视图，
   * 无 KV/GraphQL）。管理页总览轮询 15s 节流、升级闸门 60s 节流——正常未 shed 时零开销；
   * 真 shed 且已绑定 KV 时边缘层先拒绝，请求不会到达 DO 闸门，故不产生这部分请求。
   */
  async _syncShedIfStale(minIntervalMs) {
    if (!this.multiRoom || this.isGlobalControl) return;
    if (!(this.audit.shedActive || this.audit.shedEdgeActive)) return;
    const now = Date.now();
    if (now - (this._lastShedSyncAt || 0) < minIntervalMs) return;
    this._lastShedSyncAt = now;
    try {
      await this._pullShedState();
    } catch (e) {
      this.log.warn(`shed state sync failed: ${e && e.message}`);
    }
  }

  /** 向控制实例拉取一次权威状态（1 次 DO 请求；仅内存，无 KV/GraphQL）。 */
  async _pullShedState() {
    const response = await this._controlStub().fetch(new Request('https://do/internal/global/shed-state', {
      headers: { [ROOM_HEADER_INTERNAL]: GLOBAL_CONTROL_ROOM_ID },
    }));
    const result = await response.json();
    if (response.ok && result.ok) this._applyShedState(result.shed);
  }

  /** 控制实例执行一次全局状态转换并推送（唯一写入者）。 */
  async _transitionShed(active, { manual = false, targetRoomId = '' } = {}) {
    const changed = await this.audit.setShedFlag(active);
    const limit = FREE_DAILY_REQUESTS;
    if (manual) {
      this._manualClearedAt = this.audit._shedChangedAt;
      // 清除前的用量上报已失效：保留会让任何一次新上报立即把 shed 重新激活。
      this._selfReports.clear();
      try {
        await this.state.storage.put(SHED_MANUAL_CLEAR_KEY, this._manualClearedAt);
      } catch (e) {
        this.log.warn(`manual clear marker write failed: ${e && e.message}`);
      }
    }
    if (active) this.log.warn(`quota shed ACTIVATED (control): limit=${limit}`);
    else this.log.info(`quota shed cleared (control)${manual ? ' manually' : ''}`);
    await this._pushShedState(targetRoomId);
    return changed;
  }

  async _writeGlobalBlacklist(operations, admin = false) {
    const response = await withTimeout(this._controlStub().fetch(new Request('https://do/internal/global/blacklist/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ROOM_HEADER_INTERNAL]: GLOBAL_CONTROL_ROOM_ID },
      body: JSON.stringify({ operations, admin: admin === true, sourceRoom: this.namedRoomId }),
    })), this._controlFetchTimeoutMs, 'global blacklist sync');
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || `global blacklist sync HTTP ${response.status}`);
    return result;
  }

  async _handleGlobalBlacklistSync(body) {
    if (!this.isGlobalControl) return Response.json({ ok: false, error: 'not_control_room' }, { status: 404 });
    const operations = Array.isArray(body.operations) ? body.operations : [];
    if (operations.length > 8192) return Response.json({ ok: false, error: 'too_many_operations' }, { status: 413 });
    const applied = [];
    for (const operation of operations) {
      const cat = String(operation.cat || '');
      if (!['peer', 'group', 'digest', 'socket'].includes(cat)) continue;
      if (operation.op === 'merge' && Array.isArray(operation.entries)) {
        const entries = [];
        for (const entry of operation.entries.slice(0, this.audit.blacklistLimit)) {
          if (!entry || entry.value === undefined) continue;
          const result = this.audit.blacklistAdd(cat, entry.value, {
            reason: entry.reason || '', sourceGroup: entry.sourceGroup || entry.groupKey,
            networkName: entry.networkName,
          });
          if (result.ok && !result.existed) {
            entries.push({ ...this.audit.blacklist.get(cat).find((row) => row.id === result.id) });
          }
        }
        if (entries.length) applied.push({ op: 'merge', cat, entries });
      } else if (operation.op === 'add' && operation.entry) {
        const result = this.audit.blacklistAdd(cat, operation.entry.value, {
          reason: operation.entry.reason || '',
          sourceGroup: operation.entry.sourceGroup || operation.entry.groupKey,
          networkName: operation.entry.networkName,
        });
        if (result.ok && !result.existed) {
          applied.push({
            op: 'add', cat,
            entry: { ...this.audit.blacklist.get(cat).find((row) => row.id === result.id) },
          });
        }
      } else if (operation.op === 'remove') {
        const values = Array.isArray(operation.values)
          ? operation.values.slice(0, this.audit.blacklistLimit * 4)
          : [operation.value];
        const wanted = new Set(values.map((value) => String(value)));
        const ids = this.audit.blacklist.get(cat)
          .filter((entry) => wanted.has(String(entry.value)))
          .map((entry) => entry.id);
        if (ids.length) {
          this.audit.blacklistRemove(cat, ids);
          applied.push({ op: 'remove', cat, values });
        }
      } else if (operation.op === 'clear') {
        if (this.audit.blacklist.get(cat).length > 0) {
          this.audit.blacklistRemove(cat, 'all');
          applied.push({ op: 'clear', cat });
        }
      }
    }
    await this.audit.flush(Date.now(), { forceKv: true });
    const pending = !!this.audit.kv && (this.audit._kvDirty.has('bl:peer')
      || this.audit._kvDirty.has('bl:group') || this.audit._kvDirty.has('bl:digest')
      || this.audit._kvDirty.has('bl:socket'));
    if (pending) {
      this.audit._blRepublishPending = true;
      this.audit._storageDirty = true;
      return Response.json({ ok: false, error: 'global_blacklist_flush_pending' }, { status: 503 });
    }
    const version = applied.length
      ? await this._commitControlBlacklistOperations(applied, body.admin === true, String(body.sourceRoom || ''))
      : (Number.isInteger(this.audit.blVersion) ? this.audit.blVersion : 0);
    return Response.json({ ok: true, version, counts: this.audit.blacklistCounts() });
  }

  async _commitControlBlacklistOperations(operations, admin = false, sourceRoom = '') {
    if (this.audit._storageReadFailed || this.audit.blDegraded) {
      this.audit._blRepublishPending = true;
      this.audit._storageDirty = true;
      this.log.warn('control audit degraded; blacklist publish deferred');
      return Number.isInteger(this.audit.blVersion) ? this.audit.blVersion : 0;
    }
    const version = (Number.isInteger(this.audit.blVersion) ? this.audit.blVersion : 0) + 1;
    this.audit.blVersion = version;
    this.audit._storageDirty = true;
    if (admin) await this._pushBlacklistOperations(version, operations, sourceRoom);
    return version;
  }

  async _pushBlacklistToRoom(roomId, payload) {
    try {
      const response = await withTimeout(this._roomStub(roomId).fetch(new Request('https://do/internal/blacklist/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [ROOM_HEADER_INTERNAL]: roomId },
        body: JSON.stringify(payload),
      })), this._controlFetchTimeoutMs, 'blacklist push');
      return response.ok;
    } catch (e) {
      this.log.warn(`blacklist push failed room=${roomId}: ${e && e.message}`);
      return false;
    }
  }

  async _pushBlacklistOperations(version, operations, sourceRoom = '') {
    const rooms = this._allowlistedRooms().filter((roomId) => roomId !== sourceRoom);
    const payload = { version, operations };
    const deadline = Date.now() + 1500;
    let index = 0;
    const worker = async () => {
      while (index < rooms.length && Date.now() < deadline) {
        const roomId = rooms[index];
        index += 1;
        await this._pushBlacklistToRoom(roomId, payload);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rooms.length) }, () => worker()));
  }

  /** 每 15 分钟 1 次 meta；版本落后且无本地 pending 时才拉全量，零新增 KV。 */
  async _syncBlacklistIfStale() {
    if (!this.multiRoom || this.isGlobalControl) return;
    if (this._blSyncInFlight) return;
    this._blSyncInFlight = true;
    try {
      const before = this.audit.blVersion;
      const metaResponse = await this._controlStub().fetch(new Request('https://do/internal/global/blacklist/meta', {
        headers: { [ROOM_HEADER_INTERNAL]: GLOBAL_CONTROL_ROOM_ID },
      }));
      const meta = await metaResponse.json();
      if (!metaResponse.ok || !meta.ok) throw new Error(meta.error || `blacklist meta HTTP ${metaResponse.status}`);
      if (meta.degraded === true) return;
      if (before !== null && meta.version === before) return;
      if (this.audit._globalBlState.size > 0) return;
      const stateResponse = await this._controlStub().fetch(new Request('https://do/internal/global/blacklist/state', {
        headers: { [ROOM_HEADER_INTERNAL]: GLOBAL_CONTROL_ROOM_ID },
      }));
      const state = await stateResponse.json();
      if (!stateResponse.ok || !state.ok) throw new Error(state.error || `blacklist state HTTP ${stateResponse.status}`);
      if (state.degraded === true) return;
      // await 期间若收到了更新的管理推送或本地操作，本轮旧快照不得覆盖它。
      if (this.audit.blVersion !== before || this.audit._globalBlState.size > 0) return;
      this.audit.applyGlobalBlacklistState(state.version, state.blacklist);
    } finally {
      this._blSyncInFlight = false;
    }
  }

  async _reportSelfUsage(usage) {
    const response = await this._controlStub().fetch(new Request('https://do/internal/global/self-report', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ROOM_HEADER_INTERNAL]: GLOBAL_CONTROL_ROOM_ID },
      body: JSON.stringify({ roomId: this.config.roomId, date: utcDayStamp(), usage }),
    }));
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || `self report HTTP ${response.status}`);
    // 上报响应顺带携带控制端权威状态：未绑定 KV 的多房间也由此得到镜像，
    // 不必为同步再发一次请求。
    this._applyShedState(result.shed);
    return result;
  }

  /**
   * v1.7.1 修复：汇总各房间自上报（仅控制实例），返回 {usage, complete}。
   * 所有者在所有模式下上报计费口径估算；控制实例自身也是 DO，其 _selfEstimate
   * 一并计入，避免多房间低估。报告新鲜度窗口沿用 SHED_CHECK_MS*2（30 分钟）。
   */
  _aggregateSelfReports(body = null) {
    if (!this.isGlobalControl) return { usage: 0, complete: true };
    const now = Date.now();
    const today = utcDayStamp();
    if (body && /^[A-Za-z0-9._-]+$/.test(String(body.roomId || '')) && body.roomId !== GLOBAL_CONTROL_ROOM_ID) {
      this._selfReports.set(String(body.roomId), {
        date: String(body.date || today), usage: Math.max(0, Number(body.usage) || 0), at: now,
      });
    }
    for (const [roomId, report] of this._selfReports) {
      if (report.date !== today || now - report.at > SHED_CHECK_MS * 2) this._selfReports.delete(roomId);
    }
    const allowed = new Set(this._allowlistedRooms());
    let usage = this._selfEstimate();
    for (const report of this._selfReports.values()) usage += report.usage;
    const complete = allowed.size === 0 || Array.from(allowed).every((roomId) => this._selfReports.has(roomId));
    return { usage, complete };
  }

  async _evaluateSelfReports(body = null) {
    if (!this.isGlobalControl) return { usage: 0, complete: true, shed: this._shedStateView() };
    const { usage, complete } = this._aggregateSelfReports(body);
    // v1.7.1 修复：凭证模式下决策只由 _controlShedCheck 做（Workers GraphQL + 聚合），
    // 上报端点仅累积并回报权威状态——避免仅凭 DO 估算就把 Workers 墙触发的 shed 清掉。
    if (this.config.cfAccountId && this.config.cfApiToken) {
      return { usage, complete, shed: this._shedStateView() };
    }
    const today = utcDayStamp();
    if (!this.audit.shedActive && usage >= FREE_DAILY_REQUESTS * SHED_ACTIVATE_RATIO) {
      await this._transitionShed(true);
    } else if ((this.audit.shedActive || this.audit.shedEdgeActive)
      && usage < FREE_DAILY_REQUESTS * SHED_RESUME_RATIO
      && (complete || this.audit.shedDay !== today)) {
      await this._transitionShed(false);
    }
    return { usage, complete, shed: this._shedStateView() };
  }

  /**
   * 控制实例的 15 分钟额度检查：Workers 维只在这里查一次 GraphQL（整个部署一次，
   * 而不是每个房间各查一次）；DO 维用各房间上报合计 + 控制自身估算。
   * v1.7.1 修复：不再使用账号级 analytics 原始 DO 请求数（消息 1:1，非计费口径）。
   */
  async _controlShedCheck() {
    const account = this.config.cfAccountId;
    const token = this.config.cfApiToken;
    const { usage: doUsage, complete: reportsComplete } = this._aggregateSelfReports();
    if (!(account && token)) {
      await this._evaluateSelfReports();
      return;
    }
    const epoch = this.audit._shedEpoch;
    const r = await this._fetchQuota(account, token, Date.now(), doUsage);
    // 手动清除/另一状态转换发生在 await 期间时，旧查询结果不得回写。
    if (epoch !== this.audit._shedEpoch) return;
    if (!r || (r.source !== 'cloudflare' && r.source !== 'partial') || !Number.isFinite(Number(r.usage))) {
      const rateLimited = /\b429\b|rate.?limit|too many requests|throttl/i.test(JSON.stringify(r || {}));
      if (rateLimited) {
        this._quotaRetryAt = 0;
      } else if (this._quotaRetries < 3) {
        this._quotaRetries += 1;
        this._quotaRetryAt = Date.now() + 2 * 60_000;
      } else {
        this._quotaRetryAt = 0;
        this._quotaRetries = 0;
      }
      return;
    }
    this._quotaRetryAt = 0;
    this._quotaRetries = 0;
    const usage = Number(r.usage);
    if (!Number.isFinite(usage)) return;
    // 清除需 Workers 查询成功且各房间上报完整；激活可基于 DO 估算（partial 也可）。
    const complete = r.source === 'cloudflare' && r.workersOk === true && reportsComplete;
    const limit = FREE_DAILY_REQUESTS;
    if (!this.audit.shedActive && usage >= limit * SHED_ACTIVATE_RATIO) {
      await this._transitionShed(true);
    } else if ((this.audit.shedActive || this.audit.shedEdgeActive)
      && usage < limit * SHED_RESUME_RATIO && complete) {
      await this._transitionShed(false);
    }
  }

  /** 非控制房间的 15 分钟同步：不判定、不写 KV；所有模式上报计费口径估算。 */
  async _roomShedSync() {
    // v1.7.1 修复：凭证模式也上报（控制端统一用 Workers GraphQL + 各房间自计数），
    // 否则控制端只能拿到账号级原始数会误判。
    try {
      await this._reportSelfUsage(this._selfEstimate());
    } catch (e) {
      this.log.warn(`shed self-report failed: ${e && e.message}`);
    }
    if (!this.audit.kv) {
      try {
        await this._pullShedState();
      } catch (e) {
        this.log.warn(`shed state sync failed: ${e && e.message}`);
      }
    }
  }

  async _ensureAlarm() {
    try {
      const current = await this.state.storage.getAlarm();
      if (current === null) {
        await this.state.storage.setAlarm(Date.now() + this.config.sweepIntervalMs);
      }
    } catch (e) {
      this.log.warn(`set alarm failed: ${e.message}`);
    }
  }

  _ensureAlarmNotLaterThan(target) {
    return this._shortenAlarm(target);
  }

  // -------------------------------------------------------------------
  // HTTP 入口（来自 Worker fetch 转发）
  // -------------------------------------------------------------------

  async fetch(request) {
    // v1.7 A3：房间段先于一切审计操作就位——resolveRoomId 与 Worker 入口同源
    // （Header > Query > env ROOM_ID），未分片部署两处恒同值（setRoomId 幂等）；
    // 分片部署由此保证 audit.init()（KV 恢复读键）落在正确房间的键上。
    const url = new URL(request.url);
    // v1.7 复核修复：内部端点（仅 Worker 鉴权后转发；Upgrade+内部路径组合另有
    // 404 守卫，客户端不可直达）采信 Worker 注入的房间头——否则分片部署的
    // 内部请求无房间线索，DO 会回退 env 默认房间并跨房间写审计键；
    // WS 升级路径忽略该头（客户端可伪造，须走 resolveRoomId 的 Header/Query 规则）
    const internalRoom = url.pathname.startsWith('/internal/')
      ? String(request.headers.get(ROOM_HEADER_INTERNAL) || '').trim()
      : '';
    const resolvedRoom = this.namedRoomId || resolveRoomId(request, url, this.env);
    if (!resolvedRoom) return new Response('Invalid room', { status: 403 });
    if (internalRoom && this.namedRoomId && internalRoom !== this.namedRoomId) {
      return new Response('Room identity mismatch', { status: 409 });
    }
    this.audit.setRoomId(resolvedRoom);
    await this._initPromise;
    await this._ensureAuditInit();
    const path = url.pathname;
    // v1.7.1 修复：DO 计费口径——非升级 HTTP 请求（internal/admin/self-report 等）
    // 逐次计数；WS 升级由 conns 计入，避免重复。
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      this._selfCountInc('http');
    }

    if (this.isGlobalControl && path === '/internal/global/blacklist/sync' && request.method === 'POST') {
      return this._handleGlobalBlacklistSync(await this._readBody(request));
    }
    if (this.isGlobalControl && path === '/internal/global/self-report' && request.method === 'POST') {
      const result = await this._evaluateSelfReports(await this._readBody(request));
      return Response.json({ ok: true, ...result });
    }

    // v1.4.1 安全修复：内部端点只接受 index.js 鉴权后的改写转发（无 Upgrade 头）。
    // Worker 入口会把带 Upgrade 头的任意路径请求原样转发到 DO——若不拦截，
    // 攻击者可用「Upgrade: websocket 头 + /internal/* 路径」直达内部端点，
    // 绕过 ADMIN_TOKEN / METRICS_TOKEN 鉴权（读统计、删记录等）。
    if (path.startsWith('/internal/') && (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      return new Response('Not found', { status: 404 });
    }

    if (this.isGlobalControl && path === '/internal/global/blacklist/meta' && request.method === 'GET') {
      return Response.json({
        ok: true,
        version: Number.isInteger(this.audit.blVersion) ? this.audit.blVersion : 0,
        counts: this.audit.blacklistCounts(),
        degraded: this.audit.blDegraded === true || this.audit._storageReadFailed === true,
      });
    }
    if (this.isGlobalControl && path === '/internal/global/blacklist/state' && request.method === 'GET') {
      return Response.json({
        ok: true,
        version: Number.isInteger(this.audit.blVersion) ? this.audit.blVersion : 0,
        blacklist: Object.fromEntries(this.audit.blacklist),
        degraded: this.audit.blDegraded === true || this.audit._storageReadFailed === true,
      });
    }
    // 多房间：控制实例的权威 shed 状态视图（房间兜底同步时拉取；仅内存，无 I/O）。
    if (this.isGlobalControl && path === '/internal/global/shed-state' && request.method === 'GET') {
      return Response.json({ ok: true, shed: this._shedStateView() });
    }
    // 多房间：房间镜像应用控制端推送（仅内存）。外部无直达路径：上方 Upgrade 守卫
    // + Worker 仅按白名单 API 鉴权转发；房间身份头必须与本 DO 一致（fetch 入口 409 校验）。
    if (path === '/internal/shed/sync' && request.method === 'POST') {
      if (!this.multiRoom || this.isGlobalControl) {
        return Response.json({ ok: false, error: 'not_room' }, { status: 404 });
      }
      const state = await this._readBody(request);
      if (!state || typeof state.active !== 'boolean') {
        return Response.json({ ok: false, error: 'bad_state' }, { status: 400 });
      }
      const applied = this._applyShedState(state);
      return Response.json({ ok: true, applied });
    }
    if (path === '/internal/blacklist/apply' && request.method === 'POST') {
      if (!this.multiRoom || this.isGlobalControl) {
        return Response.json({ ok: false, error: 'not_room' }, { status: 404 });
      }
      const body = await this._readBody(request);
      const prev = this.audit.blVersion;
      const applied = this.audit.applyGlobalOps(body.version, body.operations);
      const version = Number(body.version);
      if (Number.isInteger(version) && (prev === null || version > prev + 1 || version < prev)) {
        // 本地基线未知或批次不连续：增量不完整，必须由既有 meta/state 周期全量纠正。
        this.audit.blVersion = null;
        this.audit._storageDirty = true;
        this._syncBlacklistIfStale().catch(() => {});
      }
      return Response.json({ ok: true, applied });
    }

    if (path === '/internal/stats') {
      return Response.json(this._stats());
    }
    // 账号级真实额度（v1.6.0 A6）：仅由管理端 Worker 鉴权后转发调用
    if (path === '/internal/quota' && request.method === 'GET') {
      return this._handleQuota();
    }
    // AE 趋势（v1.6.0 A5/D2）：?window=24h|7d
    if (path === '/internal/trends' && request.method === 'GET') {
      return this._handleTrends(url);
    }
    // 以下管理端内部端点仅由 Worker 入口在鉴权后转发调用（DO 无外部直达路径）。
    // x-admin-ip 为管理员来源 IP（Worker 入口注入），用于管理端审计（登录/操作）。
    const adminIp = request.headers.get('x-admin-ip') || '';
    if (path === '/internal/state' && request.method === 'GET') {
      this.audit.adminTouch(adminIp, 'view');
      // 多房间：本房间仍认为 shed 开启时，借总览轮询（30s）向控制实例核对一次，
      // 漏推时横幅与闸门在一个轮询周期内自愈，而不是等下一轮 15 分钟检查。
      await this._syncShedIfStale(15_000);
      const q = url.searchParams;
      return Response.json(this._snapshotState({
        tab: q.get('tab') || 'overview',
        offset: Number(q.get('offset')) > 0 ? Math.floor(Number(q.get('offset'))) : 0,
        limit: Number(q.get('limit')) > 0 ? Math.floor(Number(q.get('limit'))) : 50,
        groupKey: q.get('groupKey') || '',
      }));
    }
    // KV 审计：记录查询（type ∈ groups|peers|routes|peercenter|sockets|digests|admin|all）
    if (path === '/internal/records' && request.method === 'GET') {
      this.audit.adminTouch(adminIp, 'view');
      const q = url.searchParams;
      const r = this.audit.listRecords(
        q.get('type') || 'peers',
        Number(q.get('offset')) > 0 ? Math.floor(Number(q.get('offset'))) : 0,
        Number(q.get('limit')) > 0 ? Math.floor(Number(q.get('limit'))) : 50
      );
      return Response.json({ ok: true, ...r });
    }
    // KV 审计：删除记录（admin 类为硬审计不可删；type=all 按 id 跨类型删除）
    if (path === '/internal/records/delete' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this.audit.deleteRecords(body.type, body.ids);
      await this._adminOp(adminIp, 'records-delete', { type: body.type, removed: r.removed || 0 });
      return Response.json(r);
    }
    // KV 审计：记录配置（每类开关 + 上限；admin 类为硬设置不可改）
    if (path === '/internal/record/config' && request.method === 'GET') {
      return Response.json({ ok: true, ...this.audit.getConfig() });
    }
    if (path === '/internal/record/config' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this.audit.setConfig(body.types);
      await this._adminOp(adminIp, 'record-config');
      return Response.json(r);
    }
    // 黑名单：查询（cat ∈ peer|group|digest|socket）
    if (path === '/internal/blacklist' && request.method === 'GET') {
      this.audit.adminTouch(adminIp, 'view');
      const q = url.searchParams;
      const r = this.audit.listBlacklist(
        q.get('cat') || 'peer',
        Number(q.get('offset')) > 0 ? Math.floor(Number(q.get('offset'))) : 0,
        Number(q.get('limit')) > 0 ? Math.floor(Number(q.get('limit'))) : 50
      );
      return Response.json({ ok: true, ...r, counts: this.audit.blacklistCounts() });
    }
    // 黑名单：手工添加
    if (path === '/internal/blacklist/add' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this.audit.blacklistAdd(body.cat, body.value, { reason: body.reason, origin: 'admin' });
      await this._adminOp(adminIp, 'blacklist-add', { cat: body.cat, value: body.value });
      if (this.isGlobalControl && r.ok) {
        const entry = this.audit.blacklist.get(body.cat).find((row) => row.id === r.id);
        await this._commitControlBlacklistOperations([{ op: 'add', cat: body.cat, entry }], true);
        if (this.audit._blRepublishPending) r.pendingGlobal = true;
      }
      return Response.json(r);
    }
    // 黑名单：移除（解除封锁）
    if (path === '/internal/blacklist/delete' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this.audit.blacklistRemove(body.cat, body.ids, { origin: 'admin' });
      // v1.7 C4：socket 类解除拉黑 → 清该 IP 的限流违规观察窗（解除 = 重新观察，
      // 否则旧 4008 记录会在下次限流时立即触发二次自动拉黑）
      if (body.cat === 'socket' && Array.isArray(r.values)) {
        for (const v of r.values) this._killWindow.delete(String(v));
      }
      await this._adminOp(adminIp, 'blacklist-remove', { cat: body.cat, removed: r.removed || 0 });
      if (this.isGlobalControl && r.ok && (r.removed > 0 || body.ids === 'all')) {
        const operation = body.ids === 'all'
          ? { op: 'clear', cat: body.cat }
          : { op: 'remove', cat: body.cat, values: r.values || [] };
        await this._commitControlBlacklistOperations([operation], true);
        if (this.audit._blRepublishPending) r.pendingGlobal = true;
      }
      return Response.json(r);
    }
    // 额度 shed 手动清除（v1.7 A5）：清除 KV 标记 + 复位当日自计数
    //（不复位则下一轮 15 分钟检查立即重新激活——管理员清除即明确接受风险）
    if (path === '/internal/shed/clear' && request.method === 'POST') {
      if (this.multiRoom && !this.isGlobalControl) {
        // 多房间的清除权在控制实例（Worker 正常已直路由到控制 DO）；旧 isolate 把请求
        // 发到房间时转交控制端，绝不在房间本地只清内存而留下全局标记。
        return this._controlStub().fetch(new Request('https://do/internal/shed/clear', {
          method: 'POST',
          headers: {
            [ROOM_HEADER_INTERNAL]: GLOBAL_CONTROL_ROOM_ID,
            'x-shed-target-room': this.namedRoomId,
            'x-admin-ip': adminIp,
          },
        }));
      }
      if (this.multiRoom) {
        // 控制实例：清全局标记 → 作废清除前的用量上报 → 先推管理页所在房间，再推其余房间。
        const changed = await this._transitionShed(false, {
          manual: true,
          targetRoomId: validRoomId(request.headers.get('x-shed-target-room') || ''),
        });
        this._selfCount = { date: utcDayStamp(), msgs: 0, billableMsgs: 0, conns: 0, alarms: 0, http: 0 };
        this._selfCountDirty = true;
        this.log.warn(`quota shed manually cleared by admin (was ${changed ? 'active' : 'inactive'})`);
        await this._adminOp(adminIp, 'shed-clear', {});
        return Response.json({ ok: true, changed, shed: this._shedStateView() });
      }
      const changed = await this.audit.setShedFlag(false);
      this._selfCount = { date: utcDayStamp(), msgs: 0, billableMsgs: 0, conns: 0, alarms: 0, http: 0 };
      this._selfCountDirty = true;
      this.log.warn(`quota shed manually cleared by admin (was ${changed ? 'active' : 'inactive'})`);
      await this._adminOp(adminIp, 'shed-clear', {});
      return Response.json({ ok: true, changed });
    }
    if (path === '/internal/group/delete' && request.method === 'POST') {
      const body = await this._readBody(request);
      // _deleteGroups 为 async（需落盘），必须 await，否则 Promise 被序列化为 {}
      return Response.json(await this._deleteGroups(body, adminIp));
    }
    if (path === '/internal/peer/kick' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this._kickPeers(body);
      await this._adminOp(adminIp, 'peer-kick', { kicked: (r.kicked || []).length });
      return Response.json(r);
    }
    if (path === '/internal/route/delete' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this._deleteRouteInfos(body);
      await this._adminOp(adminIp, 'route-delete', { removed: (r.removed || []).length });
      return Response.json(r);
    }
    if (path === '/internal/digest/delete' && request.method === 'POST') {
      const body = await this._readBody(request);
      return Response.json(await this._deleteDigests(body, adminIp));
    }
    if (path === '/internal/peercenter/delete' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this._deletePeerCenter(body);
      await this._adminOp(adminIp, 'peercenter-delete', { removed: (r.removed || []).length });
      return Response.json(r);
    }
    if (path === '/internal/socket/close' && request.method === 'POST') {
      const body = await this._readBody(request);
      const r = this._closeSockets(body);
      await this._adminOp(adminIp, 'socket-close', { closed: (r.closed || []).length });
      return Response.json(r);
    }

    // 默认兼容官方任意路径；配置 WS_PATHS 时 Worker 与 DO 双层执行同一白名单。
    if (this.config.wsPaths.length && !this.config.wsPaths.includes(url.pathname)) {
      return new Response('Not found', { status: 404 });
    }
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 400 });
    }
    // 客户端 IP（黑名单 socket 类拦截 + 审计记录）。
    // 注：配置了 AUDIT_KV 时，Worker 入口已先做过边缘层 socket 黑名单拦截
    //（KV 直读，不唤醒 DO）；此处为权威兜底（KV 最终一致窗口内的新拉黑 IP）。
    const clientIp = request.headers.get('CF-Connecting-IP') || '';
    if (clientIp) {
      const bl = this.audit.checkAccess({ ip: clientIp });
      if (bl.blocked) {
        // v1.3.0：拒绝不写入 peers 记录（被拉黑客户端会不断重连，逐条记录
        // 会刷爆记录列表并徒增写入额度），只计数 + 打日志
        this.counters.blRejected += 1;
        this.log.warn(`connection rejected (ip blacklist): ip=${clientIp}`);
        return new Response('Forbidden', {
          status: 403,
          headers: { 'retry-after': RETRY_AFTER_SEC }, // 建议客户端退避重试
        });
      }
    }
    // 房间满拒绝统一在握手层（4029）：升级层无法识别「同 peerId 重连顶替」，
    // 若在此 429 会把已有节点的重连恢复也一并挡死（v1.5 修复）；握手层有
    // 顶替豁免，且黑名单/握手超时/速率限制在升级前已兜住滥用。
    // 单 IP 并发连接上限（v1.4.1）：与黑名单不同，这是事前限流——
    // 攻击者无需触发任何警报即可用普通握手占满房间，此检查补上该缺口。
    if (this.config.maxConnsPerIp > 0 && clientIp) {
      let same = 0;
      for (const s of this.state.getWebSockets()) {
        if (s.readyState !== WS_OPEN) continue;
        const ip = s._clientIp ?? this._loadAttachment(s).clientIp;
        if (ip === clientIp) same += 1;
      }
      if (same >= this.config.maxConnsPerIp) {
        this.counters.ipLimited += 1;
        this.log.warn(`connection rejected (per-ip limit): ip=${clientIp} open=${same}`);
        return new Response('Too many connections', {
          status: 429,
          headers: { 'retry-after': RETRY_AFTER_SEC },
        });
      }
    }

    // v1.7 A5：额度 shed——DO 层兜底拒绝新升级（边缘层 KV 标记未生效/未绑定
    // AUDIT_KV 时由此拦截）。与 per-IP 429 同形态零指纹；已建立的 Hibernation
    // 会话不走本路径（不吃 Worker 请求额度，存量 mesh 跑到当日复位）。
    // 多房间：本房间仍认为 shed 开启时先向控制实例核对一次（60s 节流）。手动清除后
    // 边缘层放行的首批请求到达这里，漏推的镜像即被纠正，而不是继续 429 到下一轮检查。
    await this._syncShedIfStale(60_000);
    if (this.audit.shedActive || this.audit.shedEdgeActive) {
      this.log.warn('connection rejected (quota shed active)');
      return new Response('Too many requests', {
        status: 429,
        headers: { 'retry-after': '300' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this._acceptSocket(server, clientIp);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** 读取 JSON 请求体（解析失败回退空对象——管理端薄路由的既有约定） */
  async _readBody(request) {
    return request.json().catch(() => ({}));
  }

  // -------------------------------------------------------------------
  // Socket 生命周期
  // -------------------------------------------------------------------

  _acceptSocket(ws, clientIp = '') {
    this.state.acceptWebSocket(ws);
    const now = Date.now();
    this._socketSeq = (this._socketSeq || 0) + 1;
    ws._socketId = this._socketSeq; // 管理端连接列表的操作标识（DO 生命周期内唯一）
    ws._peerId = null;
    ws._groupKey = null;
    ws._networkName = null;
    ws._domainName = null;
    ws._clientIp = clientIp || null;
    ws._connectedAt = now;
    ws._serverSessionId = randomU64Long();
    ws._weAreInitiator = false;
    ws._lastSeen = now;
    ws._handshakedAt = null;
    ws._lastAttachSync = now;
    ws._serverPingSent = false;
    this._saveAttachment(ws, now);
    // 首个清扫 alarm 可能按空闲房间排在 300s 后；握手截止必须立即提前闹钟。
    this._ensureAlarmNotLaterThan(now + this.config.handshakeTimeoutMs);
    this.counters.connsTotal += 1;
    this._selfCountInc('conns'); // v1.7 A5：无凭证自计数（升级接受 = 1 个 DO 请求）
    this.audit.record('sockets', {
      event: 'open', socketId: ws._socketId, ...(ws._clientIp ? { ip: ws._clientIp } : {}),
    });
    this.log.info(`socket accepted (total conns=${this.counters.connsTotal})`);
  }

  _restoreSocket(ws) {
    const meta = this._loadAttachment(ws);
    const now = Date.now();
    this._socketSeq = (this._socketSeq || 0) + 1;
    ws._socketId = this._socketSeq;
    ws._peerId = meta.peerId ?? null;
    ws._groupKey = meta.groupKey ?? null;
    ws._networkName = meta.networkName ?? null;
    ws._domainName = meta.domainName ?? null;
    ws._clientIp = meta.clientIp ?? null; // v1.4.1：随 attachment 恢复（per-IP 计数依赖）
    ws._serverSessionId = meta.serverSessionId
      ? toU64Long(meta.serverSessionId)
      : randomU64Long();
    ws._weAreInitiator = false;
    ws._connectedAt = Number(meta.connectedAt) || now;
    ws._lastSeen = meta.lastSeen ?? meta.connectedAt ?? now;
    ws._handshakedAt = meta.handshakedAt ?? null;
    ws._rateWindowStart = Number(meta.rateWindowStart) || 0;
    ws._rateCount = Number(meta.rateCount) || 0;
    ws._rateKilled = meta.rateKilled === true;
    ws._lastAttachSync = now;
    ws._serverPingSent = false;
    // 冷却戳随 attachment 恢复（休眠唤醒后防线不失效）
    ws._lastFullPeerMapAt = Number(meta.lastFullPeerMapAt) || 0;
    ws._lastSessionResetAt = Number(meta.lastSessionResetAt) || 0;

    // 重新注册到分组（未完成握手的 socket 不注册，等待握手或超时清理）
    if (ws._peerId != null && ws._groupKey) {
      this.pm.addPeer(ws._groupKey, ws._peerId, ws);
    }
  }

  _saveAttachment(ws, lastSeenOverride) {
    try {
      ws.serializeAttachment({
        peerId: ws._peerId ?? null,
        groupKey: ws._groupKey ?? null,
        networkName: ws._networkName ?? null,
        domainName: ws._domainName ?? null,
        // clientIp 持久化（v1.4.1）：休眠重启后 per-IP 并发计数与连接列表 IP 展示依赖
        clientIp: ws._clientIp ?? null,
        serverSessionId: ws._serverSessionId ? ws._serverSessionId.toString() : null,
        connectedAt: ws._connectedAt ?? Date.now(),
        handshakedAt: ws._handshakedAt ?? null,
        lastSeen: lastSeenOverride ?? ws._lastSeen ?? Date.now(),
        // 资源滥用防线的每连接冷却戳：随 attachment 持久化，
        // 休眠唤醒后冷却仍然有效（内存戳会随 DO 重启丢失）
        lastFullPeerMapAt: ws._lastFullPeerMapAt ?? 0,
        lastSessionResetAt: ws._lastSessionResetAt ?? 0,
        rateWindowStart: ws._rateWindowStart ?? 0,
        rateCount: ws._rateCount ?? 0,
        rateKilled: ws._rateKilled === true,
      });
    } catch {
      // attachment 不可用时忽略（极端运行时）
    }
  }

  _loadAttachment(ws) {
    try {
      return ws.deserializeAttachment() || {};
    } catch {
      return {};
    }
  }

  _getLastSeen(ws) {
    if (typeof ws._lastSeen === 'number') return ws._lastSeen;
    const meta = this._loadAttachment(ws);
    return meta.lastSeen ?? meta.connectedAt ?? 0;
  }

  _touch(ws, now) {
    ws._lastSeen = now;
    ws._serverPingSent = false;
    // 节流同步 lastSeen 到 attachment（休眠唤醒后仍可判定空闲）。
    // 说明：EasyTier 的 Ping payload 带自增 seq，无法用 setWebSocketAutoResponse
    // 做精确匹配的自动应答（该 API 仅支持固定字节的请求-应答模板），
    // 每条消息都会唤醒 DO 执行 webSocketMessage，内存 _lastSeen 即为权威值。
    if (now - (ws._lastAttachSync || 0) >= ATTACH_SYNC_INTERVAL_MS) {
      ws._lastAttachSync = now;
      this._saveAttachment(ws, now);
    }
  }

  // -------------------------------------------------------------------
  // WebSocket 事件（Hibernation API）
  // -------------------------------------------------------------------

  async webSocketMessage(ws, message) {
    await this._initPromise;
    await this._ensureAuditInit();
    // 关闭是异步投递：close 后平台仍可能排入残余帧。必须在计量/解析前丢弃，
    // 否则已断开的 socket 仍会刷新 lastSeen、累计额度并处理 RPC。
    if (ws._closing === true) return;
    if (ws.readyState != null && ws.readyState !== WS_OPEN) return;
    const now = Date.now();
    let buf = null;
    let messageBytes = 0;
    if (message instanceof ArrayBuffer) {
      buf = new Uint8Array(message);
      messageBytes = buf.length;
    } else if (message instanceof Uint8Array) {
      buf = message;
      messageBytes = buf.length;
    } else if (ArrayBuffer.isView(message)) {
      buf = new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
      messageBytes = buf.length;
    } else if (typeof message === 'string') {
      messageBytes = utf8ByteLength(message);
    }

    // 平台对文本与二进制消息都会投递并计量；所有类型先经过同一计数、速率与大小闸。
    this._touch(ws, now);
    this.counters.msgsIn += 1;
    this._selfCountInc('msgs');
    this.counters.bytesIn += messageBytes;

    if (this.config.msgRateLimitPerSec > 0) {
      if (now - (ws._rateWindowStart || 0) >= 1000) {
        ws._rateWindowStart = now;
        ws._rateCount = 0;
      }
      ws._rateCount = (ws._rateCount || 0) + 1;
      if (ws._rateCount > this.config.msgRateLimitPerSec) {
        if (ws._rateKilled) return;
        ws._rateKilled = true;
        this._saveAttachment(ws);
        this.counters.rateLimited += 1;
        this._killInc();
        this._noteRateLimitKill(ws._clientIp);
        this.log.warn(`rate limit exceeded: peer=${ws._peerId} count=${ws._rateCount}/${this.config.msgRateLimitPerSec}/s`);
        this._close(ws, WS_CLOSE.RATE_LIMITED, 'rate limited');
        this._cleanupPeer(ws, 'rate-limited');
        return;
      }
    }

    if (messageBytes > this.config.maxMessageBytes) {
      this.log.warn(`oversized message (${messageBytes}) from socket, closing`);
      this._close(ws, WS_CLOSE.OVERSIZED, 'oversized', 'oversized');
      return;
    }
    if (!buf) {
      // 小型文本/未知类型保持兼容：计量后忽略，不尝试按二进制协议解析。
      this.log.debug(`unsupported message type: ${typeof message}`);
      return;
    }

    const header = parseHeader(buf);
    if (!header) {
      this.log.warn(`malformed packet (len=${buf.length})`);
      this.counters.errors += 1;
      this._close(ws, WS_CLOSE.MALFORMED, 'malformed', 'malformed');
      return;
    }

    // v1.7.1 修复：计费口径只计入非协议 ping/pong 的入站 WS 消息（官方计费：入站
    // 消息 20:1 折算，出站与协议 ping/pong 免费）；总量 msgs 已在入口计数供展示。
    if (header.packetType !== PacketType.Ping && header.packetType !== PacketType.Pong) {
      this._selfCountInc('billableMsgs');
    }

    // 加密负载：本端不支持与客户端的加密会话（纯中继模式下转发不受影响）。
    if (header.packetType !== PacketType.HandShake &&
        header.packetType !== PacketType.Ping &&
        header.packetType !== PacketType.Pong &&
        (header.flags & HeaderFlags.ENCRYPTED)) {
      // 目标为本端却加密 -> 无法处理；转发场景不受影响（原样透传）
      if (header.toPeerId === this.config.serverPeerId) {
        this.log.debug(`drop encrypted packet addressed to server (type=${header.packetType})`);
        return;
      }
    }

    // v1.4.2 安全修复（外部安全加固）：未握手不处理任何 RPC（V-03 不退，
    // 匿名连接既不能驱动路由会话状态机、也不允许经其转发）；from ≡ 连接身份校验
    // 按 v1.7 B10 改为【直连在线判据】：fromPeerId ≠ 连接身份时——
    // a) 被声称身份在本组【直连在线】（有自己的连接）→ 确证伪造：该身份不可能
    //    经由他人连接发话，丢弃 + forgeries（冒名 SyncRouteInfo / 冒名
    //    ReportPeers / 伪造 RpcResp 清会话 防线不退）；
    // b) 被声称身份【非直连】→ 官方多跳转发语义放行（转发保持原始 from，官方
    //    非 secure 模式无连接身份校验）：生产 2026-11-21 实锤的父节点替子节点
    //    转发形态（drop forged rpc ×63，conn_peer 6 连接、claims 9+ PeerId）
    //    即此类，v1.4.2 的无差别校验把子节点密集网络的 RPC 全部丢弃。
    //    残余暴露面 = 非直连身份可被同组连接冒名（与官方语义等同，端到端加密
    //    在客户端层；收紧路径 NETWORK_SECRETS / secure mode——技术文档安全边界）。
    if (header.packetType === PacketType.RpcReq || header.packetType === PacketType.RpcResp) {
      if (ws._peerId == null) return;
      // v1.7 复核修复：本地会话态 RPC 路径同步补冒充中继自身 / 非法 from 的硬拒
      //（v1.4.2 的 from≡身份防线被 B10 放宽后，serverPeerId 恒非直连会被当成
      // 「非直连多跳」放行，可注入 PeerCenter/伪路由；_forward 侧本已有硬拒）
      if (header.fromPeerId !== ws._peerId
          && (header.fromPeerId === this.config.serverPeerId
            || header.fromPeerId <= 0
            || this._isDirectlyConnected(ws, header.fromPeerId))) {
        this.counters.forgeries += 1;
        this.log.warn(`drop forged rpc: conn_peer=${ws._peerId} claims from=${header.fromPeerId} type=${header.packetType}`);
        return;
      }
      if (header.fromPeerId !== ws._peerId) {
        this.log.debug(`forward-from rpc: conn_peer=${ws._peerId} claims from=${header.fromPeerId} type=${header.packetType}`);
      }
    }

    // v1.7 B4：官方 liveness 数据面语义（peer_conn_liveness.rs:132-176）——
    // PROBE/ECHO 共用 header reserved 字节作 token，标记消费即清除、不跨跳传播：
    // 收到 PROBE → 在本连接排队 echo（附着到下一个经 _send 的出站包，官方
    // before_send 同款）；收到 ECHO → 客户端确认探针（服务端无动作）。
    // 两标记位与 reserved 在缓冲区一并清除——本地分发与 _forward 透传均不再
    // 携带（官方 after_received 同款，转发的包不向下游传播探针）。
    const lvMask = HeaderFlags.LIVENESS_PROBE | HeaderFlags.LIVENESS_ECHO;
    if (header.flags & lvMask) {
      if (header.flags & HeaderFlags.LIVENESS_PROBE) {
        ws._pendingEchoToken = header.reserved & 0xff;
        ws._pendingEchoValid = true;
      }
      buf[9] = header.flags & ~lvMask;
      buf[11] = 0;
      header.flags = buf[9];
      header.reserved = 0;
    }

    // 按 header.len 截断——官方语义 len = payload 长度，
    // len < 实际负载的部分视为填充；本地解析不再吞入填充字节。
    // 转发路径（_forward）仍逐字节搬运原帧，透传行为不变。
    const payload = payloadOf(buf, header.len);
    this.log.debug(
      `msg type=${header.packetType} from=${header.fromPeerId} to=${header.toPeerId} ` +
      `flags=${header.flags} len=${buf.length}`
    );

    switch (header.packetType) {
      case PacketType.HandShake:
        this._handleHandshake(ws, header, payload);
        return;
      case PacketType.Ping:
        this._handlePing(ws, header, payload);
        return;
      case PacketType.Pong:
        // 仅作为活性信号（_touch 已更新）
        return;
      case PacketType.RpcReq:
        if (header.toPeerId === this.config.serverPeerId || header.toPeerId === 0) {
          const ctx = this._rpcCtx();
          await handleRpcRequest(ctx, ws, header, payload);
          return;
        }
        this._forward(ws, header, buf);
        return;
      case PacketType.RpcResp:
        if (header.toPeerId === this.config.serverPeerId || header.toPeerId === 0) {
          handleRpcResponse(this._rpcCtx(), ws, header, payload);
          return;
        }
        this._forward(ws, header, buf);
        return;
      case PacketType.Data:
      case PacketType.KcpSrc:
      case PacketType.KcpDst:
        if (!this.config.relayData) {
          // 严格纯 P2P：丢弃数据面转发（控制面仍正常）
          return;
        }
        this._forward(ws, header, buf);
        return;
      case PacketType.NoiseHandshakeMsg1:
      case PacketType.NoiseHandshakeMsg2:
      case PacketType.NoiseHandshakeMsg3:
        // secure-mode（Noise）为官方较新的可选功能，本中继不支持；
        // 客户端需以普通模式连接（默认配置即为普通握手 + 可选 AES-GCM 透传）。
        this.log.info(`secure-mode handshake (type=${header.packetType}) not supported, closing`);
        this._close(ws, WS_CLOSE.UNSUPPORTED, 'secure mode unsupported', 'secure-mode');
        return;
      default:
        // ForeignNetworkPacket / Relay* / deprecated 类型：原样转发
        this._forward(ws, header, buf);
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    await this._initPromise;
    // v1.7 复核修复：close/error 可能是一个 DO 代际的首个事件（Hibernation 驱逐
    // 后无 fetch）——必须先完成审计 init（KV/storage 恢复），否则 record() 置脏
    // 后 flush 会用未恢复的空快照覆盖 audit_state 与 KV 镜像
    await this._ensureAuditInit();
    this.audit.record('sockets', {
      event: 'close', socketId: ws._socketId ?? null, peerId: ws._peerId ?? null,
      ...(ws._clientIp ? { ip: ws._clientIp } : {}), code,
    });
    this._cleanupPeer(ws, 'close');
  }

  async webSocketError(ws) {
    await this._initPromise;
    await this._ensureAuditInit(); // v1.7 复核修复：同 webSocketClose
    this.audit.record('sockets', {
      event: 'error', socketId: ws._socketId ?? null, peerId: ws._peerId ?? null,
      ...(ws._clientIp ? { ip: ws._clientIp } : {}),
    });
    this._cleanupPeer(ws, 'error');
  }

  // -------------------------------------------------------------------
  // 协议处理
  // -------------------------------------------------------------------

  _handleHandshake(ws, header, payload) {
    if (ws._peerId != null) {
      this.log.warn(`duplicate handshake from peer=${ws._peerId}, ignore`);
      return;
    }
    let req;
    try {
      req = this.types.HandshakeRequest.decode(payload);
    } catch (e) {
      this.log.warn(`handshake decode failed: ${e.message}`);
      this._close(ws, WS_CLOSE.MALFORMED, 'bad handshake');
      return;
    }
    if (Number(req.magic) !== MAGIC) {
      this._close(ws, WS_CLOSE.MALFORMED, 'bad magic');
      return;
    }
    if (Number(req.version) !== VERSION) {
      this._close(ws, WS_CLOSE.MALFORMED, 'bad version');
      return;
    }
    const peerId = Number(req.myPeerId);
    if (!Number.isInteger(peerId) || peerId <= 0 || peerId === this.config.serverPeerId) {
      this._close(ws, WS_CLOSE.MALFORMED, 'bad peer id');
      return;
    }

    const networkName = String(req.networkName || '');
    const digest = req.networkSecretDigest || new Uint8Array(0);
    const networkNameBytes = utf8ByteLength(networkName);
    if (this.config.networkSecretsError) {
      this.log.error(`handshake rejected: ${this.config.networkSecretsError}`);
      this._close(ws, WS_CLOSE.UNSUPPORTED, 'invalid server security config');
      return;
    }
    if (!networkName || (this.config.maxNetworkNameBytes > 0
      && networkNameBytes > this.config.maxNetworkNameBytes)) {
      this.log.warn(`handshake rejected: bad network name (utf8=${networkNameBytes}) peer=${peerId}`);
      this._close(ws, WS_CLOSE.MALFORMED, 'bad network name');
      return;
    }
    // 官方 networkSecretDigest 固定 32B；必须先于 hex/groupKey/审计/持久化限制资源。
    if (digest.length !== 32) {
      this.counters.errors += 1;
      this.log.warn(`handshake rejected: bad digest length=${digest.length} peer=${peerId}`);
      this._close(ws, WS_CLOSE.MALFORMED, 'bad digest');
      return;
    }
    const digestHex = bytesToHex(digest);

    // 黑名单拦截：peerId / 网络名（group / digest 两类；digest 类 v1.4.2 起
    // 支持完整「网络名:摘要」粒度）
    {
      const bl = this.audit.checkAccess({
        ip: ws._clientIp || undefined, peerId, networkName, digestHex,
      });
      if (bl.blocked) {
        // v1.3.0：拒绝不写入 peers 记录（防重连风暴刷爆记录列表），只计数
        this.counters.blRejected += 1;
        this._killInc();
        this.log.warn(
          `handshake rejected (blacklist:${bl.cat}) network="${networkName}" peer=${peerId} value=${bl.value}`
        );
        this._close(ws, WS_CLOSE.BLACKLISTED, 'blacklisted');
        return;
      }
    }

    const digestRegisteredBefore = this.pm.digestRegistry.get(networkName);
    const groupExisted = this.pm.groups.has(`${networkName}:${digestHex}`);
    const resolved = resolveGroupKey(this.config, this.pm.digestRegistry, networkName, digestHex);
    if (resolved.error) {
      this.log.warn(
        `handshake rejected: digest mismatch network="${networkName}" peer=${peerId}`
      );
      // 抢占嫌疑：注册表已有该网络名的不同摘要——可能是
      // 先到者正常接入，也可能是恶意抢占（错误密钥堵门锁死网络名）。按
      // 「网络名+IP」去重节流记录（持续攻击至多每天几条，免费额度零压力），
      // 其余只进内存计数；管理员在摘要注册记录页可见攻击源并拉黑。
      this.counters.squatSuspect += 1;
      this.audit.recordSquatSuspect({
        networkName,
        digest: digestHex.slice(0, 16),
        ...(ws._clientIp ? { ip: ws._clientIp } : {}),
      });
      this._close(ws, WS_CLOSE.UNSUPPORTED, 'digest mismatch');
      return;
    }
    const groupKey = resolved.groupKey;

    // 房间满（v1.5：拒绝统一在握手层，升级层 429 已移除）——同 peerId 重连
    // 顶替豁免（顶替不增加节点总数，addPeer 会替换旧 socket），否则房间满时
    // 已有节点断线后永远无法重连恢复。
    if (this.pm.totalPeers() >= this.config.maxPeersPerRoom) {
      const existing = this.pm.getPeer(groupKey, peerId);
      if (!existing) {
        this._close(ws, WS_CLOSE.ROOM_FULL, 'room full');
        return;
      }
    }
    // 每分组 peer 上限（v1.5）：单个网络分组的在线节点数达到上限后，该网络
    // 的新节点被拒（其它网络不受影响）；0 = 不限。重连顶替（同 peerId）在
    // addPeer 时处理，不受此限制。
    if (this.config.maxPeersPerGroup > 0) {
      const g = this.pm.groups.get(groupKey);
      const isReconnect = g && g.peers.has(peerId);
      if (g && !isReconnect && g.peers.size >= this.config.maxPeersPerGroup) {
        this.counters.groupLimited = (this.counters.groupLimited || 0) + 1;
        this.log.warn(
          `handshake rejected: group full network="${networkName}" peers=${g.peers.size}/${this.config.maxPeersPerGroup}`
        );
        this._close(ws, WS_CLOSE.GROUP_FULL, 'group full');
        return;
      }
    }

    // 注册。顶替（同 peerId 重连）必须【先清理旧连接、再注册新连接】——
    // 同 peerId 后清会把【新连接】的注册一并删掉（removePeer 按 peerId 匹配）：
    // 顶替者/重连者成为「能发包、收不到包」的幽灵连接，房间容量计数被洗掉。
    // 先清后注复用既有单连接清理路径（removePeer：清条目/会话/广播/版本号），
    // 新连接注册后状态干净。
    ws._peerId = peerId;
    ws._groupKey = groupKey;
    ws._networkName = networkName;
    ws._domainName = networkName;
    ws._handshakedAt = Date.now();
    const prior = this.pm.getPeer(groupKey, peerId);
    const isReplace = !!(prior && prior !== ws);
    if (isReplace) {
      this.log.info(`peer=${peerId} reconnected, closing stale socket`);
      this._close(prior, WS_CLOSE.REPLACED, 'replaced');
      this._cleanupPeer(prior, 'replaced');
    }
    this.pm.addPeer(groupKey, peerId, ws);
    this._saveAttachment(ws);
    this._markDirty();

    // 审计记录：节点加入 / 分组创建 / 摘要注册
    this.audit.record('peers', {
      event: isReplace ? 'replace' : 'join', groupKey, networkName, peerId,
      ...(ws._clientIp ? { ip: ws._clientIp } : {}),
    });
    if (!groupExisted) {
      this.audit.record('groups', { event: 'create', groupKey, networkName });
    }
    if (!digestRegisteredBefore && this.pm.digestRegistry.get(networkName) === digestHex) {
      this.audit.record('digests', { event: 'register', networkName, digest: digestHex.slice(0, 16) });
    }

    // 当前服务端固定宣告 SERVER_FEATURES；新增特性时再在这里做交集协商。
    const respPayload = this.types.HandshakeRequest.encode({
      magic: MAGIC,
      myPeerId: this.config.serverPeerId,
      version: VERSION,
      features: SERVER_FEATURES,
      networkName: this.config.serverNetworkName,
      networkSecretDigest: new Uint8Array(32),
    }).finish();
    this._send(ws, buildPacket(
      this.config.serverPeerId, peerId, PacketType.HandShake, respPayload
    ));

    this.log.info(
      `handshake ok peer=${peerId} network="${networkName}" group=${groupKey} ` +
      `peers=${this.pm.getGroup(groupKey).peers.size}`
    );

    // 初始路由推送（全量）+ 通知组内其他成员（增量）
    this._pushRoute(ws, true);
    this._broadcast(groupKey, peerId);
  }

  _handlePing(ws, header, payload) {
    // 回显 Pong；liveness 探针回显由 _send 统一附着（v1.7 B4：token 机制取代
    // 旧的无 token 镜像——探针方以 reserved 字节比对 token，无 token 的镜像无效）
    this._send(ws, buildPacket(
      this.config.serverPeerId, header.fromPeerId, PacketType.Pong,
      payload
    ));
  }

  /**
   * v1.7 B10：直连在线判据——被声称身份是否在本组有自己的连接。
   * 在线 → from ≠ 连接身份的包必属伪造（该身份有直连，不经他人连接发话）；
   * 非在线 → 官方多跳转发语义放行（父节点替子节点转发，原始 from 保持）。
   */
  _isDirectlyConnected(ws, peerId) {
    if (peerId == null) return false;
    return !!this.pm.getPeer(ws._groupKey, peerId);
  }

  _forward(ws, header, fullMessage) {
    if (ws._groupKey == null) return; // 未握手连接不允许转发
    // 加固：转发前源身份校验。from ≡ 连接身份照常转发；
    // from ≠ 连接身份时——冒充中继自身（from=serverPeerId）或被声称身份在本组
    // 直连在线 → 确证伪造（丢弃 + forgeries， 防线不退）；否则按官方
    // 多跳转发语义放行（原始 from 保持，转发不产生额外身份改写——官方行为）。
    if (header.fromPeerId !== ws._peerId) {
      if (header.fromPeerId === this.config.serverPeerId || header.fromPeerId <= 0
          || this._isDirectlyConnected(ws, header.fromPeerId)) {
        this.counters.forgeries += 1;
        this.log.warn(
          `drop forged packet: conn_peer=${ws._peerId} claims from=${header.fromPeerId} ` +
          `to=${header.toPeerId} type=${header.packetType}`
        );
        return;
      }
      this.counters.forwardedFrom += 1;
      this.log.debug(
        `forward-from packet: conn_peer=${ws._peerId} claims from=${header.fromPeerId} ` +
        `to=${header.toPeerId} type=${header.packetType}`
      );
    }
    const target = this.pm.getPeer(ws._groupKey, header.toPeerId);
    if (!target || target === ws) return;
    if (target.readyState !== WS_OPEN) return;
    const out = bumpForward(fullMessage, MAX_FORWARD_COUNTER);
    if (!out) {
      this.log.debug(`forward counter exceeded: type=${header.packetType}`);
      return;
    }
    if (this._send(target, out)) this.counters.forwards += 1;
  }

  /**
   * v1.7 B4 / 复核修复：liveness echo 附着（官方 peer_conn_liveness.rs before_send
   * 同款）——本连接有待回显 token 时，将其附到下一个出站包（ECHO 位 + reserved
   * 字节），一次性消费。_send 与 _forward 共用，覆盖一切出站路径。
   */
  _attachEcho(ws, bytes) {
    if (!ws || ws._pendingEchoValid !== true) return bytes;
    ws._pendingEchoValid = false;
    const out = bytes.slice();
    out[9] = (out[9] & ~(HeaderFlags.LIVENESS_PROBE | HeaderFlags.LIVENESS_ECHO))
      | HeaderFlags.LIVENESS_ECHO;
    out[11] = ws._pendingEchoToken & 0xff;
    return out;
  }

  _send(ws, bytes) {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    // 出站硬闸：入站有 MAX_MESSAGE_BYTES，出站同样收口。正常路由推送受
    // 「分组条目上限 × 单条字节上限 < 本上限」自洽不变量保护（128×768B=96KB），
    // 永不触发本闸；触发即说明状态被异常注入，丢弃并计数（不关闭连接：
    // 毒状态由分组条目上限与老化负责清除）。
    // v1.7 复核修复：大小闸前移——echo 附着会消费 token，若先附着后丢帧，
    // 探针回显会被吞掉（echo 不改变长度，重排无副作用）
    if (bytes.length > this.config.maxMessageBytes) {
      this.counters.outboundDropped += 1;
      this.log.warn(
        `outbound frame dropped: ${bytes.length} > ${this.config.maxMessageBytes} (peer=${ws._peerId})`
      );
      return false;
    }
    // v1.7 B4：待回显 token 附着到本连接下一个出站包（探针后的第一个出站包
    // 通常就是 Pong）；旧实现（_handlePing 镜像 ECHO 位但不带 token）是残缺
    // 回显，本机制取代之
    bytes = this._attachEcho(ws, bytes);
    try {
      ws.send(bytes);
      this.counters.msgsOut += 1;
      this.counters.bytesOut += bytes.length;
      return true;
    } catch (e) {
      this.log.warn(`send to peer=${ws._peerId} failed: ${e.message}`);
      ws._closing = true;
      this._cleanupPeer(ws, 'send-failed');
      try { ws.close(); } catch { /* ignore */ }
      return false;
    }
  }

  _close(ws, code, reason, cause = '') {
    if (!ws) return;
    ws._closing = true;
    try {
      ws.close(code, reason);
    } catch { /* ignore */ }
    if (cause && ws._peerId != null) this._cleanupPeer(ws, cause);
  }

  /** 当前 socket 汇总计数（连接列表 / 总览 / stats 共用同一口径） */
  _socketCounts() {
    let total = 0;
    let handshaked = 0;
    for (const ws of this.state.getWebSockets()) {
      total += 1;
      if (ws._peerId != null) handshaked += 1;
    }
    return { total, handshaked, pending: total - handshaked };
  }

  _cleanupPeer(ws, cause) {
    if (ws._peerId == null || ws._groupKey == null) return;
    const { _peerId: peerId, _groupKey: groupKey, _networkName: networkName } = ws;
    ws._peerId = null;
    ws._groupKey = null;
    const removed = this.pm.removePeer(groupKey, peerId);
    if (removed) {
      this.audit.record('peers', {
        event: 'leave', groupKey, networkName, peerId, cause,
        ...(ws._clientIp ? { ip: ws._clientIp } : {}),
      });
      this._markDirty();
      this._broadcast(groupKey, peerId);
      this.log.info(`peer=${peerId} left group=${groupKey} (${cause})`);
    }
  }

  // -------------------------------------------------------------------
  // 路由推送
  // -------------------------------------------------------------------

  _pushRoute(ws, forceFull) {
    if (ws._peerId == null || ws._groupKey == null) return;
    const built = this.pm.buildRoutePush(
      ws._groupKey, ws._peerId, forceFull,
      ws._weAreInitiator, ws._serverSessionId
    );
    if (!built) return;
    // wire 层重组：有原始字节的 RoutePeerInfo 逐字节搬运（保留未知字段）
    const innerBytes = encodeRoutePush(built);
    const rpcBytes = buildRpcRequest({
      fromPeer: this.config.serverPeerId,
      toPeer: ws._peerId,
      descriptor: {
        // 官方语义：proto_name = prost 服务短名，与 service_name 相同
        protoName: 'OspfRouteRpc',
        serviceName: 'OspfRouteRpc',
        methodIndex: 1, // 官方 1-based：SyncRouteInfo 是 OspfRouteRpc 的第 1 个方法
        domainName: ws._domainName || '',
      },
      innerBytes,
      domainName: ws._domainName || 'public_server',
    });
    const sent = this._send(ws, buildPacket(
      this.config.serverPeerId, ws._peerId, PacketType.RpcReq, rpcBytes
    ));
    if (sent && typeof built.commit === 'function') built.commit();
  }

  _broadcast(groupKey, excludePeerId) {
    const g = this.pm.getGroup(groupKey);
    if (!g) return;
    for (const [pid, target] of g.peers) {
      if (pid === excludePeerId) continue;
      if (target.readyState !== WS_OPEN) continue;
      this._pushRoute(target, false);
    }
  }

  _queueBroadcast(groupKey, excludePeerId) {
    if (!groupKey) return;
    let excludes = this._pendingBroadcast.get(groupKey);
    if (!excludes) {
      excludes = new Set();
      this._pendingBroadcast.set(groupKey, excludes);
    }
    excludes.add(excludePeerId ?? null);
  }

  _broadcastSoon(groupKey, excludePeerId, now = Date.now()) {
    this._queueBroadcast(groupKey, excludePeerId);
    if (now - this._lastBroadcastFlushAt >= 250) this._flushPendingBroadcast(now);
  }

  _flushPendingBroadcast(now = Date.now()) {
    if (this._pendingBroadcast.size === 0) return;
    const pending = this._pendingBroadcast;
    this._pendingBroadcast = new Map();
    this._lastBroadcastFlushAt = now;
    for (const [groupKey, excludes] of pending) {
      const g = this.pm.getGroup(groupKey);
      if (!g) continue;
      // 多来源窗口必须覆盖所有目标：若把每个来源都排除，先发者会漏掉后发者的路由。
      // 单来源窗口仍排除自身；null 表示调用方明确要求全员推送。
      const broadcastAll = excludes.has(null) || excludes.size > 1;
      for (const [pid, target] of g.peers) {
        if (!broadcastAll && excludes.has(pid)) continue;
        if (target.readyState !== WS_OPEN) continue;
        this._pushRoute(target, false);
      }
    }
  }

  _chargeRouteSync(ws, bytes, groupKey, excludePeerId, now = Date.now()) {
    const burst = this.config.routeSyncBurstBytes;
    const rate = this.config.routeSyncRateBytesPerSec;
    if (!(burst > 0 && rate > 0) || !(bytes > 0)) return true;
    const previousAt = Number(ws._rsAt) || now;
    const previousBytes = ws._rsBytes === undefined ? burst : Number(ws._rsBytes) || 0;
    const elapsed = Math.max(0, now - previousAt);
    const available = Math.min(burst, previousBytes + elapsed * rate / 1000);
    ws._rsAt = now;
    ws._rsBytes = available;
    if (available < bytes) {
      // 只登记合并推送，不在这里冲刷；alarm/后续有额度的帧会带最新版本收敛。
      this._queueBroadcast(groupKey || ws._groupKey, excludePeerId ?? ws._peerId);
      return false;
    }
    ws._rsBytes = available - bytes;
    return true;
  }

  _rpcCtx() {
    return {
      pm: this.pm,
      config: this.config,
      log: this.log,
      counters: this.counters,
      rpcMerger: this.rpcMerger, // v1.7 B9：RPC 分片重组在途事务表
      markDirty: () => this._markDirty(),
      send: (ws, bytes) => this._send(ws, bytes),
      pushRoute: (ws, forceFull) => this._pushRoute(ws, forceFull),
      broadcast: (groupKey, excludePeerId) => this._broadcast(groupKey, excludePeerId),
      broadcastSoon: (groupKey, excludePeerId) => this._broadcastSoon(groupKey, excludePeerId),
      chargeRouteSync: (ws, bytes, groupKey, excludePeerId) => this._chargeRouteSync(ws, bytes, groupKey, excludePeerId),
      close: (ws, code, reason, cause) => this._close(ws, code, reason, cause),
      // 冷却戳写入后由 RPC 层立即持久化（防休眠重启丢失）
      saveAttachment: (ws) => this._saveAttachment(ws),
      // 冷却戳读取：内存优先，缺失（跨隔离体/休眠唤醒）时回落 attachment——
      // 保证冷却判定与实例调度方式无关（确定性防线）
      getStamp: (ws, key) => {
        const v = ws[key];
        if (typeof v === 'number' && v > 0) return v;
        const meta = this._loadAttachment(ws);
        return Number(meta && meta[key]) || 0;
      },
    };
  }

  // -------------------------------------------------------------------
  // Alarm：清扫 + 持久化
  // -------------------------------------------------------------------

  /**
   * v1.7 D5：kill 日计数（DO 口径）+1——UTC 日惰性重置，持久化挂 flush/alarm
   * 节奏（非逐次）。计数点：速率限流 4008 断开 + DO 层黑名单握手拒绝；
   * 边缘层 403 拒绝不经过 DO，不在此计数（与 blRejected 同口径边界）。
   */
  _killInc() {
    const today = utcDayStamp();
    if (this._killsDate !== today) {
      this._killsDate = today;
      this.counters.killsToday = 0;
    }
    this.counters.killsToday += 1;
    this._killsDirty = true;
  }

  /**
   * v1.7 C4：限流违规观察窗（单 IP 10 分钟滑动窗，DO 内存）——4008 断开即记录；
   * 窗内 ≥ AUTO_BLACKLIST_KILLS 次 → 自动对肇事 IP 拉黑（blacklistAdd socket 类，
   * reason 前缀 'auto rate-limit'，管理页黑名单可见、可一键解除）。
   * - 口径：仅统计 4008 速率限流断开（规划原文「4008/403」收窄——4013/403 命中者
   *   已在黑名单，无循环可言，计入窗口无增益；评估结论见规划文档 C4）；
   * - KV 写限幅评估结论：无需独立限幅器——自动路径走既有 10 分钟 flush 节奏
   *   （bl:socket ≤6 写/小时，天然满足 ≤30/小时）+ A4 日预算封顶；
   * - 解除拉黑时清窗（/internal/blacklist/delete 路由）= 给该 IP 重新观察的机会。
   */
  _noteRateLimitKill(ip) {
    if (!ip) return; // 本地 dev 无 CF-Connecting-IP / 极端环境缺头：不观察
    const now = Date.now();
    let arr = this._killWindow.get(ip);
    if (!arr) {
      if (this._killWindow.size >= AUTO_BLACKLIST_WINDOW_MAX_IPS) {
        const oldest = this._killWindow.keys().next().value;
        this._killWindow.delete(oldest); // FIFO 驱逐最旧 IP（防轮换 IP 撑爆内存）
      }
      arr = [];
      this._killWindow.set(ip, arr);
    }
    while (arr.length && now - arr[0] > AUTO_BLACKLIST_WINDOW_MS) arr.shift(); // 滑动窗修剪
    arr.push(now);
    if (arr.length < AUTO_BLACKLIST_KILLS) return;
    // 触发自动拉黑（blacklistAdd 幂等：已存在条目只刷新 ts/reason）
    const r = this.audit.blacklistAdd('socket', ip, {
      reason: `auto rate-limit: ${arr.length} kills/${AUTO_BLACKLIST_WINDOW_MS / 60_000}min`,
    });
    if (r && r.ok) {
      this.counters.autoBlacklisted += 1;
      this.log.warn(
        `auto rate-limit blacklist: ip=${ip} kills=${arr.length}/${AUTO_BLACKLIST_KILLS} `
        + `in ${AUTO_BLACKLIST_WINDOW_MS / 60_000}min${r.existed ? ' (refreshed)' : ''}`
      );
      arr.length = 0; // 拉黑后清窗（后续拒绝发生在升级/握手层，不再计入 4008 窗）
    }
  }

  /**
   * v1.7 A5：自计数增量（UTC 日惰性重置，killsToday 同款）。
   * v1.7.1 修复后这是 DO 计费口径估算的权威来源（所有模式都使用并持久化）：
   * billableMsgs（非协议 ping 的入站消息，20:1 折算）+ conns + alarms + http（非升级 DO 请求 1:1）。
   */
  _selfCountInc(field) {
    const today = utcDayStamp();
    if (this._selfCount.date !== today) {
      this._selfCount = { date: today, msgs: 0, billableMsgs: 0, conns: 0, alarms: 0, http: 0 };
    }
    if (typeof this._selfCount[field] !== 'number') this._selfCount[field] = 0;
    this._selfCount[field] += 1;
    this._selfCountDirty = true;
  }

  /**
   * v1.7.1 修复：DO 计费口径估算（替代账号级 analytics 原始请求数）。
   * 公式 = ceil(入站非 ping 消息 / 20) + 连接建立 + alarm 调用 + 非升级 HTTP 请求。
   * Cloudflare analytics 的 DO requests 是原始调用（WS 消息 1:1），不是计费数；
   * 直接用会造成约 20× 高估（生产实测 289,740 raw vs 计费约 1.5 万）。
   */
  _selfEstimate() {
    const today = utcDayStamp();
    if (this._selfCount.date !== today) {
      this._selfCount = { date: today, msgs: 0, billableMsgs: 0, conns: 0, alarms: 0, http: 0 };
      return 0;
    }
    // billableMsgs 缺失或为 0（旧测试/旧快照）时用总消息数兜底（宁可略高估）。
    const billable = Number(this._selfCount.billableMsgs) || Number(this._selfCount.msgs) || 0;
    return Math.ceil(billable / 20)
      + (Number(this._selfCount.conns) || 0)
      + (Number(this._selfCount.alarms) || 0)
      + (Number(this._selfCount.http) || 0);
  }

  /**
   * v1.7 A5：额度 shed 检查（alarm 内 15 分钟门控调用）。
   * 有凭证（CF_ACCOUNT_ID + CF_API_TOKEN）→ GraphQL 账号当日真实用量
   * （复用额度卡链路 _fetchQuota，出站调用不吃入站请求额度）；
   * 无凭证 → DO 自计数粗估（_selfEstimate）。
   * 滞回：≥90% 激活、<85% 清除；查询失败/形状异常不动作（不误清也不误激活）。
   *
   * 多房间：控制实例是唯一的判定者与全局 shed 键写入者（凭证模式整个部署每轮
   * 只查一次 GraphQL）；其余房间只做镜像与上报，不本地判定、不写 KV——否则
   * “KV=false/内存=true”会被当成写丢失而把清除撤销。
   */
  async _checkQuotaShed() {
    await this.audit.retryShedKvIfDirty();
    await this.audit._restoreShedFlags();
    if (this.multiRoom) {
      if (this.isGlobalControl) return this._controlShedCheck();
      try {
        await this._roomShedSync();
      } finally {
        await this._syncBlacklistIfStale();
      }
      return;
    }
    const epoch = this.audit._shedEpoch;
    const account = this.config.cfAccountId;
    const token = this.config.cfApiToken;
    let usage = null;
    let complete = true;
    if (account && token) {
      const r = await this._fetchQuota(account, token, Date.now());
      if (r && (r.source === 'cloudflare' || r.source === 'partial')) usage = Number(r.usage) || 0;
      complete = !!(r && r.source === 'cloudflare' && r.workersOk && r.doOk);
    } else {
      usage = this._selfEstimate();
    }
    // 手动清除/另一状态转换发生在 await 期间时，旧查询结果不得回写。
    if (epoch !== this.audit._shedEpoch || usage == null) return;
    const limit = FREE_DAILY_REQUESTS;
    if (!this.audit.shedActive && usage >= limit * SHED_ACTIVATE_RATIO) {
      await this.audit.setShedFlag(true);
      this._shedActivatedHere = true;
      this.log.warn(`quota shed ACTIVATED: usage=${usage}/${limit} (>=${SHED_ACTIVATE_RATIO * 100}%)`);
      return;
    }
    const today = utcDayStamp();
    const canClear = account && token
      ? complete
      : (this._shedActivatedHere || this.audit.shedDay !== today);
    if ((this.audit.shedActive || this.audit.shedEdgeActive)
      && usage < limit * SHED_RESUME_RATIO && canClear) {
      await this.audit.setShedFlag(false);
      this._shedActivatedHere = false;
      this.log.info(`quota shed cleared: usage=${usage}/${limit} (<${SHED_RESUME_RATIO * 100}%)`);
    }
  }

  async alarm() {
    await this._initPromise;
    const prearmAt = Date.now();
    // 先保留下一轮兜底闹钟，再执行任何可能抛错的业务；finally 只做有界第二次补偿。
    try {
      const current = await this.state.storage.getAlarm();
      if (current === null) await this.state.storage.setAlarm(prearmAt + this._nextAlarmDelay(prearmAt));
    } catch (e) {
      this.log.warn(`pre-arm alarm failed; finally retry pending: ${e.message}`);
    }
    try {
      await this._alarmBody();
    } catch (e) {
      this.log.error(`alarm body failed; keeping fallback schedule: ${e && e.stack || e}`);
    } finally {
      const now = Date.now();
      try {
        const current = await this.state.storage.getAlarm();
        const target = now + this._nextAlarmDelay(now);
        if (current === null || current > target) await this.state.storage.setAlarm(target);
      } catch (e) {
        this.log.warn(`re-arm alarm failed after bounded retry: ${e.message}`);
      }
    }
  }

  async _alarmBody() {
    await this._initPromise;
    // v1.7 复核修复：alarm 可能是 DO 代际的首个事件（持久化闹钟唤醒、无 fetch）——
    // 审计必须在任何 record/flush 之前完成恢复，否则快照会被未初始化数据覆盖
    await this._ensureAuditInit();
    const now = Date.now();
    const cfg = this.config;
    this.counters.alarmCount = (this.counters.alarmCount || 0) + 1; // v1.5 额度估算用
    this._selfCountInc('alarms'); // v1.7 A5：无凭证自计数（alarm 每次 = 1 个 DO 请求）
    this._maybeWriteDot(now); // v1.6 A5：AE 趋势打点（≥60s 一次，未绑定 AE 静默跳过）

    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== WS_OPEN) continue;
      const lastSeen = this._getLastSeen(ws);

      // 防线 a：未握手超时
      if (ws._peerId == null) {
        const connectedAt = this._loadAttachment(ws).connectedAt ?? now;
        if (now - connectedAt > cfg.handshakeTimeoutMs) {
          this.log.info('closing un-handshaked socket (timeout)');
          this._close(ws, WS_CLOSE.TIMEOUT, 'handshake timeout');
        }
        continue;
      }

      // 防线 b：空闲超时（超过客户端最大 ping 间隔 32s 的安全余量）
      if (now - lastSeen > cfg.peerIdleTimeoutMs) {
        this.log.info(`peer=${ws._peerId} idle timeout, closing`);
        this._close(ws, WS_CLOSE.TIMEOUT, 'idle timeout');
        this._cleanupPeer(ws, 'idle-timeout');
        continue;
      }

      // 防线 c：主动探活（半开连接会因写失败快速触发 close）
      if (cfg.serverPingIdleMs > 0 && now - lastSeen > cfg.serverPingIdleMs && !ws._serverPingSent) {
        ws._serverPingSent = true;
        this._send(ws, buildPacket(
          this.config.serverPeerId, ws._peerId, PacketType.Ping,
          randomBytes(8)
        ));
      }
    }

    // 幽灵节点老化（官方 clear_expired_peer 语义：不可达 90s / 死亡 3660s）
    const expiredRoutes = this.pm.cleanupExpiredRouteInfos(now);
    for (const { groupKey, removed } of expiredRoutes) {
      this._markDirty();
      this.log.info(`route info expired: group=${groupKey} peers=[${removed.join(',')}]`);
      this._broadcast(groupKey, null);
    }

    // 空分组自动删除（含路由条目与摘要注册解除）
    const deletedGroups = this.pm.autoDeleteEmptyGroups(cfg.groupAutoDeleteMs, now);
    for (const dg of deletedGroups) {
      this._markDirty();
      this.log.info(`group auto-deleted (empty): key=${dg.groupKey} network=${dg.networkName}`);
    }

    // 所有受攻击者控制的软状态都随 alarm 主动回收，不再只等下一次 RPC 懒清扫。
    this.pm._maybeCleanSessions();
    this.pm._maybeCleanPeerCenter();
    for (const group of this.pm.groups.values()) this.pm._boundConnVersions(group, now);

    // 路由广播合并窗的 alarm 兜底；空表零分配、零 I/O，不使用高频定时器。
    this._flushPendingBroadcast(now);

    // 持久化（脏数据节流，至少间隔 30s；立即场景由 _markDirty+短 alarm 处理）
    if (this._dirty && now - this._storageFlushAt >= 30_000) {
      await this._flushState();
    }

    // 留存清理（v1.6.0 C4）：至多每小时一次，按 AUDIT_RETENTION_DAYS 删过期记录
    if (cfg.auditRetentionDays > 0 && now - (this._lastPruneAt || 0) >= 3_600_000) {
      this._lastPruneAt = now;
      const pruned = this.audit.pruneExpired(now);
      if (pruned > 0) this.log.info(`audit retention pruned ${pruned} records (> ${cfg.auditRetentionDays}d)`);
    }

    // KV 审计刷盘：DO storage 脏即写；KV 镜像按 RECORD_FLUSH_MS 节流
    if (this.audit.isDirty()) {
      await this.audit.flush(now);
    }

    // v1.7 C5：黑名单降级恢复——init 时 KV 恢复失败则按 60s 节流重试
    //（成功即清除降级态；仅降级态存在，读配额 ≤5,760/天，评估见规划 §3 补录）
    if (this.audit.blDegraded && now - this._lastBlReloadAt >= 60_000) {
      this._lastBlReloadAt = now;
      await this.audit.reloadBlacklists();
    }
    if (this.isGlobalControl
        && this.audit._blRepublishPending
        && !(this.audit.blDegraded || this.audit._storageReadFailed)
        && now - (this._lastBlRepublishAt || 0) >= 60_000) {
      this._lastBlRepublishAt = now;
      const current = Number.isInteger(this.audit.blVersion) ? this.audit.blVersion : 0;
      this.audit.blVersion = current + 1;
      this.audit._blRepublishPending = false;
      this.audit._storageDirty = true;
      this.log.info(`blacklist resync version advanced to ${this.audit.blVersion}`);
    }

    // v1.7 A5：额度 shed 检查（15 分钟门控，≤96 次/天；有凭证走 GraphQL 账号用量，
    // 无凭证回退自计数粗估——评估见规划 §3「额度影响评估补录」）
    if (now - (this._lastShedCheckAt || 0) >= SHED_CHECK_MS
        || (this._quotaRetryAt > 0 && now >= this._quotaRetryAt)) {
      this._lastShedCheckAt = now;
      this._quotaRetryAt = 0;
      try {
        await this._checkQuotaShed();
      } catch (e) {
        this.log.warn(`quota shed check failed: ${e && e.message}`);
      }
    }

    // v1.7 D5：kill 日计数持久化（UTC 日重置；挂 flush/alarm 节奏，非逐次）
    if (this._killsDirty) {
      try {
        await this.state.storage.put(KILLS_KEY, {
          date: this._killsDate || utcDayStamp(),
          count: this.counters.killsToday,
        });
        this._killsDirty = false;
      } catch (e) {
        this.log.warn(`persist kills today failed: ${e.message}`);
      }
    }

    // v1.7.1 修复：自计数是 DO 计费口径估算的权威来源，所有模式都持久化
    //（此前凭证模式不落盘，DO 重启后当天用量归零导致低估）；≥60s 节流控制行写入量。
    if (this._selfCountDirty && now - (this._lastSelfCountPersistAt || 0) >= SELF_COUNT_PERSIST_MS) {
      try {
        await this.state.storage.put(SELF_COUNT_KEY, this._selfCount);
        this._selfCountDirty = false;
        this._lastSelfCountPersistAt = now;
      } catch (e) {
        this.log.warn(`persist self count failed: ${e.message}`);
      }
    }

    // v1.7 B9：RPC 重组事务 TTL 扫描（官方 server 10s 同款；feed 路径另有懒扫兜底）
    for (const [k, e] of this.rpcMerger) {
      if (now - e.lastAt > RPC_MERGER_TTL_MS) this.rpcMerger.delete(k);
    }

  }

  /**
   * 自适应 alarm 排程（v1.4.0）：返回距下次 alarm 的毫秒数。
   * - 有连接：min(sweepIntervalMs, 最早的 socket 事件时刻)，事件 =
   *   未握手超时截止 / 探活触发 / 空闲超时截止（探活先于空闲超时发生）；
   * - 无连接但有脏数据/审计待刷：sweepIntervalMs（尽快走完清扫落盘路径）；
   * - 完全空闲：sweepIdleIntervalMs（0 则退回 sweepIntervalMs）。
   * 下限 1000ms：防止事件截止时刻密集导致的秒级连环唤醒。
   */
  _nextAlarmDelay(now) {
    const cfg = this.config;
    let earliest = Infinity;
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== WS_OPEN) continue;
      if (ws._peerId == null) {
        const meta = this._loadAttachment(ws);
        const connectedAt = meta.connectedAt ?? now;
        earliest = Math.min(earliest, connectedAt + cfg.handshakeTimeoutMs);
        continue;
      }
      const lastSeen = this._getLastSeen(ws);
      if (cfg.serverPingIdleMs > 0) {
        earliest = Math.min(earliest, lastSeen + cfg.serverPingIdleMs);
      }
      earliest = Math.min(earliest, lastSeen + cfg.peerIdleTimeoutMs);
    }
    if (this._quotaRetryAt > 0) earliest = Math.min(earliest, this._quotaRetryAt);
    if (earliest !== Infinity) {
      return Math.max(1_000, Math.min(cfg.sweepIntervalMs, earliest - now));
    }
    // v1.7 复核修复：用 hasFlushableDirty——A4 预算跳过键（等待次日）不应把
    // 空闲房间从 idle 退避拉回 15s 节奏（否则 5,760 请求/天，抵消 A4/A5 目的）
    if (this._dirty || this.audit.hasFlushableDirty(now)) return cfg.sweepIntervalMs;
    const idle = cfg.sweepIdleIntervalMs > 0 ? cfg.sweepIdleIntervalMs : cfg.sweepIntervalMs;
    return idle;
  }

  _markDirty() {
    this._dirty = true;
    // 成员变化尽快落盘：仅在「无 alarm 或已有 alarm 比目标更晚」时才安排短 alarm。
    // v1.4.0 修复：原版无条件 setAlarm(now+2000) 会（a）持续抖动时把闹钟无限推迟
    // 造成清扫饥饿（幽灵节点/路由老化/落盘停摆），（b）产生冗余 storage 写，
    // （c）破坏自适应排程把房间拽回 2s 一醒。现在绝不推迟已有更早的闹钟。
    this._shortenAlarm(Date.now() + 2000);
  }

  _shortenAlarm(target) {
    const run = async () => {
      try {
        const current = await this.state.storage.getAlarm();
        if (current === null || current > target) await this.state.storage.setAlarm(target);
      } catch { /* 下一轮 alarm/状态变化仍会补偿 */ }
    };
    // 与握手截止共用串行链，避免并发 get/set 把较早闹钟覆盖回较晚时刻。
    this._alarmShortenPromise = (this._alarmShortenPromise || Promise.resolve())
      .catch(() => {})
      .then(run);
    return this._alarmShortenPromise;
  }

  async _flushState() {
    this._storageFlushAt = Date.now();
    const estimatedBytes = (snapshot) => {
      try { return utf8ByteLength(JSON.stringify(snapshot)); } catch { return Number.MAX_SAFE_INTEGER; }
    };
    const capacityError = (error, snapshot) => {
      const message = String(error && error.message || error || '');
      return /quota|over budget|too large|too many bytes|size limit|128\s*(?:kib|kb)|131072|exceed|storage.{0,40}limit/i.test(message)
        || estimatedBytes(snapshot) > 120 * 1024;
    };
    const attempt = async (tier, trimEntries = null) => {
      const snapshot = this.pm.toPersisted(tier === 0 ? null : {
        dropRaw: true, ...(trimEntries !== null ? { trimEntries } : {}),
      });
      try {
        await this.state.storage.put(STATE_KEY, snapshot);
        this._flushTier = tier;
        this._dirty = false;
        return true;
      } catch (e) {
        if (!capacityError(e, snapshot)) {
          this.log.warn(`flush state transient failure at tier=${tier}; preserving dirty full state: ${e.message}`);
          return null; // 网络/权限等瞬时错误：不继续固化降级形态
        }
        if (tier < 2) this.counters.flushDegraded += 1;
        this.log.warn(`flush state capacity failure at tier=${tier}${trimEntries !== null ? ` trim=${trimEntries}` : ''}: ${e.message}`);
        return false;
      }
    };
    try {
      if (this._flushTier <= 0) {
        const full = await attempt(0);
        if (full === true || full === null) { if (full === null) this._dirty = true; return; }
      }
      if (this._flushTier <= 1) {
        const withoutRaw = await attempt(1);
        if (withoutRaw === true || withoutRaw === null) { if (withoutRaw === null) this._dirty = true; return; }
      }
      for (const trimEntries of [16, 8, 4, 2, 1, 0]) {
        const trimmed = await attempt(2, trimEntries);
        if (trimmed === true || trimmed === null) { if (trimmed === null) this._dirty = true; return; }
      }
      this._dirty = true;
      this.log.warn('flush state failed at every trim tier; dirty full state retained');
    } catch (e) {
      this._dirty = true;
      this.log.warn(`flush state failed; dirty state retained: ${e.message}`);
    }
  }

  // -------------------------------------------------------------------
  // 管理端操作（由 Worker 入口鉴权后经 /internal/* 调用）
  // -------------------------------------------------------------------

  /**
   * /internal/state 与 /internal/stats 共用的配置视图。
   * 白名单式输出——cfApiToken 等敏感项绝不进入（cfAccountId 亦不列出）。
   */
  _configView() {
    const c = this.config;
    return {
      // —— 既有对外字段（顺序与语义保持不变）——
      serverHostname: c.serverHostname,
      serverVersionStr: c.serverVersionStr,
      serverNetworkName: c.serverNetworkName,
      avoidRelayData: c.avoidRelayData,
      relayData: c.relayData,
      strictDigest: c.strictDigest,
      maxPeersPerRoom: c.maxPeersPerRoom,
      maxPeersPerGroup: c.maxPeersPerGroup,
      maxConnsPerIp: c.maxConnsPerIp,
      maxMessageBytes: c.maxMessageBytes,
      msgRateLimitPerSec: c.msgRateLimitPerSec,
      handshakeTimeoutMs: c.handshakeTimeoutMs,
      peerIdleTimeoutMs: c.peerIdleTimeoutMs,
      serverPingIdleMs: c.serverPingIdleMs,
      sweepIntervalMs: c.sweepIntervalMs,
      sweepIdleIntervalMs: c.sweepIdleIntervalMs,
      digestValidation: !!c.networkSecrets,
      routeInfoTtlMs: c.routeInfoTtlMs,
      routeInfoUnreachableMs: c.routeInfoUnreachableMs,
      groupAutoDeleteMs: c.groupAutoDeleteMs,
      // 资源滥用防线
      maxSyncItems: c.maxSyncItems,
      maxRouteInfoBytes: c.maxRouteInfoBytes,
      maxRoutesPerGroup: c.maxRoutesPerGroup,
      maxDirectPeersReport: c.maxDirectPeersReport,
      peerCenterMaxTotal: c.peerCenterMaxTotal,
      fullResyncCooldownMs: c.fullResyncCooldownMs,
      routeSyncBurstBytes: c.routeSyncBurstBytes,
      routeSyncRateBytesPerSec: c.routeSyncRateBytesPerSec,
      // —— v1.6.2 补齐：协议与运维参数此前不可见 ——
      maxNetworkNameBytes: c.maxNetworkNameBytes,
      recordFlushMs: c.recordFlushMs,
      recordDefaultLimit: c.recordDefaultLimit,
      blacklistLimit: c.blacklistLimit,
      adminAudit: c.adminAudit,
      adminAuditLimit: c.adminAuditLimit,
      auditIpMask: c.auditIpMask,
      auditRetentionDays: c.auditRetentionDays,
      cfScriptName: c.cfScriptName,
      aeDataset: c.aeDataset,
    };
  }

  /** 管理端操作收尾：审计记录 + 强制刷盘（管理操作低频，每次 1 次 KV 写） */
  async _adminOp(adminIp, action, meta = {}) {
    this.audit.adminTouch(adminIp, 'op', { action, ...meta });
    await this.audit.flush(Date.now(), { forceKv: true });
  }

  /**
   * 分页状态快照（管理端按 tab 拉取；sockets tab 由本层处理，其余委托 pm）。
   * params: {tab, offset, limit, groupKey}
   */
  _snapshotState(params = {}) {
    const tab = String(params.tab || 'overview');
    const offset = Number.isInteger(params.offset) && params.offset > 0 ? params.offset : 0;
    const limit = Number.isInteger(params.limit) && params.limit > 0
      ? Math.min(200, params.limit) : 50;

    let snap;
    if (tab === 'sockets') {
      const items = [];
      for (const ws of this.state.getWebSockets()) {
        items.push({
          socketId: ws._socketId ?? null,
          peerId: ws._peerId ?? null,
          groupKey: ws._groupKey ?? null,
          handshaked: ws._peerId != null,
          connectedAt: ws._connectedAt ?? null,
          lastSeen: this._getLastSeen(ws),
          ...(ws._clientIp ? { ip: ws._clientIp } : {}),
        });
      }
      items.sort((a, b) => (b.connectedAt || 0) - (a.connectedAt || 0));
      snap = {
        tab,
        total: items.length,
        offset,
        limit,
        items: items.slice(offset, offset + limit),
        stats: this._socketCounts(),
      };
    } else {
      snap = this.pm.snapshotState({
        tab,
        offset,
        limit,
        groupKey: params.groupKey,
        getLastSeen: (ws) => this._getLastSeen(ws),
      });
    }
    // 总览补充：连接列表统计（侧边栏计数）+ 审计（记录/黑名单）概览
    if (tab === 'overview') {
      snap.stats = snap.stats || {};
      snap.stats.sockets = this._socketCounts();
      snap.stats.audit = {
        records: this.audit._counts(),
        blacklist: this.audit.blacklistCounts(),
        kvEnabled: !!this.audit.kv,
        // v1.7 复核修复：A4 预算视图补齐——管理页统计卡读 s.audit.kvBudget，
        // 此前只有 /internal/stats 的 _stats() 提供，/api/state 缺字段导致
        // 页面恒显示 fallback 值（0/900）
        kvBudget: { ...this.audit.kvBudget, budget: KV_WRITE_DAILY_BUDGET },
      };
    }
    return {
      ok: true,
      ...snap,
      startedAt: this.startedAt,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      serverPeerId: this.config.serverPeerId,
      counters: this.counters,
      // v1.7 复核修复：C5/D5/A5 降级态数据源补齐（管理页统计卡与 shed 横幅读
      // s.blDegraded / s.shed；此前只在 _stats()/prometheus 提供）
      blDegraded: !!this.audit.blDegraded,
      shed: this.audit.shedActive === true || this.audit.shedEdgeActive === true,
      shedEdge: this.audit.shedEdgeActive === true,
      shedSource: this.audit.shedActive && this.audit.shedEdgeActive
        ? 'active+edge' : (this.audit.shedActive ? 'active' : (this.audit.shedEdgeActive ? 'edge' : 'none')),
      selfEstimate: this._selfEstimate(),
      selfCount: { ...this._selfCount },
      config: this._configView(),
    };
  }

  /**
   * 删除分组（管理端，支持批量）：断开组内全部连接、清除路由/会话数据，
   * 并在无同网络兄弟分组时删除摘要注册表条目。
   * 完整 groupKey（网络名:摘要）进入 digest 黑名单，后续同名同摘要握手被拒绝。
   * body: {groupKey} | {groupKeys:[]} | {networkName} | {all:true}
   */
  async _deleteGroups(body, adminIp = '') {
    const targets = [];
    if (body && Array.isArray(body.groupKeys)) {
      for (const raw of body.groupKeys) {
        const gk = String(raw);
        if (this.pm.groups.has(gk) && !targets.includes(gk)) targets.push(gk);
      }
    } else if (body && body.all === true) {
      for (const gk of this.pm.groups.keys()) targets.push(gk);
    } else if (body && body.groupKey) {
      const gk = String(body.groupKey);
      if (this.pm.groups.has(gk)) targets.push(gk);
    } else if (body && body.networkName) {
      const name = String(body.networkName);
      for (const gk of this.pm.groups.keys()) {
        const g = this.pm.groups.get(gk);
        if ((g.networkName || gk.slice(0, gk.lastIndexOf(':'))) === name) targets.push(gk);
      }
    } else {
      return { ok: false, error: 'groupKey / groupKeys / networkName / all required' };
    }

    const deleted = [];
    for (const gk of targets) {
      const info = this.pm.clearGroup(gk);
      let closed = 0;
      for (const ws of this.state.getWebSockets()) {
        if (ws._groupKey === gk) {
          this._cleanupPeer(ws, 'group-deleted');
          this._close(ws, WS_CLOSE.GROUP_DELETED, 'group deleted');
          closed += 1;
        }
      }
      // 黑名单（digest 类，v1.4.2 安全加固）：拉黑「网络名+摘要」完整粒度——
      // 被删分组对应的抢占者摘要被精确拦截，同网络其它摘要（正主）不受影响；
      // 原先拉黑纯网络名会让管理员操作反而封锁合法用户。
      this.audit.blacklistAdd('digest', gk, {
        reason: 'group deleted by admin', networkName: info.networkName, origin: 'admin',
      });
      deleted.push({ groupKey: gk, networkName: info.networkName, closedPeers: closed });
      this.log.info(`admin: group deleted key=${gk} network=${info.networkName} closed=${closed}`);
    }
    if (deleted.length) {
      this._dirty = true;
      await this._flushState();
    }
    await this._adminOp(adminIp, 'group-delete', { count: deleted.length });
    return { ok: true, deleted };
  }

  /**
   * 踢出节点（管理端，支持批量）：关闭连接并广播路由更新。
   * body: {groupKey, peerId} | {peers: [{groupKey, peerId}]}
   */
  _kickPeers(body) {
    const kicks = [];
    if (body && Array.isArray(body.peers)) {
      for (const p of body.peers) {
        if (p && p.groupKey) kicks.push({ groupKey: String(p.groupKey), peerId: Number(p.peerId) });
      }
    } else if (body && body.groupKey) {
      kicks.push({ groupKey: String(body.groupKey), peerId: Number(body.peerId) });
    }
    if (!kicks.length) {
      return { ok: false, error: 'peers (array) or groupKey+peerId required' };
    }
    const kicked = [];
    const notFound = [];
    for (const { groupKey, peerId } of kicks) {
      if (!Number.isInteger(peerId) || peerId <= 0) continue;
      const ws = this.pm.getPeer(groupKey, peerId);
      if (!ws) { notFound.push({ groupKey, peerId }); continue; }
      this._cleanupPeer(ws, 'kicked');
      this._close(ws, WS_CLOSE.KICKED, 'kicked');
      // 黑名单（peer 类）：该 PeerId 后续握手被拒
      this.audit.blacklistAdd('peer', peerId, { reason: 'kicked by admin', groupKey, origin: 'admin' });
      kicked.push({ groupKey, peerId });
      this.log.info(`admin: kicked peer=${peerId} group=${groupKey}`);
    }
    return { ok: true, kicked, notFound };
  }

  /**
   * 删除路由条目（管理端，支持批量）：body: {groupKey, peerIds:[]}
   */
  _deleteRouteInfos(body) {
    const groupKey = String((body && body.groupKey) || '');
    const peerIds = Array.isArray(body && body.peerIds) ? body.peerIds : [];
    if (!groupKey || !peerIds.length) {
      return { ok: false, error: 'groupKey and peerIds required' };
    }
    const r = this.pm.clearRouteInfos(groupKey, peerIds);
    if (r.ok && r.removed.length) {
      this._markDirty();
      this._broadcast(groupKey, null);
      this.log.info(`admin: route infos deleted group=${groupKey} peers=[${r.removed.join(',')}]`);
    }
    return r;
  }

  /**
   * 删除摘要注册项（管理端，支持批量）：body: {networkNames:[]}
   * 同时清除使用该摘要的分组（关闭其连接）。
   * 网络名同时进入黑名单 digest 类（该网络名的后续握手被拒）。
   */
  async _deleteDigests(body, adminIp = '') {
    const networkNames = Array.isArray(body && body.networkNames)
      ? body.networkNames.map(String)
      : (body && body.networkName ? [String(body.networkName)] : []);
    if (!networkNames.length) {
      return { ok: false, error: 'networkNames required' };
    }
    const r = this.pm.deleteDigests(networkNames);
    // 黑名单（digest 类，v1.4.2 安全加固）：按被删注册的完整「网络名:摘要」
    // 粒度拉黑——被删的抢占者摘要被拦截，同网络其它摘要不受影响
    //（本操作用于解锁抢占，拉黑整个网络名会连正主一并封锁）。
    for (const x of r.results || []) {
      if (!x.existed) continue;
      this.audit.blacklistAdd('digest', `${x.networkName}:${x.digest}`, {
        reason: 'digest deleted by admin', networkName: x.networkName, origin: 'admin',
      });
    }
    // 关闭被清除分组内的连接（分组已删，按 socket 的 groupKey 匹配）
    let closedTotal = 0;
    const clearedGroupKeys = new Set(
      (r.results || []).filter((x) => x.existed).map((x) => `${x.networkName}:${x.digest}`)
    );
    if (clearedGroupKeys.size > 0) {
      for (const ws of this.state.getWebSockets()) {
        if (ws._groupKey == null || !clearedGroupKeys.has(ws._groupKey)) continue;
        this._cleanupPeer(ws, 'digest-deleted');
        this._close(ws, WS_CLOSE.DIGEST_DELETED, 'digest deleted');
        closedTotal += 1;
      }
    }
    if (closedTotal > 0 || (r.results || []).some((x) => x.existed)) {
      this._dirty = true;
      await this._flushState();
      this.log.info(`admin: digests deleted names=[${networkNames.join(',')}] closed=${closedTotal}`);
    }
    await this._adminOp(adminIp, 'digest-delete', { count: networkNames.length });
    return { ok: true, ...r, closedPeers: closedTotal };
  }

  /**
   * 删除 PeerCenter 互联表条目（管理端，支持批量）：body: {groupKey, peerIds:[]}
   */
  _deletePeerCenter(body) {
    const groupKey = String((body && body.groupKey) || '');
    const peerIds = Array.isArray(body && body.peerIds) ? body.peerIds : [];
    if (!groupKey || !peerIds.length) {
      return { ok: false, error: 'groupKey and peerIds required' };
    }
    const r = this.pm.clearPeerCenter(groupKey, peerIds);
    if (r.ok && r.removed.length) {
      // PeerCenter 是可重建内存软状态，不进入 room_state；不要触发无效果路由落盘。
      this.log.info(`admin: peercenter entries deleted group=${groupKey} peers=[${r.removed.join(',')}]`);
    }
    return r;
  }

  /**
   * 断开连接（管理端，支持批量）：body: {socketIds:[]}
   * 已知客户端 IP 同时进入黑名单 socket 类（该 IP 的后续连接被拒）。
   */
  _closeSockets(body) {
    const socketIds = Array.isArray(body && body.socketIds)
      ? body.socketIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    if (!socketIds.length) {
      return { ok: false, error: 'socketIds required' };
    }
    const wanted = new Set(socketIds);
    const closed = [];
    const notFound = [...wanted];
    for (const ws of this.state.getWebSockets()) {
      const id = ws._socketId;
      if (id == null || !wanted.has(id)) continue;
      // 黑名单（socket 类）：该客户端 IP 的后续连接被拒
      if (ws._clientIp) {
        this.audit.blacklistAdd('socket', ws._clientIp, {
          reason: 'closed by admin', origin: 'admin', ...(id != null ? { socketId: id } : {}),
        });
      }
      this._cleanupPeer(ws, 'admin-closed');
      this._close(ws, WS_CLOSE.ADMIN_CLOSED, 'closed by admin');
      closed.push(id);
      const idx = notFound.indexOf(id);
      if (idx >= 0) notFound.splice(idx, 1);
    }
    if (closed.length) this.log.info(`admin: sockets closed ids=[${closed.join(',')}]`);
    return { ok: true, closed, notFound };
  }

  // -------------------------------------------------------------------
  // 统计
  // -------------------------------------------------------------------

  _stats() {
    const groups = {};
    for (const [gk, g] of this.pm.groups) {
      groups[gk] = {
        networkName: g.networkName || gk.slice(0, gk.lastIndexOf(':')),
        peers: Array.from(g.peers.keys()),
        knownInfos: g.infos.size,
      };
    }
    // 连接列表统计（v1.6.0 补齐：此前 JSON 只含 peers/groups 总数）
    return {
      ok: true,
      startedAt: this.startedAt,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      serverPeerId: this.config.serverPeerId,
      totalPeers: this.pm.totalPeers(),
      groupCount: this.pm.groupCount(),
      groups,
      counters: this.counters,
      sockets: this._socketCounts(),
      // v1.7 D5：黑名单降级态（prometheus gauge easytier_blacklist_degraded / 总览红显）
      blDegraded: !!this.audit.blDegraded,
      // v1.7 A5：额度 shed 激活态（prometheus gauge easytier_shed_active / 总览红显 +
      // 额度卡横幅；激活期间新连接被 429 拒绝，存量会话不受影响）
      shed: this.audit.shedActive === true || this.audit.shedEdgeActive === true,
      shedEdge: this.audit.shedEdgeActive === true,
      shedSource: this.audit.shedActive && this.audit.shedEdgeActive
        ? 'active+edge' : (this.audit.shedActive ? 'active' : (this.audit.shedEdgeActive ? 'edge' : 'none')),
      selfEstimate: this._selfEstimate(),
      selfCount: { ...this._selfCount },
      audit: {
        kvEnabled: !!this.audit.kv,
        records: this.audit._counts(),
        blacklist: this.audit.blacklistCounts(),
        // v1.7 A4：KV 写日预算用量（date=UTC 日戳 / used=尝试数 / budget=上限）
        kvBudget: { ...this.audit.kvBudget, budget: KV_WRITE_DAILY_BUDGET },
      },
      // v1.6.0：config 对齐管理端白名单（此前仅 6 项，落后多个版本）
      config: this._configView(),
    };
  }

  // -------------------------------------------------------------------
  // 账号级真实额度（v1.6.0 A6）
  // -------------------------------------------------------------------

  /**
   * 额度查询（恒 200，响应恒带 ok:true —— 管理端统一门禁字段，与 /internal/trends
   * 同约定；前端按 source 渲染三态）：
   * - unconfigured：未配置 CF_ACCOUNT_ID/CF_API_TOKEN（零配置行为不变）；
   * - cloudflare：真实数据（DO storage 缓存 5 分钟，失败缓存 1 分钟）；
   * - unavailable：查询失败（凭证失效/API 变更等），管理页回退估算。
   * 响应体绝不包含 CF_API_TOKEN（仅聚合计数）。
   */
  async _handleQuota() {
    const account = this.config.cfAccountId;
    const token = this.config.cfApiToken;
    if (!account || !token) {
      return Response.json({ ok: true, source: 'unconfigured', dailyQuota: FREE_DAILY_REQUESTS });
    }
    const now = Date.now();
    try {
      const cached = await this.state.storage.get(QUOTA_CACHE_KEY);
      // 形状守卫：只复用当前口径完整的缓存（DO 维必须是数值估算且 doOk=true），
      // 任何旧版/损坏形状都重新查询——宁可多一次出站，不显示自相矛盾的额度卡。
      if (cached && typeof cached.fetchedAt === 'number'
          && typeof cached.doRequests === 'number' && cached.doOk === true) {
        const ttl = cached.source === 'cloudflare' ? QUOTA_CACHE_MS : QUOTA_FAIL_CACHE_MS;
        if (now - cached.fetchedAt < ttl) {
          return Response.json({ ok: true, ...cached, cached: true });
        }
      }
    } catch { /* 缓存读失败 → 直接查询 */ }
    // v1.7.1 修复：多房间控制实例汇总各房间上报 + 自身估算，作为部署级 DO 口径。
    const doUsage = this.multiRoom && this.isGlobalControl
      ? this._aggregateSelfReports().usage
      : null;
    const result = await this._fetchQuota(account, token, now, doUsage);
    try {
      await this.state.storage.put(QUOTA_CACHE_KEY, result);
    } catch { /* 缓存写失败不影响返回 */ }
    return Response.json({ ok: true, ...result, cached: false });
  }

  /** Workers 维度查询：按日聚合优先，方言/形状失败时回退既有小时桶查询。 */
  async _fetchWorkersQuota(account, token, now) {
    const untilDate = new Date(now);
    const since = new Date(Date.UTC(
      untilDate.getUTCFullYear(), untilDate.getUTCMonth(), untilDate.getUTCDate()
    ));
    const execute = async (query, variables, field) => {
      try {
        const res = await fetchWithTimeout('https://api.cloudflare.com/client/v4/graphql', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ query, variables }),
        }, 5000);
        const j = await res.json();
        if (!res.ok || (j.errors && j.errors.length)) {
          const msg = (j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${res.status}`;
          return { source: 'unavailable', error: String(msg).slice(0, 200), fetchedAt: now };
        }
        const rows = j?.data?.viewer?.accounts?.[0]?.[field];
        if (!Array.isArray(rows)) return { source: 'unavailable', error: 'unexpected graphql shape', fetchedAt: now };
        let requests = 0; let subrequests = 0; let errors = 0;
        for (const row of rows) {
          const s = (row && row.sum) || {};
          requests += Number(s.requests) || 0;
          subrequests += Number(s.subrequests) || 0;
          errors += Number(s.errors) || 0;
        }
        return {
          source: 'cloudflare', requests, subrequests, errors,
          sinceIso: since.toISOString(), untilIso: untilDate.toISOString(),
          scriptName: null, workerScope: 'account', fetchedAt: now,
        };
      } catch (e) {
        return { source: 'unavailable', error: String((e && e.message) || e).slice(0, 200), fetchedAt: now };
      }
    };

    // v1.7.1 修复：日聚合查询抽到模块级（边缘层复用同一 Workers 维事实源）。
    const primaryRaw = await fetchWorkersDailyRequests(account, token, now);
    const primary = primaryRaw.ok
      ? {
        source: 'cloudflare', requests: primaryRaw.requests, subrequests: primaryRaw.subrequests,
        errors: primaryRaw.errors, sinceIso: primaryRaw.sinceIso, untilIso: primaryRaw.untilIso,
        scriptName: null, workerScope: 'account', fetchedAt: now,
      }
      : { source: 'unavailable', error: primaryRaw.error, fetchedAt: now };
    if (primary.source === 'cloudflare') return primary;

    // 兼容既有 mock/旧方言；只有主查询失败才多这一次出站调用。
    const hourlyQuery = `query($account: String!, $since: Time!, $until: Time!) {
      viewer { accounts(filter: { accountTag: $account }) {
        workersInvocationsAdaptive(
          limit: 1000,
          filter: { datetime_geq: $since, datetime_leq: $until },
          orderBy: [datetimeHour_ASC]
        ) { dimensions { datetimeHour scriptName } sum { requests subrequests errors } }
      } }
    }`;
    const fallback = await execute(hourlyQuery, {
      account, since: since.toISOString(), until: untilDate.toISOString(),
    }, 'workersInvocationsAdaptive');
    if (fallback.source !== 'cloudflare') {
      fallback.error = `${primary.error || 'primary unavailable'}; fallback: ${fallback.error || 'unavailable'}`.slice(0, 200);
    }
    return fallback;
  }

  /**
   * v1.7.1 修复（生产实测）：双维口径编排。
   * - Workers 维 = GraphQL 账号级日聚合（Worker 免费额度本就账号级，数字准确）；
   * - DO 维 = 服务端计费口径估算（入站非 ping 消息÷20 + 连接 + alarm + 非升级 HTTP）。
   *   **不能**使用 analytics 的 DO requests：那是原始调用数（WS 消息 1:1），不是
   *   计费数（生产实测 289,740 raw vs 计费约 1.5 万，直接当阈值会 20× 误判）。
   * 多房间控制实例传入各房间上报合计 + 自身估算（doUsage）；其余实例用本 DO 估算。
   * Workers 维度失败时 source=partial：DO 估算仍可触发激活，但不可据此清除
   * （未知 Workers 墙不误清）。doOk 恒 true（DO 维为本地计数，无远端失败）。
   */
  async _fetchQuota(account, token, now, doUsage = null) {
    const w = await this._fetchWorkersQuota(account, token, now);
    const wOk = !!(w && w.source === 'cloudflare');
    const doEst = doUsage != null && Number.isFinite(Number(doUsage))
      ? Math.max(0, Number(doUsage))
      : this._selfEstimate();
    const requests = wOk ? Number(w.requests) || 0 : null;
    const usage = wOk ? Math.max(requests, doEst) : doEst;
    return {
      source: wOk ? 'cloudflare' : 'partial',
      requests,
      doRequests: doEst,
      workersOk: wOk,
      doOk: true,
      workerError: wOk ? null : String((w && w.error) || 'unavailable').slice(0, 200),
      doError: null,
      usage,
      subrequests: wOk ? w.subrequests : null,
      errors: wOk ? w.errors : null,
      sinceIso: w && w.sinceIso,
      untilIso: w && w.untilIso,
      scriptName: null,
      workerScope: 'account',
      dailyQuota: FREE_DAILY_REQUESTS,
      fetchedAt: now,
      degraded: !wOk,
    };
  }

  // -------------------------------------------------------------------
  // Analytics Engine 趋势打点与查询（v1.6.0 A5/D2）
  // -------------------------------------------------------------------

  /**
   * alarm 周期打点：每 ≥60s 一个数据点（空闲退避时随 alarm 间隔自然变稀疏）。
   * 列映射（后续 AE SQL 按列号引用，勿调换顺序）：
   *   double1 在线节点数 | double2 分组数 | double3 收包累计 | double4 发包累计
   *   double5 流量累计(字节) | double6 累计连接 | double7 协议错误 | double8 alarm 累计
   * blob1 服务端版本（低基数）。计数器随 DO 重启归零属预期（趋势按增量/钳零展示）。
   * 未绑定 AE（env.AE 缺失）时静默跳过——零配置行为不变。
   */
  _maybeWriteDot(now) {
    const ae = this.env && this.env.AE;
    if (!ae || typeof ae.writeDataPoint !== 'function') return;
    if (now - (this._lastDotAt || 0) < AE_DOT_INTERVAL_MS) return;
    this._lastDotAt = now;
    try {
      ae.writeDataPoint({
        indexes: ['relay'],
        // blob1=版本，blob2=房间，blob3=实例代次；不要用旧累计值的 min/max 跨代次求差。
        blobs: [this.config.serverVersionStr || '', this.config.roomId || 'global', this.instanceId],
        doubles: [
          this.pm.totalPeers(),
          this.pm.groupCount(),
          this.counters.msgsIn || 0,
          this.counters.msgsOut || 0,
          (this.counters.bytesIn || 0) + (this.counters.bytesOut || 0),
          this.counters.connsTotal || 0,
          this.counters.errors || 0,
          this.counters.alarmCount || 0,
        ],
      });
    } catch (e) {
      this.log.warn(`ae writeDataPoint failed: ${e && e.message || e}`);
    }
  }

  /**
   * 趋势查询（恒 200，前端按 source 渲染）：
   * - unconfigured：未绑定 AE 或未配 CF 凭证（reason: ae_not_bound / credentials_missing）；
   * - ae：返回分桶点列 [{t, peers, msgsPerMin}]。
   * 首选 SQL 服务端分桶（intDiv/toUInt32）；该查询失败时回退原始点查询 +
   * 服务端 JS 聚合（AE SQL 方言未文档化全部函数，防御式兼容）。
   * 结果缓存 5 分钟（防 30s 自动刷新打爆 SQL API）。
   */
  async _handleTrends(url) {
    const ae = this.env && this.env.AE;
    const account = this.config.cfAccountId;
    const token = this.config.cfApiToken;
    if (!ae || !account || !token) {
      return Response.json({
        ok: true, source: 'unconfigured',
        reason: !ae ? 'ae_not_bound' : 'credentials_missing',
      });
    }
    const window = url.searchParams.get('window') === '7d' ? '7d' : '24h';
    const now = Date.now();
    // v1.7.1 修复：缓存键升级，避免部署后 5 分钟内继续返回旧口径（含 fallback）的坏缓存。
    const cacheKey = 'trends_cache_v2_' + window;
    try {
      const cached = await this.state.storage.get(cacheKey);
      if (cached && typeof cached.fetchedAt === 'number' && now - cached.fetchedAt < TRENDS_CACHE_MS) {
        return Response.json({ ...cached, cached: true });
      }
    } catch { /* 缓存读失败 → 直接查询 */ }
    const hours = window === '7d' ? 168 : 24;
    const bucketSec = TRENDS_BUCKET_SEC[window];
    let result;
    try {
      result = await this._trendsSqlBuckets(account, token, hours, bucketSec, now);
    } catch (e) {
      // SQL 分桶查询失败（方言差异/超时等）→ 回退原始点 JS 聚合。
      // v1.7.1 修复：记录失败原因（此前只体现在响应的 fallback:true，日志不可见）。
      this.log.warn(`trends bucket sql failed; falling back to raw scan: ${e && e.message}`);
      try {
        result = await this._trendsRawFallback(account, token, hours, bucketSec, now);
      } catch (e2) {
        this.log.warn(`trends raw fallback failed: ${e2 && e2.message}`);
        result = { source: 'unavailable', error: String((e2 && e2.message) || e2).slice(0, 200), fetchedAt: now };
      }
    }
    const payload = { ok: true, window, bucketSec, ...result };
    try {
      await this.state.storage.put(cacheKey, payload);
    } catch { /* 缓存写失败不影响返回 */ }
    return Response.json(payload);
  }

  /**
   * SQL 服务端分桶查询：返回 {source:'ae', points, fetchedAt} 或抛错。
   * msgsPerMin = 桶内收包累计增量 / 桶长分钟（DO 重启导致负增量钳为 0）。
   * mi0/mi1 = 桶内首/末计数值：argMin/argMax 形态按 timestamp 取首末
   * （对单调计数器与 min/max 等价且语义更准）；min/max 形态沿用旧语义。
   */
  async _trendsSqlBuckets(account, token, hours, bucketSec, now) {
    const { rows } = await this._aeSqlTry(token, this._trendsSqlForms(hours, bucketSec, 'buckets'));
    const buckets = new Map();
    for (const row of rows) {
      // bucket 兼容三种返回形态：unix 秒数 / 秒数字符串 / toStartOfInterval 的
      // "YYYY-MM-DD HH:MM:SS"（parseAeTimestamp 统一解析；无效行跳过不伪造 0 桶）。
      const t = parseAeTimestamp(row.bucket);
      if (!Number.isFinite(t)) continue;
      const cur = buckets.get(t) || { peerSum: 0, n: 0, delta: 0 };
      cur.peerSum += Number(row.peers) || 0;
      cur.n += 1;
      // v1.7.1 修复（方案 A）：恢复 v1.7.0 已验证的桶内 max-min 增量算法——
      // 旧数据没有 blob3（实例代次），历史点必须照常出速率（跨重启桶内可能有
      // 一次尖峰，属可接受的旧行为）。
      cur.delta += Math.max(0, (Number(row.mi1) || 0) - (Number(row.mi0) || 0));
      buckets.set(t, cur);
    }
    const points = [];
    for (const [t, cur] of buckets) {
      points.push({
        t,
        peers: Math.round((cur.peerSum / Math.max(1, cur.n)) * 10) / 10,
        msgsPerMin: Math.round(cur.delta / (bucketSec / 60)),
      });
    }
    points.sort((a, b) => a.t - b.t);
    return { source: 'ae', points, fetchedAt: now };
  }

  /** 回退：原始点查询（≤LIMIT 10000）+ 服务端 JS 分桶聚合 */
  async _trendsRawFallback(account, token, hours, bucketSec, now) {
    const { rows } = await this._aeSqlTry(token, this._trendsSqlForms(hours, bucketSec, 'raw'));
    const buckets = new Map();
    const sorted = rows.map((row) => ({ row, t: parseAeTimestamp(row.timestamp) }))
      .filter((item) => Number.isFinite(item.t)).sort((a, b) => a.t - b.t);
    for (const { row, t } of sorted) {
      const bucket = Math.floor(t / (bucketSec * 1000)) * bucketSec * 1000;
      const cur = buckets.get(bucket) || { peerSum: 0, n: 0, delta: 0, lastByBoot: new Map() };
      const boot = String(row.blob3 || 'legacy');
      const value = Number(row.double3) || 0;
      const previous = cur.lastByBoot.get(boot);
      // 同一代次只累加正向差；下降代表重启/复位，不能转为负值或历史最大值尖峰。
      if (previous !== undefined) cur.delta += Math.max(0, value - previous);
      cur.lastByBoot.set(boot, value);
      cur.peerSum += Number(row.double1) || 0;
      cur.n += 1;
      buckets.set(bucket, cur);
    }
    const points = [];
    for (const [t, cur] of buckets) {
      points.push({
        t,
        peers: Math.round((cur.peerSum / Math.max(1, cur.n)) * 10) / 10,
        msgsPerMin: Math.round(cur.delta / (bucketSec / 60)),
      });
    }
    points.sort((a, b) => a.t - b.t);
    return { source: 'ae', points, fetchedAt: now, fallback: true };
  }

  /**
   * AE 查询形态序列（端点 × 方言）：Cloudflare 2026-10 起新增 Analytics SQL API
   * （POST /client/v4/analytics/sql，schema 限定名 events.analyticsEngine."<名>"，
   * 含连字符的数据集名用双引号，WAE 数据集须带 accountTag 过滤）；而旧端点
   * /accounts/<id>/analytics_engine/sql 仍用旧语法——裸名、无任何引号机制，
   * 连字符数据集名在其语法中无法表达（422 Expected end of statement）。
   * 按数据集名是否含连字符生成序列并依次尝试，成功形态在内存记忆
   * （DO 重启后重探测，代价为至多 1 次失败请求/5min 缓存周期）。
   */
  _trendsSqlForms(hours, bucketSec, kind) {
    const acct = this.config.cfAccountId;
    const ds = this.config.aeDataset;
    const OLD = `https://api.cloudflare.com/client/v4/accounts/${acct}/analytics_engine/sql`;
    const NEW = 'https://api.cloudflare.com/client/v4/analytics/sql';
    const time = `timestamp > NOW() - INTERVAL '${hours}' HOUR`;
    const room = String(this.config.roomId || 'global').replace(/'/g, "''");
    // v1.7.1 修复：v1.7.0 的点只写 blob1（blob2 为空）——默认 global 房间查询
    // 必须纳入历史点；其它房间（多房间）只匹配自己的 blob2，避免历史 global 点泄漏。
    const roomFilter = room === 'global'
      ? `(blob2 = 'global' OR blob2 = '')`
      : `blob2 = '${room}'`;
    const oldWhere = `${time} AND ${roomFilter}`;
    const newWhere = `accountTag = '${acct}' AND ${oldWhere}`;
    const dashless = /^[A-Za-z0-9_]+$/.test(ds);
    const pairs = [];
    if (kind === 'buckets') {
      // v1.7.1 生产实测（2026-12-26，Analytics SQL API 真实 422 原文）：新端点对
      // 抽样的 WAE 数据集拒绝精确 MIN/MAX（"MIN is not supported on sampled
      // datasets. Use APPROX_MIN"），而 argMin/argMax 被明确允许——对单调计数器
      // 取桶内首/末值语义也更贴合重启钳零；别名 GROUP BY 本身可用（422 只报 MIN）。
      // 形态序列：新端点先 argMin/argMax、再 min/max 兜底（方言未来变化时）；
      // 旧端点为完整 ClickHouse 方言，min/max 可用。成功形态由 _aeSqlTry 记忆，
      // 稳态仍只 1 次出站。
      const bucketExpr = `intDiv(toUInt32(timestamp), ${bucketSec}) * ${bucketSec}`;
      const argAggs = 'avg(double1) AS peers, argMin(double3, timestamp) AS mi0, argMax(double3, timestamp) AS mi1';
      const minAggs = 'avg(double1) AS peers, min(double3) AS mi0, max(double3) AS mi1';
      if (dashless) {
        pairs.push({ url: OLD, sql: `SELECT ${bucketExpr} AS bucket, ${minAggs} FROM ${ds} WHERE ${oldWhere} GROUP BY bucket ORDER BY bucket ASC FORMAT JSON` });
      }
      pairs.push({ url: NEW, sql: `SELECT ${bucketExpr} AS bucket, ${argAggs} FROM events.analyticsEngine."${ds}" WHERE ${newWhere} GROUP BY bucket ORDER BY bucket ASC` });
      pairs.push({ url: NEW, sql: `SELECT ${bucketExpr} AS bucket, ${minAggs} FROM events.analyticsEngine."${ds}" WHERE ${newWhere} GROUP BY bucket ORDER BY bucket ASC` });
      if (!dashless) {
        pairs.push({ url: OLD, sql: `SELECT ${bucketExpr} AS bucket, ${minAggs} FROM ${ds} WHERE ${oldWhere} GROUP BY bucket ORDER BY bucket ASC FORMAT JSON` });
      }
    } else {
      const sel = 'timestamp, double1, double3, blob3';
      if (dashless) {
        pairs.push({ url: OLD, sql: `SELECT ${sel} FROM ${ds} WHERE ${oldWhere} ORDER BY timestamp ASC LIMIT 10000 FORMAT JSON` });
      }
      pairs.push({ url: NEW, sql: `SELECT ${sel} FROM events.analyticsEngine."${ds}" WHERE ${newWhere} ORDER BY timestamp ASC LIMIT 10000` });
      if (!dashless) {
        pairs.push({ url: OLD, sql: `SELECT ${sel} FROM ${ds} WHERE ${oldWhere} ORDER BY timestamp ASC LIMIT 10000 FORMAT JSON` });
      }
    }
    return pairs;
  }

  /** 依次尝试形态序列：成功即记忆形态下标并返回 {rows}；全败抛聚合错误（含各形态诊断原文） */
  async _aeSqlTry(token, forms) {
    const start = Math.max(0, Math.min(this._trendsFormIdx || 0, forms.length - 1));
    const errs = [];
    for (let k = 0; k < forms.length; k++) {
      const i = (start + k) % forms.length;
      try {
        const rows = await this._aeSqlQuery(token, forms[i].url, forms[i].sql);
        this._trendsFormIdx = i;
        return { rows };
      } catch (e) {
        errs.push(`[${i}] ${e && e.message || e}`);
      }
    }
    throw new Error(`全部 ${forms.length} 个 AE 查询形态失败: ${errs.join(' | ').slice(0, 400)}`);
  }

  /** 执行 AE SQL 查询并解析 JSON 响应（响应 {meta,data} 或顶层数组，返回 data 行对象，按列名取数） */
  async _aeSqlQuery(token, url, sql) {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: sql,
    }, 8000);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`ae sql HTTP ${res.status}: ${String(body).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    const j = await res.json();
    if (Array.isArray(j)) return j; // 防御：JSONEachRow 形状（顶层数组）
    return j && Array.isArray(j.data) ? j.data : [];
  }
}

/** AE SQL timestamp 解析：unix 秒数字串或 "YYYY-MM-DD HH:MM:SS"（UTC） */
export function parseAeTimestamp(s) {
  const v = String(s ?? '').trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}
