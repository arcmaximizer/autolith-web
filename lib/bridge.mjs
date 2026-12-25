import net from 'node:net';
import { EventEmitter } from 'node:events';
import {
  parseSexp, writeSexp, kw, fields, getf, hasf, toPlain, plistToJson,
  messageTag, ProtocolError,
} from './sexp.mjs';

export function kname(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.startsWith(':') ? value.slice(1) : value;
  if (typeof value === 'object' && typeof value.name === 'string') return value.name;
  return String(value);
}

export class RequestError extends Error {
  constructor(method, detail) {
    const code = kname(detail?.code) || 'error';
    const message = detail?.message || `Request ${method} failed`;
    super(message);
    this.name = 'RequestError';
    this.method = method;
    this.code = code;
    this.details = detail?.details ?? null;
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

function frameBuffer(form) {
  const payload = Buffer.from(writeSexp(form), 'utf8');
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

export class WorldClient extends EventEmitter {
  constructor(endpoint) {
    super();
    this.endpoint = endpoint;
    this.host = getf(endpoint, 'host');
    this.port = getf(endpoint, 'port');
    this.expectedServerId = getf(endpoint, 'server-id');
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextRequestId = 1;
    this.nextSubscriptionId = 1;
    this.pending = new Map();
    this.subscriptions = new Map();
    this.operationScope = null;
    this.operationCounter = 0;
    this.hello = null;
    this.connected = false;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      let settled = false;
      socket.on('connect', async () => {
        this.connected = true;
        try {
          const helloRaw = await this.request('hello', [
            ['versions', [2]],
            ['capabilities', [kw('approvals'), kw('debugger'), kw('transcript-sources')]],
          ]);
          this.hello = toPlain(helloRaw);
          this.operationScope = getf(helloRaw, 'operation-scope');
          this.operationCounter = getf(helloRaw, 'operation-counter') || 0;
          const serverId = getf(helloRaw, 'server-id');
          if (this.expectedServerId && serverId && serverId !== this.expectedServerId) {
            throw new Error('World server identity changed.');
          }
          this.emit('connected', this.hello);
          if (!settled) { settled = true; resolve(this); }
        } catch (error) {
          if (!settled) { settled = true; reject(error); }
          socket.destroy();
        }
      });
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('error', (error) => {
        this.emit('error-event', error);
        if (!settled) { settled = true; reject(error); }
      });
      socket.on('close', () => {
        this.connected = false;
        for (const [, entry] of this.pending) {
          entry.reject(new Error('Connection to world server closed.'));
        }
        this.pending.clear();
        for (const [, route] of this.subscriptions) {
          route.closed = true;
          route.readyResolve?.();
        }
        this.emit('closed');
      });
    });
  }

  close() {
    this.closed = true;
    try { this.socket?.end(); } catch { /* ignore */ }
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (this.buffer.length < 4 + length) return;
      const text = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try {
        message = parseSexp(text);
      } catch (error) {
        this.emit('error-event', new ProtocolError(`Malformed server frame: ${error.message}`));
        continue;
      }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    const tag = messageTag(message);
    if (tag === 'reply') {
      const id = getf(message, 'id');
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (hasf(message, 'error')) {
        const error = toPlain(getf(message, 'error'));
        entry.reject(new RequestError(entry.method, error));
      } else {
        entry.resolve(getf(message, 'result'));
      }
    } else if (tag === 'event') {
      this.onEventMessage(message);
    }
  }

  onEventMessage(message) {
    const subRaw = getf(message, 'subscription-id');
    const subId = subRaw === null || subRaw === undefined ? null : String(subRaw);
    const topic = kname(getf(message, 'topic'));
    const dataRaw = hasf(message, 'data') ? getf(message, 'data') : null;
    const route = subId ? this.subscriptions.get(subId) : null;
    const event = {
      subscriptionId: subId,
      channelId: getf(message, 'channel-id') ?? null,
      epoch: getf(message, 'epoch') ?? null,
      cursor: getf(message, 'cursor') ?? null,
      topic,
      data: toPlain(dataRaw, 'data'),
      operationId: getf(message, 'operation-id') ?? null,
    };
    if (!route) {
      this.emit('unrouted-event', event);
      return;
    }
    if (event.epoch != null) route.lastEpoch = event.epoch;
    if (event.cursor != null) route.lastCursor = event.cursor;
    if (topic === 'subscription-ready') {
      route.ready = true;
      route.readyResolve?.();
    }
    if (topic === 'subscription-closed') {
      route.closed = true;
    }
    if (!route.replyReady) {
      route.queue.push(event);
      return;
    }
    this.deliver(route, event);
  }

  deliver(route, event) {
    try {
      route.onEvent?.(event);
    } catch (error) {
      this.emit('error-event', error);
    }
  }

  sendRaw(form) {
    if (!this.socket || !this.connected) throw new Error('Not connected to the world server.');
    this.socket.write(frameBuffer(form));
  }

  request(method, pairs = [], options = {}) {
    const id = this.nextRequestId++;
    const form = [kw(method), kw('id'), id, ...fields(pairs)];
    const timeout = options.timeout ?? 120000;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, timer: null };
      if (timeout > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            reject(new RequestError(method, { code: 'timeout', message: `Request ${method} timed out.` }));
          }
        }, timeout);
        entry.timer.unref?.();
      }
      const wrappedResolve = (value) => { if (entry.timer) clearTimeout(entry.timer); resolve(value); };
      const wrappedReject = (error) => { if (entry.timer) clearTimeout(entry.timer); reject(error); };
      this.pending.set(id, { ...entry, resolve: wrappedResolve, reject: wrappedReject });
      try {
        this.sendRaw(form);
      } catch (error) {
        this.pending.delete(id);
        wrappedReject(error);
      }
    });
  }

  nextOperationId() {
    if (!this.operationScope) throw new Error('Handshake has not completed.');
    this.operationCounter += 1;
    return `${this.operationScope}:${this.operationCounter}`;
  }

  mutate(method, pairs = [], options = {}) {
    const operationId = this.nextOperationId();
    return this.request(method, [['operation-id', operationId], ...pairs], options);
  }

  async subscribe(options) {
    const subId = String(this.nextSubscriptionId++);
    const route = {
      id: subId,
      kind: options.kind || 'channel',
      onEvent: options.onEvent || null,
      queue: [],
      replyReady: false,
      ready: false,
      closed: false,
      lastEpoch: options.epoch ?? null,
      lastCursor: options.cursor ?? null,
      readyResolve: null,
    };
    const readyPromise = new Promise((resolve) => { route.readyResolve = resolve; });
    this.subscriptions.set(subId, route);
    const pairs = [['subscription-id', subId], ['topics', options.topics]];
    if (options.channelId !== undefined && options.channelId !== null) pairs.push(['channel-id', options.channelId]);
    if (options.incarnation !== undefined && options.incarnation !== null) pairs.push(['incarnation', options.incarnation]);
    if (options.epoch !== undefined && options.epoch !== null) pairs.push(['epoch', options.epoch]);
    if (options.cursor !== undefined && options.cursor !== null) pairs.push(['cursor', options.cursor]);
    if (options.approvesP) pairs.push(['approves-p', true]);
    if (options.watchesP) pairs.push(['watches-p', true]);
    if (options.sourcesP) pairs.push(['sources-p', true]);
    let replyRaw;
    try {
      replyRaw = await this.request('subscribe', pairs, { timeout: options.timeout ?? 60000 });
    } catch (error) {
      this.subscriptions.delete(subId);
      throw error;
    }
    try {
      options.onReply?.(replyRaw, route);
    } catch (error) {
      this.emit('error-event', error);
    }
    route.replyReady = true;
    const queued = route.queue.splice(0);
    for (const event of queued) this.deliver(route, event);
    if (options.requireReady !== false) {
      await Promise.race([
        readyPromise,
        new Promise((resolve) => setTimeout(resolve, options.readyTimeout ?? 10000)),
      ]);
    }
    return { subscriptionId: subId, reply: replyRaw, route };
  }

  async unsubscribe(subId) {
    const route = this.subscriptions.get(String(subId));
    this.subscriptions.delete(String(subId));
    route && (route.closed = true);
    return this.request('unsubscribe', [['subscription-id', String(subId)]]).catch(() => null);
  }
}

