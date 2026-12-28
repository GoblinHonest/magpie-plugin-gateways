import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { OpenMindsPlugin, KeyRuoPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import {
  enforcePirtenTokenBudget, estimateContextBudgetTokens, estimatePirtenTokens, isPirtenCheckpointItem,
} from "../pirten-continuity.mjs"

function heavyHistory(turns, outputChars) {
  const input = [{ role: "user", content: "RULE: 始终保持核心目标不变" }]
  for (let t = 1; t <= turns; t++) {
    input.push({ type: "function_call", id: `fc_${t}`, call_id: `call_${t}`, name: "read_file", arguments: JSON.stringify({ path: `src/file-${t}.ts` }) })
    input.push({ type: "function_call_output", call_id: `call_${t}`, output: `文件${t}:` + "abcdefgh ijklmno ".repeat(Math.ceil(outputChars / 16)).slice(0, outputChars) })
  }
  input.push({ role: "user", content: "最新指令：请继续下一步" })
  return input
}

function assertPaired(input) {
  const calls = new Set(input.filter(x => x.type === "function_call").map(x => x.call_id))
  for (const item of input) {
    if (item?.type === "function_call_output") expect(calls.has(item.call_id)).toBe(true)
  }
}

test("OpenMinds token 预算折叠：低于 26 万原样、超 26 万压到低水位并保留用户原文与工具配对", () => {
  const small = heavyHistory(8, 4000)
  expect(enforcePirtenTokenBudget(small, { maxTokens: 260000, estimate: estimateContextBudgetTokens })).toBe(small)

  const big = heavyHistory(45, 26000) // 约 45*2.6万*0.29 ≈ 33.9 万输出 token，稳超 26 万
  const initialEst = estimateContextBudgetTokens(big)
  expect(initialEst).toBeGreaterThan(260000)

  const out = enforcePirtenTokenBudget(big, {
    maxTokens: 260000, overheadTokens: 20000, estimate: estimateContextBudgetTokens,
  })
  expect(out).not.toBe(big)
  expect(isPirtenCheckpointItem(out[0])).toBe(true)
  assertPaired(out)
  const text = JSON.stringify(out)
  expect(text).toContain("RULE: 始终保持核心目标不变")
  expect(text).toContain("最新指令：请继续下一步")
  expect(text).toContain("excerpted for context budget")
  expect(estimateContextBudgetTokens(out) + 20000).toBeLessThan(260000)
  // 确定性：同一输入两次折叠字节完全一致
  expect(JSON.stringify(enforcePirtenTokenBudget(big, { maxTokens: 260000, overheadTokens: 20000, estimate: estimateContextBudgetTokens }))).toBe(JSON.stringify(out))
})

test("estimateContextBudgetTokens 对 encrypted_content 与 client_metadata 折算，密文不撑爆预算", () => {
  const withBlobs = [{
    role: "user",
    content: [{ type: "input_text", text: "tiny", encrypted_content: "Q".repeat(3_000_000) }],
    client_metadata: { huge: "M".repeat(1_000_000) },
  }]
  expect(estimateContextBudgetTokens(withBlobs)).toBeLessThan(500)

  const input = [
    { role: "user", content: "hi" },
    ...Array.from({ length: 50 }, () => ({ type: "reasoning", summary: [], encrypted_content: "E".repeat(2_000_000) })),
    { role: "user", content: "end" },
  ]
  expect(enforcePirtenTokenBudget(input, { maxTokens: 260000, estimate: estimateContextBudgetTokens })).toBe(input)
})

test("OpenMinds loader 默认仅对大 token Responses 折叠，不开轮数学习；选项与非 Responses 排除", async () => {
  const original = globalThis.fetch
  for (const [options, expectFold] of [[{}, true], [{ openmindsTokenFold: false }, false]]) {
    const dir = await mkdtemp(join(tmpdir(), "om-budget-"))
    const sent = []
    try {
      globalThis.fetch = async (input, init) => {
        const body = JSON.parse(typeof init.body === "string" ? init.body : await new Response(init.body).text())
        sent.push(body)
        return Response.json({ status: "completed", output: [] })
      }
      const plugin = await OpenMindsPlugin({ directory: dir }, options)
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-openminds-budget" }))
      const url = `${SITES.openminds.baseUrl}/responses`

      const smallInput = [{ role: "user", content: "hello" }]
      const resSmall = await client.fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: smallInput }),
      })
      expect(resSmall.status).toBe(200)
      expect(sent.at(-1).input).toEqual(smallInput)

      const bigInput = heavyHistory(45, 26000)
      const res = await client.fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: bigInput }),
      })
      expect(res.status).toBe(200)
      if (expectFold) {
        expect(isPirtenCheckpointItem(sent.at(-1).input[0])).toBe(true)
        assertPaired(sent.at(-1).input)
      } else {
        expect(sent.at(-1).input).toEqual(bigInput)
      }

      // 自定义较低预算（15 万以内的小输入在默认 26 万不折、10 万预算折叠）
      const midInput = heavyHistory(20, 20000)
      await client.fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: midInput }),
      })
      const defaultFoldedMid = isPirtenCheckpointItem(sent.at(-1).input[0])
      if (expectFold) expect(defaultFoldedMid).toBe(false)

      if (expectFold) {
        const pluginLow = await OpenMindsPlugin({ directory: dir }, { openmindsTokenBudget: 100000 })
        const clientLow = await pluginLow.auth.loader(async () => ({ type: "api", key: "sk-openminds-budget" }))
        await clientLow.fetch(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.1-sol", input: midInput }),
        })
        expect(isPirtenCheckpointItem(sent.at(-1).input[0])).toBe(true)
      }

      // Chat Completions 不受影响
      await client.fetch(`${SITES.openminds.baseUrl}/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "z".repeat(400000) }] }),
      })
      expect(sent.at(-1).messages.length).toBe(1)

      // conversationLimits 仍为 false：没有轮次学习文件落盘
      expect(await readdir(dir)).not.toContain("xingchi-turn-limits.json")
    } finally {
      globalThis.fetch = original
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test("非 OpenMinds 站点（KEY RUO）不受 openmindsTokenBudget 影响", async () => {
  const original = globalThis.fetch
  const dir = await mkdtemp(join(tmpdir(), "kr-notf-"))
  let sentBody
  try {
    globalThis.fetch = async (input, init) => {
      sentBody = JSON.parse(typeof init.body === "string" ? init.body : await new Response(init.body).text())
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await KeyRuoPlugin({ directory: dir }, { openmindsTokenBudget: 100000 })
    const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-keyruo-notf" }))
    const input = [{ role: "user", content: "hi" }, ...heavyHistory(12, 20000)]
    await client.fetch(`${SITES.keyruo.baseUrl}/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input }),
    })
    expect(sentBody.input.length).toBe(input.length) // KEY RUO 只按 85 模型条目轮数打包，12 轮不折；也不会按 openmindsTokenBudget 折
  } finally {
    globalThis.fetch = original
    await rm(dir, { recursive: true, force: true })
  }
})
