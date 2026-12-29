import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGIPlugin, KeyRuoPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import {
  countPirtenModelTurns, isPirtenCheckpointItem,
} from "../pirten-continuity.mjs"

const json = data => Response.json({ code: 0, data })
const userCount = input => input.filter(item => item?.role === "user").length
const conversation = count => Array.from({ length: count }, (_, i) => [
  { role: "user", content: `Keep exact value ${i}` },
  ...(i + 1 < count ? [{ role: "assistant", content: `Reply ${i}` }] : []),
]).flat()

const accounts = {
  agi: { type: "api", key: "agi-key", panelToken: "agi-jwt", metadata: { site: "agi" } },
  keyruo: { type: "api", key: "keyruo-key", panelToken: "keyruo-jwt", metadata: { site: "keyruo" } },
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "agi-keyruo-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test("AGI 与 KEY RUO 各自是独立供应商，且不标自动签到", async () => {
  for (const [factory, id, name] of [
    [AGIPlugin, "agi", "AGI"],
    [KeyRuoPlugin, "keyruo", "KEY RUO"],
  ]) {
    const plugin = await factory({})
    const cfg = {}
    await plugin.config(cfg)
    expect(Object.keys(cfg.provider)).toEqual([id])
    expect(plugin.auth.provider).toBe(id)
    expect(cfg.provider[id].name).toBe(name)
    const labels = plugin.auth.methods.map(method => method.label)
    expect(labels.length).toBe(3)
    expect(labels.every(label => label.startsWith(name))).toBe(true)
    expect(labels.every(label => !label.includes("自动签到"))).toBe(true)
  }
})

test("AGI 与 KEY RUO 用量卡片显示面板计费与余额，没有签到窗口", async () => {
  for (const [factory, site, stats] of [
    [AGIPlugin, SITES.agi, { total_actual_cost: 7.5, today_actual_cost: 0.5, today_requests: 4, today_tokens: 900 }],
    [KeyRuoPlugin, SITES.keyruo, { total_actual_cost: 21.2, today_actual_cost: 1.1, today_requests: 6, today_tokens: 1200 }],
  ]) {
    const paths = []
    await withFetch(async (url) => {
      const target = new URL(String(url))
      expect(target.origin).toBe(new URL(site.baseUrl).origin)
      paths.push(target.pathname)
      if (target.pathname === "/v1/usage") {
        return Response.json({ code: "GROUP_DISABLED", message: "group disabled" }, { status: 403 })
      }
      if (target.pathname === "/api/v1/usage/dashboard/stats") return json(stats)
      if (target.pathname === "/api/v1/user/profile") return json({ balance: 88 })
      if (target.pathname === "/api/v1/user/checkin") {
        return Response.json({ message: "404 page not found" }, { status: 404 })
      }
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const plugin = await factory({})
      const usage = await plugin.auth.usage(async () => accounts[site.id])
      expect(usage.error).toBeUndefined()
      expect(usage.balance).toBe("88.00 USD")
      const quota = usage.windows.find(item => item.name === "额度")
      expect(quota).toBeDefined()
      expect(quota.amount).toBe(stats.total_actual_cost)
      expect(quota.limit).toBe(88 + stats.total_actual_cost)
      expect(quota.display).toContain(`${stats.total_actual_cost.toFixed(2)} / ${(88 + stats.total_actual_cost).toFixed(2)} USD`)
      expect(usage.windows.find(item => item.name === "今日消费")?.display)
        .toContain(`${stats.today_actual_cost.toFixed(2)} USD`)
      expect(usage.windows.some(item => item.name === "每日签到")).toBe(false)
      expect(paths.some(path => path.includes("check-in") || path.includes("redeem"))).toBe(false)
    })
  }
})

test("AGI 与 KEY RUO 的签到接口返回未开放", async () => {
  for (const [factory, site] of [[AGIPlugin, SITES.agi], [KeyRuoPlugin, SITES.keyruo]]) {
    await withFetch(async (url) => {
      const target = new URL(String(url))
      expect(target.pathname).toBe("/api/v1/user/checkin")
      return Response.json({ message: "404 page not found" }, { status: 404 })
    }, async () => {
      const plugin = await factory({})
      const result = await plugin.auth.checkin(async () => accounts[site.id])
      expect(result.outcome).toBe("inactive")
    })
  }
})

test("AGI 按 105 轮上限提前压缩，并识别上游的模型轮数报错", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.agi.baseUrl}/responses`)
      const input = JSON.parse(init.body).input
      const assistants = input.filter(item => item?.role === "assistant").length
      sent.push(assistants)
      if (assistants > 50) return Response.json({ error: {
        code: "invalid_request_error",
        message: "当前会话模型已回复 105 轮，达到上限。",
      } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await AGIPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.agi)
      const response = await client.fetch(`${SITES.agi.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6.1-sol", input: conversation(106),
          store: true, previous_response_id: "old-response",
        }),
      })
      expect(response.status).toBe(200)
      // 首次按预设 105 打包（对齐后约 90 条）；收到 rejectedAt 报错后按学到的 45 预算再打包。
      expect(sent[0]).toBeLessThanOrEqual(100)
      expect(sent.length).toBeGreaterThanOrEqual(2)
      expect(sent.at(-1)).toBeLessThan(sent[0])
      expect(await readdir(directory)).toContain("xingchi-turn-limits.json")
    })
  })
})