export function cpLen(value) {
  return Array.from(String(value ?? '')).length;
}

export function cpSlice(value, start, end) {
  return Array.from(String(value ?? '')).slice(start, end).join('');
}

export function idKey(id) {
  return JSON.stringify(id);
}

function compareOrder(a, b) {
  const ao = Array.isArray(a?.order) ? a.order : [0, 0];
  const bo = Array.isArray(b?.order) ? b.order : [0, 0];
  for (let i = 0; i < Math.max(ao.length, bo.length); i++) {
    const av = Number(ao[i] ?? 0);
    const bv = Number(bo[i] ?? 0);
    if (av !== bv) return av - bv;
  }
  return 0;
}

export class ChannelSession {
  constructor(bridge, channelId, incarnation, openRequest = null) {
    this.bridge = bridge;
    this.channelId = channelId;
    this.incarnation = incarnation;
    this.openRequest = openRequest;
    this.subscriptionId = null;
    this.state = {};
    this.recordsMap = new Map();
    this.judgments = [];
    this.historyMoreP = false;
    this.historyNextCursor = null;
    this.historyThroughRecordSequence = null;
    this.epoch = null;
    this.cursor = null;
    this.ready = false;
    this.resyncing = false;
  }

  putRecord(rawRecord) {
    const record = Array.isArray(rawRecord) ? toPlain(rawRecord) : rawRecord;
    if (!record || record.id === undefined || record.id === null) return;
    record.key = idKey(record.id);
    record.kind = kname(record.kind) || 'notice';
    if (!record.data || typeof record.data !== 'object') record.data = {};
    this.recordsMap.set(record.key, record);
  }

