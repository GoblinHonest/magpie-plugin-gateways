import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  AGIPlugin, ApikeyCasaPlugin, ApifuliPlugin, ChatflowsAIPlugin, JarvisAIPlugin,
  KeyRuoPlugin, OmniAIPlugin, OpenMindsPlugin, PirtenPlugin, QingxiangPlugin,
  XingchiPlugin,
} from "../index.mjs"
import { SITES } from "../sites.mjs"
import { CODEX_SESSION_BRIDGE_HEADER } from "../codex-fingerprint.mjs"
import { signCCH, xxHash64 } from "../claude-cch.mjs"
import {
  BETA, CC_IDENTITY, applyClaudeCodeHeaders, computeBetas,
  shapeMessagesBody as shapeClaudeMessagesBody,
} from "../claude-fingerprint.mjs"
import {
  ClaudeVersionManager, parseClaudeNpmRelease, CLAUDE_PLATFORM_TARGETS,
} from "../claude-version.mjs"

const OFFICIAL_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

async function withMockFetch(impl, run) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try { return await run() } finally { globalThis.fetch = original }
}

function getCch(text) {
  return text.match(/ cch=([0-9a-f]{5});/)[1]
}

const BASE = `{"model":"model-a","messages":[{"role":"user","content":[{"type":"text","text":"x"}]}],"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.220.test; cc_entrypoint=sdk-cli; cch=00000;"},{"type":"text","text":"system-x"}],"tools":[],"metadata":{"user_id":"meta-x"},"max_tokens":1,"thinking":{"type":"adaptive","display":"omitted"},"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]},"output_config":{"effort":"high"},"stream":true}`

const getCCH = (str) => str.match(/ cch=([0-9a-f]{5});/)[1]

test("xxHash64 matches known XXH64 vectors", () => {
  assert.equal(xxhHex(""), "ef46db3751d8e999")
  assert.equal(xxhHex("a"), "d24ec4f1a98c6e5b")
})
function xxhHex(s) { return xxHash64(Buffer.from(s)).toString(16).padStart(16, "0") }

// Exact expected vectors from CLIProxyAPI's claude_signing_test.go
test("CCH matches CLIProxyAPI known vectors", () => {
  const cases = [
    ["base", BASE, "7ee87"],
    ["model ignored", BASE.replace('"model":"model-a"', '"model":"model-b"'), "7ee87"],
    ["max_tokens ignored", BASE.replace('"max_tokens":1', '"max_tokens":2'), "7ee87"],
    ["text changes", BASE.replace('"text":"x"', '"text":"y"'), "b9cc8"],
    ["system changes", BASE.replace('"system-x"', '"system-y"'), "a30d3"],
    ["metadata changes", BASE.replace('"user_id":"meta-x"', '"user_id":"meta-y"'), "7a89d"],
    ["thinking changes", BASE.replace('"thinking":{"type":"adaptive","display":"omitted"}', '"thinking":{"type":"disabled"}'), "7205c"],
    ["context changes", BASE.replace('"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]}', '"context_management":{"edits":[]}'), "05073"],
    ["effort changes", BASE.replace('"effort":"high"', '"effort":"low"'), "12366"],
    ["stream changes", BASE.replace('"stream":true', '"stream":false'), "60400"],
    ["nested model ignored", BASE.replace('"metadata":{"user_id":"meta-x"}', '"metadata":{"user_id":"meta-x","model":"a"}'), "0601b"],
    ["nested max_tokens omitted", BASE.replace('"metadata":{"user_id":"meta-x"}', '"metadata":{"user_id":"meta-x","max_tokens":2}'), "7ee87"],
    ["top fallbacks omitted", BASE.replace('"stream":true}', '"stream":true,"fallbacks":[{"model":"fallback-a"}]}'), "7ee87"],
    ["trailing dispatch run keeps native comma", BASE.replace('"metadata":{"user_id":"meta-x"}', '"metadata":{"user_id":"meta-x","max_tokens":999,"fallbacks":[{"model":"fallback-model"}]}'), "4589b"],
  ]
  for (const [name, body, want] of cases) {
    assert.equal(getCCH(JSON.parse(signCCH(body, "")).system[0].text), want, name)
  }
})


test("xxHash64 测试向量", () => {
  expect(xxHash64(Buffer.from("")).toString(16).padStart(16, "0")).toBe("ef46db3751d8e999")
  expect(xxHash64(Buffer.from("a")).toString(16).padStart(16, "0")).toBe("d24ec4f1a98c6e5b")
  expect(signCCH("not json", "")).toBe("not json")
})

