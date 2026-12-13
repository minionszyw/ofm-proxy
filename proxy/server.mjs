#!/usr/bin/env node
// Ultra-lightweight OFM front-end proxy, multi-protocol WebSearch interceptor,
// and full-roster availability probe orchestrator.
// - Does NOT modify upstream OFM (dsh-our-free-model) source code.
// - Intercepts Anthropic /v1/messages, OpenAI /v1/chat/completions, and
//   OpenAI /v1/responses web_search requests, plus UI full-roster probing.
// - All other traffic is streamed byte-for-byte directly to upstream OFM.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  handleChatWebSearch,
  handleResponsesWebSearch,
  isChatWebSearchRequest,
  isResponsesWebSearchRequest,
} from './openai.mjs'
import { handleProbeAllModels, probeAllConfig } from './probe.mjs'
import { aggregatedSearch, configuredEngines, deepFetchConfig, sanitizeQuery } from './search.mjs'

const HOST = process.env.OFM_PROXY_HOST || '127.0.0.1'
const PORT = Number(process.env.OFM_PROXY_PORT || 18900)
const UPSTREAM = new URL(process.env.OFM_UPSTREAM_URL || 'http://127.0.0.1:18901')
const SETTINGS_PATH = process.env.OFM_SETTINGS_PATH || path.resolve(import.meta.dirname, '../data/settings.json')
const WEBSEARCH_ENABLED = !/^(0|false|off|no)$/i.test(String(process.env.WEBSEARCH_ENABLED ?? '1').trim())
const COMPRESS_ENABLED = !/^(0|false|off|no)$/i.test(String(process.env.PROXY_COMPRESS ?? '1').trim())
const SYNTHESIZE = !/^(0|false|off|no)$/i.test(String(process.env.WEBSEARCH_SYNTHESIZE ?? '1').trim())
const SYNTHESIS_TIMEOUT_MS = Number(process.env.WEBSEARCH_SYNTHESIS_TIMEOUT_MS || 25000)

// Configure optional outbound proxy for search requests while always bypassing loopback.
const DEDICATED_PROXY = (process.env.WEBSEARCH_PROXY || '').trim()
if (DEDICATED_PROXY) {
  process.env.HTTPS_PROXY = DEDICATED_PROXY
  process.env.HTTP_PROXY = DEDICATED_PROXY
}
const ACTIVE_PROXY = (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim()
if (ACTIVE_PROXY) {
  const existing = (process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!existing.includes(host)) existing.push(host)
  }
  process.env.NO_PROXY = existing.join(',')
}

function redactedProxy() {
  if (!ACTIVE_PROXY) return null
  try {
    const u = new URL(ACTIVE_PROXY)
    return `${u.protocol}//${u.host}`
  } catch {
    return '(configured)'
  }
}

const CC_SEARCH_PREFIXES = [
  /^Perform a web search for the query:\s*/i,
  /^Search the web for:\s*/i,
]

function readForwardKey() {
  try {
    const data = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))
    return typeof data.forwardKey === 'string' ? data.forwardKey : ''
  } catch {
    return ''
  }
}

function isAuthorized(req) {
  const expected = readForwardKey()
  if (!expected) return false
  const auth = String(req.headers.authorization || '')
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
  const xApiKey = String(req.headers['x-api-key'] || '').trim()
  const provided = bearer || xApiKey
  if (!provided || provided.length !== expected.length) return false
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))
}

function isWebSearchTool(tool) {
  if (!tool || typeof tool !== 'object') return false
  const type = typeof tool.type === 'string' ? tool.type : ''
  const name = typeof tool.name === 'string' ? tool.name : ''
  return type.startsWith('web_search') || name === 'web_search'
}

function isStandaloneWebSearchRequest(body) {
  if (!body || typeof body !== 'object') return false
  if (!Array.isArray(body.tools) || body.tools.length === 0) return false
  return body.tools.every(isWebSearchTool)
}

function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content.trim()
    if (Array.isArray(msg.content)) {
      const texts = msg.content
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
      if (texts.length > 0) return texts.join('\n').trim()
    }
  }
  return ''
}

