// OpenAI chat.completions 兼容层：目标语言解析 + 响应包装。
//
// Bing 的翻译车道本来就是"翻译"——请求被裁剪成（原文, 目标语言）二元组后
// 直调 ttranslatev3（fromLang=auto），这是上游的本义，质量最稳。聊天车道
//（bing-chat）把对话包装成指令式提示词走 LLM 车道，见 lib/bing.mjs。
//
// 语言解析沿用 hy-translate（lib/openai.mjs）已实测的规则：取最后一条 user
// 消息，匹配 "Translate to X:" / "翻译成 X：" 等提示词；识别不出用启发式
// 检测兜底（guessTarget）。

import { randomUUID } from "node:crypto"
import { UPSTREAM_MODEL, UPSTREAM_MODEL_CHAT } from "./bing.mjs"

// 沉浸式翻译 {{to}} 风格的语言名称 -> Bing 短码。
// Bing ttranslatev3 接受自描述语言码（zh-Hans/zh-Hant/en/ja/...，与 Edge/微软
// Translator 语言表一致），比混元的窄表宽。繁体中文 Bing 原生支持（zh-Hant）。
// 词条覆盖 magpie-translate 页面的 langName() 中文写法。
export const LANG_MAP = {
  "简体中文": "zh-Hans", "中文": "zh-Hans", "中文（简体）": "zh-Hans", "汉语": "zh-Hans",
  "simplified chinese": "zh-Hans", "chinese (simplified)": "zh-Hans", "chinese": "zh-Hans", "mandarin": "zh-Hans",
  "繁體中文": "zh-Hant", "繁体中文": "zh-Hant", "中文（繁體）": "zh-Hant", "traditional chinese": "zh-Hant", "chinese (traditional)": "zh-Hant",
  "english": "en", "英语": "en", "英文": "en",
  "japanese": "ja", "日语": "ja", "日文": "ja", "日本語": "ja",
  "korean": "ko", "韩语": "ko", "韩文": "ko", "한국어": "ko",
  "french": "fr", "法语": "fr", "法文": "fr", "français": "fr",
  "german": "de", "德语": "de", "德文": "de", "deutsch": "de",
  "spanish": "es", "西班牙语": "es", "西班牙文": "es", "español": "es",
  "russian": "ru", "俄语": "ru", "俄文": "ru", "русский": "ru",
  "portuguese": "pt", "葡萄牙语": "pt", "português": "pt",
  "italian": "it", "意大利语": "it", "italiano": "it",
  "arabic": "ar", "阿拉伯语": "ar", "العربية": "ar",
  "thai": "th", "泰语": "th", "ไทย": "th",
  "vietnamese": "vi", "越南语": "vi", "tiếng việt": "vi",
  "hindi": "hi", "印地语": "hi", "हिन्दी": "hi",
  "indonesian": "id", "印尼语": "id", "bahasa indonesia": "id",
  "turkish": "tr", "土耳其语": "tr", "türkçe": "tr",
  "polish": "pl", "波兰语": "pl", "polski": "pl",
  "dutch": "nl", "荷兰语": "nl", "nederlands": "nl",
  "czech": "cs", "捷克语": "cs", "čeština": "cs",
  "ukrainian": "uk", "乌克兰语": "uk", "українська": "uk",
}

// Bing 接受的短码白名单（微软 Translator 语言表的常用子集；码表来自
// learn.microsoft.com/azure/ai-services/translator/language-support）。
export const SUPPORTED = new Set([
  "zh-Hans", "zh-Hant", "en", "ja", "ko", "fr", "de", "es", "ru", "pt", "it",
  "ar", "th", "vi", "hi", "id", "tr", "pl", "nl", "cs", "uk",
])

// "fr-FR" -> "fr"（Bing 接受区域变体，但归一到短码更稳，zh-Hans/zh-Hant 除外）。
// 兼容 magpie-translate 的 LANG_EN 混合体："Simplified Chinese (简体中文)"、
// "Japanese (日本語)" —— 先整串试，再剥掉括号段起的所有尾巴重试。
export function resolveTarget(name) {
  const n = String(name ?? "").trim().toLowerCase()
  if (LANG_MAP[n]) return LANG_MAP[n]
  // zh 特判：zh/zh-CN/zh-SG → 简体，zh-TW/zh-HK → 繁体
  if (/^zh([-_](hans|sg|cn))?(\s*[(（].*)?$/.test(n)) return "zh-Hans"
  if (/^zh([-_](hant|tw|hk|mo))?(\s*[(（].*)?$/.test(n)) return "zh-Hant"
  const code = n.split("-")[0].trim()
  if (SUPPORTED.has(code)) return code
  const bare = n.replace(/\s*[(（][^)）]*[)）].*$/, "").trim()
  if (bare && bare !== n) return resolveTarget(bare)
  return null
}

// 启发式目标语言兜底：文本含 CJK（汉字/假名/韩文）→ 译 en；否则 → 译简中。
// 覆盖中英互译的主场景；与 target==detected 复读无关（Bing fromLang=auto
// 同语言时返回原文，是正常语义），只为给出合理默认。
export function guessTarget(text) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text) ? "en" : "zh-Hans"
}

// "Translate to X" / "翻译成 X" 后面的语言名：到换行/冒号/句读停——
// magpie-translate 图片提示词是 "…翻译成简体中文。按原有排版…"，句号必须截断。
const TARGET_RE = /(?:translate\s*to|翻译(?:成|为|到))\s*[:：]?\s*([^\n:：。．!！?？,，;；]+)/i

// magpie-translate 的语言陈述："into Simplified Chinese (简体中文)" / "into English"。
const INTO_RE = /into\s+([^\n.。]+)/i

