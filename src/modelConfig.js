// src/modelConfig.js
/**
 * Centralized Model Registry and Parameter Configuration
 * Defines model-specific capabilities, token limits, temperature, top-p,
 * reasoning parameters, and request payload construction.
 */

export const MODEL_REGISTRY = {
  // --- OpenAI Models (via OpenRouter) ---
  "openai/gpt-5.1": {
    name: "OpenAI: GPT-5.1",
    provider: "openai",
    isReasoning: false,
    maxTokens: 500,
    temperature: null, // OpenRouter GPT-5.1 does not accept explicit temperature
    topP: null,
    description: "Frontier instruction adherence and top Slovenian adult conversational depth",
  },
  "openai/gpt-5.4": {
    name: "OpenAI: GPT-5.4",
    provider: "openai",
    isReasoning: false,
    maxTokens: 500,
    temperature: null,
    topP: null,
    description: "Flagship GPT-5 series",
  },
  "openai/gpt-4.1": {
    name: "OpenAI: GPT-4.1",
    provider: "openai",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Fast, smart frontier chat",
  },
  "openai/gpt-4.1-mini": {
    name: "OpenAI: GPT-4.1 Mini",
    provider: "openai",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "High speed, cost-effective",
  },
  "openai/gpt-4o": {
    name: "OpenAI: GPT-4o",
    provider: "openai",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "High reliability, natural prose",
  },
  "openai/gpt-4o-mini": {
    name: "OpenAI: GPT-4o Mini",
    provider: "openai",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Lightweight, economical",
  },

  // --- xAI Grok Models (via OpenRouter) ---
  "x-ai/grok-4.20": {
    name: "SpaceXSI: Grok 4.20",
    provider: "xai",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Recommended Grok: fast direct chat, 0 reasoning token waste, ~50 tokens, $0.0008/reply",
  },
  "x-ai/grok-4.3": {
    name: "SpaceXSI: Grok 4.3",
    provider: "xai",
    isReasoning: true,
    maxTokens: 3000,
    temperature: 0.8,
    topP: 0.95,
    reasoningEffort: "low",
    description: "Reasoning model: generates 800-1500 internal thinking tokens billed as output tokens",
  },
  "x-ai/grok-4.5": {
    name: "SpaceXSI: Grok 4.5",
    provider: "xai",
    isReasoning: true,
    maxTokens: 3500,
    temperature: 0.8,
    topP: 0.95,
    reasoningEffort: "low",
    description: "Reasoning model: frontier knowledge work with deep chain-of-thought",
  },
  "x-ai/grok-4.7": {
    name: "SpaceXSI: Grok 4.7",
    provider: "xai",
    isReasoning: true,
    maxTokens: 4000,
    temperature: 0.8,
    topP: 0.95,
    reasoningEffort: "low",
    description: "Reasoning flagship: deep internal thinking tokens",
  },

  // --- Anthropic Claude Models (via OpenRouter) ---
  "anthropic/claude-sonnet-4.5": {
    name: "Claude Sonnet 4.5",
    provider: "anthropic",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Sophisticated nuance and empathetic conversation",
  },
  "anthropic/claude-haiku-4.5": {
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Fast and lightweight",
  },

  // --- Open Source Models (via OpenRouter) ---
  "meta-llama/llama-3.3-70b-instruct": {
    name: "Llama 3.3 70B Instruct",
    provider: "meta",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Open-source 70B model",
  },
  "deepseek/deepseek-chat": {
    name: "DeepSeek V3",
    provider: "deepseek",
    isReasoning: false,
    maxTokens: 500,
    temperature: 0.85,
    topP: 0.95,
    description: "Budget open-weights model",
  },
};

/**
 * Get configuration object for any model ID (registered or dynamic fallback)
 */
export function getModelConfig(modelId) {
  if (MODEL_REGISTRY[modelId]) {
    return MODEL_REGISTRY[modelId];
  }

  const isReasoning = /grok-4\.[3567]|r1|o1|o3|o4|reasoning/i.test(modelId);
  const isGpt5 = /gpt-5/i.test(modelId);

  return {
    name: modelId,
    provider: modelId.split("/")[0] || "custom",
    isReasoning,
    maxTokens: isReasoning ? 3000 : 500,
    temperature: isGpt5 ? null : 0.85,
    topP: isGpt5 ? null : 0.95,
    description: "Custom Model",
  };
}

/**
 * Build unified request payload for OpenRouter chat completions
 */
export function buildOpenRouterPayload(modelId, systemPrompt, chatTurns, options = {}) {
  const config = getModelConfig(modelId);

  const messages = [
    { role: "system", content: systemPrompt },
    ...chatTurns,
  ];

  let maxTokens = config.maxTokens;
  if (!config.isReasoning && options?.maxChars) {
    const targetMaxChars = Number(options.maxChars);
    if (Number.isFinite(targetMaxChars) && targetMaxChars > 0) {
      maxTokens = Math.max(160, Math.min(config.maxTokens, Math.ceil(targetMaxChars * 0.9)));
    }
  }

  const payload = {
    model: modelId,
    messages,
    max_tokens: maxTokens,
  };

  if (config.temperature !== null && config.temperature !== undefined) {
    payload.temperature = config.temperature;
  }
  if (config.topP !== null && config.topP !== undefined) {
    payload.top_p = config.topP;
  }

  if (config.isReasoning && config.reasoningEffort) {
    payload.reasoning = { effort: config.reasoningEffort };
  }

  return payload;
}
