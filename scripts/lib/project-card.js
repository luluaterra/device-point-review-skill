/*
 * project-card.js —— 项目参数卡的最小 YAML/JSON 读取与通用校验
 *
 * 这里只支持参数卡实际使用到的 YAML 子集：对象、数组、标量、行内数组/对象、注释。
 * 不引入第三方依赖，避免 skill 在客户环境中因 YAML 包缺失而失效。
 */
"use strict";

const fs = require("fs");
const path = require("path");

const TARGET_MODES = new Set(["SPACE_BASED", "ENTITY_BASED", "HYBRID"]);

function stripComment(value) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? null : ch;
      continue;
    }
    if (ch === "#" && !quote && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i).trimEnd();
  }
  return value.trimEnd();
}

function splitTopLevel(value, separator) {
  const result = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? null : ch;
      continue;
    }
    if (!quote && (ch === "[" || ch === "{")) depth++;
    else if (!quote && (ch === "]" || ch === "}")) depth--;
    else if (!quote && depth === 0 && ch === separator) {
      result.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(value.slice(start).trim());
  return result.filter((v) => v !== "");
}

function findTopLevelColon(value) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote ? null : ch;
      continue;
    }
    if (!quote && (ch === "[" || ch === "{")) depth++;
    else if (!quote && (ch === "]" || ch === "}")) depth--;
    else if (!quote && depth === 0 && ch === ":") return i;
  }
  return -1;
}

function unquote(value) {
  const s = value.trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return JSON.parse(s);
    } catch (_) {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function parseScalar(raw) {
  const value = stripComment(String(raw)).trim();
  if (!value) return null;
  if ((value[0] === '"' && value[value.length - 1] === '"') || (value[0] === "'" && value[value.length - 1] === "'")) return unquote(value);
  if (/^(null|~)$/i.test(value)) return null;
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    const body = value.slice(1, -1).trim();
    return body ? splitTopLevel(body, ",").map(parseScalar) : [];
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const obj = {};
    const body = value.slice(1, -1).trim();
    for (const item of body ? splitTopLevel(body, ",") : []) {
      const i = findTopLevelColon(item);
      if (i < 0) continue;
      obj[unquote(item.slice(0, i).trim())] = parseScalar(item.slice(i + 1));
    }
    return obj;
  }
  return unquote(value);
}

function yamlLines(text) {
  return String(text)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((raw) => {
      const withoutTabs = raw.replace(/\t/g, "  ");
      const indent = (withoutTabs.match(/^\s*/) || [""])[0].length;
      const value = stripComment(withoutTabs.slice(indent));
      return { indent, value };
    })
    .filter((line) => line.value.trim() !== "");
}

function parseYaml(text) {
  const lines = yamlLines(text);
  if (!lines.length) return {};

  function parseBlock(start, indent) {
    const listMode = lines[start] && lines[start].indent === indent && lines[start].value.startsWith("-");
    const out = listMode ? [] : {};
    let i = start;
    while (i < lines.length) {
      const line = lines[i];
      if (line.indent < indent) break;
      if (line.indent > indent) break;

      if (listMode) {
        if (!line.value.startsWith("-")) break;
        const item = line.value.slice(1).trim();
        i++;
        if (!item) {
          if (i < lines.length && lines[i].indent > indent) {
            const child = parseBlock(i, lines[i].indent);
            out.push(child.value);
            i = child.next;
          } else out.push(null);
          continue;
        }

        const colon = findTopLevelColon(item);
        const mappingItem = colon > 0 && !item.startsWith("{") && !item.startsWith("[");
        if (!mappingItem) {
          out.push(parseScalar(item));
          continue;
        }

        const obj = {};
        const key = unquote(item.slice(0, colon).trim());
        const rest = item.slice(colon + 1).trim();
        if (rest) obj[key] = parseScalar(rest);
        else if (i < lines.length && lines[i].indent > indent) {
          const child = parseBlock(i, lines[i].indent);
          obj[key] = child.value;
          i = child.next;
        } else obj[key] = null;

        if (i < lines.length && lines[i].indent > indent) {
          const child = parseBlock(i, lines[i].indent);
          if (child.value && typeof child.value === "object" && !Array.isArray(child.value)) Object.assign(obj, child.value);
          i = child.next;
        }
        out.push(obj);
        continue;
      }

      if (line.value.startsWith("-")) break;
      const colon = findTopLevelColon(line.value);
      if (colon < 0) {
        i++;
        continue;
      }
      const key = unquote(line.value.slice(0, colon).trim());
      const rest = line.value.slice(colon + 1).trim();
      i++;
      if (rest) out[key] = parseScalar(rest);
      else if (i < lines.length && lines[i].indent > indent) {
        const child = parseBlock(i, lines[i].indent);
        out[key] = child.value;
        i = child.next;
      } else out[key] = null;
    }
    return { value: out, next: i };
  }

  return parseBlock(0, lines[0].indent).value;
}

