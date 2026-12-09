/**
 * Formatter for mongosh commands. A small width-aware pretty printer (in the
 * style of Prettier): objects, arrays and argument lists stay on one line when
 * they fit, otherwise each entry goes on its own line; long cursor chains
 * (`find().sort().limit()`) put each call on its own line. Comments and blank
 * lines between commands are kept. The text is never evaluated.
 */

type TokenKind = 'word' | 'string' | 'comment' | 'punct';

interface Token {
  kind: TokenKind;
  text: string;
  /** Newlines between the previous token and this one. */
  newlines: number;
}

const PUNCT = new Set(['{', '}', '[', ']', '(', ')', ',', ':', ';', '.']);

/** Tokens after which a `/` starts a regular expression literal. */
const BEFORE_REGEX = new Set(['(', ',', ':', '[', '{', ';', '=', '!', '&', '|', '?']);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let newlines = 0;
  let index = 0;

  const push = (kind: TokenKind, end: number) => {
    tokens.push({ kind, text: text.slice(index, end), newlines });
    newlines = 0;
    index = end;
  };

  while (index < text.length) {
    const char = text[index];
    if (char === '\n') {
      newlines++;
      index++;
    } else if (/\s/.test(char)) {
      index++;
    } else if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      push('comment', end === -1 ? text.length : end);
    } else if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      push('comment', end === -1 ? text.length : end + 2);
    } else if (char === '"' || char === "'" || char === '`') {
      let end = index + 1;
      while (end < text.length && text[end] !== char) end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) throw new Error('Unterminated string.');
      push('string', end + 1);
    } else if (char === '/' && (tokens.length === 0 || BEFORE_REGEX.has(tokens[tokens.length - 1].text))) {
      // Regular expression literal: /…/flags.
      let end = index + 1;
      let inClass = false;
      while (end < text.length && (inClass || text[end] !== '/')) {
        if (text[end] === '\n') throw new Error('Unterminated regular expression.');
        if (text[end] === '\\') end++;
        else if (text[end] === '[') inClass = true;
        else if (text[end] === ']') inClass = false;
        end++;
      }
      end++;
      while (end < text.length && /[a-z]/i.test(text[end])) end++;
      push('string', end);
    } else if (PUNCT.has(char) && !(char === '.' && /\d/.test(text[index + 1] ?? '') && !/[\w$)\]]/.test(text[index - 1] ?? ''))) {
      push('punct', index + 1);
    } else {
      let end = index + 1;
      while (end < text.length && !/\s/.test(text[end]) && !PUNCT.has(text[end]) && !'"\'`'.includes(text[end])) {
        // A decimal point inside a number belongs to the number.
        if (text[end] === '/' && (text[end + 1] === '/' || text[end + 1] === '*')) break;
        end++;
        if (text[end] === '.' && /^-?\d+$/.test(text.slice(index, end)) && /\d/.test(text[end + 1] ?? '')) end++;
      }
      push('word', end);
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Syntax tree: sequences of atoms and bracket groups
// ---------------------------------------------------------------------------

type Node = { type: 'token'; token: Token } | Group;

interface Group {
  type: 'group';
  open: string;
  close: string;
  /** Entries between top-level commas; each is a sequence of nodes. */
  items: Node[][];
  /** Newlines before the opening bracket. */
  newlines: number;
}

const CLOSING: Record<string, string> = { '{': '}', '[': ']', '(': ')' };

function parse(tokens: Token[]): Node[] {
  let position = 0;

  const sequence = (close: string | null): Node[][] => {
    const items: Node[][] = [[]];
    while (position < tokens.length) {
      const token = tokens[position];
      if (token.kind === 'punct' && token.text === close) {
        position++;
        return items;
      }
      if (token.kind === 'punct' && (token.text === '}' || token.text === ']' || token.text === ')')) {
        throw new Error(`Unexpected "${token.text}".`);
      }
      position++;
      if (close && token.kind === 'punct' && token.text === ',') {
        items.push([]);
      } else if (token.kind === 'punct' && CLOSING[token.text]) {
        const inner = sequence(CLOSING[token.text]);
        items[items.length - 1].push({
          type: 'group',
          open: token.text,
          close: CLOSING[token.text],
          items: inner,
          newlines: token.newlines,
        });
      } else {
        items[items.length - 1].push({ type: 'token', token });
      }
    }
    if (close) throw new Error(`Missing "${close}".`);
    return items;
  };

  return sequence(null)[0];
}

// ---------------------------------------------------------------------------
// Documents and printer
// ---------------------------------------------------------------------------

type Doc =
  | string
  | Doc[]
  | { kind: 'line'; soft: boolean }
  | { kind: 'hard' }
  | { kind: 'indent'; contents: Doc }
  | { kind: 'group'; contents: Doc; broken: boolean };

const line: Doc = { kind: 'line', soft: false };
const softline: Doc = { kind: 'line', soft: true };
const hardline: Doc = { kind: 'hard' };
const indent = (contents: Doc): Doc => ({ kind: 'indent', contents });

function hasHard(doc: Doc): boolean {
  if (typeof doc === 'string') return false;
  if (Array.isArray(doc)) return doc.some(hasHard);
  if (doc.kind === 'hard') return true;
  if (doc.kind === 'indent' || doc.kind === 'group') return hasHard(doc.contents);
  return false;
}

/** A group breaks when it holds a hard line break (e.g. a line comment). */
const group = (contents: Doc): Doc => ({ kind: 'group', contents, broken: hasHard(contents) });

type Mode = 'flat' | 'break';
type Command = [indentation: number, mode: Mode, doc: Doc];

function fits(next: Command, rest: Command[], width: number): boolean {
  const stack: Command[] = [next];
  let restIndex = rest.length;
  while (width >= 0) {
    if (stack.length === 0) {
      // The text after the group up to its next line break must fit too.
      if (restIndex === 0) return true;
      stack.push(rest[--restIndex]);
      continue;
    }
    const [indentation, mode, doc] = stack.pop()!;
    if (typeof doc === 'string') width -= doc.length;
    else if (Array.isArray(doc)) for (let i = doc.length - 1; i >= 0; i--) stack.push([indentation, mode, doc[i]]);
    else if (doc.kind === 'indent') stack.push([indentation, mode, doc.contents]);
    else if (doc.kind === 'group') stack.push([indentation, doc.broken ? 'break' : mode, doc.contents]);
    else if (doc.kind === 'hard') return true;
    else if (mode === 'break') return true;
    else width -= doc.soft ? 0 : 1;
  }
  return false;
}

function print(doc: Doc, width: number, tab: string): string {
  const out: string[] = [];
  let column = 0;
  const stack: Command[] = [[0, 'break', doc]];
  while (stack.length > 0) {
    const [indentation, mode, current] = stack.pop()!;
    if (typeof current === 'string') {
      out.push(current);
      column += current.length;
    } else if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push([indentation, mode, current[i]]);
    } else if (current.kind === 'indent') {
      stack.push([indentation + 1, mode, current.contents]);
    } else if (current.kind === 'group') {
      const flat: Command = [indentation, 'flat', current.contents];
      stack.push(
        !current.broken && (mode === 'flat' || fits(flat, stack, width - column))
          ? flat
          : [indentation, 'break', current.contents],
      );
    } else if (current.kind === 'line' && mode === 'flat') {
      if (!current.soft) {
        out.push(' ');
        column++;
      }
    } else {
      // Trailing spaces are dropped before a line break.
      while (out.length > 0 && / +$/.test(out[out.length - 1])) {
        out[out.length - 1] = out[out.length - 1].replace(/ +$/, '');
        if (out[out.length - 1] === '') out.pop();
        else break;
      }
      const prefix = tab.repeat(indentation);
      out.push('\n' + prefix);
      column = prefix.length;
    }
  }
  return out.join('');
}

