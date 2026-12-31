# Catalog Changelog

Human-readable log of model additions/removals detected by
`@agentproto/catalog-sync` runs — NOT `CHANGELOG.md` next to it (that one is
changesets-driven package-version history). A dated section is appended
automatically here whenever a sync run adds or removes model ids; sections
are appended at the END of the file (newest last). Pricing-only drift (no id
added/removed) is not logged here — see the generated files' own git history
for that.

## 2026-08-30

### llm:requesty
- Added: alibaba/qwen3.8-flash, alibaba/qwen3.8-max, bedrock/gpt-5.6-luna@us-east-1, bedrock/gpt-5.6-luna@us-east-2, bedrock/gpt-5.6-luna@us-west-2, bedrock/gpt-5.6-sol@us-east-1, bedrock/gpt-5.6-sol@us-east-2, bedrock/gpt-5.6-terra@us-east-1, bedrock/gpt-5.6-terra@us-east-2, bedrock/gpt-5.6-terra@us-west-2, deepinfra/Qwen/Qwen3-235B-A22B-Thinking-2507:flex, deepinfra/Qwen/Qwen3-32B:flex, deepinfra/Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo:flex, deepinfra/Qwen/Qwen3.5-27B:flex, deepinfra/Qwen/Qwen3.5-35B-A3B:flex, deepinfra/Qwen/Qwen3.5-397B-A17B:flex, deepinfra/XiaomiMiMo/MiMo-V2.5-Pro:flex, deepinfra/XiaomiMiMo/MiMo-V2.5:flex, deepinfra/deepseek-ai/DeepSeek-V3.1:flex, deepinfra/deepseek-ai/DeepSeek-V3:flex, deepinfra/deepseek-v4-flash-0424, deepinfra/deepseek-v4-flash-0424:flex, deepinfra/deepseek-v4-flash-0731, deepinfra/deepseek-v4-flash-0731:flex, deepinfra/deepseek-v4-pro-0424, deepinfra/deepseek-v4-pro-0424:flex, deepinfra/deepseek-v4-pro-0813, deepinfra/glm-5.2, deepinfra/glm-5.2:flex, deepinfra/glm-5.3, deepinfra/glm-5.3-flash, deepinfra/google/gemma-4-26B-A4B-it:flex, deepinfra/google/gemma-4-31B-it:flex, deepinfra/meta-llama/Llama-3.3-70B-Instruct-Turbo:flex, deepinfra/microsoft/phi-4:flex, deepinfra/moonshotai/Kimi-K2.6:flex, deepinfra/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B:flex, deepinfra/nvidia/Nemotron-3-Nano-30B-A3B:flex, deepinfra/qwen3.8, deepinfra/zai-org/GLM-5.1:flex, deepseek/deepseek-v4-flash-0731, deepseek/deepseek-v4-pro-0813, doubleword/deepseek-v4-flash-0424, doubleword/deepseek-v4-flash-0424:flex, doubleword/deepseek-v4-pro-0424, doubleword/deepseek-v4-pro-0424:flex, fireworks/deepseek-v4-flash-0731, fireworks/deepseek-v4-pro-0813, fireworks/glm-5.3, fireworks/kimi-k3, fireworks/muse-glimmer-30b, fireworks/nemotron-lightning-3.5-30b-a3b, fireworks/qwen3.8-max, google/gemini-2.5-flash-image, google/gemini-2.5-flash-lite:flex, google/gemini-2.5-flash:flex, google/gemini-2.5-pro:flex, google/gemini-3-flash-preview:flex, google/gemini-3-pro-image, google/gemini-3-pro-preview:flex, google/gemini-3.1-flash-lite:flex, google/gemini-3.1-pro-preview:flex, google/gemini-3.5-flash, google/gemini-3.5-flash-lite, google/gemini-3.5-flash-lite:flex, google/gemini-3.5-flash:flex, google/gemini-3.6-flash, google/gemini-3.6-flash:flex, minimaxi/minimax-m2, minimaxi/minimax-m2.5, minimaxi/minimax-m2.5-highspeed, minimaxi/minimax-m2.7, minimaxi/minimax-m2.7-highspeed, mistral/glm-5-2, nebius/deepseek-v4-pro-0424, nebius/kimi-k3, novita/deepseek/deepseek-v4-flash-0424, novita/deepseek/deepseek-v4-flash-0731, novita/glm-5.3-flash, novita/qwen/qwen3.8-max, novita/sao10k/l3-8b-stheno-v3.2, openai-responses/gpt-5.1:flex, openai-responses/gpt-5.2:flex, openai-responses/gpt-5.4-mini:flex, openai-responses/gpt-5.4-nano:flex, openai-responses/gpt-5.4:flex, openai-responses/gpt-5.5:flex, openai-responses/gpt-5.6-luna:flex, openai-responses/gpt-5.6-sol:flex, openai-responses/gpt-5.6-terra:flex, openai/gpt-5.1:flex, openai/gpt-5.2:flex, openai/gpt-5.4-mini:flex, openai/gpt-5.4-nano:flex, openai/gpt-5.4:flex, openai/gpt-5.5:flex, openai/gpt-5.6-luna:flex, openai/gpt-5.6-sol:flex, openai/gpt-5.6-terra:flex, parasail/deepseek-v4-flash-0424, parasail/gemma3-27b-it, relace/deepseek-v4-flash-0731, relace/glm-5.2, relace/glm-5.3-flash, relace/kimi-k3, runware/deepseek-v4-flash-0731, runware/glm-5.2, runware/glm-5.3-flash, runware/gpt-oss-120b, runware/qwen3.5-4b, runware/qwen3.5-9b, sail/deepseek-v4-flash-0731, sail/gemma-4-31b-it, sail/gemma-4-31b-it-nvfp4, sail/glm-5.2, sail/gpt-oss-120b, sail/kimi-k2.6, scaleway/deepseek-v4-flash-0731, scaleway/glm-5.2, scaleway/gpt-oss-120b, sference/deepseek-v4-flash-0731, sference/glm-5.3, sference/kimi-k3, tensorx/deepseek-v4-flash-0731, tensorx/deepseek-v4-pro-0424, tensorx/glm-5.3, tensorx/kimi-k3, tensorx/qwen3.8, tensorx/qwen3.8-2.4t-a95b, vertex/gemini-3-pro-image:flex, vertex/gemini-3.1-flash-image:flex, vertex/gemini-3.1-flash-lite:flex, vertex/gemini-3.5-flash-lite:flex, vertex/gemini-3.5-flash:flex, vertex/gemini-3.6-flash:flex, vertex/gemini-3.7-flash, vertex/gemini-3.7-flash@eu, xai/grok-4.6, zai/glm-5.3, zai/glm-5.3-flash
- Removed: anthropic/claude-opus-4-1, bedrock/claude-opus-5@ap-northeast-1, deepinfra/deepseek-ai/DeepSeek-V4-Flash, deepinfra/deepseek-ai/DeepSeek-V4-Pro, deepseek/deepseek-v4-flash, deepseek/deepseek-v4-pro, doubleword/deepseek-v4-flash, doubleword/deepseek-v4-flash:flex, doubleword/deepseek-v4-pro, doubleword/deepseek-v4-pro:flex, fireworks/deepseek-v4-flash, fireworks/deepseek-v4-pro, fireworks/minimax-m2.7, minimaxi/MiniMax-M2, minimaxi/MiniMax-M2.5, minimaxi/MiniMax-M2.5-highspeed, minimaxi/MiniMax-M2.7, minimaxi/MiniMax-M2.7-highspeed, nebius/deepseek-ai/deepseek-v4-pro, nebius/nvidia/nemotron-3-super-120b-a12b, novita/Sao10K/L3-8B-Stheno-v3.2, novita/deepseek/deepseek-v4-flash, openai-responses/gpt-5.1-codex, openai-responses/gpt-5.2-codex, openai-responses/gpt-5.3-chat, openai/gpt-5.1-chat, openai/gpt-5.2-chat, openai/gpt-5.3-chat, parasail/kimi-k2.7-code, parasail/parasail-deepseek-v4-flash, parasail/parasail-gemma3-27b-it, sference/deepseek-v4-flash, tensorx/deepseek-v4-flash, tensorx/deepseek-v4-pro

## 2026-08-31

### llm:huggingface
- Removed: nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16

### llm:context-windows
- Removed: kimi-k2.5, moonshot-v1-128k, moonshot-v1-128k-vision-preview, moonshot-v1-32k, moonshot-v1-32k-vision-preview, moonshot-v1-8k, moonshot-v1-8k-vision-preview, moonshot-v1-auto

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

### llm:context-windows
- Added: claude-haiku-4-5, claude-opus-4-5, claude-sonnet-4-5

## 2026-09-01

### llm:openrouter
- Added: anthropic/claude-fable-5.1, ibm-granite/granite-4.2-8b, inception/mercury-2.5-preview, openai/gpt-3.5-turbo:batch, openai/gpt-4-turbo:batch, openai/gpt-4.1-mini:batch, openai/gpt-4.1-nano:batch, openai/gpt-4.1:batch, openai/gpt-4o-mini:batch, openai/gpt-4o:batch, openai/gpt-5-mini:batch, openai/gpt-5-nano:batch, openai/gpt-5-pro:batch, openai/gpt-5.1:batch, openai/gpt-5.2-pro:batch, openai/gpt-5.2:batch, openai/gpt-5.4-mini:batch, openai/gpt-5.4-nano:batch, openai/gpt-5.4-pro:batch, openai/gpt-5.4:batch, openai/gpt-5.5-pro:batch, openai/gpt-5.5:batch, openai/gpt-5.6-luna-pro:batch, openai/gpt-5.6-luna:batch, openai/gpt-5.6-sol-pro:batch, openai/gpt-5.6-sol:batch, openai/gpt-5.6-terra-pro:batch, openai/gpt-5.6-terra:batch, openai/gpt-5:batch, openai/o3-mini:batch, openai/o3:batch, openai/o4-mini:batch
- Removed: anthropic/claude-opus-4.7-fast, anthropic/claude-opus-4.8-fast, anthropic/claude-opus-5-fast, kwaipilot/kat-coder-air-v2.5, mistralai/codestral-2508:batch, mistralai/ministral-8b-2512:batch, mistralai/mistral-large-2512:batch, mistralai/mistral-medium-3.1:batch, mistralai/mistral-small-2603:batch

### llm:huggingface
- Added: Qwen/Qwen2.5-7B-Instruct, nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16

### llm:context-windows
- Added: claude-fable-5-1

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-05

### llm:openrouter
- Added: anthropic/claude-fable-5.1:batch, google/gemini-3.8-flash, google/gemini-3.8-flash:batch, inclusionai/ling-3.0-flash-fin, meta/muse-spark-1.3, meta/muse-spark-1.3-contributor, nvidia/nemotron-3.5-content-safety, openai/gpt-6-astra, openai/gpt-6-astra-pro, openai/gpt-6-astra-pro:batch, openai/gpt-6-astra:batch, qwen/qwen3.8-max-0902, x-ai/grok-4.3:batch, ~z-ai/glm-flash-latest
- Removed: ibm-granite/granite-4.1-8b, nvidia/nemotron-3-ultra-550b-a55b:batch, qwen/qwen3.8-max

### llm:huggingface
- Added: deepseek-ai/DeepSeek-V4-Flash-Vision-Exp, inclusionAI/Ling-3.0-flash-Fin
- Removed: Qwen/Qwen2.5-7B-Instruct, alpindale/WizardLM-2-8x22B

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-07

### llm:huggingface
- Added: Qwen/Qwen2.5-7B-Instruct, alpindale/WizardLM-2-8x22B
- Removed: zai-org/GLM-5.1

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-08

### llm:openrouter
- Added: deepseek/deepseek-v4-flash-vision-exp:batch, inception/mercury-2.5, z-ai/glm-5.2:batch, z-ai/glm-5.3:batch
- Removed: inception/mercury-2.5-preview, nex-agi/nex-n2-mini, nex-agi/nex-n2-pro

### llm:huggingface
- Added: zai-org/GLM-5.1

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-13

### llm:opencode-go
- Added: opencode-go/deepseek-v4-flash, opencode-go/deepseek-v4-flash-vision-exp, opencode-go/deepseek-v4-pro, opencode-go/deepseek-v4.1-flash, opencode-go/glm-5, opencode-go/glm-5.1, opencode-go/glm-5.2, opencode-go/glm-5.3, opencode-go/glm-5.3-flash, opencode-go/gpt-5.6-luna, opencode-go/grok-4.5, opencode-go/grok-4.6, opencode-go/hy3, opencode-go/hy4-preview, opencode-go/kimi-k2.5, opencode-go/kimi-k2.6, opencode-go/kimi-k2.7-code, opencode-go/kimi-k3, opencode-go/longcat-2.0, opencode-go/mimo-v2-omni, opencode-go/mimo-v2-pro, opencode-go/mimo-v2.5, opencode-go/mimo-v2.5-pro, opencode-go/minimax-m2.5, opencode-go/minimax-m2.7, opencode-go/minimax-m3, opencode-go/muse-spark-1.2-contributor, opencode-go/muse-spark-1.3-contributor, opencode-go/omen-alpha, opencode-go/ox-alpha-free, opencode-go/qwen3.5-plus, opencode-go/qwen3.6-plus, opencode-go/qwen3.7-max, opencode-go/qwen3.7-plus, opencode-go/qwen3.8-flash, opencode-go/qwen3.8-max