// magpie-translate 页面专有载荷标记（防注入设计：正文包在这里面，指令文本不解析）。
const TRANS_INPUT_RE = /<translate_input>\n?([\s\S]*?)<\/translate_input>/

// msg.content 统一取文本（字符串或 multimodal 数组的 text part）。
function contentText(msg) {
  const c = msg?.content
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" ? String(p.text ?? "") : "")).join("")
  return String(c ?? "")
}

// multimodal 数组里是否带图片 part（magpie-translate 图片车道）。
function hasImagePart(msg) {
  const c = msg?.content
  return (
    Array.isArray(c) &&
    c.some((p) => p && typeof p === "object" && (p.type === "image_url" || p.type === "image" || p.image_url || p.image))
  )
}

// 从 magpie-translate 的语言陈述里取语言：
// "into Simplified Chinese (简体中文)" → zh-Hans；user 尾部还有 "without <translate_input>" 尾巴要剥。
function targetFromInto(sentence) {
  if (!sentence) return null
  return resolveTarget(sentence.replace(/\s+without\b.*$/i, ""))
}

// 解析请求：
// 1) magpie-translate 文本车道：system 声明语言 + user 用 <translate_input> 包正文
//   （防注入设计——正文里的 "Translate to…" 指令文本绝不能当提示词解析）。
// 2) magpie-translate 图片车道：multimodal user（中文提示词 + image part）→ image:true，
//   上游是纯文本接口，由调用方显式报错。
// 3) 其余（agent 聊天）：最后一条 user 消息匹配 "Translate to X:" / "翻译成 X："；
//   识别不出 guessTarget 启发式兜底。
// 返回 { text, target, matched, image }：matched 表示命中了显式语言提示。
export function extractRequest(messages = []) {
  const msgs = Array.isArray(messages) ? messages : []
  let user = null
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      user = msgs[i]
      break
    }
  }
  const sys = msgs.find((m) => m?.role === "system")
  const userText = contentText(user ?? {})

  // 1) magpie-translate 文本车道
  const ti = TRANS_INPUT_RE.exec(userText)
  if (ti) {
    let raw = null
    const sysInto = sys ? INTO_RE.exec(String(sys.content ?? "")) : null
    if (sysInto) raw = sysInto[1]
    if (!raw) {
      const userInto = INTO_RE.exec(userText.slice(ti.index + ti[0].length))
      if (userInto) raw = userInto[1]
    }
    const target = targetFromInto(raw)
    return { text: ti[1].trim(), target: target ?? guessTarget(ti[1]), matched: target !== null, image: false }
  }

  // 2) magpie-translate 图片车道（无 translate_input 包裹、带 image part）
  if (user && hasImagePart(user)) {
    return { text: "", target: null, matched: false, image: true }
  }

  // 3) 通用：提示词 / 启发式
  const m = TARGET_RE.exec(userText)
  if (!m) return { text: userText.trim(), target: guessTarget(userText), matched: false, image: false }
  const rawTarget = m[1]
  const text = userText.slice(m.index + m[0].length).replace(/^[\s:：]+/, "").trim()
  return { text, target: resolveTarget(rawTarget) ?? guessTarget(text), matched: true, image: false }
}

function responseId() {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

function baseResponse(model) {
  return {
    id: responseId(),
    created: Math.floor(Date.now() / 1000),
    model: model || UPSTREAM_MODEL,
  }
}

// 非流式 chat.completion。usage 由调用方用本地 BPE 计数填充（Bing 不回传
// token 计数；GPT-2 词表是社区通用近似口径）。
export function chatCompletion(content, model, usage) {
  return {
    ...baseResponse(model),
    object: "chat.completion",
    choices: [{
      index: 0,
      message: { role: "assistant", content },
      finish_reason: "stop",
    }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

// 流式 chunk 两段式——先发 role 段（content=null 时 delta 为 {role, content:""}），
// 再发全文 content 段；两段共享同一 id（OpenAI 规范）。
// finish_reason：中间段 null，末段 "stop"（标准 OpenAI 形态，@ai-sdk 依赖它收尾），
// 末段之后由 [DONE] 结束。
export function chatChunk(content, model, id, finishReason = null) {
  return {
    ...baseResponse(model),
    ...(id ? { id } : {}),
    object: "chat.completion.chunk",
    choices: [{
      index: 0,
      delta: content === null ? { role: "assistant", content: "" } : { content },
      finish_reason: finishReason,
    }],
  }
}

function sseLine(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

// 流式 SSE：role 段 → content 段(stop) → usage 段 → [DONE]。
// usage 段按 OpenAI stream_options.include_usage 标准形态：空 choices + usage
//（@ai-sdk/Cline 等客户端据此统计 token；Bing 无真值，由本地 BPE 计数填充）。
export function sseBody(translated, model, usage) {
  const id = responseId()
  const parts = [
    sseLine(chatChunk(null, model, id)),
    sseLine(chatChunk(translated, model, id, "stop")),
  ]
  if (usage) {
    parts.push(sseLine({
      ...baseResponse(model),
      id,
      object: "chat.completion.chunk",
      choices: [],
      usage,
    }))
  }
  parts.push("data: [DONE]\n\n")
  return parts.join("")
}

export function sseResponse(translated, model, usage) {
  return new Response(sseBody(translated, model, usage), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

export function errorResponse(status, message) {
  return jsonResponse(
    { error: { message, type: status >= 500 ? "upstream_error" : "invalid_request_error" } },
    status,
  )
}

export { UPSTREAM_MODEL, UPSTREAM_MODEL_CHAT }
