// Non-blocking Codex CLI version profile manager (Aether-style release
// verification). Request hot paths only read cliVersion from memory; npm
// metadata checks run on unref'd timers and never block requests. Failures or
// unverified metadata keep the previous version.

import fs from "node:fs"
import path from "node:path"

import {
  CODEX_BUILTIN_VERSION,
  CODEX_MIN_VERSION,
  compareCodexVersions,
  isValidCodexVersion,
} from "./codex-fingerprint.mjs"

const CODEX_PACKAGE = "@openai/codex"
const CODEX_NPM_URL = "https://registry.npmjs.org/@openai%2Fcodex/latest"
const PLATFORM_TARGETS = [
  "darwin-arm64", "darwin-x64",
  "linux-arm64", "linux-x64",
  "win32-arm64", "win32-x64",
]
const MAX_RELEASE_BYTES = 256 * 1024
const RETRY_MS = 15 * 60_000
const DEFAULT_REFRESH_MS = 24 * 60 * 60_000

// Verifies that this is really @openai/codex and that all six official
// platform packages are published at the exact matching release version.
export function parseCodexNpmRelease(data) {
  if (!data || typeof data !== "object" || data.name !== CODEX_PACKAGE) return null
  const version = typeof data.version === "string" ? data.version.trim() : ""
  if (!isValidCodexVersion(version) || compareCodexVersions(version, CODEX_MIN_VERSION) < 0) return null
  const optional = data.optionalDependencies
  if (!optional || typeof optional !== "object") return null
  for (const target of PLATFORM_TARGETS) {
    if (optional[`${CODEX_PACKAGE}-${target}`] !== `npm:${CODEX_PACKAGE}@${version}-${target}`) return null
  }
  return version
}

export class CodexVersionManager {
  constructor(opts = {}) {
    this.builtin = isValidCodexVersion(opts.builtin) ? String(opts.builtin).trim() : CODEX_BUILTIN_VERSION
    const fixed = typeof opts.fixed === "string" ? opts.fixed.trim() : ""
    this.fixed = isValidCodexVersion(fixed) ? fixed : ""
    this.refreshMs = Math.max(60_000, Number(opts.refreshMs) || DEFAULT_REFRESH_MS)
    this.initialDelayMs = Math.max(0, Number(opts.initialDelayMs ?? 2000))
    this.cacheFile = opts.cacheFile || ""
    this.fetchImpl = opts.fetchImpl || globalThis.fetch
    this.version = this.fixed || this.builtin
    this.checkedAt = 0
    this.lastAttemptAt = 0
    this.lastError = ""
    this.lastSource = this.fixed ? "fixed" : "builtin"
    this.inflight = null
    this.timer = null
    this._restoreCache()
  }

  get cliVersion() {
    return this.fixed || this.version
  }

  _restoreCache() {
    if (!this.cacheFile || this.fixed) return
    try {
      const stat = fs.statSync(this.cacheFile)
      if (stat.size > 64 * 1024) return
      const cached = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"))
      const version = typeof cached?.version === "string" ? cached.version.trim() : ""
      // Never let an old disk cache pull the profile below builtin or the gateway floor.
      if (isValidCodexVersion(version) &&
          compareCodexVersions(version, this.builtin) >= 0 &&
          compareCodexVersions(version, CODEX_MIN_VERSION) >= 0) {
        this.version = version
        this.checkedAt = Number(cached.checkedAt) || stat.mtimeMs
        this.lastSource = "cache"
      }
    } catch {}
  }

  _saveCache() {
    if (!this.cacheFile) return
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true })
      const temporary = `${this.cacheFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      fs.writeFileSync(temporary, JSON.stringify({ version: this.version, checkedAt: this.checkedAt }), { mode: 0o600 })
      fs.renameSync(temporary, this.cacheFile)
    } catch {}
  }

  start() {
    this._started = true
    if (this.fixed || this.timer) return
    this._schedule(this.initialDelayMs)
  }

  stop() {
    this._started = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  _schedule(delay) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.refresh().catch(() => {})
    }, delay)
    if (this.timer.unref) this.timer.unref()
  }

  _nextDelay(now) {
    if (this.lastError) return Math.max(0, this.lastAttemptAt + RETRY_MS - now)
    return this.checkedAt ? Math.max(0, this.checkedAt + this.refreshMs - now) : 0
  }

  async refresh(force = false) {
    if (this.fixed) return this.cliVersion
    if (this.inflight) return this.inflight
    const now = Date.now()
    const delay = this._nextDelay(now)
    if (!force && delay > 0) return this.version

    this.lastAttemptAt = now
    this.inflight = this._fetchAndApply().finally(() => {
      this.inflight = null
      // Keep periodic refresh alive only while start() is active.
      if (this._started) this._schedule(this._nextDelay(Date.now()))
    })
    return this.inflight
  }

  async _getText(url) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    try {
      const res = await this.fetchImpl(url, {
        signal: ctrl.signal,
        redirect: "follow",
        headers: { accept: "application/json", "user-agent": "magpie-plugin-gateways" },
      })
      if (!res || !res.ok) throw new Error(`${url} answered ${res ? res.status : "nothing"}`)
      const length = Number(res.headers?.get?.("content-length") || 0)
      if (length > MAX_RELEASE_BYTES) throw new Error("release metadata too large")
      const text = await res.text()
      if (text.length > MAX_RELEASE_BYTES) throw new Error("release metadata too large")
      return text
    } finally {
      clearTimeout(timer)
    }
  }

  async _fetchAndApply() {
    try {
      const text = await this._getText(CODEX_NPM_URL)
      const version = parseCodexNpmRelease(JSON.parse(text))
      if (!version) {
        this.lastError = `Codex release metadata failed verification; kept ${this.version}`
        return this.version
      }
      this.checkedAt = Date.now()
      this.lastError = ""
      if (version !== this.version) {
        this.version = version
        this.lastSource = "npm"
      }
      this._saveCache()
      return this.version
    } catch (error) {
      this.lastError = `Codex npm refresh failed: ${error?.message || String(error)}; kept ${this.version}`
      return this.version
    }
  }
}

const sharedManagers = new Map()

// Shared per cache file + fixed pin so the 11 built-in site cards in one host
// process do not each create timers or hammer the npm registry.
export function sharedCodexVersionManager(opts = {}) {
  const cacheFile = opts.cacheFile || ""
  const fixed = isValidCodexVersion(opts.fixed) ? String(opts.fixed).trim() : ""
  const key = `${cacheFile}|${fixed}|${opts.autoRefresh !== false}`
  if (!sharedManagers.has(key)) {
    const manager = new CodexVersionManager({ ...opts, fixed, cacheFile })
    sharedManagers.set(key, manager)
    if (!fixed && opts.autoRefresh !== false) manager.start()
  }
  return sharedManagers.get(key)
}