### llm:opencode-zen
- Added: opencode/big-pickle, opencode/claude-3-5-haiku, opencode/claude-fable-5, opencode/claude-fable-5-1, opencode/claude-haiku-4-5, opencode/claude-opus-4-1, opencode/claude-opus-4-5, opencode/claude-opus-4-6, opencode/claude-opus-4-7, opencode/claude-opus-4-8, opencode/claude-opus-5, opencode/claude-sonnet-4, opencode/claude-sonnet-4-5, opencode/claude-sonnet-4-6, opencode/claude-sonnet-5, opencode/deepseek-v4-flash, opencode/deepseek-v4-flash-free, opencode/deepseek-v4-flash-vision-exp, opencode/deepseek-v4-pro, opencode/gemini-3-flash, opencode/gemini-3-pro, opencode/gemini-3.1-pro, opencode/gemini-3.5-flash, opencode/gemini-3.5-flash-lite, opencode/gemini-3.6-flash, opencode/gemini-3.7-flash, opencode/gemini-3.8-flash, opencode/glm-4.6, opencode/glm-4.7, opencode/glm-4.7-free, opencode/glm-5, opencode/glm-5-free, opencode/glm-5.1, opencode/glm-5.2, opencode/glm-5.3, opencode/glm-5.3-flash, opencode/gpt-5, opencode/gpt-5-codex, opencode/gpt-5-nano, opencode/gpt-5.1, opencode/gpt-5.1-codex, opencode/gpt-5.1-codex-max, opencode/gpt-5.1-codex-mini, opencode/gpt-5.2, opencode/gpt-5.2-codex, opencode/gpt-5.3-codex, opencode/gpt-5.3-codex-spark, opencode/gpt-5.4, opencode/gpt-5.4-mini, opencode/gpt-5.4-nano, opencode/gpt-5.4-pro, opencode/gpt-5.5, opencode/gpt-5.5-pro, opencode/gpt-5.6-luna, opencode/gpt-5.6-sol, opencode/gpt-5.6-terra, opencode/gpt-6-astra, opencode/grok-4.5, opencode/grok-4.6, opencode/grok-build-0.1, opencode/grok-code, opencode/hy3-free, opencode/hy3-preview-free, opencode/kimi-k2, opencode/kimi-k2-thinking, opencode/kimi-k2.5, opencode/kimi-k2.5-free, opencode/kimi-k2.6, opencode/kimi-k2.7-code, opencode/kimi-k3, opencode/laguna-s-2.1-free, opencode/ling-2.6-flash-free, opencode/ling-3.0-flash-fin-free, opencode/ling-3.0-flash-free, opencode/ling-3.0-tiny-free, opencode/longcat-2.0-free, opencode/mimo-v2-flash-free, opencode/mimo-v2-omni-free, opencode/mimo-v2-pro-free, opencode/mimo-v2.5-free, opencode/minimax-m2.1, opencode/minimax-m2.1-free, opencode/minimax-m2.5, opencode/minimax-m2.5-free, opencode/minimax-m2.7, opencode/minimax-m3, opencode/minimax-m3-free, opencode/muse-spark-1.2, opencode/muse-spark-1.2-contributor-free, opencode/muse-spark-1.3, opencode/muse-spark-1.3-contributor-free, opencode/nemotron-3-super-free, opencode/nemotron-3-ultra-free, opencode/nemotron-3.5-lightning-free, opencode/north-mini-code-free, opencode/qwen3-coder, opencode/qwen3.5-plus, opencode/qwen3.6-plus, opencode/qwen3.6-plus-free, opencode/ring-2.6-1t-free, opencode/trinity-large-preview-free, opencode/x-preview-f-free

## 2026-09-13

### llm:openrouter
- Added: deepseek/deepseek-v4.1-flash, inclusionai/ling-3.0-flash-vl, inference-net/schematron-v2-small, inference-net/schematron-v2-turbo, mistralai/codestral-2508:batch, mistralai/ministral-8b-2512:batch, mistralai/mistral-large-2512:batch, mistralai/mistral-medium-3.1:batch, mistralai/mistral-small-2603:batch, sakana/fugu-max, sakana/fugu-ultra-v2, ~openai/gpt-astra-latest, ~openai/gpt-luna-latest, ~openai/gpt-sol-latest, ~openai/gpt-terra-latest
- Removed: nousresearch/hermes-4-70b, ~openai/gpt-latest

### llm:huggingface
- Added: CohereLabs/command-a-plus-05-2026-bf16, CohereLabs/command-a-plus-05-2026-fp8, CohereLabs/command-a-plus-05-2026-w4a4, CohereLabs/command-a-vision-07-2025, deepseek-ai/DeepSeek-V4.1-Flash, google/gemma-3n-E4B-it, inclusionAI/Ling-3.0-flash-VL
- Removed: swiss-ai/Apertus-70B-Instruct-2509

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-14

### llm:huggingface
- Removed: CohereLabs/c4ai-command-r7b-arabic-02-2025, CohereLabs/command-a-plus-05-2026-bf16, zai-org/GLM-4.6-FP8, zai-org/GLM-4.7-FP8, zai-org/GLM-5.1-FP8

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-16

### llm:openrouter
- Added: ~deepseek/deepseek-flash-latest, ~deepseek/deepseek-pro-latest
- Removed: google/gemini-2.5-pro-preview-05-06, google/gemma-4-31b-it:batch, openai/gpt-4-turbo-preview, openai/gpt-oss-20b:batch, thinkingmachines/inkling-small:batch

### llm:opencode-go
- Added: opencode-go/union-alpha

### llm:opencode-zen
- Added: opencode/union-alpha

### llm:huggingface
- Added: CohereLabs/c4ai-command-r7b-arabic-02-2025, CohereLabs/command-a-plus-05-2026-bf16, zai-org/GLM-4.7-FP8, zai-org/GLM-5.1-FP8
- Removed: Qwen/Qwen2.5-7B-Instruct, google/gemma-3n-E4B-it, ibm-granite/granite-4.2-30b

### image:replicate
- Added: flux, flux-1.1-pro-ultra, flux-2-dev, flux-kontext-max, flux-kontext-pro, gpt-image-1, ideogram-v3, minimax, nano-banana, nano-banana-2, nano-banana-pro, recraft, seedream-4

## 2026-09-21

### llm:openrouter
- Added: prism-ml/ternary-bonsai-2-27b, unbiased/pareto, x-ai/grok-4.7, xiaomi/mimo-v2.6-flash, xiaomi/mimo-v2.6-pro, xiaomi/mimo-v2.6-pro-ultraspeed, z-ai/glm-5.3-flashx
- Removed: anthropic/claude-opus-4, minimax/minimax-m3:batch, mistralai/mistral-large-2512, moonshotai/kimi-k3:batch, openai/gpt-oss-120b:batch, qwen/qwen3.5-9b:batch, qwen/qwen3.8-2.4t-a95b:batch, thinkingmachines/inkling:batch

### llm:opencode-go
- Added: opencode-go/grok-4.7, opencode-go/mimo-v2.6-flash, opencode-go/mimo-v2.6-pro
- Removed: opencode-go/union-alpha

### llm:opencode-zen
- Added: opencode/deepseek-v4.1-flash, opencode/mimo-v2.6-flash-free, opencode/qwen3.8-flash
- Removed: opencode/union-alpha

### llm:huggingface
- Added: tencent/Hy4-preview
- Removed: CohereLabs/command-a-plus-05-2026-bf16, CohereLabs/command-a-plus-05-2026-fp8, CohereLabs/command-a-plus-05-2026-w4a4, swiss-ai/Apertus-v1.5-8B, zai-org/GLM-4.5, zai-org/GLM-4.7-FP8, zai-org/GLM-5.1-FP8

### llm:context-windows
- Added: grok-4.7

## 2026-09-22

### llm:huggingface
- Added: zai-org/GLM-4.7-FP8

### llm:context-windows
- Added: zai-glm-5, zai-glm-5-3, zai-glm-latest
- Removed: devstral-2512, devstral-latest, devstral-medium-latest, mistral-code-agent-latest, mistral-medium-2505, mistral-medium-2508

## 2026-09-22

### llm:huggingface
- Removed: Qwen/Qwen3-4B-Instruct-2507

## 2026-09-23

### llm:openrouter
- Added: anthropic/claude-opus-5.5, anthropic/claude-opus-5.5:batch, cohere/command-a-plus, deepseek/deepseek-v4.1-flash:batch, moonshotai/kimi-k3:batch, nex-agi/nex-n2.5-mini, nex-agi/nex-n2.5-pro, openai/gpt-6-luna, openai/gpt-6-luna-pro, openai/gpt-6-luna-pro:batch, openai/gpt-6-luna:batch, openai/gpt-6-sol, openai/gpt-6-sol-pro, openai/gpt-6-sol-pro:batch, openai/gpt-6-sol:batch, openai/gpt-oss-20b:batch, qwen/qwen3.8-omni-flash
- Removed: deepseek/deepseek-v4-flash-0731:batch, deepseek/deepseek-v4-flash-vision-exp:batch, deepseek/deepseek-v4-pro-0813:batch, kwaipilot/kat-coder-pro-v2, meta/muse-glimmer-30b:batch, z-ai/glm-5.2:batch

### llm:opencode-zen
- Added: opencode/claude-opus-5-5, opencode/gpt-6-luna, opencode/gpt-6-sol, opencode/grok-4.7

### llm:huggingface
- Added: Qwen/Qwen3-4B-Instruct-2507, ibm-granite/granite-4.2-30b, swiss-ai/Apertus-70B-Instruct-2509, zai-org/GLM-4.6-FP8, zai-org/GLM-5.1-FP8

### llm:context-windows
- Added: claude-opus-5-5

## 2026-09-23

### llm:openrouter
- Added: aion-labs/aion-3.5, aion-labs/aion-3.5-mini, upstage/solar-mini4

### llm:opencode-go
- Added: opencode-go/space-bunny-free

### llm:opencode-zen
- Added: opencode/space-bunny-free

### llm:huggingface
- Removed: CohereLabs/c4ai-command-r7b-arabic-02-2025, zai-org/GLM-5.1-FP8

## 2026-09-25

### llm:openrouter
- Added: fireworks/ember-1, mistralai/mistral-large-2512, openai/gpt-oss-120b:batch, qwen/qwen3.8-max-prime, z-ai/glm-5.3-prime
- Removed: nex-agi/nex-n2.5-mini, nex-agi/nex-n2.5-pro

### llm:opencode-go
- Added: opencode-go/gpt-6-luna

### llm:huggingface
- Added: zai-org/GLM-4.5, zai-org/GLM-5.1-FP8
- Removed: ibm-granite/granite-4.2-30b, zai-org/GLM-4.6-FP8, zai-org/GLM-4.7-FP8

## 2026-09-27

### llm:openrouter
- Added: perceptron/perceptron-mk1.5, typesafe/jev-router
- Removed: anthropic/claude-3-haiku

### llm:opencode-go
- Added: opencode-go/longcat-2.5-preview-free

### llm:opencode-zen
- Added: opencode/longcat-2.5-preview-free, opencode/qwen3.8-max

### llm:huggingface
- Added: ibm-granite/granite-4.2-30b, zai-org/GLM-4.6-FP8
- Removed: CohereLabs/command-a-vision-07-2025

## 2026-09-28

### llm:opencode-go
- Removed: opencode-go/glm-5, opencode-go/glm-5.1, opencode-go/kimi-k2.5, opencode-go/mimo-v2-omni, opencode-go/mimo-v2-pro, opencode-go/minimax-m2.5, opencode-go/omen-alpha, opencode-go/ox-alpha-free, opencode-go/qwen3.5-plus

### llm:huggingface
- Removed: zai-org/GLM-4.5, zai-org/GLM-4.6-FP8, zai-org/GLM-5.1-FP8

## 2026-09-28

### llm:openrouter
- Added: nex-agi/nex-n2.5-mini, nex-agi/nex-n2.5-pro
- Removed: deepseek/deepseek-r1-distill-llama-70b

### llm:huggingface
- Removed: deepseek-ai/DeepSeek-V3, deepseek-ai/DeepSeek-V3.2-Exp

## 2026-09-28

### llm:openrouter
- Added: anthropic/claude-sonnet-5.5, anthropic/claude-sonnet-5.5:batch

### llm:huggingface
- Removed: Qwen/Qwen3-Coder-480B-A35B-Instruct, deepseek-ai/DeepSeek-R1-Distill-Llama-70B, swiss-ai/Apertus-v1.5-70B

### llm:context-windows
- Added: claude-sonnet-5-5

### llm:anthropic
- Added: claude-fable-5-1, claude-opus-5-5, claude-sonnet-5-5

## 2026-10-06

