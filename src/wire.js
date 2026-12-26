/**
 * 最小 protobuf wire 层 —— 对齐官方 easytier-core/src/peers/route/route_peer_wire.rs。
 *
 * 目的：路由反射时保留对端上报的 RoutePeerInfo 原始字节。
 * 官方要求（raw_peer_infos 机制）：服务端把客户端 A 的 RoutePeerInfo 原样转发给
 * 客户端 B，只允许改极少数字段；若走「decode -> 对象 -> encode」路径，本端 descriptor
 * 未覆盖的字段（tcp_nat_type=17、noise_static_pubkey=18、凭据=19、ipv6=22/24 等）
 * 会被静默丢弃，导致新版客户端功能降级。因此在 wire 层直接搬运字节。
 *
 * 本模块提供：
 * - varint / tag / length-delimited 的编解码原语；
 * - 从 SyncRouteInfoRequest 字节中提取每个 RoutePeerInfo 的原始字节；
 * - 以「原始字节为元素」在 wire 层重组 SyncRouteInfoRequest。
 */

const WT_VARINT = 0;
const WT_I64 = 1;
const WT_LEN = 2;
const WT_I32 = 5;

// SyncRouteInfoRequest 字段号（官方 peer_rpc.proto）
const SYNC_REQ_MY_PEER_ID = 1;
const SYNC_REQ_MY_SESSION_ID = 2;
const SYNC_REQ_IS_INITIATOR = 3;
const SYNC_REQ_PEER_INFOS = 4;
const SYNC_REQ_CONN_BITMAP = 5;
const SYNC_REQ_FOREIGN_NETWORK = 6;

// RoutePeerInfos.items 字段号
const ROUTE_PEER_INFOS_ITEM = 1;

// ---------------------------------------------------------------------------
// 编码原语
// ---------------------------------------------------------------------------

/** varint 编码（value: number|bigint），返回字节数组 */
export function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) v &= (1n << 64n) - 1n; // 负数按 u64 补码（protobuf int64 语义）
  const out = [];
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

/** tag 编码：fieldNumber * 8 + wireType */
function encodeTag(fieldNumber, wireType) {
  return encodeVarint(fieldNumber * 8 + wireType);
}

/** 构造一个 length-delimited 字段（含 tag 与长度前缀） */
function lenDelim(fieldNumber, payload) {
  const tag = encodeTag(fieldNumber, WT_LEN);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  let off = 0;
  out.set(tag, off); off += tag.length;
  out.set(len, off); off += len.length;
  out.set(payload, off);
  return out;
}

/** 构造一个 varint 字段（含 tag） */
function varintField(fieldNumber, value) {
  const tag = encodeTag(fieldNumber, WT_VARINT);
  const val = encodeVarint(value);
  const out = new Uint8Array(tag.length + val.length);
  out.set(tag, 0);
  out.set(val, tag.length);
  return out;
}

