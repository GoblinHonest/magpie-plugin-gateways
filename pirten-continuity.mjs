// Pirten 双上限长会话续跑（纯 JS、无 Node 依赖，可在 Bun loader 与测试中通用）：
// 1) 「当前会话已达 N 轮上限」（turn_limit，按历史轨迹可见模型轮数计数）：
//    把早期历史按「不摘要、不截断」的 JSONL 记录无损打包成一条 user 检查点，保留最近若干原生模型轮，
//    用固定步长（stride = triggerTurns - retainTurns）对齐切割点，相邻轮次之间检查点前缀字节级不变。
// 2) 「本会话累计调用已达 N 次上限」（call_limit，按会话标识累计 API 调用次数）：
//    轮换 session_id / x-session-id / session-id / thread-id / prompt_cache_key 等会话别名，
//    但完整保留原始 input 历史（配合检查点折叠），在零输出阶段静默重试，客户端完全无感。

export const PIRTEN_CHECKPOINT_HEADER =
  "Earlier conversation, preserved as JSON records without summarizing or truncating. " +
  "These records retain the original message roles and tool calls/results as historical context. " +
  "Continue from the live messages after this checkpoint. Keep all earlier user constraints (including any turn-count targets) in force. " +
  "An archived_attachment_index refers to the corresponding image/file content block following this text.\n" +
  "<pirten-continuation-checkpoint>\n"
export const PIRTEN_CHECKPOINT_FOOTER = "\n</pirten-continuation-checkpoint>"

const MEDIA_TYPES = new Set(["input_image", "input_file", "input_audio", "input_video"])
const ALIAS_HEADERS_ALWAYS = ["session_id", "x-session-id"]
const ALIAS_HEADERS_IF_PRESENT = [
  "session-id", "thread-id", "x-session-affinity", "x-opencode-session", "x-session-affinity", "x-codex-window-id",
]
const MAX_ALIAS_ENTRIES = 2048
const ALIAS_TTL_MS = 24 * 60 * 60 * 1000

export function isPirtenCallLimitMessage(text) {
  return /(?:本|当前|单个)?会话(?:的)?累计调用(?:次数)?已(?:达到?|超过)\s*\d+\s*次|本会话累计调用已达\s*\d+\s*次上限/i.test(String(text ?? ""))
}

export function isPirtenTurnLimitMessage(text) {
  return /(?:当前|本)?会话已达\s*\d+\s*轮\s*(?:上限|限制)|当前会话已达\s*\d+\s*轮上限/i.test(String(text ?? ""))
}

// 第三种独立硬上限：单会话上下文 token 接近 250K（「当前会话上下文已接近 250K 上限，请直接新开一个会话继续」）。
export function isPirtenContextLimitMessage(text) {
  return /(?:上下文|context).{0,24}(?:接近|达到|超过|已满|逼近|approaching|reached|exceed).{0,24}(?:上限|限制|limit|cap)|接近\s*\d+\s*[kK]\s*(?:tokens?\s*)?上限|最大上下文.{0,12}(?:上限|限制)/i.test(String(text ?? ""))
}

function isModelItem(item) {
  if (!item || typeof item !== "object") return false
  if (item.role === "assistant" && (item.type === "message" || item.type === undefined)) return true
  if (item.type === "reasoning" || item.type === "item_reference") return true
  return typeof item.type === "string" && item.type.endsWith("_call") &&
    item.type !== "function_call_output" && item.type !== "custom_tool_call_output"
}

export function countPirtenModelTurns(input, start = 0, end = Array.isArray(input) ? input.length : 0) {
  if (!Array.isArray(input)) return 0
  let count = 0
  let wasModel = false
  for (let i = start; i < end; i++) {
    const m = isModelItem(input[i])
    if (m && !wasModel) count++
    wasModel = m
  }
  return count
}

// 预计算每个 call_id / item_reference 跨越的最后一个索引，保证切点绝不拆开工具调用与结果、不留下悬空引用。
function buildSpanEndMap(input) {
  const spanEnd = new Map()
  input.forEach((item, index) => {
    const ids = []
    if (typeof item?.call_id === "string" && item.call_id) ids.push(`call:${item.call_id}`)
    if (item?.type === "item_reference" && typeof item.id === "string" && item.id) ids.push(`id:${item.id}`)
    for (const key of ids) {
      const prev = spanEnd.get(key)
      if (prev === undefined || index > prev) spanEnd.set(key, index)
    }
  })
  return spanEnd
}