### llm:openrouter
- Added: nvidia/switchyard, openai/gpt-6.1-sol, openai/gpt-6.1-sol-pro, unbiased/pareto-26.10-preview

### llm:opencode-go
- Added: opencode-go/space-bunny

### llm:opencode-zen
- Added: opencode/claude-sonnet-5-5, opencode/fledge-alpha-free, opencode/gpt-6.1-sol, opencode/ling-3.1-flash-free

### llm:huggingface
- Added: Qwen/Qwen3-Coder-480B-A35B-Instruct, XiaomiMiMo/MiMo-V2.6-Flash-RL, deepseek-ai/DeepSeek-V3, zai-org/GLM-4.5, zai-org/GLM-4.6-FP8
- Removed: swiss-ai/Apertus-70B-Instruct-2509

### llm:openai
- Added: gpt-6.1-sol, gpt-6.1-sol-pro

## 2026-10-08

### llm:openrouter
- Added: anthropic/claude-haiku-5.5, anthropic/claude-haiku-5.5:batch, google/gemini-nano-banana-2.1, mistralai/mistral-large-4-0
- Removed: kwaipilot/kat-coder-pro-v2.5

### llm:opencode-go
- Added: opencode-go/claude-haiku-5-5

### llm:opencode-zen
- Added: opencode/claude-haiku-5-5, opencode/exo-free, opencode/mistral-large-4

### llm:huggingface
- Added: XiaomiMiMo/MiMo-V2.6-Pro-RL
- Removed: zai-org/GLM-4.5

### llm:context-windows
- Added: claude-haiku-5-5

### llm:anthropic
- Added: claude-haiku-5-5

## 2026-10-09

### llm:openrouter
- Added: inclusionai/ling-3.0-flash-sante, openai/gpt-6.1-sol-pro:batch, openai/gpt-6.1-sol:batch, stepfun/step-5-preview
- Removed: baidu/ernie-4.5-vl-424b-a47b

### llm:opencode-go
- Added: opencode-go/step-5-preview-free

### llm:opencode-zen
- Added: opencode/step-5-preview-free

### llm:huggingface
- Added: CohereLabs/c4ai-command-r7b-arabic-02-2025, zai-org/GLM-5.1-FP8
- Removed: MiniMaxAI/MiniMax-M2, MiniMaxAI/MiniMax-M2.1, Qwen/Qwen3-Coder-480B-A35B-Instruct, Qwen/Qwen3-Coder-Next, Qwen/Qwen3-VL-235B-A22B-Thinking, Sao10K/L3-8B-Lunaris-v1, baidu/ERNIE-4.5-VL-424B-A47B-Base-PT, zai-org/GLM-4-32B-0414, zai-org/GLM-4.6-FP8

### llm:openai
- Added: gpt-6.1-sol-pro:batch, gpt-6.1-sol:batch

## 2026-10-10

### llm:openrouter
- Removed: qwen/qwen-plus-2025-07-28, qwen/qwen3-235b-a22b, qwen/qwen3-30b-a3b-thinking-2507, qwen/qwen3-8b, qwen/qwen3-coder-plus, qwen/qwen3-max, qwen/qwen3-max-thinking, qwen/qwen3-vl-235b-a22b-thinking, qwen/qwen3-vl-32b-instruct, qwen/qwen3-vl-8b-thinking, qwen/qwen3.6-max-preview

### llm:opencode-go
- Removed: opencode-go/grok-4.5, opencode-go/kimi-k2.6, opencode-go/qwen3.6-plus, opencode-go/qwen3.7-max, opencode-go/space-bunny-free

### llm:opencode-zen
- Removed: opencode/claude-3-5-haiku, opencode/claude-opus-4-1, opencode/deepseek-v4-flash-free, opencode/fledge-alpha-free, opencode/gemini-3-pro, opencode/glm-4.6, opencode/glm-4.7, opencode/glm-4.7-free, opencode/glm-5-free, opencode/grok-code, opencode/hy3-free, opencode/hy3-preview-free, opencode/kimi-k2, opencode/kimi-k2-thinking, opencode/kimi-k2.5-free, opencode/laguna-s-2.1-free, opencode/ling-2.6-flash-free, opencode/ling-3.0-flash-free, opencode/ling-3.0-tiny-free, opencode/longcat-2.0-free, opencode/mimo-v2-flash-free, opencode/mimo-v2-omni-free, opencode/mimo-v2-pro-free, opencode/mimo-v2.5-free, opencode/minimax-m2.1, opencode/minimax-m2.1-free, opencode/minimax-m2.5-free, opencode/minimax-m3-free, opencode/muse-spark-1.2-contributor-free, opencode/nemotron-3-super-free, opencode/north-mini-code-free, opencode/qwen3-coder, opencode/qwen3.6-plus-free, opencode/ring-2.6-1t-free, opencode/trinity-large-preview-free, opencode/x-preview-f-free

### llm:huggingface
- Added: zai-org/GLM-4.5, zai-org/GLM-4.6-FP8
- Removed: zai-org/GLM-5.1-FP8

## 2026-10-10

### llm:requesty
- Added: anthropic/claude-fable-5.1, anthropic/claude-haiku-5-5, anthropic/claude-opus-5-5, anthropic/claude-sonnet-5-5, azure/gpt-4.1-nano@germanywestcentral, azure/gpt-4.1-nano@westeurope, azure/gpt-4.1@germanywestcentral, azure/gpt-4.1@westeurope, azure/gpt-4o-mini@germanywestcentral, azure/gpt-4o-mini@westeurope, azure/gpt-5-mini@germanywestcentral, azure/gpt-5-mini@westeurope, azure/gpt-5-nano@germanywestcentral, azure/gpt-5-nano@westeurope, azure/gpt-5.4@germanywestcentral, azure/gpt-5.4@westeurope, azure/gpt-5.5@germanywestcentral, azure/gpt-5.5@westeurope, azure/gpt-5.6-luna@francecentral, azure/gpt-5.6-luna@germanywestcentral, azure/gpt-5.6-luna@westeurope, azure/gpt-5.6-sol@francecentral, azure/gpt-5.6-sol@germanywestcentral, azure/gpt-5.6-sol@japaneast, azure/gpt-5.6-sol@koreacentral, azure/gpt-5.6-sol@westeurope, azure/gpt-5.6-terra@francecentral, azure/gpt-5.6-terra@germanywestcentral, azure/gpt-5.6-terra@westeurope, azure/gpt-5@germanywestcentral, azure/gpt-5@westeurope, azure/gpt-6-astra@eastus2, azure/gpt-6-luna@eastus2, azure/gpt-6-luna@francecentral, azure/gpt-6-luna@germanywestcentral, azure/gpt-6-luna@swedencentral, azure/gpt-6-luna@westeurope, azure/gpt-6-sol@eastus2, azure/gpt-6-sol@francecentral, azure/gpt-6-sol@germanywestcentral, azure/gpt-6-sol@swedencentral, azure/gpt-6-sol@westeurope, azure/gpt-6.1-sol@eastus2, azure/gpt-6.1-sol@francecentral, azure/gpt-6.1-sol@germanywestcentral, azure/gpt-6.1-sol@swedencentral, azure/gpt-6.1-sol@westeurope, azure/o4-mini@germanywestcentral, azure/o4-mini@westeurope, bedrock/claude-haiku-5-5, bedrock/claude-haiku-5-5@eu-central-1, bedrock/claude-haiku-5-5@eu-north-1, bedrock/claude-haiku-5-5@eu-west-1, bedrock/claude-haiku-5-5@eu-west-3, bedrock/claude-opus-4-8@ap-northeast-3, bedrock/claude-opus-4-8@ap-southeast-2, bedrock/claude-opus-5-5, bedrock/claude-opus-5-5@ap-northeast-1, bedrock/claude-opus-5-5@ap-northeast-3, bedrock/claude-opus-5-5@ap-southeast-2, bedrock/claude-opus-5-5@eu-central-1, bedrock/claude-opus-5-5@eu-north-1, bedrock/claude-opus-5-5@eu-west-1, bedrock/claude-opus-5-5@eu-west-3, bedrock/claude-opus-5@ap-south-1, bedrock/claude-opus-5@ap-southeast-2, bedrock/claude-sonnet-5-5, bedrock/claude-sonnet-5-5@eu-central-1, bedrock/claude-sonnet-5-5@eu-north-1, bedrock/claude-sonnet-5-5@eu-west-1, bedrock/claude-sonnet-5-5@eu-west-3, bedrock/claude-sonnet-5@ap-south-1, cloudflare/clef, cloudflare/clef-flash, deepinfra/deepseek-v4.1-flash, deepinfra/deepseek-v4.1-flash:flex, deepinfra/mimo-v2.6-flash, deepinfra/mimo-v2.6-pro, deepinfra/moonshotai/Kimi-K2.5, deepinfra/qwen3.8-27b, deepseek/deepseek-v4.1-flash, fireworks/deepseek-v4-flash-vision-exp, fireworks/deepseek-v4.1-flash, fireworks/glm-5.3-flash, lyceum/deepseek-v4-flash-0731, lyceum/deepseek-v4-pro, lyceum/deepseek-v4.1-flash, lyceum/glm-5.3, lyceum/glm-5.3-flash, lyceum/kimi-k3, melious/deepseek-v4-flash-0731, melious/deepseek-v4.1-flash, melious/glm-5.3, melious/glm-5.3-flash, mistral/mistral-large-4, novita/deepseek-v4.1-flash, openai/gpt-5-pro, openai/gpt-5.3-codex, openai/gpt-5.4-pro, openai/gpt-5.5-pro, openai/gpt-6-astra, openai/gpt-6-astra:flex, openai/gpt-6-luna, openai/gpt-6-luna:flex, openai/gpt-6-sol, openai/gpt-6-sol:flex, openai/gpt-6.1-sol, openai/gpt-6.1-sol:flex, openai/o3-pro, perplexity/pplx-decider-v1-27b, runware/deepseek-v4.1-flash, runware/glm-5.3, sference/clef, sference/deepseek-v4.1-flash, sference/glm-5.3-flash, tencent/deepseek-v4.1-flash, tencent/glm-5.2, tencent/glm-5.3, tencent/glm-5.3-flash, tencent/glm-5.3-flashx, tencent/hy3, tencent/hy4-preview, tencent/kimi-k2.7-code, tencent/kimi-k2.7-code-highspeed, tencent/kimi-k3, tencent/mimo-v2.5-pro, tencent/mimo-v2.6-flash, tencent/mimo-v2.6-pro, tencent/minimax-m3, tensorx/deepseek-v4-pro-0813, tensorx/deepseek-v4.1-flash, tensorx/glm-5.3-flash, tensorx/qwen3.8-flash-next, typesafe/jev-1.13.0, vertex/claude-fable-5.1, vertex/claude-fable-5.1@eu, vertex/claude-haiku-5-5@eu, vertex/claude-opus-5-5, vertex/claude-opus-5-5@eu, vertex/claude-opus-5-5@us, vertex/claude-sonnet-5-5, vertex/claude-sonnet-5-5@eu, vertex/claude-sonnet-5-5@us, vertex/gemini-3.5-flash@asia-northeast1, vertex/gemini-3.8-flash, vertex/gemini-3.8-flash@eu, xai/grok-4.7, xiaomi/mimo-v2.6-flash, xiaomi/mimo-v2.6-pro, xiaomi/mimo-v2.6-pro-ultraspeed
- Removed: azure/openai-responses/gpt-4.1, azure/openai-responses/gpt-4.1-mini@eastus2, azure/openai-responses/gpt-4.1-mini@francecentral, azure/openai-responses/gpt-4.1-mini@westus3, azure/openai-responses/gpt-4.1-nano, azure/openai-responses/gpt-4.1-nano@eastus2, azure/openai-responses/gpt-4.1-nano@francecentral, azure/openai-responses/gpt-4.1-nano@swedencentral, azure/openai-responses/gpt-4.1-nano@westus3, azure/openai-responses/gpt-4.1@eastus2, azure/openai-responses/gpt-4.1@francecentral, azure/openai-responses/gpt-4.1@swedencentral, azure/openai-responses/gpt-4.1@westus3, azure/openai-responses/gpt-5.4-pro@eastus2, azure/openai-responses/gpt-5.4@eastus2, azure/openai-responses/gpt-5.4@francecentral, azure/openai-responses/gpt-5.4@swedencentral, azure/openai-responses/gpt-5.5@eastus2, azure/openai-responses/gpt-5.5@swedencentral, azure/openai-responses/gpt-5.6-luna@eastus2, azure/openai-responses/gpt-5.6-luna@swedencentral, azure/openai-responses/gpt-5.6-sol@eastus2, azure/openai-responses/gpt-5.6-sol@swedencentral, azure/openai-responses/gpt-5.6-terra@eastus2, azure/openai-responses/gpt-5.6-terra@swedencentral, deepinfra/Kimi K2.5, deepseek/deepseek-v4-flash-0731, openai-responses/gpt-4.1, openai-responses/gpt-4.1-mini, openai-responses/gpt-4.1-nano, openai-responses/gpt-5, openai-responses/gpt-5-codex, openai-responses/gpt-5-mini, openai-responses/gpt-5-nano, openai-responses/gpt-5-pro, openai-responses/gpt-5.1, openai-responses/gpt-5.1:flex, openai-responses/gpt-5.2, openai-responses/gpt-5.2:flex, openai-responses/gpt-5.3-codex, openai-responses/gpt-5.4, openai-responses/gpt-5.4-mini, openai-responses/gpt-5.4-mini:flex, openai-responses/gpt-5.4-nano, openai-responses/gpt-5.4-nano:flex, openai-responses/gpt-5.4-pro, openai-responses/gpt-5.4:flex, openai-responses/gpt-5.5, openai-responses/gpt-5.5-pro, openai-responses/gpt-5.5:flex, openai-responses/gpt-5.6-luna, openai-responses/gpt-5.6-luna:flex, openai-responses/gpt-5.6-sol, openai-responses/gpt-5.6-sol:flex, openai-responses/gpt-5.6-terra, openai-responses/gpt-5.6-terra:flex, openai-responses/o3-mini, openai-responses/o3-pro, openai-responses/o4-mini, relace/deepseek-v4-flash-0731, relace/glm-5.2, relace/glm-5.3-flash, relace/kimi-k3, sference/thinkingcap-qwen3.6-27b

