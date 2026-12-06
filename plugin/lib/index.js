// dsh-go plugin: CodeBuddy CLI → OpenAI-compatible bridge.
//
// Runs inside the DSH engine (Node). The app draws the panel/strip declared in
// package.json and calls these handlers; the bridge itself (lib/bridge.mjs) is a
// child process this plugin keeps alive.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-go-codebuddy-bridge'

const HOME = os.homedir()
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh')
const DATA_DIR = path.join(DSH_HOME, 'dsh-go', 'codebuddy-bridge')
const CONFIG_FILE = path.join(DATA_DIR, 'config.json')
const LOG_FILE = path.join(DATA_DIR, 'supervisor.log')
const BRIDGE = path.join(path.dirname(new URL(import.meta.url).pathname), 'bridge.mjs')
const CORDIS_DIR = path.join(HOME, '.codebuddy')
const LOGIN_PORT = 8874

const DEFAULT_CONFIG = {
  port: 8899,
  site: 'internal',
  models: ['default', 'deepseek-v4.1-flash', 'glm-5.3', 'kimi-k3']
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function log(line) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`)
  } catch {}
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return { ...DEFAULT_CONFIG, ...raw, models: Array.isArray(raw.models) && raw.models.length ? raw.models : DEFAULT_CONFIG.models }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2))
  } catch (error) {
    log(`saveConfig failed: ${error.message}`)
  }
  return next
}

// ---------- CodeBuddy CLI ----------

function findCli() {
  const explicit = (loadConfig().cli || process.env.CB_CLI || '').trim()
  const candidates = [
    explicit,
    path.join(HOME, '.codebuddy-cli', 'bin', 'codebuddy'),
    path.join(HOME, '.local', 'bin', 'codebuddy'),
    '/usr/local/bin/codebuddy',
    '/usr/bin/codebuddy'
  ]
  for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
    candidates.push(path.join(dir, 'codebuddy'))
  }
  for (const file of candidates.filter(Boolean)) {
    try {
      fs.accessSync(file, fs.constants.X_OK)
      return file
    } catch {}
  }
    try {
    const found = commandPath('codebuddy')
    if (found) return found
  } catch {}
  return ''
}

function commandPath(name) {
  try {
    return execFileSync('sh', ['-c', `command -v ${name}`], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

let versionCache = { at: 0, cli: '', value: '' }

async function cliVersion(cli) {
  if (!cli) return ''
  if (versionCache.cli === cli && Date.now() - versionCache.at < 60_000) return versionCache.value
  const value = await new Promise((resolve) => {
    let out = ''
    let done = false
    const child = spawn(cli, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const timer = setTimeout(() => { finish('') }, 5000)
    const finish = (text) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.kill('SIGKILL') } catch {}
      resolve(text)
    }
    child.stdout.on('data', (chunk) => { out += chunk })
    child.on('error', () => finish(''))
    child.on('close', () => {
      const match = out.match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)
      finish(match ? match[1] : '')
    })
  })
  versionCache = { at: Date.now(), cli, value }
  return value
}

// Login state: the CLI caches the signed-in account under ~/.codebuddy/local_storage.
let loginCache = { at: 0, value: { loggedIn: false, userId: '' } }

function readLogin() {
  if (Date.now() - loginCache.at < 20_000) return loginCache.value
  let value = { loggedIn: false, userId: '' }
  try {
    const dir = path.join(CORDIS_DIR, 'local_storage')
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.info')) continue
      const text = fs.readFileSync(path.join(dir, file), 'utf8')
      if (!text.includes('"userId"')) continue
      const parsed = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const hit = list.find((item) => item && typeof item.userId === 'string' && item.userId)
      if (hit) {
        value = { loggedIn: true, userId: hit.userId }
        break
      }
    }
  } catch {}
  loginCache = { at: Date.now(), value }
  return value
}

// Model catalog: the CLI caches the account's model directory under
// ~/.codebuddy/local_storage. Enterprise-only and non-chat entries are skipped.
let catalogCache = { at: 0, value: [] }

function readCatalog() {
  if (Date.now() - catalogCache.at < 15_000) return catalogCache.value
  const list = []
  try {
    const dir = path.join(CORDIS_DIR, 'local_storage')
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.info')) continue
      const text = fs.readFileSync(path.join(dir, file), 'utf8')
      if (!text.includes('"userId"') || !text.includes('"models"')) continue
      const parsed = JSON.parse(text)
      const entries = Array.isArray(parsed) ? parsed : [parsed]
      const account = entries.find((item) => item && item.data && Array.isArray(item.data.models))
      if (!account) continue
      const seen = new Set()
      for (const model of account.data.models) {
        const id = typeof model?.id === 'string' ? model.id.trim() : ''
        if (!id || seen.has(id)) continue
        const labels = Array.isArray(model.labels) ? model.labels : []
        if (labels.includes('enterprise:selfhost')) continue
        if (model.supportsToolCall !== true) continue
        seen.add(id)
        list.push({
          id,
          name: typeof model.name === 'string' && model.name ? model.name : id,
          context: Number(model.maxInputTokens) || 0
        })
      }
      break
    }
  } catch {}
  // Keep the synthetic default (no --model) first, then the catalog order.
  list.sort((a, b) => (a.id === 'default' ? -1 : b.id === 'default' ? 1 : 0))
  catalogCache = { at: Date.now(), value: list }
  return list
}

function cliEnv(site) {
  const env = { ...process.env }
  if (site === 'external') delete env.CODEBUDDY_INTERNET_ENVIRONMENT
  else env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal'
  return env
}

// ---------- bridge process ----------

let bridgeChild = null
let bridgeTimer = null

async function bridgeHealthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
    return res.ok
  } catch {
    return false
  }
}

async function portHealthy(port) {
  return bridgeHealthy(port)
}

function spawnBridge(cfg) {
  if (bridgeChild) return
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const out = fs.openSync(path.join(DATA_DIR, 'bridge.log'), 'a')
  try {
    bridgeChild = spawn(process.execPath, [BRIDGE], {
      cwd: DATA_DIR,
      env: {
        ...process.env,
        CB_PORT: String(cfg.port),
        CB_SITE: cfg.site,
        CB_MODELS: cfg.models.join(',')
      },
      stdio: ['ignore', out, out]
    })
    log(`bridge spawn pid=${bridgeChild.pid} port=${cfg.port} site=${cfg.site}`)
  } catch (error) {
    log(`bridge spawn failed: ${error.message}`)
    bridgeChild = null
  } finally {
    try { fs.closeSync(out) } catch {}
  }
  if (bridgeChild) {
    bridgeChild.on('exit', (code, signal) => {
      log(`bridge exit code=${code} signal=${signal}`)
      bridgeChild = null
    })
    bridgeChild.on('error', (error) => {
      log(`bridge error: ${error.message}`)
      bridgeChild = null
    })
  }
}

async function tick() {
  const cfg = loadConfig()
  if (bridgeChild) return
  if (await bridgeHealthy(cfg.port)) return
  spawnBridge(cfg)
}

function startSupervisor() {
  tick().catch(() => {})
  bridgeTimer = setInterval(() => { tick().catch(() => {}) }, 15_000)
  log('supervisor started')
}

function stopSupervisor() {
  if (bridgeTimer) clearInterval(bridgeTimer)
  bridgeTimer = null
  if (bridgeChild) {
    try { bridgeChild.kill('SIGTERM') } catch {}
    bridgeChild = null
  }
}

function restartBridge() {
  if (bridgeChild) {
    try { bridgeChild.kill('SIGTERM') } catch {}
    bridgeChild = null
  }
  const cfg = loadConfig()
  spawnBridge(cfg)
}

// ---------- login helper (temporary `codebuddy --serve`) ----------

let loginChild = null
let loginUrl = ''
let loginCleanupTimer = null
let loginPollTimer = null

async function ensureLoginServe(site) {
  if (loginChild) return true
  const cli = findCli()
  if (!cli) return false
  loginChild = spawn(cli, ['--serve', '--port', String(LOGIN_PORT), '--auth', 'none'], {
    env: cliEnv(site),
    stdio: 'ignore'
  })
  loginChild.on('exit', () => { loginChild = null })
  for (let i = 0; i < 45; i += 1) {
    if (await portHealthy(LOGIN_PORT)) return true
    await sleep(300)
  }
  return false
}

function stopLoginServe() {
  if (loginCleanupTimer) clearTimeout(loginCleanupTimer)
  if (loginPollTimer) clearInterval(loginPollTimer)
  loginCleanupTimer = null
  loginPollTimer = null
  if (loginChild) {
    try { loginChild.kill('SIGTERM') } catch {}
    loginChild = null
  }
}

async function prepareLogin() {
  const cfg = loadConfig()
  if (!(await ensureLoginServe(cfg.site))) return ''
  const response = await fetch(`http://127.0.0.1:${LOGIN_PORT}/api/v1/auth/account/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-codebuddy-request': '1' },
    body: JSON.stringify({ method: cfg.site === 'external' ? 'external' : 'internal' })
  })
  const body = await response.json().catch(() => null)
  const url = body?.data?.authUrl
  if (!url) return ''
  loginUrl = url
  if (loginTimerGuard) clearTimeout(loginTimerGuard)
  // Keep the temporary server alive long enough to finish the browser flow.
  loginPollTimer = setInterval(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${LOGIN_PORT}/api/v1/auth/account/status`, { headers: { 'x-codebuddy-request': '1' } })
      const data = await res.json()
      if (data?.data?.authenticated) {
        loginCache = { at: 0, value: { loggedIn: false, userId: '' } }
        stopLoginServe()
      }
    } catch {}
  }, 4000)
  loginTimerGuard = setTimeout(stopLoginServe, 6 * 60 * 1000)
  return url
}

let loginTimerGuard = null

// ---------- CLI install ----------

async function installCli(signal) {
  if (findCli()) return 'already'
  const prefix = path.join(HOME, '.codebuddy-cli')
  const code = await new Promise((resolve) => {
    let settled = false
    const child = spawn('npm', ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '@tencent-ai/codebuddy-code@latest'], {
      env: process.env,
      stdio: ['ignore', 'ignore', 'ignore']
    })
    const timer = setTimeout(() => { finish(124) }, 52_000)
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill('SIGKILL') } catch {}
      resolve(value)
    }
    child.on('error', () => finish(127))
    child.on('close', (value) => finish(value))
    if (signal) signal.addEventListener('abort', () => finish(130), { once: true })
  })
  versionCache = { at: 0, cli: '', value: '' }
  return code === 0 ? 'ok' : code === 124 ? 'timeout' : 'fail'
}

// ---------- plugin ----------

export function apply(ctx) {
  startSupervisor()
  ctx.effect(() => () => stopSupervisor())

  ctx.inject(['dshGo'], (ctx) => {
    const zh = (event) => !String(event?.locale || '').startsWith('en')

    ctx.dshGo.panel('bridge', {
      view: (scope, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        return {
          type: 'stack',
          title: en ? 'CodeBuddy Bridge' : 'CodeBuddy 桥',
          children: [
            {
              type: 'keyValue',
              items: [
                { label: en ? 'Status' : '状态', value: { $: 'data.state' } },
                { label: en ? 'Base URL' : '地址', value: { $: 'data.baseUrl' } },
                { label: 'CLI', value: { $: 'data.cli' } },
                { label: en ? 'Account' : '账号', value: { $: 'data.account' } },
                { label: en ? 'Models' : '模型', value: { $: 'data.models' } }
              ]
            },
            {
              type: 'actions',
              items: [
                { label: en ? 'Restart' : '重启桥', action: 'restart' },
                { label: en ? 'Copy URL' : '复制地址', action: 'copy-url' }
              ]
            },
            {
              type: 'actions',
              items: [
                { label: en ? 'Fetch models' : '获取模型', action: 'fetch-models' },
                { label: en ? 'Reset models' : '恢复默认', action: 'default-models' }
              ]
            },
            {
              type: 'actions',
              items: [
                { label: en ? 'Log in' : '登录', action: 'login' },
                { label: en ? 'Open login' : '打开登录页', action: 'open-login' },
                { label: en ? 'Install CLI' : '安装 CLI', action: 'install' }
              ]
            },
            {
              type: 'options',
              id: 'site',
              options: [
                { label: en ? 'China' : '国内版', value: 'internal' },
                { label: en ? 'International' : '国际版', value: 'external' }
              ],
              selected: { $: 'data.siteValue' }
            },
            {
              type: 'callout',
              tone: 'info',
              text: en
                ? 'Settings › Models › Add channel: OpenAI, paste the Base URL, any key (e.g. cb-local).'
                : '设置 › 模型 › 添加渠道：协议选 OpenAI，地址填上面的 Base URL，Key 随便填（如 cb-local）。'
            }
          ]
        }
      },
      data: (scope, emit, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        const push = async () => {
          const cfg = loadConfig()
          const cli = findCli()
          const version = await cliVersion(cli)
          const login = readLogin()
          const up = await bridgeHealthy(cfg.port)
          emit({
            state: up
              ? (login.loggedIn ? (en ? 'running' : '运行中') : (en ? 'running, not logged in' : '运行中，未登录'))
              : (en ? 'stopped' : '未运行'),
            baseUrl: `http://127.0.0.1:${cfg.port}/v1`,
            cli: version ? `v${version}` : (en ? 'not installed' : '未安装'),
            account: login.loggedIn ? `${login.userId.slice(0, 8)}…` : (en ? 'not logged in' : '未登录'),
            models: `${cfg.models.length} / ${readCatalog().length}`,
            siteValue: cfg.site === 'external' ? 'external' : 'internal'
          })
        }
        push()
        const timer = setInterval(push, 20_000)
        return () => clearInterval(timer)
      },
      actions: {
        restart: () => {
          restartBridge()
          return { toast: '已经重启', refresh: true }
        },
        'copy-url': () => {
          const cfg = loadConfig()
          return { copy: `http://127.0.0.1:${cfg.port}/v1`, toast: '地址已复制' }
        },
        'fetch-models': (scope, event) => {
          const list = readCatalog()
          if (!list.length) return { toast: zh(event) ? '没读到模型目录，先登录并跑一次 CLI' : 'No catalog yet — log in first' }
          saveConfig({ models: list.map((item) => item.id) })
          restartBridge()
          return { toast: `已导入 ${list.length} 个模型，去渠道点「获取模型」`, refresh: true }
        },
        'default-models': () => {
          saveConfig({ models: [...DEFAULT_CONFIG.models] })
          restartBridge()
          return { toast: '已恢复默认 4 个模型', refresh: true }
        },
        'open-login': (scope, event) => {
          if (!/^https:\/\//.test(loginUrl)) return { toast: zh(event) ? '先点「登录」拿链接' : 'Tap Log in first' }
          return { link: loginUrl }
        },
        login: (scope, event) => ({
          pending: { label: zh(event) ? '正在准备登录' : 'Preparing login', timeoutMs: 60_000 },
          result: async (signal) => {
            try {
              const url = await prepareLogin()
              if (signal?.aborted) return { toast: '已取消' }
              if (!url) return { toast: '没拿到登录链接，检查 CLI 是否装好' }
              return { copy: url, toast: '链接已复制，去浏览器打开完成登录' }
            } catch (error) {
              log(`login failed: ${error.message}`)
              return { toast: '登录准备失败，稍后再试' }
            }
          }
        }),
        install: (scope, event) => ({
          pending: { label: zh(event) ? '正在安装 CLI' : 'Installing CLI', timeoutMs: 58_000 },
          result: async (signal) => {
            const status = await installCli(signal)
            if (status === 'already') return { toast: '已经装好了', refresh: true }
            if (status === 'ok') return { toast: 'CLI 装好了', refresh: true }
            if (status === 'timeout') return { toast: '安装还没结束，稍后再点一次' }
            return { toast: '安装失败，检查网络后重试' }
          }
        }),
        site: (scope, event) => {
          const value = event?.value?.value ?? event?.value
          const site = value === 'external' ? 'external' : 'internal'
          saveConfig({ site })
          restartBridge()
          return { toast: site === 'external' ? '已切到国际版' : '已切到国内版', refresh: true }
        }
      }
    })
  })
}
