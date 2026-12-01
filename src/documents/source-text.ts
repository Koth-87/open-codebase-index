import { TextDecoder } from "node:util";

const decoders: Partial<Record<"utf-8" | "utf-16le" | "utf-16be", TextDecoder>> = {};

export const SOURCE_TEXT_VERSION = "source-text-v1";

export class UnsupportedSourceEncodingError extends Error {
  constructor() {
    super("[unsupported_source_encoding] Expected UTF-8 or BOM-marked UTF-16 text without NUL characters");
    this.name = "UnsupportedSourceEncodingError";
  }
}

export function decodeSourceText(bytes: Uint8Array): string {
  const [a, b, c, d] = bytes.subarray(0, 4);
  // The UTF-32LE BOM starts with the UTF-16LE BOM.
  if ((a === 0xff && b === 0xfe && c === 0 && d === 0) ||
      (a === 0 && b === 0 && c === 0xfe && d === 0xff)) {
    throw new UnsupportedSourceEncodingError();
  }
  const encoding = a === 0xff && b === 0xfe ? "utf-16le"
    : a === 0xfe && b === 0xff ? "utf-16be" : "utf-8";
  let content: string;
  try {
    content = (decoders[encoding] ??= new TextDecoder(encoding, { fatal: true })).decode(bytes);
  } catch {
    throw new UnsupportedSourceEncodingError();
  }
  if (content.includes("\0")) throw new UnsupportedSourceEncodingError();
  return content;
}
