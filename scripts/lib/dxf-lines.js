#!/usr/bin/env node
/*
 * dxf-lines.js —— 从 ASCII DXF 提取线段（零依赖，够用于墙线闭合判断）
 *
 * 支持：LINE / LWPOLYLINE / POLYLINE+VERTEX（含闭合标志）
 * 不支撑、但会**计数上报**的实体：INSERT（块参照，需块展开与变换）、
 *   SPLINE/ARC/ELLIPSE/CIRCLE/HATCH（不做曲线离散化）。
 *
 * 为什么不假装支持 INSERT：块参照里的墙线必须做块变换才能落到世界坐标，
 * 直接跳过会漏墙，漏墙会把本该封闭的房间判成不封闭。宁可上报让人判断，
 * 也不要给出一个"看起来算出来了"的错误结论。
 *
 * 只读取 ENTITIES 段；BLOCKS 段单独计数并上报（块定义坐标是块内局部坐标，
 * 混进来会凭空多出墙线）。
 */
"use strict";

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const SKIP_TYPES = new Set([
  "SPLINE",
  "ARC",
  "ELLIPSE",
  "CIRCLE",
  "HATCH",
  "SOLID",
  "3DFACE",
  "REGION",
  "MESH",
  "IMAGE",
  "WIPEOUT",
  "MTEXT",
  "TEXT",
  "DIMENSION",
  "POINT",
  "ATTRIB",
  "LEADER",
]);

/*
 * DXF 文本编码：实测同一批图纸里，有的文件图层名是 UTF-8，有的按字节保存。
 * 先尝试严格 UTF-8 解码；失败退回 latin1（按字节保留），并上报 encoding，
 * 让调用方知道中文图层名可能无法直接字符串匹配。
 */
function decodeText(buf) {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf8" };
  } catch (e) {
    return { text: buf.toString("latin1"), encoding: "latin1" };
  }
}

function* iterateLines(text) {
  let start = 0;
  while (start <= text.length - 1) {
    let nl = text.indexOf("\n", start);
    if (nl < 0) nl = text.length;
    let end = nl;
    if (end > start && text[end - 1] === "\r") end--;
    yield text.slice(start, end);
    start = nl + 1;
  }
}

function* iteratePairs(text) {
  let pending = null;
  for (const line of iterateLines(text)) {
    const t = line.trim();
    if (pending == null) pending = t;
    else {
      yield { code: pending, value: t };
      pending = null;
    }
  }
}

function pushPoint(list, code, value) {
  if (code === "10") list.push([Number(value), 0]);
  else if (code === "20" && list.length) list[list.length - 1][1] = Number(value);
}

