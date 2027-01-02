# Changelog

## 0.24.0

### Added

- **11 个内置供应商支持各自自定义 API 地址**：新增 `xingchiBaseUrl`、`chatflowsaiBaseUrl`、`omniaiBaseUrl`、`apifuliBaseUrl`、`apikeyCasaBaseUrl`、`qingxiangBaseUrl`、`openmindsBaseUrl`、`agiBaseUrl`、`keyruoBaseUrl`、`pirtenBaseUrl`、`jarvisaiBaseUrl`。地址仅影响对应供应商的 API 请求（模型列表、请求转发、指纹同源判断等），缓存/会话种子按地址隔离；浏览器登录、签到与面板额度仍默认走官方面板。非法地址忽略并回退默认地址。

### Removed

- **移除旧的全局 `baseUrl` 选项**：不再作为星驰或任何供应商的地址覆盖项；星驰请改用 `xingchiBaseUrl`（`panelBaseUrl` 仍保留且仅作用于星驰）。Codex 续接脚本同步改为读取各站点的 `xxxBaseUrl` 轮次缓存。

## 0.23.0

### Removed

- **彻底移除 NewAPI / Sub2API 两个聚合网关供应商**：删除 `gateways.mjs`、`newapi-icon.mjs` 及其导出（`NewapiPlugin`、`Sub2apiPlugin`、`NewapiSite1`…`NewapiSite8`、`Sub2apiSite1`…`Sub2apiSite8`），同时移除 `sites` / `newapiSites` / `sub2apiSites` 选项、相关包描述/关键词与 README 网关聚合章节及对应测试。11 个内置站点供应商（含星驰合并卡片）保持不变；轻享AI 等站点自身的 Sub2API 风格签到与队列满 429 重试逻辑不受影响。

# Changelog

## 0.22.1

### Changed

- 插件在 Magpie 中的显示名称（`magpie.name`）改为 **`Welfare Gateways Plus`**（包名 ID `magpie-plugin-gateways-plus` 与各供应商 ID 均不变）。

## 0.22.0

### Added

- **KEY RUO 默认改用 Pirten 同款长会话限制（`preserveHistory` + `sessionContinuity` + `compactGuard`）**：KEY RUO 网关对大请求首字极慢（2026-12-29 实测：~1KB 5.8s、~80KB 21s、~680KB 150s 无任何字节；失败请求 plain ≈ 982KB / 约 27 万 token），原先按 85 条模型条目做有损打包，长历史和工具输出仍会把 ~1MB 请求原样发上游，触发 Magpie 路由组 60s `no first token` → 504，随后重试拖成 502。
  - `preserveHistory: true`：不做星驰式摘要打包、不按工具调用切批次、不在本地转走长会话（与 Pirten 一致）。
  - `sessionContinuity: true`：80 个可见模型轮触发无损 JSON 检查点折叠（保留最近 14 轮、用户原文不删、旧工具输出截为头尾各 400 字符、剥离归档内旧 `encrypted_content`）；会话别名每 90 次调用轮换；撞轮次/累计调用上限时应急折叠保留最近 4 轮并换别名静默重试；用尽后返回 503（`keyruo_turn_boundary` / `keyruo_call_boundary` / `keyruo_context_boundary`，不含「上限/额度/limit/quota」字样）供路由切换。
  - **折叠预算按站点生效**：KEY RUO 默认 `keyruoMaxInputTokens: 70000`（Pirten 保持 `pirtenMaxInputTokens: 170000`，可用 `pirtenMaxInputTokens` / `keyruoMaxInputTokens` 各自覆盖），折叠水位为预算的 72%；出站请求从 ~1MB 压到约 210–260KB。
  - `contextLimit` 声明为 `{ context: 150000, input: 150000, output: 128000 }`（Pirten 保持 200K），让客户端更早自动压缩。
  - `compactGuard: true`：KEY RUO 与 Pirten 一样不接受上下文压缩（`/responses/compact` 与 `compaction_trigger` 实测均 404 `Upstream request failed`）；网关中间件把压缩请求改道 `compactModel`，直达 loader 时本地返回 503 `keyruo_compaction_blocked`，`compactModel` 指回 `keyruo/…` 或 `pirten/…` 时本地 409。
  - 行为变化：KEY RUO 不再按 `packTriggerModelTurns: 85` 打包（`turnLimit: 105` 仅作上游上限与学习口径）；`pirtenQualityAssist` 等 Pirten 专属能力不受影响。
