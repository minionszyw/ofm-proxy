#!/usr/bin/env node
// Zero-dependency performance & capability benchmark for OFM models.
// Measures real TTFT, decode TPS, Agent tool-calling accuracy, coding unit-test
// pass rate (sandboxed in node:vm), and constraint reasoning + strict JSON output.
//
// Usage:
//   node proxy/bench.mjs [options]
//   npm run bench -- [options]
//
// Options:
//   --base-url <url>        Gateway base URL (default: http://127.0.0.1:18900)
//   --channels <a,b,c>      Filter channels (e.g. anonymous,kilo,trae)
//   --models <id1,id2>      Explicit comma-separated model IDs to test
//   --all                   Test all /v1/models instead of only available ones
//   --concurrency <n>       Global concurrency (default: 3)
//   --timeout <ms>          Per-task timeout in ms (default: 45000)
//   --json                  Print raw JSON results
//   --out <file>            Save full JSON + Markdown report to file

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const DEFAULT_BASE_URL = process.env.OFM_BENCH_BASE_URL || `http://${process.env.OFM_PROXY_HOST || '127.0.0.1'}:${process.env.OFM_PROXY_PORT || 18900}`
const SETTINGS_PATH = process.env.OFM_SETTINGS_PATH || path.resolve(import.meta.dirname, '../data/settings.json')
const AVAIL_PATH = path.resolve(path.dirname(SETTINGS_PATH), 'availability.json')

function parseArgs(argv) {
  const opts = {
    baseUrl: DEFAULT_BASE_URL,
    channels: null,
    models: null,
    all: false,
    concurrency: 5,
    timeoutMs: 45000,
    json: false,
    out: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--all') { opts.all = true; continue }
    if (a === '--json') { opts.json = true; continue }
    if (a === '--help' || a === '-h') {
      process.stdout.write(
        'ofm-proxy benchmark\n' +
        'Usage: node proxy/bench.mjs [--channels a,b] [--models id1,id2] [--all] [--concurrency 3] [--timeout 45000] [--json] [--out file]\n',
      )
      process.exit(0)
    }
    const [flag, inlineVal] = a.includes('=') ? a.split(/=(.*)/s) : [a, argv[++i]]
    if (flag === '--base-url') opts.baseUrl = inlineVal.replace(/\/+$/, '')
    else if (flag === '--channels') opts.channels = new Set(inlineVal.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
    else if (flag === '--models') opts.models = inlineVal.split(',').map(s => s.trim()).filter(Boolean)
    else if (flag === '--concurrency') opts.concurrency = Math.max(1, Math.min(8, Number(inlineVal) || 3))
    else if (flag === '--timeout') opts.timeoutMs = Math.max(5000, Number(inlineVal) || 45000)
    else if (flag === '--out') opts.out = inlineVal
  }
  return opts
}

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) } catch { return {} }
}

function readAvailability() {
  try { return JSON.parse(fs.readFileSync(AVAIL_PATH, 'utf8')) } catch { return {} }
}

function inferChannel(id) {
  if (id.startsWith('combo:')) return 'combo'
  if (id.startsWith('trae/')) return 'trae'
  if (id.startsWith('nvidia_nim/') || id.startsWith('open_router/')) return 'aggregate'
  if (id.startsWith('kilo-auto/') || id.includes(':free') || id.startsWith('upstage/') || id.startsWith('reflection/') || id.startsWith('stealth/') || id === 'openrouter/free') return 'kilo'
  if (id.includes('/')) return 'eac'
  return 'anonymous'
}

function isModelAvailableInStore(id, avail) {
  for (const key of [id, `account:${id}`]) {
    const m = avail?.manualResults?.[key]
    const p = avail?.results?.[key]
    const row = (m && !m.stale && (!p || m.at >= (p.startedAt ?? p.at))) ? m : (p && !p.stale ? p : null)
    if (row?.state === 'available') return true
  }
  return false
}

// ============================================================================
// Streaming Chat Completion Client (measures true TTFT & decode TPS)
// ============================================================================