// ---------------------------------------------------------------------------
// Nodes → documents
// ---------------------------------------------------------------------------

// Not a type guard: a false result says nothing about the node's type.
const isToken = (node: Node | undefined, text?: string): boolean =>
  node?.type === 'token' && (text === undefined || node.token.text === text);

const isComment = (node: Node | undefined) => node?.type === 'token' && node.token.kind === 'comment';

const isLineComment = (node: Node) => node.type === 'token' && node.token.text.startsWith('//');

/** Whether a space separates two adjacent nodes. */
function spaced(previous: Node, next: Node): boolean {
  if (isToken(previous, '.') || isToken(next, '.')) return false;
  if (isToken(next, ':') || isToken(next, ';') || isToken(next, ',')) return false;
  if (isToken(previous, ':')) return true;
  // Calls and indexes: name(…), name[…], f()(…).
  if (next.type === 'group' && next.open !== '{' && !isComment(previous)) {
    return previous.type === 'token' && previous.token.kind === 'word' && /^(?:in|of|return|new|typeof)$/.test(previous.token.text);
  }
  if (isToken(previous, '!')) return false;
  return true;
}

/** Plain sequence: nodes joined by the spacing rules; a line comment forces a break. */
function sequenceDoc(nodes: Node[]): Doc {
  const parts: Doc[] = [];
  nodes.forEach((node, index) => {
    if (index > 0) {
      const previous = nodes[index - 1];
      if (isLineComment(previous)) parts.push(hardline);
      else if (spaced(previous, node)) parts.push(' ');
    }
    parts.push(node.type === 'group' ? groupDoc(node) : node.token.text);
  });
  return parts;
}