- 版本号按内容增量升到 `0.22.0`。

## 0.21.7

### Fixed

- **出站请求不再带 `prompt_cache_options`（修 Pirten / KEY RUO 全部请求 400）**：Codex 指纹塑形自 0.20.0 起会给缺省该字段的请求补 `{ "ttl": "30m" }`，而两家网关（Pirten `api.pirten.com`、KEY RUO `api.keyruo.com`）现在对该字段**任何取值**都回 400（Pirten：`上游未能完成请求`；KEY RUO：`Upstream request failed`），流式/非流式一致；去掉该字段后同样的请求立即 200。该字段只是缓存提示，现在一律删除（客户端自带也删），上游按默认 TTL 处理；`prompt_cache_key`、`session-id`/`thread-id`、`client_metadata`、`originator`/`version` 等其余指纹字段保持不变。
  - 复现证据（服务器实测，同一 key、同一 body）：带 `prompt_cache_options` → 400；去掉 → 200；只改 `ttl` 值（`30m` / `1h` / `{}`）都 400。

## 0.21.6

### Added

- **Pirten 通过率轻提醒（默认开启，`pirtenQualityAssist: false` 关闭）**：参考 `xingchi-turn-guard` 的核心轻提醒，仅作用于同源 Pirten 的出站 Responses 请求（Pirten 独立供应商与星驰合并卡片下 `metadata.site: "pirten"` 账号），不影响其他站点。
  - 触发条件：在无损折叠/归档之后的最终 `input` 上统计，当前原生模型段 `< 15` 或真实用户提问 `< 2` 时，将 `[Pirten 会话守护提醒]` 追加到出站 `instructions` 末尾；两者达标后自动停止追加、恢复原始 `instructions`（`originalText` 不含提醒，跨阈值不会被旧文本残留污染），已含提醒标记时幂等去重。
  - 真实提问口径：统计 `role: "user"` 条目时剥除 `<environment_context>`、`<system-reminder>`、`<subagent_notification>` 等注入包装，并额外排除插件自己的 `<pirten-continuation-checkpoint>` 检查点归档消息。
  - 文案与边界：采用精简版核心文案（不含参考项目中的 429/脱敏/图片公告长段）。子代理分支采用稳妥措辞（可向主代理提出具体问题、不伪造用户消息、完成分配模块正常汇报结束，不诱导为等回复而提前终止当前轮）。提醒只改当次出站 `instructions`，不写入 `input` 历史。

## 0.21.5

### Changed

- **Pirten 支持多代理子会话（对齐上游允许子代理的现行口径）**：
  - 移除 `dropUltra` 对 `multi_agent*`、`spawn_agent`、`spawn_subagent` 等子代理工具的剔除，模型列表保持不列 `ultra` 档位（保留 `max`/`persistent`），请求显式带 `reasoning.effort: "ultra"` 仍按现有规则归一为 `max` 发送。
  - **主/子会话独立分池**：依据 `client_metadata`、内嵌/HTTP `x-codex-turn-metadata` 的 `parent_session_id` / `parent_thread_id` / `forked_from_thread_id`（及 `x-magpie-subagent`）识别子代理会话；子代理在池 key 中追加自身 `thread_id`/`agent_thread_id` 维度，即使与父会话共享 `session-id` 头也各自分配、轮换独立会话别名，互不挤占（撞限强制轮换只作用于该子会话自身）。
  - **元数据与别名一致改写**：开启 `syncMetadata` 后，`applySessionAlias` 将 `client_metadata`（含 `conversation_id`/`agent_thread_id`/内嵌 `x-codex-turn-metadata`）、HTTP `x-codex-turn-metadata` 头、`session-id`/`thread-id`/`session_id`/`x-session-id` 头与 `prompt_cache_key` 统一到当前会话别名；Codex full 指纹的 `thread-id` 头同步等于会话别名。`parent_session_id`/`parent_thread_id`/`forked_from_thread_id` 优先改写为池内 `peek` 到的父会话当前活跃别名（只读查询不增计数），不在缓存时回退为稳定派生 UUID（不泄露原始父 ID）。`x-client-request-id` 仍保持逐逻辑请求唯一、重试不变；`instructions` 完全不改写、不注入任何提醒文案。

