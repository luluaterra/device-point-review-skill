#!/usr/bin/env node
/*
 * run-universal.js —— 通用设备点位流水线（封闭空间 → 设备点位 → XY 坐标）
 *
 * 一条命令跑完通用规则要求的链路：
 *   ① 从墙线算封闭空间（含安全内部点）
 *   ② 从图纸提取设备点位（块参照 / 线簇）
 *   ③ 设备落区（点在多边形内）
 *   ④ CAD → 平台画布 XY
 *   ⑤ 输出导入表 CSV + 审核报告
 *
 * 用法：
 *   盘点模式（先跑这个）：
 *     node run-universal.js --walls <plain.dxf> --inventory
 *
 *   正式运行：
 *     node run-universal.js --project-card <项目参数卡.yaml> --walls <plain.dxf> [--devices-dxf <plain.dxf>] \
 *        --wall-layers "WALL,DRYWALL" \
 *        --frame "minx,miny,maxx,maxy" 或 --frame-layer "000_Kuang" \
 *        --scale 20 [--rotate 0|90|180|270] [--no-flip-y] \
 *        --device-mode block|cluster|both \
 *        [--device-layers "..."] [--device-blocks "..."] \
 *        [--cluster-tol 50] [--min-cluster-segments 1] \
 *        [--text-layers "房间名称"] [--floor 1F] \
 *        [--grid 25] [--wall-thickness 130] [--max-gap 3000] [--min-area 0.5] \
 *        [--on-wall-tol 300] [--boundary-tol 50] \
 *        [--position-code-layers "位置编号"] \
 *        [--space-xlsx <平台空间位置表.xlsx>] [--space-sheet 空间列表] [--building <平台楼栋名>] \
 *        [--xyz-mode required|xy_only] [--z-value 0] [--na-declarations "<参数卡声明+替代证据+确认来源>"] \
 *        [--bg-image <底图.png>] [--outdir <目录>]
 *
 * 硬闸门（任一不过 → 暂缓，不给"可上传"结论）：
 *   - 图纸可解析、非加密
 *   - 参数齐全（frame / scale）
 *   - 算出封闭空间 > 0
 *   - 设备点位 > 0
 *   - 设备与空间的坐标系一致（包围盒必须重叠）
 *   - 画布尺寸与底图尺寸一致（给了 --bg-image 时）
 *   - V2 三条链（房间 / 平台位置ID / XYZ）全部闭环；否则只输出审查表和候选表
 *
 * 口径要点：
 *   - 贴墙设备：判定点在房间内但距墙 < on_wall_tol → "待人工确认"，几何不定侧（不参与可上传）。
 *   - 平台位置ID：房间内位置编号必须唯一，且在 --space-xlsx 里按 (楼栋, 楼层, 位置编号) 唯一反查。
 *   - XYZ：xy_only 必须在参数卡/命令行给出 na_declarations（声明+替代证据+确认来源），否则暂缓。
 *   - 固定排除（参数卡 scope.fixed_exclusions）命中的行标"固定排除"，从上传文件排除，不算阻断。
 *   - 阻断时不空手退出：report.json / output-manifest.json 照写，保留证据。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const g = require(path.join(__dirname, "lib", "geometry.js"));
const rd = require(path.join(__dirname, "lib", "room-detect.js"));
const coord = require(path.join(__dirname, "lib", "coord.js"));
const { extractSegments } = require(path.join(__dirname, "lib", "dxf-lines.js"));
const { parseBlocks, segmentsFromInserts, textsFromInserts } = require(path.join(__dirname, "lib", "dxf-blocks.js"));
const { devicesFromBlocks, devicesFromSegments, attachNearestLabels } = require(path.join(__dirname, "lib", "device-points.js"));
const { extractTexts } = require(path.join(__dirname, "lib", "dxf-text.js"));
const {
  loadProjectCard,
  validateProjectCard,
  cardToArgDefaults,
  applyDefaults,
} = require(path.join(__dirname, "lib", "project-card.js"));
const {
  deriveFinalUploadStatus,
  roomStatusFromSpatial,
  makeGateReasons,
  makeReasonCodes,
  summarizeRows,
} = require(path.join(__dirname, "lib", "review-contract.js"));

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

/*
 * 把同一空间里的文字碎片合并成房间名。
 * 实测会遇到三类情况，都要处理：
 *   1. 单字碎片："电梯" 画成 电、梯 两个 TEXT
 *   2. 重复实体：同一文字被画了两遍，位置几乎重合（不处理会得到 "电梯电梯"）
 *   3. 竖排文字：楼梯名常见竖排，每个字 Y 都不同（只按行归并会拆散）
 *
 * 做法：先去重 → 再按邻近聚类 → 判主轴（横排按 X、竖排按 Y）→ 排序拼接。
 */
function mergeLabelFragments(labels, nearTol, joinGap) {
  if (!labels || !labels.length) return { text: null, groups: 0, gaps: 0, duplicates: 0 };

  // 1) 去掉位置几乎重合且内容相同的重复实体
  const dedupTol = Math.max(nearTol, 50);
  const uniq = [];
  let duplicates = 0;
  for (const l of labels.slice().sort((a, b) => b.y - a.y || a.x - b.x)) {
    const dup = uniq.find((u) => u.content === l.content && Math.hypot(u.x - l.x, u.y - l.y) <= dedupTol);
    if (dup) duplicates++;
    else uniq.push(l);
  }

  // 2) 邻近聚类：字与字之间距离小于阈值即同属一个名字
  const clusterTol = numArg("label-cluster-tol", 1500);
  const clusters = [];
  for (const l of uniq) {
    let target = null;
    for (const c of clusters) {
      if (c.items.some((i) => Math.hypot(i.x - l.x, i.y - l.y) <= clusterTol)) {
        target = c;
        break;
      }
    }
    if (!target) {
      target = { items: [] };
      clusters.push(target);
    }
    target.items.push(l);
  }

  // 3) 每个簇判主轴后排序拼接
  let gapCount = 0;
  const parts = clusters.map((c) => {
    const xs = c.items.map((i) => i.x);
    const ys = c.items.map((i) => i.y);
    const dx = Math.max(...xs) - Math.min(...xs);
    const dy = Math.max(...ys) - Math.min(...ys);
    const vertical = dy > dx;
    const ordered = c.items
      .slice()
      .sort((a, b) => (vertical ? b.y - a.y || a.x - b.x : a.x - b.x || b.y - a.y));
    let s = "";
    for (let i = 0; i < ordered.length; i++) {
      const cur = ordered[i];
      if (i > 0) {
        const prev = ordered[i - 1];
        const span = vertical ? Math.abs(prev.y - cur.y) : Math.abs(cur.x - prev.x);
        const est = Math.max(prev.height || 0, 1) * 1.2;
        if (span > est + joinGap) {
          s += " ";
          gapCount++;
        }
      }
      s += cur.content;
    }
    return s.trim();
  });

  return {
    text: parts.filter(Boolean).join(" / ") || null,
    groups: clusters.length,
    gaps: gapCount,
    duplicates,
  };
}
let ARG = parseArgs(process.argv.slice(2));
const list = (v) => (v && v !== true ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : []);
const numArg = (name, def) => (ARG[name] != null && ARG[name] !== true ? Number(ARG[name]) : def);
const strArg = (name) => (ARG[name] && ARG[name] !== true ? String(ARG[name]) : null);

const blockers = [];
const warnings = [];
let projectCardInfo = null;
let projectCardValidation = null;

// 参数卡是通用规则的运行入口；命令行仍可作为临时覆盖，但不能覆盖已显式传入的值。
if (ARG["project-card"]) {
  try {
    projectCardInfo = loadProjectCard(ARG["project-card"]);
    projectCardValidation = validateProjectCard(projectCardInfo.card, { mode: ARG.inventory ? "common" : "universal" });
    if (!projectCardValidation.ok) projectCardValidation.problems.forEach((p) => blockers.push(`项目参数卡：${p}`));
    projectCardValidation.warnings.forEach((w) => warnings.push(`项目参数卡：${w}`));
    ARG = applyDefaults(ARG, cardToArgDefaults(projectCardInfo));
  } catch (error) {
    blockers.push(`项目参数卡读取失败：${error.message}`);
  }
} else if (!ARG.inventory) {
  warnings.push("未提供 --project-card：本次只能生成候选结果，不能给出可上传结论。");
}

if (!ARG.walls) {
  console.error("用法: node run-universal.js --walls <plain.dxf> [--project-card <项目参数卡.yaml>] [--inventory | --wall-layers ... --frame ... --scale ...]");
  process.exit(2);
}
if (!fs.existsSync(String(ARG.walls))) blockers.push(`建筑图纸不存在：${ARG.walls}`);
if (blockers.length) {
  console.log("输入/参数卡闸门未通过，已停止：");
  for (const blocker of blockers) console.log(`  [!] ${blocker}`);
  process.exit(1);
}