function extractSegments(buf, options) {
  const opt = options || {};
  const layerFilter = opt.layers && opt.layers.length ? new Set(opt.layers) : null;
  const maxBytes = opt.maxBytes != null ? opt.maxBytes : DEFAULT_MAX_BYTES;
  if (buf.length > maxBytes) {
    throw new Error(
      `文件 ${buf.length} 字节，超过 maxBytes=${maxBytes}。建议先按楼层拆分图纸，或用 --max-bytes 放宽（200MB+ 的整栋 DXF 解析会明显吃内存）。`
    );
  }

  const records = [];
  const skipped = new Map();
  const blocksDefined = new Set();
  const blockInserts = new Set();
  const { text, encoding } = decodeText(buf);
  let section = null;
  let current = null;

  for (const { code, value } of iteratePairs(text)) {
    if (code === "0") {
      if (value === "SECTION") {
        section = null;
        current = null;
        continue;
      }
      if (value === "ENDSEC") {
        section = null;
        current = null;
        continue;
      }
      if (value === "EOF") break;
      current = { type: value, section, codes: [] };
      if (section === "ENTITIES") records.push(current);
      else if (section === "BLOCKS") records.push(current);
      continue;
    }
    if (value === "SECTION" || value === "ENDSEC") continue;
    if (current) current.codes.push({ code, value });
    else if (code === "2") section = value;
  }

  const entities = records.filter((r) => r.section === "ENTITIES");
  for (const r of records) if (r.section === "BLOCKS" && r.type === "BLOCK") {
    const nameCode = r.codes.find((c) => c.code === "2");
    if (nameCode) blocksDefined.add(nameCode.value);
  }

  const segments = [];
  const layerCount = new Map();
  const bump = (t) => skipped.set(t, (skipped.get(t) || 0) + 1);
  const layerOf = (r) => {
    const c = r.codes.find((x) => x.code === "8");
    return c ? c.value : "0";
  };
  const addSeg = (x1, y1, x2, y2, layer, handle, source) => {
    if (![x1, y1, x2, y2].every(Number.isFinite)) return;
    if (x1 === x2 && y1 === y2) return;
    if (layerFilter && !layerFilter.has(layer)) return;
    segments.push({ x1, y1, x2, y2, layer, handle, source });
    layerCount.set(layer, (layerCount.get(layer) || 0) + 1);
  };

  for (let i = 0; i < entities.length; i++) {
    const r = entities[i];
    const layer = layerOf(r);
    const handleCode = r.codes.find((c) => c.code === "5");
    const handle = handleCode ? handleCode.value : null;

    if (r.type === "LINE") {
      const get = (code) => {
        const c = r.codes.find((x) => x.code === code);
        return c ? Number(c.value) : NaN;
      };
      addSeg(get("10"), get("20"), get("11"), get("21"), layer, handle, "LINE");
      continue;
    }

    if (r.type === "LWPOLYLINE") {
      const pts = [];
      for (const c of r.codes) pushPoint(pts, c.code, c.value);
      const flagsCode = r.codes.find((c) => c.code === "70");
      const closed = ((flagsCode ? Number(flagsCode.value) : 0) & 1) === 1;
      const n = closed ? pts.length : pts.length - 1;
      for (let k = 0; k < n; k++) {
        const a = pts[k];
        const b = pts[(k + 1) % pts.length];
        addSeg(a[0], a[1], b[0], b[1], layer, handle, "LWPOLYLINE");
      }
      continue;
    }

    if (r.type === "POLYLINE") {
      const flagsCode = r.codes.find((c) => c.code === "70");
      const closed = ((flagsCode ? Number(flagsCode.value) : 0) & 1) === 1;
      const pts = [];
      let k = i + 1;
      for (; k < entities.length; k++) {
        const v = entities[k];
        if (v.type === "SEQEND") break;
        if (v.type !== "VERTEX") break;
        for (const c of v.codes) pushPoint(pts, c.code, c.value);
      }
      i = k - 1;
      const n = closed ? pts.length : pts.length - 1;
      for (let m = 0; m < n; m++) {
        const a = pts[m];
        const b = pts[(m + 1) % pts.length];
        addSeg(a[0], a[1], b[0], b[1], layer, handle, "POLYLINE");
      }
      continue;
    }

    if (r.type === "INSERT") {
      bump("INSERT");
      const nameCode = r.codes.find((c) => c.code === "2");
      if (nameCode) blockInserts.add(nameCode.value);
      continue;
    }
    if (r.type === "VERTEX" || r.type === "SEQEND" || r.type === "BLOCK" || r.type === "ENDBLK") continue;
    if (SKIP_TYPES.has(r.type)) bump(r.type);
    else if (r.type) bump(r.type);
  }

  return {
    segments,
    encoding,
    layers: [...layerCount.entries()].map(([layer, count]) => ({ layer, segments: count })).sort((a, b) => b.segments - a.segments),
    skipped: [...skipped.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    blocksDefined: [...blocksDefined],
    blockInserts: [...blockInserts],
    entityTotal: entities.length,
  };
}

module.exports = { extractSegments };