## 0.21.4

### Changed

- **星驰与 AGI 压缩触发同样提前到第 85 条模型输出条目**：为 `xingchi`（上游预设上限 100）和 `agi`（上游预设上限 105）补上 `packTriggerModelTurns: 85`，与 `0.21.2` 的 OmniAI、KEY RUO 对齐——累计模型输出条目 `>= 85` 即首次打包（默认量子 15 下归档 15 条、保留 70 条原生模型条目）。上游预设上限（100 / 105）与 `routeAwayLongSessions` 转走门槛保持不变，学到更紧预算时仍按 `min(85, 学习预算)` 触发。仅作用于带 `input` 的 Responses 请求，其他站点不变。

## 0.21.3

### Added

- **OpenMinds 默认开启按 token 预算的检查点折叠**：参考 `xingchi-turn-guard` 的安全余量（上游 32 万上下文，默认 26 万触发），仅作用于 OpenMinds 同源 Responses `input` 请求，默认 `openmindsTokenBudget: 260000`（限制 10万–30万），超预算后一次压到 72% 低水位并限制原生尾部模型轮 ≤ 40。`openminds.conversationLimits: false` 保持不变（不开启轮数学习/轮数打包/502 转走），可用 `openmindsTokenFold: false` 或 `openmindsTokenBudget: 0` 关闭。实现直接复用现有 `enforcePirtenTokenBudget`（新增可选 `estimate` 参数，默认参数不变故 Pirten 行为不变），保留用户原文、归档旧工具输出头尾摘录并剥离旧密文；`estimateContextBudgetTokens` 对 `encrypted_content` 按每条 256 token 折算避免密文高估。

## 0.21.2

### Changed

- **OmniAI 与 KEY RUO 压缩触发提前到第 85 条模型输出条目**：新增站点级 `packTriggerModelTurns`（这两站默认 `85`），`packResponsesHistory` 在累计模型输出条目 `>= 85` 时即首次打包（默认量子 `15` 下首次归档 15 条、保留 70 条原生条目，后续按 15 条步长阶梯前移）。上游预设上限（OmniAI 100、KEY RUO 105）与学习到的更紧预算仍作为安全预算生效；`presetTurnLimits: false` 时关闭该预设触发，仅按上游反馈学习压缩。其他站点压缩行为不变。

## 0.21.1

### Changed

- 插件在 Magpie 中的显示名称（`magpie.name`）由 11 个站点名的拼接改为 **`Gateways Plus`**（包名 ID `magpie-plugin-gateways-plus` 与各供应商 ID 均不变）。

## 0.21.0

### Added

- **11 个内置站点默认启用完整 Claude Code 线级指纹（`claudeFingerprint: "full"`）**：参考 `magpie-cli-identity`，对同源 `claude-*` 模型的 `/v1/messages` 与 `/v1/messages/count_tokens` POST 请求统一打 `claude-cli/<版本> (external, cli)` UA、`x-app: cli`、`anthropic-version`、动态排序的 `anthropic-beta`、Stainless 请求头与 `x-claude-code-session-id`；请求体构造带 `cch`（xxHash64）签名的 billing 块与 `You are Claude Code, Anthropic's official CLI for Claude.` 身份块（保留调用方 `system`）、固定会话日期的 `currentDate` reminder、符合 `{device_id, account_uuid, session_id}` 结构的 `metadata.user_id` 与 thinking 对应 `context_management`。设为 `claudeFingerprint: "off"` 可恢复旧的 UA 保留与补身份句策略。
- **鉴权与缓存安全**：full 模式在分组 key 选定后仅保留单一生效鉴权头（`x-api-key` 或 `Authorization: Bearer`），不发送 `oauth-2025-04-20` beta（除非显式 `claudeOAuthBetas: true`）；调用方已有 `cache_control` 断点时不额外加标记；显式 `stream: false` 保持非流式与 `accept: application/json`；`x-magpie-gw-session` 桥接头出站前剥离；`/v1/messages` 不做盲目连接重试避免重复计费；403 不降级其他客户端身份。
- **Claude Code 版本后台自动更新（`claudeAutoVersion: true`）**：新增 `claude-version.mjs`，基准 `2.1.354`，定时拉取 npm `@anthropic-ai/claude-code` 最新版并校验 8 个平台包版本精确一致后替换，落盘缓存 `claude-code-version.json`，失败保留旧版本；手动指定 `claudeVersion` 时锁定不刷新。
- NewAPI / Sub2API 聚合网关（`gateways.mjs`）不在 Claude 指纹覆盖范围，保持原样透传。

