import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { PirtenPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import {
  SessionAliasPool, applySessionAlias, stableAliasUuid, subagentSessionInfo,
} from "../pirten-continuity.mjs"

const base = SITES.pirten.baseUrl
const model = "gpt-6.3-astra"
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

const P_SESSION = "aaaaaaaa-1111-4111-8111-111111111111"
const P_THREAD = "bbbbbbbb-2222-4222-8222-222222222222"
const S1_THREAD = "cccccccc-3333-4333-8333-333333333333"
const S2_THREAD = "dddddddd-4444-4444-8444-444444444444"
const MAIN_ALIAS = "eeeeeeee-5555-4555-8555-555555555555"

const parseBody = init => JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))

async function withDirectory(check) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-subagent-"))
  try {
    await check(directory)
  } finally {
    const target = await realpath(directory)
    const within = relative(await realpath(tmpdir()), target)
    if (isAbsolute(within) || within.startsWith("..") || !within.startsWith("pirten-subagent-")) {
      throw new Error("Fixture cleanup escaped its temporary directory")
    }
    await rm(target, { recursive: true, force: true })
  }
}

test("subagentSessionInfo 识别顶层/嵌套 turn-metadata/header 中的父指针，主会话不误判", () => {
  const topLevel = subagentSessionInfo(new Headers({ "thread-id": S1_THREAD }), {
    client_metadata: { session_id: P_SESSION, thread_id: S1_THREAD, parent_session_id: P_SESSION, parent_thread_id: P_THREAD },
  })
  expect(topLevel.isSubagent).toBe(true)
  expect(topLevel.ownThreadKey).toBe(S1_THREAD)
  expect(topLevel.parentSessionId).toBe(P_SESSION)

  const nested = subagentSessionInfo(new Headers(), {
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: S2_THREAD, parent_thread_id: P_THREAD }) },
  })
  expect(nested.isSubagent).toBe(true)
  expect(nested.ownThreadKey).toBe(S2_THREAD)
  expect(nested.parentThreadId).toBe(P_THREAD)

  const headerTurn = subagentSessionInfo(new Headers({
    "x-codex-turn-metadata": JSON.stringify({ thread_id: S2_THREAD, forked_from_thread_id: P_THREAD }),
  }), { client_metadata: {} })
  expect(headerTurn.isSubagent).toBe(true)
  expect(headerTurn.forkedFromThreadId).toBe(P_THREAD)

  const main = subagentSessionInfo(new Headers({ "session-id": P_SESSION, "thread-id": P_THREAD }), {
    client_metadata: { session_id: P_SESSION, thread_id: P_THREAD },
  })
  expect(main.isSubagent).toBe(false)
})

test("SessionAliasPool.peek 只读返回别名，不增加计数也不触发轮换", () => {
  const pool = new SessionAliasPool({ rotateEvery: 2 })
  const key = "k1"
  const first = pool.reserve(key)
  const peeked = pool.peek(key)
  expect(peeked).toEqual({ alias: first.alias, count: 1 })
  // 若 peek 计数了，这里第二次 reserve 就会提前轮换。
  expect(pool.reserve(key).rotated).toBe(false)
  expect(pool.peek("missing")).toBeUndefined()
})