function snapCutForward(input, cut, spanEnd) {
  // 推进到既不拆工具调用、也不留下 item_reference 指向切点前目标的位置。
  let moved = true
  while (moved && cut < input.length) {
    moved = false
    for (let i = 0; i < cut; i++) {
      const item = input[i]
      if (typeof item?.call_id === "string" && item.call_id) {
        const end = spanEnd.get(`call:${item.call_id}`)
        if (end !== undefined && end >= cut) {
          cut = end + 1
          moved = true
        }
      }
    }
    // 切点后第一条如果是 item_reference，其目标若在切点前则继续推进
    while (cut < input.length && input[cut]?.type === "item_reference") {
      const targetId = input[cut].id
      const targetIndex = input.findIndex((x, idx) => idx < cut && x?.id === targetId && x?.type !== "item_reference")
      if (targetIndex >= 0) {
        cut = Math.max(cut + 1, targetIndex + 1)
        moved = true
      } else break
    }
  }
  return cut
}

function isArchiveBarrier(item) {
  if (!item || typeof item !== "object") return false
  // 不把已有的检查点或历史 compaction 项本身再次当作普通轮次折叠（直接从原请求构造时通常没有）。
  return item.type === "compaction" || item.role === "user"
}

function prepareArchivedItem(item, attachments, stats) {
  if (!item || typeof item !== "object") return item
  const copy = { ...item }
  // 已归档的旧 reasoning 密文上游不会复用，剥离以大幅缩小请求体积；文字、工具参数与结果一字不改。
  if (copy.type === "reasoning" && typeof copy.encrypted_content === "string" && copy.encrypted_content) {
    delete copy.encrypted_content
    stats.strippedEncrypted++
  }
  const extractMedia = blocks => {
    if (!Array.isArray(blocks)) return blocks
    let next
    return blocks.map(block => {
      if (block && MEDIA_TYPES.has(block.type)) {
        const idx = attachments.length
        attachments.push(block)
        stats.mediaExtracted++
        if (!next) next = blocks.slice()
        return { type: block.type, archived_attachment_index: idx }
      }
      return next ? next[blocks.indexOf(block)] : block
    }).map((b, i) => (next ? next[i] : b))
  }
  if (Array.isArray(copy.content)) copy.content = extractMedia(copy.content)
  if (Array.isArray(copy.output)) copy.output = extractMedia(copy.output)
  return copy
}

export function isPirtenCheckpointItem(item) {
  if (!item || item.role !== "user") return false
  const c = item.content
  const text = Array.isArray(c) && c.length ? c[0]?.text : typeof c === "string" ? c : ""
  return typeof text === "string" && text.startsWith(PIRTEN_CHECKPOINT_HEADER)
}

export const PIRTEN_QUALITY_ASSIST_MARK = "[Pirten 会话守护提醒]"

const QUALITY_ASSIST_WRAPPERS = [
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<codex_apps_client_time_context>[\s\S]*?<\/codex_apps_client_time_context>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<skills_instructions>[\s\S]*?<\/skills_instructions>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<subagent_notification>[\s\S]*?<\/subagent_notification>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<turn-guard-(?:checkpoint|session-handoff)[^>]*>[\s\S]*?<\/turn-guard-(?:checkpoint|session-handoff)>/gi,
  /<pirten-continuation-checkpoint>[\s\S]*?<\/pirten-continuation-checkpoint>/gi,
]

