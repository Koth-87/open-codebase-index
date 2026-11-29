import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, writeFileSync } from "fs";
import * as path from "path";

import { loadConfigFile, loadMergedConfig, loadProjectConfigLayer } from "../config/merger.js";
import { parseConfig } from "../config/schema.js";
import { resolveWritableProjectConfigPath } from "../config/paths.js";
import { resolveConfigPathValue, serializeConfigPathValue } from "./knowledge-base-paths.js";
import type { HostMode } from "../config/host.js";

// Like the indexer cache, a process has one active runtime per host/project.
const selectedFiles = new Map<string, string>();

export function projectConfigKey(projectRoot: string, host: HostMode): `${HostMode}::${string}` {
  return `${host}::${path.resolve(projectRoot)}`;
}

export function selectedConfigFile(projectRoot: string, host: HostMode): string | undefined {
  return selectedFiles.get(projectConfigKey(projectRoot, host));
}

export function selectConfigFile(projectRoot: string, host: HostMode, file?: string): void {
  const key = projectConfigKey(projectRoot, host);
  if (file === undefined) selectedFiles.delete(key);
  else selectedFiles.set(key, file);
}

export function loadRequiredConfigFile(file: string): Record<string, unknown> {
  const raw = loadConfigFile(file);
  if (raw === null) throw new Error(`Config file not found: ${file}`);
  // loadConfigFile validates the JSON object and layer shape.
  return raw as Record<string, unknown>;
}

function normalizeKnowledgeBasePaths(
  config: Record<string, unknown>,
  projectRoot: string,
): Record<string, unknown> {
  const normalized = { ...config };

  if (Array.isArray(normalized.knowledgeBases)) {
    normalized.knowledgeBases = (normalized.knowledgeBases as string[]).map((kb) =>
      resolveConfigPathValue(kb, projectRoot)
    );
  }

  return normalized;
}

function toConfigRecord(rawConfig: unknown): Record<string, unknown> {
  if (!rawConfig || typeof rawConfig !== "object") {
    return {};
  }

  return { ...(rawConfig as Record<string, unknown>) };
}

export function getConfigPath(projectRoot: string, host: HostMode): string {
  return selectedConfigFile(projectRoot, host) ?? resolveWritableProjectConfigPath(projectRoot, host);
}

export function loadRuntimeConfig(projectRoot: string, host: HostMode): Record<string, unknown> {
  const file = selectedConfigFile(projectRoot, host);
  if (file) return normalizeKnowledgeBasePaths(loadRequiredConfigFile(file), projectRoot);
  return normalizeKnowledgeBasePaths(toConfigRecord(loadMergedConfig(projectRoot, host)), projectRoot);
}

export function loadEditableConfig(projectRoot: string, host: HostMode): Record<string, unknown> {
  const file = selectedConfigFile(projectRoot, host);
  if (file) {
    const raw = loadRequiredConfigFile(file);
    parseConfig(raw); // Validate before any mutation, without serializing defaults.
    return raw;
  }
  return normalizeKnowledgeBasePaths(toConfigRecord(loadProjectConfigLayer(projectRoot, host)), projectRoot);
}

export function saveConfig(projectRoot: string, config: Record<string, unknown>, host: HostMode): void {
  const configPath = getConfigPath(projectRoot, host);
  const configDir = path.dirname(configPath);
  const explicit = selectedConfigFile(projectRoot, host) !== undefined;
  if (!explicit && !existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }

  const serializableConfig: Record<string, unknown> = { ...config };

  if (!explicit && Array.isArray(serializableConfig.knowledgeBases)) {
    serializableConfig.knowledgeBases = (serializableConfig.knowledgeBases as string[]).map((kb) =>
      serializeConfigPathValue(kb, path.dirname(configDir))
    );
  }

  const contents = JSON.stringify(serializableConfig, null, 2) + "\n";
  if (explicit) {
    // Do not recreate a selected file deleted since the read.
    const fd = openSync(configPath, "r+");
    try {
      writeFileSync(fd, contents, "utf-8");
      ftruncateSync(fd, Buffer.byteLength(contents));
    } finally {
      closeSync(fd);
    }
  } else {
    writeFileSync(configPath, contents, "utf-8");
  }
}
