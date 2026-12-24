#!/usr/bin/env node
/*
 * locate-by-table.js —— 表驱动设备定位（只处理清单里有的目标）
 *
 * 与 run-universal.js 的区别：
 *   run-universal 是"整层扫描"（把整层房间和设备都算出来）；
 *   本脚本是"清单驱动"：只处理清单里出现的设备名，逐个去图纸里找对应房间，
 *   再找该房间的门与门上的标识（EL/2EL），取标识位置作为点位。
 *
 * 为什么这样更对：
 *   1. 不需要整层房间全部闭合。实测整层房间识别常只覆盖一部分（墙体缺口、详图干扰），
 *      但清单里那几个房间通常是有墙闭合的，按需定位不受整层覆盖率影响。
 *   2. 门上的 EL/2EL 标识就是取点位置（用户口径），比门锁块几何中心更权威且可核对：
 *      实测 EL 距单门锁块中心 58mm、2EL 距双锁块中心 81mm，配对唯一。
 *
 * 用法:
 *   node locate-by-table.js --table <三方表.xlsx> [--name-col 三方设备名称] [--filter "^13F"] \
 *     --dxf <plain.dxf> --wall-layers "..." [--expand-blocks] [--exclude-blocks "..."] \
 *     (--frame "minx,miny,maxx,maxy" | --frame-block CAPOL_FRAM_A0) --scale 100 \
 *     [--room-layers "A_TEXT_ROOM"] [--text-from-blocks] \
 *     [--marker-regex "^(EL|2EL)$"] [--marker-max 6000] [--rooms <rooms.json>] \
 *     [--strip "..." ] [--alias "一体化清洁间=一体化清洗间"] \
 *     [--lock-blocks "单门电控锁,电控锁"] [--marker-lock-max 500] \
 *     [--mj-lock-max 4000] [--mj-lock-gate 1500] [--door-room-max 6000] \
 *     [--mj-map-file <对照表.json>] [--mj-regex "^MJ-13F-\d+$"] [--mj-layers "施工图编号"] \
 *     [--mj-confirm-file <人工确认表.csv>] [--mj-judge-file <断案表.csv>] \
 *     --outdir <项目根目录> [--tag 13F] [--kind 门禁] [--json]
 *
 * 方法（v1.2.0起）：MJ 编号一律从**本层图纸**自发现，流程是
 *   清单行 → 房间（含 X往Y/对面门双室解析）→ 房间文字与封闭空间 →
 *   空间边界附近的门（门锁块）→ 同一锁块上的门标识（EL/2EL）与 MJ 标签 → MJ 编号。
 * 门锁块是配对锚点：标识→锁是硬约束（EL↔单门锁约58mm、2EL↔双锁约81mm），
 * MJ 标签→锁做一对一分配并过距离闸门，同锁即同门。
 * --mj-map-file（如有）只做交叉核验，不做定案依据：与本层发现不一致时报冲突，
 * 以本层图纸为准。**禁止把别层的名称→MJ对照表直接复用到本层定案**
 * （13F 实测：MJ编号按层独立重排，跨层复用导致西区整串错位）。
 *
 * 输出结构（成果与过程分开，成果只一张表）：
 *   <outdir>/最终成果/<tag>_<kind>点位表.csv    ← 唯一成果
 *   <outdir>/过程文件/<tag>/定位明细.csv、定位报告.json
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const LIB = path.join(__dirname, "lib");
const g = require(path.join(LIB, "geometry.js"));
const rd = require(path.join(LIB, "room-detect.js"));
const coord = require(path.join(LIB, "coord.js"));
const xl = require(path.join(LIB, "xlsx.js"));
const { extractSegments } = require(path.join(LIB, "dxf-lines.js"));
const { parseBlocks, segmentsFromInserts, textsFromInserts, insertGeometry } = require(path.join(LIB, "dxf-blocks.js"));
const { extractTexts } = require(path.join(LIB, "dxf-text.js"));
const { assignOneToOne } = require(path.join(LIB, "assign.js"));
const { deriveFinalUploadStatus, makeGateReasons, makeReasonCodes } = require(path.join(LIB, "review-contract.js"));

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) continue;
    const n = k.slice(2);
    const v = argv[i + 1];
    if (v !== undefined && !v.startsWith("--")) {
      a[n] = v;
      i++;
    } else a[n] = true;
  }
  return a;
}
const ARG = parseArgs(process.argv.slice(2));
const list = (v) => (v && v !== true ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : []);
const strArg = (n) => (ARG[n] && ARG[n] !== true ? String(ARG[n]) : null);
const numArg = (n, d) => (ARG[n] != null && ARG[n] !== true ? Number(ARG[n]) : d);

if (!ARG.table || !ARG.dxf) {
  console.error('用法: node locate-by-table.js --table <三方表.xlsx> --dxf <plain.dxf> --wall-layers "..." --frame ... --scale ... [--outdir 目录]');
  process.exit(2);
}

const notes = [];

function readTable(file) {
  if (/\.xlsx$/i.test(file)) {
    const wb = xl.readWorkbook(file);
    const sheet = xl.readSheet(wb, wb.sheets[0].name);
    const hm = xl.headerMap(sheet, wb, numArg("header", 1));
    const nameCol = strArg("name-col") || hm.columns.map((c) => c.name).find((n) => /名称|name/i.test(n));
    if (!nameCol || !hm.byName.has(nameCol)) {
      throw new Error(`表里找不到名称列（表头: ${hm.columns.map((c) => c.name).join(", ")}）`);
    }
    const c = hm.byName.get(nameCol);
    const out = [];
    for (let r = numArg("header", 1); r < sheet.rows.size; r++) {
      const cells = sheet.rows.get(r);
      if (!cells) continue;
      const cell = cells.get(c);
      const v = cell ? xl.cellText(cell, wb.sharedStrings).trim() : "";
      if (v) out.push({ row: r + 1, name: v });
    }
    return out;
  }
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(",").map((s) => s.trim());
  const ci = head.findIndex((h) => /名称|name/i.test(h));
  const idx = ci >= 0 ? ci : 0;
  return lines
    .slice(1)
    .map((l, i) => ({ row: i + 2, name: l.split(",")[idx].trim() }))
    .filter((r) => r.name);
}

const filterRe = strArg("filter") ? new RegExp(String(ARG.filter)) : null;
let rows = readTable(strArg("table"));
if (filterRe) rows = rows.filter((r) => filterRe.test(r.name));
if (!rows.length) {
  console.error("清单筛选后没有行，检查 --filter");
  process.exit(1);
}

/*
 * 去前缀/后缀。两条实测教训：
 *   1) 必须去掉楼层前缀（13F…），否则别名全部失效；
 *   2) 后缀必须**长词优先**。"门$" 若排在 "通道门$" 之前，会先把 "…旁通道门" 啃成 "…旁通道"，
 *      长后缀再也匹配不上，房间名就废了。这里按模式长度从长到短排序。
 */
const stripRes = (strArg("strip") || "^\\d+F|^[Bb]\\d+F|旁通道门$|通道门$|左侧门$|右侧门$|对面门$|人脸门禁$|_门_\\d+$|门$|入口$")
  .split("|")
  .map((s) => new RegExp(s))
  .sort((a, b) => b.source.length - a.source.length);
const aliasMap = new Map();
for (const a of list(ARG.alias)) {
  const [k, v] = a.split("=");
  if (k && v) aliasMap.set(k.trim(), v.trim());
}
function roomOf(devName) {
  let s = String(devName).trim();
  for (const re of stripRes) s = s.replace(re, "");
  s = s.replace(/\s+/g, "");
  return aliasMap.get(s) || s;
}
/*
 * 表格侧原文名，**只去楼层前缀**（如 13F），保留"旁通道门/左侧门/入口"等后缀。
 *
 * 为什么不能连后缀一起去：
 *   "一体化清洁间旁通道门" 去掉 "旁通道门" 会得到 "一体化清洁间"（"旁"字被当作后缀吃掉），
 *   于是它与 mj=2 的 "一体化清洁间" 撞名 —— 实测导致 MJ-13F-2 无人认领、MJ-13F-3 被两行占用。
 * 后缀是区分"房间本体"与"房间旁边那扇门"的关键，查对照表时必须保留。
 */
function roomRaw(devName) {
  return String(devName)
    .trim()
    .replace(/^\d+F/i, "")
    .replace(/^[Bb]\d+F/, "")
    .replace(/\s+/g, "");
}

const buf = fs.readFileSync(strArg("dxf"));
const parsed = parseBlocks(buf);
const roomLayers = list(ARG["room-layers"]);
const roomTexts = [];
for (const t of extractTexts(buf, { layers: roomLayers.length ? roomLayers : null }).texts) {
  const p = t.centerMode === "estimated-width" ? t.center : t.insertPoint;
  roomTexts.push({ content: String(t.content).trim(), x: p.x, y: p.y, from: "ENTITIES" });
}
if (ARG["text-from-blocks"]) {
  for (const t of textsFromInserts(parsed, { layers: roomLayers.length ? roomLayers : null, excludeBlocks: list(ARG["exclude-blocks"]) }).texts) {
    roomTexts.push({ content: String(t.content).trim(), x: t.x, y: t.y, from: "BLOCKS" });
  }
}
if (!roomTexts.length) {
  console.error("图纸里没读到任何房间名文字，检查 --room-layers");
  process.exit(1);
}

