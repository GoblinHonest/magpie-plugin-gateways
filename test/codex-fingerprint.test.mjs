import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  AGIPlugin, ApikeyCasaPlugin, ApifuliPlugin, ChatflowsAIPlugin, JarvisAIPlugin,
  KeyRuoPlugin, OmniAIPlugin, OpenMindsPlugin, PirtenPlugin, QingxiangPlugin,
  XingchiPlugin, _internal,
} from "../index.mjs"
import { SITES } from "../sites.mjs"
import {
  CODEX_SESSION_BRIDGE_HEADER, applyCodexHeaders, shapeCodexBody,
} from "../codex-fingerprint.mjs"
import {
  CodexVersionManager, parseCodexNpmRelease,
} from "../codex-version.mjs"
import { SessionAliasPool } from "../pirten-continuity.mjs"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const BASE = SITES.xingchi.baseUrl

function fakeRelease(version = "0.181.2") {
  const targets = [
    "darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64",
  ]
  return {
    name: "@openai/codex",
    version,
    optionalDependencies: Object.fromEntries(targets.map(target => [
      `@openai/codex-${target}`, `npm:@openai/codex@${version}-${target}`,
    ])),
  }
}

async function withMockFetch(impl, run) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try { await run() } finally { globalThis.fetch = original }
}

function parseSentBody(init) {
  return JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
}

test("Codex body 指纹：删采样与输出上限字段、请求带的 prompt_cache_options 一律删除", () => {
  const first = shapeCodexBody({
    model: "gpt-6.1-sol",
    input: "hello",
    stream: true,
    store: true,
    previous_response_id: "resp_1",
    temperature: 0.4,
    top_p: 0.9,
    max_output_tokens: 4096,
    max_completion_tokens: 2048,
    user: "user-a",
    safety_identifier: "safety",
    service_tier: "fast",
    client_metadata: { "x-codex-turn-metadata": "{\"turn\":2}" },
  }, { sessionSeed: "seed-1", requestId: "req-fixed", identitySeed: "install-seed" })

  expect(first.body.prompt_cache_options).toBeUndefined()
  expect(first.body.temperature).toBeUndefined()
  expect(first.body.top_p).toBeUndefined()
  expect(first.body.max_output_tokens).toBeUndefined()
  expect(first.body.max_completion_tokens).toBeUndefined()
  expect(first.body.previous_response_id).toBeUndefined()
  expect(first.body.user).toBeUndefined()
  expect(first.body.safety_identifier).toBeUndefined()
  expect(first.body.service_tier).toBe("priority")
  expect(first.body.store).toBe(false)
  expect(first.body.stream).toBe(true)
  expect(first.body.tool_choice).toBe("auto")
  expect(first.body.instructions).toBe("")
  expect(Array.isArray(first.body.input)).toBe(true)
  expect(first.body.prompt_cache_key).toBe(first.meta.sessionId)
  expect(first.meta.sessionId).toMatch(UUID)
  expect(first.meta.threadId).toMatch(UUID)
  expect(first.meta.threadId).not.toBe(first.meta.sessionId)
  expect(first.body.client_metadata["x-codex-turn-metadata"]).toBe("{\"turn\":2}")
  expect(first.body.client_metadata["x-codex-window-id"]).toBe(`${first.meta.sessionId}:0`)
  expect(first.body.client_metadata["x-codex-installation-id"]).toBe(first.meta.installationId)

  // 同种子确定性：跨轮/跨重试派生相同 session/thread，requestId 由调用方给什么用什么。
  const again = shapeCodexBody(first.body, { sessionSeed: "seed-1", requestId: "req-other", identitySeed: "install-seed" })
  expect(again.meta.sessionId).toBe(first.meta.sessionId)
  expect(again.meta.threadId).toBe(first.meta.threadId)
  expect(again.meta.requestId).toBe("req-other")

  const keepOptions = shapeCodexBody({
    model: "gpt-6.1-sol", input: [], stream: false, prompt_cache_options: { ttl: "12h" },
    tool_choice: "none", service_tier: "flex",
  }, { sessionSeed: "seed-2" })
  expect(keepOptions.body.prompt_cache_options).toBeUndefined()
  expect(keepOptions.body.stream).toBe(false)
  expect(keepOptions.body.tool_choice).toBe("none")
  expect(keepOptions.body.service_tier).toBeUndefined()
})

