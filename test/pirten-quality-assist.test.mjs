import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { OpenMindsPlugin, PirtenPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import {
  PIRTEN_CHECKPOINT_HEADER,
  PIRTEN_QUALITY_ASSIST_MARK,
  countGenuinePirtenUserPrompts,
  withPirtenQualityAssist,
} from "../pirten-continuity.mjs"

const base = SITES.pirten.baseUrl
const model = "gpt-6.3-astra"
const MARK = PIRTEN_QUALITY_ASSIST_MARK
const parseBody = init => JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))

async function withDirectory(check) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-qa-"))
  try {
    await check(directory)
  } finally {
    const target = await realpath(directory)
    const within = relative(await realpath(tmpdir()), target)
    if (isAbsolute(within) || within.startsWith("..") || !within.startsWith("pirten-qa-")) {
      throw new Error("Fixture cleanup escaped its temporary directory")
    }
    await rm(target, { recursive: true, force: true })
  }
}

function makeSegments(modelSegments, extraUsers = []) {
  const input = [{ role: "user", content: "初始真实任务：修复登录模块" }]
  for (let i = 1; i <= modelSegments; i++) {
    input.push({ type: "reasoning", id: `rs_${i}`, summary: [] })
    input.push({ type: "function_call", id: `fc_${i}`, call_id: `c_${i}`, name: "shell", arguments: "{}" })
    input.push({ type: "function_call_output", call_id: `c_${i}`, output: "ok" })
  }
  for (const text of extraUsers) input.push({ role: "user", content: text })
  return input
}

test("真实用户提问计数剥掉系统包装、子代理通知与检查点归档", () => {
  const input = [
    { role: "user", content: "<environment_context>cwd=/repo</environment_context>" },
    { role: "user", content: "<system-reminder>be careful</system-reminder>" },
    { role: "user", content: "<subagent_notification>{\"status\":\"completed\"}</subagent_notification>" },
    { role: "user", content: "包装里夹带真问题\n<environment_context>x</environment_context>" },
    { role: "user", content: PIRTEN_CHECKPOINT_HEADER + "{\"a\":1}</pirten-continuation-checkpoint>" },
    { role: "user", content: [{ type: "input_text", text: "第二条真实提问" }] },
  ]
  expect(countGenuinePirtenUserPrompts(input)).toBe(2)
})

test("withPirtenQualityAssist 未达标追加末尾且不重复，达标原样返回，区分主/子文案且无 429 公告", () => {
  const shortMain = withPirtenQualityAssist({
    instructions: "原始 instructions",
    input: makeSegments(3, ["<subagent_notification>done</subagent_notification>"]),
  })
  expect(shortMain.instructions.startsWith("原始 instructions\n\n" + MARK)).toBe(true)
  expect(shortMain.instructions).toContain("向用户提出具体问题并等待真实回复")
  expect(shortMain.instructions).not.toContain("429")
  expect(withPirtenQualityAssist(shortMain).instructions).toBe(shortMain.instructions)

  const shortSub = withPirtenQualityAssist({
    instructions: "子任务说明",
    input: makeSegments(2),
    client_metadata: { parent_thread_id: "parent-t", thread_id: "child-t" },
  })
  expect(shortSub.instructions).toContain("可向主代理提出具体问题")
  expect(shortSub.instructions).toContain("完成分配模块后正常汇报结束，不为凑轮数硬撑")
  expect(shortSub.instructions).not.toContain("向主代理提出具体问题并等待其真实回复")

  // 15 个模型段但只有 1 条真实用户提问（其余被包装剥掉）：仍触发并只提提问不足。
  const onlyUserShort = withPirtenQualityAssist({
    input: makeSegments(15, ["<environment_context>x</environment_context>"]),
  })
  expect(onlyUserShort.instructions).toContain(MARK)
  expect(onlyUserShort.instructions).not.toContain("请继续完成计划中的步骤")
  expect(onlyUserShort.instructions).toContain("向用户提出具体问题")

  // 两条都达标：完全不改写。
  const enough = { instructions: "原始", input: makeSegments(15, ["真实追问第二条"]) }
  expect(withPirtenQualityAssist(enough)).toBe(enough)
})

test("loader 默认开启：只注入 Pirten 出站请求、不写进聊天历史，pirtenQualityAssist:false 与 OpenMinds 不注入", async () => {
  await withDirectory(async directory => {
    const seen = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const plugin = await PirtenPlugin({ directory }, { toolProbe: false, codexFingerprint: "off" })
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-qa" }))
      const post = (input, extraHeaders = {}, extraBody = {}) => client.fetch(`${base}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: JSON.stringify({ model, instructions: "BASE_PROMPT", input, stream: false, ...extraBody }),
      })

      // 第 1 次：不达标 → 注入；客户端下一轮 input 不含提醒（提醒只活在出站 instructions）。
      expect((await post(makeSegments(2))).status).toBe(200)
      expect(seen[0].body.instructions).toContain(MARK)
      expect(seen[0].body.input.some(i => JSON.stringify(i).includes(MARK))).toBe(false)

      // 第 2 次：增长到 15 段且 2 真实提问 → 出站 instructions 恢复原样（不被 originalText 残留污染）。
      expect((await post(makeSegments(15, ["第二条真实用户补充"])) ).status).toBe(200)
      expect(seen[1].body.instructions).toBe("BASE_PROMPT")

      // 子代理短会话默认开启 → 子代理稳妥文案。
      expect((await post(makeSegments(3), { "thread-id": "sub-thread-1" }, {
        client_metadata: { parent_thread_id: "parent-t", thread_id: "sub-thread-1" },
      })).status).toBe(200)
      expect(seen[2].body.instructions).toContain("可向主代理提出具体问题")
      expect(seen[2].body.instructions).not.toContain("429")

      // 显式关闭 pirtenQualityAssist:false → 不注入。
      const offPlugin = await PirtenPlugin({ directory }, { toolProbe: false, codexFingerprint: "off", pirtenQualityAssist: false })
      const offClient = await offPlugin.auth.loader(async () => ({ type: "api", key: "sk-qa-off" }))
      expect((await offClient.fetch(`${base}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, instructions: "BASE_PROMPT", input: makeSegments(2), stream: false }),
      })).status).toBe(200)
      expect(seen[3].body.instructions).toBe("BASE_PROMPT")

      // OpenMinds 等其他站点不受影响。
      const omPlugin = await OpenMindsPlugin({ directory }, { toolProbe: false, codexFingerprint: "off" })
      const omClient = await omPlugin.auth.loader(async () => ({ type: "api", key: "sk-qa-om" }))
      expect((await omClient.fetch(`${SITES.openminds.baseUrl}/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, instructions: "OM_PROMPT", input: makeSegments(2), stream: false }),
      })).status).toBe(200)
      expect(seen[4].body.instructions).toBe("OM_PROMPT")
    } finally {
      globalThis.fetch = original
    }
  })
})