function readDxf(file) {
  return fs.readFileSync(file);
}

// ---------- 平台空间位置表：位置编号 → 位置ID 唯一反查（S3） ----------
function parseCsvText(text) {
  const s = String(text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field.replace(/\r$/, ""));
      if (row.some((v) => String(v).trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field.replace(/\r$/, ""));
    if (row.some((v) => String(v).trim() !== "")) rows.push(row);
  }
  return rows;
}

// 楼层写法在不同来源里不统一（1F / 01F / F1 / 1 层）；比较时归一，同时保留原值兜底。
function normalizeFloorKey(value) {
  const raw = String(value == null ? "" : value).replace(/\s/g, "").toUpperCase();
  const m = /^(B|M)?0*(\d+)(?:F|层)?$/.exec(raw);
  if (!m) return raw;
  return `${m[1] || ""}${Number(m[2])}`;
}

/*
 * buildPlatformIndex —— 读平台空间位置导出表（xlsx/csv），建 (楼栋|楼层|位置编号) → 位置ID 索引。
 * 只读；表头按真实列名解析，不凭记忆。缺列直接报出来，不猜。
 */
function buildPlatformIndex(options) {
  const o = options || {};
  if (!o.file) return null;
  if (!fs.existsSync(o.file)) throw new Error(`平台空间位置表不存在：${o.file}`);
  let headerRow = [];
  let dataRows = [];
  if (/\.csv$/i.test(o.file)) {
    const all = parseCsvText(fs.readFileSync(o.file, "utf8"));
    headerRow = (all.shift() || []).map((v) => String(v).trim());
    dataRows = all;
  } else {
    const xl = require(path.join(__dirname, "lib", "xlsx.js"));
    const wb = xl.readWorkbook(o.file);
    const visible = wb.sheets.filter((s) => s.state === "visible");
    const target = (o.sheet && wb.sheets.find((s) => s.name === o.sheet)) || visible[0] || wb.sheets[0];
    if (!target) throw new Error("平台空间位置表没有可用工作表");
    const sheet = xl.readSheet(wb, target.name);
    const hr = o.headerRow || 1;
    const hm = xl.headerMap(sheet, wb, hr);
    headerRow = hm.columns.map((c) => c.name);
    const rows = xl.sheetToRows(sheet, wb);
    dataRows = rows.slice(hr).map((r) => headerRow.map((_, i) => (r && r[i] != null ? r[i] : "")));
  }
  const pick = (aliases) => {
    for (const a of aliases) {
      const i = headerRow.indexOf(a);
      if (i >= 0) return i;
    }
    for (const a of aliases) {
      const i = headerRow.findIndex((h) => h.includes(a));
      if (i >= 0) return i;
    }
    return -1;
  };
  const cols = {
    building: pick(o.buildingField ? [o.buildingField] : ["标准楼栋", "楼栋", "building"]),
    floor: pick(o.floorField ? [o.floorField] : ["实际楼层", "楼层", "floor"]),
    code: pick(o.codeField ? [o.codeField] : ["位置编号", "position_code"]),
    id: pick(o.idField ? [o.idField] : ["位置ID", "position_id"]),
    name: pick(["位置名称", "空间名称", "名称"]),
    type: pick(["位置类型", "空间类型", "类型"]),
  };
  const missing = [];
  if (cols.floor < 0) missing.push("楼层");
  if (cols.code < 0) missing.push("位置编号");
  if (cols.id < 0) missing.push("位置ID");
  const cell = (r, i) => (i >= 0 && r[i] != null ? String(r[i]).trim() : "");
  const map = new Map();
  let rowsRead = 0;
  for (const r of dataRows) {
    const code = cell(r, cols.code);
    const id = cell(r, cols.id);
    if (!code && !id) continue;
    rowsRead++;
    const building = cols.building >= 0 ? cell(r, cols.building) : o.building || "";
    for (const key of new Set([`${building}|${normalizeFloorKey(cell(r, cols.floor))}|${code}`, `${building}|${cell(r, cols.floor)}|${code}`])) {
      const entry = map.get(key) || { ids: new Set(), names: new Set(), types: new Set(), rows: 0 };
      entry.ids.add(id);
      if (cols.name >= 0) entry.names.add(cell(r, cols.name));
      if (cols.type >= 0) entry.types.add(cell(r, cols.type));
      entry.rows++;
      map.set(key, entry);
    }
  }
  return { map, headerRow, cols, rowsRead, missing, building: o.building || "", file: o.file, sheet: o.sheet || null };
}

function lookupPlatform(index, building, floor, code) {
  if (!index || !code) return null;
  const b = building != null && String(building).trim() ? String(building).trim() : index.building;
  const raw = String(floor == null ? "" : floor).trim();
  const nf = normalizeFloorKey(raw);
  for (const key of [`${b}|${nf}|${code}`, `${b}|${raw}|${code}`, `|${nf}|${code}`, `|${raw}|${code}`]) {
    const hit = index.map.get(key);
    if (hit) return hit;
  }
  return null;
}

/*
 * 视线拓扑校验（§3.5 的第二条独立证据路径）
 *
 * 几何包含（点在多边形内）与"设备能不能看见房间内部锚点"是两条独立证据：
 * 判定点→房间锚点连线若穿真实墙线，说明两条路径结论不一致，必须转人工，不得直接通过。
 * 射线起点 skipStart 内的穿墙忽略：贴墙设备本身就嵌在安装墙里（某项目实测 21~153mm）。
 */
function segmentHitsWalls(x1, y1, x2, y2, segs, skipStart) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return null;
  const skip = Math.max(0, skipStart || 0);
  // 包围盒预筛：与连线包围盒不相交的墙段直接跳过（大图纸上能省掉绝大部分计算）。
  const qMinx = Math.min(x1, x2);
  const qMaxx = Math.max(x1, x2);
  const qMiny = Math.min(y1, y2);
  const qMaxy = Math.max(y1, y2);
  for (const s of segs) {
    if (Math.max(s.x1, s.x2) < qMinx || Math.min(s.x1, s.x2) > qMaxx) continue;
    if (Math.max(s.y1, s.y2) < qMiny || Math.min(s.y1, s.y2) > qMaxy) continue;
    const d1 = (x2 - x1) * (s.y1 - y1) - (y2 - y1) * (s.x1 - x1);
    const d2 = (x2 - x1) * (s.y2 - y1) - (y2 - y1) * (s.x2 - x1);
    const d3 = (s.x2 - s.x1) * (y1 - s.y1) - (s.y2 - s.y1) * (x1 - s.x1);
    const d4 = (s.x2 - s.x1) * (y2 - s.y1) - (s.y2 - s.y1) * (x2 - s.x1);
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
      // 求交点，判断是否落在"起点忽略区"内
      const t = Math.abs(d3) / (Math.abs(d3) + Math.abs(d4));
      const hitX = s.x1 + (s.x2 - s.x1) * t;
      const hitY = s.y1 + (s.y2 - s.y1) * t;
      if (Math.hypot(hitX - x1, hitY - y1) <= skip) continue;
      return { x: Number(hitX.toFixed(1)), y: Number(hitY.toFixed(1)), distanceMm: Number(Math.hypot(hitX - x1, hitY - y1).toFixed(1)) };
    }
  }
  return null;
}

// 失败路径也必须留证：把 report 与 manifest 写到输出目录，而不是只在控制台说一句就退出。
function emitBlockedArtifacts(outdir, stage, blockers, warnings, extra) {
  if (!outdir) return;
  try {
    fs.mkdirSync(outdir, { recursive: true });
    const report = {
      generatedAt: new Date().toISOString(),
      contract: { name: "V2-common-review", version: "1", stage, finalStatusDerived: true },
      gating: { blockers, warnings },
      ...(extra || {}),
      result: "暂缓上传",
    };
    fs.writeFileSync(path.join(outdir, "report.json"), JSON.stringify(report, null, 2), "utf8");
    const manifest = {
      generatedAt: new Date().toISOString(),
      schema_version: "evidence-gates.v1",
      rule_version: "设备点位视觉审查skill-v1.2.0",
      adapter: { name: "run-universal", version: "1", overrides: [] },
      stages: [{ id: stage, status: "BLOCKED", reason_refs: blockers.slice(0, 20), output_refs: [] }],
      counts: { source: 0, valid: 0, uploadable: 0, review: 0, blocked: blockers.length, excluded: 0 },
      outputs: [
        {
          name: "report.json",
          kind: "report",
          role: "process",
          path: path.join(outdir, "report.json"),
          bytes: fs.statSync(path.join(outdir, "report.json")).size,
          sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(outdir, "report.json"))).digest("hex"),
          row_count: null,
        },
      ],
      release: { status: "暂缓上传", upload_file: null, blockers },
    };
    fs.writeFileSync(path.join(outdir, "output-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  } catch (error) {
    console.log(`[!] 阻断留证写入失败：${error.message}`);
  }
}

