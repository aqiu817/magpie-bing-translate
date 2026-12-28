# magpie-bing-translate

Use Bing Translate (`www.bing.com/translator`, the free anonymous endpoint behind Microsoft Translator web) as a [magpie](https://usemagpie.ai) provider: `bing-translate`.

> 中文文档：[README.md](README.md)

- **No credentials needed**: fill any non-empty string (e.g. `bing`) as the Key to enable — the plugin fetches and refreshes the session token automatically
- **Free**: anonymous upstream, no quota concept
- **Two models, model id is the switch**:
  - `bing-translate` — **true translation** (`ttranslatev3`, `fromLang=Auto-Detect`): the upstream's native purpose, best quality and stability. **Use this for immersive-translate / magpie-translate needs**
  - `bing-chat` — **LLM-lane simple QA** (instruction-style prompt wrapping the `usedLLM` lane): handles simple questions; no real multi-turn, no tools, no vision
- **Token counting**: upstream returns no usage; the plugin estimates with the GPT-2 tokenizer (50257 vocab, pure-JS BPE, ~1.4MB) — non-streaming fills the `usage` field, streaming appends a usage chunk per OpenAI `include_usage`
- Both models have no reasoning/tool-call — explicitly disabled

## Which model for what

| Scenario | Model | Notes |
|---|---|---|
| **True translation** (immersive-translate, magpie-translate page, selection translate) | `bing-translate` | Upstream *is* a translation service — most stable |
| Simple QA (common sense, one-line replies) | `bing-chat` | Limited quality, toy-grade |
| Complex chat / writing / code | Prefer [magpie-hunyuan-translate](https://github.com/aqiu817/magpie-hunyuan-translate) `hunyuan-chat` | No real multi-turn on this lane |

## Install

```bash
magpie plugin add https://github.com/aqiu817/magpie-bing-translate
```

Then in magpie Settings → Plugins → Bing Translate, fill any non-empty string as the Key.

## Target languages

Parses the target language from the **last user message**: `Translate to {{to}}:`, `翻译成 {{to}}：`, bare codes (`ja`, `fr-FR`), and the [magpie-translate](https://github.com/aqiu817/magpie-translate) page format (system language declaration + `<translate_input>` payload, injection-safe). Falls back to a CJK heuristic (`en` for CJK input, `zh-Hans` otherwise).

Unlike Hunyuan Translate, **Bing natively supports Traditional Chinese**: `zh-TW` / `zh-Hant` → `zh-Hant`. See `LANG_MAP` / `SUPPORTED` in `lib/openai.mjs` for the full code table.

## Verified upstream protocol (bingt2api reading + live probes, 2026-12-29)

```
1. Session fetch (cached ~1h, auto-refreshed on expiry)
   GET https://www.bing.com/translator
   → params_AbusePreventionHelper = [<key ms>, "<token>", <ttl ms>] and IG:"..."

2. Translation / LLM lane (same endpoint, form-encoded)
   POST https://<origin>/ttranslatev3?isVertical=1&&IG=<IG>&IID=translator.5028.1
   fromLang=Auto-Detect&to=zh-Hans&text=<text>&token=<token>&key=<key>
   → [{"translations":[{"text":"...","to":"zh-Hans"}],
       "detectedLanguage":{"language":"en"},"usedLLM":true}]

Live findings (2026-12-29):
   - The auto-detect code is "Auto-Detect" (case-sensitive): auto / autodetect → 400
   - Output language follows `to`, not locked to Chinese (en→en also usedLLM:true)
   - zh→zh degrades to prompt echo — the plugin retries with alternate prompt
     templates on echo detection and fails with 502 if all candidates echo
```

## Known limitations

- **Unofficial endpoint**: layout changes, captchas or risk control may break it anytime (surfaced as explicit 502, never silent garbage)
- **bing-chat has no real multi-turn**: history is flattened into the prompt within a 4800-char budget; LLM-lane quality is limited
- Upstream single-request limit **5000 chars**
- GPT-2 tokenizer counts are an approximation (upstream model unknown)

## Related plugins

- [magpie-translate](https://github.com/aqiu817/magpie-translate) — magpie's built-in translate page (the translation lane speaks its `<translate_input>` protocol)
- [magpie-hunyuan-translate](https://github.com/aqiu817/magpie-hunyuan-translate) — Tencent Hunyuan translate (MT + LLM engines + real multi-turn `hunyuan-chat`; Traditional Chinese unsupported there — use this plugin when you need zh-Hant output)

## Development

```bash
npm test        # 41 unit tests (upstream fully mocked, node --test; green under bun too)
npm run smoke   # live smoke: session fetch + 3-language translate + LLM lane (free)
```

## License

Apache-2.0