  mergedRecords(records) {
    for (const record of records || []) this.putRecord(record);
  }

  mergeStreamRecords(streams) {
    if (!streams) return;
    const list = Array.isArray(streams) ? streams : [streams];
    for (const stream of list) {
      if (!stream || typeof stream !== 'object') continue;
      if (Array.isArray(stream.records)) this.mergedRecords(stream.records);
      else if (stream.id !== undefined && (stream.kind !== undefined || stream.data !== undefined)) this.putRecord(stream);
    }
  }

  applySubscribeReply(replyRaw) {
    const reply = toPlain(replyRaw);
    this.epoch = reply?.epoch ?? null;
    this.cursor = reply?.cursor ?? null;
    const snapshot = reply?.snapshot;
    if (snapshot && typeof snapshot === 'object') {
      if (snapshot.state && typeof snapshot.state === 'object') {
        this.state = { ...this.state, ...snapshot.state };
      }
      const history = snapshot.history;
      if (history && typeof history === 'object') {
        this.mergedRecords(history.records || []);
        this.historyMoreP = Boolean(history['more-p']);
        this.historyNextCursor = history['next-cursor'] ?? null;
        this.historyThroughRecordSequence = history['through-record-sequence'] ?? null;
      }
      this.mergeStreamRecords(snapshot.streams);
    }
    if (reply?.state && typeof reply.state === 'object') {
      this.state = { ...this.state, ...reply.state };
    }
    if (reply?.judgments !== undefined) {
      this.judgments = Array.isArray(reply.judgments) ? reply.judgments : [];
    } else if (Array.isArray(this.state.judgments)) {
      this.judgments = this.state.judgments;
    }
    if (Array.isArray(reply?.interactions)) {
      this.state.interactions = reply.interactions;
    }
    if (!Array.isArray(this.state.interactions)) {
      this.state.interactions = [];
    }
  }