test("Claude body 画像：官方身份块、billing、system 迁移、currentDate、metadata.user_id 与幂等", async () => {
  const req = {
    model: "claude-sonnet-5-5",
    max_tokens: 1024,
    stream: false,
    system: "You are OpenCode, an interactive CLI tool.",
    messages: [{ role: "user", content: [{ type: "text", text: "01234567890123456789012345 help me refactor" }] }],
    tools: [{ name: "bash", description: "run", input_schema: { type: "object" } }],
    thinking: { type: "enabled", budget_tokens: 4000 },
  }
  const res = await shapeClaudeMessagesBody(JSON.stringify(req), {
    version: "2.1.354", entrypoint: "cli", identitySeed: "test-seed", sessionKey: "conv-a", date: "2026-12-29",
    headers: new Headers({ "anthropic-beta": "claude-code-20250219,context-1m-2025-08-07" }), stream: false,
  })
  expect(CC_IDENTITY).toBe(OFFICIAL_IDENTITY)
  const b = JSON.parse(res.bodyString)
  expect(b.system[0].text).toMatch(/^x-anthropic-billing-header: cc_version=2\.1\.354\.[0-9a-f]{3}; cc_entrypoint=cli; cch=[0-9a-f]{5};/)
  expect(b.system[1].text).toBe(OFFICIAL_IDENTITY)
  expect(b.system[2].text).toBe("You are OpenCode, an interactive CLI tool.")
  expect(b.messages[0].content[0].text).toContain("Today's date is 2026-12-29.")
  expect(b.messages[0].content[1].text).toBe("01234567890123456789012345 help me refactor")
  expect(b.context_management).toEqual({ edits: [{ type: "clear_thinking_20251015", keep: "all" }] })
  expect(b.stream).toBe(false)
  expect(b.max_tokens).toBe(1024)
  const uid = JSON.parse(b.metadata.user_id)
  expect(uid.device_id).toMatch(/^[0-9a-f]{64}$/)
  expect(uid.session_id).toMatch(UUID_RE)
  expect(uid.account_uuid).toMatch(UUID_RE)
  expect(res.meta.sessionId).toBe(uid.session_id)
  // CCH 与 wire 字节一致：重签同一字符串值不变，改动非忽略字段后签名变化
  expect(getCch(JSON.parse(signCCH(res.bodyString)).system[0].text)).toBe(getCch(b.system[0].text))
  const tampered = { ...b, max_tokens: 999 }
  expect(JSON.parse(signCCH(JSON.stringify(tampered))).system[0].text).toContain(`cch=${getCch(b.system[0].text)}`) // max_tokens 忽略
  const tamperedText = { ...b, system: b.system.map((s, i) => i === 2 ? { ...s, text: "changed" } : s) }
  expect(getCch(JSON.parse(signCCH(JSON.stringify(tamperedText))).system[0].text)).not.toBe(getCch(b.system[0].text))

  const again = JSON.parse((await shapeClaudeMessagesBody(res.bodyString, {
    version: "2.1.354", identitySeed: "test-seed", sessionKey: "conv-a", date: "2026-12-29", headers: new Headers(),
  })).bodyString)
  expect(again.system.length).toBe(b.system.length)
  expect(again.system.filter(s => s.text === OFFICIAL_IDENTITY).length).toBe(1)
  expect(again.messages[0].content.filter(x => x.text.includes("Today's date is")).length).toBe(1)

  // max_tokens 缺省补 32000，空 tools 删 tool_choice；流式缺省补 stream:true
  const bare = JSON.parse((await shapeClaudeMessagesBody({
    model: "claude-opus-5", messages: [{ role: "user", content: "hi" }], tool_choice: "auto",
  }, { headers: new Headers() })).bodyString)
  expect(bare.max_tokens).toBe(32000)
  expect(bare.tool_choice).toBeUndefined()
  expect(bare.stream).toBe(true)
})

