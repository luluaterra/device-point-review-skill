#!/usr/bin/env node
/*
 * assign.js —— 一对一分配（禁止一个目标被用两次）
 *
 * 场景：A 组（如 MJ 编号标签）与 B 组（如门上的 EL/2EL 标识）要一一配对。
 *
 * 为什么不能"各自取最近"：
 *   12F/13F 实测，MJ-10 与 MJ-11 两扇门挨着，两个编号的最近标识是同一个。
 *   各自取最近 → 同一个标识被两个编号抢用，另一个标识没人认领，结果必错。
 *   用户口径也明确："一个编号对应唯一一台设备，有重复肯定是计算错误。"
 *
 * 做法：
 *   ① 贪心（按距离由近到远）先得一个可行解；
 *   ② 反复换位（2-opt）：任意一对已分配组合互换后总距离下降就换，直到不再下降。
 *   规模只有几十个，代价可忽略，但能纠正"最近但不是最优"的错配。
 */
"use strict";

function assignOneToOne(left, right, distOf, options) {
  const opt = options || {};
  const maxDist = opt.maxDist != null ? opt.maxDist : Infinity;
  const cost = (i, j) => distOf(left[i], right[j]);

  const pairs = [];
  for (let i = 0; i < left.length; i++) {
    for (let j = 0; j < right.length; j++) {
      const d = cost(i, j);
      if (d <= maxDist) pairs.push({ i, j, d });
    }
  }
  pairs.sort((a, b) => a.d - b.d);

  const usedR = new Set();
  const usedL = new Set();
  const map = new Map();
  for (const p of pairs) {
    if (usedL.has(p.i) || usedR.has(p.j)) continue;
    usedL.add(p.i);
    usedR.add(p.j);
    map.set(p.i, p.j);
  }

  const assigned = [...map.keys()];
  for (let pass = 0; pass < 200; pass++) {
    let improved = false;
    for (let a = 0; a < assigned.length; a++) {
      for (let b = a + 1; b < assigned.length; b++) {
        const i1 = assigned[a];
        const i2 = assigned[b];
        const j1 = map.get(i1);
        const j2 = map.get(i2);
        const now = cost(i1, j1) + cost(i2, j2);
        const swapped = cost(i1, j2) + cost(i2, j1);
        if (Number.isFinite(swapped) && swapped + 1e-9 < now) {
          map.set(i1, j2);
          map.set(i2, j1);
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  const unusedLeft = left.map((_, i) => i).filter((i) => !map.has(i));
  const unusedRight = right.map((_, j) => j).filter((j) => !usedR.has(j));
  const total = [...map.entries()].reduce((s, [i, j]) => s + cost(i, j), 0);
  return { map, unusedLeft, unusedRight, totalDistance: total };
}

module.exports = { assignOneToOne };