### llm:huggingface
- Added: zai-org/GLM-4.7-FP8

## 2026-10-12

### llm:requesty
- Added: azure/decision-1, azure/decision-1@francecentral, azure/decision-1@swedencentral, vertex/gemini-3.1-flash-image@eu

### llm:huggingface
- Removed: aisingapore/Qwen-SEA-LION-v4-32B-IT, deepseek-ai/DeepSeek-V3.2, deepseek-ai/DeepSeek-V4-Flash

## 2026-10-15

### llm:openrouter
- Added: google/gemini-4-argon, google/gemini-4-argon:batch, inclusionai/ling-3.1-flash, liquid/lfm-2.5-24b-a2b, meta/muse-wonder, scaledown/extract, scaledown/summarize, unbiased/pareto-26.9, ~unbiased/pareto-latest
- Removed: inclusionai/ling-3.0-flash-fin, inclusionai/ling-3.0-flash-sante, unbiased/pareto

### llm:requesty
- Added: meta/muse-spark-1.3, meta/muse-wonder-1.0, mistral/glm-5-3, together/deepseek-v4-pro-0813, together/deepseek-v4.1-flash, together/glm-5.3, together/glm-5.3-flash, typesafe/jev-1.14.0, vertex/gemini-4-argon, vertex/gemini-4-argon@eu
- Removed: azure/gpt-4.1-mini@uksouth, azure/gpt-4.1-nano@uksouth, azure/gpt-4.1@uksouth, azure/gpt-5-mini@uksouth, azure/gpt-5@uksouth

### llm:opencode-go
- Added: opencode-go/cat-jam-free, opencode-go/gemini-4-argon-contributor
- Removed: opencode-go/deepseek-v4-flash, opencode-go/deepseek-v4-flash-vision-exp

### llm:opencode-zen
- Added: opencode/cat-jam-free, opencode/deepseek-v4.1-flash-free, opencode/gemini-4-argon
- Removed: opencode/exo-free, opencode/ling-3.0-flash-fin-free, opencode/ling-3.1-flash-free

### llm:huggingface
- Added: CohereLabs/command-a-plus-05-2026-bf16, CohereLabs/command-a-plus-05-2026-fp8, CohereLabs/command-a-plus-05-2026-w4a4, CohereLabs/command-a-vision-07-2025, aisingapore/Qwen-SEA-LION-v4-32B-IT, deepseek-ai/DeepSeek-V4-Flash, inclusionAI/Ling-3.1-flash, zai-org/GLM-5.1-FP8
- Removed: zai-org/GLM-4.5, zai-org/GLM-4.6-FP8, zai-org/GLM-4.7-FP8

## 2026-10-17

### llm:openrouter
- Added: deepseek/deepseek-v4.1-flash-1017, elorian/glimpse, meta/muse-spark-open, moondream/moondream3-preview, moondream/moondream3.1-9b-a2b, nvidia/nemotron-3.5-super-vl, qwen/qwen3.7-plus:batch, reflection/beam-1.0-501b-a23b
- Removed: anthropic/claude-sonnet-4, unbiased/pareto-26.10-preview

### llm:requesty
- Added: deepinfra/step-5-preview, deepseek/deepseek-v4.1-flash-1017, fireworks/muse-spark-open, sference/deepseek-v4.1-flash-1017, together/muse-spark-open

### llm:opencode-go
- Added: opencode-go/beam-free, opencode-go/step-5-preview
- Removed: opencode-go/cat-jam-free, opencode-go/grok-4.6, opencode-go/minimax-m2.7, opencode-go/step-5-preview-free

### llm:opencode-zen
- Added: opencode/beam-free, opencode/glm-5.3-flash-free, opencode/nemotron-3.5-super-vl-free
- Removed: opencode/cat-jam-free, opencode/muse-spark-1.3-contributor-free, opencode/step-5-preview-free

### llm:huggingface
- Added: deepseek-ai/DeepSeek-V3.2, meta-models/Muse-Spark-Open-816B-A42B, nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4, zai-org/GLM-4.5, zai-org/GLM-4.6-FP8

## 2026-10-18

### llm:openrouter
- Added: unbiased/pareto-26.10

### llm:requesty
- Added: deepinfra/deepseek-v4.1-flash-1017, deepinfra/deepseek-v4.1-flash-1017:priority, fireworks/deepseek-v4.1-flash-1017, tensorx/deepseek-v4.1-flash-1017

### llm:huggingface
- Removed: CohereLabs/c4ai-command-r7b-arabic-02-2025, zai-org/GLM-4.6-FP8, zai-org/GLM-5.1-FP8

## 2026-10-19

### llm:openrouter
- Removed: deepseek/deepseek-r1, microsoft/wizardlm-2-8x22b, sao10k/l3.3-euryale-70b

### llm:requesty
- Added: together/deepseek-v4.1-flash-1017

### llm:huggingface
- Added: CohereLabs/c4ai-command-r7b-arabic-02-2025, deepseek-ai/DeepSeek-V4.1-Flash-1017, zai-org/GLM-4.6-FP8, zai-org/GLM-4.7-FP8
- Removed: XiaomiMiMo/MiMo-V2.6-Pro-RL, zai-org/GLM-5.1

## 2026-10-20

### llm:openrouter
- Added: inception/mercury-3
- Removed: google/gemini-2.5-flash:batch, google/gemini-2.5-pro:batch

### llm:requesty
- Added: melious/deepseek-v4.1-flash-1017, minimaxi/minimax-m3.1-flash

### llm:opencode-go
- Added: opencode-go/minimax-m3.1-flash-free
- Removed: opencode-go/space-bunny

### llm:opencode-zen
- Added: opencode/minimax-m3.1-flash-free
- Removed: opencode/space-bunny-free

### llm:huggingface
- Added: BSC-LT/ALIA-40b-instruct-2606, XiaomiMiMo/MiMo-V2.6-Pro-RL, aisingapore/Nemotron-SEA-LION-v4.8-120B-A12B, aisingapore/Qwen-SEA-LION-v4.5-27B-IT, swiss-ai/Apertus-70B-Instruct-2509, swiss-ai/Apertus-v1.5-70B, zai-org/GLM-5.1, zai-org/GLM-5.1-FP8
- Removed: CohereLabs/command-a-plus-05-2026-bf16, CohereLabs/command-a-plus-05-2026-fp8, CohereLabs/command-a-plus-05-2026-w4a4, Qwen/Qwen3-Coder-30B-A3B-Instruct, zai-org/GLM-4.5, zai-org/GLM-4.6-FP8

## 2026-10-26

### llm:openrouter
- Added: liquid/lfm-2.5-2.6b, minimax/minimax-m3.1-flash, moonshotai/kimi-k3.1-pro
- Removed: google/gemini-2.5-flash-lite:batch, openai/gpt-3.5-turbo, openai/gpt-3.5-turbo-instruct, openai/gpt-3.5-turbo:batch

### llm:requesty
- Added: melious/clef, melious/clef-flash, moonshot/kimi-k3.1-pro, moonshot/kimi-k3.1-pro-highspeed, runware/deepseek-v4.1-flash-1017, tensorx/minimax-m3.1-flash
- Removed: bedrock/claude-sonnet-4, bedrock/claude-sonnet-4@eu-central-1, bedrock/claude-sonnet-4@eu-north-1, bedrock/claude-sonnet-4@eu-west-1, bedrock/claude-sonnet-4@eu-west-3, bedrock/claude-sonnet-4@us-east-1, bedrock/claude-sonnet-4@us-east-2, bedrock/claude-sonnet-4@us-west-2

### llm:opencode-go
- Added: opencode-go/gemini-4-argon, opencode-go/iceman-contributor-free, opencode-go/kimi-k3.1-pro, opencode-go/minimax-m3.1-flash
- Removed: opencode-go/gemini-4-argon-contributor, opencode-go/longcat-2.5-preview-free, opencode-go/minimax-m3.1-flash-free

### llm:opencode-zen
- Added: opencode/flint-40b-free, opencode/muse-wonder-1.0
- Removed: opencode/claude-sonnet-4, opencode/deepseek-v4-flash-vision-exp, opencode/longcat-2.5-preview-free, opencode/minimax-m3.1-flash-free

### llm:huggingface
- Added: MiniMaxAI/MiniMax-M3.1-Flash, reflection/Beam-1.0-501B-A23B
- Removed: aisingapore/Gemma-SEA-LION-v4-27B-IT, aisingapore/Qwen-SEA-LION-v4-32B-IT, aisingapore/Qwen-SEA-LION-v4.5-27B-IT, nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4, nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16, prism-ml/Ternary-Bonsai-27B-AWQ-4bit, prism-ml/Ternary-Bonsai-27B-gguf, stepfun-ai/Step-3.7-Flash, zai-org/GLM-4.7-FP8, zai-org/GLM-5.1-FP8

### llm:context-windows
- Added: kimi-k3.1-pro, kimi-k3.1-pro-highspeed

### llm:moonshot
- Added: kimi-k3.1-pro, kimi-k3.1-pro-highspeed

### llm:openai
- Removed: gpt-3.5-turbo, gpt-3.5-turbo-instruct, gpt-3.5-turbo:batch

## 2026-10-28

### llm:openrouter
- Added: openai/gpt-6.1-terra, openai/gpt-6.1-terra-pro, openai/gpt-6.1-terra-pro:batch, openai/gpt-6.1-terra:batch, prism-ml/ternary-bonsai-2-9b
- Removed: arcee-ai/trinity-large-thinking, ibm-granite/granite-4.0-h-micro, mistralai/codestral-2508:batch, mistralai/ministral-8b-2512:batch, mistralai/mistral-large-2512:batch, mistralai/mistral-medium-3.1:batch, mistralai/mistral-small-2603:batch

### llm:requesty
- Added: azure/gpt-6.1-terra@francecentral, azure/gpt-6.1-terra@germanywestcentral, azure/gpt-6.1-terra@swedencentral, azure/gpt-6.1-terra@westeurope, openai/gpt-6.1-terra, openai/gpt-6.1-terra:flex

### llm:opencode-zen
- Removed: opencode/deepseek-v4-flash

### llm:huggingface
- Added: Qwen/Qwen3.8-Flash-Next-FP8, aisingapore/Gemma-SEA-LION-v4-27B-IT, aisingapore/Qwen-SEA-LION-v4-32B-IT, aisingapore/Qwen-SEA-LION-v4.5-27B-IT, stepfun-ai/Step-3.7-Flash, zai-org/GLM-4.5, zai-org/GLM-4.6-FP8, zai-org/GLM-4.7-FP8, zai-org/GLM-5.1-FP8
- Removed: CohereLabs/command-a-vision-07-2025

### llm:openai
- Added: gpt-6.1-terra, gpt-6.1-terra-pro, gpt-6.1-terra-pro:batch, gpt-6.1-terra:batch

## 2026-11-01

### llm:openrouter
- Added: particle-ai/particle-1
- Removed: openai/gpt-4-turbo, openai/o1, openai/o1-pro, openai/o3-mini, openai/o3-mini-high, openai/o4-mini, openai/o4-mini-high, poolside/laguna-s-2.1, poolside/laguna-xs-2.1, qwen/qwen3-next-80b-a3b-thinking, upstage/solar-pro-3

### llm:requesty
- Added: azure/gpt-6.1-terra@eastus, fireworks/ultramarine-1-flash, particle/particle-1

### llm:opencode-zen
- Removed: opencode/nemotron-3-ultra-free

### llm:huggingface
- Removed: CohereLabs/c4ai-command-r7b-arabic-02-2025, swiss-ai/Apertus-70B-Instruct-2509, swiss-ai/Apertus-8B-Instruct-2509

### llm:openai
- Removed: gpt-4-turbo, o1, o1-pro, o3-mini, o3-mini-high, o4-mini, o4-mini-high

