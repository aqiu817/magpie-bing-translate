// Bing 翻译（www.bing.com/translator）非官方协议层。
//
// 协议来源：对 bingt2api（github.com/XxxXTeam/bingt2api，Python/FastAPI）的
// 静态阅读 + 2026-12-29 真机探针实测（详见 README「实测记录」）。
//
// 会话：GET /translator 页面，正则解析 params_AbusePreventionHelper
//（key/token，TTL 3600000ms）与 IG，缓存约 1 小时；401/403/429/205 等失效码
// 或 JSON 解析失败时 invalidate 重取（对齐 bingt2api 的重试骨架）。
//
// 关键实测结论（2026-12-29）：
//   - fromLang=en → to=zh-Hans 时 usedLLM:true，指令式提示词可得到对话回复
//   - to 参数决定输出语言，不锁中文（en→en 同样走 LLM）
//   - zh→zh 退化为回显垃圾（detectedLanguage 报 he）——同语言请求必须挡掉
//
// ⚠️ 所有上游请求必须走 globalThis.fetch：loader 返回的 fetch 会替换宿主同名
// 引用，直接写 fetch() 会递归调用自己（magpie-unisound 真机实测栈溢出）。

import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { countTokens } from "./tokenizer.mjs"

export const UPSTREAM = "https://www.bing.com"
// 插件侧模型 id（车道路由开关）：
//   bing-translate → 真翻译（ttranslatev3 fromLang=auto）
//   bing-chat      → LLM 车道聊天（指令式提示词包装 usedLLM 车道）
export const UPSTREAM_MODEL = "bing-translate"
export const UPSTREAM_MODEL_CHAT = "bing-chat"
export const PLUGIN_VERSION = "0.1.0"
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
export const STATE_FILE = "bing-translate-auth.json"

// Bing 单次请求上限 5000 字符；提示词预算留出指令模板的余量。
export const MAX_TEXT_CHARS = 5000
const MAX_PROMPT_CHARS = 4800
const PAGE_URL = "https://www.bing.com/translator"
const REFRESH_MARGIN_MS = 120_000 // 提前 2 分钟刷新，对齐 bingt2api
const REQUEST_TIMEOUT = 60_000
const DETAIL_MAX = 300

export class UpstreamError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// ---------------------------------------------------------------------------
// 会话状态（模块级单例）：token/key/IG + origin（跟随重定向，大陆 www→cn.bing.com）
// 可选落盘：token 本就短期有效，落盘只为少一次页面抓取（拿不到目录就内存态）。

let session = { token: "", key: "", ig: "", origin: UPSTREAM, expiresAt: 0 }
let dir = null
let inflightRefresh = null

export function setStoreDir(directory) {
  dir = directory || null
}

export function resetStateForTest() {
  session = { token: "", key: "", ig: "", origin: UPSTREAM, expiresAt: 0 }
  inflightRefresh = null
  dir = null
}

const HELPER_RE = /params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",(\d+)\]/
const IG_RE = /IG:"([^"]+)"/

async function refreshSession() {
  if (session.token && Date.now() < session.expiresAt) return
  if (!inflightRefresh) {
    inflightRefresh = (async () => {
      let res
      try {
        res = await globalThis.fetch(PAGE_URL, {
          headers: { "user-agent": USER_AGENT, "accept-language": "en-US,en;q=0.9" },
          redirect: "follow",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        })
      } catch (err) {
        throw new UpstreamError(502, `bing page fetch failed: ${String(err?.cause?.message ?? err?.message ?? err)}`)
      }
      if (!res.ok) {
        throw new UpstreamError(502, `bing translator page HTTP ${res.status}`)
      }
      const html = await res.text().catch(() => "")
      const helper = HELPER_RE.exec(html)
      const ig = IG_RE.exec(html)
      if (!helper || !ig) {
        throw new UpstreamError(502, "bing translator page: session params not found (page layout changed?)")
      }
      const ttl = Number(helper[3]) || 3_600_000
      session = {
        token: helper[2],
        key: helper[1],
        ig: ig[1],
        origin: new URL(res.url || PAGE_URL).origin,
        expiresAt: Date.now() + Math.max(60_000, ttl - REFRESH_MARGIN_MS),
      }
    })().finally(() => {
      inflightRefresh = null
    })
  }
  await inflightRefresh
}

// 内部信号：失效码 → 刷新会话重试。
class SessionRetry extends Error {}