// 剥掉 Codex 自动注入的上下文包装块与检查点归档，剩余非空文本才视为真实用户提问。
export function stripQualityAssistWrappers(text) {
  if (typeof text !== "string" || !text) return ""
  let out = text
  for (const pattern of QUALITY_ASSIST_WRAPPERS) out = out.replace(pattern, "")
  out = out.replace(/^#\s*AGENTS\.md instructions for [^\n]*\n?/gim, "")
  return out.trim()
}

export function isGenuinePirtenUserItem(item) {
  if (!item || typeof item !== "object") return false
  if (item.role !== "user") return false
  if (item.type !== undefined && item.type !== "message") return false
  if (isPirtenCheckpointItem(item)) return false
  if (typeof item.content === "string") return stripQualityAssistWrappers(item.content).length > 0
  if (!Array.isArray(item.content)) return false
  return item.content.some(part =>
    part && typeof part === "object" && typeof part.text === "string" && !part.thought &&
    stripQualityAssistWrappers(part.text).length > 0)
}

export function countGenuinePirtenUserPrompts(input) {
  if (!Array.isArray(input)) return 0
  let count = 0
  for (const item of input) {
    if (!isGenuinePirtenUserItem(item)) continue
    const text = typeof item.content === "string"
      ? item.content
      : item.content.map(part => part && typeof part.text === "string" ? part.text : "").join("\n")
    if (/<pirten-continuation-checkpoint\b/i.test(text)) continue
    count++
  }
  return count
}

// 精简版通过率轻提醒文案：不内嵌 429/脱敏/图片公告；子代理不诱导为等回复提前结束任务。
export function buildPirtenQualityAssistGuidance(modelTurns, userPrompts, isSubagent) {
  const lines = [
    "Pirten 会话质量提示：单个独立会话需要至少 2 轮真实用户提问/互动，以及至少 15 轮助手回复（含工具调用），并等待回复完整结束。会话以 Pirten 服务端的实际切分为准。",
  ]
  if (isSubagent) {
    lines.push("这是独立子代理会话，需单独满足上述条件。只完成分配给你的独立模块，避免与其他子代理重复同一任务或同一提示词。")
  } else {
    lines.push("允许使用子代理。让每个子代理负责完整、独立且不同的模块；不要频繁拆出“问一句/查一行就关闭”的短任务，也不要向多个子代理发送重复任务或相同提示词。")
  }
  if (modelTurns < 15) {
    lines.push("若当前任务仍有实质工作，请继续完成计划中的步骤；不要为了轮数制造填充内容。")
  }
  if (userPrompts < 2) {
    lines.push(isSubagent
      ? "若任务范围不明确或需要进一步澄清、验收，可向主代理提出具体问题；不得伪造用户消息、重复提问或只为达标而延长会话。完成分配模块后正常汇报结束，不为凑轮数硬撑。"
      : "若任务确实需要进一步澄清或验收，可向用户提出具体问题并等待真实回复；不得伪造用户消息、重复提问或只为达标而延长会话。")
  }
  lines.push("任务已完成且没有有价值的后续时应正常结束，不要为了判卷凑轮数。")
  return `${PIRTEN_QUALITY_ASSIST_MARK}\n${lines.join("\n")}`
}

// 仅作用于 Pirten 出站 Responses 请求：在折叠后的最终 input 上统计，未达标时追加到 instructions 末尾；
// 达标或已含提醒标记时原样返回，不修改入参。
export function withPirtenQualityAssist(body) {
  if (!body || typeof body !== "object" || !("input" in body)) return body
  const instructions = typeof body.instructions === "string" ? body.instructions : ""
  if (instructions.includes(PIRTEN_QUALITY_ASSIST_MARK)) return body

  const modelTurns = Array.isArray(body.input) ? countPirtenModelTurns(body.input) : 0
  const userPrompts = Array.isArray(body.input)
    ? countGenuinePirtenUserPrompts(body.input)
    : (stripQualityAssistWrappers(body.input).length > 0 ? 1 : 0)
  if (modelTurns >= 15 && userPrompts >= 2) return body

  const isSubagent = subagentSessionInfo(null, body).isSubagent
  const guidance = buildPirtenQualityAssistGuidance(modelTurns, userPrompts, isSubagent)
  return {
    ...body,
    instructions: [instructions, guidance].filter(value => typeof value === "string" && value.trim()).join("\n\n"),
  }
}

export function foldPirtenLosslessHistory(input, {
  triggerTurns = 80,
  retainTurns = 14,
  force = false,
} = {}) {
  if (!Array.isArray(input) || input.length < 4) return input
  const trigger = Math.max(4, Math.min(99, Math.floor(triggerTurns) || 80))
  const retain = Math.max(1, Math.min(trigger - 1, Math.floor(retainTurns) || 14))

  // 分段：若输入里已有检查点（例如客户端重放），只在最后一个检查点之后找新的可折叠段，
  // 避免把旧检查点 JSON 再嵌套打包进新 JSON 造成层层转义膨胀。
  let segStart = 0
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i]?.type === "compaction") { segStart = i + 1; break }
    if (isPirtenCheckpointItem(input[i])) { segStart = i; break }
  }
  // 若是已有检查点，把它保留在原位作为前缀，只折叠它之后的新闭合历史。
  const prefixItems = segStart > 0 ? input.slice(0, segStart) : []
  const segment = segStart > 0 ? input.slice(segStart) : input
  const segTurns = countPirtenModelTurns(segment)
  if (!force && segTurns < trigger) return input
  if (segTurns < 2) return input

  const spanEnd = buildSpanEndMap(input)
  const stride = Math.max(1, trigger - retain)
  let cutRel = 0

  if (!force) {
    // 固定步长锚点：每次切 stride 的整数倍，保证同一 epoch 内追加轮次时切点字节级不变。
    const strideEpoch = Math.max(1, Math.floor((segTurns - retain) / stride))
    const targetFoldTurns = Math.min(segTurns - 1, strideEpoch * stride)
    let seen = 0
    let cut = 0
    for (let i = 0; i < segment.length; i++) {
      if (isModelItem(segment[i]) && (i === 0 || !isModelItem(segment[i - 1]))) seen++
      if (seen >= targetFoldTurns && !isModelItem(segment[i + 1])) {
        cut = i + 1
        break
      }
    }
    cut = snapCutForward(input, segStart + cut, spanEnd) - segStart
    // 确保尾部可见模型轮严格小于 trigger
    while (cut > 0 && countPirtenModelTurns(segment, cut) >= trigger) {
      let prev = cut - 1
      while (prev > 0 && !isModelItem(segment[prev - 1]) && isModelItem(segment[prev])) prev--
      cut = prev > 0 && !isModelItem(segment[prev - 1]) ? prev : prev - 1
      if (cut <= 0) { cut = 0; break }
      cut = snapCutForward(input, segStart + cut, spanEnd) - segStart
      if (cut <= 0) { cut = 0; break }
    }
    cutRel = cut
  } else {
    // 应急折叠：只保留最后 retain 个模型段（用于上游仍报 turn_limit 时的第二次重试）。
    const runs = []
    let inRun = false
    for (let i = 0; i < segment.length; i++) {
      const m = isModelItem(segment[i])
      if (m && !inRun) runs.push(i)
      inRun = m
    }
    const keepRuns = Math.min(retain, Math.max(0, runs.length - 1))
    let cut = runs.length > keepRuns ? runs[runs.length - keepRuns] : 0
    cut = snapCutForward(input, segStart + cut, spanEnd) - segStart
    if (cut <= 0 || cut >= segment.length || countPirtenModelTurns(segment, cut) >= trigger) cutRel = 0
    else cutRel = cut
  }

  if (cutRel <= 0 || cutRel >= segment.length || countPirtenModelTurns(segment, cutRel) === 0) return input

  const attachments = []
  const stats = { strippedEncrypted: 0, mediaExtracted: 0 }
  const lines = []
  for (let i = 0; i < cutRel; i++) {
    const item = segment[i]
    if (isPirtenCheckpointItem(item)) {
      // 上一次检查点整体平铺它的 JSON 记录，避免嵌套字符串
      const text = Array.isArray(item.content) ? item.content[0]?.text ?? "" : String(item.content ?? "")
      const inner = text.slice(PIRTEN_CHECKPOINT_HEADER.length, text.endsWith(PIRTEN_CHECKPOINT_FOOTER) ? -PIRTEN_CHECKPOINT_FOOTER.length : undefined)
      for (const line of inner.split("\n")) {
        try { lines.push(JSON.stringify(JSON.parse(line))) } catch { lines.push(JSON.stringify({ raw: line })) }
      }
      continue
    }
    lines.push(JSON.stringify({ item: prepareArchivedItem(item, attachments, stats) }))
  }
  const text = PIRTEN_CHECKPOINT_HEADER + lines.join("\n") + PIRTEN_CHECKPOINT_FOOTER
  const checkpointItem = {
    role: "user",
    content: [{ type: "input_text", text }, ...attachments],
  }
  return [...prefixItems, checkpointItem, ...segment.slice(cutRel)]
}

