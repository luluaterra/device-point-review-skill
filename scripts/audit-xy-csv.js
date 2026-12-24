#!/usr/bin/env node
/*
 * audit-xy-csv.js —— XY 导入 CSV 结构闸门
 *
 * 用途：产出后先自检，再谈能不能上传。只读，不修改文件。
 *
 * 用法:
 *   node audit-xy-csv.js --csv <产出.csv> [--template <模板.xlsx>] [--sheet 名] [--header 行号]
 *        [--columns "点位编号,名称,楼层,房间号,X坐标,Y坐标,坐标来源,备注"]
 *        [--frame "minx,miny,maxx,maxy"] [--decimals 3] [--json]
 *
 * 检查：列名与模板一致、空行、点位编号唯一且非空、X/Y 成对与数值、坐标是否越出图框、
 *       楼层格式、长标识符是否被写成科学计数法。发现阻断问题时退出码为 1。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const x = require(path.join(__dirname, "lib", "xlsx.js"));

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
if (!ARG.csv) {
  console.error('用法: node audit-xy-csv.js --csv <产出.csv> [--template <模板.xlsx>] [--sheet 名] [--header 行号] [--frame "minx,miny,maxx,maxy"] [--decimals 3] [--json]');
  process.exit(2);
}

const problems = [];
const warnings = [];

// CSV 解析：支持引号、逗号、换行；去 BOM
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
  return rows;
}

const raw = fs.readFileSync(ARG.csv);
const text = raw.toString("utf8");
if (!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf)) {
  warnings.push("CSV 没有 UTF-8 BOM；Excel 直接打开中文可能乱码（建议 utf-8-sig）");
}
const rows = parseCsv(text).filter((r) => r.some((c) => String(c).trim() !== ""));
if (!rows.length) {
  console.error("CSV 为空");
  process.exit(1);
}

const header = rows[0].map((h) => String(h).trim());
const dataRows = rows.slice(1);

let expected = null;
if (ARG.template) {
  const wb = x.readWorkbook(ARG.template);
  const sheetName = ARG.sheet || (wb.sheets.find((s) => s.state === "visible") || {}).name;
  const sheet = x.readSheet(wb, sheetName);
  const hm = x.headerMap(sheet, wb, ARG.header ? Number(ARG.header) : 1);
  expected = hm.columns.map((c) => c.name);
} else if (ARG.columns) {
  expected = String(ARG.columns).split(",").map((s) => s.trim()).filter(Boolean);
}

if (expected) {
  const missing = expected.filter((c) => !header.includes(c));
  const extra = header.filter((c) => !expected.includes(c));
  if (missing.length) problems.push(`缺少模板列: ${missing.join(", ")}`);
  if (extra.length) problems.push(`多出模板没有的列: ${extra.join(", ")}`);
  const expOrder = expected.filter((c) => header.includes(c)).join(",");
  const gotOrder = header.filter((c) => expected.includes(c)).join(",");
  if (expOrder !== gotOrder) problems.push("列顺序与模板不一致（若平台按键位导入需修正）");
}

function findCol(candidates) {
  for (const c of candidates) {
    const i = header.indexOf(c);
    if (i >= 0) return i;
  }
  return -1;
}
const cPoint = findCol(["点位编号", "point_id", "pointId"]);
const cName = findCol(["名称", "点位名称"]);
const cFloor = findCol(["楼层", "floor"]);
const cRoom = findCol(["房间号", "room"]);
const cX = findCol(["X坐标", "X", "x"]);
const cY = findCol(["Y坐标", "Y", "y"]);
const cSrc = findCol(["坐标来源", "source"]);

if (cX < 0 || cY < 0) problems.push("找不到 X/Y 坐标列（模板列名需为 X坐标 / Y坐标）");
if (cPoint < 0) warnings.push("找不到点位编号列，无法检查唯一性");

const frame = ARG.frame ? String(ARG.frame).split(",").map(Number) : null;
if (frame && (frame.length !== 4 || frame.some((n) => !Number.isFinite(n)))) {
  problems.push("--frame 参数格式应为 minx,miny,maxx,maxy");
}
const maxDecimals = ARG.decimals != null ? Number(ARG.decimals) : null;

const seen = new Map();
const dupPoints = [];
let emptyXY = 0;
let pairedXY = 0;
let outOfFrame = 0;
const outOfFrameSamples = [];
let badNumeric = 0;
const badNumericSamples = [];
let badDecimals = 0;
let scientific = 0;
const sciSamples = [];
let badFloor = 0;
const floorSamples = [];
const sourceCounts = new Map();

for (let i = 0; i < dataRows.length; i++) {
  const r = dataRows[i];
  const excelRow = i + 2;
  const point = cPoint >= 0 ? String(r[cPoint] ?? "").trim() : "";
  const xv = cX >= 0 ? String(r[cX] ?? "").trim() : "";
  const yv = cY >= 0 ? String(r[cY] ?? "").trim() : "";

  if (cPoint >= 0) {
    if (!point) problems.push(`第 ${excelRow} 行点位编号为空`);
    else if (seen.has(point)) dupPoints.push({ row: excelRow, point, first: seen.get(point) });
    else seen.set(point, excelRow);
  }

  if ((xv === "") !== (yv === "")) {
    problems.push(`第 ${excelRow} 行 X/Y 不成对（X="${xv}" Y="${yv}"）`);
  } else if (xv === "" && yv === "") emptyXY++;
  else {
    pairedXY++;
    const xn = Number(xv);
    const yn = Number(yv);
    if (!Number.isFinite(xn) || !Number.isFinite(yn)) {
      badNumeric++;
      if (badNumericSamples.length < 5) badNumericSamples.push({ row: excelRow, x: xv, y: yv });
    } else {
      if (frame) {
        const [minx, miny, maxx, maxy] = frame;
        const outX = xn < Math.min(minx, maxx) || xn > Math.max(minx, maxx);
        const outY = yn < Math.min(miny, maxy) || yn > Math.max(miny, maxy);
        if (outX || outY) {
          outOfFrame++;
          if (outOfFrameSamples.length < 5) outOfFrameSamples.push({ row: excelRow, x: xn, y: yn });
        }
      }
      if (maxDecimals != null) {
        for (const v of [xv, yv]) {
          const m = /^-?\d+(?:\.(\d+))?$/.exec(v);
          if (!m) continue;
          const d = m[1] ? m[1].length : 0;
          if (d > maxDecimals) badDecimals++;
        }
      }
    }
  }

  const floor = cFloor >= 0 ? String(r[cFloor] ?? "").trim() : "";
  if (floor && !/^(B\d+|M\d+|\d+)F(JC)?$/i.test(floor)) {
    badFloor++;
    if (floorSamples.length < 5) floorSamples.push({ row: excelRow, floor });
  }

  for (const col of [cPoint, cRoom, cName].filter((c) => c >= 0)) {
    const v = String(r[col] ?? "").trim();
    if (/^-?\d+(\.\d+)?[eE][+-]?\d+$/.test(v)) {
      scientific++;
      if (sciSamples.length < 5) sciSamples.push({ row: excelRow, col: header[col], value: v });
    }
  }

  if (cSrc >= 0) {
    const v = String(r[cSrc] ?? "").trim() || "(空)";
    sourceCounts.set(v, (sourceCounts.get(v) || 0) + 1);
  }
}

if (dupPoints.length) {
  problems.push(
    `点位编号重复 ${dupPoints.length} 处，例: ` + dupPoints.slice(0, 5).map((d) => `第${d.row}行=${d.point}(首次第${d.first}行)`).join("; ")
  );
}
if (badNumeric) problems.push(`X/Y 非数值 ${badNumeric} 处: ` + JSON.stringify(badNumericSamples));
if (outOfFrame) problems.push(`坐标越出图框 ${outOfFrame} 处: ` + JSON.stringify(outOfFrameSamples));
if (scientific) problems.push(`出现科学计数法 ${scientific} 处: ` + JSON.stringify(sciSamples));
if (badDecimals) warnings.push(`小数位超过设定 ${maxDecimals} 位的单元格 ${badDecimals} 个`);
if (badFloor) warnings.push(`楼层格式不符合 1F/B1F/5FJC 的 ${badFloor} 个: ` + JSON.stringify(floorSamples));
if (!dataRows.length) problems.push("没有数据行");
if (emptyXY > 0) warnings.push(`X/Y 同时为空的行 ${emptyXY} 行（需确认是否属于"无坐标入库"的授权范围）`);

const summary = {
  file: ARG.csv,
  header,
  dataRows: dataRows.length,
  uniquePoints: seen.size,
  pairedXY,
  emptyXY,
  sources: Object.fromEntries(sourceCounts),
};

if (ARG.json) {
  console.log(JSON.stringify({ summary, problems, warnings }, null, 2));
} else {
  console.log(`文件: ${summary.file}`);
  console.log(`列(${header.length}): ${header.join(" | ")}`);
  console.log(`数据行: ${summary.dataRows}，唯一点位编号: ${summary.uniquePoints}`);
  console.log(`X/Y 成对: ${summary.pairedXY}，同时为空: ${summary.emptyXY}`);
  if (Object.keys(summary.sources).length) console.log(`坐标来源: ${JSON.stringify(summary.sources)}`);
  if (warnings.length) console.log(`\n提示:\n- ${warnings.join("\n- ")}`);
  console.log(problems.length ? `\n结论: 发现 ${problems.length} 个阻断问题\n- ${problems.join("\n- ")}` : "\n结论: 结构闸门通过（不代表空间归属正确）");
}

process.exit(problems.length ? 1 : 0);
