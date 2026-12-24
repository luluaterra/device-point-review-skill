#!/usr/bin/env node
/*
 * device-points.js —— 从图纸提取设备点位（零依赖）
 *
 * 图纸里设备有两种常见画法，必须都支持：
 *   A. 块参照（INSERT）—— 设备是一个块。取点用块内几何展开后的包围盒中心，
 *      不是插入点（块基点常不在符号中心，且块可能带旋转/缩放/镜像）。
 *   B. 线簇 —— 设备由若干线段组成（没有块）。按端点邻近把线段聚成连通簇，
 *      取簇的包围盒中心。簇的构成没有任何语义，必须靠图层筛选把设备线限定住。
 *
 * 两种模式都不做"猜哪一层是设备"：图层名/块名由项目参数给出，或先用盘点模式打印清单。
 *
 * 纪律：
 *   - 同时输出 insertPoint 与 geometryCenter，两者不一致时是重要信号（块基点偏移）。
 *   - 同一坐标附近出现多台设备时如实报告重复，不静默去重。
 */
"use strict";
const { insertGeometry } = require("./dxf-blocks.js");

function matchAny(value, patterns) {
  if (!patterns || !patterns.length) return true;
  for (const p of patterns) {
    if (p instanceof RegExp) {
      if (p.test(value)) return true;
    } else if (String(value).includes(String(p))) return true;
  }
  return false;
}

/*
 * 块参照 → 设备点位
 * options:
 *   layerPatterns    只保留这些图层（子串匹配），空=全保留
 *   blockPatterns    只保留这些块名（子串匹配），空=全保留
 *   includeText      块内文字是否参与包围盒（默认 false）
 *   anchor           "center"(默认) | "insert"
 *   dedupeTol        同一坐标近于此值视为重复，仅用于报告（不删除）
 */
function devicesFromBlocks(parsed, options) {
  const opt = options || {};
  const tol = opt.dedupeTol != null ? opt.dedupeTol : 1;
  const devices = [];
  const blocksWithoutGeometry = new Map();

  for (const ins of parsed.inserts) {
    if (!matchAny(ins.layer, opt.layerPatterns)) continue;
    if (!matchAny(ins.name, opt.blockPatterns)) continue;
    const geo = insertGeometry(ins, parsed.blocks, { includeText: !!opt.includeText, maxDepth: opt.maxDepth || 4 });
    if (!geo.blockFound) {
      blocksWithoutGeometry.set(ins.name, (blocksWithoutGeometry.get(ins.name) || 0) + 1);
    }
    const anchor = opt.anchor === "insert" ? geo.insertPoint : geo.center;
    devices.push({
      source: "block",
      handle: ins.handle,
      block: ins.name,
      layer: ins.layer,
      cadX: anchor[0],
      cadY: anchor[1],
      insertX: geo.insertPoint[0],
      insertY: geo.insertPoint[1],
      rotationDeg: ins.rotationDeg || 0,
      scaleX: Number.isFinite(ins.scaleX) ? ins.scaleX : 1,
      scaleY: Number.isFinite(ins.scaleY) ? ins.scaleY : 1,
      bboxWidth: geo.bbox ? geo.bbox.width : null,
      bboxHeight: geo.bbox ? geo.bbox.height : null,
      geometryPoints: geo.pointCount,
      anchorDeltaMm: Math.hypot(anchor[0] - geo.insertPoint[0], anchor[1] - geo.insertPoint[1]),
    });
  }

  // 同坐标重复报告
  const grid = new Map();
  for (let i = 0; i < devices.length; i++) {
    const d = devices[i];
    const key = `${Math.round(d.cadX / Math.max(tol, 1))}|${Math.round(d.cadY / Math.max(tol, 1))}`;
    const list = grid.get(key) || [];
    list.push(i);
    grid.set(key, list);
  }
  const duplicates = [];
  for (const list of grid.values()) {
    if (list.length > 1) duplicates.push(list.map((i) => ({ index: i, block: devices[i].block, layer: devices[i].layer, handle: devices[i].handle, cadX: devices[i].cadX, cadY: devices[i].cadY })));
  }

  return {
    devices,
    duplicates,
    blocksWithoutGeometry: [...blocksWithoutGeometry.entries()].map(([name, count]) => ({ name, count })),
    stats: { mode: "block", candidates: devices.length },
  };
}

/*
 * 线簇 → 设备点位
 * options:
 *   clusterTol   端点邻近判定容差（mm），同簇上限
 *   minSegments  少于该段数的簇判噪声丢弃
 */