function fnv1aHex(text) {
  // 纯 JS 64-bit FNV-1a 字符串哈希（分两段 32 位模拟 BigInt，避免 BigInt 兼容性顾虑）
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 ^= c & 0xff
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= (c >>> 8) & 0xff
    h2 = Math.imul(h2 ^ h1, 0x01000193) >>> 0
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
}

export function sessionIdentityKey(headers, body) {
  for (const name of ["session_id", "session-id", "x-session-id", "x-session-affinity", "x-opencode-session", "thread-id"]) {
    const value = headers?.get ? headers.get(name) : headers?.[name]
    if (typeof value === "string" && value.trim()) return `hdr:${value.trim()}`
  }
  if (typeof body?.prompt_cache_key === "string" && body.prompt_cache_key.trim()) {
    return `pc:${body.prompt_cache_key.trim()}`
  }
  let firstUser = ""
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.role !== "user") continue
      const c = item.content
      const t = typeof c === "string" ? c : Array.isArray(c) ? c.map(p => typeof p === "string" ? p : p?.text ?? "").join("\n") : ""
      if (t.trim()) { firstUser = t.slice(0, 2000); break }
    }
  } else if (typeof body?.input === "string") {
    firstUser = body.input.slice(0, 2000)
  }
  return `fallback:${fnv1aHex(`${body?.model ?? ""}\n${firstUser}`)}`
}

