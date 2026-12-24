#!/usr/bin/env node
/*
 * 只读 xlsx 解析库（零第三方依赖，Node 内置 zlib）
 *
 * 审查场景只需要“读得准、能核结构”，不需要写 xlsx：
 *   unzip()        解开 xlsx(zip)，返回各 part 的压缩/解压字节
 *   readWorkbook() 工作表列表（名称/顺序/隐藏状态）、共享字符串、定义名称
 *   readSheet()    单元格（值/类型/样式索引/公式）、列宽、合并、数据验证、冻结、筛选
 *   cellText()     取单元格文本
 *   isTextCell()   判断是否为文本类型（长位置ID必须为文本）
 *
 * 关键约定：单元格 t 属性缺失或为 "n" 即数值类型；"s"=共享字符串、"str"=公式字符串、
 * "inlineStr"=内联字符串。长标识符只要落在数值类型上就必须判为损坏风险。
 */
"use strict";
const fs = require("fs");
const zlib = require("zlib");

// OOXML 允许带命名空间前缀（如 <x:sheet>），所有标签正则都要兼容
const NS = "(?:[A-Za-z0-9_.-]+:)?";
function tag(name) {
  return "<" + NS + name + "\\b";
}
function tagOpen(name) {
  return "<" + NS + name + "[^>]*>";
}
function tagClose(name) {
  return "<\\/" + NS + name + ">";
}

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

function findSignature(buf, sig, fromEnd) {
  if (fromEnd) {
    for (let i = buf.length - 4; i >= 0; i--) if (buf.readUInt32LE(i) === sig) return i;
    return -1;
  }
  for (let i = 0; i + 4 <= buf.length; i++) if (buf.readUInt32LE(i) === sig) return i;
  return -1;
}

function unzip(buf) {
  const eocd = findSignature(buf, SIG_EOCD, true);
  if (eocd < 0) throw new Error("不是有效的 zip/xlsx：未找到 EOCD 记录");
  let count = buf.readUInt16LE(eocd + 10);
  let cenOffset = buf.readUInt32LE(eocd + 16);

  if (cenOffset === 0xffffffff || count === 0xffff) {
    const loc = findSignature(buf, SIG_EOCD64_LOC, true);
    if (loc >= 0) {
      const z64 = Number(buf.readBigUInt64LE(loc + 8));
      if (z64 + 56 <= buf.length && buf.readUInt32LE(z64) === SIG_EOCD64) {
        count = Number(buf.readBigUInt64LE(z64 + 32));
        cenOffset = Number(buf.readBigUInt64LE(z64 + 48));
      }
    }
  }

  const out = [];
  let p = cenOffset;
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== SIG_CEN) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (/\/$/.test(name)) continue;

    if (buf.readUInt32LE(localOff) !== SIG_LOC) throw new Error("zip 局部头损坏: " + name);
    const lnLen = buf.readUInt16LE(localOff + 26);
    const leLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lnLen + leLen;
    const raw = buf.slice(dataOff, dataOff + compSize);
    let data = raw;
    if (method === 8) data = zlib.inflateRawSync(raw);
    else if (method !== 0) throw new Error("不支持的压缩方式 " + method + ": " + name);
    out.push({ name, method, raw, data });
  }
  return out;
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function richText(inner) {
  let s = "";
  const re = new RegExp(tagOpen("t") + "([\\s\\S]*?)" + tagClose("t"), "g");
  let m;
  while ((m = re.exec(inner))) s += xmlUnescape(m[1]);
  return s;
}

function parseRef(ref) {
  const m = /^([A-Z]+)(\d+)$/.exec(String(ref).trim().toUpperCase());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) - 1, colName: m[1] };
}

