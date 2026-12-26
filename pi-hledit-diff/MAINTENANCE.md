# pi-hledit-diff 维护与升级说明

本文记录 `pi-hledit-diff` 0.2.x 与 Rust `hledit` CLI 3.x 之间的集成不变量、验证方式和升级约束。CLI wire 协议见 [SPEC.md](../cli/SPEC.md)，用户操作见 [README.md](./README.md)；历史变更通过 Git 查询。

## 仓库与部署边界

```text
hledit-toolkit/
├─ cli/                 # CLI 唯一维护源码
└─ pi-hledit-diff/      # Pi 插件开发源码与 bundled CLI
```

开发仓库不会自动更新 Pi 实际加载目录。正式部署只同步以下运行时白名单，之后执行 `/reload` 或开启新会话：

```text
pi-hledit-diff/
├─ index.ts
├─ package.json
├─ bin/
└─ src/
```

不得部署 `test/`、`node_modules/`、README、锁文件或 `tsconfig.json`；运行时依赖由 Pi 宿主提供，正式目录不执行 `npm install`。正式部署必须显式执行并逐文件核对，不由开发仓库自动完成。

## CLI capability 门禁

插件执行 `bin/hledit.exe capabilities`，按照 [CLI capability 规范](../cli/SPEC.md#2-capabilities) 验证响应。字段清单以该规范和 `src/cli.ts` 为准。

硬性规则：

- `version` 必须是 semver-like 3.x；2.x、未来未审阅 major 和 malformed version 均拒绝；
- 所有正 capability 必须严格为 `true`；
- 响应不得拥有已删除的 `contentReplaceOnce` 字段，即使其值为 `false`；
- 启动时命令失败、非 JSON、缺字段或额外 legacy residue 都不接管现有 read/edit；接管后发生故障则拒绝编辑，禁止回退到无 proof 写入；
- 不支持旧 CLI、旧 batch wire、旧 `delete` op、无 proof 写入、内容匹配替换或自动 stale 重试。

## 工具协议与激活

插件注册四个工具：

| 工具 | 职责 |
| --- | --- |
| `read` | 原生 `{path, offset?, limit?}` 参数；模型直接读取支持的文本时同时返回源码、锚点与 proof。 |
| `read_windows` | 从一个 snapshot 读取 1–8 段 windows，返回 `LN#HASH` 和共用 proof。 |
| `hledit_search_anchors` | RE2 正则或字面量搜索，返回匹配/上下文锚点行。 |
| `edit` | 显式携带 proof_id 原子提交同文件 change batch，并返回新锚点。 |

参数由宿主和插件在本地验证，不要求额外模型/provider 配置。CLI 健康且没有其他 read/edit 覆盖时，在 `session_start` 动态注册；所有扩展加载结束后依据 `sourceInfo` 检查冲突，Hash 与 Snow 等后端必须互斥。`getAllTools()` 中缺失的工具可能被 `--tools` / `--exclude-tools` 过滤，不视为其他覆盖；只读会话仍可读取和建立 proof，不启用被过滤的 edit。激活状态由宿主管理，不在 agent turn 或分支恢复时强制启用工具。启动失败不替换原工具；接管后失败保持 fail-closed，不暗中恢复普通 edit。`/hledit-status` 重新检查后可启用宿主允许的锚点工具。`session_start`（包括切换、分叉和 reload）与 `session_tree` 恢复当前分支证据。

宿主开发验证基线为 Pi 1.11.0；peer 依赖保持 `>=1.10.0`，因此保留 Pi 1.10 兼容路径（见下节路径归一化）。`read` 的模型直调建立证据；嵌套调用通过 `parentToolCallId` 识别并委托原生读取，不建立 proof，因为宿主不会持久化嵌套完整结果。其余三个工具为 `model-only`。读取 annotations 声明本地只读，edit 声明破坏性写入；权限仍由宿主及权限扩展决定。旧专用工具只识别历史结构化结果，不注册可调用别名；通用 read/edit 历史必须具有本插件 evidenceVersion 才能重放。

公开 schema、description 和 promptGuidelines 保留操作边界、字段语义、proof 与失败恢复约束，不重复展开相同规则。静态工具字符数只作规模检查，token 收益必须按真实完整任务链计量。

用户路径在 CLI 入口经 `normalizeToolPath` 处理一次：展开 `~` / `~/`（Windows 也支持 `~\`）、解析 file URL 并转换 MSYS 盘符路径；与宿主一致，含反斜杠的混合路径不做 MSYS 转换。`@` 前缀仅在 Pi 1.10（`VERSION` 以 `1.10.` 开头）剥离一个，同时把 Unicode 空白替换为普通空格，字面 `@target.txt` 写作 `@@target.txt`；Pi 1.11 起不剥离 `@`，按输入原样使用。1.11 带 `cwd` 时按宿主 `readCandidates` 顺序选取第一个存在的拼法：`variants` 依次为原样、AM/PM 前换 U+202F 窄空格、NFD 分解、弯引号、NFD 分解加弯引号；`forms` 先列原样的 `variants`，再列把 Unicode 空白替换为普通空格后的同一组 `variants`，file URL 对解码后的每段文件名逐段做同样变换再写回 URL；去重后依次试查，全部不存在则用输入原样路径。已归一化目标直接传入读取事务与补读，canonical queue 和 evidencePath 从同一目标派生，不再二次处理 `@` 前缀或 URL 解码后的 Unicode 空白。委托 Pi 原生 read 时仍传用户原始 path；图片直接与嵌套读取都从 `pi.getSettings()` 获取当前 `images.autoResize`，交由原生工具处理。

read/search 不注册 `prepareArguments`。参数由宿主 `validateToolArguments` 依次执行可选 null 归一化、`Value.Convert` 和 schema 校验；整数转换可能接受数字字符串并截断小数，因此范围约束作用于转换后的值，不承诺拒绝所有原始非整数输入。插件不额外引入严格数值策略。apply 使用单一 `changes` 数组，各项统一必填 `action`、`anchors`、`lines`；普通字符串数组用长度表达单锚点或首尾区间，不依赖可选字段、Union、`anyOf`、`oneOf` 或受约束采样。`prepareFileChangeArguments` 在宿主转换前诊断项字段、锚点数组长度、元素原始字符串类型及完整 token 格式、文本类型与 `changes` 总数；最多汇总 8 条独立字段问题，存在更多问题时明确提示省略，不补值、删字段或改写操作。`changes` 缺失或为 null 必须拒绝；path/proof 与顶层额外字段仍由宿主 schema 拒绝，decoder 复用同一诊断并保留文本拆分与聚合限制。

### 协议变更的同步清单

参数与协议语义在四个位置各有表述，改任一处必须同步核对其余：`src/schema.ts`（对外 JSON Schema 与字段描述）、`src/prepare-arguments.ts`（宿主转换前的字段诊断与拒绝文案）、`cli/SPEC.md`（CLI wire、读/批协议语义）与 `cli/src/main.rs`（参数解析、退出码），以及本文件「工具协议与激活」「CLI batch 与结果契约」两节。历史高发缺口是 schema 描述与实际校验不符：只改一边会让模型看到从未生效的约束，或让文档描述一个已移除的限制。

锚点事务在返回模型前统一加一行 `File: <path>`，覆盖读取、搜索（含零命中）、多窗口预览、成功编辑及返回源码的补读和 stale 快照。优先显示工作目录内的相对路径，路径中的终端控制符可视化。每次结果只标记一次，不进入 CLI、proof 或重放判断。原生委托不变。

### `read` / `read_windows`

```ts
read({ path: string, offset?: number, limit?: number });
read_windows({ path: string, windows: Array<{ offset: number; limit: number }> });
```

- `read` 默认 offset 1、limit 2000；锚点读取最多 2,000 行。图片、空文件、非 UTF-8/NUL 内容及非锚点范围语义委托原生读取，不发可编辑 proof、不转码。只读回退会失效该文件旧证据；嵌套读取不建立也不修改 proof。
- 编辑前完整读取会被消费的原始行。两种入口都直接提供锚点和 proof，不先普通读再重复取锚点。
- `read_windows.windows` 必填、1–8 项；每项显式提供 1-based offset 与 limit（1–2000）。不接受顶层 offset/limit。宿主转换后仍不满足范围约束的值由 schema 拒绝。
- 单窗口调用 `read-range`，多窗口调用 `read-windows`（JSON stdin）。响应验证 revision、总行数、连续性/递增顺序、锚点格式、分页和 source-line truncation；正文与 `details.read` / `details.windowsRead` 由同一已验证结构生成。
- 多窗口先校验所有参数，在同一 `Snapshot` 上按 EOF 裁剪；起点越界的窗口跳过并报告原编号，全部越界（含空文件）则返回 `range`。剩余窗口按物理位置合并重叠或相邻段，保留原始请求编号。合并后超过 2,000 行直接拒绝；字节预算仍为 96 KiB JSON，不因最终只剩一段而降为 50 KiB。
- `parseWindowsReadMetadata` 根据原始请求和总行数重算有效物理段、编号和续读位置。`canProveWindows` 允许单个合并段按页登记完整行；多个独立段必须全部完整，任一段不完整时本次全部结果仅供预览。实时与分支恢复均要求 `succeeded` 和已发放的 `proofId`，不升级历史预览。压缩记录看过的文件，不代表具备编辑证据。
- 单窗口中，单行超过 50 KiB JSON 页预算时仅返回截断文本；该行不建立 proof。后续仍有物理行时提供 `nextOffset` 和 `read({path, offset, limit})` 续读参数。搜索同样保留自己的顶层 offset 游标。
- CLI 执行、响应验证和 evidence 更新是同一个 canonical file queue 事务。不得在队列外记录晚到 snapshot。

成功响应示例：

```json
{
  "ok": true,
  "revision": "sha256:<64 lowercase hex digits>",
  "totalLines": 120,
  "lines": [{"line":51,"anchor":"51#aB3","text":"source","textTruncated":false}],
  "truncated": true,
  "nextOffset": 52
}
```

### `hledit_search_anchors`

```ts
{
  path: string,
  pattern: string,
  offset?: number,
  limit?: number,
  literal?: boolean,
  context?: number,
  ignore_case?: boolean,
}
```

- 默认 `pattern` 使用 RE2 兼容正则；Rust matcher 保留 ASCII Perl 类和词边界、Unicode 15.0 分类与大小写折叠。`literal:true` 切换为字面子串，`context` 添加匹配行前后的物理行，`ignore_case` 启用大小写不敏感匹配。
- 宽匹配模式会被 CLI 拒绝为 `broad_pattern`，不能用搜索伪装整文件读取；连续范围改用 `read`。
- 固定调用 `search`。一次匹配遍历计算全文件 `totalMatches` 并收集有界页候选，随后按精确 JSON 字节预算渲染，不保存全文件命中索引。正文区分全文件匹配数和本页匹配/上下文源行数；offset 是返回源行下界，较早匹配仍可贡献后置上下文。零命中同 revision 保留旧证据并回显当前 proof，不同 revision 清除旧状态。
- 搜索返回的完整匹配/上下文行可以贡献局部 proof；搜索结果不保证连续覆盖，范围编辑缺口由 apply 内部自动分页补读。

读取结果的 proof 规则：非空单窗口 read/search 及满足上述取证条件的多窗口发出 `proof_id`，均写入正文与 `details.proofId`。同一证据代合并完整行并保留尚未被容量淘汰的 id。proof 定义 token 的原始坐标空间，不能随编辑改为指向新目标；外部 revision 变化失效旧状态，已验证 apply 建立新代并保留受限迁移。`textTruncated` 行不建立 proof。`src/proof-id.ts` 使用 96 位随机进程 nonce 加 BigInt 单调序号；精确查找失败后才提示可能漏抄的序号，禁止前缀匹配或默认最新 id。id 不是授权凭证，正确性仍依赖来源、逐行覆盖和 CLI revision 复检。

### `edit`

```ts
{
  path: string,
  proof_id: string,
  changes: [
    { action: "replace", anchors: ["12#aB3", "18#xY7"], lines: "new line\nanother line" },
    { action: "replace", anchors: ["24#nK2", "29#Qw_"], lines: "" },
    { action: "insert_before", anchors: ["30#xY7"], lines: "before" },
    { action: "insert_after", anchors: ["31#Qw_"], lines: "after" }
  ]
}
```

规则：

- 一次调用只修改一个文件，并包含该文件全部非冲突 change；所有锚点基于同一批编辑前的快照，不按前项修改后的行号重新计算；
- `anchors` 必填，长度为 1–2：单行替换/删除推荐一个锚点，也接受 `[A, A]` 表示同一行；多行替换/删除使用 `[start, end]` 闭区间，不枚举区间内部行。`replace` 消费原行，允许一行变多行及在输出中保留原行；insert 必须只有一个依附锚点且不消费该行。不猜测业务代码块，不自动扩大范围或转换操作；
- `lines` 必填，接受换行分隔字符串；一个末尾换行只终止末行，无末尾换行也合法；单独一个 `"\n"` 写入一行空行；`replace` 传空字符串代表删除，insert 的文本必须非空；
- 单一 `changes` 数组必填，各项只有 `action`、`anchors`、`lines`，不依赖 anyOf 声明；不接受旧四数组分组或 `anchor/end_anchor` 字段，缺省 `lines` 不再表示删除；额外字段一律拒绝，不保留兼容转换；
- `changes` 数组总计限 1–200 项，replacement 总量限 1 MiB UTF-8，输出总量限 20,000 行；只提交一次原子 CLI batch；
- 编号与 `changes` 数组下标（`changes[0]`, `changes[1]` 等）1:1 严格对齐，回包紧凑摘要直接引用 `changes[i]`。各项均使用同一编辑前坐标，冲突整批拒绝。内部 canonical changes、CLI wire、proof 和 evidence 格式同步精简。
- batch stdin request 总大小限 8 MiB；`lines` 与 `proof.anchors` 的每个元素必须是 JSON 字符串，`null` 等类型会被拒绝；
- CLI 的每个 `lines` 元素必须是一行逻辑文本，拒绝实际 NUL 和内嵌 LF；公开工具仍用换行分隔字符串，由插件拆分成行数组。拒绝携带具体 change 与内容原因，不引导调用方无效重读；
- 公开 schema 要求 `proof_id`，不暴露 raw revision 或 CLI `proof`。整段复制 `LN#HASH`，不手算行号：未改目标使用原锚点和原 proof，新产出使用新锚点和新 proof；混合不同代的目标先重读到同一代。先验证 canonical path 归属，再按该 proof 的坐标代解释端点、范围和覆盖；历史目标只有在逐行存续且映射连续时才规范化为当前坐标，并注入完整 hidden proof；
- 跨文件、未知 proof、目标越界或已消费时不启动编辑 CLI。仅当前代允许定向补读。存在缺行或多处端点不符时仍按整批缺口和原确认窗口规划，合并相邻窗口并最多跨接两行已知源码；已有完整证据、仅单个端点不符时，8 行以内的操作补读全段及前后各两行，更长的只补读错端点及前后各两行。诊断列出首个出错的 `changes[i].anchors[j]` 与提交 token，同号行当前锚点从补读源码核对，不猜测修正。返回 `recoveredReads` 与最终 proof，调用方复核后显式重提整批，不自动重放；
- 定向补读共享硬预算（`src/read-recovery.ts`）：计划窗口累计 1,200 行（含确认上下文）、4 页、96 KiB 正文。累计行数超限时不启动子进程；页数或正文超限时保留已返回页面并列出剩余窗口，返回 `proof_recovery_budget_exceeded`。预算按整批计算，不按每个 change 重置，也不按远端窗口之间的距离计数；
- 多页补读正文不带中间页续读指令，由最终结果统一给出下一步。正文与 `details.proofId` 使用同一个最终 proof id；调用方在队列放行前经 `updateFromToolResult` 按返回页面顺序登记。实时执行与 branch replay 使用相同的登记顺序和容量淘汰规则；
- 补读 revision 与计划或先前页面不一致时，返回 `proof_recovery_source_changed`，丢弃此次所有补读页且不发出 proof id；错误携带 `currentRevision`，让实时状态和分支重放均失效旧 evidence，调用方必须重新确认目标。source-line truncation 返回终止性指导，read 失败通过 `recoveryReadError` 暴露；
- proof 选择成功后统一执行 `batch`；CLI 在同一路径完整验证当前 revision、hidden proof、全部锚点与操作冲突，并于原子替换前复检 raw-byte revision。

内部请求：

```json
{
  "edits": [{"op":"replace","pos":"12#aB3","end_pos":"13#Qw_","lines":["new block"]}],
  "proof": {"revision":"sha256:<digest>","anchors":["12#aB3","13#Qw_"]}
}
```

## Evidence 与并发不变量

Evidence 以 resolved canonical path 为 key，文件状态包含当前证据代及有界历史；`proof_id + LN#HASH` 共同定义目标身份：

- 同代 read/search 合并完整行，零命中保留已有 proof；观察到不同外部 revision 时失效旧状态。相同 revision 的合法 id 不因后续读取而失效，容量淘汰除外；
- 实际改变文件的 apply 产生新 proof/证据代，完整且已保留的 Updated anchors 可立即使用。无变化批次不推进代；空文件没有虚构行锚点；
- 消费区间不向新代继承身份；未消费行按验证后的 `editDeltas` 平移并用 `anchor-hash.ts` 重算。历史保存原始证据及原坐标到当前坐标的直接映射，不追逐别名链；
- 历史范围必须每条原始行存续、顺序不变、映射连续；中间插入新行、替换或删除旧行均阻止范围迁移。单独存续目标仍可继续编辑，规范化通过 `details.resolvedAnchors` 报告；
- 被消费目标不因 token 复用或本地 A→B→A 字节恢复而复活。新 proof 配同字面 token 表示新目标；调用方不得混用不同代的 proof 与 token；
- 不同合法 `currentRevision`、`source_changed_before_commit`、`outcome_unknown` 失效旧状态；同 revision 零写入拒绝保留证据。stale 仅对完整未截断 `currentAnchors` 发布新 proof；
- read/apply 持有 canonical queue 覆盖 CLI、校验及证据发布。同文件串行，不同文件并行；提交成功与后续证据可用性分开报告，证据无法保留不改报写入失败；
- 实时和 branch replay 使用同一 reducer，消费 `evidenceVersion: 2`、`baseProofId`、新 `proofId` 及发布顺序 `evidenceOrder`。Pi 并行结果按请求顺序落盘，重放在同一工具批次及运行实例内按发布序排序，不跨消息或重启边界重排；
- 只恢复当前 branch 的结构化 details；合法旧读取可恢复，无法证明身份转换的旧 apply 使状态失效，要求重读，不建立旧 id 到新代的隐式别名。补读页面仍由 `READ_PROOF_RECOVERY_CODES` 单点校验。

容量限制：

- 单文件最多 10,000 records 或 4 MiB logical UTF-8 payload；
- session 最多 50,000 records 或 16 MiB；
- records 包括各代行记录、proof id 和历史坐标映射；字节计费包括 path/token/text/id、坐标与代元数据，共享证据对象不重复计费。额度不是 JavaScript 进程实际堆内存上限；
- 最多保留 32 个历史代，超限或超预算先淘汰最老历史。当前证据仍超额时保留本次发布窗口；恢复时优先保留整个所需目标，其次回退至可保留的新页面。已淘汰 id 过期，不改指向新坐标；
- session 按发布顺序的 deterministic file-level touch 淘汰完整文件，实时与重放一致；
- 整批源行加一个 proof 已超 record 上限时提前拒绝；补读完成前模拟同一容量转换，若所需完整文本仍不能同时保留，返回终态 `evidence_capacity_exceeded`，不得提示可以重提或继续盲目分页。拆分会失去原子性，不自动进行；
- 同代曾发生容量淘汰且仍有覆盖缺口时返回 `read_evidence_evicted`，给出局部重新定位动作；只有预算允许且确实能补齐的窗口才给续读指令。

## CLI batch 与结果契约

Batch wire v3 是唯一 canonical 形状：`replace` 消费 `pos` 至可选 `end_pos` 的闭区间（缺省即 `pos`），省略或传空 `lines` 即删除该区间；`insert` 必须带非空 `lines`，`after` 只能在 insert 上以 `true` 出现。CLI 在同一 snapshot 上验证 proof、全部 anchor 和物理冲突，再按 boundary 排序单次重建。

必须零写入拒绝：空 batch、非法 shape、stale/越界 anchor、proof 缺失或 revision mismatch、重叠消费范围、同 boundary 多 insert，以及落入消费范围内部 boundary 的 insert。范围前后 boundary 上位置明确的 insert 可接受。

成功非 check batch 必须包含：

```json
{
  "ok": true,
  "revision": "sha256:<64 lowercase hex digits>",
  "contentChanged": true,
  "editsApplied": 1,
  "linesAdded": 1,
  "linesDeleted": 1,
  "editDeltas": [{"oldStart":12,"oldEnd":12,"delta":0}],
  "updatedAnchorSpans": [
    {
      "lines": [{"line":12,"anchor":"12#aB3","text":"updated","textTruncated":false}],
      "offset": 12,
      "limit": 1,
      "desiredLimit": 1,
      "truncated": false
    }
  ]
}
```

插件验证 revision、统计、warning、每项 `editDeltas` 与 `updatedAnchorSpans`：delta 条数、区间、物理顺序、总和必须与公开 change 一一对应；窗口数量、`offset` 与 `desiredLimit` 必须与由 delta 换算出的非空产出区间逐项对应（纯删除无窗口）。窗口无上下文行，共享 CLI 侧 400 行 / 96 KiB serialized-row 预算；超长首行可返回 `textTruncated:true`，耗尽后的窗口仍以空 `lines` + `truncated:true` 保持可计数。非法结构、delta 或产出范围属于 `outcome_unknown`，不得用于 evidence。

通过上述校验后，还须逐行核对执行参数与实际 span 文本，全部完整一致才输出紧凑 `changes[i].anchors` JSON 数组（一个端点或两个首尾端点）与行数，可直接复用输入语法；结构化全文留在 details。正文不一致、截断或缺少执行文本则取消紧凑显示，回退为最多 80 行 / 16 KiB 已显示正文，只把显示的完整行和范围元数据留在 `details.updatedAnchorSpans`。回退不把未知写入结果降级成成功；`contentChanged:false` 仍不触碰文件、不消费身份或推进 proof 代。

CLI 写入保留非空结果的 BOM 与未修改行尾，真实空末行必要地补 terminator；正文以 CR 结尾的已终止行使用 CRLF，避免丢失正文 CR。会把首字符 U+FEFF 重新解释为 BOM 的修改在 check/apply 共同入口零写入拒绝，删除全部逻辑行则生成真正空文件。CLI 拒绝 multi-hardlink target，保留 symlink entry，并在 temp sync 后、atomic replace 前复检原始字节 revision。recheck 与 rename 之间仍有极短外部竞态，不宣称线性化 CAS。

Windows 使用 `windows-sys` 处理 DACL，创建临时文件时即传入目标权限与继承状态。创建描述符只包含 DACL 及其继承控制标志，不直接复用查询返回的完整安全描述符；Owner/primary group 使用创建令牌默认值，替换不保证保留原值。已有目标由 `ReplaceFileW` 保留附加流，flags 为 0，不忽略权限或元数据合并失败。每次事务预留唯一恢复路径：成功后仅清理本次文件，清理失败以含路径的成功 warning 返回；1177 部分替换失败时以不覆盖方式把原文件移回目标路径，成功即为零写入 `io` 错误。移回失败，或文档外错误后目标缺失时，保留候选与恢复文件，CLI 非零退出并输出路径，使插件走 `outcome_unknown` 失效旧 proof，并指示模型不要重建或覆盖目标、把路径交给用户处理。未知结果必须禁用候选 TempPath 的 RAII 清理；禁止覆盖式回滚或按名称、时间清理其他文件。

## 失败与子进程语义

`details.disposition`：

```ts
"succeeded" | "rejected" | "unavailable" | "outcome_unknown"
```

- `findChangeShapeIssue` 在 `selectProof` 之前拦截仅凭请求即可判定的自相矛盾：区间锚点倒置（`reversed_anchor_range`）、`lines` 行首粘贴了本次提交过或当前证据中存在的锚点 token（`anchor_token_in_lines`，在 file queue 内通过 `anchorsRequiringRead(path, [anchor])` 按需查询，不构造或复制全文件锚点集合）。这类问题重读文件无法修复，必须让模型改参数，因此不得落到 `insufficient_read_proof` 的补读指令上；正文明确声明重读无效并给出交换/删前缀的具体动作。检测即拒绝，不自动修正，不在参数预处理阶段改写编辑语义；
- 参数诊断列出错误字段并合并相同的修正说明。空插入不得自动改为空行、删除或跳过。CLI 冲突按公开 `changes` 的零基下标报告双方操作及对应锚点，指示合并或消除重叠，不引导重读；
- 锚点工具在 `execute()` 返回边界直接设置 Pi `isError`：插件侧 `insufficient_read_proof` 是可恢复补读结果，设为 `false`；其他非成功结果设为 `true`，包括 `source_line_truncated`、`proof_recovery_read_failed`、`proof_recovery_budget_exceeded` 和 `proof_recovery_source_changed`；原生读取回退保留宿主错误语义；
- 读取错误码全集为 `range` / `binary` / `encoding` / `directory` / `io` / `pattern` / `broad_pattern` / `windows_budget_exceeded`，每个码都必须有本地化 message，落到兑底分支等于只把错误码丢给模型；message 本身说不清下一步动作时再补 hint（`range` / `directory` / `pattern` / `broad_pattern`）。`pattern` 转发 CLI 的 RE2 编译原文（出错位置本身就是要改的东西）并点名 RE2 不支持 lookahead/lookbehind/backreference；`broad_pattern` 指向 `read`；
- 文件读取 `io` 的可选 `ioKind` 由 Rust `ErrorKind` 或原生读取异常的 `code` 判定：`not_found` 先列目录或查找文件名，`permission_denied` 先检查读取权限。其他原因保留通用诊断。补读缺失目标不指示继续读原路径，补读完成只提示复核并显式重提，不自动编辑；
- 读取和写入的 `io` 拒绝保留简洁英文摘要，并在正文追加 `Diagnostic: <rawMessage>`，原样保留操作阶段、系统原文与错误码；`replace target` 阶段的 `os error 32` 单独说明 Windows 共享冲突，要求等待并发访问结束或核实占用方，不换锚点、不盲目重试或降级非原子覆盖。`details.error.rawMessage` 和 disposition 不变，不自动重试；
- revision mismatch 仍为 `stale`，但 `failed:-1` 表示整批版本失效；CLI 从同一当前 snapshot 返回首项请求附近的有界 `currentAnchors` 及该快照的 `totalLines`，不把版本变化说成端点锚点错误。完整 snapshot 供显式复核与续编（`totalLines` 随恢复代登记，使该代保留越界预检，不把越界锚点误导入自动补读），缺失或截断时按请求范围定向重读；stale remap 与 snapshot 均不触发自动修正或重试；
- `source_changed_before_commit` 是确认零写入；CLI 从未启动使用 `unavailable`；
- 已启动进程的取消、超时、输出超限、stdin 错误、非零退出或响应不完整按 `outcome_unknown`，先重读，禁止原样重试。

`runHledit` 正常完成等待 `close` 收齐 stdout/stderr。终止路径分离“请求终止”与“确认退出”：

- `child.kill()` 返回 true 只代表请求发出；
- 只有 spawn 确认失败，或进程发出 `exit` / `close`，才可 settle 并释放 file queue；
- grace period 后 Windows 使用 `taskkill /T /F`，其他平台使用 `SIGKILL`；
- 确认退出后主动销毁本地 stdio handles，并清理 listener、abort listener 和 timer；
- 若 OS 始终不确认退出，宁可阻塞该文件队列，也不在进程仍可能写入时提前返回。

wrapper 输出上限为 1 MiB，保护异常或不兼容 CLI 输出；单窗口 read/search JSON 上限 50 KiB，多窗口上限 96 KiB（均按序列化 UTF-8 计费），不依赖 wrapper 吸收控制字符转义膨胀。

## Preview、TUI 与 compaction

- `details.changePreview` 只由同 revision 消费行 evidence、请求 payload 和已验证 delta 构成；不读取全文件 before/after snapshot，也不注入模型正文；
- preview 上限 2000 行 / 256 KiB，所有计数使用 UTF-8 bytes。超长单行保留首尾及 `textTruncated:true`；
- TUI 从 `details.read` / `details.windowsRead`、`details.changePreview` 与 `details.updatedAnchorSpans` 渲染读取、差异和更新锚点；preview 截断或没有可渲染 change 行时使用 CLI `linesAdded` / `linesDeleted`，不显示局部推导的完整 hunk 数；
- 只读失败显示“读取失败”；编辑失败区分待复核（未写入）、未写入、未执行与结果未知，只有已返回可用 proof 的恢复结果标为待复核。I/O 优先展示原始诊断，补读失败优先展示内层读取原因；宿主错误标记与已确认成功回包冲突时显示“状态不一致”，不推翻已确认的写入状态。展开正文保留完整路径与指令；折叠摘要仍有单行宽度限制，模型正文不受影响；
- 折叠编辑摘要使用 `details.error` 的 `anchorMismatchLine`、`proofIdIssue` 和 `conflictingChanges`，补读范围只从 `recoveredReads` 实际页提取。TUI 项号从 1 开始，模型正文保留 `changes[0]` 零基下标。宿主拦截参数时 `details` 为空，仅识别插件自己的空插入、插入锚点数量和锚点格式诊断；
- 模型正文在提交文本核对一致时只展示 change 编号和新锚点首尾，完整证据保存在 details；返回端点可配新 proof 续编，中间新行按需补读。不满足紧凑条件则显示有界 Updated anchors 正文。区间外存续目标由历史 proof/token 对迁移；纯删除无 anchor 块。截断或容量导致证据不完整时明确说明后续可用性，不得改报提交失败；
- expanded updated-anchor rows 只来自 `details.updatedAnchorSpans`，不解析模型正文；
- diff 按内容区宽度自适应：不足 120 列使用单栏，达到 120 列使用旧／新双栏；使用 `+/- 行号 │ 代码` 和紧凑摘要。长行按字素硬折行，保留原有空白，不拆开 Unicode 字素，续行保留增删标记但不重复源行号。单栏窄屏隐藏行号，极窄时只显示摘要；
- 布局沿用 `changePreview.lines` 的文件位置顺序，单栏连续变更段先删后增；只将同一 `changeIndex` 连续片段中的旧／新行配对用于双栏与行内强调，不跨操作同文匹配，也不把 `oldLine` / `newLine` 混为一套坐标排序。缺少操作关联的旧预览保持原始顺序，不猜测配对；
- 差异行底色从 `theme.colors.toolSuccessBg` 与 `toolDiffAdded` / `toolDiffRemoved` 混合，配对行的不同片段使用更深的红绿底色；保留语法前景与文字属性，由宿主量化为 truecolor 或 256 色。摘要使用 `↳ diff`、增删计数、hunk 数和增删比例色条；局部预览不显示完整 hunk 数。色条按比例分配红绿格，两类变更都有时各至少一格；空间不足时优先保留计数和局部预览状态；
- 差异预览折叠态最多 24 个屏幕行，优先露出增删；展开态最多 2,000 个屏幕行。只布局展示片段预算加一行哨兵，高亮和 ANSI 着色仅处理可见行，不为隐藏尾部生成完整折行数组或统计精确隐藏行数。折行片段按起点二分定位语法区间，再顺序着色，避免重扫前缀。布局与颜色缓存在 `invalidate()` 清理；高亮缓存按“语言 + 行文本”跨组件复用，最多 4096 条且字符串逻辑预算不超过 4 MiB，任一超限均按 LRU 淘汰；预算按键、测宽保留的规范化文本与 ANSI 文本的 UTF-16 长度乘 2 计费，不代表实际堆内存上限。失效时重验哨兵，主题或语言可用性变化时清除对应语言的条目及其计费；
- 语法高亮只处理规范化显示行不超过 8,192 UTF-16 code units 的内容；超长行保留完整纯文本与控制字符转义，但跳过同步语法着色且不进入全局内容缓存。整行宽度在读取布局首次需要时计算并缓存，diff 仅测量布局片段。配对行的强调边界按需比较公共字素前后缀，不物化整行字素数组；公共部分仍需遍历。预算不影响源码、proof 或模型正文；
- `session_before_compact` 按 `toolCallId` 配对调用和本插件结构化结果，撤销宿主按 `read/edit` 名称对原始路径的预登记，再合并实际结果；通用 read/edit 必须有本插件 `evidenceVersion`，不能处理其他实现的结果。保留同路径的其他调用、嵌套调用、`write` 及宿主上一轮压缩记录，结果缺失时不猜测为零写入。read/search 成功或已返回源码的不完整多窗口预览 → read（预览不授予 proof）；带严格验证 `recoveredReads` 的零写入 apply → read；成功且 `contentChanged:true` → modified；成功且 `contentChanged:false` → read；`outcome_unknown` → modified；其余确认零写入结果不新增文件操作。

## 源码结构

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 工具注册、后端可用性与覆盖冲突检查、active-tool 生命周期。 |
| `src/read-tool.ts` | 原生 read 定义适配，模型直调文本取证与图片/只读/嵌套委托。 |
| `src/schema.ts` | windows/search/edit schema；edit 所有动作共用三个必填字段。 |
| `src/prepare-arguments.ts` | apply 的前置字段、锚点列表形状诊断与 execute 边界 canonical 解码、文本聚合限制。 |
| `src/proof-id.ts` | 96 位进程 nonce 与单调序号 proof id 生成器。 |
| `src/read-transaction.ts` | 单窗口、多窗口和 search CLI、结果校验与 evidence 发布的 canonical queue 事务。 |
| `src/read-windows.ts` | 多窗口参数、合并契约、实时/重放元数据校验与模型正文。 |
| `src/read-recovery.ts` | 整批 proof 缺口分页补读、共享预算与 revision 变化处理。 |
| `src/read-evidence.ts` | proof 选择、目标迁移、恢复决策及发布/重放统一 reducer。 |
| `src/proof-state.ts` | 证据代、历史坐标转换、容量计费及淘汰。 |
| `src/file-changes.ts` | 三种公开 action（二元操作）→ CLI batch、请求护栏及其拒绝信息。 |
| `src/cli.ts` | CLI 3.x capability 门禁、bounded output 和 exit-confirmed 进程终止。 |
| `src/result.ts` | 共享结果类型、disposition、edit delta 校验与结果构造器。 |
| `src/read-result.ts` | 读取响应校验、补读 metadata 校验及读取正文和错误提示。 |
| `src/apply-result.ts` | 写入响应校验、stale 诊断与写入结果正文；校验得到的 delta/span 直接用于 details 和更新锚点正文。 |
| `src/anchor.ts` / `src/anchor-hash.ts` | 规范锚点语法、行号提取与 hash 算法。 |
| `src/read-args.ts` | 工具路径归一化、读取/搜索参数、补读窗口及 read 提示的统一参数格式。 |
| `src/display-path.ts` | TUI 读取路径缩写与模型正文的单次文件标识。 |
| `src/change-preview.ts` | 提交绑定 preview、UTF-8 cap、结构重验和 diff 文本桥。 |
| `src/post-edit-context.ts` | `updatedAnchorSpans` 验证与模型正文格式化。 |
| `src/render.ts` / `src/diff-renderer.ts` | 结构化锚点与 diff TUI；`read` / `read_windows` 标题统一为 `read`，读取与搜索折叠均仅保留单行摘要，沿用宿主原生背景块及上下各一行留白。`▸ / ▾` 标识折叠状态，尊重宿主单条与全局展开操作；展开显示本页源码，行号与 hash 统一使用强调色，搜索参数放入展开详情。关键告警不随折叠隐藏，模型正文与 proof 不受展示裁剪影响。 |
| `src/syntax-highlight.ts` | 两套 TUI 共用的语言解析与按行高亮缓存。 |
| `src/compaction-files.ts` | 当前及历史锚点工具结构化结果的 compaction fileOps。 |

## 验证与 binary 更新

在覆盖 tracked binary 前验证仓库中的现有 binary：

```bash
cd pi-hledit-diff
npm ci
npm run test:bundled
```

随后执行：

```bash
cd ../cli
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
pwsh -NoProfile -File build-bundle.ps1
pwsh -NoProfile -File build-bundle.ps1 -VerifyOnly
cd ../pi-hledit-diff
npm run check
```

`test:bundled` 必须覆盖 CLI contract、anchor hash 对拍、工具激活与 tool-result 集成；`check` 包含类型检查与全部测试，已覆盖这些契约用例。

`cli/rust-toolchain.toml` 选择 Rust `stable` 通道，不锁定编译器版本；`cli/Cargo.lock` 仍锁定依赖版本。本地与 CI 的 `stable` 可能不同，对比构建结果时以 `hledit.build.json` 的 `rustc` 字段为准。

Windows release 使用 Rust 随附的链接器与静态 CRT。构建和复制产物都使用 `x86_64-pc-windows-msvc` 和 `cli/target`，不受 Cargo 外部目标和输出目录配置影响。构建脚本同步生成二进制文件、第三方许可和 `hledit.build.json`，后者记录规范化源码指纹、二进制文件 SHA-256、许可摘要与工具链。CI 在覆盖仓库自带的 CLI 前核对指纹并运行 `test:bundled`，再从源码构建、核对重建产物指纹并运行 `check`。平台运行库可能随构建机不同，不能把源码指纹检查描述成跨主机逐字节可复现或真实性签名；源码、锁文件、构建脚本或产物变化后必须重新构建与核对。

Windows 构建与 `-VerifyOnly` 还检查仓库根目录、bundle 目录及实际 exe 的完整性标签，拒绝低于 Medium 的制品；构建时也核对 Cargo 实际产物。此检查只读安全元数据，不修改 ACL，不申请提升权限。完整性标签不属于 Git 内容或 SHA-256 指纹，不能用制品哈希匹配代替部署目录检查。写入验收必须用真实非管理员令牌，并包含普通 Medium 用户目录；管理员进程或 Low 测试目录中的成功结果不足以证明该链路可用。

## 真实 Pi 验收

不复制到正式扩展目录时，可从仓库根目录隔离启动：

```bash
pi --no-extensions -e ./pi-hledit-diff/index.ts
```

用 `/hledit-status` 确认 CLI 3.x 与全部 capability 为真，并覆盖：

1. 普通 `read` 后直接 `edit`，不额外获取锚点；多窗口、搜索、图片、空文件、分页和三种 action（replace 含删除、insert_before/after）；
2. 新 proof 链式续编、旧 proof 消费目标拒绝、存续目标迁移、stale 与容量恢复；
   参数协议变更还须使用现有模型/provider 配置，让模型自行生成前插、后插、单行/多行替换、显式空 `lines` 删除的混合批次与后续编辑调用；不得用手写参数桥接代替这项验收。
3. session branch 切换与 `/reload` 后 evidence/active set；
4. mixed EOL、BOM、trailing newline、中文/emoji preview；
5. expanded TUI 从 details 显示 anchors，正文格式变化不影响渲染。

CLI 启动门禁、接管后拒绝无 proof 降级、`source_changed_before_commit`、`outcome_unknown`、read/apply race、强制终止和 cache eviction 需由现有自动化契约检查覆盖。真实 Pi 验收与正式部署均需单独执行；开发仓库不自动改变运行目录。

## 升级原则

1. 不恢复内容匹配替换、旧单工具协议或隐式 compatibility layer。
2. 不恢复修改后的额外 `read-range` 子进程或全文件 diff snapshot。
3. 不把完整 diff 发送给 LLM。
4. 不绕过 canonical `withFileMutationQueue()`、read proof 或 CLI 原子 batch。
5. 不自动 stale 重试，不把旧 proof 的已消费目标改解释成当前同字面 token。
6. 不解除定向补读的预算上限，也不自动重放补读后的修改：预算是单次工具结果对上下文窗口的唯一约束，那一趟往返是"模型必须看过被消费的行"的执行点。
7. 公开参数变更同步更新插件、受影响用例和当前文档；仅在 CLI wire 或 Rust 源码需要调整时同步修改 CLI 并重建 tracked binary，不为模型声明形状重写稳定的内部批处理协议。