test("computeBetas 与请求头画像：无 OAuth beta、缓存断点保护、firstPartyHeaders 默认关闭", async () => {
  expect(computeBetas({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] }, { oauthToken: false })).not.toContain(BETA.oauth)
  const haiku = computeBetas({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] })
  expect(haiku.indexOf(BETA.code)).toBeGreaterThan(haiku.indexOf(BETA.promptScope))
  const oauthBeta = computeBetas({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }, { oauthToken: true })
  expect(oauthBeta).toContain(BETA.oauth)

  const headers = new Headers({
    "user-agent": "opencode/2.5.0", authorization: "Bearer old", "x-api-key": "old-key",
    "x-client-request-id": "caller-req", "content-length": "100",
  })
  const shaped = await shapeClaudeMessagesBody({
    model: "claude-opus-5", messages: [{ role: "user", content: "hi" }], max_tokens: 128,
  }, { version: "2.1.354", headers })
  const out = applyClaudeCodeHeaders(headers, { ...shaped.meta, stream: false }, { version: "2.1.354" })
  expect(out).toBe(headers)
  expect(headers.get("user-agent")).toBe("claude-cli/2.1.354 (external, cli)")
  expect(headers.get("x-app")).toBe("cli")
  expect(headers.get("anthropic-version")).toBe("2023-06-01")
  expect(headers.get("accept")).toBe("application/json")
  expect(headers.get("x-stainless-package-version")).toBe("0.128.0")
  expect(headers.get("x-stainless-runtime-version")).toBe("v26.12.1")
  expect(headers.get("x-claude-code-session-id")).toBe(shaped.meta.sessionId)
  expect(headers.has("x-client-request-id")).toBe(false)
  expect(headers.has("authorization")).toBe(false)
  expect(headers.has("x-api-key")).toBe(false)
  expect(headers.has("content-length")).toBe(false)
})

function fakeClaudeRelease(version = "2.1.400", overrides = {}) {
  return {
    name: "@anthropic-ai/claude-code",
    version,
    optionalDependencies: Object.fromEntries(CLAUDE_PLATFORM_TARGETS.map(t => [`@anthropic-ai/claude-code-${t}`, version])),
    ...overrides,
  }
}

