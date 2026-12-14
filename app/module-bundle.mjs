import { readFileSync } from 'node:fs';
import { resolveStaticModuleFile } from './browser-assets.mjs';

// Keywords after which a '/' starts a regular expression literal rather than division.
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'yield', 'await', 'export', 'default',
]);
const REGEX_PREV_PUNCT = new Set(['=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>']);
const CTRL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const CLOSING = new Map([['(', ')'], ['[', ']'], ['{', '}']]);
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
  const delimiters = [];
  let prev = null;

  const canStartRegex = () => {
    if (!prev) return true;
    if (prev.kind === 'ident') return REGEX_PREV_KEYWORDS.has(prev.text);
    if (prev.kind === 'punct') {
      if (prev.text === ')') return prev.afterCtrl === true;
      if (prev.text === '...') return true;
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
      if (i >= len) throw new SyntaxError('Unterminated block comment');
      i += 2;
      continue;
    }
    const start = i;
    const depth = { brace: braceDepth, paren: parenDepth, bracket: bracketDepth };
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\n' || source[i] === '\r') throw new SyntaxError('Unterminated string');
        if (source.startsWith('\\\r\n', i)) { i += 3; continue; }
        if (source[i] === '\\') i += 2;
        else i++;
      }
      if (i >= len) throw new SyntaxError('Unterminated string');
      i++;
      const tok = { kind: 'string', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    const templateContinuation = ch === '}' && templateBraceStack.at(-1) === braceDepth - 1;
    if (ch === '`' || templateContinuation) {
      if (templateContinuation) { templateBraceStack.pop(); braceDepth--; }
      i++;
      while (i < len && source[i] !== '`' && !source.startsWith('${', i)) {
        i += source[i] === '\\' ? 2 : 1;
      }
      if (i >= len) throw new SyntaxError(`Unterminated template at ${start}`);
      if (source[i] === '`') i++;
      else { i += 2; templateBraceStack.push(braceDepth++); }
      const tok = { kind: 'template', text: source.slice(start, i), start, end: i, depth };
      tokens.push(tok); prev = tok; continue;
    }
    if (ch === '/' && canStartRegex()) {
      i++;
      let inClass = false, closed = false;
      while (i < len) {
        if (source[i] === '\n' || source[i] === '\r') break;
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '[') { inClass = true; i++; continue; }
        if (source[i] === ']') { inClass = false; i++; continue; }
        if (source[i] === '/' && !inClass) { i++; closed = true; break; }
        i++;
      }
      if (!closed) throw new SyntaxError('Unterminated regular expression at ' + start);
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
    if (source.startsWith('...', i)) {
      i += 3;
      const tok = { kind: 'punct', text: '...', start, end: i, depth };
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
    if (CLOSING.has(ch)) delimiters.push(CLOSING.get(ch));
    if (')]}'.includes(ch) && delimiters.pop() !== ch) throw new SyntaxError('Unmatched delimiter at ' + start);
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
  if (delimiters.length || templateBraceStack.length) throw new SyntaxError('Unclosed delimiter or template');
  return tokens;
}

const isTopLevel = tok => tok.depth.brace === 0 && tok.depth.paren === 0 && tok.depth.bracket === 0;
const unquote = text => text.slice(1, -1);

function resolveRoute(specifier, fromRoute) {
  if (!/^(?:\.\.?\/|\/(?!\/))/.test(specifier) || /[?#\\]/.test(specifier)) {
    throw new SyntaxError(`Unsupported module specifier ${specifier} in ${fromRoute}`);
  }
  return new URL(specifier, `http://localhost${fromRoute}`).pathname;
}

/** Collect all bound identifier names in a var/let/const declarator list starting at tokens[idx]. */
function collectDeclNames(tokens, idx, source) {
  const names = [];
  let i = idx;
  const at = text => tokens[i]?.text === text;
  function take(text) {
    if (!at(text)) throw new SyntaxError('Expected ' + text + ' in exported declaration at ' + (tokens[i]?.start ?? source.length));
    i++;
  }

  // Initializers can contain nested commas. Only separators at the original
  // depth belong to the declaration. At top level respect statement ASI.
  function skipExpression(close) {
    const start = i, depth = tokens[i]?.depth;
    while (i < tokens.length) {
      const token = tokens[i], prev = tokens[i - 1];
      if (token.depth.brace === depth.brace && token.depth.paren === depth.paren && token.depth.bracket === depth.bracket) {
        if (at(',') || at(close)) break;
        if (close === ';' && i > start && /[\r\n\u2028\u2029]/.test(source.slice(prev.end, token.start))
          && (prev.kind !== 'punct' || [')', ']', '}', '++', '--'].includes(prev.text))
          && !['await', 'new', 'typeof', 'void', 'delete', 'instanceof', 'in', 'function', 'class'].includes(prev.text)
          && (token.kind === 'ident' && !['in', 'instanceof'].includes(token.text)
            || ['string', 'number'].includes(token.kind) || at('++') || at('--'))) break;
      }
      i++;
    }
    if (i === start) throw new SyntaxError('Missing expression in exported declaration');
  }

  function readBinding() {
    if (tokens[i]?.kind === 'ident') { names.push(tokens[i++].text); return; }
    const object = at('{'), close = object ? '}' : ']';
    take(object ? '{' : '[');
    while (!at(close)) {
      if (!object && at(',')) { i++; continue; }
      if (at('...')) {
        i++;
        if (object && tokens[i]?.kind !== 'ident') throw new SyntaxError('Expected object rest identifier');
        readBinding();
        break;
      }
      if (!object) readBinding();
      else {
        const prop = tokens[i];
        if (at('[')) { i++; skipExpression(']'); take(']'); }
        else if (['ident', 'string', 'number'].includes(prop?.kind)) i++;
        else throw new SyntaxError('Invalid exported object binding');
        if (at(':')) { i++; readBinding(); }
        else if (prop.kind === 'ident') names.push(prop.text);
        else throw new SyntaxError('Expected property binding');
      }
      if (at('=')) { i++; skipExpression(close); }
      if (!at(close)) take(',');
    }
    take(close);
  }

  for (;;) {
    readBinding();
    if (at('=')) { i++; skipExpression(';'); }
    else if (tokens[idx - 1].text === 'const') throw new SyntaxError('Missing exported const initializer');
    if (!at(',')) return names;
    i++;
  }
}

function parseNamedList(tokens, idx) {
  const bindings = [];
  let i = idx + 1;
  function identifier() {
    if (tokens[i]?.kind !== 'ident') throw new SyntaxError('Unsupported named module binding at ' + (tokens[i]?.start ?? 'end'));
    return tokens[i++].text;
  }
  while (tokens[i]?.text !== '}') {
    const imported = identifier();
    let local = imported;
    if (tokens[i]?.text === 'as') { i++; local = identifier(); }
    bindings.push([imported, local]);
    if (tokens[i]?.text === '}') break;
    if (tokens[i]?.text !== ',') throw new SyntaxError('Expected comma in named module bindings');
    i++;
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
  const lazyDeps = [];
  const dependency = index => {
    if (['with', 'assert'].includes(tokens[index + 1]?.text)) throw new SyntaxError(`Unsupported import attributes in ${route}`);
    const target = resolveRoute(unquote(tokens[index].text), route);
    staticDeps.push(target);
    return target;
  };
  let reexportCounter = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev?.text === '.' || prev?.text === '?.') continue;
    // Version root-relative stylesheet URLs injected dynamically by bundled web modules.
    if (tok.kind === 'string') {
      const value = unquote(tok.text);
      if (/^\/(?!\/|v\/|guest\/|assets\/)[a-zA-Z0-9._-]+\.css$/.test(value)) {
        edits.push({ start: tok.start, end: tok.end, cssRoute: value });
      }
      continue;
    }
    // import.meta.url -> accurate per-module URL inside the single bundle
    if (tok.kind === 'ident' && tok.text === 'import'
      && tokens[i + 1]?.kind === 'punct' && tokens[i + 1].text === '.'
      && tokens[i + 2]?.kind === 'ident' && tokens[i + 2].text === 'meta'
      && tokens[i + 3]?.kind === 'punct' && tokens[i + 3].text === '.'
      && tokens[i + 4]?.kind === 'ident' && tokens[i + 4].text === 'url') {
      edits.push({ start: tok.start, end: tokens[i + 4].end, metaUrl: true });
      i += 4;
      continue;
    }
    // Dynamic import('...') anywhere in code
    if (tok.kind === 'ident' && tok.text === 'import'
      && tokens[i + 1]?.kind === 'punct' && tokens[i + 1].text === '(') {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg?.kind === 'string' && close?.kind === 'punct' && close.text === ')') {
        const spec = unquote(arg.text);
        if (route === '/dataset-runtime.mjs' && NODE_ONLY_IMPORTS.has(spec)) {
          edits.push({ start: tok.start, end: close.end, text: `Promise.reject(new Error('Node-only module unavailable in browser bundle'))` });
        } else {
          const dynTarget = resolveRoute(spec, route);
          // Keep Helper tools lazy, but resolve their imports in the same registry
          // as the picker so they share the initialized dataset provider.
          if (route === '/helper.mjs') lazyDeps.push(dynTarget);
          edits.push({ start: tok.start, end: close.end, argStart: arg.start, argEnd: arg.end, dynTarget });
        }
      } else if (!(route === '/dataset-runtime.mjs' && arg?.text === 'new' && close?.text === 'URL')
        && !(route === '/original-sync-loader.mjs' && arg?.text === 'originalSyncModule' && close?.text === ')')) {
        throw new SyntaxError(`Unsupported dynamic import in ${route} at offset ${tok.start}`);
      }
      continue;
    }
    if (tok.text === 'import' && tokens[i + 1]?.text === '.') throw new SyntaxError(`Unsupported import.meta in ${route}`);
    if (!isTopLevel(tok)) continue;

    // Top-level static import
    if (tok.kind === 'ident' && tok.text === 'import') {
      const next = tokens[i + 1];
      if (!next) throw new SyntaxError(`Incomplete import in ${route}`);
      let j = i + 1;
      let defaultName = null, namespaceName = null, named = null;
      if (tokens[j]?.kind === 'string') {
        const target = dependency(j);
        let end = tokens[j].end;
        if (tokens[j + 1]?.kind === 'punct' && tokens[j + 1].text === ';') { end = tokens[j + 1].end; j++; }
        edits.push({ start: tok.start, end, text: `${reqExpr(target)};` });
        i = j; continue;
      }
      if (tokens[j]?.kind === 'ident') {
        defaultName = tokens[j++].text;
        if (tokens[j]?.text === ',') {
          j++;
          if (!['*', '{'].includes(tokens[j]?.text)) throw new SyntaxError(`Expected import binding in ${route}`);
        } else if (tokens[j]?.text !== 'from') throw new SyntaxError(`Expected from in ${route}`);
      }
      if (tokens[j]?.kind === 'punct' && tokens[j].text === '*') {
        j++;
        if (tokens[j]?.text !== 'as' || tokens[j + 1]?.kind !== 'ident') throw new Error(`Unsupported import syntax in ${route}`);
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
      const target = dependency(j + 1);
      j += 2;
      let end = tokens[j - 1].end;
      if (tokens[j]?.kind === 'punct' && tokens[j].text === ';') { end = tokens[j].end; j++; }
      let text;
      if (namespaceName) {
        text = `const ${namespaceName} = ${reqExpr(target)};`;
        if (defaultName) text += ` const ${defaultName} = ${namespaceName}.default;`;
      } else {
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
      if (!next) throw new SyntaxError(`Incomplete export in ${route}`);
      if (next.kind === 'punct' && next.text === '{') {
        const parsed = parseNamedList(tokens, i + 1);
        let j = parsed.nextIdx;
        if (tokens[j]?.text === 'from') {
          if (tokens[j + 1]?.kind !== 'string') throw new SyntaxError(`Expected export specifier in ${route}`);
          const target = dependency(j + 1);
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
        if (tokens[j]?.text === 'as') {
          if (tokens[j + 1]?.kind !== 'ident') throw new SyntaxError(`Unsupported namespace export in ${route}`);
          alias = tokens[j + 1].text; j += 2;
        }
        if (tokens[j]?.kind !== 'ident' || tokens[j].text !== 'from' || tokens[j + 1]?.kind !== 'string') {
          throw new Error(`Unsupported export * syntax in ${route}`);
        }
        const target = dependency(j + 1);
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
        let j = i + 2;
        if (!tokens[j] || tokens[j].text === ';') throw new SyntaxError(`Missing default export in ${route}`);
        if (tokens[j].text === 'async' && tokens[j + 1]?.text === 'function') j++;
        if (tokens[j].text === 'function' || tokens[j].text === 'class') {
          const isFunction = tokens[j++].text === 'function';
          if (isFunction && tokens[j]?.text === '*') j++;
          if (tokens[j]?.kind === 'ident' && tokens[j].text !== 'extends') {
            // Retain the declaration, including its local name and hoisting.
            edits.push({ start: tok.start, end: next.end, text: '' });
            (isFunction ? hoistedExports : tailExports).push(['default', tokens[j].text]);
            i++; continue;
          }
        }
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
        const names = collectDeclNames(tokens, i + 2, source);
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
    lazyDeps,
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
  const visiting = new Set(), roots = new Set([entryRoute]);
  function visit(route) {
    // Async factories await their static imports. A cycle would wait forever.
    if (visiting.has(route)) throw new SyntaxError(`Unsupported circular static import of ${route}`);
    if (analyzed.has(route)) return;
    if (analyzed.size >= 600) throw new Error('Browser module graph exceeds bundle limit');
    const file = resolveStaticModuleFile(root, webRoot, route);
    if (!file) throw new Error(`Missing browser module in bundle graph: ${route}`);
    const source = readFileSync(file, 'utf8');
    let entry;
    try { entry = analyzeModule(source, route); }
    catch (error) { throw new SyntaxError(`Cannot bundle ${route}: ${error.message}`, { cause: error }); }
    analyzed.set(route, entry);
    visiting.add(route);
    for (const dep of entry.staticDeps) visit(dep);
    visiting.delete(route);
    for (const dep of entry.lazyDeps) roots.add(dep);
  }
  for (const route of roots) visit(route);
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
    `  const ready = factory(exp).then(() => { __res[id] = exp; return exp; },`,
    `    error => { delete __cache[id]; throw error; });`,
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