const markerRe = strArg("marker-regex") ? new RegExp(String(ARG["marker-regex"])) : /^(EL|2EL)$/;
const markerLayers = list(ARG["marker-layers"]);
const markers = [];
for (const t of extractTexts(buf, { layers: markerLayers.length ? markerLayers : null }).texts) {
  const c = String(t.content).trim();
  if (markerRe.test(c)) markers.push({ text: c, x: t.insertPoint.x, y: t.insertPoint.y, from: "ENTITIES" });
}
for (const t of textsFromInserts(parsed, { layers: markerLayers.length ? markerLayers : null, excludeBlocks: list(ARG["exclude-blocks"]) }).texts) {
  const c = String(t.content).trim();
  if (markerRe.test(c)) markers.push({ text: c, x: t.x, y: t.y, from: "BLOCKS" });
}
/* 去重：同一文字在 ENTITIES 与 BLOCKS 各出一遍时只留一个（50mm内同文即同一标注）。
 * 不去重会导致"编号重复/标识被抢"的假阳性（6F 实测 MJ 11个被数成22个）。 */
{
  const seenMk = new Set();
  const umk = [];
  for (const m of markers) {
    const k = `${m.text}@${Math.round(m.x / 50)},${Math.round(m.y / 50)}`;
    if (!seenMk.has(k)) {
      seenMk.add(k);
      umk.push(m);
    }
  }
  if (umk.length !== markers.length) notes.push(`门标识去重：${markers.length}→${umk.length}`);
  markers.length = 0;
  markers.push(...umk);
}
if (!markers.length) notes.push(`没找到门标识（--marker-regex ${markerRe}）：点位无法按"门上标识"取，需要确认标识写法。`);

let rooms = [];
if (strArg("rooms") && fs.existsSync(strArg("rooms"))) {
  rooms = JSON.parse(fs.readFileSync(strArg("rooms"), "utf8")).rooms || [];
  notes.push(`复用已有房间结果（${rooms.length} 个）：${strArg("rooms")}`);
} else {
  const wallLayers = list(ARG["wall-layers"]);
  if (!wallLayers.length) {
    console.error("缺少 --wall-layers（或提供 --rooms 复用已有房间结果）");
    process.exit(1);
  }
  const wallRes = extractSegments(buf, { layers: wallLayers });
  if (ARG["expand-blocks"]) {
    const exp = segmentsFromInserts(parsed, { layers: wallLayers, excludeBlocks: list(ARG["exclude-blocks"]) });
    wallRes.segments = wallRes.segments.concat(exp.segments);
  }
  rooms = rd.detectRooms(wallRes.segments, {
    gridSize: numArg("grid", 25),
    wallThickness: numArg("wall-thickness", 250),
    maxGap: numArg("max-gap", 3000),
    minAreaM2: numArg("min-area", 2),
  }).rooms;
}

/*
 * ---------- 门（锁块）：MJ 标签与门标识的共同锚点 ----------
 *
 * 为什么不用"MJ 标签 ↔ 门标识"直接距离配对：
 *   两者都是设计师随手放的标注文字，MJ 标签到标识距离实测 153~2300mm，
 *   而走廊门间距仅 1~2m —— 密集区纯距离配对等于猜
 *   （13F 实测 MJ-10/MJ-11 共抢同一标识，全局最优反而配错）。
 * 锚点是门锁块：EL ↔ 单门锁块中心恒定约 58mm、2EL ↔ 双锁块中心恒定约 81mm
 * （已交叉验证：EL 到最近双锁 1823mm 起，2EL 到最近单锁 1891mm 起，配对唯一），
 * 标识 → 锁是硬约束；MJ 标签 → 锁再做一对一分配并过距离闸门；同锁即同门。
 */
const lockFilters = list(ARG["lock-blocks"]);
const locks = [];
for (const ins of parsed.inserts) {
  if (!/电控锁|门锁/.test(String(ins.name))) continue;
  if (lockFilters.length && !lockFilters.some((f) => String(ins.name).includes(f))) continue;
  const geo = insertGeometry(ins, parsed.blocks, {});
  const cx = geo.bbox ? (geo.bbox.minx + geo.bbox.maxx) / 2 : ins.x;
  const cy = geo.bbox ? (geo.bbox.miny + geo.bbox.maxy) / 2 : ins.y;
  locks.push({ name: String(ins.name), kind: /双锁/.test(String(ins.name)) ? "double" : "single", x: cx, y: cy });
}
notes.push(
  `门锁块 ${locks.length} 个（单门 ${locks.filter((l) => l.kind === "single").length} / 双锁 ${locks.filter((l) => l.kind === "double").length}）`
);

/* 门标识 → 锁（一对一，硬约束：类型必须对，距离必须近） */
const markerLockMax = numArg("marker-lock-max", 500);
const markerDoor = new Map(); // markerIdx -> { lock, dist, kindOk }
const lockMarker = new Map(); // lockIdx -> markerIdx（仅 kindOk 的）
if (locks.length && markers.length) {
  const md = assignOneToOne(
    markers,
    locks,
    (m, e) => Math.hypot(m.x - e.x, m.y - e.y),
    { maxDist: markerLockMax }
  );
  for (const [i, j] of md.map.entries()) {
    const d = Math.hypot(markers[i].x - locks[j].x, markers[i].y - locks[j].y);
    const exp = markers[i].text === "2EL" ? "double" : "single";
    const kindOk = locks[j].kind === exp;
    markerDoor.set(i, { lock: j, dist: Number(d.toFixed(0)), kindOk });
    // 类型名按层而异（如2F"双门电控锁"实为双门）：距离闸（默认500mm）已足够排除误配，
    // 类型不符只告警、不断连，否则整层门全丢。13F/12F配对全kindOk，不受影响。
    if (!lockMarker.has(j)) lockMarker.set(j, i);
  }
  const kindBad = [...markerDoor.entries()].filter(([, v]) => !v.kindOk);
  const unpairedMk = markers.map((_, i) => i).filter((i) => !markerDoor.has(i));
  notes.push(`门标识→锁：已配对 ${markerDoor.size}/${markers.length}（类型不符 ${kindBad.length}，未配对 ${unpairedMk.length}）`);
  for (const [i, v] of kindBad) {
    notes.push(`类型不符：标识 ${markers[i].text}@(${markers[i].x.toFixed(0)},${markers[i].y.toFixed(0)}) 落在${locks[v.lock].kind === "double" ? "双" : "单"}门锁 ${locks[v.lock].name} 上（距 ${v.dist}mm），需人工确认`);
  }
} else {
  notes.push(`门锁块 ${locks.length} 个、门标识 ${markers.length} 个：数量不足，无法做锁块锚定，回退到旧距离配对（结果全部标须复核）`);
}

let frame = null;
if (strArg("frame")) {
  const v = String(ARG.frame).split(",").map(Number);
  frame = coord.normalizeFrame({ minx: v[0], miny: v[1], maxx: v[2], maxy: v[3] });
} else if (strArg("frame-block")) {
  const ins = parsed.inserts.filter((i) => String(i.name).includes(strArg("frame-block")));
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const i of ins) {
    const geo = insertGeometry(i, parsed.blocks, {});
    if (!geo.bbox) continue;
    minx = Math.min(minx, geo.bbox.minx);
    miny = Math.min(miny, geo.bbox.miny);
    maxx = Math.max(maxx, geo.bbox.maxx);
    maxy = Math.max(maxy, geo.bbox.maxy);
  }
  if (Number.isFinite(minx)) frame = coord.normalizeFrame({ minx, miny, maxx, maxy });
}
const scale = numArg("scale", null);
const decimals = numArg("decimals", 3);

const markerMax = numArg("marker-max", 6000);
const out = [];
for (const r of rows) {
  const roomName = roomOf(r.name);
  const roomNameRaw = roomRaw(r.name);
  const rec = {
    row: r.row,
    device: r.name,
    room: roomName,
    roomRaw: roomNameRaw,
    status: "",
    roomNameText: null,
    roomIndex: null,
    roomAreaM2: null,
    marker: null,
    markerDist: null,
    markerSource: null,
    markerAmbiguous: false,
    markerCandidates: "",
    X: "",
    Y: "",
  };

  let hits = roomTexts.filter((t) => t.content === roomName);
  let how = "精确";
  if (!hits.length) {
    hits = roomTexts.filter((t) => t.content.includes(roomName) || roomName.includes(t.content));
    how = "包含";
  }
  if (!hits.length) {
    rec.status = "图纸里找不到该房间名";
    out.push(rec);
    continue;
  }

  const rt = hits[0];
  rec.roomNameText = `${rt.content}@(${rt.x.toFixed(0)},${rt.y.toFixed(0)})[${how}]`;

  let room = null;
  let roomDist = null;
  for (const rm of rooms) {
    if (g.pointInPolygon(rt.x, rt.y, rm.polygon)) {
      room = rm;
      roomDist = 0;
      break;
    }
  }
  if (!room) {
    let bd = Infinity;
    for (const rm of rooms) {
      const d = g.distToPolygonBoundary(rt.x, rt.y, rm.polygon);
      if (d < bd) {
        bd = d;
        room = rm;
      }
    }
    if (room && bd < 3000) {
      roomDist = bd;
      rec.status = `房间名未落在检出空间内（用最近空间 #${room.index}，距 ${bd.toFixed(0)}mm）`;
    } else {
      room = null;
      rec.status = "未找到该房间的封闭空间";
    }
  }
  if (room) {
    rec.roomIndex = room.index;
    rec.roomAreaM2 = room.areaM2;
  }

  const cand = [];
  for (const m of markers) {
    const d = room ? g.distToPolygonBoundary(m.x, m.y, room.polygon) : Math.hypot(m.x - rt.x, m.y - rt.y);
    if (d <= markerMax) cand.push({ m, d });
  }
  cand.sort((a, b) => a.d - b.d);
  if (!cand.length) {
    rec.status = rec.status || "该房间附近没有门标识";
    out.push(rec);
    continue;
  }
  rec.markerSource = room ? "距空间边界" : "距房间名";
  rec.markerCandidates = cand.slice(0, 4).map((c) => `${c.m.text}@(${c.m.x.toFixed(0)},${c.m.y.toFixed(0)})d=${c.d.toFixed(0)}`).join(" | ");
  rec._cand = cand;
  out.push(rec);
}

