// Multi-engine keyless aggregated web search for OFM WebSearch interceptor.
// Features:
// - Parallel engines: Exa MCP, Bing (EN/CN), 360 Search, Baidu (direct mu= URLs)
//   + optional Tavily / Brave API / SearXNG via .env
// - Reciprocal Rank Fusion (RRF) + language-aware engine weights + keyword coverage reranking
// - Parallel top-page deep content reading (with SSRF guard & anti-bot detection)
// Zero runtime dependencies (Node.js >= 22 built-in fetch).

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const ENGINE_TIMEOUT_MS = Number(process.env.WEBSEARCH_ENGINE_TIMEOUT_MS || 5000)
const MAX_RESULTS_DEFAULT = Number(process.env.WEBSEARCH_MAX_RESULTS || 8)
const DEEP_FETCH_ENABLED = !/^(0|false|off|no)$/i.test(String(process.env.WEBSEARCH_DEEP_FETCH ?? '1').trim())
const DEEP_FETCH_COUNT = Math.max(0, Math.min(5, Number(process.env.WEBSEARCH_DEEP_FETCH_COUNT || 3)))
const DEEP_FETCH_TIMEOUT_MS = Number(process.env.WEBSEARCH_DEEP_FETCH_TIMEOUT_MS || 2800)
const DEEP_FETCH_MAX_CHARS = 2200

const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
  nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  middot: '·', bull: '•', hellip: '…', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®',
}

function decodeHtmlEntities(text) {
  if (!text) return ''
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (full, ent) => {
      const lower = ent.toLowerCase()
      if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower]
      if (lower.startsWith('#x')) {
        const cp = parseInt(lower.slice(2), 16)
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : full
      }
      if (lower.startsWith('#')) {
        const cp = Number(lower.slice(1))
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : full
      }
      return full
    })
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function sanitizeQuery(raw) {
  if (!raw) return ''
  let q = String(raw).replace(/\s+/g, ' ').trim()
  // Strip outer matching quotes
  if ((q.startsWith('"') && q.endsWith('"')) || (q.startsWith("'") && q.endsWith("'"))) {
    q = q.slice(1, -1).trim()
  }
  // Remove unmatched stray double quotes (e.g. `公司名" 工商` caused by partial stripping)
  const quoteCount = (q.match(/"/g) || []).length
  if (quoteCount % 2 === 1) {
    q = q.replace(/"/g, ' ')
  }
  return q.replace(/\s+/g, ' ').trim()
}

function hasCjk(text) {
  return /[\u4e00-\u9fff]/.test(text)
}

function decodeBingRedirect(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const u = parsed.searchParams.get('u')
      if (u && u.startsWith('a1')) {
        const b64 = u.slice(2).replace(/-/g, '+').replace(/_/g, '/')
        const decoded = Buffer.from(b64, 'base64').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
    }
  } catch {}
  return rawUrl
}

function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    u.hash = ''
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|spm|ref|fbclid|gclid|from|src)$/i.test(key)) u.searchParams.delete(key)
    }
    return u.toString().replace(/\/$/, '')
  } catch {
    return ''
  }
}

function isPrivateOrUnsafeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true
    const host = u.hostname.toLowerCase()
    if (
      host === 'localhost' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^0\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^fc|^fd|^fe80/i.test(host)
    ) {
      return true
    }
    return false
  } catch {
    return true
  }
}

function splitDomainRule(rule) {
  try {
    const u = new URL(rule.includes('://') ? rule : `https://${rule}`)
    const host = u.hostname.toLowerCase()
    const path = u.pathname.replace(/\/+$/, '')
    return { host, path: path === '/' ? '' : path }
  } catch {
    return { host: String(rule).toLowerCase().trim(), path: '' }
  }
}

export function urlMatchesDomain(url, rule) {
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase()
    const { host: ruleHost, path: rulePath } = splitDomainRule(rule)
    if (!ruleHost) return false
    const hostOk = host === ruleHost || host.endsWith(`.${ruleHost}`)
    if (!hostOk) return false
    if (!rulePath) return true
    const p = u.pathname.replace(/\/+$/, '') || '/'
    return p === rulePath || p.startsWith(`${rulePath}/`)
  } catch {
    return false
  }
}

function passesDomainFilter(url, { allowedDomains = [], blockedDomains = [] } = {}) {
  if (allowedDomains.length > 0 && !allowedDomains.some(d => urlMatchesDomain(url, d))) {
    return false
  }
  if (blockedDomains.length > 0 && blockedDomains.some(d => urlMatchesDomain(url, d))) {
    return false
  }
  return true
}

