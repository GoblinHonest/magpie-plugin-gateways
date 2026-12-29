// Codex CLI wire fingerprint (headers + Responses body shaping) for the
// built-in site providers. Pure functions: callers pass explicit seeds and
// request ids so retries stay deterministic and unit tests never need network.

import { createHash, randomUUID } from "node:crypto"

export const CODEX_ORIGINATOR = "codex_cli_rs"
export const CODEX_BUILTIN_VERSION = "0.180.0"
export const CODEX_MIN_VERSION = "0.178.0"
export const CODEX_DEFAULT_OS_LABEL = "Mac OS 26.5.2"
export const CODEX_DEFAULT_ARCH = "arm64"
export const CODEX_DEFAULT_TERMINAL = "Apple_Terminal/455"

// Internal header used only to bridge Magpie's sessionID into loader.fetch.
// Stripped before any outbound request leaves the plugin.
export const CODEX_SESSION_BRIDGE_HEADER = "x-magpie-gw-session"

export function isValidCodexVersion(value) {
  const text = typeof value === "string" ? value.trim() : ""
  if (!/^\d+\.\d+\.\d+$/.test(text)) return false
  return text.split(".").every(part => Number(part) < 1e9)
}

export function compareCodexVersions(a, b) {
  const x = String(a).split(".").map(Number)
  const y = String(b).split(".").map(Number)
  for (let index = 0; index < 3; index++) {
    if ((x[index] || 0) !== (y[index] || 0)) return (x[index] || 0) - (y[index] || 0)
  }
  return 0
}

export function uuidFromSeed(seed) {
  const bytes = createHash("sha256").update(`codex-fingerprint-uuid|${String(seed)}`, "utf8").digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map(part => typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "")
    .filter(Boolean)
    .join("\n")
}

// Fallback session seed when neither Magpie's session bridge nor explicit
// session headers / prompt_cache_key are available.
export function sessionSeedFromBody(input) {
  try {
    const body = typeof input === "string" ? JSON.parse(input) : input
    if (!body || typeof body !== "object") return "default"
    if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) return body.prompt_cache_key.trim()
    if (body.metadata?.user_id) {
      const raw = String(body.metadata.user_id)
      try {
        const parsed = JSON.parse(raw)
        if (parsed?.session_id) return String(parsed.session_id)
      } catch {}
      return raw
    }
    const items = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : null
    if (items) {
      const first = items.find(item => item?.role === "user") || items[0]
      if (first) return createHash("sha256").update(JSON.stringify(first)).digest("hex").slice(0, 32)
    }
    if (typeof body.input === "string" && body.input) {
      return createHash("sha256").update(body.input).digest("hex").slice(0, 32)
    }
  } catch {}
  return "default"
}