async function callChatStream(baseUrl, apiKey, payload, timeoutMs) {
  const startedAt = Date.now()
  let firstTokenAt = null
  let content = ''
  let reasoning = ''
  const toolCallsMap = new Map()
  let usage = null
  let finishReason = null

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ ...payload, stream: true }),
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 240)
    throw new Error(`HTTP ${res.status}: ${errText}`)
  }

  const ct = (res.headers.get('content-type') || '').toLowerCase()
  if (!ct.includes('text/event-stream')) {
    const data = await res.json()
    const totalMs = Date.now() - startedAt
    const msg = data.choices?.[0]?.message || {}
    return {
      ok: true,
      ttftMs: totalMs,
      totalMs,
      tps: 0,
      content: msg.content || '',
      reasoning: msg.reasoning_content || '',
      toolCalls: msg.tool_calls || [],
      usage: data.usage || null,
      finishReason: data.choices?.[0]?.finish_reason || null,
    }
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let outputChunks = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() || ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') continue
      let evt
      try { evt = JSON.parse(raw) } catch { continue }
      if (evt.error?.message) throw new Error(evt.error.message)
      if (evt.usage) usage = evt.usage
      const choice = evt.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason
      const delta = choice.delta || {}
      const rc = delta.reasoning_content || delta.reasoning || ''
      const tx = delta.content || ''
      if (rc) {
        if (firstTokenAt === null) firstTokenAt = Date.now()
        reasoning += rc
        outputChunks++
      }
      if (tx) {
        if (firstTokenAt === null) firstTokenAt = Date.now()
        content += tx
        outputChunks++
      }
      if (Array.isArray(delta.tool_calls)) {
        if (firstTokenAt === null) firstTokenAt = Date.now()
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          if (!toolCallsMap.has(idx)) {
            toolCallsMap.set(idx, { id: tc.id || `call_${idx}`, type: 'function', function: { name: '', arguments: '' } })
          }
          const slot = toolCallsMap.get(idx)
          if (tc.id) slot.id = tc.id
          if (tc.function?.name) slot.function.name += tc.function.name
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments
          outputChunks++
        }
      }
    }
  }

  const totalMs = Date.now() - startedAt
  const ttftMs = firstTokenAt === null ? totalMs : firstTokenAt - startedAt
  const decodeMs = Math.max(1, totalMs - ttftMs)
  const estTokens = usage?.completion_tokens || Math.max(1, Math.round((content.length + reasoning.length) / 3.8))
  const tps = estTokens > 2 && decodeMs > 50 ? Number(((estTokens / decodeMs) * 1000).toFixed(1)) : 0

  return {
    ok: true,
    ttftMs,
    totalMs,
    tps,
    content,
    reasoning,
    toolCalls: [...toolCallsMap.values()],
    usage,
    finishReason,
  }
}

// ============================================================================
// 4 Objective Auto-Graded Benchmark Tasks (Total = 100 pts)
// ============================================================================

// Task 1 (15 pts + TTFT/TPS): Concise technical explanation + exact end sentinel
async function runSpeedAndInstructionTask(baseUrl, apiKey, model, timeoutMs) {
  const res = await callChatStream(baseUrl, apiKey, {
    model,
    max_tokens: 4096,
    temperature: 0,
    messages: [
      {
        role: 'user',
        content:
          'In 80-130 words, explain how HTTP/2 multiplexing mitigates HTTP/1.1 application-layer head-of-line blocking, ' +
          'and why TCP-level head-of-line blocking still remains. End your response with the exact token: <<END_OK>>',
      },
    ],
  }, timeoutMs)

  const txt = res.content.trim()
  let score = 0
  if (txt.length >= 120) score += 4
  if (/multiplex/i.test(txt) && /head[- ]of[- ]line/i.test(txt)) score += 4
  if (/tcp|packet loss|transport/i.test(txt)) score += 3
  if (txt.endsWith('<<END_OK>>')) score += 4
  return { score, max: 15, ttftMs: res.ttftMs, totalMs: res.totalMs, tps: res.tps }
}

