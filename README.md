# pi-sillytavern

A lightweight, fast, **cache-first** LLM roleplay and chat engine inspired by [`pi`](https://github.com/lurenyi4/pi)'s minimalist TypeScript ESM monorepo architecture.

Built to replace legacy monolith bloat with a clean, modular runtime designed for **maximum prompt cache hit rates** on **Google Gemini** (Explicit & Implicit Context Caching) and **DeepSeek** (KV Prefix Caching + R1/V3 reasoning isolation).

## Architecture

### 3-Tier Cache-First Prompt Compiler

Traditional roleplay frontends inject dynamic lorebooks, macros, and variables into the middle of the system prompt or chat history, invalidating the KV cache on nearly every turn. `pi-sillytavern` solves this with a strict **3-Tier Prefix Stability Compiler**:

```text
┌─────────────────────────────────────────────────────────────┐
│ Tier 0 — Immutable Static Prefix (SHA-256 `prefixHash`)     │
│  • System prompt & static preset blocks                     │
│  • Character definition (description, personality, etc.)    │
│  • Constant / always-on lorebook entries                    │
├─────────────────────────────────────────────────────────────┤
│ Tier 1 — Append-Only Stable History (`combinedPrefixHash`)  │
│  • Strictly append-only conversation turns                  │
│  • Active swipe content only; reasoning tokens stripped     │
│  • Prefix-preserving checkpoint compaction when needed      │
├─────────────────────────────────────────────────────────────┤
│ Tier 2 — Volatile Tail Suffix (strictly after boundary)     │
│  • Dynamic keyword-triggered lorebooks                      │
│  • Live variable snapshots (global/chat/message/etc.)       │
│  • Author's note, post-history instructions, injections     │
│  • Current user input                                       │
└─────────────────────────────────────────────────────────────┘
```

Because Tier 2 is always placed strictly **after** the Tier 0 + Tier 1 boundary, the entire prompt prefix stays byte-identical across turns.

## Packages

| Package | Description |
| :--- | :--- |
| `@pi-sillytavern/core` | Domain models (`CharacterCard`, `Preset`, `Lorebook`, `ChatSession`, `ChatMessage`, `RegexScript`, `ScopedVariables`), durable append-only JSONL session store with atomic writes & incremental reads, and typed lifecycle `EventBus`. |
| `@pi-sillytavern/prompt-engine` | 3-Tier Prefix Stability Compiler, deterministic lorebook matcher, Gemini & DeepSeek provider formatters, and `PromptCacheAnalyzer` for divergence & hit-rate diagnostics. |
| `@pi-sillytavern/ai-bridge` | Unified streaming LLM client supporting Google Gemini (`@google/genai` with automatic explicit `cachedContents` lifecycle + implicit fallback), DeepSeek / OpenAI-compatible (`openai` SDK with `reasoning_content` & cache-hit parsing), and deterministic `FauxProvider`. |

## Quick Start

Requires **Node.js >= 22**.

```bash
npm install
npm run build
npm run check
npm test
```

## Roadmap

- **PR 1 (Foundation)**: Monorepo scaffold, `@pi-sillytavern/core`, `@pi-sillytavern/prompt-engine`, `@pi-sillytavern/ai-bridge`.
- **PR 2**: Importers/Exporters (Character Card V2/V3 PNG/JSON, SillyTavern Presets, Lorebooks, Regex Scripts).
- **PR 3**: Plugin & Macro Runtime (`ST-Prompt-Template`, `JS-Slash-Runner`, regex pipelines) hooked via `EventBus`.
- **PR 4**: Minimalist Web/TUI Client & Server.
