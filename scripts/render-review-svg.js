#!/usr/bin/env node
/*
 * render-review-svg.js —— 生成审核图（把点位叠到底图上）
 *
 * 用途：审查完成后必须"抽样回投图纸/底图"看点位有没有跑出空间。本脚本把产出 CSV 里的点位
 *       叠到楼层底图 PNG 上，输出 SVG 审核图，供人工或视觉模型复核。只读输入，只写新的 SVG。
 *
 * 用法:
 *   node render-review-svg.js --points <点位.csv> --image <底图.png> --out <审核图.svg>
 *        [--scale 1] [--offset-x 0] [--offset-y 0] [--flip-y]
 *        [--floor 3F] [--label name|index|none] [--limit 500] [--json]
 *
 * 坐标口径：默认认为 CSV 的 X/Y 与底图像素同一坐标系。底图若经过裁切/缩放，
 *           用 --scale/--offset-x/--offset-y/--flip-y 对齐；没对齐的图不能当证据。
 * 颜色：图内=蓝点，越界=红点，并在报告中列出越界样例。
 */
"use strict";
const fs = require("fs");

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
if (!ARG.points || !ARG.image || !ARG.out) {
  console.error("用法: node render-review-svg.js --points <点位.csv> --image <底图.png> --out <审核图.svg> [--scale 1] [--offset-x 0] [--offset-y 0] [--flip-y] [--floor 3F] [--label name|index|none] [--limit 500]");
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

function pngSize(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return null;
  if (buf.slice(12, 16).toString("latin1") !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colorType: buf[25] };
}

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const imgRaw = fs.readFileSync(ARG.image);
const size = pngSize(imgRaw);
if (!size) {
  console.error("底图必须是 PNG（读不到 IHDR）。若是 JPEG，请先转成 PNG。");
  process.exit(1);
}

const rows = parseCsv(fs.readFileSync(ARG.points, "utf8"));
if (!rows.length) {
  console.error("点位 CSV 为空");
  process.exit(1);
}
const header = rows[0].map((h) => String(h).trim());
function findCol(cands) {
  for (const c of cands) {
    const i = header.indexOf(c);
    if (i >= 0) return i;
  }
  return -1;
}
const cName = findCol(["名称", "点位名称"]);
const cId = findCol(["点位编号", "point_id"]);
const cFloor = findCol(["楼层", "floor"]);
const cX = findCol(["X坐标", "X", "x"]);
const cY = findCol(["Y坐标", "Y", "y"]);
if (cX < 0 || cY < 0) {
  console.error("点位 CSV 找不到 X/Y 列（需为 X坐标 / Y坐标）");
  process.exit(1);
}

const scale = ARG.scale != null ? Number(ARG.scale) : 1;
const offX = ARG["offset-x"] != null ? Number(ARG["offset-x"]) : 0;
const offY = ARG["offset-y"] != null ? Number(ARG["offset-y"]) : 0;
const flipY = !!ARG["flip-y"];
const labelMode = ARG.label || "index";
const limit = ARG.limit != null ? Number(ARG.limit) : 500;
const floorFilter = ARG.floor ? String(ARG.floor).trim() : null;

const points = [];
let skippedFloor = 0;
let skippedEmpty = 0;
for (let i = 1; i < rows.length; i++) {
  const r = rows[i];
  const floor = cFloor >= 0 ? String(r[cFloor] ?? "").trim() : "";
  if (floorFilter) {
    if (floor !== floorFilter) {
      skippedFloor++;
      continue;
    }
  }
  const xv = String(r[cX] ?? "").trim();
  const yv = String(r[cY] ?? "").trim();
  if (xv === "" || yv === "") {
    skippedEmpty++;
    continue;
  }
  const xn = Number(xv);
  const yn = Number(yv);
  if (!Number.isFinite(xn) || !Number.isFinite(yn)) {
    skippedEmpty++;
    continue;
  }
  points.push({
    idx: points.length + 1,
    id: cId >= 0 ? String(r[cId] ?? "").trim() : "",
    name: cName >= 0 ? String(r[cName] ?? "").trim() : "",
    floor,
    x: xn * scale + offX,
    y: (flipY ? size.height - yn * scale : yn * scale) + offY,
  });
}

const shown = points.slice(0, limit);
const inBounds = (p) => !(p.x < 0 || p.y < 0 || p.x > size.width || p.y > size.height);
const outOfBounds = shown.filter((p) => !inBounds(p));

const pad = 12;
const radius = 5;
const parts = [];
parts.push('<?xml version="1.0" encoding="UTF-8"?>');
parts.push(
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">`
);
parts.push(`<title>${xmlEscape(ARG.points)} 点位审核图</title>`);
parts.push(
  `<image x="0" y="0" width="${size.width}" height="${size.height}" xlink:href="data:image/png;base64,${imgRaw.toString("base64")}"/>`
);
for (const p of shown) {
  const color = inBounds(p) ? "#1f6feb" : "#d1242f";
  const label = labelMode === "none" ? "" : labelMode === "name" ? p.name || p.id : String(p.idx);
  parts.push(`<g><title>${xmlEscape(`${p.idx}. ${p.name} ${p.id} ${p.floor} (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`)}</title>`);
  parts.push(
    `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="${radius}" fill="${color}" fill-opacity="0.75" stroke="#ffffff" stroke-width="1.2"/>`
  );
  if (label) {
    parts.push(
      `<text x="${(p.x + radius + 2).toFixed(2)}" y="${(p.y - radius - 2).toFixed(2)}" font-size="11" font-family="sans-serif" fill="${color}" stroke="#ffffff" stroke-width="2.5" paint-order="stroke">${xmlEscape(label)}</text>`
    );
  }
  parts.push("</g>");
}
const legend = [
  `points=${shown.length}/${points.length}`,
  `out_of_bounds=${outOfBounds.length}`,
  `image=${size.width}x${size.height}`,
  `scale=${scale} offset=(${offX},${offY}) flipY=${flipY}`,
  floorFilter ? `floor=${floorFilter}` : null,
]
  .filter(Boolean)
  .join("  ");
parts.push(`<rect x="${pad - 6}" y="${pad - 14}" width="${12 + legend.length * 7}" height="20" fill="#ffffff" fill-opacity="0.85" stroke="#cccccc"/>`);
parts.push(`<text x="${pad}" y="${pad}" font-size="12" font-family="sans-serif" fill="#24292f">${xmlEscape(legend)}</text>`);
parts.push("</svg>");

fs.writeFileSync(ARG.out, parts.join("\n"), "utf8");

const summary = {
  image: ARG.image,
  imageSize: size,
  csv: ARG.points,
  totalRows: rows.length - 1,
  plotted: shown.length,
  filteredOutByFloor: skippedFloor,
  skippedEmptyOrNonNumeric: skippedEmpty,
  truncated: points.length > shown.length,
  outOfBounds: outOfBounds.length,
  outOfBoundsSamples: outOfBounds.slice(0, 8).map((p) => ({ idx: p.idx, name: p.name, id: p.id, x: p.x, y: p.y })),
  out: ARG.out,
};

if (ARG.json) console.log(JSON.stringify(summary, null, 2));
else {
  console.log(`审核图: ${summary.out}`);
  console.log(`底图: ${summary.image} (${size.width}×${size.height}, bitDepth=${size.bitDepth}, colorType=${size.colorType})`);
  console.log(
    `点位: 绘制 ${summary.plotted}/${summary.totalRows}，越界 ${summary.outOfBounds}，按楼层过滤 ${summary.filteredOutByFloor}，空值/非数值跳过 ${summary.skippedEmptyOrNonNumeric}`
  );
  if (summary.truncated) console.log("提示: 超过 --limit 已截断，需要全量请提高 --limit");
  for (const p of summary.outOfBoundsSamples) console.log(`  [!] 越界 #${p.idx} ${p.name} ${p.id} → (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);
  console.log("提示: 审核图只证明点位落在底图坐标范围内，不代表空间归属正确。");
}
process.exit(0);