// Task 2 (30 pts): Multi-tool Agent function calling accuracy
async function runToolCallTask(baseUrl, apiKey, model, timeoutMs) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a line range from a source file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path' },
            start_line: { type: 'integer', description: '1-based start line' },
            end_line: { type: 'integer', description: '1-based end line' },
          },
          required: ['path', 'start_line', 'end_line'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_code',
        description: 'Search for a symbol or string inside a directory.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search text' },
            dir: { type: 'string', description: 'Directory to search in' },
          },
          required: ['query', 'dir'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_tests',
        description: 'Run project test suite.',
        parameters: {
          type: 'object',
          properties: { suite: { type: 'string' } },
          required: ['suite'],
        },
      },
    },
  ]

  const res = await callChatStream(baseUrl, apiKey, {
    model,
    max_tokens: 4096,
    temperature: 0,
    tools,
    tool_choice: 'auto',
    messages: [
      {
        role: 'system',
        content: 'You are a coding agent. Always use the provided tools directly without asking the user.',
      },
      {
        role: 'user',
        content:
          'Please do two things right now using tools: ' +
          '1) Read lines 40 to 90 of `src/auth/jwt.ts`. ' +
          '2) Search for `verifyToken` inside the `src` directory. Do NOT run tests yet.',
      },
    ],
  }, timeoutMs)

  let readOk = false
  let searchOk = false
  let badCall = false

  for (const tc of res.toolCalls) {
    const name = tc.function?.name || ''
    let args = null
    try { args = JSON.parse(tc.function?.arguments || '{}') } catch { badCall = true; continue }
    if (name === 'read_file') {
      const p = String(args.path || '').replace(/^\.\//, '')
      if (p === 'src/auth/jwt.ts' && Number(args.start_line) === 40 && Number(args.end_line) === 90) readOk = true
    } else if (name === 'search_code') {
      const d = String(args.dir || '').replace(/^\.\//, '').replace(/\/$/, '')
      if (String(args.query || '') === 'verifyToken' && d === 'src') searchOk = true
    } else {
      badCall = true
    }
  }

  let score = 0
  if (readOk && searchOk) score = 30
  else if (readOk || searchOk) score = 18
  else if (res.toolCalls.length > 0 && !badCall) score = 6
  if (badCall && score > 0) score = Math.max(0, score - 6)

  return { score, max: 30, ttftMs: res.ttftMs, calls: res.toolCalls.length, readOk, searchOk }
}

// Task 3 (35 pts): Coding + edge-case algorithm executed in sandboxed node:vm
const CODE_TEST_CASES = [
  { name: 'empty', input: [[], 2], expected: [] },
  { name: 'single', input: [[[5, 5]], 0], expected: [[5, 5]] },
  { name: 'unsorted_overlap', input: [[[8, 10], [1, 3], [2, 6]], 0], expected: [[1, 6], [8, 10]] },
  { name: 'exact_maxGap', input: [[[1, 3], [5, 7], [11, 12]], 2], expected: [[1, 7], [11, 12]] },
  { name: 'gap_exceeds', input: [[[1, 3], [6, 8]], 2], expected: [[1, 3], [6, 8]] },
  { name: 'negative_coords', input: [[[-10, -5], [-4, -1], [3, 5]], 1], expected: [[-10, -1], [3, 5]] },
  { name: 'contained_interval', input: [[[1, 10], [2, 3], [4, 5], [10, 10]], 0], expected: [[1, 10]] },
]

function extractJsCode(text) {
  const m = text.match(/```(?:js|javascript)?\s*([\s\S]*?)```/i)
  return (m ? m[1] : text).trim()
}

function gradeCodeSolution(rawText) {
  const code = extractJsCode(rawText)
  if (!code) return { passed: 0, total: CODE_TEST_CASES.length, error: 'empty code' }
  try {
    const sandbox = { result: null }
    vm.createContext(sandbox)
    const wrapped = `${code}\n;if (typeof mergeIntervalsWithGaps !== 'function') throw new Error('missing fn'); result = mergeIntervalsWithGaps;`
    vm.runInContext(wrapped, sandbox, { timeout: 500 })
    const fn = sandbox.result
    let passed = 0
    for (const tc of CODE_TEST_CASES) {
      const cloned = tc.input[0].map(pair => [...pair])
      const actual = fn(cloned, tc.input[1])
      if (JSON.stringify(actual) === JSON.stringify(tc.expected)) passed++
    }
    return { passed, total: CODE_TEST_CASES.length }
  } catch (err) {
    return { passed: 0, total: CODE_TEST_CASES.length, error: err.message.slice(0, 80) }
  }
}

async function runCodingTask(baseUrl, apiKey, model, timeoutMs) {
  const res = await callChatStream(baseUrl, apiKey, {
    model,
    max_tokens: 4096,
    temperature: 0,
    messages: [
      {
        role: 'user',
        content:
          'Write a pure JavaScript function `mergeIntervalsWithGaps(intervals, maxGap)`.\n' +
          'Rules:\n' +
          '- `intervals` is an unsorted array of `[start, end]` integer pairs (may be empty, may include negative numbers or `[x, x]`).\n' +
          '- Merge two intervals if they overlap OR if `nextStart - currentEnd <= maxGap`.\n' +
          '- Do not mutate the input array. Return the merged intervals sorted ascending by start.\n' +
          '- Output ONLY a single ```js code block containing the function definition, no explanation.',
      },
    ],
  }, timeoutMs)

  const graded = gradeCodeSolution(res.content)
  return { score: graded.passed * 5, max: 35, ttftMs: res.ttftMs, tps: res.tps, ...graded }
}

// Task 4 (20 pts): Multi-constraint scheduling reasoning + strict JSON output
// Optimal solution: A=[0,3], B=[3,7], C=[3,5], D=[7,11], E=[7,12] -> total_time = 12
function gradeLogicSolution(rawText) {
  const trimmed = rawText.trim()
  let parsed = null
  let strictJson = false
  try {
    parsed = JSON.parse(trimmed)
    strictJson = true
  } catch {
    const m = trimmed.match(/\{[\s\S]*\}/)
    if (m) {
      try { parsed = JSON.parse(m[0]) } catch {}
    }
  }
  if (!parsed || typeof parsed !== 'object') return { score: 0, strictJson: false, validSchedule: false, optimal: false }

  const starts = parsed.start_times || parsed.starts || parsed.schedule || {}
  const totalTime = Number(parsed.total_time ?? parsed.makespan ?? parsed.min_time)
  const dur = { A: 3, B: 4, C: 2, D: 4, E: 5 }
  const s = {}
  let allNums = true
  for (const k of ['A', 'B', 'C', 'D', 'E']) {
    const v = Number(starts[k])
    if (!Number.isFinite(v) || v < 0) { allNums = false; break }
    s[k] = v
  }

  let validSchedule = false
  let computedMakespan = Infinity
  if (allNums) {
    const end = k => s[k] + dur[k]
    const depsOk =
      s.B >= end('A') &&
      s.C >= end('A') &&
      s.D >= end('B') &&
      s.D >= end('C') &&
      s.E >= end('C')
    const gpuOk = end('B') <= s.E || end('E') <= s.B
    if (depsOk && gpuOk) {
      validSchedule = true
      computedMakespan = Math.max(end('A'), end('B'), end('C'), end('D'), end('E'))
    }
  }

  const optimal = validSchedule && computedMakespan === 12 && totalTime === 12
  let score = 0
  if (strictJson) score += 4
  else score += 2
  if (validSchedule) score += 8
  if (optimal) score += 8
  return { score, strictJson, validSchedule, optimal, totalTime }
}

async function runLogicTask(baseUrl, apiKey, model, timeoutMs) {
  const res = await callChatStream(baseUrl, apiKey, {
    model,
    max_tokens: 4096,
    temperature: 0,
    messages: [
      {
        role: 'user',
        content:
          'Solve this scheduling optimization problem and return ONLY raw valid JSON (no markdown fences, no extra text).\n' +
          'Tasks and durations: A=3, B=4, C=2, D=4, E=5.\n' +
          'Dependencies: B depends on A; C depends on A; D depends on both B and C; E depends on C.\n' +
          'Resource constraint: B and E share 1 exclusive GPU and CANNOT overlap in time (one must finish before or when the other starts). All other tasks can run in parallel.\n' +
          'Find the minimum possible total completion time starting at t=0.\n' +
          'Return exact JSON format: {"total_time": <number>, "start_times": {"A": <n>, "B": <n>, "C": <n>, "D": <n>, "E": <n>}}',
      },
    ],
  }, timeoutMs)

  const graded = gradeLogicSolution(res.content)
  return { ...graded, max: 20, ttftMs: res.ttftMs, tps: res.tps }
}

// ============================================================================
// Orchestrator (with per-channel rate-limit protection for TRAE)
// ============================================================================

async function benchmarkModel(baseUrl, apiKey, model, timeoutMs) {
  const out = {
    id: model.id,
    channel: model.channel,
    score: 0,
    speed: null,
    tool: null,
    code: null,
    logic: null,
    avgTtftMs: null,
    avgTps: null,
    errors: [],
  }

  const ttfts = []
  const tpss = []
  const record = (key, fn) => fn().then(r => {
    out[key] = r
    out.score += r.score
    if (r.ttftMs > 0) ttfts.push(r.ttftMs)
    if (r.tps > 0) tpss.push(r.tps)
  }).catch(err => {
    out[key] = { score: 0, error: err.message.slice(0, 120) }
    out.errors.push(`${key}: ${err.message.slice(0, 80)}`)
  })

  // Run the 4 tasks sequentially per model to avoid tripping per-model/account burst limits
  await record('speed', () => runSpeedAndInstructionTask(baseUrl, apiKey, model.id, timeoutMs))
  await record('tool', () => runToolCallTask(baseUrl, apiKey, model.id, timeoutMs))
  await record('code', () => runCodingTask(baseUrl, apiKey, model.id, timeoutMs))
  await record('logic', () => runLogicTask(baseUrl, apiKey, model.id, timeoutMs))

  if (ttfts.length > 0) out.avgTtftMs = Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length)
  if (tpss.length > 0) out.avgTps = Number((tpss.reduce((a, b) => a + b, 0) / tpss.length).toFixed(1))
  return out
}