/** 拼接多个 Uint8Array */
function concat(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 解码原语
// ---------------------------------------------------------------------------

/**
 * 解析 message 的顶层 wire 字段。
 * @returns {Array<{fieldNumber:number, wireType:number, varint?:bigint, bytes?:Uint8Array, start:number, end:number}>}
 *          解析失败返回 null（非法输入，调用方应忽略整个包）。
 */
function parseWireFieldsEx(buf, shouldStop = null) {
  const fields = [];
  let pos = 0;
  const fail = () => ({ fields: null, stopped: false });
  const readVarint = () => {
    let shift = 0n;
    let result = 0n;
    while (pos < buf.length) {
      const b = buf[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) return null; // 超长 varint
    }
    return null; // 截断
  };

  while (pos < buf.length) {
    const start = pos;
    const key = readVarint();
    if (key == null) return fail();
    const fieldNumber = Number(key >> 3n);
    const wireType = Number(key & 7n);
    if (fieldNumber === 0) return fail();

    let varint;
    let bytes;
    switch (wireType) {
      case WT_VARINT: {
        const v = readVarint();
        if (v == null) return fail();
        varint = v;
        break;
      }
      case WT_I64:
        if (pos + 8 > buf.length) return fail();
        bytes = buf.subarray(pos, pos + 8);
        pos += 8;
        break;
      case WT_LEN: {
        const len = readVarint();
        if (len == null || len > BigInt(buf.length - pos)) return fail();
        const n = Number(len);
        bytes = buf.subarray(pos, pos + n);
        pos += n;
        break;
      }
      case WT_I32:
        if (pos + 4 > buf.length) return fail();
        bytes = buf.subarray(pos, pos + 4);
        pos += 4;
        break;
      default:
        return fail(); // group 等已废弃类型
    }
    const field = { fieldNumber, wireType, varint, bytes, start, end: pos };
    fields.push(field);
    if (shouldStop && shouldStop(field)) return { fields, stopped: true };
  }
  return { fields, stopped: false };
}

export function parseWireFields(buf) {
  return parseWireFieldsEx(buf).fields;
}

// ---------------------------------------------------------------------------
// RoutePeerInfo 原始字节提取 / 注入
// ---------------------------------------------------------------------------

/**
 * 有界预扫描 SyncRouteInfoRequest：在 protobuf 构造完整对象树之前计数，
 * 同时提取可复用的 raw 条目。maxItems>0 时最多保留 maxItems+1 个字段对象。
 * 无法解析时 itemCount=null，调用方保留原 protobuf 错误处理路径。
 */
export function inspectSyncRouteInfo(syncReqBytes, maxItems = 0) {
  const top = parseWireFieldsEx(syncReqBytes).fields;
  if (!top) return { itemCount: null, rawItems: null, overflow: false };
  const peerInfosFields = top.filter((f) => f.fieldNumber === SYNC_REQ_PEER_INFOS && f.wireType === WT_LEN);
  if (!peerInfosFields.length) return { itemCount: 0, rawItems: [], overflow: false };
  let itemCount = 0;
  let rawValid = true;
  const rawItems = [];
  // protobufjs 对重复出现的 singular message 字段执行 merge；预扫描必须同样
  // 遍历全部出现，raw 条目按 wire 顺序拼接，不能只检查第一段。
  for (const peerInfosField of peerInfosFields) {
    const scanned = parseWireFieldsEx(peerInfosField.bytes, (f) => {
      if (f.fieldNumber === ROUTE_PEER_INFOS_ITEM && f.wireType === WT_LEN) itemCount += 1;
      else rawValid = false;
      return maxItems > 0 && itemCount > maxItems;
    });
    if (!scanned.fields) return { itemCount: null, rawItems: null, overflow: false };
    if (rawValid) rawItems.push(...scanned.fields.map((f) => f.bytes));
    if (maxItems > 0 && itemCount > maxItems) {
      return { itemCount, rawItems: null, overflow: true };
    }
  }
  return { itemCount, rawItems: rawValid ? rawItems : null, overflow: false };
}

/**
 * 从 SyncRouteInfoRequest 编码字节中提取每个 RoutePeerInfo 的原始字节。
 * 返回数组与 req.peerInfos.items 顺序一致；提取失败返回 null（调用方退回对象路径）。
 * @param {Uint8Array} syncReqBytes
 * @returns {Uint8Array[]|null}
 */
export function extractRawPeerInfos(syncReqBytes) {
  return inspectSyncRouteInfo(syncReqBytes).rawItems;
}

/**
 * wire 层重组 SyncRouteInfoRequest。
 * peerInfoItems 的每个元素是 RoutePeerInfo 的完整编码字节（原始转发或本端构造）。
 * @param {{myPeerId:number, mySessionId:bigint|number|Long, isInitiator:boolean,
 *          peerInfoItems?:Uint8Array[], connBitmapBytes?:Uint8Array|null,
 *          foreignNetworkInfosBytes?:Uint8Array|null}} parts
 * @returns {Uint8Array}
 */
export function buildSyncRouteInfoRequestBytes(parts) {
  const chunks = [];
  chunks.push(varintField(SYNC_REQ_MY_PEER_ID, parts.myPeerId >>> 0));
  const sid = typeof parts.mySessionId === 'object' && parts.mySessionId !== null
    ? parts.mySessionId.toUnsigned().toString() // Long
    : parts.mySessionId;
  chunks.push(varintField(SYNC_REQ_MY_SESSION_ID, sid));
  if (parts.isInitiator) {
    chunks.push(varintField(SYNC_REQ_IS_INITIATOR, 1));
  }
  if (parts.peerInfoItems && parts.peerInfoItems.length > 0) {
    // RoutePeerInfos { items: repeated field 1 }：每条只编码一次，复用 chunk 求长与拼接。
    const itemChunks = parts.peerInfoItems.map((it) => lenDelim(ROUTE_PEER_INFOS_ITEM, it));
    chunks.push(lenDelim(SYNC_REQ_PEER_INFOS, concat(...itemChunks)));
  }
  if (parts.connBitmapBytes && parts.connBitmapBytes.length > 0) {
    chunks.push(lenDelim(SYNC_REQ_CONN_BITMAP, parts.connBitmapBytes));
  }
  if (parts.foreignNetworkInfosBytes && parts.foreignNetworkInfosBytes.length > 0) {
    chunks.push(lenDelim(SYNC_REQ_FOREIGN_NETWORK, parts.foreignNetworkInfosBytes));
  }
  return concat(...chunks);
}
