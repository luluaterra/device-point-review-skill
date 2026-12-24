#!/usr/bin/env node
/*
 * room-detect.js —— 从墙线计算封闭房间（通用方法，与项目无关）
 *
 * 方法链（每一步都有明确目的，缺一步就会出错）：
 *   1. 共线缺口桥接 bridgeGaps   门窗洞口 / 断线 → 补虚拟闭合线，否则房间与走道被合并
 *   2. 栅格化 rasterize          线段 → 墙格；wallThickness 膨胀吸收线宽与细小缺陷
 *   3. 外部泛洪 floodOutside     从图幅边界泛洪，泛洪到的格子＝外部
 *   4. 连通分量 components       既非墙、又非外部 = 封闭区域；逐个分量 = 一个房间
 *   5. 轮廓追踪 traceContours    沿"内部格 / 非内部格"边界提取闭环 → 多边形
 *   6. 面积与安全点              面积过滤噪声；polylabel 取最大内接圆中心
 *
 * 重要限制（必须在报告里写明，不要假装没有）：
 *   - 栅格法对**斜墙**有锯齿误差；墙厚膨胀会把房间面积向内收（收量≈半墙厚）。
 *   - 桥接是"按共线缺口"补的，会补上门窗洞，也可能把本该连通的两段墙连起来。
 *     桥接记录全部返回，必须逐条可审。
 *   - 这里不做图层语义判断（哪条线是墙）；调用方必须先把墙图层筛好再传进来。
 *   - 门窗层是否参与闭合是**项目决策**，不要写死。
 */
"use strict";
const g = require("./geometry.js");

// ---------- 1. 共线缺口桥接 ----------
function bridgeGaps(segs, options) {
  const opt = options || {};
  const maxGap = opt.maxGap != null ? opt.maxGap : 3000;
  const collinearTol = opt.collinearTol != null ? opt.collinearTol : 50;
  const angleTolDeg = opt.angleTolDeg != null ? opt.angleTolDeg : 1;
  const minStub = opt.minStub != null ? opt.minStub : 0;
  const snap = opt.snap != null ? opt.snap : 5;

  const buckets = new Map();
  for (const s of segs) {
    const dx = s.x2 - s.x1;
    const dy = s.y2 - s.y1;
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) continue;
    let ux = dx / len;
    let uy = dy / len;
    // 方向归一化到 [0,180)，使同一条直线上的正反向线段落进同一桶
    if (uy < 0 || (uy === 0 && ux < 0)) {
      ux = -ux;
      uy = -uy;
    }
    const angle = (Math.atan2(uy, ux) * 180) / Math.PI;
    const c = ux * s.y1 - uy * s.x1;
    const key = `${Math.round(angle / angleTolDeg)}|${Math.round(c / collinearTol)}`;
    const list = buckets.get(key) || [];
    list.push({ s, ux, uy, c, len, t1: s.x1 * ux + s.y1 * uy, t2: s.x2 * ux + s.y2 * uy });
    buckets.set(key, list);
  }

  const bridges = [];
  for (const list of buckets.values()) {
    list.sort((a, b) => Math.min(a.t1, a.t2) - Math.min(b.t1, b.t2));
    let cur = null;
    for (const item of list) {
      const lo = Math.min(item.t1, item.t2);
      const hi = Math.max(item.t1, item.t2);
      if (!cur) {
        cur = { lo, hi, ux: item.ux, uy: item.uy, c: item.c, maxLen: item.len };
        continue;
      }
      if (lo <= cur.hi + snap) {
        cur.hi = Math.max(cur.hi, hi);
        cur.maxLen = Math.max(cur.maxLen, item.len);
        continue;
      }
      const gap = lo - cur.hi;
      const stubOk = minStub <= 0 || cur.maxLen >= minStub || item.len >= minStub;
      if (gap > 0 && gap <= maxGap && stubOk) {
        bridges.push({
          x1: cur.ux * cur.hi - cur.uy * cur.c,
          y1: cur.uy * cur.hi + cur.ux * cur.c,
          x2: cur.ux * lo - item.uy * item.c,
          y2: item.uy * lo + item.ux * item.c,
          gap: gap,
          angleDeg: (Math.atan2(cur.uy, cur.ux) * 180) / Math.PI,
          kind: "collinear-gap",
        });
      }
      cur = { lo, hi, ux: item.ux, uy: item.uy, c: item.c, maxLen: item.len };
    }
  }
  return bridges;
}