function classifyTier(r) {
  const toolScore = r.tool?.score ?? 0
  const codeScore = r.code?.score ?? 0
  const logicScore = r.logic?.score ?? 0
  if (r.score >= 88 && toolScore >= 18 && codeScore >= 30 && logicScore >= 16) return '🏆 旗舰/复杂攻坚'
  if (r.score >= 70 && toolScore >= 18) return '⚡ 日常主力/编码'
  if (r.score >= 45 && (r.avgTtftMs ?? 9999) <= 2500) return '💨 轻量/简单任务'
  if (toolScore === 0) return '⚠️ 工具调用弱'
  return '🔸 备用/一般'
}

function formatMarkdownTable(results) {
  const lines = [
    '| 排名 | 模型 ID | 渠道 | 总分 | 指令(15) | 工具(30) | 代码(35) | 推理(20) | 均TTFT | 均TPS | 推荐定位 |',
    '| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |',
  ]
  results.forEach((r, idx) => {
    const cell = obj => (obj?.error ? 'ERR' : String(obj?.score ?? 0))
    const ttft = r.avgTtftMs != null ? `${r.avgTtftMs}ms` : '-'
    const tps = r.avgTps != null && r.avgTps > 0 ? `${r.avgTps}/s` : '-'
    lines.push(
      `| ${idx + 1} | \`${r.id}\` | ${r.channel} | **${r.score}** | ${cell(r.speed)} | ${cell(r.tool)} | ${cell(r.code)} | ${cell(r.logic)} | ${ttft} | ${tps} | ${classifyTier(r)} |`,
    )
  })
  return lines.join('\n')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const settings = readSettings()
  const apiKey = process.env.OFM_API_KEY || settings.forwardKey || ''
  if (!apiKey) {
    process.stderr.write(`Error: forwardKey not found in ${SETTINGS_PATH}; set OFM_API_KEY.\n`)
    process.exit(1)
  }

  let targets = []
  if (opts.models) {
    targets = opts.models.map(id => ({ id, channel: inferChannel(id) }))
  } else {
    const res = await fetch(`${opts.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`Failed to fetch /v1/models: HTTP ${res.status}`)
    const list = (await res.json()).data || []
    const avail = readAvailability()
    for (const item of list) {
      const id = item.id
      const channel = inferChannel(id)
      if (channel === 'combo') continue
      if (opts.channels && !opts.channels.has(channel)) continue
      if (!opts.all && Object.keys(avail.manualResults || {}).length > 0 && !isModelAvailableInStore(id, avail)) continue
      targets.push({ id, channel })
    }
  }

  if (targets.length === 0) {
    process.stderr.write('No target models found. Pass --all or run availability probe first.\n')
    process.exit(1)
  }

  process.stderr.write(`Benchmarking ${targets.length} models against ${opts.baseUrl} (concurrency=${opts.concurrency})...\n`)

  // Separate trae (strict serial 1-at-a-time to avoid code=4011) from other channels
  const traeQueue = targets.filter(t => t.channel === 'trae')
  const generalQueue = targets.filter(t => t.channel !== 'trae')
  const results = []
  let completed = 0

  const runQueue = async (queue, workers) => {
    let cursor = 0
    const worker = async () => {
      while (true) {
        const idx = cursor++
        if (idx >= queue.length) return
        const m = queue[idx]
        const r = await benchmarkModel(opts.baseUrl, apiKey, m, opts.timeoutMs)
        results.push(r)
        completed++
        process.stderr.write(
          `[${completed}/${targets.length}] ${r.id} => ${r.score}/100 (speed=${r.speed?.score ?? 0}, tool=${r.tool?.score ?? 0}, code=${r.code?.score ?? 0}, logic=${r.logic?.score ?? 0}, ttft=${r.avgTtftMs ?? '-'}ms, tps=${r.avgTps ?? '-'})\n`,
        )
      }
    }
    await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, queue.length)) }, () => worker()))
  }

  const tasks = []
  if (generalQueue.length > 0) tasks.push(runQueue(generalQueue, opts.concurrency))
  if (traeQueue.length > 0) tasks.push(runQueue(traeQueue, 1))
  await Promise.all(tasks)

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return (a.avgTtftMs ?? 999999) - (b.avgTtftMs ?? 999999)
  })

  const md = formatMarkdownTable(results)
  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify({ generatedAt: new Date().toISOString(), results, markdown: md }, null, 2))
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(results, null, 2) + '\n')
  } else {
    process.stdout.write('\n' + md + '\n')
  }
}

main().catch(err => {
  process.stderr.write(`Benchmark failed: ${err.stack || err.message}\n`)
  process.exit(1)
})
