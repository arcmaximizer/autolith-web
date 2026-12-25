import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseSexp, kw, getf, toPlain, plistToJson,
} from './lib/sexp.mjs';
import {
  WorldClient, ChannelSession, RequestError, kname,
  encodeProtocolValue, encodeStructuredValue, looksLikeLisp,
} from './lib/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 192 * 1024 * 1024;

function parseArgs(argv) {
  const options = { port: 8787, host: '127.0.0.1', cert: null, key: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) options.port = Number(argv[++i]);
    else if (arg === '--host' && i + 1 < argv.length) options.host = argv[++i];
    else if (arg === '--cert' && i + 1 < argv.length) options.cert = argv[++i];
    else if (arg === '--key' && i + 1 < argv.length) options.key = argv[++i];
  }
  return options;
}

function readEndpointFrame() {
  const data = fs.readFileSync(0);
  if (!data || data.length < 4) {
    throw new Error('No world endpoint on standard input. Launch with: autolith client -- node server.mjs [options]');
  }
  const length = data.readUInt32BE(0);
  if (data.length < 4 + length) throw new Error('Incomplete endpoint frame on standard input.');
  const text = data.subarray(4, 4 + length).toString('utf8');
  return parseSexp(text);
}

function kebab(camel) {
  return camel.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
}

function pick(body, name, fallback = undefined) {
  if (!body || typeof body !== 'object') return fallback;
  if (body[name] !== undefined) return body[name];
  const camel = name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
  if (body[camel] !== undefined) return body[camel];
  return fallback;
}

function keywordValue(value) {
  if (value === undefined || value === null) return undefined;
  return kw(String(value).replace(/^:/, ''));
}

function parseArgumentsText(text) {
  try {
    const parsed = parseSexp('(' + String(text ?? '') + ')');
    return Array.isArray(parsed) ? parsed.map(protocolLiteral) : [];
  } catch (error) {
    throw new RequestError('invoke', { code: 'invalid-arguments', message: `Could not parse arguments: ${error.message}` });
  }
}

function protocolLiteral(value) {
  if (Array.isArray(value)) return value.map(protocolLiteral);
  if (value && typeof value === 'object' && value.constructor?.name === 'Sym') return value.name;
  return value;
}

class Bridge {
  constructor(endpoint) {
    this.endpoint = endpoint;
    this.client = new WorldClient(endpoint);
    this.sessions = new Map();
    this.sseClients = new Set();
    this.worldSubscription = null;
    this.lastCatalogue = null;
    this.client.on('error-event', (error) => {
      console.error('[world]', error.message);
      this.broadcast({ type: 'error', error: { message: error.message } });
    });
    this.client.on('closed', () => {
      this.broadcast({ type: 'connection', status: 'closed' });
    });
    this.client.on('connected', (hello) => {
      this.broadcast({ type: 'connection', status: 'connected', server: hello });
    });
  }

