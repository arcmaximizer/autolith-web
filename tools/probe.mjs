import net from 'node:net';
import { readFileSync } from 'node:fs';
import { parseSexp, writeSexp, kw, fields, getf, toJson, plistToJson, taggedToJson, messageTag } from '../lib/sexp.mjs';

function readEndpoint() {
  const data = readFileSync(0);
  if (data.length < 4) throw new Error('no endpoint frame on stdin');
  const length = data.readUInt32BE(0);
  const text = data.subarray(4, 4 + length).toString('utf8');
  return parseSexp(text);
}

function frame(value) {
  const payload = Buffer.from(writeSexp(value), 'utf8');
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

const endpoint = readEndpoint();
console.error('endpoint', JSON.stringify(plistToJson(endpoint)));
const host = getf(endpoint, 'host');
const port = getf(endpoint, 'port');
const serverId = getf(endpoint, 'server-id');
const version = getf(endpoint, 'version');

const socket = net.createConnection({ host, port });
let buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map();

function send(value) {
  socket.write(frame(value));
}

function call(method, pairs = []) {
  const id = nextId++;
  const body = [kw(method), kw('id'), id, ...fields(pairs)];
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    send(body);
  });
}

socket.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32BE(0);
    if (buffer.length < 4 + length) return;
    const payload = buffer.subarray(4, 4 + length).toString('utf8');
    buffer = buffer.subarray(4 + length);
    let msg;
    try {
      msg = parseSexp(payload);
    } catch (error) {
      console.error('parse error', error, payload.slice(0, 200));
      continue;
    }
    const kind = messageTag(msg);
    if (kind === 'reply') {
      const id = getf(msg, 'id');
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        const err = getf(msg, 'error');
        if (err) entry.reject(new Error(`error for ${entry.method}: ${JSON.stringify(plistToJson(err))}`));
        else entry.resolve(getf(msg, 'result'));
      }
    } else if (kind === 'event') {
      console.error('event:', JSON.stringify(taggedToJson(msg)).slice(0, 1200));
    }
  }
});

socket.on('connect', async () => {
  try {
    const hello = await call('hello', [['versions', [2]], ['capabilities', [kw('approvals'), kw('debugger'), kw('transcript-sources')]]]);
    console.error('hello:', JSON.stringify(plistToJson(hello), null, 2));
    const status = await call('status');
    console.log('STATUS', JSON.stringify(plistToJson(status), null, 2));
    const page = await call('catalogue', [['offset', 0], ['limit', 128], ['runtime-p', true], ['details-p', true]]);
    console.log('CATALOGUE', JSON.stringify(plistToJson(page), null, 2).slice(0, 12000));
    const records = getf(page, 'records') || [];
    if (records.length) {
      const id = getf(records[0], 'channel-id') || getf(records[0], 'id');
      console.log('first channel', id);
      const resolved = await call('resolve', [['channel-id', id]]).catch((e) => ({ err: e.message }));
      console.log('RESOLVE', JSON.stringify(plistToJson(resolved), null, 2));
      const history = await call('history', [['channel-id', id], ['limit', 5]]).catch((e) => ({ err: e.message }));
      console.log('HISTORY', JSON.stringify(plistToJson(history), null, 2).slice(0, 8000));
    }
    const operations = await call('operations').catch((e) => ({ err: e.message }));
    console.log('OPERATIONS', JSON.stringify(plistToJson(operations), null, 2).slice(0, 2000));
  } catch (error) {
    console.error('probe failed:', error);
    process.exitCode = 1;
  } finally {
    socket.end();
    setTimeout(() => process.exit(), 100);
  }
});

socket.on('error', (error) => {
  console.error('socket error', error);
  process.exitCode = 1;
});
