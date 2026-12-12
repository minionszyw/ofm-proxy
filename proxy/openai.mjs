// OpenAI Chat Completions (/v1/chat/completions) & Responses API (/v1/responses)
// WebSearch interception handlers, backed by aggregatedSearch (search.mjs).
// Zero runtime dependencies.

import crypto from 'node:crypto'
import { aggregatedSearch } from './search.mjs'

const INTERNAL_SEARCH_TOOL = '__ofm_web_search'
const MAX_SEARCH_LOOPS = Number(process.env.WEBSEARCH_MAX_LOOPS || 3)
const UPSTREAM_TIMEOUT_MS = Number(process.env.WEBSEARCH_UPSTREAM_TIMEOUT_MS || 60000)

function isOpenAiWebSearchTool(tool) {
  if (!tool || typeof tool !== 'object') return false
  const type = typeof tool.type === 'string' ? tool.type : ''
  const fnName = typeof tool.function?.name === 'string' ? tool.function.name : ''
  const name = typeof tool.name === 'string' ? tool.name : ''
  return type.startsWith('web_search') || fnName === 'web_search' || name === 'web_search'
}

export function isChatWebSearchRequest(body) {
  if (!body || typeof body !== 'object') return false
  if (body.web_search_options && typeof body.web_search_options === 'object') return true
  if (Array.isArray(body.tools) && body.tools.some(isOpenAiWebSearchTool)) return true
  return false
}

export function isResponsesWebSearchRequest(body) {
  if (!body || typeof body !== 'object') return false
  if (Array.isArray(body.tools) && body.tools.some(isOpenAiWebSearchTool)) return true
  return false
}

function extractDomainFilters(body) {
  const allowed = []
  const blocked = []
  const collect = obj => {
    if (!obj || typeof obj !== 'object') return
    const f = obj.filters && typeof obj.filters === 'object' ? obj.filters : obj
    if (Array.isArray(f.allowed_domains)) allowed.push(...f.allowed_domains.filter(Boolean))
    if (Array.isArray(f.blocked_domains)) blocked.push(...f.blocked_domains.filter(Boolean))
  }
  collect(body.web_search_options)
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (isOpenAiWebSearchTool(t)) collect(t)
  }
  return {
    allowedDomains: [...new Set(allowed)],
    blockedDomains: [...new Set(blocked)],
  }
}

function parseQueryFromArgs(rawArgs) {
  if (typeof rawArgs === 'object' && rawArgs !== null) {
    return String(rawArgs.query || rawArgs.q || '').trim()
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs)
      if (parsed && typeof parsed === 'object') {
        return String(parsed.query || parsed.q || '').trim()
      }
    } catch {}
    return rawArgs.trim()
  }
  return ''
}

function formatToolSearchOutput(query, results, engineStats) {
  if (results.length === 0) {
    const errs = Object.entries(engineStats)
      .filter(([, s]) => !s.ok)
      .map(([k, s]) => `${k}: ${s.error}`)
      .join('; ')
    return `No web search results found for "${query}".${errs ? ` (${errs})` : ''}`
  }
  return results
    .map((r, i) => {
      const body = r.pageContent
        ? `Page Excerpt:\n${r.pageContent}`
        : `Snippet: ${r.snippet || '(no snippet)'}`
      return `[${i + 1}] ${r.title}\nURL: ${r.url}\nSources: ${(r.sources || [r.engine]).join(', ')}${r.date ? `\nDate: ${r.date}` : ''}\n${body}`
    })
    .join('\n\n---\n\n')
}

function buildAuthHeaders(reqHeaders) {
  const headers = { 'Content-Type': 'application/json' }
  if (reqHeaders.authorization) headers.Authorization = reqHeaders.authorization
  if (reqHeaders['x-api-key']) headers['x-api-key'] = reqHeaders['x-api-key']
  return headers
}

function sendJson(res, statusCode, payload) {
  const raw = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(raw),
  })
  res.end(raw)
}

function openAiError(res, statusCode, type, message) {
  sendJson(res, statusCode, { error: { message, type, param: null, code: null } })
}