function devicesFromSegments(segments, options) {
  const opt = options || {};
  const tol = opt.clusterTol != null ? opt.clusterTol : 50;
  const minSegments = opt.minSegments != null ? opt.minSegments : 1;
  const maxClusterSegments = opt.maxClusterSegments != null ? opt.maxClusterSegments : 4000;

  const n = segments.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i) => {
    let r = i;
    while (parent[r] !== r) r = parent[r];
    while (parent[i] !== r) {
      const nx = parent[i];
      parent[i] = r;
      i = nx;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // 端点网格：相同或邻近格子里的端点相连
  const cell = Math.max(tol, 1);
  const buckets = new Map();
  const keyOf = (x, y) => `${Math.round(x / cell)}|${Math.round(y / cell)}`;
  for (let i = 0; i < n; i++) {
    const s = segments[i];
    for (const [x, y] of [
      [s.x1, s.y1],
      [s.x2, s.y2],
    ]) {
      const k = keyOf(x, y);
      const list = buckets.get(k) || [];
      list.push(i);
      buckets.set(k, list);
    }
  }
  const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) <= tol;
  const endpoints = (s) => [
    { x: s.x1, y: s.y1 },
    { x: s.x2, y: s.y2 },
  ];
  for (let i = 0; i < n; i++) {
    const s = segments[i];
    const gx = Math.round(((s.x1 + s.x2) / 2) / cell);
    const gy = Math.round(((s.y1 + s.y2) / 2) / cell);
    // 只看邻近 3×3 格，避免 O(n²)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const k = `${gx + dx}|${gy + dy}`;
        const list = buckets.get(k);
        if (!list) continue;
        for (const j of list) {
          if (j <= i) continue;
          const t = segments[j];
          let hit = false;
          for (const pa of endpoints(s)) {
            for (const pb of endpoints(t)) {
              if (near(pa, pb)) {
                hit = true;
                break;
              }
            }
            if (hit) break;
          }
          if (hit) union(i, j);
        }
      }
    }
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = groups.get(r) || [];
    list.push(i);
    groups.set(r, list);
  }

  const devices = [];
  let dropped = 0;
  let tooLarge = 0;
  for (const list of groups.values()) {
    if (list.length < minSegments) {
      dropped++;
      continue;
    }
    if (list.length > maxClusterSegments) {
      tooLarge++;
      continue;
    }
    let minx = Infinity;
    let miny = Infinity;
    let maxx = -Infinity;
    let maxy = -Infinity;
    const layers = new Set();
    const handles = [];
    for (const i of list) {
      const s = segments[i];
      minx = Math.min(minx, s.x1, s.x2);
      miny = Math.min(miny, s.y1, s.y2);
      maxx = Math.max(maxx, s.x1, s.x2);
      maxy = Math.max(maxy, s.y1, s.y2);
      layers.add(s.layer);
      if (s.handle && handles.length < 5) handles.push(s.handle);
    }
    devices.push({
      source: "segment-cluster",
      handle: handles.join(","),
      block: null,
      layer: [...layers].join("|"),
      cadX: (minx + maxx) / 2,
      cadY: (miny + maxy) / 2,
      insertX: null,
      insertY: null,
      rotationDeg: null,
      scaleX: null,
      scaleY: null,
      bboxWidth: maxx - minx,
      bboxHeight: maxy - miny,
      geometryPoints: list.length,
      anchorDeltaMm: null,
    });
  }

  devices.sort((a, b) => b.geometryPoints - a.geometryPoints);
  return {
    devices,
    duplicates: [],
    blocksWithoutGeometry: [],
    stats: { mode: "segment-cluster", candidates: devices.length, droppedTooFewSegments: dropped, skippedTooLargeCluster: tooLarge, inputSegments: n },
  };
}

/*
 * 给设备挂最近的编号文字（门禁/监控必备）。
 *
 * 现实约束：很多项目的"设备编号"不在块属性里，而是旁边一行文字（如 MJ-12F-27、JK-3F-12）。
 * 距离匹配只能用来"产候选"，不能定案——所以同时返回：
 *   label           最近标签
 *   labelDistance   距离
 *   labelAmbiguous  阈值内是否还有第二个标签（歧义必须人工裁决）
 *   labelCandidates 阈值内全部候选，按距离升序
 */