  broadcast(object) {
    const payload = `data: ${JSON.stringify(object)}\n\n`;
    for (const res of Array.from(this.sseClients)) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  async start() {
    await this.client.connect();
    await this.subscribeWorld();
  }

  async subscribeWorld() {
    const topics = [kw('world-changed'), kw('open-progress')];
    try {
      this.worldSubscription = await this.client.subscribe({
        kind: 'world',
        topics,
        requireReady: false,
        readyTimeout: 3000,
        onEvent: (event) => this.onWorldEvent(event),
      });
    } catch (error) {
      if (error instanceof RequestError && error.code === 'invalid-arguments') {
        this.worldSubscription = await this.client.subscribe({
          kind: 'world',
          topics: [kw('world-changed')],
          requireReady: false,
          readyTimeout: 3000,
          onEvent: (event) => this.onWorldEvent(event),
        });
      } else {
        throw error;
      }
    }
  }

  onWorldEvent(event) {
    if (event.topic === 'world-changed') {
      this.broadcast({ type: 'world-change', data: event.data });
    } else if (event.topic === 'open-progress') {
      this.broadcast({ type: 'open-progress', data: event.data, operationId: event.operationId });
    } else if (event.topic === 'subscription-ready') {
      // no-op
    } else {
      this.broadcast({ type: 'world-event', topic: event.topic, data: event.data });
    }
  }

  async getCatalogue(options = {}) {
    const runtime = options.runtime !== undefined ? options.runtime : true;
    const details = options.details !== undefined ? options.details : true;
    let records = [];
    let revision = null;
    let topology = null;
    let kind = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      records = [];
      revision = null;
      topology = null;
      kind = null;
      let offset = 0;
      let stale = false;
      while (true) {
        const pairs = [['offset', offset], ['limit', 128]];
        if (runtime) pairs.push(['runtime-p', true]);
        if (details) pairs.push(['details-p', true]);
        if (revision !== null) pairs.push(['revision', revision]);
        if (topology !== null) pairs.push(['topology-revision', topology]);
        const raw = await this.client.request('catalogue', pairs);
        const page = toPlain(raw, 'catalogue');
        if (page['stale-p']) { stale = true; break; }
        if (kind === null) kind = kname(page.kind);
        revision = page.revision ?? revision;
        topology = page['topology-revision'] ?? topology;
        if (Array.isArray(page.records)) records.push(...page.records);
        offset = page['next-offset'];
        if (offset === null || offset === undefined) break;
      }
      if (!stale) {
        const result = { kind, revision, topologyRevision: topology, records };
        this.lastCatalogue = result;
        return result;
      }
    }
    throw new RequestError('catalogue', { code: 'busy', message: 'The catalogue changed repeatedly while paging.' });
  }

  async openChannel(params = {}) {
    const force = Boolean(params.force);
    const pairs = [];
    const channel = pick(params, 'channel');
    const directory = pick(params, 'directory');
    const permissionMode = pick(params, 'permission-mode') ?? pick(params, 'permissionMode');
    const launch = pick(params, 'launch');
    const newP = pick(params, 'new-p') ?? pick(params, 'newP');
    const inboxP = pick(params, 'inbox-p') ?? pick(params, 'inboxP');
    const latestP = pick(params, 'latest-p') ?? pick(params, 'latestP');
    const switchP = pick(params, 'switch-p') ?? pick(params, 'switchP');
    const mcpServers = pick(params, 'mcp-servers') ?? pick(params, 'mcpServers');
    if (channel !== undefined && channel !== null && channel !== '') pairs.push(['channel', String(channel)]);
    if (directory !== undefined && directory !== null && directory !== '') pairs.push(['directory', String(directory)]);
    if (permissionMode !== undefined && permissionMode !== null && permissionMode !== '') {
      pairs.push(['permission-mode', keywordValue(permissionMode)]);
    }
    if (launch !== undefined && launch !== null) pairs.push(['launch', encodeProtocolValue(launch, { keywordStrings: true, structuredCollections: true })]);
    if (mcpServers !== undefined && mcpServers !== null) pairs.push(['mcp-servers', encodeStructuredValue(mcpServers)]);
    if (newP) pairs.push(['new-p', true]);
    if (inboxP) pairs.push(['inbox-p', true]);
    if (latestP) pairs.push(['latest-p', true]);
    if (switchP) pairs.push(['switch-p', true]);
    const rawOpen = await this.client.mutate('open', pairs, { timeout: 900000 });
    const open = toPlain(rawOpen);
    const channelId = open?.['channel-id'];
    const incarnation = open?.incarnation;
    if (!channelId || !incarnation) {
      throw new RequestError('open', { code: 'unavailable', message: 'The server returned no channel identity.' });
    }
    const existing = this.sessions.get(channelId);
    if (!force && existing && existing.incarnation === incarnation && this.client.subscriptions.has(existing.subscriptionId)) {
      return existing;
    }
    if (existing) {
      if (existing.subscriptionId) await this.client.unsubscribe(existing.subscriptionId);
      this.sessions.delete(channelId);
    }
    const session = new ChannelSession(this, channelId, incarnation, {
      channel, directory, permissionMode, launch, newP, inboxP, latestP, switchP, mcpServers,
    });
    this.sessions.set(channelId, session);
    try {
      const subscription = await this.client.subscribe({
        kind: 'channel',
        channelId,
        incarnation,
        approvesP: true,
        watchesP: false,
        sourcesP: true,
        topics: [
          kw('state'), kw('transcript'), kw('work-started'), kw('work-finished'),
          kw('detach'), kw('activities'), kw('judgments'), kw('interaction-opened'),
          kw('interaction-updated'), kw('interaction-settled'),
        ],
        requireReady: true,
        readyTimeout: 30000,
        onReply: (replyRaw) => session.applySubscribeReply(replyRaw),
        onEvent: (event) => session.applyEvent(event),
      });
      session.subscriptionId = subscription.subscriptionId;
      session.ready = true;
    } catch (error) {
      this.sessions.delete(channelId);
      throw error;
    }
    this.broadcast({ type: 'channel-opened', channelId, snapshot: session.snapshot() });
    return session;
  }

