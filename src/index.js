/**
 * Worker 入口：HTTP 路由 + WebSocket 升级分发到 Durable Object。
 *
 * 路由规则：
 * - GET <HEALTH_PATH>          健康检查（无状态、零信息泄露，仅 {"ok":true}）
 *                             默认 /health；配置 HEALTH_PATH 后仅该路径生效，
 *                             原 /health 返回 404（防指纹扫描）
 * - GET <METRICS_PATH>        统计端点：自定义安全路径 + METRICS_TOKEN 双重防护
 *                             （不配置 METRICS_PATH 则完全禁用，默认 404）
 *                             v1.6.0：?format=prometheus 输出 Prometheus 文本格式
 * - GET <ADMIN_PATH>          Web 管理端页面壳（无数据）
 *     GET  <ADMIN_PATH>/api/state        分页状态（?tab=&offset=&limit=&groupKey=，需 ADMIN_TOKEN）
 *     GET  <ADMIN_PATH>/api/metrics      统计别名（需 ADMIN_TOKEN）
 *     GET  <ADMIN_PATH>/api/quota        账号级真实额度（v1.6，需 ADMIN_TOKEN；token 不下发浏览器）
 *     GET  <ADMIN_PATH>/api/trends       AE 趋势数据（v1.6，?window=24h|7d，需 ADMIN_TOKEN）
 *     POST <ADMIN_PATH>/api/group/delete     删除分组（单个/批量/全部，需 ADMIN_TOKEN）
 *     POST <ADMIN_PATH>/api/peer/kick        踢出节点（单个/批量，需 ADMIN_TOKEN）
 *     POST <ADMIN_PATH>/api/route/delete     删除路由条目（批量，需 ADMIN_TOKEN）
 *     POST <ADMIN_PATH>/api/digest/delete    删除摘要注册（批量，需 ADMIN_TOKEN）
 *     POST <ADMIN_PATH>/api/peercenter/delete 删除互联表条目（批量，需 ADMIN_TOKEN）
 *     POST <ADMIN_PATH>/api/socket/close      断开连接（批量，需 ADMIN_TOKEN）
 *     KV 审计（记录 + 黑名单）：
 *     GET  <ADMIN_PATH>/api/records          记录查询（?type=&offset=&limit=，type 支持 all=跨类型合并）
 *     POST <ADMIN_PATH>/api/records/delete    删除记录（admin 类为硬审计不可删）
 *     GET  <ADMIN_PATH>/api/record/config     记录配置（每类开关 + 上限）
 *     POST <ADMIN_PATH>/api/record/config     修改记录配置
 *     GET  <ADMIN_PATH>/api/blacklist         黑名单查询（?cat=&offset=&limit=）
 *     POST <ADMIN_PATH>/api/blacklist/add     黑名单手工添加
 *     POST <ADMIN_PATH>/api/blacklist/delete  黑名单移除（解除封锁）
 *     POST <ADMIN_PATH>/api/shed/clear        额度 shed 手动清除（v1.7 A5）
 *                             （不配置 ADMIN_PATH + ADMIN_TOKEN 则完全禁用）
 * - 任意路径 WebSocket 升级 -> DO（官方客户端用用户配置的 URL，路径不定，
 *   官方服务端同样接受任意路径；保留路径除外）。升级前先做边缘层
 *   socket（IP）黑名单拦截：KV 直读 bl:socket 一条键，命中 403 不唤醒 DO
 * - 其余请求 404
 *
 * 鉴权说明（P0 整改）：
 * - token 支持 Authorization: Bearer <t> 头或 ?token=<t> 查询参数；
 * - 校验失败统一返回 404（不暴露端点存在性）；
 * - 比较使用常数时间算法，防时序侧信道。
 *
 * DO 命名：默认单一房间 "global"。可通过 ROOM_HEADER / ROOM_QUERY 自定义
 * 房间分片（例如按地域部署多个 Worker 路由不同房间），不同房间互不可见。
 */
