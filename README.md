# Kimi Code 汉化与字号

为 VS Code 中的 **Kimi Code** 扩展提供简体中文界面、正文与代码字号调整，以及可选的流式输出渲染修复。各项功能可以独立开关，支持一键还原官方界面。

[用户指南](#用户指南) ｜ [开发者文档](#开发者文档) ｜ [扩展商店](https://marketplace.visualstudio.com/items?itemName=JiakeNiu.kimi-code-zh-hans) ｜ [GitHub](https://github.com/jiakeniu/kimi-code-zh-hans) ｜ [Releases](https://github.com/jiakeniu/kimi-code-zh-hans/releases)

- 扩展 ID：`JiakeNiu.kimi-code-zh-hans`
- 开源许可：MIT License（仅覆盖本扩展自身的代码与文档）

> 本扩展是非官方第三方扩展，与 Moonshot AI 无隶属关系。Kimi、Kimi Code 名称及相关标识归 Moonshot AI 所有。

## 用户指南

### 功能一览

- **简体中文界面**：翻译菜单、弹窗、设置项和动态出现的界面文字。
- **字号调整**：正文和代码字号可以分别设置，代码字号也能按正文字号自动调整；字号与汉化互不影响。
- **流式修复**：减少流式输出期间，未闭合的 LaTeX 公式和粗体短暂显示为源码的问题。
- **一键还原**：恢复官方界面与默认字号，并关闭汉化和流式修复。

以下内容不在汉化范围内：模型生成的回复、部分后端实时返回的错误文本，以及外部第三方技能自带的英文说明。部分品牌名、思考强度档位和与内部逻辑绑定的按钮会有意保留英文，以避免影响官方功能。

### 安装

使用前提：已安装官方 **Kimi Code** 扩展（`moonshot-ai.kimi-code`）。

#### 从扩展商店安装（推荐）

在 VS Code 扩展面板搜索 **Kimi Code 汉化与字号**，或输入：

```text
@id:JiakeNiu.kimi-code-zh-hans
```

#### 从 VSIX 安装

1. 在 [GitHub Releases](https://github.com/jiakeniu/kimi-code-zh-hans/releases) 下载对应版本的 `.vsix` 文件。
2. 在 VS Code 中按 `Ctrl+Shift+P`，执行 **扩展: 从 VSIX... 安装**，选择下载的文件。

补丁作用于 Kimi Code 扩展目录中的界面与清单文件，不修改 VS Code 安装目录下的程序文件。

### 首次使用

首次启动时会自动：

1. 开启界面汉化；
2. 将正文设为 `17.5px`，代码字号按默认值自动跟随；
3. 开启流式修复；
4. 写入完成后自动重载一次窗口，使修改生效。

只有首次安装会自动重载。之后切换功能或调整字号时，由你决定是否重载窗口。

### 状态栏与功能菜单

点击 VS Code 右侧状态栏中的 **扩展图标（K＋右上圆点＋右下“中”徽标）**即可打开菜单。图标颜色用于提示状态：

| 颜色 | 含义 |
| --- | --- |
| 蓝色 | 汉化正常开启 |
| 灰色 | 汉化已关闭，这是正常状态，不是故障 |
| 琥珀色 | 有修改待重载，或未找到官方 Kimi Code 扩展 |
| 红色 | 应用或还原失败；悬停可查看原因 |

鼠标悬停可查看汉化、正文／代码字号、流式修复和 Kimi Code 版本等信息。

| 菜单项 | 用法 |
| --- | --- |
| **汉化** | 开启或关闭界面汉化，不影响字号和流式修复 |
| **正文字号** | 输入实际显示字号（`8–38px`）；**留空回车**恢复官方默认 |
| **代码字号** | 选择自动跟随正文字号，或手动输入 `6–48px` |
| **流式修复** | 独立开关；版本不支持时只关闭这一层，不影响其他功能 |
| **还原** | 恢复官方文件与默认字号，并关闭汉化和流式修复 |
| **重载窗口** | 重载 VS Code 窗口，让已经写入的修改生效 |
| **设置** | 打开本扩展的设置页 |

以上主要操作也可以在命令面板（`Ctrl+Shift+P`）中搜索 **Kimi Code 汉化与字号** 后执行。

### 设置项

在 VS Code 设置中搜索 `@ext:JiakeNiu.kimi-code-zh-hans`，或点击菜单里的“设置”。

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `kimiCodeZh.chineseUI` | `true` | 开启界面汉化；执行“还原”后关闭 |
| `kimiCodeZh.bodyFontSize` | `17.5` | 正文实际显示字号，范围 `8–38px` |
| `kimiCodeZh.codeFontSize` | `0` | `0` 表示按正文字号 × 0.9 自动计算；也可设置固定代码字号 |
| `kimiCodeZh.streamingFix` | `true` | 开启流式修复；执行“还原”后关闭 |
| `kimiCodeZh.autoApplyOnStartup` | `true` | 启动时应用已保存的设置；手动还原后不自动重打 |
| `kimiCodeZh.autoApplyOnKimiUpdate` | `true` | Kimi Code 更新后自动重新应用；手动还原后不自动重打 |
| `kimiCodeZh.showNotifications` | `true` | 显示应用与还原后的提示通知 |

> **从 0.4.0 升级的用户**：设置键前缀已从 `kimi-code-zh-hans.` 改为 `kimiCodeZh.`。VS Code 不会自动迁移旧键名；如果 `settings.json` 中仍有旧前缀，请把键名前缀改为 `kimiCodeZh.`（例如 `"kimiCodeZh.chineseUI": true`），或在设置页重新设置一次。

### 重载通知

应用或还原后，如果文件确有变化，会出现重载提示：

- **立即重载窗口**：马上让修改生效。
- **已重载**：你已经手动重载过，清除“待重载”状态。
- **稍后**：暂不处理，保留状态栏中的待重载提示。

如果文件已经是目标状态，不会重复写盘或重复弹出通知。

### 还原与卸载

| 操作 | 结果 |
| --- | --- |
| **菜单中的“还原”** | 保留本扩展，恢复 Kimi Code 官方界面与默认字号，并关闭汉化和流式修复。之后可手动重新开启 |
| **卸载本扩展** | 移除扩展，并在扩展宿主退出时自动还原 Kimi Code 官方文件 |

卸载后，请按 VS Code 提示点击“重新启动扩展”或重载窗口，让卸载流程完成。正常重载一个**仍处于安装状态**的本扩展不会触发卸载还原。

如果强制结束 VS Code 进程导致卸载还原没有执行，可以重新安装本扩展，再点击菜单中的“还原”。

### 常见问题

#### Kimi Code 更新后又变成英文了？

官方更新会覆盖补丁文件。只要 `autoApplyOnKimiUpdate` 保持开启，且你上次没有手动执行“还原”，本扩展会自动重新应用设置，之后按提示重载即可。

#### 开启流式修复时提示“当前版本未适配”或“已内置该功能”？

这说明当前 Kimi Code 不需要或暂时不支持该补丁。只有流式修复会保持关闭，汉化和字号不受影响。可在 Issues 中反馈 Kimi Code 版本号。

#### 提示“检测到 Kimi Code 文件被外部修改过”？

说明相关文件被其他工具或手动操作改过。本扩展不会静默覆盖它们。只有在确认可以用官方原文替换这些修改时，才选择“恢复官方后再执行”或“用官方原文覆盖并还原”。

#### 为什么仍有少量英文？

模型回复、部分后端消息和第三方技能内容不属于界面词典范围；另有少量品牌名、档位值和按钮文本是为了保持官方行为而有意保留。

## 开发者文档

### 架构概览

本扩展采用“**可信官方基线＋按设置正向生成＋事务写盘**”的流程，不在已打补丁的文件上反复剥离或叠加修改。

```text
干净本地捕获 / 官方 VSIX
            ↓
      已验证官方基线
            ↓
  当前汉化、字号、流式设置
            ↓
  一次性生成三个目标文件全文
            ↓
  语法校验、写锁、哈希检查、原子写入
            ↓
  失败回滚 / 成功记录输出哈希 / 提示重载
```

目标文件：

| 文件 | 修改内容 |
| --- | --- |
| `dist/webview.js` | 字号样式、流式修复入口、DOM 动态汉化运行时 |
| `dist/extension.js` | 宿主弹窗、明确的 UI 属性和斜杠命令描述 |
| `package.json` | 命令标题与设置项描述 |

当前已在 Kimi Code `0.11.4`、`0.11.5` 上完成真实安装验证。其他版本能否使用取决于官方文件结构；不支持的补丁层应降级跳过，而不是强行写入。

### 核心实现

#### 1. 可信官方基线

基线只能来自：

- 确认无本扩展补丁特征后，对本地文件逐字节原样捕获；
- 严格匹配 `version` 与 `targetPlatform` 的官方 VSIX 原文。

不会通过反向词典或猜测规则把中文“还原”为英文来伪造基线。旧备份先标记为 `legacy-unverified`，再通过内置已知官方哈希或官方 VSIX 核验。基线保存于扩展 `globalStorage/backups/`，并带 `.sha256` 指纹。

#### 2. 正向生成与还原

`lib/buildPlan.js` 每次从同一份锁定基线和当前设置生成三个目标文件。汉化、字号、流式修复的任意组合都走同一流程；“还原”直接写回官方基线，不依赖逆向剥离。

#### 3. 汉化

- `webview.js` 末尾注入自包含 DOM 运行时，通过 `MutationObserver` 翻译动态节点及 `placeholder`、`title`、`aria-label` 等属性；支持相对时间等动态规则，并跳过代码块、输入区、快捷键、SVG 和 MathML。
- 宿主 `extension.js` 使用 AST 角色白名单定位：消息弹窗首参、明确的 UI 对象属性，以及带 `aliases` 的命令定义对象 `description`。只替换原文区间，不使用生成器重打整份 bundle。
- 通知按钮等被官方用于字符串相等判断的文本有意不翻译；`Low`、`Medium`、`High` 等档位值保留英文。
- `package.json` 只转换需要展示的命令和设置文本，保留 `Kimi Code` 品牌名。

#### 4. 字号

用户输入的是正文实际显示像素。Kimi 正文使用 `text-xs = 0.795rem`，因此根字号按 `displayPx ÷ 0.795` 计算。代码默认字号为正文实际字号 × 0.9。

代码字号的原生默认值从基线读取，不写死为 `11px`。需要修改代码字号时，四类代码锚点必须完整；根 CSS 或代码锚点不受支持时抛出 `FONT_UNSUPPORTED`，上层只跳过字号层。

#### 5. 流式修复

`lib/streamFix.js` 移植社区 PR [#5927](https://github.com/MoonshotAI/kimi-code/pull/5927) 的 `streamSafeMarkdown` 思路，只缓冲当前未闭合的 `$`、反引号、`*`、`_` 定界符尾巴，不整段隐藏回复。

`lib/streamAst.js` 按 `.memo` 组件及解构参数结构寻找唯一入口，兼容属性顺序和压缩变量名变化。官方已内置、无唯一锚点或结构不兼容时，只跳过流式修复。

#### 6. AST 定位缓存

- 宿主缓存键为基线 SHA-256＋`HOST_LOCATOR_REVISION`；只保存定位区间、原文和角色，不保存译文。词典内容在应用时读取，因此单纯补词不需要重算定位。
- 宿主替换前检查 `expectedRaw` 和区间重叠；缓存 JSON 损坏或 revision 不符时重新定位。
- 流式定位缓存使用 `STREAM_LOCATOR_REVISION`，按基线 SHA-256 区分文件。

修改宿主或流式定位规则时，必须分别升级 `lib/hostAst.js` 的 `HOST_LOCATOR_REVISION` 或 `lib/streamAst.js` 的 `STREAM_LOCATOR_REVISION`，避免继续复用旧规则结果。

#### 7. 事务与并发保护

`lib/transaction.js` 负责：

- 带 PID、时间戳和死进程接管的跨窗口写锁；
- 写盘前复核官方基线、共享输出哈希及迁移白名单；
- 同目录临时文件与原子替换，失败时回滚已写文件；
- 将全部目标输出哈希写入 `txn-state.json`，包括本次无需重写的文件；
- `package.json` 最后写入，减少清单先于界面更新的不一致窗口。

外部修改确认弹窗在串行写盘队列之外等待，用户不点击通知也不会堵住后续命令。卸载时的同步还原使用同一套锁与事务机制。

#### 8. 校验、签名与扫描缓存

写盘前分别执行 `vm.Script`、`node --check` 和 `JSON.parse` 校验。补丁签名覆盖入口、`lib/**/*.js` 与词典哈希；字节没有变化时不重复写盘。

写入 `package.json` 后同步 VS Code 用户扩展扫描缓存中的 Kimi manifest，降低“扩展在磁盘上已被修改”的误报；同步采用深比较（一致不写）与同目录临时文件原子替换，返回匹配／更新／一致／跳过／错误的结构化报告，失败只写诊断日志、不阻断主流程。所有真实整窗重载（含首装自动重载和通知「立即重载窗口」）在触发前都会再补同步一次；卸载恢复同步处理并写入卸载日志。不修改 VS Code 安装目录下的程序文件。

### 项目结构

| 路径 | 职责 |
| --- | --- |
| `extension.js` | 扩展生命周期、状态栏、菜单、设置与任务调度 |
| `lib/buildPlan.js` | 从基线和设置生成三个目标文件 |
| `lib/baselineStore.js` | 基线捕获、验证、旧备份迁移与卸载还原 |
| `lib/officialVsix.js` | 官方 VSIX 获取、版本／平台核对与安装态清单转换 |
| `lib/transaction.js` | 写锁、哈希校验、原子写入、共享状态与回滚 |
| `lib/hostAst.js` | 宿主 AST 定位、缓存和区间替换 |
| `lib/streamAst.js` | 流式组件入口定位与缓存 |
| `lib/i18n.js`、`i18n/zh-CN.json` | DOM 汉化运行时、宿主／清单转换与词典 |
| `lib/patcher.js`、`lib/scale.js` | 字号补丁、原生字号探测与像素换算 |
| `lib/streamFix.js` | 流式安全 Markdown 处理 |
| `lib/locator.js`、`lib/scanCache.js` | Kimi 目录定位与 VS Code 扫描缓存同步 |
| `lib/vendor/babelParser.js` | 内嵌的 `@babel/parser`，运行时无需安装依赖 |
| `scripts/selftest.js` | 单元与核心机制测试 |
| `scripts/integration-test.js` | 模拟 VS Code API 的端到端集成测试 |
| `scripts/make-icon.py`、`scripts/make-status-icon.py` | 商店图标与状态栏图标字体生成 |

### 修改词典与定位规则

1. 直接编辑 `i18n/zh-CN.json`，英文原文为键，中文译文为值。
2. 补词后通过菜单将“汉化”关闭再开启，触发一次重打；宿主定位缓存与词典解耦，不需要因为补词而升级 AST revision。
3. 不要翻译协议字段、内部标识、思考强度档位值，以及官方用于行为判断的按钮文本。
4. 修改定位规则时同步升级对应 revision，并补充正向、反向和缓存复用测试。

### 测试

测试需要一份**干净、未打补丁的官方 Kimi Code 样本**，目录结构如下：

```text
<官方样本目录>/
├── package.json
└── dist/
    ├── webview.js
    └── extension.js
```

仓库不会附带官方样本。脚本可以回退读取本机已安装的 Kimi Code，但如果该目录已打补丁，测试可能失败；新克隆仓库后建议显式指定样本路径。

PowerShell：

```powershell
$env:KZ_SAMPLE_DIR = "D:\samples\kimi-code-0.11.5"
npm run selftest
```

macOS／Linux：

```bash
KZ_SAMPLE_DIR=/path/to/kimi-code npm run selftest
```

`KZ_SAMPLE_DIR` 同时作用于单元测试和集成测试。单独运行 `scripts/selftest.js` 时，也可以把样本目录作为第一个参数传入。

测试覆盖开关组合、连续状态切换、官方还原、AST 缓存、字号降级、旧版迁移、锁与回滚、外部修改、弹窗不阻塞队列、卸载还原，以及扫描缓存的原子写失败清理、一致不写、多配置档隔离、多进程并发写、重载前补同步、通知顺序和失败降级等路径。测试写入仅发生在临时目录，不会修改正在使用的 Kimi Code 文件。

### 图标与打包

```bash
# 生成 VSIX；Babel parser 已内嵌，无需 node_modules 依赖
npm run package

# 重新生成商店主图标
python scripts/make-icon.py

# 重新生成状态栏自定义图标字体
python scripts/make-status-icon.py
```

修改状态栏图标后，建议同步更换字体文件名并更新 `package.json` 中的 `fontPath`，避免旧字体缓存。`.vsix` 文件作为发布产物处理，不纳入源码提交。

发布新版本前应完成：更新版本号与 CHANGELOG、运行完整自测、进行真实安装／升级／还原／卸载验收、重新打包，并确认候选 VSIX 包含本次全部改动。

### 许可与致谢

- 本扩展源码以 [MIT License](LICENSE.txt) 发布（Copyright © 2026 jiakeniu）。
- AST 解析器内嵌自 `@babel/parser`（MIT License），声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
- 流式修复函数移植自 MoonshotAI/kimi-code 社区 PR [#5927](https://github.com/MoonshotAI/kimi-code/pull/5927)，作者 sharkboot；原仓库采用 Apache License 2.0。相关方案源于 issue [#4759](https://github.com/MoonshotAI/kimi-code/issues/4759)。
- Kimi、Kimi Code 名称与 Logo 等商标及品牌标识归 Moonshot AI 所有。本扩展图标仅用于指示本扩展功能，MIT 许可不授予任何 Moonshot AI 商标或品牌标识的使用权。