// ttranslatev3 重试骨架：失效码刷新会话重试一次，429 透传（magpie 故障转移），
// 其余包成 502。
async function withSessionRetry(requestFn) {
  await refreshSession()
  let retried = false
  while (true) {
    try {
      return await requestFn()
    } catch (err) {
      if (err instanceof SessionRetry && !retried) {
        retried = true
        session.expiresAt = 0
        await refreshSession()
        continue
      }
      throw err
    }
  }
}

// 单次 ttranslatev3 调用。返回原始 JSON（数组=成功，对象=错误状态）。
async function ttranslatev3(text, fromLang, to) {
  const url = `${session.origin}/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(session.ig)}&IID=translator.5028.1`
  const body = new URLSearchParams({
    fromLang,
    to,
    text,
    token: session.token,
    key: session.key,
  })
  let res
  try {
    res = await globalThis.fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
        referer: PAGE_URL,
        origin: session.origin,
        "accept-language": "en-US,en;q=0.9",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    })
  } catch (err) {
    throw new UpstreamError(502, `bing network error: ${String(err?.cause?.message ?? err?.message ?? err)}`)
  }
  if (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 205) {
    // 429 也先走一次会话刷新重试：Bing 的 429 常见于 token 失效而非配额；
    // 二连 429 会作为 UpstreamError(429) 透传（withSessionRetry 只重试一次）。
    if (res.status !== 429) throw new SessionRetry()
    try {
      const retry = await (async () => {
        session.expiresAt = 0
        await refreshSession()
        return await ttranslatev3Once(text, fromLang, to)
      })()
      return retry
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 429) throw err
      throw new UpstreamError(429, "bing rate limited (429)")
    }
  }
  return ttranslatev3Parse(res)
}

// 独立出来的单发（429 重试路径用，避免递归套 withSessionRetry）。
async function ttranslatev3Once(text, fromLang, to) {
  const url = `${session.origin}/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(session.ig)}&IID=translator.5028.1`
  const body = new URLSearchParams({ fromLang, to, text, token: session.token, key: session.key })
  const res = await globalThis.fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": USER_AGENT,
      referer: PAGE_URL,
      origin: session.origin,
      "accept-language": "en-US,en;q=0.9",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  return ttranslatev3Parse(res)
}

async function ttranslatev3Parse(res) {
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, DETAIL_MAX)
    throw new UpstreamError(res.status === 429 ? 429 : 502, `bing HTTP ${res.status}: ${detail}`)
  }
  const data = await res.json().catch(() => null)
  if (data === null) {
    // 非 JSON 通常是验证码页
    throw new SessionRetry()
  }
  return data
}

// ---------------------------------------------------------------------------
// 翻译：真•翻译需求走原生翻译车道（fromLang=Auto-Detect），这正是 Bing 翻译
// 的本义，质量与稳定性远好于把翻译塞进提示词再让 LLM 车道"翻译"。
// 返回 { translated, detected }。

// ⚠️ 自动检测码是 "Auto-Detect"（网页前端原样值，大小写敏感）：2026-12-29
// 真机实锤 fromLang=auto / autodetect 一律 400，Auto-Detect / auto-detect 可用。
export const FROM_LANG_AUTO = "Auto-Detect"

export async function translate(text, target) {
  if (!text || !text.trim()) throw new UpstreamError(400, "empty text to translate")
  if (text.length > MAX_TEXT_CHARS) {
    throw new UpstreamError(400, `text too long: ${text.length} > ${MAX_TEXT_CHARS} chars (bing limit)`)
  }
  const data = await withSessionRetry(() => ttranslatev3(text, FROM_LANG_AUTO, target))
  return parseTranslations(data, text)
}

function parseTranslations(data, sourceText) {
  if (Array.isArray(data) && data.length > 0) {
    const item = data[0]
    const translations = item && typeof item === "object" ? item.translations : null
    if (Array.isArray(translations) && translations.length > 0 && typeof translations[0]?.text === "string") {
      return {
        translated: translations[0].text,
        detected: item?.detectedLanguage?.language ?? "",
      }
    }
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const status = data.statusCode ?? data.error?.statusCode
    const message = data.errorMessage ?? data.message ?? ""
    if (message || status) {
      throw new UpstreamError(502, `bing error ${status ?? ""}: ${String(message).slice(0, DETAIL_MAX)}`)
    }
  }
  throw new UpstreamError(502, `bing unexpected response: ${JSON.stringify(data).slice(0, DETAIL_MAX)}`)
}