## 0.20.0

### Added

- **11 个内置站点默认启用完整 Codex CLI 线级指纹（`codexFingerprint: "full"`）**：参考 `magpie-cli-identity`，对同源 `gpt-*` / `codex-*` 的 `/responses` 请求统一打 `user-agent`（基准 `0.180.0`）/`version`/`originator`、`session-id`/`thread-id`/`x-client-request-id`/`x-codex-*` 全套请求头；请求体删除 `temperature`/`top_p`、`max_output_tokens`/`max_completion_tokens`（及 `previous_response_id`/`user`/`safety_identifier`），`prompt_cache_key` 与会话对齐，`prompt_cache_options` 有则透传、无则补 `{ "ttl": "30m" }`。显式非流式（方案 A）保持 `stream: false` 与 `accept: application/json`。`x-client-request-id` 每个逻辑请求不同 UUID、内部重试保持不变。设为 `codexFingerprint: "off"` 可恢复旧 UA 策略。
- **Codex 版本后台自动更新（`codexAutoVersion: true`）**：新增 `codex-version.mjs` 共享版本管理器，定时查询 npm `@openai/codex` 最新版并校验 6 个平台包版本一致（≥ `0.178.0`），落盘缓存 `codex-cli-version.json`，失败保留旧版本；手动指定 `codexVersion` 时锁定不刷新。
- 工具能力探测请求同步带 Codex 指纹与方案 A 非流式契约，探测缓存 key 按指纹模式隔离；内部桥接头 `x-magpie-gw-session` 仅按 providerID 作用于内置站点并在出站前剥离。
- NewAPI / Sub2API 聚合网关（`gateways.mjs`）指纹逻辑不变，保持透传。

## 0.19.1 (2026-12-29)

### Changed

- **npm 包名 ID 改为 `magpie-plugin-gateways-plus`**（版本 `0.19.1`），与官方原版 `magpie-plugin-gateways` 区分，安装与自动更新互不覆盖；供应商 id（`pirten` 等）保持不变，与原版二选一使用。
- **Pirten 模型请求改走 `https://api.pirten.com/v1`**：`free.pirten.com` 禁止国内 IP 请求模型；`SITES.pirten.baseUrl` 改为 `https://api.pirten.com/v1`，`config` 的 `api`、`loader` 的 `baseURL`、模型列表 `/v1/models` 与 `/v1/usage` 均走新网关。`api.pirten.com` 仅提供 `/v1/*` 接口（无 `/login` 页面和 `/api/v1/*` 面板），因此浏览器登录页、`/api/v1/*` 面板鉴权/key 管理与账号额度查询仍走 `free.pirten.com`（`panelSite`）。

## 0.19.0 (2026-12-26)

### Fixed

