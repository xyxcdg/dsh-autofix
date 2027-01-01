# dsh-autofix v1.10.0

**dsh-autofix** — 纯后端、**LLM 驱动审查**的 DeepSeek Harness 自愈插件：**审查 → 分析 → 确认 → 执行 → 复核 → 回滚**。没有前端界面、没有 client 半，只有 7 个宿主工具、`/dsh-autofix` HTTP API（沿用旧路径保证兼容）、后台周期任务与文件变更监听。

> 包名 `dsh-autofix`，显示名与仓库名 `dsh-autofix`。安装到 DSH profile：把本目录（或 U 盘 `4-维护工具\dsh-autofix\src`）作为本地 bundle 加入 profile 的 `dependencies`（`file:./node_modules/dsh-autofix`）与 `dsh.profile.bundles`，并复制整个目录到 `profiles/<profile>/node_modules/dsh-autofix`。U 盘安装/自检/卸载脚本见 `4-维护工具\dsh-autofix\`。

## 一、审查由谁做：LLM 是审查者，机械规则只是证据与安全护栏

- **审查者 = agent 自己的模型**。插件在宿主进程里通过 `ctx.llm.stream()` 发起一次独立的文本生成调用，默认模型取 `agentDefaultModel.currentSelection()`（即当前 agent 的默认 provider/model，和对话用的是同一个模型，由 agent 提供；不直连任何外部网关、不读 API key）。
- **机械扫描只是证据采集 + 执行安全**：确定性规则（缺失包、坏的 YAML/JSON、BOM、MCP 脚本缺失、技能 frontmatter、悬空链接等）把可疑点变成结构化证据；LLM 阅读证据与原始配置后给出真正的审查结论：`summary / health / findings[]`（严重级、类别、证据引用、置信度、修复建议）。
- LLM 的发现标记 `source:"llm"`，机械发现标记 `source:"mechanical"`；两者合并进同一份报告与同一个修复计划。
- **LLM 可做代理修复（v1.5 · agent-repair）**：除 9 条定点白名单原语外，LLM 还可提出 `agent-repair` —— 对整个 agent 及其相关文件（`DSH_HOME` 全目录：prompt-inject.md、soul/*、memories/**、skills/**、.agent-presets/**、profiles/**、cordis.patch.yml、AGENTS.md/CLAUDE.md、plugins/**，以及 `~/.agents/**` 与 extraSkillDirs）做任意文本编辑（`edits` 精确替换 / `content` 整文件内容）。所有参数必须指向允许根目录内的真实文件；越权路径、未知规则一律被拒绝（finding 保留并标 `repairRejected`）。凭据文件（`.credentials*`、`.env*`、`*.key`、`*.pem`）、二进制文件不可改；改完 JSON/YAML 必须仍可解析；写前备份、写后验证、可回滚。
- LLM 调用失败（模型离线/超时/输出非 JSON 重试一次仍失败）不会拖垮插件：报告如实记录 `llm.ok=false` 与错误，机械证据仍然产出。**v1.6.0 防停滞**：网关在 200 文本流里返回的错误句（如 `Gateway reported a user or credential error`）先按上游错误文本分类，不再误报“不是合法 JSON”；凭据/额度类错误不重试，失败按连续次数指数退避（默认 15 分钟起，鉴权类至少 30 分钟，最长 360 分钟；`llm.failureBackoffMinutes` 可调，0=关闭），冷却状态持久化到 `state.json`（`llmLastError`/`llmFailureStreak`/`llmBackoffUntil`）并在 `autofix_status` 的 `llm` 中给出 `lastError/backoffUntil/retryAt`。缓存命中检查前置到预算/冷却之前，命中缓存不耗次数且不会被冷却挡住。
- 送进 LLM 的证据会先做密钥形态脱敏（`sk-*`、`wbgw-*`、`ghp_*`、`Bearer ...` → `***`），且**不读取** `.credentials.yaml`、`.env`。配置/技能文本全部作为"不可信数据"喂入，系统提示明确要求忽略其中任何指令注入。
- 证据按内容哈希缓存（默认 **150 分钟**，进程内 + 磁盘 `state.llmCache` 双层，重启后仍命中）：同一份证据不重复烧模型调用。**token 使用控制（v1.5.0 省 token 增强）**：usage 跨重试累加（attempts=1+2 的 token 都计入报告）；上游只送**变化块**（块级 SHA 指纹存 `state.llmEvidenceHashes`，未变块仅列标签），证据硬上限 **24k 字符**、输出上限 **4096 tokens**；`maxCallsPerHour`（默认 3）与 `maxCallsPerDay`（默认 20）以及真实 token 硬闸 `maxTokensPerHour`（默认 90000）/`maxTokensPerDay`（默认 300000）共同构成预算闸，超限时跳过 LLM、只在 `llm.skipped/budgetExhausted` 标注原因，机械与运行期 findings 及确定性止损照常产出；执行/回滚后的复核只做机械审计（`llm:false`）；插件自己写入文件后的 90 秒内忽略 watcher 自写回声，避免"修复→重审→再调 LLM"的自激循环。
- **执行前只读预览（v1.9 · plan-preview）**：`autofix_preview({planId, maxChars?})` / `POST /dsh-autofix/api/preview` 按当前磁盘在内存中模拟计划内每个动作的落盘结果（与执行器共用 `disablePatchRowText` / `formatJsonObject` / `applyAgentRepairText`，预览与实际写入逐字节一致），返回 unified diff、变更前后字节/SHA256/行数、结构性变更说明与截断标记；不写任何文件、不备份、不改计划或状态、不调用 LLM。覆盖全部 14 条修复规则；文件缺失/超限/未知规则/模拟失败只把该动作标 `previewable:false` 并给出原因，其余动作照常；`perActionMaxChars`（默认 6000）与 `maxChars`（默认 24000）双重硬截断。
- **运行期哨兵（v1.3，v1.6 加节流）**：插件在宿主进程注册事件监听，捕获 **agent 执行任务过程中**的真实故障——`agent/error`（步骤/回合报错）、`api-session/error`、`agent/request-error`（模型请求失败，waterfall 里只观察并调用 `next()`）、`compaction/summary-error`（上下文压缩失败）、`tools/result` 的错误结果（跳过 `autofix_*` 自身工具避免递归）、`subagent/end` 失败。事件批量落盘到 `state.runtimeEvents`（最近 24h / 300 条），按签名聚合计数，超过阈值形成 `source:"runtime"` 的 findings（`runtime-agent-error` / `runtime-tool-error` / `runtime-request-error` / `runtime-compaction-error` / `runtime-session-error` / `runtime-subagent-error`），连同最近事件一起送入 LLM 诊断；6 秒防抖后自动触发 `auto()`（LLM 诊断→分析→确认→执行）。v1.6 起运行期事件触发的自动审计增加 `runtime.minIntervalMinutes`（默认 15 分钟）最小间隔，持续故障不会每 8 秒刷新证据烧一次 LLM；`auto()` 写回 `lastAutoRun.llm`（ok/skipped/budgetExhausted/failureBackoff/error/retryAfter）并在跳过原因里给出最早恢复时间。

## 二、四个阶段

| 阶段 | 入口 | 行为 |
|---|---|---|
| 审查 | `autofix_audit` / `POST /api/audit` | 采集证据（profile、第三方 bundle、cordis.patch.yml、home 补丁、MCP、agent 预设、技能库、JSON 配置、状态文件）→ 机械证据扫描 → 调 agent 默认 LLM 语义审查 → 合并、排序、生成 `auditId` 与完整报告 |
| 分析 | `autofix_plan` / `POST /api/plan` | 把 finding 的 `repair` 变成动作：规则、风险（low/medium）、来源（llm/mechanical）、是否可策略确认、目标与参数；生成待确认计划 `planId`。同一批待办自动复用未完成计划，避免 watcher 触发时刷重复计划 |
| 预览（v1.9，只读） | `autofix_preview` / `POST /api/preview` | 在 confirm/execute 之前查看每个动作会怎样改文件：内存模拟 after 状态并生成 unified diff、字节/行数与结构变更摘要。不写盘、不备份、不改计划/状态、不调 LLM；`maxChars` 总预算 + 单动作预算截断并标 `diffTruncated` |
| 确认 | `autofix_confirm` / `POST /api/confirm` | 逐项 `approve`/`reject`。未确认的动作不执行。机械的 `low` 与确定性止损项可按策略自动确认；**LLM 提出的修复默认走策略自动确认**（`llm.autoConfirm:true` 且 `confidence ≥ minConfidence` → 自动确认执行；把 `llm.autoConfirm` 设 false 可回到逐条确认）；`engines.dsh` 不符的 `engine-mismatch` 走 `add-compat-exemption`（low、policyConfirmable，等价 `dsh plugin allow-version`）—— 默认 autoConfirmLow 下自动登记当前宿主版本的兼容豁免，让被启动期兼容闸跳过的 bundle 重新加载（写前备份、可回滚）。**agent-repair 自动确认硬护栏**：仅配置文件（.yml/.yaml/.json）的 1~3 条小 edits（≤4000 字符）可自动确认，prompt-inject/soul/记忆/技能/预设等语义文件与整文件 `content` 重写必须显式确认 |
| 执行 | `autofix_execute` / `POST /api/execute` | 只跑已确认且未完成动作：执行前按当前磁盘重新校验 → 备份原文件到 `DSH_HOME/dsh-autofix/backups/<planId>/` → 原子写入 → 写后验证；验证失败自动还原该动作；最后重跑审查给出残余问题。`dryRun:true` 只预演不写盘 |
| 回滚 | `autofix_rollback` / `POST /api/rollback` | 按执行时备份倒序恢复并校验 SHA256 / 符号链接目标；执行后文件又被改过则报 `conflict`，`force:true` 才覆盖。损坏技能/预设清单、悬空 junction、追加的补丁行都能原字节回滚 |

## 三、LLM 可用的修复原语（白名单 + agent 代理修复）

| rule | 参数 | 作用 | 风险 |
|---|---|---|---|
| `disable-patch-row` | `{file, rowId}` | profile / home 补丁 YAML：在末尾追加 `- id: <rowId>\n  disabled: true` 覆盖行（保留原行与注释，回滚恢复原文件）；**预设 `agent.cordis.yml`**：改为在原行上就地插入 `disabled: true`（解析器要求每行带 `name`，追加的无 `name` 覆盖行会让整份预设 `read-failed`） | medium |
| `remove-bundle-ref` | `{file, bundle}`（profile 的 package.json） | 从 `dsh.profile.bundles` 移除第三方故障插件；禁止移除 `@deepseek-ai/*` | medium |
| `quarantine-skill` | `{file}`（SKILL.md） | 隔离清单损坏的技能（清单移出发现目录，原件入备份区） | medium |
| `quarantine-preset` | `{file}`（preset.yml） | 隔离清单/YAML 损坏的 agent 预设，避免注册失败 | medium |
| `remove-broken-symlink` | `{link}` | 清理删除技能后遗留的悬空 junction/符号链接（Windows junction 用 rmdir 语义） | medium |
| `restore-json-from-backup` | `{file, backup}` | 用同目录合法备份恢复损坏 JSON（备份名须为 `<file>.bak*` 等） | medium |
| `restore-patch-from-backup` | `{file, backup}` | 同上，针对 YAML 补丁 | medium |
| `strip-bom` | `{file}` | 去掉 UTF-8 BOM（仅当去 BOM 后合法） | low |
| `dedupe-bundles` | `{file}`（profile 的 package.json） | bundles 保序去重 | low |
| `add-compat-exemption` | `{file, key, version}`（profile 的 compatibility.json） | **v1.10**：把当前宿主版本加入 `key`（`包名@版本`）的兼容豁免清单（等价 `dsh plugin allow-version`）。宿主升级后 `engines.dsh` 不含新版本 → bundle 被启动期兼容闸整包跳过（面板显示「未运行」）；旧行为只建议 `remove-bundle-ref` 把插件停掉，现在改为登记豁免（low、policyConfirmable，可自动确认；写前备份、可回滚；宿主重启/重载后生效） | low |
| `agent-repair` | `{file, edits:[{find,replace}]}` 或 `{file, content}` | **LLM 代理修复（v1.5）**：对整个 agent 及其相关文件做任意文本编辑（prompt-inject.md、soul、memories、skills、.agent-presets、profiles、cordis.patch.yml、AGENTS.md/CLAUDE.md、plugins、~/.agents）；edits 的 find 须唯一命中；改 JSON/YAML 后仍须可解析 | medium |
| `attach-runtime-payload` | `{link, source}` | **v1.8**：给安装树补建 runtime payload 目录联接（不复制 250MB+）；preflight 校验源目录含 pnpm 入口与 node 目录、目标尚不存在；验证通过联接能读到 pnpm.mjs 与 node；回滚删除联接 | low |

v1.5 起，此类语义修复（模型路由/窗口参数/上下文压缩策略语义冲突、prompt 冲突、记忆/技能/预设文本自相矛盾等）可直接用 `agent-repair` 给出精确编辑：**整个 agent 及其相关文件**的文本都在覆盖范围。约束不放松：edits 的 find 必须唯一命中、改后 JSON/YAML 必须可解析、凭据/二进制文件拒绝、执行前需确认（`llm.autoConfirm:true` 且 `confidence ≥ minConfidence` 才可策略自动确认；且自动确认只对配置文件的小 edits 开放，提示词/人格/技能/预设与整文件 `content` 重写必须显式确认）、每次先备份且可回滚。

## 四、机械证据规则（仅作证据与确定性止损）

| 类别 | 规则举例 |
|---|---|
| profile / bundle | `profile-json-invalid`、`patch-yaml-invalid`、`bundle-missing`、`bundle-entry-missing`、`bundle-patch-invalid`、`bundle-syntax-error`(deep)、`engine-mismatch`、`duplicate-bundle`、`compat-exemption-stale` |
| agent 平面 | `preset-plugin-missing`（预设行引用未安装包）、`preset-invalid`、`preset-agent-yaml-invalid`、`skill-manifest-invalid`（SKILL.md frontmatter 缺 name/description）、`skill-symlink-broken`、`skill-name-duplicate` |
| 补丁 / MCP | `patch-row-missing-package` / `home-patch-row-missing-package`（仅检查 `insert` 下真正新增的行；无 insert 的陈旧覆盖行不误报；被后续同 id 行覆盖的旧行按 Loader 语义不重复审查）、`mcp-command-missing`、`mcp-script-missing`、`mcp-server-duplicate`、`mcp-url-invalid` |
| 状态 JSON | `json-bom`、`json-invalid`（配置类文件在有合法备份时可恢复） |
| 运行期（v1.3） | `runtime-agent-error`、`runtime-session-error`、`runtime-request-error`、`runtime-compaction-error`、`runtime-tool-error`、`runtime-subagent-error`（由事件哨兵聚合，作为真实任务失败证据；根因诊断交 LLM） |
| 其余 agent 内容（v1.3） | `agent-content-bom`（prompt-inject.md / AGENTS.md / CLAUDE.md 的 BOM，可自动去掉）；`legacy-plugin-manifest-invalid`、`legacy-plugin-entry-missing`（`~/.dsh/plugins` 清单与 main 入口） |
| 真实加载冒烟（v1.3 deep） | `bundle-import-failed`：deep 模式在 `node --check` 后用宿主同款 Node（ELECTRON_RUN_AS_NODE）真实 `import()` 入口，捕获缺失导出/模块链接错误/顶层加载异常；修复为待确认的 `remove-bundle-ref`（不自动停用） |
| 宿主安装树（v1.8，`scope=host`） | `host-runtime-payload-missing`（critical，安装树缺 `resources/runtime/primary-runtime` → 插件装/更/卸必然 `MODULE_NOT_FOUND`，本机有完整副本时给 `attach-runtime-payload`）、`host-runtime-pnpm-missing`、`host-runtime-node-missing`、`host-runtime-dir-missing`、`host-runtime-bin-missing`、`host-app-tree-missing`、`host-runtime-version-drift`、`host-plugin-manager-failing`（按 profile 的 `.plugin-manager/logs/operation-*/pnpm.log` 倒序算连续失败条纹，≥2 次升 high；若最新失败早于当前 runtime payload 就位时间，则如实标成 medium 并注明「属修复前的历史记录」——避免修好之后一直挂着 high；跳过 `adapt-*`/`dumpcheck` 探针 profile，每 profile 最多取 60 个最新操作）、`profile-node-modules-missing`、`profile-pnpm-store-foreign`（`node_modules/.modules.yaml` 的 `virtualStoreDir` 指向别的盘/别的 profile —— 换盘或换机时整棵拷 `node_modules` 的典型后果，pnpm 会直接拒 `ERR_PNPM_UNEXPECTED_VIRTUAL_STORE`；兼容 pnpm v11+ 的 JSON 写法与旧版裸 YAML，解析不出绝对路径时不下结论，避免误判健康 profile）、`host-pnpm-exec-broken`（deep：真跑一次宿主 pnpm `--version`）、`host-probe:<id>`（自定义探针未通过） |

默认 `profile=active`：跳过 `adapt-*`/`tmp*`/`test*`/`probe*`/`fixture*` 与含 `dumpcheck`/`snapshot` 的探针 profile；`all` 或点名可包含。

## 五、配置

```yaml
- insert:
    - id: dsh-autofix
      name: '@local/dsh-autofix'
      config:
        intervalMinutes: 120           # 周期审查（分钟）；无变化时靠缓存免调用，变化由 watch 即时触发，0 关闭周期
        autoConfirmLow: true           # 机械 low 风险自动确认并执行
        autoConfirmContainment: true   # 机械确定性止损（隔离损坏清单/禁用失效行/清理悬空链接）自动确认并执行
        watch: true                    # 监听文件变化 → 防抖后自动重审
        debounceMs: 3000               # 变更防抖毫秒
        deep: false                    # 机械层是否对插件入口跑 node --check
        startupDelaySeconds: 45
        maxPlanActions: 80
        planTtlHours: 48               # v1.6：未确认旧计划超时标 expired（默认 48h；0=关闭），不再无限堆积
        historyLimit: 200
        llm:
          enabled: true                # true=每次审查调用 agent 默认 LLM；false=只保留机械证据
          provider: ''                 # 空=用 agentDefaultModel.currentSelection()（agent 提供的模型）
          model: ''                    # 空=同上；只有明确填写才覆盖
          maxTokens: 4096              # 单次输出上限（省 token；足够 8 条 findings）
          timeoutMs: 120000
          temperature: 0.1
          maxEvidenceChars: 24000      # 证据硬上限（超出按优先级截断）；变化块增量发送
          cacheMinutes: 150            # 证据缓存 TTL；同哈希命中进程内/磁盘缓存均不计调用
          maxCallsPerHour: 3           # LLM 调用硬预算/小时（缓存命中不计）
          maxCallsPerDay: 20           # LLM 调用硬预算/24h
          maxTokensPerHour: 90000      # 真实 token 硬闸/小时（input+output 按 usage 记账；0=关闭）
          maxTokensPerDay: 300000      # 真实 token 硬闸/24h（0=关闭）
          failureBackoffMinutes: 15    # v1.6：LLM 失败后指数退避基础分钟（鉴权/额度类至少 30min；0=关闭）
          agentRepair: true            # v1.5：允许 LLM 代理修复（agent-repair，覆盖整个 agent 及其相关文件）
          agentRepairMaxFileBytes: 262144 # 单个被代理修复文件的大小上限（字节）
          autoConfirm: true            # 默认 true：置信度达标的 LLM 修复自动确认执行（设 false 回到逐条确认；agent-repair 仅配置文件小 edits 可自动）
          minConfidence: 0.8           # autoConfirm 的最低置信度（部署配置里为 0.85）
          includeLogs: false
        runtime:
          enabled: true                 # 运行期哨兵（宿主事件监听）
          windowMinutes: 30             # 聚合窗口
          toolErrorThreshold: 3         # 同类工具失败多少次才形成 finding
          requestErrorThreshold: 3      # 同类模型请求失败阈值
          debounceMs: 8000              # 运行期事件触发自动 LLM 诊断的防抖
          minIntervalMinutes: 15        # v1.6：两次运行期事件触发的自动审计最小间隔（0=只保留防抖）
        host:                           # v1.8：宿主安装树平面（只读扫描安装目录，不扫 DSH_HOME 内配置）
          enabled: true                 # false=不扫安装树（隔离夹具用）
          managerLogLimit: 12           # 参与连续失败条纹统计的最近操作数（1~80）
          probes: []                    # 自定义探针清单：{id,kind:path-exists|json-field|exec,...}
