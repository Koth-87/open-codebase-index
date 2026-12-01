import type { CorpusDiagnostics } from "../indexer/diagnostics.js";
import { BaseModelInfo } from "../config/schema.js";
import { getProviderDisplayName, ConfiguredProviderInfo } from "../embeddings/detector.js";

export interface CostEstimate {
  filesCount: number;
  totalSizeBytes: number;
  estimatedChunks: number;
  estimatedTokens: number;
  estimatedCost: number;
  provider: string;
  model: string;
  isFree: boolean;
}

// Result of a dry-run index_codebase pass: parse the real file set, build the
// embedding text for every indexable chunk, and sum estimateTokens over those
// texts without requesting embeddings or writing to the index. Provider
// detection may still run to resolve the model configuration (for ollama this
// contacts /api/tags and /api/show); no embeddings are requested and no writes
// occur.
//
// The token sum is a local estimate, not provider-reported usage.
//
// Measures prepared inputs, before cache reuse, retries, or provider failures.
export interface DryRunEstimate {
  diagnostics?: CorpusDiagnostics;
  // Prepared documents, including documents that produced no winning chunks.
  filesCount: number;
  chunksCount: number;
  tokensToEmbed: number;
  unsupportedEncodingFiles?: number;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateChunksFromFiles(
  files: Array<{ path: string; size: number }>
): number {
  let totalChunks = 0;

  for (const file of files) {
    const avgChunkSize = 400;
    const chunksPerFile = Math.max(1, Math.ceil(file.size / avgChunkSize));
    totalChunks += chunksPerFile;
  }

  return totalChunks;
}

export function estimateCost(
  estimatedTokens: number,
  modelInfo: BaseModelInfo
): number {
  return (estimatedTokens / 1_000_000) * modelInfo.costPer1MTokens;
}

export function createCostEstimate(
  files: Array<{ path: string; size: number }>,
  provider: ConfiguredProviderInfo
): CostEstimate {
  const filesCount = files.length;
  const totalSizeBytes = files.reduce((sum, f) => sum + f.size, 0);
  const estimatedChunks = estimateChunksFromFiles(files);
  const avgTokensPerChunk = 150;
  const estimatedTokens = estimatedChunks * avgTokensPerChunk;
  const estimatedCost = estimateCost(estimatedTokens, provider.modelInfo);

  return {
    filesCount,
    totalSizeBytes,
    estimatedChunks,
    estimatedTokens,
    estimatedCost,
    provider: getProviderDisplayName(provider.provider),
    model: provider.modelInfo.model,
    isFree: provider.modelInfo.costPer1MTokens === 0,
  };
}

export function formatCostEstimate(estimate: CostEstimate): string {
  const sizeFormatted = formatBytes(estimate.totalSizeBytes);
  const filesFormatted = `${estimate.filesCount.toLocaleString()} files`;
  const costFormatted = estimate.isFree
    ? "Free"
    : `~$${estimate.estimatedCost.toFixed(4)}`;

  return `
┌─────────────────────────────────────────────────────────────────┐
│  📊 Indexing Estimate                                           │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  Files to index:     ${filesFormatted.padEnd(40)}│
│  Total size:         ${sizeFormatted.padEnd(40)}│
│  Estimated chunks:   ${("~" + estimate.estimatedChunks.toLocaleString() + " chunks").padEnd(40)}│
│  Estimated tokens:   ${("~" + estimate.estimatedTokens.toLocaleString() + " tokens").padEnd(40)}│
│                                                                 │
│  Provider: ${estimate.provider.padEnd(52)}│
│  Model:    ${estimate.model.padEnd(52)}│
│  Cost:     ${costFormatted.padEnd(52)}│
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
`;
}

export function formatDryRunEstimate(estimate: DryRunEstimate): string {
  return `Dry run: parsed the file set to measure the embedding workload. No embedding requests were made and the index was not changed.

  Files to embed:   ${estimate.filesCount.toLocaleString()} (prepared files, including those with zero chunks)
  Chunks to embed:  ${estimate.chunksCount.toLocaleString()}
  Tokens to embed:  ${estimate.tokensToEmbed.toLocaleString()}

The "Tokens to embed" value uses the local estimateTokens(text) = ceil(len/4).
Live "Tokens used" can include provider-reported counts or local estimates of
the inputs sent by the adapter, which can differ from the prepared inputs.

This measures prepared inputs before reuse. Even a clean force index can reuse an
embedding prepared earlier in the run; incremental and shared indexes can also
reuse existing embeddings. With the same token accounting and no retries, this
number is an upper bound on the embedding workload.
` + (estimate.unsupportedEncodingFiles ? `\nFiles omitted for unsupported source encoding: ${estimate.unsupportedEncodingFiles.toLocaleString()}\n` : "")
  + (estimate.diagnostics ? `\n${formatCorpusDiagnostics(estimate.diagnostics)}` : "");
}

// Render only the aggregate report. The surrounding IndexStats may also contain
// legacy path samples, failure messages and a failed-batches location.
export function formatCorpusDiagnostics(report: CorpusDiagnostics): string {
  const counts = (values: Record<string, number>): string => Object.entries(values)
    .map(([key, count]) => `${key}: ${count}`).join(", ");
  const reasons = (values: Record<string, number>): string =>
    counts(Object.fromEntries(Object.entries(values).filter(([, count]) => count > 0))) || "none";
  const lines = [
    `Corpus diagnostics (${report.scope})`,
    "Discovery counts entries seen during traversal, not files inside pruned directories.",
  ];
  for (const root of report.discovery.roots) {
    const { kind, ordinal, rejectedFiles, prunedDirectories, ...totals } = root;
    lines.push(`  ${kind} ${ordinal}: ${counts(totals)}`,
      `    Rejected files: ${reasons(rejectedFiles)}`, `    Pruned directories: ${reasons(prunedDirectories)}`);
  }
  lines.push(`Preparation (after native parser limits): ${counts(report.preparation)}`);
  for (const [label, groups] of [
    ["Language", report.byLanguage], ["File type", report.byFileType], ["Source root", report.bySourceRoot],
  ] as const) {
    for (const key of Object.keys(groups).sort()) {
      lines.push(`  ${label} ${key}: ${counts(groups[key])}`);
    }
  }
  if (report.run) lines.push(`Actual run (token counts from successful batch results): ${counts(report.run)}`);
  return lines.join("\n");
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}


export interface ConfirmationResult {
  confirmed: boolean;
  rememberChoice: boolean;
}

export function formatConfirmationPrompt(): string {
  return `
Proceed with indexing? [Y/n/always]

  Y      - Index now
  n      - Cancel
  always - Index now and don't ask again for this project
`;
}

export function parseConfirmationResponse(response: string): ConfirmationResult {
  const normalized = response.toLowerCase().trim();

  if (normalized === "" || normalized === "y" || normalized === "yes") {
    return { confirmed: true, rememberChoice: false };
  }

  if (normalized === "always" || normalized === "a") {
    return { confirmed: true, rememberChoice: true };
  }

  return { confirmed: false, rememberChoice: false };
}