// ---------- 2. 栅格化 ----------
function rasterize(segs, options) {
  const opt = options || {};
  const gridSize = opt.gridSize != null ? opt.gridSize : 25;
  const wallThickness = opt.wallThickness != null ? opt.wallThickness : 130;
  const r = Math.max(wallThickness / 2, gridSize / 2);
  const margin = r + gridSize * 2;
  const maxCells = opt.maxCells != null ? opt.maxCells : 40e6;

  if (!segs.length) throw new Error("没有线段，无法栅格化");

  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const s of segs) {
    minx = Math.min(minx, s.x1, s.x2);
    miny = Math.min(miny, s.y1, s.y2);
    maxx = Math.max(maxx, s.x1, s.x2);
    maxy = Math.max(maxy, s.y1, s.y2);
  }
  minx -= margin;
  miny -= margin;
  maxx += margin;
  maxy += margin;

  const W = Math.ceil((maxx - minx) / gridSize);
  const H = Math.ceil((maxy - miny) / gridSize);
  if (W <= 0 || H <= 0) throw new Error("栅格尺寸非法");
  if (W * H > maxCells) {
    throw new Error(
      `栅格过大：${W}×${H}=${W * H} 格（gridSize=${gridSize}）。请提高 gridSize、缩小输入范围，或用 --max-cells 放宽上限。`
    );
  }

  const wall = new Uint8Array(W * H);
  for (const s of segs) {
    const sx0 = Math.max(0, Math.floor((Math.min(s.x1, s.x2) - r - minx) / gridSize));
    const sx1 = Math.min(W - 1, Math.ceil((Math.max(s.x1, s.x2) + r - minx) / gridSize));
    const sy0 = Math.max(0, Math.floor((Math.min(s.y1, s.y2) - r - miny) / gridSize));
    const sy1 = Math.min(H - 1, Math.ceil((Math.max(s.y1, s.y2) + r - miny) / gridSize));
    for (let y = sy0; y <= sy1; y++) {
      const py = miny + (y + 0.5) * gridSize;
      for (let x = sx0; x <= sx1; x++) {
        const px = minx + (x + 0.5) * gridSize;
        if (g.distToSegment(px, py, s.x1, s.y1, s.x2, s.y2) <= r) wall[y * W + x] = 1;
      }
    }
  }
  return { wall, W, H, minx, miny, gridSize, wallThickness, maxx, maxy };
}

// ---------- 3. 外部泛洪 ----------
function floodOutside(grid) {
  const { wall, W, H } = grid;
  const outside = new Uint8Array(W * H);
  const q = [];
  const push = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = y * W + x;
    if (wall[i] || outside[i]) return;
    outside[i] = 1;
    q.push(i);
  };
  for (let x = 0; x < W; x++) {
    push(x, 0);
    push(x, H - 1);
  }
  for (let y = 0; y < H; y++) {
    push(0, y);
    push(W - 1, y);
  }
  for (let head = 0; head < q.length; head++) {
    const i = q[head];
    const x = i % W;
    const y = (i - x) / W;
    push(x - 1, y);
    push(x + 1, y);
    push(x, y - 1);
    push(x, y + 1);
  }
  return outside;
}

// ---------- 4. 连通分量 ----------
function components(grid, outside) {
  const { wall, W, H } = grid;
  const label = new Int32Array(W * H).fill(-1);
  const comps = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (wall[i] || outside[i] || label[i] >= 0) continue;
      const id = comps.length;
      const cells = [];
      const q = [i];
      label[i] = id;
      for (let head = 0; head < q.length; head++) {
        const j = q[head];
        cells.push(j);
        const cx = j % W;
        const cy = (j - cx) / W;
        const nb = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ];
        for (const [nx, ny] of nb) {
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const ni = ny * W + nx;
          if (wall[ni] || outside[ni] || label[ni] >= 0) continue;
          label[ni] = id;
          q.push(ni);
        }
      }
      comps.push({ id, cells, count: cells.length });
    }
  }
  return { label, comps };
}