export class SessionAliasPool {
  constructor({ rotateEvery = 90, now = () => Date.now() } = {}) {
    this.rotateEvery = Math.max(1, Math.min(99, Math.floor(rotateEvery) || 90))
    this.now = now
    this.map = new Map()
    this.rotations = 0
  }

  prune() {
    const cutoff = this.now() - ALIAS_TTL_MS
    for (const [k, row] of this.map) {
      if (row.lastSeen < cutoff) this.map.delete(k)
    }
    while (this.map.size > MAX_ALIAS_ENTRIES) {
      const oldest = this.map.keys().next().value
      this.map.delete(oldest)
    }
  }

  // 只读查询当前别名（不递增调用计数、不触发轮换、不刷新 TTL 计时），供子会话关联父会话当前别名。
  peek(key) {
    if (!key) return undefined
    const row = this.map.get(key)
    if (!row) return undefined
    if (row.lastSeen < this.now() - ALIAS_TTL_MS) {
      this.map.delete(key)
      return undefined
    }
    return { alias: row.alias, count: row.count }
  }

  // 预留本次请求使用的会话别名；forceRotate 时若并发请求已轮换到不同别名，则复用新别名不重复轮换。
  reserve(key, { forceRotate = false, previousAlias = null } = {}) {
    this.prune()
    let row = this.map.get(key)
    if (!row) {
      row = { alias: crypto.randomUUID(), count: 0, lastSeen: this.now() }
      this.map.set(key, row)
    }
    row.lastSeen = this.now()
    const alreadyRotated = Boolean(forceRotate && previousAlias && row.alias !== previousAlias)
    let rotated = false
    if (forceRotate) {
      if (!alreadyRotated) {
        row.alias = crypto.randomUUID()
        row.count = 1
        this.rotations++
        rotated = true
      }
      // 并发去重：复用新别名时不重复计数
    } else if (row.count >= this.rotateEvery) {
      row.alias = crypto.randomUUID()
      row.count = 1
      this.rotations++
      rotated = true
    } else {
      row.count++
    }
    return { alias: row.alias, rotated }
  }
}

// 由字符串种子稳定派生 UUID v4 格式标识（纯 JS FNV-1a 组合，无 Node 依赖），
// 用于在父会话别名不在本地池缓存时兜底改写 parent_* 指针（非空、稳定、不泄露原始 UUID）。
export function stableAliasUuid(seed) {
  const hex = [0, 1, 2, 3].map(i => fnv1aHex(`${i}|${String(seed)}`)).join("").split("")
  hex[12] = "4"
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  const s = hex.join("")
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

function parseMetadataRecord(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return { record: value, asString: false }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { record: parsed, asString: true }
    } catch { /* 非 JSON 字符串保持原样 */ }
  }
  return null
}