async function callUpstreamJson(upstreamOrigin, path, reqHeaders, payload) {
  const res = await fetch(`${upstreamOrigin}${path}`, {
    method: 'POST',
    headers: buildAuthHeaders(reqHeaders),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  return { status: res.status, ok: res.ok, data, text }
}

// ============================================================================
// 1. OpenAI Chat Completions (/v1/chat/completions)
// ============================================================================

const CHAT_SEARCH_TOOL_DEF = {
  type: 'function',
  function: {
    name: INTERNAL_SEARCH_TOOL,
    description: 'Search the web for current information, facts, news, or documentation. Returns titles, URLs, and snippets.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Concise web search query' },
      },
      required: ['query'],
    },
  },
}

function writeChatStream(res, completion, includeUsage = false) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  })

  const id = completion.id || `chatcmpl-${crypto.randomBytes(8).toString('hex')}`
  const created = completion.created || Math.floor(Date.now() / 1000)
  const model = completion.model || ''
  const choice = completion.choices?.[0] || {}
  const message = choice.message || {}
  const finishReason = choice.finish_reason || 'stop'

  const sendChunk = (delta, finish = null, usage = undefined) => {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage !== undefined ? { usage } : {}),
    }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }

  sendChunk({ role: 'assistant', content: '' })

  if (typeof message.content === 'string' && message.content.length > 0) {
    // Emit in smooth slices
    const step = 120
    for (let i = 0; i < message.content.length; i += step) {
      sendChunk({ content: message.content.slice(i, i + step) })
    }
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    for (let idx = 0; idx < message.tool_calls.length; idx++) {
      const tc = message.tool_calls[idx]
      sendChunk({
        tool_calls: [{
          index: idx,
          id: tc.id,
          type: 'function',
          function: { name: tc.function?.name || '', arguments: tc.function?.arguments || '' },
        }],
      })
    }
  }

  if (Array.isArray(message.annotations) && message.annotations.length > 0) {
    sendChunk({ annotations: message.annotations })
  }

  sendChunk({}, finishReason)
  if (includeUsage && completion.usage) {
    res.write(`data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage: completion.usage,
    })}\n\n`)
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

export async function handleChatWebSearch(req, res, body, upstreamOrigin) {
  const t0 = Date.now()
  const { allowedDomains, blockedDomains } = extractDomainFilters(body)
  const hadWebSearchOptions = Boolean(body.web_search_options)
  const otherTools = (Array.isArray(body.tools) ? body.tools : []).filter(t => !isOpenAiWebSearchTool(t))

  const messages = Array.isArray(body.messages) ? [...body.messages] : []
  if (hadWebSearchOptions && otherTools.length === 0) {
    messages.unshift({
      role: 'system',
      content: `Web search is enabled for this request. Call the \`${INTERNAL_SEARCH_TOOL}\` tool first to retrieve up-to-date information and cite sources with markdown links.`,
    })
  }
  const basePayload = { ...body, stream: false }
  delete basePayload.web_search_options
  delete basePayload.stream_options

  const collectedCitations = []
  let searchCount = 0
  let lastCompletion = null

  for (let round = 0; round <= MAX_SEARCH_LOOPS; round++) {
    const canSearch = round < MAX_SEARCH_LOOPS
    const roundTools = canSearch ? [...otherTools, CHAT_SEARCH_TOOL_DEF] : otherTools
    const roundPayload = {
      ...basePayload,
      messages,
      ...(roundTools.length > 0 ? { tools: roundTools } : {}),
    }
    if (roundTools.length === 0) {
      delete roundPayload.tools
      delete roundPayload.tool_choice
    } else if (roundPayload.tool_choice && typeof roundPayload.tool_choice === 'object') {
      // Some upstreams (e.g. trae) only accept tool_choice "auto" or "none".
      const tcName = roundPayload.tool_choice.function?.name || roundPayload.tool_choice.name
      if (tcName === 'web_search' || tcName === INTERNAL_SEARCH_TOOL) {
        roundPayload.tool_choice = 'auto'
      }
    }

    const up = await callUpstreamJson(upstreamOrigin, '/v1/chat/completions', req.headers, roundPayload)
    if (!up.ok || !up.data) {
      if (up.data) sendJson(res, up.status, up.data)
      else openAiError(res, up.status || 502, 'server_error', up.text || 'Upstream chat completion failed')
      return
    }
    lastCompletion = up.data

    const msg = lastCompletion.choices?.[0]?.message || {}
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
    const searchCalls = toolCalls.filter(tc => tc?.function?.name === INTERNAL_SEARCH_TOOL)

    if (searchCalls.length === 0 || !canSearch) {
      // Filter out any stray internal tool calls on final round
      if (Array.isArray(msg.tool_calls)) {
        const clientCalls = msg.tool_calls.filter(tc => tc?.function?.name !== INTERNAL_SEARCH_TOOL)
        if (clientCalls.length === 0) delete msg.tool_calls
        else msg.tool_calls = clientCalls
      }
      break
    }

    // Execute all search calls in parallel
    messages.push({
      role: 'assistant',
      content: msg.content ?? null,
      tool_calls: searchCalls,
    })

    const executions = await Promise.all(
      searchCalls.map(async tc => {
        const query = parseQueryFromArgs(tc.function?.arguments)
        const { results, engineStats, deepFetched } = query
          ? await aggregatedSearch(query, { allowedDomains, blockedDomains })
          : { results: [], engineStats: {}, deepFetched: 0 }
        searchCount++
        for (const r of results) {
          if (!collectedCitations.some(c => c.url === r.url)) {
            collectedCitations.push({ url: r.url, title: r.title })
          }
        }
        const summary = Object.entries(engineStats)
          .map(([k, v]) => (v.ok ? `${k}:${v.count}(${v.ms}ms)` : `${k}:err`))
          .join(' ')
        process.stdout.write(`[websearch:chat] q=${JSON.stringify(query)} results=${results.length} deep=${deepFetched} [${summary}]\n`)
        return { id: tc.id, output: formatToolSearchOutput(query, results, engineStats) }
      }),
    )

    for (const ex of executions) {
      messages.push({ role: 'tool', tool_call_id: ex.id, content: ex.output })
    }
  }

  if (lastCompletion?.choices?.[0]?.message && collectedCitations.length > 0) {
    lastCompletion.choices[0].message.annotations = collectedCitations.slice(0, 8).map(c => ({
      type: 'url_citation',
      url_citation: { url: c.url, title: c.title, start_index: 0, end_index: 0 },
    }))
  }

  process.stdout.write(
    `[websearch:chat] done searches=${searchCount} citations=${collectedCitations.length} total=${Date.now() - t0}ms stream=${body.stream === true}\n`,
  )

  if (body.stream === true) {
    writeChatStream(res, lastCompletion, body.stream_options?.include_usage === true)
  } else {
    sendJson(res, 200, lastCompletion)
  }
}

// ============================================================================
// 2. OpenAI Responses API (/v1/responses — e.g. Codex CLI, Responses SDK)
// ============================================================================

const RESPONSES_SEARCH_TOOL_DEF = {
  type: 'function',
  name: INTERNAL_SEARCH_TOOL,
  description: 'Search the web for current information, facts, news, or documentation. Returns titles, URLs, and snippets.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Concise web search query' },
    },
    required: ['query'],
  },
}