test("Codex 头指纹：originator/UA/version 同源、会话与路由头完整、桥接头剥离", () => {
  const shaped = shapeCodexBody({ model: "gpt-6.3-astra", input: "hi", stream: false }, {
    sessionSeed: "seed-h", requestId: "request-uuid-1", identitySeed: "inst",
  })
  const headers = applyCodexHeaders({
    "content-length": "123",
    [CODEX_SESSION_BRIDGE_HEADER]: "internal-session",
    authorization: "Bearer sk-test",
  }, shaped.meta, { version: "0.181.5" })

  expect(headers.get("originator")).toBe("codex_cli_rs")
  expect(headers.get("version")).toBe("0.181.5")
  expect(headers.get("user-agent")).toBe("codex_cli_rs/0.181.5 (Mac OS 26.5.2; arm64) Apple_Terminal/455")
  expect(headers.get("accept")).toBe("application/json")
  expect(headers.get("session-id")).toBe(shaped.meta.sessionId)
  expect(headers.get("thread-id")).toBe(shaped.meta.threadId)
  expect(headers.get("x-client-request-id")).toBe("request-uuid-1")
  expect(headers.get("x-codex-window-id")).toBe(`${shaped.meta.sessionId}:0`)
  expect(headers.get("x-codex-routing-hint")).toBe("model=gpt-6.3-astra")
  expect(headers.get("chatgpt-account-id")).toBeNull()
  expect(headers.get(CODEX_SESSION_BRIDGE_HEADER)).toBeNull()
  expect(headers.get("content-length")).toBeNull()
  expect(headers.get("authorization")).toBe("Bearer sk-test")

  const withTier = shapeCodexBody({ model: "gpt-6.3-astra", input: "hi", stream: true, service_tier: "priority" }, { sessionSeed: "s" })
  const h2 = applyCodexHeaders({}, withTier.meta, { version: "0.181.5", accountId: "acct-1" })
  expect(h2.get("accept")).toBe("text/event-stream")
  expect(h2.get("x-codex-routing-hint")).toBe("model=gpt-6.3-astra;tier=priority")
  expect(h2.get("chatgpt-account-id")).toBe("acct-1")
})

const BUILTIN_CASES = [
  [XingchiPlugin, SITES.xingchi, "xingchi"],
  [ChatflowsAIPlugin, SITES.chatflowsai, "chatflowsai"],
  [OmniAIPlugin, SITES.omniai, "omniai"],
  [ApifuliPlugin, SITES.apifuli, "apifuli"],
  [ApikeyCasaPlugin, SITES["apikeyCasa"], "apikey-casa"],
  [QingxiangPlugin, SITES.qingxiang, "qingxiang"],
  [OpenMindsPlugin, SITES.openminds, "openminds"],
  [AGIPlugin, SITES.agi, "agi"],
  [KeyRuoPlugin, SITES.keyruo, "keyruo"],
  [PirtenPlugin, SITES.pirten, "pirten"],
  [JarvisAIPlugin, SITES.jarvisai, "jarvisai"],
]

test("11 个内置站点供应商的 GPT/Codex /responses 请求默认打完整 Codex 指纹", async () => {
  for (const [factory, site, providerId] of BUILTIN_CASES) {
    const sent = []
    await withMockFetch(async (url, init) => {
      sent.push({ url: String(url), headers: new Headers(init.headers), body: parseSentBody(init) })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await factory({ client: {} }, { codexVersion: "0.180.0" })
      const loader = await plugin.auth.loader(async () => ({ type: "api", key: `sk-${providerId}` }))
      const bridgeHeaders = {}
      await plugin["chat.headers"](
        { message: { model: { providerID: providerId } }, sessionID: `session-${providerId}` },
        { headers: bridgeHeaders },
      )
      expect(bridgeHeaders[CODEX_SESSION_BRIDGE_HEADER]).toBe(`session-${providerId}`)

      const res = await loader.fetch(`${site.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", ...bridgeHeaders },
        body: JSON.stringify({
          model: "gpt-6.1-sol", input: "ping", temperature: 0.3, max_output_tokens: 64, stream: true,
        }),
      })
      expect(res.status).toBe(200)
    })

    expect(sent).toHaveLength(1)
    const { headers, body } = sent[0]
    expect(headers.get("originator")).toBe("codex_cli_rs")
    expect(headers.get("version")).toBe("0.180.0")
    expect(headers.get("user-agent")).toBe("codex_cli_rs/0.180.0 (Mac OS 26.5.2; arm64) Apple_Terminal/455")
    expect(headers.get("accept")).toBe("text/event-stream")
    expect(headers.get("session-id")).toBe(body.prompt_cache_key)
    expect(headers.get("thread-id")).toMatch(UUID)
    expect(headers.get("x-client-request-id")).toMatch(UUID)
    expect(headers.get("x-codex-window-id")).toBe(`${body.prompt_cache_key}:0`)
    expect(headers.get(CODEX_SESSION_BRIDGE_HEADER)).toBeNull()
    expect(body.prompt_cache_options).toBeUndefined()
    expect(body.max_output_tokens).toBeUndefined()
    expect(body.temperature).toBeUndefined()
    expect(body.store).toBe(false)
  }
})

test("Pirten / KEY RUO 出站请求即使客户端带了 prompt_cache_options 也删掉（上游对该字段一律 400）", async () => {
  for (const [factory, site, providerId] of [
    [PirtenPlugin, SITES.pirten, "pirten"],
    [KeyRuoPlugin, SITES.keyruo, "keyruo"],
  ]) {
    const sent = []
    await withMockFetch(async (url, init) => {
      sent.push({ url: String(url), body: parseSentBody(init) })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await factory({ client: {} }, { codexVersion: "0.180.0" })
      const loader = await plugin.auth.loader(async () => ({ type: "api", key: `sk-${providerId}` }))
      const res = await loader.fetch(`${site.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6.1-sol", input: "ping", stream: true,
          prompt_cache_options: { ttl: "30m" }, prompt_cache_key: "client-key",
        }),
      })
      expect(res.status).toBe(200)
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].body.prompt_cache_options).toBeUndefined()
    expect(sent[0].body.prompt_cache_key).toMatch(UUID)
  }
})