- **修复 Pirten 第三种硬上限「当前会话上下文已接近 250K 上限」导致 400 及 key 被误休息 15 分钟的问题**：无损 JSON 折叠原先只在 80 模型轮触发且不减少 token 数，大工具输出会话在达到 80 轮前输入就涨到约 245K（缓存+新增）触发上游 400；上游文案含「上限」又被 Magpie 误判为「额度用尽」让 key 休息 15 分钟。
  - 新增 `enforcePirtenTokenBudget` 高低水位 token 预算保护（选项 `pirtenMaxInputTokens` 默认 `170000`，目标水位 72%）：超过水位即折入有界检查点（`user` 原文全部保留、归档工具输出截取头尾各 400 字符、剥离归档旧 `encrypted_content` 与内联 base64、原生尾部模型轮上限 40 轮），未超高水位不改写且归档行字节稳定。
  - 识别 250K 上下文上限报错后自动收紧该会话本地预算（2 小时学习缓存）、进一步缩减归档体积并换新会话别名静默重试最多 2 次；仍失败返回 503 `pirten_context_boundary`（不含 `上限`/`额度`/`limit`/`quota`），不再触发 Magpie `failQuota` 休息 key。
  - Pirten 模型声明的 `context` / `input` 上限从 `250000` 调低到 `200000`，让客户端更早触发自身自动压缩（压缩请求由中间件改道 `compactModel` 执行）。


## 0.18.0 (2026-12-26)

### Added

- **Pirten 双上限长会话续跑 `sessionContinuity`（默认开启，Pirten 专属）**：
  - 针对 `本会话累计调用已达 N 次上限`（400/429/SSE `response.failed`）：新增 `SessionAliasPool` 会话别名轮换（`session_id`/`x-session-id`/`prompt_cache_key` 及已有会话头同步替换，**不改动原始历史与工具记录**），每 90 次请求主动轮换一次；撞限时零输出换别名静默重试最多 2 次，并发撞限去重共用同一新别名。
  - 针对 `当前会话已达 N 轮上限`（400，上游按历史轨迹关联）：新增无损 JSON 检查点折叠（`pirten-continuity.mjs`），80 个可见模型轮触发、固定步长折叠 66 轮、保留最近 14 个原生模型轮，旧历史以 JSONL 原文记录无损写入检查点（不摘要、不截断，仅剥离归档旧 `encrypted_content` 并提取图片/文件为附件索引），固定步长保证相邻轮检查点字节级不变以命中前缀缓存。若上游仍报轮次上限，再做一次保留最近 4 轮的应急折叠重试。
  - 重试均失败时返回干净的 HTTP 503（`pirten_call_boundary` / `pirten_turn_boundary`，文案避开配额关键词）供 Magpie 路由切换下一账号/成员，而不是把上游 400/429 交给路由导致不换号或直接休息 15 分钟。绕过中间件直达 loader 的压缩请求兜底状态码同样改为 503 `pirten_compaction_blocked`。
  - 设置 `sessionContinuity: false` 可关闭续跑恢复纯原样透传。

### Fixed

- **修复全局 `preserveHistory: true` 误关星驰/AGI/KEY RUO 历史打包的问题**：Magpie 会把 `package.json.magpie.options` 默认值物化进插件全局 `options`，此前非 Pirten 站点在 `preserveHistory: true` 下会被连带关闭 `historyPacking` 与 `routeAwayLongSessions`。现在 `preserveHistory` 与 `sessionContinuity` 严格按站点配置作用域生效，并从 `package.json.magpie.options` 移除这两项全局默认键（可手动添加覆盖）。


## 0.17.0 (2026-12-26)

### Added

- **Pirten 压缩请求改道（`compactModel`，默认 `qingxiang/gpt-6.1-sol`）**：通过 `magpie.middleware` 注册网关中间件（`pirten-compact.middleware.mjs`），在选供应商前把发往 Pirten 的压缩请求改写 `model` 改道到 `compactModel`（`provider/model`），由 Magpie 用备用供应商账号执行。支持通过插件选项修改备用模型；非法或指回 `pirten/` 的 `compactModel` 在本地 409 拒绝；设为 `"passthrough"` 可显式放行。严格区分新的压缩请求与历史回放中的旧 `type: "compaction"` 结果项，避免压缩后的普通对话被误改道。
- **loader 兜底拦截与检查点展开**：绕过中间件直达 Pirten loader 的压缩请求默认本地返回 400 `pirten_compaction_blocked`（不发上游）；压缩完成后的普通对话里若含 `type: "compaction"` 检查点项，自动展开为纯文本用户消息发给 Pirten。
- **Codex 交接钩子支持直连 Pirten**：新增 `--direct-pirten` 参数与选项 `codexHandoffDirectPirten`（默认关闭）；开启后允许模型为 `gpt-6.3-astra` 且 `session_meta.model_provider` 非 `magpie`（如直连 `free.pirten.com` 的 `OpenAI` provider）的会话触发 78 轮 / 180K tokens 交接，并按原 `modelProvider` 创建新线程。新增 `examples/codex-handoff-pirten-direct.hooks.json` 示例。

