#!/usr/bin/env node
/*
 * detect-rooms.js —— 从 DXF 墙线计算封闭房间，并把设备点落区
 *
 * 两种用法：
 *   1) 先盘点图层（强烈建议第一步）：
 *      node detect-rooms.js --dxf <plain.dxf> --list-layers
 *   2) 算房间并落区：
 *      node detect-rooms.js --dxf <plain.dxf> --layers "WALL,DRYWALL" \
 *           [--grid 25] [--wall-thickness 130] [--max-gap 3000] [--min-area 0.5] \
 *           [--points <点位.csv>] [--out rooms.json] [--assign-out assign.csv] [--json]
 *
 * 或直接给线段 JSON：--segments <segments.json>（[{x1,y1,x2,y2,layer?}]）
 *
 * 输出：房间多边形 + 面积 + 安全内部点（最大内接圆中心）；可选把设备点逐个落区。
 * 纪律：只读输入；结果只代表"由给定墙线算出的封闭区域"，不代表图层语义正确。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const g = require(path.join(__dirname, "lib", "geometry.js"));
const rd = require(path.join(__dirname, "lib", "room-detect.js"));
const { extractSegments } = require(path.join(__dirname, "lib", "dxf-lines.js"));

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) continue;
    const name = k.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      a[name] = next;
      i++;
    } else a[name] = true;
  }
  return a;
}
const ARG = parseArgs(process.argv.slice(2));
if (!ARG.dxf && !ARG.segments) {
  console.error("用法: node detect-rooms.js --dxf <plain.dxf> [--list-layers] [--layers \"WALL,DRYWALL\"] [--points <点位.csv>] [--out rooms.json]");
  process.exit(2);
}

function parseCsv(text) {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\r") continue;
    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

function writeCsv(file, rows) {
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  fs.writeFileSync(file, "\uFEFF" + rows.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n", "utf8");
}

// ---------- 输入 ----------
let segments = [];
let layerInfo = null;
let insertWarning = null;

if (ARG.dxf) {
  const buf = fs.readFileSync(ARG.dxf);
  const layers = ARG.layers && ARG.layers !== true ? String(ARG.layers).split(",").map((s) => s.trim()).filter(Boolean) : null;
  if (ARG["list-layers"]) {
    const all = extractSegments(buf, {});
    console.log(`文件: ${ARG.dxf}`);
    console.log(`编码: ${all.encoding}   实体总数: ${all.entityTotal}   可提取线段: ${all.segments.length}`);
    console.log("");
    console.log("图层盘点（线段数降序）:");
    for (const l of all.layers) console.log(`  ${String(l.segments).padStart(7)}  ${l.layer}`);
    if (all.blocksDefined.length) console.log(`\n块定义: ${all.blocksDefined.length} 个（块内几何未展开）`);
    if (all.blockInserts.length) console.log(`块参照 INSERT: 已计数，块内墙线未展开`);
    if (all.skipped.length) console.log(`跳过实体: ${all.skipped.map((s) => `${s.type}×${s.count}`).join(", ")}`);
    console.log("\n提示: 先在这里确认哪一层是墙。没有墙体图层就说明该文件不含墙线，需换成带墙的建筑图。");
    process.exit(0);
  }
  if (!layers) {
    console.error("缺少 --layers。先运行 --list-layers 盘点图层，再指定墙图层；不指定图层会把风管、设备全都当墙。");
    process.exit(2);
  }
  const r = extractSegments(buf, { layers });
  segments = r.segments;
  layerInfo = { encoding: r.encoding, entityTotal: r.entityTotal, usedLayers: layers, matched: r.layers };
  if (r.skipped.some((s) => s.type === "INSERT" && s.count > 0)) {
    insertWarning = "图纸含块参照 INSERT：块内墙线未展开，可能漏墙，必须人工确认。";
  }
} else {
  const j = JSON.parse(fs.readFileSync(ARG.segments, "utf8"));
  segments = Array.isArray(j) ? j : j.segments || [];
}

if (!segments.length) {
  console.error("没有可用线段：检查 --layers 是否写对（可先用 --list-layers 核对图层名与编码）。");
  process.exit(1);
}

// ---------- 算房间 ----------
const opts = {
  gridSize: ARG.grid != null ? Number(ARG.grid) : 25,
  wallThickness: ARG["wall-thickness"] != null ? Number(ARG["wall-thickness"]) : 130,
  maxGap: ARG["max-gap"] != null ? Number(ARG["max-gap"]) : 3000,
  minAreaM2: ARG["min-area"] != null ? Number(ARG["min-area"]) : 0.5,
  snap: ARG.snap != null ? Number(ARG.snap) : 5,
  collinearTol: ARG["collinear-tol"] != null ? Number(ARG["collinear-tol"]) : 50,
  maxCells: ARG["max-cells"] != null ? Number(ARG["max-cells"]) : undefined,
  bridge: ARG["no-bridge"] ? false : true,
};

let result;
try {
  result = rd.detectRooms(segments, opts);
} catch (e) {
  console.error("房间计算失败: " + e.message);
  process.exit(1);
}

// ---------- 点落区 ----------
const boundaryTol = ARG["boundary-tol"] != null ? Number(ARG["boundary-tol"]) : 50;
let assignments = null;
if (ARG.points) {
  const rows = parseCsv(fs.readFileSync(ARG.points, "utf8"));
  const header = rows[0].map((h) => String(h).trim());
  const pick = (cands) => {
    for (const c of cands) {
      const i = header.indexOf(c);
      if (i >= 0) return i;
    }
    return -1;
  };
  const cId = ARG["id-col"] ? header.indexOf(String(ARG["id-col"])) : pick(["设备编号", "点位编号", "编号", "id"]);
  const cName = ARG["name-col"] ? header.indexOf(String(ARG["name-col"])) : pick(["名称", "设备名称", "点位名称"]);
  const cFloor = ARG["floor-col"] ? header.indexOf(String(ARG["floor-col"])) : pick(["楼层", "floor"]);
  const cX = ARG["x-col"] ? header.indexOf(String(ARG["x-col"])) : pick(["X", "X坐标", "cadX", "x"]);
  const cY = ARG["y-col"] ? header.indexOf(String(ARG["y-col"])) : pick(["Y", "Y坐标", "cadY", "y"]);
  if (cX < 0 || cY < 0) {
    console.error(`点位表找不到坐标列（表头: ${header.join(", ")}）。用 --x-col / --y-col 指定。`);
    process.exit(1);
  }

  assignments = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const x = Number(String(r[cX] ?? "").trim());
    const y = Number(String(r[cY] ?? "").trim());
    const id = cId >= 0 ? String(r[cId] ?? "").trim() : "";
    const name = cName >= 0 ? String(r[cName] ?? "").trim() : "";
    const floor = cFloor >= 0 ? String(r[cFloor] ?? "").trim() : "";
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      assignments.push({ row: i + 1, id, name, floor, x: null, y: null, status: "坐标缺失", roomIndex: null, clearanceMm: null, nearestRoomIndex: null, nearestDistanceMm: null });
      continue;
    }
    const hits = [];
    for (const room of result.rooms) {
      const inside = g.pointInPolygon(x, y, room.polygon);
      const onHole = (room.holes || []).some((h) => g.pointInPolygon(x, y, h));
      if (inside && !onHole) hits.push(room);
    }
    let nearest = null;
    let nearestD = Infinity;
    for (const room of result.rooms) {
      const d = g.distToPolygonBoundary(x, y, room.polygon);
      if (d < nearestD) {
        nearestD = d;
        nearest = room;
      }
    }
    let status;
    let roomIndex = null;
    let clearanceMm = null;
    if (hits.length === 1) {
      const d = g.distToPolygonBoundary(x, y, hits[0].polygon);
      clearanceMm = Number(d.toFixed(1));
      roomIndex = hits[0].index;
      status = d <= boundaryTol ? "落在边界容差内待确认" : "唯一落入";
    } else if (hits.length > 1) {
      status = "同时落入多个空间待确认";
    } else {
      status = "未落入任何空间";
    }
    assignments.push({
      row: i + 1,
      id,
      name,
      floor,
      x,
      y,
      status,
      roomIndex,
      roomAreaM2: roomIndex != null ? result.rooms[roomIndex].areaM2 : null,
      clearanceMm,
      hitCount: hits.length,
      hitRoomIndexes: hits.map((h) => h.index),
      nearestRoomIndex: nearest ? nearest.index : null,
      nearestDistanceMm: nearest ? Number(nearestD.toFixed(1)) : null,
    });
  }
}

// ---------- 输出 ----------
const summary = {
  source: ARG.dxf || ARG.segments,
  layerInfo,
  params: opts,
  boundaryTolMm: boundaryTol,
  stats: result.stats,
  insertWarning,
  rooms: result.rooms,
  bridges: result.bridges,
  assignments,
};

if (ARG.out) {
  fs.writeFileSync(ARG.out, JSON.stringify(summary, null, 2), "utf8");
}
if (ARG["assign-out"] && assignments) {
  const rows = [["序号", "设备编号", "名称", "楼层", "X", "Y", "落区状态", "空间序号", "空间面积㎡", "净空mm", "命中空间数", "最近空间", "最近距离mm"]];
  for (const a of assignments) {
    rows.push([
      a.row,
      a.id,
      a.name,
      a.floor,
      a.x,
      a.y,
      a.status,
      a.roomIndex,
      a.roomAreaM2,
      a.clearanceMm,
      a.hitCount,
      a.nearestRoomIndex,
      a.nearestDistanceMm,
    ]);
  }
  writeCsv(ARG["assign-out"], rows);
}

if (ARG.json) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

console.log(`来源: ${summary.source}`);
if (layerInfo) {
  console.log(`编码: ${layerInfo.encoding}   指定墙图层: ${layerInfo.usedLayers.join(", ")}`);
  console.log(`实际命中: ${layerInfo.matched.map((m) => `${m.layer}×${m.segments}`).join(", ") || "(无)"}`);
}
console.log(
  `参数: grid=${opts.gridSize}mm wallThickness=${opts.wallThickness}mm maxGap=${opts.maxGap}mm minArea=${opts.minAreaM2}㎡`
);
console.log(
  `统计: 输入线段 ${result.stats.inputSegments} → 桥接 ${result.stats.bridgeCount} 段 → 栅格 ${result.stats.gridW}×${result.stats.gridH} → 连通区域 ${result.stats.components} → 封闭房间 ${result.stats.rooms}（丢弃小/无法成环 ${result.stats.droppedSmallOrUntraceable}）`
);
if (insertWarning) console.log(`[!] ${insertWarning}`);

console.log("\n房间（按面积降序，最多列 30 个）:");
for (const r of result.rooms.slice(0, 30)) {
  const sp = r.safetyPoint ? `安全点(${r.safetyPoint.x.toFixed(0)}, ${r.safetyPoint.y.toFixed(0)}) 净空${r.safetyPoint.clearanceMm.toFixed(0)}mm` : "无安全点";
  console.log(`  #${String(r.index).padStart(3)} ${String(r.areaM2).padStart(7)}㎡  ${sp}  ${r.simple ? "" : "[多边形自交]"}`);
}
if (result.rooms.length > 30) console.log(`  ...（其余 ${result.rooms.length - 30} 个见 --out 的 JSON）`);

if (result.bridges.length) {
  console.log(`\n桥接缺口（门窗洞被补成虚拟闭合线的位置，必须逐条确认）:`);
  for (const b of result.bridges.slice(0, 15)) {
    console.log(`  缺口 ${b.gap.toFixed(0)}mm  方向 ${b.angleDeg.toFixed(1)}°  (${b.x1.toFixed(0)},${b.y1.toFixed(0)})-(${b.x2.toFixed(0)},${b.y2.toFixed(0)})`);
  }
  if (result.bridges.length > 15) console.log(`  ...（其余 ${result.bridges.length - 15} 条见 --out 的 JSON）`);
}

if (assignments) {
  const byStatus = new Map();
  for (const a of assignments) byStatus.set(a.status, (byStatus.get(a.status) || 0) + 1);
  console.log("\n落区结果:");
  for (const [k, v] of [...byStatus.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
  const bad = assignments.filter((a) => a.status !== "唯一落入");
  for (const a of bad.slice(0, 15)) {
    console.log(`  [!] 行${a.row} ${a.name} ${a.id} → ${a.status}${a.nearestRoomIndex != null ? `（最近空间 #${a.nearestRoomIndex}，${a.nearestDistanceMm}mm）` : ""}`);
  }
  if (bad.length > 15) console.log(`  ...（其余 ${bad.length - 15} 条见 --assign-out）`);
}

if (ARG.out) console.log(`\n房间 JSON: ${ARG.out}`);
if (ARG["assign-out"] && assignments) console.log(`落区 CSV: ${ARG["assign-out"]}`);
console.log("\n提示: 结果只代表由给定墙线算出的封闭区域。图层语义、门窗是否算墙、块内墙线是否漏，都必须人工确认后才能作为归属证据。");
