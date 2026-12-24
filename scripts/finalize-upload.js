#!/usr/bin/env node
/*
 * finalize-upload.js —— V2 最终上传硬闸门
 *
 * 输入必须是逐台审查表，不能直接把候选 XY 表当成果。
 * 只有四维状态推导为“可上传”的行才会写入最终文件；任一行不通过则不写成果。
 *
 * 用法：
 *   node finalize-upload.js --review <审查表.csv> --out <导入表.csv> [--report <报告.json>]
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { deriveFinalUploadStatus, isFixedExclusion, summarizeRows, makeGateReasons } = require(path.join(__dirname, "lib", "review-contract.js"));

// 点位编号的列名在不同适配器里不同：run-universal 出的是"设备编号"，适配器可自定 point_id。
// 这里统一按候选列表解析，避免"列名不一致 → 整条链走不通"。
const POINT_ID_ALIASES = ["点位编号", "设备编号", "点位ID", "设备ID", "point_id", "pointId"];
const NA_DECL_ALIASES = ["na_declarations", "不适用声明", "N/A声明"];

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

function parseCsv(text) {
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

function writeCsv(file, header, data) {
  const esc = (value) => {
    const s = value == null ? "" : String(value);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  fs.writeFileSync(file, "\uFEFF" + [header, ...data].map((row) => row.map(esc).join(",")).join("\r\n") + "\r\n", "utf8");
}

const args = parseArgs(process.argv.slice(2));
if (!args.review || !args.out) {
  console.error("用法: node finalize-upload.js --review <审查表.csv> --out <导入表.csv> [--report <报告.json>]");
  process.exit(2);
}

const problems = [];
let rows = [];
let header = [];
try {
  const rawRows = parseCsv(fs.readFileSync(args.review, "utf8"));
  header = rawRows.shift() || [];
  const index = new Map(header.map((name, i) => [String(name).trim(), i]));
  const required = [
    "名称",
    "楼层",
    "房间号",
    "X坐标",
    "Y坐标",
    "房间状态",
    "平台位置状态",
    "XYZ状态",
    "row_key",
    "project_card_ref",
    "rule_version",
    "adapter_name",
    "source_version_refs",
    "evidence_refs",
    "negative_evidence_refs",
    "stage_status",
    "reason_codes",
  ];
  const pointIdField = POINT_ID_ALIASES.find((name) => index.has(name));
  if (!pointIdField) problems.push(`审查表缺少点位编号列（可接受的列名：${POINT_ID_ALIASES.join("、")}）`);
  const missing = required.filter((name) => !index.has(name));
  if (missing.length) problems.push(`审查表缺少必要列：${missing.join("、")}`);
  if (!missing.length) {
    const naField = NA_DECL_ALIASES.find((name) => index.has(name));
    rows = rawRows.map((raw, i) => {
      const get = (name) => String(raw[index.get(name)] == null ? "" : raw[index.get(name)]).trim();
      const fixed = ["固定排除", "固定排除状态"].some((name) => index.has(name) && /^(是|true|固定排除)$/i.test(get(name)));
      const row = {
        pointId: pointIdField ? get(pointIdField) : "",
        name: get("名称"),
        floor: get("楼层"),
        roomNo: get("房间号"),
        x: get("X坐标"),
        y: get("Y坐标"),
        source: index.has("坐标来源") ? get("坐标来源") : "审查通过",
        note: index.has("备注") ? get("备注") : "V2审查通过",
        roomStatus: get("房间状态"),
        platformStatus: get("平台位置状态"),
        xyzStatus: get("XYZ状态"),
        rowKey: get("row_key"),
        projectCardRef: get("project_card_ref"),
        ruleVersion: get("rule_version"),
        adapterName: get("adapter_name"),
        sourceVersionRefs: get("source_version_refs"),
        evidenceRefs: get("evidence_refs"),
        negativeEvidenceRefs: get("negative_evidence_refs"),
        stageStatus: get("stage_status"),
        reasonCodes: get("reason_codes"),
        naDeclarations: naField ? get(naField) : "",
        fixedExclusion: fixed,
        suppliedFinalUploadStatus: index.has("最终上传状态") ? get("最终上传状态") : "",
        rowNumber: i + 2,
      };
      row.derivedFinalUploadStatus = deriveFinalUploadStatus(row);
      row.finalUploadStatus = row.derivedFinalUploadStatus;
      row.gateReasons = makeGateReasons(row);
      // 固定排除行是合法排除项：不写上传文件，也不构成阻断；其字段允许留空。
      const excluded = isFixedExclusion(row);
      if (!excluded && !row.pointId) problems.push(`第 ${row.rowNumber} 行点位编号为空`);
      for (const [field, label] of [["rowKey", "row_key"], ["projectCardRef", "project_card_ref"], ["ruleVersion", "rule_version"], ["adapterName", "adapter_name"], ["sourceVersionRefs", "source_version_refs"], ["evidenceRefs", "evidence_refs"], ["stageStatus", "stage_status"]]) {
        if (!excluded && !row[field]) problems.push(`第 ${row.rowNumber} 行 ${label} 为空`);
      }
      if ((row.x === "") !== (row.y === "")) problems.push(`第 ${row.rowNumber} 行 X/Y 不成对`);
      if (row.x !== "" && (!Number.isFinite(Number(row.x)) || !Number.isFinite(Number(row.y)))) problems.push(`第 ${row.rowNumber} 行 X/Y 不是数值`);
      if (row.suppliedFinalUploadStatus && row.suppliedFinalUploadStatus !== row.derivedFinalUploadStatus) problems.push(`第 ${row.rowNumber} 行最终上传状态不是推导值：${row.suppliedFinalUploadStatus} → ${row.derivedFinalUploadStatus}`);
      if (!excluded && row.derivedFinalUploadStatus !== "可上传") problems.push(`第 ${row.rowNumber} 行不可上传：${row.gateReasons.join("；") || row.derivedFinalUploadStatus}`);
      return row;
    });
    const seen = new Map();
    for (const row of rows) {
      if (isFixedExclusion(row)) continue;
      if (seen.has(row.pointId)) problems.push(`点位编号重复：第 ${seen.get(row.pointId)} 行与第 ${row.rowNumber} 行均为 ${row.pointId}`);
      else seen.set(row.pointId, row.rowNumber);
    }
    if (!rows.length) problems.push("审查表没有数据行");
  }
} catch (error) {
  problems.push(`读取审查表失败：${error.message}`);
}

// 只有推导为"可上传"的行才进最终文件；固定排除与暂缓行一律排除。
const uploadRows = rows.filter((row) => row.derivedFinalUploadStatus === "可上传");
const summary = summarizeRows(rows.map((row) => ({ ...row, finalUploadStatus: row.derivedFinalUploadStatus })));
const report = {
  generatedAt: new Date().toISOString(),
  contract: { name: "V2-common-review", stage: "S7_RELEASE", finalStatusDerived: true },
  input: path.resolve(String(args.review)),
  output: path.resolve(String(args.out)),
  summary,
  problems,
  result: problems.length ? "暂缓上传" : "通过，可上传",
};
if (args.report) fs.writeFileSync(path.resolve(String(args.report)), JSON.stringify(report, null, 2), "utf8");

function writeManifest() {
  const outFile = path.resolve(String(args.out));
  const dir = path.dirname(outFile);
  fs.mkdirSync(dir, { recursive: true });
  const candidates = [
    { name: path.basename(outFile), kind: "upload", role: "final", row_count: problems.length ? 0 : uploadRows.length },
    ...(args.report ? [{ name: path.basename(path.resolve(String(args.report))), kind: "report", role: "process", row_count: null }] : []),
  ];
  const outputs = candidates
    .map((item) => {
      const file = path.join(dir, item.name);
      if (!fs.existsSync(file)) return null;
      return {
        ...item,
        path: file,
        bytes: fs.statSync(file).size,
        sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
      };
    })
    .filter(Boolean);
  // 暂缓行按"任一维度阻断/参数缺失"与"其余待确认"做互斥划分，避免 review/blocked 重复计数
  const deferredRows = rows.filter((row) => row.derivedFinalUploadStatus === "暂缓上传");
  const blockedCount = deferredRows.filter((row) =>
    [row.roomStatus, row.platformStatus, row.xyzStatus].some((v) => ["阻断", "参数缺失"].includes(v))
  ).length;
  const manifest = {
    generatedAt: new Date().toISOString(),
    schema_version: "evidence-gates.v1",
    rule_version: "设备点位视觉审查skill-v1.2.0",
    adapter: { name: "finalize-upload", version: "1", overrides: [] },
    stages: [
      { id: "S5_ROW", status: problems.length ? "BLOCKED" : "PASS", reason_refs: problems.slice(0, 20), output_refs: [] },
      { id: "S6_CLOSURE", status: problems.length ? "BLOCKED" : "PASS", reason_refs: problems.slice(0, 20), output_refs: [] },
      { id: "S7_RELEASE", status: problems.length ? "BLOCKED" : "PASS", reason_refs: problems.slice(0, 20), output_refs: [] },
    ],
    counts: {
      source: rows.length,
      valid: rows.length - summary.excluded,
      uploadable: summary.uploadable,
      review: summary.deferred - blockedCount,
      blocked: blockedCount,
      excluded: summary.excluded,
    },
    outputs,
    release: { status: problems.length ? "暂缓上传" : "通过，可上传", upload_file: problems.length ? null : outFile, blockers: problems },
  };
  fs.writeFileSync(path.join(dir, "output-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

if (problems.length) {
  writeManifest();
  console.log(`结论: 暂缓上传（${problems.length} 个阻断）`);
  for (const problem of problems.slice(0, 30)) console.log(`- ${problem}`);
  if (problems.length > 30) console.log(`- 其余 ${problems.length - 30} 个问题见报告`);
  process.exit(1);
}

// 没有可上传行时不生成上传文件（固定排除与暂缓行都不进任何上传文件）。
if (!uploadRows.length) {
  problems.push(`没有可上传行（总 ${rows.length} 行，固定排除 ${summary.excluded} 行，暂缓 ${summary.deferred} 行）`);
  writeManifest();
  console.log("结论: 暂缓上传（0 个可上传行）");
  for (const problem of problems.slice(0, 30)) console.log(`- ${problem}`);
  process.exit(1);
}

const outHeader = ["点位编号", "名称", "楼层", "房间号", "X坐标", "Y坐标", "坐标来源", "备注"];
writeCsv(
  path.resolve(String(args.out)),
  outHeader,
  uploadRows.map((row) => [row.pointId, row.name, row.floor, row.roomNo, row.x, row.y, row.source, row.note])
);
writeManifest();
console.log(`结论: 通过，可上传（${uploadRows.length} 行${summary.excluded ? `，另有固定排除 ${summary.excluded} 行未写入` : ""}）`);
console.log(`已写入: ${path.resolve(String(args.out))}`);
process.exit(0);