### Changed

- **Pirten 模型上下文声明改为官方 250K 上限**：`limit` 设为 `{ context: 250000, input: 250000, output: 128000 }`（config 与 models 钩子均生效），不再沿用 1,050,000 通用窗口。
- **Pirten 不再提供 `ultra` 档位并过滤子代理工具**：`variants` 去掉 `ultra`（保留 `max` 与 `persistent`），请求中的 `reasoning.effort: "ultra"` 降为 `max`（`dropUltra`），并从 `tools` 中移除常见多代理/子代理工具定义，避免 Codex `ultra` 派生子代理触发 Pirten 禁子代理规则。
- `preserveHistory` 与 `compactModel` 加入 `package.json.magpie.options` 编辑器默认值。


## 0.16.0 (2026-12-26)

### Changed

- **Pirten 默认改为保留原始会话（`preserveHistory: true`）**：不再默认提前打包历史、不再默认每 20 次工具调用切执行批次或轮换 `prompt_cache_key`/`session-id` 等标识，也不预拦截长会话转 502。上游报「会话累计调用已达 N 次上限」（含「当前会话」「单个会话」，429 或 400）或「会话已达 N 轮上限」时原样返回，不重排重试。
  - 原因：Pirten 按会话长度与真实工具使用考核账号通过率；早期把工具调用折叠成摘要文本和自动拆分会话的方案（上游已于提交 `811b5be` 移除）会丢失原始用户/工具结构，且让模型难以在上下文里准确自数已完成轮数，不利于「同一会话内连续完成 15~100 轮助手回复（含工具调用）」这类要求与通过率。
  - `batchSwitching` 改为所有站点默认关闭、独立 `batchSwitching: true` 显式开启（不再依赖 `historyPacking`）；Pirten 想恢复打包可将 `preserveHistory` 设为 `false`。

### Added

- 新增 Pirten 通过率暂停保护：上游 HTTP 403 报「通过率过低…暂停 API 调用」时，在本地按凭据缓存该 403 响应 2 分钟，冷却内直接返回本地副本、不再打上游（防宿主重连反复触发）；原响应仍原样返回给 Magpie。
- Pirten 的 `gpt-6.3-astra` 支持并保留 `ultra` 与 `persistent` 推理档位（`preserveUltra`），不再把 `ultra` 改写成 `max`；其他站点保持原规则。
- 轮次解析补充「当前会话累计调用已达 N 次上限」「单个会话累计调用已达 N 次上限」及「N 次调用上限」数字提取，并明确不误判「账号每日累计调用已达 N 次上限」「每分钟 N 轮上限」和普通 429 限流。

### Fixed

- 修复 `test/browser-isolation.test.mjs` 在 Windows 上因默认 5s 超时失败的问题（显式测试超时 30s，并给 `taskkill` 加 `windowsHide`）。


## 0.15.0 (2026-12-25)

### Added

- 新增 Pirten（`free.pirten.com`）独立供应商（`PirtenPlugin`）：无签到活动，接入 Sub2API 面板登录、API key、额度与模型列表；预设 80 轮模型上限。
- Codex 自动续接支持上下文阈值：从转录 `token_count` 读取 `last_token_usage` 与 `model_context_window`；Pirten 在 78 个用户回合或 180K tokens 时触发交接，原有站点仍按观察上限减 5 轮。
- Pirten 默认启用执行批次切换：每约 20 次工具调用把出站 `input` 改写为带批次编号的任务摘要 + 最近 10 对原生工具调用/返回，并确定性轮换 `prompt_cache_key`、`session-id`、`thread-id`、`x-client-request-id` 等会话标识；其他站点可用 `batchSwitching: true` 开启。
- 轮次解析新增“本会话累计调用已达 N 次上限”（`metric: "call"`）与“当前会话已达 N 轮上限”，命中后强制推进到下一执行批次重试一次。

