#!/usr/bin/env node
// CodeBuddy CLI → OpenAI 兼容桥
//
// 在本机把 CodeBuddy CLI（codebuddy / cbc）包装成一个 OpenAI Chat Completions
// 服务，供 dsh-go 的「设置 › 模型 › 添加渠道」使用。
//
// 一次请求 = 一次 `codebuddy --print --json-schema ...` 调用：把 DSH 的
// system / 历史消息 / 工具定义装进一个 JSON 信封，模型用 CLI 内置的
// StructuredOutput 工具提交 {"text","toolCalls"}，再翻译回 OpenAI 格式。
//
// 环境变量：
//   CB_PORT        监听端口，默认 8899（只绑定 127.0.0.1）
//   CB_CLI         codebuddy 可执行文件路径，默认自动查找
//   CB_SITE        internal（国内版，默认）/ external（国际版）
//   CB_MODELS      逗号分隔的模型 id 列表，默认见 DEFAULT_MODELS
//   CB_TIMEOUT_MS  单次 CLI 调用超时，默认 240000
//   CB_KEY         设置后要求 Authorization: Bearer <CB_KEY>；默认不校验
//   CB_FAKE=1      不调用 CLI，返回假回复（自检用）

import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const PORT = Number(process.env.CB_PORT || 8899)
const HOST = '127.0.0.1'
const TIMEOUT_MS = Number(process.env.CB_TIMEOUT_MS || 240000)
const SITE = (process.env.CB_SITE || 'internal').toLowerCase()
const FAKE = process.env.CB_FAKE === '1'
const API_KEY = process.env.CB_KEY || ''
const LOG = path.join(process.cwd(), 'bridge.log')

const DEFAULT_MODELS = [
  'default',
  'deepseek-v4.1-flash',
  'glm-5.3',
  'kimi-k3',
]
const MODELS = (process.env.CB_MODELS || DEFAULT_MODELS.join(','))
  .split(',').map((s) => s.trim()).filter(Boolean)

const SEND_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*'
}

// ---------- 日志 ----------
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`
  try { fs.appendFileSync(LOG, line) } catch {}

}

// ---------- 工具函数 ----------
function findCli() {
  if (process.env.CB_CLI) return process.env.CB_CLI
  const home = process.env.HOME || '/root'
  const candidates = [
    path.join(home, '.codebuddy-cli', 'bin', 'codebuddy'),
    path.join(home, '.local', 'bin', 'codebuddy'),
    '/usr/local/bin/codebuddy',
    '/usr/bin/codebuddy'
  ]
  for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
    candidates.push(path.join(dir, 'codebuddy'))
  }
  for (const file of candidates) {
    try { fs.accessSync(file, fs.constants.X_OK); return file } catch {}
  }
  return 'codebuddy'
}
const CLI = findCli()

const MAX_IMAGES = 6
const MAX_IMAGE_CHARS = 8 * 1024 * 1024

function dataUriOf(part) {
  if (typeof part?.image_url === 'string') return part.image_url
  if (typeof part?.image_url?.url === 'string') return part.image_url.url
  if (typeof part?.url === 'string') return part.url
  if (part?.source?.type === 'base64' && part.source.data) {
    return `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`
  }
  if (typeof part?.data === 'string' && part?.media_type) {
    return `data:${part.media_type};base64,${part.data}`
  }
  return ''
}

function inImage(part, bag) {
  if (!bag || bag.images.length >= MAX_IMAGES) return ''
  const uri = dataUriOf(part)
  if (!uri.startsWith('data:')) return ''
  const at = uri.indexOf(';base64,')
  if (at < 0) return ''
  const mediaType = uri.slice(5, at) || 'image/png'
  const data = uri.slice(at + 8)
  if (!data || data.length > MAX_IMAGE_CHARS) return ''
  const key = `${mediaType}:${data.length}:${data.slice(0, 64)}`
  if (bag.seen.has(key)) return ''
  bag.seen.add(key)
  bag.images.push({ mediaType, data })
  return `[图片#${bag.images.length}]`
}