import { RelayRoom, resolveRoomId, resolveRoomIdEx, fetchWorkersDailyRequests, normalizeWsPath } from './room.js'; // 审计键房间段与 DO 命名同源
import { ADMIN_HTML } from './admin_ui.js';
import { FAVICON_PNG } from './assets.js';
import { BL_SOCKET_KV_KEY, SHED_KV_KEY, SHED_EDGE_KV_KEY, SHED_CLEARED_KV_KEY } from './audit.js';
import {
  BL_NEG_CACHE_TTL_MS, SHED_EDGE_CACHE_MS, ROOM_HEADER_INTERNAL, GLOBAL_CONTROL_ROOM_ID,
  SHED_ACTIVATE_RATIO, SHED_CHECK_MS, SHED_EDGE_KV_TTL_SEC, FREE_DAILY_REQUESTS,
} from './constants.js';
import { statsToPrometheus } from './prometheus.js';

export { RelayRoom };

function str(env, key, def) {
  const v = env && env[key];
  return v === undefined || v === null || v === '' ? def : String(v);
}

/**
 * 常数时间字符串比较（防时序侧信道）。
 * v1.4.2（安全加固）：长度差异折叠进结果、循环固定为较长串的长度——
 * 不再因「长度不等提前 return」泄露 token 长度。
 */
function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let r = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    r |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return r === 0;
}