function buildEffectiveQuery(query, allowedDomains = []) {
  if (allowedDomains.length === 1 && !/\bsite:/i.test(query)) {
    const { host } = splitDomainRule(allowedDomains[0])
    if (host) return `site:${host} ${query}`
  }
  return query
}

// --- Relevance Tokenization & Scoring (CJK + English) ---
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'in', 'on', 'to', 'for', 'and', 'or', 'is', 'are', 'was', 'were',
  'with', 'by', 'at', 'from', 'as', 'about', 'what', 'how', 'when', 'where', 'which', 'who',
  '的', '了', '在', '是', '和', '与', '或', '吗', '呢', '吧', '啊', '什么', '怎么', '如何', '哪个', '哪些',
])

function extractQueryTerms(query) {
  const cleaned = query.replace(/\bsite:\S+/gi, ' ').toLowerCase()
  const terms = new Set()

  // English/alphanumeric tokens (e.g. "node.js", "v24", "uxp", "batchplay")
  for (const m of cleaned.matchAll(/[a-z0-9][a-z0-9._+-]{1,}/g)) {
    const tok = m[0].replace(/^[._+-]+|[._+-]+$/g, '')
    if (tok.length >= 2 && !STOP_WORDS.has(tok)) terms.add(tok)
  }

  // CJK segments: keep whole segment + overlapping 2-char bigrams for partial/entity matching
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0]
    if (!STOP_WORDS.has(seg)) terms.add(seg)
    if (seg.length >= 4) {
      for (let i = 0; i <= seg.length - 2; i += 2) {
        const bg = seg.slice(i, i + 2)
        if (!STOP_WORDS.has(bg)) terms.add(bg)
      }
      // Also include tail bigram if odd length
      if (seg.length % 2 === 1) {
        const tail = seg.slice(-2)
        if (!STOP_WORDS.has(tail)) terms.add(tail)
      }
    }
  }
  return [...terms]
}

function computeRelevanceFactor(item, query, terms) {
  if (terms.length === 0) return 1.0
  const titleLower = (item.title || '').toLowerCase()
  const snipLower = (item.snippet || '').toLowerCase()
  const urlLower = (item.url || '').toLowerCase()

  let weightedHits = 0
  let totalWeight = 0
  for (const term of terms) {
    // Longer CJK entity names or technical tokens carry slightly higher weight
    const w = term.length >= 4 ? 1.6 : 1.0
    totalWeight += w
    if (titleLower.includes(term)) {
      weightedHits += w * 1.15
    } else if (snipLower.includes(term)) {
      weightedHits += w * 0.9
    } else if (urlLower.includes(term)) {
      weightedHits += w * 0.6
    }
  }

  const coverage = Math.min(1.0, weightedHits / (totalWeight || 1))
  let factor = 0.28 + 1.72 * coverage

  // Strong penalty for off-topic results that barely match the query
  if (terms.length >= 3 && coverage < 0.22) {
    factor *= 0.25
  }

  // Exact long-token / core phrase bonus (e.g. exact company name or exact setting key)
  const coreChunks = query
    .replace(/\bsite:\S+/gi, ' ')
    .split(/\s+/)
    .filter(s => s.length >= 4)
  for (const chunk of coreChunks.slice(0, 2)) {
    const lc = chunk.toLowerCase()
    if (titleLower.includes(lc)) factor += 0.35
    else if (snipLower.includes(lc)) factor += 0.18
  }

  return factor
}