const wallBuf = readDxf(ARG.walls);
const wallLayers = list(ARG["wall-layers"]);

// ---------- 盘点模式 ----------
if (ARG.inventory) {
  const lines = extractSegments(wallBuf, {});
  const blocks = parseBlocks(wallBuf);
  const texts = extractTexts(wallBuf);
  console.log(`文件: ${ARG.walls}`);
  console.log(`编码: ${lines.encoding}`);
  console.log(
    `线段: ${lines.segments.length}   实体: ${lines.entityTotal}   块定义: ${blocks.blocks.size}   块参照: ${blocks.inserts.length}   文字(ENTITIES): ${texts.texts.length}`
  );
  console.log("\n== 图层（按线段数，前 40）");
  for (const l of lines.layers.slice(0, 40)) console.log(`  ${String(l.segments).padStart(7)}  ${l.layer}`);
  console.log("\n== 块参照（按数量，前 30）");
  const cnt = new Map();
  for (const i of blocks.inserts) cnt.set(i.name, (cnt.get(i.name) || 0) + 1);
  for (const [name, n] of [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) {
    const def = blocks.blocks.get(name);
    console.log(`  ${String(n).padStart(6)}  ${name}   块内实体 ${def ? def.entities.length : 0}`);
  }
  console.log("\n== 文字图层（前 20）");
  for (const t of texts.layers.slice(0, 20)) console.log(`  ${String(t.count).padStart(6)}  ${t.layer}`);
  console.log("\n== 坐标范围");
  const wallFrame = coord.frameFromSegments(lines.segments);
  if (wallFrame) {
    console.log(
      `  线段包围盒: minx=${wallFrame.minx.toFixed(0)} miny=${wallFrame.miny.toFixed(0)} maxx=${wallFrame.maxx.toFixed(0)} maxy=${wallFrame.maxy.toFixed(0)}`
    );
  }
  if (blocks.inserts.length) {
    const f = coord.frameFromSegments(blocks.inserts.map((i) => ({ x1: i.x, y1: i.y, x2: i.x, y2: i.y })));
    console.log(`  块参照包围盒: minx=${f.minx.toFixed(0)} miny=${f.miny.toFixed(0)} maxx=${f.maxx.toFixed(0)} maxy=${f.maxy.toFixed(0)}`);
  }
  console.log("\n提示: 用上面清单填 --wall-layers / --device-blocks / --frame-layer / --text-layers。");
  console.log("     没有墙体图层 = 该文件不含墙线，需换带墙的建筑图；设备与墙不在同一文件时用 --devices-dxf 分开给。");
  process.exit(0);
}

// ---------- 参数闸门 ----------
if (!wallLayers.length) {
  blockers.push("缺少 --wall-layers：先用 --inventory 盘点，再指定墙图层。不指定会把风管/设备线当墙。");
}

let frame = null;
let frameSource = null;
if (ARG.frame && ARG.frame !== true) {
  const v = String(ARG.frame).split(",").map(Number);
  if (v.length !== 4 || v.some((n) => !Number.isFinite(n))) blockers.push("--frame 格式应为 minx,miny,maxx,maxy");
  else {
    frame = coord.normalizeFrame({ minx: v[0], miny: v[1], maxx: v[2], maxy: v[3] });
    frameSource = "explicit";
  }
} else if (strArg("frame-layer")) {
  const fr = extractSegments(wallBuf, { layers: [strArg("frame-layer")] });
  if (!fr.segments.length) blockers.push(`图框层 "${strArg("frame-layer")}" 里没有线段，图框取不到`);
  else {
    frame = coord.frameFromSegments(fr.segments);
    frameSource = `layer:${strArg("frame-layer")}`;
  }
} else if (strArg("frame-block")) {
  // 实测很多交付图（如 CAPOL 系列）的图幅是**块参照**，不是图层，--frame-layer 取不到
  const parsedForFrame = parseBlocks(wallBuf);
  const target = strArg("frame-block");
  const ins = parsedForFrame.inserts.filter((i) => String(i.name).includes(target));
  if (!ins.length) blockers.push(`图框块 "${target}" 找不到（用 --inventory 看块清单）`);
  else {
    let minx = Infinity;
    let miny = Infinity;
    let maxx = -Infinity;
    let maxy = -Infinity;
    let n = 0;
    for (const i of ins) {
      const geo = require(path.join(__dirname, "lib", "dxf-blocks.js")).insertGeometry(i, parsedForFrame.blocks, {});
      if (!geo.bbox) continue;
      n++;
      minx = Math.min(minx, geo.bbox.minx);
      miny = Math.min(miny, geo.bbox.miny);
      maxx = Math.max(maxx, geo.bbox.maxx);
      maxy = Math.max(maxy, geo.bbox.maxy);
    }
    if (!n) blockers.push(`图框块 "${target}" 没有可展开的几何`);
    else {
      frame = coord.normalizeFrame({ minx, miny, maxx, maxy });
      frameSource = `block:${target}(${n}个)`;
    }
  }
} else {
  blockers.push("缺少图框：用 --frame 显式给，或 --frame-layer / --frame-block 指定图框。没有图框就算不出画布 XY。");
}

const scale = numArg("scale", null);
if (!(scale > 0)) blockers.push("缺少 --scale（图纸比例，如 20）：CAD 单位 ÷ scale = 画布单位。");
const rotate = ((numArg("rotate", 0) % 360) + 360) % 360;
if (![0, 90, 180, 270].includes(rotate)) blockers.push("--rotate 只支持 0/90/180/270");
const flipY = !ARG["no-flip-y"];
const decimals = numArg("decimals", 3);

if (blockers.length) {
  console.log("参数闸门未通过，已停止：");
  for (const b of blockers) console.log(`  [!] ${b}`);
  emitBlockedArtifacts(strArg("outdir"), "S0_INPUT", blockers, warnings, {
    inputs: { walls: ARG.walls, wallLayers },
    params: { frameSource, scale: numArg("scale", null), rotate },
  });
  process.exit(1);
}

// ---------- ① 封闭空间 ----------
const wallRes = extractSegments(wallBuf, { layers: wallLayers });
// 很多交付图（尤其弱电/智能化图）的墙线装在块里，只读 ENTITIES 会得出"这张图没墙"的错误结论。
if (ARG["expand-blocks"]) {
  const parsedWalls = parseBlocks(wallBuf);
  const excludeBlocks = list(ARG["exclude-blocks"]);
  const exp = segmentsFromInserts(parsedWalls, { layers: wallLayers, excludeBlocks });
  wallRes.segments = wallRes.segments.concat(exp.segments);
  wallRes.blockExpansion = { added: exp.segments.length, excludeBlocks, insertCounts: exp.insertCounts.slice(0, 20) };
}
if (!wallRes.segments.length) {
  console.log(`墙图层 ${wallLayers.join(", ")} 内没有线段。先跑 --inventory 核对图层名与编码。`);
  process.exit(1);
}

const roomOpts = {
  gridSize: numArg("grid", 25),
  wallThickness: numArg("wall-thickness", 130),
  maxGap: numArg("max-gap", 3000),
  minAreaM2: numArg("min-area", 0.5),
  snap: numArg("snap", 5),
};
const roomRes = rd.detectRooms(wallRes.segments, roomOpts);
if (!roomRes.rooms.length) {
  /*
   * 封闭空间重建失败不代表任务失败（某项目实测：门洞泄漏导致覆盖率 1.4%~62%，
   * 任务仍通过替代路径完成）。本流水线依赖空间多边形算落区，因此到此终止，
   * 但必须把替代路径指出来，由参数卡声明后切换，不得硬调容差凑出假房间。
   */
  console.log(
    "封闭空间数量为 0：先核对墙图层与容差（--max-gap / --wall-thickness）。\n" +
      "若图纸本身门洞泄漏/墙线缺失导致重建不可行（覆盖率低、泛洪漏出），改走替代归属路径并在参数卡声明：\n" +
      "  ① 表驱动定位: node locate-by-table.js（清单给了设备名时）\n" +
      "  ② 视线拓扑归属: node attribute-by-walls.js（箱心→编号文字连线穿墙检测）\n" +
      "  ③ 中性审核图目视: references/attribution-pipeline.md 第 2 层\n" +
      "替代路径下贴墙设备（距墙 < 参数卡 on_wall_tol）必须列「待人工确认」，不得硬猜。"
  );
  emitBlockedArtifacts(strArg("outdir"), "S2_SPACE", ["封闭空间重建结果为空，通用落区路径不可用"], warnings, {
    inputs: { walls: ARG.walls, wallLayers },
    params: { roomOpts, frame, scale, rotate, flipY },
    rooms: { count: 0, stats: roomRes.stats },
  });
  process.exit(1);
}

// ---------- ② 房间名称 ----------
const textLayers = list(ARG["text-layers"]);
if (textLayers.length) {
  /*
   * 房间名可能出现在两个地方，必须都取：
   *   a) ENTITIES 段 —— 少数图纸直接写在实体区
   *   b) 块参照内部 —— 实测更常见（房间名写在"设计区/提资区"建筑块里）
   * 只读 a) 会得出"这张图没有房间名"的错误结论（12F 实测：43 个房间只匹配到 2 个）。
   */
  const textRes = extractTexts(wallBuf, { layers: textLayers });
  const texts = textRes.texts.map((t) => ({
    content: t.content,
    layer: t.layer,
    x: t.centerMode === "estimated-width" ? t.center.x : t.insertPoint.x,
    y: t.centerMode === "estimated-width" ? t.center.y : t.insertPoint.y,
    height: t.height,
    centerMode: t.centerMode,
    from: "ENTITIES",
  }));
  let blockTextCount = 0;
  if (ARG["text-from-blocks"]) {
    const parsedForText = parseBlocks(wallBuf);
    const bt = textsFromInserts(parsedForText, { layers: textLayers, excludeBlocks: list(ARG["exclude-blocks"]) });
    for (const t of bt.texts) texts.push({ content: t.content, layer: t.layer, x: t.x, y: t.y, height: t.height, centerMode: "insert-point-only", from: "BLOCKS" });
    blockTextCount = bt.texts.length;
  }

  /*
   * 过滤非房间名文字。房间名图层里通常混着大量标注，不过滤会污染房间名、也会虚高"未落地"统计。
   * 默认过滤：面积("22.79m2")、纯数字/符号、防火门编号(FD:700X2350)、标高(H+0.250 / H-0.440)、
   * 门窗与饰面"余同"类标注、开洞/降板说明、上下箭头等。这些都不构成房间名。
   */
  const DROP_PATTERNS = [
    /^\d+(\.\d+)?\s*m2?$/i, // 面积
    /^[\d\.\s,:;、]+$/, // 纯数字符号
    /^FD[:：]/i, // 防火门编号
    /^[A-Z]?\d*[:：]?\s*\d+[Xx×]\d+/, // 门窗尺寸
    /^H[+\-]\d/i, // 标高
    /余同/, // "…（余同）"
    /看线|边线|铝板|涂料|栏板|悬窗|窗\b|降板|开洞|耐火砖|净面积/, // 饰面/构造标注
    /^(上|下|左|右)$/, // 箭头字
    /^[（(][^)）]*[)）]$/, // 纯括号备注
  ];
  const customDrop = ARG["room-name-drop"] ? [new RegExp(String(ARG["room-name-drop"]))] : [];
  const dropRes = customDrop.length ? customDrop : DROP_PATTERNS;
  const usable = texts.filter((t) => {
    const s = String(t.content).trim();
    if (!s) return false;
    return !dropRes.some((re) => re.test(s));
  });

  for (const room of roomRes.rooms) room.labels = [];
  const placedTexts = new Set();
  for (const t of usable) {
    const hits = roomRes.rooms.filter((r) => g.pointInPolygon(t.x, t.y, r.polygon));
    if (hits.length === 1) {
      hits[0].labels.push({ content: t.content, x: t.x, y: t.y, height: t.height, layer: t.layer, centerMode: t.centerMode, from: t.from });
      placedTexts.add(t);
    }
  }
  /*
   * 房间名文字没落进任何已检出房间 = 该处房间没算出来（墙缺口未闭合、房间被归并、或落在平面之外）。
   * 这是"房间识别是否覆盖整层"最直接的体检指标：这个数很大时，说明当前参数只覆盖了部分区域，
   * 设备即使落区成功也不能当成整层结论。
   */
  const unplaced = usable.filter((t) => !placedTexts.has(t));
  const unplacedUniq = [...new Set(unplaced.map((t) => t.content))];
  roomRes.unplacedTexts = { count: unplaced.length, unique: unplacedUniq.length, samples: unplacedUniq.slice(0, 30) };
  if (usable.length && unplaced.length / usable.length > 0.5) {
    warnings.push(
      `房间识别覆盖不足：${unplaced.length}/${usable.length} 条房间名文字没落进任何已检出房间（去重 ${unplacedUniq.length} 个名字）。当前参数只覆盖了部分区域，落区结果不能当整层结论。`
    );
  }
  roomRes.textSource = { entities: textRes.texts.length, fromBlocks: blockTextCount, usableAfterFilter: usable.length };
  /*
   * 房间名在 CAD 里常被拆成单字实体（"电梯" 画成 电、梯 两个 TEXT）。
   * 直接拼接会得到 "电 / 梯"。这里按行归并：同一行（Y 接近）按 X 排序拼接，
   * 行间用 / 分隔；字符间距过大时插入空格，避免把两个词粘成一个。
   */
  const nearTol = numArg("label-dedupe-tol", 200);
  const joinGap = numArg("label-join-gap", 1200);
  for (const room of roomRes.rooms) {
    const merged = mergeLabelFragments(room.labels, nearTol, joinGap);
    room.name = merged.text;
    room.nameGroups = merged.groups;
    room.nameDuplicates = merged.duplicates;
    room.nameAmbiguous = merged.groups > 1 || merged.gaps > 0;
  }
}

