export interface XmlChunkPolicy {
  strategy: "elements" | "subtrees";
  selectors?: string[];
  identityAttributes?: string[];
  identityElements?: string[];
  maxBytes?: number;
}

const local = String.raw`[\p{L}_][\p{L}\p{N}\p{M}_.-]*`;
const name = `(?:\\{[^{}\\s]*\\})?(?:${local}|\\*)`;
const namePattern = new RegExp(`^${name}$`, "u");
const pathPattern = new RegExp(`^(?:/${name})+$`, "u");
const componentPattern = new RegExp(name, "gu");

export function parseXmlPolicy(raw: unknown): XmlChunkPolicy {
  const prefix = "indexing.chunking.xml";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${prefix} must be an object.`);
  const obj = raw as Record<string, unknown>;
  const strategy = obj.strategy === undefined ? "elements" : obj.strategy;
  if (strategy !== "elements" && strategy !== "subtrees") throw new Error(`${prefix}.strategy must be 'elements' or 'subtrees'.`);
  function list(key: string, pattern: RegExp): string[] {
    const value = obj[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > (key === "selectors" ? 64 : 32) || value.some(item => {
      if (typeof item !== "string") return true;
      const text = item.trim();
      if (Buffer.byteLength(text) > 2048 || !pattern.test(text)) return true;
      const parts = text.match(componentPattern) ?? [];
      return parts.length > 32 || parts.some(part => Buffer.byteLength(part.slice(part.lastIndexOf("}") + 1)) > 256);
    })) {
      throw new Error(`${prefix}.${key} contains an invalid XML selector.`);
    }
    return [...new Set(value.map((item: string) => item.trim()))];
  }
  const selectors = list("selectors", pathPattern).sort();
  const identityAttributes = list("identityAttributes", namePattern);
  const identityElements = list("identityElements", namePattern);
  const maxBytes = obj.maxBytes === undefined ? 4096 : obj.maxBytes;
  if (typeof maxBytes !== "number" || !Number.isInteger(maxBytes) || maxBytes < 256 || maxBytes > 65536) {
    throw new Error(`${prefix}.maxBytes must be an integer between 256 and 65536.`);
  }
  if (strategy === "elements") return { strategy };
  if (!selectors.length) throw new Error(`${prefix}.selectors must contain at least one absolute selector.`);
  return { strategy, selectors, identityAttributes, identityElements, maxBytes };
}

export function parseLanguageOverrides(raw: unknown): Record<string, "xml"> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("indexing.languageOverrides must be a suffix-to-language object.");
  const suffixes = new Set<string>();
  for (const [key, value] of Object.entries(raw)) {
    const suffix = key.trim().toLowerCase().replace(/^\.?/, ".");
    if (value !== "xml" || !/^(?:\.[a-z0-9][a-z0-9_+-]*)+$/.test(suffix) || /\.(?:pdf|svg)$/.test(suffix)) {
      throw new Error(`Invalid indexing.languageOverrides entry: ${key}. Use a file suffix mapped to 'xml'; PDF and SVG cannot be overridden.`);
    }
    if (!suffix.endsWith(".xml")) suffixes.add(suffix);
  }
  return Object.fromEntries([...suffixes].sort().filter(s => ![...suffixes].some(other => s !== other && s.endsWith(other))).map(s => [s, "xml"]));
}