  async resyncChannel(channelId) {
    const session = this.sessions.get(channelId);
    if (!session) return;
    await this.openChannel({ channel: channelId, force: true });
  }

  async ensureSession(channelId) {
    let session = this.sessions.get(channelId);
    if (!session) {
      session = await this.openChannel({ channel: channelId });
    }
    return session;
  }

  async channelOperation(channelId, op, body = {}) {
    const session = await this.ensureSession(channelId);
    const base = [['channel-id', channelId], ['subscription-id', session.subscriptionId]];
    const read = async (method, extra = []) => toPlain(await this.client.request(method, [...base, ...extra]));
    const mutate = async (method, extra = [], options = {}) => toPlain(await this.client.mutate(method, [...base, ...extra], options));

    switch (op) {
      case 'state': return read('state');
      case 'settings': return read('settings');
      case 'models': return read('models');
      case 'interaction-detail': {
        const extra = [
          ['interaction-id', pick(body, 'interaction-id', pick(body, 'interactionId', body.interactionId))],
          ['revision', Number(pick(body, 'revision'))],
        ];
        for (const [name, key] of [['offset', 'offset'], ['limit', 'limit'], ['field-index', 'fieldIndex'], ['entry-only-p', 'entryOnly']]) {
          const value = pick(body, name) ?? pick(body, key);
          if (value !== undefined && value !== null) extra.push([name, name === 'entry-only-p' ? Boolean(value) : Number(value)]);
        }
        return read('interaction-detail', extra);
      }
      case 'facts': {
        const extra = [];
        const scope = pick(body, 'scope');
        if (scope !== undefined && scope !== null && scope !== '') extra.push(['scope', keywordValue(scope)]);
        const query = pick(body, 'query');
        if (query !== undefined && query !== null) extra.push(['query', String(query)]);
        const offset = pick(body, 'offset');
        if (offset !== undefined && offset !== null) extra.push(['offset', Number(offset)]);
        const limit = pick(body, 'limit');
        if (limit !== undefined && limit !== null) extra.push(['limit', Number(limit)]);
        return read('facts', extra);
      }
      case 'fact-get': return read('fact-get', [['fact-id', pick(body, 'fact-id') ?? pick(body, 'factId') ?? body.id]]);
      case 'fact-save': {
        const extra = [];
        const factId = pick(body, 'fact-id') ?? pick(body, 'factId');
        if (factId) extra.push(['fact-id', String(factId)]);
        const revision = pick(body, 'revision');
        if (revision !== undefined && revision !== null) extra.push(['revision', String(revision)]);
        const scope = pick(body, 'scope');
        if (scope !== undefined && scope !== null && scope !== '') extra.push(['scope', keywordValue(scope)]);
        const title = pick(body, 'title');
        if (title !== undefined && title !== null) extra.push(['title', String(title)]);
        const tags = pick(body, 'tags');
        if (tags !== undefined && tags !== null) extra.push(['tags', Array.isArray(tags) ? tags.map(String) : String(tags).split(',').map((tag) => tag.trim()).filter(Boolean)]);
        const content = pick(body, 'content');
        if (content !== undefined && content !== null) extra.push(['content', String(content)]);
        return mutate('fact-save', extra);
      }
      case 'fact-forget': {
        const extra = [
          ['fact-id', pick(body, 'fact-id') ?? pick(body, 'factId')],
          ['revision', String(pick(body, 'revision') ?? '')],
        ];
        return mutate('fact-forget', extra);
      }
      case 'set-setting': {
        const name = pick(body, 'name');
        let value = pick(body, 'value');
        let type = pick(body, 'type');
        let options = pick(body, 'options');
        if (!type) {
          try {
            const settings = await read('settings');
            const row = (settings.items || []).find((item) => item.name === name);
            type = row?.type;
            options = row?.options ?? options;
          } catch { /* use the supplied value */ }
        }
        let encoded = value;
        if (typeof value === 'boolean') encoded = value;
        else if (type === 'number' || type === 'integer') encoded = Number(value);
        else if (type === 'choice' && Array.isArray(options)) {
          const raw = String(value ?? '');
          const match = options.find((option) => String(option) === raw || kname(option) === kname(raw));
          if (match !== undefined) encoded = typeof match === 'string' && match.startsWith(':') ? kw(match.slice(1)) : match;
          else encoded = raw.startsWith(':') ? kw(raw.slice(1)) : raw;
        } else if (Array.isArray(value)) encoded = encodeProtocolValue(value, { keywordStrings: true, structuredCollections: true });
        else if (value && typeof value === 'object') encoded = encodeStructuredValue(value);
        else if (typeof value === 'string' && value.startsWith(':') && type !== 'string' && type !== 'pathname') encoded = kw(value.slice(1));
        const extra = [['name', String(name)], ['value', encoded]];
        const revision = pick(body, 'revision');
        if (revision !== undefined && revision !== null) extra.push(['revision', String(revision)]);
        return mutate('set-setting', extra);
      }
      case 'operations': return read('operations');
      case 'complete': {
        const extra = [['kind', keywordValue(pick(body, 'kind'))], ['query', String(pick(body, 'query') ?? '')]];
        const limit = pick(body, 'limit');
        if (limit !== undefined && limit !== null) extra.push(['limit', Number(limit)]);
        return read('complete', extra);
      }
      case 'invoke': {
        const extra = [];
        const operation = pick(body, 'operation');
        const input = pick(body, 'input');
        const argsValue = pick(body, 'arguments');
        const argsText = pick(body, 'arguments-text') ?? pick(body, 'argumentsText');
        if (input !== undefined && input !== null && input !== '') extra.push(['input', String(input)]);
        if (operation !== undefined && operation !== null && operation !== '') extra.push(['operation', String(operation)]);
        if (argsText !== undefined && argsText !== null && argsText !== '') {
          extra.push(['arguments', parseArgumentsText(argsText)]);
        } else if (argsValue !== undefined) {
          const kind = kname(pick(body, 'kind'));
          let args = argsValue;
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { args = [args]; }
          }
          if (args && !Array.isArray(args) && typeof args === 'object') {
            if (kind === 'tool') {
              const flat = [];
              for (const [key, value] of Object.entries(args)) flat.push(key, encodeStructuredValue(value));
              extra.push(['arguments', flat]);
            } else {
              extra.push(['arguments', Object.entries(args).flatMap(([key, value]) => [key, encodeProtocolValue(value, { keywordStrings: true, structuredCollections: true })])]);
            }
          } else if (Array.isArray(args)) {
            const encoded = kind === 'tool'
              ? args.map((value, index) => (index % 2 === 0 ? String(value) : encodeStructuredValue(value)))
              : args.map((value) => encodeProtocolValue(value, { keywordStrings: true, structuredCollections: true }));
            extra.push(['arguments', encoded]);
          } else {
            extra.push(['arguments', encodeProtocolValue(args, { keywordStrings: true, structuredCollections: true })]);
          }
        }
        return mutate('invoke', extra);
      }
      case 'jobs': {
        const extra = [];
        for (const name of ['cursor', 'limit']) {
          const value = pick(body, name);
          if (value !== undefined && value !== null) extra.push([name, Number(value)]);
        }
        return read('jobs', extra);
      }
      case 'job': return read('job', [['job-id', pick(body, 'job-id') ?? pick(body, 'jobId')]]);
      case 'job-transcript': {
        const extra = [['job-id', pick(body, 'job-id') ?? pick(body, 'jobId')]];
        const output = pick(body, 'output');
        if (output !== undefined && output !== null) extra.push(['output', keywordValue(output)]);
        for (const name of ['offset', 'before', 'limit']) {
          const value = pick(body, name);
          if (value !== undefined && value !== null) extra.push([name, Number(value)]);
        }
        return read('job-transcript', extra);
      }
      case 'job-cancel': return mutate('job-cancel', [['job-id', pick(body, 'job-id') ?? pick(body, 'jobId')]]);
      case 'resource': {
        const extra = [['uri', String(pick(body, 'uri') ?? '')]];
        for (const [name, key] of [['start-line', 'startLine'], ['line-count', 'lineCount'], ['byte-offset', 'byteOffset'], ['byte-count', 'byteCount']]) {
          const value = pick(body, name) ?? pick(body, key);
          if (value !== undefined && value !== null) extra.push([name, Number(value)]);
        }
        const revision = pick(body, 'revision');
        if (revision !== undefined && revision !== null) extra.push(['revision', String(revision)]);
        return read('resource', extra);
      }
      case 'upload': {
        const name = pick(body, 'name') ?? 'image';
        const mime = pick(body, 'mime') ?? null;
        const base64 = pick(body, 'content') ?? pick(body, 'base64') ?? '';
        const bytes = Buffer.from(String(base64), 'base64');
        if (!bytes.length) throw new RequestError('upload', { code: 'invalid-arguments', message: 'The upload content is empty.' });
        const chunkSize = 2 * 1024 * 1024;
        let resourceId = null;
        let offset = 0;
        let last = null;
        for (let pos = 0; pos < bytes.length; pos += chunkSize) {
          const chunk = bytes.subarray(pos, Math.min(bytes.length, pos + chunkSize));
          const more = pos + chunk.length < bytes.length;
          const extra = [['content', chunk.toString('base64')]];
          if (pos === 0) {
            extra.push(['name', String(name)]);
            if (mime) extra.push(['mime', String(mime)]);
          } else {
            extra.push(['resource-id', resourceId]);
            extra.push(['offset', offset]);
          }
          if (more) extra.push(['more-p', true]);
          last = await mutate('upload', extra);
          resourceId = last?.['resource-id'] ?? resourceId;
          offset = Number(last?.size ?? offset + chunk.length);
        }
        return { ...last, resourceId, resource_id: resourceId, size: offset };
      }
      case 'submit': {
        const text = String(pick(body, 'text') ?? '');
        const mode = kname(pick(body, 'mode'));
        const payload = { ...body };
        if (mode === 'lisp' || (mode !== 'prompt' && !mode && looksLikeLisp(text))) {
          return mutate('evaluate', [['source', text]]);
        }
        const extra = [['text', text]];
        const uploads = pick(body, 'uploads');
        if (Array.isArray(uploads) && uploads.length) extra.push(['uploads', uploads.map(String)]);
        if (pick(body, 'steer-p') ?? pick(body, 'steer')) extra.push(['steer-p', true]);
        const source = pick(body, 'source');
        if (source) extra.push(['source', keywordValue(source)]);
        else if (pick(body, 'queue')) extra.push(['source', kw('queue')]);
        if (pick(body, 'cancel-on-disconnect-p') ?? pick(body, 'cancelOnDisconnect')) extra.push(['cancel-on-disconnect-p', true]);
        return mutate('submit', extra);
      }
      case 'evaluate': return mutate('evaluate', [['source', String(pick(body, 'source') ?? pick(body, 'text') ?? '')]]);
      case 'cancel': {
        const extra = [];
        const submissionId = pick(body, 'submission-id') ?? pick(body, 'submissionId');
        const targetOperationId = pick(body, 'target-operation-id') ?? pick(body, 'targetOperationId');
        if (submissionId !== undefined && submissionId !== null) extra.push(['submission-id', String(submissionId)]);
        if (targetOperationId !== undefined && targetOperationId !== null) extra.push(['target-operation-id', String(targetOperationId)]);
        return mutate('cancel', extra);
      }
      case 'interrupt-turn': {
        const token = pick(body, 'turn-token') ?? pick(body, 'turnToken') ?? session.state['turn-token'];
        return mutate('interrupt-turn', [['turn-token', String(token ?? '')]]);
      }
      case 'cancel-input': {
        const extra = [['submission-id', String(pick(body, 'submission-id') ?? pick(body, 'submissionId') ?? '')]];
        if (pick(body, 'return-draft-p') ?? pick(body, 'returnDraft')) extra.push(['return-draft-p', true]);
        return mutate('cancel-input', extra);
      }
      case 'input-history': {
        const extra = [];
        for (const name of ['start', 'before', 'limit']) {
          const value = pick(body, name);
          if (value !== undefined && value !== null) extra.push([name, Number(value)]);
        }
        return read('input-history', extra);
      }
      case 'auth-providers': return read('auth-providers');
      case 'auth-set-key': return mutate('auth-set-key', [['provider', String(pick(body, 'provider') ?? '')], ['key', String(pick(body, 'key') ?? '')]]);
      case 'auth-start': return mutate('auth-start', [['provider', String(pick(body, 'provider') ?? '')], ['method', keywordValue(pick(body, 'method'))]]);
      case 'auth-status': return read('auth-status', [['auth-id', String(pick(body, 'auth-id') ?? pick(body, 'authId') ?? '')]]);
      case 'auth-cancel': return mutate('auth-cancel', [['auth-id', String(pick(body, 'auth-id') ?? pick(body, 'authId') ?? '')]]);
      case 'onboarding-state': return read('onboarding-state');
      case 'onboarding-record': {
        const lessons = pick(body, 'lessons');
        const status = pick(body, 'status');
        return mutate('onboarding-record', [
          ['lessons', Array.isArray(lessons) ? lessons.map(String) : [String(lessons ?? '')]],
          ['status', keywordValue(status)],
        ]);
      }
      case 'answer-interaction': {
        const interactionId = String(pick(body, 'interaction-id') ?? pick(body, 'interactionId') ?? '');
        const revision = Number(pick(body, 'revision'));
        const action = String(pick(body, 'action') ?? '');
        const value = pick(body, 'value');
        const encodedValue = encodeInteractionValue(session, interactionId, action, value);
        return mutate('answer-interaction', [
          ['interaction-id', interactionId],
          ['revision', revision],
          ['action', kw(action)],
          ['value', encodedValue],
        ]);
      }
      case 'history': return session.history(body);
      case 'source-read': return session.sourceRead({
        sourceId: pick(body, 'source-id') ?? pick(body, 'sourceId'),
        recordCursor: pick(body, 'record-cursor') ?? pick(body, 'recordCursor'),
        before: pick(body, 'before'),
        after: pick(body, 'after'),
        limit: pick(body, 'limit'),
      });
      case 'wake-channel': return toPlain(await this.client.request('wake-channel', [['channel-id', channelId]]));
      case 'user-operation': {
        const extra = [['source', String(pick(body, 'source') ?? '')]];
        const status = pick(body, 'status');
        if (status) extra.push(['status', keywordValue(status)]);
        const text = pick(body, 'text');
        if (text !== undefined && text !== null) extra.push(['text', String(text)]);
        return mutate('user-operation', extra);
      }
      default:
        throw new RequestError(op, { code: 'unsupported', message: `Unknown channel operation: ${op}` });
    }
  }

  async worldAction(action, body = {}) {
    switch (action) {
      case 'status': return toPlain(await this.client.request('status'));
      case 'person-unread': return toPlain(await this.client.request('person-unread'));
      case 'resolve': {
        const pairs = [];
        const participantId = pick(body, 'participant-id') ?? pick(body, 'participantId');
        const designator = pick(body, 'designator');
        const channelId = pick(body, 'channel-id') ?? pick(body, 'channelId');
        if (participantId !== undefined) pairs.push(['participant-id', String(participantId)]);
        if (designator !== undefined) pairs.push(['designator', String(designator)]);
        if (channelId !== undefined) pairs.push(['channel-id', String(channelId)]);
        return toPlain(await this.client.request('resolve', pairs));
      }
      case 'close':
      case 'pause':
      case 'resume':
      case 'park':
      case 'detach': {
        const channelId = String(pick(body, 'channel-id') ?? pick(body, 'channelId') ?? '');
        if (!channelId) throw new RequestError(action, { code: 'invalid-arguments', message: 'A channel identifier is required.' });
        const result = toPlain(await this.client.mutate(action, [['channel-id', channelId]], { timeout: 300000 }));
        if (action === 'close') {
          const session = this.sessions.get(channelId);
          if (session) {
            if (session.subscriptionId) await this.client.unsubscribe(session.subscriptionId).catch(() => null);
            this.sessions.delete(channelId);
            this.broadcast({ type: 'channel-closed', channelId });
          }
        }
        return result;
      }
      case 'quiesce': {
        const channels = pick(body, 'channels');
        const pairs = Array.isArray(channels) && channels.length ? [['channels', channels.map(String)]] : [];
        return toPlain(await this.client.mutate('quiesce', pairs, { timeout: 300000 }));
      }
      case 'changed': {
        const domains = pick(body, 'domains');
        const pairs = [['domains', (Array.isArray(domains) ? domains : []).map(keywordValue)]];
        const channelId = pick(body, 'channel-id') ?? pick(body, 'channelId');
        if (channelId !== undefined && channelId !== null) pairs.push(['channel-id', String(channelId)]);
        return toPlain(await this.client.request('changed', pairs));
      }
      case 'stop': return toPlain(await this.client.mutate('stop', [], { timeout: 300000 }));
      default:
        throw new RequestError(action, { code: 'unsupported', message: `Unknown world action: ${action}` });
    }
  }
}