/** 从 Bearer 头或 query 提取 token */
function bearerToken(request, url) {
  const h = request.headers.get('Authorization') || '';
  if (h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim();
  const t = url.searchParams.get('token');
  return t ? t.trim() : '';
}

/** 规范化自定义路径：确保以 / 开头、无尾斜杠 */
function normalizePath(p) {
  return normalizeWsPath(p);
}

function endpointConfigError(env, metricsPath, adminPath, healthPath) {
  if (String(env.ROOM_QUERY || '').toLowerCase() === 'token') return 'ROOM_QUERY 不得使用敏感参数 token';
  if (String(env.ROOM_HEADER || '').toLowerCase() === ROOM_HEADER_INTERNAL) return 'ROOM_HEADER 与内部房间头冲突';
  const paths = [metricsPath, adminPath, healthPath].filter(Boolean);
  if (new Set(paths).size !== paths.length) return 'HEALTH_PATH/METRICS_PATH/ADMIN_PATH 不得重复';
  if (adminPath) {
    for (const other of [metricsPath, healthPath]) {
      if (other && (other.startsWith(adminPath + '/') || adminPath.startsWith(other + '/'))) {
        return 'ADMIN_PATH 不得与健康/指标路径互相包含';
      }
    }
  }
  return '';
}

function websocketPathAllowed(env, pathname) {
  const configured = str(env, 'WS_PATHS', '').split(',').map(normalizePath).filter(Boolean);
  return configured.length === 0 || configured.includes(pathname);
}

/** WebSocket 升级的保留路径：健康检查、统计/管理端点（含未启用时的默认字面量） */
function isReservedPath(pathname, metricsPath, adminPath, healthPath) {
  if (pathname === '/favicon.ico') return true;
  if (pathname === healthPath) return true; // healthPath 已含未配置时的默认 /health
  if (pathname === '/metrics') return true; // 未启用时也保留（禁用即 404）
  if (metricsPath && pathname === metricsPath) return true;
  if (adminPath && (pathname === adminPath || pathname.startsWith(adminPath + '/'))) return true;
  return false;
}

/**
 * 边缘层 socket 黑名单 isolate 缓存（v1.4.0）：
 * TTL 内的 WS 升级直接用缓存判定，不再每次连 KV。安全语义是
 * 「只延后拦截、绝不漏放」——缓存未命中（含 KV 读失败）照旧放行，
 * 由 DO 升级/握手层的权威黑名单兜底。代价仅是新拉黑 IP 的边缘拦截
 * 延后至多 TTL（叠加 KV 最终一致的约 1 分钟）。IP_BLOCK_CACHE_MS=0 关闭。
 */
const blCache = { at: 0, list: null, failedAt: 0 };

function intEnv(env, key, def) {
  const v = env && env[key];
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

export async function lookupSocketBlacklist(env, ttlMs) {
  if (ttlMs > 0) {
    const now = Date.now();
    if (now - blCache.at < ttlMs) return blCache.list;
    // v1.7 C5：负缓存——KV 读失败后短窗内不再重试。重连风暴会在大量新 isolate
    // 生成首次升级读，无退避即逐请求重试；窗口内返回 null（缓存未命中语义），
    // 放行走 DO 权威兜底，「只延后拦截、绝不漏放」语义不变。
    if (blCache.failedAt && now - blCache.failedAt < BL_NEG_CACHE_TTL_MS) return null;
    try {
      const raw = await env.AUDIT_KV.get(BL_SOCKET_KV_KEY, 'json');
      const list = Array.isArray(raw) ? raw : null;
      blCache.at = now;
      blCache.list = list;
      blCache.failedAt = 0;
      return list;
    } catch (e) {
      blCache.failedAt = Date.now();
      throw e;
    }
  }
  const raw = await env.AUDIT_KV.get(BL_SOCKET_KV_KEY, 'json');
  return Array.isArray(raw) ? raw : null;
}

/** 仅供测试：复位 isolate 缓存（含负缓存锚点）；生产代码勿用 */
export function resetBlCacheForTest() {
  blCache.at = 0;
  blCache.list = null;
  blCache.failedAt = 0;
}

/**
 * 边缘层额度 shed 标记 isolate 缓存（v1.7 A5）：TTL 内的 WS 升级直接用缓存
 * 判定（激活时对新连接 429 + Retry-After；已建立的 Hibernation 会话不吃
 * Worker 请求额度，不受影响）。语义与黑名单缓存相反——读失败【维持上次值】
 * （shed 已激活时读失败继续拒绝，宁误 shed 不漏 shed；未激活时读失败放行，
 * DO 层兜底拒绝）。未绑定 AUDIT_KV 恒 false（边缘层不可用，DO 层兜底）。
 * v1.7.1 生产实测修复：同时读 DO 权威键 `shed:active` 与边缘独立键
 * `shed:edge`（自过期），任一为 true 即拒绝。
 */
const shedCache = { at: 0, value: false, failedAt: 0, inFlight: null };

async function readShedKeys(env) {
  const results = await Promise.allSettled([
    env.AUDIT_KV.get(SHED_KV_KEY, 'json'),
    env.AUDIT_KV.get(SHED_EDGE_KV_KEY, 'json'),
    env.AUDIT_KV.get(SHED_CLEARED_KV_KEY, 'json'),
  ]);
  const active = results[0].status === 'fulfilled' ? results[0].value : null;
  const edge = results[1].status === 'fulfilled' ? results[1].value : null;
  const clearedAt = results[2].status === 'fulfilled' ? Number(results[2].value) || 0 : 0;
  if (active === true || active?.active === true) return true;
  // 兼容旧布尔 edge；新对象必须晚于最近清除，旧在途写回即使晚到也无效。
  if (edge === true || (edge?.active === true && (Number(edge.observedAt) || 0) >= clearedAt)) return true;
  if (results.every((r) => r.status === 'fulfilled')) return false;
  throw results.find((r) => r.status === 'rejected').reason;
}

export async function lookupShedFlag(env, ttlMs) {
  if (!env.AUDIT_KV) return false;
  if (ttlMs <= 0) return readShedKeys(env);
  const now = Date.now();
  if (now - shedCache.at < ttlMs) return shedCache.value;
  if (shedCache.failedAt) {
    const age = now - shedCache.failedAt;
    if (shedCache.value && age < SHED_EDGE_CACHE_MS) return true;
    // false 的失败缓存只用于合并 1s 故障风暴，不得再用 30s 旧值遮蔽新激活。
    if (!shedCache.value && age < 1_000) return false;
  }
  if (shedCache.inFlight) return shedCache.inFlight;
  shedCache.inFlight = (async () => {
    try {
      const value = await readShedKeys(env);
      shedCache.at = Date.now();
      shedCache.value = value;
      shedCache.failedAt = 0;
      return value;
    } catch (e) {
      shedCache.failedAt = Date.now();
      throw e;
    } finally {
      shedCache.inFlight = null;
    }
  })();
  return shedCache.inFlight;
}

/**
 * 边缘层独立额度检查（v1.7.1 修复）：不碰 DO 的孤立防线——DO 在写 shed:active
 * 前已死亡（突刺在 15 分钟检查窗口内越过 10% 余量）时，原设计的 shed 检查跑在
 * DO alarm 内、检查者与被保护对象同生共死，边缘 429 永不生效。
 * v1.7.1 生产实测修复：本函数只查 **Workers 账号请求维度**（该墙 10 万/天，
 * analytics 数字可直接作为用量）；**不再**使用 DO analytics 原始请求数——那是
 * 消息 1:1 的原始调用（非计费 20:1 口径），会让边缘层误 429。DO 墙由 DO 内
 * 服务端计费口径自计数在 90% 时触发。isolate 内 15 分钟节流（SHED_CHECK_MS）
 * + ctx.waitUntil 异步执行，≥90% 只写 `shed:edge`（自过期键）——清除权仍归 DO
 * （85% 滞回 + setShedFlag(false) 顺带删本键），两侧不打架。查询失败仅告警不抛；
 * 边缘层不计 counters（看护 a/b 数据源一致性不受影响，与边缘黑名单同口径）。
 */
const edgeShedState = { lastCheck: 0, backoffUntil: 0 };

export function maybeEdgeShedCheck(env, ctx) {
  if (!env || !env.AUDIT_KV || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return;
  const now = Date.now();
  if (now < edgeShedState.backoffUntil) return;
  if (now - edgeShedState.lastCheck < SHED_CHECK_MS) return;
  edgeShedState.lastCheck = now;
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  ctx.waitUntil((async () => {
    try {
      const observedAt = Date.now();
      const r = await fetchWorkersDailyRequests(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, observedAt);
      if (!r || r.ok !== true) {
        if (Number(r && r.status) === 429 || /\b429\b|rate.?limit|too many requests|throttl/i.test(String(r && r.error))) {
          edgeShedState.backoffUntil = Date.now() + 5 * 60_000;
        }
        console.warn(`edge shed check failed: ${(r && r.error) || 'unknown'}`);
        return;
      }
      edgeShedState.backoffUntil = 0;
      if ((Number(r.requests) || 0) >= FREE_DAILY_REQUESTS * SHED_ACTIVATE_RATIO) {
        await env.AUDIT_KV.put(
          SHED_EDGE_KV_KEY,
          JSON.stringify({ active: true, observedAt }),
          { expirationTtl: SHED_EDGE_KV_TTL_SEC }
        );
        shedCache.at = 0; // 下次读取同时核对 cleared-at tombstone，旧在途写不会立即遮蔽清除
        shedCache.failedAt = 0;
        console.warn(`edge shed ACTIVATED: workersRequests=${r.requests}/${FREE_DAILY_REQUESTS} — new connections rejected`);
      }
    } catch (e) {
      console.warn(`edge shed check failed: ${e && e.message}`);
    }
  })());
}

/** 仅供测试：复位边缘独立检查节流；生产代码勿用 */
export function resetEdgeShedCheckForTest({ keepBackoff = false } = {}) {
  edgeShedState.lastCheck = 0;
  if (!keepBackoff) edgeShedState.backoffUntil = 0;
}

/** 仅供测试：复位 shed isolate 缓存；生产代码勿用 */
export function resetShedCacheForTest() {
  shedCache.at = 0;
  shedCache.value = false;
  shedCache.failedAt = 0;
  shedCache.inFlight = null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const metricsPath = normalizePath(env.METRICS_PATH);
    const adminPath = normalizePath(env.ADMIN_PATH);
    const healthPath = normalizePath(env.HEALTH_PATH) || '/health';
    const configError = endpointConfigError(env, metricsPath, adminPath, healthPath);
    if (configError) {
      return new Response(`Configuration error: ${configError}`, { status: 500 });
    }

    // 健康检查（无状态；P0 整改：仅返回 {"ok":true}，零指纹）
    // v1.4.0：HEALTH_PATH 可自定义，配置后原 /health 返回 404（防指纹扫描）
    if (url.pathname === healthPath) {
      return Response.json({ ok: true });
    }

    // 站点图标（v1.4.1）：内嵌 PNG（128x128），浏览器缓存 1 天避免重复请求
    if (url.pathname === '/favicon.ico') {
      return new Response(FAVICON_PNG, {
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' },
      });
    }

    if (!env.RELAY_ROOM) {
      return new Response('RELAY_ROOM binding missing', { status: 500 });
    }

    // 统计：自定义安全路径 + token（P0 整改：两者都未配置则完全禁用，fail-closed）
    // v1.6.0：?format=prometheus 输出 Prometheus 文本格式（鉴权同 JSON）
    if (metricsPath && url.pathname === metricsPath) {
      const token = str(env, 'METRICS_TOKEN', '');
      if (!token || !safeEqual(bearerToken(request, url), token)) {
        return new Response('Not found', { status: 404 });
      }
      const roomId = resolveRoomId(request, url, env);
      if (!roomId) return new Response('Invalid room', { status: 403 });
      // v1.7.1 生产实测修复：DO 不可达（请求额度耗尽被平台拒绝等）时任何
      // 异常都不得冒泡为 Cloudflare 默认 HTML 错误页（抓取它的监控会挂）——
      // 统一 503 文本，探针可据此识别真实信号（/health 无状态恒绿不覆盖故障）。
      try {
        const stub = env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(roomId));
        if (url.searchParams.get('format') === 'prometheus') {
          // v1.7 复核修复：内部转发统一注入房间头（分片部署下 DO 依此对齐审计房间）
          const res = await stub.fetch(new Request('https://do/internal/stats', {
            method: 'GET', headers: { [ROOM_HEADER_INTERNAL]: roomId },
          }));
          const stats = await res.json();
          return new Response(statsToPrometheus(stats), {
            headers: {
              'content-type': 'text/plain; version=0.0.4; charset=utf-8',
              'cache-control': 'no-store',
            },
          });
        }
        // /metrics 在 handleAdmin 作用域之外（doInternal 不可见）；统计 JSON
        // 本身无缓存指令，但管理 API 统一 no-store：这里直接补头
        const statsRes = await stub.fetch(new Request('https://do/internal/stats', {
          method: 'GET', headers: { [ROOM_HEADER_INTERNAL]: roomId },
        }));
        const h2 = new Headers(statsRes.headers);
        h2.set('cache-control', 'no-store');
        return new Response(statsRes.body, { status: statsRes.status, headers: h2 });
      } catch (e) {
        console.warn(`do unreachable on metrics (503): ${e && e.message}`);
        return new Response('# easytier metrics unavailable (DO unreachable)\n', {
          status: 503,
          headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
    }

    // 管理端：页面壳公开（无数据），API 一律 token 鉴权
    if (adminPath && (url.pathname === adminPath || url.pathname.startsWith(adminPath + '/'))) {
      return handleAdmin(request, url, env, adminPath, ctx);
    }

    // WebSocket 升级（EasyTier 客户端）
    if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket'
        && !isReservedPath(url.pathname, metricsPath, adminPath, healthPath)) {
      if (!websocketPathAllowed(env, url.pathname)) return new Response('Not found', { status: 404 });
      const roomId = resolveRoomId(request, url, env);
      if (!roomId) return new Response('Invalid room', { status: 403 });
      // 边缘层 socket（IP）黑名单拦截（v1.3.0）：被拉黑客户端的重连风暴
      // 只消耗 Worker 请求额度，不再消耗 DO 请求与时长计费。
      // v1.4.0：黑名单 KV 读取加 isolate 缓存（IP_BLOCK_CACHE_MS，默认 30s），
      // 重连风暴时 KV 读从每次连接 1 次降为每 TTL 1 次。只延后拦截、
      // 绝不漏放：缓存未命中（含 KV 读失败）照旧放行走 DO 权威检查。
      // - CF-Connecting-IP 由 Cloudflare 边缘注入，客户端不可伪造（生产环境）；
      // - KV 为最终一致（约 1 分钟）+ 缓存 TTL：新拉黑 IP 的边缘拦截至多
      //   延后「约 1 分钟 + TTL」，由 DO 升级/握手层权威兜底；
      //   解除封锁后恢复可连的时间同理；
      // - 未绑定 AUDIT_KV 或读取异常时跳过本层，回落到 DO 内检查（功能不变）。
      if (env.AUDIT_KV) {
        const clientIp = request.headers.get('CF-Connecting-IP') || '';
        if (clientIp) {
          try {
            const ttlMs = intEnv(env, 'IP_BLOCK_CACHE_MS', 30_000);
            const bl = await lookupSocketBlacklist(env, ttlMs);
            if (Array.isArray(bl) && bl.some((e) => e && e.value === clientIp)) {
              return new Response('Forbidden', {
                status: 403,
                headers: { 'retry-after': '60' }, // 建议客户端退避重试
              });
            }
          } catch (e) {
            // v1.7 C5/D5：读失败已进负缓存（8s 内不重试）；日志级信号——
            // 边缘层失败对 DO 不可见，不进 counters（看护 a/b 数据源一致性），
            // 与既有「边缘层拒绝不计数」残余风险登记同口径
            console.warn(`edge blacklist kv read failed (negative-cached): ${e && e.message}`);
          }
        }
      }
      // v1.7 A5：额度 shed——当日用量触顶（Error 1027 之前）时在边缘拒绝
      // 【新】连接（429 + Retry-After，与 per-IP 429 同形态零指纹）；已建立的
      // Hibernation 会话不吃 Worker 请求额度，存量 mesh 跑到当日 UTC 复位。
      // 读失败维持上次值（宁误 shed 不漏 shed）；未绑定 AUDIT_KV 时边缘层
      // 跳过，由 DO 层兜底拒绝（room.js fetch）。
      if (env.AUDIT_KV) {
        try {
          if (await lookupShedFlag(env, SHED_EDGE_CACHE_MS)) {
            return new Response('Too many requests', {
              status: 429,
              headers: { 'retry-after': '300' },
            });
          }
        } catch (e) {
          console.warn(`edge shed kv read failed (keep-last-value): ${e && e.message}`);
        }
      }
      // v1.7.1 生产实测修复：不碰 DO 的边缘独立 shed 检查（isolate 内节流，
      // 异步执行不阻塞升级；触发条件与写键语义见 maybeEdgeShedCheck）
      maybeEdgeShedCheck(env, ctx);
      // 升级请求必须原样转发（构造副本会破坏升级流，workerd 不支持）；
      // 「Upgrade 头 + /internal/*」的鉴权绕过由 DO 层守卫统一拦截（room.js fetch）。
      // v1.7.1 生产实测修复：DO 不可达（请求额度耗尽被平台拒绝等）时平台异常
      // 会冒泡为 Worker 未捕获异常 → Cloudflare 默认 HTML 错误页；改为与 shed
      // 429 同形态零指纹响应。注意必须 `return await`——裸 return 的 promise
      // rejection 发生在 try 块之外，catch 不会触发。
      try {
        const stub = env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(roomId));
        return await stub.fetch(request);
      } catch (e) {
        console.warn(`do unreachable on upgrade (429 keep-shape): ${e && e.message}`);
        return new Response('Too many requests', {
          status: 429,
          headers: { 'retry-after': '300' },
        });
      }
    }

    // 其余未知路径（v1.4.1）：tar pit——不返回 404、不泄露服务器行为指纹。
    // v1.7 复核 V-07 生产实测：实际行为为 200 + application/octet-stream 空体、
    // body 立即关闭（workerd 对空构造 ReadableStream 不挂起，与本地 dev 一致）；
    // 防指纹目的达成，「让扫描器空等」不成立——真挂起备选实现（分支内
    // `await new Promise(() => {})`）暂不采用（备选实现仅此一处）。仅影响非
    // WS 升级请求（EasyTier 客户端只走升级，不受影响）；健康检查/favicon/
    // 统计/管理端等保留路径在上方各有自己的响应。TARPIT_UNKNOWN="0" 关闭
    // （恢复 404，排障用）。
    if (str(env, 'TARPIT_UNKNOWN', '1') !== '0') {
      return new Response(new ReadableStream({ /* workerd 空构造流即关闭（V-07 实测） */ }), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    return new Response('Not found', { status: 404 });
  },
};

async function handleAdmin(request, url, env, adminPath, ctx) {
  const sub = url.pathname.slice(adminPath.length) || '/';

  // 页面壳（无数据，无需鉴权）。防嵌套双头：
  // X-Frame-Options 兼容旧浏览器，CSP frame-ancestors 为现代标准——
  // 管理页含批量删除/踢人/拉黑等高危操作，拒绝被恶意网站 iframe 嵌套
  // 诱导已登录管理员点击（点击劫持）。
  if (sub === '/' && request.method === 'GET') {
    return new Response(ADMIN_HTML, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
      },
    });
  }

  // API：ADMIN_TOKEN 未配置或校验失败 -> 404（不暴露端点存在性）
  const token = str(env, 'ADMIN_TOKEN', '');
  if (!token || !safeEqual(bearerToken(request, url), token)) {
    return new Response('Not found', { status: 404 });
  }
  // 已鉴权的管理 API 才触发边缘独立检查（isolate 内 15 分钟节流）；公开页面壳
  // 不消耗出站查询，匿名请求也不能驱动额度检查。
  maybeEdgeShedCheck(env, ctx);

  const multiRoom = !!(str(env, 'ROOM_HEADER', '') || str(env, 'ROOM_QUERY', ''));
  // v1.7.1 修复：/api/quota 也路由到控制实例——DO 维度改为本部署自计数汇总后，
  // 只有控制端能提供“各房间合计 + 自身”的部署级口径（单房间不受影响）。
  const useControl = multiRoom && (sub === '/api/blacklist' || sub === '/api/blacklist/add'
    || sub === '/api/blacklist/delete' || sub === '/api/shed/clear' || sub === '/api/quota');
  const resolved = useControl
    ? { room: GLOBAL_CONTROL_ROOM_ID, reason: '' }
    : resolveRoomIdEx(request, url, env);
  const roomId = resolved.room;
  if (!roomId && multiRoom && resolved.reason === 'absent') {
    return Response.json({
      ok: false,
      error: 'room_required',
      hint: '请在请求中携带已登记的房间参数，或将 ROOM_ID 加入 ROOM_ALLOWLIST',
    }, { status: 400 });
  }
  if (!roomId) return Response.json({ ok: false, error: 'invalid_room' }, { status: 403 });
  let stub;
  try {
    stub = env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(roomId));
  } catch (e) {
    return Response.json({ ok: false, error: 'do_unavailable' }, { status: 503 });
  }
  // 管理 API 响应统一 no-store：状态/记录含拓扑与 IP
  // 明细，不应进入任何缓存（页面壳此前已有 no-store，API 缺失）。
  // v1.7 复核修复：内部请求统一注入房间头——index 已按外部请求选中房间 DO，
  // 但内部请求本身无 ROOM_HEADER/QUERY 线索；不带此头时 DO 会回退 env 默认
  // 房间（分片部署下跨房间写审计键）。重建 Request（内部请求均为非升级 HTTP，
  // 安全）；WS 升级请求仍原样转发（workerd 不支持重建升级流）。
  const doInternal = (reqOrUrl, init) => {
    const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
    const h = new Headers(req.headers);
    h.set(ROOM_HEADER_INTERNAL, roomId);
    // 以 Request 为 input 重建（规范语义：复制 method/url/body，init.headers 覆盖）
    return stub.fetch(new Request(req, { headers: h })).then((r) => {
      const rh = new Headers(r.headers);
      rh.set('cache-control', 'no-store');
      return new Response(r.body, { status: r.status, statusText: r.statusText, headers: rh });
    }).catch((e) => {
      // v1.7.1 生产实测修复：DO 不可达（请求额度耗尽/平台拒绝）时全部管理
      // API 统一 JSON 503（12 个调用点一次覆盖）——此前未捕获异常冒泡成
      // Cloudflare 默认 HTML 错误页，管理页解析出 `Unexpected token '<'`，
      // 连手动清除 shed 的逃生门也最先断。鉴权 401/404 等正常响应仍透传。
      console.warn(`do unreachable on admin api (503 json): ${e && e.message}`);
      return Response.json({
        ok: false,
        error: 'do_unavailable',
        hint: 'DO 请求额度耗尽或暂时不可用，UTC 0 点复位自动恢复',
      }, { status: 503, headers: { 'cache-control': 'no-store' } });
    });
  };
  // 管理员来源 IP（DO 内部端点用于审计登录/操作/查看）
  const adminHeaders = {
    'content-type': 'application/json',
    'x-admin-ip': request.headers.get('CF-Connecting-IP') || '',
  };

  if (sub === '/api/state' && request.method === 'GET') {
    // 分页参数透传（tab/offset/limit/groupKey）
    const qs = url.searchParams.toString();
    return doInternal(new Request(`https://do/internal/state${qs ? '?' + qs : ''}`, {
      method: 'GET',
      headers: { 'x-admin-ip': adminHeaders['x-admin-ip'] },
    }));
  }
  if (sub === '/api/metrics' && request.method === 'GET') {
    return doInternal(new Request('https://do/internal/stats', { method: 'GET' }));
  }
  // 账号级真实额度（v1.6.0 A6）：CF_API_TOKEN 只在 DO 内使用，绝不下发浏览器
  if (sub === '/api/quota' && request.method === 'GET') {
    return doInternal(new Request('https://do/internal/quota', { method: 'GET' }));
  }
  // AE 趋势（v1.6.0 A5/D2）：window 参数透传，AE SQL 查询在 DO 内出站完成
  if (sub === '/api/trends' && request.method === 'GET') {
    const qs = url.searchParams.toString();
    return doInternal(new Request(`https://do/internal/trends${qs ? '?' + qs : ''}`, { method: 'GET' }));
  }

  // KV 审计：记录查询 / 记录删除 / 记录配置
  if (sub === '/api/records' && request.method === 'GET') {
    const qs = url.searchParams.toString();
    return doInternal(new Request(`https://do/internal/records${qs ? '?' + qs : ''}`, {
      method: 'GET',
      headers: { 'x-admin-ip': adminHeaders['x-admin-ip'] },
    }));
  }
  if (sub === '/api/record/config') {
    if (request.method === 'GET') {
      return doInternal(new Request('https://do/internal/record/config', {
        method: 'GET',
        headers: { 'x-admin-ip': adminHeaders['x-admin-ip'] },
      }));
    }
    if (request.method === 'POST') {
      const body = await request.text();
      return doInternal(new Request('https://do/internal/record/config', {
        method: 'POST', headers: adminHeaders, body,
      }));
    }
  }
  if (sub === '/api/records/delete' && request.method === 'POST') {
    const body = await request.text();
    return doInternal(new Request('https://do/internal/records/delete', {
      method: 'POST', headers: adminHeaders, body,
    }));
  }

  // 黑名单：查询 / 添加 / 移除
  if (sub === '/api/blacklist' && request.method === 'GET') {
    const qs = url.searchParams.toString();
    return doInternal(new Request(`https://do/internal/blacklist${qs ? '?' + qs : ''}`, {
      method: 'GET',
      headers: { 'x-admin-ip': adminHeaders['x-admin-ip'] },
    }));
  }
  if (sub === '/api/blacklist/add' && request.method === 'POST') {
    const body = await request.text();
    return doInternal(new Request('https://do/internal/blacklist/add', {
      method: 'POST', headers: adminHeaders, body,
    }));
  }
  if (sub === '/api/blacklist/delete' && request.method === 'POST') {
    const body = await request.text();
    return doInternal(new Request('https://do/internal/blacklist/delete', {
      method: 'POST', headers: adminHeaders, body,
    }));
  }
  // 额度 shed 手动清除（v1.7 A5）：管理页额度卡横幅按钮 → DO 清 KV 标记 + 复位自计数
  if (sub === '/api/shed/clear' && request.method === 'POST') {
    let targetRoom = '';
    if (useControl) {
      // 多房间：清除权在控制实例，但横幅/闸门读的是管理页所在房间的内存镜像——
      // 把该房间带给控制端优先推送，保证“清除后横幅消失、闸门打开”确定性生效。
      targetRoom = resolveRoomId(request, url, env) || '';
    }
    const response = await doInternal(new Request('https://do/internal/shed/clear', {
      method: 'POST',
      headers: { ...adminHeaders, ...(targetRoom ? { 'x-shed-target-room': targetRoom } : {}) },
    }));
    if (response.ok) {
      // 本 isolate 立即丢弃旧 shed 缓存；其它 isolate 最长一个缓存 TTL（默认 30s）后跟随 KV。
      shedCache.at = 0;
      shedCache.value = false;
      shedCache.failedAt = 0;
    }
    return response;
  }

  const postRoutes = {
    '/api/group/delete': '/internal/group/delete',
    '/api/peer/kick': '/internal/peer/kick',
    '/api/route/delete': '/internal/route/delete',
    '/api/digest/delete': '/internal/digest/delete',
    '/api/peercenter/delete': '/internal/peercenter/delete',
    '/api/socket/close': '/internal/socket/close',
  };
  const internalPath = postRoutes[sub];
  if (internalPath && request.method === 'POST') {
    const body = await request.text();
    return doInternal(new Request(`https://do${internalPath}`, {
      method: 'POST',
      headers: adminHeaders,
      body,
    }));
  }
  return new Response('Not found', { status: 404 });
}