// ---------- ②b 平台位置编号（S3：位置编号 → 位置ID 唯一反查） ----------
const codeLayers = list(ARG["position-code-layers"]);
if (codeLayers.length) {
  const codeRes = extractTexts(wallBuf, { layers: codeLayers });
  const codes = codeRes.texts.map((t) => ({ content: String(t.content).trim(), x: t.center.x, y: t.center.y, layer: t.layer }));
  for (const room of roomRes.rooms) room.positionCodes = [];
  for (const c of codes) {
    if (!c.content) continue;
    const hits = roomRes.rooms.filter((r) => g.pointInPolygon(c.x, c.y, r.polygon));
    if (hits.length === 1) hits[0].positionCodes.push(c);
  }
  roomRes.positionCodeSource = { layer: codeLayers.join(","), count: codes.length };
}

const floorArg = strArg("floor") || "";
const buildingArg = strArg("building") || "";
let platformIndex = null;
const platformTable = strArg("space-xlsx") || strArg("space-csv");
if (platformTable) {
  try {
    platformIndex = buildPlatformIndex({
      file: platformTable,
      sheet: strArg("space-sheet"),
      headerRow: numArg("space-header-row", 1),
      building: buildingArg,
      buildingField: strArg("space-building-field"),
      floorField: strArg("space-floor-field"),
      codeField: strArg("space-code-field"),
      idField: strArg("space-id-field"),
    });
    if (platformIndex.missing.length) {
      blockers.push(`平台空间位置表缺少列：${platformIndex.missing.join("、")}（用 --space-*-field 指定真实列名）`);
      platformIndex = null;
    }
  } catch (error) {
    blockers.push(`平台空间位置表读取失败：${error.message}`);
  }
} else {
  warnings.push("未提供 --space-xlsx/--space-csv：平台位置ID链无法反查，平台位置状态一律阻断。");
}
if (blockers.length) {
  console.log("平台位置表闸门未通过，已停止：");
  for (const b of blockers) console.log(`  [!] ${b}`);
  emitBlockedArtifacts(strArg("outdir"), "S3_PLATFORM", blockers, warnings, {
    inputs: { walls: ARG.walls, wallLayers, spaceTable: platformTable || null },
    rooms: { count: roomRes.rooms.length, stats: roomRes.stats },
  });
  process.exit(1);
}

/*
 * 位置编号 → 位置ID：同一空间内必须只有一个位置编号，且该编号在平台表里唯一反查。
 * 多编号 = 同空间编号冲突（§3.7，阻断）；查不到 = 平台缺该空间（§7，新增空间待生成）。
 */
