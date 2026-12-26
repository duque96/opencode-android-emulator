// Small dependency-free JSONC helpers for the installer. Keeps comments and
// unrelated settings intact by only replacing the top-level property value.

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\uFEFF";
}

function skipString(text, start) {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  throw new Error("Unterminated string in JSONC");
}

function skipTrivia(text, start) {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("Unterminated block comment in JSONC");
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function stripCommentsAndTrailingCommas(text) {
  let out = "";
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = skipString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("Unterminated block comment in JSONC");
      const comment = text.slice(i, end + 2);
      const newlines = comment.match(/\n/g);
      out += newlines ? "\n".repeat(newlines.length) : " ";
      i = end + 2;
      continue;
    }
    if (ch === ",") {
      const next = skipTrivia(text, i + 1);
      if (text[next] === "}" || text[next] === "]") {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Parses JSON or JSONC (comments, trailing commas and optional BOM). */
export function parseJsonc(text) {
  return JSON.parse(stripCommentsAndTrailingCommas(text));
}

function linePrefix(text, index) {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const prefix = text.slice(lineStart, index);
  return /^[ \t]*$/.test(prefix) ? prefix : null;
}

function scanValueEnd(text, start) {
  const first = text[start];
  if (first === undefined) throw new Error("Missing JSON value");
  if (first === "{" || first === "[") {
    let depth = 0;
    let i = start;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') {
        i = skipString(text, i);
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        i += 2;
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) throw new Error("Unterminated block comment in JSONC");
        i = end + 2;
        continue;
      }
      if (ch === "{" || ch === "[") depth += 1;
      else if (ch === "}" || ch === "]") {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    throw new Error("Unterminated JSON value");
  }
  if (first === '"') return skipString(text, start);
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (isWhitespace(ch) || ch === "," || ch === "}" || ch === "]" || ch === "/") break;
    i += 1;
  }
  if (i === start) throw new Error(`Unexpected token at character ${start}`);
  return i;
}

/** Finds top-level properties and their exact spans in a JSONC object. */
export function inspectRoot(text) {
  let i = skipTrivia(text, 0);
  if (text[i] !== "{") throw new Error("OpenCode config root must be a JSON object");
  const rootOpenIndex = i;
  i += 1;
  const properties = [];
  let closeIndex = -1;
  let firstPropIndent = null;
  while (true) {
    i = skipTrivia(text, i);
    if (i >= text.length) throw new Error("Unterminated JSON object in OpenCode config");
    const ch = text[i];
    if (ch === "}") {
      closeIndex = i;
      break;
    }
    if (ch === ",") {
      i += 1;
      continue;
    }
    if (ch !== '"') throw new Error(`Expected a property name at character ${i}`);
    const keyStart = i;
    const keyEnd = skipString(text, i);
    let key;
    try {
      key = JSON.parse(text.slice(keyStart, keyEnd));
    } catch {
      throw new Error(`Invalid property name at character ${keyStart}`);
    }
    if (properties.length === 0) firstPropIndent = linePrefix(text, keyStart);
    i = skipTrivia(text, keyEnd);
    if (text[i] !== ":") {
      throw new Error(`Expected ":" after property ${JSON.stringify(key)} at character ${i}`);
    }
    i = skipTrivia(text, i + 1);
    const valueStart = i;
    const valueEnd = scanValueEnd(text, i);
    properties.push({ key, keyStart, keyEnd, valueStart, valueEnd });
    i = valueEnd;
  }
  return { rootOpenIndex, closeIndex, properties, firstPropIndent };
}

function formatValue(value, indent) {
  return JSON.stringify(value, null, 2)
    .split("\n")
    .map((line, index) => (index === 0 ? line : indent + line))
    .join("\n");
}

/**
 * Replaces or inserts a top-level property while preserving comments,
 * formatting and unrelated settings. Validates the result before returning.
 */
export function setTopLevelProperty(text, key, value) {
  const parsed = parseJsonc(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OpenCode config root must be a JSON object");
  }
  if (JSON.stringify(parsed[key]) === JSON.stringify(value)) return text;
  const info = inspectRoot(text);
  const property = info.properties.find((entry) => entry.key === key);
  const propIndent =
    info.firstPropIndent ?? `${linePrefix(text, info.closeIndex) ?? ""}  `;
  const closeIndent = linePrefix(text, info.closeIndex) ?? "";
  let next;
  if (property !== undefined) {
    const indent = linePrefix(text, property.keyStart) ?? info.firstPropIndent ?? "  ";
    const formatted = formatValue(value, indent);
    next = text.slice(0, property.valueStart) + formatted + text.slice(property.valueEnd);
  } else {
    const formatted = formatValue(value, propIndent);
    const last = info.properties[info.properties.length - 1];
    if (last !== undefined) {
      const after = skipTrivia(text, last.valueEnd);
      if (text[after] === ",") {
        const at = after + 1;
        next = `${text.slice(0, at)}\n${propIndent}${JSON.stringify(key)}: ${formatted}${text.slice(at)}`;
      } else {
        const at = last.valueEnd;
        next = `${text.slice(0, at)},\n${propIndent}${JSON.stringify(key)}: ${formatted}${text.slice(at)}`;
      }
    } else {
      const { rootOpenIndex, closeIndex } = info;
      const inner = text.slice(rootOpenIndex + 1, closeIndex);
      if (inner.trim() === "") {
        next = `${text.slice(0, rootOpenIndex + 1)}\n${propIndent}${JSON.stringify(key)}: ${formatted}\n${closeIndent}${text.slice(closeIndex)}`;
      } else {
        next = `${text.slice(0, rootOpenIndex + 1)}\n${propIndent}${JSON.stringify(key)}: ${formatted}${text.slice(rootOpenIndex + 1)}`;
      }
    }
  }
  const validated = parseJsonc(next);
  const expected = { ...parsed, [key]: value };
  if (JSON.stringify(validated) !== JSON.stringify(expected)) {
    throw new Error("Could not update the OpenCode config safely; no changes were written");
  }
  return next;
}
