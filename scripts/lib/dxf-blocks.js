#!/usr/bin/env node
/*
 * dxf-blocks.js —— DXF 块参照解析（零依赖）
 *
 * 为什么不能只用 INSERT 基点当设备坐标（实测教训）：
 *   块定义的原点常常不在符号中心，甚至离几何很远；块还可能带旋转/缩放/镜像。
 *   直接取插入点，点位会系统性偏移。正确做法是把块内几何按完整变换链展开到世界坐标，
 *   再取几何包围盒中心。
 *
 * 变换链（每一级都要乘进去）：
 *   块内点 → 块基点平移 → 缩放 → 旋转 → 嵌套块 → INSERT 位置 → 世界坐标
 *
 * 支持：LINE / LWPOLYLINE / POLYLINE / CIRCLE / ARC / ELLIPSE(近似) / INSERT(嵌套)
 * 文本实体默认不参与包围盒（注释文字会把中心拉偏），可用 includeText 打开。
 *
 * 输出：
 *   blocks : Map(块名 → { name, basePoint, entities, bbox, insertCount })
 *   inserts: [{ name, layer, handle, x, y, z, rotationDeg, scaleX, scaleY, scaleZ }]
 *   skipped: 未能参与几何统计的实体计数
 */
"use strict";

// ---------- 2D 仿射矩阵 [a,b,c,d,e,f] ----------
// (x,y) → (a*x + c*y + e, b*x + d*y + f)
const IDENTITY = [1, 0, 0, 1, 0, 0];

