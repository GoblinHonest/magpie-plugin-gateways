import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AGIPlugin, OmniAIPlugin, XingchiPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import { countResponsesModelTurns, packResponsesHistory } from "../history.mjs"

function items(n) {
  const out = [{ role: "user", content: [{ type: "input_text", text: "start" }] }]
  for (let i = 0; i < n; i++) {
    out.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: `reply ${i}` }] })
  }
  return out
}

test("packResponsesHistory triggerModelTurns=85：84 不压、第 85 条首次压缩并保留 70 条原生模型条目", () => {
  for (const budget of [100, 105]) {
    const at84 = items(84)
    expect(packResponsesHistory(at84, undefined, budget, { quantum: 15, triggerModelTurns: 85 })).toBe(at84)

    const at85 = items(85)
    const packed85 = packResponsesHistory(at85, undefined, budget, { quantum: 15, triggerModelTurns: 85 })
    expect(packed85).not.toBe(at85)
    expect(countResponsesModelTurns(packed85)).toBe(70)
    expect(packed85[0].role).toBe("user")

    const at90 = packResponsesHistory(items(90), undefined, budget, { quantum: 15, triggerModelTurns: 85 })
    expect(countResponsesModelTurns(at90)).toBe(75)

    // 学到更紧预算（30 < 85）时按学习预算 30 触发与计算保留量
    const learnedAt29 = items(29)
    expect(packResponsesHistory(learnedAt29, undefined, 30, { quantum: 15, triggerModelTurns: 85 })).toBe(learnedAt29)
    const packedAt30 = packResponsesHistory(items(30), undefined, 30, { quantum: 15, triggerModelTurns: 85 })
    expect(countResponsesModelTurns(packedAt30)).toBeLessThan(30)

    // 未配置 triggerModelTurns 的调用保持原行为（第 100/105 条才触发）
    const untouched = items(budget - 1)
    expect(packResponsesHistory(untouched, undefined, budget, { quantum: 15 })).toBe(untouched)
  }
})

test("星驰、AGI 与 OmniAI loader 默认从第 85 条模型条目起提前压缩，84 条原样发送（KEY RUO 改走 sessionContinuity 无损折叠，见 keyruo-limits.test.mjs）", async () => {
  const original = globalThis.fetch
  for (const [factory, site] of [
    [XingchiPlugin, SITES.xingchi],
    [AGIPlugin, SITES.agi],
    [OmniAIPlugin, SITES.omniai],
  ]) {
    expect(site.packTriggerModelTurns).toBe(85)
    const dir = await mkdtemp(join(tmpdir(), "pack85-"))
    const seen = []
    try {
      globalThis.fetch = async (input, init) => {
        const body = JSON.parse(typeof init.body === "string" ? init.body : await new Response(init.body).text())
        seen.push(countResponsesModelTurns(body.input))
        return Response.json({ status: "completed", output: [] })
      }
      const plugin = await factory({ directory: dir }, {})
      const client = await plugin.auth.loader(async () => ({ type: "api", key: `sk-${site.id}-pack85` }))
      for (const n of [84, 85]) {
        const res = await client.fetch(`${site.baseUrl}/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.1-sol", input: items(n), stream: false }),
        })
        expect(res.status).toBe(200)
      }
      expect(seen).toEqual([84, 70])
    } finally {
      globalThis.fetch = original
      await rm(dir, { recursive: true, force: true })
    }
  }
})
