#!/usr/bin/env node
/*
 * dump-attribution-inputs.js —— 为 attribute-by-walls.js 生成输入 JSON
 *
 * 从一张明文 DXF 里导出三样东西（坐标同为图纸世界坐标，Δ 换算交给 attribute-by-walls 的 --delta）：
 *   <prefix>_walls.json  [[x1,y1,x2,y2],...]        墙线（--wall-layers，**精确图层名**）
 *   <prefix>_codes.json  [[位置编号,x,y],...]        位置编号文字（--code-layers，子串匹配）
 *   <prefix>_names.json  [[房名,x,y],...]           图纸房间名文字（--name-layers，子串匹配）
 *
 * 用法：
 *   node dump-attribution-inputs.js --dxf <plain.dxf> --list-layers
 *   node dump-attribution-inputs.js --dxf <plain.dxf> \
 *     --wall-layers "WALL,DRYWALL" --code-layers "000_位置编号" --name-layers "房间名称" \
 *     [--expand-blocks] [--exclude-blocks "大样,图例,详图,表格"] \
 *     [--prefix attribution] [--outdir <目录>]
 *
 * 纪律：
 *   - 文字坐标取"显示包围盒中心"的估算值（centerMode=estimated-width）；零依赖解析无法加载真实字体，
 *     估算字宽会对中心产生偏移（实测宋体数字偏宽约 60%）。脚本会统计并报出未经估算的
 *     insert-point-only 条目——这些必须标"待审核"，不得直接当归属证据。
 *   - 房间名/编号常写在块内：真实图纸里只读 ENTITIES 会漏，建议加 --expand-blocks（块内文字会展开到世界坐标）。
 *   - 只读输入，不改原图；输出到 --outdir。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const { extractSegments } = require(path.join(__dirname, "lib", "dxf-lines.js"));
const { extractTexts } = require(path.join(__dirname, "lib", "dxf-text.js"));
const { parseBlocks, textsFromInserts } = require(path.join(__dirname, "lib", "dxf-blocks.js"));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else args[key] = true;
  }
  return args;
}
const ARG = parseArgs(process.argv.slice(2));
const strArg = (n) => (ARG[n] && ARG[n] !== true ? String(ARG[n]) : null);
const list = (v) => (v == null || v === true ? [] : String(v).split(",").map((s) => s.trim()).filter(Boolean));

if (!ARG.dxf) {
  console.error('用法: node dump-attribution-inputs.js --dxf <plain.dxf> [--list-layers] [--wall-layers "..."] [--code-layers "..."] [--name-layers "..."] [--expand-blocks] [--prefix attribution] [--outdir <目录>]');
  process.exit(2);
}
const dxf = path.resolve(strArg("dxf"));
if (!fs.existsSync(dxf)) {
  console.error("图纸不存在: " + dxf);
  process.exit(1);
}
const buf = fs.readFileSync(dxf);

// ---------- 图层盘点 ----------
if (ARG["list-layers"]) {
  const seg = extractSegments(buf, {});
  const txt = extractTexts(buf, {});
  console.log(`文件: ${dxf}  （${buf.length} 字节）`);
  console.log(`\n线段图层（${seg.layers.length} 个，Top 40）：`);
  for (const l of seg.layers.slice(0, 40)) console.log(`  ${String(l.segments).padStart(6)}  ${l.layer}`);
  const textLayers = new Map();
  for (const t of txt.texts) textLayers.set(t.layer, (textLayers.get(t.layer) || 0) + 1);
  console.log(`\n文字图层（${textLayers.size} 个，Top 40）：`);
  for (const [layer, n] of [...textLayers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`  ${String(n).padStart(6)}  ${layer}`);
  console.log("\n提示: 墙线图层用**精确名**（--wall-layers），文字图层支持子串匹配；先核对再取值。");
  process.exit(0);
}

const outdir = path.resolve(strArg("outdir") || ".");
const prefix = strArg("prefix") || "attribution";
const wallLayers = list(ARG["wall-layers"]);
const codeLayers = list(ARG["code-layers"]);
const nameLayers = list(ARG["name-layers"]);
if (!wallLayers.length && !codeLayers.length && !nameLayers.length) {
  console.error("至少给一个 --wall-layers / --code-layers / --name-layers（先用 --list-layers 盘点）。");
  process.exit(2);
}
fs.mkdirSync(outdir, { recursive: true });
const outFile = (suffix) => path.join(outdir, `${prefix}_${suffix}.json`);
const write = (suffix, data) => fs.writeFileSync(outFile(suffix), JSON.stringify(data), "utf8");

let parsedBlocks = null;
if (ARG["expand-blocks"]) parsedBlocks = parseBlocks(buf);
const excludeBlocks = list(ARG["exclude-blocks"]);

// ---------- 文字（ENTITIES + 可选块内） ----------
function collectTexts(layers) {
  if (!layers.length) return { items: [], modes: {}, skipped: 0 };
  const items = [];
  const modes = {};
  const seen = new Set();
  const push = (content, x, y, mode) => {
    const key = `${content}|${Math.round(x)}|${Math.round(y)}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push([content, Number(x.toFixed(3)), Number(y.toFixed(3))]);
    modes[mode] = (modes[mode] || 0) + 1;
  };
  for (const t of extractTexts(buf, { layers }).texts) {
    push(t.content, t.center.x, t.center.y, t.centerMode);
  }
  if (parsedBlocks) {
    for (const t of textsFromInserts(parsedBlocks, { layers, excludeBlocks }).texts) {
      // 块内文字返回的是插入锚点（已做块变换），不是包围盒中心 → 明确记为 anchor-only
      push(t.content, t.x, t.y, "block-anchor");
    }
  }
  return { items, modes, skipped: 0 };
}

// ---------- 墙线 ----------
let segs = null;
if (wallLayers.length) {
  const res = extractSegments(buf, { layers: wallLayers });
  segs = res.segments.map((s) => [s.x1, s.y1, s.x2, s.y2]);
  write("walls", segs);
  console.log(`墙线: ${segs.length} 段（图层 ${wallLayers.join(", ")}）-> ${outFile("walls")}`);
  if (!segs.length) console.log(`[!] 墙线为 0：--wall-layers 是**精确名**匹配，核对 --list-layers 里的真实图层名。`);
}

const codes = collectTexts(codeLayers);
if (codeLayers.length) {
  write("codes", codes.items);
  console.log(`编号文字: ${codes.items.length} 条（图层 ${codeLayers.join(", ")}）-> ${outFile("codes")}`);
  if (!codes.items.length) console.log("[!] 编号文字为 0：核对图层子串与 --expand-blocks（编号常在块内）。");
  const modeText = Object.entries(codes.modes).map(([k, v]) => `${k}=${v}`).join(", ");
  if (modeText) console.log(`  文字取点口径: ${modeText}`);
  if (codes.modes["insert-point-only"]) {
    console.log(`[!] 有 ${codes.modes["insert-point-only"]} 条只能取插入点（缺字高/对齐信息），按纪律必须标"待审核"，不得直接作归属证据。`);
  }
  if (codes.modes["block-anchor"]) {
    console.log(`[!] 有 ${codes.modes["block-anchor"]} 条来自块内、取的是变换后的插入锚点（非包围盒中心），需抽样核对。`);
  }
}

const names = collectTexts(nameLayers);
if (nameLayers.length) {
  write("names", names.items);
  console.log(`房名文字: ${names.items.length} 条（图层 ${nameLayers.join(", ")}）-> ${outFile("names")}`);
  if (!names.items.length) console.log("[!] 房名文字为 0：核对图层子串与 --expand-blocks（房名常在建筑块内）。");
  const modeText = Object.entries(names.modes).map(([k, v]) => `${k}=${v}`).join(", ");
  if (modeText) console.log(`  文字取点口径: ${modeText}`);
}

console.log("\n下一步：node attribute-by-walls.js --walls <prefix>_walls.json [--codes <prefix>_codes.json] [--rmname <prefix>_names.json] ...");
console.log("注意：本脚本不做 Δ 换算；图纸坐标与墙线坐标不同系时，给 attribute-by-walls 传 --delta dx,dy。");