function textOf(content, bag) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part
      if (!part || typeof part !== 'object') return ''
      if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return part.text || ''
      if (part.type === 'image_url' || part.type === 'input_image' || part.type === 'image') {
        return inImage(part, bag) || '[图片已省略]'
      }
      if (part.type === 'tool_result') return textOf(part.content, bag)
      return part.text || ''
    }).join('')
  }
  if (typeof content === 'object') return content.text || ''
  return String(content)
}

function parseArgs(value) {
  if (value && typeof value === 'object') return value
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return { _raw: value } }
  }
  return {}
}

function mapTools(tools) {
  if (!Array.isArray(tools)) return []
  return tools.map((tool) => {
    const fn = tool?.function || tool || {}
    return {
      name: String(fn.name || ''),
      description: String(fn.description || ''),
      parameters: fn.parameters || { type: 'object', properties: {} }
    }
  }).filter((tool) => tool.name)
}

function mapMessages(messages, bag) {
  const out = []
  let system = ''
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || 'user')
    if (role === 'system' || role === 'developer') {
      system += (system ? '\n\n' : '') + textOf(message.content, bag)
      continue
    }
    if (role === 'tool') {
      out.push({
        role: 'tool',
        toolName: String(message.name || message.toolName || ''),
        toolCallId: String(message.tool_call_id || message.toolCallId || ''),
        content: textOf(message.content, bag),
        isError: message.is_error === true || message.isError === true
      })
      continue
    }
    if (role === 'assistant') {
      const item = { role: 'assistant', content: textOf(message.content, bag) }
      const calls = message.tool_calls || message.toolCalls
      if (Array.isArray(calls) && calls.length) {
        item.toolCalls = calls.map((call) => ({
          name: String(call?.function?.name || call?.name || ''),
          arguments: parseArgs(call?.function?.arguments ?? call?.arguments)
        }))
      }
      out.push(item)
      continue
    }
    out.push({ role: 'user', content: textOf(message.content, bag) })
  }
  return { system, messages: out }
}

function buildPrompt({ system, messages, tools, imageCount = 0 }) {
  const envelope = { system: system || null, tools, messages }
  const body = JSON.stringify(envelope)
  if (tools.length) {
    const imageNote = imageCount > 0
      ? `对话里的图片按 [图片#1]…[图片#${imageCount}] 标出，图片内容已随本次请求附上，顺序一致。`
      : ''
    return [
      '你在 DSH 里充当模型接口，不是编码助手。下面这个 JSON 包含系统提示、可用工具和完整对话。',
      '请接着最新的 user 消息继续，并且只输出一个 JSON 对象：',
      '{"text":"给用户的回复，可以为空","toolCalls":[{"name":"工具名","arguments":{}}]}',
      '不需要工具时 toolCalls 返回 []。name 必须精确等于 tools 里的 name，arguments 必须符合该工具的 parameters。',
      '只输出这个 JSON 本身：不要 Markdown 代码块、解释或任何其它文字。历史里的工具结果是已经执行过的观察，不要重复执行。',
      ...(imageNote ? [imageNote] : []),
      '不要输出 <|DSML|>、<invoke>、<function_calls> 这类工具调用标记；工具只能写在 JSON 的 toolCalls 里。',
      '',
      body
    ].join('\n')
  }
  return [
    '你在 DSH 里充当模型接口。下面这个 JSON 包含系统提示和完整对话。',
    '请接着最新的 user 消息，用用户使用的语言自然地回复；不要输出 JSON。',
    '',
    body
  ].join('\n')
}

