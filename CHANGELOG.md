# Changelog

## 0.1.0 (2026-12-29)

- 首版：Bing 翻译免费匿名接口接入 magpie 供应商 `bing-translate`
- 双模型：`bing-translate`（真翻译，fromLang=Auto-Detect）+ `bing-chat`（LLM 车道简单问答，指令式提示词包装 usedLLM 车道）
- 会话 token/IG 自动抓取与刷新（TTL ~1h，提前 2 分钟续期；401/403/205/非 JSON 自动重试一次）
- 回显检测 + 多提示词模板重试（zh→zh 等回显场景兜底，兜不住报 502）
- GPT-2 tokenizer（50257 词表，纯 JS BPE）本地 usage 估算：非流式填 usage、流式按 include_usage 追加 usage chunk
- 沉浸式翻译 / magpie-translate 页面协议适配（`<translate_input>` 防注入 + system 语言声明）；图片车道显式 400
- 实测：fromLang 自动检测码为 `Auto-Detect`（大小写敏感，auto/autodetect 均 400）；繁体中文原生支持（zh-Hant）
- 41 单测 node+bun 双绿；真机冒烟 5/5（翻译三语 + LLM 双路）