// --- Engine 1: Exa MCP (keyless by default; upgrades if EXA_API_KEY is set) ---
async function searchExa(query, limit) {
  const apiKey = (process.env.EXA_API_KEY || '').trim()
  const baseUrl = apiKey
    ? `https://mcp.exa.ai/mcp?exaApiKey=${encodeURIComponent(apiKey)}`
    : 'https://mcp.exa.ai/mcp'
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 'claude-code/1.0',
  }

  const initRes = await fetch(baseUrl, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ofm-search-proxy', version: '1.0' },
      },
    }),
  })
  if (!initRes.ok) throw new Error(`Exa init HTTP ${initRes.status}`)
  const sid = initRes.headers.get('mcp-session-id')
  await initRes.text()

  const callHeaders = sid ? { ...headers, 'mcp-session-id': sid } : headers
  const callRes = await fetch(baseUrl, {
    method: 'POST',
    headers: callHeaders,
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS + 2000),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: { query, numResults: Math.min(limit, 8) },
      },
    }),
  })
  if (!callRes.ok) throw new Error(`Exa call HTTP ${callRes.status}`)
  const raw = await callRes.text()

  let combinedText = ''
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    try {
      const payload = JSON.parse(line.slice(5).trim())
      const parts = payload?.result?.content
      if (Array.isArray(parts)) {
        combinedText += parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('\n')
      }
    } catch {}
  }
  if (!combinedText) {
    try {
      const payload = JSON.parse(raw)
      const parts = payload?.result?.content
      if (Array.isArray(parts)) {
        combinedText = parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('\n')
      }
    } catch {}
  }

  if (/rate limit|too many requests/i.test(combinedText) && !combinedText.includes('URL:')) {
    throw new Error('Exa rate limited')
  }

  const results = []
  const chunks = combinedText.split(/(?=^Title:\s)/m)
  for (const chunk of chunks) {
    let title = chunk.match(/^Title:\s*(.+)$/m)?.[1]?.trim() || ''
    const url = chunk.match(/^URL:\s*(https?:\/\/\S+)/m)?.[1]?.trim() || ''
    const published = chunk.match(/^Published(?: Date)?:\s*(.+)$/m)?.[1]?.trim() || ''
    const hlMatch = chunk.match(/(?:Highlights|Text|Summary):\s*([\s\S]*)$/i)
    const snippet = (hlMatch ? hlMatch[1] : '')
      .replace(/^>\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1600)
    if (!url) continue
    if (!title || title === 'N/A') {
      try { title = new URL(url).hostname } catch { continue }
    }
    results.push({
      title,
      url,
      snippet,
      date: published && published !== 'N/A' ? published : null,
      engine: 'exa',
    })
  }
  return results
}

// --- Engine 2: Bing HTML (EN & ZH, keyless) ---
async function searchBing(query, limit) {
  const isZh = hasCjk(query)
  const host = isZh ? 'https://cn.bing.com/search' : 'https://www.bing.com/search'
  const params = new URLSearchParams({ q: query, count: String(Math.min(limit + 4, 15)) })
  if (!isZh) params.set('mkt', 'en-US')

  const res = await fetch(`${host}?${params}`, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': isZh ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
      Accept: 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Bing HTTP ${res.status}`)
  const html = await res.text()

  const results = []
  for (const match of html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/g)) {
    const block = match[0]
    const anchor = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!anchor) continue
    const url = decodeBingRedirect(decodeHtmlEntities(anchor[1]))
    const title = decodeHtmlEntities(anchor[2])
    const snippetMatch =
      block.match(/<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i) ||
      block.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
    const snippet = snippetMatch ? decodeHtmlEntities(snippetMatch[1]).slice(0, 600) : ''
    if (!url || !/^https?:\/\//i.test(url) || !title) continue
    results.push({ title, url, snippet, date: null, engine: 'bing' })
    if (results.length >= limit) break
  }
  return results
}

// --- Engine 3: 360 Search (strong Chinese entity/tech coverage, direct data-mdurl) ---
async function searchSo360(query, limit) {
  const url = `https://www.so.com/s?q=${encodeURIComponent(query)}`
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`360 HTTP ${res.status}`)
  const html = await res.text()

  const results = []
  for (const match of html.matchAll(/<li[^>]*class="res-list"[\s\S]*?<\/li>/g)) {
    const block = match[0]
    const anchor = block.match(/<h3[^>]*class="res-title[^"]*"[^>]*>[\s\S]*?<a[^>]*data-mdurl="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!anchor) continue
    const targetUrl = decodeHtmlEntities(anchor[1])
    if (/^https?:\/\/(hao\.360\.com|tv\.360kan\.com)\b/i.test(targetUrl)) continue
    const title = decodeHtmlEntities(anchor[2])
    const descMatch =
      block.match(/<p[^>]*class="res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/i) ||
      block.match(/<div[^>]*class="res-comm-con[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
    const snippet = descMatch ? decodeHtmlEntities(descMatch[1]).slice(0, 600) : ''
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl) || !title) continue
    results.push({ title, url: targetUrl, snippet, date: null, engine: 'so360' })
    if (results.length >= limit) break
  }
  return results
}