/*
 * 门标识分配：**由门标识反查所属房间**，再按房间分组配对。
 *
 * 为什么不直接用"房间找最近门标识"：
 *   一个房间可能有多扇门（护士站、电梯厅、走道侧房间），"最近"会把同一扇门分给多行，
 *   而另一扇门没人用。实测 12F：主任办公室 2 号门、处置室、西电梯厅几行就是被这样分错的。
 *
 * 正确顺序（与人工判读一致）：
 *   ① 每个门标识 → 反查它离哪个房间边界最近 → 该标识属于这个房间；
 *   ② 按房间把标识分组；
 *   ③ 表格里同一个房间的若干行 → 与这个房间的若干个标识配对；
 *   数量不等时如实报告，不硬凑。
 */
/*
 * ---------- MJ 标签 → 锁（一对一 + 距离闸门，同锁即同门） ----------
 *
 * MJ 标签同样是随手放的标注：13F 实测标签到门标识 153~2300mm，
 * 标签到锁距离超 1500mm 的一律不自动定案（MJ-13F-26 距门 2300mm 就是一例）。
 * 跨层复用名称→MJ对照表定案在此版本起**废止**：13F 实测编号按层独立重排
 * （MJ-13F-16 恰在 MJ-12F-11 的门位上），旧对照表只能做交叉核验。
 */
const mjRe = strArg("mj-regex") ? new RegExp(String(ARG["mj-regex"])) : /^MJ-([A-Za-z0-9]+)-(\d+)$/;
const mjLayers = list(ARG["mj-layers"]);
/*
 * 取编号数字。--mj-regex 由用户提供时通常**没有捕获组**（如 ^MJ-13F-\d+$），
 * 直接读 m[2] 会得到 undefined -> NaN，"按编号找标签"就全部失败（实测踩过）。
 * 所以：优先用捕获组，没有就退回"取末尾数字"。
 */
const mjNumOf = (text, match) => {
  if (match && match[2] != null && Number.isFinite(Number(match[2]))) return Number(match[2]);
  const tail = /(\d+)\s*$/.exec(String(text));
  return tail ? Number(tail[1]) : NaN;
};
const mjs = [];
for (const t of extractTexts(buf, { layers: mjLayers.length ? mjLayers : null }).texts) {
  const c = String(t.content).trim();
  const m = mjRe.exec(c);
  if (m) mjs.push({ text: c, num: mjNumOf(c, m), x: t.insertPoint.x, y: t.insertPoint.y });
}
for (const t of textsFromInserts(parsed, { layers: mjLayers.length ? mjLayers : null, excludeBlocks: list(ARG["exclude-blocks"]) }).texts) {
  const c = String(t.content).trim();
  const m = mjRe.exec(c);
  if (m) mjs.push({ text: c, num: mjNumOf(c, m), x: t.x, y: t.y });
}
/* MJ 标签同样去重。MJ 编号按用户口径每层唯一（一个编号只对应一台设备），
 * 同一编号出现两次必是同一标注被画了两遍（ENTITIES 一遍 + 块内一遍，坐标还不一样，
 * 6F 实测），只留离锁最近的那一个（另一个是图例/远处副本）；否则副本会抢占别的门
 * （全局配对按距离贪心，副本专偷邻门）。
 * 注意：门标识 EL/2EL 是多门复用的，不能按文本去重（仍按"文本+坐标"去重）。 */
{
  const byText = new Map();
  for (const m of mjs) {
    const l = byText.get(m.text) || [];
    l.push(m);
    byText.set(m.text, l);
  }
  const umj = [];
  for (const [, arr] of byText) {
    if (arr.length === 1 || !locks.length) {
      umj.push(arr[0]);
      continue;
    }
    let best = arr[0];
    let bd = Infinity;
    for (const m of arr) {
      let b = Infinity;
      for (const lk of locks) {
        const d = Math.hypot(m.x - lk.x, m.y - lk.y);
        if (d < b) b = d;
      }
      if (b < bd) {
        bd = b;
        best = m;
      }
    }
    umj.push(best);
  }
  if (umj.length !== mjs.length) notes.push(`MJ编号去重：${mjs.length}→${umj.length}（同号多画，留离锁最近的）`);
  mjs.length = 0;
  mjs.push(...umj);
}
notes.push(`图纸里 MJ 编号 ${mjs.length} 个`);

/* MJ 标签 → 锁：一对一分配；过闸门的才算"同门"，其余只当候选 */
const mjLockMax = numArg("mj-lock-max", 4000);
const mjLockGate = numArg("mj-lock-gate", 1500);
const mjDoor = new Map(); // mjIdx -> { lock, dist, ok }
const lockMJ = new Map(); // lockIdx -> mjIdx（首个，不论是否过闸门）
if (locks.length && mjs.length) {
  const mjAssign = assignOneToOne(
    mjs,
    locks,
    (m, e) => Math.hypot(m.x - e.x, m.y - e.y),
    { maxDist: mjLockMax }
  );
  for (const [i, j] of mjAssign.map.entries()) {
    const d = Math.hypot(mjs[i].x - locks[j].x, mjs[i].y - locks[j].y);
    mjDoor.set(i, { lock: j, dist: Number(d.toFixed(0)), ok: d <= mjLockGate });
    if (!lockMJ.has(j)) lockMJ.set(j, i);
  }
  const overGate = [...mjDoor.entries()].filter(([, v]) => !v.ok);
  const unpairedMj = mjs.map((_, i) => i).filter((i) => !mjDoor.has(i));
  notes.push(`MJ标签→锁：已分配 ${mjDoor.size}/${mjs.length}，过闸门（≤${mjLockGate}mm）${mjDoor.size - overGate.length}，超闸门 ${overGate.length}（只当候选），未分配 ${unpairedMj.length}`);
  for (const [i, v] of overGate) {
    notes.push(`MJ标签超闸门：${mjs[i].text}@(${mjs[i].x.toFixed(0)},${mjs[i].y.toFixed(0)}) 距最近锁 ${v.dist}mm，相关行不自动定案`);
  }
} else if (mjs.length && markers.length) {
  /* 兜底：图纸无锁块可锚定时，保留旧"MJ↔标识直接配对"，但结果全部标须复核 */
  const mjAssign = assignOneToOne(
    mjs,
    markers,
    (m, e) => Math.hypot(m.x - e.x, m.y - e.y),
    { maxDist: numArg("mj-marker-max", 4000) }
  );
  for (const [i, j] of mjAssign.map.entries()) {
    mjDoor.set(i, { legacyMarker: j, dist: Number(Math.hypot(mjs[i].x - markers[j].x, mjs[i].y - markers[j].y).toFixed(0)), ok: false, legacy: true });
  }
  notes.push(`无锁块锚定：MJ↔标识旧距离配对 ${mjAssign.map.size} 对，全部须人工复核`);
}

/*
 * 名称 → MJ 编号映射（v1.2.0 起只做交叉核验，不做定案依据）。
 *
 * 用户口径仍然成立：MJ 编号是设备的**唯一标识**，一个编号只对应一台设备，
 * 重复即计算错误。但 13F 实测推翻了"编号按名称固定、跨层一致"：
 * MJ-13F-16 恰好站在 MJ-12F-11 的门位上 —— 编号是按层独立编的。
 * 所以别层的对照表只能提示候选、核验冲突，定案必须走下面的本层自发现。
 *
 * 两种给法（仅核验用）：
 *   --mj-map "护士站往办公室通道门=10,西电梯厅往办公室通道门=11"
 *   --mj-map-file <名称→编号.json|csv>
 */
