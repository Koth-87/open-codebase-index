import { createHash } from "node:crypto";
import type { EmbeddingFallbackConfig } from "../config/schema.js";
import type { ConfiguredProviderInfo } from "../embeddings/detector.js";

// Bump when provider document formatting, splitting or pooling semantics change.
export const EMBEDDING_STRATEGY_VERSION = "3";

function digest(fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function embeddingContract(provider: ConfiguredProviderInfo, fallback?: EmbeddingFallbackConfig | false): string {
  const model = provider.modelInfo;
  return digest([EMBEDDING_STRATEGY_VERSION, provider.provider, provider.credentials?.baseUrl,
    model.model, model.dimensions, model.maxTokens, "taskAble" in model && model.taskAble,
    fallback ? [fallback.provider, fallback.baseUrl, fallback.model, fallback.dimensions, fallback.maxTokens] : null]);
}

// Keep the existing SQLite join/GC column. The source component is recoverable
// for metadata reconstructed from SQLite, but cannot by itself identify a vector.
export function embeddingKey(sourceHash: string, contract: string, texts: readonly { text: string; tokenCount: number }[]): string {
  return `emb3:${sourceHash}:${digest([contract, texts.map(part => [part.text, Math.max(1, part.tokenCount)])])}`;
}

export function metadataHashes(key: string): { hash: string; embeddingKey?: string } {
  return key.startsWith("emb3:") ? { hash: key.split(":")[1], embeddingKey: key } : { hash: key };
}
