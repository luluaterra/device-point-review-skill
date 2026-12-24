#!/usr/bin/env node
/*
 * dxf-text.js —— DXF 文字提取（零依赖）
 *
 * 取点口径（通用规则第 2 条）：
 *   文字坐标必须取"真实显示包围盒中心"。插入点（10/20）只是基线/对齐起点，
 *   直接用会让点位整体偏移。
 *
 * 本实现给出两个点，并明确标注来源：
 *   insertPoint —— 实体给的插入点
 *   center      —— 估算包围盒中心（按字符宽度估算字宽，再按旋转角绕插入点旋转）
 *   centerMode  —— "estimated-width"（估算）或 "insert-point-only"
 *
 * 为什么是估算：精确字宽需要加载真实字体并按字符 advance 累加。本机可用字体是
 * simsun.ttc 等，解析 TTC 的 cmap/hmtx 属于额外工程量。因此这里：
 *   - 估算只用于"文字落在哪个房间"这类归属判断；
 *   - 一旦需要把文字中心当最终坐标输出，必须升级为真实字宽（见 references/dxf-and-visual.md），
 *     或把 centerMode 如实写进交付说明。
 *
 * 支持下述对齐约定：单行 TEXT 左/中/右对齐（72=0/1/2）、常见 MTEXT attachment（1~9）。
 */
"use strict";

function decodeText(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (e) {
    return buf.toString("latin1");
  }
}

function* iteratePairs(text) {
  let pending = null;
  let start = 0;
  while (start <= text.length - 1) {
    let nl = text.indexOf("\n", start);
    if (nl < 0) nl = text.length;
    let end = nl;
    if (end > start && text[end - 1] === "\r") end--;
    const line = text.slice(start, end).trim();
    start = nl + 1;
    if (pending == null) pending = line;
    else {
      yield { code: pending, value: line };
      pending = null;
    }
  }
}

// 估算单字符宽度系数（相对字高）
function charWidth(c) {
  const code = c.codePointAt(0);
  if (code <= 0x20) return 0.3;
  if (code >= 0x4e00 && code <= 0x9fff) return 1.0; // CJK
  if (code >= 0x3000 && code <= 0x303f) return 1.0;
  if (code >= 0xff00 && code <= 0xffef) return 1.0;
  if (code >= 0x30 && code <= 0x39) return 0.55; // 数字
  if (code >= 0x41 && code <= 0x5a) return 0.62; // 大写
  if (code >= 0x61 && code <= 0x7a) return 0.52; // 小写
  return 0.6;
}

function estimateWidth(s, height) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch);
  return w * height;
}

// 清理 MTEXT 的内联格式码
function cleanMText(s) {
  return String(s)
    .replace(/\\\\[Pp]/g, " ")
    .replace(/\\[A-Za-z][^;]*;/g, "")
    .replace(/[{}]/g, "")
    .replace(/\\\\/g, "")
    .trim();
}

function num(codes, code) {
  const pair = codes.find((c) => c.code === code);
  if (!pair) return undefined;
  const v = Number(pair.value);
  return Number.isFinite(v) ? v : undefined;
}
function strOf(codes, code) {
  const pair = codes.find((c) => c.code === code);
  return pair ? pair.value : undefined;
}
function allOf(codes, code) {
  return codes.filter((c) => c.code === code).map((c) => c.value);
}

const TEXT_TYPES = new Set(["TEXT", "MTEXT", "ATTDEF"]);

/*
 * 提取文字实体。
 * options:
 *   layers  只保留这些图层（子串匹配），空=全部
 */
function extractTexts(buf, options) {
  const opt = options || {};
  const layerPatterns = opt.layers && opt.layers.length ? opt.layers : null;
  // 默认只读 ENTITIES：BLOCKS 段里是块内局部坐标，混进世界坐标会凭空造出
  // 一批"位于原点附近"的假文字。需要块内文字时必须自己展开块变换。
  const includeBlocks = !!opt.includeBlocks;
  const text = decodeText(buf);
  const out = [];
  const layerCount = new Map();
  let section = null;
  let current = null;
  const inEntities = () => section === "ENTITIES" || (includeBlocks && section === "BLOCKS");

  const flush = () => {
    if (!current || !inEntities()) {
      current = null;
      return;
    }
    if (TEXT_TYPES.has(current.type)) {
      const c = current.codes;
      const layer = strOf(c, "8") || "0";
      let content = current.type === "MTEXT" ? allOf(c, "3").join("") + (strOf(c, "1") || "") : strOf(c, "1") || "";
      if (current.type === "MTEXT") content = cleanMText(content);
      if (content.trim()) {
        const layerOk = !layerPatterns || layerPatterns.some((p) => layer.includes(p));
        if (layerOk) {
          const height = num(c, "40") || 0;
          const rotationDeg = num(c, "50") || 0;
          const alignH = num(c, "72");
          const attachment = num(c, "71");
          const p1 = [num(c, "10"), num(c, "20")];
          const p2 = [num(c, "11"), num(c, "21")];
          const hasP2 = Number.isFinite(p2[0]) && Number.isFinite(p2[1]) && !(p2[0] === 0 && p2[1] === 0);
          const anchor = hasP2 ? p2 : p1;
          let insertPoint = anchor;
          let center = anchor;
          let centerMode = "insert-point-only";

          if (Number.isFinite(anchor[0]) && Number.isFinite(anchor[1]) && height > 0) {
            const w = estimateWidth(content, height);
            // 水平对齐：0=左 1=中 2=右（TEXT 用 72；MTEXT 用 attachment 的列）
            let mode = alignH;
            if (current.type === "MTEXT" && attachment != null) {
              const col = ((attachment - 1) % 3) + 1; // 1=左 2=中 3=右
              mode = col - 1;
            }
            let dx = 0;
            if (mode === 0) dx = w / 2;
            else if (mode === 1) dx = 0;
            else if (mode === 2) dx = -w / 2;
            const rad = (rotationDeg * Math.PI) / 180;
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);
            center = [anchor[0] + dx * cos, anchor[1] + dx * sin];
            centerMode = "estimated-width";
          }
          out.push({
            section,
            type: current.type,
            layer,
            handle: strOf(c, "5") || null,
            content,
            height,
            rotationDeg,
            insertPoint: { x: insertPoint[0], y: insertPoint[1] },
            center: { x: center[0], y: center[1] },
            centerMode,
          });
          layerCount.set(layer, (layerCount.get(layer) || 0) + 1);
        }
      }
    }
    current = null;
  };

  for (const { code, value } of iteratePairs(text)) {
    if (code === "0") {
      if (value === "SECTION") {
        flush();
        section = null;
        continue;
      }
      if (value === "ENDSEC") {
        flush();
        section = null;
        continue;
      }
      if (value === "EOF") {
        flush();
        break;
      }
      flush();
      current = { type: value, codes: [] };
      continue;
    }
    if (current) current.codes.push({ code, value });
    else if (code === "2") section = value;
  }
  flush();

  return {
    texts: out,
    layers: [...layerCount.entries()].map(([layer, count]) => ({ layer, count })).sort((a, b) => b.count - a.count),
  };
}

module.exports = { extractTexts, estimateWidth, charWidth, cleanMText };
