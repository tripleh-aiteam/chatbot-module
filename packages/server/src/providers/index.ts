import { providerSupportsTools } from "../app-registry.js";
import { providerLocation, type ProjectConfig, type ProviderConfig } from "../projects.js";
import { AnthropicProvider } from "./anthropic.js";
import { DEFAULT_POLICY, ProviderChain } from "./chain.js";
import { GeminiProvider } from "./gemini.js";
import { HttpBackendProvider } from "./http-backend.js";
import { MockProvider } from "./mock.js";
import { OllamaProvider } from "./ollama.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ChatProvider } from "./types.js";

export * from "./types.js";
export { MockProvider, HttpBackendProvider, OllamaProvider, OpenAICompatibleProvider, AnthropicProvider, GeminiProvider, ProviderChain };

/** Build the provider for a project's configuration. Credentials are resolved on the server only. */
export function createProvider(config: ProviderConfig, env: NodeJS.ProcessEnv = process.env): ChatProvider {
  switch (config.kind) {
    case "mock":
      return new MockProvider(config.delayMs ?? 15, config.faults === true);
    case "ollama":
      return new OllamaProvider(config.baseUrl ?? env.OLLAMA_URL ?? "http://127.0.0.1:11434", config.model, config.options);
    case "openai-compatible":
      return new OpenAICompatibleProvider(config.baseUrl, config.model, config.apiKey, config.extraBody);
    case "anthropic":
      return new AnthropicProvider(config.model, config.apiKey, config.baseUrl, config.maxOutputTokens);
    case "gemini":
      return new GeminiProvider(config.model, config.apiKey, config.baseUrl, config.maxOutputTokens);
    case "http":
      return new HttpBackendProvider(config);
  }
}

/**
 * The project's provider and fallbacks as one chain (2.7). `build` makes each provider (tests replace it).
 * A project without fallbacks and policy behaves as before 2.7, plus first-text and idle deadlines.
 */
export function createProviderChain(project: ProjectConfig, build: (c: ProviderConfig) => ChatProvider = (c) => createProvider(c)): ProviderChain {
  const configs = [project.provider, ...(project.fallbacks ?? [])];
  const pol = project.providerPolicy ?? {};
  return new ProviderChain(
    configs.map((c) => ({
      provider: build(c),
      location: providerLocation(c),
      contextWindow: c.contextWindow,
      maxOutputTokens: c.maxOutputTokens,
      tools: providerSupportsTools(c),
      firstTokenMs: c.timeouts?.firstTokenMs ?? 120_000,
      idleMs: c.timeouts?.idleMs ?? 60_000,
    })),
    {
      retries: pol.retries ?? DEFAULT_POLICY.retries,
      remoteFallbackWithContext: pol.remoteFallbackWithContext ?? DEFAULT_POLICY.remoteFallbackWithContext,
      cooldownFailures: pol.cooldown?.failures ?? DEFAULT_POLICY.cooldownFailures,
      cooldownMs: pol.cooldown?.ms ?? DEFAULT_POLICY.cooldownMs,
    },
  );
}
