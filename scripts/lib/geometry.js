#!/usr/bin/env node
/*
 * geometry.js —— 通用几何工具（零依赖）
 *
 * 这些都是"任何项目都成立"的基础判断，与业务规则无关：
 *   pointInPolygon         点是否在多边形内（射线法）
 *   shoelace/polygonArea   有符号面积 / 面积
 *   distToSegment          点到线段距离
 *   distToPolygonBoundary  点到多边形边界最小距离（净空）
 *   polygonBBox            包围盒
 *   isSimpleRing           顶点数/自交的最基本合法性
 *   polylabel              最大内接圆中心（房间"安全内部点"）
 *   rectsIntersect         包围盒相交（空间重叠检查）
 *   simplifyRing           去除共线冗余点
 *
 * 单位约定：一律使用图纸原始单位（本项目为 mm），不在此处做比例换算。
 */
"use strict";

function pointInPolygon(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function shoelace(ring) {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return s / 2;
}

function polygonArea(ring) {
  return Math.abs(shoelace(ring));
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToPolygonBoundary(px, py, ring) {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const d = distToSegment(px, py, ring[j][0], ring[j][1], ring[i][0], ring[i][1]);
    if (d < best) best = d;
  }
  return best;
}

function polygonBBox(ring) {
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const p of ring) {
    if (p[0] < minx) minx = p[0];
    if (p[1] < miny) miny = p[1];
    if (p[0] > maxx) maxx = p[0];
    if (p[1] > maxy) maxy = p[1];
  }
  return { minx, miny, maxx, maxy };
}

function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function segmentsIntersect(a1, a2, b1, b2) {
  const d1 = cross(b1, b2, a1);
  const d2 = cross(b1, b2, a2);
  const d3 = cross(a1, a2, b1);
  const d4 = cross(a1, a2, b2);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

// 最基本合法性：至少 3 点、有面积、无自交。不判断是否贴合墙线。
function isSimpleRing(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  if (polygonArea(ring) <= 0) return false;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a1 = ring[i];
    const a2 = ring[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      if (j === i || j === (i + 1) % n || (i === (j + 1) % n)) continue;
      if (segmentsIntersect(a1, a2, ring[j], ring[(j + 1) % n])) return false;
    }
  }
  return true;
}

function rectsIntersect(a, b) {
  return !(a.maxx < b.minx || b.maxx < a.minx || a.maxy < b.miny || b.maxy < a.miny);
}

function simplifyRing(ring, tol) {
  const t = tol == null ? 1e-9 : tol;
  const out = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const prev = ring[(i - 1 + n) % n];
    const cur = ring[i];
    const next = ring[(i + 1) % n];
    const area2 = Math.abs(cross(prev, cur, next)) / 2;
    if (area2 > t) out.push(cur);
  }
  return out.length >= 3 ? out : ring.slice();
}

/*
 * polylabel —— 最大内接圆中心（Pole of Inaccessibility）
 *
 * 为什么不能用 bbox 中心/质心：
 *   - L 形/凹形房间的 bbox 中心可能落在房间外；
 *   - 质心可能落在凹口、墙体带或设备区；
 *   - "到最近墙距离最大"的点才是稳定的空间代表点。
 *
 * 实现：包围盒内分格采样"到边界距离"，取最大点，再在邻域逐级细化。
 * 返回 {x, y, distance}；distance 即该点到最近边界的净空。
 */
function polylabel(ring, options) {
  const opt = options || {};
  const precision = opt.precision != null ? opt.precision : 50;
  const maxIter = opt.maxIter != null ? opt.maxIter : 12;
  const bbox = polygonBBox(ring);
  const w = bbox.maxx - bbox.minx;
  const h = bbox.maxy - bbox.miny;
  if (!(w > 0) || !(h > 0)) return null;

  let cell = Math.max(w, h) / 64;
  let best = null;

  for (let iter = 0; iter < maxIter; iter++) {
    const x0 = best ? best.x - cell : bbox.minx;
    const y0 = best ? best.y - cell : bbox.miny;
    const x1 = best ? best.x + cell : bbox.maxx;
    const y1 = best ? best.y + cell : bbox.maxy;
    const nx = Math.max(2, Math.min(96, Math.ceil((x1 - x0) / cell)));
    const ny = Math.max(2, Math.min(96, Math.ceil((y1 - y0) / cell)));
    const dx = nx > 0 ? (x1 - x0) / nx : 0;
    const dy = ny > 0 ? (y1 - y0) / ny : 0;
    for (let i = 0; i <= nx; i++) {
      for (let j = 0; j <= ny; j++) {
        const px = x0 + i * dx;
        const py = y0 + j * dy;
        if (!pointInPolygon(px, py, ring)) continue;
        const d = distToPolygonBoundary(px, py, ring);
        if (!best || d > best.distance) best = { x: px, y: py, distance: d };
      }
    }
    if (!best) return null;
    cell = Math.max(cell / 2, precision);
    if (cell <= precision && iter > 3) break;
  }

  /*
   * 最大内接圆中心常常是一整片"平台"（如矩形房间中线上的任意点都同样最优）。
   * 细化搜索会围着上一个最优点收缩，扫不到平台另一端，所以最后在
   * "按净空 d 收缩后的窗口"里重新择优：先取净空最大，再取最靠近房间中心的那个。
   */
  const d = best.distance;
  // 净空相差在 bandTol 以内视为"同样优"，再用离心距离择优。
  // 不能用 1e-9 这类精确比较：距离计算有浮点噪声，精确比较等于随机选点。
  const bandTol = Math.max(precision / 4, 1);
  const cx = (bbox.minx + bbox.maxx) / 2;
  const cy = (bbox.miny + bbox.maxy) / 2;
  // 窗口按"收缩 d 再放宽 bandTol"取，这样退化成长条/线段的平台也能被采样到
  const wx0 = bbox.minx + d - bandTol;
  const wx1 = bbox.maxx - d + bandTol;
  const wy0 = bbox.miny + d - bandTol;
  const wy1 = bbox.maxy - d + bandTol;
  if (!(wx1 > wx0) || !(wy1 > wy0)) return best;

  const step = Math.max(precision, 1);
  const sx = Math.max(2, Math.min(200, Math.ceil((wx1 - wx0) / step)));
  const sy = Math.max(2, Math.min(200, Math.ceil((wy1 - wy0) / step)));
  let chosen = best;
  let chosenGap = 0; // best 本身净空即 d
  let chosenScore = Math.hypot(best.x - cx, best.y - cy);
  for (let i = 0; i <= sx; i++) {
    for (let j = 0; j <= sy; j++) {
      const px = wx0 + (i * (wx1 - wx0)) / sx;
      const py = wy0 + (j * (wy1 - wy0)) / sy;
      if (!pointInPolygon(px, py, ring)) continue;
      const dd = distToPolygonBoundary(px, py, ring);
      const gap = Math.max(0, d - dd);
      if (gap > bandTol) continue;
      const score = Math.hypot(px - cx, py - cy);
      if (gap < chosenGap - bandTol || (gap <= chosenGap + bandTol && score < chosenScore)) {
        chosenGap = Math.min(chosenGap, gap);
        chosenScore = score;
        chosen = { x: px, y: py, distance: dd };
      }
    }
  }
  return chosen;
}

module.exports = {
  pointInPolygon,
  shoelace,
  polygonArea,
  distToSegment,
  distToPolygonBoundary,
  polygonBBox,
  segmentsIntersect,
  isSimpleRing,
  rectsIntersect,
  simplifyRing,
  polylabel,
};
