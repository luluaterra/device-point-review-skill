# 设备点位视觉审查 skill

设备点位在平台上传前的**视觉证据审查**：封闭空间 → 设备点位 → XY/XYZ 证据 → 四维状态 → 唯一可上传文件。

本仓库根目录即 skill 本体（`SKILL.md`、`scripts/`、`references/`、`agents/`、`assets/`），可直接安装到 Agent 的 skill 目录。

## 能力概述

- 把「设备明细 / 点表 + 编号图 + 可解析图纸 + 空间位置表 + 平台导入模板」审成一份每台设备都能追溯证据的核对表，并在证据闭环前拒绝给出“可上传”结论。
- 规则分三层：通用层（方法与纪律）、模式层（空间型 / 实体型 / 混合）、项目层（项目参数卡）。
- 通用流水线 `scripts/run-universal.js`：封闭空间 → 设备点位 → XY → 审查状态，输出逐台审查表、候选导入表与导入表（仅“可上传”行）。
- `scripts/finalize-upload.js`：最终上传硬闸门；位置 ID、XYZ 或任一房间证据未闭环时不写成果文件。
- 提供多种审查辅助脚本：表驱动定位、归属分级流水线、审核图渲染、XY CSV 校验、项目参数卡校验等。

## 目录结构

| 路径 | 说明 |
|---|---|
| `SKILL.md` | 规则入口与完整工作流 |
| `scripts/` | 审查与定位脚本（Node.js，无第三方依赖） |
| `scripts/lib/` | 共享库（几何、DXF 解析、项目参数卡、状态推导等） |
| `references/` | 通用规则、模式、证据闸门、模板保护、表驱动定位等 |
| `assets/project-card.template.yaml` | 项目参数卡模板 |
| `agents/openai.yaml` | 界面元数据 |

## 使用

```bash
# 通用流水线
node scripts/run-universal.js --walls "<建筑图.dxf>" --inventory
node scripts/run-universal.js --project-card "<项目参数卡.yaml>" --walls "<建筑图.dxf>" \
  --wall-layers "WALL,DRYWALL" --frame "minx,miny,maxx,maxy" --scale 20 --device-mode block

# 参数卡结构检查
node scripts/validate-project-card.js --card "<项目参数卡.yaml>" --mode universal

# 最终上传硬闸门
node scripts/finalize-upload.js --review "<审查表.csv>" --out "<导入表.csv>" --report "<发布报告.json>"
```

## 自检

```bash
node scripts/selftest.js
node scripts/check-skill.js .
```

## 环境

- Node.js 18+（仅使用标准库）。
- 本仓库为脱敏版本：不包含真实项目图纸 / 位置表等客户数据，部分实例中的项目名与实测信息已匿名化。