function mul(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function apply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function transformOf(insert, basePoint) {
  const sx = Number.isFinite(insert.scaleX) ? insert.scaleX : 1;
  const sy = Number.isFinite(insert.scaleY) ? insert.scaleY : 1;
  const deg = Number.isFinite(insert.rotationDeg) ? insert.rotationDeg : 0;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // 先减块基点，再缩放，再旋转，最后平移到插入位置
  const toOrigin = [1, 0, 0, 1, -basePoint[0], -basePoint[1]];
  const scale = [sx, 0, 0, sy, 0, 0];
  const rotate = [cos, sin, -sin, cos, 0, 0];
  const move = [1, 0, 0, 1, insert.x, insert.y];
  return mul(move, mul(rotate, mul(scale, toOrigin)));
}

function decodeText(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (e) {
    return buf.toString("latin1");
  }
}

function* iteratePairs(text) {
  let pending = null;
  let start = 0;
  while (start <= text.length - 1) {
    let nl = text.indexOf("\n", start);
    if (nl < 0) nl = text.length;
    let end = nl;
    if (end > start && text[end - 1] === "\r") end--;
    const line = text.slice(start, end).trim();
    start = nl + 1;
    if (pending == null) pending = line;
    else {
      yield { code: pending, value: line };
      pending = null;
    }
  }
}

function num(codes, code) {
  const pair = codes.find((c) => c.code === code);
  if (!pair) return undefined;
  const v = Number(pair.value);
  return Number.isFinite(v) ? v : undefined;
}
function str(codes, code) {
  const pair = codes.find((c) => c.code === code);
  return pair ? pair.value : undefined;
}
function pushPoint(list, code, value) {
  if (code === "10") list.push([Number(value), 0]);
  else if (code === "20" && list.length) list[list.length - 1][1] = Number(value);
}

const TEXT_TYPES = new Set(["TEXT", "MTEXT", "ATTDEF", "ATTRIB", "MULTILEADER", "TCH_MULTILEADER", "DIMENSION", "LEADER"]);

function parseBlocks(buf) {
  const text = decodeText(buf);
  const blocks = new Map();
  const inserts = [];
  const skipped = new Map();
  const bump = (t) => skipped.set(t, (skipped.get(t) || 0) + 1);

  let section = null;
  let current = null;
  let curBlock = null;
  let inBlockDef = false;
  let inBlockHeader = false;
  const pendingInserts = [];

  const flush = () => {
    if (!current) return;
    if (inBlockDef && curBlock) {
      curBlock.entities.push({ type: current.type, codes: current.codes });
    } else if (section === "ENTITIES") {
      if (current.type === "INSERT") {
        const ins = {
          name: str(current.codes, "2") || "",
          layer: str(current.codes, "8") || "0",
          handle: str(current.codes, "5") || null,
          x: num(current.codes, "10") || 0,
          y: num(current.codes, "20") || 0,
          z: num(current.codes, "30") || 0,
          rotationDeg: num(current.codes, "50") || 0,
          scaleX: num(current.codes, "41"),
          scaleY: num(current.codes, "42"),
          scaleZ: num(current.codes, "43"),
          cols: num(current.codes, "70"),
          rows: num(current.codes, "71"),
          colSpacing: num(current.codes, "44"),
          rowSpacing: num(current.codes, "45"),
        };
        pendingInserts.push(ins);
      } else if (TEXT_TYPES.has(current.type)) {
        bump(current.type);
      } else if (current.type) {
        bump(current.type);
      }
    }
    current = null;
  };

  for (const { code, value } of iteratePairs(text)) {
    if (code === "0") {
      if (value === "SECTION") {
        flush();
        section = null;
        continue;
      }
      if (value === "ENDSEC") {
        flush();
        section = null;
        inBlockDef = false;
        curBlock = null;
        continue;
      }
      if (value === "EOF") {
        flush();
        break;
      }
      if (value === "BLOCK") {
        flush();
        curBlock = { name: "", basePoint: [0, 0, 0], entities: [] };
        inBlockDef = true;
        inBlockHeader = true;
        current = null;
        continue;
      }
      if (value === "ENDBLK") {
        flush();
        if (curBlock) {
          if (curBlock.name) {
            const prev = blocks.get(curBlock.name);
            if (prev) prev.insertCount += 1;
            else blocks.set(curBlock.name, { name: curBlock.name, basePoint: curBlock.basePoint, entities: curBlock.entities, insertCount: 0 });
          }
          curBlock = null;
        }
        inBlockDef = false;
        inBlockHeader = false;
        continue;
      }
      flush();
      current = { type: value, codes: [] };
      // 块头结束：后续 code 0 开始的是块内实体
      if (inBlockDef) inBlockHeader = false;
      continue;
    }

    if (inBlockDef && inBlockHeader) {
      // 块头：块名(2) 在前，基点(10/20/30) 在后
      if (code === "2" && !curBlock.name) curBlock.name = value;
      else if (code === "10") curBlock.basePoint[0] = Number(value) || 0;
      else if (code === "20") curBlock.basePoint[1] = Number(value) || 0;
      else if (code === "30") curBlock.basePoint[2] = Number(value) || 0;
      continue;
    }

    if (inBlockDef) {
      if (current) current.codes.push({ code, value });
      continue;
    }

    if (value === "SECTION" || value === "ENDSEC") continue;
    if (current) current.codes.push({ code, value });
    else if (code === "2") section = value;
  }

  inserts.push(...pendingInserts);
  return { blocks, inserts, skipped, text, encoding: text.includes("\uFFFD") ? "unknown" : "utf8" };
}

// 收集块内几何点（块坐标系），支持嵌套 INSERT
function collectPoints(blockName, blocks, opts, depth, matrix, out) {
  if (depth > (opts.maxDepth || 4)) return;
  const def = blocks.get(blockName);
  if (!def) return;
  for (const ent of def.entities) {
    const c = ent.codes;
    const local = (x, y) => apply(matrix, x, y);
    if (ent.type === "LINE") {
      const x1 = num(c, "10");
      const y1 = num(c, "20");
      const x2 = num(c, "11");
      const y2 = num(c, "21");
      if ([x1, y1, x2, y2].every(Number.isFinite)) {
        out.push(local(x1, y1), local(x2, y2));
      }
    } else if (ent.type === "LWPOLYLINE" || ent.type === "POLYLINE") {
      const pts = [];
      for (const p of c) pushPoint(pts, p.code, p.value);
      for (const p of pts) if (Number.isFinite(p[0]) && Number.isFinite(p[1])) out.push(local(p[0], p[1]));
    } else if (ent.type === "CIRCLE" || ent.type === "ARC") {
      const cx = num(c, "10");
      const cy = num(c, "20");
      const r = num(c, "40");
      if ([cx, cy, r].every(Number.isFinite)) {
        if (ent.type === "CIRCLE") {
          out.push(local(cx - r, cy - r), local(cx + r, cy + r));
        } else {
          const a0 = ((num(c, "50") || 0) * Math.PI) / 180;
          let a1 = ((num(c, "51") || 360) * Math.PI) / 180;
          if (a1 <= a0) a1 += 2 * Math.PI;
          const steps = 16;
          for (let i = 0; i <= steps; i++) {
            const a = a0 + ((a1 - a0) * i) / steps;
            out.push(local(cx + r * Math.cos(a), cy + r * Math.sin(a)));
          }
        }
      }
    } else if (ent.type === "INSERT") {
      const name = str(c, "2");
      if (!name) continue;
      const nestedBase = (blocks.get(name) || { basePoint: [0, 0, 0] }).basePoint;
      const nested = {
        x: num(c, "10") || 0,
        y: num(c, "20") || 0,
        rotationDeg: num(c, "50") || 0,
        scaleX: num(c, "41"),
        scaleY: num(c, "42"),
      };
      const m2 = mul(matrix, transformOf(nested, nestedBase));
      collectPoints(name, blocks, opts, depth + 1, m2, out);
    } else if (opts.includeText && TEXT_TYPES.has(ent.type)) {
      const x = num(c, "10");
      const y = num(c, "20");
      if (Number.isFinite(x) && Number.isFinite(y)) out.push(local(x, y));
    }
  }
}

function bboxOf(points) {
  if (!points.length) return null;
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const p of points) {
    if (p[0] < minx) minx = p[0];
    if (p[1] < miny) miny = p[1];
    if (p[0] > maxx) maxx = p[0];
    if (p[1] > maxy) maxy = p[1];
  }
  return { minx, miny, maxx, maxy, width: maxx - minx, height: maxy - miny, cx: (minx + maxx) / 2, cy: (miny + maxy) / 2 };
}

