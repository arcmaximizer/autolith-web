import net from 'node:net';
import { readFileSync } from 'node:fs';
import { parseSexp, writeSexp, kw, fields, getf, toJson, plistToJson, taggedToJson, messageTag } from '../lib/sexp.mjs';

const data = readFileSync(0);
const firstLen = data.readUInt32BE(0);
const endpoint = parseSexp(data.subarray(4, 4 + firstLen).toString('utf8'));
const host = getf(endpoint, 'host');
const port = getf(endpoint, 'port');

const socket = net.createConnection({ host, port });
let buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map();

function send(value) {
  const payload = Buffer.from(writeSexp(value), 'utf8');
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  socket.write(out);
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
    try { msg = parseSexp(payload); } catch (e) { console.error('parse error', e); continue; }
    const kind = messageTag(msg);
    if (kind === 'reply') {
      const id = getf(msg, 'id');
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        const err = getf(msg, 'error');
        if (err) entry.reject(new Error(`error for ${entry.method}: ${JSON.stringify(plistToJson(err, 1))}`));
        else entry.resolve(getf(msg, 'result'));
      }
    } else if (kind === 'event') {
      // ignore events for this probe
    }
  }
});

function show(label, value, max = 8000) {
  console.log('===' + label + '===');
  console.log(JSON.stringify(plistToJson(value), null, 2).slice(0, max));
}

socket.on('connect', async () => {
  try {
    const hello = await call('hello', [['versions', [2]], ['capabilities', [kw('approvals'), kw('debugger'), kw('transcript-sources')]]]);
    const scope = getf(hello, 'operation-scope');
    let counter = getf(hello, 'operation-counter') || 0;
    const channel = process.env.CHANNEL || 'J4u8YgT';
    counter++;
    const open = await call('open', [['operation-id', `${scope}:${counter}`], ['channel', channel]]);
    show('OPEN', open);
    const channelId = getf(open, 'channel-id');
    const incarnation = getf(open, 'incarnation');
    const subId = '1';
    const sub = await call('subscribe', [['channel-id', channelId], ['subscription-id', subId], ['incarnation', incarnation], ['watches-p', true], ['approves-p', true], ['topics', [kw('state'), kw('transcript'), kw('work-started'), kw('work-finished'), kw('detach'), kw('activities'), kw('judgments'), kw('interaction-opened'), kw('interaction-updated'), kw('interaction-settled')]]]);
    show('SUBSCRIBE', sub, 16000);
    show('STATE', await call('state', [['channel-id', channelId], ['subscription-id', subId]]), 12000);
    show('SETTINGS', await call('settings', [['channel-id', channelId], ['subscription-id', subId]]), 8000);
    show('MODELS', await call('models', [['channel-id', channelId], ['subscription-id', subId]]), 8000);
    show('OPERATIONS', await call('operations', [['channel-id', channelId], ['subscription-id', subId]]), 3000);
    show('FACTS', await call('facts', [['channel-id', channelId], ['subscription-id', subId], ['limit', 3]]), 4000);
    show('COMPLETE', await call('complete', [['channel-id', channelId], ['subscription-id', subId], ['kind', kw('mention')], ['query', '@']]), 3000);
    show('JOBS', await call('jobs', [['channel-id', channelId], ['subscription-id', subId], ['limit', 3]]), 3000);
    show('ONBOARDING', await call('onboarding-state', [['channel-id', channelId], ['subscription-id', subId]]), 3000);
    show('AUTH', await call('auth-providers', [['channel-id', channelId], ['subscription-id', subId]]), 3000);
    await new Promise((r) => setTimeout(r, 500));
  } catch (error) {
    console.error('probe failed:', error);
    process.exitCode = 1;
  } finally {
    socket.end();
    setTimeout(() => process.exit(), 150);
  }
});

socket.on('error', (error) => { console.error('socket error', error); process.exitCode = 1; });