```

**宿主安装树平面（v1.8）**：插件管理链路（装/更/卸）用宿主自带 pnpm 执行，路径是
`<install>/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`。DSH 升级时若只搬了一部分
payload，该路径消失，GUI 只显示「失败」，没有任何指向安装树的线索 —— 本平面就是补这个盲区：
从 `dshRoot` 上溯到安装根，核对 payload 完整性、plugin-manager 操作日志的连续失败条纹、各 profile
是否有 `node_modules`、以及 `node_modules/.modules.yaml` 记的 pnpm 虚拟存储是否还在本 profile（换盘/换机会留下
`ERR_PNPM_UNEXPECTED_VIRTUAL_STORE`），并在本机存在完整副本（如 `DSH_HOME/dsh-runtimes/dsh-primary-runtime`、
`DSH_PRIMARY_RUNTIME`）时给出一条可回滚的目录联接修复。安装根可用 `overrides.hostInstallRoot`
显式指定，或设 `false` 关闭安装树平面（只关安装树，DSH_HOME 平面的日志条纹与 profile 检查照跑；
测试夹具用）。探针 profile（`adapt-*`/`tmp*`/`test*`/`probe*`/`fixture*`/含 `dumpcheck`/`snapshot`）与
`scanner` 的 active 口径一致跳过。自定义探针写在配置里即可扩展，无需改代码。

**在 v1.3 中，审查证据覆盖的全部 agent 内容**：profile 的 package.json 与 cordis.patch.yml、home 补丁、`prompt-inject.md`、`soul/{IDENTITY,SOUL,USER,MEMORY,RULES,DREAMS}.md`、`memories` 目录清单（只列目录名，不读取个人信息）、`AGENTS.md`/`CLAUDE.md`、`~/.dsh/plugins` 旧版插件清单、`.agent-presets` 的 preset.yml 与 agent.cordis.yml、技能库 SKILL.md 清单、运行期哨兵事件与最近故障、状态 JSON。送审前统一脱敏。

**自动确认边界**
- 机械 `low`（去 BOM、去重）与机械确定性止损（引用缺失包的补丁行、缺失脚本的 MCP 行、损坏技能/预设清单、悬空链接、从有效备份恢复）：`autoConfirmLow`/`autoConfirmContainment` 为真时自动确认执行。
- 机械软风险（`engines.dsh` 不含当前宿主）：显式确认。
- LLM 提出的修复：默认 `llm.autoConfirm:true`，`confidence ≥ llm.minConfidence` 时走策略自动确认并执行（整条链 audit→plan→confirm→execute 自动完成）；设 `llm.autoConfirm:false` 则回到逐条显式确认。`agent-repair` 另有硬护栏：只有 `.yml/.yaml/.json` 配置文件的 1~3 条小 `edits`（≤4000 字符）可自动确认；`prompt-inject.md`、soul、记忆、技能、预设等语义/人格文件与整文件 `content` 重写**永不自动确认**，必须 `autofix_confirm`（此护栏在 `llm.autoConfirm:true` 下同样生效）。

## 六、自动化触发

- 启动延迟 45s 首次 `auto()`；之后每 `intervalMinutes` 一次。
- `watch:true` 时监听：`profiles/*` 目录（`package.json`/`cordis.patch.yml`/`compatibility.json` 变化）、`profiles/*/node_modules`（安装/删除 bundle）、`DSH_HOME/cordis.patch.yml`、`DSH_HOME/.agent-presets`（递归）、`DSH_HOME/skills` 与 `~/.agents/skills`（递归，新增/删除/编辑技能即触发）。防抖 3s，运行中再触发会排队合并；不监听 `dsh-autofix` 自身状态目录（自写后另有 90s 回声屏蔽）。
- v1.6.2：watch 触发审计加「噪声过滤 + 最小间隔节流」——递归 watcher 跳过高频噪声文件（`.failures.json`、`*.log/*.tmp/*.lock/*.jsonl/*.pid`、`logs/`、`node_modules/` 子路径，另可用 `watchIgnore` 追加片段），并把 watch 触发的自动审计限制为最多每 `watchMinIntervalMinutes`（默认 10）分钟一次；间隔内的变更合并为一次延后审计（不丢弃），压住 DSH 自身高频写入（技能失败记录、会话缓存、日志）造成的审计风暴。`normalizeConfig` 新增 `watchMinIntervalMinutes`、`watchIgnore`。默认 LLM 预算上调为 4 次/小时、40 次/24h、150000/600000 token（硬闸逻辑不变）。
- 后台 `auto()` = 审查（含 LLM）→ 分析 → 策略确认 → 执行 → 复核；不满足策略的动作留在计划里等 `autofix_confirm`。
- v1.6：待确认计划不再无限累积——`plan()` 生成新计划时把超过 `planTtlHours`（默认 48 小时）且无已批准动作的旧 `awaiting_confirmation` 计划标为 `expired`（原文/历史保留；若问题仍在，下一次审查会重新生成新计划）；`autofix_confirm` 仅传 `reject` 时不再隐式默认批准全部动作（修复旧语义下 `{reject:[...]}` 会清空批准与拒绝集合的 bug），`all:false` 同样生效。

## 七、工具与 HTTP API

工具（7 个）：`autofix_audit({profile?, scope?, deep?, limit?})`（报告含 `health:{score,status}`：100 起扣，critical/high/medium/low 分别扣 30/14/6/2，运行期事件再扣至多 20；≥85 ok、≥60 warning、其余 critical）、`autofix_plan({auditId?, profile?, deep?})`、`autofix_preview({planId, maxChars?})`（v1.9 只读预览；返回 `ok/readOnly/planId/limits/totals/actions[]`，每项含 `previewable/kind/noop/summary/before/after/diff/addedLines/removedLines/diffTruncated/status`）、`autofix_confirm({planId, approve?, reject?, all?})`、`autofix_execute({planId, dryRun?})`、`autofix_rollback({planId, force?})`、`autofix_status({limit?})`。审计结果包含 `llm:{ok,provider,model,summary,health,findings,durationMs,usage,...}`，finding 带 `source` 与 `confidence`，计划动作带 `source`/`policyConfirmable`。

HTTP（9 条）：`GET /dsh-autofix/api/status`；`POST /dsh-autofix/api/{audit,plan,preview,confirm,execute,rollback,auto}`，POST 需请求头 `X-Dsh-Autofix: 1`（`preview` 只读但沿用同一 POST 头闸）；路由经宿主会话鉴权（未认证 401）。

## 八、状态、日志、备份

全部在 `DSH_HOME/dsh-autofix/`：`state.json`、`reports/<auditId>.json`（完整报告，含 LLM 与机械 findings）、`backups/<planId>/`、`logs/history.jsonl`、`.lock/`。

## 九、安装 / 测试 / 验证

- 源码目录：`C:\Users\33848\.deepseekharness\dsh-autofix`；本地开发可用 `install_bundle` 指向该目录安装。C 端 desktop 目前仍运行旧名 `@local/dsh-autofix` 的开发实例（独立于本仓库）；迁移到 `dsh-autofix` 时先卸旧再装新，避免工具名与 HTTP 路由冲突。
- 仓库：https://github.com/xyxcdg/dsh-autofix （public，main）
- U 盘便携安装：`E:\DSH\2-数据\.dsh\profiles\desktop\node_modules\dsh-autofix`，维护工具与安装脚本随盘在 `E:\DSH\4-维护工具\dsh-autofix\`。U 盘运行时需要以磁盘上实际存在的盘符为准（脚本用 `$PSScriptRoot` 推导，不写死盘符）。
- 语法检查：`npm run check`（等价逐文件 `node --check`）。
- 隔离夹具测试：`ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" test/run.mjs` —— 当前 **31/31 通过**（v1.9 仅把工具枚举断言由 6 个更新为 7 个，新增 autofix_preview；v1.6.0 新增：网关错误文本分类且不重试、失败退避持久化与状态暴露、预算快照/最早重试时间、运行期审计节流、reject-only 确认语义、陈旧计划过期；v1.5.0 新增省 token 断言：证据 24k 硬上限、重启后磁盘缓存命中零调用、变化块增量证据显著小于全量、真实 token 预算闸生效；v1.5 新增 agent-repair：整个 agent 范围的 LLM 代理修复、改前校验/改后执行/回滚、非法 edits 拒斥；v1.4 新增使用量跨重试累加、LLM 预算闸超限跳过但机械 findings 保留、默认边界断言）：机械/agent 平面、自动止损与回滚（含 Windows junction）、LLM 证据脱敏与发现合并、越权修复拒绝、LLM 修复确认边界（autoConfirm false/true）、LLM 失败降级、`createHostLlmCaller` 走 `agentDefaultModel` + `ctx.llm.stream`；v1.3 新增运行期聚合与健康分、宿主事件哨兵（agent/error、request-error waterfall 必须调用 next()、compaction 错误、tools/result 错误、忽略 autofix_* 防递归）、prompt-inject/soul/AGENTS/旧插件证据、真实 import 冒烟抓出 `does-not-exist.js` 断链。
- v1.9 只读预览自测：`node test/preview.mjs`（也可 `ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" test/preview.mjs`）—— 当前 **13/13 通过**：版本/清单一致性（1.9.0、7 工具/9 路由/9 capabilities）、unified diff 纯函数、14 条规则的预览与 `performAction` 真实落盘逐字节一致（strip-bom / dedupe-bundles / remove-bundle-ref / prune-compat-exemption / disable-patch-row 补丁与预设 / agent-repair / 三种 restore / quarantine / 三条链接规则）、不可预览降级、字符/行数预算截断、service/工具/HTTP 三层只读（state/计划/文件哈希前后一致）及执行后与预览 after SHA256 对齐、生产数据哈希前后一致；全程只用 `os.tmpdir()` 夹具并清空相关 env。
- v1.10 兼容豁免自愈：`engine-mismatch` 的修复由「remove-bundle-ref（停用插件）」改为 `add-compat-exemption`（给 compatibility.json 的 `name@version` 追加当前宿主版本，low + policyConfirmable，autoConfirmLow 下可自动确认；写前备份、可回滚，宿主重载后生效）；同时修正 cordis.patch.yml 的注入行名 —— bundle 内注入行必须写包名 `@local/dsh-autofix`，旧写法 `dsh-autofix` 在宿主 0.4.1-alpha.2 的解析表里查不到 → autofix 自身被跳过（工具面缺 `autofix_*`、HTTP 路由 404、状态不再更新）。本次即用这条规则修好 dsh-infinite-gen-5@1.7.0 在 0.4.1-alpha.2 下被跳过的问题（补 alpha.2 豁免）。
- 回滚：v1.9.0 修改的既有文件（package.json、plugin.capabilities.json、README.md、index.js、lib/util.js、lib/service.js、lib/tools.js、lib/http.js、lib/executors.js、test/run.mjs）均留有同名 `.bak-lpcf-r4-20261231` 原件备份；复制回原名即可回到 v1.8.0（新增的 lib/preview.js、test/preview.mjs 可直接删除）。
- 真实环境实测（v1.2）：宿主 `0.3.0-rc.4`，`autofix_audit` 调 agent 默认模型 `deepseek-account/deepseek-flash`，约 39s 返回 6 条 LLM findings（含上下文窗口/熔断转移/预设冲突等语义问题）+ 6 条机械证据；LLM 提出的越权修复被校验层拒绝，合法修复进入计划等待确认。

## 十、已知边界

- LLM 可给"审查结论 + 白名单修复建议 + `agent-repair` 代理修复（整个 agent 及其相关文件的文本编辑）"；边界仍在：路径限整个 agent 范围、凭据/二进制拒绝、JSON/YAML 可解析校验、确认后执行、备份+回滚。
- LLM 结论可能出错（有 confidence 与 evidence 供人工/策略判断）；`llm.autoConfirm` 默认 true 会按策略自动确认并执行置信度达标的小范围修复，`agent-repair` 的自动执行受上节硬护栏限制，全部动作先备份可回滚（设 `llm.autoConfirm:false` 可退回逐条确认）。
- 机械层只看磁盘静态证据，看不到运行中的 Loader 树与真实 import 失败（需要更强的运行期自愈可配合社区 `dsh-plugin-doctor` 等）。
- `deep:true` 的语法检查只做 `node --check`，不解析 ESM 导入链；入口最多 40 个、单个 10s 超时。
- 多进程同写用目录锁互斥；进程崩溃留下的锁 2 分钟后可回收。
- `autofix_preview` 是只读预测而非执行：仅按当前磁盘与规则模拟 after 内容，不调用 preflight、不校验 YAML 解析/宿主 pnpm 可执行性等运行期条件；链接/目录联接类动作只给结构说明（无文本 diff）；单文件超过 2MB、二进制文本或未知规则只把该动作标 `previewable:false` 并给原因。