function resolvePlatform(room) {
  if (!platformIndex) return { status: "阻断", reason: "未提供平台空间位置表（--space-xlsx/--space-csv）" };
  const list0 = (room && room.positionCodes ? room.positionCodes : []).map((c) => c.content).filter(Boolean);
  const uniq = [...new Set(list0)];
  if (!uniq.length) return { status: "新增空间待生成", reason: "本房间内未检出位置编号文字（按 §7 走新增空间清单）" };
  if (uniq.length > 1) return { status: "阻断", reason: `同一空间检出多个位置编号：${uniq.join("/")}（§3.7 必须人工复核）` };
  const hit = lookupPlatform(platformIndex, buildingArg, floorArg, uniq[0]);
  if (!hit) return { status: "新增空间待生成", reason: `平台空间表查不到 (${buildingArg || "-"}, ${floorArg || "-"}, ${uniq[0]})` };
  if (hit.ids.size !== 1) return { status: "阻断", reason: `位置编号 ${uniq[0]} 唯一反查失败（匹配到 ${hit.ids.size} 条位置ID）` };
  return { status: "通过", positionId: [...hit.ids][0], code: uniq[0], name: [...hit.names].filter(Boolean)[0] || "" };
}

// 项目固定的排除名单（参数卡 scope.fixed_exclusions）：逐条匹配设备编号/标签，命中的行标固定排除。
const fixedExclusionList = new Set(
  (projectCardInfo?.card?.scope?.fixed_exclusions || [])
    .map((v) => String(typeof v === "object" && v ? v.id || v.device || v.name || "" : v).trim())
    .filter(Boolean)
);

// ---------- ③ 设备点位 ----------
const devicePath = strArg("devices-dxf");
if (devicePath && !fs.existsSync(devicePath)) {
  blockers.push(`设备图纸不存在：${devicePath}`);
}
const deviceBuf = devicePath && fs.existsSync(devicePath) ? readDxf(devicePath) : wallBuf;
const deviceMode = strArg("device-mode") || "block";
const deviceLayers = list(ARG["device-layers"]);
const deviceBlocks = list(ARG["device-blocks"]);

const dev = { devices: [], duplicates: [], blocksWithoutGeometry: [], stats: {} };
if (deviceMode === "block" || deviceMode === "both") {
  const parsed = parseBlocks(deviceBuf);
  const r = devicesFromBlocks(parsed, {
    layerPatterns: deviceLayers.length ? deviceLayers : null,
    blockPatterns: deviceBlocks.length ? deviceBlocks : null,
    dedupeTol: numArg("dedupe-tol", 1),
  });
  dev.devices = dev.devices.concat(r.devices);
  dev.duplicates = dev.duplicates.concat(r.duplicates);
  dev.blocksWithoutGeometry = dev.blocksWithoutGeometry.concat(r.blocksWithoutGeometry);
  dev.stats.block = r.stats;
}
if (deviceMode === "cluster" || deviceMode === "both") {
  const segs = extractSegments(deviceBuf, { layers: deviceLayers.length ? deviceLayers : null });
  const r = devicesFromSegments(segs.segments, {
    clusterTol: numArg("cluster-tol", 50),
    minSegments: numArg("min-cluster-segments", 1),
    maxClusterSegments: numArg("max-cluster-segments", 4000),
  });
  dev.devices = dev.devices.concat(r.devices);
  dev.stats.cluster = r.stats;
}
if (!dev.devices.length) {
  warnings.push("设备点位 0 个：检查 --device-mode / --device-layers / --device-blocks（先用 --inventory 看清单与块名）。");
}

// 设备编号文字：很多项目编号不在块属性里，而是旁边一行文字（MJ-12F-27 / JK-3F-12）。
// 距离匹配只产候选，歧义会显式标出交人工裁决。
const labelLayers = list(ARG["near-label-layers"]);
if (labelLayers.length && dev.devices.length) {
  const labelRes = extractTexts(deviceBuf, { layers: labelLayers });
  const patStr = strArg("near-label-regex");
  const pat = patStr ? new RegExp(patStr) : null;
  const maxDist = numArg("near-label-max", 2500);
  // 默认一对一：每个编号只能挂一台设备。两扇门挨近时各自独立取最近会互相抢号
  // （实测 12F 门禁：MJ-10 被 MJ-22 抢走）。要退回旧的"各自最近"用 --near-label-nearest。
  const oneToOne = !ARG["near-label-nearest"];
  attachNearestLabels(dev.devices, labelRes.texts, { maxDist, pattern: pat, oneToOne });
  dev.anchor = anchorCheck(dev.devices, labelRes.texts, pat, maxDist);
  dev.labelStats = {
    labelTexts: labelRes.texts.length,
    linked: dev.devices.filter((d) => d.label).length,
    ambiguous: dev.devices.filter((d) => d.labelAmbiguous).length,
    oneToOne,
    maxDist,
  };
} else if (dev.devices.length) {
  dev.labelStats = null;
}

/*
 * 编号锚点核对（内建闸门）。
 *
 * 逻辑：编号文字是图纸里的"地面真值"，每个编号应当恰好落到一台设备上。
 *   挂不上（orphan）——该编号附近没有任何设备，多为设备漏提或坐标口径不对
 *   被抢   （crowded）——该编号最近的那台设备已被别的编号占用，说明编号分配有冲突
 *   一对多 （shared）——同一个编号被分给多台设备
 * 这三类必须为 0，否则"编号"这一列不可信。
 */
function anchorCheck(devices, labelTexts, pattern, maxDist) {
  const pool = (labelTexts || []).filter((t) => (pattern ? pattern.test(String(t.content).trim()) : true));
  const usedBy = new Map();
  for (const d of devices) {
    if (!d.label) continue;
    const list = usedBy.get(d.label) || [];
    list.push(d);
    usedBy.set(d.label, list);
  }
  const orphan = [];
  const crowded = [];
  for (const t of pool) {
    const key = String(t.content).trim();
    let best = null;
    let bd = Infinity;
    for (const d of devices) {
      const dist = Math.hypot(d.cadX - t.insertPoint.x, d.cadY - t.insertPoint.y);
      if (dist < bd) {
        bd = dist;
        best = d;
      }
    }
    if (!(bd <= maxDist)) orphan.push({ label: key, nearestMm: Number.isFinite(bd) ? Number(bd.toFixed(0)) : null });
    else if (best && best.label && String(best.label).trim() !== key) crowded.push({ label: key, takenBy: best.label, nearestMm: Number(bd.toFixed(0)) });
  }
  const shared = [...usedBy.entries()].filter(([, l]) => l.length > 1).map(([label, l]) => ({ label, count: l.length }));
  const unlabeled = devices.filter((d) => !d.label).length;
  const linkedLabels = [...usedBy.keys()].length;
  return {
    labelTotal: pool.length,
    linkedLabels,
    unlabeledDevices: unlabeled,
    orphan,
    crowded,
    shared,
    /*
     * 判定口径：
     *   orphan（编号附近没有任何设备）        = 硬问题：设备漏提或坐标口径不对
     *   shared（一个编号挂多台设备）          = 硬问题：分配冲突
     *   crowded（编号的最近设备被别的编号占用）= **仅供复核**。
     *     全局最优分配下这是合法结果（另一台设备离该编号更远，但总距离更小），
     *     所以不算阻断，只提示人工看一眼。
     */
    pass: orphan.length === 0 && shared.length === 0,
  };
}

// ---------- 坐标系一致性 ----------
const wallBBox = coord.frameFromSegments(wallRes.segments);
const deviceBBox = coord.frameFromSegments(dev.devices.map((d) => ({ x1: d.cadX, y1: d.cadY, x2: d.cadX, y2: d.cadY })));
if (dev.devices.length && wallBBox && deviceBBox) {
  const interW = Math.max(0, Math.min(wallBBox.maxx, deviceBBox.maxx) - Math.max(wallBBox.minx, deviceBBox.minx));
  const interH = Math.max(0, Math.min(wallBBox.maxy, deviceBBox.maxy) - Math.max(wallBBox.miny, deviceBBox.miny));
  const overlap = (interW * interH) / Math.max(1e-9, deviceBBox.width * deviceBBox.height);
  deviceBBox.overlapWithRooms = overlap;
  if (overlap < 0.5) {
    blockers.push(
      `设备点位与墙线的坐标系对不上（设备包围盒与墙线包围盒重叠仅 ${(overlap * 100).toFixed(1)}%）。` +
        "两者必须来自同一坐标系；来自不同文件/图框时先统一坐标系再做落区。"
    );
  }
}

// ---------- ④ 落区 + XY ----------
function rotateCad(x, y) {
  switch (rotate) {
    case 90:
      return { x: y, y: -x };
    case 180:
      return { x: -x, y: -y };
    case 270:
      return { x: -y, y: x };
    default:
      return { x, y };
  }
}
let effFrame = frame;
if (rotate !== 0) {
  const corners = [
    [frame.minx, frame.miny],
    [frame.maxx, frame.miny],
    [frame.maxx, frame.maxy],
    [frame.minx, frame.maxy],
  ].map(([x, y]) => rotateCad(x, y));
  effFrame = coord.normalizeFrame({
    minx: Math.min(...corners.map((c) => c.x)),
    maxx: Math.max(...corners.map((c) => c.x)),
    miny: Math.min(...corners.map((c) => c.y)),
    maxy: Math.max(...corners.map((c) => c.y)),
  });
}
const canvas = coord.canvasSize(effFrame, scale);