function colNameToIndex(name) {
  let col = 0;
  for (const ch of String(name).toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return col - 1;
}

function indexToColName(idx) {
  let s = "";
  let n = idx + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function parseRange(ref) {
  const m = /^(?:'?([^'!]+)'?!)?(\$?[A-Z]+\$?\d+)(?::(\$?[A-Z]+\$?\d+))?$/i.exec(String(ref).trim());
  if (!m) return null;
  const a = parseRef(m[2].replace(/\$/g, ""));
  const b = m[3] ? parseRef(m[3].replace(/\$/g, "")) : a;
  if (!a || !b) return null;
  return {
    sheet: m[1] || null,
    minCol: Math.min(a.col, b.col),
    maxCol: Math.max(a.col, b.col),
    minRow: Math.min(a.row, b.row),
    maxRow: Math.max(a.row, b.row),
  };
}

function readWorkbook(file) {
  const buf = fs.readFileSync(file);
  const parts = unzip(buf);
  const map = new Map(parts.map((e) => [e.name, e.data]));
  const text = (n) => (map.has(n) ? map.get(n).toString("utf8") : null);

  if (!map.has("xl/workbook.xml")) throw new Error("不是有效的 xlsx：缺少 xl/workbook.xml");
  const wbXml = text("xl/workbook.xml");

  const sheets = [];
  let m;
  const sheetRe = new RegExp(tag("sheet") + "([^>]*?)\\/?>", "g");
  while ((m = sheetRe.exec(wbXml))) {
    const attrs = m[1];
    const get = (k) => {
      const r = new RegExp("(?:^|\\s)" + NS + k + '="([^"]*)"').exec(attrs);
      return r ? xmlUnescape(r[1]) : null;
    };
    sheets.push({
      name: get("name"),
      sheetId: get("sheetId"),
      state: get("state") || "visible",
      rid: get("id"),
    });
  }

  const relsXml = text("xl/_rels/workbook.xml.rels") || "";
  const relMap = new Map();
  const relRe = new RegExp(tag("Relationship") + "([^>]*?)\\/?>", "g");
  while ((m = relRe.exec(relsXml))) {
    const attrs = m[1];
    const id = (/(?:^|\s)Id="([^"]*)"/.exec(attrs) || [])[1];
    const target = (/(?:^|\s)Target="([^"]*)"/.exec(attrs) || [])[1];
    if (id && target) relMap.set(id, target);
  }
  const toPart = (t) => {
    if (!t) return null;
    let s = String(t).replace(/\\/g, "/");
    if (s.startsWith("/")) return s.replace(/^\//, "");
    s = s.replace(/^\.\//, "");
    if (s.startsWith("xl/")) return s;
    return "xl/" + s.replace(/^(\.\.\/)+/, "");
  };
  for (const s of sheets) s.path = toPart(relMap.get(s.rid));

  const definedNames = [];
  const dnRe = new RegExp(tag("definedName") + "([^>]*)>([\\s\\S]*?)" + tagClose("definedName"), "g");
  while ((m = dnRe.exec(wbXml))) {
    const name = (/(?:^|\s)name="([^"]*)"/.exec(m[1]) || [])[1];
    const localSheetId = (/(?:^|\s)localSheetId="([^"]*)"/.exec(m[1]) || [])[1] || null;
    definedNames.push({ name: name ? xmlUnescape(name) : null, localSheetId, value: xmlUnescape(m[2]) });
  }

  const sharedStrings = [];
  const ssXml = text("xl/sharedStrings.xml");
  if (ssXml) {
    const siRe = new RegExp(tagOpen("si") + "([\\s\\S]*?)" + tagClose("si"), "g");
    while ((m = siRe.exec(ssXml))) sharedStrings.push(richText(m[1]));
  }

  return { file, parts, map, text, sheets, definedNames, sharedStrings, stylesXml: text("xl/styles.xml") };
}

