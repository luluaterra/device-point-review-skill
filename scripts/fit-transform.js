#!/usr/bin/env node
/*
 * fit-transform.js —— 用"已确认正确"的点反解 CAD → 画布 变换
 *
 * 用途（新项目最省事的第一步）：
 *   拿一份已交付、已人工确认的 XY CSV，和图纸里对应的文字/点位对上，
 *   反解出 旋转 / 比例 / 偏移，并用残差证明这次反解是否可信。
 *   残差大 = 口径不对（图框错、比例错、或两边不是同一坐标系），必须查清再用。
 *
 * 模型：canvas = R(θ)·cad / s + t   （θ ∈ {0,90,180,270}，另含镜像候选）
 *   每个候选用最小二乘解 1/s 与 t，取残差最小者。
 *
 * 用法:
 *   node fit-transform.js --csv <已交付XY.csv> --dxf <plain.dxf> \
 *        [--text-layers "000_WZBH"] [--match-col 名称] [--x-col X坐标] [--y-col Y坐标] [--json]
 *
 * 匹配方式：文字内容 == CSV 名称（严格相等）。不做模糊匹配——
 * 模糊匹配出来的变换看起来能用，实际是错的。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const { extractTexts } = require(path.join(__dirname, "lib", "dxf-text.js"));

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
if (!ARG.csv || !ARG.dxf) {
  console.error('用法: node fit-transform.js --csv <已交付XY.csv> --dxf <plain.dxf> [--text-layers "层名"] [--match-col 名称]');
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

const csvRows = parseCsv(fs.readFileSync(ARG.csv, "utf8"));
const header = csvRows[0].map((h) => String(h).trim());
const idx = (names) => {
  for (const n of names) {
    const i = header.indexOf(n);
    if (i >= 0) return i;
  }
  throw new Error(`CSV 找不到列: ${names.join(" / ")}（实际表头: ${header.join(", ")}）`);
};
const cMatch = idx([ARG["match-col"], "名称", "房间号", "点位名称"].filter(Boolean));
const cX = idx([ARG["x-col"], "X坐标", "X"].filter(Boolean));
const cY = idx([ARG["y-col"], "Y坐标", "Y"].filter(Boolean));

const delivered = [];
for (let i = 1; i < csvRows.length; i++) {
  const r = csvRows[i];
  const key = String(r[cMatch] ?? "").trim();
  const x = Number(String(r[cX] ?? "").trim());
  const y = Number(String(r[cY] ?? "").trim());
  if (!key || !Number.isFinite(x) || !Number.isFinite(y)) continue;
  delivered.push({ key, x, y, row: i + 1 });
}
if (!delivered.length) {
  console.error("CSV 里没有可用的 (名称, X, Y) 记录");
  process.exit(1);
}

const buf = fs.readFileSync(ARG.dxf);
const textLayers = ARG["text-layers"] && ARG["text-layers"] !== true ? String(ARG["text-layers"]).split(",").map((s) => s.trim()) : [];
const textRes = extractTexts(buf, { layers: textLayers.length ? textLayers : null });

const cadByKey = new Map();
for (const t of textRes.texts) {
  const key = String(t.content).trim();
  const pt = t.centerMode === "estimated-width" ? t.center : t.insertPoint;
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
  const list = cadByKey.get(key) || [];
  list.push({ x: pt.x, y: pt.y, layer: t.layer, handle: t.handle, centerMode: t.centerMode });
  cadByKey.set(key, list);
}

const pairs = [];
const ambiguous = [];
const missing = [];
for (const d of delivered) {
  const list = cadByKey.get(d.key);
  if (!list || !list.length) {
    missing.push(d.key);
    continue;
  }
  if (list.length > 1) {
    ambiguous.push({ key: d.key, count: list.length });
    continue;
  }
  pairs.push({ key: d.key, cadX: list[0].x, cadY: list[0].y, canvasX: d.x, canvasY: d.y, layer: list[0].layer, centerMode: list[0].centerMode });
}

console.log(`已交付记录: ${delivered.length}`);
console.log(`图纸文字: ${textRes.texts.length}（图层 ${textLayers.length ? textLayers.join(",") : "全部"}）`);
console.log(`唯一匹配: ${pairs.length}   图纸中找不到: ${missing.length}   图纸中重复: ${ambiguous.length}`);
if (!pairs.length) {
  console.error("没有可用匹配，无法反解。检查 --text-layers 与 --match-col 是否对应。");
  process.exit(1);
}

const ORIENTATIONS = [];
for (const deg of [0, 90, 180, 270]) {
  ORIENTATIONS.push({ deg, mirror: false });
  ORIENTATIONS.push({ deg, mirror: true });
}
function rotatePoint(x, y, deg, mirror) {
  const mx = mirror ? -x : x;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { u: mx * cos - y * sin, v: mx * sin + y * cos };
}

function solve(pairsList, orient) {
  const pts = pairsList.map((p) => {
    const r = rotatePoint(p.cadX, p.cadY, orient.deg, orient.mirror);
    return { u: r.u, v: r.v, X: p.canvasX, Y: p.canvasY };
  });
  const n = pts.length;
  let sumU = 0;
  let sumV = 0;
  let sumX = 0;
  let sumY = 0;
  for (const p of pts) {
    sumU += p.u;
    sumV += p.v;
    sumX += p.X;
    sumY += p.Y;
  }
  const muU = sumU / n;
  const muV = sumV / n;
  const muX = sumX / n;
  const muY = sumY / n;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    num += (p.u - muU) * (p.X - muX) + (p.v - muV) * (p.Y - muY);
    den += (p.u - muU) ** 2 + (p.v - muV) ** 2;
  }
  if (!(Math.abs(den) > 1e-12)) return null;
  const k = num / den;
  if (!(k > 0)) return null;
  const tx = muX - k * muU;
  const ty = muY - k * muV;
  let sumSq = 0;
  let maxRes = 0;
  let worst = null;
  for (const p of pts) {
    const ex = p.X - (k * p.u + tx);
    const ey = p.Y - (k * p.v + ty);
    const e = Math.hypot(ex, ey);
    sumSq += e * e;
    if (e > maxRes) {
      maxRes = e;
      worst = p;
    }
  }
  return { k, tx, ty, scale: 1 / k, rms: Math.sqrt(sumSq / n), maxRes, worst };
}

const results = [];
for (const orient of ORIENTATIONS) {
  const s = solve(pairs, orient);
  if (s) results.push({ orient, ...s });
}
if (!results.length) {
  console.error("所有候选朝向都解不出来，检查两边的点是否真的对应。");
  process.exit(1);
}
results.sort((a, b) => a.rms - b.rms);
const best = results[0];

console.log("\n== 候选朝向（按残差排序，前 5）");
for (const r of results.slice(0, 5)) {
  console.log(
    `  rotate=${String(r.orient.deg).padStart(3)}度 镜像=${r.orient.mirror ? "是" : "否"}  scale=${r.scale.toFixed(4)}  tx=${r.tx.toFixed(1)} ty=${r.ty.toFixed(1)}  RMS=${r.rms.toFixed(3)}px  最大=${r.maxRes.toFixed(3)}px`
  );
}

console.log("\n== 结论");
if (best.rms <= 0.5) {
  console.log(`反解可信：RMS=${best.rms.toFixed(3)}px  scale=${best.scale.toFixed(4)}  rotate=${best.orient.deg}度${best.orient.mirror ? "（镜像）" : ""}`);
  console.log("可把这个变换写进项目参数卡，并用 --frame 复现画布口径。");
} else if (best.rms <= 2) {
  console.log(`反解基本成型但不干净：RMS=${best.rms.toFixed(3)}px。检查残差最大的那几个点是否错配。`);
} else {
  console.log(`反解不可信：RMS=${best.rms.toFixed(3)}px。多半不是同一坐标系/图框，或匹配列选错。禁止用这个变换生产。`);
}
if (best.worst) {
  console.log(`残差最大的点: 画布(${best.worst.X.toFixed(1)}, ${best.worst.Y.toFixed(1)}) ← 旋转后(${best.worst.u.toFixed(1)}, ${best.worst.v.toFixed(1)})`);
}
if (missing.length) console.log(`图纸中找不到的编号 ${missing.length} 个（例: ${missing.slice(0, 5).join(", ")}）`);
if (ambiguous.length) {
  console.log(`图纸中重复出现的编号 ${ambiguous.length} 个（未参与拟合，例: ${ambiguous.slice(0, 5).map((a) => `${a.key}x${a.count}`).join(", ")}）`);
}

const out = {
  csv: ARG.csv,
  dxf: ARG.dxf,
  matched: pairs.length,
  missing: missing.length,
  ambiguous: ambiguous.length,
  best: {
    rotate: best.orient.deg,
    mirror: best.orient.mirror,
    scale: best.scale,
    tx: best.tx,
    ty: best.ty,
    rms: best.rms,
    maxRes: best.maxRes,
  },
  candidates: results.slice(0, 5).map((r) => ({ rotate: r.orient.deg, mirror: r.orient.mirror, scale: r.scale, tx: r.tx, ty: r.ty, rms: r.rms, maxRes: r.maxRes })),
};
if (ARG.json) console.log(JSON.stringify(out, null, 2));
process.exit(best.rms <= 2 ? 0 : 1);