test("applySessionAlias syncMetadata 同步 body 元数据、嵌套/HTTP turn-metadata 与父指针，且不碰 instructions 与请求 ID", () => {
  const headers = new Headers({
    "session-id": P_SESSION,
    "thread-id": P_THREAD,
    "x-codex-turn-metadata": JSON.stringify({ session_id: P_SESSION, thread_id: S1_THREAD, parent_thread_id: P_THREAD }),
  })
  const body = {
    instructions: "原始子代理指令，保持不动",
    prompt_cache_key: "old-cache",
    client_metadata: {
      session_id: P_SESSION,
      thread_id: S1_THREAD,
      conversation_id: P_SESSION,
      agent_thread_id: S1_THREAD,
      parent_session_id: P_SESSION,
      parent_thread_id: P_THREAD,
      forked_from_thread_id: P_THREAD,
      "x-client-request-id": "req-keep-me",
      "x-codex-turn-metadata": JSON.stringify({
        session_id: P_SESSION, thread_id: S1_THREAD, parent_thread_id: P_THREAD, request_kind: "turn",
      }),
    },
  }
  const out = applySessionAlias(headers, body, MAIN_ALIAS, {
    syncMetadata: true,
    parentSessionAlias: "99999999-9999-4999-8999-999999999999",
    parentThreadAlias: "88888888-8888-4888-8888-888888888888",
  })

  expect(out.prompt_cache_key).toBe(MAIN_ALIAS)
  expect(headers.get("session-id")).toBe(MAIN_ALIAS)
  expect(headers.get("thread-id")).toBe(MAIN_ALIAS)
  expect(headers.get("session_id")).toBe(MAIN_ALIAS)
  expect(headers.get("x-session-id")).toBe(MAIN_ALIAS)

  expect(out.instructions).toBe(body.instructions)
  expect(out.client_metadata.session_id).toBe(MAIN_ALIAS)
  expect(out.client_metadata.thread_id).toBe(MAIN_ALIAS)
  expect(out.client_metadata.conversation_id).toBe(MAIN_ALIAS)
  expect(out.client_metadata.agent_thread_id).toBe(MAIN_ALIAS)
  expect(out.client_metadata.parent_session_id).toBe("99999999-9999-4999-8999-999999999999")
  expect(out.client_metadata.parent_thread_id).toBe("88888888-8888-4888-8888-888888888888")
  expect(out.client_metadata.forked_from_thread_id).toBe("88888888-8888-4888-8888-888888888888")
  expect(out.client_metadata["x-client-request-id"]).toBe("req-keep-me")

  const nested = JSON.parse(out.client_metadata["x-codex-turn-metadata"])
  expect(nested.session_id).toBe(MAIN_ALIAS)
  expect(nested.thread_id).toBe(MAIN_ALIAS)
  expect(nested.parent_thread_id).toBe("88888888-8888-4888-8888-888888888888")
  expect(nested.request_kind).toBe("turn")

  const headerTurn = JSON.parse(headers.get("x-codex-turn-metadata"))
  expect(headerTurn.session_id).toBe(MAIN_ALIAS)
  expect(headerTurn.thread_id).toBe(MAIN_ALIAS)
  expect(headerTurn.parent_thread_id).toBe("88888888-8888-4888-8888-888888888888")

  // 默认不带选项的旧调用方式保持兼容：不新建也不改写 client_metadata。
  const legacy = applySessionAlias(new Headers(), { client_metadata: { thread_id: S1_THREAD } }, MAIN_ALIAS)
  expect(legacy.client_metadata.thread_id).toBe(S1_THREAD)
})