/*
 * 计算 INSERT 的世界坐标几何包围盒中心。
 * 返回 { insertPoint, center, bbox, pointCount, blockFound }
 *   insertPoint —— 插入点（块基点落点），很多情况下不等于设备视觉中心
 *   center      —— 块内几何展开后的包围盒中心（设备点位推荐用这个）
 */
function insertGeometry(insert, blocks, opts) {
  const o = opts || {};
  const def = blocks.get(insert.name);
  if (!def) {
    return { insertPoint: [insert.x, insert.y], center: [insert.x, insert.y], bbox: null, pointCount: 0, blockFound: false };
  }
  const pts = [];
  collectPoints(insert.name, blocks, o, 0, transformOf(insert, def.basePoint), pts);
  const bb = bboxOf(pts);
  if (!bb) {
    return { insertPoint: [insert.x, insert.y], center: [insert.x, insert.y], bbox: null, pointCount: 0, blockFound: true };
  }
  return { insertPoint: [insert.x, insert.y], center: [bb.cx, bb.cy], bbox: bb, pointCount: pts.length, blockFound: true };
}

/*
 * 收集块内线段（按完整变换链展开到世界坐标）。
 *
 * 为什么需要它：实测很多交付图（尤其弱电/智能化图）的**墙线不在 ENTITIES**，
 * 而是装在"设计区/提资区"这类块里。只读 ENTITIES 会得到"这张图没有墙"的错误结论。
 *
 * options:
 *   layers        图层筛选（子串匹配数组），空=全保留
 *   excludeBlocks 块名排除（子串匹配数组）：大样图/详图/图例表会共用与平面相同的图层名，
 *                 不排除会把大样图的密集线条当墙，把平面切成一堆小格子
 *   maxDepth      嵌套深度上限（默认 6）
 */
function collectSegments(blockName, blocks, options, depth, matrix, out, seen) {
  const opt = options || {};
  const maxDepth = opt.maxDepth != null ? opt.maxDepth : 6;
  if (depth > maxDepth) return;
  if (opt.excludeBlocks && opt.excludeBlocks.length) {
    for (const p of opt.excludeBlocks) {
      if (String(blockName).includes(p)) return;
    }
  }
  const def = blocks.get(blockName);
  if (!def) return;
  const stack = seen || new Set();
  if (stack.has(blockName)) return; // 防自引用死循环
  stack.add(blockName);

  const layerOk = (l) => !opt.layers || !opt.layers.length || opt.layers.some((p) => String(l).includes(p));
  const emit = (x1, y1, x2, y2, layer, source) => {
    if (![x1, y1, x2, y2].every(Number.isFinite)) return;
    if (x1 === x2 && y1 === y2) return;
    if (!layerOk(layer)) return;
    const a = apply(matrix, x1, y1);
    const b = apply(matrix, x2, y2);
    out.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1], layer, source });
  };

  for (const ent of def.entities) {
    const c = ent.codes;
    const layer = str(c, "8") || "0";
    if (ent.type === "LINE") {
      emit(num(c, "10"), num(c, "20"), num(c, "11"), num(c, "21"), layer, "LINE");
    } else if (ent.type === "LWPOLYLINE" || ent.type === "POLYLINE") {
      const pts = [];
      for (const p of c) pushPoint(pts, p.code, p.value);
      const flags = num(c, "70") || 0;
      const closed = (flags & 1) === 1;
      const n = closed ? pts.length : pts.length - 1;
      for (let k = 0; k < n; k++) {
        const a = pts[k];
        const b = pts[(k + 1) % pts.length];
        emit(a[0], a[1], b[0], b[1], layer, ent.type);
      }
    } else if (ent.type === "INSERT") {
      const name = str(c, "2");
      if (!name || !blocks.has(name)) continue;
      const nested = {
        x: num(c, "10") || 0,
        y: num(c, "20") || 0,
        rotationDeg: num(c, "50") || 0,
        scaleX: num(c, "41"),
        scaleY: num(c, "42"),
      };
      const m2 = mul(matrix, transformOf(nested, blocks.get(name).basePoint));
      collectSegments(name, blocks, opt, depth + 1, m2, out, stack);
    }
  }
  stack.delete(blockName);
}

