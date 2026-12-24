#!/usr/bin/env node
/*
 * validate-project-card.js —— 参数卡结构闸门
 *
 * 用法：
 *   node validate-project-card.js --card <项目参数卡.yaml> [--mode common|universal] [--json]
 */
"use strict";

const path = require("path");
const { loadProjectCard, validateProjectCard } = require(path.join(__dirname, "lib", "project-card.js"));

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

const args = parseArgs(process.argv.slice(2));
if (!args.card) {
  console.error("用法: node validate-project-card.js --card <项目参数卡.yaml> [--mode common|universal] [--json]");
  process.exit(2);
}

let result;
try {
  const info = loadProjectCard(args.card);
  const validation = validateProjectCard(info.card, { mode: args.mode || "common" });
  result = { file: info.path, mode: args.mode || "common", ...validation };
} catch (error) {
  result = { file: path.resolve(String(args.card)), mode: args.mode || "common", ok: false, problems: [error.message], warnings: [] };
}

if (args.json) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`参数卡: ${result.file}`);
  console.log(`校验模式: ${result.mode}`);
  if (result.warnings.length) console.log(`提示:\n- ${result.warnings.join("\n- ")}`);
  console.log(result.ok ? "\n结论: 参数卡通过" : `\n结论: 参数卡阻断（${result.problems.length} 个问题）\n- ${result.problems.join("\n- ")}`);
}
process.exit(result.ok ? 0 : 1);