test("ClaudeVersionManager：8 平台包校验、锁定版本、后台更新与磁盘缓存保护", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-ver-"))
  const cacheFile = join(dir, "claude-code-version.json")
  try {
    expect(parseClaudeNpmRelease(fakeClaudeRelease("2.1.400"))).toBe("2.1.400")
    expect(parseClaudeNpmRelease(fakeClaudeRelease("2.1.400", {
      optionalDependencies: { ...fakeClaudeRelease("2.1.400").optionalDependencies, "@anthropic-ai/claude-code-linux-x64-musl": "2.1.399" },
    }))).toBeNull()
    expect(parseClaudeNpmRelease({ name: "@openai/codex", version: "2.1.400" })).toBeNull()

    const good = { ok: true, headers: new Headers(), text: async () => JSON.stringify(fakeClaudeRelease("2.1.400")) }
    let calls = 0
    const mgr = new ClaudeVersionManager({
      cacheFile, fetchImpl: async () => { calls++; return good }, initialDelayMs: 999999,
    })
    expect(mgr.cliVersion).toBe("2.1.354")
    expect(await mgr.refresh(true)).toBe("2.1.400")
    expect(calls).toBe(1)
    expect(JSON.parse(await readFile(cacheFile, "utf8")).version).toBe("2.1.400")

    // 磁盘缓存低于内置基准 2.1.354 时不回退内置版本
    await writeFile(cacheFile, JSON.stringify({ version: "2.1.200", checkedAt: Date.now() }))
    const restored = new ClaudeVersionManager({ cacheFile, fetchImpl: async () => good })
    expect(restored.cliVersion).toBe("2.1.354")

    // 锁定版本不请求 npm
    const locked = new ClaudeVersionManager({
      cacheFile, fixed: "2.1.360", fetchImpl: async () => { calls++; return good },
    })
    expect(await locked.refresh(true)).toBe("2.1.360")
    expect(calls).toBe(1)

    // 拉取失败或校验失败保留现有版本
    const failMgr = new ClaudeVersionManager({ cacheFile: "", fetchImpl: async () => ({ ok: false, status: 500, headers: new Headers() }) })
    expect(await failMgr.refresh(true)).toBe("2.1.354")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const BUILTIN_SITES = [
  ["xingchi", SITES.xingchi, XingchiPlugin],
  ["chatflowsai", SITES.chatflowsai, ChatflowsAIPlugin],
  ["omniai", SITES.omniai, OmniAIPlugin],
  ["apifuli", SITES.apifuli, ApifuliPlugin],
  ["apikey-casa", SITES.apikeyCasa, ApikeyCasaPlugin],
  ["qingxiang", SITES.qingxiang, QingxiangPlugin],
  ["openminds", SITES.openminds, OpenMindsPlugin],
  ["agi", SITES.agi, AGIPlugin],
  ["keyruo", SITES.keyruo, KeyRuoPlugin],
  ["pirten", SITES.pirten, PirtenPlugin],
  ["jarvisai", SITES.jarvisai, JarvisAIPlugin],
]

const optsFixed = { claudeVersion: "2.1.360", claudeAutoVersion: false }

test("11 个内置站点默认对同源 Claude /v1/messages 启用完整 Claude Code 指纹", async () => {
  for (const [id, site, factory] of BUILTIN_SITES) {
    const sent = []
    await withMockFetch(async (input, init) => {
      const req = new Request(input, init)
      sent.push({ url: req.url, headers: req.headers, raw: await req.text(), redirect: req.redirect })
      return Response.json({ type: "message", content: [] })
    }, async () => {
      const plugin = await factory({}, { ...optsFixed })
      const loader = await plugin.auth.loader(async () => ({ type: "api", key: `sk-${id}-main` }))
      const bridge = {}
      await plugin["chat.headers"]({ message: { model: { providerID: id } }, sessionID: "magpie-conv-1" }, { headers: bridge })
      const body = {
        model: "claude-opus-5", max_tokens: 2048, system: "Caller system prompt",
        messages: [{ role: "user", content: "hello" }],
      }
      const res = await loader.fetch(`${site.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "opencode/2.5.0", ...bridge },
        body: JSON.stringify(body),
      })
      expect(res.status).toBe(200)
      expect(sent).toHaveLength(1)
      const got = sent[0]
      const parsed = JSON.parse(got.raw)
      expect(got.headers.get("user-agent")).toBe("claude-cli/2.1.360 (external, cli)")
      expect(got.headers.get("x-app")).toBe("cli")
      expect(got.headers.get("anthropic-version")).toBe("2023-06-01")
      expect(got.headers.get("x-stainless-package-version")).toBe("0.128.0")
      expect(got.headers.get("anthropic-beta")).toContain(BETA.code)
      expect(got.headers.get("anthropic-beta")).not.toContain("oauth-2025-04-20")
      expect(got.headers.has(CODEX_SESSION_BRIDGE_HEADER)).toBe(false)
      expect(got.headers.get("x-claude-code-session-id")).toBe(JSON.parse(parsed.metadata.user_id).session_id)
      expect(got.headers.get("x-claude-code-session-id")).toBeTruthy()
      expect(parsed.system[0].text).toContain("cc_version=2.1.360.")
      expect(getCch(parsed.system[0].text)).toBe(getCch(JSON.parse(signCCH(got.raw)).system[0].text))
      expect(parsed.system[1].text).toBe(OFFICIAL_IDENTITY)
      expect(parsed.system[2].text).toBe("Caller system prompt")
      expect(parsed.stream).toBe(true)
      expect(got.headers.get("accept")).toBe("text/event-stream")
      expect(got.headers.get("authorization")).toBe(`Bearer sk-${id}-main`)
      expect(got.headers.has("x-api-key")).toBe(false)
    })
  }
})

test("Claude full：非流式方案 A、count_tokens、分组 key 单头、跨域与 off 排除、会话种子稳定", async () => {
  const sent = []
  await withMockFetch(async (input, init) => {
    const req = new Request(input, init)
    sent.push({ url: req.url, headers: req.headers, raw: await req.text(), redirect: req.redirect })
    return Response.json({ type: "message" })
  }, async () => {
    const plugin = await XingchiPlugin({}, { ...optsFixed })
    const loader = await plugin.auth.loader(async () => ({
      type: "api", key: "main-key",
      metadata: { groupKeys: { 6: "group-key" }, modelGroups: { "claude-opus-5": 6 } },
    }))
    const base = SITES.xingchi.baseUrl

    // 1) stream:false + x-api-key 分组 key：单头且 redirect manual
    await loader.fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "main-key", "anthropic-beta": "claude-code-20250219", "x-session-id": "sess-alpha" },
      body: JSON.stringify({ model: "claude-opus-5", stream: false, max_tokens: 64, messages: [{ role: "user", content: "a" }] }),
    })
    expect(sent[0].headers.get("x-api-key")).toBe("group-key")
    expect(sent[0].headers.has("authorization")).toBe(false)
    expect(sent[0].headers.get("accept")).toBe("application/json")
    expect(JSON.parse(sent[0].raw).stream).toBe(false)
    expect(sent[0].redirect).toBe("manual")

    // 2) 同 session-id 头派生相同 session_id；不同会话不同 session_id
    await loader.fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "main-key", "x-session-id": "sess-alpha" },
      body: JSON.stringify({ model: "claude-opus-5", messages: [{ role: "user", content: "b" }] }),
    })
    await loader.fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "main-key", "x-session-id": "sess-beta" },
      body: JSON.stringify({ model: "claude-opus-5", messages: [{ role: "user", content: "b" }] }),
    })
    const sid0 = JSON.parse(sent[0].raw).metadata.user_id
    const sid1 = JSON.parse(sent[1].raw).metadata.user_id
    const sid2 = JSON.parse(sent[2].raw).metadata.user_id
    expect(JSON.parse(sid1).session_id).toBe(JSON.parse(sid0).session_id)
    expect(JSON.parse(sid2).session_id).not.toBe(JSON.parse(sid0).session_id)

    // 3) count_tokens 路径
    await loader.fetch(`${base}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "main-key" },
      body: JSON.stringify({ model: "claude-opus-5", messages: [{ role: "user", content: "count" }] }),
    })
    expect(sent[3].headers.get("anthropic-beta")).toContain(BETA.tokenCounting)
    expect(sent[3].headers.has("x-stainless-timeout")).toBe(false)
    expect(sent[3].headers.get("accept")).toBe("application/json")
    expect("stream" in JSON.parse(sent[3].raw)).toBe(false)

    // 4) 跨域：不带凭据、不套 Claude full 指纹
    await loader.fetch("https://elsewhere.test/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "my-agent/1.0" },
      body: JSON.stringify({ model: "claude-opus-5", messages: [{ role: "user", content: "x" }] }),
    })
    expect(sent[4].headers.get("user-agent")).toBe("my-agent/1.0")
    expect(sent[4].headers.has("x-api-key")).toBe(false)
    expect(sent[4].headers.has("authorization")).toBe(false)
    expect("system" in JSON.parse(sent[4].raw)).toBe(false)

    // 5) claudeFingerprint: "off" 恢复旧行为（保留入站 UA，补 legacy official 字符串 system）
    const offSent = []
    await withMockFetch(async (input, init) => {
      const req = new Request(input, init)
      offSent.push({ headers: req.headers, body: JSON.parse(JSON.stringify(await req.json())) })
      return Response.json({})
    }, async () => {
      const offPlugin = await XingchiPlugin({}, { ...optsFixed, claudeFingerprint: "off" })
      const offLoader = await offPlugin.auth.loader(async () => ({ type: "api", key: "main-key" }))
      await offLoader.fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "custom-ua/1.0" },
        body: JSON.stringify({ model: "claude-opus-5", max_tokens: 50, messages: [{ role: "user", content: "hi" }] }),
      })
    })
    expect(offSent[0].headers.get("user-agent")).toBe("custom-ua/1.0")
    expect(offSent[0].body.system).toBe(OFFICIAL_IDENTITY)
    expect(offSent[0].body.max_tokens).toBe(50)
  })
})