function loadProjectCard(file) {
  const cardPath = path.resolve(String(file));
  const text = fs.readFileSync(cardPath, "utf8").replace(/^\uFEFF/, "");
  let card;
  if (/\.json$/i.test(cardPath) || /^\s*[\[{]/.test(text)) card = JSON.parse(text);
  else card = parseYaml(text);
  if (!card || typeof card !== "object" || Array.isArray(card)) throw new Error("参数卡根节点必须是对象");
  return { card, path: cardPath, baseDir: path.dirname(cardPath) };
}

function isUnset(value) {
  return value == null || value === "" || (typeof value === "string" && /^(待确认|TODO|TBD)$/i.test(value.trim()));
}

function getPath(obj, dotted) {
  return String(dotted)
    .split(".")
    .reduce((current, key) => (current == null ? undefined : current[key]), obj);
}

function validateProjectCard(card, options = {}) {
  const mode = options.mode || "common";
  const problems = [];
  const warnings = [];
  const requireValue = (key, label = key) => {
    const value = getPath(card, key);
    if (isUnset(value)) problems.push(`缺少 ${label}（${key}）`);
    return value;
  };

  if (!card || typeof card !== "object" || Array.isArray(card)) return { ok: false, problems: ["参数卡根节点必须是对象"], warnings };
  requireValue("meta.project", "项目名称");
  requireValue("meta.building", "楼栋");
  requireValue("meta.device_type", "设备类型");
  const targetMode = requireValue("meta.target_mode", "定位模式");
  if (targetMode && !TARGET_MODES.has(String(targetMode))) problems.push(`meta.target_mode 必须是 ${[...TARGET_MODES].join(" / ")} 之一`);
  requireValue("meta.card_version", "参数卡版本");
  if (!Array.isArray(card.spatial_container?.types) || card.spatial_container.types.length === 0) problems.push("spatial_container.types 不能为空");
  if (!card.drawings || typeof card.drawings !== "object") problems.push("缺少 drawings 区段");
  if (!card.coordinates || typeof card.coordinates !== "object") problems.push("缺少 coordinates 区段");
  if (!card.scope || typeof card.scope !== "object") problems.push("缺少 scope 区段");
  if (!card.template || typeof card.template !== "object") problems.push("缺少 template 区段");

  if (mode === "universal") {
    const e = card.execution;
    if (!e || typeof e !== "object") problems.push("缺少 execution 区段：通用流水线不能只靠口头参数运行");
    else {
      requireValue("execution.walls", "建筑图纸路径");
      const wallLayers = e.wall_layers;
      if (!Array.isArray(wallLayers) && isUnset(wallLayers)) problems.push("execution.wall_layers 不能为空");
      const hasFrame = !isUnset(e.frame) || !isUnset(e.frame_layer) || !isUnset(e.frame_block);
      if (!hasFrame) problems.push("execution.frame / frame_layer / frame_block 至少填写一个");
      const scale = e.scale ?? card.coordinates?.scale_x;
      if (!(Number(scale) > 0)) problems.push("execution.scale 或 coordinates.scale_x 必须为正数");
      const modeValue = e.device_mode || "block";
      if (!["block", "cluster", "both"].includes(String(modeValue))) problems.push("execution.device_mode 只能是 block / cluster / both");
      const xyzMode = e.xyz_mode || card.coordinates?.xyz_mode;
      if (isUnset(xyzMode)) problems.push("必须明确 execution.xyz_mode 或 coordinates.xyz_mode（required / xy_only）");
      else if (!["required", "xy_only"].includes(String(xyzMode))) problems.push("xyz_mode 只能是 required / xy_only");
      // 不适用必须有声明：否则 S4 按未闭环处理，最终只能是暂缓（evidence-gates §0.4/§8）。
      if (String(xyzMode) === "xy_only" && isUnset(e.na_declarations) && isUnset(card.coordinates?.na_declarations)) {
        problems.push("xyz_mode=xy_only 必须写明 na_declarations（参数卡声明 + 替代证据 + 确认来源），否则不得按不适用放行");
      }
      if (String(xyzMode) === "required" && isUnset(e.z_value) && isUnset(card.coordinates?.z_value) && isUnset(card.coordinates?.z_rule)) {
        warnings.push("xyz_mode=required 但没有 z_value/z_rule：Z 无法计算，S4 会判参数缺失");
      }
      if (isUnset(e.space_xlsx) && isUnset(e.space_csv) && isUnset(card.platform?.location_table)) {
        warnings.push("没有 platform.location_table / execution.space_xlsx：平台位置ID链无法反查，S3 会判阻断");
      }
    }
  }

  const pending = [];
  function scanPending(value, prefix) {
    if (typeof value === "string" && /待确认|TODO|TBD/i.test(value)) pending.push(prefix);
    else if (Array.isArray(value)) value.forEach((v, i) => scanPending(v, `${prefix}[${i}]`));
    else if (value && typeof value === "object") Object.entries(value).forEach(([k, v]) => scanPending(v, prefix ? `${prefix}.${k}` : k));
  }
  scanPending(card, "");
  if (pending.length) warnings.push(`参数卡仍含待确认值：${pending.slice(0, 12).join(", ")}${pending.length > 12 ? " …" : ""}`);
  if (!card.user_confirmed_facts || !Array.isArray(card.user_confirmed_facts)) warnings.push("没有 user_confirmed_facts，用户确认事实无法追溯");
  if (!card.superseded_conclusions || !Array.isArray(card.superseded_conclusions)) warnings.push("没有 superseded_conclusions，历史结论作废关系未显式记录");
  return { ok: problems.length === 0, problems, warnings };
}

function resolveCardPath(baseDir, value) {
  if (isUnset(value)) return value;
  const raw = String(value);
  return path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw);
}

function cardToArgDefaults(info) {
  const card = info.card;
  const e = card.execution || {};
  const firstDrawing = Array.isArray(card.drawings?.files) ? card.drawings.files.find((f) => f && !f.superseded) : null;
  const resolve = (value) => resolveCardPath(info.baseDir, value);
  const layer = card.drawings?.layers || {};
  const defaults = {};
  const set = (key, value) => {
    if (!isUnset(value) && !(Array.isArray(value) && value.length === 0)) defaults[key] = value;
  };
  set("walls", resolve(e.walls || firstDrawing?.path));
  set("devices-dxf", resolve(e.devices_dxf));
  set("device-mode", e.device_mode);
  set("wall-layers", e.wall_layers || layer.wall);
  set("device-layers", e.device_layers || layer.device);
  set("device-blocks", e.device_blocks);
  set("text-layers", e.text_layers || layer.room_name);
  set("frame", e.frame);
  set("frame-layer", e.frame_layer || layer.frame);
  set("frame-block", e.frame_block);
  set("bg-image", resolve(e.bg_image));
  set("floor", e.floor);
  set("scale", e.scale || card.coordinates?.scale_x);
  set("rotate", e.rotate);
  set("decimals", e.decimals ?? card.coordinates?.decimals);
  set("grid", e.grid);
  set("wall-thickness", e.wall_thickness);
  set("max-gap", e.max_gap);
  set("min-area", e.min_area);
  set("snap", e.snap);
  set("boundary-tol", e.boundary_tol);
  set("on-wall-tol", e.on_wall_tol);
  // 平台位置ID 反查（S3）与 XYZ 口径：没有位置表就无法闭环，交给 run-universal 报阻断。
  set("space-xlsx", resolve(e.space_xlsx || card.platform?.location_table));
  set("space-csv", resolve(e.space_csv));
  set("space-sheet", e.space_sheet);
  set("space-building-field", e.space_building_field || card.platform?.building_field);
  set("space-floor-field", e.space_floor_field || card.platform?.floor_field);
  set("space-code-field", e.space_code_field || card.platform?.position_code_field);
  set("space-id-field", e.space_id_field || card.platform?.position_id_field);
  set("building", e.building || card.meta?.building);
  set("position-code-layers", e.position_code_layers || layer.position_code);
  set("xyz-mode", e.xyz_mode || card.coordinates?.xyz_mode);
  set("z-value", e.z_value ?? card.coordinates?.z_value);
  set("na-declarations", e.na_declarations || card.coordinates?.na_declarations);
  if (e.flip_y === false) defaults["no-flip-y"] = true;
  if (e.text_from_blocks === true) defaults["text-from-blocks"] = true;
  return defaults;
}

function applyDefaults(args, defaults) {
  for (const [key, value] of Object.entries(defaults)) {
    if (args[key] == null || args[key] === true || args[key] === "") args[key] = Array.isArray(value) ? value.join(",") : value;
  }
  return args;
}

module.exports = {
  TARGET_MODES,
  parseYaml,
  loadProjectCard,
  validateProjectCard,
  cardToArgDefaults,
  applyDefaults,
  getPath,
  isUnset,
};