## 2026-11-02

### image:openrouter
- Added: black-forest-labs/flux-3-image, black-forest-labs/flux-3-image-klein, black-forest-labs/flux.2-flex, black-forest-labs/flux.2-klein-4b, black-forest-labs/flux.2-max, black-forest-labs/flux.2-pro, bytedance-seed/seedream-4.5, bytedance-seed/seedream-5-0-flash, bytedance-seed/seedream-5-0-lite, bytedance-seed/seedream-5-0-pro, google/gemini-2.5-flash-image, google/gemini-3-pro-image, google/gemini-3-pro-image-preview, google/gemini-3.1-flash-image, google/gemini-3.1-flash-image-preview, google/gemini-3.1-flash-lite-image, google/gemini-nano-banana-2.1, krea/k3-edit, krea/krea-2-large, krea/krea-2-medium, krea/krea-2-medium-turbo, meta/muse-image, microsoft/mai-image-2.5, microsoft/mai-image-2.5-pro, microsoft/mai-image-2.6, microsoft/mai-image-2.6-flash, openai/gpt-5-image, openai/gpt-5-image-mini, openai/gpt-5.4-image-2, openai/gpt-image-1, openai/gpt-image-1-mini, openai/gpt-image-2, openai/gpt-image-2.5-flare, openai/gpt-image-2.5-sunburst, qwen/qwen-image-2.1-pro, qwen/qwen-image-2.1-turbo, qwen/qwen-image-3, qwen/qwen-image-3-pro, recraft/recraft-v3, recraft/recraft-v4, recraft/recraft-v4-pro, recraft/recraft-v4-pro-vector, recraft/recraft-v4-styles, recraft/recraft-v4-styles-pro, recraft/recraft-v4-styles-pro-vector, recraft/recraft-v4-styles-vector, recraft/recraft-v4-vector, recraft/recraft-v4.1, recraft/recraft-v4.1-flash, recraft/recraft-v4.1-pro, recraft/recraft-v4.1-pro-vector, recraft/recraft-v4.1-utility, recraft/recraft-v4.1-utility-pro, recraft/recraft-v4.1-vector, sourceful/riverflow-v2-fast, sourceful/riverflow-v2-pro, sourceful/riverflow-v2.5-fast, sourceful/riverflow-v2.5-pro, sourceful/riverflow-v2.6-pro, tencent/hy-image-v3.5-preview, x-ai/grok-imagine-image-2.0, x-ai/grok-imagine-image-quality

### llm:openrouter
- Added: z-ai/glm-5.3-flashx-legal
- Removed: nousresearch/hermes-3-llama-3.1-405b, nousresearch/hermes-3-llama-3.1-70b

### llm:huggingface
- Added: CohereLabs/c4ai-command-r7b-arabic-02-2025

## 2026-11-05

### llm:openrouter
- Added: inclusionai/ling-3.0-tiny, openrouter/auto-code, ricursiveai/ripple-65b-preview, tencent/hy4, x-ai/grok-4.6:batch, x-ai/grok-4.7:batch
- Removed: minimax/minimax-01, minimax/minimax-m2, minimax/minimax-m2-her, minimax/minimax-m2.1

### llm:requesty
- Added: azure/gpt-5.6-luna@polandcentral, azure/gpt-5.6-sol@polandcentral, azure/gpt-5.6-terra@polandcentral, azure/gpt-6-luna@polandcentral, azure/gpt-6-sol@polandcentral, azure/gpt-6.1-sol@polandcentral, azure/gpt-6.1-terra@polandcentral, deepinfra/kimi-k3.1-pro, fireworks/kimi-k3.1-pro, novita/kimi-k3.1-pro, runware/kimi-k3.1-pro, tensorx/kimi-k3.1-pro, together/kimi-k3.1-pro
- Removed: anthropic/claude-sonnet-4-5, openai/gpt-4.1-nano

### llm:opencode-go
- Added: opencode-go/hy4

### llm:opencode-zen
- Added: opencode/crouton-alpha-free, opencode/pulse-alpha-free

### llm:huggingface
- Added: swiss-ai/Apertus-70B-Instruct-2509, swiss-ai/Apertus-8B-Instruct-2509
- Removed: CohereLabs/c4ai-command-r7b-arabic-02-2025, Qwen/Qwen2.5-72B-Instruct, Qwen/Qwen2.5-Coder-32B-Instruct, Qwen/Qwen2.5-Coder-3B-Instruct, Qwen/Qwen2.5-Coder-7B-Instruct, Qwen/Qwen3-235B-A22B, Qwen/Qwen3-4B-Instruct-2507, Qwen/Qwen3-4B-Thinking-2507, Qwen/Qwen3-8B, deepseek-ai/DeepSeek-R1-Distill-Llama-8B, deepseek-ai/DeepSeek-R1-Distill-Qwen-14B, deepseek-ai/DeepSeek-R1-Distill-Qwen-7B

### llm:context-windows
- Removed: grok-imagine-image-quality

### image:openrouter
- Added: openai/gpt-image-2.6-flare, openai/gpt-image-2.6-sunburst
- Removed: x-ai/grok-imagine-image-quality

### llm:minimax
- Removed: M2-her

### video:replicate
- Removed: replicate:xai/grok-imagine-video

## 2026-11-10

### llm:openrouter
- Added: anthropic/claude-fable-5.2, anthropic/claude-fable-5.2:batch, deepseek/deepseek-v4-flash-0731:batch, deepseek/deepseek-v4.1-flash-1017:batch, google/gemini-omni-1.1-flash, google/gemini-omni-1.2-flash, liquid/lfm-3-1.7b, meta/muse-ember, meta/muse-glimmer-30b:batch, minimax/minimax-m3:batch, morph/morph-v3-fast:batch, morph/morph-v3-large:batch, nex-agi/nex-n2.6, qwen/qwen3.8-27b:batch, qwen/qwen3.8-max-0902:batch, thinkingmachines/inkling-small:batch, z-ai/glm-5.2:batch
- Removed: inception/mercury-2, inception/mercury-2.5, inception/mercury-3, minimax/minimax-m1

### llm:requesty
- Added: anthropic/claude-fable-5.2
- Removed: doubleword/deepseek-v4-flash-0424, doubleword/deepseek-v4-flash-0424:flex, doubleword/deepseek-v4-pro-0424, doubleword/deepseek-v4-pro-0424:flex, fireworks/deepseek-v4-flash-0731, fireworks/deepseek-v4-flash-vision-exp, fireworks/deepseek-v4-pro-0813, fireworks/glm-5.1, fireworks/glm-5.2, fireworks/gpt-oss-20b, fireworks/kimi-k2.6, fireworks/kimi-k2.7-code, fireworks/muse-glimmer-30b, fireworks/qwen3.7-plus, inceptron/minimax-m2.5, lyceum/deepseek-v4-flash-0731, lyceum/deepseek-v4-pro, lyceum/deepseek-v4.1-flash, lyceum/glm-5.3, lyceum/glm-5.3-flash, lyceum/kimi-k3, nebius/meta-llama/Llama-3.3-70B-Instruct, nebius/minimaxi/minimax-m2.5, nebius/moonshotai/kimi-k2.6, nebius/nousresearch/hermes-4-70b, nebius/nvidia/nemotron-3-nano-omni, nebius/qwen/qwen3-32b, nebius/qwen/qwen3-next-80b-a3b-thinking, nebius/qwen/qwen3.5-397b-a17b, novita/deepseek/deepseek-r1, novita/deepseek/deepseek-r1-distill-llama-70b, novita/deepseek/deepseek-v3-0324, novita/deepseek/deepseek-v3-turbo, novita/deepseek/deepseek-v3.2, novita/inclusionai/ling-2.6-1t, novita/inclusionai/ling-2.6-flash, novita/inclusionai/ring-2.6-1t, novita/kwaipilot/kat-coder-pro, novita/mistralai/mistral-nemo, novita/qwen/qwen-2.5-72b-instruct, novita/qwen/qwen3-235b-a22b-fp8, novita/sao10k/l3-8b-lunaris, novita/sao10k/l31-70b-euryale-v2.2, openai/o1, openai/o1:high, openai/o1:low, openai/o1:medium, openai/o3-mini, openai/o3-mini:high, openai/o3-mini:low, openai/o3-mini:medium, openai/o4-mini, openai/o4-mini:flex, openai/o4-mini:high, openai/o4-mini:low, openai/o4-mini:medium, vertex/claude-opus-4, vertex/claude-opus-4-1, vertex/claude-opus-4-1@us-east5, vertex/claude-opus-4@us-east5, vertex/kimi-k2

### llm:opencode-go
- Added: opencode-go/longcat-2.5-free

### llm:opencode-zen
- Added: opencode/claude-fable-5-2, opencode/iceman-free, opencode/inkling-2-small-free, opencode/longcat-2.5-free, opencode/minimax-m3.1-flash-free, opencode/muse-ember-1.0
- Removed: opencode/crouton-alpha-free, opencode/pulse-alpha-free

### llm:huggingface
- Added: CohereLabs/c4ai-command-r7b-arabic-02-2025, Qwen/Qwen2.5-72B-Instruct
- Removed: google/gemma-3-12b-it

### llm:context-windows
- Added: claude-fable-5-2

### llm:anthropic
- Added: claude-fable-5-2

## 2026-11-15

### llm:openrouter
- Added: baidu/ernie-light-dt-1.0-intl, google/gemini-4-carbon, google/gemini-4-carbon:batch, google/gemini-4-hydrogen, google/gemini-4-hydrogen:batch, kt/midm-k-3.0-pro, moonshotai/kimi-k3.1-pro:batch, motif-technologies/motif-3, thinkingmachines/inkling-2-small, unbiased/pareto-26.10-preview
- Removed: bytedance-seed/seed-1.6, bytedance-seed/seed-1.6-flash, bytedance-seed/seed-2.0-code, liquid/lfm-2.5-2.6b, qwen/qwen-2.5-7b-instruct, qwen/qwen3-vl-30b-a3b-thinking, stepfun/step-3.5-flash, tencent/hunyuan-a13b-instruct, z-ai/glm-5.2:batch

### llm:requesty
- Added: google/gemini-4-hydrogen, google/gemini-4-hydrogen:flex, vertex/gemini-4-carbon, vertex/gemini-4-carbon@eu, vertex/gemini-4-carbon@us, vertex/gemini-4-hydrogen, vertex/gemini-4-hydrogen@eu, vertex/gemini-4-hydrogen@us
- Removed: alibaba/qwen3-30b-a3b-instruct-2507, alibaba/qwen3-coder-plus, alibaba/qwen3-max, azure/gpt-4o-mini@germanywestcentral, azure/gpt-4o-mini@westeurope, azure/gpt-5.5@germanywestcentral, azure/gpt-5.5@westeurope, fireworks/glm-5.2-fast, moonshot/kimi-k2.5, tencent/deepseek-v4.1-flash, vertex/claude-sonnet-4, vertex/claude-sonnet-4@europe-west1, vertex/claude-sonnet-4@us-east5

### llm:opencode-zen
- Added: opencode/gemini-4-carbon, opencode/gemini-4-hydrogen

### llm:huggingface
- Added: CohereLabs/command-a-plus-05-2026-bf16, CohereLabs/command-a-plus-05-2026-fp8, CohereLabs/command-a-plus-05-2026-w4a4, CohereLabs/command-a-vision-07-2025, google/gemma-3-12b-it, moonshotai/Kimi-K3.1-Pro, thinkingmachines/Inkling-2-Small

### image:openrouter
- Added: bytedance-seed/seedream-5-5, minimax/minimax-h3-image, minimax/minimax-h3-image-highspeed, recraft/recraft-v4.1-flash-v2, tencent/hy-world-2.1-panorama

## 2026-11-16

### llm:openrouter
- Added: qwen/qwen4-max

### llm:requesty
- Added: lyceum/deepseek-v4-flash-0731, lyceum/deepseek-v4-pro, lyceum/deepseek-v4.1-flash, lyceum/glm-5.3, lyceum/glm-5.3-flash, lyceum/kimi-k3, lyceum/kimi-k3.1-pro

### llm:opencode-go
- Added: opencode-go/hy4-flash-free, opencode-go/qwen4-max

### llm:opencode-zen
- Added: opencode/hy4-flash-free

## 2026-11-20

### llm:openrouter
- Added: google/gemini-4-neon, google/gemini-4-neon:batch, mistralai/pixtral-large-2502, openai/gpt-6.2-astra, openai/gpt-6.2-astra-pro, openai/gpt-6.2-astra-pro:batch, openai/gpt-6.2-astra:batch, openai/gpt-6.2-sol, openai/gpt-6.2-sol-pro, openai/gpt-6.2-sol-pro:batch, openai/gpt-6.2-sol:batch, tencent/hy4-flash, z-ai/glm-5.2:batch
- Removed: meta-llama/llama-3.2-1b-instruct, x-ai/grok-build-0.1