### Changed

- 登录命令提示与网页令牌标签改为按供应商生成（`magpie plugin login <provider> 3`、过期提示使用实际供应商 id）；Xingchi API key 方式也补齐 prompts 与 authorize，与其他供应商一致。
- README、package 元数据与测试站点矩阵更新为 11 个固定供应商。


## 0.14.0 (2026-12-23)

### Added

- 新增 NewAPI / One API 聚合供应商（`NewapiPlugin` 与 `NewapiSite1`…`NewapiSite8`）：Base URL + API key 账号池、`/v1/models` 模型目录与推理档位、可选 System access token 读取钱包余额/订阅/每日签到（`/api/user/self`、`/api/subscription/*`、`/api/user/checkin`）。
- 新增 Sub2API 聚合供应商（`Sub2apiPlugin` 与 `Sub2apiSite1`…`Sub2apiSite8`）：`/v1/models` 模型目录、`/v1/usage` 套餐/配额限制/钱包余额、GPT/Codex 官方客户端身份与会话头兼容。
- 两类网关都支持 `sites` 选项：配置站点 id/名称/地址/模型过滤后，每个站点成为独立 provider（每类最多 8 个 slot），未配置时聚合到默认 `newapi` / `sub2api` 供应商；账号可跨 key、跨站点组成同一模型池由 Magpie 路由。
- `sites` 支持 `kind`（`newapi` 默认 / `sub2api`）与按类型分开放的 `newapiSites` / `sub2apiSites`，避免同一条目被多类 slot 误取。不同地址的网关各显示一行独立供应商；同一地址的多个账号合并到同一个 provider（重复条目忽略并提示），在该 provider 下再次登录即可。
- NewAPI provider 使用 New API 官方图标（`newapi-icon.mjs` 内嵌 SVG data URI），不再沿用插件的 Sub2API 图标。
- 新增 `test/gateways.test.mjs`（21 项）覆盖模型目录、登录校验、额度映射、NewAPI 签到、slot 站点、loader 凭据隔离、Codex 身份头与 NewAPI 图标。

## 0.13.1 (2026-12-19)

### Fixed

- 原 fork 的 issue/PR #2：所有钱包制站点（不止星驰）都构造带 `amount` / `limit` 的「额度」窗口（已用 = 累计消费，总量 = 余额 + 累计消费），避免非星驰站点被 magpie 判为「剩余额度未知」。
- 参考 PR #1 补齐面板 key 生命周期保护：主 key 从面板消失或被禁用时标记 `primaryKeyInvalid`、保留仍可用的分组 key，并在 loader 拒绝回落到失效主 key（503 `primary_key_unavailable`，`X-Magpie-Sign-In: kept/expired`）；usage 跳过网关读取并继续显示面板数据与 `signIn` 状态。
- 分组清单 / key 清单读取失败或结构异常时不再当作空账号清空路由，保留上次分组路由与模型映射，也不回落主 key。
- 未收录模型只采用上游明确给出的 token 限制字段，不再虚构 128000/32768 上下文/输出限制；`max_tokens` 不当作上下文窗口。
- 旧版 OpenCode UA（`< 2.4`）自动替换为默认 `opencode/2.5.0`，新增 `codex` UA 预设；缓冲流保留 `started` 状态，避免已有输出的流被当作零输出重试。

## 0.13.0 (2026-12-19)

### Changed

- npm 包名与 GitHub 仓库更名为 `magpie-plugin-gateways`（原 `magpie-plugin-xingchi`），并在 GitHub 仓库打上 `magpie-plugin` topic，以便 Magpie 将其作为仓库插件列出。

### Fixed