const rows = [];
let outOfCanvas = 0;
let notAssigned = 0;
const boundaryTol = numArg("boundary-tol", 50);
// 贴墙高风险距离：判定点在房间内但距墙小于该值 → 几何不能定侧，必须"待人工确认"
// （evidence-gates §3.2a/§8；实测某项目贴墙箱距墙 21~153mm，正落在该区间）。
const onWallTol = numArg("on-wall-tol", 300);
const xyzMode = strArg("xyz-mode") || projectCardInfo?.card?.execution?.xyz_mode || projectCardInfo?.card?.coordinates?.xyz_mode || "required";
const zFixed = (() => {
  const raw = strArg("z-value") ?? projectCardInfo?.card?.execution?.z_value ?? projectCardInfo?.card?.coordinates?.z_value;
  const n = Number(raw);
  return raw != null && String(raw) !== "" && Number.isFinite(n) ? n : null;
})();
// xy_only 必须在参数卡里显式声明并给出替代证据/确认来源，声明文本进 na_declarations。
const naDeclarationText =
  strArg("na-declarations") || projectCardInfo?.card?.execution?.na_declarations || projectCardInfo?.card?.coordinates?.na_declarations || "";

for (let deviceIndex = 0; deviceIndex < dev.devices.length; deviceIndex++) {
  const d = dev.devices[deviceIndex];
  const hits = roomRes.rooms.filter((r) => g.pointInPolygon(d.cadX, d.cadY, r.polygon));
  let status;
  let room = null;
  let candidates = [];
  if (hits.length === 1) {
    const dist = g.distToPolygonBoundary(d.cadX, d.cadY, hits[0].polygon);
    if (hits[0].simple === false) {
      // 多边形自交/退化：空间边界本身不成立，属结构性失败 → 阻断（§3.4 第五类结果）。
      status = "空间边界无效";
    } else if (dist <= boundaryTol) {
      status = "落在边界容差内待确认";
      room = hits[0];
    } else if (dist <= onWallTol) {
      status = `贴墙待确认（距墙 ${dist.toFixed(0)}mm < on_wall_tol ${onWallTol}mm）`;
      room = hits[0];
    } else {
      status = "唯一落入";
      room = hits[0];
    }
  } else if (hits.length > 1) {
    status = "同时落入多个空间待确认";
    room = hits[0];
  } else {
    /*
     * 落不进任何房间时，最常见也最容易被误判成"失败"的情况是：
     *   **设备本身装在门上**（门禁锁、门磁、闭门器…），点位正落在门洞/墙体带里。
     * 这时它在几何上本就不该"在房间内"。正确做法是列出两侧相邻空间作为候选交人工裁决，
     * 而不是报"未落入"，也不是随便挑一个最近的——最近的那个可能正是门外那一侧。
     */
    const near = [];
    for (const r of roomRes.rooms) {
      const dist = g.distToPolygonBoundary(d.cadX, d.cadY, r.polygon);
      if (dist <= onWallTol) near.push({ index: r.index, name: r.name || null, distanceMm: Number(dist.toFixed(1)) });
    }
    near.sort((a, b) => a.distanceMm - b.distanceMm);
    candidates = near;
    if (near.length) {
      status = `落在墙体/门洞上待确认（${near.length} 个相邻空间）`;
      room = roomRes.rooms[near[0].index] || null;
    } else {
      status = "未落入任何空间";
      notAssigned++;
      let best = null;
      let bd = Infinity;
      for (const r of roomRes.rooms) {
        const dist = g.distToPolygonBoundary(d.cadX, d.cadY, r.polygon);
        if (dist < bd) {
          bd = dist;
          best = r;
        }
      }
      if (best) d.nearestRoom = { index: best.index, name: best.name || null, distanceMm: Number(bd.toFixed(1)) };
    }
  }

  const rot = rotateCad(d.cadX, d.cadY);
  const xy = coord.cadToCanvas(rot.x, rot.y, effFrame, scale, null);
  const yv = flipY ? xy.y : canvas.height - xy.y;
  const xr = coord.round(xy.x, decimals);
  const yr = coord.round(yv, decimals);
  if (xr < 0 || yr < 0 || xr > canvas.width || yr > canvas.height) outOfCanvas++;

  let roomStatus = roomStatusFromSpatial(status);
  if (d.labelAmbiguous) roomStatus = "待人工确认";

  // 第二条独立证据路径：几何包含 + 视线拓扑必须得到同一结论（§3.5）。
  // 锚点取"安全内部点"与"最近的房间内文字（房名/位置编号）"：只要设备能看见其中任意一个，
  // 就认为两条路径一致；凹形房间里绕角无法直视安全点属于几何形状所致，不应误判为冲突。
  let topologyNote = "";
  if (roomStatus === "通过" && room) {
    const anchors = [];
    if (room.safetyPoint) anchors.push({ x: room.safetyPoint.x, y: room.safetyPoint.y, kind: "安全内部点" });
    const roomTexts = (room.labels || []).concat(room.positionCodes || []);
    let nearestText = null;
    let nearestDist = Infinity;
    for (const t of roomTexts) {
      const dd = Math.hypot(t.x - d.cadX, t.y - d.cadY);
      if (dd < nearestDist) {
        nearestDist = dd;
        nearestText = t;
      }
    }
    if (nearestText) anchors.push({ x: nearestText.x, y: nearestText.y, kind: "房间内文字" });
    const blocked = anchors.map((a) => ({ anchor: a, hit: segmentHitsWalls(d.cadX, d.cadY, a.x, a.y, wallRes.segments, onWallTol) }));
    if (anchors.length && blocked.every((b) => b.hit)) {
      const first = blocked.find((b) => b.hit).hit;
      roomStatus = "待人工确认";
      status = "几何包含与视线拓扑不一致待确认";
      topologyNote = `${anchors.length} 个锚点全部被墙挡住，最近一个交点在 (${first.x}, ${first.y})，距设备 ${first.distanceMm}mm，说明设备与该空间内部锚点不在同一连通腔`;
    }
  }

  // S3：位置编号 → 位置ID。房间没定下来时无法反查，按阻断处理并写明原因。
  const platform = room ? resolvePlatform(room) : { status: "阻断", reason: "房间归属未唯一确定，无法执行位置编号反查" };
  const platformStatus = platform.status;
  const xyzStatus = xyzMode === "xy_only" ? "不适用" : zFixed != null ? "通过" : "参数缺失";
  const pointId = d.label || d.handle || `UNIV-${String(deviceIndex + 1).padStart(6, "0")}`;
  const exclusionHit = fixedExclusionList.has(String(d.handle || "")) || fixedExclusionList.has(String(d.label || ""));
  const reviewRow = {
    deviceId: d.handle || "",
    pointId,
    label: d.label || "",
    labelDistance: d.labelDistance == null ? "" : d.labelDistance,
    labelAmbiguous: d.labelAmbiguous ? "是" : "",
    name: room && room.name ? room.name : d.block || d.layer,
    floor: floorArg,
    roomNo: platform.name || (room && room.name ? room.name : ""),
    roomIndex: room ? room.index : "",
    x: xr,
    y: yr,
    status,
    topologyNote,
    source: d.source,
    block: d.block || "",
    layer: d.layer || "",
    clearance: room ? Number(g.distToPolygonBoundary(d.cadX, d.cadY, room.polygon).toFixed(1)) : "",
    candidateRooms: candidates.map((c) => `${c.index}${c.name ? ":" + c.name : ""}@${c.distanceMm}`).join(" | "),
    candidateCount: candidates.length,
    positionId: platform.positionId || "",
    positionCode: platform.code || "",
    z: xyzStatus === "通过" ? coord.round(zFixed, decimals) : "",
    roomStatus,
    platformStatus,
    platformReason: platform.reason || "",
    xyzStatus,
    naDeclarations: xyzStatus === "不适用" ? naDeclarationText : "",
    fixedExclusion: exclusionHit,
    device: d,
  };
  reviewRow.finalUploadStatus = deriveFinalUploadStatus(reviewRow);
  reviewRow.gateReasons = makeGateReasons(reviewRow);
  if (platform.reason && platformStatus !== "通过") reviewRow.gateReasons.push(platform.reason);
  if (topologyNote) reviewRow.gateReasons.push(`两条证据路径不一致：${topologyNote}`);
  reviewRow.reasonCodes = makeReasonCodes(reviewRow);
  reviewRow.rowKey = `${floorArg}|${reviewRow.pointId}`;
  reviewRow.projectCardRef = projectCardInfo ? projectCardInfo.path : "";
  reviewRow.ruleVersion = "设备点位视觉审查skill-v1.2.0";
  reviewRow.adapterName = "run-universal@1";
  reviewRow.stageStatus = `S2_SPACE=${roomStatus};S3_PLATFORM=${platformStatus};S4_XYZ=${xyzStatus}`;
  reviewRow.sourceVersionRefs = ARG.walls;
  reviewRow.evidenceRefs = [`device:${reviewRow.deviceId || reviewRow.rowKey}`]
    .concat(room ? [`room:${room.index}`] : [])
    .concat(platform.positionId ? [`position:${platform.positionId}`] : []);
  reviewRow.negativeEvidenceRefs = room ? [] : ["space:not-uniquely-contained"];
  rows.push(reviewRow);
}

