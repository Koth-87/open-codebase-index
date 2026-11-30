import { sep } from "node:path";

type Atom = string | ((char: string) => boolean) | typeof STAR;
type Choice = { alternatives: Atom[][] };
type Component = (name: string) => boolean;
type MatchMode = "exact" | "descendant" | "file-or-ancestor" | "directory-or-ancestor";
const STAR = Symbol("*");
const ANY = () => true;
const MAX_PATTERN_LENGTH = 4096;
const cache = new Map<string, Array<Component | null>>();

function readClass(chars: string[], start: number): { atom: Atom; end: number } | undefined {
  let i = start + 1;
  const negate = chars[i] === "!";
  if (negate) i++;
  const members: Array<{ char: string; escaped: boolean }> = [];
  while (i < chars.length && (chars[i] !== "]" || !members.length)) {
    const escaped = chars[i] === "\\";
    if (escaped) i++;
    if (i < chars.length) members.push({ char: chars[i++], escaped });
  }
  if (i >= chars.length) return undefined;
  const ranges: Array<[number, number]> = [];
  for (let j = 0; j < members.length; j++) {
    const lower = members[j].char.codePointAt(0)!;
    const dash = members[j + 1];
    if (dash?.char === "-" && !dash.escaped && j + 2 < members.length) {
      ranges.push([lower, members[j + 2].char.codePointAt(0)!]);
      j += 2;
    } else {
      ranges.push([lower, lower]);
    }
  }
  return { end: i, atom: (char) => {
    const code = char.codePointAt(0)!;
    return ranges.some(([lo, hi]) => lo <= code && code <= hi) !== negate;
  } };
}

function compileComponent(source: string): Component {
  // Common default includes and excludes need no state simulation.
  if (source === "*") return ANY;
  if (/^[\w.-]+$/u.test(source)) return (name) => name === source;
  if (/^\*[\w.-]+$/u.test(source)) return (name) => name.endsWith(source.slice(1));
  const extensions = /^\*\.\{([\w-]+(?:,[\w-]+)+)\}$/u.exec(source);
  if (extensions) {
    const suffixes = extensions[1].split(",").map((ext) => `.${ext}`);
    return (name) => suffixes.some((suffix) => name.endsWith(suffix));
  }

  const chars = Array.from(source);
  const tokens: Array<Atom | Choice> = [];
  // Brace delimiters are marked only outside classes and escapes. Alternatives
  // remain local branches, never a Cartesian product of expanded patterns.
  let groupStart = -1;
  let commas: number[] = [];
  let depth = 0;
  let noMoreClasses = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === "\\") tokens.push(chars[++i] ?? "\\");
    else if (c === "[" && !noMoreClasses) {
      const parsed = readClass(chars, i);
      tokens.push(parsed?.atom ?? c);
      if (parsed) i = parsed.end;
      else noMoreClasses = true; // No unescaped closing bracket remains.
    } else if (c === "*") tokens.push(STAR);
    else if (c === "?") tokens.push(ANY);
    else if (c === "{") {
      groupStart = depth++ === 0 ? tokens.length : -1;
      commas = [];
      tokens.push(c);
    } else if (c === "," && groupStart >= 0) {
      commas.push(tokens.length);
      tokens.push(c);
    } else if (c === "}" && depth > 0 && --depth === 0 && groupStart >= 0 && commas.length) {
      const alternatives: Atom[][] = [];
      let from = groupStart + 1;
      for (const until of [...commas, tokens.length]) {
        alternatives.push(tokens.slice(from, until) as Atom[]);
        from = until + 1;
      }
      tokens.length = groupStart;
      tokens.push({ alternatives });
      groupStart = -1;
    } else {
      tokens.push(c);
      if (depth === 0) groupStart = -1;
    }
  }

  return (name) => {
    const input = Array.from(name);
    const advance = (positions: Set<number>, atom: Atom): Set<number> => {
      const next = new Set<number>();
      if (atom === STAR) {
        let first = input.length + 1;
        for (const pos of positions) first = Math.min(first, pos);
        for (let pos = first; pos <= input.length; pos++) next.add(pos);
      } else {
        for (const pos of positions) {
          if (pos < input.length && (typeof atom === "string" ? input[pos] === atom : atom(input[pos]))) next.add(pos + 1);
        }
      }
      return next;
    };
    let positions = new Set([0]);
    for (const token of tokens) {
      if (!positions.size) return false;
      if (typeof token !== "object") positions = advance(positions, token);
      else {
        const merged = new Set<number>();
        for (const alternative of token.alternatives) {
          const reached = alternative.reduce(advance, positions);
          for (const pos of reached) merged.add(pos);
        }
        positions = merged;
      }
    }
    return positions.has(input.length);
  };
}

function compile(pattern: string): Array<Component | null> {
  const hit = cache.get(pattern);
  if (hit) return hit;
  if (pattern.length > MAX_PATTERN_LENGTH) throw new RangeError(`File glob exceeds ${MAX_PATTERN_LENGTH} characters`);
  const parts = pattern.replace(/^\.\//u, "").split("/")
    .map((part) => part === "**" ? null : compileComponent(part));
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  cache.set(pattern, parts);
  return parts;
}

// States are indices of the next pattern component. A globstar can both stay
// active (consume one component) and advance without consuming anything.
function matches(names: string[], parts: Array<Component | null>, mode: MatchMode): boolean {
  let active = new Set([0]);
  for (let i = 0; ; i++) {
    // A zero-component trailing /** denotes the directory itself, not a file
    // with the same name. Files can still match when ** consumes their name.
    if (i < names.length || mode === "directory-or-ancestor" || mode === "descendant") {
      for (const state of active) if (parts[state] === null) active.add(state + 1);
    }
    if ((mode === "file-or-ancestor" || mode === "directory-or-ancestor") && active.has(parts.length)) return true;
    if (i === names.length) {
      if (mode !== "descendant") return active.has(parts.length);
      for (const state of active) if (state < parts.length) return true;
      return false;
    }
    const next = new Set<number>();
    for (const state of active) {
      const part = parts[state];
      if (part === null) {
        next.add(state);
        if (state + 1 === parts.length) next.add(state + 1);
      }
      else if (part?.(names[i])) next.add(state + 1);
    }
    if (!next.size) return false;
    active = next;
  }
}

export function matchesAnyGlob(relativePath: string, patterns: readonly string[], mode: MatchMode = "exact"): boolean {
  if (!patterns.length) return false;
  const normalized = sep === "/" ? relativePath : relativePath.replaceAll(sep, "/");
  const names = normalized ? normalized.split("/") : [];
  if (mode === "descendant" && names.at(-1) === "") names.pop();
  return patterns.some((pattern) => matches(names, compile(pattern), mode));
}