- AGI 改为启用对话轮次限制，并设置 105 个模型轮数的预设（上游实际提示“当前会话模型已回复 105 轮，达到上限”）：此前 AGI 被当作不限轮数站点，不压缩历史、也不学习轮次反馈，长会话会直接撞上游上限。现在与 KEY RUO 同口径提前打包、从 `invalid_request_error` 消息识别轮数并路由区分。
- GPT/Codex 模型（所有 `gpt-*` 与 `codex-*`，不再只限 `gpt-6.3-astra`）的 Responses 请求和工具能力探测统一使用当前 Codex CLI 身份：入站 UA 为 `codex_cli_rs/<版本>` 且不低于 `0.178.0` 时原样保留，否则改用 `codex_cli_rs/0.178.0`。此前 GPT-6.2 Sol 等模型仍以默认 `opencode/2.5.0` 发出，被星驰回 403「本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试」。这些路径不再回退成 OpenCode。
- ChatflowsAI / OmniAI 的 Sub2API `gateway_queue_full` 429（`Too many pending requests, please retry later`）改为零输出短退避重试：同一账号等待 1.5s / 3s / 5s 后重试（最多 3 次），重试用尽或已输出内容时原样返回 429 交给路由组；普通 429 限流不重试。
- 区分直连星驰与经 Magpie 转换的 Chat 请求，补充 `chat_completions_disabled` 的排障步骤（#19）。
- JSON 和 SSE 客户端拒绝共用文案识别，明确禁止无头批处理时不冒充其他客户端重试；被包装成 503 的未分组 key、专属余额不足和模型不可用错误不再触发瞬时故障恢复。
- 归档边界的对齐粒度从 5 条改成 15 条（新增 `repackQuantum` 选项，默认 15，上限为预算的 1/4）。真实 Claude Code 每轮约新增 3 个模型条目，5 条粒度下对齐点 1~2 轮就会被跨过，归档仍几乎每轮变化；实测 12 轮（每轮 +3 条）不同归档数从 12 降到 5。
- 归档不再每轮变化：模型预算的归档边界按 5 条对齐，连续 5 轮落在同一位置、归档字节完全相同（220→224 轮实测归档长度固定 17748 字符），只在跨过对齐位置时整体前移；重复的「当前请求」从归档之前移到归档与附件之后，不再让这条每轮必变的文本把上游前缀缓存在第二段就打断（issue #16）。
- 历史打包只在真正达到轮次上限时才做：此前提前 5 个位置就打包，此后每轮都重新打包，`input` 开头每轮变化导致上游前缀缓存永久失效（issue #11 / #16）。打包后保留 95 条原生调用，到下一次触顶前前缀保持不变。
- 默认 UA 从 `opencode/2.4.5` 提到 `opencode/2.5.0`：上游 2026-12-14 起拉黑这条固定 UA，白名单和版本号都满足仍回 403「仅支持最新交互式官方编程客户端」，导致所有走默认 UA 的模型请求失败；同一请求只换 `opencode/2.5.0`、`deepseek-harness/0.4.4` 或 `Cursor/1.0.3` 即返回 200。
- Responses 历史封装只排除已归档顶层 reasoning 的 `encrypted_content`，减少失去协议用途的密文文本输入；可见摘要、其他字段、用户及工具原文保持完整，近期原生推理密文与工具依赖保持不变。
- 两种旧归档格式在预算未知、轮数以内及再次封装时均能清理旧密文，保留重复请求段、附件编号与容器元数据；输入对象及本地会话保持不变。
- API key 自动 provisioning 和真实工具能力探测默认关闭；探测缓存持久化，跳过专属余额和高倍率分组。
- 无桌面浏览器时提供网页令牌登录指引。

### Compatibility

- 历史归档修复无需迁移；`historyPacking: false` 仍保持全部历史原样。新增的 key provisioning 与能力探测选项默认关闭。
- 封装仍受模型上下文容量约束；本修复处理归档密文带来的额外文本占用。

### Tests

- 新增 24 项单元及 loader 回归和 1 项探针离线契约，覆盖 JSON/SSE、字符串/二进制请求、限轮重试、缓存预封装、旧格式清理、附件、幂等及业务字段保护。
- 新增显式启用、有调用预算的合成真实接口探针 `probes/history-reasoning.mjs`，使用方法见 README。
