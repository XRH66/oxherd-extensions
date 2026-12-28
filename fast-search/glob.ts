// Glob patterns of find_files and grep. Anything we cannot honour is reported instead of quietly matching nothing.

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `[ab]` may be a character class or part of a real name such as `[id].tsx`: accept both. */
function bracket(body: string): string {
  const literal = escapeRegex(`[${body}]`);
  const negated = /^[!^]/.test(body);
  const chars = (negated ? body.slice(1) : body).replace(/[\[\]^\\]/g, "\\$&");
  if (!chars) return literal;
  const cls = `[${negated ? "^/" : ""}${chars}]`;
  try {
    new RegExp(cls);
    return `(?:${literal}|${cls})`;
  } catch {
    return literal;
  }
}

/** End of the `{…}` starting at `start`, or -1 when it is not a list of alternatives. */
function braceEnd(text: string, start: number): number {
  let depth = 0;
  let commas = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "," && depth === 1) commas += 1;
    else if (text[i] === "}" && (depth -= 1) === 0) return commas > 0 ? i : -1;
  }
  return -1;
}

function splitAlternatives(body: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const ch of body) {
    if (ch === "{") depth += 1;
    if (ch === "}") depth -= 1;
    if (ch === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += ch;
  }
  return parts;
}

// Convert one character at a time so the regex pieces we emit are never rewritten by a later replacement.
function convert(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "{" && braceEnd(glob, i) > 0) {
      const end = braceEnd(glob, i);
      out += `(?:${splitAlternatives(glob.slice(i + 1, end)).map(convert).join("|")})`;
      i = end;
    } else if (ch === "[" && /^\[[^\]/]+\]/.test(glob.slice(i))) {
      const end = glob.indexOf("]", i);
      out += bracket(glob.slice(i + 1, end));
      i = end;
    } else out += escapeRegex(ch);
  }
  return out;
}

export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${convert(glob.replace(/\\/g, "/").trim())}$`, "i");
}

/** Forward slashes, relative to the workspace. Throws on patterns that could never match. */
export function normalizePattern(raw: string, cwd: string): string {
  let pattern = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const base = `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  if (pattern.toLowerCase().startsWith(base.toLowerCase())) pattern = pattern.slice(base.length);
  if (!pattern) throw new Error("匹配模式是空的。");
  if (/^(?:[a-z]:)?\//i.test(pattern) || /^\.\.(?:\/|$)/.test(pattern)) throw new Error(`匹配模式要写成工作区内的相对路径：${raw}`);
  if (pattern.startsWith("!") || /!\(|[@+*?]\([^)]*\|[^)]*\)/.test(pattern)) {
    throw new Error(`不支持的匹配写法：${raw}。可用 *、**、?、[ab]、{a,b}；不支持 ! 排除和 @(a|b) 这类扩展写法。`);
  }
  return pattern;
}

/** A pattern without a folder matches the file name at any depth. */
export function pathMatcher(pattern: string): RegExp {
  return globToRegExp(pattern.includes("/") ? pattern : `**/${pattern}`);
}