  interactions() {
    if (!Array.isArray(this.state.interactions)) this.state.interactions = [];
    return this.state.interactions;
  }

  upsertInteraction(descriptor) {
    if (!descriptor || descriptor.id === undefined) return;
    const list = this.interactions();
    const id = String(descriptor.id);
    const index = list.findIndex((entry) => String(entry.id) === id);
    if (index >= 0) list[index] = descriptor;
    else list.push(descriptor);
  }

  settleInteraction(data) {
    if (!data || data.id === undefined) return;
    const id = String(data.id);
    const list = this.interactions();
    const index = list.findIndex((entry) => String(entry.id) === id);
    if (index < 0) return;
    const current = list[index];
    if (data.revision !== undefined && current.revision !== undefined && Number(data.revision) !== Number(current.revision)) {
      return;
    }
    const status = kname(data.status);
    const isRestart = kname(current.kind) === 'restart';
    if (status === 'accepted' && isRestart) {
      current['settled-status'] = status;
      list[index] = { ...current };
    } else {
      list.splice(index, 1);
    }
  }

  applyTranscriptData(data) {
    if (!data) return;
    const op = kname(data.op);
    if (op === 'insert') {
      this.mergedRecords(data.records || []);
    } else if (op === 'append') {
      const key = idKey(data.id);
      const record = this.recordsMap.get(key);
      if (!record || !record.data || typeof record.data !== 'object') {
        this.scheduleResync('append-record-missing');
        return;
      }
      const current = String(record.data.text ?? '');
      const start = Number.isFinite(Number(record.data.start)) ? Number(record.data.start) : 0;
      const offset = Number(data.offset);
      if (Number.isFinite(offset) && offset !== start + cpLen(current)) {
        this.scheduleResync('append-offset-mismatch');
        return;
      }
      let next = current + String(data.text ?? '');
      let nextStart = start;
      const retainFrom = Number(data['retain-from'] ?? 0);
      if (Number.isFinite(retainFrom) && retainFrom > nextStart) {
        const drop = Math.min(cpLen(next), retainFrom - nextStart);
        next = cpSlice(next, drop, cpLen(next));
        nextStart = retainFrom;
      }
      record.data = { ...record.data, text: next, start: nextStart, end: nextStart + cpLen(next) };
      this.recordsMap.set(key, record);
    } else if (op === 'replace') {
      for (const id of data['remove-ids'] || []) this.recordsMap.delete(idKey(id));
      this.mergedRecords(data.records || []);
    }
  }

  scheduleResync(reason) {
    if (this.resyncing) return;
    this.resyncing = true;
    this.bridge.emit('resync-needed', { channelId: this.channelId, reason });
    setTimeout(async () => {
      try {
        await this.bridge.resyncChannel(this.channelId);
      } catch (error) {
        this.bridge.emit('error-event', error);
      } finally {
        this.resyncing = false;
      }
    }, 0);
  }