test("完整指纹仅作用于同源 Codex /responses：非 Codex、Chat Completions、跨域与 off 均不污染", async () => {
  const sent = []
  await withMockFetch(async (url, init) => {
    sent.push({ url: String(url), headers: new Headers(init.headers), body: parseSentBody(init) })
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await XingchiPlugin({ client: {} }, { codexVersion: "0.180.0" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-scope" }))

    // 非 GPT/Codex 模型（非 Claude）不打 Codex originator 指纹
    await loader.fetch(`${BASE}/responses`, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "Bun/1.4.2" },
      body: JSON.stringify({ model: "deepseek-chat", input: "hi", temperature: 0.5, max_output_tokens: 32 }),
    })
    // Claude 模型保留入站 UA，不套 Codex 头指纹
    await loader.fetch(`${BASE}/responses`, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.327 (external, cli)" },
      body: JSON.stringify({ model: "claude-opus-5", input: "hi" }),
    })
    // Chat Completions 不打 Codex body/header 指纹
    await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] }),
    })
    // 跨域不套指纹且剥桥接头
    await loader.fetch("https://evil.example.com/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", [CODEX_SESSION_BRIDGE_HEADER]: "secret-sid" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })

    // off 模式恢复原有 UA 策略
    const offPlugin = await XingchiPlugin({ client: {} }, { codexFingerprint: "off" })
    const offLoader = await offPlugin.auth.loader(async () => ({ type: "api", key: "sk-off" }))
    await offLoader.fetch(`${BASE}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "opencode/2.5.0", [CODEX_SESSION_BRIDGE_HEADER]: "bridge-off" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi", temperature: 0.5 }),
    })
  })

  expect(sent[0].headers.get("originator")).toBeNull()
  expect(sent[0].body.temperature).toBe(0.5)
  expect(sent[0].body.max_output_tokens).toBe(32)
  expect(sent[1].headers.get("originator")).toBeNull()
  expect(sent[1].headers.get("user-agent")).toBe("claude-cli/2.1.327 (external, cli)")
  expect(sent[2].headers.get("originator")).toBeNull()
  expect(sent[2].body.prompt_cache_options).toBeUndefined()
  expect(sent[3].headers.get("originator")).toBeNull()
  expect(sent[3].headers.get(CODEX_SESSION_BRIDGE_HEADER)).toBeNull()
  expect(sent[3].headers.get("authorization")).toBeNull()
  expect(sent[4].headers.get("originator")).toBeNull()
  expect(sent[4].headers.get("user-agent")).toBe("codex_cli_rs/0.178.0")
  expect(sent[4].body.temperature).toBe(0.5)
  expect(sent[4].headers.get(CODEX_SESSION_BRIDGE_HEADER)).toBeNull()
})

test("桥接头严格按 providerID 过滤，不污染其他插件供应商", async () => {
  const plugin = await ChatflowsAIPlugin({ client: {} }, { codexAutoVersion: false })
  const out = {}
  await plugin["chat.headers"]({ message: { model: { providerID: "other-provider" } }, sessionID: "s-1" }, out)
  await plugin["chat.headers"]({ message: { model: { providerID: "chatflowsai" } }, sessionID: "s-2" }, out)
  expect(out.headers[CODEX_SESSION_BRIDGE_HEADER]).toBe("s-2")
  expect(out.headers["x-cli-profile-session"]).toBeUndefined()
})

test("方案 A：显式 stream:false 保持非流式与 JSON accept，流式发 SSE accept", async () => {
  const seen = []
  await withMockFetch(async (_url, init) => {
    seen.push({ headers: new Headers(init.headers), body: parseSentBody(init) })
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await XingchiPlugin({ client: {} }, { codexVersion: "0.180.0" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-stream-a" }))
    await loader.fetch(`${BASE}/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "non-stream", stream: false }),
    })
    await loader.fetch(`${BASE}/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "stream", stream: true }),
    })
  })
  expect(seen[0].body.stream).toBe(false)
  expect(seen[0].headers.get("accept")).toBe("application/json")
  expect(seen[1].body.stream).toBe(true)
  expect(seen[1].headers.get("accept")).toBe("text/event-stream")
})

test("x-client-request-id 每次逻辑请求不同、同一请求自动重试保持不变", async () => {
  const seenIds = []
  let calls = 0
  await withMockFetch(async (_url, init) => {
    calls++
    seenIds.push(new Headers(init.headers).get("x-client-request-id"))
    // 第一次连接失败触发一次默认连接重试
    if (calls === 1) {
      const err = new Error("connection reset by peer")
      err.code = "ECONNRESET"
      throw err
    }
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await XingchiPlugin({ client: {} }, { codexVersion: "0.180.0" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-req-id" }))
    const send = () => loader.fetch(`${BASE}/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "ping" }),
    })
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(200)
  })
  expect(seenIds).toHaveLength(3)
  expect(seenIds[0]).toMatch(UUID)
  expect(seenIds[0]).toBe(seenIds[1])
  expect(seenIds[2]).not.toBe(seenIds[0])
})

