// magpie-bing-translate：把 Bing 翻译（www.bing.com/translator，微软 Translator
// 网页版同款后端）的免费匿名接口接入 magpie，作为供应商 `bing-translate`。
//
// 入口导出一个插件函数——magpie 会把入口文件的每个导出函数都当成插件调用，
// 辅助逻辑全部放在 lib/ 里：
//   BingTranslatePlugin() → 供应商 `bing-translate`（OpenAI chat 兼容主车道）
//
// 与 magpie-hunyuan-translate 同款集成方式：magpie 网关用 @ai-sdk/openai-compatible
// 统一转发，loader 返回自定义 fetch 接管 chat/completions 请求，在内存里把
// （messages → 原文+目标语言）→ ttranslatev3 →（译文 → OpenAI 响应）整条链路
// 包掉，magpie 与客户端无感知。
//
// 协议来源：bingt2api（github.com/XxxXTeam/bingt2api）静态阅读 + 2026-12-29
// 真机探针实测（详见 README）。这是非官方接口，随时可能变更/触发验证码；
// 仅供个人研究使用，请勿高频滥用。
//
// 使用方式：登录时 Key 随便填一个非空字符串（如 bing）即可启用——上游匿名
// 免费，Key 不会被读取；会话 token 由插件自动抓取与刷新。

import {
  UPSTREAM,
  UPSTREAM_MODEL,
  UPSTREAM_MODEL_CHAT,
  MAX_TEXT_CHARS,
  USER_AGENT,
  setStoreDir,
  translate,
  chatComplete,
  usageFor,
  UpstreamError,
  resetStateForTest,
} from "./lib/bing.mjs"
import { countTokens, contentOf } from "./lib/tokenizer.mjs"
import {
  SUPPORTED,
  LANG_MAP,
  guessTarget,
  extractRequest,
  chatCompletion,
  sseResponse,
  jsonResponse,
  errorResponse,
} from "./lib/openai.mjs"

// 上游未公布限流参数；网页端单用户口径建议 ≤5 req/s，取 4 稳妥（对齐 hy）。
const MAX_CONCURRENCY = 4

// 模型目录（显式构造返回——宿主实锤会把 provider 配置对象透传成"模型"）。
// limit：输入 = Bing 单次 5000 字符（2026-12-29 README/实测）；输出 = 上游未
// 公布，LLM 车道实测单段回复通常在数 K 字符内，取保守值。
// modalities 显式 text-only：上游是纯文本接口，不声明会被宿主默认补上 image，
// 客户端会误以为能读图（magpie-translate 图片车道也会误路由过来）。
// 两个模型 id 即车道路由开关：
//   bing-translate → 真翻译（ttranslatev3 fromLang=auto，Bing 本义，稳）
//   bing-chat      → LLM 车道聊天（指令式提示词包装，简单问答，质量有限）
// 均无推理/工具能力——全部显式关掉，避免 magpie 给客户端启用 reasoning/tool_call。
export const BING_MODELS = {
  [UPSTREAM_MODEL]: {
    name: "Bing Translate",
    limit: { context: MAX_TEXT_CHARS, output: 8192 },
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false,
    tool_call: false,
  },
  [UPSTREAM_MODEL_CHAT]: {
    name: "Bing Chat (LLM lane)",
    limit: { context: MAX_TEXT_CHARS, output: 8192 },
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false,
    tool_call: false,
  },
}

// 诊断日志走 stderr：宿主进程的诊断通道，请求成败不受影响。
function log(msg) {
  try {
    console.error(`[magpie-bing-translate] ${msg}`)
  } catch {
    // stderr 断裂不影响请求链路
  }
}

