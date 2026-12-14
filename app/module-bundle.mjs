import { readFileSync } from 'node:fs';
import { resolveStaticModuleFile } from './browser-assets.mjs';

// Keywords after which a '/' starts a regular expression literal rather than division.
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'yield', 'await', 'export', 'default',
]);
const REGEX_PREV_PUNCT = new Set(['=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>']);
const CTRL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const NODE_ONLY_IMPORTS = new Set(['./datasets.mjs', './dataset-inputs.mjs', 'node:worker_threads', 'node:fs']);

/**
 * Tokenize JS source into non-comment/non-whitespace tokens plus exact character
 * spans, accurately skipping strings, nested template literals, comments and
 * regex literals so module syntax rewriting never touches non-code text.
 */
function tokenize(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let braceDepth = 0, parenDepth = 0, bracketDepth = 0;
  const templateBraceStack = [];
  const parenCtrlStack = [];
  let prev = null;

  const canStartRegex = () => {
    if (!prev) return true;
    if (prev.kind === 'ident') return REGEX_PREV_KEYWORDS.has(prev.text);
    if (prev.kind === 'punct') {
      if (prev.text === ')') return prev.afterCtrl === true;
      if (prev.text === '++' || prev.text === '--' || prev.text === ']' || prev.text === '}') return false;
      return REGEX_PREV_PUNCT.has(prev.text[prev.text.length - 1]);
    }
    return false;
  };

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') { i++; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    const start = i;
    const depth = { brace: braceDepth, paren: parenDepth, bracket: bracketDepth };
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') i += 2;
        else i++;
      }
      i++;
      const tok = { kind: 'string', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    if (ch === '`') {
      i++;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i++; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          i += 2;
          templateBraceStack.push(braceDepth);
          braceDepth++;
          break;
        }
        i++;
      }
      const tok = { kind: 'template', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    if (ch === '}' && templateBraceStack.length && templateBraceStack[templateBraceStack.length - 1] === braceDepth - 1) {
      templateBraceStack.pop();
      braceDepth--;
      i++;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i++; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          i += 2;
          templateBraceStack.push(braceDepth);
          braceDepth++;
          break;
        }
        i++;
      }
      const tok = { kind: 'template', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    if (ch === '/' && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '[') { inClass = true; i++; continue; }
        if (source[i] === ']') { inClass = false; i++; continue; }
        if (source[i] === '/' && !inClass) { i++; break; }
        i++;
      }
      while (i < len && /[a-z]/i.test(source[i])) i++;
      const tok = { kind: 'regex', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    if (IDENT_START.test(ch)) {
      i++;
      while (i < len && IDENT_PART.test(source[i])) i++;
      const tok = { kind: 'ident', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    if (ch >= '0' && ch <= '9') {
      i++;
      while (i < len && /[0-9a-fA-FxXoObBn._eE]/.test(source[i])) {
        if ((source[i] === 'e' || source[i] === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) i += 2;
        else i++;
      }
      const tok = { kind: 'number', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    const two = source.slice(i, i + 2);
    if (two === '++' || two === '--' || two === '=>' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||' || two === '??' || two === '?.') {
      i += 2;
      const tok = { kind: 'punct', text: two, start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    i++;
    let afterCtrl = false;
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '(') {
      parenCtrlStack.push(prev?.kind === 'ident' && CTRL_KEYWORDS.has(prev.text));
      parenDepth++;
    } else if (ch === ')') {
      afterCtrl = parenCtrlStack.pop() === true;
      parenDepth--;
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    const tok = { kind: 'punct', text: ch, start, end: i, depth, afterCtrl };
    tokens.push(tok); prev = tok;
  }
  return tokens;
}

const isTopLevel = tok => tok.depth.brace === 0 && tok.depth.paren === 0 && tok.depth.bracket === 0;
const unquote = text => text.slice(1, -1);

function resolveRoute(specifier, fromRoute) {
  return new URL(specifier, `http://localhost${fromRoute}`).pathname;
}

/** Collect all bound identifier names in a var/let/const declarator list starting at tokens[idx]. */
function collectDeclNames(tokens, idx) {
  const names = [];
  const baseDepth = tokens[idx].depth;
  const atBase = tok => tok.depth.brace === baseDepth.brace && tok.depth.paren === baseDepth.paren && tok.depth.bracket === baseDepth.bracket;

  function readBinding(pos) {
    const t = tokens[pos];
    if (!t) return pos;
    if (t.kind === 'ident') {
      names.push(t.text);
      return pos + 1;
    }
    if (t.kind === 'punct' && t.text === '{') {
      pos++;
      while (pos < tokens.length && !(tokens[pos].kind === 'punct' && tokens[pos].text === '}')) {
        if (tokens[pos].kind === 'punct' && tokens[pos].text === '...') {
          pos++;
          if (tokens[pos]?.kind === 'ident') { names.push(tokens[pos].text); pos++; }
        } else {
          if (tokens[pos].kind === 'punct' && tokens[pos].text === '[') {
            const d = tokens[pos].depth.bracket;
            pos++;
            while (pos < tokens.length && !(tokens[pos].kind === 'punct' && tokens[pos].text === ']' && tokens[pos].depth.bracket === d + 1)) pos++;
            pos++;
          } else {
            const prop = tokens[pos];
            pos++;
            if (tokens[pos]?.kind === 'punct' && tokens[pos].text === ':') {
              pos++;
              pos = readBinding(pos);
            } else if (prop?.kind === 'ident') {
              names.push(prop.text);
            }
          }
          if (tokens[pos]?.kind === 'punct' && tokens[pos].text === '=') {
            const dBrace = tokens[pos].depth.brace, dParen = tokens[pos].depth.paren, dBracket = tokens[pos].depth.bracket;
            pos++;
            while (pos < tokens.length) {
              const cur = tokens[pos];
              if (cur.depth.brace === dBrace && cur.depth.paren === dParen && cur.depth.bracket === dBracket
                && cur.kind === 'punct' && (cur.text === ',' || cur.text === '}')) break;
              pos++;
            }
          }
        }
        if (tokens[pos]?.kind === 'punct' && tokens[pos].text === ',') pos++;
      }
      return pos + 1;
    }
    if (t.kind === 'punct' && t.text === '[') {
      pos++;
      while (pos < tokens.length && !(tokens[pos].kind === 'punct' && tokens[pos].text === ']')) {
        if (tokens[pos].kind === 'punct' && tokens[pos].text === ',') { pos++; continue; }
        if (tokens[pos].kind === 'punct' && tokens[pos].text === '...') pos++;
        pos = readBinding(pos);
        if (tokens[pos]?.kind === 'punct' && tokens[pos].text === '=') {
          const dBrace = tokens[pos].depth.brace, dParen = tokens[pos].depth.paren, dBracket = tokens[pos].depth.bracket;
          pos++;
          while (pos < tokens.length) {
            const cur = tokens[pos];
            if (cur.depth.brace === dBrace && cur.depth.paren === dParen && cur.depth.bracket === dBracket
              && cur.kind === 'punct' && (cur.text === ',' || cur.text === ']')) break;
            pos++;
          }
        }
        if (tokens[pos]?.kind === 'punct' && tokens[pos].text === ',') pos++;
      }
      return pos + 1;
    }
    return pos;
  }

  let i = idx;
  while (i < tokens.length) {
    i = readBinding(i);
    while (i < tokens.length) {
      const cur = tokens[i];
      if (atBase(cur)) {
        if (cur.kind === 'punct' && cur.text === ';') return names;
        if (cur.kind === 'punct' && cur.text === ',') { i++; break; }
        if (i > idx && cur.kind === 'ident' && ['import', 'export', 'const', 'let', 'var', 'function', 'class', 'async', 'if', 'for', 'while', 'return', 'try', 'switch'].includes(cur.text)) {
          const prev = tokens[i - 1];
          if (prev.kind !== 'punct' || [')', ']', '}'].includes(prev.text)) return names;
        }
      }
      i++;
    }
    if (i >= tokens.length || (atBase(tokens[i - 1]) && tokens[i - 1].kind === 'punct' && tokens[i - 1].text === ';')) break;
  }
  return names;
}

/** Parse `{ a, b as c }` starting at `{`. Returns { bindings: [[imported, local]], nextIdx }. */
function parseNamedList(tokens, idx) {
  const bindings = [];
  let i = idx + 1;
  while (i < tokens.length && !(tokens[i].kind === 'punct' && tokens[i].text === '}')) {
    const first = tokens[i++];
    let imported = first.kind === 'string' ? unquote(first.text) : first.text;
    let local = imported;
    if (tokens[i]?.kind === 'ident' && tokens[i].text === 'as') {
      i++;
      const second = tokens[i++];
      local = second.kind === 'string' ? unquote(second.text) : second.text;
    }
    bindings.push([imported, local]);
    if (tokens[i]?.kind === 'punct' && tokens[i].text === ',') i++;
  }
  return { bindings, nextIdx: i + 1 };
}

const reqExpr = target => `(__res[${JSON.stringify(target)}] ?? await __req(${JSON.stringify(target)}))`;

/**
 * Analyze one ES module once into static deps and an emitter that can produce
 * the transformed factory body once the complete bundled route set is known.
 */
function analyzeModule(source, route) {
  const tokens = tokenize(source);
  const edits = []; // { start, end, text? , dynTarget?, metaUrl? }
  const hoistedExports = [];
  const tailExports = [];
  const staticDeps = [];
  let reexportCounter = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    // Version root-relative stylesheet URLs injected dynamically by bundled web modules.
    if (tok.kind === 'string') {
      const value = unquote(tok.text);
      if (/^\/(?!\/|v\/|guest\/|assets\/)[a-zA-Z0-9._-]+\.css$/.test(value)) {
        edits.push({ start: tok.start, end: tok.end, cssRoute: value });
      }
      continue;
    }
    // import.meta.url -> accurate per-module URL inside the single bundle
    if (tok.kind === 'ident' && tok.text === 'import' && !(prev?.kind === 'punct' && prev.text === '.')
      && tokens[i + 1]?.kind === 'punct' && tokens[i + 1].text === '.'
      && tokens[i + 2]?.kind === 'ident' && tokens[i + 2].text === 'meta'
      && tokens[i + 3]?.kind === 'punct' && tokens[i + 3].text === '.'
      && tokens[i + 4]?.kind === 'ident' && tokens[i + 4].text === 'url') {
      edits.push({ start: tok.start, end: tokens[i + 4].end, metaUrl: true });
      i += 4;
      continue;
    }
    // Dynamic import('...') anywhere in code
    if (tok.kind === 'ident' && tok.text === 'import' && !(prev?.kind === 'punct' && prev.text === '.')
      && tokens[i + 1]?.kind === 'punct' && tokens[i + 1].text === '(') {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg?.kind === 'string' && close?.kind === 'punct' && close.text === ')') {
        const spec = unquote(arg.text);
        if (route === '/dataset-runtime.mjs' && NODE_ONLY_IMPORTS.has(spec)) {
          edits.push({ start: tok.start, end: close.end, text: `Promise.reject(new Error('Node-only module unavailable in browser bundle'))` });
        } else if (spec.startsWith('.')) {
          edits.push({ start: tok.start, end: close.end, argStart: arg.start, argEnd: arg.end, dynTarget: resolveRoute(spec, route) });
        }
      }
      continue;
    }
    if (!isTopLevel(tok) || (prev?.kind === 'punct' && prev.text === '.')) continue;

    // Top-level static import
    if (tok.kind === 'ident' && tok.text === 'import') {
      const next = tokens[i + 1];
      if (!next || (next.kind === 'punct' && (next.text === '(' || next.text === '.'))) continue;
      let j = i + 1;
      let defaultName = null, namespaceName = null, named = null;
      if (tokens[j]?.kind === 'string') {
        const target = resolveRoute(unquote(tokens[j].text), route);
        staticDeps.push(target);
        let end = tokens[j].end;
        if (tokens[j + 1]?.kind === 'punct' && tokens[j + 1].text === ';') { end = tokens[j + 1].end; j++; }
        edits.push({ start: tok.start, end, text: `${reqExpr(target)};` });
        i = j; continue;
      }
      if (tokens[j]?.kind === 'ident') {
        defaultName = tokens[j++].text;
        if (tokens[j]?.kind === 'punct' && tokens[j].text === ',') j++;
      }
      if (tokens[j]?.kind === 'punct' && tokens[j].text === '*') {
        j++;
        if (tokens[j]?.text !== 'as') throw new Error(`Unsupported import syntax in ${route}`);
        j++;
        namespaceName = tokens[j++].text;
      } else if (tokens[j]?.kind === 'punct' && tokens[j].text === '{') {
        const parsed = parseNamedList(tokens, j);
        named = parsed.bindings;
        j = parsed.nextIdx;
      }
      if (tokens[j]?.kind !== 'ident' || tokens[j].text !== 'from' || tokens[j + 1]?.kind !== 'string') {
        throw new Error(`Unsupported import statement in ${route} at offset ${tok.start}`);
      }
      const target = resolveRoute(unquote(tokens[j + 1].text), route);
      staticDeps.push(target);
      j += 2;
      let end = tokens[j - 1].end;
      if (tokens[j]?.kind === 'punct' && tokens[j].text === ';') { end = tokens[j].end; j++; }
      let text;
      if (namespaceName) text = `const ${namespaceName} = ${reqExpr(target)};`;
      else {
        const props = [];
        if (defaultName) props.push(`default: ${defaultName}`);
        if (named) for (const [imp, loc] of named) props.push(imp === loc ? imp : `${imp}: ${loc}`);
        text = `const { ${props.join(', ')} } = ${reqExpr(target)};`;
      }
      edits.push({ start: tok.start, end, text });
      i = j - 1; continue;
    }

    // Top-level static export
    if (tok.kind === 'ident' && tok.text === 'export') {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.kind === 'punct' && next.text === '{') {
        const parsed = parseNamedList(tokens, i + 1);
        let j = parsed.nextIdx;
        if (tokens[j]?.kind === 'ident' && tokens[j].text === 'from' && tokens[j + 1]?.kind === 'string') {
          const target = resolveRoute(unquote(tokens[j + 1].text), route);
          staticDeps.push(target);
          j += 2;
          let end = tokens[j - 1].end;
          if (tokens[j]?.kind === 'punct' && tokens[j].text === ';') { end = tokens[j].end; j++; }
          const tmp = `__re${reexportCounter++}`;
          const defs = parsed.bindings.map(([imp, expName]) => `__def(__exp, ${JSON.stringify(expName)}, () => ${tmp}[${JSON.stringify(imp)}]);`).join(' ');
          edits.push({ start: tok.start, end, text: `const ${tmp} = ${reqExpr(target)}; ${defs}` });
          i = j - 1; continue;
        }
        let end = tokens[j - 1].end;
        if (tokens[j]?.kind === 'punct' && tokens[j].text === ';') { end = tokens[j].end; j++; }
        const defs = parsed.bindings.map(([local, expName]) => `__def(__exp, ${JSON.stringify(expName)}, () => ${local});`).join(' ');
        edits.push({ start: tok.start, end, text: defs });
        i = j - 1; continue;
      }
      if (next.kind === 'punct' && next.text === '*') {
        let j = i + 2, alias = null;
        if (tokens[j]?.kind === 'ident' && tokens[j].text === 'as') { alias = tokens[j + 1].text; j += 2; }
        if (tokens[j]?.kind !== 'ident' || tokens[j].text !== 'from' || tokens[j + 1]?.kind !== 'string') {
          throw new Error(`Unsupported export * syntax in ${route}`);
        }
        const target = resolveRoute(unquote(tokens[j + 1].text), route);
        staticDeps.push(target);
        j += 2;
        let end = tokens[j - 1].end;
        if (tokens[j]?.kind === 'punct' && tokens[j].text === ';') { end = tokens[j].end; j++; }
        const tmp = `__re${reexportCounter++}`;
        const text = alias
          ? `const ${tmp} = ${reqExpr(target)}; __def(__exp, ${JSON.stringify(alias)}, () => ${tmp});`
          : `const ${tmp} = ${reqExpr(target)}; __reall(__exp, ${tmp});`;
        edits.push({ start: tok.start, end, text });
        i = j - 1; continue;
      }
      if (next.kind === 'ident' && next.text === 'default') {
        edits.push({ start: tok.start, end: next.end, text: 'const __default_export =' });
        tailExports.push(['default', '__default_export']);
        i += 1; continue;
      }
      if (next.kind === 'ident' && (next.text === 'function' || (next.text === 'async' && tokens[i + 2]?.kind === 'ident' && tokens[i + 2].text === 'function'))) {
        let j = next.text === 'async' ? i + 3 : i + 2;
        if (tokens[j]?.kind === 'punct' && tokens[j].text === '*') j++;
        const fnName = tokens[j]?.kind === 'ident' ? tokens[j].text : null;
        if (!fnName) throw new Error(`Unnamed export function in ${route}`);
        edits.push({ start: tok.start, end: next.start, text: '' });
        hoistedExports.push([fnName, fnName]);
        continue;
      }
      if (next.kind === 'ident' && next.text === 'class') {
        const clsName = tokens[i + 2]?.kind === 'ident' ? tokens[i + 2].text : null;
        if (!clsName) throw new Error(`Unnamed export class in ${route}`);
        edits.push({ start: tok.start, end: next.start, text: '' });
        tailExports.push([clsName, clsName]);
        continue;
      }
      if (next.kind === 'ident' && (next.text === 'const' || next.text === 'let' || next.text === 'var')) {
        const names = collectDeclNames(tokens, i + 2);
        if (!names.length) throw new Error(`Could not parse export ${next.text} in ${route} at offset ${tok.start}`);
        edits.push({ start: tok.start, end: next.start, text: '' });
        for (const name of names) tailExports.push([name, name]);
        continue;
      }
      throw new Error(`Unsupported export syntax in ${route} at offset ${tok.start}`);
    }
  }

  return {
    staticDeps,
    emit({ bundledRoutes, prefix }) {
      let out = '';
      let cursor = 0;
      const moduleUrlExpr = `new URL(${JSON.stringify(`${prefix}${route}`)}, import.meta.url).href`;
      for (const edit of edits) {
        if (edit.metaUrl) {
          out += source.slice(cursor, edit.start) + moduleUrlExpr;
          cursor = edit.end;
        } else if (edit.cssRoute) {
          out += source.slice(cursor, edit.start) + JSON.stringify(prefix ? `${prefix}${edit.cssRoute}` : edit.cssRoute);
          cursor = edit.end;
        } else if (edit.dynTarget) {
          if (bundledRoutes.has(edit.dynTarget)) {
            out += source.slice(cursor, edit.start) + `Promise.resolve(__res[${JSON.stringify(edit.dynTarget)}] ?? __req(${JSON.stringify(edit.dynTarget)}))`;
            cursor = edit.end;
          } else if (prefix) {
            out += source.slice(cursor, edit.argStart) + JSON.stringify(`${prefix}${edit.dynTarget}`);
            cursor = edit.argEnd;
          }
        } else {
          out += source.slice(cursor, edit.start) + edit.text;
          cursor = edit.end;
        }
      }
      out += source.slice(cursor);
      const prefixDefs = hoistedExports.map(([e, l]) => `__def(__exp, ${JSON.stringify(e)}, () => ${l});`).join('\n');
      const suffixDefs = tailExports.map(([e, l]) => `__def(__exp, ${JSON.stringify(e)}, () => ${l});`).join('\n');
      return `${prefixDefs ? `${prefixDefs}\n` : ''}${out}${suffixDefs ? `\n${suffixDefs}` : ''}`;
    },
  };
}

/**
 * Transform one ES module source into a bundle factory body.
 * Returns { body, staticDeps }.
 */
export function transformModuleForBundle(source, route, { bundledRoutes, prefix = '' }) {
  const analyzed = analyzeModule(source, route);
  return { body: analyzed.emit({ bundledRoutes, prefix }), staticDeps: analyzed.staticDeps };
}

/**
 * Bundle the static ES module graph rooted at entryRoute into a single ES module
 * string. Preserves per-module import.meta.url semantics when served at `${prefix}/app.mjs`.
 */
export function buildBrowserModuleBundle({ root, webRoot, entryRoute = '/main.mjs', prefix = '' }) {
  const analyzed = new Map();
  const queue = [entryRoute];
  while (queue.length && analyzed.size < 600) {
    const route = queue.shift();
    if (analyzed.has(route)) continue;
    const file = resolveStaticModuleFile(root, webRoot, route);
    if (!file) throw new Error(`Missing browser module in bundle graph: ${route}`);
    const source = readFileSync(file, 'utf8');
    const entry = analyzeModule(source, route);
    analyzed.set(route, entry);
    for (const dep of entry.staticDeps) if (!analyzed.has(dep)) queue.push(dep);
  }
  const bundledRoutes = new Set(analyzed.keys());

  const chunks = [
    `// Bundled browser module graph for ${entryRoute} (${bundledRoutes.size} modules).`,
    `const __mods = Object.create(null);`,
    `const __cache = Object.create(null);`,
    `const __res = Object.create(null);`,
    `const __def = (exp, key, get) => Object.defineProperty(exp, key, { enumerable: true, configurable: true, get });`,
    `const __reall = (exp, src) => { for (const k of Object.keys(src)) if (k !== 'default' && !(k in exp)) __def(exp, k, () => src[k]); };`,
    `function __req(id) {`,
    `  if (__res[id]) return Promise.resolve(__res[id]);`,
    `  if (__cache[id]) return __cache[id];`,
    `  const factory = __mods[id];`,
    `  if (!factory) throw new Error('Unknown bundled module: ' + id);`,
    `  const exp = Object.create(null);`,
    `  const ready = Promise.resolve(factory(exp)).then(() => { __res[id] = exp; return exp; });`,
    `  __cache[id] = ready;`,
    `  return ready;`,
    `}`,
  ];
  for (const [route, entry] of analyzed) {
    const body = entry.emit({ bundledRoutes, prefix });
    chunks.push(`__mods[${JSON.stringify(route)}] = async (__exp) => {\n${body}\n};`);
  }
  if (prefix) chunks.push(`globalThis[Symbol.for(${JSON.stringify(`rs3.bundle:${prefix}`)})] = __req;`);
  chunks.push(`await __req(${JSON.stringify(entryRoute)});`);
  return { source: chunks.join('\n'), routes: [...bundledRoutes] };
}
