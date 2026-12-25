// S-expression reader and writer for the Autolith native client protocol.
//
// Protocol values use proper lists, keywords, strings, numbers, t and nil.
// Structured JSON-like values use (:object ("key" value) ...) and (:array ...).

export class Kw {
  constructor(name) {
    this.name = String(name).replace(/^:/, '').toLowerCase();
  }
  toString() {
    return ':' + this.name;
  }
}

export class Sym {
  constructor(name) {
    this.name = name;
  }
  toString() {
    return this.name;
  }
}

const keywordCache = new Map();
export function kw(name) {
  const key = String(name).replace(/^:/, '').toLowerCase();
  let value = keywordCache.get(key);
  if (!value) {
    value = new Kw(key);
    keywordCache.set(key, value);
  }
  return value;
}

export function isKw(value, name) {
  return value instanceof Kw && (name === undefined || value.name === String(name).toLowerCase());
}

export class ProtocolError extends Error {}

class Reader {
  constructor(text) {
    this.text = text;
    this.i = 0;
  }

  error(message) {
    throw new ProtocolError(`${message} at offset ${this.i}`);
  }

  skipSpace() {
    const s = this.text;
    while (this.i < s.length) {
      const c = s.charCodeAt(this.i);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.i++;
      else break;
    }
  }

  readOne() {
    this.skipSpace();
    if (this.i >= this.text.length) return undefined;
    const c = this.text[this.i];
    if (c === '(') return this.readList();
    if (c === ')') this.error('unexpected close paren');
    if (c === '"') return this.readString();
    return this.readToken();
  }

  readList() {
    this.i++; // (
    const items = [];
    while (true) {
      this.skipSpace();
      if (this.i >= this.text.length) this.error('unterminated list');
      if (this.text[this.i] === ')') {
        this.i++;
        return items;
      }
      items.push(this.readOne());
    }
  }

  readString() {
    this.i++; // "
    const s = this.text;
    let out = '';
    while (this.i < s.length) {
      const c = s[this.i++];
      if (c === '"') return out;
      if (c === '\\') {
        if (this.i >= s.length) this.error('unterminated escape');
        const e = s[this.i++];
        if (e === '"') out += '"';
        else if (e === '\\') out += '\\';
        else if (e === 'n') out += '\n';
        else if (e === 't') out += '\t';
        else if (e === 'r') out += '\r';
        else out += e;
      } else {
        out += c;
      }
    }
    this.error('unterminated string');
  }

  readToken() {
    const s = this.text;
    const start = this.i;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === '(' || c === ')' || c === '"' || c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
      this.i++;
    }
    if (this.i === start) this.error('empty token');
    return parseAtom(s.slice(start, this.i));
  }
}

function parseAtom(token) {
  if (token[0] === ':') return kw(token.slice(1));
  const lower = token.toLowerCase();
  if (lower === 'nil') return null;
  if (lower === 't') return true;
  if (/^[+-]?\d+$/.test(token)) {
    const n = Number(token);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^[+-]?(\d+\.\d*|\d*\.\d+)([eEsSfFdDlL][+-]?\d+)?$/.test(token)) {
    const n = Number(token.replace(/[sSfFdDlL]/, 'e'));
    if (Number.isFinite(n)) return n;
  }
  if (/^[+-]?\d+\/\d+$/.test(token)) {
    const [a, b] = token.split('/').map(Number);
    if (b !== 0) return { ratio: token, value: a / b };
  }
  return new Sym(token);
}

export function parseSexp(text) {
  const reader = new Reader(String(text));
  const values = [];
  while (true) {
    reader.skipSpace();
    if (reader.i >= reader.text.length) break;
    values.push(reader.readOne());
  }
  if (values.length !== 1) {
    throw new ProtocolError(`expected one form, got ${values.length}`);
  }
  return values[0];
}

export function parseSexpForms(text) {
  const reader = new Reader(String(text));
  const values = [];
  while (true) {
    reader.skipSpace();
    if (reader.i >= reader.text.length) break;
    values.push(reader.readOne());
  }
  return values;
}

function writeString(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

export function writeSexp(value) {
  if (value === null || value === undefined) return 'nil';
  if (value === true) return 't';
  if (value === false) return 'nil';
  if (value instanceof Kw) return ':' + value.name;
  if (value instanceof Sym) return value.name;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ProtocolError('non-finite number');
    return String(value);
  }
  if (typeof value === 'string') return writeString(value);
  if (Array.isArray(value)) return '(' + value.map(writeSexp).join(' ') + ')';
  if (typeof value === 'object') {
    const pairs = Object.entries(value).map(([k, v]) => ['(' + writeString(k) + ' ' + writeSexp(v) + ')']);
    return '(:object ' + pairs.map(p => p[0]).join(' ') + ')';
  }
  throw new ProtocolError('unsupported value: ' + typeof value);
}

// Encode a structured value for protocol fields that explicitly expect
// :object/:array/:null notation.
export function writeStructured(value) {
  if (value === null || value === undefined) return ':null';
  if (typeof value === 'boolean') return value ? 't' : 'nil';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return writeString(value);
  if (value instanceof Kw) return ':' + value.name;
  if (value instanceof Sym) return value.name;
  if (Array.isArray(value)) {
    return '(:array' + (value.length ? ' ' + value.map(writeStructured).join(' ') : '') + ')';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => '(' + writeString(k) + ' ' + writeStructured(v) + ')');
    return '(:object' + (entries.length ? ' ' + entries.join(' ') : '') + ')';
  }
  throw new ProtocolError('unsupported structured value');
}