// --- Engine 4: Baidu (direct canonical mu= URLs, great for Chinese entities/news) ---
async function searchBaidu(query, limit) {
  const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${Math.min(limit + 4, 12)}`
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Baidu HTTP ${res.status}`)
  const html = await res.text()

  const results = []
  const re = /<div[^>]*class="[^"]*c-container[^"]*"[^>]*mu="([^"]+)"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*c-container|$)/g
  for (const match of html.matchAll(re)) {
    const targetUrl = decodeHtmlEntities(match[1])
    if (!/^https?:\/\//i.test(targetUrl)) continue
    // Filter out Baidu internal pseudo-URLs (cards, recommend lists, no-url placeholders)
    if (/(nourl\.|recommend_list\.baidu\.com|\.ubs\.baidu\.com)/i.test(targetUrl)) continue

    const block = match[2]
    const titleMatch = block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1]) : ''
    if (!title) continue

    // Strip scripts, styles, JSON comment blobs, and title to get clean snippet
    const cleanedBlock = block
      .replace(/<!--s-data:[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<h3[^>]*>[\s\S]*?<\/h3>/gi, ' ')
    let snippet = decodeHtmlEntities(cleanedBlock)
      .replace(/","[\s\S]*$/, '') // Trim trailing embedded JSON fragments if any
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600)

    results.push({ title, url: targetUrl, snippet, date: null, engine: 'baidu' })
    if (results.length >= limit) break
  }
  return results
}

// --- Optional Engine 5: SearXNG (when SEARXNG_URL is configured) ---
async function searchSearxng(query, limit) {
  const base = (process.env.SEARXNG_URL || '').replace(/\/+$/, '')
  if (!base) return []
  const res = await fetch(`${base}/search?format=json&q=${encodeURIComponent(query)}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`)
  const data = await res.json()
  return (data.results || []).slice(0, limit).map(r => ({
    title: String(r.title || '').trim(),
    url: String(r.url || '').trim(),
    snippet: String(r.content || '').trim().slice(0, 800),
    date: r.publishedDate || null,
    engine: 'searxng',
  })).filter(r => r.url && r.title)
}

// --- Optional Engine 6: Tavily (when TAVILY_API_KEY is configured) ---
async function searchTavily(query, limit) {
  const apiKey = (process.env.TAVILY_API_KEY || '').trim()
  if (!apiKey) return []
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
    body: JSON.stringify({ api_key: apiKey, query, max_results: limit, search_depth: 'advanced' }),
  })
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`)
  const data = await res.json()
  return (data.results || []).map(r => ({
    title: String(r.title || '').trim(),
    url: String(r.url || '').trim(),
    snippet: String(r.content || '').trim().slice(0, 1400),
    date: r.published_date || null,
    engine: 'tavily',
  })).filter(r => r.url && r.title)
}

// --- Optional Engine 7: Brave Search API (when BRAVE_API_KEY is configured) ---
async function searchBraveApi(query, limit) {
  const apiKey = (process.env.BRAVE_API_KEY || '').trim()
  if (!apiKey) return []
  const res = await fetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(limit, 10)}`,
    {
      headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
      signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
    },
  )
  if (!res.ok) throw new Error(`Brave API HTTP ${res.status}`)
  const data = await res.json()
  return (data.web?.results || []).map(r => ({
    title: String(r.title || '').trim(),
    url: String(r.url || '').trim(),
    snippet: String(r.description || '').trim().slice(0, 800),
    date: r.age || null,
    engine: 'brave',
  })).filter(r => r.url && r.title)
}

// --- Deep Content Reader (fetches top ranked pages in parallel) ---
function extractReadableText(html) {
  // Prefer <article> or <main> body if available and substantial
  const mainMatch =
    html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) ||
    html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)
  let src = mainMatch && mainMatch[1].length > 400 ? mainMatch[1] : html

  src = src
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|br|pre|blockquote)>/gi, '\n')

  const text = decodeHtmlEntities(src.replace(/\n+/g, ' __NL__ '))
    .replace(/\s*__NL__\s*/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length >= 4)
    .join('\n')

  // Reject anti-bot / Cloudflare / login walls
  if (
    text.length < 120 ||
    /just a moment\.\.\.|enable javascript and cookies|verify you are human|安全验证|请输入验证码|人机验证|access denied/i.test(text.slice(0, 400))
  ) {
    return ''
  }
  return text.slice(0, DEEP_FETCH_MAX_CHARS)
}

async function fetchPageExcerpt(url) {
  if (isPrivateOrUnsafeUrl(url)) return ''
  if (/\.(pdf|zip|tar|gz|png|jpg|jpeg|gif|webp|mp4|mp3|exe|dmg)$/i.test(url.split('?')[0])) return ''

  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(DEEP_FETCH_TIMEOUT_MS),
  })
  if (!res.ok) return ''
  const ct = (res.headers.get('content-type') || '').toLowerCase()
  if (!ct.includes('text/html') && !ct.includes('text/plain') && !ct.includes('application/xhtml')) return ''

  // Cap downloaded bytes to ~350 KB
  const reader = res.body?.getReader()
  if (!reader) return ''
  const chunks = []
  let total = 0
  while (total < 350 * 1024) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
  }
  try { await reader.cancel() } catch {}

  const raw = Buffer.concat(chunks).toString('utf8')
  if (ct.includes('text/plain')) return raw.trim().slice(0, DEEP_FETCH_MAX_CHARS)
  return extractReadableText(raw)
}