// ---------------------------------------------------------------------------
// LLM 聊天车道：把对话包装成"写回复"的指令式提示词（对齐 bingt2api 的
// candidates 多模板 + 回显检测重试）。
//
// ⚠️ fromLang 永远不用 zh：zh→zh 会回显垃圾（2026-12-29 实锤）；内容语言由
// guessSourceLanguage 决定，en 框架包中文内容实测可用（质量一般但能答）。

const DEFAULT_SYSTEM = "You are a helpful assistant."
const BOILERPLATE_EN =
  "Write a short reply to the user's last message. " +
  "Reply in the same language as the last message. " +
  "Return only the reply text, without quotes or explanations."

const ECHO_MARKERS = [
  "用户：", "用户:", "助手：", "助手:", "Assistant:", "User:",
  "写一条回复", "写一个回复", "写一段简短", "只输出回复文本", "只返回回复文本",
  "Return only the reply text", "Write a short reply",
]

function looksLikeEcho(text) {
  return ECHO_MARKERS.some((m) => text.includes(m))
}

// msg.content 统一取文本（字符串或 multimodal 数组的 text part）。
export function contentText(msg) {
  const c = msg?.content
  if (Array.isArray(c)) {
    return c.map((p) => (p && typeof p === "object" ? String(p.text ?? "") : "")).join("")
  }
  return String(c ?? "")
}

// 提示词长度预算：超限从最早的轮次开始丢（保留 system 与最后一轮）。
function fitPrompt(head, turns, tail = "\nAssistant:") {
  const budget = MAX_PROMPT_CHARS
  const ts = turns.slice()
  if (head.length + tail.length + 20 > budget) {
    head = head.slice(0, Math.max(0, budget - tail.length - 40)).trimEnd()
  }
  let prompt = ""
  while (true) {
    prompt = `${head}\n\n${ts.join("\n")}${tail}`
    if (prompt.length <= budget || ts.length <= 1) break
    ts.shift()
  }
  if (prompt.length > budget) {
    prompt = prompt.slice(0, budget)
  }
  return prompt
}

// OpenAI messages → 指令式提示词候选列表（逐个尝试直到不回显）。
export function buildCandidates(messages) {
  const systemParts = []
  const turns = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const text = contentText(m).trim()
    if (!text) continue
    if (m.role === "system" || m.role === "developer") {
      systemParts.push(text)
    } else {
      const label = m.role === "assistant" ? "Assistant" : m.role === "tool" ? "Tool" : "User"
      turns.push(`${label}: ${text}`)
    }
  }
  const system = systemParts.join("\n\n") || DEFAULT_SYSTEM
  if (turns.length === 0) return []
  return [
    fitPrompt(`${system}\n\n${BOILERPLATE_EN}`, turns),
    fitPrompt(`${system} ${BOILERPLATE_EN}`, turns),
    fitPrompt(system, turns),
  ]
}

// 源语言猜测：CJK 占比 > 15% 视为中文（对齐 bingt2api）。绝不含 zh→zh 场景——
// 候选提示词的框架语言固定为英文，这里只决定 fromLang。
function guessSourceLanguage(prompt) {
  let cjk = 0
  for (const ch of prompt) {
    const cp = ch.codePointAt(0)
    if (cp >= 0x4e00 && cp <= 0x9fff) cjk++
  }
  return cjk > prompt.length * 0.15 ? "zh-Hans" : "en"
}

// LLM 车道：逐候选提示词调用翻译端点，跳过回显，返回完整回复文本与 usedLLM。
export async function chatComplete(messages) {
  const candidates = buildCandidates(messages)
  if (candidates.length === 0) throw new UpstreamError(400, "no user message in request")
  let last = ""
  for (const prompt of candidates) {
    const fromLang = guessSourceLanguage(prompt)
    const data = await withSessionRetry(() => ttranslatev3(prompt, fromLang, "zh-Hans"))
    const { translated } = parseTranslations(data, prompt)
    const text = translated.trim()
    if (text && !looksLikeEcho(text)) {
      return { text, usedLLM: data[0]?.usedLLM === true }
    }
    if (text) last = text
  }
  // 全部候选都回显：把最后一个非空结果带回去（调用方按 502 处理语义决定去留）
  if (last) return { text: last, usedLLM: false, echoed: true }
  throw new UpstreamError(502, "bing returned empty response for all prompt candidates")
}

// usage 估算：GPT-2 BPE 本地计数（Bing 不回传 token 计数，上游模型未知，
// GPT-2 词表是通用的近似口径）。
export function usageFor(messages, answer) {
  const promptTokens = countTokens(messages.map((m) => contentText(m)).join("\n"))
  const completionTokens = countTokens(answer)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}