function extractSearchQuery(body) {
  let raw = extractLastUserText(body.messages)
  for (const prefix of CC_SEARCH_PREFIXES) {
    raw = raw.replace(prefix, '')
  }
  // If prompt contains trailing instructions on next lines, keep the first meaningful line for search
  const firstLine = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
  return sanitizeQuery(firstLine)
}

function formatFallbackMarkdown(query, results, engineStats) {
  if (results.length === 0) {
    const errors = Object.entries(engineStats)
      .filter(([, s]) => !s.ok)
      .map(([k, s]) => `${k}: ${s.error}`)
      .join('; ')
    return `No web search results found for "${query}".${errors ? ` (${errors})` : ''}`
  }
  const lines = [`Web search results for "${query}":\n`]
  for (let i = 0; i < results.length; i++) {
    const r = results[i]
    lines.push(`${i + 1}. [${r.title}](${r.url})`)
    if (r.snippet) lines.push(`   ${r.snippet}`)
  }
  return lines.join('\n')
}

async function synthesizeWithUpstream(body, reqHeaders, query, results) {
  if (!SYNTHESIZE || results.length === 0) return null

  const contextLines = results.map((r, idx) => {
    const bodyText = r.pageContent
      ? `Page Excerpt:\n${r.pageContent}`
      : `Snippet: ${r.snippet || '(no snippet)'}`
    return `[${idx + 1}] ${r.title}\nURL: ${r.url}\nSources: ${(r.sources || [r.engine]).join(', ')}${r.date ? `\nDate: ${r.date}` : ''}\n${bodyText}`
  }).join('\n\n---\n\n')

  const today = new Date().toISOString().slice(0, 10)
  const originalUserText = extractLastUserText(body.messages)
  const synthBody = {
    model: body.model,
    max_tokens: Math.min(Number(body.max_tokens) || 2500, 4096),
    stream: false,
    system:
      `Today is ${today}. You are a precise web search synthesis assistant. ` +
      'Answer strictly based on the provided search results and page excerpts, prioritizing official/primary sources and multi-source verified facts. ' +
      'Extract concrete details (dates, versions, names, numbers, key points), answer in the same language as the query, and cite every key claim with markdown links [Title](URL). ' +
      'If results do not fully answer the query or conflict with each other, explicitly state what is verified and what is missing rather than fabricating details.',
    messages: [
      {
        role: 'user',
        content:
          `${originalUserText || `Search query: ${query}`}\n\n` +
          `<search_results>\n${contextLines}\n</search_results>`,
      },
    ],
  }

  const headers = { 'Content-Type': 'application/json' }
  if (reqHeaders.authorization) headers.Authorization = reqHeaders.authorization
  if (reqHeaders['x-api-key']) headers['x-api-key'] = reqHeaders['x-api-key']
  if (reqHeaders['anthropic-version']) headers['anthropic-version'] = reqHeaders['anthropic-version']

  const res = await fetch(`${UPSTREAM.origin}/v1/messages`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(SYNTHESIS_TIMEOUT_MS),
    body: JSON.stringify(synthBody),
  })
  if (!res.ok) return null
  const data = await res.json()
  const textBlocks = (data?.content || [])
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
    .trim()
  return {
    text: textBlocks || null,
    usage: data?.usage || null,
  }
}

function buildContentBlocks(toolUseId, query, results, text) {
  return [
    {
      type: 'server_tool_use',
      id: toolUseId,
      name: 'web_search',
      input: { query },
    },
    {
      type: 'web_search_tool_result',
      tool_use_id: toolUseId,
      content: results.map(r => ({
        type: 'web_search_result',
        url: r.url,
        title: r.title,
        page_age: r.date || null,
        encrypted_content: '',
      })),
    },
    {
      type: 'text',
      text,
    },
  ]
}