### llm:requesty
- Added: azure/gpt-6.2-astra@eastus, azure/gpt-6.2-astra@francecentral, azure/gpt-6.2-astra@germanywestcentral, azure/gpt-6.2-astra@swedencentral, azure/gpt-6.2-astra@westeurope, azure/gpt-6.2-sol@eastus, azure/gpt-6.2-sol@francecentral, azure/gpt-6.2-sol@germanywestcentral, azure/gpt-6.2-sol@swedencentral, azure/gpt-6.2-sol@westeurope, nebius/beam-1.0-501b-a23b, nebius/deepseek-v4-pro-0813, nebius/deepseek-v4.1-flash-1017, nebius/glm-5.3, nebius/glm-5.3-flash, nebius/inkling-2-small, nebius/kimi-k3.1-pro, nebius/minimax-m3.1-flash, nebius/muse-spark-open, nebius/nemotron-3.5-lightning-30b-a3b, nebius/nemotron-3.5-super-vl, nebius/qwen3.8-27b, novita/deepseek-v4.1-flash-1017, novita/glm-5.3-flashx, novita/hy4, novita/hy4-flash, novita/kimi-k3.1-pro-highspeed, novita/qwen3-vl-plus, novita/qwen4-max, novita/step-5-preview, openai/gpt-6.2-astra, openai/gpt-6.2-sol, relace/deepseek-v4-pro-0424, relace/deepseek-v4-pro-0813, relace/deepseek-v4.1-flash, relace/deepseek-v4.1-flash-1017, relace/glm-5.3, tencent/hy4, tencent/hy4-flash, vertex/gemini-4-neon, vertex/gemini-4-neon@eu, vertex/gemini-4-neon@us
- Removed: azure/gpt-5.6-luna@polandcentral, azure/gpt-5.6-sol@polandcentral, azure/gpt-5.6-terra@polandcentral, azure/gpt-6-luna@polandcentral, azure/gpt-6-sol@polandcentral, azure/gpt-6.1-sol@polandcentral, azure/gpt-6.1-terra@polandcentral, nebius/deepseek-v4-pro-0424, nebius/zai-org/glm-5.1, sference/kimi-k3, xiaomi/mimo-v2.5, xiaomi/mimo-v2.5-pro

### llm:opencode-go
- Removed: opencode-go/glm-5.2

### llm:opencode-zen
- Added: opencode/gemini-4-neon, opencode/gpt-6.2-astra, opencode/gpt-6.2-sol, opencode/tidepool-alpha-free
- Removed: opencode/gemini-3-flash, opencode/gemini-3.1-pro, opencode/glm-5, opencode/glm-5.1, opencode/glm-5.2, opencode/glm-5.3-flash-free, opencode/inkling-2-small-free, opencode/minimax-m3.1-flash-free

### llm:huggingface
- Added: ByteDance-Seed/UI-TARS-1.5-7B, Gryphe/MythoMax-L2-13b, LiquidAI/LFM3-1.7B, NousResearch/Hermes-4-405B, Qwen/Qwen2.5-Coder-32B-Instruct, Qwen/Qwen3-30B-A3B-Instruct-2507, Qwen/Qwen3-Coder-30B-A3B-Instruct, Qwen/Qwen3-Coder-480B-A35B-Instruct, Qwen/Qwen3-Coder-Next, Qwen/Qwen3-VL-8B-Instruct, RadixArk/DaisyRose-27B, RekaAI/reka-edge-2603, Sao10K/L3-8B-Lunaris-v1, Undi95/ReMM-SLERP-L2-13B, anthracite-org/magnum-v4-72b, cyankiwi/Qwen3.5-9B-AWQ-4bit, deepseek-ai/DeepSeek-V3.2-Exp, dphn/Dolphin-Mistral-24B-Venice-Edition, google/gemma-2-27b-it, meta-llama/Llama-3.1-70B-Instruct, meta-llama/Llama-3.2-3B-Instruct, meta-llama/Llama-4-Maverick-17B-128E-Instruct, mistralai/Mistral-Large-4-1T-A52B, moondream/moondream3-preview, moondream/moondream3.1-9B-A2B, moonshotai/Kimi-K2-Thinking, nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16, nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8, nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16, nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16, tencent/Hy4, tencent/Hy4-flash
- Removed: CohereLabs/command-a-plus-05-2026-fp8, CohereLabs/command-a-plus-05-2026-w4a4, meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8

### llm:context-windows
- Removed: grok-build-0.1

### image:openrouter
- Added: microsoft/mai-image-2.7, microsoft/mai-image-2.7-flash

### llm:copilot
- Added: gemini-4-neon

### llm:openai
- Added: gpt-6.2-astra, gpt-6.2-astra-pro, gpt-6.2-astra-pro:batch, gpt-6.2-astra:batch, gpt-6.2-sol, gpt-6.2-sol-pro, gpt-6.2-sol-pro:batch, gpt-6.2-sol:batch

### llm:xai
- Removed: grok-build-0.1, grok-code-fast, grok-code-fast-1, grok-code-fast-1-0825

## 2026-11-20

### llm:context-windows
- Added: gemini-3.5-flash-lite, gemini-3.6-flash, gemini-3.8-flash, gemini-4-argon, gemini-4-carbon, gemini-4-hydrogen, gemini-4-neon

## 2026-11-22

### audio:openai-live
- Added: gpt-live-1, gpt-live-1.1, gpt-live-transcribe, gpt-realtime, gpt-realtime-1.5, gpt-realtime-2, gpt-realtime-2.1, gpt-realtime-2.1-mini, gpt-realtime-mini, gpt-realtime-translate, gpt-realtime-whisper

## 2026-11-23

### llm:openrouter
- Added: radixark/daisyrose-27b, thinkingmachines/inkling-2-mini
- Removed: meituan/longcat-2.0, tencent/hy3-preview

### llm:requesty
- Added: azure/gpt-5.6-luna@polandcentral, azure/gpt-5.6-sol@polandcentral, azure/gpt-5.6-terra@polandcentral, azure/gpt-6-luna@polandcentral, azure/gpt-6-sol@polandcentral, azure/gpt-6.1-sol@polandcentral, azure/gpt-6.1-terra@polandcentral, azure/gpt-6.2-astra@polandcentral, azure/gpt-6.2-sol@polandcentral
- Removed: minimaxi/minimax-m2, minimaxi/minimax-m2.5, minimaxi/minimax-m2.5-highspeed, minimaxi/minimax-m2.7, minimaxi/minimax-m2.7-highspeed, minimaxi/minimax-m3, minimaxi/minimax-m3.1-flash, novita/minimax/minimax-m2.7, novita/minimax/minimax-m2.7-highspeed, sail/gpt-oss-120b, vertex/deepseek-v3.2, xai/grok-build-0.1

### llm:opencode-go
- Added: opencode-go/longcat-2.5
- Removed: opencode-go/longcat-2.0, opencode-go/longcat-2.5-free

### llm:opencode-zen
- Removed: opencode/longcat-2.5-free

### llm:huggingface
- Added: LiquidAI/LFM2.5-24B-A2B, thinkingmachines/Inkling-2-Mini
- Removed: MiniMaxAI/MiniMax-M1-80k, MiniMaxAI/MiniMax-M2.7, deepseek-ai/DeepSeek-V3.1-Terminus, deepseek-ai/DeepSeek-V3.2-Exp, moonshotai/Kimi-K2-Thinking, swiss-ai/Apertus-8B-Instruct-2509, tencent/Hy4-flash

## 2026-11-27

### llm:openrouter
- Added: inclusionai/ling-3.2-flash, inclusionai/lingsante-3.1-air-vl, mistralai/codestral-2508:batch, mistralai/ministral-8b-2512:batch, mistralai/mistral-large-2512:batch, mistralai/mistral-small-2603:batch, tngtech/deepseek-r1t2-chimera, upstage/solar-mini-4-5, upstage/solar-pro-4-contributor, xiaomi/mimo-v2.6-flash-mopd
- Removed: mistralai/mistral-medium-3, mistralai/mistral-medium-3.1, moonshotai/kimi-k2-thinking, unbiased/pareto-26.10, unbiased/pareto-26.10-preview, unbiased/pareto-26.9, xiaomi/mimo-v2.5, xiaomi/mimo-v2.5-pro

### llm:requesty
- Added: doubleword/deepseek-v4.1-flash-1017, doubleword/deepseek-v4.1-flash-1017:flex, doubleword/glm-5.3-flash, doubleword/glm-5.3-flash:flex, doubleword/kimi-k3.1-pro, doubleword/kimi-k3.1-pro:flex, fireworks/minimax-m3.1-flash, fireworks/qwen4-max, inceptron/deepseek-v4-flash-0731, inceptron/deepseek-v4.1-flash-1017, inceptron/glm-5.3, inceptron/glm-5.3-flash, openai/gpt-6-astra-healthcare, openai/gpt-6.1-sol-healthcare, openai/gpt-6.2-astra-healthcare, openai/gpt-6.2-sol-healthcare, parasail/deepseek-v4.1-flash, parasail/deepseek-v4.1-flash-1017, parasail/glm-5.3-flash, parasail/kimi-k3.1-pro, parasail/minimax-m3.1-flash, scaleway/deepseek-v4.1-flash-1017, scaleway/glm-5.3
- Removed: anthropic/claude-opus-4-5, fireworks/gpt-oss-120b, google/gemini-3-pro-preview, google/gemini-3-pro-preview:flex, lyceum/deepseek-v4-flash-0731, lyceum/deepseek-v4-pro, lyceum/kimi-k3, mistral/mistral-small-2603, novita/GLM-5, novita/baichuan/baichuan-m2-32b, novita/deepseek-v4.1-flash, novita/deepseek-v4.1-flash-1017, novita/deepseek/deepseek-r1-turbo, novita/deepseek/deepseek-v4-flash-0424, novita/deepseek/deepseek-v4-flash-0731, novita/deepseek/deepseek_v3, novita/glm-5.3-flash, novita/glm-5.3-flashx, novita/google/gemma-4-26b-a4b-it, novita/gryphe/mythomax-l2-13b, novita/hy4, novita/hy4-flash, novita/kimi-k3.1-pro, novita/kimi-k3.1-pro-highspeed, novita/meta-llama/llama-3.1-8b-instruct, novita/meta-llama/llama-3.3-70b-instruct, novita/meta-llama/llama-4-maverick-17b-128e-instruct-fp8, novita/microsoft/wizardlm-2-8x22b, novita/moonshotai/kimi-k2-instruct, novita/qwen/qwen3.5-397b-a17b, novita/qwen/qwen3.8-max, novita/qwen3-vl-plus, novita/qwen4-max, novita/sao10k/l3-8b-stheno-v3.2, novita/step-5-preview, novita/stepfun/step-3.7-flash, novita/tencent/hy3, novita/zai-org/glm-4.6, novita/zai-org/glm-5.1, openai/gpt-4o-2024-05-13, openai/gpt-4o-2024-11-20, tensorx/qwen3.8-2.4t-a95b, vertex/gemini-3-pro-preview, xai/grok-code-fast-1

### llm:opencode-go
- Added: opencode-go/hungerg-free
- Removed: opencode-go/mimo-v2.5, opencode-go/mimo-v2.5-pro

### llm:opencode-zen
- Added: opencode/kimi-k3.1-pro, opencode/seaglass-alpha-free
- Removed: opencode/kimi-k2.5, opencode/kimi-k2.6

### llm:huggingface
- Added: MiniMaxAI/MiniMax-M2.7, Qwen/Qwen3.8-Flash-Next, inclusionAI/LingSante-3.1-air-VL, tencent/Hy4-flash, tngtech/DeepSeek-TNG-R1T2-Chimera
- Removed: BSC-LT/ALIA-40b-instruct-2606, CohereLabs/aya-expanse-32b, CohereLabs/aya-vision-32b, CohereLabs/c4ai-command-a-03-2025, CohereLabs/c4ai-command-r-08-2024, CohereLabs/c4ai-command-r7b-12-2024, CohereLabs/c4ai-command-r7b-arabic-02-2025, CohereLabs/command-a-reasoning-08-2025, CohereLabs/command-a-translate-08-2025, CohereLabs/command-a-vision-07-2025, CohereLabs/tiny-aya-earth, CohereLabs/tiny-aya-fire, CohereLabs/tiny-aya-global, CohereLabs/tiny-aya-water, NousResearch/Hermes-3-Llama-3.1-70B, Qwen/Qwen3.5-122B-A10B, Qwen/Qwen3.8-Flash-Next-FP8, Sao10K/L3-8B-Stheno-v3.2, XiaomiMiMo/MiMo-V2.5, XiaomiMiMo/MiMo-V2.5-Pro, aisingapore/Gemma-SEA-LION-v4-27B-IT, aisingapore/Nemotron-SEA-LION-v4.8-120B-A12B, aisingapore/Qwen-SEA-LION-v4-32B-IT, aisingapore/Qwen-SEA-LION-v4.5-27B-IT, alpindale/WizardLM-2-8x22B, cyankiwi/Qwen3.5-9B-AWQ-4bit, deepseek-ai/DeepSeek-R1, ibm-granite/granite-4.2-30b, ibm-granite/granite-4.2-3b, inclusionAI/Ling-3.0-flash-Fin, inclusionAI/Ling-3.1-flash, moonshotai/Kimi-K2-Instruct, moonshotai/Kimi-K2-Instruct-0905, nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4, speakleash/Bielik-11B-v3.0-Instruct, stepfun-ai/Step-3.5-Flash, stepfun-ai/Step-3.7-Flash, swiss-ai/Apertus-70B-Instruct-2509, swiss-ai/Apertus-v1.5-70B, tencent/Hy3, zai-org/AutoGLM-Phone-9B-Multilingual, zai-org/GLM-4.5, zai-org/GLM-4.5-Air, zai-org/GLM-4.5V, zai-org/GLM-4.5V-FP8, zai-org/GLM-4.6-FP8, zai-org/GLM-4.6V, zai-org/GLM-4.6V-FP8, zai-org/GLM-4.6V-Flash, zai-org/GLM-4.7-FP8, zai-org/GLM-5.1, zai-org/GLM-5.1-FP8, zai-org/GLM-5.2-FP8, zai-org/GLM-5.3-BF16, zai-org/GLM-5.3-Flash-BF16