// ---------- 底图尺寸核对 ----------
let bgCheck = null;
if (strArg("bg-image")) {
  if (!fs.existsSync(strArg("bg-image"))) {
    blockers.push(`底图不存在：${strArg("bg-image")}`);
  }
  const buf = fs.existsSync(strArg("bg-image")) ? fs.readFileSync(strArg("bg-image")) : Buffer.alloc(0);
  const isPng = buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47;
  if (isPng) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    const match = Math.abs(w - canvas.width) <= 2 && Math.abs(h - canvas.height) <= 2;
    bgCheck = { image: strArg("bg-image"), imageW: w, imageH: h, canvasW: Number(canvas.width.toFixed(1)), canvasH: Number(canvas.height.toFixed(1)), match };
    if (!match) {
      blockers.push(
        `画布尺寸(${canvas.width.toFixed(0)}×${canvas.height.toFixed(0)}) 与底图(${w}×${h}) 不一致，说明图框/比例/旋转不对。调整 --frame / --scale / --rotate 后重跑。`
      );
    }
  } else {
    warnings.push(`--bg-image 只支持 PNG 尺寸核对：${strArg("bg-image")}`);
  }
}

// ---------- 输出 ----------
const outdir = strArg("outdir");
if (outdir) fs.mkdirSync(outdir, { recursive: true });