test("历史打包改变首条消息后，桥接会话派生的 session-id / prompt_cache_key 仍不漂移", async () => {
  const seen = []
  await withMockFetch(async (_url, init) => {
    seen.push(parseSentBody(init))
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await XingchiPlugin({ client: {} }, { codexVersion: "0.180.0" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pack-stable" }))
    const input = [{ role: "user", content: "原始第一条问题" }]
    for (let i = 1; i <= 30; i++) {
      input.push({ type: "function_call", call_id: `c${i}`, name: "t", arguments: "{}" })
      input.push({ type: "function_call_output", call_id: `c${i}`, output: "ok" })
    }
    const headers = { "content-type": "application/json", [CODEX_SESSION_BRIDGE_HEADER]: "magpie-session-stable" }
    await loader.fetch(`${BASE}/responses`, { method: "POST", headers, body: JSON.stringify({ model: "gpt-6.1-sol", input }) })
    await loader.fetch(`${BASE}/responses`, {
      method: "POST", headers,
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: "完全不同的首条归档容器" }, ...input.slice(10)] }),
    })
  })
  expect(seen).toHaveLength(2)
  expect(seen[1].prompt_cache_key).toBe(seen[0].prompt_cache_key)
})

test("Pirten 会话别名轮换与 Codex 指纹统一，不出现 session_id 与 session-id 分叉", async () => {
  const seen = []
  await withMockFetch(async (_url, init) => {
    seen.push({ headers: new Headers(init.headers), body: parseSentBody(init) })
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const pool = new SessionAliasPool({ rotateEvery: 1 })
    const plugin = await PirtenPlugin({ client: {} }, { codexVersion: "0.180.0", sessionAliasPool: pool })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-alias" }))
    for (let i = 0; i < 2; i++) {
      await loader.fetch(`${SITES.pirten.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", [CODEX_SESSION_BRIDGE_HEADER]: "pirten-bridge" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: `turn ${i}`, stream: true }),
      })
    }
  })
  expect(seen).toHaveLength(2)
  for (const { headers, body } of seen) {
    expect(headers.get("session-id")).toBe(body.prompt_cache_key)
    expect(headers.get("session_id")).toBe(body.prompt_cache_key)
    expect(headers.get("x-session-id")).toBe(body.prompt_cache_key)
  }
  // rotateEvery=1 使第二次请求轮换别名，Codex 头与 prompt_cache_key 同步换到新别名。
  expect(seen[1].body.prompt_cache_key).not.toBe(seen[0].body.prompt_cache_key)
  expect(seen[1].headers.get("session-id")).not.toBe(seen[0].headers.get("session-id"))
})

test("工具探测带 Codex 指纹且保持非流式，支持 JSON 与 SSE 兜底解析", async () => {
  const seen = []
  await withMockFetch(async (_url, init) => {
    seen.push({ headers: new Headers(init.headers), body: parseSentBody(init) })
    if (seen.length === 1) return Response.json({ status: "completed", output: [] })
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`, {
      status: 200, headers: { "content-type": "text/event-stream" },
    })
  }, async () => {
    const profile = {
      enabled: true, version: "0.180.0", identitySeed: "probe-inst", installationId: "inst-uuid",
    }
    expect(await _internal.probeToolSupport(BASE, "sk-p", "gpt-6.1-sol", "claude", profile)).toBe(true)
    expect(await _internal.probeToolSupport(BASE, "sk-p", "gpt-6.1-sol", "claude", profile)).toBe(true)
  })
  for (const { headers, body } of seen) {
    expect(headers.get("originator")).toBe("codex_cli_rs")
    expect(headers.get("user-agent")).toContain("codex_cli_rs/0.180.0")
    expect(headers.get("accept")).toBe("application/json")
    expect(body.stream).toBe(false)
    expect(body.max_output_tokens).toBeUndefined()
    expect(body.tool_choice).toEqual({ type: "function", name: "probe_tool" })
  }
})

test("版本刷新：npm 元数据严格校验 6 平台包版本一致性与最低门禁", () => {
  expect(parseCodexNpmRelease(fakeRelease("0.181.2"))).toBe("0.181.2")
  expect(parseCodexNpmRelease({ ...fakeRelease(), name: "evil-codex" })).toBeNull()
  expect(parseCodexNpmRelease(fakeRelease("0.177.0"))).toBeNull()
  expect(parseCodexNpmRelease(fakeRelease("1.0"))).toBeNull()

  const missing = fakeRelease()
  delete missing.optionalDependencies["@openai/codex-linux-x64"]
  expect(parseCodexNpmRelease(missing)).toBeNull()

  const mismatch = fakeRelease()
  mismatch.optionalDependencies["@openai/codex-darwin-arm64"] = "npm:@openai/codex@0.181.1-darwin-arm64"
  expect(parseCodexNpmRelease(mismatch)).toBeNull()
})

test("CodexVersionManager：fixed 不联网；后台刷新更新内存/落盘缓存，失败保留旧版本", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-ver-test-"))
  const cacheFile = join(dir, "cache", "codex-cli-version.json")
  try {
    let fetchCalls = 0
    const fixedManager = new CodexVersionManager({
      fixed: "0.180.0", cacheFile, fetchImpl: async () => { fetchCalls++; throw new Error("should not fetch") },
    })
    fixedManager.start()
    expect(fixedManager.timer).toBeNull()
    expect(await fixedManager.refresh(true)).toBe("0.180.0")
    expect(fixedManager.cliVersion).toBe("0.180.0")
    expect(fetchCalls).toBe(0)

    let nextResponse = () => Response.json(fakeRelease("0.182.3"))
    const manager = new CodexVersionManager({ cacheFile, fetchImpl: async () => nextResponse() })
    manager.start()
    expect(manager.timer).not.toBeNull()
    expect(manager.timer.hasRef()).toBe(false)
    manager.stop()

    // 热路径读取 cliVersion 本身不发请求
    expect(manager.cliVersion).toBe("0.180.0")
    expect(await manager.refresh(true)).toBe("0.182.3")
    expect(fetchCalls).toBe(0) // 用的是注入的 fetchImpl，未走全局网络

    const restored = new CodexVersionManager({ cacheFile, fetchImpl: async () => Response.json({}) })
    expect(restored.cliVersion).toBe("0.182.3")
    const saved = JSON.parse(await readFile(cacheFile, "utf8"))
    expect(saved.version).toBe("0.182.3")

    // 后续返回校验失败或 HTTP 错误时保留当前已生效版本
    nextResponse = () => Response.json(fakeRelease("0.183.0"), { status: 500 })
    expect(await manager.refresh(true)).toBe("0.182.3")
    nextResponse = () => Response.json({ ...fakeRelease("0.183.0"), optionalDependencies: {} })
    expect(await manager.refresh(true)).toBe("0.182.3")
    nextResponse = () => Response.json(fakeRelease("0.183.0"))
    expect(await manager.refresh(true)).toBe("0.183.0")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