  applyEvent(event) {
    const topic = event.topic;
    if (event.cursor != null) this.cursor = event.cursor;
    if (event.epoch != null) this.epoch = event.epoch;
    const data = event.data;
    let changed = true;
    switch (topic) {
      case 'state': {
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          this.state = { ...this.state, ...data };
          if (!Array.isArray(this.state.interactions)) this.state.interactions = [];
        }
        break;
      }
      case 'transcript': {
        this.applyTranscriptData(data);
        break;
      }
      case 'activities': {
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          if ('activities' in data) this.state.activities = data.activities;
          if ('live-job-count' in data) this.state['live-job-count'] = data['live-job-count'];
        }
        break;
      }
      case 'judgments': {
        this.judgments = Array.isArray(data) ? data : (data ? [data] : []);
        break;
      }
      case 'interaction-opened':
      case 'interaction-updated': {
        this.upsertInteraction(data);
        break;
      }
      case 'interaction-settled': {
        this.settleInteraction(data);
        break;
      }
      case 'subscription-ready': {
        this.ready = true;
        changed = false;
        break;
      }
      case 'subscription-closed': {
        changed = false;
        break;
      }
      default: {
        changed = false;
        break;
      }
    }
    if (changed) {
      this.bridge.broadcast({
        type: 'channel-event',
        channelId: this.channelId,
        topic,
        data,
        epoch: event.epoch,
        cursor: event.cursor,
        operationId: event.operationId ?? null,
      });
    }
  }

  snapshot() {
    const records = Array.from(this.recordsMap.values()).sort(compareOrder);
    return {
      channelId: this.channelId,
      incarnation: this.incarnation,
      subscriptionId: this.subscriptionId,
      state: this.state,
      records,
      judgments: this.judgments,
      history: {
        moreP: this.historyMoreP,
        nextCursor: this.historyNextCursor,
        throughRecordSequence: this.historyThroughRecordSequence,
      },
      epoch: this.epoch,
      cursor: this.cursor,
    };
  }

  async history(params = {}) {
    const pairs = [['channel-id', this.channelId]];
    if (params.before !== undefined && params.before !== null) pairs.push(['before', encodeProtocolValue(params.before)]);
    if (params.after !== undefined && params.after !== null) pairs.push(['after', encodeProtocolValue(params.after)]);
    if (params.throughRecordSequence !== undefined && params.throughRecordSequence !== null) {
      pairs.push(['through-record-sequence', params.throughRecordSequence]);
    }
    if (params.limit !== undefined && params.limit !== null) pairs.push(['limit', Number(params.limit)]);
    if (params.sourcesP) pairs.push(['sources-p', true]);
    const raw = await this.bridge.client.request('history', pairs);
    return toPlain(raw);
  }

  async sourceRead(params = {}) {
    const pairs = [
      ['channel-id', this.channelId],
      ['source-id', params.sourceId],
      ['record-cursor', encodeProtocolValue(params.recordCursor)],
    ];
    if (params.before !== undefined && params.before !== null) pairs.push(['before', params.before]);
    if (params.after !== undefined && params.after !== null) pairs.push(['after', params.after]);
    if (params.limit !== undefined && params.limit !== null) pairs.push(['limit', Number(params.limit)]);
    const raw = await this.bridge.client.request('source-read', pairs);
    return toPlain(raw);
  }
}

// Encode a plain JSON-ish value back into a protocol value. Strings that start
// with a colon become keywords so round-tripped values keep their type.
export function encodeProtocolValue(value, options = {}) {
  const keywordStrings = options.keywordStrings !== false;
  if (value === null || value === undefined) return options.structuredNull ? kw('null') : null;
  if (value === true) return true;
  if (value === false) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (keywordStrings && value.startsWith(':')) return kw(value.slice(1));
    return value;
  }
  if (Array.isArray(value)) {
    if (options.structuredCollections) {
      return [kw('array'), ...value.map((item) => encodeProtocolValue(item, { ...options, structuredCollections: true }))];
    }
    return value.map((item) => encodeProtocolValue(item, options));
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => [key, encodeProtocolValue(item, { ...options, structuredCollections: true })]);
    return [kw('object'), ...entries];
  }
  return value;
}

export function encodeStructuredValue(value) {
  if (value === null || value === undefined) return kw('null');
  if (value === true) return true;
  if (value === false) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return [kw('array'), ...value.map(encodeStructuredValue)];
  }
  if (typeof value === 'object') {
    return [kw('object'), ...Object.entries(value).map(([key, item]) => [key, encodeStructuredValue(item)])];
  }
  return value;
}

export function looksLikeLisp(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of trimmed) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth < 0) return false; }
  }
  return depth === 0 && !inString;
}