function readSheet(wb, sheetName) {
  const info = wb.sheets.find((s) => s.name === sheetName);
  if (!info) throw new Error("找不到工作表: " + sheetName);
  const xml = wb.text(info.path);
  if (xml == null) throw new Error("工作表 XML 缺失: " + info.path);

  const rows = new Map();
  let m;
  const rowRe = new RegExp(tag("row") + "([^>]*?)(?:\\/>|>([\\s\\S]*?)" + tagClose("row") + ")", "g");
  while ((m = rowRe.exec(xml))) {
    const rowR = (/(?:^|\s)r="(\d+)"/.exec(m[1]) || [])[1];
    const rowIdx = rowR ? Number(rowR) - 1 : rows.size;
    const cells = new Map();
    const body = m[2] || "";
    let cm;
    let autoCol = 0;
    const cellRe = new RegExp(tag("c") + "([^>]*?)(?:\\/>|>([\\s\\S]*?)" + tagClose("c") + ")", "g");
    while ((cm = cellRe.exec(body))) {
      const attrs = cm[1];
      const inner = cm[2] || "";
      const refAttr = (/(?:^|\s)r="([A-Za-z]+\d+)"/.exec(attrs) || [])[1];
      const t = (/(?:^|\s)t="([^"]*)"/.exec(attrs) || [])[1] || null;
      const s = (/(?:^|\s)s="(\d+)"/.exec(attrs) || [])[1];
      const vMatch = new RegExp(tagOpen("v") + "([\\s\\S]*?)" + tagClose("v")).exec(inner);
      const isMatch = new RegExp(tagOpen("is") + "([\\s\\S]*?)" + tagClose("is")).exec(inner);
      const fMatch = new RegExp(tagOpen("f") + "([\\s\\S]*?)" + tagClose("f")).exec(inner);
      let colIdx;
      if (refAttr) {
        const parsed = parseRef(refAttr);
        if (!parsed) continue;
        colIdx = parsed.col;
        autoCol = colIdx + 1;
      } else {
        colIdx = autoCol++;
      }
      cells.set(colIdx, {
        ref: refAttr || indexToColName(colIdx) + (rowIdx + 1),
        col: colIdx,
        row: rowIdx,
        t,
        styleIndex: s == null ? null : Number(s),
        raw: vMatch ? xmlUnescape(vMatch[1]) : null,
        inline: isMatch ? richText(isMatch[1]) : null,
        formula: fMatch ? xmlUnescape(fMatch[1]) : null,
      });
    }
    rows.set(rowIdx, cells);
  }

  const cols = [];
  const colsBlock = new RegExp(tagOpen("cols") + "([\\s\\S]*?)" + tagClose("cols")).exec(xml);
  if (colsBlock) {
    const colRe = new RegExp(tag("col") + "([^>]*?)\\/?>", "g");
    while ((m = colRe.exec(colsBlock[1]))) {
      const a = m[1];
      const g = (k) => {
        const r = new RegExp("(?:^|\\s)" + NS + k + '="([^"]*)"').exec(a);
        return r ? r[1] : null;
      };
      cols.push({
        min: Number(g("min")),
        max: Number(g("max")),
        width: g("width") == null ? null : Number(g("width")),
        customWidth: g("customWidth") === "1",
        hidden: g("hidden") === "1",
      });
    }
  }

  const mergeCells = [];
  const mcRe = new RegExp(tag("mergeCell") + '[^>]*ref="([^"]+)"', "g");
  while ((m = mcRe.exec(xml))) mergeCells.push(m[1]);

  const dataValidations = [];
  const dvRe = new RegExp(tag("dataValidation") + "([^>]*?)(?:\\/>|>([\\s\\S]*?)" + tagClose("dataValidation") + ")", "g");
  while ((m = dvRe.exec(xml))) {
    const a = m[1];
    const body = m[2] || "";
    const g = (k) => {
      const r = new RegExp("(?:^|\\s)" + NS + k + '="([^"]*)"').exec(a);
      return r ? xmlUnescape(r[1]) : null;
    };
    const f1 = new RegExp(tagOpen("formula1") + "([\\s\\S]*?)" + tagClose("formula1")).exec(body);
    dataValidations.push({ type: g("type"), sqref: g("sqref"), allowBlank: g("allowBlank"), formula1: f1 ? xmlUnescape(f1[1]) : null });
  }

  const pane = new RegExp(tag("pane") + "[^>]*\\/>").exec(xml);
  const autoFilter = new RegExp(tag("autoFilter") + '[^>]*?ref="([^"]+)"').exec(xml);

  return {
    name: sheetName,
    state: info.state,
    rows,
    cols,
    mergeCells,
    dataValidations,
    freezePane: pane ? pane[0] : null,
    autoFilter: autoFilter ? autoFilter[1] : null,
    xmlLength: xml.length,
  };
}

function isTextCell(cell) {
  if (!cell) return false;
  return cell.t === "s" || cell.t === "str" || cell.t === "inlineStr";
}

function cellText(cell, sharedStrings) {
  if (!cell) return "";
  if (cell.inline != null) return cell.inline;
  if (cell.raw == null) return "";
  if (cell.t === "s") {
    const i = Number(cell.raw);
    return sharedStrings[i] != null ? sharedStrings[i] : "";
  }
  return cell.raw;
}

function headerMap(sheet, wb, headerRow = 1) {
  const row = sheet.rows.get(headerRow - 1);
  const columns = [];
  const dup = [];
  const byName = new Map();
  if (!row) return { columns, dup, byName };
  for (const [colIdx, cell] of [...row.entries()].sort((a, b) => a[0] - b[0])) {
    const name = String(cellText(cell, wb.sharedStrings)).trim();
    if (!name) continue;
    if (byName.has(name)) dup.push(name);
    else {
      byName.set(name, colIdx);
      columns.push({ name, col: colIdx, colName: indexToColName(colIdx) });
    }
  }
  return { columns, dup, byName };
}

function sheetToRows(sheet, wb, { maxRow = 200000, maxCol = 300 } = {}) {
  const rows = [];
  for (const [rowIdx, cells] of [...sheet.rows.entries()].sort((a, b) => a[0] - b[0])) {
    if (rowIdx >= maxRow) break;
    const arr = [];
    for (const [colIdx, cell] of [...cells.entries()].sort((a, b) => a[0] - b[0])) {
      if (colIdx >= maxCol) break;
      arr[colIdx] = cellText(cell, wb.sharedStrings);
    }
    rows[rowIdx] = arr;
  }
  return rows;
}

module.exports = {
  unzip,
  readWorkbook,
  readSheet,
  isTextCell,
  cellText,
  headerMap,
  sheetToRows,
  parseRef,
  parseRange,
  colNameToIndex,
  indexToColName,
  xmlUnescape,
};
