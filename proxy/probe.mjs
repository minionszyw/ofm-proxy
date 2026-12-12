// Minimal full-roster availability probe orchestrator for OFM >= v3.0.3.
// Intercepts POST /api/management/models/refresh ({ probe: true }) in ofm-proxy
// without modifying upstream OFM source, delegating every model test directly to
// OFM's native POST /api/management/models/test (which persists verdicts into
// OFM's own availability store as "实测可用" / "实测失败").

import http from 'node:http'

const PROBE_ALL_ENABLED = !/^(0|false|off|no)$/i.test(String(process.env.PROBE_ALL_MODELS ?? '1').trim())
const PROBE_CONCURRENCY = Math.max(1, Math.min(16, Number(process.env.PROBE_ALL_CONCURRENCY || 6)))
const PROBE_TIMEOUT_MS = Math.max(3000, Math.min(120000, Number(process.env.PROBE_ALL_TIMEOUT_MS || 20000)))
const PROBE_TOTAL_BUDGET_MS = Math.max(30000, Math.min(280000, Number(process.env.PROBE_ALL_TOTAL_BUDGET_MS || 260000)))
const PROBE_ONLY_VISIBLE = /^(1|true|on|yes)$/i.test(String(process.env.PROBE_ALL_ONLY_VISIBLE ?? '0').trim())
const EXCLUDE_CHANNELS = new Set(
  String(process.env.PROBE_ALL_EXCLUDE_CHANNELS ?? 'combo')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean),
)

export function probeAllConfig() {
  return {
    enabled: PROBE_ALL_ENABLED,
    concurrency: PROBE_CONCURRENCY,
    timeoutMs: PROBE_TIMEOUT_MS,
    totalBudgetMs: PROBE_TOTAL_BUDGET_MS,
    onlyVisible: PROBE_ONLY_VISIBLE,
    excludeChannels: [...EXCLUDE_CHANNELS],
  }
}

function forwardAuthHeaders(reqHeaders) {
  const out = {}
  for (const key of ['host', 'origin', 'referer', 'cookie', 'sec-fetch-site', 'sec-fetch-mode', 'accept-language', 'user-agent']) {
    if (reqHeaders[key] !== undefined) out[key] = reqHeaders[key]
  }
  return out
}

function localJsonRequest(upstream, { method, path, headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return }
    const rawBody = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const reqHeaders = { ...headers }
    if (rawBody !== null) {
      reqHeaders['content-type'] = 'application/json'
      reqHeaders['content-length'] = String(rawBody.length)
    }

    const req = http.request(
      {
        hostname: upstream.hostname,
        port: Number(upstream.port || 80),
        path,
        method,
        headers: reqHeaders,
      },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          cleanup()
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try { json = JSON.parse(text) } catch {}
          resolve({ status: res.statusCode || 502, headers: res.headers, json, text })
        })
      },
    )

    let timer = null
    const onAbort = () => { cleanup(); req.destroy(); reject(new Error('aborted')) }
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null }
      signal?.removeEventListener('abort', onAbort)
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => { cleanup(); req.destroy(); reject(new Error('timeout')) }, timeoutMs)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', err => { cleanup(); reject(err) })

    if (rawBody !== null) req.end(rawBody)
    else req.end()
  })
}

export async function handleProbeAllModels(req, res, upstream) {
  const startedAt = Date.now()
  const headers = forwardAuthHeaders(req.headers)
  const abortController = new AbortController()
  const onClientClose = () => { if (!res.writableEnded) abortController.abort() }
  res.once('close', onClientClose)

  try {
    // 1. Refresh catalog via OFM (preserves OFM's native session cookie & same-origin checks).
    const refreshRes = await localJsonRequest(upstream, {
      method: 'POST',
      path: '/api/management/models/refresh',
      headers,
      body: { probe: false },
      timeoutMs: 30000,
      signal: abortController.signal,
    })

    if (refreshRes.status !== 200 || !refreshRes.json) {
      res.writeHead(refreshRes.status, {
        'Content-Type': refreshRes.headers['content-type'] || 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(refreshRes.text),
      })
      res.end(refreshRes.text)
      return
    }

    const catalog = Array.isArray(refreshRes.json.catalog) ? refreshRes.json.catalog : []
    const targets = []
    let skipped = 0

    for (const entry of catalog) {
      const id = typeof entry?.id === 'string' ? entry.id : ''
      const channel = String(entry?.channel || 'anonymous').toLowerCase()
      if (!id || EXCLUDE_CHANNELS.has(channel) || id.startsWith('combo:')) { skipped++; continue }
      if (PROBE_ONLY_VISIBLE && (entry.hiddenByUser || entry.hiddenByGroup || entry.hiddenByLane || entry.hiddenByAllowlist)) {
        skipped++
        continue
      }
      targets.push(id)
    }

    // 2. Probe every target concurrently via OFM's native /api/management/models/test.
    let cursor = 0
    let okCount = 0
    let failCount = 0
    let budgetStopped = 0
    const deadline = startedAt + PROBE_TOTAL_BUDGET_MS

    const worker = async () => {
      while (!abortController.signal.aborted) {
        if (Date.now() >= deadline) { budgetStopped++; return }
        const index = cursor++
        if (index >= targets.length) return
        const id = targets[index]
        const perTimeout = Math.min(PROBE_TIMEOUT_MS, Math.max(2000, deadline - Date.now()))
        try {
          const r = await localJsonRequest(upstream, {
            method: 'POST',
            path: '/api/management/models/test',
            headers,
            body: { model: id },
            timeoutMs: perTimeout,
            signal: abortController.signal,
          })
          if (r.status === 200 && r.json?.ok === true) okCount++
          else failCount++
        } catch {
          if (!abortController.signal.aborted) failCount++
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, Math.max(1, targets.length)) }, () => worker()))

    if (abortController.signal.aborted || res.destroyed) return

    // 3. Return fresh summary with all OFM-persisted manualResults.
    let finalPayload = refreshRes.json
    try {
      const latest = await localJsonRequest(upstream, {
        method: 'GET',
        path: '/api/management/summary',
        headers,
        timeoutMs: 10000,
        signal: abortController.signal,
      })
      if (latest.status === 200 && latest.json) {
        finalPayload = { ...latest.json, sources: refreshRes.json.sources }
      }
    } catch {}

    const tested = okCount + failCount
    const elapsedMs = Date.now() - startedAt
    const probedAll = {
      total: targets.length,
      tested,
      ok: okCount,
      failed: failCount,
      skipped,
      budgetLimited: budgetStopped > 0,
      ms: elapsedMs,
    }

    process.stdout.write(
      `[probe-all] total=${targets.length} tested=${tested} ok=${okCount} failed=${failCount} skipped=${skipped} ms=${elapsedMs}\n`,
    )

    const out = JSON.stringify({ ...finalPayload, probedAll })
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(out),
    })
    res.end(out)
  } catch (err) {
    if (!abortController.signal.aborted && !res.headersSent && !res.destroyed) {
      const out = JSON.stringify({ error: `全量探测失败：${err.message}` })
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(out),
      })
      res.end(out)
    }
  } finally {
    res.removeListener('close', onClientClose)
  }
}