function sse(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

function writeAnthropicStream(res, { id, model, toolUseId, query, results, text, usage }) {
  const inputTokens = usage?.input_tokens ?? 0
  const outputTokens = usage?.output_tokens ?? Math.max(1, Math.ceil(text.length / 4))

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  })

  res.write(sse('message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 0,
        server_tool_use: { web_search_requests: 1 },
      },
    },
  }))

  // Block 0: server_tool_use
  res.write(sse('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'server_tool_use', id: toolUseId, name: 'web_search', input: {} },
  }))
  res.write(sse('content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query }) },
  }))
  res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }))

  // Block 1: web_search_tool_result
  res.write(sse('content_block_start', {
    type: 'content_block_start',
    index: 1,
    content_block: {
      type: 'web_search_tool_result',
      tool_use_id: toolUseId,
      content: results.map(r => ({
        type: 'web_search_result',
        url: r.url,
        title: r.title,
        page_age: r.date || null,
        encrypted_content: '',
      })),
    },
  }))
  res.write(sse('content_block_stop', { type: 'content_block_stop', index: 1 }))

  // Block 2: synthesized text
  res.write(sse('content_block_start', {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'text', text: '' },
  }))
  res.write(sse('content_block_delta', {
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'text_delta', text },
  }))
  res.write(sse('content_block_stop', { type: 'content_block_stop', index: 2 }))

  res.write(sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: {
      output_tokens: outputTokens,
      server_tool_use: { web_search_requests: 1 },
    },
  }))
  res.write(sse('message_stop', { type: 'message_stop' }))
  res.end()
}

function writeAnthropicJson(res, { id, model, toolUseId, query, results, text, usage }) {
  const inputTokens = usage?.input_tokens ?? 0
  const outputTokens = usage?.output_tokens ?? Math.max(1, Math.ceil(text.length / 4))
  const payload = JSON.stringify({
    id,
    type: 'message',
    role: 'assistant',
    model,
    content: buildContentBlocks(toolUseId, query, results, text),
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      server_tool_use: { web_search_requests: 1 },
    },
  })
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

const COMPRESSIBLE_CT = /^(text\/(html|css|javascript|plain)|application\/(javascript|json|xml)|image\/svg\+xml)\b/i

function pickCompression(req, upstreamRes) {
  if (!COMPRESS_ENABLED) return null
  if (req.method === 'HEAD') return null
  const status = upstreamRes.statusCode || 200
  if (status < 200 || status === 204 || status === 304) return null
  if (upstreamRes.headers['content-encoding']) return null
  const ct = String(upstreamRes.headers['content-type'] || '')
  if (!COMPRESSIBLE_CT.test(ct) || /^text\/event-stream\b/i.test(ct)) return null
  const len = Number(upstreamRes.headers['content-length'])
  if (Number.isFinite(len) && len > 0 && len < 1024) return null

  const accept = String(req.headers['accept-encoding'] || '').toLowerCase()
  if (/\bbr\b/.test(accept)) return 'br'
  if (/\bgzip\b/.test(accept)) return 'gzip'
  return null
}

function appendVaryAcceptEncoding(varyHeader) {
  if (!varyHeader) return 'Accept-Encoding'
  const parts = String(varyHeader).split(',').map(s => s.trim()).filter(Boolean)
  if (!parts.some(p => p.toLowerCase() === 'accept-encoding')) parts.push('Accept-Encoding')
  return parts.join(', ')
}

