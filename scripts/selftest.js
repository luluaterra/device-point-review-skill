#!/usr/bin/env node
/*
 * selftest.js —— skill 自查：用合成夹具验证脚本真的能拦住问题
 *
 * 覆盖：
 *   1. 长位置ID 被存成数值类型 → inspect-xlsx.js 必须退出码 1
 *   2. 长位置ID 存成文本       → inspect-xlsx.js 必须退出码 0
 *   3. 正常 XY CSV             → audit-xy-csv.js 必须退出码 0
 *   4. 重复点位/XY不成对/科学计数法 → audit-xy-csv.js 必须退出码 1
 *   5. 封闭房间：带门洞的两间房 → 必须算出 2 间（门洞被桥接闭合）
 *   6. 封闭房间：缺一条边       → 必须算出 0 间（不得凭空造房间）
 *   7. 安全内部点：矩形房间     → 必须落在房间内且净空合理
 *   8. 点落区往返：把安全点喂回 → 必须落回原房间
 *   9. 固定排除行         → 不阻断整单，但不写入上传文件
 *  10. 不适用无声明       → 必须拦截；带声明才放行
 *  11. run-universal 的审查表表头（设备编号）→ finalize-upload 必须能直接读
 *
 * 用法: node selftest.js
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const { loadProjectCard, validateProjectCard } = require(path.join(__dirname, "lib", "project-card.js"));

// ---------- 最小 zip 写入器（deflate），够造 xlsx ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function zip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const dataBuf = Buffer.from(e.data, "utf8");
    const comp = zlib.deflateRawSync(dataBuf);
    const crc = crc32(dataBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

const CT =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
const RELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
const WB =
  '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="导入表" sheetId="1" r:id="rId1"/></sheets></workbook>';
const WBRELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';

function sheetXml(idIsText) {
  const ids = ["1996465015935668226", "1993559779227144193", "1993559694980354050"];
  const header = '<row r="1"><c r="A1" t="inlineStr"><is><t>位置ID</t></is></c></row>';
  const body = ids
    .map((v, i) => {
      const r = i + 2;
      return idIsText
        ? `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>${v}</t></is></c></row>`
        : `<row r="${r}"><c r="A${r}" t="n"><v>${v}</v></c></row>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${header}${body}</sheetData></worksheet>`;
}

function buildXlsx(file, idIsText) {
  fs.writeFileSync(
    file,
    zip([
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: RELS },
      { name: "xl/workbook.xml", data: WB },
      { name: "xl/_rels/workbook.xml.rels", data: WBRELS },
      { name: "xl/worksheets/sheet1.xml", data: sheetXml(idIsText) },
    ])
  );
}

// ---------- 夹具与断言 ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dianwei-review-selftest-"));
const scripts = __dirname;
const results = [];

function run(script, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(scripts, script), ...args], { encoding: "utf8" });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status == null ? -1 : e.status, out: String(e.stdout || "") + String(e.stderr || "") };
  }
}

function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok, actual, expected });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} (退出码 ${actual}，期望 ${expected})`);
}

// 值比较（非退出码场景）：打印实际/期望字符串，便于定位
function checkValue(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok, actual, expected });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} (实际 ${actual == null ? "无" : actual}，期望 ${expected})`);
}

const numericId = path.join(tmp, "numeric-id.xlsx");
const textId = path.join(tmp, "text-id.xlsx");
buildXlsx(numericId, false);
buildXlsx(textId, true);

check("长位置ID存成数值 → 必须拦截", run("inspect-xlsx.js", [numericId]).code, 1);
check("长位置ID存成文本 → 必须放行", run("inspect-xlsx.js", [textId]).code, 0);

const goodCsv = path.join(tmp, "good.csv");
const badCsv = path.join(tmp, "bad.csv");
const cols = "点位编号,名称,楼层,房间号,X坐标,Y坐标,坐标来源,备注";
fs.writeFileSync(
  goodCsv,
  "\uFEFF" +
    [cols, "P1,R101空调,3F,0301,100.5,200.25,AI计算,", "P2,R102空调,3F,0302,120.5,210.25,AI计算,"].join("\r\n") +
    "\r\n",
  "utf8"
);
fs.writeFileSync(
  badCsv,
  "\uFEFF" +
    [
      cols,
      "P1,R101空调,3F,0301,100.5,200.25,AI计算,",
      "P1,R102空调,3F,0302,120.5,,AI计算,",
      "P3,R103空调,三层,0303,1.2E+15,210.25,AI计算,",
    ].join("\r\n") +
    "\r\n",
  "utf8"
);

check("正常 XY CSV → 必须放行", run("audit-xy-csv.js", ["--csv", goodCsv]).code, 0);
check("重复点位/XY不成对/科学计数法 → 必须拦截", run("audit-xy-csv.js", ["--csv", badCsv]).code, 1);

// ---------- 封闭房间与安全点（通用方法层） ----------
const rd = require(path.join(scripts, "lib", "room-detect.js"));
const geom = require(path.join(scripts, "lib", "geometry.js"));

// 两间房：外墙 + 中间隔墙（带 2000mm 门洞两侧各留 2500mm 墙）
const twoRooms = [
  { x1: 0, y1: 0, x2: 6000, y2: 0 },
  { x1: 0, y1: 0, x2: 0, y2: 4000 },
  { x1: 6000, y1: 0, x2: 6000, y2: 4000 },
  { x1: 0, y1: 4000, x2: 6000, y2: 4000 },
  { x1: 0, y1: 2000, x2: 2500, y2: 2000 },
  { x1: 3500, y1: 2000, x2: 6000, y2: 2000 },
];
const rTwo = rd.detectRooms(twoRooms, { gridSize: 25, wallThickness: 130, maxGap: 3000, minAreaM2: 0.5 });
check("封闭房间：门洞两侧必须算成 2 间", rTwo.rooms.length, 2);

// 缺一条边：不闭合 → 不应造出房间
const openRoom = [
  { x1: 0, y1: 0, x2: 6000, y2: 0 },
  { x1: 0, y1: 0, x2: 0, y2: 4000 },
  { x1: 0, y1: 4000, x2: 3000, y2: 4000 },
];
const rOpen = rd.detectRooms(openRoom, { gridSize: 25, wallThickness: 130, maxGap: 3000, minAreaM2: 0.5 });
check("封闭房间：不闭合的形状不得造出房间", rOpen.rooms.length, 0);

// 安全内部点：必须在多边形内、净空合理（约等于房间短边的一半）
const rect = [
  [0, 0],
  [6000, 0],
  [6000, 4000],
  [0, 4000],
];
const sp = geom.polylabel(rect, { precision: 25 });
const spInside = !!sp && geom.pointInPolygon(sp.x, sp.y, rect);
check("安全内部点必须落在房间内", spInside, true);
check("安全内部点净空必须接近短边之半(2000)", Math.abs(sp.distance - 2000) < 50, true);

// 往返：把安全点当判定点喂回，必须落回原房间
const roundTripOk =
  rTwo.rooms.length === 2 &&
  rTwo.rooms.every((room) => {
    const s = room.safetyPoint;
    if (!s) return false;
    const hits = rTwo.rooms.filter((r) => geom.pointInPolygon(s.x, s.y, r.polygon));
    return hits.length === 1 && hits[0].index === room.index;
  });
check("安全点往返必须落回原房间", roundTripOk, true);

// ---------- V2 参数卡与最终上传硬闸门 ----------
const cardJson = path.join(tmp, "valid-card.json");
const validCard = {
  meta: { project: "测试项目", building: "1#楼", device_type: "测试设备", target_mode: "ENTITY_BASED", card_version: "2026-09-28" },
  spatial_container: { types: ["封闭房间"] },
  drawings: { files: [{ file: "wall.dxf", path: "wall.dxf", superseded: false }], layers: { wall: "WALL" } },
  execution: { walls: "wall.dxf", wall_layers: ["WALL"], frame: "0,0,100,100", scale: 20, device_mode: "block", xyz_mode: "required" },
  coordinates: { scale_x: 20, xyz_mode: "required" },
  scope: {},
  template: {},
  user_confirmed_facts: [],
  superseded_conclusions: [],
};
fs.writeFileSync(cardJson, JSON.stringify(validCard, null, 2), "utf8");
const cardInfo = loadProjectCard(cardJson);
check("V2 参数卡 JSON 读取与通用校验", validateProjectCard(cardInfo.card, { mode: "common" }).ok, true);
check("V2 参数卡通用流水线校验", validateProjectCard(cardInfo.card, { mode: "universal" }).ok, true);

const yamlCard = path.join(tmp, "valid-card.yaml");
fs.writeFileSync(
  yamlCard,
  [
    "meta:",
    "  project: YAML测试",
    "  building: 1#楼",
    "  device_type: 摄像机",
    "  target_mode: ENTITY_BASED",
    "  card_version: 2026-09-28",
    "spatial_container:",
    "  types: [封闭房间]",
    "drawings:",
    "  files: []",
    "coordinates:",
    "  scale_x: 20",
    "scope: {}",
    "template: {}",
    "user_confirmed_facts: []",
    "superseded_conclusions: []",
  ].join("\n"),
  "utf8"
);
check("V2 参数卡 YAML 子集读取", validateProjectCard(loadProjectCard(yamlCard).card, { mode: "common" }).ok, true);

const invalidCard = path.join(tmp, "invalid-card.json");
fs.writeFileSync(invalidCard, JSON.stringify({ meta: { project: "缺字段" } }), "utf8");
check("缺少执行参数的参数卡 → 必须拦截", run("validate-project-card.js", ["--card", invalidCard, "--mode", "universal"]).code, 1);

const reviewHeader =
  "点位编号,名称,楼层,房间号,X坐标,Y坐标,房间状态,平台位置状态,XYZ状态,row_key,project_card_ref,rule_version,adapter_name,source_version_refs,evidence_refs,negative_evidence_refs,stage_status,reason_codes,最终上传状态,固定排除,na_declarations";
const reviewRow = (id, room, platform, xyz, final, excluded, na) =>
  `${id},摄像机,1F,R101,10,20,${room},${platform},${xyz},1F|${id},card.json,v1,adapter,wall.dxf,device:${id},,S2_SPACE=${room};S3_PLATFORM=${platform};S4_XYZ=${xyz},${final === "可上传" ? "" : "REVIEW"},${final},${excluded},${na}`;
const blockedReview = path.join(tmp, "blocked-review.csv");
const blockedOut = path.join(tmp, "blocked-out.csv");
fs.writeFileSync(blockedReview, "\uFEFF" + [reviewHeader, reviewRow("P1", "通过", "阻断", "通过", "暂缓上传", "否", "")].join("\r\n") + "\r\n", "utf8");
check("平台状态阻断 → 最终上传闸门必须拦截", run("finalize-upload.js", ["--review", blockedReview, "--out", blockedOut]).code, 1);
check("阻断时不得生成最终导入表", fs.existsSync(blockedOut), false);

const passReview = path.join(tmp, "pass-review.csv");
const passOut = path.join(tmp, "pass-out.csv");
fs.writeFileSync(
  passReview,
  "\uFEFF" +
    [
      reviewHeader,
      reviewRow("P1", "通过", "通过", "通过", "可上传", "否", ""),
      reviewRow("P2", "用户锁定通过", "不适用", "不适用", "可上传", "否", "参数卡声明xy_only+替代证据+确认来源(2026-09-30)"),
    ].join("\r\n") +
    "\r\n",
  "utf8"
);
const passResult = run("finalize-upload.js", ["--review", passReview, "--out", passOut]);
check("四维状态全部通过 → 最终导入表放行", passResult.code, 0);
check("最终导入表只写入通过行", fs.existsSync(passOut) && fs.readFileSync(passOut, "utf8").split(/\r?\n/).filter(Boolean).length === 3, true);
check("最终硬闸门生成 output-manifest", fs.existsSync(path.join(tmp, "output-manifest.json")), true);

// 固定排除：合法状态，不阻断整单，但必须从上传文件里排除
const exclReview = path.join(tmp, "excl-review.csv");
const exclOut = path.join(tmp, "excl-out.csv");
fs.writeFileSync(
  exclReview,
  "\uFEFF" +
    [reviewHeader, reviewRow("P1", "通过", "通过", "通过", "可上传", "否", ""), reviewRow("P9", "固定排除", "不适用", "不适用", "固定排除", "是", "")].join("\r\n") +
    "\r\n",
  "utf8"
);
const exclResult = run("finalize-upload.js", ["--review", exclReview, "--out", exclOut]);
check("固定排除行不得阻断整单", exclResult.code, 0);
check(
  "固定排除行不得写入上传文件",
  fs.existsSync(exclOut) && !fs.readFileSync(exclOut, "utf8").includes("P9") && fs.readFileSync(exclOut, "utf8").split(/\r?\n/).filter(Boolean).length === 2,
  true
);

// 不适用没有声明 = 未闭环，必须拦截
const naReview = path.join(tmp, "na-review.csv");
const naOut = path.join(tmp, "na-out.csv");
fs.writeFileSync(naReview, "\uFEFF" + [reviewHeader, reviewRow("P1", "通过", "通过", "不适用", "暂缓上传", "否", "")].join("\r\n") + "\r\n", "utf8");
check("不适用缺 na_declarations → 必须拦截", run("finalize-upload.js", ["--review", naReview, "--out", naOut]).code, 1);

// run-universal 出的审查表首列是"设备编号"，finalize-upload 必须能直接读（列名不再错位）
const aliasHeader = "设备编号,编号文字,名称,楼层,房间号,空间序号,位置ID,位置编号,CAD_X,CAD_Y,X坐标,Y坐标,Z坐标,落区状态,平台位置说明,房间状态,平台位置状态,XYZ状态,最终上传状态,阻断原因,row_key,project_card_ref,rule_version,adapter_name,source_version_refs,evidence_refs,negative_evidence_refs,stage_status,reason_codes,na_declarations,固定排除,来源,块名,图层";
const aliasReview = path.join(tmp, "alias-review.csv");
const aliasOut = path.join(tmp, "alias-out.csv");
fs.writeFileSync(
  aliasReview,
  "\uFEFF" +
    [
      aliasHeader,
      "D001,EL,消防控制室,1F,消防控制室,0,ID-7788,101,1000,2000,50.000,120.000,0,唯一落入,,通过,通过,通过,可上传,,RK-D001,card.yaml,v1.2.0,run-universal@1,wall.dxf,device:D001;room:0,,S2_SPACE=通过;S3_PLATFORM=通过;S4_XYZ=通过,,,否,closed,LY",
    ].join("\r\n") +
    "\r\n",
  "utf8"
);
check("run-universal 审查表（设备编号列）→ finalize-upload 必须能直接读", run("finalize-upload.js", ["--review", aliasReview, "--out", aliasOut]).code, 0);

// ---------- 归属判定几何层（attribute-by-walls.js）：合成夹具验证各分支 ----------
const awWalls = path.join(tmp, "aw-walls.json");
fs.writeFileSync(
  awWalls,
  JSON.stringify([
    [0, 0, 12000, 0], [0, 4000, 12000, 4000], [0, 0, 0, 4000], [12000, 0, 12000, 4000], // 外墙
    [6000, 0, 6000, 4000],                                                              // 中间隔墙：A|B
    [8000, 1000, 9000, 1000], [9000, 1000, 9000, 2000], [8000, 2000, 9000, 2000], [8000, 1000, 8000, 2000], // 密闭小间
  ]),
  "utf8"
);
const awCodes = path.join(tmp, "aw-codes.json");
fs.writeFileSync(awCodes, JSON.stringify([["DB001", 3000, 2000], ["DB002", 10500, 2000]]), "utf8");
const awSpace = path.join(tmp, "aw-space.csv");
fs.writeFileSync(
  awSpace,
  "\uFEFF" + ["楼栋,楼层,位置编号,位置名称,位置类型", "测试楼,1F,DB001,设备间1,强电间", "测试楼,1F,DB002,走廊1,走廊"].join("\r\n") + "\r\n",
  "utf8"
);
const awBoxes = path.join(tmp, "aw-boxes.csv");
fs.writeFileSync(
  awBoxes,
  "\uFEFF" +
    [
      "箱号,楼层,X,Y",
      "IN_A,1F,3000,3000",    // 房间内、离墙 1000mm → 几何定案
      "IN_B,1F,11000,3000",   // 另一间、离墙 1000mm → 几何定案
      "SEALED,1F,8500,1500",  // 密闭小间内、四周被挡 → 全挡
      "ON_WALL,1F,6000,3000", // 压在隔墙上 → 贴墙待确认
      "HUG,1F,6050,3000",     // 贴墙 50mm → 贴墙待确认
      "NOXY,1F,,",
    ].join("\r\n") +
    "\r\n",
  "utf8"
);
const awOut = path.join(tmp, "aw-out.csv");
const awArgs = ["--boxes", awBoxes, "--walls", awWalls, "--codes", awCodes, "--space-csv", awSpace, "--building", "测试楼", "--out", awOut];
check("归属几何层：合成夹具可运行", run("attribute-by-walls.js", awArgs).code, 0);
const readAw = (file) => new Map(
  fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean).slice(1)
    .map((l) => { const c = l.split(","); return [c[1], `${c[3]}|${c[4]}`]; })
);
const awRows = readAw(awOut);
checkValue("归属几何层：房间内箱 → 候选定案", awRows.get("IN_A"), "AUTO|DB001");
checkValue("归属几何层：另一间箱 → 候选定案", awRows.get("IN_B"), "AUTO|DB002");
checkValue("归属几何层：密闭小间 → 全挡待人工", awRows.get("SEALED"), "AMBIG_ALL_BLOCKED|");
checkValue("归属几何层：压在墙上 → 贴墙待人工", awRows.get("ON_WALL"), "AMBIG_WALL_EMBED|");
checkValue("归属几何层：贴墙 50mm → 贴墙待人工", awRows.get("HUG"), "AMBIG_WALL_EMBED|");
checkValue("归属几何层：无坐标 → NO_XY", awRows.get("NOXY"), "NO_XY|");
const awRm = path.join(tmp, "aw-rm.json");
fs.writeFileSync(awRm, JSON.stringify([["走廊", 11000, 2500]]), "utf8");
const awOut2 = path.join(tmp, "aw-out2.csv");
run("attribute-by-walls.js", [...awArgs.slice(0, -1), awOut2, "--rmname", awRm]);
checkValue("归属几何层：房名同腔匹配 → AUTO_RM", readAw(awOut2).get("IN_B"), "AUTO_RM|DB002");

// ---------- 归属输入提取器（dump-attribution-inputs.js）：合成 DXF 验证 ----------
const awDxf = path.join(tmp, "aw.dxf");
const dxfPair = (code, value) => `${code}\r\n${value}\r\n`;
const dxfEntity = (type, layer, extra) => dxfPair(0, type) + dxfPair(8, layer) + extra;
fs.writeFileSync(
  awDxf,
  dxfPair(0, "SECTION") + dxfPair(2, "ENTITIES") +
    dxfEntity("LINE", "WALL", dxfPair(10, 0) + dxfPair(20, 0) + dxfPair(11, 6000) + dxfPair(21, 0)) +
    dxfEntity("LINE", "WALL", dxfPair(10, 6000) + dxfPair(20, 0) + dxfPair(11, 6000) + dxfPair(21, 4000)) +
    dxfEntity("LINE", "WALL", dxfPair(10, 6000) + dxfPair(20, 4000) + dxfPair(11, 0) + dxfPair(21, 4000)) +
    dxfEntity("LINE", "WALL", dxfPair(10, 0) + dxfPair(20, 4000) + dxfPair(11, 0) + dxfPair(21, 0)) +
    dxfEntity("TEXT", "CODE-LAYER", dxfPair(10, 500) + dxfPair(20, 500) + dxfPair(40, 200) + dxfPair(1, "R001") + dxfPair(72, 1)) +
    dxfEntity("TEXT", "NAME-LAYER", dxfPair(10, 1500) + dxfPair(20, 1500) + dxfPair(40, 300) + dxfPair(1, "设备间1") + dxfPair(72, 1)) +
    dxfPair(0, "ENDSEC") + dxfPair(0, "EOF"),
  "utf8"
);
check("输入提取器：--list-layers 可运行", run("dump-attribution-inputs.js", ["--dxf", awDxf, "--list-layers"]).code, 0);
const dump = run("dump-attribution-inputs.js", [
  "--dxf", awDxf, "--wall-layers", "WALL", "--code-layers", "CODE", "--name-layers", "NAME",
  "--prefix", "awin", "--outdir", tmp,
]);
check("输入提取器：生成三个 JSON", dump.code, 0);
const awWallsJson = JSON.parse(fs.readFileSync(path.join(tmp, "awin_walls.json"), "utf8"));
const awCodesJson = JSON.parse(fs.readFileSync(path.join(tmp, "awin_codes.json"), "utf8"));
const awNamesJson = JSON.parse(fs.readFileSync(path.join(tmp, "awin_names.json"), "utf8"));
checkValue("输入提取器：墙线段数", String(awWallsJson.length), "4");
checkValue("输入提取器：编号文字内容", awCodesJson.length === 1 ? awCodesJson[0][0] : `条数=${awCodesJson.length}`, "R001");
checkValue("输入提取器：房名文字内容", awNamesJson.length === 1 ? awNamesJson[0][0] : `条数=${awNamesJson.length}`, "设备间1");
checkValue("输入提取器：文字坐标取点为数值", typeof awCodesJson[0][1], "number");

const failed = results.filter((r) => !r.ok);
console.log("");
console.log(`结果: ${results.length - failed.length}/${results.length} PASS`);
console.log(`临时目录: ${tmp}`);
process.exit(failed.length ? 1 : 0);
