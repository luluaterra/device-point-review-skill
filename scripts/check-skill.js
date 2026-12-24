#!/usr/bin/env node
/*
 * check-skill.js —— skill 结构自查（替代 quick_validate.py，本机没有可用 Python/yaml）
 *
 * 用法: node check-skill.js <skill 目录>
 *
 * 检查：
 *   - SKILL.md 存在，frontmatter 以 --- 开头并有配对的结束行
 *   - frontmatter 只含受支持字段（name/description/license/allowed-tools/metadata）
 *   - name、description 存在且为字符串；description 无尖括号、长度 <= 1024、不是 TODO 占位
 *   - 正文没有未完成的 [TODO: ...] 占位（代码块内不算）
 *   - 引用的 references/ assets/ scripts/ 相对路径真实存在
 *   - scripts/ 下每个 .js 通过 node --check（语法闸门，坏脚本不许出厂）
 *   - references/、scripts/ 下未被 SKILL.md 引用的文件 → 提示（不阻断）
 * 全部通过退出码 0，否则 1。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ALLOWED = new Set(["name", "description", "license", "allowed-tools", "metadata"]);
const MAX_NAME = 64;
const MAX_DESC = 1024;

const dir = process.argv[2];
if (!dir) {
  console.error("用法: node check-skill.js <skill 目录>");
  process.exit(2);
}
const skillDir = path.resolve(dir);
const skillMd = path.join(skillDir, "SKILL.md");
const errors = [];
const warns = [];

if (!fs.existsSync(skillMd)) {
  console.error("找不到 SKILL.md: " + skillMd);
  process.exit(1);
}

const raw = fs.readFileSync(skillMd, "utf8");
const content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;

if (!content.startsWith("---")) errors.push("缺少 YAML frontmatter（文件必须以 --- 开头）");
const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
if (!m) {
  errors.push("frontmatter 格式不合法（未找到配对的 --- 结束行）");
} else {
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const top = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (top) fm[top[1]] = top[2].trim().replace(/^["']|["']$/g, "");
  }

  const unexpected = Object.keys(fm).filter((k) => !ALLOWED.has(k));
  if (unexpected.length) errors.push(`frontmatter 存在不支持的字段: ${unexpected.join(", ")}`);

  const name = fm.name || "";
  const description = fm.description || "";
  if (!name) errors.push("frontmatter 缺少 name");
  else {
    if (name.startsWith("-") || name.endsWith("-") || name.includes("--")) {
      errors.push(`name 不能以连字符开头/结尾或含连续连字符: ${name}`);
    }
    if (name.length > MAX_NAME) errors.push(`name 过长（${name.length}）`);
    if (!/^[a-z0-9-]+$/.test(name)) {
      warns.push(`name 不是纯小写连字符形式（${name}）：本机既有 skill 使用中文名，保持一致；官方校验器会要求 hyphen-case`);
    }
    if (path.basename(skillDir) !== name) {
      warns.push(`目录名(${path.basename(skillDir)}) 与 name(${name}) 不一致`);
    }
  }
  if (!description) errors.push("frontmatter 缺少 description");
  else {
    if (description.startsWith("[TODO:")) errors.push("description 仍是 TODO 占位");
    if (/[<>]/.test(description)) errors.push("description 不能包含尖括号 < 或 >");
    if (description.length > MAX_DESC) errors.push(`description 过长（${description.length} > ${MAX_DESC}）`);
  }

  const body = content.slice(m[0].length);
  let fence = null;
  let lineNo = 0;
  for (const line of body.split(/\r?\n/)) {
    lineNo++;
    const f = /^\s*(?:[-+*]|\d+[.)])?\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) {
      const marker = f[1][0];
      if (!fence) fence = marker;
      else if (marker === fence && !f[2].trim()) fence = null;
      continue;
    }
    if (!fence && /^ {0,3}\[TODO:[^\n]*\]\s*$/.test(line)) errors.push(`正文第 ${lineNo} 行存在未完成的 TODO 占位`);
  }
}

const refs = new Set();
let mm;
const linkRe = /\]\((?!#)([^)]+?)\)/g;
while ((mm = linkRe.exec(content))) {
  const target = mm[1].split("#")[0].trim();
  if (/^[a-z]+:\/\//i.test(target)) continue;
  if (target) refs.add(target);
}
const codeRe = /`((?:references|assets|scripts)\/[^`\s]+)`/g;
while ((mm = codeRe.exec(content))) refs.add(mm[1]);

for (const r of refs) {
  if (!fs.existsSync(path.join(skillDir, r))) errors.push(`引用文件不存在: ${r}`);
}

// 脚本语法闸门：坏脚本不许出厂
const scriptsDir = path.join(skillDir, "scripts");
if (fs.existsSync(scriptsDir)) {
  const jsFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) jsFiles.push(full);
    }
  };
  walk(scriptsDir);
  for (const file of jsFiles) {
    try {
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    } catch (error) {
      errors.push(`脚本语法错误: ${path.relative(skillDir, file)}（${String(error.stderr || error.message).split("\n")[0]}）`);
    }
  }
  // 未被 SKILL.md 引用的入口脚本/参考文件 → 提示（可能是漏挂接，也可能是有意保留）
  // 引用可能出现在反引号里，也可能直接写在 bash 代码块/正文中，两种都算
  const referenced = new Set([...refs].map((r) => r.replace(/\\/g, "/")));
  const bareRe = /(?:references|assets|scripts)\/[\w./-]+/g;
  let bm;
  while ((bm = bareRe.exec(content))) referenced.add(bm[0].replace(/\\/g, "/"));
  const orphans = [];
  for (const file of jsFiles) {
    const rel = path.relative(skillDir, file).replace(/\\/g, "/");
    if (rel.includes("scripts/lib/")) continue;          // 内部模块，由入口脚本 require，不需在 SKILL.md 列出
    if (rel === "scripts/check-skill.js") continue;       // 本检查器自身
    if (!referenced.has(rel) && !referenced.has(path.basename(file))) orphans.push(rel);
  }
  for (const dir of ["references", "assets"]) {
    const full = path.join(skillDir, dir);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      const rel = `${dir}/${name}`;
      if (!referenced.has(rel) && !referenced.has(name)) orphans.push(rel);
    }
  }
  if (orphans.length) warns.push(`以下文件未被 SKILL.md 引用，确认是否需要挂接: ${orphans.join(", ")}`);
}

const openaiYaml = path.join(skillDir, "agents", "openai.yaml");
if (fs.existsSync(openaiYaml)) {
  const y = fs.readFileSync(openaiYaml, "utf8");
  if (!/display_name:/.test(y)) warns.push("agents/openai.yaml 缺少 display_name");
  if (!/default_prompt:/.test(y)) warns.push("agents/openai.yaml 缺少 default_prompt");
} else {
  warns.push("没有 agents/openai.yaml（UI 元数据缺失）");
}

const hasScripts = fs.existsSync(path.join(skillDir, "scripts"));
const hasRefs = fs.existsSync(path.join(skillDir, "references"));

console.log(`skill 目录: ${skillDir}`);
console.log(`resources: references=${hasRefs} scripts=${hasScripts} openai.yaml=${fs.existsSync(openaiYaml)}`);
console.log(`引用文件检查: ${refs.size} 个`);
if (warns.length) console.log(`\n提示:\n- ${warns.join("\n- ")}`);
console.log(errors.length ? `\n结论: ${errors.length} 个错误\n- ${errors.join("\n- ")}` : "\n结论: 结构检查通过");
process.exit(errors.length ? 1 : 0);