test("Claude full：/v1/messages 连接失败不盲目重试，出站 body 的 CCH 与线上字节一致", async () => {
  const rawBodies = []
  let attempt = 0
  await withMockFetch(async (input, init) => {
    const req = new Request(input, init)
    rawBodies.push(await req.text())
    attempt++
    throw new Error("connection reset by peer")
  }, async () => {
    const plugin = await XingchiPlugin({}, { ...optsFixed })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "main-key" }))
    let caught
    try {
      await loader.fetch(`${SITES.xingchi.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5", max_tokens: 128, messages: [{ role: "user", content: "no blind retry" }] }),
      })
    } catch (e) { caught = e }
    expect(caught).toBeTruthy()
  })
  expect(attempt).toBe(1)
  expect(getCch(rawBodies[0])).toBe(getCch(JSON.parse(signCCH(rawBodies[0])).system[0].text))
})

test("star 合并卡片按账号站点路由时同样对对应站点源生效 Claude full", async () => {
  const sent = []
  await withMockFetch(async (input, init) => {
    const req = new Request(input, init)
    sent.push({ url: req.url, headers: req.headers })
    return Response.json({})
  }, async () => {
    const plugin = await XingchiPlugin({}, { ...optsFixed })
    const loader = await plugin.auth.loader(async () => ({
      type: "api", key: "pirten-key", metadata: { site: "pirten" },
    }))
    await loader.fetch(`${SITES.pirten.baseUrl}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }),
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toBe(`${SITES.pirten.baseUrl}/v1/messages`)
    expect(sent[0].headers.get("user-agent")).toBe("claude-cli/2.1.360 (external, cli)")
  })
})