function normalizeResponsesInput(rawInput) {
  const items = Array.isArray(rawInput)
    ? rawInput
    : rawInput !== undefined && rawInput !== null
      ? [typeof rawInput === 'string' ? { role: 'user', content: rawInput } : rawInput]
      : []
  // Drop historical web_search_call items that upstream models don't recognize
  return items.filter(item => item?.type !== 'web_search_call')
}

function buildResponsesAnnotations(citations) {
  return citations.slice(0, 8).map(c => ({
    type: 'url_citation',
    url: c.url,
    title: c.title,
    start_index: 0,
    end_index: 0,
  }))
}

function writeResponsesStream(res, finalResp, searchEvents) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  })

  let seq = 0
  const say = (type, payload) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload, sequence_number: seq++ })}\n\n`)
  }

  const baseResp = {
    id: finalResp.id,
    object: 'response',
    created_at: finalResp.created_at,
    model: finalResp.model,
    status: 'in_progress',
    output: [],
  }
  say('response.created', { response: baseResp })

  let outputIndex = 0
  const announcedOutput = []

  // 1. Emit completed web_search_call items first
  for (const ev of searchEvents) {
    const idx = outputIndex++
    const itemInProgress = {
      id: ev.id,
      type: 'web_search_call',
      status: 'in_progress',
      action: { type: 'search', query: ev.query },
    }
    const itemCompleted = { ...itemInProgress, status: 'completed' }
    say('response.output_item.added', { output_index: idx, item: itemInProgress })
    say('response.web_search_call.in_progress', { item_id: ev.id, output_index: idx })
    say('response.web_search_call.searching', { item_id: ev.id, output_index: idx })
    say('response.web_search_call.completed', { item_id: ev.id, output_index: idx })
    say('response.output_item.done', { output_index: idx, item: itemCompleted })
    announcedOutput.push(itemCompleted)
  }

  // 2. Emit model output items (reasoning, message, client function_call)
  for (const item of finalResp.output || []) {
    if (item.type === 'web_search_call') continue
    const idx = outputIndex++

    if (item.type === 'reasoning') {
      const summaryText = (item.summary || []).map(s => s?.text || '').join('')
      const skeleton = { id: item.id, type: 'reasoning', summary: [] }
      say('response.output_item.added', { output_index: idx, item: skeleton })
      say('response.reasoning_summary_part.added', {
        item_id: item.id, output_index: idx, summary_index: 0, part: { type: 'summary_text', text: '' },
      })
      if (summaryText) {
        say('response.reasoning_summary_text.delta', {
          item_id: item.id, output_index: idx, summary_index: 0, delta: summaryText,
        })
      }
      say('response.reasoning_summary_text.done', {
        item_id: item.id, output_index: idx, summary_index: 0, text: summaryText,
      })
      say('response.reasoning_summary_part.done', {
        item_id: item.id, output_index: idx, summary_index: 0, part: { type: 'summary_text', text: summaryText },
      })
      say('response.output_item.done', { output_index: idx, item })
      announcedOutput.push(item)
      continue
    }

    if (item.type === 'message') {
      const part = item.content?.[0] || { type: 'output_text', text: '', annotations: [] }
      const text = part.text || ''
      const annotations = Array.isArray(part.annotations) ? part.annotations : []
      const skeleton = { id: item.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] }
      say('response.output_item.added', { output_index: idx, item: skeleton })
      say('response.content_part.added', {
        item_id: item.id, output_index: idx, content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
      const step = 120
      for (let i = 0; i < text.length; i += step) {
        say('response.output_text.delta', {
          item_id: item.id, output_index: idx, content_index: 0, delta: text.slice(i, i + step),
        })
      }
      say('response.output_text.done', {
        item_id: item.id, output_index: idx, content_index: 0, text,
      })
      say('response.content_part.done', {
        item_id: item.id, output_index: idx, content_index: 0,
        part: { type: 'output_text', text, annotations },
      })
      say('response.output_item.done', { output_index: idx, item })
      announcedOutput.push(item)
      continue
    }

    if (item.type === 'function_call') {
      const args = item.arguments || ''
      const skeleton = { ...item, status: 'in_progress', arguments: '' }
      say('response.output_item.added', { output_index: idx, item: skeleton })
      if (args) {
        say('response.function_call_arguments.delta', {
          item_id: item.id, output_index: idx, delta: args,
        })
      }
      say('response.function_call_arguments.done', {
        item_id: item.id, output_index: idx, arguments: args,
      })
      say('response.output_item.done', { output_index: idx, item })
      announcedOutput.push(item)
      continue
    }

    say('response.output_item.added', { output_index: idx, item })
    say('response.output_item.done', { output_index: idx, item })
    announcedOutput.push(item)
  }

  const completedResp = {
    ...finalResp,
    status: finalResp.status || 'completed',
    output: announcedOutput,
  }
  const terminalEvent = completedResp.status === 'incomplete' ? 'response.incomplete' : 'response.completed'
  say(terminalEvent, { response: completedResp })
  res.end()
}

export async function handleResponsesWebSearch(req, res, body, upstreamOrigin) {
  const t0 = Date.now()
  const { allowedDomains, blockedDomains } = extractDomainFilters(body)
  const otherTools = (Array.isArray(body.tools) ? body.tools : []).filter(t => !isOpenAiWebSearchTool(t))

  const input = normalizeResponsesInput(body.input)
  const basePayload = { ...body, stream: false }

  const searchEvents = []
  const collectedCitations = []
  let lastResp = null

  for (let round = 0; round <= MAX_SEARCH_LOOPS; round++) {
    const canSearch = round < MAX_SEARCH_LOOPS
    const roundTools = canSearch ? [...otherTools, RESPONSES_SEARCH_TOOL_DEF] : otherTools
    const roundPayload = {
      ...basePayload,
      input,
      ...(roundTools.length > 0 ? { tools: roundTools } : {}),
    }
    if (roundTools.length === 0) {
      delete roundPayload.tools
      delete roundPayload.tool_choice
    } else if (
      roundPayload.tool_choice &&
      typeof roundPayload.tool_choice === 'object' &&
      (isOpenAiWebSearchTool(roundPayload.tool_choice) || roundPayload.tool_choice.name === INTERNAL_SEARCH_TOOL)
    ) {
      // Normalize named web_search tool_choice to "auto" for upstream compatibility (e.g. trae).
      roundPayload.tool_choice = 'auto'
    }

    const up = await callUpstreamJson(upstreamOrigin, '/v1/responses', req.headers, roundPayload)
    if (!up.ok || !up.data) {
      if (up.data) sendJson(res, up.status, up.data)
      else openAiError(res, up.status || 502, 'server_error', up.text || 'Upstream responses call failed')
      return
    }
    lastResp = up.data

    const output = Array.isArray(lastResp.output) ? lastResp.output : []
    const searchCalls = output.filter(it => it?.type === 'function_call' && it?.name === INTERNAL_SEARCH_TOOL)

    if (searchCalls.length === 0 || !canSearch) {
      // Strip any stray internal search calls on final round
      lastResp.output = output.filter(it => !(it?.type === 'function_call' && it?.name === INTERNAL_SEARCH_TOOL))
      break
    }

    // Execute all search calls in parallel
    const executions = await Promise.all(
      searchCalls.map(async fc => {
        const query = parseQueryFromArgs(fc.arguments)
        const { results, engineStats, deepFetched } = query
          ? await aggregatedSearch(query, { allowedDomains, blockedDomains })
          : { results: [], engineStats: {}, deepFetched: 0 }
        const wsId = `ws_${crypto.randomBytes(8).toString('hex')}`
        searchEvents.push({ id: wsId, query })
        for (const r of results) {
          if (!collectedCitations.some(c => c.url === r.url)) {
            collectedCitations.push({ url: r.url, title: r.title })
          }
        }
        const summary = Object.entries(engineStats)
          .map(([k, v]) => (v.ok ? `${k}:${v.count}(${v.ms}ms)` : `${k}:err`))
          .join(' ')
        process.stdout.write(`[websearch:responses] q=${JSON.stringify(query)} results=${results.length} deep=${deepFetched} [${summary}]\n`)
        return { fc, output: formatToolSearchOutput(query, results, engineStats) }
      }),
    )

    // Replay search function_calls + function_call_outputs into next round input
    for (const ex of executions) {
      input.push({
        type: 'function_call',
        call_id: ex.fc.call_id || ex.fc.id,
        name: INTERNAL_SEARCH_TOOL,
        arguments: ex.fc.arguments || '{}',
      })
      input.push({
        type: 'function_call_output',
        call_id: ex.fc.call_id || ex.fc.id,
        output: ex.output,
      })
    }
  }

  // Attach web_search_call items + url_citation annotations to final response
  if (lastResp && searchEvents.length > 0) {
    const wsItems = searchEvents.map(ev => ({
      id: ev.id,
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search', query: ev.query },
    }))
    const annotations = buildResponsesAnnotations(collectedCitations)
    const updatedOutput = (lastResp.output || []).map(item => {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        return {
          ...item,
          content: item.content.map(part =>
            part?.type === 'output_text'
              ? { ...part, annotations: [...(part.annotations || []), ...annotations] }
              : part,
          ),
        }
      }
      return item
    })
    lastResp.output = [...wsItems, ...updatedOutput]
  }

  process.stdout.write(
    `[websearch:responses] done searches=${searchEvents.length} citations=${collectedCitations.length} total=${Date.now() - t0}ms stream=${body.stream === true}\n`,
  )

  if (body.stream === true) {
    writeResponsesStream(res, lastResp, searchEvents)
  } else {
    sendJson(res, 200, lastResp)
  }
}