// ---------- 5. 轮廓追踪 ----------
// 沿"内部格 ↔ 非内部格"的公共边收集有向边，再首尾相接成闭环。
function traceContours(grid, isInterior, bbox) {
  const { W, H } = grid;
  const edges = [];
  const at = (x, y) => x >= 0 && y >= 0 && x < W && y < H && isInterior(x, y);
  for (let y = bbox.y0; y <= bbox.y1; y++) {
    for (let x = bbox.x0; x <= bbox.x1; x++) {
      if (!at(x, y)) continue;
      if (!at(x, y - 1)) edges.push([x, y, x + 1, y]);
      if (!at(x + 1, y)) edges.push([x + 1, y, x + 1, y + 1]);
      if (!at(x, y + 1)) edges.push([x + 1, y + 1, x, y + 1]);
      if (!at(x - 1, y)) edges.push([x, y + 1, x, y]);
    }
  }
  if (!edges.length) return [];

  const key = (x, y) => x + "," + y;
  const fromMap = new Map();
  edges.forEach((e, i) => {
    const k = key(e[0], e[1]);
    const list = fromMap.get(k) || [];
    list.push(i);
    fromMap.set(k, list);
  });

  const used = new Uint8Array(edges.length);
  const loops = [];
  for (let start = 0; start < edges.length; start++) {
    if (used[start]) continue;
    const loop = [];
    let cur = start;
    const startKey = key(edges[start][0], edges[start][1]);
    let guard = 0;
    while (guard++ <= edges.length + 4) {
      used[cur] = 1;
      const e = edges[cur];
      loop.push([e[0], e[1]]);
      const endKey = key(e[2], e[3]);
      if (endKey === startKey) break;
      const cands = fromMap.get(endKey) || [];
      const next = cands.find((i) => !used[i]);
      if (next == null) break;
      cur = next;
    }
    if (loop.length >= 4) loops.push(loop);
  }
  return loops;
}

// ---------- 6. 主流程 ----------
function detectRooms(segs, options) {
  const opt = options || {};
  const gridSize = opt.gridSize != null ? opt.gridSize : 25;
  const wallThickness = opt.wallThickness != null ? opt.wallThickness : 130;
  const maxGap = opt.maxGap != null ? opt.maxGap : 3000;
  const minAreaM2 = opt.minAreaM2 != null ? opt.minAreaM2 : 0.5;
  const snap = opt.snap != null ? opt.snap : 5;

  const bridges = opt.bridge === false ? [] : bridgeGaps(segs, { maxGap, snap, collinearTol: opt.collinearTol, angleTolDeg: opt.angleTolDeg, minStub: opt.minStub });
  const all = bridges.length ? segs.concat(bridges.map((b) => ({ x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2, layer: "__bridge__" }))) : segs;

  const grid = rasterize(all, { gridSize, wallThickness, maxCells: opt.maxCells });
  const outside = floodOutside(grid);
  const { label, comps } = components(grid, outside);

  const rooms = [];
  let dropped = 0;
  for (const comp of comps) {
    let x0 = grid.W;
    let y0 = grid.H;
    let x1 = -1;
    let y1 = -1;
    for (const i of comp.cells) {
      const x = i % grid.W;
      const y = (i - x) / grid.W;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
    const isInterior = (x, y) => x >= 0 && y >= 0 && x < grid.W && y < grid.H && label[y * grid.W + x] === comp.id;
    const loops = traceContours(grid, isInterior, {
      x0: Math.max(0, x0 - 1),
      y0: Math.max(0, y0 - 1),
      x1: Math.min(grid.W - 1, x1 + 1),
      y1: Math.min(grid.H - 1, y1 + 1),
    });
    if (!loops.length) {
      dropped++;
      continue;
    }
    const world = loops.map((loop) =>
      g.simplifyRing(
        loop.map(([x, y]) => [grid.minx + x * gridSize, grid.miny + y * gridSize]),
        (gridSize * gridSize) / 8
      )
    );
    world.sort((a, b) => g.polygonArea(b) - g.polygonArea(a));
    const outer = world[0];
    const holes = world.slice(1);
    const areaMm2 = g.polygonArea(outer);
    const areaM2 = areaMm2 / 1e6;
    if (areaM2 < minAreaM2) {
      dropped++;
      continue;
    }
    const bbox = g.polygonBBox(outer);
    const safety = opt.safetyPoint === false ? null : g.polylabel(outer, { precision: gridSize });
    rooms.push({
      index: rooms.length,
      polygon: outer,
      holes,
      areaMm2,
      areaM2: Number(areaM2.toFixed(3)),
      bbox,
      minDimMm: Math.min(bbox.maxx - bbox.minx, bbox.maxy - bbox.miny),
      safetyPoint: safety ? { x: safety.x, y: safety.y, clearanceMm: safety.distance } : null,
      cellCount: comp.count,
      simple: g.isSimpleRing(outer),
      source: "closed",
    });
  }

  rooms.sort((a, b) => b.areaM2 - a.areaM2);
  rooms.forEach((r, i) => {
    r.index = i;
  });

  return {
    rooms,
    bridges,
    stats: {
      inputSegments: segs.length,
      bridgeCount: bridges.length,
      bridgeGapTotal: bridges.reduce((s, b) => s + b.gap, 0),
      gridSize,
      wallThickness,
      maxGap,
      gridW: grid.W,
      gridH: grid.H,
      components: comps.length,
      rooms: rooms.length,
      droppedSmallOrUntraceable: dropped,
      minAreaM2,
    },
  };
}

module.exports = { bridgeGaps, rasterize, floodOutside, components, traceContours, detectRooms };
