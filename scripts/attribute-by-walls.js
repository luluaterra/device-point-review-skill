#!/usr/bin/env node
/*
 * attribute-by-walls.js —— 归属判定几何自动层（第 1 层）：箱心→候选编号连线穿墙检测。
 *
 * 输入：
 *   --boxes CSV(箱号,楼层,X,Y)      --walls JSON([[x1,y1,x2,y2],...])
 *   --codes JSON([[编号,x,y],...])  或 --cache JSON(取其 codes 字段)
 *   --space-xlsx 空间列表.xlsx [--space-sheet 空间列表]   或 --space-csv CSV
 *   --building 平台楼栋名   [--delta dx,dy]   [--rmname JSON([[房名,x,y],...])]
 *   [--near-skip 400]  [--on-wall-tol 400]    --out 结果CSV
 *
 * 坐标：图纸坐标 = 墙线坐标 + Δ（空间初始化版与设备图的实测关系）；传 --delta 后脚本内部把
 * 编号/柜体/房名统一换算到墙线坐标系，不传则视为同系。
 *
 * 输出决策：AUTO / AUTO_RM（候选，须复核）、AMBIG_WALL_EMBED（贴墙、证据不足）、
 *          AMBIG_WALK_VS_ROOM / AMBIG_FALLBACK / AMBIG_MULTI_FREE / AMBIG_ALL_BLOCKED、NO_XY。
 *
 * 实测校准（某项目 81 箱 vs 人工基准）：本层定案仅约 78~82% 正确 → 输出是**候选**，
 * 进入交付前必须过第 2 层（中性审核图目视/人工）；AMBIG 一律不得硬猜。
 * 规则与参数见 references/attribution-pipeline.md。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { readWorkbook, readSheet, sheetToRows } = require(path.join(__dirname, 'lib', 'xlsx.js'));

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : dflt;
}
function parseCsv(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter(l => l.trim());
  return lines.map(l => l.split(',').map(s => s.trim()));
}
function normFloor(f) {
  const s = String(f || '').trim().toUpperCase();
  let m = /^-(\d+)F$/.exec(s); if (m) return 'B' + m[1] + 'F';
  m = /^B(\d+)F?$/.exec(s); if (m) return 'B' + m[1] + 'F';
  m = /^(\d+)F?$/.exec(s); if (m) return m[1] + 'F';
  return s;
}
function segCross(ax, ay, bx, by, cx, cy, dx, dy, skipStart) {
  const r1x = bx - ax, r1y = by - ay, r2x = dx - cx, r2y = dy - cy;
  const den = r1x * r2y - r1y * r2x;
  if (Math.abs(den) < 1e-9) return false;
  const t = ((cx - ax) * r2y - (cy - ay) * r2x) / den;
  const u = ((cx - ax) * r1y - (cy - ay) * r1x) / den;
  return skipStart / Math.hypot(r1x, r1y) < t && t < 1 - 1e-9 && 1e-9 < u && u < 1 - 1e-9;
}

const R = 12000, LEAD = 1600, WALKWIN = 2500, FARFALL = 5000, RMWIN = 4500;
// 射线起点跳过距离：柜体贴墙安装时箱心嵌在自身安装墙里，不跳过首段会把同侧候选全部误判穿墙。
const NEARSKIP = Number(arg('near-skip', 400)) || 400;
// 贴墙阈值：距最近墙小于此值的设备几何上不可判侧 → 待人工确认（可用项目参数卡 on_wall_tol 对齐）。
// 默认 400mm 略大于参数卡默认 300mm，取更保守的一侧。
const ONWALL = Number(arg('on-wall-tol', 400)) || 400;
const WALK = ['走廊', '走道', '连廊', '过道', '通道', '前室', '电梯厅', '大厅', '门厅', '候梯厅', '中庭'];
const SHAFT = ['管井', '设井', '设备井', '物流井', '井道'];
const ELEC = ['强电间', '弱电间', '配电间', '电气间'];
const has = (nm, arr) => arr.some(w => nm.includes(w));

// ---- 空间列表：--space-xlsx（平台导出原表，指定工作表名）或 --space-csv（已导出的 UTF-8 CSV）----
// CSV 列：楼栋,楼层,位置编号,位置名称,位置类型。按 (楼栋,楼层,位置编号) 建索引——平台编号跨楼栋重号极多。
const SPM = new Map();
function spacePut(bld, floor, code, name, type) {
  const key = bld + '|' + normFloor(floor) + '|' + code;
  if (!SPM.has(key)) SPM.set(key, [name || '', type || '']);
}
const spaceXlsx = arg('space-xlsx');
if (spaceXlsx) {
  const wb = readWorkbook(spaceXlsx);
  const sheet = readSheet(wb, arg('space-sheet', '空间列表'));
  const grid = sheetToRows(sheet, wb).filter(r => r && r.some(v => String(v || '').trim() !== ''));
  if (!grid.length) { console.error('空间列表工作表为空'); process.exit(1); }
  const head = grid[0].map(v => String(v || '').trim());
  const col = n => head.indexOf(n);
  const iBld = col('楼栋'), iFl = col('楼层'), iCode = col('位置编号'), iName = col('位置名称'), iType = col('位置类型');
  if (iCode < 0 || iBld < 0 || iFl < 0) {
    console.error('空间列表表头缺少 楼栋/楼层/位置编号 列，实际表头：' + head.join(','));
    process.exit(1);
  }
  for (const r of grid.slice(1)) {
    if (!r[iCode]) continue;
    spacePut(String(r[iBld] || '').trim(), r[iFl], String(r[iCode]).trim(), iName >= 0 ? String(r[iName] || '').trim() : '', iType >= 0 ? String(r[iType] || '').trim() : '');
  }
} else if (arg('space-csv')) {
  for (const r of parseCsv(fs.readFileSync(arg('space-csv'), 'utf8')).slice(1)) {
    if (!r[2]) continue;
    spacePut(r[0], r[1], r[2], r[3], r[4]);
  }
} else {
  console.error('需要 --space-xlsx <空间列表.xlsx>（或 --space-csv）');
  process.exit(1);
}
const building = arg('building', '');
const walls = JSON.parse(fs.readFileSync(arg('walls'), 'utf8'));
// 编号来源：--codes <json>（[[编号,x,y],...]）或 --cache <json>（取其 codes 字段）。
// 说明：柜体块的插入点/图形中心【不】参与判定——图块图形朝向由块定义+旋转决定，实测不可作定侧依据。
const codesFile = arg('codes');
const cacheFile = arg('cache');
if (!codesFile && !cacheFile) { console.error('需要 --codes <codes.json> 或 --cache <cache.json>'); process.exit(1); }
const codes = codesFile ? JSON.parse(fs.readFileSync(codesFile, 'utf8'))
  : (JSON.parse(fs.readFileSync(cacheFile, 'utf8')).codes || []);
// 坐标系：图纸坐标 = 墙线坐标 + Δ（空间初始化版坐标系与三合一/设备图的实测关系）。
// 传 --delta 后把编号与柜体统一换算到墙线坐标系再比较；不传则视为同系。
const delta = String(arg('delta', '0,0')).split(',').map(Number);
const [ddx, ddy] = [delta[0] || 0, delta[1] || 0];
for (const c of codes) { c[1] -= ddx; c[2] -= ddy; }
const rmname = arg('rmname') ? JSON.parse(fs.readFileSync(arg('rmname'), 'utf8')) : [];
for (const t of rmname) { t[1] -= ddx; t[2] -= ddy; }
const boxRows = parseCsv(fs.readFileSync(arg('boxes'), 'utf8'));
const bh = boxRows[0];
const iBox = bh.indexOf('箱号'), iFl = bh.indexOf('楼层'), iX = bh.indexOf('X'), iY = bh.indexOf('Y');

const out = [];
const seen = new Set();
let unresolvedCodes = 0;
for (const r of boxRows.slice(1)) {
  const box = r[iBox], fl = r[iFl];
  // 空字符串不是坐标：Number('') === 0 会把没定位成功的行当成合法的 (0,0)
  const rawX = String(r[iX] == null ? '' : r[iX]).trim();
  const rawY = String(r[iY] == null ? '' : r[iY]).trim();
  const bx = Number(rawX) - ddx, by = Number(rawY) - ddy;
  const key = box + '|' + fl;
  if (seen.has(key)) continue;
  seen.add(key);
  if (!rawX || !rawY || !isFinite(bx) || !isFinite(by)) { out.push([building, box, fl, 'NO_XY', '', '', '']); continue; }
  // 最近真实墙段距离：用于"贴墙"判定。贴墙设备几何上不可判侧（实测柜体中心距墙仅
  // 21~153mm，且图块图形朝向由块定义+旋转决定），除文本匹配外一律转人工，不硬猜。
  let bestWallD = Infinity;
  for (const w of walls) {
    if (Math.max(w[0], w[2]) < bx - 5000 || Math.min(w[0], w[2]) > bx + 5000) continue;
    if (Math.max(w[1], w[3]) < by - 5000 || Math.min(w[1], w[3]) > by + 5000) continue;
    const vx = w[2] - w[0], vy = w[3] - w[1];
    const L2 = vx * vx + vy * vy;
    const t = L2 === 0 ? 0 : Math.max(0, Math.min(1, ((bx - w[0]) * vx + (by - w[1]) * vy) / L2));
    const dd = Math.hypot(bx - (w[0] + t * vx), by - (w[1] + t * vy));
    if (dd < bestWallD) bestWallD = dd;
  }
  // 候选
  const cands = [];
  for (const c of codes) {
    const dd = Math.hypot(c[1] - bx, c[2] - by);
    if (dd > R) continue;
    const sp = SPM.get(building + '|' + normFloor(fl) + '|' + c[0]);
    if (!sp) { unresolvedCodes++; continue; }
    let blocked = false;
    for (const w of walls) {
      if (Math.max(w[0], w[2]) < Math.min(bx, c[1]) - 1 || Math.min(w[0], w[2]) > Math.max(bx, c[1]) + 1) continue;
      if (Math.max(w[1], w[3]) < Math.min(by, c[2]) - 1 || Math.min(w[1], w[3]) > Math.max(by, c[2]) + 1) continue;
      if (segCross(bx, by, c[1], c[2], w[0], w[1], w[2], w[3], NEARSKIP)) { blocked = true; break; }
    }
    cands.push({ code: c[0], x: c[1], y: c[2], dist: dd, name: sp[0], walk: has(sp[0], WALK), blocked });
  }
  // 同腔最近房名文字
  let rmNear = '', bestD = RMWIN;
  for (const t of rmname) {
    const dd = Math.hypot(t[1] - bx, t[2] - by);
    if (dd >= bestD) continue;
    let hit = false;
    for (const w of walls) {
      if (segCross(bx, by, t[1], t[2], w[0], w[1], w[2], w[3], NEARSKIP)) { hit = true; break; }
    }
    if (!hit) { bestD = dd; rmNear = String(t[0]); }
  }
  const rmMatch = c => {
    if (!rmNear) return false;
    const base = c.name.replace(/\d+$/, '');
    return base.startsWith(rmNear) || rmNear.startsWith(base.slice(0, 2));
  };
  cands.sort((a, b) => a.dist - b.dist);
  const free = cands.filter(c => !c.blocked);
  const rmhit = cands.filter(c => c.dist <= RMWIN && rmMatch(c));
  const detail = cands.slice(0, 6).map(c =>
    `${c.code}${c.name.slice(0, 6)}${c.blocked ? '*' : ''}${c.dist.toFixed(0)}${c.walk ? 'W' : ''}${c.dist <= RMWIN && rmMatch(c) ? 'M' : ''}`).join(' | ');
  let dec, pick = '', why = '';
  const onWall = bestWallD < ONWALL ? '（贴墙，须复核）' : '';
  if (rmhit.length) {
    dec = 'AUTO_RM'; pick = rmhit[0].code;
    why = `房名[${rmNear}]匹配 ${rmhit[0].name} ${rmhit[0].code} ${rmhit[0].dist.toFixed(0)}mm${onWall}`;
  } else if (bestWallD < ONWALL) {
    // 贴墙箱：证据不足，交人工；不得用箱心侧别、图块图形朝向或最近编号定案
    dec = 'AMBIG_WALL_EMBED';
  } else if (!free.length) {
    dec = 'AMBIG_ALL_BLOCKED';
  } else {
    const c0 = free[0], others = free.slice(1);
    const walkFree = free.filter(c => c.walk), roomFree = free.filter(c => !c.walk);
    const nearBlocked = cands.filter(c => c.blocked && c.dist < c0.dist);
    if (walkFree.length && roomFree.length && Math.abs(walkFree[0].dist - roomFree[0].dist) < WALKWIN) {
      dec = 'AMBIG_WALK_VS_ROOM';
    } else if (c0.dist > FARFALL && nearBlocked.length) {
      dec = 'AMBIG_FALLBACK';
    } else if (others.length && others[0].dist < c0.dist + LEAD) {
      if (has(c0.name, ELEC) && others.slice(0, 2).some(c => has(c.name, SHAFT))) {
        dec = 'AUTO'; pick = c0.code; why = `${c0.name} ${c0.code} ${c0.dist.toFixed(0)}mm 井类抑制`;
      } else if (has(c0.name, SHAFT)) {
        const ele = others.slice(0, 3).filter(c => has(c.name, ELEC));
        if (ele.length) { dec = 'AUTO'; pick = ele[0].code; why = `${ele[0].name} ${ele[0].code} ${ele[0].dist.toFixed(0)}mm 井类不可选`; }
        else dec = 'AMBIG_MULTI_FREE';
      } else dec = 'AMBIG_MULTI_FREE';
    } else {
      dec = 'AUTO'; pick = c0.code; why = `${c0.name} ${c0.code} ${c0.dist.toFixed(0)}mm`;
    }
  }
  out.push([building, box, fl, dec, pick, why, detail]);
}

const outPath = arg('out', 'attribute_result.csv');
fs.writeFileSync(outPath, '\ufeff楼栋,箱号,楼层,决策,自动编号,依据,候选明细\n' +
  out.map(r => r.map(s => String(s).replace(/,/g, '，')).join(',')).join('\n'), 'utf8');
const nA = out.filter(r => r[3] === 'AUTO' || r[3] === 'AUTO_RM').length;
const nEmb = out.filter(r => r[3] === 'AMBIG_WALL_EMBED').length;
console.log(`AUTO(含房名匹配)=${nA} AMBIG=${out.length - nA}（其中贴墙待确认 ${nEmb}）-> ${path.resolve(outPath)}`);
if (unresolvedCodes) {
  console.log(`[!] 有 ${unresolvedCodes} 个编号在空间列表里查不到（楼栋/楼层/编号 不匹配），未参与判定。`);
  console.log('    核对 --building 与空间表列名；图纸编号前缀与平台不一致时（如 1F 图 10xxxx / 平台 01xxxx）须在编号提取阶段归一。');
}
console.log('AMBIG 清单必须转第 2 层（中性审核图目视/人工），不得硬猜；贴墙箱不得用几何定侧。');