// ---------- CLI 调用 ----------
function cliEnv() {
  const env = { ...process.env, CODEBUDDY_DISABLE_AUTO_MEMORY: '1', CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' }
  if (SITE === 'internal' || SITE === 'cn') env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal'
  else delete env.CODEBUDDY_INTERNET_ENVIRONMENT
  return env
}

function runCli(prompt, { model, effort, timeoutMs = TIMEOUT_MS, images = [] } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '--print',
      '--output-format', 'json',
      '--tools', '',
      '--setting-sources', 'user',
      '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}',
      '--max-turns', '2',
      '--no-session-persistence'
    ]
    if (model && model !== 'default' && model !== 'auto') args.push('--model', model)
    if (effort) args.push('--effort', effort)

    let input = prompt
    if (images.length) {
      args.push('--input-format', 'stream-json')
      input = JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...images.map((image) => ({
              type: 'image',
              source: { type: 'base64', media_type: image.mediaType, data: image.data }
            }))
          ]
        }
      }) + '\n'
    }

    const child = spawn(CLI, args, { env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      error ? reject(error) : resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(Object.assign(new Error('CodeBuddy CLI 调用超时'), { code: 'TIMEOUT' }))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (settled) return
      if (stdout.trim()) {
        try {
          return finish(null, { raw: JSON.parse(stdout.trim()), stderr, code })
        } catch {}
      }
      finish(Object.assign(new Error(classify(stderr, stdout, code)), { code: 'CLI', stderr }))
    })

    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function classify(stderr, stdout, code) {
  const text = `${stderr}\n${stdout}`
  if (/Authentication required|please use \/login|未登录|not logged in/i.test(text)) return 'CodeBuddy CLI 未登录：请先在 CLI 里执行 /login（或打开 --serve 网页登录）。'
  if (/\b402\b|insufficient[ _-]balance/i.test(text)) return 'CodeBuddy 返回 402：余额不足或额度用完。'
  if (/\b429\b|rate.?limit|too many/i.test(text)) return 'CodeBuddy 返回 429：请求太频繁，稍后再试。'
  if (/\b401\b|unauthorized/i.test(text)) return 'CodeBuddy 返回 401：登录失效，请重新登录 CLI。'
  if (/prompt.{0,10}too long|context.{0,10}(length|window).{0,10}too long/i.test(text)) return '上下文超出模型上限，请缩短历史。'
  const brief = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
  return `CodeBuddy CLI 调用失败（exit ${code}）${brief ? '：' + brief.slice(0, 400) : ''}`
}

function extractResult(raw) {
  let doc = raw
  if (Array.isArray(doc)) {
    for (let i = doc.length - 1; i >= 0; i -= 1) {
      const item = doc[i]
      if (item && typeof item === 'object' && (item.type === 'result' || item.structured_output !== undefined || item.result !== undefined)) {
        doc = item
        break
      }
    }
  }
  if (!doc || typeof doc !== 'object') throw new Error('CLI 返回格式无法识别')
  if (doc.is_error === true || String(doc.subtype || '').startsWith('error')) {
    const detail = doc.error?.message || doc.result || doc.error || '未知错误'
    throw Object.assign(new Error(String(detail).slice(0, 500)), { code: 'CLI_ERROR' })
  }
  const value = doc.structured_output ?? doc.result
  const usage = doc.usage || {}
  return { value, usage }
}

// 有些模型会无视 JSON 协议，直接吐它自己的工具调用标记（DSML / XML）。
// 这里把它们翻译成 toolCalls，避免整段标记被当成正文显示出来。
function extractNativeCalls(text, tools) {
  // 模型可能会用 1~2 个竖线包裹 DSML（<｜DSML｜>、<｜｜DSML｜｜>，也见过 ASCII <|DSML|>），
  // 偶尔带空格，所以这里统一用“一个或多个竖线 + 可选空格”来匹配。
  const bar = '(?:｜|\\|)+'
  const mark = `\\s*${bar}\\s*DSML\\s*${bar}`
  const open = `(?:${mark}\\s*)?`
  const calls = []
  const invoke = new RegExp(`<${open}invoke\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)<\\/${open}invoke>`, 'gi')
  let match
  while ((match = invoke.exec(text))) {
    const name = match[1].trim()
    const args = {}
    const param = new RegExp(`<${open}parameter\\s+name="([^"]+)"(?:\\s+string="(true|false)")?[^>]*>([\\s\\S]*?)<\\/${open}parameter>`, 'gi')
    let p
    while ((p = param.exec(match[2]))) {
      const raw = p[3].trim()
      if (p[2] === 'true') args[p[1]] = raw
      else {
        try { args[p[1]] = JSON.parse(raw) } catch { args[p[1]] = raw }
      }
    }
    if (!name) continue
    if (tools.length && !tools.some((tool) => tool.name === name)) continue
    const keys = Object.keys(args)
    const unwrapped = keys.length === 1 && keys[0] === 'arguments'
      && args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
      ? args.arguments
      : args
    calls.push({ name, arguments: unwrapped })
  }
  if (!calls.length) return { text, calls: [] }
  const stripped = text
    .replace(new RegExp(`<${open}calls>[\\s\\S]*?<\\/${open}calls>`, 'gi'), '')
    .replace(new RegExp(`<${open}invoke[\\s\\S]*?<\\/${open}invoke>`, 'gi'), '')
    .trim()
  return { text: stripped, calls }
}