function proxyPassThrough(req, res, prefixChunks = null, pipeRemainder = false) {
  const headers = { ...req.headers }
  if (prefixChunks !== null && !pipeRemainder) {
    const totalLen = prefixChunks.reduce((sum, b) => sum + b.length, 0)
    headers['content-length'] = String(totalLen)
    delete headers['transfer-encoding']
  }

  const upstreamReq = http.request(
    {
      hostname: UPSTREAM.hostname,
      port: Number(UPSTREAM.port || 80),
      path: req.url,
      method: req.method,
      headers,
    },
    upstreamRes => {
      const encoding = pickCompression(req, upstreamRes)
      if (!encoding) {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
        upstreamRes.pipe(res)
        return
      }

      const outHeaders = { ...upstreamRes.headers }
      delete outHeaders['content-length']
      outHeaders['content-encoding'] = encoding
      outHeaders.vary = appendVaryAcceptEncoding(outHeaders.vary)

      const compressor = encoding === 'br'
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
        : zlib.createGzip({ level: 6 })

      res.writeHead(upstreamRes.statusCode || 200, outHeaders)
      upstreamRes.pipe(compressor).pipe(res)
      compressor.on('error', () => { if (!res.destroyed) res.destroy() })
    },
  )

  upstreamReq.on('error', err => {
    if (!res.headersSent) {
      const msg = JSON.stringify({ type: 'error', error: { type: 'api_error', message: `OFM upstream unavailable: ${err.message}` } })
      res.writeHead(502, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(msg) })
      res.end(msg)
    } else if (!res.destroyed) {
      res.end()
    }
  })

  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy()
  })

  if (prefixChunks !== null) {
    for (const chunk of prefixChunks) upstreamReq.write(chunk)
    if (pipeRemainder) {
      req.pipe(upstreamReq)
    } else {
      upstreamReq.end()
    }
  } else {
    req.pipe(upstreamReq)
  }
}

function bufferUpTo(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
    }

    const onData = chunk => {
      chunks.push(chunk)
      total += chunk.length
      if (total > maxBytes) {
        done = true
        req.pause()
        cleanup()
        resolve({ overflow: true, chunks })
      }
    }

    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve({ overflow: false, chunks })
    }

    const onError = err => {
      if (done) return
      done = true
      cleanup()
      reject(err)
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

async function handleWebSearchIntercept(req, res, body) {
  if (!isAuthorized(req)) {
    const err = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } })
    res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(err) })
    res.end(err)
    return
  }

  const query = extractSearchQuery(body)
  const searchTool = body.tools.find(isWebSearchTool) || {}
  const allowedDomains = Array.isArray(searchTool.allowed_domains) ? searchTool.allowed_domains : []
  const blockedDomains = Array.isArray(searchTool.blocked_domains) ? searchTool.blocked_domains : []

  const id = `msg_${crypto.randomBytes(12).toString('hex')}`
  const toolUseId = `srvtoolu_${crypto.randomBytes(12).toString('hex')}`
  const model = typeof body.model === 'string' ? body.model : 'unknown'

  const t0 = Date.now()
  const { results, engineStats, deepFetched } = query
    ? await aggregatedSearch(query, { allowedDomains, blockedDomains })
    : { results: [], engineStats: {}, deepFetched: 0 }

  let synthesized = null
  if (results.length > 0) {
    try {
      synthesized = await synthesizeWithUpstream(body, req.headers, query, results)
    } catch (err) {
      process.stderr.write(`[websearch] synthesis fallback: ${err.message}\n`)
    }
  }

  const text = synthesized?.text || formatFallbackMarkdown(query, results, engineStats)
  const summary = Object.entries(engineStats)
    .map(([k, v]) => (v.ok ? `${k}:${v.count}(${v.ms}ms)` : `${k}:err`))
    .join(' ')
  process.stdout.write(
    `[websearch] q=${JSON.stringify(query)} results=${results.length} deep=${deepFetched} total=${Date.now() - t0}ms synth=${Boolean(synthesized?.text)} [${summary}]\n`,
  )

  const reply = { id, model, toolUseId, query, results, text, usage: synthesized?.usage || null }
  if (body.stream === true) {
    writeAnthropicStream(res, reply)
  } else {
    writeAnthropicJson(res, reply)
  }
}

