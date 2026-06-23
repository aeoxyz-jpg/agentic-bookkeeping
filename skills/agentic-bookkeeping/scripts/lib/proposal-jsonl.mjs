// Shared JSONL-parsing plumbing for classification proposal importers.
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { CLASSIFICATION_LIMITS } from "./classification-tasks.mjs";

export const FORBIDDEN_KEYS = new Set([
  "amount", "date", "transaction_date", "post_date", "account", "payee",
  "merchant", "memo", "direction", "source", "source_path", "source_row",
  "source_hash", "source_location", "source_id",
]);

export function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function exactFields(value, expected, label, errors) {
  if (!object(value)) {
    errors.push(`${label} must be an object`);
    return false;
  }
  const actual = Object.keys(value);
  for (const field of expected) if (!actual.includes(field)) errors.push(`${label} missing required field ${field}`);
  for (const field of actual) if (!expected.has(field)) errors.push(`${label} has unexpected field ${field}`);
  return true;
}

export function scanForbidden(value, path, errors) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[- ]+/g, "_");
    if (FORBIDDEN_KEYS.has(normalized) || (normalized.startsWith("source_") && normalized !== "source_friendly")) {
      errors.push(`${path}.${key} contains forbidden source-fact field ${key}`);
    }
    scanForbidden(child, `${path}.${key}`, errors);
  }
}

export async function readJsonl(path, label, errors) {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    errors.push(error.code === "ENOENT" ? `${label} is missing` :
      error.code === "ELOOP" ? `${label} cannot be a symbolic link` : `${label}: ${error.message}`);
    return [];
  }
  let text;
  try {
    const entry = await handle.stat();
    if (!entry.isFile()) {
      errors.push(`${label} must be a regular file`);
      return [];
    }
    if (entry.size > CLASSIFICATION_LIMITS.maxJsonlBytes) {
      errors.push(`${label} exceeds ${CLASSIFICATION_LIMITS.maxJsonlBytes} bytes`);
      return [];
    }
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const physical = text.split(/\r?\n/);
  if (physical.at(-1) === "") physical.pop();
  if (physical.length > CLASSIFICATION_LIMITS.maxJsonlLines) errors.push(`${label} exceeds line limit`);
  const values = [];
  for (let index = 0; index < physical.length; index += 1) {
    const line = physical[index];
    if (!line.trim()) {
      errors.push(`${label} line ${index + 1} is blank`);
      continue;
    }
    try {
      assertNoDuplicateJsonKeys(line);
      const value = JSON.parse(line);
      if (!object(value)) errors.push(`${label} line ${index + 1} must be a JSON object`);
      else values.push(value);
    } catch (error) {
      errors.push(`${label} line ${index + 1} is malformed JSON: ${error.message}`);
    }
  }
  return values;
}

export function assertNoDuplicateJsonKeys(text) {
  let offset = 0;
  const whitespace = () => { while (/\s/.test(text[offset] ?? "")) offset += 1; };
  const parseString = () => {
    const start = offset;
    offset += 1;
    while (offset < text.length) {
      if (text[offset] === "\\") offset += 2;
      else if (text[offset++] === '"') return JSON.parse(text.slice(start, offset));
    }
    throw new Error("unterminated JSON string");
  };
  const parseValue = () => {
    whitespace();
    if (text[offset] === "{") return parseObject();
    if (text[offset] === "[") return parseArray();
    if (text[offset] === '"') return parseString();
    const start = offset;
    while (offset < text.length && !/[\s,\]}]/.test(text[offset])) offset += 1;
    JSON.parse(text.slice(start, offset));
  };
  const parseObject = () => {
    offset += 1;
    whitespace();
    const keys = new Set();
    if (text[offset] === "}") { offset += 1; return; }
    while (offset < text.length) {
      whitespace();
      if (text[offset] !== '"') throw new Error("JSON object key must be a string");
      const key = parseString();
      if (keys.has(key)) throw new Error(`duplicate JSON object key ${key}`);
      keys.add(key);
      whitespace();
      if (text[offset++] !== ":") throw new Error("JSON object key requires a colon");
      parseValue();
      whitespace();
      const separator = text[offset++];
      if (separator === "}") return;
      if (separator !== ",") throw new Error("JSON object requires a comma or closing brace");
    }
    throw new Error("unterminated JSON object");
  };
  const parseArray = () => {
    offset += 1;
    whitespace();
    if (text[offset] === "]") { offset += 1; return; }
    while (offset < text.length) {
      parseValue();
      whitespace();
      const separator = text[offset++];
      if (separator === "]") return;
      if (separator !== ",") throw new Error("JSON array requires a comma or closing bracket");
    }
    throw new Error("unterminated JSON array");
  };
  parseValue();
  whitespace();
  if (offset !== text.length) throw new Error("trailing JSON content");
}
