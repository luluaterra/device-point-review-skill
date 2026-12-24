#!/usr/bin/env node
/*
 * coord.js —— CAD 坐标 ↔ 平台画布 XY（通用换算）
 *
 * 口径（与 AI图片点位编辑器 一致）：
 *   X = (cadX - frame.minx) / scale
 *   Y = (frame.maxy - cadY) / scale      ← Y 轴翻转
 *
 * 为什么必须先减图框原点：CAD 绝对坐标可达几十万，画布只有 (max-min)/scale 量级；
 * 直接写绝对坐标 = 点位全在画布外。
 *
 * frame 可以显式给，也可以由某个图层的包围盒推出（如 000_Kuang 图框层）。
 */
"use strict";

function normalizeFrame(frame) {
  const minx = Math.min(frame.minx, frame.maxx);
  const maxx = Math.max(frame.minx, frame.maxx);
  const miny = Math.min(frame.miny, frame.maxy);
  const maxy = Math.max(frame.miny, frame.maxy);
  return { minx, miny, maxx, maxy, width: maxx - minx, height: maxy - miny };
}

function frameFromSegments(segments) {
  if (!segments || !segments.length) return null;
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const s of segments) {
    minx = Math.min(minx, s.x1, s.x2);
    miny = Math.min(miny, s.y1, s.y2);
    maxx = Math.max(maxx, s.x1, s.x2);
    maxy = Math.max(maxy, s.y1, s.y2);
  }
  return normalizeFrame({ minx, miny, maxx, maxy });
}

function round(v, decimals) {
  const p = Math.pow(10, decimals);
  return Math.round(v * p) / p;
}

function cadToCanvas(cadX, cadY, frame, scale, decimals) {
  const f = normalizeFrame(frame);
  const s = scale > 0 ? scale : 1;
  const x = (cadX - f.minx) / s;
  const y = (f.maxy - cadY) / s;
  if (decimals == null) return { x, y };
  return { x: round(x, decimals), y: round(y, decimals) };
}

function canvasToCad(x, y, frame, scale) {
  const f = normalizeFrame(frame);
  const s = scale > 0 ? scale : 1;
  return { cadX: x * s + f.minx, cadY: f.maxy - y * s };
}

// 画布尺寸（用于范围校验）：宽 = frame.width/scale，高 = frame.height/scale
function canvasSize(frame, scale) {
  const f = normalizeFrame(frame);
  const s = scale > 0 ? scale : 1;
  return { width: f.width / s, height: f.height / s };
}

module.exports = { normalizeFrame, frameFromSegments, cadToCanvas, canvasToCad, canvasSize, round };
