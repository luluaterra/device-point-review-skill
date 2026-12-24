#!/usr/bin/env node
/*
 * inspect-xlsx.js —— xlsx 只读体检
 *
 * 用途：写数据前先看清模板/空间表的真实结构；写完后核模板有没有被破坏。只读，不修改任何文件。
 *
 * 用法:
 *   node inspect-xlsx.js <文件.xlsx> [--sheet 表名] [--all] [--header 行号] [--json]
 *
 * 检查项：工作表与顺序、隐藏状态、表头与重复列名、已用范围、列宽/隐藏列、合并单元格、
 *         数据验证、冻结窗格、筛选、表对象、长标识符是否文本。发现阻断性问题时退出码为 1。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const x = require(path.join(__dirname, "lib", "xlsx.js"));

// 只有这些列才需要"长标识符是否文本"的强校验
const ID_COL = /(位置ID|位置编号|房间号|房号|设备ID|三方ID|网关|编号)/;
// 明显不是标识符的列（是否xxx、xxx截图、序号、数量、类型、状态、组）
const NOT_ID_COL = /(是否|截图|序号|数量|类型|状态|等级|组|名称|时间|人)/;

function isIdColumn(name) {
  return ID_COL.test(name) && !NOT_ID_COL.test(name);
}

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) {
      a._.push(k);
      continue;
    }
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
const file = ARG._[0];
if (!file) {
  console.error("用法: node inspect-xlsx.js <文件.xlsx> [--sheet 表名] [--all] [--header 行号] [--json]");
  process.exit(2);
}

const problems = [];
const warnings = [];

function looksNumeric(s) {
  return /^-?\d+(\.\d+)?$/.test(String(s).trim());
}
function looksScientific(s) {
  return /^-?\d+(\.\d+)?[eE][+-]?\d+$/.test(String(s).trim());
}

function inspectSheet(wb, sheetInfo, headerRowArg) {
  const sheet = x.readSheet(wb, sheetInfo.name);
  const result = {
    name: sheetInfo.name,
    state: sheetInfo.state,
    hidden: sheetInfo.state !== "visible",
    xmlLength: sheet.xmlLength,
  };

  let maxRow = -1;
  let maxCol = -1;
  for (const [r, cells] of sheet.rows) {
    if (cells.size === 0) continue;
    if (r > maxRow) maxRow = r;
    for (const c of cells.keys()) if (c > maxCol) maxCol = c;
  }
  result.rowCount = maxRow + 1;
  result.colCount = maxCol + 1;
  result.usedRange = maxRow >= 0 ? `A1:${x.indexToColName(maxCol)}${maxRow + 1}` : "(空)";

  let headerRow = headerRowArg ? Number(headerRowArg) : null;
  if (!headerRow) {
    for (let r = 0; r <= maxRow; r++) {
      const cells = sheet.rows.get(r);
      if (cells && cells.size > 0) {
        headerRow = r + 1;
        break;
      }
    }
  }
  result.headerRow = headerRow;
  const hm = x.headerMap(sheet, wb, headerRow || 1);
  result.columns = hm.columns.map((c) => ({ col: c.colName, name: c.name }));
  result.duplicateColumns = hm.dup;

  result.mergeCells = sheet.mergeCells.length;
  result.mergeSamples = sheet.mergeCells.slice(0, 8);
  result.dataValidations = sheet.dataValidations.length;
  result.dataValidationSamples = sheet.dataValidations.slice(0, 8);
  result.freezePane = sheet.freezePane;
  result.autoFilter = sheet.autoFilter;
  result.cols = sheet.cols.map((c) => ({
    range: `${x.indexToColName(c.min - 1)}:${x.indexToColName(c.max - 1)}`,
    width: c.width,
    customWidth: c.customWidth,
    hidden: c.hidden,
  }));

  const idCols = hm.columns.filter((c) => isIdColumn(c.name));
  const idReport = [];
  for (const col of idCols) {
    let checked = 0;
    let numericTyped = 0;
    let textTyped = 0;
    let scientific = 0;
    let longNumeric = 0;
    const badSamples = [];
    for (let r = headerRow || 1; r <= maxRow; r++) {
      const cells = sheet.rows.get(r);
      if (!cells) continue;
      const cell = cells.get(col.col);
      if (!cell) continue;
      const val = x.cellText(cell, wb.sharedStrings);
      if (val === "") continue;
      checked++;
      const isText = x.isTextCell(cell);
      if (isText) textTyped++;
      else numericTyped++;
      if (looksScientific(val)) {
        scientific++;
        if (badSamples.length < 5) badSamples.push({ ref: cell.ref, value: String(val) });
        continue;
      }
      if (!isText && looksNumeric(val)) {
        const digits = String(val).trim().replace(/[-.]/g, "");
        if (digits.length >= 12) {
          longNumeric++;
          if (badSamples.length < 5) badSamples.push({ ref: cell.ref, value: String(val), why: "长编号被存成数值" });
        }
      }
    }
    idReport.push({ column: col.name, col: col.colName, checked, textTyped, numericTyped, scientific, longNumeric, badSamples });
    if (scientific > 0) {
      problems.push(`${sheetInfo.name}!${col.name}(${col.colName}) 出现 ${scientific} 个科学计数法值`);
    }
    if (longNumeric > 0) {
      problems.push(`${sheetInfo.name}!${col.name}(${col.colName}) 有 ${longNumeric}/${checked} 个长编号被存成数值类型，存在精度丢失与科学计数法风险`);
    }
    if (numericTyped > longNumeric + scientific) {
      warnings.push(`${sheetInfo.name}!${col.name}(${col.colName}) 有 ${numericTyped - longNumeric - scientific} 个非文本单元格，但值很短（多为序号一类），未判为阻断`);
    }
  }
  result.longIdColumns = idReport;

  if (hm.dup.length) problems.push(`${sheetInfo.name} 表头存在重复列名: ${hm.dup.join(", ")}`);
  return result;
}

let report;
try {
  const wb = x.readWorkbook(file);
  const wanted = ARG.all
    ? wb.sheets
    : [ARG.sheet ? wb.sheets.find((s) => s.name === ARG.sheet) : wb.sheets.find((s) => s.state === "visible")].filter(Boolean);
  if (!wanted.length) {
    console.error(`找不到工作表: ${ARG.sheet || "(首个可见表)"}`);
    process.exit(2);
  }

  const tableParts = wb.parts.filter((e) => /^xl\/tables\/.*\.xml$/.test(e.name));
  const tableNames = tableParts.map((e) => {
    const xml = e.data.toString("utf8");
    const m = /(?:^|\s)name="([^"]*)"/.exec(xml);
    const ref = /(?:^|\s)ref="([^"]*)"/.exec(xml);
    return { part: e.name, name: m ? m[1] : null, ref: ref ? ref[1] : null };
  });

  report = {
    file,
    fileSizeBytes: fs.statSync(file).size,
    sheetOrder: wb.sheets.map((s) => ({ name: s.name, state: s.state })),
    hiddenSheets: wb.sheets.filter((s) => s.state !== "visible").map((s) => s.name),
    definedNames: wb.definedNames,
    sharedStringCount: wb.sharedStrings.length,
    tables: tableNames,
    sheets: wanted.map((s) => inspectSheet(wb, s, ARG.header)),
  };
} catch (e) {
  console.error("读取失败: " + e.message);
  process.exit(1);
}

if (ARG.json) {
  console.log(JSON.stringify({ report, problems, warnings }, null, 2));
} else {
  console.log(`文件: ${report.file}`);
  console.log(`大小: ${report.fileSizeBytes} 字节`);
  console.log(`工作表顺序: ${report.sheetOrder.map((s) => s.name + (s.state === "visible" ? "" : `[${s.state}]`)).join(" → ")}`);
  if (report.hiddenSheets.length) console.log(`隐藏表: ${report.hiddenSheets.join(", ")}`);
  if (report.definedNames.length) console.log(`定义名称: ${report.definedNames.map((d) => d.name).join(", ")}`);
  if (report.tables.length) console.log(`表对象: ${report.tables.map((t) => `${t.name || "(未命名)"}@${t.ref || "?"}`).join(", ")}`);
  console.log("");
  for (const s of report.sheets) {
    console.log(`── 工作表「${s.name}」${s.hidden ? "（隐藏）" : ""}`);
    console.log(`   已用范围: ${s.usedRange}（${s.rowCount} 行 × ${s.colCount} 列），表头行: ${s.headerRow}`);
    console.log(`   列(${s.columns.length}): ${s.columns.map((c) => `${c.col}=${c.name}`).join(" | ")}`);
    if (s.duplicateColumns.length) console.log(`   [!] 重复列名: ${s.duplicateColumns.join(", ")}`);
    console.log(`   合并单元格: ${s.mergeCells}${s.mergeCells ? "  例: " + s.mergeSamples.join(", ") : ""}`);
    console.log(`   数据验证: ${s.dataValidations}${s.dataValidations ? "  例: " + s.dataValidationSamples.map((d) => `${d.sqref}(${d.type})`).join(", ") : ""}`);
    console.log(`   冻结: ${s.freezePane || "无"} / 筛选: ${s.autoFilter || "无"}`);
    if (s.cols.length) console.log(`   列宽定义: ${s.cols.map((c) => `${c.range}${c.hidden ? "(隐藏)" : ""}${c.width != null ? "=" + c.width : ""}`).join(", ")}`);
    for (const c of s.longIdColumns) {
      console.log(
        `   长ID列「${c.column}」: 检查 ${c.checked} 个，文本 ${c.textTyped}，非文本 ${c.numericTyped}，其中长数值 ${c.longNumeric}，科学计数 ${c.scientific}`
      );
      for (const b of c.badSamples) console.log(`      [!] ${b.ref} = ${b.value}${b.why ? " （" + b.why + "）" : ""}`);
    }
    console.log("");
  }
  if (warnings.length) console.log(`提示（不影响判定）:\n- ` + warnings.join("\n- ") + "\n");
  console.log(problems.length ? `结论: 发现 ${problems.length} 个阻断问题\n- ` + problems.join("\n- ") : "结论: 结构检查未发现阻断问题");
}

process.exit(problems.length ? 1 : 0);