test("Pirten 放行子代理工具且主/子分池隔离、元数据与父子指针和 Codex full 头一致（关闭提醒时 instructions 零注入）", async () => {
  await withDirectory(async directory => {
    const seen = []
    const original = globalThis.fetch
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    const pool = new SessionAliasPool({ rotateEvery: 90 })
    try {
      const plugin = await PirtenPlugin({ directory }, {
        presetTurnLimits: true, toolProbe: false, sessionAliasPool: pool, pirtenQualityAssist: false,
        codexFingerprint: "full", codexAutoVersion: false, codexVersion: "0.180.0",
      })
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-sub" }))

      const post = (input, extraBody = {}, extraHeaders = {}) => client.fetch(`${base}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "codex_cli_rs/0.180.0 (Mac OS 26.5.2; arm64) Apple_Terminal/455",
          "session-id": P_SESSION,
          "thread-id": P_THREAD,
          ...extraHeaders,
        },
        body: JSON.stringify({
          model,
          instructions: "子代理原始指令，保持不动",
          input: [{ role: "user", content: input }],
          stream: false,
          reasoning: { effort: "ultra" },
          tools: [
            { type: "function", name: "shell", parameters: { type: "object" } },
            { type: "function", name: "multi_agent_spawn", parameters: { type: "object" } },
            { type: "function", name: "spawn_agent", parameters: { type: "object" } },
          ],
          ...extraBody,
        }),
      })

      expect((await post("主会话任务", {
        client_metadata: {
          session_id: P_SESSION, thread_id: P_THREAD,
          "x-codex-turn-metadata": JSON.stringify({ session_id: P_SESSION, thread_id: P_THREAD }),
        },
      })).status).toBe(200)
      expect(seen.length).toBe(1)
      const mainAlias = seen[0].body.prompt_cache_key
      expect(seen[0].headers.get("session-id")).toBe(mainAlias)
      expect(seen[0].headers.get("thread-id")).toBe(mainAlias)
      expect(seen[0].body.client_metadata.session_id).toBe(mainAlias)
      expect(seen[0].body.client_metadata.thread_id).toBe(mainAlias)

      const subMeta = threadId => ({
        session_id: P_SESSION,
        thread_id: threadId,
        agent_thread_id: threadId,
        parent_session_id: P_SESSION,
        parent_thread_id: P_THREAD,
        "x-codex-turn-metadata": JSON.stringify({
          session_id: P_SESSION, thread_id: threadId, parent_session_id: P_SESSION, parent_thread_id: P_THREAD,
        }),
      })
      const subHeaders = threadId => ({
        "thread-id": threadId,
        "x-codex-turn-metadata": JSON.stringify({
          session_id: P_SESSION, thread_id: threadId, parent_thread_id: P_THREAD,
        }),
      })

      // 两个子代理与主会话共享 session-id 头，但 thread-id 不同。
      expect((await post("子任务一", { client_metadata: subMeta(S1_THREAD) }, subHeaders(S1_THREAD))).status).toBe(200)
      expect((await post("子任务二", { client_metadata: subMeta(S2_THREAD) }, subHeaders(S2_THREAD))).status).toBe(200)
      expect((await post("子任务一第二轮", { client_metadata: subMeta(S1_THREAD) }, subHeaders(S1_THREAD))).status).toBe(200)

      const s1 = seen[1], s2 = seen[2], s1Second = seen[3]
      const s1Alias = s1.body.prompt_cache_key
      const s2Alias = s2.body.prompt_cache_key
      expect(s1Alias).not.toBe(mainAlias)
      expect(s2Alias).not.toBe(mainAlias)
      expect(s1Alias).not.toBe(s2Alias)
      // 同一子代理连续请求别名稳定。
      expect(s1Second.body.prompt_cache_key).toBe(s1Alias)

      for (const s of [s1, s2]) {
        const a = s.body.prompt_cache_key
        expect(s.body.tools.map(t => t.name)).toEqual(["shell", "multi_agent_spawn", "spawn_agent"])
        expect(s.body.reasoning.effort).toBe("max")
        expect(s.body.instructions).toBe("子代理原始指令，保持不动")
        expect(s.headers.get("session-id")).toBe(a)
        expect(s.headers.get("thread-id")).toBe(a)
        expect(s.body.client_metadata.session_id).toBe(a)
        expect(s.body.client_metadata.thread_id).toBe(a)
        expect(s.body.client_metadata.agent_thread_id).toBe(a)
        // 父会话已在池中：父指针直接对齐父会话当前活跃别名，而非原始父 UUID。
        expect(s.body.client_metadata.parent_session_id).toBe(mainAlias)
        expect(s.body.client_metadata.parent_thread_id).toBe(mainAlias)
        const nested = JSON.parse(s.body.client_metadata["x-codex-turn-metadata"])
        expect(nested.thread_id).toBe(a)
        expect(nested.parent_thread_id).toBe(mainAlias)
        const headerTurn = JSON.parse(s.headers.get("x-codex-turn-metadata"))
        expect(headerTurn.thread_id).toBe(a)
        expect(headerTurn.parent_thread_id).toBe(mainAlias)
      }

      // 强制轮换子任务一别名：只影响子任务一，主会话与兄弟子任务二别名完全不动。
      pool.reserve(`${base}|hdr:${P_SESSION}|sub:${S1_THREAD}`, { forceRotate: true })
      expect(pool.peek(`${base}|hdr:${P_SESSION}`).alias).toBe(mainAlias)
      expect(pool.peek(`${base}|hdr:${P_SESSION}|sub:${S2_THREAD}`).alias).toBe(s2Alias)
      expect(pool.peek(`${base}|hdr:${P_SESSION}|sub:${S1_THREAD}`).alias).not.toBe(s1Alias)
    } finally {
      globalThis.fetch = original
    }
  })
})

test("父会话别名不在池缓存时，子代理 parent_* 使用稳定派生 UUID（非空且不泄露原始父 ID）", async () => {
  await withDirectory(async directory => {
    const seen = []
    const original = globalThis.fetch
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const plugin = await PirtenPlugin({ directory }, {
        presetTurnLimits: true, toolProbe: false,
        sessionAliasPool: new SessionAliasPool({ rotateEvery: 90 }),
        codexFingerprint: "full", codexAutoVersion: false, codexVersion: "0.180.0",
      })
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-sub-fallback" }))
      for (let i = 0; i < 2; i++) {
        const res = await client.fetch(`${base}/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", "session-id": P_SESSION, "thread-id": S1_THREAD },
          body: JSON.stringify({
            model, input: "子代理任务", stream: false,
            client_metadata: { session_id: P_SESSION, thread_id: S1_THREAD, parent_session_id: P_SESSION, parent_thread_id: P_THREAD },
          }),
        })
        expect(res.status).toBe(200)
      }
      expect(seen[0].client_metadata.parent_session_id).toMatch(UUID)
      expect(seen[0].client_metadata.parent_session_id).not.toBe(P_SESSION)
      expect(seen[0].client_metadata.parent_thread_id).not.toBe(P_THREAD)
      expect(seen[1].client_metadata.parent_session_id).toBe(seen[0].client_metadata.parent_session_id)
      expect(seen[0].client_metadata.parent_session_id).not.toBe(seen[0].client_metadata.session_id)
    } finally {
      globalThis.fetch = original
    }
  })
  expect(stableAliasUuid("abc")).toMatch(UUID)
  expect(stableAliasUuid("abc")).toBe(stableAliasUuid("abc"))
})