function writeCsv(file, header, data) {
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  fs.writeFileSync(file, "\uFEFF" + [header, ...data].map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n", "utf8");
}

if (outdir) {
  fs.writeFileSync(
    path.join(outdir, "rooms.json"),
    JSON.stringify(
      { params: { frame: effFrame, frameSource, scale, rotate, flipY, roomOpts }, rooms: roomRes.rooms, bridges: roomRes.bridges, stats: roomRes.stats },
      null,
      2
    ),
    "utf8"
  );
  writeCsv(
    path.join(outdir, "devices.csv"),
    [
      "设备编号",
      "编号文字",
      "编号距离mm",
      "编号歧义",
      "名称",
      "楼层",
      "房间号",
      "空间序号",
      "位置ID",
      "X坐标",
      "Y坐标",
      "Z坐标",
      "落区状态",
      "候选空间",
      "候选数",
      "来源",
      "块名",
      "图层",
      "净空mm",
      "房间状态",
      "平台位置状态",
      "XYZ状态",
      "最终上传状态",
      "阻断原因",
    ],
    rows.map((r) => [
      r.deviceId,
      r.label,
      r.labelDistance,
      r.labelAmbiguous,
      r.name,
      r.floor,
      r.roomNo,
      r.roomIndex,
      r.positionId,
      r.x,
      r.y,
      r.z,
      r.status,
      r.candidateRooms,
      r.candidateCount,
      r.source,
      r.block,
      r.layer,
      r.clearance,
      r.roomStatus,
      r.platformStatus,
      r.xyzStatus,
      r.finalUploadStatus,
      r.gateReasons.join("；"),
    ])
  );

  writeCsv(
    path.join(outdir, "审查表.csv"),
    [
      "点位编号",
      "设备编号",
      "编号文字",
      "名称",
      "楼层",
      "房间号",
      "空间序号",
      "位置ID",
      "位置编号",
      "CAD_X",
      "CAD_Y",
      "X坐标",
      "Y坐标",
      "Z坐标",
      "落区状态",
      "拓扑校验",
      "平台位置说明",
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
      "na_declarations",
      "固定排除",
      "来源",
      "块名",
      "图层",
    ],
    rows.map((r) => [
      r.pointId,
      r.deviceId,
      r.label,
      r.name,
      r.floor,
      r.roomNo,
      r.roomIndex,
      r.positionId,
      r.positionCode,
      r.device.cadX,
      r.device.cadY,
      r.x,
      r.y,
      r.z,
      r.status,
      r.topologyNote,
      r.platformReason,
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
      r.evidenceRefs.join("；"),
      r.negativeEvidenceRefs.join("；"),
      r.stageStatus,
      r.reasonCodes.join("；"),
      r.naDeclarations,
      r.fixedExclusion ? "是" : "否",
      r.source,
      r.block,
      r.layer,
    ])
  );

  // 候选表保留全部计算结果；唯一可上传文件只能接收最终状态为“可上传”的行。
  const importHeader = ["点位编号", "名称", "楼层", "房间号", "X坐标", "Y坐标", "坐标来源", "备注"];
  const importRows = rows
    .filter((r) => r.finalUploadStatus === "可上传")
    .map((r) => [r.pointId, r.name, r.floor, r.roomNo, r.x, r.y, "AI计算", r.finalUploadStatus]);
  writeCsv(
    path.join(outdir, "候选导入表.csv"),
    importHeader,
    rows.map((r) => [r.pointId, r.name, r.floor, r.roomNo, r.x, r.y, "AI计算", r.status])
  );
  writeCsv(path.join(outdir, "导入表.csv"), importHeader, importRows);
}

const byStatus = new Map();
for (const r of rows) byStatus.set(r.status, (byStatus.get(r.status) || 0) + 1);
const roomsWithName = roomRes.rooms.filter((r) => r.name).length;
const reviewSummary = summarizeRows(rows);
const effectiveRows = rows.filter((r) => r.finalUploadStatus !== "固定排除");
const reviewBlockers = [];
if (!projectCardInfo) reviewBlockers.push("未提供项目参数卡，缺少项目级来源、坐标和例外边界");
if (!rows.length) reviewBlockers.push("没有设备审查行，不能形成可上传文件");
// 固定排除是合法状态：它必须排除出上传文件，但不构成阻断（evidence-gates §0.4/§5）。
if (effectiveRows.length && effectiveRows.some((r) => r.finalUploadStatus !== "可上传")) {
  reviewBlockers.push(`V2 上传硬闸门未通过：${reviewSummary.uploadable}/${effectiveRows.length} 行可上传；其余行只能进入审查表/候选表`);
}
const allBlockers = [...blockers, ...reviewBlockers];

const report = {
  generatedAt: new Date().toISOString(),
  contract: { name: "V2-common-review", version: "1", stage: "S5_REVIEW", finalStatusDerived: true },
  projectCard: projectCardInfo
    ? { file: projectCardInfo.path, validation: projectCardValidation, targetMode: projectCardInfo.card.meta?.target_mode || null, cardVersion: projectCardInfo.card.meta?.card_version || null }
    : null,
  inputs: { walls: ARG.walls, devices: strArg("devices-dxf") || ARG.walls, wallLayers, deviceMode, deviceLayers, deviceBlocks, textLayers },
  params: { frameSource, frame: effFrame, scale, rotate, flipY, decimals, roomOpts, boundaryTol },
  gating: {
    blockers: allBlockers,
    geometryBlockers: blockers,
    reviewBlockers,
    warnings,
    xyzMode,
    zFixed,
    onWallTol,
    platformTable: platformIndex ? { file: platformIndex.file, sheet: platformIndex.sheet, rowsRead: platformIndex.rowsRead } : null,
  },
  rooms: {
    count: roomRes.rooms.length,
    named: textLayers.length ? roomsWithName : null,
    stats: roomRes.stats,
    textSource: roomRes.textSource || null,
    unplacedTexts: roomRes.unplacedTexts || null,
  },
  devices: {
    count: dev.devices.length,
    perStatus: Object.fromEntries(byStatus),
    review: reviewSummary,
    outOfCanvas,
    notAssigned,
    stats: dev.stats,
    labelStats: dev.labelStats || null,
    anchor: dev.anchor || null,
    labelAmbiguous: rows.filter((r) => r.labelAmbiguous).length,
    duplicateGroups: dev.duplicates.length,
    blocksWithoutGeometry: dev.blocksWithoutGeometry,
  },
  wallBlocks: wallRes.blockExpansion || null,
  canvas: { size: canvas, bgCheck },
  samples: rows.slice(0, 5).map((r) => ({ id: r.deviceId, x: r.x, y: r.y, status: r.status, roomIndex: r.roomIndex, finalUploadStatus: r.finalUploadStatus })),
};
if (outdir) fs.writeFileSync(path.join(outdir, "report.json"), JSON.stringify(report, null, 2), "utf8");

if (outdir) {
  const importKind = allBlockers.length ? "blocked_upload_placeholder" : "upload";
  const importRole = allBlockers.length ? "process" : "final";
  const manifestNames = [
    ["rooms.json", "geometry", null, "process"],
    ["devices.csv", "evidence", rows.length, "process"],
    ["审查表.csv", "audit_rows", rows.length, "process"],
    ["候选导入表.csv", "candidate", rows.length, "process"],
    ["导入表.csv", importKind, reviewSummary.uploadable, importRole],
    ["report.json", "report", null, "process"],
  ];
  const outputs = manifestNames
    .map(([name, kind, rowCount, role]) => {
      const file = path.join(outdir, name);
      if (!fs.existsSync(file)) return null;
      return {
        name,
        kind,
        role,
        path: file,
        bytes: fs.statSync(file).size,
        sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
        row_count: rowCount,
      };
    })
    .filter(Boolean);
  const stage = (id, status, reasonRefs = []) => ({ id, status, reason_refs: reasonRefs, output_refs: [] });
  // "用户锁定通过"仅是房间维度的合法通过值（evidence-gates.md §0.4），平台/XYZ 维度不认
  const roomBlocked = effectiveRows.some((r) => r.roomStatus === "阻断");
  const roomReview = effectiveRows.some((r) => !["通过", "用户锁定通过", "不适用"].includes(r.roomStatus));
  const platformClosed = effectiveRows.length > 0 && effectiveRows.every((r) => ["通过", "不适用"].includes(r.platformStatus));
  const xyzClosed = effectiveRows.length > 0 && effectiveRows.every((r) => ["通过", "不适用"].includes(r.xyzStatus));
  const stages = [
    stage("S0_INPUT", projectCardInfo && projectCardValidation?.ok && !blockers.some((b) => /参数卡/.test(b)) ? "PASS" : "BLOCKED"),
    stage("S1_ENTITY", dev.devices.length ? "PASS" : "BLOCKED"),
    stage("S2_SPACE", roomBlocked ? "BLOCKED" : roomReview ? "REVIEW" : rows.length ? "PASS" : "BLOCKED"),
    stage("S3_PLATFORM", platformClosed ? "PASS" : "BLOCKED"),
    stage("S4_XYZ", xyzClosed ? "PASS" : xyzMode === "xy_only" ? "N/A" : "BLOCKED"),
    stage("S5_ROW", reviewSummary.deferred ? "REVIEW" : rows.length ? "PASS" : "BLOCKED"),
    stage("S6_CLOSURE", allBlockers.length ? "BLOCKED" : "PASS"),
    stage("S7_RELEASE", allBlockers.length ? "BLOCKED" : "PASS"),
  ];
  const manifest = {
    generatedAt: new Date().toISOString(),
    schema_version: "evidence-gates.v1",
    rule_version: "设备点位视觉审查skill-v1.2.0",
    project_card: projectCardInfo ? { path: projectCardInfo.path, version: projectCardInfo.card.meta?.card_version || null } : null,
    adapter: { name: "run-universal", version: "1", overrides: [] },
    stages,
    counts: (() => {
      // 暂缓行按"任一维度阻断/参数缺失"与"其余待确认"互斥划分，避免 review/blocked 重复计数
      const deferred = rows.filter((r) => r.finalUploadStatus === "暂缓上传");
      const blocked = deferred.filter((r) => ["阻断", "参数缺失"].some((v) => [r.roomStatus, r.platformStatus, r.xyzStatus].includes(v))).length;
      return {
        source: dev.devices.length,
        valid: rows.length - reviewSummary.excluded,
        uploadable: reviewSummary.uploadable,
        review: deferred.length - blocked,
        blocked,
        excluded: reviewSummary.excluded,
      };
    })(),
    outputs,
    release: { status: allBlockers.length ? "暂缓上传" : "通过，可上传", upload_file: allBlockers.length ? null : path.join(outdir, "导入表.csv"), blockers: allBlockers },
  };
  fs.writeFileSync(path.join(outdir, "output-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

console.log(`墙线来源: ${ARG.walls}   图层 ${wallLayers.join(", ")}`);
console.log(`设备来源: ${report.inputs.devices}   模式 ${deviceMode}`);
console.log(
  `封闭空间: ${roomRes.rooms.length} 个（桥接 ${roomRes.bridges.length}，丢弃小/不成环 ${roomRes.stats.droppedSmallOrUntraceable}）${
    textLayers.length ? `，其中 ${roomsWithName} 个匹配到房间名` : ""
  }`
);
if (roomRes.unplacedTexts) {
  const u = roomRes.unplacedTexts;
  console.log(`房间识别覆盖: ${u.count} 条房间名文字没落进任何房间（去重 ${u.unique} 个）`);
}
console.log(`设备点位: ${dev.devices.length} 个`);
for (const [k, v] of [...byStatus.entries()].sort((a, b) => b[1] - a[1])) console.log(`    ${String(v).padStart(6)}  ${k}`);
if (dev.labelStats) {
  console.log(
    `编号文字: 阈值 ${dev.labelStats.maxDist}mm 内挂上 ${dev.labelStats.linked}/${dev.devices.length}，其中歧义 ${dev.labelStats.ambiguous}（歧义必须人工裁决，不能直接采信）`
  );
}
if (dev.anchor) {
  const a = dev.anchor;
  console.log(
    `编号锚点核对: 编号 ${a.labelTotal} 个 -> 落到 ${a.linkedLabels} 个；挂不上 ${a.orphan.length}；被抢 ${a.crowded.length}；一号多机 ${a.shared.length}；无编号设备 ${a.unlabeledDevices}  => ${a.pass ? "通过" : "未通过"}`
  );
  for (const o of a.orphan.slice(0, 8)) console.log(`    [!] 挂不上 ${o.label}（最近设备 ${o.nearestMm == null ? "无" : o.nearestMm + "mm"}）`);
  for (const c of a.crowded.slice(0, 8)) console.log(`    [复核] 非最近设备 ${c.label}（最近那台已被 ${c.takenBy} 占用，${c.nearestMm}mm）`);
  for (const s of a.shared.slice(0, 8)) console.log(`    [!] 一号多机 ${s.label} -> ${s.count} 台`);
  if (!a.pass) warnings.push("编号锚点核对未通过：编号列不可信，必须人工裁决后才能交付。");
  else if (a.crowded.length) warnings.push(`编号锚点核对通过，但有 ${a.crowded.length} 个编号未落在其最近设备上（全局最优分配的正常结果），建议人工扫一眼。`);
}
if (wallRes.blockExpansion) console.log(`块内取墙: 从块参照展开补入 ${wallRes.blockExpansion.added} 段墙线`);
console.log(`图框: ${frameSource}  ${effFrame.minx.toFixed(0)},${effFrame.miny.toFixed(0)} → ${effFrame.maxx.toFixed(0)},${effFrame.maxy.toFixed(0)}`);
console.log(`画布: ${canvas.width.toFixed(0)} × ${canvas.height.toFixed(0)}（scale=${scale} rotate=${rotate} flipY=${flipY}）`);
if (bgCheck) console.log(`底图核对: ${bgCheck.imageW}×${bgCheck.imageH} → ${bgCheck.match ? "一致" : "不一致（已阻断）"}`);
if (outOfCanvas) console.log(`[!] 越出画布的点: ${outOfCanvas}（图框/比例/旋转需要调整）`);
if (dev.duplicates.length) console.log(`[!] 同坐标重复设备组: ${dev.duplicates.length}（已如实列出，未静默去重）`);

if (warnings.length) console.log(`\n提示:\n- ${warnings.join("\n- ")}`);
if (allBlockers.length) console.log(`\n结论: 暂缓上传（${allBlockers.length} 个阻断）\n- ${allBlockers.join("\n- ")}`);
else console.log(`\n结论: 通过，可上传（${reviewSummary.uploadable} 个点位${reviewSummary.excluded ? `，另有固定排除 ${reviewSummary.excluded} 个未写入` : ""}）`);
if (outdir) console.log(`\n输出目录: ${outdir}（rooms.json / devices.csv / 审查表.csv / 候选导入表.csv / 导入表.csv / report.json / output-manifest.json）`);
process.exit(allBlockers.length ? 1 : 0);