function parseResponse(value, tools) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return fromEnvelope(value, tools)
  if (Array.isArray(value) && value.length === 1 && value[0] && typeof value[0] === 'object') {
    return fromEnvelope(value[0], tools)
  }
  const raw = String(value ?? '').trim()
  if (!raw) return { text: '', calls: [] }
  const fenced = raw.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i)
  const body = fenced ? fenced[1].trim() : raw
  try {
    const doc = JSON.parse(body)
    const obj = Array.isArray(doc) && doc.length === 1 ? doc[0] : doc
    if (obj && typeof obj === 'object' && ('text' in obj || 'toolCalls' in obj)) {
      return fromEnvelope(obj, tools)
    }
  } catch {}
  const native = extractNativeCalls(raw, tools)
  if (native.calls.length) return native
  const bar = '(?:｜|\\|)+'
  const mark = `\\s*${bar}\\s*DSML\\s*${bar}`
  const open = `(?:${mark}\\s*)?`
  const cleaned = raw
    .replace(new RegExp(`<${open}(?:calls|invoke)[\\s\\S]*?<\\/${open}(?:calls|invoke)>`, 'gi'), '')
    .trim()
  return { text: cleaned === raw ? raw : cleaned, calls: [] }
}

function fromEnvelope(doc, tools) {
  if (doc.data && typeof doc.data === 'object' && ('text' in doc.data || 'toolCalls' in doc.data)) doc = doc.data
  if (doc.result && typeof doc.result === 'object' && ('text' in doc.result || 'toolCalls' in doc.result)) doc = doc.result
  const text = typeof doc.text === 'string' ? doc.text : ''
  const allowed = new Set(tools.map((tool) => tool.name))
  const calls = []
  for (const call of Array.isArray(doc.toolCalls) ? doc.toolCalls : []) {
    if (!call || typeof call !== 'object') continue
    const name = String(call.name || '')
    if (!name || !allowed.has(name)) continue
    calls.push({ name, arguments: parseArgs(call.arguments) })
  }
  if (!calls.length && text) {
    const native = extractNativeCalls(text, tools)
    if (native.calls.length) return native
  }
  return { text, calls }
}

// ---------- 队列：CLI 很重，串行执行 ----------
let queueTail = Promise.resolve()
function enqueue(task) {
  const run = queueTail.then(task, task)
  queueTail = run.catch(() => {})
  return run
}

// ---------- HTTP ----------
function authOk(req) {
  if (!API_KEY) return true
  const header = req.headers.authorization || ''
  return header === `Bearer ${API_KEY}`
}

function json(res, status, body) {
  res.writeHead(status, SEND_HEADERS)
  res.end(JSON.stringify(body))
}

function sseHead(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  })
}

