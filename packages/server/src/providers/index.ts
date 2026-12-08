import type { ProviderConfig } from "../projects.js";
import { HttpBackendProvider } from "./http-backend.js";
import { MockProvider } from "./mock.js";
import { OllamaProvider } from "./ollama.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ChatProvider } from "./types.js";

export * from "./types.js";
export { MockProvider, HttpBackendProvider, OllamaProvider, OpenAICompatibleProvider };

/** Build the provider for a project's configuration. Credentials are resolved on the server only. */
export function createProvider(config: ProviderConfig, env: NodeJS.ProcessEnv = process.env): ChatProvider {
  switch (config.kind) {
    case "mock":
      return new MockProvider(config.delayMs ?? 15, config.faults === true);
    case "ollama":
      return new OllamaProvider(config.baseUrl ?? env.OLLAMA_URL ?? "http://127.0.0.1:11434", config.model, config.options);
    case "openai-compatible":
      return new OpenAICompatibleProvider(config.baseUrl, config.model, config.apiKey, config.extraBody);
    case "http":
      return new HttpBackendProvider(config);
  }
}