// Codex-shaped Responses body.
// - Deletes temperature / top_p and max_output_tokens / max_completion_tokens
//   (real Codex CLI's ResponsesApiRequest has none of these fields).
// - Drops prompt_cache_options outright: the gateway behind Pirten and KEY RUO
//   answers 400 "上游未能完成请求" / "Upstream request failed" for any value
//   ({ttl:"30m"}, {ttl:"1h"} and {} all fail, stream or not), and the field is
//   only a cache hint, so upstream defaults are used instead.
// - Plan A streaming: explicit stream:false stays non-streaming; otherwise true.
export function shapeCodexBody(input, opts = {}) {
  const body = typeof input === "string" ? JSON.parse(input) : structuredClone(input)
  const existingCacheKey = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key.trim() : ""
  const sessionSeed = opts.sessionSeed || existingCacheKey || sessionSeedFromBody(body)
  const sessionId = opts.sessionId || uuidFromSeed(`codex-session|${sessionSeed}`)
  const threadId = opts.threadId || uuidFromSeed(`codex-thread|${sessionSeed}`)
  const requestId = opts.requestId || randomUUID()

  delete body.previous_response_id
  delete body.user
  delete body.safety_identifier
  if (opts.dropMaxTokens !== false) {
    delete body.max_output_tokens
    delete body.max_completion_tokens
  }
  if (opts.dropSampling !== false) {
    delete body.temperature
    delete body.top_p
  }

  if (body.service_tier === "fast") body.service_tier = "priority"
  if (body.service_tier !== "priority" && body.service_tier !== "ultrafast") delete body.service_tier

  if (typeof body.input === "string") {
    body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }]
  } else if (!Array.isArray(body.input)) {
    body.input = []
  }

  if (typeof body.instructions !== "string") {
    if (Array.isArray(body.instructions)) {
      const text = body.instructions.map(part => itemText(part) || (typeof part?.text === "string" ? part.text : "")).filter(Boolean).join("\n\n")
      body.instructions = text
    } else {
      body.instructions = ""
    }
  }

  body.store = false
  body.stream = opts.forceStream === true ? true : body.stream !== false
  if (body.tool_choice === undefined || body.tool_choice === null) body.tool_choice = "auto"
  body.prompt_cache_key = sessionId

  delete body.prompt_cache_options

  const installationId = opts.installationId || uuidFromSeed(`codex-install|${opts.identitySeed || sessionSeed}`)
  const clientMetadata = body.client_metadata && typeof body.client_metadata === "object" && !Array.isArray(body.client_metadata)
    ? { ...body.client_metadata }
    : {}
  if (typeof clientMetadata["x-codex-installation-id"] !== "string" || !clientMetadata["x-codex-installation-id"].trim()) {
    clientMetadata["x-codex-installation-id"] = installationId
  }
  clientMetadata["x-codex-window-id"] = `${sessionId}:0`
  body.client_metadata = clientMetadata

  const model = String(body.model || opts.model || "")
  return {
    body,
    bodyString: JSON.stringify(body),
    meta: {
      sessionId,
      threadId,
      requestId,
      installationId: clientMetadata["x-codex-installation-id"],
      model,
      serviceTier: body.service_tier || "",
      stream: body.stream !== false,
    },
  }
}

// Applies Codex CLI headers onto a mutable/copy Headers object. Auth headers
// are left to the caller's gateway routing (Authorization or x-api-key).
export function applyCodexHeaders(headersLike, meta, opts = {}) {
  const headers = headersLike && typeof headersLike.set === "function" ? headersLike : new Headers(headersLike)
  headers.delete(CODEX_SESSION_BRIDGE_HEADER)
  // Body was re-serialized: never forward a stale caller-supplied length.
  headers.delete("content-length")

  const version = opts.version || CODEX_BUILTIN_VERSION
  const originator = opts.originator || CODEX_ORIGINATOR
  const osLabel = opts.osLabel || CODEX_DEFAULT_OS_LABEL
  const arch = opts.arch || CODEX_DEFAULT_ARCH
  const terminal = opts.terminal || CODEX_DEFAULT_TERMINAL
  const windowId = `${meta.sessionId}:0`

  headers.set("content-type", "application/json")
  headers.set("accept", meta.stream === false ? "application/json" : "text/event-stream")
  headers.set("originator", originator)
  headers.set("user-agent", `${originator}/${version} (${osLabel}; ${arch}) ${terminal}`)
  headers.set("version", version)
  headers.set("session-id", meta.sessionId)
  headers.set("thread-id", meta.threadId)
  if (headers.has("session_id")) headers.set("session_id", meta.sessionId)
  if (headers.has("x-session-id")) headers.set("x-session-id", meta.sessionId)
  headers.set("x-client-request-id", meta.requestId)
  headers.set("x-codex-window-id", windowId)
  if (meta.model) {
    headers.set("x-codex-routing-hint", `model=${meta.model}${meta.serviceTier ? `;tier=${meta.serviceTier}` : ""}`)
  } else {
    headers.delete("x-codex-routing-hint")
  }
  if (opts.accountId) headers.set("chatgpt-account-id", String(opts.accountId))
  return headers
}
