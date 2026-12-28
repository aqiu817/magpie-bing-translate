// magpie-bing-translate — GPT-2 tokenizer 纯 JS 计数器。
//
// 词表来自 openai/gpt-2 官方 encoder.json + vocab.bpe（byte-level BPE，
// vocab 50257，文件共 ~1.4MB，比混元 16MB 小一个量级）。只实现 token 计数
// 所需的最小路径：pre-tokenizer 切分 + BPE 合并 + 词表查找，不支持 decode。
// 用途：Bing 翻译不回传 usage，插件在本地估算 token 数供 magpie 用量统计；
// 上游底层模型未知，GPT-2 词表是社区通用的近似口径。

import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

let vocab = null
let ranks = null

function ensureLoaded() {
  if (vocab) return
  try {
    vocab = JSON.parse(readFileSync(join(HERE, "gpt2-vocab.json"), "utf-8"))
    const merges = readFileSync(join(HERE, "gpt2-merges.txt"), "utf-8").split("\n")
    ranks = new Map()
    for (const line of merges) {
      const t = line.trim()
      if (!t || t.startsWith("#")) continue
      const sp = t.indexOf(" ")
      if (sp <= 0) continue
      ranks.set(t.slice(0, sp) + t.slice(sp + 1), ranks.size)
    }
  } catch (e) {
    throw new Error(`gpt2 tokenizer load failed: ${e?.message ?? e}`)
  }
}

// GPT-2 pre-tokenizer（GPT-2 的 pattern 无大小写内联标志，Node 18+ 通用）。
const PRE_RE = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu

function bpeMerge(word) {
  let parts = Array.from(word).flatMap((ch) =>
    Array.from(new TextEncoder().encode(ch)).map((b) => String.fromCharCode(b)),
  )
  while (parts.length > 1) {
    let bestRank = Infinity
    let best = -1
    for (let i = 0; i < parts.length - 1; i++) {
      const r = ranks.get(parts[i] + parts[i + 1])
      if (r !== undefined && r < bestRank) {
        bestRank = r
        best = i
      }
    }
    if (best === -1) break
    parts = [parts.slice(0, best), parts[best] + parts[best + 1], ...parts.slice(best + 2)].flat()
  }
  return parts
}

// 计数一段文本的 token 数（byte-level BPE，近似值=真实 encode 的词块数）。
export function countTokens(text) {
  ensureLoaded()
  const words = text.match(PRE_RE) ?? []
  let total = 0
  for (const w of words) total += bpeMerge(w).length
  return total
}

// 计数 magpie-translate/agent 的消息数组（含 multimodal text part）。
export function countMessages(messages) {
  let total = 0
  for (const m of messages ?? []) total += countTokens(contentOf(m))
  return total
}

// 消息文本提取（multimodal content 数组取 text part 拼接）。
export function contentOf(m) {
  const c = m?.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" ? String(p.text ?? "") : "")).join("")
  return ""
}
