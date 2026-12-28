// 真机冒烟：Bing 匿名接口（免费，无凭据无消耗）。
// 覆盖：会话抓取 → 真翻译车道（中→英 / 英→中）→ LLM 车道简单问答。
// 运行：npm run smoke（或 node scripts/smoke.mjs）

import {
  translate,
  chatComplete,
  UpstreamError,
} from "../lib/bing.mjs"

let failed = 0

async function step(name, fn) {
  try {
    const out = await fn()
    console.log(`✔ ${name}`)
    if (out) console.log(`  ${String(out).slice(0, 200)}`)
  } catch (err) {
    failed++
    console.error(`✖ ${name}: ${err instanceof UpstreamError ? `[${err.status}] ` : ""}${err?.message ?? err}`)
  }
}

console.log("== magpie-bing-translate smoke ==\n")

await step("翻译 en→zh：Hello world, this is a smoke test.", async () => {
  const r = await translate("Hello world, this is a smoke test.", "zh-Hans")
  return `→ ${r.translated} (detected=${r.detected})`
})

await step("翻译 zh→en：你好世界，这是一条冒烟测试。", async () => {
  const r = await translate("你好世界，这是一条冒烟测试。", "en")
  return `→ ${r.translated} (detected=${r.detected})`
})

await step("翻译 en→ja：The weather is nice today.", async () => {
  const r = await translate("The weather is nice today.", "ja")
  return `→ ${r.translated} (detected=${r.detected})`
})

await step("LLM 车道：What is the capital of France?", async () => {
  const { text, usedLLM } = await chatComplete([
    { role: "user", content: "What is the capital of France?" },
  ])
  return `→ ${text} (usedLLM=${usedLLM})`
})

await step("LLM 车道（中文输入）：用一句话介绍你自己", async () => {
  const { text, usedLLM } = await chatComplete([
    { role: "user", content: "用一句话介绍你自己" },
  ])
  return `→ ${text} (usedLLM=${usedLLM})`
})

console.log(failed === 0 ? "\nall smoke steps passed" : `\n${failed} step(s) failed`)
process.exit(failed === 0 ? 0 : 1)