### llm:xai
- Added: grok-4.6-latest, grok-4.7-latest

## 2026-11-30

### llm:openrouter
- Added: stepfun/step-5, ~moonshotai/kimi-pro-latest
- Removed: anthropic/claude-sonnet-4.5:batch, inclusionai/ling-3.0-tiny, moondream/moondream3-preview, moondream/moondream3.1-9b-a2b, moonshotai/kimi-k2, nex-agi/nex-n2.5-mini, nex-agi/nex-n2.5-pro, nex-agi/nex-n2.6, nvidia/nemotron-3.5-content-safety, qwen/qwen3-235b-a22b-thinking-2507, z-ai/glm-5.2:batch

### llm:requesty
- Added: bedrock/claude-haiku-5-5@ap-northeast-1, bedrock/claude-haiku-5-5@ap-northeast-3, bedrock/claude-haiku-5-5@ap-southeast-2, bedrock/claude-haiku-5-5@eu-west-2, bedrock/claude-haiku-5-5@us-east-1, bedrock/claude-haiku-5-5@us-east-2, bedrock/claude-opus-5-5@eu-west-2, bedrock/claude-opus-5-5@us-east-1, bedrock/claude-opus-5-5@us-east-2, bedrock/claude-sonnet-5-5@ap-southeast-2, bedrock/claude-sonnet-5-5@eu-west-2, bedrock/claude-sonnet-5-5@us-east-1, bedrock/claude-sonnet-5-5@us-east-2, bedrock/claude-sonnet-5-5@us-west-2, bedrock/glm-5.3@us-east-1, bedrock/glm-5.3@us-east-2, bedrock/glm-5.3@us-west-2, bedrock/gpt-6-astra@us-east-1, bedrock/gpt-6-astra@us-east-2, bedrock/gpt-6-astra@us-west-2, bedrock/gpt-6-luna@us-east-1, bedrock/gpt-6-luna@us-east-2, bedrock/gpt-6-luna@us-west-2, bedrock/gpt-6-sol@us-east-1, bedrock/gpt-6-sol@us-east-2, bedrock/gpt-6-sol@us-west-2, bedrock/gpt-6.1-sol@us-east-1, bedrock/gpt-6.1-sol@us-east-2, bedrock/gpt-6.1-sol@us-west-2, bedrock/gpt-6.1-terra@us-east-1, bedrock/gpt-6.1-terra@us-east-2, bedrock/gpt-6.1-terra@us-west-2, bedrock/gpt-6.2-astra@us-east-1, bedrock/gpt-6.2-astra@us-east-2, bedrock/gpt-6.2-astra@us-west-2, bedrock/gpt-6.2-sol@us-east-1, bedrock/gpt-6.2-sol@us-east-2, bedrock/gpt-6.2-sol@us-west-2, bedrock/gpt-oss-safeguard-120b@ap-northeast-1, bedrock/gpt-oss-safeguard-120b@ap-south-1, bedrock/gpt-oss-safeguard-120b@ap-southeast-2, bedrock/gpt-oss-safeguard-120b@eu-west-1, bedrock/gpt-oss-safeguard-120b@eu-west-2, bedrock/gpt-oss-safeguard-120b@us-east-1, bedrock/gpt-oss-safeguard-120b@us-east-2, bedrock/kimi-k3.1-pro-highspeed@us-east-1, bedrock/kimi-k3.1-pro-highspeed@us-east-2, bedrock/kimi-k3.1-pro-highspeed@us-west-2, bedrock/kimi-k3@us-east-1, bedrock/kimi-k3@us-east-2, bedrock/kimi-k3@us-west-2
- Removed: alibaba/qwen-turbo, azure/o4-mini@eastus2, azure/o4-mini@francecentral, azure/o4-mini@germanywestcentral, azure/o4-mini@swedencentral, azure/o4-mini@westeurope, azure/o4-mini@westus3, coding/gemini-2.5-flash@us-east1, deepinfra/ByteDance/Seed-1.8, deepinfra/ByteDance/Seed-2.0-mini, google/gemini-3.1-flash-image, lyceum/deepseek-v4.1-flash, mistral/codestral-latest, mistral/mistral-medium-3-5, nebius/qwen/qwen3-235b-a22b-instruct-2507, runware/gpt-oss-120b

### llm:opencode-go
- Added: opencode-go/hy4-flash, opencode-go/step-5
- Removed: opencode-go/hungerg-free, opencode-go/hy4-flash-free, opencode-go/step-5-preview

### llm:huggingface
- Removed: Qwen/Qwen3-235B-A22B-Thinking-2507, Qwen/Qwen3.8-Flash-Next, deepseek-ai/DeepSeek-V3-0324, moondream/moondream3-preview, moondream/moondream3.1-9B-A2B

### image:openrouter
- Removed: microsoft/mai-image-2.5, microsoft/mai-image-2.5-pro

## 2026-12-03

### llm:openrouter
- Added: amazon/ergo-1.0, deepseek/deepseek-v4.1-flash-1017:tee, inclusionai/ling-3.2-air, minimax/minimax-m4, z-ai/glm-5.3-flash:tee, z-ai/glm-5.4, ~deepseek/deepseek-flash-latest:tee, ~google/gemini-carbon-latest, ~google/gemini-hydrogen-latest, ~google/gemini-neon-latest, ~z-ai/glm-flash-latest:tee
- Removed: google/gemini-2.5-flash, google/gemini-2.5-pro, inclusionai/ling-3.2-flash, moonshotai/kimi-k2-0905, openai/gpt-4-turbo:batch, openai/gpt-4.1-nano:batch, openai/gpt-5-image-mini, openai/o3-mini:batch, openai/o4-mini:batch, sao10k/l3.1-euryale-70b, stepfun/step-5-preview, tngtech/deepseek-r1t2-chimera, upstage/solar-mini4

### llm:requesty
- Added: bedrock/ergo-1.0, bedrock/ergo-1.0@us-east-1, bedrock/ergo-1.0@us-east-2, bedrock/ergo-1.0@us-west-2, minimaxi/minimax-m4, mistral/glm-5-4, sference/mammoth-1, zai/glm-5.4
- Removed: runware/deepseek-v4-flash-0731, runware/deepseek-v4.1-flash, runware/deepseek-v4.1-flash-1017, runware/glm-5.2, runware/glm-5.3, runware/glm-5.3-flash, runware/kimi-k3.1-pro, runware/qwen3.5-4b, runware/qwen3.5-9b, vertex/claude-sonnet-4-5@europe-west1

### llm:opencode-go
- Added: opencode-go/beam-contributor, opencode-go/glm-5.4, opencode-go/minimax-m4
- Removed: opencode-go/beam-free, opencode-go/kimi-k2.7-code

### llm:opencode-zen
- Removed: opencode/beam-free, opencode/kimi-k2.7-code

### llm:huggingface
- Added: Amazon-FMR/Ergo, Qwen/Qwen3.8-Flash-Next, XiaomiMiMo/MiMo-V2.6-Flash-MOPD
- Removed: tencent/Hy4-preview, tngtech/DeepSeek-TNG-R1T2-Chimera

### llm:context-windows
- Removed: claude-sonnet-4-5, claude-sonnet-4-5-20250929, gemini-2.5-flash, gemini-2.5-pro

### image:openrouter
- Added: black-forest-labs/flux-3-1-image, recraft/recraft-v2
- Removed: openai/gpt-5-image-mini, openai/gpt-image-1, openai/gpt-image-1-mini

### llm:anthropic
- Removed: claude-sonnet-4-5, claude-sonnet-4-5-20250929

### llm:google
- Removed: gemini-2.5-flash, gemini-2.5-pro

### llm:openai
- Removed: gpt-4-turbo:batch, gpt-4.1-nano:batch, gpt-5-image-mini, o3-mini:batch, o4-mini:batch

## 2026-12-06

### llm:openrouter
- Added: anthropic/claude-mythos-5, anthropic/claude-mythos-5.1, anthropic/claude-mythos-5.2, openai/gpt-5.6-cyber, qwen/qwen4-35b-a3b, tngtech/deepseek-r1t2-chimera
- Removed: anthracite-org/magnum-v4-72b, mancer/weaver, mistralai/devstral-2512, mistralai/mistral-large, mistralai/mistral-large-2407, mistralai/mistral-saba, mistralai/mixtral-8x22b-instruct, openai/gpt-3.5-turbo-0613, openai/gpt-3.5-turbo-16k, openai/gpt-4, undi95/remm-slerp-l2-13b

### llm:requesty
- Added: bedrock/glm-5.4@us-east-1, bedrock/glm-5.4@us-east-2, bedrock/glm-5.4@us-west-1, bedrock/glm-5.4@us-west-2, doubleword/ergo-1.0, doubleword/ergo-1.0:flex, tensorx/qwen4-35b-a3b

### llm:opencode-go
- Added: opencode-go/subq-savant-1.4-free

### llm:opencode-zen
- Added: opencode/subq-savant-1.4-free, opencode/tinsel-alpha-free

### llm:huggingface
- Added: Qwen/Qwen4-35B-A3B, tngtech/DeepSeek-TNG-R1T2-Chimera
- Removed: Qwen/Qwen3.8-Flash-Next, Undi95/ReMM-SLERP-L2-13B, anthracite-org/magnum-v4-72b

### llm:openai
- Added: gpt-5.6-cyber
- Removed: gpt-3.5-turbo-0613, gpt-3.5-turbo-16k, gpt-4

## 2026-12-07

### llm:openrouter
- Added: baidu/ernie-5.5-flash-preview, inclusionai/ling-3.2-flash

### llm:opencode-go
- Removed: opencode-go/hy3, opencode-go/hy4-preview

### llm:opencode-zen
- Added: opencode/deepseek-v4.1-flash-ultra-fast

### llm:huggingface
- Added: deepseek-ai/DeepSeek-V3-0324

## 2026-12-11

### llm:openrouter
- Added: amazon/ergo-1.0:tee, google/gemini-3.1-flash-lite-image:batch, google/gemini-nano-banana-2.1:batch, google/gemini-nano-banana-3, google/gemma-4-26b-a4b-it:tee, google/gemma-4-31b-it:tee, qwen/qwen3.5-27b:tee, qwen/qwen3.6-27b:tee, qwen/qwen3.8-27b:tee, qwen/qwen4-35b-a3b:tee, thinkingmachines/inkling-2-mini:tee, z-ai/glm-5.1:tee
- Removed: amazon/nova-premier-v1, tencent/hy3, tencent/hy4-preview

### llm:requesty
- Added: google/gemini-nano-banana-2.1, google/gemini-nano-banana-3, meta/muse-ember-1.1, together/step-5, vertex/gemini-nano-banana-2.1, vertex/gemini-nano-banana-3
- Removed: together/deepseek-v4-pro-0813

### llm:opencode-go
- Added: opencode-go/muse-ember-1.1-free

### llm:opencode-zen
- Added: opencode/amazon-ergo-1.0, opencode/flint-v1.1-free, opencode/muse-ember-1.1-free, opencode/qwen3.8-omni-flash
- Removed: opencode/claude-sonnet-4-5, opencode/flint-40b-free, opencode/tinsel-alpha-free

### llm:huggingface
- Added: Qwen/Qwen3.8-Flash-Next
- Removed: XiaomiMiMo/MiMo-V2.6-Flash-MOPD

### image:openrouter
- Added: google/gemini-3.1-flash-lite-image:batch, google/gemini-nano-banana-2.1:batch, google/gemini-nano-banana-3, openai/gpt-image-2.5-flare:batch, openai/gpt-image-2.5-sunburst:batch, openai/gpt-image-2.6-flare:batch, openai/gpt-image-2.6-sunburst:batch, x-ai/grok-imagine-image-2.0:batch

## 2026-12-12

### llm:openrouter
- Added: openai/gpt-6.3-astra, openai/gpt-6.3-astra:batch
- Removed: openai/gpt-5-image, openai/gpt-5-mini:batch, openai/gpt-5-nano:batch, openai/gpt-5-pro, openai/gpt-5-pro:batch, openai/gpt-5:batch, openai/o3, openai/o3-pro, openai/o3:batch