// 从 ENTITIES 里的顶层 INSERT 出发，展开全部线段
function segmentsFromInserts(parsed, options) {
  const out = [];
  const counts = new Map();
  for (const ins of parsed.inserts) {
    const def = parsed.blocks.get(ins.name);
    if (!def) {
      const key = "(缺块定义) " + ins.name;
      counts.set(key, (counts.get(key) || 0) + 1);
      continue;
    }
    collectSegments(ins.name, parsed.blocks, options, 0, transformOf(ins, def.basePoint), out);
    counts.set(ins.name, (counts.get(ins.name) || 0) + 1);
  }
  return { segments: out, insertCounts: [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) };
}

module.exports = {
  parseBlocks,
  insertGeometry,
  bboxOf,
  mul,
  apply,
  transformOf,
  IDENTITY,
  collectSegments,
  segmentsFromInserts,
  textsFromInserts,
};

function allOfStr(codes, code) {
  return codes.filter((c) => c.code === code).map((c) => c.value);
}

/*
 * 从块参照展开文字实体（含内容，已变换到世界坐标）。
 *
 * 为什么必须要它：实测很多图纸**房间名写在建筑块里**（设计区/提资区），ENTITIES 段里根本没有。
 * 只读 ENTITIES 会得出"这张图没有房间名"的错误结论，于是设备永远挂不上房间。
 *
 * options:
 *   layers        按文字图层或块名子串筛选，空=全保留
 *   excludeBlocks 排除块名（子串匹配）：大样图/图例表里有大量无关文字
 */
function textsFromInserts(parsed, options) {
  const opt = options || {};
  const maxDepth = opt.maxDepth != null ? opt.maxDepth : 6;
  const out = [];
  const layerPatterns = opt.layers && opt.layers.length ? opt.layers : null;
  const exclude = opt.excludeBlocks || [];
  const TEXT_TYPES = new Set(["TEXT", "MTEXT", "ATTDEF"]);

  const clean = (s) =>
    String(s)
      .replace(/\\[Pp]/g, " ")
      .replace(/\\[A-Za-z][^;]*;/g, "")
      .replace(/[{}]/g, "")
      .replace(/\\\\/g, "")
      .trim();

  const okLayer = (l) => !layerPatterns || layerPatterns.some((p) => String(l).includes(p));

  const walk = (blockName, depth, matrix, stack) => {
    if (depth > maxDepth) return;
    for (const p of exclude) if (String(blockName).includes(p)) return;
    const def = parsed.blocks.get(blockName);
    if (!def) return;
    if (stack.has(blockName)) return;
    stack.add(blockName);

    for (const ent of def.entities) {
      const c = ent.codes;
      const layer = str(c, "8") || "0";
      if (TEXT_TYPES.has(ent.type)) {
        let content = ent.type === "MTEXT" ? allOfStr(c, "3").join("") + (str(c, "1") || "") : str(c, "1") || "";
        if (ent.type === "MTEXT") content = clean(content);
        content = String(content).trim();
        if (!content) continue;
        if (!okLayer(layer) && !okLayer(blockName)) continue;
        const p1 = [num(c, "10"), num(c, "20")];
        const p2 = [num(c, "11"), num(c, "21")];
        const hasP2 = Number.isFinite(p2[0]) && Number.isFinite(p2[1]) && !(p2[0] === 0 && p2[1] === 0);
        const anchor = hasP2 ? p2 : p1;
        if (!Number.isFinite(anchor[0]) || !Number.isFinite(anchor[1])) continue;
        const w = apply(matrix, anchor[0], anchor[1]);
        out.push({
          content,
          layer,
          block: blockName,
          x: w[0],
          y: w[1],
          height: num(c, "40") || 0,
          rotationDeg: num(c, "50") || 0,
          section: "BLOCKS",
        });
      } else if (ent.type === "INSERT") {
        const name = str(c, "2");
        if (!name || !parsed.blocks.has(name)) continue;
        const nested = {
          x: num(c, "10") || 0,
          y: num(c, "20") || 0,
          rotationDeg: num(c, "50") || 0,
          scaleX: num(c, "41"),
          scaleY: num(c, "42"),
        };
        walk(name, depth + 1, mul(matrix, transformOf(nested, parsed.blocks.get(name).basePoint)), stack);
      }
    }
    stack.delete(blockName);
  };

  for (const ins of parsed.inserts) {
    const def = parsed.blocks.get(ins.name);
    if (!def) continue;
    walk(ins.name, 0, transformOf(ins, def.basePoint), new Set());
  }
  return { texts: out, count: out.length };
}