function attachNearestLabels(devices, texts, options) {
  const opt = options || {};
  const maxDist = opt.maxDist != null ? opt.maxDist : 2500;
  const pattern = opt.pattern || null;
  const pool = (texts || []).filter((t) => (pattern ? pattern.test(String(t.content).trim()) : true));

  /*
   * 每个设备独立取最近标签会撞车：两扇门挨得近时，同一个编号可能被两台设备同时选中，
   * 而本该属于其中一台的另一个编号则无人认领（实测 12F：MJ-10 被 MJ-22 抢走）。
   * oneToOne=true 时改成"全局一对一"：按距离从近到远贪心配对，每个标签只能用一次。
   */
  const oneToOne = !!opt.oneToOne;
  let pairMap = null;
  if (oneToOne) {
    const pairs = [];
    for (let di = 0; di < devices.length; di++) {
      const d = devices[di];
      for (const t of pool) {
        const dist = Math.hypot(t.insertPoint.x - d.cadX, t.insertPoint.y - d.cadY);
        if (dist <= maxDist) pairs.push({ di, content: String(t.content).trim(), dist, t });
      }
    }
    pairs.sort((a, b) => a.dist - b.dist);
    const usedLabel = new Set();
    const usedDev = new Set();
    pairMap = new Map();
    for (const p of pairs) {
      if (usedLabel.has(p.content) || usedDev.has(p.di)) continue;
      usedLabel.add(p.content);
      usedDev.add(p.di);
      pairMap.set(p.di, p);
    }
    /*
     * 贪心（按距离由近到远）不保证总距离最小。
     * 典型翻车：两扇门挨着，A 门锁离 11 号更近、离 10 号稍远；
     * 贪心先把 11 号给了 A，10 号只能退而求其次，但全局最优其实是 A→10、B→11。
     * 这里用反复换位（2-opt）做局部最优改进：任意两台设备互换编号后总距离下降就换，直到不再下降。
     * 规模只有几十台，代价可忽略，但能把这类错配纠正回来。
     */
    const distOf = (di, content) => {
      const d = devices[di];
      const t = pool.find((x) => String(x.content).trim() === content);
      if (!t) return Infinity;
      return Math.hypot(t.insertPoint.x - d.cadX, t.insertPoint.y - d.cadY);
    };
    const assigned = [...pairMap.keys()];
    for (let pass = 0; pass < 50; pass++) {
      let improved = false;
      for (let i = 0; i < assigned.length; i++) {
        for (let j = i + 1; j < assigned.length; j++) {
          const a = assigned[i];
          const b = assigned[j];
          const la = pairMap.get(a).content;
          const lb = pairMap.get(b).content;
          const now = pairMap.get(a).dist + pairMap.get(b).dist;
          const da = distOf(a, lb);
          const db = distOf(b, la);
          const swapped = da + db;
          if (Number.isFinite(swapped) && swapped + 1e-9 < now) {
            pairMap.set(a, { di: a, content: lb, dist: da });
            pairMap.set(b, { di: b, content: la, dist: db });
            improved = true;
          }
        }
      }
      if (!improved) break;
    }

    /*
     * 未被全局配对认领的设备，回退到"自己最近、且尚未被别的设备占用的标签"。
     * 注意：不能直接取最近标签——那个标签可能已被别的设备占用，
     * 直接取会造成"一个编号挂两台设备"（一号多机），必须显式排除已占用的标签。
     */
    for (let di = 0; di < devices.length; di++) {
      if (usedDev.has(di)) continue;
      let best = null;
      for (const t of pool) {
        const key = String(t.content).trim();
        if (usedLabel.has(key)) continue;
        const dist = Math.hypot(t.insertPoint.x - devices[di].cadX, t.insertPoint.y - devices[di].cadY);
        if (dist <= maxDist && (!best || dist < best.dist)) best = { di, content: key, dist, t };
      }
      if (best) {
        usedLabel.add(best.content);
        pairMap.set(di, best);
      }
    }
  }

  const labelOwner = new Map();
  if (oneToOne && pairMap) {
    for (const [di, p] of pairMap.entries()) {
      const list = labelOwner.get(p.content) || [];
      list.push(di);
      labelOwner.set(p.content, list);
    }
  }

  for (let di = 0; di < devices.length; di++) {
    const d = devices[di];
    const cands = [];
    for (const t of pool) {
      const dist = Math.hypot(t.insertPoint.x - d.cadX, t.insertPoint.y - d.cadY);
      if (dist <= maxDist) {
        cands.push({ content: String(t.content).trim(), dist: Number(dist.toFixed(1)), layer: t.layer, handle: t.handle });
      }
    }
    cands.sort((a, b) => a.dist - b.dist);
    d.labelCandidates = cands;
    if (oneToOne && pairMap && pairMap.has(di)) {
      const p = pairMap.get(di);
      d.label = p.content;
      d.labelDistance = Number(p.dist.toFixed(1));
      d.labelAssigned = "one-to-one";
    } else {
      d.label = cands.length ? cands[0].content : null;
      d.labelDistance = cands.length ? cands[0].dist : null;
      d.labelAssigned = cands.length ? "nearest" : null;
    }
    d.labelAmbiguous = cands.length > 1;
  }
  return devices;
}

module.exports = { devicesFromBlocks, devicesFromSegments, attachNearestLabels, matchAny };