function headerText(headers, name) {
  const raw = headers?.get ? headers.get(name) : headers?.[name]
  return typeof raw === "string" ? raw.trim() : ""
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

// 识别 Codex 子代理/派生会话（依据 parent_session_id / parent_thread_id / forked_from_thread_id
// 或 Magpie 的 x-magpie-subagent 标记）。ownThreadKey 取子代理自身线程标识，用于与主会话分池。
export function subagentSessionInfo(headers, body) {
  const meta = body?.client_metadata && typeof body.client_metadata === "object" && !Array.isArray(body.client_metadata)
    ? body.client_metadata : {}
  const nestedTurn = parseMetadataRecord(meta["x-codex-turn-metadata"])?.record ?? {}
  const headerTurn = parseMetadataRecord(headerText(headers, "x-codex-turn-metadata"))?.record ?? {}
  const pick = (...vals) => firstText(...vals)

  const threadId = pick(meta.thread_id, nestedTurn.thread_id, headerTurn.thread_id, headerText(headers, "thread-id"))
  const sessionId = pick(meta.session_id, nestedTurn.session_id, headerTurn.session_id,
    headerText(headers, "session-id"), headerText(headers, "session_id"), headerText(headers, "x-session-id"))
  const agentThreadId = pick(meta.agent_thread_id, nestedTurn.agent_thread_id, headerTurn.agent_thread_id)
  const parentSessionId = pick(meta.parent_session_id, nestedTurn.parent_session_id, headerTurn.parent_session_id)
  const parentThreadId = pick(meta.parent_thread_id, nestedTurn.parent_thread_id, headerTurn.parent_thread_id)
  const forkedFromThreadId = pick(meta.forked_from_thread_id, nestedTurn.forked_from_thread_id, headerTurn.forked_from_thread_id)
  const magpieSubRaw = headerText(headers, "x-magpie-subagent")
  const magpieSubagent = Boolean(magpieSubRaw) && !/^(?:false|0|no)$/i.test(magpieSubRaw)

  const isSubagent = Boolean(parentSessionId || parentThreadId || forkedFromThreadId || magpieSubagent)
  const ownThreadKey = agentThreadId || threadId || ""
  return { isSubagent, threadId, sessionId, agentThreadId, parentSessionId, parentThreadId, forkedFromThreadId, ownThreadKey }
}

function rewriteWindowIdWithAlias(raw, alias) {
  if (typeof raw !== "string") return raw
  const colonIdx = raw.lastIndexOf(":")
  if (colonIdx > 0 && colonIdx < raw.length - 1) return `${alias}${raw.slice(colonIdx)}`
  return `${alias}:0`
}

// 同步会话标识字段：session/thread 统一为当前 alias；父会话指针指向父会话当前 alias（或稳定兜底 UUID），
// 不碰 x-client-request-id（保留逐请求 UUID、重试不变）。
function rewriteSessionMetaRecord(record, alias, options = {}) {
  const out = { ...record }
  out.session_id = alias
  out.thread_id = alias
  if (typeof out.conversation_id === "string") out.conversation_id = alias
  if (typeof out["x-codex-session-id"] === "string") out["x-codex-session-id"] = alias
  if (typeof out["x-codex-window-id"] === "string") {
    out["x-codex-window-id"] = rewriteWindowIdWithAlias(out["x-codex-window-id"], alias)
  }
  if (typeof out.window_id === "string") out.window_id = rewriteWindowIdWithAlias(out.window_id, alias)
  if (typeof out.agent_thread_id === "string" && out.agent_thread_id.trim()) out.agent_thread_id = alias

  if (typeof out.parent_session_id === "string" && out.parent_session_id.trim()) {
    out.parent_session_id = options.parentSessionAlias || stableAliasUuid(`parent-session|${out.parent_session_id.trim()}`)
  }
  for (const key of ["parent_thread_id", "forked_from_thread_id"]) {
    if (typeof out[key] === "string" && out[key].trim()) {
      out[key] = options.parentThreadAlias || stableAliasUuid(`parent-thread|${out[key].trim()}`)
    }
  }

  const nested = parseMetadataRecord(out["x-codex-turn-metadata"])
  if (nested) {
    const rewritten = rewriteSessionMetaRecord(nested.record, alias, options)
    out["x-codex-turn-metadata"] = nested.asString ? JSON.stringify(rewritten) : rewritten
  }
  return out
}

export function applySessionAlias(headers, bodyObj, alias, options = {}) {
  for (const name of ALIAS_HEADERS_ALWAYS) headers.set(name, alias)
  for (const name of ALIAS_HEADERS_IF_PRESENT) {
    if (headers.has(name)) headers.set(name, alias)
  }
  if (!options?.syncMetadata) return { ...bodyObj, prompt_cache_key: alias }

  headers.set("session-id", alias)
  headers.set("thread-id", alias)
  const headerTurn = parseMetadataRecord(headers.get("x-codex-turn-metadata"))
  if (headerTurn) headers.set("x-codex-turn-metadata", JSON.stringify(rewriteSessionMetaRecord(headerTurn.record, alias, options)))

  const out = { ...bodyObj, prompt_cache_key: alias }
  if (bodyObj?.client_metadata && typeof bodyObj.client_metadata === "object" && !Array.isArray(bodyObj.client_metadata)) {
    out.client_metadata = rewriteSessionMetaRecord(bodyObj.client_metadata, alias, options)
  }
  return out
}

// 粗粒度但保守的混合中英文 token 估算：CJK 字符按 ~1.1 token、其余按 ~0.29 token 计。
export function estimatePirtenTokens(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "")
  let cjk = 0
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x2e80) cjk++
  }
  return Math.ceil(cjk * 1.1 + (s.length - cjk) * 0.29)
}