function findInteraction(session, interactionId) {
  const list = Array.isArray(session.state.interactions) ? session.state.interactions : [];
  return list.find((entry) => String(entry.id) === String(interactionId)) || null;
}

function encodeInteractionValue(session, interactionId, action, value) {
  const descriptor = findInteraction(session, interactionId);
  let schema = null;
  const answerSchema = descriptor?.['answer-schema'];
  if (Array.isArray(answerSchema)) {
    const entry = answerSchema.find((item) => kname(item.action) === kname(action));
    schema = entry?.schema || null;
  }
  const type = kname(schema?.type);
  if (type === 'null') return kw('null');
  if (type === 'boolean') return value === true ? true : null;
  if (type === 'integer') return Number(value);
  if (type === 'number') return Number(value);
  if (type === 'string') return String(value ?? '');
  if (type === 'array' || type === 'object') return encodeStructuredValue(value);
  if (value === null || value === undefined) return kw('null');
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value) || (typeof value === 'object' && value !== null)) return encodeStructuredValue(value);
  if (typeof value === 'string' && value.startsWith(':')) return kw(value.slice(1));
  return value;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new RequestError('request', { code: 'invalid-arguments', message: 'The request body is too large.' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (error) {
        reject(new RequestError('request', { code: 'invalid-arguments', message: 'Invalid JSON request body.' }));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, object) {
  const body = JSON.stringify(object);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function statusForError(error) {
  if (!(error instanceof RequestError)) return 500;
  switch (error.code) {
    case 'invalid-arguments': return 400;
    case 'permission-denied': return 403;
    case 'not-found': return 404;
    case 'conflict': return 409;
    case 'busy': return 503;
    case 'unsupported': return 501;
    case 'timeout': return 504;
    case 'frame-limit': return 413;
    default: return 502;
  }
}

function serveStatic(req, res, pathname) {
  let relative = pathname === '/' ? '/index.html' : pathname;
  try { relative = decodeURIComponent(relative); } catch { /* keep raw */ }
  const filePath = path.resolve(PUBLIC_DIR, '.' + relative);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' || filePath.endsWith('sw.js') || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=3600',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(filePath).on('error', () => res.end()).pipe(res);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const endpoint = readEndpointFrame();
  const bridge = new Bridge(endpoint);
  await bridge.start();

  const handler = async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    try {
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');
        bridge.sseClients.add(res);
        const keepAlive = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { /* ignore */ }
        }, 15000);
        keepAlive.unref?.();
        req.on('close', () => {
          clearInterval(keepAlive);
          bridge.sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, serverVersion: bridge.client.hello?.['server-version'] ?? null });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/info') {
        let status = null;
        let unread = null;
        try { status = toPlain(await bridge.client.request('status')); } catch { /* ignore */ }
        try { unread = toPlain(await bridge.client.request('person-unread')); } catch { /* ignore */ }
        sendJson(res, 200, {
          server: bridge.client.hello,
          status,
          unread,
          endpoint: { host: bridge.client.host, port: bridge.client.port },
          sessions: Array.from(bridge.sessions.keys()),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/catalogue') {
        const runtime = url.searchParams.get('runtime') !== '0';
        const details = url.searchParams.get('details') !== '0';
        const catalogue = await bridge.getCatalogue({ runtime, details });
        sendJson(res, 200, catalogue);
        return;
      }

      if (pathname.startsWith('/api/')) {
        let body = {};
        if (req.method !== 'GET' && req.method !== 'HEAD') body = await readJsonBody(req);
        else if (req.method === 'GET') {
          for (const [key, value] of url.searchParams.entries()) body[key] = value;
        }

        if (req.method === 'POST' && pathname === '/api/open') {
          const session = await bridge.openChannel(body);
          sendJson(res, 200, { channelId: session.channelId, incarnation: session.incarnation, snapshot: session.snapshot() });
          return;
        }

        if (pathname === '/api/channel' || pathname.startsWith('/api/channel/')) {
          const segments = pathname.split('/').filter(Boolean).map((part) => {
            try { return decodeURIComponent(part); } catch { return part; }
          });
          // /api/channel/:id/:op or /api/channel/:id/:op/:sub
          const channelId = segments[2];
          const op = segments[3];
          if (channelId && op) {
            const result = await bridge.channelOperation(channelId, op, body);
            sendJson(res, 200, result ?? null);
            return;
          }
          if (channelId && (req.method === 'GET' || req.method === 'POST')) {
            const session = await bridge.ensureSession(channelId);
            sendJson(res, 200, session.snapshot());
            return;
          }
        }

        if (req.method === 'POST' && pathname === '/api/world/action') {
          const action = String(pick(body, 'action') ?? '');
          const result = await bridge.worldAction(action, body);
          sendJson(res, 200, result ?? null);
          return;
        }

        if (req.method === 'POST' && pathname.startsWith('/api/world/')) {
          const action = pathname.slice('/api/world/'.length);
          const result = await bridge.worldAction(action, body);
          sendJson(res, 200, result ?? null);
          return;
        }

        sendJson(res, 404, { error: { code: 'not-found', message: 'Unknown API endpoint.' } });
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res, pathname);
        return;
      }
      res.writeHead(405); res.end('Method not allowed');
    } catch (error) {
      const status = statusForError(error);
      if (!(error instanceof RequestError)) console.error('[http]', error);
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      sendJson(res, status, {
        error: error instanceof RequestError ? error.toJSON() : { code: 'internal', message: error.message || String(error) },
      });
    }
  };

  let server;
  if (options.cert && options.key) {
    server = https.createServer({ cert: fs.readFileSync(options.cert), key: fs.readFileSync(options.key) }, handler);
  } else {
    server = http.createServer(handler);
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, resolve);
  });
  const protocol = options.cert && options.key ? 'https' : 'http';
  console.log(`Autolith web interface: ${protocol}://${options.host}:${options.port}/`);
  console.log(`Connected to world server ${bridge.client.hello?.['server-id'] || ''} (Autolith ${bridge.client.hello?.['server-version'] || '?'}).`);

  const shutdown = () => {
    try { bridge.client.close(); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error instanceof RequestError ? error.message : error);
  process.exit(1);
});