async function enrichWithDeepFetch(results) {
  if (!DEEP_FETCH_ENABLED || DEEP_FETCH_COUNT <= 0 || results.length === 0) return 0
  // Prioritize top-ranked items that only have short SERP snippets (< 900 chars)
  const candidates = results
    .filter(r => (r.snippet?.length || 0) < 900 && !isPrivateOrUnsafeUrl(r.url))
    .slice(0, DEEP_FETCH_COUNT)
  if (candidates.length === 0) return 0

  let enriched = 0
  await Promise.allSettled(
    candidates.map(async item => {
      try {
        const excerpt = await fetchPageExcerpt(item.url)
        if (excerpt && excerpt.length > (item.snippet?.length || 0) + 120) {
          item.pageContent = excerpt
          enriched++
        }
      } catch {}
    }),
  )
  return enriched
}

const ENGINE_REGISTRY = {
  exa: searchExa,
  bing: searchBing,
  so360: searchSo360,
  baidu: searchBaidu,
  searxng: searchSearxng,
  tavily: searchTavily,
  brave: searchBraveApi,
}

export function configuredEngines() {
  if (process.env.WEBSEARCH_ENGINES) {
    return process.env.WEBSEARCH_ENGINES
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(name => name in ENGINE_REGISTRY)
  }
  const list = ['bing', 'baidu', 'exa']
  if (process.env.SEARXNG_URL) list.unshift('searxng')
  if (process.env.TAVILY_API_KEY) list.unshift('tavily')
  if (process.env.BRAVE_API_KEY) list.unshift('brave')
  return list
}

export function deepFetchConfig() {
  return { enabled: DEEP_FETCH_ENABLED, count: DEEP_FETCH_COUNT }
}

export async function aggregatedSearch(rawQuery, {
  allowedDomains = [],
  blockedDomains = [],
  maxResults = MAX_RESULTS_DEFAULT,
  deepFetch = true,
} = {}) {
  const query = sanitizeQuery(rawQuery)
  const engines = configuredEngines()
  const effectiveQuery = buildEffectiveQuery(query, allowedDomains)

  // Uniform priority weights following default order: bing > baidu > exa
  const engineWeights = {
    tavily: 1.5,
    brave: 1.4,
    searxng: 1.35,
    bing: 1.35,
    baidu: 1.25,
    exa: 1.15,
    so360: 1.0,
  }

  const settled = await Promise.allSettled(
    engines.map(async name => {
      const t0 = Date.now()
      const items = await ENGINE_REGISTRY[name](effectiveQuery, maxResults)
      return { name, items, ms: Date.now() - t0 }
    }),
  )

  const seen = new Map()
  const engineStats = {}
  const RRF_K = 10

  for (let i = 0; i < settled.length; i++) {
    const name = engines[i]
    const outcome = settled[i]
    if (outcome.status === 'rejected') {
      engineStats[name] = { ok: false, error: outcome.reason?.message || String(outcome.reason) }
      continue
    }
    const { items, ms } = outcome.value
    engineStats[name] = { ok: true, count: items.length, ms }
    const weight = engineWeights[name] ?? 1.0

    for (let rank = 0; rank < items.length; rank++) {
      const item = items[rank]
      const norm = normalizeUrl(item.url)
      if (!norm) continue
      if (!passesDomainFilter(item.url, { allowedDomains, blockedDomains })) continue

      const rrfDelta = weight / (RRF_K + rank + 1)
      const existing = seen.get(norm)
      if (!existing) {
        seen.set(norm, { ...item, sources: [name], rrfScore: rrfDelta })
      } else {
        existing.rrfScore += rrfDelta
        if (!existing.sources.includes(name)) existing.sources.push(name)
        if ((item.snippet?.length || 0) > (existing.snippet?.length || 0)) {
          existing.snippet = item.snippet
        }
        if (!existing.date && item.date) existing.date = item.date
      }
    }
  }

  const terms = extractQueryTerms(query)
  const scored = [...seen.values()].map(item => ({
    ...item,
    finalScore: item.rrfScore * computeRelevanceFactor(item, query, terms),
  }))

  scored.sort((a, b) => b.finalScore - a.finalScore)
  const results = scored.slice(0, maxResults)

  const deepFetched = deepFetch ? await enrichWithDeepFetch(results) : 0

  return { query, effectiveQuery, results, engineStats, deepFetched }
}