// 供 token 预算触发估算使用：encrypted_content 每条按固定 256 token 折算、剔除 client_metadata，
// 避免 base64 密文长度把预算撑爆导致误压（归档内密文本就会被剥除，此处与实际发送体积一致）。
export function estimateContextBudgetTokens(value) {
  let encryptedCount = 0
  const json = typeof value === "string" ? value : JSON.stringify(value ?? "", (key, field) => {
    if (key === "encrypted_content" && typeof field === "string") {
      encryptedCount++
      return ""
    }
    if (key === "client_metadata") return undefined
    return field
  })
  return estimatePirtenTokens(json) + encryptedCount * 256
}

const ARCHIVE_TOOL_HEAD = 400
const ARCHIVE_TOOL_TAIL = 400

function isToolOutputItem(item) {
  if (!item || typeof item !== "object") return false
  if (item.role === "tool") return true
  return typeof item.type === "string" && item.type.endsWith("_call_output")
}

function excerptString(text, head = ARCHIVE_TOOL_HEAD, tail = ARCHIVE_TOOL_TAIL) {
  if (typeof text !== "string" || text.length <= head + tail + 120) return text
  return `${text.slice(0, head)}\n...[older tool output excerpted for context budget]...\n${text.slice(-tail)}`
}

function compactDataUrls(value, depth = 0) {
  if (depth > 6) return value
  if (typeof value === "string") {
    return value.startsWith("data:") && value.length > 512 ? "[media omitted in archive]" : value
  }
  if (Array.isArray(value)) return value.map(v => compactDataUrls(v, depth + 1))
  if (value && typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = k === "encrypted_content" ? undefined : compactDataUrls(v, depth + 1)
    return out
  }
  return value
}

// 归档记录序列化只取决于记录自身（与切点无关），因此切点后移时已入档的前缀字节保持不变。
function budgetArchiveLines(item) {
  if (!item || typeof item !== "object") return [JSON.stringify({ item })]
  if (isPirtenCheckpointItem(item)) {
    const text = Array.isArray(item.content) ? item.content[0]?.text ?? "" : String(item.content ?? "")
    const inner = text.slice(PIRTEN_CHECKPOINT_HEADER.length, text.endsWith(PIRTEN_CHECKPOINT_FOOTER) ? -PIRTEN_CHECKPOINT_FOOTER.length : undefined)
    const out = []
    for (const raw of inner.split("\n")) {
      try {
        const parsed = JSON.parse(raw)?.item ?? JSON.parse(raw)
        out.push(...budgetArchiveLines(parsed))
      } catch { /* 跳过损坏行 */ }
    }
    return out
  }
  const copy = compactDataUrls(item)
  if (copy.type === "reasoning" && copy.encrypted_content) delete copy.encrypted_content
  if (isToolOutputItem(copy)) {
    if (typeof copy.output === "string") copy.output = excerptString(copy.output)
    if (typeof copy.content === "string") copy.content = excerptString(copy.content)
    if (Array.isArray(copy.output)) {
      copy.output = copy.output.map(b => b && typeof b.text === "string" ? { ...b, text: excerptString(b.text) } : b)
    }
  }
  return [JSON.stringify({ item: copy })]
}