const ANTHROPIC_PATHS = new Set(['/v1/messages', '/messages'])
const CHAT_PATHS = new Set(['/v1/chat/completions', '/chat/completions'])
const RESPONSES_PATHS = new Set(['/v1/responses', '/responses'])

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || '/').split('?')[0]

  if (req.method === 'GET' && pathname === '/_proxy/health') {
    const payload = JSON.stringify({
      ok: true,
      listen: `http://${HOST}:${PORT}`,
      upstream: UPSTREAM.origin,
      websearchEnabled: WEBSEARCH_ENABLED,
      compression: COMPRESS_ENABLED,
      protocols: ['anthropic', 'openai-chat', 'openai-responses'],
      engines: configuredEngines(),
      deepFetch: deepFetchConfig(),
      synthesize: SYNTHESIZE,
      outboundProxy: redactedProxy(),
      probeAll: probeAllConfig(),
    })
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
    return
  }

  // Intercept OFM UI "Probe availability" (POST /api/management/models/refresh { probe: true })
  // to probe all models via OFM's native /models/test without modifying OFM source.
  if (probeAllConfig().enabled && req.method === 'POST' && pathname === '/api/management/models/refresh') {
    let buffered
    try {
      buffered = await bufferUpTo(req, 64 * 1024)
    } catch {
      return
    }
    if (buffered.overflow) {
      proxyPassThrough(req, res, buffered.chunks, true)
      return
    }
    const raw = Buffer.concat(buffered.chunks)
    let body = null
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {}
    if (body && body.probe === true) {
      await handleProbeAllModels(req, res, UPSTREAM)
      return
    }
    proxyPassThrough(req, res, [raw], false)
    return
  }

  const isAnthropic = ANTHROPIC_PATHS.has(pathname)
  const isChat = CHAT_PATHS.has(pathname)
  const isResponses = RESPONSES_PATHS.has(pathname)

  // Only inspect supported completion endpoints when interception is enabled; everything else is zero-copy streamed.
  if (WEBSEARCH_ENABLED && req.method === 'POST' && (isAnthropic || isChat || isResponses)) {
    const maxBuffer = isAnthropic ? 256 * 1024 : 4 * 1024 * 1024
    const contentLength = Number(req.headers['content-length'] || 0)
    if (contentLength > maxBuffer) {
      proxyPassThrough(req, res)
      return
    }
    let buffered
    try {
      buffered = await bufferUpTo(req, maxBuffer)
    } catch {
      return
    }
    if (buffered.overflow) {
      proxyPassThrough(req, res, buffered.chunks, true)
      return
    }
    const raw = Buffer.concat(buffered.chunks)
    let body = null
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {}

    if (isAnthropic && isStandaloneWebSearchRequest(body)) {
      try {
        await handleWebSearchIntercept(req, res, body)
      } catch (err) {
        process.stderr.write(`[websearch:anthropic] error: ${err.stack || err.message}\n`)
        if (!res.headersSent) {
          const msg = JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } })
          res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(msg) })
          res.end(msg)
        } else if (!res.destroyed) {
          res.end()
        }
      }
      return
    }

    if ((isChat && isChatWebSearchRequest(body)) || (isResponses && isResponsesWebSearchRequest(body))) {
      if (!isAuthorized(req)) {
        const err = JSON.stringify({ error: { message: 'Invalid API key', type: 'authentication_error', param: null, code: null } })
        res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(err) })
        res.end(err)
        return
      }
      try {
        if (isChat) {
          await handleChatWebSearch(req, res, body, UPSTREAM.origin)
        } else {
          await handleResponsesWebSearch(req, res, body, UPSTREAM.origin)
        }
      } catch (err) {
        process.stderr.write(`[websearch:${isChat ? 'chat' : 'responses'}] error: ${err.stack || err.message}\n`)
        if (!res.headersSent) {
          const msg = JSON.stringify({ error: { message: err.message, type: 'server_error', param: null, code: null } })
          res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(msg) })
          res.end(msg)
        } else if (!res.destroyed) {
          res.end()
        }
      }
      return
    }

    proxyPassThrough(req, res, [raw], false)
    return
  }

  proxyPassThrough(req, res)
})

server.listen(PORT, HOST, () => {
  process.stdout.write(
    `ofm-websearch-proxy listening on http://${HOST}:${PORT} -> ${UPSTREAM.origin} ` +
    `(websearch=${WEBSEARCH_ENABLED ? 'on' : 'off'}, engines=${configuredEngines().join(',')}, proxy=${redactedProxy() || 'direct'})\n`,
  )
})

const shutdown = () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