// Helpers for reading property-list records returned by the server.
export function isPlist(value) {
  if (!Array.isArray(value) || value.length % 2 !== 0) return false;
  for (let i = 0; i < value.length; i += 2) {
    if (!(value[i] instanceof Kw)) return false;
  }
  return true;
}
export function getf(list, key, fallback = null) {
  if (!Array.isArray(list)) return fallback;
  const wanted = String(key).replace(/^:/, '').toLowerCase();
  for (let i = 0; i + 1 < list.length; i++) {
    if (list[i] instanceof Kw && list[i].name === wanted) return list[i + 1];
  }
  return fallback;
}

export function hasf(list, key) {
  if (!Array.isArray(list)) return false;
  const wanted = String(key).replace(/^:/, '').toLowerCase();
  for (let i = 0; i + 1 < list.length; i++) {
    if (list[i] instanceof Kw && list[i].name === wanted) return true;
  }
  return false;
}

export function plistEntries(list, start = 0) {
  const entries = [];
  if (!Array.isArray(list)) return entries;
  let i = start;
  if (i < list.length && !(list[i] instanceof Kw) && i + 1 < list.length) i++;
  for (; i + 1 < list.length; i += 2) {
    if (list[i] instanceof Kw) entries.push([list[i].name, list[i + 1]]);
    else break;
  }
  return entries;
}

export function messageTag(list) {
  return Array.isArray(list) && list[0] instanceof Kw ? list[0].name : null;
}

// Keys whose values are sequences even when every element is a keyword.
const SEQUENCE_KEYS = new Set([
  'permission-modes', 'options', 'topics', 'capabilities', 'methods',
  'interaction-types', 'domains', 'channels', 'tags', 'command-names',
  'aliases', 'names', 'recent-tools', 'lessons', 'uploads', 'forms',
  'entries', 'steps', 'records', 'streams', 'items', 'interactions',
  'activities', 'choices', 'actions', 'fields', 'ranges', 'links',
  'mentions', 'mentioned', 'premises', 'sources', 'tools', 'sections',
  'completions', 'jobs', 'modes', 'providers', 'levels', 'models',
  'walk', 'warnings', 'config', 'groups', 'rows', 'columns',
]);

function isPlistCandidate(list) {
  if (!Array.isArray(list) || list.length < 2 || list.length % 2 !== 0) return false;
  const seen = new Set();
  for (let i = 0; i < list.length; i += 2) {
    if (!(list[i] instanceof Kw)) return false;
    if (seen.has(list[i].name)) return false;
    seen.add(list[i].name);
  }
  return true;
}

// Convert a protocol value into nested plain JSON. Property lists become
// objects, ordinary lists become arrays, and structured (:object/:array) forms
// become their natural JSON counterparts. Keyword values keep a leading colon.
export function toPlain(value, keyHint = null) {
  if (value instanceof Kw) {
    if (value.name === 'null') return null;
    return ':' + value.name;
  }
  if (value instanceof Sym) return value.name;
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    if (value.length > 0 && isKw(value[0], 'object')) {
      const obj = {};
      for (let i = 1; i < value.length; i++) {
        const pair = value[i];
        if (Array.isArray(pair) && pair.length === 2) obj[String(pair[0])] = toPlain(pair[1]);
      }
      return obj;
    }
    if (value.length > 0 && isKw(value[0], 'array')) {
      return value.slice(1).map((item) => toPlain(item));
    }
    if (keyHint && SEQUENCE_KEYS.has(String(keyHint).replace(/^:/, '').toLowerCase())) {
      return value.map((item) => toPlain(item));
    }
    if (isPlistCandidate(value)) {
      const obj = {};
      for (let i = 0; i + 1 < value.length; i += 2) {
        const key = value[i].name;
        obj[key] = toPlain(value[i + 1], key);
      }
      return obj;
    }
    return value.map((item) => toPlain(item));
  }
  const obj = {};
  for (const [k, v] of Object.entries(value)) obj[k] = toPlain(v, k);
  return obj;
}

// Compatibility alias used by diagnostic tools.
export function toJson(value) {
  return toPlain(value);
}

// Convert a property-list frame into a plain object for JSON output. Pass
// start = 1 for tagged messages such as (:reply :id 2 :result ...).
export function plistToJson(list, start = 0) {
  const obj = {};
  if (!Array.isArray(list)) return obj;
  let i = start;
  if (i < list.length && !(list[i] instanceof Kw) && i + 1 < list.length) i++;
  for (; i + 1 < list.length; i += 2) {
    const key = list[i] instanceof Kw ? list[i].name : String(list[i]).replace(/^:/, '');
    obj[key] = toPlain(list[i + 1], key);
  }
  return obj;
}

// Convert a plist list value that is known to be a record, independent of
// key-hint heuristics.
export function recordToPlain(list) {
  const obj = {};
  if (!Array.isArray(list)) return obj;
  for (let i = 0; i + 1 < list.length; i += 2) {
    const key = list[i] instanceof Kw ? list[i].name : String(list[i]).replace(/^:/, '');
    obj[key] = toPlain(list[i + 1], key);
  }
  return obj;
}

export function taggedToJson(list) {
  if (!Array.isArray(list) || !(list[0] instanceof Kw)) return toPlain(list);
  return { tag: list[0].name, ...plistToJson(list, 1) };
}

// Build a property-list-like array from values, dropping undefined fields.
export function fields(pairs) {
  const out = [];
  for (const [key, value] of pairs) {
    if (value === undefined) continue;
    out.push(kw(key), value);
  }
  return out;
}