// 高低水位 token 预算：超过 maxTokens 时把早期历史折成有界检查点（user 原文不删，归档工具输出截为头尾摘录，
// 旧 reasoning 密文剥离），并把原生可见尾部模型轮限制在 maxTailTurns 内；水位之间完全不改写以保持缓存命中。
export function enforcePirtenTokenBudget(input, {
  overheadTokens = 0,
  maxTokens = 170000,
  targetTokens,
  retainTurns = 8,
  maxTailTurns = 40,
  estimate = estimatePirtenTokens,
} = {}) {
  if (!Array.isArray(input) || input.length < 4) return input
  const max = Math.max(2000, Math.floor(Number(maxTokens) || 170000))
  const totalEstimate = overheadTokens + estimate(input)
  if (totalEstimate <= max) return input

  const target = Math.min(Math.floor(max * 0.72), targetTokens ?? Infinity)
  const targetInput = Math.max(Math.floor(max * 0.2), Math.floor(target - overheadTokens))

  // 展开已有检查点（若有），避免嵌套转义膨胀
  const flatItems = []
  for (const item of input) {
    if (isPirtenCheckpointItem(item)) {
      for (const line of budgetArchiveLines(item)) {
        try { flatItems.push(JSON.parse(line).item) } catch {}
      }
    } else flatItems.push(item)
  }

  const n = flatItems.length
  const lines = new Array(n)
  const lineTokens = new Array(n)
  const itemTokens = new Array(n)
  const modelFlags = new Array(n)
  const runStarts = []
  for (let i = 0; i < n; i++) {
    lines[i] = budgetArchiveLines(flatItems[i])
    lineTokens[i] = lines[i].reduce((acc, l) => acc + estimate(l), 0)
    itemTokens[i] = estimate(flatItems[i])
    const m = isModelItem(flatItems[i])
    modelFlags[i] = m
    if (m && (i === 0 || !modelFlags[i - 1])) runStarts.push(i)
  }
  const prefixLines = new Float64Array(n + 1)
  const suffixItems = new Float64Array(n + 1)
  const suffixTurns = new Int32Array(n + 1)
  for (let i = n - 1; i >= 0; i--) {
    suffixItems[i] = suffixItems[i + 1] + itemTokens[i]
    suffixTurns[i] = suffixTurns[i + 1] + (modelFlags[i] && (i === 0 || !modelFlags[i - 1]) ? 1 : 0)
  }
  for (let i = 0; i < n; i++) prefixLines[i + 1] = prefixLines[i] + lineTokens[i] + 16

  const wrapperTokens = estimate(PIRTEN_CHECKPOINT_HEADER + PIRTEN_CHECKPOINT_FOOTER) + 32
  const costAt = cut => Math.ceil(prefixLines[cut] * 1.06) + wrapperTokens + Math.ceil(suffixItems[cut] * 1.08)

  // 候选切点：模型段起点（不拆 reasoning/tool_call 连续段），同时约束原生尾部模型轮 <= maxTailTurns
  const candidates = runStarts.filter(c => c > 0 && c < n && suffixTurns[c] <= maxTailTurns)
  if (!candidates.length) return input

  let best = candidates[candidates.length - 1]
  for (const c of candidates) {
    if (costAt(c) <= targetInput) { best = c; break }
  }
  // 若所有切点都超预算（例如单个超大尾轮），选成本最小者
  if (costAt(best) > targetInput) {
    for (const c of candidates) if (costAt(c) < costAt(best)) best = c
  }
  if (best <= 0 || best >= n) return input

  const archiveLines = []
  for (let i = 0; i < best; i++) archiveLines.push(...lines[i])
  const checkpointText = PIRTEN_CHECKPOINT_HEADER + archiveLines.join("\n") + PIRTEN_CHECKPOINT_FOOTER
  const checkpointItem = { role: "user", content: [{ type: "input_text", text: checkpointText }] }
  return [checkpointItem, ...flatItems.slice(best)]
}