const mjMap = new Map();
const mapFile = strArg("mj-map-file");
if (mapFile && fs.existsSync(mapFile)) {
  const txt = fs.readFileSync(mapFile, "utf8").replace(/^\uFEFF/, "");
  if (/^\s*[{[]/.test(txt)) {
    const j = JSON.parse(txt);
    // 支持三种形状：数组 [{name,mj}]、{name: mj}、{entries:[{name,mj,同义:[]}]}
    const entries = Array.isArray(j)
      ? j
      : Array.isArray(j.entries)
        ? j.entries
        : Object.entries(j)
            .filter(([k]) => !k.startsWith("_"))
            .map(([k, v]) => ({ name: k, mj: v }));
    for (const e of entries) {
      // 对照表的键与 roomRaw 同口径：只去楼层前缀，保留后缀
      const kk = String(e.name ?? e.名称 ?? "")
        .trim()
        .replace(/^\d+F/i, "")
        .replace(/^[Bb]\d+F/, "")
        .replace(/[_\s]/g, "");
      const v = Number(e.mj ?? e.编号 ?? e.MJ);
      if (!kk || !Number.isFinite(v)) continue;
      mjMap.set(kk, v);
      // 同义词（项目里的错字/异写）指向同一个编号
      for (const a of e.同义 || e.aliases || []) {
        const ak = String(a)
          .trim()
          .replace(/^\d+F/i, "")
          .replace(/^[Bb]\d+F/, "")
          .replace(/[_\s]/g, "");
        if (ak) mjMap.set(ak, v);
      }
    }
  } else {
    for (const line of txt.split(/\r?\n/).filter(Boolean)) {
      if (/^\s*(名称|name)/i.test(line)) continue;
      const [k, v] = line.split(",");
      if (!k || v == null) continue;
      const n = Number(String(v).trim());
      if (Number.isFinite(n)) mjMap.set(String(k).trim().replace(/[_\s]/g, ""), n);
    }
  }
  notes.push(`名称→MJ编号表: ${mapFile}（${mjMap.size} 条）`);
}
for (const a of list(ARG["mj-map"])) {
  const [k, v] = a.split("=");
  if (!k || v == null) continue;
  mjMap.set(k.trim().replace(/[_\s]/g, ""), Number(v));
}

if (mjMap.size) {
  notes.push(`名称→MJ编号表仅作交叉核验（${mjMap.size} 条），不定案；跨层复用定案已在 v1.2.0 废止`);
}

function findRoomText(name) {
  const key = aliasMap.get(name) || name;
  let hits = roomTexts.filter((t) => t.content === key).map((t) => ({ text: t, how: "精确" }));
  if (!hits.length) {
    hits = roomTexts.filter((t) => t.content.includes(key) || key.includes(t.content)).map((t) => ({ text: t, how: "包含" }));
  }
  // 同名多处时（如多个"电梯厅"、"办公室"），按文字长度接近度排序，逐个都试，
  // 由"双侧同时贴门"联合决定用哪一处 —— 禁止只取第一处就定案
  hits.sort((a, b) => Math.abs(a.text.content.length - key.length) - Math.abs(b.text.content.length - key.length));
  return hits.slice(0, 8).map((h) => {
    let room = null;
    for (const rm of rooms) {
      if (g.pointInPolygon(h.text.x, h.text.y, rm.polygon)) {
        room = rm;
        break;
      }
    }
    return { text: h.text, how: h.how, room };
  });
}
function distToRoomTarget(lk, h) {
  if (h.room) return g.distToPolygonBoundary(lk.x, lk.y, h.room.polygon);
  return Math.hypot(lk.x - h.text.x, lk.y - h.text.y);
}

/*
 * 门名拆成房间部件。"X往Y通道门"指 X 与 Y 之间的走廊门（双室约束）；
 * "X对面门/左侧门/右侧门"指 X 旁边的门（以 X 房间约束）；
 * 其余按房间本体门处理。后缀按长词优先剥离。
 */
const DOOR_STRIP = ["旁通道门", "通道门", "对面门", "左侧门", "右侧门", "人脸门禁", "入口", "门"];
function splitDoorName(raw) {
  let core = String(raw);
  const dm = /_门_\d+$/.exec(core);
  if (dm) core = core.slice(0, -dm[0].length);
  for (const s of DOOR_STRIP) {
    if (core.endsWith(s) && core.length > s.length) {
      const head = core.slice(0, -s.length);
      if (head.includes("往")) {
        const parts = head.split("往").map((x) => x.trim()).filter(Boolean);
        if (parts.length >= 2) return { kind: "X往Y", parts };
      }
      return { kind: s === "门" || s === "入口" ? "房间门" : "旁门", parts: [head] };
    }
  }
  if (core.includes("往")) {
    const parts = core.split("往").map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 2) return { kind: "X往Y", parts };
  }
  return { kind: "房间门", parts: [core] };
}

/*
 * ---------- 门归属独占制：每扇门（锁块）只属于一个房间 ----------
 *
 * 字 + 封闭空间 + EL标识三者咬合，给出唯一归属（13F 实测）：
 *   O1 入室：锁点落在某个封闭空间内 → 归它（如 MJ-13F-4 的锁落在护士值班#8内）。
 *   O3 小房间独占门：面积≤ownSmallArea（默认10㎡）的房间，600mm内有且仅有一扇
 *       未认领锁、且该锁的最近房间就是它 → 归它（如 MJ-13F-8 的锁是库房#49唯一近门；
 *       MJ-13F-5 的锁贴被服库#34边界仅2mm）。最近房间不是它的一律不抢。
 *   O2 标签落室：MJ 标签落在某空间内、且锁距该空间边界≤ownLabelDist（默认1500mm）
 *       → 归它（如 MJ-13F-23 标签与锁都在治疗室#26；MJ-13F-14 在主任办公室#18）。
 *   O4 最近：以上都落空才取最近房间（如 MJ-13F-7 的锁离女更衣室#31仅197mm，
 *       与 MJ-13F-6→#30 联立最优，无冲突）。
 * 锁一旦被认领就排除，后序规则不再抢。无名空间（如#57走道）的门无人认领是正常的。
 */
const ownSmallArea = numArg("own-small-area", 10);
const ownSmallDist = numArg("own-small-dist", 600);
const ownLabelDist = numArg("own-label-dist", 1500);
const lockOwner = new Map(); // lockIdx -> rooms数组下标ri
const ownerDoors = new Map(); // rooms数组下标ri -> [lockIdx]
const claimLock = (li, ri) => {
  lockOwner.set(li, ri);
  const l = ownerDoors.get(ri) || [];
  l.push(li);
  ownerDoors.set(ri, l);
};
const lockNearest = locks.map((lk) => {
  let bi = -1;
  let bd = Infinity;
  rooms.forEach((rm, ri) => {
    const d = g.distToPolygonBoundary(lk.x, lk.y, rm.polygon);
    if (d < bd) {
      bd = d;
      bi = ri;
    }
  });
  return { room: bi, dist: bd };
});
if (locks.length && rooms.length) {
  // O1 入室
  locks.forEach((lk, li) => {
    if (lockOwner.has(li)) return;
    for (let ri = 0; ri < rooms.length; ri++) {
      if (g.pointInPolygon(lk.x, lk.y, rooms[ri].polygon)) {
        claimLock(li, ri);
        break;
      }
    }
  });
  // O3 小房间独占门（最近房间必须是它自己 + 范围内唯一）
  rooms.forEach((rm, ri) => {
    if (rm.areaM2 > ownSmallArea) return;
    const near = [];
    locks.forEach((lk, li) => {
      if (lockOwner.has(li)) return;
      if (g.distToPolygonBoundary(lk.x, lk.y, rm.polygon) <= ownSmallDist && lockNearest[li].room === ri) near.push(li);
    });
    if (near.length === 1) claimLock(near[0], ri);
  });
  // O2 标签落室
  mjs.forEach((mj, mi) => {
    if (!mjDoor.has(mi)) return;
    const ld = mjDoor.get(mi);
    if (ld.legacy) return;
    if (lockOwner.has(ld.lock)) return;
    for (let ri = 0; ri < rooms.length; ri++) {
      if (g.pointInPolygon(mj.x, mj.y, rooms[ri].polygon)) {
        if (g.distToPolygonBoundary(locks[ld.lock].x, locks[ld.lock].y, rooms[ri].polygon) <= ownLabelDist) {
          claimLock(ld.lock, ri);
        }
        break;
      }
    }
  });
  // O4 最近
  locks.forEach((lk, li) => {
    if (lockOwner.has(li)) return;
    claimLock(li, lockNearest[li].room);
  });
  notes.push(`门归属独占制：${locks.length} 扇门全部归属（O1入室/O3小房间/O2标签/O4最近逐出认领）`);
}

/*
 * ---------- 本层自发现：清单行 → 房间 → 门（锁块）→ MJ 标签 ----------
 *
 * 定案条件（缺一即待人工，不硬凑）：
 *   ① 房间部件在图纸里找得到文字（X往Y 要求两侧都找得到）；
 *   ② 候选门：带有效门标识、且锁位落在全部已知部件空间边界附近（--door-room-max）；
 *   ③ 候选门唯一，且该锁上配对的 MJ 标签过了距离闸门。
 * 对照表（mjMap）只核验：一致则加注佐证，不一致则报冲突、以本层图纸为准。
 */
const doorRoomMax = numArg("door-room-max", numArg("marker-max", 6000));
/* 自动定案的"近门"闸：只有唯一一扇门贴边（≤doorNear）才定案，其余只当候选。
 * 1200 的依据：自家门开在自家墙上（贴边通常 ≤500mm，含墙厚与栅格误差）；
 * 邻室门隔走廊，贴边一般 ≥1500mm。宁可把边界线上的行交给人工，不赌。 */
const doorNear = numArg("door-near", 1200);
/* 非门锁设备一律不自动取号：人脸门禁、控制器自带门等图上没有 EL/2EL 标识 */
const excludeDevRe = strArg("exclude-device-regex") ? new RegExp(String(ARG["exclude-device-regex"])) : /人脸门禁/;
const usedLocks = new Set();
let discovered = 0;
const conflicts = [];
if (locks.length) {
  for (const rec of out) {
    if (rec.marker) continue; // 已被其他路径定位的行不再参与
    if (excludeDevRe.test(rec.device)) {
      rec.mjSource = "设备类型排除";
      rec.doorNote = "非门锁设备，图上没有对应的 EL/2EL 门标识，不自动取号，待人工确认取点口径";
      rec.status = "待人工确认（非门锁设备，不自动取号）";
      continue;
    }
    const split = splitDoorName(rec.roomRaw);
    const partHits = split.parts.map((p) => ({ name: p, hits: findRoomText(p) }));
    const missing = partHits.filter((f) => !f.hits.length);
    const usable = partHits.filter((f) => f.hits.length);
    if (!usable.length) {
      rec.mjSource = "未发现";
      rec.doorNote = `房间部件在图纸里找不到：${missing.map((f) => f.name).join("、")}`;
      continue;
    }
    const sideNote = missing.length ? `（${missing.map((f) => f.name).join("、")}找不到，只用${usable.map((f) => f.name).join("、")}侧约束）` : "";
    const cand = [];
    locks.forEach((lk, li) => {
      if (usedLocks.has(li)) return;
      if (!lockMarker.has(li)) return; // 门上没有有效门标识
      if (!lockMJ.has(li)) return; // 门旁没有 MJ 标签
      // 每个已知侧取"最近命中体"距离，门到整行的距离取各侧最差值；
      // X往Y 的门必须同时贴两边，单侧贴边不算
      let worst = 0;
      const detail = [];
      for (const f of usable) {
        let best = Infinity;
        for (const h of f.hits) {
          const d = distToRoomTarget(lk, h);
          if (d < best) best = d;
        }
        worst = Math.max(worst, best);
        detail.push(`${f.name}:${best.toFixed(0)}`);
      }
      if (worst <= doorRoomMax) cand.push({ li, worst, detail: detail.join("+") });
    });
    cand.sort((a, b) => a.worst - b.worst);
    const near = cand.filter((c) => c.worst <= doorNear);
    const candText = (c) => {
      const mji = lockMJ.get(c.li);
      const mki = lockMarker.get(c.li);
      return `${mjs[mji].text}(锁距${mjDoor.get(mji).dist}mm,门贴边${c.worst.toFixed(0)}mm)+${markers[mki].text}`;
    };
    if (near.length === 1) {
      const li = near[0].li;
      const mji = lockMJ.get(li);
      const mkw = mjDoor.get(mji);
      if (!mkw.ok) {
        rec.mjSource = "多候选待确认";
        rec.doorNote = `最近门上 MJ 标签 ${mjs[mji].text} 距锁 ${mkw.dist}mm（超闸门 ${mjLockGate}mm）${sideNote}，需人工确认`;
        rec.status = "待人工确认（MJ标签超闸门）";
        continue;
      }
      const mki = lockMarker.get(li);
      usedLocks.add(li);
      rec.mj = mjs[mji].text;
      rec.mjDist = mkw.dist;
      rec.mjSource = "本层图纸自发现";
      rec.marker = markers[mki].text;
      rec.markerDist = Number(Math.hypot(markers[mki].x - mjs[mji].x, markers[mki].y - mjs[mji].y).toFixed(0));
      rec.markerSource = split.kind === "X往Y" ? "本层图纸:X往Y双室门(同锁块)" : "本层图纸:房间门(同锁块)";
      rec._picked = { x: markers[mki].x, y: markers[mki].y };
      rec.roomNameNote = rec.status || "";
      rec.status = "定位成功（本层图纸自发现）";
      rec.doorNote = `门 ${locks[li].name} @(${locks[li].x.toFixed(0)},${locks[li].y.toFixed(0)}) ${near[0].detail}${sideNote}`;
      rec._lockIdx = li;
      discovered++;
      continue;
    }
    rec.mjSource = near.length ? "多候选待确认" : "未发现";
    if (!near.length) {
      let extra = "";
      if (split.kind === "X往Y") {
        /* 联合约束失败时退化成单侧候选：帮人工把范围缩小到"X侧最近的门 / Y侧最近的门" */
        const perSide = usable.map((f) => {
          const ranked = [];
          locks.forEach((lk, li) => {
            if (usedLocks.has(li) || !lockMarker.has(li) || !lockMJ.has(li)) return;
            let b = Infinity;
            for (const h of f.hits) {
              const d = distToRoomTarget(lk, h);
              if (d < b) b = d;
            }
            if (b <= doorRoomMax) ranked.push({ li, b });
          });
          ranked.sort((a, b) => a.b - b.b);
          if (!ranked.length) return `${f.name}侧：${doorRoomMax}mm 内无带 MJ 标签的门`;
          return `${f.name}侧最近：` + ranked.slice(0, 3).map((r) => {
            const mji = lockMJ.get(r.li);
            const mki = lockMarker.get(r.li);
            return `${mjs[mji].text}+${markers[mki].text}（贴边${r.b.toFixed(0)}mm）`;
          }).join(" / ");
        });
        extra = `；单侧最近供人工：${perSide.join("；")}`;
      }
      const nearest = cand.slice(0, 3).map(candText).join(" | ") || "无";
      const anchorWarn = cand.length && cand[0].worst > 3000 ? "（最近 doors 也超 3m，房间文字可能不在实际房间内，以人工读图为准）" : "";
      rec.doorNote = `房间找到${sideNote}，但 ${doorNear}mm 内无唯一贴边门（${doorRoomMax}mm 内最近：${nearest}）${anchorWarn}${extra}，待人工`;
      if (!rec.status) rec.status = "待人工确认（本层未发现贴边门，见门注记）";
    } else {
      rec.doorNote = `同条件有 ${near.length} 扇贴边候选门${sideNote}：${near.map(candText).join(" | ")}，需人工指定`;
      rec.status = "待人工确认（同房间多扇候选门）";
    }
  }
  notes.push(`本层自发现定案 ${discovered}/${rows.length} 行`);
}

/*
 * ---------- 归属定案：房间 → 它独占的门 → 同锁 MJ（跑在近门制之后，捡它定不了的行） ----------
 *
 * 行→房间：房间名命中多个空间时，只认"有归属门"的那个；有归属门的恰好一个 → 定案；
 * 多个或零个 → 保持近门制的结果（不覆盖）。单房间行才走本路径。
 * 定案要求门带有效标识且 MJ 标签过闸门，且门未被占用。
 * 典型收敛：护士值班室→#8独占门MJ-4（#20无门）、女更衣室→#31独占门MJ-7、
 * 治疗室→#26独占门MJ-23、库房→#49独占门MJ-8（#8已有自家门L2）。
 */
let owned = 0;
if (locks.length) {
  for (const rec of out) {
    if (rec.marker) continue;
    if (excludeDevRe.test(rec.device)) continue;
    const split = splitDoorName(rec.roomRaw);
    if (split.kind === "X往Y" || split.parts.length !== 1) continue;
    const hits = findRoomText(split.parts[0]).filter((h) => h.room);
    if (!hits.length) continue;
    const withDoors = [];
    const seen = new Set();
    for (const h of hits) {
      const ri = rooms.indexOf(h.room);
      if (seen.has(ri)) continue;
      seen.add(ri);
      const doors = (ownerDoors.get(ri) || []).filter((li) => lockMarker.has(li) && lockMJ.has(li) && mjDoor.get(lockMJ.get(li)).ok && !usedLocks.has(li));
      if (doors.length) withDoors.push({ ri, doors, how: h.how });
    }
    if (withDoors.length !== 1) continue;
    if (withDoors[0].doors.length !== 1) continue;
    const li = withDoors[0].doors[0];
    const mji = lockMJ.get(li);
    const mki = lockMarker.get(li);
    usedLocks.add(li);
    rec.mj = mjs[mji].text;
    rec.mjDist = mjDoor.get(mji).dist;
    rec.mjSource = "本层图纸自发现（门归属）";
    rec.marker = markers[mki].text;
    rec.markerDist = Number(Math.hypot(markers[mki].x - mjs[mji].x, markers[mki].y - mjs[mji].y).toFixed(0));
    rec.markerSource = "本层图纸:房间独占门(同锁块)";
    rec._picked = { x: markers[mki].x, y: markers[mki].y };
    rec.roomNameNote = rec.status || "";
    rec.status = "定位成功（本层图纸自发现）";
    rec.doorNote = `门 ${locks[li].name} @(${locks[li].x.toFixed(0)},${locks[li].y.toFixed(0)}) 独占归属空间 #${rooms[withDoors[0].ri].index}（房间名${withDoors[0].how}命中）`;
    rec._lockIdx = li;
    owned++;
  }
  if (owned) notes.push(`归属定案 ${owned} 行（房间独占门）`);
}

/* 对照表交叉核验：一致加注佐证，不一致报冲突（以本层图纸为准） */
const tagName = strArg("tag") || (filterRe ? String(ARG.filter).replace(/[\^\\$]/g, "").trim() : "") || "结果";
if (mjMap.size) {
  for (const rec of out) {
    const normRaw = String(rec.roomRaw).replace(/[_\s]/g, "");
    const want = mjMap.get(rec.roomRaw) ?? mjMap.get(normRaw);
    if (!Number.isFinite(want)) {
      rec.mapNote = "对照表无此名称";
      continue;
    }
    const wantText = `MJ-${tagName}-${want}`;
    if (!rec.mj) {
      rec.mapNote = `对照表建议 ${wantText}，本层未定位到该门`;
      continue;
    }
    if (rec.mj === wantText) {
      rec.mapNote = `对照表一致（${wantText}）`;
    } else {
      rec.mapNote = `对照表冲突：表建议 ${wantText}，本层图纸为 ${rec.mj}，以图纸为准`;
      conflicts.push({ device: rec.device, map: wantText, drawing: rec.mj });
      if (/成功/.test(rec.status)) rec.status = "待人工确认（对照表与本层图纸冲突）";
    }
  }
  if (conflicts.length) notes.push(`对照表冲突 ${conflicts.length} 行（已按本层图纸标待确认）：${conflicts.map((c) => `${c.device} 表${c.map}/图${c.drawing}`).join("；")}`);
}

/*
 * ---------- 人工确认表：用户拍板的"设备名 → MJ编号"，强制执行 + 几何验真 ----------
 *
 * 用户确认是最高权威（铁律1）：确认表里的行，先释放自发现结果（若有），改按确认号执行。
 * 但几何仍须验真（用户确认的是"编号归属"，不是"配对一定对"）：
 *   ① 确认号必须在本层图纸存在对应 MJ 标签，否则阻断；
 *   ② 该标签必须有同锁配对的有效门标识，否则有点无号、有号无点，标待确认；
 *   ③ 跨行重复 MJ / 同锁（同门）→ 相关行一律标冲突，不静默保留。
 * 标签超闸门的确认照样执行（用户已读图），但在门注记与报告里显式警告。
 * 文件格式：CSV（设备名,MJ编号，MJ 可写 16 或 MJ-13F-16）或 JSON（[{device,mj}]）。
 * MJ 列留空 = 用户确认本层图纸无此编号：释放自发现结果（如有），留空上报，不猜。
 *
 * --mj-judge-file <断案表.csv>：与确认表同格式，但来源是"我按名称+规则交叉断案"，
 * 不是用户确认。同样强制执行 + 几何验真，来源记"交叉验证断案"，供用户终审；
 * 用户纠正后转入人工确认表，断案错了就改 skill（工作流：我断 → 你审 → 我改）。
 */
const confirmFile = strArg("mj-confirm-file");
const judgeFile = strArg("mj-judge-file");
const confirmRows = [];
if (confirmFile && fs.existsSync(confirmFile)) {
  const txt = fs.readFileSync(confirmFile, "utf8").replace(/^\uFEFF/, "");
  if (/^\s*[{[]/.test(txt)) {
    const j = JSON.parse(txt);
    const arr = Array.isArray(j) ? j : j.entries || j.rows || [];
    for (const e of arr) {
      const dev = String(e.device ?? e.设备名 ?? e.name ?? "").trim();
      const mj = String(e.mj ?? e.MJ编号 ?? e.MJ ?? "").trim();
      if (dev) confirmRows.push({ device: dev, mj, judge: false }); // MJ 为空 = 用户确认本层无此编号
    }
  } else {
    for (const line of txt.split(/\r?\n/)) {
      if (!line.trim() || /^\s*(设备名|device)/i.test(line)) continue;
      const parts = line.split(",");
      if (!parts[0].trim()) continue;
      confirmRows.push({ device: parts[0].trim(), mj: (parts[1] || "").trim(), judge: false }); // MJ 为空 = 用户确认本层无此编号
    }
  }
  notes.push(`人工确认表: ${confirmFile}（${confirmRows.length} 条）：表内行强制执行，几何逐条验真`);
}
if (judgeFile && fs.existsSync(judgeFile)) {
  const n0 = confirmRows.length;
  const txt = fs.readFileSync(judgeFile, "utf8").replace(/^\uFEFF/, "");
  if (/^\s*[{[]/.test(txt)) {
    const j = JSON.parse(txt);
    const arr = Array.isArray(j) ? j : j.entries || j.rows || [];
    for (const e of arr) {
      const dev = String(e.device ?? e.设备名 ?? e.name ?? "").trim();
      const mj = String(e.mj ?? e.MJ编号 ?? e.MJ ?? "").trim();
      if (dev && mj) confirmRows.push({ device: dev, mj, judge: true });
    }
  } else {
    for (const line of txt.split(/\r?\n/)) {
      if (!line.trim() || /^\s*(设备名|device)/i.test(line)) continue;
      const parts = line.split(",");
      if (!parts[0].trim() || !parts[1].trim()) continue;
      confirmRows.push({ device: parts[0].trim(), mj: parts[1].trim(), judge: true });
    }
  }
  notes.push(`交叉验证断案表: ${judgeFile}（${confirmRows.length - n0} 条）：我断案＋几何验真，供用户终审`);
}
const numOfMjText = (t) => {
  const m = /(\d+)\s*$/.exec(String(t));
  return m ? Number(m[1]) : NaN;
};
if (confirmRows.length && mjs.length) {
  const byDevice = new Map(out.map((r) => [r.device, r]));
  const lockOwner = new Map(); // lockIdx -> device（自发现已占用的归属）
  for (const r of out) {
    if (r._lockIdx != null) lockOwner.set(r._lockIdx, r.device);
  }
  let confirmed = 0;
  for (const c of confirmRows) {
    const rec = byDevice.get(c.device);
    const SRC = c.judge ? "交叉验证断案" : "人工确认表";
    const ACT = c.judge ? "断案" : "确认";
    if (!rec) {
      notes.push(`${SRC}警告：${c.device} 不在本次清单中，已忽略`);
      continue;
    }
    // 释放自发现结果（若有），改按确认号执行
    if (rec._lockIdx != null) {
      usedLocks.delete(rec._lockIdx);
      lockOwner.delete(rec._lockIdx);
      delete rec._lockIdx;
    }
    rec.mj = "";
    rec.mjDist = "";
    rec.marker = null;
    rec.markerDist = null;
    rec._picked = null;
    rec.X = "";
    rec.Y = "";
    if (!c.mj) {
      // 用户确认：本层图纸无此编号。自发现结果已在上面释放，留空上报，不猜。
      // （13F 教训：MJ-13F-20 标签存在，但特殊检查室在 13F 根本无编号；
      // 标签位置与别层标签重合，不构成归属证据。断案表不允许空 MJ。）
      rec.mjSource = "人工确认表（确认无编号）";
      rec.doorNote = "用户确认：本层图纸无此设备编号，不归属任何 MJ 标签";
      rec.status = "待人工确认（本层图纸无此编号，用户确认）";
      continue;
    }
    const wantNum = numOfMjText(c.mj);
    const mi = mjs.findIndex((m) => m.num === wantNum);
    if (!Number.isFinite(wantNum) || mi < 0) {
      rec.mjSource = SRC + "（阻断）";
      rec.doorNote = `${ACT}号 ${c.mj} 在本层图纸不存在对应 MJ 标签`;
      rec.status = "待人工确认（确认号在图纸不存在）";
      continue;
    }
    rec.mj = mjs[mi].text;
    rec.mjSource = SRC;
    const ld = mjDoor.get(mi);
    if (!ld || ld.legacy) {
      rec.doorNote = `${ACT} ${mjs[mi].text}，但该标签无锁块锚定（附近无锁或图纸无锁块），无点可取`;
      rec.status = "待人工确认（确认号无配对门标识）";
      continue;
    }
    const li = ld.lock;
    rec.mjDist = ld.dist;
    const gateWarn = ld.ok ? "" : `（警告：标签距锁 ${ld.dist}mm，超闸门 ${mjLockGate}mm，配对存疑）`;
    const mki = lockMarker.get(li);
    if (mki == null) {
      rec.doorNote = `${ACT} ${mjs[mi].text}，但该门上无有效门标识（类型不符或未配对）${gateWarn}`;
      rec.status = "待人工确认（确认号无配对门标识）";
      continue;
    }
    const other = lockOwner.get(li);
    if (other != null && other !== rec.device) {
      const otherRec = byDevice.get(other);
      rec.doorNote = `${ACT} ${mjs[mi].text}，但该门已被 ${other} 占用，同门冲突`;
      rec.status = "待人工确认（确认号与他行同门冲突）";
      if (otherRec && /成功/.test(otherRec.status || "")) {
        otherRec.status = "待人工确认（同门冲突，需人工裁决）";
      }
      conflicts.push({ device: rec.device, map: `确认${mjs[mi].text}`, drawing: `被${other}占用` });
      continue;
    }
    usedLocks.add(li);
    lockOwner.set(li, rec.device);
    rec._lockIdx = li;
    rec.marker = markers[mki].text;
    rec.markerDist = Number(Math.hypot(markers[mki].x - mjs[mi].x, markers[mki].y - mjs[mi].y).toFixed(0));
    rec.markerSource = SRC + ":同锁块门标识";
    rec._picked = { x: markers[mki].x, y: markers[mki].y };
    rec.roomNameNote = "";
    rec.status = `定位成功（${SRC}）`;
    rec.doorNote = `${ACT} ${mjs[mi].text}：门 ${locks[li].name} @(${locks[li].x.toFixed(0)},${locks[li].y.toFixed(0)})，标签距锁 ${ld.dist}mm${gateWarn}`;
    confirmed++;
  }
  notes.push(`确认表执行：${confirmed}/${confirmRows.length} 行出点（含超闸门警告出点；来源见每行MJ来源）`);
}

/*
 * 旧路径（房间分组 + 最近回退）只在"图纸无锁块可锚定"时启用。
 * 有锁块时只走本层自发现：旧路径会给"待确认"的行抢标门标识
 * （13F 实测把办公室避难间的标识标给示教室），宁缺毋滥。
 */
if (!locks.length) {
  const roomOfMarker = new Map();
  for (const m of markers) {
    let best = null;
    let bd = Infinity;
    for (const rm of rooms) {
      const d = g.distToPolygonBoundary(m.x, m.y, rm.polygon);
      if (d < bd) {
        bd = d;
        best = rm;
      }
    }
    const key = `${m.x.toFixed(1)},${m.y.toFixed(1)}`;
    if (best && bd <= numArg("marker-room-max", 800)) roomOfMarker.set(key, { room: best, dist: bd, marker: m });
  }

  const byRoom = new Map();
  for (const v of roomOfMarker.values()) {
    const list = byRoom.get(v.room.index) || [];
    list.push(v);
    byRoom.set(v.room.index, list);
  }
  const rowsByRoom = new Map();
  out.forEach((rec, i) => {
    if (rec.marker) return; // MJ 编号路径已定位的行不再参与
    if (rec.roomIndex == null) return;
    const list = rowsByRoom.get(rec.roomIndex) || [];
    list.push(i);
    rowsByRoom.set(rec.roomIndex, list);
  });

  /*
   * 只有"真的配给某一行"的门标识才锁定。分组里没被用掉的标识必须留给回退——
   * 否则它们既没被分组用上、又被禁止回退使用，点位就会凭空消失（实测踩过：定位成功从 20 掉到 9）。
   */
  const assignedKeys = new Set();
  // MJ 编号路径已经占用的门标识，任何后续路径都不许再用（否则两台不同设备会落到同一个点）
  const mjUsedKeys = new Set();
  for (const rec of out) {
    if (rec.marker && rec._picked) mjUsedKeys.add(`${rec._picked.x.toFixed(1)},${rec._picked.y.toFixed(1)}`);
  }
  const keyOfMarker = (m) => `${m.marker.x.toFixed(1)},${m.marker.y.toFixed(1)}`;
  for (const [roomIdx, rowIdxs] of rowsByRoom.entries()) {
    const ms = (byRoom.get(roomIdx) || [])
      .filter((v) => !mjUsedKeys.has(keyOfMarker(v)))
      .slice()
      .sort((a, b) => a.dist - b.dist);
    if (!ms.length) continue;
    /*
     * 同房间多行多门：按"标识到房间名文字的方向"排序，与表格中该房间各行的先后顺序一一对应。
     * 这是可复现的确定性做法；数量不等时只配前 N 对，其余留空并标记矛盾。
     */
    const n = Math.min(ms.length, rowIdxs.length);
    for (let k = 0; k < n; k++) {
      const rec = out[rowIdxs[k]];
      const v = ms[k];
      rec.marker = v.marker.text;
      rec.markerDist = Number(v.dist.toFixed(0));
      rec.markerSource = "标识反查房间";
      rec.markerAmbiguous = ms.length > 1;
      rec._picked = { x: v.marker.x, y: v.marker.y };
      assignedKeys.add(`${v.marker.x.toFixed(1)},${v.marker.y.toFixed(1)}`);
    }
    if (ms.length !== rowIdxs.length) {
      for (const i of rowIdxs) {
        out[i].roomMarkerMismatch = `房间 #${roomIdx} 有 ${ms.length} 个门标识，表格有 ${rowIdxs.length} 行`;
      }
    }
  }

  // 未分到标识的行：回退到"最近门标识"（一对一），并明确标记这是回退
  const pairs = [];
  out.forEach((rec, i) => {
    if (rec.marker) return;
    for (const c of rec._cand || []) pairs.push({ i, key: `${c.m.x.toFixed(1)},${c.m.y.toFixed(1)}`, text: c.m.text, x: c.m.x, y: c.m.y, d: c.d });
  });
  pairs.sort((a, b) => a.d - b.d);
  /*
   * 已被"MJ 编号路径"占用的标识也必须排除。
   * 否则没有编号的行（如"人脸门禁"这种不是门锁的设备）会在回退时抢到已经属于某扇门的标识，
   * 造成两个不同设备落在同一个点上（实测踩过：护士站右侧门与 MJ-13F-10 取了同一个 EL）。
   */
  const usedMarker = new Set(assignedKeys);
  for (const rec of out) {
    if (rec.marker && rec._picked) usedMarker.add(`${rec._picked.x.toFixed(1)},${rec._picked.y.toFixed(1)}`);
  }
  const usedRow = new Set();
  out.forEach((rec, i) => {
    if (rec.marker) usedRow.add(i);
  });
  for (const p of pairs) {
    if (usedMarker.has(p.key) || usedRow.has(p.i)) continue;
    usedMarker.add(p.key);
    usedRow.add(p.i);
    const rec = out[p.i];
    rec.marker = p.text;
    rec.markerDist = Number(p.d.toFixed(0));
    rec.markerSource = "回退:最近标识";
    rec.markerAmbiguous = (rec._cand || []).length > 1;
    rec._picked = { x: p.x, y: p.y };
  }
  for (const rec of out) delete rec._cand;
}
for (const rec of out) delete rec._cand; // 有锁块时旧路径未跑，仍清理候选缓存（幂等）

for (const rec of out) {
  if (rec._picked) {
    if (frame && scale > 0) {
      const xy = coord.cadToCanvas(rec._picked.x, rec._picked.y, frame, scale, decimals);
      rec.X = xy.x;
      rec.Y = xy.y;
    }
    rec.cadX = Number(rec._picked.x.toFixed(1));
    rec.cadY = Number(rec._picked.y.toFixed(1));
    if (!rec.status) rec.status = rec.markerAmbiguous ? "定位成功（门标识有多个候选，需复核）" : "定位成功";
    delete rec._picked;
  } else if (!rec.marker) {
    rec.status = rec.status || "该房间附近没有可用的门标识（可能已被相邻条目占用）";
  }
}

/*
 * ---------- MJ 编号：唯一性强制查重 ----------
 *
 * 用户口径：MJ 编号是设备的唯一标识，一个编号只对应一台设备，**出现重复必定是计算错误**。
 * 同一扇门（同一锁块）被两行占用同样是计算错误，一并报出来。
 * 没有 MJ 编号的行一律留空待人工，**禁止用"就近取号"回退**（v1.1.0 已删，v1.2.0 保持）。
 */
const mjMax = numArg("mj-max", 3000);
for (const rec of out) {
  if (rec.mj === undefined) rec.mj = "";
  if (rec.mjDist === undefined) rec.mjDist = "";
  if (rec.mjSource === undefined) rec.mjSource = rec.mj ? "旧路径（须复核）" : "未发现";
  if (rec.mapNote === undefined) rec.mapNote = "";
  if (rec.doorNote === undefined) rec.doorNote = "";
  if (!rec.marker) continue;
  if (rec.mj) continue; // 已有编号（本层自发现），不要用"最近"覆盖
  /*
   * 这里**故意不做"就近取编号"回退**。
   * 用户口径：编号要按房间定，不能就近取。就近取会造出重复编号，
   * 而"一个编号只对应一台设备，重复必定是计算错误"。
   * 所以没定号的行，编号一律留空并说明原因，交人工补表。
   */
  if (!rec.mj) {
    rec.mjUnmapped = true;
    if (!rec.status || /成功/.test(rec.status)) rec.status = "待人工确认（MJ编号需按本层图纸确认）";
    // 无锁/无标识楼层（如B2/1F）：几何定不了号，但给"附近MJ标签"供人工加点；
    // 号栏仍留空，不算定案（B2F/1F 实测需要）。
    if ((!locks.length || !markers.length) && mjs.length) {
      let px = null;
      let py = null;
      if (Number.isFinite(rec.cadX) && Number.isFinite(rec.cadY)) {
        px = rec.cadX;
        py = rec.cadY;
      } else if (rec.roomNameText) {
        const mt = /@\((-?\d+\.?\d*),(-?\d+\.?\d*)\)/.exec(rec.roomNameText);
        if (mt) {
          px = Number(mt[1]);
          py = Number(mt[2]);
        }
      }
      if (px != null) {
        const near = mjs
          .map((m) => ({ m, d: Math.hypot(m.x - px, m.y - py) }))
          .filter((o) => o.d <= 8000)
          .sort((a, b) => a.d - b.d)
          .slice(0, 3);
        if (near.length) {
          rec.doorNote = (rec.doorNote ? rec.doorNote + "；" : "") + "附近MJ标签（仅供人工加点参考，非定案）：" + near.map((o) => `${o.m.text}(距${o.d.toFixed(0)}mm)`).join(" / ");
        }
      }
    }
  }
}

// 同一层内两个 MJ 编号相同 = 计算错误，必须报出来
const mjOwners = new Map();
out.forEach((rec, i) => {
  if (!rec.mj) return;
  const l = mjOwners.get(rec.mj) || [];
  l.push(i);
  mjOwners.set(rec.mj, l);
});
const dupMjs = [...mjOwners.entries()].filter(([, l]) => l.length > 1);
for (const [text, l] of dupMjs) {
  for (const i of l) out[i].status = `编号重复(计算错误)：${text} 被 ${l.length} 行占用`;
}
const uniqMjs = new Set(out.map((r) => r.mj).filter(Boolean));
const missMj = mjs.map((m) => m.text).filter((t) => !uniqMjs.has(t));

/*
 * ---------- 输出结构 ----------
 *
 * 纪律（用户明确要求）：
 *   1. skill 只产出**一张表**作为最终成果；
 *   2. 过程文件和最终文件**不能放在同一个文件夹**里；
 *   3. 目录结构要一眼看得懂、位置可预测。
 *
 * --outdir 传"项目根目录"（不是某一层某一版的结果目录），脚本按下述结构自动归置：
 *
 *   <outdir>/
   *   ├─ 最终成果/
   *   │   └─ <楼层>_<设备类型>点位表.csv     ← 唯一成果，只有一个文件
   *   └─ 过程文件/<楼层>/
   *       ├─ 定位明细.csv                    ← 全字段，供核查
   *       └─ 定位报告.json                   ← 参数、统计、候选明细
 */
const outroot = strArg("outdir");
const tag = strArg("tag") || (filterRe ? String(ARG.filter).replace(/[\^\\$]/g, "").trim() : "") || "结果";
const kind = strArg("kind") || "门禁";
const finalDir = outroot ? path.join(outroot, "最终成果") : null;
const procDir = outroot ? path.join(outroot, "过程文件", tag) : null;
if (finalDir) fs.mkdirSync(finalDir, { recursive: true });
if (procDir) fs.mkdirSync(procDir, { recursive: true });

const esc = (v) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const writeCsvFile = (file, head, body) => {
  fs.writeFileSync(file, "\uFEFF" + [head, ...body].map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n", "utf8");
};

// 最终成果：干净的一张表（只放交付必需的列）
let finalFile = null;
if (finalDir) {
  finalFile = path.join(finalDir, `${tag}_${kind}点位表.csv`);
  /*
   * 最终表只放交付要用的列，不放中间键：
   *   - 不放"房间名"：本类设备的房间名与设备名基本同义（如"13F病房避难间入口"），重复一列只是噪音；
   *     房间名解析结果留在过程文件的"定位明细.csv"里，需要时去那里看
   *   - 不放内部键（否则会出现 "-1"、"QD" 这类内部值）
   *   - 备注只写"定位成功"或失败原因，完整判定依据在过程文件里
   */
  const brief = (r) => {
    if (r.marker && r.X !== "" && /成功/.test(r.status || "")) return "定位成功";
    return r.status || "未定位";
  };
  writeCsvFile(
    finalFile,
    ["序号", "设备名", "MJ编号", "楼层", "X坐标", "Y坐标", "备注"],
    out.map((r, i) => [i + 1, r.device, r.mj, tag, r.X, r.Y, brief(r)])
  );
}

// 过程文件：全字段明细 + 报告
if (procDir) {
  writeCsvFile(
    path.join(procDir, "定位明细.csv"),
    ["清单行", "设备名", "房间名", "MJ编号", "编号距离mm", "MJ来源", "对照表核验", "门注记", "状态", "状态备注", "房间名文字", "空间序号", "空间面积㎡", "门标识", "标识距离mm", "标识距离口径", "标识多候选", "标识候选", "X坐标", "Y坐标", "CAD_X", "CAD_Y"],
    out.map((r) => [
      r.row,
      r.device,
      r.room,
      r.mj,
      r.mjDist,
      r.mjSource,
      r.mapNote,
      r.doorNote,
      r.status,
      r.roomNameNote,
      r.roomNameText,
      r.roomIndex,
      r.roomAreaM2,
      r.marker,
      r.markerDist,
      r.markerSource,
      r.markerAmbiguous ? "是" : "",
      r.markerCandidates,
      r.X,
      r.Y,
      r.cadX,
      r.cadY,
    ])
  );
  fs.writeFileSync(
    path.join(procDir, "定位报告.json"),
    JSON.stringify(
      {
        tag,
        method: "本层图纸自发现 v1.2.0（清单→房间→门锁块→MJ标签；对照表仅核验）",
        table: strArg("table"),
        dxf: strArg("dxf"),
        rows: rows.length,
        located: out.filter((r) => r.marker).length,
        discovered: out.filter((r) => r.mjSource === "本层图纸自发现").length,
        mapConflicts: (typeof conflicts !== "undefined" ? conflicts : []).length,
        uniqueMj: uniqMjs.size,
        duplicateMj: dupMjs.map(([t, l]) => ({ mj: t, count: l.length })),
        roomsAvailable: rooms.length,
        markersFound: markers.length,
        locksFound: (typeof locks !== "undefined" ? locks.length : 0),
        notes,
        result: out,
      },
      null,
      2
    ),
    "utf8"
  );

  /*
   * 审查契约留证：表驱动路径同样要给出四维状态与 output-manifest。
   * 本脚本只做"清单→房间→门锁块→标识"的几何定位，平台位置ID与XYZ两条链没有执行，
   * 必须如实标记为未闭环——不能因为"成果只有一张表"就绕过硬闸门。
   */
  const contractRows = out.map((r, i) => {
    const located = Boolean(r.marker) && r.X !== "" && r.Y !== "";
    const dup = /编号重复|拒绝|冲突/.test(r.status || "");
    const roomStatus = dup ? "阻断" : located ? "通过" : "待人工确认";
    const row = {
      rowKey: `${tag}|${r.mj || r.row || i + 1}`,
      pointId: r.mj || `${tag}-${String(r.row || i + 1).padStart(4, "0")}`,
      name: r.device,
      floor: tag,
      roomNo: r.room || "",
      x: r.X,
      y: r.Y,
      roomStatus,
      platformStatus: "阻断",
      xyzStatus: "参数缺失",
      fixedExclusion: false,
      naDeclarations: "",
      projectCardRef: strArg("project-card") || "",
      ruleVersion: "设备点位视觉审查skill-v1.2.0",
      adapterName: "locate-by-table@1",
      sourceVersionRefs: strArg("dxf") || "",
      evidenceRefs: [`list:${r.row}`, located ? `marker:${r.marker}` : "marker:none"].join("；"),
      negativeEvidenceRefs: located ? "" : "locate:no-unique-marker",
      stageStatus: `S2_SPACE=${roomStatus};S3_PLATFORM=阻断（本路径未执行）;S4_XYZ=参数缺失（本路径未执行）`,
    };
    row.finalUploadStatus = deriveFinalUploadStatus(row);
    row.gateReasons = makeGateReasons(row).concat(["表驱动定位路径未执行平台位置ID与XYZ链"]);
    row.reasonCodes = makeReasonCodes(row).join("；");
    return row;
  });
  writeCsvFile(
    path.join(procDir, "审查表.csv"),
    [
      "点位编号",
      "名称",
      "楼层",
      "房间号",
      "X坐标",
      "Y坐标",
      "房间状态",
      "平台位置状态",
      "XYZ状态",
      "最终上传状态",
      "阻断原因",
      "row_key",
      "project_card_ref",
      "rule_version",
      "adapter_name",
      "source_version_refs",
      "evidence_refs",
      "negative_evidence_refs",
      "stage_status",
      "reason_codes",
      "固定排除",
      "na_declarations",
    ],
    contractRows.map((r) => [
      r.pointId,
      r.name,
      r.floor,
      r.roomNo,
      r.x,
      r.y,
      r.roomStatus,
      r.platformStatus,
      r.xyzStatus,
      r.finalUploadStatus,
      r.gateReasons.join("；"),
      r.rowKey,
      r.projectCardRef,
      r.ruleVersion,
      r.adapterName,
      r.sourceVersionRefs,
      r.evidenceRefs,
      r.negativeEvidenceRefs,
      r.stageStatus,
      r.reasonCodes,
      r.fixedExclusion ? "是" : "否",
      r.naDeclarations,
    ])
  );
  const blockedCount = contractRows.filter((r) => r.roomStatus === "阻断").length;
  const passedCount = contractRows.filter((r) => r.roomStatus === "通过").length;
  const sha256 = (file) => (fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null);
  const manifestOutputs = [
    finalFile ? { name: path.basename(finalFile), kind: "locating_result", role: "candidate", path: finalFile } : null,
    { name: "定位明细.csv", kind: "evidence", role: "process", path: path.join(procDir, "定位明细.csv") },
    { name: "审查表.csv", kind: "audit_rows", role: "process", path: path.join(procDir, "审查表.csv") },
    { name: "定位报告.json", kind: "report", role: "process", path: path.join(procDir, "定位报告.json") },
  ]
    .filter(Boolean)
    .map((item) => ({ ...item, bytes: fs.statSync(item.path).size, sha256: sha256(item.path), row_count: item.kind === "locating_result" || item.kind === "audit_rows" ? contractRows.length : null }));
  const manifest = {
    generatedAt: new Date().toISOString(),
    schema_version: "evidence-gates.v1",
    rule_version: "设备点位视觉审查skill-v1.2.0",
    project_card: strArg("project-card") ? { path: strArg("project-card"), version: null } : null,
    adapter: { name: "locate-by-table", version: "1", overrides: [] },
    stages: [
      { id: "S2_SPACE", status: blockedCount ? "BLOCKED" : passedCount === contractRows.length ? "PASS" : "REVIEW", reason_refs: [], output_refs: [] },
      { id: "S3_PLATFORM", status: "BLOCKED", reason_refs: ["表驱动定位路径未执行平台位置ID反查（需接入平台空间位置表）"], output_refs: [] },
      { id: "S4_XYZ", status: "BLOCKED", reason_refs: ["表驱动定位路径未执行XYZ链"], output_refs: [] },
      { id: "S7_RELEASE", status: "BLOCKED", reason_refs: ["只产出候选 XY 表，不可作为平台上传文件"], output_refs: [] },
    ],
    counts: { source: contractRows.length, valid: passedCount, uploadable: 0, review: contractRows.length - passedCount - blockedCount, blocked: blockedCount, excluded: 0 },
    outputs: manifestOutputs,
    release: {
      status: "暂缓上传",
      upload_file: null,
      blockers: ["表驱动路径只产候选 XY 表；平台位置ID与XYZ链未执行（需补平台空间表后才可判可上传）"],
    },
  };
  fs.writeFileSync(path.join(procDir, "output-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  notes.push("审查契约留证已写入 过程文件/<楼层>/审查表.csv 与 output-manifest.json；平台位置ID与XYZ链未执行，结论固定为暂缓上传。");
}

const byStatus = new Map();
for (const r of out) byStatus.set(r.status, (byStatus.get(r.status) || 0) + 1);
const ok = out.filter((r) => r.marker && r.X !== "").length;
console.log(`清单行: ${rows.length}   图纸房间名: ${roomTexts.length} 条   门标识(EL/2EL): ${markers.length} 个   可用封闭空间: ${rooms.length} 个`);
console.log(`定位成功: ${ok}/${rows.length}`);
for (const [k, v] of [...byStatus.entries()].sort((a, b) => b[1] - a[1])) console.log(`    ${String(v).padStart(4)}  ${k}`);
console.log(
  `MJ 编号: 图纸 ${mjs.length} 个 -> 已分配 ${uniqMjs.size} 个；重复 ${dupMjs.length} 组；未被认领 ${missMj.length} 个${missMj.length ? "（" + missMj.slice(0, 12).join(", ") + "）" : ""}`
);
if (dupMjs.length) console.log(`[!] 编号重复属计算错误，必须人工纠正后才能交付。`);
if (ARG.json) console.log(JSON.stringify(out, null, 2));
else {
  console.log("\n逐条结果:");
  for (const r of out) {
    console.log(`  ${String(r.row).padStart(3)}. ${r.device.padEnd(28)} -> ${String(r.marker || "-").padEnd(5)} ${r.X === "" ? "" : `(${r.X}, ${r.Y})`}  ${r.status}`);
  }
}
if (notes.length) console.log("\n提示:\n- " + notes.join("\n- "));
if (finalFile) {
  console.log(`\n最终成果（只此一张表）: ${finalFile}`);
  console.log(`过程文件（明细+报告）  : ${procDir}`);
}
process.exit(ok ? 0 : 1);