// 接管 magpie 发往供应商的请求：只处理 chat/completions 与 GET /models，
// 其余 URL（不应存在）透传给真 fetch 兜底。
function makeFetch() {
  return async function fetch(input, init) {
    const url = String(input)
    if (!url.includes("/chat/completions")) {
      if (/\/models$/.test(url) && (init?.method ?? "GET") === "GET") {
        return jsonResponse({
          object: "list",
          data: [UPSTREAM_MODEL, UPSTREAM_MODEL_CHAT].map((id) => ({ id, object: "model" })),
        })
      }
      return globalThis.fetch(input, init)
    }

    let body
    try {
      body = JSON.parse(String(init?.body ?? "{}"))
    } catch (e) {
      return errorResponse(400, `bad request body: ${e?.message ?? e}`)
    }
    const messages = Array.isArray(body?.messages) ? body.messages : []
    const { image } = extractRequest(messages)
    // 图片输入（Bing 网页翻译是纯文本接口）：显式报错。
    if (image) {
      return errorResponse(
        400,
        "Bing provider currently accepts text-only input; image translation is not supported by the upstream web endpoint.",
      )
    }
    const model = typeof body?.model === "string" && body.model ? body.model : UPSTREAM_MODEL

    // 聊天车道：bing-chat（指令式提示词包装 Bing 的 usedLLM 车道）
    if (model === UPSTREAM_MODEL_CHAT) {
      try {
        const { text, echoed } = await chatComplete(messages)
        if (echoed) {
          return errorResponse(502, "bing LLM lane echoed the prompt instead of replying (upstream behavior changed?)")
        }
        log(`[ok] chat -> ${text.length}B`)
        const usage = usageFor(messages, text)
        if (body?.stream) return sseResponse(text, model, usage)
        return jsonResponse(chatCompletion(text, model, usage))
      } catch (err) {
        const status = err instanceof UpstreamError ? err.status : 502
        log(`[fail] chat ${status}: ${String(err?.message ?? err).slice(0, 200)}`)
        return errorResponse(status, String(err?.message ?? err))
      }
    }

    // 翻译车道：模型 id 即路由（bing-translate 走 ttranslatev3 fromLang=auto）
    const { text, target, matched } = extractRequest(messages)
    if (!text) return errorResponse(400, "no user text to translate")
    if (!matched) {
      log(`未识别目标语言提示词，启发式检测 → ${target}: ${JSON.stringify(text.slice(0, 60))}`)
    }

    try {
      const { translated, detected } = await translate(text, target)
      if (detected) log(`[ok] ${detected}->${target} ${text.length}B -> ${translated.length}B`)
      // usage：GPT-2 BPE 本地估算（prompt=全部输入消息拼接，completion=译文）
      const usage = usageFor(messages, translated)
      if (body?.stream) return sseResponse(translated, model, usage)
      return jsonResponse(chatCompletion(translated, model, usage))
    } catch (err) {
      const status = err instanceof UpstreamError ? err.status : 502
      log(`[fail] ${status}: ${String(err?.message ?? err).slice(0, 200)}`)
      return errorResponse(status, String(err?.message ?? err))
    }
  }
}

function makePlugin() {
  return async function plugin({ magpie, directory } = {}) {
    // 会话 token 落盘位置：宿主配置目录；拿不到时退回内存态（重启重抓一次页面）。
    setStoreDir(directory)
    return {
      // 用 ??= 以免覆盖用户在 plugins.json 里的同名配置。
      config: async (cfg) => {
        cfg.provider ??= {}
        cfg.provider["bing-translate"] ??= {
          name: "Bing Translate",
          npm: "@ai-sdk/openai-compatible", // chat completions 主车道
          api: UPSTREAM,
          models: BING_MODELS,
        }
      },

      auth: {
        provider: "bing-translate",
        maxConcurrency: MAX_CONCURRENCY,
        methods: [
          {
            type: "api",
            label: "Bing 翻译（匿名免费，Key 随便填）",
            placeholder: "bing",
            // 无 authorize：key 原样保存，占位符而已，插件不读它。
            // 会话抓取由首个请求触发（translate → refreshSession 单飞）。
          },
        ],
        // 返回自定义 fetch 完全接管请求；baseURL 填上游域名（语义化，实际
        // 请求目标由本 fetch 决定）。UA 在我们自己的上游请求里带。
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}
          return { baseURL: UPSTREAM, fetch: makeFetch() }
        },
        // 匿名免费接口无额度概念：展示会话状态即可。
        // 查询本身会触发页面抓取（未抓取时），失败不影响请求链路。
        async usage(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") {
            return { plan: "Bing Translate", error: "尚未登录（Key 随便填一个即可启用）", windows: [] }
          }
          return {
            plan: "Bing Translate",
            note: "Bing 翻译网页匿名接口，无额度概念（上游限流/风控时请求失败，由 magpie 故障转移）。",
            windows: [],
          }
        },
      },

      // 静态模型目录：上游没有 /models 端点可拉，直接返回白名单。
      // ⚠️ 一律显式构造返回，不透传宿主参数。
      provider: {
        id: "bing-translate",
        async models() {
          return BING_MODELS
        },
      },
    }
  }
}

export const BingTranslatePlugin = makePlugin()

// 诊断辅助（非函数导出，宿主不会被当插件调用）：语言表与测试隔离出口。
export const _internal = {
  BING_MODELS,
  LANG_MAP,
  SUPPORTED,
  guessTarget,
  UPSTREAM_MODEL_CHAT,
  resetStateForTest,
}