function sseSend(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function chunkText(text, size = 48) {
  const out = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

function makeCompletion({ model, text, calls }) {
  return {
    id: `chatcmpl-cb-${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text || '',
        ...(calls.length ? { tool_calls: calls.map((call, index) => ({
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
          index,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) }
        })) } : {})
      },
      finish_reason: calls.length ? 'tool_calls' : 'stop'
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  }
}

function streamResponse(res, { model, text, calls }) {
  const id = `chatcmpl-cb-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const base = { id, object: 'chat.completion.chunk', created, model }
  sseHead(res)
  sseSend(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
  for (const piece of chunkText(text)) {
    sseSend(res, { ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })
  }
  if (calls.length) {
    sseSend(res, {
      ...base,
      choices: [{
        index: 0,
        delta: {
          tool_calls: calls.map((call, index) => ({
            index,
            id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) }
          }))
        },
        finish_reason: null
      }]
    })
  }
  sseSend(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] })
  sseSend(res, { ...base, choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

function errorResponse(res, status, message, type = 'upstream_error') {
  json(res, status, { error: { message, type, code: type } })
}

async function handleChat(req, res, body) {
  const bag = { images: [], seen: new Set() }
  const { system, messages } = mapMessages(body.messages, bag)
  const tools = mapTools(body.tools)
  let model = String(body.model || '')
  if (!model || !/^[\w.:-]+$/.test(model)) model = 'default'
  const effortRaw = String(body.reasoning_effort || '').toLowerCase()
  const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effortRaw) ? effortRaw : ''
  const wantsStream = body.stream === true
  const startedAt = Date.now()

  if (!messages.length) return errorResponse(res, 400, '请求里没有可用的对话消息', 'invalid_request')

  let result
  try {
    if (FAKE) {
      const last = messages[messages.length - 1]
      result = {
        text: `（假回复）收到 ${messages.length} 条消息，最后一条：${String(last?.content || '').slice(0, 80)}`,
        calls: []
      }
    } else {
      const prompt = buildPrompt({ system, messages, tools, imageCount: bag.images.length })
      const { raw } = await enqueue(() => runCli(prompt, { model, effort, images: bag.images }))
      const { value, usage } = extractResult(raw)
      result = parseResponse(value, tools)
      if (!result.text.trim() && !result.calls.length) result.text = '（模型返回了空回复）'
    }
  } catch (error) {
    log(`ERR model=${model} ${error?.code || ''} ${error?.message || error}`)
    const message = String(error?.message || error)
    const status = error?.code === 'TIMEOUT' ? 504 : /未登录|登录/.test(message) ? 401 : 502
    if (res.headersSent) { res.end(); return }
    return errorResponse(res, status, message)
  }

  log(`OK model=${model} msgs=${messages.length} tools=${tools.length} text=${result.text.length} calls=${result.calls.length} ${Date.now() - startedAt}ms`)
  const payload = { model, text: result.text, calls: result.calls }
  if (wantsStream) streamResponse(res, payload)
  else json(res, 200, makeCompletion(payload))
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'authorization,content-type'
    })
    return res.end()
  }
  if (url.pathname === '/health') {
    return json(res, 200, { ok: true, cli: CLI, site: SITE, models: MODELS, fake: FAKE })
  }
  if (url.pathname === '/v1/models' && req.method === 'GET') {
    if (!authOk(req)) return errorResponse(res, 401, '无效的 API Key', 'invalid_api_key')
    return json(res, 200, {
      object: 'list',
      data: MODELS.map((id) => ({ id, object: 'model', created: 0, owned_by: 'codebuddy-cli' }))
    })
  }
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    if (!authOk(req)) return errorResponse(res, 401, '无效的 API Key', 'invalid_api_key')
    let raw = ''
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 8 * 1024 * 1024) { try { req.destroy() } catch {} }
      raw += chunk.toString('utf8')
    })
    req.on('end', () => {
      let body
      try { body = JSON.parse(raw) } catch { return errorResponse(res, 400, '请求体不是合法 JSON', 'invalid_request') }
      handleChat(req, res, body).catch((error) => {
        log(`FATAL ${error?.stack || error}`)
        if (!res.headersSent) errorResponse(res, 500, String(error?.message || error))
        else res.end()
      })
    })
    return
  }
  errorResponse(res, 404, 'not found', 'not_found')
})

server.listen(PORT, HOST, () => {
  log(`CodeBuddy 桥已启动 http://${HOST}:${PORT}/v1  cli=${CLI} site=${SITE} fake=${FAKE}`)
  log(`模型：${MODELS.join(', ')}`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`收到 ${signal}，退出`)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1500)
  })
}
