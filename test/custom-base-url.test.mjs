import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  AGIPlugin, ApifuliPlugin, ApikeyCasaPlugin, ChatflowsAIPlugin, JarvisAIPlugin, KeyRuoPlugin,
  OmniAIPlugin, OpenMindsPlugin, PirtenPlugin, QingxiangPlugin, XingchiPlugin,
} from "../index.mjs"
import { SITES, resolveSiteBaseUrl } from "../sites.mjs"

const CASES = [
  ["xingchi", XingchiPlugin, "xingchiBaseUrl"],
  ["chatflowsai", ChatflowsAIPlugin, "chatflowsaiBaseUrl"],
  ["omniai", OmniAIPlugin, "omniaiBaseUrl"],
  ["apifuli", ApifuliPlugin, "apifuliBaseUrl"],
  ["apikey-casa", ApikeyCasaPlugin, "apikeyCasaBaseUrl"],
  ["qingxiang", QingxiangPlugin, "qingxiangBaseUrl"],
  ["openminds", OpenMindsPlugin, "openmindsBaseUrl"],
  ["agi", AGIPlugin, "agiBaseUrl"],
  ["keyruo", KeyRuoPlugin, "keyruoBaseUrl"],
  ["pirten", PirtenPlugin, "pirtenBaseUrl"],
  ["jarvisai", JarvisAIPlugin, "jarvisaiBaseUrl"],
]

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

test("11 个供应商各自通过 xxxBaseUrl 覆盖 API 地址", async () => {
  for (const [id, factory, option] of CASES) {
    const custom = `https://custom-${id}.example/v1/`
    const plugin = await factory({}, { [option]: custom })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-key", metadata: { site: id } }))
    expect(loader.baseURL).toBe(`https://custom-${id}.example/v1`)
  }
})

test("自定义地址按站点隔离，旧的全局 baseUrl 不再生效", async () => {
  const custom = "https://proxy.example/v1"
  const ignored = { baseUrl: "https://legacy.example/v1" }
  const pirten = await PirtenPlugin({}, { ...ignored, pirtenBaseUrl: custom, xingchiBaseUrl: "https://xingchi.example/v1" })
  expect((await pirten.auth.loader(async () => ({ type: "api", key: "k", metadata: { site: "pirten" } }))).baseURL)
    .toBe(custom)
  const omni = await OmniAIPlugin({}, { ...ignored, pirtenBaseUrl: custom })
  expect((await omni.auth.loader(async () => ({ type: "api", key: "k", metadata: { site: "omniai" } }))).baseURL)
    .toBe(SITES.omniai.baseUrl)
  const xingchi = await XingchiPlugin({}, ignored)
  expect((await xingchi.auth.loader(async () => ({ type: "api", key: "k", metadata: { site: "xingchi" } }))).baseURL)
    .toBe(SITES.xingchi.baseUrl)
})

test("自定义 API 地址用于列模型和模型 api.url，非法地址回退默认值", async () => {
  const custom = "https://custom-chatflows.example/v1"
  const requested = []
  await withFetch(async url => {
    requested.push(String(url))
    return Response.json({ data: [{ id: "gpt-6.1-sol" }] })
  }, async () => {
    const plugin = await ChatflowsAIPlugin({}, { chatflowsaiBaseUrl: custom })
    const auth = { type: "api", key: "fixture-key", metadata: { site: "chatflowsai" } }
    const models = await plugin.provider.models({ models: {} }, { auth })
    expect(models["gpt-6.1-sol"].api.url).toBe(custom)
    expect(requested).toEqual([`${custom}/models`])
  })
  const originalWarn = console.warn
  console.warn = () => {}
  try {
    expect(resolveSiteBaseUrl(SITES.omniai, { omniaiBaseUrl: "ftp://bad.example/v1" }))
      .toBe(SITES.omniai.baseUrl)
    expect(resolveSiteBaseUrl(SITES.omniai, { omniaiBaseUrl: "https://bad.example/v1?x=1" }))
      .toBe(SITES.omniai.baseUrl)
  } finally {
    console.warn = originalWarn
  }
})

test("自定义 API 地址不会改变浏览器登录使用的官方面板", () => {
  const script = `
    import { mock } from "bun:test"
    const launches = []
    mock.module(${JSON.stringify(new URL("../browser.mjs", import.meta.url).href)}, () => ({
      openBrowserSession: async (url, options) => {
        launches.push({ url, targetPrefix: options.targetPrefix })
        return { session: async () => ({}), close: async () => {} }
      },
    }))
    const { PirtenPlugin } = await import(${JSON.stringify(new URL("../index.mjs", import.meta.url).href)})
    const plugin = await PirtenPlugin({}, { pirtenBaseUrl: "https://proxy.example/v1" })
    await plugin.auth.methods.find(method => method.type === "oauth").authorize()
    console.log(JSON.stringify(launches))
  `
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10000 })
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual([
    { url: `${SITES.pirten.panelSite}/login`, targetPrefix: `${SITES.pirten.panelSite}/` },
  ])
})