### llm:requesty
- Added: melious/kimi-k3.1-pro, openai/gpt-6.3-astra

### llm:opencode-zen
- Added: opencode/gpt-6.3-astra
- Removed: opencode/seaglass-alpha-free

### llm:huggingface
- Added: XiaomiMiMo/MiMo-V2.6-Flash-MOPD

### image:openrouter
- Removed: openai/gpt-5-image

### llm:openai
- Added: gpt-6.3-astra, gpt-6.3-astra:batch
- Removed: gpt-5-image, gpt-5-mini:batch, gpt-5-nano:batch, gpt-5-pro, gpt-5-pro:batch, gpt-5:batch, o3, o3-pro, o3:batch

## 2026-12-13

### llm:context-windows
- Added: deepseek-v4-1-flash-1017, glm-5-latest, glm-5-latest-short, mistral-large-4, mistral-large-4-0, voxtral-mini-transcribe-3, voxtral-mini-transcribe-3-0, voxtral-mini-transcribe-realtime-3, voxtral-mini-transcribe-realtime-3-0, voxtral-mini-tts-3, voxtral-mini-tts-3-0, voxtral-small-transcribe-3, voxtral-small-transcribe-3-0, zai-glm-5-3-flash, zai-glm-5-4
- Removed: glm-5-2, labs-leanstral-1-5, labs-leanstral-1-5-1, mistral-ocr-4-0, zai-glm-5-2

## 2026-12-15

### llm:openrouter
- Added: deepseek/deepseek-v4.1-flash-1214

### llm:requesty
- Added: bedrock/gpt-6.3-astra@us-east-1, bedrock/gpt-6.3-astra@us-east-2, bedrock/gpt-6.3-astra@us-west-2, deepseek/deepseek-v4.1-flash-1214, tensorx/deepseek-v4.1-flash-1214
- Removed: inceptron/deepseek-v4-flash-0731, openai/gpt-5, openai/gpt-5-mini, openai/gpt-5-mini:flex, openai/gpt-5-mini:priority, openai/gpt-5-nano, openai/gpt-5-nano:flex, openai/gpt-5-pro, openai/gpt-5:flex, openai/gpt-5:priority, openai/o3, openai/o3-pro, openai/o3:flex, vertex/claude-sonnet-4-5, vertex/claude-sonnet-4-5@us-east5

### llm:opencode-zen
- Added: opencode/deepseek-v4.1-flash-fast

### llm:huggingface
- Added: CohereLabs/c4ai-command-a-03-2025, CohereLabs/c4ai-command-r-plus-08-2024, CohereLabs/c4ai-command-r7b-12-2024, deepseek-ai/DeepSeek-V4.1-Flash-1214
- Removed: inclusionAI/Ling-3.0-flash, inclusionAI/Ling-3.0-flash-VL

### llm:context-windows
- Added: qwen/qwen3.8-27b
- Removed: groq/compound, groq/compound-mini, llama-3.1-8b-instant, llama-3.3-70b-versatile, meta-llama/llama-4-scout-17b-16e-instruct, qwen/qwen3-32b

### llm:copilot
- Added: gpt-6.3-astra

## 2026-12-17

### llm:openrouter
- Added: deepseek/deepseek-v4.1-flash-1214:batch, juice/juice-1, meta/muse-ember-1.1
- Removed: inclusionai/ling-3.0-flash-vl

### llm:requesty
- Added: azure/gpt-6.3-astra@eastus2, azure/gpt-6.3-astra@germanywestcentral, azure/gpt-6.3-astra@polandcentral, azure/gpt-6.3-astra@swedencentral, azure/gpt-6.3-astra@westeurope, deepinfra/deepseek-v4.1-flash-1214, doubleword/deepseek-v4.1-flash-1214, fireworks/deepseek-v4.1-flash-1017:flex, fireworks/deepseek-v4.1-flash-1214, fireworks/glm-5.3:flex, lyceum/deepseek-v4.1-flash-1214, melious/deepseek-v4.1-flash-1214, melious/ergo-1.0, nebius/glm-5.4, parasail/deepseek-v4.1-flash-1214, sail/deepseek-v4.1-flash-1214, sail/kimi-k3.1-pro, sference/deepseek-v4.1-flash-1214, together/deepseek-v4.1-flash-1214, typesafe/jev-1.16.0, vertex/claude-fable-5.2
- Removed: inceptron/glm-5.2, mistral/glm-5-2, nebius/minimax-m3.1-flash, thinkingmachines/inkling, thinkingmachines/inkling-256k

### llm:opencode-go
- Added: opencode-go/deepseek-v4.1-flash-fast, opencode-go/muse-ember-1.1
- Removed: opencode-go/muse-ember-1.1-free, opencode-go/muse-spark-1.2-contributor, opencode-go/muse-spark-1.3-contributor

### llm:huggingface
- Added: CohereLabs/c4ai-command-r-08-2024
- Removed: Qwen/Qwen3.8-Flash-Next

### image:openrouter
- Added: meta/muse-image-2, recraft/remove-background

### llm:copilot
- Added: kimi-k3.1-pro
- Removed: claude-fable-5, gemini-3.8-flash, gemini-4-argon, grok-4.6

## 2026-12-17

### llm:openrouter
- Added: mistralai/mistral-5-flash, mistralai/mistral-5-nano
- Removed: morph/morph-v3-fast:batch

### llm:requesty
- Added: inceptron/deepseek-v4.1-flash-1214, mistral/mistral-5-flash, mistral/mistral-5-nano

### llm:huggingface
- Removed: CohereLabs/c4ai-command-r-08-2024, meta-llama/Llama-3.2-3B-Instruct

### llm:context-windows
- Added: mistral-5-0-flash, mistral-5-0-nano, mistral-5-flash, mistral-5-nano

### llm:mistral
- Added: mistral-5-0-flash, mistral-5-0-nano, mistral-5-flash, mistral-5-nano

## 2026-12-21

### llm:openrouter
- Added: amazon/ergo-1.0:batch, deepseek/deepseek-v4.1-flash-1214:tee, google/gemini-helium, google/gemini-helium:batch, meta/muse-glimmer-1.5, moonshotai/kimi-k3:tee, nex-agi/nex-ic, prime-intellect/intellect-4, qwen/qwen4-35b-a3b:batch, ~google/gemini-helium-latest, ~moonshotai/kimi-latest:tee
- Removed: meta/muse-spark-1.2-contributor, meta/muse-spark-1.3-contributor, z-ai/glm-4.5, z-ai/glm-4.5v, z-ai/glm-5-turbo, ~google/gemini-hydrogen-latest

### llm:requesty
- Added: azure/gpt-6-astra, azure/gpt-6-luna, azure/gpt-6-sol, azure/gpt-6.1-sol, azure/gpt-6.1-terra, azure/gpt-6.2-astra, azure/gpt-6.2-sol, azure/gpt-6.3-astra, bedrock/gpt-6-astra, bedrock/gpt-6-luna, bedrock/gpt-6-sol, bedrock/gpt-6.1-sol, bedrock/gpt-6.1-terra, bedrock/gpt-6.2-astra, bedrock/gpt-6.2-sol, bedrock/gpt-6.3-astra, scaleway/deepseek-v4.1-flash-1214, vertex/gemini-helium, vertex/gemini-helium@us
- Removed: tensorx/deepseek-v4-pro-0813, tensorx/minimax-m3.1-flash, tensorx/qwen3.8

### llm:opencode-go
- Added: opencode-go/glm-5.3-fast, opencode-go/kimi-k3.1-pro-fast

### llm:opencode-zen
- Added: opencode/gemini-helium, opencode/glm-5.3-fast, opencode/hy4, opencode/kimi-k3.1-pro-fast, opencode/minimax-m3.1-flash, opencode/muse-ember-1.1, opencode/nemotron-3.5-super-vl
- Removed: opencode/tidepool-alpha-free

### llm:huggingface
- Added: PrimeIntellect/INTELLECT-4, meta-llama/Llama-3.2-3B-Instruct, meta-models/Muse-Glimmer-1.5-30B, mistralai/NemoChonk-Flash-422B-A24B-Preview, mistralai/NemoChonk-Nano-95B-A7B-Preview

### llm:copilot
- Added: gemini-helium
- Removed: kimi-k3, mai-code-1.1-flash

## 2026-12-22

### llm:openrouter
- Added: anthropic/claude-opus-5.6, anthropic/claude-sonnet-5.6, moonshotai/kimi-k3.1-pro:tee, openai/gpt-6.2-cyber, subquadratic/subq-savant-1.5, thinkingmachines/inkling-2-small:tee, z-ai/glm-5.3:tee, ~moonshotai/kimi-pro-latest:tee, ~z-ai/glm-latest:tee

### llm:requesty
- Added: anthropic/claude-opus-5-6, anthropic/claude-sonnet-5-6, bedrock/claude-opus-5-6, bedrock/claude-opus-5-6@us-east-1, bedrock/claude-sonnet-5-6, bedrock/claude-sonnet-5-6@us-east-1, bedrock/claude-sonnet-5-6@us-east-2, bedrock/claude-sonnet-5-6@us-west-2, vertex/claude-opus-5-6, vertex/claude-opus-5-6@eu, vertex/claude-sonnet-5-6, vertex/claude-sonnet-5-6@eu
- Removed: doubleword/nvidia-nemotron-3-ultra, doubleword/nvidia-nemotron-3-ultra:flex, tensorx/glm-5.2

### llm:opencode-zen
- Added: opencode/claude-opus-5-6, opencode/claude-sonnet-5-6

### llm:huggingface
- Added: CohereLabs/c4ai-command-r-08-2024

### llm:context-windows
- Added: claude-opus-5-6, claude-sonnet-5-6, voxtral-mini-transcribe-3-1, voxtral-mini-transcribe-realtime-3-1, voxtral-mini-tts-3-1, voxtral-small-transcribe-3-1

### llm:anthropic
- Added: claude-opus-5-6, claude-sonnet-5-6

### llm:copilot
- Added: claude-opus-5.6, claude-sonnet-5.6

### llm:openai
- Added: gpt-6.2-cyber

## 2026-12-26

### llm:openrouter
- Added: anthropic/claude-opus-5.6:batch, anthropic/claude-sonnet-5.6:batch, google/gemini-nano-banana-3:batch, moonshotai/kimi-k3.2-flash, qwen/qwen3-30b-a3b-instruct-2507:tee, qwen/qwen3-coder-next:tee, scaledown/toolcall-fast, tencent/hy4.1-flash, tencent/hy4.1-flash:tee
- Removed: inclusionai/ling-3.0-flash, nousresearch/hermes-4-405b, nvidia/nemotron-3-nano-30b-a3b, thinkingmachines/inkling-small

### llm:requesty
- Added: anthropic/claude-opus-4-5, sference/glm-5.4, tensorx/glm-5.4
- Removed: nebius/glm-5.2, nebius/google/gemma-3-27b-it, nebius/nousresearch/hermes-4-405b, nebius/nvidia/nemotron-3-ultra-550b-a55b

### llm:opencode-go
- Added: opencode-go/kimi-k3.2-flash, opencode-go/subq-savant-1.4, opencode-go/subq-savant-1.5
- Removed: opencode-go/subq-savant-1.4-free

### llm:opencode-zen
- Added: opencode/subq-savant-1.4, opencode/subq-savant-1.5
- Removed: opencode/subq-savant-1.4-free

### llm:huggingface
- Added: Motif-Technologies/Motif-3, tencent/Hy4.1-flash, zai-org/GLM-5.4
- Removed: CohereLabs/c4ai-command-r-08-2024, NousResearch/Hermes-4-405B, Qwen/Qwen3-30B-A3B-Instruct-2507, nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16, thinkingmachines/Inkling-Small

### image:openrouter
- Added: google/gemini-nano-banana-3:batch, sourceful/riverflow-v2.7-pro

## 2026-12-28

### llm:openrouter
- Added: deepseek/deepseek-v3.2:tee, meta/muse-glimmer-1.5:tee, mistralai/mistral-nemo:tee, openai/gpt-oss-120b:tee, qwen/qwen3-vl-30b-a3b-instruct:tee
- Removed: anthropic/claude-opus-4.1:batch, google/gemini-2.5-pro-preview, google/gemini-3-pro-image-preview, google/gemini-3.1-flash-image-preview, google/gemini-3.1-flash-lite-preview, moonshotai/kimi-k3:tee, ~moonshotai/kimi-latest:tee

### llm:requesty
- Added: melious/glm-5.4, tencent/hy4.1-flash

### llm:context-windows
- Added: kimi-k3.2-flash

### image:openrouter
- Removed: google/gemini-3-pro-image-preview, google/gemini-3.1-flash-image-preview

### llm:moonshot
- Added: kimi-k3.2-flash

### llm:openai
- Added: gpt-oss-120b:tee

## 2026-12-31

### llm:openrouter
- Added: google/lyria-3-clip-preview, google/lyria-3-pro-preview, google/lyria-4