/** Entries without the empty one a trailing comma leaves. */
function entries(group: Group): Node[][] {
  const items = group.items;
  return items.length > 0 && items[items.length - 1].length === 0 ? items.slice(0, -1) : items;
}

function groupDoc(node: Group): Doc {
  const items = entries(node);
  if (items.length === 0) return node.open + node.close;

  // Hug a single object or array argument: find({ … }) instead of find(\n  { … }\n).
  if (node.open === '(' && items.length === 1 && items[0].length === 1 && items[0][0].type === 'group' && items[0][0].open !== '(') {
    return [node.open, groupDoc(items[0][0]), node.close];
  }

  const separator = node.open === '{' ? line : softline;
  const body: Doc[] = [];
  items.forEach((item, index) => {
    body.push(index === 0 ? separator : line);
    body.push(sequenceDoc(item));
    if (index < items.length - 1) body.push(',');
    // A line comment at the end of an entry ends the line.
    if (item.length > 0 && isLineComment(item[item.length - 1])) body.push(hardline);
  });
  return group([node.open, indent(body), separator, node.close]);
}

/**
 * A statement: `db.coll.find(…).sort(…).limit(…)` keeps the head up to the
 * first call together and moves each later call to its own line when the
 * whole statement does not fit.
 */
function statementDoc(nodes: Node[]): Doc {
  // Positions of the dots that start a call after a call: `…).name(`.
  const links: number[] = [];
  for (let i = 1; i + 2 < nodes.length; i++) {
    const previous = nodes[i - 1];
    if (isToken(nodes[i], '.') && previous.type === 'group' && previous.open === '(' && nodes[i + 1].type === 'token' && nodes[i + 2].type === 'group') {
      links.push(i);
    }
  }
  if (links.length < 2) return sequenceDoc(nodes);

  const parts: Doc[] = [sequenceDoc(nodes.slice(0, links[0]))];
  const calls: Doc[] = links.map((start, index) => [
    softline,
    sequenceDoc(nodes.slice(start, links[index + 1] ?? nodes.length)),
  ]);
  parts.push(indent(calls));
  return group(parts);
}

/** Splits the top level into statements at `;` and at line breaks between complete commands. */
function statements(nodes: Node[]): Array<{ nodes: Node[]; newlines: number }> {
  const result: Array<{ nodes: Node[]; newlines: number }> = [];
  let current: Node[] = [];
  const newlinesOf = (node: Node) => (node.type === 'group' ? node.newlines : node.token.newlines);

  const flush = () => {
    if (current.length > 0) result.push({ nodes: current, newlines: newlinesOf(current[0]) });
    current = [];
  };

  for (const node of nodes) {
    const previous = current[current.length - 1];
    const continues =
      previous &&
      (isToken(node, '.') ||
        isToken(previous, '.') ||
        isToken(previous, ':') ||
        node.type === 'group' && node.open === '(' ||
        newlinesOf(node) === 0);
    if (previous && (!continues || isComment(node) && newlinesOf(node) > 0 || isLineComment(previous))) flush();
    current.push(node);
    if (isToken(node, ';')) flush();
  }
  flush();
  return result;
}

export function formatMongo(text: string, tabWidth = 2, width = 80): string {
  const parts: Doc[] = [];
  statements(parse(tokenize(text))).forEach((statement, index) => {
    if (index > 0) parts.push(statement.newlines > 1 ? [hardline, hardline] : hardline);
    parts.push(statementDoc(statement.nodes));
  });
  return print(parts, width, ' '.repeat(tabWidth));
}