test("AGI 学习更紧的轮次上限并压缩历史", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.agi.baseUrl}/responses`)
      const body = JSON.parse(init.body)
      sent.push(userCount(body.input))
      if (userCount(body.input) > 10) return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: "当前会话已满 10 轮对话",
      } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await AGIPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.agi)
      for (let round = 0; round < 2; round++) {
        const response = await client.fetch(`${SITES.agi.baseUrl}/responses`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.1-sol", input: conversation(21) }),
        })
        expect(response.status).toBe(200)
      }
      expect(sent).toEqual([21, 6, 6])
      expect(await readdir(directory)).toContain("xingchi-turn-limits.json")
    })
  })
})

test("KEY RUO 默认保留原历史：106 轮先折成无损检查点发送，未到 80 轮原样发送", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.keyruo.baseUrl}/responses`)
      sent.push(JSON.parse(init.body))
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await KeyRuoPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.keyruo)
      const post = input => client.fetch(`${SITES.keyruo.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input }),
      })
      expect((await post(conversation(106))).status).toBe(200)
      expect((await post(conversation(20))).status).toBe(200)
    })
    expect(sent).toHaveLength(2)
    // 106 轮：Pirten 同款无损 JSON 检查点折叠（80 触发/留 14），可见模型轮 < 80
    expect(isPirtenCheckpointItem(sent[0].input[0])).toBe(true)
    expect(countPirtenModelTurns(sent[0].input)).toBeLessThan(80)
    expect(JSON.stringify(sent[0].input[0])).toContain("Keep exact value 0")
    // 20 轮：未触发折叠，原样发送
    expect(isPirtenCheckpointItem(sent[1].input[0])).toBe(false)
    expect(sent[1].input.length).toBe(conversation(20).length)
  })
})

test("KEY RUO 撞轮次上限时应急无损折叠保留最近 4 轮并换会话别名重试，客户端拿到 200", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      expect(String(url)).toBe(`${SITES.keyruo.baseUrl}/responses`)
      sent.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) })
      if (sent.length === 1) return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: "当前会话已满 10 轮对话",
      } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await KeyRuoPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.keyruo)
      const response = await client.fetch(`${SITES.keyruo.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "session-id": "keyruo-turn-limit-session" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: conversation(21) }),
      })
      expect(response.status).toBe(200)
    })
    expect(sent).toHaveLength(2)
    expect(countPirtenModelTurns(sent[0].body.input)).toBe(20)
    expect(isPirtenCheckpointItem(sent[1].body.input[0])).toBe(true)
    expect(countPirtenModelTurns(sent[1].body.input)).toBeLessThanOrEqual(4)
    expect(sent[1].body.prompt_cache_key).not.toBe(sent[0].body.prompt_cache_key)
  })
})

function heavyHistory(turns, outputChars) {
  const input = [{ role: "user", content: "RULE: 始终保持核心目标不变" }]
  for (let t = 1; t <= turns; t++) {
    input.push({ type: "function_call", id: `fc_${t}`, call_id: `call_${t}`, name: "read_file", arguments: JSON.stringify({ path: `src/file-${t}.ts` }) })
    input.push({ type: "function_call_output", call_id: `call_${t}`, output: `文件${t}:` + "abcdefgh ijklmno ".repeat(Math.ceil(outputChars / 16)).slice(0, outputChars) })
  }
  input.push({ role: "user", content: "最新指令：请继续下一步" })
  return input
}

test("KEY RUO 默认 70K token 预算提前折档（比 Pirten 170K 紧），并可由 keyruoMaxInputTokens 覆盖", async () => {
  await withDirectory(async directory => {
    const sent = []
    await withFetch(async (url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      const plugin = await KeyRuoPlugin({ directory })
      const client = await plugin.auth.loader(async () => accounts.keyruo)
      const post = input => client.fetch(`${SITES.keyruo.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input }),
      })
      // ~82K token 超 70K 预算 → 折叠到低水位，保留用户原文与成对工具
      expect((await post(heavyHistory(14, 20000))).status).toBe(200)
      // ~35K token 低于 70K → 原样
      expect((await post(heavyHistory(6, 20000))).status).toBe(200)

      const wider = await KeyRuoPlugin({ directory }, { keyruoMaxInputTokens: 90000 })
      const wideClient = await wider.auth.loader(async () => accounts.keyruo)
      expect((await wideClient.fetch(`${SITES.keyruo.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: heavyHistory(14, 20000) }),
      })).status).toBe(200)
    })
    expect(isPirtenCheckpointItem(sent[0].input[0])).toBe(true)
    expect(JSON.stringify(sent[0].input)).toContain("RULE: 始终保持核心目标不变")
    expect(JSON.stringify(sent[0].input)).toContain("最新指令：请继续下一步")
    expect(isPirtenCheckpointItem(sent[1].input[0])).toBe(false)
    expect(isPirtenCheckpointItem(sent[2].input[0])).toBe(false)
  })
})

test("KEY RUO 站点限制与 Pirten 同口径：保留原历史、无损续跑、压缩改道，窗口 150K、折叠预算 70K", async () => {
  const site = SITES.keyruo
  expect(site.preserveHistory).toBe(true)
  expect(site.sessionContinuity).toBe(true)
  expect(site.compactGuard).toBe(true)
  expect(site.continuityTokenBudget).toBe(70000)
  expect(site.contextLimit).toEqual({ context: 150000, input: 150000, output: 128000 })
  expect(site.turnLimit).toEqual({ unit: "model", max: 105 })
  const plugin = await KeyRuoPlugin({}, {})
  const cfg = {}
  await plugin.config(cfg)
  expect(cfg.provider.keyruo.models["gpt-6.3-astra"].limit).toEqual({ context: 150000, input: 150000, output: 128000 })
  // Pirten 数值保持原样
  expect(SITES.pirten.continuityTokenBudget).toBe(170000)
  expect(SITES.pirten.contextLimit).toEqual({ context: 200000, input: 200000, output: 128000 })
})
