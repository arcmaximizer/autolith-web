import net from 'node:net';
import { readFileSync } from 'node:fs';
import { parseSexp, writeSexp, kw, fields, getf, toPlain, plistToJson, messageTag } from '../lib/sexp.mjs';

const data = readFileSync(0);
const endpoint = parseSexp(data.subarray(4, 4 + data.readUInt32BE(0)).toString('utf8'));
const socket = net.createConnection({ host: getf(endpoint, 'host'), port: getf(endpoint, 'port') });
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
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    send([kw(method), kw('id'), id, ...fields(pairs)]);
  });
}
function plain(msg) { return plistToJson(msg, 1); }

socket.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32BE(0);
    if (buffer.length < 4 + length) return;
    const text = buffer.subarray(4, 4 + length).toString('utf8');
    buffer = buffer.subarray(4 + length);
    let msg;
    try { msg = parseSexp(text); } catch (e) { console.error('parse', e); continue; }
    if (messageTag(msg) === 'reply') {
      const entry = pending.get(getf(msg, 'id'));
      if (entry) {
        pending.delete(getf(msg, 'id'));
        const err = getf(msg, 'error');
        if (err) entry.reject(new Error(JSON.stringify(plain(err))));
        else entry.resolve(getf(msg, 'result'));
      }
    } else if (messageTag(msg) === 'event') {
      const ev = plain(msg);
      console.log('EVENT', ev.topic, ev.channel_id, JSON.stringify(ev.data).slice(0, 500));
    }
  }
});

socket.on('connect', async () => {
  try {
    const hello = await call('hello', [['versions', [2]], ['capabilities', [kw('approvals'), kw('debugger'), kw('transcript-sources')]]]);
    const scope = getf(hello, 'operation-scope');
    let counter = getf(hello, 'operation-counter') || 0;
    const channel = process.env.CHANNEL || 'J4u8YgT';
    counter++;
    const open = await call('open', [['operation-id', `${scope}:${counter}`], ['channel', channel]]);
    console.log('OPEN', JSON.stringify(plain(open)));
    const channelId = getf(open, 'channel-id');
    const incarnation = getf(open, 'incarnation');
    const subId = '99';
    const sub = await call('subscribe', [['channel-id', channelId], ['subscription-id', subId], ['incarnation', incarnation], ['watches-p', true], ['topics', [kw('state'), kw('transcript'), kw('work-started'), kw('work-finished'), kw('detach'), kw('activities'), kw('judgments'), kw('interaction-opened'), kw('interaction-updated'), kw('interaction-settled')]]]);
    const subObj = plain(sub);
    console.log('SUB KEYS', Object.keys(subObj));
    const snapRaw = getf(sub, 'snapshot');
    console.log('SNAP RAW TYPE', Array.isArray(snapRaw), snapRaw?.length);
    const snap = toPlain(snapRaw);
    console.log('SNAP KEYS', snap && typeof snap === 'object' ? Object.keys(snap) : snap);
    if (snap && typeof snap === 'object') {
      for (const k of Object.keys(snap)) {
        const v = snap[k];
        console.log('SNAP', k, Array.isArray(v) ? `array(${v.length})` : typeof v, JSON.stringify(v).slice(0, 800));
      }
    }
    console.log('SUB', JSON.stringify(subObj, null, 2).slice(0, 6000));
    await new Promise((r) => setTimeout(r, 300));
  } catch (e) { console.error('FAIL', e); }
  finally { socket.end(); setTimeout(() => process.exit(), 100); }
});
