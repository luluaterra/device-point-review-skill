/*
 * review-contract.js —— V2 通用审查契约
 *
 * 统一四维状态、最终上传状态和数量汇总。项目适配器可以提供证据，
 * 但不能自己改写最终状态；最终状态必须由本模块推导。
 */
"use strict";

// evidence-gates.md §0.4：closed(dimension) = 通过 / 用户锁定通过（仅房间）
//                                        / 参数卡声明 N/A + 已记录替代证据 + 有效确认来源。
// "不适用"不是无条件通过：它必须在行上带 na_declarations（写明参数卡声明、替代证据和确认来源），
// 否则该维度按未闭环处理，最终状态只能是"暂缓上传"。
const ROOM_PASS = new Set(["通过", "用户锁定通过"]);
const DIM_PASS = new Set(["通过"]);
const ANY_PASS = new Set([...ROOM_PASS, ...DIM_PASS, "不适用"]);
const NA = "不适用";

function isFixedExclusion(row) {
  if (!row) return false;
  if (row.fixedExclusion === true) return true;
  return /^(是|true|固定排除)$/i.test(String(row.fixedExclusion == null ? "" : row.fixedExclusion).trim());
}

function naDeclared(row) {
  if (!row) return false;
  const value = row.naDeclarations == null ? "" : String(row.naDeclarations).trim();
  return value.length > 0;
}

function statusOf(row, dimension) {
  if (!row) return "";
  if (dimension === "room") return String(row.roomStatus || "").trim();
  if (dimension === "platform") return String(row.platformStatus || "").trim();
  if (dimension === "xyz") return String(row.xyzStatus || "").trim();
  return "";
}

// 兼容旧调用：只按状态字符串判断（不含 N/A 声明校验）。定案请用 isClosed(row, dimension)。
function isPass(status, dimension) {
  const value = String(status || "").trim();
  if (dimension === "room") return ROOM_PASS.has(value) || value === NA;
  if (dimension === "platform" || dimension === "xyz") return DIM_PASS.has(value) || value === NA;
  return ANY_PASS.has(value);
}

function isClosed(row, dimension) {
  const value = statusOf(row, dimension);
  if (value === "通过") return true;
  if (dimension === "room" && value === "用户锁定通过") return true;
  if (value === NA) return naDeclared(row);
  return false;
}

function deriveFinalUploadStatus(row) {
  if (isFixedExclusion(row)) return "固定排除";
  return isClosed(row, "room") && isClosed(row, "platform") && isClosed(row, "xyz") ? "可上传" : "暂缓上传";
}

function roomStatusFromSpatial(spatialStatus) {
  const value = String(spatialStatus || "");
  if (/唯一落入/.test(value) && !/待确认/.test(value)) return "通过";
  // "空间边界无效"是多边形结构性失败 → 阻断；其余未落定的落区结果转人工确认。
  if (/边界无效/.test(value)) return "阻断";
  if (/用户锁定/.test(value)) return "用户锁定通过";
  if (/不适用/.test(value)) return "不适用";
  // evidence-gates.md §3.4：不落入任何空间 / 未在任何空间内 → 人工复核（待人工确认），不是阻断；
  // 阻断只留给"空间边界无效"这类结构性失败。
  if (/未落入/.test(value)) return "待人工确认";
  if (value) return "待人工确认";
  return "阻断";
}

function makeGateReasons(row) {
  const reasons = [];
  if (isFixedExclusion(row)) return reasons; // 固定排除是合法状态，不是未通过
  for (const [dimension, label] of [["room", "房间状态"], ["platform", "平台位置状态"], ["xyz", "XYZ状态"]]) {
    if (isClosed(row, dimension)) continue;
    const value = statusOf(row, dimension) || "空";
    reasons.push(value === NA ? `${label}=不适用（缺 na_declarations 声明）` : `${label}=${value}`);
  }
  return reasons;
}

function makeReasonCodes(row) {
  const codes = [];
  for (const [dimension, code] of [["room", "ROOM"], ["platform", "PLATFORM"], ["xyz", "XYZ"]]) {
    if (statusOf(row, dimension) === NA && !naDeclared(row)) codes.push(`${code}_NA_NOT_DECLARED`);
  }
  if (row.roomStatus === "阻断") codes.push("ROOM_BLOCKED");
  else if (!isPass(row.roomStatus, "room")) codes.push("ROOM_REVIEW");
  if (row.platformStatus === "阻断") codes.push("PLATFORM_POSITION_ID_MISSING");
  else if (!isPass(row.platformStatus, "platform")) codes.push("PLATFORM_REVIEW");
  if (row.xyzStatus === "参数缺失") codes.push("XYZ_PARAMETERS_MISSING");
  else if (row.xyzStatus === "阻断") codes.push("XYZ_BLOCKED");
  else if (!isPass(row.xyzStatus, "xyz")) codes.push("XYZ_REVIEW");
  if (isFixedExclusion(row)) codes.push("FIXED_EXCLUSION");
  if (row.finalUploadStatus === "暂缓上传") codes.push("UPLOAD_DEFERRED");
  return [...new Set(codes)];
}

function summarizeRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const count = (key) => {
    const map = new Map();
    for (const row of list) {
      const value = String(row[key] == null ? "" : row[key]);
      map.set(value, (map.get(value) || 0) + 1);
    }
    return Object.fromEntries(map);
  };
  const final = count("finalUploadStatus");
  return {
    total: list.length,
    roomStatus: count("roomStatus"),
    platformStatus: count("platformStatus"),
    xyzStatus: count("xyzStatus"),
    finalUploadStatus: final,
    uploadable: final["可上传"] || 0,
    deferred: final["暂缓上传"] || 0,
    excluded: final["固定排除"] || 0,
  };
}

function assertUploadableRows(rows) {
  const problems = [];
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) problems.push("审查表没有数据行");
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const expected = deriveFinalUploadStatus(row);
    if (String(row.finalUploadStatus || "") !== expected) problems.push(`第 ${i + 1} 行最终上传状态不是推导值：${row.finalUploadStatus || "空"} → ${expected}`);
    // 固定排除是合法派生状态：它必须从上传文件里排除，但不构成阻断。
    if (expected === "固定排除") continue;
    if (expected !== "可上传") problems.push(`第 ${i + 1} 行不可上传：${makeGateReasons(row).join("；") || expected}`);
  }
  return { ok: problems.length === 0, problems };
}

module.exports = {
  PASS: ANY_PASS,
  isPass,
  isClosed,
  isFixedExclusion,
  naDeclared,
  deriveFinalUploadStatus,
  roomStatusFromSpatial,
  makeGateReasons,
  makeReasonCodes,
  summarizeRows,
  assertUploadableRows,
};
