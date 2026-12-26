const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const COARSE_POINTER = Boolean(window.matchMedia?.('(pointer: coarse)').matches);
const UNIVERSAL_EPOCH_OFFSET = 2208988800;
const HISTORY_MIN_RECORDS = 30;
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
}

function K(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.startsWith(':') ? value.slice(1) : value;
  if (typeof value === 'object' && typeof value.name === 'string') return value.name;
  return String(value);
}

function formatTokens(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');
  if (Math.abs(number) >= 1_000_000) return (number / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (Math.abs(number) >= 1_000) return (number / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(number);
}

function formatDuration(ms) {
  const number = Number(ms);
  if (!Number.isFinite(number) || number < 0) return '';
  if (number < 1000) return `${Math.round(number)}ms`;
  if (number < 60000) return `${(number / 1000).toFixed(1)}s`;
  return `${Math.floor(number / 60000)}m ${Math.round((number % 60000) / 1000)}s`;
}

function formatRelative(universalTime) {
  if (universalTime === null || universalTime === undefined) return '';
  const now = Date.now() / 1000 + UNIVERSAL_EPOCH_OFFSET;
  const diff = Math.max(0, now - Number(universalTime));
  if (!Number.isFinite(diff)) return '';
  if (diff < 45) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d`;
  return new Date((Number(universalTime) + UNIVERSAL_EPOCH_OFFSET) * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatTime(universalTime) {
  if (universalTime === null || universalTime === undefined) return '';
  const ms = (Number(universalTime) + UNIVERSAL_EPOCH_OFFSET) * 1000;
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatTimeTitle(universalTime) {
  if (universalTime === null || universalTime === undefined) return '';
  const ms = (Number(universalTime) + UNIVERSAL_EPOCH_OFFSET) * 1000;
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString();
}

function shortPath(value) {
  const text = String(value ?? '');
  const home = '/home/';
  if (text.startsWith(home)) {
    const parts = text.split('/');
    if (parts.length >= 4) return `~/${parts.slice(3).join('/')}`;
  }
  return text;
}

function formatJson(value, max = 12000) {
  let text;
  try { text = JSON.stringify(value, null, 2); } catch { text = String(value); }
  if (text.length > max) return text.slice(0, max) + '\n…';
  return text;
}

function cpLength(value) {
  return Array.from(String(value ?? '')).length;
}

function cpSlice(value, start, end) {
  return Array.from(String(value ?? '')).slice(start, end).join('');
}

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------

const state = {
  connection: 'connecting',
  info: null,
  catalogue: null,
  activeChannelId: null,
  channel: null,
  pendingUploads: [],
  inputHistory: [],
  sidebarFilter: '',
  completions: [],
  completionIndex: -1,
  completionToken: null,
  completionTimer: null,
  dialog: null,
  interactionDetails: {},
  theme: localStorage.getItem('autolith.theme') || 'dark',
    collapsedGroups: (() => {
      try { return new Set(JSON.parse(localStorage.getItem('autolith.collapsedGroups') || '[]')); }
      catch { return new Set(); }
    })(),
    collapsedChannels: (() => {
      try { return new Set(JSON.parse(localStorage.getItem('autolith.collapsedChannels') || '[]')); }
      catch { return new Set(); }
    })(),
  openProgress: null,
  loadingOlder: false,
  forceBottomNext: true,
  catalogueTimer: null,
};

const pendingRender = { header: false, transcript: false, interactions: false, details: false, sidebar: false };
let renderRaf = null;
let authPollTimer = null;
let completionQueryId = 0;

function scheduleRender(...flags) {
  for (const flag of flags) pendingRender[flag] = true;
  if (renderRaf !== null) return;
  renderRaf = requestAnimationFrame(() => {
    renderRaf = null;
    const flagsNow = { ...pendingRender };
    for (const key of Object.keys(pendingRender)) pendingRender[key] = false;
    if (flagsNow.sidebar) renderSidebar();
    if (!state.channel) return;
    if (flagsNow.header) { renderHeaderAndToolbar(); renderStateDetails(); }
    if (flagsNow.details && !flagsNow.header) renderStateDetails();
    if (flagsNow.interactions) renderInteractions();
    if (flagsNow.transcript) renderTranscript();
    renderActivityStrip();
  });
}

// ---------------------------------------------------------------------------
// HTTP API and small UI helpers
// ---------------------------------------------------------------------------

async function api(route, { method = 'GET', body } = {}) {
  const url = route.startsWith('/api') ? route : '/api' + route;
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    const failure = new Error('Cannot reach the web bridge.');
    failure.code = 'network';
    throw failure;
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { error: { message: text } }; }
  }
  if (!response.ok) {
    const detail = data?.error || {};
    const error = new Error(detail.message || `Request failed (${response.status})`);
    error.code = K(detail.code) || 'error';
    error.details = detail.details;
    throw error;
  }
  return data;
}

function channelApi(op, body = {}) {
  if (!state.channel) return Promise.reject(new Error('No active channel.'));
  return api(`/channel/${encodeURIComponent(state.channel.channelId)}/${op}`, { method: 'POST', body });
}

function toast(message, kind = 'info', duration = 4200) {
  const root = $('#toasts');
  if (!root) return;
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = String(message);
  root.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transform = 'translateY(6px)';
    node.style.transition = 'all 0.18s ease';
    setTimeout(() => node.remove(), 220);
  }, duration);
}

function showError(error) {
  const message = error?.message || String(error);
  toast(message, 'error', 6000);
  console.error(error);
}

function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.theme === 'light' ? '#f6f8fa' : '#0d1117');
}

function setConnection(status) {
  state.connection = status;
  renderTopStatus();
}

function renderTopStatus() {
  const node = $('#top-status');
  if (!node) return;
  const server = state.info?.server;
  const connected = state.connection === 'connected';
  const parts = [];
  parts.push(`<span class="live-dot ${connected ? 'live' : ''}" style="margin-top:0"></span>`);
  if (state.openProgress) {
    const data = state.openProgress.data || {};
    parts.push(`<span>Opening channel: ${esc(data.description || K(data.step) || 'working…')}</span>`);
  } else if (server) {
    parts.push(`<span>Autolith ${esc(server['server-version'] || '?')}</span>`);
    if (state.info?.status?.pid) parts.push(`<span>· PID ${esc(state.info.status.pid)}</span>`);
    const sessions = state.info?.sessions?.length;
    if (sessions) parts.push(`<span>· ${esc(sessions)} open</span>`);
  } else {
    parts.push(`<span>${connected ? 'Connected' : 'Connecting…'}</span>`);
  }
  node.innerHTML = parts.join(' ');
}

// ---------------------------------------------------------------------------
// Markdown and record presentation
// ---------------------------------------------------------------------------

function inlineMarkdown(escaped) {
  let text = escaped;
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return text;
}

function renderMarkdown(source) {
  const lines = String(source ?? '').split('\n');
  let html = '';
  let inCode = false;
  let codeLines = [];
  let listType = null;
  const closeList = () => {
    if (!listType) return;
    html += listType === 'ol' ? '</ol>' : '</ul>';
    listType = null;
  };
  const flushCode = () => {
    html += `<pre class="md-code"><code>${esc(codeLines.join('\n'))}</code></pre>`;
    codeLines = [];
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (inCode) { inCode = false; flushCode(); }
      else { closeList(); inCode = true; }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    if (/^\s*$/.test(line)) { closeList(); continue; }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      html += `<h${level} class="md-h">${inlineMarkdown(esc(heading[2]))}</h${level}>`;
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || ordered) {
      const type = ordered ? 'ol' : 'ul';
      if (listType !== type) { closeList(); listType = type; html += `<${type}>`; }
      html += `<li>${inlineMarkdown(esc((bullet || ordered)[1]))}</li>`;
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) { closeList(); html += `<blockquote>${inlineMarkdown(esc(quote[1]))}</blockquote>`; continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { closeList(); html += '<hr>'; continue; }
    closeList();
    html += `<p>${inlineMarkdown(esc(line))}</p>`;
  }
  if (inCode) flushCode();
  closeList();
  return html || '<p class="muted"></p>';
}

function channelState() {
  return state.channel?.state || {};
}

function currentChannelMeta() {
  const records = state.catalogue?.records || [];
  return records.find((row) => K(row.kind) === 'channel' && row['channel-id'] === state.activeChannelId) || null;
}

function recordKey(id) {
  return JSON.stringify(id);
}

function compareOrders(a, b) {
  const ao = Array.isArray(a?.order) ? a.order : [0, 0];
  const bo = Array.isArray(b?.order) ? b.order : [0, 0];
  const length = Math.max(ao.length, bo.length);
  for (let i = 0; i < length; i++) {
    const av = Number(ao[i] ?? 0);
    const bv = Number(bo[i] ?? 0);
    if (av !== bv) return av - bv;
  }
  return 0;
}

function putRecord(record) {
  if (!record || record.id === undefined || record.id === null) return;
  record.key = record.key || recordKey(record.id);
  record.kind = K(record.kind) || 'notice';
  if (!record.data || typeof record.data !== 'object') record.data = {};
  state.channel.records.set(record.key, record);
}

function currentRecordsSorted() {
  if (!state.channel?.records) return [];
  return Array.from(state.channel.records.values()).sort(compareOrders);
}

function buildCallMap(records) {
  const map = new Map();
  for (const record of records) {
    if (record.kind !== 'tool-call') continue;
    const callId = record.data?.['call-id'];
    if (callId !== undefined && callId !== null) map.set(JSON.stringify(callId), record);
  }
  return map;
}

function roleLabel(role) {
  const value = K(role);
  if (value === 'user') return 'You';
  if (value === 'assistant') return 'Autolith';
  if (value === 'system') return 'System';
  return value || 'Message';
}

function blockText(block) {
  if (block === null || block === undefined) return '';
  if (typeof block === 'string') return block;
  if (typeof block === 'number' || typeof block === 'boolean') return String(block);
  if (Array.isArray(block)) return block.map(blockText).join('');
  if (typeof block === 'object') {
    if (block.paragraph !== undefined) {
      const text = blockText(block.paragraph);
      if (text.trim()) return text;
    }
    if (Array.isArray(block.fields)) {
      const lines = block.fields.map((field) => {
        if (Array.isArray(field)) return field.map(blockText).join(': ');
        return blockText(field);
      }).filter((line) => line.trim());
      if (lines.length) return lines.join('\n');
    }
    for (const key of ['text', 'content', 'markdown', 'code', 'body', 'message', 'value', 'label']) {
      if (typeof block[key] === 'string' && block[key].trim()) return block[key];
    }
    if (Array.isArray(block.items)) {
      const items = block.items.map(blockText).filter((item) => item.trim());
      if (items.length) return items.join('\n');
    }
    if (Array.isArray(block.blocks)) {
      const blocks = block.blocks.map(blockText).filter((part) => part.trim());
      if (blocks.length) return blocks.join('\n');
    }
    if (Array.isArray(block.lines)) {
      const lines = block.lines.map(blockText).filter((part) => part.trim());
      if (lines.length) return lines.join('\n');
    }
  }
  return '';
}

function recordDisplayText(data) {
  const direct = data?.text;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (Array.isArray(data?.blocks)) {
    const parts = data.blocks.map(blockText).filter((part) => part.trim());
    if (parts.length) return parts.join('\n\n');
  }
  if (typeof data?.paragraph === 'string' && data.paragraph.trim()) return data.paragraph;
  if (typeof data?.message === 'string' && data.message.trim()) return data.message;
  if (typeof data?.error === 'string' && data.error.trim()) return data.error;
  return typeof direct === 'string' ? direct : (direct === undefined || direct === null ? '' : String(direct));
}

function renderRecord(record, callMap) {
  const kind = record.kind;
  const data = record.data || {};
  const time = formatTime(record.time);
  const timeTitle = formatTimeTitle(record.time);
  const keyAttr = esc(record.key);
  const timeHtml = time ? `<time title="${esc(timeTitle)}">${esc(time)}</time>` : '';

  if (kind === 'message') {
    const role = K(data.role) || 'assistant';
    const format = K(data.format) || 'plain';
    const text = recordDisplayText(data);
    if (!text.trim()) return '';
    const delivery = K(data.delivery);
    const metaParts = [];
    if (delivery) {
      if (delivery === 'post' || delivery === 'notice') {
        if (data.author) metaParts.push(`from ${esc(data.author)}`);
        if (data['channel-id']) metaParts.push(`in ${esc(data['channel-id'])}`);
      } else if (delivery === 'subscription' || delivery === 'mention') {
        if (Array.isArray(data.mentioned) && data.mentioned.length) {
          metaParts.push(data.mentioned.map((item) => esc(item.label || item['participant-id'] || '')).join(', '));
        }
        if (data.author) metaParts.push(esc(data.author));
        if (data['channel-id']) metaParts.push(esc(data['channel-id']));
      }
    }
    const body = format === 'markdown'
      ? `<div class="markdown">${renderMarkdown(text)}</div>`
      : `<div class="plain-text">${esc(text)}</div>`;
    return `<article class="record message role-${esc(role)}" data-key="${keyAttr}">
      <div class="message-head"><span class="message-role">${esc(roleLabel(role))}</span>${metaParts.length ? `<span class="message-meta">${metaParts.join(' · ')}</span>` : ''}${timeHtml}</div>
      ${body}
    </article>`;
  }

  if (kind === 'thought') {
    const text = recordDisplayText(data);
    if (!text.trim()) return '';
    return `<details class="record thought" data-key="${keyAttr}"><summary><span class="rec-label">Thought</span>${timeHtml}</summary><div class="thought-body plain-text">${esc(text)}</div></details>`;
  }

  if (kind === 'compaction') {
    const text = recordDisplayText(data);
    if (!text.trim()) return '';
      return `<div class="record notice level-info" data-key="${keyAttr}"><div class="notice-label">Compaction</div><div class="plain-text">${esc(text)}</div></div>`;
  }

  if (kind === 'notice') {
    const level = K(data.level) || 'info';
    const name = K(data.name);
    const subject = K(data.subject);
    const explicitLabel = data.label ? K(data.label) : '';
    let labelText = explicitLabel || name.replace(/-/g, ' ') || subject;
    if (!labelText && level !== 'info') labelText = level;
    const label = labelText ? `<div class="notice-label">${esc(labelText)}</div>` : '';
    const text = recordDisplayText(data);
    const body = text.trim() ? `<div class="plain-text">${esc(text)}</div>` : '';
    let extra = '';
    if (Array.isArray(data.links) && data.links.length) {
      const linkHtml = data.links.map((link) => {
        if (link.url) return `<a href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(link.url)}</a>`;
        if (link['copy-text']) return `<button class="btn ghost small" data-copy-text="${esc(link['copy-text'])}">Copy</button>`;
        if (link['insert-text']) return `<button class="btn ghost small" data-insert-text="${esc(link['insert-text'])}">Insert</button>`;
        return '';
      }).filter(Boolean).join(' ');
      if (linkHtml) extra = `<div class="notice-links">${linkHtml}</div>`;
    }
    if (!label && !body && !extra) return '';
      return `<div class="record notice level-${esc(level)}" data-key="${keyAttr}">${label}${body}${extra}${timeHtml ? `<div class="rec-meta">${timeHtml}</div>` : ''}</div>`;
  }

  if (kind === 'input') {
    const format = K(data.format);
    const text = recordDisplayText(data);
    if (!text.trim()) return '';
      return `<div class="record input" data-key="${keyAttr}"><div class="rec-meta"><span>Input${format ? ` · ${esc(format)}` : ''}</span>${timeHtml}</div><pre class="code-block">${esc(text)}</pre></div>`;
  }

  if (kind === 'output') {
    const name = K(data.name);
    const text = recordDisplayText(data);
    if (name === 'handoff') {
      if (!text.trim()) return '';
        return `<div class="record notice level-info" data-key="${keyAttr}"><div class="notice-label">Handoff</div><div class="plain-text">${esc(text)}</div>${timeHtml ? `<div class="rec-meta">${timeHtml}</div>` : ''}</div>`;
    }
    const format = K(data.format);
    const variant = name ? ` output-${name}` : '';
    const body = text.trim() ? `<pre class="code-block">${esc(text)}</pre>` : '<div class="plain-text muted">No values.</div>';
      return `<div class="record output${variant}" data-key="${keyAttr}"><div class="rec-meta"><span>Output${name ? ` · ${esc(name)}` : ''}${format ? ` · ${esc(format)}` : ''}</span>${timeHtml}</div>${body}</div>`;
  }

  if (kind === 'tool-call') {
    const name = data.name || data.label || 'tool';
    const args = data.arguments;
    const argsText = typeof args === 'string' ? args : formatJson(args);
    let preview = '';
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      preview = Object.entries(args).slice(0, 2).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ');
    } else if (typeof args === 'string') preview = args;
    return `<details class="record tool-call" data-key="${keyAttr}"><summary><span class="tool-badge">⚙</span><span class="tool-name">${esc(name)}</span><span class="tool-preview">${esc(preview.slice(0, 120))}</span>${timeHtml}</summary><pre class="code-block">${esc(argsText)}</pre></details>`;
  }

  if (kind === 'tool-result') {
    const call = callMap.get(JSON.stringify(data['call-id']));
    const name = data.name || data.label || call?.data?.name || call?.data?.label || 'tool';
    const status = K(data.status);
    const isError = ['error', 'failed', 'failure', 'denied', 'cancelled', 'timeout', 'aborted'].includes(status) || /error/i.test(status);
    const text = recordDisplayText(data);
    const preview = text.split('\n')[0].slice(0, 120);
    const details = data.details ? `<details class="nested-details"><summary>Details</summary><pre class="code-block">${esc(formatJson(data.details, 6000))}</pre></details>` : '';
    return `<details class="record tool-result${isError ? ' error' : ''}" data-key="${keyAttr}"${isError ? ' open' : ''}><summary><span class="tool-badge">${isError ? '✖' : '✔'}</span><span class="tool-name">${esc(name)}</span>${status ? `<span class="chip">${esc(status)}</span>` : ''}<span class="tool-preview">${esc(preview)}</span>${timeHtml}</summary><pre class="code-block tool-output">${esc(text)}</pre>${details}</details>`;
  }

  return `<details class="record unknown" data-key="${keyAttr}"><summary><span class="rec-label">${esc(kind)}</span>${timeHtml}</summary><pre class="code-block">${esc(formatJson(data, 6000))}</pre></details>`;
}

function renderTranscriptTop() {
  const container = $('#transcript-top');
  if (!container || !state.channel) return;
  if (state.loadingOlder) {
    container.innerHTML = '<div class="history-status"><span class="spinner"></span> Loading older…</div>';
    return;
  }
  container.innerHTML = '';
}

function createRecordElement(html) {
  const temp = document.createElement('div');
  temp.innerHTML = html;
  return temp.firstElementChild;
}

function updateRecordElement(node, newEl) {
  if (!node || !newEl) return newEl;
  if (node.tagName !== newEl.tagName) return newEl;
  if (node.classList.contains('thought') && newEl.classList.contains('thought')) {
    const oldBody = node.querySelector('.thought-body');
    const newBody = newEl.querySelector('.thought-body');
    if (oldBody && newBody) oldBody.innerHTML = newBody.innerHTML;
    return node;
  }
  if (node.classList.contains('message') && newEl.classList.contains('message')) {
    const oldHead = node.querySelector('.message-head');
    const newHead = newEl.querySelector('.message-head');
    if (oldHead && newHead) oldHead.innerHTML = newHead.innerHTML;
    const oldBody = node.querySelector('.markdown, .plain-text');
    const newBody = newEl.querySelector('.markdown, .plain-text');
    if (oldBody && newBody) {
      oldBody.className = newBody.className;
      oldBody.innerHTML = newBody.innerHTML;
    }
    return node;
  }
  if (node.tagName === 'DETAILS' && newEl.tagName === 'DETAILS') {
    newEl.open = node.open;
  }
  return newEl;
}

function renderTranscript(options = {}) {
  const el = $('#transcript');
  if (!el || !state.channel) return;
  const records = currentRecordsSorted();
  renderTranscriptTop();
  const callMap = buildCallMap(records);
  const rendered = [];
  for (const record of records) {
    const html = renderRecord(record, callMap);
    if (html && html.trim()) rendered.push({ key: String(record.key), html });
  }
  const oldHeight = options.anchorHeight ?? el.scrollHeight;
  const oldTop = options.anchorTop ?? el.scrollTop;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  if (!rendered.length) {
    el.innerHTML = '<div class="transcript-empty">No messages yet. Send a message, or try a Lisp form such as <code>(help)</code>.</div>';
    return;
  }
  const existing = new Map();
  for (const child of Array.from(el.children)) {
    if (child.dataset?.key) existing.set(child.dataset.key, child);
    else if (child.classList.contains('transcript-empty')) child.remove();
  }
  let previous = null;
  for (const item of rendered) {
    let node = existing.get(item.key);
    if (node) {
      existing.delete(item.key);
      if (node.__recordHtml !== item.html) {
        const newEl = createRecordElement(item.html);
        if (newEl) {
          const updated = updateRecordElement(node, newEl);
          if (updated !== node) {
            node.replaceWith(updated);
            node = updated;
          }
        }
      }
    } else {
      node = createRecordElement(item.html);
    }
    if (!node) continue;
    node.__recordHtml = item.html;
    if (previous === null) {
      if (el.firstElementChild !== node) el.insertBefore(node, el.firstElementChild);
    } else if (previous.nextElementSibling !== node) {
      el.insertBefore(node, previous.nextElementSibling);
    }
    previous = node;
  }
  for (const node of existing.values()) node.remove();
  if (state.forceBottomNext) {
    state.forceBottomNext = false;
    el.scrollTop = el.scrollHeight;
  } else if (options.anchorHeight !== undefined) {
    el.scrollTop = el.scrollHeight - oldHeight + oldTop;
  } else if (atBottom) {
    el.scrollTop = el.scrollHeight;
  }
}

// ---------------------------------------------------------------------------
// Header, state details, activity strip
// ---------------------------------------------------------------------------

function renderHeaderAndToolbar() {
  if (!state.channel) return;
  const st = channelState();
  const meta = currentChannelMeta();
  const header = $('#channel-header');
  const toolbar = $('#channel-toolbar');
  const title = st.title || (st['agent-name'] ? '@' + st['agent-name'] : st['session-id'] || state.channel.channelId);
  const channelId = meta?.['display-id'] || state.channel.channelId;
  const workspace = st.workspace || meta?.workspace || '';
  const chips = [];
  const turnState = K(st['turn-state']);
  const turnToken = st['turn-token'];
  const activeTurn = Boolean(turnToken) && turnState !== 'idle';
  if (turnState) {
    chips.push(`<span class="chip ${activeTurn ? 'accent' : ''}">${activeTurn ? '<span class="spinner"></span>' : ''}${esc(turnState)}</span>`);
  }
  if (st.activity) {
    const elapsed = Number(st['elapsed-ms']);
    chips.push(`<span class="chip strong">${esc(st.activity)}${Number.isFinite(elapsed) ? ` · ${esc(formatDuration(elapsed))}` : ''}</span>`);
  }
  if (st.provider || st.model) {
    const label = [st.provider, st.model].filter(Boolean).join(' / ');
    chips.push(`<span class="chip" title="Provider and model">${esc(label)}</span>`);
  }
  if (st.effort) chips.push(`<span class="chip">effort: ${esc(K(st.effort))}</span>`);
  if (st['permission-mode']) {
    chips.push(`<button class="chip accent" data-dialog="settings" title="Change permission mode and settings">${esc(K(st['permission-mode']))}</button>`);
  }
  if (st['git-branch']) chips.push(`<span class="chip">⎇ ${esc(st['git-branch'])}</span>`);
  if (st['fast-mode-p']) chips.push(`<span class="chip accent">fast</span>`);
  if (st['compacting-p']) chips.push(`<span class="chip warning"><span class="spinner"></span>compacting</span>`);
  if (st['annealing-progress']) chips.push(`<span class="chip info">annealing</span>`);
  const queue = st.queue || {};
  const queued = Number(queue.queued || 0);
  const steering = Number(queue.steering || 0);
  const applying = Number(queue.applying || 0);
  if (queued || steering || applying) {
    chips.push(`<span class="chip info">queue: ${queued}${steering ? ` · steer ${steering}` : ''}${applying ? ` · applying ${applying}` : ''}</span>`);
  }
  const liveJobs = Number(st['live-job-count'] || 0);
  if (liveJobs > 0) chips.push(`<span class="chip">${liveJobs} live job${liveJobs === 1 ? '' : 's'}</span>`);
  if (st.plan && Array.isArray(st.plan.steps) && st.plan.steps.length) {
    const done = st.plan.steps.filter((step) => K(step.status) === 'done').length;
    chips.push(`<span class="chip">plan ${done}/${st.plan.steps.length}</span>`);
  }
  if (st.usage && typeof st.usage === 'object') {
    const used = st.usage['context-used'];
    const limit = st.usage['context-limit'];
    if (used !== undefined && used !== null) {
      const pct = limit ? Math.max(0, Math.min(100, (Number(used) / Number(limit)) * 100)) : 0;
      chips.push(`<span class="context-meter" title="input ${esc(st.usage.input ?? '?')} · output ${esc(st.usage.output ?? '?')} · cached ${esc(st.usage.cached ?? '?')}"><span>ctx ${esc(formatTokens(used))}${limit ? ` / ${esc(formatTokens(limit))}` : ''}</span>${limit ? `<span class="bar"><i style="width:${pct.toFixed(1)}%"></i></span>` : ''}</span>`);
    }
  }
  const exitStatus = Number(st['turn-exit-status']);
  if (Number.isFinite(exitStatus) && exitStatus !== 0 && !activeTurn) {
    chips.push(`<span class="chip danger">last turn exit ${exitStatus}</span>`);
  }
  const agent = st['agent-name'];
  if (agent) chips.push(`<span class="chip">@${esc(agent)}</span>`);
  if (st['inbox-unread']) chips.push(`<span class="chip warning">inbox ${esc(st['inbox-unread'])} unread</span>`);
    const menuOpen = $('#channel-view')?.classList.contains('channel-menu-open');
    const headerHtml = `
      <div class="channel-title-row">
        <div class="channel-title"><h1 title="${esc(title)}">${esc(title)}</h1><span class="channel-id">${esc(channelId)}</span></div>
        <div class="channel-workspace" title="${esc(workspace)}">${esc(shortPath(workspace))}</div>
        <button class="icon-btn channel-menu-toggle" type="button" data-channel-menu-toggle aria-label="Channel menu" aria-expanded="${menuOpen ? 'true' : 'false'}">⋯</button>
      </div>`;
    const chipsHtml = chips.length ? `<div class="chips">${chips.join('')}</div>` : '';
    const fullHeaderHtml = headerHtml + chipsHtml;
    if (header && header.__lastHtml !== fullHeaderHtml) {
      header.innerHTML = fullHeaderHtml;
      header.__lastHtml = fullHeaderHtml;
    }
    if (toolbar) {
      const buttons = [
        ['commands', '⌘ Commands'],
        ['settings', '⚙ Settings'],
        ['facts', '❏ Facts'],
        ['jobs', '▶ Jobs'],
        ['auth', '🔑 Auth'],
        ['onboarding', '✦ Onboarding'],
        ['resources', '▤ Resource'],
        ['channel-actions', '⋯ Channel'],
      ];
      const toolbarHtml = buttons.map(([name, label]) => `<button class="btn small" data-dialog="${name}">${label}</button>`).join('');
      if (toolbar.__lastHtml !== toolbarHtml) {
        toolbar.innerHTML = toolbarHtml;
        toolbar.__lastHtml = toolbarHtml;
      }
    }
}

function renderStateDetails() {
  const body = $('#state-details-body');
  if (!body || !state.channel) return;
  const st = channelState();
  const sections = [];
  if (st.goal) {
    const goal = st.goal;
    let html = '';
    if (typeof goal === 'object' && !Array.isArray(goal)) {
      html += `<dl class="kv-grid">`;
      for (const [key, value] of Object.entries(goal)) {
        if (value === null || value === undefined) continue;
        const rendered = typeof value === 'object' ? `<pre class="code-block">${esc(formatJson(value, 3000))}</pre>` : esc(Array.isArray(value) ? value.map(K).join(', ') : K(value));
        html += `<dt>${esc(K(key))}</dt><dd>${rendered}</dd>`;
      }
      html += `</dl>`;
    } else html = `<div class="plain-text">${esc(String(goal))}</div>`;
    sections.push(`<section class="state-section"><h3>Mission goal</h3>${html}</section>`);
  }
  if (st.plan && typeof st.plan === 'object') {
    const steps = Array.isArray(st.plan.steps) ? st.plan.steps : [];
    const rows = steps.map((step) => {
      const status = K(step.status) || 'pending';
      return `<li class="plan-step"><span class="plan-status ${esc(status)}">${esc(status)}</span><span>${esc(step.text ?? step.id ?? '')}</span></li>`;
    }).join('');
    const explanation = st.plan.explanation ? `<p class="muted">${esc(st.plan.explanation)}</p>` : '';
    sections.push(`<section class="state-section"><h3>Plan</h3>${explanation}${rows ? `<ul class="plan-steps">${rows}</ul>` : '<div class="muted">No steps.</div>'}</section>`);
  }
  const activities = Array.isArray(st.activities) ? st.activities : [];
  if (activities.length) {
    const rows = activities.map((row) => {
      const kind = K(row.kind) || 'activity';
      const state = K(row.state);
      const title = row.title || row.agent || row.tool || row.description || '';
      const extra = [];
      if (row.tool) extra.push(row.tool);
      if (row.description && row.description !== row.tool) extra.push(row.description);
      if (row.assignment) extra.push(row.assignment);
      if (row['current-tool']) extra.push(`tool ${row['current-tool']}`);
      if (row['request-count']) extra.push(`${row['request-count']} requests`);
      if (row['duration-ms'] !== undefined) extra.push(formatDuration(row['duration-ms']));
      if (row.detached) extra.push('detached');
      return `<div class="activity-row"><span class="activity-kind">${esc(kind)}</span><span class="strong">${esc(title)}</span>${state ? `<span class="chip">${esc(state)}</span>` : ''}<span class="muted">${esc(extra.join(' · '))}</span></div>`;
    }).join('');
    sections.push(`<section class="state-section"><h3>Live activities</h3><div class="activity-list">${rows}</div></section>`);
  }
  const queue = st.queue;
  if (queue && typeof queue === 'object') {
    const entries = Array.isArray(queue.entries) ? queue.entries : [];
    const counts = `queued ${queue.queued ?? 0} · steering ${queue.steering ?? 0} · applying ${queue.applying ?? 0}`;
    let html = `<div class="muted">${esc(counts)}${queue['active-submission-id'] ? ` · active ${esc(queue['active-submission-id'])}` : ''}</div>`;
    if (entries.length) {
      html += entries.map((entry) => {
        const id = entry['submission-id'] ?? '';
        return `<div class="queue-entry"><span class="chip">${esc(K(entry.status) || 'queued')}</span><span class="entry-text">${esc(entry.text ?? '')}</span><button class="btn small" data-cancel-input="${esc(id)}">Cancel</button></div>`;
      }).join('');
    }
    if (entries.length || queue.queued || queue.steering || queue.applying || queue['active-submission-id']) {
      sections.push(`<section class="state-section"><h3>Input queue</h3>${html}</section>`);
    }
  }
  const judgments = Array.isArray(state.channel.judgments) ? state.channel.judgments : (Array.isArray(st.judgments) ? st.judgments : []);
  if (judgments.length) {
    const rows = judgments.map((row) => `<div class="judgment-row"><span class="chip warning">${esc(row.label ?? 'judgment')}</span><span class="muted">${esc(formatDuration(row['elapsed-ms']))}</span></div>`).join('');
    sections.push(`<section class="state-section"><h3>Automatic permission checks</h3>${rows}</section>`);
  }
  if (st['annealing-progress'] !== null && st['annealing-progress'] !== undefined) {
    sections.push(`<section class="state-section"><h3>Annealing progress</h3><pre class="code-block">${esc(formatJson(st['annealing-progress'], 4000))}</pre></section>`);
  }
  if (!sections.length) {
    body.innerHTML = '<div class="muted">No plan, live activities, or queued input.</div>';
    return;
  }
  body.innerHTML = sections.join('');
}

function renderActivityStrip() {
  if (!state.channel) return;
  const st = channelState();
  const strip = $('#activity-strip');
  const parts = [];
  const turnState = K(st['turn-state']);
  const activeTurn = Boolean(st['turn-token']) && turnState !== 'idle';
  if (st.activity) parts.push(`${activeTurn ? '<span class="spinner"></span> ' : ''}${esc(st.activity)}`);
  else if (activeTurn) parts.push('<span class="spinner"></span> working…');
  else if (turnState) parts.push(`turn: ${esc(turnState)}`);
  const q = st.queue || {};
  if (q.queued || q.steering || q.applying) parts.push(`queue ${q.queued ?? 0} · steer ${q.steering ?? 0} · applying ${q.applying ?? 0}`);
  if (st['compacting-p']) parts.push('compacting context…');
  if (Number(st['live-job-count'] || 0) > 0) parts.push(`${st['live-job-count']} live job${Number(st['live-job-count']) === 1 ? '' : 's'}`);
    const stripHtml = parts.join(' · ');
    if (strip && strip.__lastHtml !== stripHtml) {
      strip.innerHTML = stripHtml;
      strip.__lastHtml = stripHtml;
    }
  const stop = $('#btn-stop');
  if (stop) stop.classList.toggle('hidden', !(st['turn-token'] && turnState !== 'idle'));
  updateComposerHint();
}

// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------

function getInteractions() {
  const list = channelState().interactions;
  return Array.isArray(list) ? list : [];
}

function answerSchemaFor(descriptor, actionId) {
  const schema = descriptor?.['answer-schema'];
  if (!Array.isArray(schema)) return null;
  const entry = schema.find((item) => K(item.action) === K(actionId));
  return entry?.schema || null;
}

function schemaType(schema) {
  return K(schema?.type) || 'null';
}

function renderInteractionContent(descriptor) {
  const content = descriptor.content || {};
  const kind = K(descriptor.kind);
  if (kind === 'restart') {
    const condition = content.condition || (content.type ? content : null);
    let html = '';
    if (condition) {
      html += `<div class="content-kicker">Restart debugger</div>`;
      if (condition.type) html += `<div><code>${esc(condition.type)}</code></div>`;
      if (condition.report) html += `<p>${esc(condition.report)}</p>`;
      if (Array.isArray(condition.fields)) {
        html += `<div class="field-table">${condition.fields.map((field) => `<div class="field-row"><div class="field-name">${esc(field.name)}</div><pre class="field-value">${esc(field.value)}</pre></div>`).join('')}</div>`;
      }
      if (condition.location) {
        const loc = condition.location;
        let locText = loc.pathname || 'input';
        if (loc.line) locText += `:${loc.line}${loc.column ? `:${loc.column}` : ''}`;
        else if (loc.position) locText += ` at position ${loc.position}`;
        html += `<p class="muted">Location: <code>${esc(locText)}</code></p>`;
      }
    }
    if (Array.isArray(content.choices)) {
      html += '<div class="choice-list">' + content.choices.map((choice) => {
        const label = choice.name || choice.label || choice.id || '';
        const report = choice.report || choice.description || '';
        const choiceAction = K(choice.action);
        const action = choiceAction || 'choose';
        const value = choice.id ?? choice.name ?? label;
        const role = K(choice.role);
        return `<button class="choice-btn${role ? ` role-${esc(role)}` : ''}" data-interaction-choice="${esc(descriptor.id)}" data-revision="${esc(descriptor.revision)}" data-action="${esc(action)}" data-value="${esc(String(value))}"><span>${esc(label)}</span>${report ? `<small>${esc(report)}</small>` : ''}</button>`;
      }).join('') + '</div>';
    }
    if (content.query) html += `<p class="muted">Filter: ${esc(content.query)}</p>`;
    if (!html) html = `<pre class="code-block">${esc(formatJson(content, 6000))}</pre>`;
    return html;
  }
  let html = '';
  const contentKind = K(content.kind);
  if (contentKind === 'external-tool' && content['tool-name']) {
    html += `<div class="content-kicker">External tool: <strong>${esc(content['tool-name'])}</strong></div>`;
  } else if (contentKind && contentKind !== 'approval') {
    html += `<div class="content-kicker">${esc(contentKind)}</div>`;
  }
  if (content.description) html += `<p>${esc(content.description)}</p>`;
  if (content.entry) html += `<pre class="code-block">${esc(content.entry)}</pre>`;
  if (content.hint) html += `<p class="hint">${esc(content.hint)}</p>`;
  if (Array.isArray(content.fields) && content.fields.length) {
    html += '<div class="field-table">' + content.fields.map((field) => `<div class="field-row"><div class="field-name">${esc(field.name)}</div><pre class="field-value">${esc(field.value)}</pre></div>`).join('') + '</div>';
  }
  if (content['fields-cut-p']) {
    html += `<p class="warning">The preview omits some fields (${esc(content['field-count'] ?? '?')} total). <button class="btn small" data-interaction-detail="${esc(descriptor.id)}" data-revision="${esc(descriptor.revision)}">Load full detail</button></p>`;
  }
    if (Array.isArray(content.choices) && content.choices.length) {
      html += '<div class="choice-list">' + content.choices.map((choice) => {
        const id = choice.id ?? choice.value ?? choice.label ?? choice.name ?? '';
        const label = choice.label ?? choice.name ?? choice.id ?? '';
        const description = choice.description ?? choice.report ?? '';
        return `<button class="choice-btn" data-interaction-choice="${esc(descriptor.id)}" data-revision="${esc(descriptor.revision)}" data-action="choose" data-value="${esc(String(id))}"><span>${esc(label)}</span>${description ? `<small>${esc(description)}</small>` : ''}</button>`;
      }).join('') + '</div>';
    }
  if (descriptor['detail-available-p'] && !content['fields-cut-p']) {
    html += `<p><button class="btn small" data-interaction-detail="${esc(descriptor.id)}" data-revision="${esc(descriptor.revision)}">Show full detail</button></p>`;
  }
  const detailKey = `${descriptor.id}:${descriptor.revision}`;
  if (state.interactionDetails[detailKey]) {
    html += `<div class="interaction-detail">${esc(state.interactionDetails[detailKey])}</div>`;
  }
  if (!html) html = `<pre class="code-block">${esc(formatJson(content, 6000))}</pre>`;
  return html;
}

function renderInteractions() {
  const panel = $('#interaction-panel');
  if (!panel) return;
  const list = getInteractions();
  if (!list.length) {
    panel.innerHTML = '';
    return;
  }
  panel.innerHTML = list.map((descriptor) => {
    const kind = K(descriptor.kind) || 'interaction';
    const content = descriptor.content || {};
    const actions = Array.isArray(descriptor.actions) ? descriptor.actions : [];
    const contentChoices = Array.isArray(content.choices) ? content.choices : [];
    const actionsHtml = [];
    for (const action of actions) {
      const actionId = K(action.id) || '';
      if (!actionId) continue;
        if (actionId === 'choose' && contentChoices.length) continue;
      const schema = answerSchemaFor(descriptor, actionId);
      const type = schemaType(schema);
      let inputHtml = '';
      if (type === 'string') inputHtml = `<input class="action-input" data-action-input="${esc(actionId)}" placeholder="${esc(action.description || 'Value')}">`;
      else if (type === 'integer' || type === 'number') inputHtml = `<input class="action-input" type="number" data-action-input="${esc(actionId)}" placeholder="${esc(action.description || 'Number')}">`;
      else if (type === 'boolean') inputHtml = `<label class="toggle-chip"><input type="checkbox" data-action-input="${esc(actionId)}"><span>Yes</span></label>`;
      const lower = actionId.toLowerCase();
      const cls = lower === 'cancel' || lower === 'deny' || lower === 'reject' || lower === 'abort' ? 'danger' : (lower === 'submit' || lower === 'approve' || lower === 'allow' ? 'primary' : '');
      actionsHtml.push(`<div class="action-row">${inputHtml}<button class="btn ${cls}" data-interaction-action="${esc(descriptor.id)}" data-revision="${esc(descriptor.revision)}" data-action="${esc(actionId)}" data-schema-type="${esc(type)}">${esc(action.label || actionId)}</button>${action.description ? `<small>${esc(action.description)}</small>` : ''}</div>`);
    }
    return `<section class="interaction-card ${esc(kind)}">
      <div class="interaction-header"><span class="badge warning">${esc(kind)}</span><strong>${esc(descriptor.title || kind)}</strong><span class="muted">rev ${esc(descriptor.revision)}</span></div>
      <div class="interaction-content">${renderInteractionContent(descriptor)}</div>
      ${actionsHtml.join('')}
    </section>`;
  }).join('');
}

async function submitInteractionAnswer(id, revision, action, value) {
  try {
    await channelApi('answer-interaction', { interactionId: id, revision: Number(revision), action, value });
    toast('Answer sent.', 'success', 2200);
  } catch (error) {
    showError(error);
  }
}

async function loadInteractionDetail(id, revision) {
  const key = `${id}:${revision}`;
  try {
    let offset = 0;
    let parts = '';
    for (let i = 0; i < 64; i++) {
      const result = await channelApi('interaction-detail', { interactionId: id, revision: Number(revision), offset, limit: 4000 });
      parts += result.text ?? '';
      if (result.next === null || result.next === undefined) break;
      offset = Number(result.next);
      if (!Number.isFinite(offset)) break;
    }
    state.interactionDetails[key] = parts;
    scheduleRender('interactions');
  } catch (error) {
    showError(error);
  }
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

function channelMatchesFilter(row, filter) {
  if (!filter) return true;
  const haystack = [row.title, row.name, row['display-id'], row['channel-id'], row.workspace, row.path, row.preview, row.model, row['channel-path']]
    .filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(filter);
}

function renderSidebar() {
  const list = $('#channel-list');
  if (!list) return;
  const records = state.catalogue?.records || [];
  const filter = state.sidebarFilter.trim().toLowerCase();
  const workspaces = new Map();
  const channels = [];
  const channelsById = new Map();
  for (const row of records) {
    const kind = K(row.kind);
    if (kind === 'workspace' && row.path) workspaces.set(row.path, row.name || row.path);
    if (kind === 'channel' && row['channel-id'] !== undefined && row['channel-id'] !== null) {
      channels.push(row);
      channelsById.set(String(row['channel-id']), row);
    }
  }
  const visibleChannels = channels.filter((row) => channelMatchesFilter(row, filter));
  const visibleIds = new Set(visibleChannels.map((row) => String(row['channel-id'])));
  const rootCache = new Map();
  function rootChannel(row) {
    const id = String(row['channel-id']);
    if (rootCache.has(id)) return rootCache.get(id);
    let current = row;
    const seen = new Set([id]);
    while (current) {
      const parentId = current.parent === undefined || current.parent === null ? null : String(current.parent);
      const parent = parentId ? channelsById.get(parentId) : null;
      if (!parent || seen.has(parentId)) break;
      seen.add(parentId);
      current = parent;
    }
    rootCache.set(id, current);
    return current;
  }
  const groups = new Map();
  const childrenByParent = new Map();
  for (const row of visibleChannels) {
    const root = rootChannel(row);
    const key = root.workspace || root.path || '(unknown workspace)';
    if (!groups.has(key)) {
      const name = workspaces.get(key) || String(key).split('/').filter(Boolean).pop() || key;
      groups.set(key, { key, name, roots: [], count: 0, latest: 0 });
    }
    const group = groups.get(key);
    group.count += 1;
    group.latest = Math.max(group.latest, Number(row['last-activity-at'] || row['updated-at'] || 0));
    const rowId = String(row['channel-id']);
    const parentId = row.parent === undefined || row.parent === null ? null : String(row.parent);
    const parent = parentId && visibleIds.has(parentId) ? channelsById.get(parentId) : null;
    if (parent && parentId !== rowId) {
      if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
      childrenByParent.get(parentId).push(row);
    } else {
      group.roots.push(row);
    }
  }
  const sortedGroups = Array.from(groups.values()).sort((a, b) => b.latest - a.latest);
  if (!sortedGroups.length) {
    list.innerHTML = `<div class="sidebar-empty">${filter ? 'No channels match that filter.' : 'No channels yet.'}</div>`;
    return;
  }
  const byActivity = (a, b) => Number(b['last-activity-at'] || b['updated-at'] || 0) - Number(a['last-activity-at'] || a['updated-at'] || 0);
  const html = [];
  const renderChannel = (row, depth, ancestry) => {
    const channelId = row['channel-id'];
    const channelKey = String(channelId);
    const active = channelId === state.activeChannelId;
    const live = row['live-p'] === true;
    const shownDepth = Math.min(depth, 8);
    const title = row.title || row.name || row['display-id'] || channelId;
    const displayId = row['display-id'] || channelId;
    const preview = String(row.preview || '').replace(/\s+/g, ' ').slice(0, 160);
    const meta = [displayId, row.model, row['user-turn-count'] ? `${row['user-turn-count']} turns` : null].filter(Boolean).join(' · ');
    const children = (childrenByParent.get(channelKey) || [])
      .filter((child) => !ancestry.has(String(child['channel-id'])))
      .slice()
      .sort(byActivity);
    const hasChildren = children.length > 0;
    const collapsed = hasChildren && !filter && state.collapsedChannels.has(channelKey);
    const toggleHtml = hasChildren && !filter
      ? `<button class="channel-toggle" type="button" data-channel-toggle="${esc(channelId)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${collapsed ? 'Expand' : 'Collapse'} subchannels" title="${collapsed ? 'Expand' : 'Collapse'} subchannels">${collapsed ? '▸' : '▾'}</button>`
      : '<span class="channel-toggle-spacer" aria-hidden="true"></span>';
    html.push(`<div class="channel-row" style="--depth:${shownDepth}">
      ${toggleHtml}
      <button class="channel-item${active ? ' active' : ''}" data-channel-id="${esc(channelId)}" title="${esc(row['channel-path'] || title)}">
        <span class="live-dot ${live ? 'live' : ''}"></span>
        <span class="channel-item-main">
          <span class="channel-item-title">${depth > 0 ? '<span class="channel-tree-mark">└ </span>' : ''}${esc(title)}</span>
          <span class="channel-item-meta">${esc(meta)}</span>
          ${preview ? `<span class="channel-item-preview">${esc(preview)}</span>` : ''}
        </span>
        <span class="channel-item-time">${esc(formatRelative(row['last-activity-at'] || row['updated-at']))}</span>
      </button>
    </div>`);
    if (!hasChildren || collapsed) return;
    for (const child of children) {
      const childId = String(child['channel-id']);
      const nextAncestry = new Set(ancestry);
      nextAncestry.add(childId);
      renderChannel(child, depth + 1, nextAncestry);
    }
  };
  for (const group of sortedGroups) {
    const collapsed = !filter && state.collapsedGroups.has(group.key);
    html.push(`<button class="sidebar-group" type="button" data-group-key="${esc(group.key)}" title="${esc(group.key)}" aria-expanded="${collapsed ? 'false' : 'true'}"><span class="group-mark">${collapsed ? '[+]' : '[-]'}</span><span class="group-name">${esc(group.name)}</span><span class="group-count">${group.count}</span></button>`);
    if (collapsed) continue;
    group.roots.sort(byActivity);
    for (const root of group.roots) renderChannel(root, 0, new Set([String(root['channel-id'])]));
  }
  list.innerHTML = html.join('');
}

function closeMobileSidebar() {
  if (window.innerWidth <= 900) document.body.classList.remove('sidebar-open');
}

// ---------------------------------------------------------------------------
// Channel opening, events, transcript updates
// ---------------------------------------------------------------------------

function setActiveChannel(snapshot) {
  state.activeChannelId = snapshot.channelId;
  state.channel = {
    channelId: snapshot.channelId,
    incarnation: snapshot.incarnation,
    subscriptionId: snapshot.subscriptionId,
    state: snapshot.state || {},
    records: new Map(),
    judgments: Array.isArray(snapshot.judgments) ? snapshot.judgments : [],
    history: snapshot.history || { moreP: false, nextCursor: null, throughRecordSequence: null },
    epoch: snapshot.epoch ?? null,
    cursor: snapshot.cursor ?? null,
  };
  if (!Array.isArray(state.channel.state.interactions)) state.channel.state.interactions = [];
  for (const record of snapshot.records || []) putRecord(record);
    state.pendingUploads = [];
    state.interactionDetails = {};
    state.completions = [];
    state.completionIndex = -1;
    state.forceBottomNext = true;
    state.loadingOlder = false;
    state.sidebarFilter = '';
    const filter = $('#sidebar-filter'); if (filter) filter.value = '';
    const narrowLayout = window.matchMedia?.('(max-width: 900px)').matches ?? window.innerWidth <= 900;
    $('#channel-view')?.classList.toggle('channel-menu-open', !narrowLayout);
    const composerWrap = $('.composer-wrap');
    composerWrap?.classList.toggle('options-collapsed', narrowLayout);
    $('#btn-composer-options')?.setAttribute('aria-expanded', narrowLayout ? 'false' : 'true');
    $('#welcome')?.classList.add('hidden');
    $('#channel-view')?.classList.remove('hidden');
    renderHeaderAndToolbar();
    renderStateDetails();
    renderInteractions();
    renderAttachments();
    renderTranscript({ force: true });
    renderActivityStrip();
    renderSidebar();
    scheduleRender('header', 'transcript', 'interactions', 'details', 'sidebar');
    loadInputHistoryQuiet();
    closeMobileSidebar();
    autoloadHistory();
  }

function clearActiveChannel() {
  state.channel = null;
  state.activeChannelId = null;
  state.pendingUploads = [];
  state.interactionDetails = {};
  $('#channel-view')?.classList.add('hidden');
  $('#welcome')?.classList.remove('hidden');
  if (state.dialog) closeDialog();
  renderSidebar();
  localStorage.removeItem('autolith.lastChannel');
}

async function refreshWorld({ quiet = false } = {}) {
  try {
    const [info, catalogue] = await Promise.all([
      api('/info'),
      api('/catalogue?runtime=0&details=1'),
    ]);
    state.info = info;
    state.catalogue = catalogue;
    renderTopStatus();
    renderSidebar();
    if (!state.channel) {
      const status = $('#welcome-status');
      if (status) status.textContent = info?.server ? `Connected to Autolith ${info.server['server-version'] || '?'} · PID ${info.status?.pid ?? '?'}` : 'Waiting for the world server…';
    }
    if (state.channel) renderHeaderAndToolbar();
  } catch (error) {
    if (!quiet) showError(error);
  }
}

function scheduleCatalogueRefresh() {
  if (state.catalogueTimer) clearTimeout(state.catalogueTimer);
  state.catalogueTimer = setTimeout(() => { state.catalogueTimer = null; refreshWorld({ quiet: true }); }, 350);
}

async function openChannel(params, { silent = false } = {}) {
  try {
    if (!silent) toast('Opening channel…', 'info', 1800);
    const result = await api('/open', { method: 'POST', body: params });
    state.openProgress = null;
    setActiveChannel(result.snapshot);
    localStorage.setItem('autolith.lastChannel', result.channelId);
    scheduleCatalogueRefresh();
    return result;
  } catch (error) {
    state.openProgress = null;
    renderTopStatus();
    if (!silent) showError(error);
    throw error;
  }
}

function applyTranscriptEvent(data) {
  if (!data || !state.channel) return;
  const op = K(data.op);
  if (op === 'insert') {
    for (const record of data.records || []) putRecord(record);
  } else if (op === 'append') {
    const key = recordKey(data.id);
    const record = state.channel.records.get(key);
    if (!record || !record.data) { reloadChannelSnapshot(); return; }
    const current = String(record.data.text ?? '');
    const start = Number.isFinite(Number(record.data.start)) ? Number(record.data.start) : 0;
    const offset = Number(data.offset);
    if (Number.isFinite(offset) && offset !== start + cpLength(current)) { reloadChannelSnapshot(); return; }
    let next = current + String(data.text ?? '');
    let nextStart = start;
    const retainFrom = Number(data['retain-from'] ?? 0);
    if (Number.isFinite(retainFrom) && retainFrom > nextStart) {
      const drop = Math.min(cpLength(next), retainFrom - nextStart);
      next = cpSlice(next, drop, cpLength(next));
      nextStart = retainFrom;
    }
    record.data = { ...record.data, text: next, start: nextStart, end: nextStart + cpLength(next) };
    state.channel.records.set(key, record);
  } else if (op === 'replace') {
    for (const id of data['remove-ids'] || []) state.channel.records.delete(recordKey(id));
    for (const record of data.records || []) putRecord(record);
  }
}

let snapshotReloadTimer = null;
async function reloadChannelSnapshot() {
  if (!state.channel || snapshotReloadTimer) return;
  snapshotReloadTimer = setTimeout(async () => {
    snapshotReloadTimer = null;
    if (!state.channel) return;
    try {
      const snapshot = await api(`/channel/${encodeURIComponent(state.channel.channelId)}`);
      setActiveChannel(snapshot);
    } catch (error) {
      showError(error);
    }
  }, 50);
}

function upsertInteraction(descriptor) {
  if (!descriptor || descriptor.id === undefined) return;
  const list = channelState().interactions;
  const id = String(descriptor.id);
  const index = list.findIndex((entry) => String(entry.id) === id);
  if (index >= 0) list[index] = descriptor;
  else list.push(descriptor);
}

function settleInteraction(data) {
  if (!data || data.id === undefined) return;
  const list = channelState().interactions;
  const id = String(data.id);
  const index = list.findIndex((entry) => String(entry.id) === id);
  if (index < 0) return;
  const current = list[index];
  if (data.revision !== undefined && current.revision !== undefined && Number(data.revision) !== Number(current.revision)) return;
  const status = K(data.status);
  const isRestart = K(current.kind) === 'restart';
  if (status === 'accepted' && isRestart) {
    list[index] = { ...current, 'settled-status': status };
  } else {
    list.splice(index, 1);
  }
}

function handleChannelEvent(event) {
  if (!state.channel || event.channelId !== state.activeChannelId) return;
  const st = channelState();
  const topic = event.topic;
  const data = event.data;
  if (topic === 'state') {
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      Object.assign(st, data);
      if (!Array.isArray(st.interactions)) st.interactions = [];
    }
    scheduleRender('header');
  } else if (topic === 'transcript') {
    applyTranscriptEvent(data);
    scheduleRender('transcript');
  } else if (topic === 'activities') {
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if ('activities' in data) st.activities = data.activities;
      if ('live-job-count' in data) st['live-job-count'] = data['live-job-count'];
    }
    scheduleRender('header');
  } else if (topic === 'judgments') {
    state.channel.judgments = Array.isArray(data) ? data : (data ? [data] : []);
    scheduleRender('details');
  } else if (topic === 'interaction-opened' || topic === 'interaction-updated') {
    upsertInteraction(data);
    scheduleRender('interactions');
  } else if (topic === 'interaction-settled') {
    settleInteraction(data);
    scheduleRender('interactions');
  } else if (topic === 'work-finished') {
    handleWorkFinished(data);
    scheduleRender('header');
  } else if (topic === 'detach') {
    toast('Channel detached.', 'warning');
  }
}

function handleWorkFinished(data) {
  if (!data || typeof data !== 'object') return;
  const outcome = K(data.outcome);
  if (outcome === 'failed' || outcome === 'cancelled') {
    const message = data.result?.error || data.error || data.message || `Work ${outcome}.`;
    toast(String(message), outcome === 'cancelled' ? 'warning' : 'error', 5000);
  }
}

function handleEvent(event) {
  switch (event.type) {
    case 'connection':
      setConnection(event.status);
      if (event.status === 'connected') { scheduleCatalogueRefresh(); if (state.channel) reloadChannelSnapshot(); }
      break;
    case 'world-change':
      scheduleCatalogueRefresh();
      break;
    case 'open-progress':
      state.openProgress = { data: event.data, operationId: event.operationId };
      renderTopStatus();
      break;
    case 'channel-opened':
      if (event.channelId === state.activeChannelId) setActiveChannel(event.snapshot);
      scheduleCatalogueRefresh();
      break;
    case 'channel-event':
      handleChannelEvent(event);
      break;
    case 'channel-closed':
      if (event.channelId === state.activeChannelId) clearActiveChannel();
      scheduleCatalogueRefresh();
      break;
    case 'error':
      if (event.error?.message) toast(event.error.message, 'error', 5000);
      break;
    default:
      break;
  }
}

function connectEvents() {
  const source = new EventSource('/api/events');
  source.onopen = () => setConnection('connected');
  source.onmessage = (message) => {
    let event;
    try { event = JSON.parse(message.data); } catch { return; }
    handleEvent(event);
  };
  source.onerror = () => setConnection('reconnecting');
  return source;
}

async function refreshInfoOnly() {
  try {
    state.info = await api('/info');
    renderTopStatus();
  } catch { /* ignore */ }
}

async function loadOlderHistory() {
  if (!state.channel || state.loadingOlder) return false;
  const channelId = state.channel.channelId;
  const history = state.channel.history || {};
  if (!history.moreP) return false;
  const transcript = $('#transcript');
  const anchorHeight = transcript?.scrollHeight ?? 0;
  const anchorTop = transcript?.scrollTop ?? 0;
  state.loadingOlder = true;
  renderTranscriptTop();
  try {
    const result = await channelApi('history', { before: history.nextCursor, limit: 100 });
    if (!state.channel || state.channel.channelId !== channelId) {
      state.loadingOlder = false;
      return false;
    }
    const records = Array.isArray(result.records) ? result.records : [];
    for (const record of records) putRecord(record);
    state.channel.history = {
      ...state.channel.history,
      moreP: Boolean(result['more-p']),
      nextCursor: result['next-cursor'] ?? null,
      throughRecordSequence: result['through-record-sequence'] ?? state.channel.history.throughRecordSequence,
    };
    state.loadingOlder = false;
    renderTranscript({ anchorHeight, anchorTop });
    return records.length > 0;
  } catch (error) {
    state.loadingOlder = false;
    renderTranscriptTop();
    showError(error);
    return false;
  }
}

async function autoloadHistory() {
  if (!state.channel) return;
  const channelId = state.channel.channelId;
  while (state.channel?.channelId === channelId && state.channel.history?.moreP && currentRecordsSorted().length < HISTORY_MIN_RECORDS) {
    const recordCount = state.channel.records.size;
    const loaded = await loadOlderHistory();
    if (!state.channel || state.channel.channelId !== channelId) break;
    if (!loaded || state.channel.records.size <= recordCount) break;
  }
}

function maybeLoadOlderOnScroll(el) {
  if (!state.channel || state.loadingOlder) return;
  const history = state.channel.history || {};
  if (!history.moreP) return;
  if (currentRecordsSorted().length < HISTORY_MIN_RECORDS) return;
  if (el.scrollTop <= 120) loadOlderHistory();
}

// ---------------------------------------------------------------------------
// Composer, attachments, completion, input history
// ---------------------------------------------------------------------------

function updateComposerHint() {
  const hint = $('#composer-hint');
  if (!hint) return;
  const input = $('#composer-input');
  const text = input?.value || '';
  const st = channelState();
  const parts = [];
  if (/^\s*\(/.test(text)) parts.push('Lisp form: sent with :evaluate');
  else if (text.trim()) parts.push('Enter sends · Shift+Enter newline');
  if ($('#steer-toggle')?.checked) parts.push('steer at next safe boundary');
  if ($('#queue-toggle')?.checked) parts.push('queue as follow-up');
  if (st['turn-state'] && K(st['turn-state']) !== 'idle') parts.push(`turn ${K(st['turn-state'])}`);
  hint.textContent = parts.join(' · ');
}

function autoGrowComposer() {
  const input = $('#composer-input');
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 240) + 'px';
}

function renderAttachments() {
  const list = $('#attachment-list');
  if (!list) return;
  if (!state.pendingUploads.length) { list.innerHTML = ''; return; }
  list.innerHTML = state.pendingUploads.map((upload, index) => `<span class="attachment-chip">${upload.preview ? `<img src="${esc(upload.preview)}" alt="">` : ''}<span>${esc(upload.name || upload.id)}</span><button data-remove-upload="${index}" aria-label="Remove attachment">✕</button></span>`).join('');
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

async function uploadFiles(files) {
  if (!state.channel) return;
  const channelId = state.channel.channelId;
  for (const file of files) {
    try {
      toast(`Uploading ${file.name}…`, 'info', 1600);
      const content = await fileToBase64(file);
      const result = await api(`/channel/${encodeURIComponent(channelId)}/upload`, { method: 'POST', body: { name: file.name, mime: file.type || undefined, content } });
      const id = result?.resourceId || result?.['resource-id'] || result?.resource_id;
      if (!id) throw new Error('Upload did not return a resource identifier.');
      state.pendingUploads.push({ id, name: file.name, mime: file.type, preview: URL.createObjectURL(file) });
      renderAttachments();
    } catch (error) {
      showError(error);
    }
  }
}

function resetComposer() {
  const input = $('#composer-input');
  if (input) { input.value = ''; autoGrowComposer(); }
  for (const upload of state.pendingUploads) {
    if (upload.preview) { try { URL.revokeObjectURL(upload.preview); } catch { /* ignore */ } }
  }
  state.pendingUploads = [];
  renderAttachments();
  $('#steer-toggle').checked = false;
  $('#queue-toggle').checked = false;
  hideCompletions();
  updateComposerHint();
}

async function submitComposer() {
  if (!state.channel) return;
  const input = $('#composer-input');
  const text = input.value;
  const uploads = state.pendingUploads.map((upload) => upload.id);
  if (!text.trim() && !uploads.length) return;
  const channelId = state.channel.channelId;
  const body = {
    text,
    uploads,
    steer: $('#steer-toggle')?.checked || false,
    queue: $('#queue-toggle')?.checked || false,
  };
  const sendBtn = $('#btn-send');
  if (sendBtn) sendBtn.disabled = true;
  try {
    const result = await api(`/channel/${encodeURIComponent(channelId)}/submit`, { method: 'POST', body });
    const draft = text;
    resetComposer();
    if (draft.trim()) state.inputHistory.push(draft);
    if (result?.status) {
      const status = K(result.status);
      if (status !== 'admitted') toast(`Input ${status}.`, 'info', 2000);
    }
  } catch (error) {
    showError(error);
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
}

async function stopActiveTurn() {
  if (!state.channel) return;
  const token = channelState()['turn-token'];
  try {
    await channelApi('interrupt-turn', { turnToken: token });
    toast('Interrupt requested.', 'info', 2200);
  } catch (error) {
    showError(error);
  }
}

async function cancelQueuedInput(submissionId) {
  try {
    await channelApi('cancel-input', { submissionId, returnDraft: true });
    toast('Input cancelled.', 'success', 2200);
  } catch (error) {
    showError(error);
  }
}

function hideCompletions() {
  state.completions = [];
  state.completionIndex = -1;
  state.completionToken = null;
  const popup = $('#completion-popup');
  if (popup) { popup.innerHTML = ''; popup.classList.add('hidden'); }
}

function renderCompletionPopup() {
  const popup = $('#completion-popup');
  if (!popup) return;
  if (!state.completions.length) { popup.innerHTML = ''; popup.classList.add('hidden'); return; }
  popup.classList.remove('hidden');
  popup.innerHTML = state.completions.map((item, index) => `<button class="completion-item${index === state.completionIndex ? ' selected' : ''}" data-completion-index="${index}">
    <span class="completion-name">${esc(item.name)}</span>
    ${item.description ? `<span class="completion-desc">${esc(item.description)}</span>` : ''}
  </button>`).join('');
}

function completionContext() {
  const input = $('#composer-input');
  if (!input) return null;
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const match = before.match(/(^|\s)(@?[^\s@]*)$/);
  if (!match) return null;
  const raw = match[2];
  if (!raw) return null;
  let kind = null;
  if (raw.startsWith('@')) kind = 'mention';
  else if (raw.includes('/')) kind = 'path';
  if (!kind) return null;
  return { kind, query: raw, start: pos - raw.length, end: pos };
}

async function updateCompletions(force = false) {
  if (!state.channel) return;
  const ctx = completionContext();
  if (!ctx) { hideCompletions(); return; }
  const channelId = state.channel.channelId;
  const requestId = ++completionQueryId;
  try {
    const result = await api(`/channel/${encodeURIComponent(channelId)}/complete`, { method: 'POST', body: { kind: ctx.kind, query: ctx.query, limit: 32 } });
    if (requestId !== completionQueryId) return;
    const items = Array.isArray(result.items) ? result.items : [];
    state.completions = items;
    state.completionIndex = items.length ? 0 : -1;
    state.completionToken = { ...ctx, channelId };
    if (!items.length && force) toast('No completions.', 'info', 1800);
    renderCompletionPopup();
  } catch (error) {
    if (force) showError(error);
    hideCompletions();
  }
}

function scheduleCompletions() {
  if (state.completionTimer) clearTimeout(state.completionTimer);
  state.completionTimer = setTimeout(() => { state.completionTimer = null; updateCompletions(false); }, 220);
}

function applyCompletion(index = 0) {
  const item = state.completions[index];
  const token = state.completionToken;
  if (!item || !token) return;
  const input = $('#composer-input');
  if (!input) return;
  if (state.channel && token.channelId !== state.channel.channelId) { hideCompletions(); return; }
  const value = input.value;
  const insert = item.name;
  input.value = value.slice(0, token.start) + insert + value.slice(token.end);
  const cursor = token.start + insert.length;
  input.setSelectionRange(cursor, cursor);
  autoGrowComposer();
  updateComposerHint();
  hideCompletions();
  input.focus();
}

async function loadInputHistoryQuiet() {
  if (!state.channel) return;
  try {
    const result = await channelApi('input-history', { limit: 100 });
    const entries = Array.isArray(result.entries) ? result.entries : [];
    state.inputHistory = entries.map((entry) => (typeof entry === 'string' ? entry : entry?.text ?? '')).filter(Boolean);
  } catch { /* the history dialog can retry later */ }
}

// ---------------------------------------------------------------------------
// Dialog plumbing and dialog renderers are defined below.
// ---------------------------------------------------------------------------

function clearAuthPolling() {
  if (authPollTimer) {
    clearInterval(authPollTimer);
    authPollTimer = null;
  }
}

function closeDialog() {
  clearAuthPolling();
  state.dialog = null;
  const root = $('#modal-root');
  if (root) {
    root.classList.remove('open');
    root.innerHTML = '';
  }
}

const DIALOG_TITLES = {
  'new-channel': 'Start a new channel',
  'open-channel': 'Open a channel',
  'channel-actions': 'Channel actions',
  'resources': 'Read a resource',
  'settings': 'Models and settings',
  'facts': 'Facts',
  'jobs': 'Jobs',
  'commands': 'Commands and tools',
  'auth': 'Authentication',
  'onboarding': 'Onboarding',
  'input-history': 'Input history',
  'world': 'World server',
};

function renderDialog() {
  const root = $('#modal-root');
  if (!root) return;
  if (!state.dialog) {
    root.classList.remove('open');
    root.innerHTML = '';
    return;
  }
  root.classList.add('open');
  const dialog = state.dialog;
  const title = DIALOG_TITLES[dialog.name] || dialog.name;
  let body;
  if (dialog.loading) {
    body = '<div class="dialog-loading"><span class="spinner"></span> Loading…</div>';
  } else if (dialog.error) {
    body = `<div class="dialog-error">${esc(dialog.error)}</div><div class="form-actions"><button class="btn" data-dialog-close>Close</button></div>`;
  } else {
    body = renderDialogBody();
  }
  root.innerHTML = `<div class="modal-backdrop"><div class="modal-card" role="dialog" aria-modal="true"><div class="modal-header"><h2>${esc(title)}</h2><button class="icon-btn" data-dialog-close aria-label="Close dialog">✕</button></div><div class="modal-body">${body}</div></div></div>`;
}

function renderDialogBody() {
  const dialog = state.dialog;
  switch (dialog.name) {
    case 'new-channel': return renderNewChannelDialog(dialog.payload || {});
    case 'open-channel': return renderOpenChannelDialog();
    case 'channel-actions': return renderChannelActionsDialog();
    case 'resources': return renderResourcesDialog(dialog.ui || {});
    case 'settings': return renderSettingsDialog(dialog.data || {}, dialog.ui || {});
    case 'facts': return renderFactsDialog(dialog.ui || {});
    case 'jobs': return renderJobsDialog(dialog.ui || {});
    case 'commands': return renderCommandsDialog(dialog.data || {}, dialog.ui || {});
    case 'auth': return renderAuthDialog(dialog.data || {}, dialog.ui || {});
    case 'onboarding': return renderOnboardingDialog(dialog.data || {}, dialog.ui || {});
    case 'input-history': return renderInputHistoryDialog(dialog.data || {});
    case 'world': return renderWorldDialog(dialog.data || {});
    default: return '<div class="dialog-error">Unknown dialog.</div>';
  }
}

async function loadDialogData(name) {
  switch (name) {
    case 'settings': {
      const [settings, models] = await Promise.all([channelApi('settings'), channelApi('models')]);
      return { settings, models };
    }
    case 'facts': {
      const ui = state.dialog?.ui || {};
      return channelApi('facts', { scope: ui.scope || 'all', query: ui.query || '' });
    }
    case 'jobs': return channelApi('jobs', { limit: 100 });
    case 'commands': return channelApi('operations');
    case 'auth': return channelApi('auth-providers');
    case 'onboarding': return channelApi('onboarding-state');
    case 'input-history': return channelApi('input-history', { limit: 100 });
    case 'world': return api('/info');
    default: return null;
  }
}

function initializeDialogUi(name, data, payload = {}) {
  const ui = {};
  if (name === 'settings') {
    ui.modelFilter = '';
  } else if (name === 'facts') {
    ui.scope = 'all';
    ui.query = '';
    ui.items = Array.isArray(data?.items) ? data.items : [];
    ui.total = data?.total ?? ui.items.length;
    ui.unfilteredTotal = data?.['unfiltered-total'] ?? ui.total;
    ui.selectedId = null;
    ui.record = null;
    ui.editing = null;
  } else if (name === 'jobs') {
    ui.selectedId = null;
    ui.job = null;
    ui.transcript = null;
    ui.output = 'structured';
  } else if (name === 'commands') {
    ui.filter = '';
    const items = Array.isArray(data?.items) ? data.items : [];
    ui.selected = items.length ? items[0].name : null;
    ui.resultMessage = null;
  } else if (name === 'auth') {
    ui.selected = null;
    ui.challenge = null;
    ui.authId = null;
    ui.status = null;
    ui.message = null;
  } else if (name === 'onboarding') {
    ui.message = null;
  } else if (name === 'resources') {
    ui.uri = payload.uri || 'workspace:.';
    ui.startLine = '';
    ui.lineCount = '';
    ui.byteOffset = '';
    ui.byteCount = '';
    ui.result = null;
    ui.error = null;
  } else if (name === 'world') {
    ui.message = null;
  }
  return ui;
}

async function openDialog(name, payload = {}) {
  clearAuthPolling();
  state.dialog = { name, payload, loading: true, data: null, error: null, ui: {} };
  renderDialog();
  if (['new-channel', 'open-channel', 'channel-actions', 'resources'].includes(name)) {
    state.dialog.loading = false;
    state.dialog.ui = initializeDialogUi(name, null, payload);
    renderDialog();
    return;
  }
  try {
    const data = await loadDialogData(name);
    if (!state.dialog || state.dialog.name !== name) return;
    state.dialog.loading = false;
    state.dialog.data = data;
    state.dialog.ui = initializeDialogUi(name, data, payload);
    renderDialog();
  } catch (error) {
    if (!state.dialog || state.dialog.name !== name) return;
    state.dialog.loading = false;
    state.dialog.error = error.message || String(error);
    renderDialog();
  }
}

async function reloadDialogData() {
  if (!state.dialog) return;
  const name = state.dialog.name;
  const data = await loadDialogData(name);
  if (!state.dialog || state.dialog.name !== name) return;
  state.dialog.data = data;
  if (name === 'facts' && state.dialog.ui) {
    state.dialog.ui.items = Array.isArray(data?.items) ? data.items : [];
    state.dialog.ui.total = data?.total ?? state.dialog.ui.items.length;
    state.dialog.ui.unfilteredTotal = data?.['unfiltered-total'] ?? state.dialog.ui.total;
  }
  renderDialog();
}

// ---- Individual dialogs ----------------------------------------------------

function renderNewChannelDialog(payload) {
  const modes = channelState()['permission-modes'] || [':ask', ':auto', ':sandboxed', ':full-access'];
  const directory = payload.directory || channelState().workspace || '';
  const options = modes.map((mode) => {
    const value = K(mode);
    return `<option value="${esc(value)}">${esc(value)}</option>`;
  }).join('');
  return `<form id="dialog-form" data-dialog-form="new-channel" class="form-grid">
    <div class="form-row"><label>Workspace directory</label><input name="directory" required placeholder="/home/arc/active/project" value="${esc(directory)}"></div>
    <div class="form-row"><label>Permission mode</label><select name="permissionMode">${options}</select></div>
    <p class="muted">This starts a new channel in the selected directory on the world server.</p>
    <div class="form-actions"><button type="button" class="btn" data-dialog-close>Cancel</button><button type="submit" class="btn primary">Start channel</button></div>
  </form>`;
}

function renderOpenChannelDialog() {
  return `<form id="dialog-form" data-dialog-form="open-channel" class="form-grid">
    <div class="form-row"><label>Channel ID, name, @agent, or path</label><input name="channel" autofocus placeholder="J-4u8YgT or hygienic-abelson or /workspace/name"></div>
    <div class="form-actions"><button type="button" class="btn" data-dialog-close>Cancel</button><button type="button" class="btn" data-dialog-action="open-latest">Open latest channel</button><button type="submit" class="btn primary">Open</button></div>
  </form>`;
}

function renderChannelActionsDialog() {
  if (!state.channel) return '<div class="dialog-error">No active channel.</div>';
  const cid = state.channel.channelId;
  const st = channelState();
  const actions = [
    ['pause', 'Pause', 'Cancel active work and hold queued input.'],
    ['resume', 'Resume', 'Release paused queued work.'],
    ['park', 'Park', 'Serialize and release the hosted runtime.'],
    ['detach', 'Detach', 'Disconnect this terminal listener.'],
  ];
  const actionHtml = actions.map(([action, label, hint]) => `<button class="btn" data-dialog-action="channel-action" data-action="${action}" title="${esc(hint)}">${esc(label)}</button>`).join('');
  return `<div class="state-section">
      <h3>Channel ${esc(cid)}</h3>
      <div class="dialog-row">
        ${actionHtml}
        <button class="btn" data-dialog-action="channel-action" data-action="wake-channel">Wake</button>
        <button class="btn" data-dialog-action="channel-action" data-action="reload-snapshot">Reload snapshot</button>
        <button class="btn danger" data-dialog-action="channel-action" data-action="close">Close channel</button>
      </div>
      <p class="muted">Workspace: ${esc(st.workspace || '')}</p>
    </div>
    <div class="state-section">
      <h3>World</h3>
      <div class="dialog-row">
        <button class="btn" data-dialog-action="world-refresh">Refresh status</button>
        <button class="btn" data-dialog-action="world-quiesce">Quiesce all channels</button>
        <button class="btn danger" data-dialog-action="world-stop">Stop world server</button>
      </div>
      <p class="muted">World PID ${esc(state.info?.status?.pid ?? '?')}, Autolith ${esc(state.info?.server?.['server-version'] ?? '?')}.</p>
    </div>`;
}

function renderResourcesDialog(ui) {
  let resultHtml = '';
  if (ui.result) {
    let text = '';
    if (typeof ui.result.text === 'string') text = ui.result.text;
    else if (Array.isArray(ui.result.lines)) text = ui.result.lines.map((line) => (typeof line === 'string' ? line : line?.text ?? JSON.stringify(line))).join('\n');
    else if (typeof ui.result.content === 'string') text = ui.result.content;
    else text = formatJson(ui.result, 12000);
    resultHtml = `<div class="state-section"><h3>Result</h3>${ui.result.kind || ui.result.revision ? `<p class="muted">${ui.result.kind ? `kind: ${esc(K(ui.result.kind))}` : ''}${ui.result.revision ? ` · revision: ${esc(ui.result.revision)}` : ''}</p>` : ''}<pre class="code-block">${esc(text)}</pre></div>`;
  }
  if (ui.error) resultHtml += `<div class="dialog-error">${esc(ui.error)}</div>`;
  return `<form id="dialog-form" data-dialog-form="resource-read" class="form-grid">
    <div class="form-row"><label>Resource URI</label><input name="uri" value="${esc(ui.uri || 'workspace:.')}" placeholder="workspace:path or shell-log:..."></div>
    <div class="dialog-row">
      <div class="form-row"><label>Start line</label><input name="startLine" type="number" min="1" value="${esc(ui.startLine ?? '')}"></div>
      <div class="form-row"><label>Line count</label><input name="lineCount" type="number" min="1" value="${esc(ui.lineCount ?? '')}"></div>
      <div class="form-row"><label>Byte offset</label><input name="byteOffset" type="number" min="0" value="${esc(ui.byteOffset ?? '')}"></div>
      <div class="form-row"><label>Byte count</label><input name="byteCount" type="number" min="1" value="${esc(ui.byteCount ?? '')}"></div>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-dialog-close>Close</button><button type="submit" class="btn primary">Read</button></div>
  </form>${resultHtml}`;
}

function settingTruthy(value) {
  return value === true || value === 1 || K(value) === 'true' || value === 't';
}

function renderSettingControl(row) {
  const name = row.name;
  const type = K(row.type);
  const value = row.value;
  if (type === 'choice' && Array.isArray(row.options)) {
    const selectedValue = String(value);
    return `<select data-setting-value="${esc(name)}">${row.options.map((option) => `<option value="${esc(String(option))}"${String(option) === selectedValue ? ' selected' : ''}>${esc(K(option))}</option>`).join('')}</select>`;
  }
  if (type === 'boolean') {
    return `<label class="toggle-chip"><input type="checkbox" data-setting-value="${esc(name)}"${settingTruthy(value) ? ' checked' : ''}><span>${settingTruthy(value) ? 'Enabled' : 'Disabled'}</span></label>`;
  }
  if (type === 'number' || type === 'integer') {
    return `<input type="number" data-setting-value="${esc(name)}" value="${esc(value ?? '')}">`;
  }
  if (type === 'list' || Array.isArray(value)) {
    return `<input type="text" data-setting-value="${esc(name)}" value="${esc(Array.isArray(value) ? value.map(K).join(', ') : (value ?? ''))}">`;
  }
  return `<input type="text" data-setting-value="${esc(name)}" value="${esc(value ?? '')}">`;
}

function renderSettingsDialog(data, ui) {
  const settings = data.settings || {};
  const models = data.models || {};
  const settingRows = Array.isArray(settings.items) ? settings.items : [];
  const modelItems = Array.isArray(models.items) ? models.items : [];
  const currentModel = models.model || channelState().model || '';
  const currentProvider = models.provider || channelState().provider || '';
  const filter = ui.modelFilter || '';
  const modelHtml = modelItems.map((item) => {
    const id = item.id || item['selection-id'] || '';
    const provider = item.provider || '';
    const isCurrent = String(id) === String(currentModel) && (!provider || provider === currentProvider);
    const search = [id, provider, item.description].filter(Boolean).join(' ').toLowerCase();
    const cred = item['credential-stored-p'] ? 'key stored' : 'no stored key';
    const verified = item['recently-verified-p'] ? ' · verified' : '';
    return `<button class="dialog-list-item model-row${isCurrent ? ' selected' : ''}" data-dialog-action="select-model" data-model-id="${esc(id)}" data-provider="${esc(provider)}" data-search="${esc(search)}">
      <span><strong>${esc(id)}</strong>${item.provider ? ` <span class="badge">${esc(item.provider)}</span>` : ''}</span>
      <small>${esc(cred + verified + (item['context-window'] ? ` · ${formatTokens(item['context-window'])} ctx` : ''))}${item.description ? ` · ${esc(item.description)}` : ''}</small>
    </button>`;
  }).join('');
  const settingsHtml = settingRows.map((row) => {
    const adjustable = row['adjustable-p'] === true;
    const control = adjustable ? renderSettingControl(row) : `<span class="muted">${esc(row.value ?? 'n/a')}</span>`;
    return `<div class="dialog-card">
      <h3>${esc(row.label || row.name)} <span class="badge">${esc(row.group || row.name)}</span></h3>
      ${row.documentation ? `<p class="muted">${esc(row.documentation)}</p>` : ''}
      <div class="dialog-row">${control}${adjustable ? `<button class="btn small primary" data-dialog-action="save-setting" data-name="${esc(row.name)}" data-revision="${esc(row.revision ?? '')}">Save</button>` : `<span class="muted">${esc(row.reason || 'Fixed by configuration.')}</span>`}</div>
      <small class="muted">scope: ${esc(row.scope || '')}${row.source ? ` · source: ${esc(row.source)}` : ''}${row['adjustable-p'] === false ? '' : ''}</small>
    </div>`;
  }).join('');
  const permissionModes = channelState()['permission-modes'] || [];
  const currentPermission = String(channelState()['permission-mode'] || '');
  const permissionHtml = permissionModes.length ? `<div class="dialog-card"><h3>Permission mode</h3><div class="dialog-row"><select id="permission-select">${permissionModes.map((mode) => `<option value="${esc(String(mode))}"${String(mode) === currentPermission ? ' selected' : ''}>${esc(K(mode))}</option>`).join('')}</select><button class="btn primary small" data-dialog-action="set-permission">Apply</button></div></div>` : '';
  return `<div class="dialog-card">
      <h3>Current model</h3>
      <p><strong>${esc(currentProvider || 'no provider')}</strong> / ${esc(currentModel || 'no model')}${channelState().effort ? ` · effort ${esc(K(channelState().effort))}` : ''}</p>
      <input id="model-filter" class="filter-input" placeholder="Filter models…" value="${esc(filter)}">
      <div class="dialog-list" style="max-height:240px;overflow:auto;margin-top:8px">${modelHtml || '<div class="muted">No models returned.</div>'}</div>
    </div>
    ${permissionHtml}
    <details class="dialog-card"><summary><strong>Settings (${settingRows.length})</strong></summary><div class="dialog-list" style="margin-top:8px">${settingsHtml || '<div class="muted">No settings returned.</div>'}</div></details>`;
}

function renderFactsDialog(ui) {
  const items = Array.isArray(ui.items) ? ui.items : [];
  const record = ui.record;
  const editing = ui.editing;
  if (editing) {
    const scopes = ['workspace', 'global', 'personal'];
    return `<form id="dialog-form" data-dialog-form="fact-save" class="form-grid">
      <input type="hidden" name="factId" value="${esc(editing.factId ?? '')}">
      <input type="hidden" name="revision" value="${esc(editing.revision ?? '')}">
      <div class="form-row"><label>Scope</label><select name="scope">${scopes.map((scope) => `<option value="${scope}"${(editing.scope || 'workspace') === scope ? ' selected' : ''}>${scope}</option>`).join('')}</select></div>
      <div class="form-row"><label>Title</label><input name="title" required value="${esc(editing.title || '')}"></div>
      <div class="form-row"><label>Tags (comma separated)</label><input name="tags" value="${esc(editing.tags || '')}"></div>
      <div class="form-row"><label>Content</label><textarea name="content" required>${esc(editing.content || '')}</textarea></div>
      <div class="form-actions"><button type="button" class="btn" data-dialog-action="fact-cancel-edit">Cancel</button><button type="submit" class="btn primary">Save fact</button></div>
    </form>`;
  }
  const listHtml = items.map((item) => {
    const selected = String(item.id) === String(ui.selectedId);
    const tags = Array.isArray(item.tags) && item.tags.length ? ` · ${item.tags.join(', ')}` : '';
    return `<button class="dialog-list-item${selected ? ' selected' : ''}" data-dialog-action="fact-open" data-id="${esc(item.id)}">
      <span><strong>${esc(item.title || item.label || item.id)}</strong> <span class="badge">${esc(K(item.scope))}</span>${item.status ? ` <span class="badge">${esc(K(item.status))}</span>` : ''}</span>
      <small>${esc(item.id)}${item['updated-at'] ? ` · ${esc(formatRelative(item['updated-at']))}` : ''}${esc(tags)}</small>
    </button>`;
  }).join('');
  let detailHtml = '<div class="muted">Select a fact to view its proof and content.</div>';
  if (record) {
    const tags = Array.isArray(record.tags) ? record.tags.join(', ') : '';
    const assessment = record.assessment;
    const assessmentHtml = assessment ? (typeof assessment === 'object' ? `<pre class="code-block">${esc(formatJson(assessment, 5000))}</pre>` : `<p>${esc(assessment)}</p>`) : '';
    const proofHtml = record.proof ? `<pre class="code-block">${esc(formatJson(record.proof, 5000))}</pre>` : '';
    const dependents = Array.isArray(record.dependents) && record.dependents.length ? `<p>Dependents: ${record.dependents.map((item) => esc(item.title || item.id || '')).join(', ')}</p>` : '';
    const editable = record['editable-p'] === true;
    detailHtml = `<div class="dialog-card">
      <h3>${esc(record.label || record.title || record.id || ui.selectedId)}</h3>
      <dl class="kv-grid">
        <dt>ID</dt><dd>${esc(ui.selectedId)}</dd>
        <dt>URI</dt><dd>${esc(record.uri || '')}</dd>
        <dt>Scope</dt><dd>${esc(K(record.scope) || '')}</dd>
        <dt>Revision</dt><dd>${esc(record.revision || '')}</dd>
        <dt>Status</dt><dd>${esc(K(record.status) || '')}</dd>
        <dt>Editable</dt><dd>${editable ? 'yes' : 'no'}</dd>
        ${tags ? `<dt>Tags</dt><dd>${esc(tags)}</dd>` : ''}
      </dl>
      ${record['proposition-text'] ? `<pre class="code-block">${esc(record['proposition-text'])}</pre>` : ''}
      ${assessmentHtml ? `<h3>Assessment</h3>${assessmentHtml}` : ''}
      ${proofHtml ? `<h3>Proof</h3>${proofHtml}` : ''}
      ${dependents}
      <div class="form-actions">
        ${editable ? `<button class="btn" data-dialog-action="fact-edit">Edit</button><button class="btn danger" data-dialog-action="fact-forget">Forget</button>` : ''}
      </div>
    </div>`;
  }
  return `<div class="dialog-row">
      <input id="fact-query" class="filter-input" style="flex:1 1 180px" placeholder="Search facts…" value="${esc(ui.query || '')}">
      <select id="fact-scope">${['all', 'workspace', 'global', 'personal'].map((scope) => `<option value="${scope}"${(ui.scope || 'all') === scope ? ' selected' : ''}>${scope}</option>`).join('')}</select>
      <button class="btn small" data-dialog-action="facts-search">Search</button>
      <button class="btn small primary" data-dialog-action="fact-new">New fact</button>
    </div>
    <p class="muted">${esc(ui.total ?? items.length)} matching · ${esc(ui.unfilteredTotal ?? '?')} total</p>
    <div class="dialog-split">
      <div class="dialog-list" style="max-height:52dvh;overflow:auto">${listHtml || '<div class="muted">No facts found.</div>'}</div>
      <div>${detailHtml}</div>
    </div>`;
}

function renderJobTranscript(result) {
  if (!result) return '<div class="muted">Select a job to inspect its transcript.</div>';
  if (typeof result.text === 'string') return `<pre class="code-block">${esc(result.text)}</pre>`;
  if (Array.isArray(result.lines)) return `<pre class="code-block">${esc(result.lines.map((line) => (typeof line === 'string' ? line : line?.text ?? JSON.stringify(line))).join('\n'))}</pre>`;
  if (Array.isArray(result.records)) return `<pre class="code-block">${esc(formatJson(result.records, 12000))}</pre>`;
  return `<pre class="code-block">${esc(formatJson(result, 12000))}</pre>`;
}

function renderJobsDialog(ui) {
  const items = Array.isArray(ui.items) ? ui.items : [];
  const listHtml = items.map((item) => {
    const selected = String(item.id) === String(ui.selectedId);
    return `<button class="dialog-list-item${selected ? ' selected' : ''}" data-dialog-action="job-open" data-id="${esc(item.id)}">
      <span><strong>${esc(item.id)}</strong> <span class="badge">${esc(K(item.state))}</span></span>
      <small>${esc(item.role || '')}${item['elapsed-seconds'] !== undefined ? ` · ${esc(item['elapsed-seconds'])}s` : ''}${item['parent-id'] ? ` · parent ${esc(item['parent-id'])}` : ''}</small>
    </button>`;
  }).join('');
  let detail = '<div class="muted">Select a job to inspect it.</div>';
  if (ui.job) {
    const job = ui.job;
    detail = `<div class="dialog-card">
      <h3>${esc(job.id || ui.selectedId)} <span class="badge">${esc(K(job.state))}</span></h3>
      <dl class="kv-grid">${Object.entries(job).map(([key, value]) => {
        if (['id', 'state'].includes(key)) return '';
        const rendered = value && typeof value === 'object' ? `<pre class="code-block">${esc(formatJson(value, 3000))}</pre>` : esc(K(value));
        return `<dt>${esc(K(key))}</dt><dd>${rendered}</dd>`;
      }).join('')}</dl>
      <div class="form-actions">
        <button class="btn small" data-dialog-action="job-transcript" data-output="structured">Structured transcript</button>
        <button class="btn small" data-dialog-action="job-transcript" data-output="text">Text transcript</button>
        <button class="btn small danger" data-dialog-action="job-cancel" data-id="${esc(ui.selectedId)}">Cancel job</button>
      </div>
      <h3>Transcript (${esc(ui.output)})</h3>
      ${renderJobTranscript(ui.transcript)}
    </div>`;
  }
  return `<div class="dialog-row"><button class="btn small" data-dialog-action="jobs-refresh">Refresh jobs</button></div>
    <div class="dialog-split">
      <div class="dialog-list" style="max-height:52dvh;overflow:auto">${listHtml || '<div class="muted">No jobs.</div>'}</div>
      <div>${detail}</div>
    </div>`;
}

function renderCommandsDialog(data, ui) {
  const items = Array.isArray(data.items) ? data.items : [];
  const selected = items.find((item) => item.name === ui.selected) || null;
  const listHtml = items.map((item) => {
    const kind = K(item.kind) || 'command';
    const search = [item.name, item.description, item.help, kind, Array.isArray(item.aliases) ? item.aliases.join(' ') : ''].filter(Boolean).join(' ').toLowerCase();
    const admitted = item['admitted-p'] === false ? ' <span class="badge danger">busy</span>' : '';
    return `<button class="dialog-list-item operation-row${item.name === ui.selected ? ' selected' : ''}" data-dialog-action="operation-select" data-name="${esc(item.name)}" data-search="${esc(search)}">
      <span><strong>${esc(item.name)}</strong> <span class="badge accent">${esc(kind)}</span>${admitted}</span>
      <small>${esc(item.description || '')}${item['argument-hint'] ? ` · ${esc(item['argument-hint'])}` : ''}</small>
    </button>`;
  }).join('');
  let detail = '<div class="muted">Select a command or tool.</div>';
  if (selected) {
    const kind = K(selected.kind) || 'command';
    const aliases = Array.isArray(selected.aliases) && selected.aliases.length ? `<p class="muted">Aliases: ${selected.aliases.map((alias) => esc(alias)).join(', ')}</p>` : '';
    const choices = Array.isArray(selected.choices) && selected.choices.length ? `<p class="muted">Choices: ${selected.choices.map((choice) => esc(K(choice))).join(', ')}</p>` : '';
    const help = selected.help ? `<p>${esc(selected.help)}</p>` : '<p class="muted">No extra help.</p>';
    const form = kind === 'tool'
      ? `<div class="form-row"><label>Arguments (JSON object)</label><textarea name="argumentsJson" placeholder="{}">{}</textarea></div>`
      : `<div class="form-row"><label>Arguments</label><input name="argumentsText" placeholder="${esc(selected['argument-hint'] || ':option value')}"><small class="muted">Lisp argument syntax without outer parentheses. Leave empty when the command takes no arguments.</small></div>`;
    detail = `<form id="dialog-form" data-dialog-form="invoke" class="form-grid">
      <input type="hidden" name="operation" value="${esc(selected.name)}">
      <input type="hidden" name="kind" value="${esc(kind)}">
      <div class="dialog-card"><h3>${esc(selected.name)} <span class="badge accent">${esc(kind)}</span></h3><p>${esc(selected.description || '')}</p>${help}${aliases}${choices}<details><summary>Argument schema</summary><pre class="code-block">${esc(formatJson(selected['argument-schema'] || {}, 4000))}</pre></details></div>
      ${form}
      <div class="form-actions"><button type="submit" class="btn primary">Run ${esc(selected.name)}</button></div>
      ${ui.resultMessage ? `<div class="state-section"><h3>Last invocation</h3><pre class="code-block">${esc(ui.resultMessage)}</pre></div>` : ''}
    </form>`;
  }
  const completions = Array.isArray(data.completions) ? data.completions : [];
  const completionHtml = completions.slice(0, 200).map((entry) => `<div class="dialog-list-item"><span><strong>${esc(entry.name)}</strong>${entry.argument ? ` <span class="muted">${esc(entry.argument)}</span>` : ''}${entry.primary ? ` <span class="badge">alias of ${esc(entry.primary)}</span>` : ''}</span>${entry.description ? `<small>${esc(entry.description)}</small>` : ''}</div>`).join('');
  return `<input id="operation-filter" class="filter-input" placeholder="Filter commands and tools…" value="${esc(ui.filter || '')}">
    <div class="dialog-split">
      <div class="dialog-list" style="max-height:52dvh;overflow:auto">${listHtml || '<div class="muted">No operations.</div>'}</div>
      <div>${detail}</div>
    </div>
    <details class="dialog-card"><summary><strong>Completions (${completions.length})</strong></summary><div class="dialog-list" style="margin-top:8px;max-height:38dvh;overflow:auto">${completionHtml || '<div class="muted">No completions.</div>'}</div></details>`;
}

function renderAuthDialog(data, ui) {
  const items = Array.isArray(data.items) ? data.items : [];
  const current = data.current;
  const selectedName = ui.selected;
  const selected = items.find((item) => item.name === selectedName) || null;
  const listHtml = items.map((item) => `<button class="dialog-list-item${item.name === selectedName ? ' selected' : ''}" data-dialog-action="auth-select" data-name="${esc(item.name)}">
    <span><strong>${esc(item.label || item.name)}</strong>${item.name === current ? ' <span class="badge success">current</span>' : ''}</span>
    <small>${esc(item.name)} · ${esc(item.description || '')}</small>
  </button>`).join('');
  let detail = '<div class="muted">Select a provider to authenticate it.</div>';
  if (selected) {
    const methods = Array.isArray(selected.methods) ? selected.methods : [];
    const methodHtml = methods.map((method) => {
      const name = K(method);
      if (name === 'api-key') {
        return `<div class="dialog-card"><h3>API key</h3><div class="dialog-row"><input id="auth-key-input" type="password" autocomplete="off" placeholder="Paste API key"><button class="btn primary small" data-dialog-action="auth-save-key" data-provider="${esc(selected.name)}">Save key</button></div><p class="muted">The key is sent to the server and kept out of transcripts, history, and logs.</p></div>`;
      }
      return `<button class="btn" data-dialog-action="auth-start" data-provider="${esc(selected.name)}" data-method="${esc(name)}">${esc(name)}</button>`;
    }).join('');
    let challengeHtml = '';
    if (ui.challenge) {
      const ch = ui.challenge;
      challengeHtml = `<div class="dialog-card"><h3>${esc(ch.title || 'Sign-in challenge')}</h3>
        ${ch.instructions ? `<pre class="code-block">${esc(ch.instructions)}</pre>` : ''}
        ${ch['verification-url'] ? `<p><a href="${esc(ch['verification-url'])}" target="_blank" rel="noopener noreferrer">${esc(ch['verification-url'])}</a></p>` : ''}
        ${ch['user-code'] ? `<p>Code: <strong>${esc(ch['user-code'])}</strong></p>` : ''}
        ${ch['expires-in'] ? `<p class="muted">Expires in ${esc(ch['expires-in'])} seconds.</p>` : ''}
        <div class="form-actions"><button class="btn danger small" data-dialog-action="auth-cancel">Cancel sign-in</button></div>
      </div>`;
    }
    detail = `<div class="dialog-card">
      <h3>${esc(selected.label || selected.name)} <span class="badge">${esc(selected.name)}</span></h3>
      ${selected.description ? `<p>${esc(selected.description)}</p>` : ''}
      ${selected.note ? `<p class="muted">${esc(selected.note)}</p>` : ''}
      <div class="dialog-row">${methodHtml || '<span class="muted">No authentication methods.</span>'}</div>
    </div>
    ${challengeHtml}
    ${ui.message ? `<div class="state-section">${esc(ui.message)}</div>` : ''}`;
  }
  return `<div class="dialog-split">
    <div class="dialog-list">${listHtml || '<div class="muted">No providers.</div>'}</div>
    <div>${detail}</div>
  </div>`;
}

function renderOnboardingDialog(data, ui) {
  const pending = Array.isArray(data.pending) ? data.pending : [];
  const completed = Array.isArray(data.completed) ? data.completed : [];
  const refused = Array.isArray(data.refused) ? data.refused : [];
  const pendingHtml = pending.length ? pending.map((id) => `<label class="dialog-list-item"><span><input type="checkbox" data-onboarding-lesson value="${esc(id)}"> <strong>${esc(id)}</strong></span></label>`).join('') : '<div class="muted">No pending lessons.</div>';
  return `<div class="dialog-card">
      <h3>Onboarding</h3>
      <p class="muted">Automatic onboarding is ${data['enabled-p'] ? 'enabled' : 'disabled'} on the server. Lesson content lives in the TUI; this records acknowledgements for current lessons.</p>
      <h4>Pending (${pending.length})</h4>
      <div class="dialog-list">${pendingHtml}</div>
      <div class="form-actions"><button class="btn" data-dialog-action="onboarding-record" data-status="refused"${pending.length ? '' : ' disabled'}>Decline selected</button><button class="btn primary" data-dialog-action="onboarding-record" data-status="completed"${pending.length ? '' : ' disabled'}>Mark completed</button></div>
    </div>
    <div class="dialog-card"><h4>Completed (${completed.length})</h4><p>${completed.map((id) => `<span class="badge success">${esc(id)}</span>`).join(' ') || '<span class="muted">None</span>'}</p>
      <h4>Refused (${refused.length})</h4><p>${refused.map((id) => `<span class="badge">${esc(id)}</span>`).join(' ') || '<span class="muted">None</span>'}</p></div>
    ${ui.message ? `<div class="state-section">${esc(ui.message)}</div>` : ''}`;
}

function renderInputHistoryDialog(data) {
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (!entries.length) return '<div class="muted">No input history yet.</div>';
  return `<div class="dialog-list">${entries.map((entry, index) => {
    const text = typeof entry === 'string' ? entry : entry?.text ?? formatJson(entry);
    return `<button class="dialog-list-item" data-dialog-action="history-insert" data-index="${index}" title="${esc(text)}"><span>${esc(text.slice(0, 600))}${text.length > 600 ? '…' : ''}</span></button>`;
  }).join('')}</div>`;
}

function renderWorldDialog(data) {
  const server = data.server || {};
  const status = data.status || {};
  const endpoint = data.endpoint || {};
  const rows = [
    ['Server version', server['server-version']],
    ['PID', status.pid ?? server.pid],
    ['Server ID', server['server-id']],
    ['Protocol version', server.version],
    ['Started at', status['created-at'] ? formatTime(status['created-at']) : null],
    ['Endpoint', endpoint.host ? `${endpoint.host}:${endpoint.port}` : null],
    ['Stopping', status['stopping-p'] ? 'yes' : 'no'],
    ['Open sessions', Array.isArray(data.sessions) ? data.sessions.join(', ') : ''],
  ];
  return `<div class="dialog-card"><h3>World server</h3><dl class="kv-grid">${rows.filter(([, value]) => value !== undefined && value !== null && value !== '').map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('')}</dl></div>
    <div class="dialog-row">
      <button class="btn" data-dialog-action="world-refresh">Refresh</button>
      <button class="btn danger" data-dialog-action="world-quiesce">Quiesce all channels</button>
      <button class="btn danger" data-dialog-action="world-stop">Stop world server</button>
    </div>
    ${state.dialog?.ui?.message ? `<div class="state-section">${esc(state.dialog.ui.message)}</div>` : ''}`;
}

// ---- Dialog actions --------------------------------------------------------

async function refreshFactsUi(selectId) {
  const ui = state.dialog?.ui;
  if (!ui) return;
  const data = await channelApi('facts', { scope: ui.scope || 'all', query: ui.query || '' });
  ui.items = Array.isArray(data.items) ? data.items : [];
  ui.total = data.total ?? ui.items.length;
  ui.unfilteredTotal = data['unfiltered-total'] ?? ui.total;
  if (selectId) {
    ui.selectedId = selectId;
    try { ui.record = await channelApi('fact-get', { factId: selectId }); }
    catch { ui.record = null; }
  } else {
    ui.record = null;
    ui.selectedId = null;
  }
  renderDialog();
}

async function openJobDetail(id) {
  const ui = state.dialog?.ui;
  if (!ui) return;
  ui.selectedId = id;
  try {
    const [job, transcript] = await Promise.all([
      channelApi('job', { jobId: id }),
      channelApi('job-transcript', { jobId: id, output: ui.output || 'structured', offset: 0, limit: 200 }),
    ]);
    ui.job = job;
    ui.transcript = transcript;
  } catch (error) {
    showError(error);
  }
  renderDialog();
}

function startAuthPolling(authId) {
  clearAuthPolling();
  let busy = false;
  authPollTimer = setInterval(async () => {
    if (!state.dialog || state.dialog.name !== 'auth' || busy) return;
    busy = true;
    try {
      const result = await channelApi('auth-status', { authId });
      if (!state.dialog || state.dialog.name !== 'auth') return;
      const ui = state.dialog.ui;
      const status = K(result.status);
      ui.status = status;
      if (status !== 'pending') {
        clearAuthPolling();
        ui.challenge = null;
        ui.authId = null;
        ui.message = status === 'authenticated'
          ? `Authenticated${result.provider ? ` · provider ${result.provider}` : ''}${result.model ? ` · model ${result.model}` : ''}.`
          : `Sign-in ${status}.`;
        toast(ui.message, status === 'authenticated' ? 'success' : 'warning', 4500);
        try {
          const data = await loadDialogData('auth');
          if (state.dialog && state.dialog.name === 'auth') state.dialog.data = data;
        } catch { /* ignore */ }
        renderDialog();
      }
    } catch (error) {
      clearAuthPolling();
      if (state.dialog && state.dialog.name === 'auth') {
        state.dialog.ui.message = error.message;
        renderDialog();
      }
    } finally {
      busy = false;
    }
  }, 2000);
}

async function handleDialogClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target || !state.dialog) return;
  if (target.classList.contains('modal-backdrop')) { closeDialog(); return; }
  if (target.closest('[data-dialog-close]')) { closeDialog(); return; }
  const el = target.closest('[data-dialog-action]');
  if (!el) return;
  const dialog = state.dialog;
  if (!dialog) return;
  const action = el.dataset.dialogAction;
  const ui = dialog.ui;
  try {
    if (action === 'open-latest') {
      closeDialog();
      await openChannel({ latestP: true });
      return;
    }
    if (action === 'dialog-reload') { await reloadDialogData(); return; }
    if (action === 'channel-action') {
      const channelId = state.channel?.channelId;
      if (!channelId) return;
      const channelAction = el.dataset.action;
      if (channelAction === 'close') {
        if (!window.confirm('Close this channel on the world server?')) return;
        await api('/world/action', { method: 'POST', body: { action: 'close', channelId } });
        closeDialog();
        clearActiveChannel();
        scheduleCatalogueRefresh();
        toast('Channel close requested.', 'success');
        return;
      }
      if (channelAction === 'reload-snapshot') {
        const snapshot = await api(`/channel/${encodeURIComponent(channelId)}`);
        setActiveChannel(snapshot);
        closeDialog();
        toast('Snapshot reloaded.', 'success', 2000);
        return;
      }
      if (channelAction === 'wake-channel') {
        await channelApi('wake-channel');
        toast('Channel wake requested.', 'success', 2200);
        return;
      }
      await api('/world/action', { method: 'POST', body: { action: channelAction, channelId } });
      toast(`Channel ${channelAction} requested.`, 'success', 2400);
      return;
    }
    if (action === 'world-refresh') {
      const data = await api('/info');
      state.info = data;
      if (dialog.name === 'world') dialog.data = data;
      renderTopStatus();
      renderDialog();
      return;
    }
    if (action === 'world-quiesce') {
      if (!window.confirm('Quiesce every open channel? Active turns will be stopped.')) return;
      await api('/world/action', { method: 'POST', body: { action: 'quiesce' } });
      if (dialog.ui) dialog.ui.message = 'Quiesce requested.';
      toast('World quiesce requested.', 'warning');
      renderDialog();
      return;
    }
    if (action === 'world-stop') {
      if (!window.confirm('Stop the Autolith world server? Every channel stops.')) return;
      await api('/world/action', { method: 'POST', body: { action: 'stop' } });
      if (dialog.ui) dialog.ui.message = 'World stop requested.';
      toast('World stop requested.', 'warning');
      renderDialog();
      return;
    }
    if (action === 'select-model') {
      const id = el.dataset.modelId;
      const provider = el.dataset.provider;
      const args = provider ? [id, ':provider', provider] : [id];
      await channelApi('invoke', { operation: 'model', arguments: args, kind: 'command' });
      toast('Model change requested.', 'success', 2400);
      return;
    }
    if (action === 'save-setting') {
      const name = el.dataset.name;
      const row = (dialog.data?.settings?.items || []).find((item) => item.name === name);
      if (!row) return;
      const control = $$('[data-setting-value]', $('#modal-root')).find((node) => node.dataset.settingValue === name);
      if (!control) return;
      let value = control.type === 'checkbox' ? control.checked : control.value;
      if (row.type === 'list' && typeof value === 'string') value = value.split(',').map((part) => part.trim()).filter(Boolean);
      await channelApi('set-setting', { name, value, revision: row.revision, type: row.type, options: row.options });
      toast(`Saved ${row.label || name}.`, 'success', 2200);
      await reloadDialogData();
      return;
    }
    if (action === 'set-permission') {
      const select = $('#permission-select');
      if (!select) return;
      await channelApi('set-setting', { name: 'permission-mode', value: select.value });
      toast(`Permission mode set to ${K(select.value)}.`, 'success', 2400);
      await reloadDialogData();
      return;
    }
    if (action === 'facts-search') {
      ui.scope = $('#fact-scope')?.value || 'all';
      ui.query = $('#fact-query')?.value || '';
      await refreshFactsUi(ui.selectedId);
      return;
    }
    if (action === 'fact-new') {
      ui.editing = { factId: '', revision: '', scope: 'workspace', title: '', tags: '', content: '' };
      renderDialog();
      return;
    }
    if (action === 'fact-open') {
      const id = el.dataset.id;
      ui.selectedId = id;
      try { ui.record = await channelApi('fact-get', { factId: id }); }
      catch (error) { showError(error); ui.record = null; }
      renderDialog();
      return;
    }
    if (action === 'fact-edit') {
      const record = ui.record;
      if (!record) return;
      ui.editing = {
        factId: ui.selectedId || record.id || '',
        revision: record.revision || '',
        scope: K(record.scope) || 'workspace',
        title: record.label || record.title || '',
        tags: Array.isArray(record.tags) ? record.tags.join(', ') : '',
        content: record['proposition-text'] || record.content || '',
      };
      renderDialog();
      return;
    }
    if (action === 'fact-cancel-edit') { ui.editing = null; renderDialog(); return; }
    if (action === 'fact-forget') {
      const record = ui.record;
      const id = ui.selectedId || record?.id;
      if (!id) return;
      if (!window.confirm('Forget this fact? Dependent facts may lose support.')) return;
      const result = await channelApi('fact-forget', { factId: id, revision: record?.revision });
      const deps = Array.isArray(result?.dependents) ? result.dependents : [];
      toast(deps.length ? `Fact forgotten. Dependents: ${deps.map((d) => d.title || d.id).join(', ')}` : 'Fact forgotten.', 'success', 4500);
      ui.editing = null;
      await refreshFactsUi(null);
      return;
    }
    if (action === 'jobs-refresh') {
      dialog.data = await channelApi('jobs', { limit: 100 });
      ui.items = dialog.data.items || [];
      renderDialog();
      return;
    }
    if (action === 'job-open') { await openJobDetail(el.dataset.id); return; }
    if (action === 'job-transcript') {
      const id = ui.selectedId;
      if (!id) return;
      ui.output = el.dataset.output || 'structured';
      ui.transcript = await channelApi('job-transcript', { jobId: id, output: ui.output, offset: 0, limit: 200 });
      renderDialog();
      return;
    }
    if (action === 'job-cancel') {
      const id = el.dataset.id || ui.selectedId;
      if (!id) return;
      if (!window.confirm(`Cancel job ${id}?`)) return;
      await channelApi('job-cancel', { jobId: id });
      toast('Job cancel requested.', 'success', 2200);
      dialog.data = await channelApi('jobs', { limit: 100 });
      ui.items = dialog.data.items || [];
      await openJobDetail(id);
      return;
    }
    if (action === 'operation-select') {
      ui.selected = el.dataset.name;
      ui.resultMessage = null;
      renderDialog();
      return;
    }
    if (action === 'auth-select') {
      clearAuthPolling();
      ui.selected = el.dataset.name;
      ui.challenge = null;
      ui.authId = null;
      ui.status = null;
      ui.message = null;
      renderDialog();
      return;
    }
    if (action === 'auth-save-key') {
      const provider = el.dataset.provider;
      const input = $('#auth-key-input');
      const key = input?.value || '';
      if (!key) { toast('Paste an API key first.', 'warning'); return; }
      try {
        await channelApi('auth-set-key', { provider, key });
        ui.message = 'API key saved.';
        toast('API key saved.', 'success', 2400);
        dialog.data = await loadDialogData('auth');
      } finally {
        if (input) input.value = '';
      }
      renderDialog();
      return;
    }
    if (action === 'auth-start') {
      const provider = el.dataset.provider;
      const method = el.dataset.method;
      const result = await channelApi('auth-start', { provider, method });
      const status = K(result.status);
      if (status === 'pending') {
        ui.challenge = result;
        ui.authId = result['auth-id'];
        ui.status = 'pending';
        startAuthPolling(ui.authId);
        renderDialog();
      } else {
        ui.status = status;
        ui.challenge = null;
        ui.authId = null;
        ui.message = status === 'authenticated' ? `Authenticated${result.provider ? ` · provider ${result.provider}` : ''}${result.model ? ` · model ${result.model}` : ''}.` : `Sign-in ${status}.`;
        toast(ui.message, status === 'authenticated' ? 'success' : 'warning', 4200);
        dialog.data = await loadDialogData('auth');
        renderDialog();
      }
      return;
    }
    if (action === 'auth-cancel') {
      const authId = ui.authId;
      if (authId) await channelApi('auth-cancel', { authId });
      clearAuthPolling();
      ui.challenge = null;
      ui.authId = null;
      ui.status = 'cancelled';
      ui.message = 'Sign-in cancelled.';
      toast('Sign-in cancelled.', 'warning', 2400);
      dialog.data = await loadDialogData('auth');
      renderDialog();
      return;
    }
    if (action === 'onboarding-record') {
      const status = el.dataset.status || 'completed';
      const lessons = $$('[data-onboarding-lesson]:checked', $('#modal-root')).map((node) => node.value);
      if (!lessons.length) { toast('Select at least one pending lesson.', 'warning'); return; }
      await channelApi('onboarding-record', { lessons, status });
      ui.message = `Recorded ${lessons.length} lesson(s) as ${status}.`;
      toast(ui.message, 'success', 2600);
      dialog.data = await loadDialogData('onboarding');
      renderDialog();
      return;
    }
    if (action === 'history-insert') {
      const entries = Array.isArray(dialog.data?.entries) ? dialog.data.entries : [];
      const entry = entries[Number(el.dataset.index)];
      if (entry === undefined) return;
      const text = typeof entry === 'string' ? entry : entry?.text ?? formatJson(entry);
      const input = $('#composer-input');
      if (input) {
        input.value = text;
        autoGrowComposer();
        updateComposerHint();
        input.focus();
        input.setSelectionRange(text.length, text.length);
      }
      closeDialog();
      return;
    }
  } catch (error) {
    showError(error);
  }
}

async function handleDialogSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.dataset.dialogForm || !state.dialog) return;
  event.preventDefault();
  const kind = form.dataset.dialogForm;
  const fd = Object.fromEntries(new FormData(form).entries());
  try {
    if (kind === 'new-channel') {
      const directory = String(fd.directory || '').trim();
      if (!directory) { toast('Enter a workspace directory.', 'warning'); return; }
      closeDialog();
      await openChannel({ directory, newP: true, permissionMode: fd.permissionMode || undefined });
      return;
    }
    if (kind === 'open-channel') {
      const channel = String(fd.channel || '').trim();
      if (!channel) { toast('Enter a channel ID, name, agent, or path.', 'warning'); return; }
      closeDialog();
      await openChannel({ channel });
      return;
    }
    if (kind === 'resource-read') {
      const ui = state.dialog.ui;
      ui.uri = String(fd.uri || '').trim();
      ui.startLine = fd.startLine;
      ui.lineCount = fd.lineCount;
      ui.byteOffset = fd.byteOffset;
      ui.byteCount = fd.byteCount;
      ui.error = null;
      const body = { uri: ui.uri };
      for (const [name, key] of [['startLine', 'startLine'], ['lineCount', 'lineCount'], ['byteOffset', 'byteOffset'], ['byteCount', 'byteCount']]) {
        if (fd[name] !== undefined && fd[name] !== '') body[key] = Number(fd[name]);
      }
      try {
        ui.result = await channelApi('resource', body);
      } catch (error) {
        ui.result = null;
        ui.error = error.message;
      }
      renderDialog();
      return;
    }
    if (kind === 'fact-save') {
      const ui = state.dialog.ui;
      const body = {
        scope: fd.scope || 'workspace',
        title: String(fd.title || ''),
        tags: String(fd.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean),
        content: String(fd.content || ''),
      };
      if (fd.factId) body.factId = fd.factId;
      if (fd.revision) body.revision = fd.revision;
      const result = await channelApi('fact-save', body);
      toast('Fact saved.', 'success', 2400);
      ui.editing = null;
      await refreshFactsUi(result?.id || fd.factId || ui.selectedId);
      return;
    }
    if (kind === 'invoke') {
      const ui = state.dialog.ui;
      const operation = String(fd.operation || '');
      const opKind = String(fd.kind || 'command');
      let result;
      if (opKind === 'tool') {
        let parsed;
        try { parsed = JSON.parse(String(fd.argumentsJson || '{}')); }
        catch { throw new Error('Tool arguments must be valid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Tool arguments must be a JSON object.');
        result = await channelApi('invoke', { operation, kind: 'tool', arguments: parsed });
      } else {
        const argsText = String(fd.argumentsText || '').trim();
        result = argsText
          ? await channelApi('invoke', { operation, kind: 'command', argumentsText: argsText })
          : await channelApi('invoke', { operation, kind: 'command', arguments: [] });
      }
      ui.resultMessage = formatJson(result, 4000);
      toast(`Operation ${operation} admitted.`, 'success', 2600);
      renderDialog();
      return;
    }
  } catch (error) {
    showError(error);
  }
}

function handleDialogInput(event) {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === 'model-filter') {
    const query = target.value.trim().toLowerCase();
    for (const row of $$('.model-row', $('#modal-root'))) {
      row.classList.toggle('hidden', Boolean(query) && !(row.dataset.search || '').includes(query));
    }
  } else if (target.id === 'operation-filter') {
    const query = target.value.trim().toLowerCase();
    for (const row of $$('.operation-row', $('#modal-root'))) {
      row.classList.toggle('hidden', Boolean(query) && !(row.dataset.search || '').includes(query));
    }
  }
}

function bindEvents() {
  $('#sidebar-toggle')?.addEventListener('click', () => document.body.classList.toggle('sidebar-open'));
  $('#sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);
  $('#btn-refresh')?.addEventListener('click', async () => {
    await refreshWorld();
    toast('World catalogue refreshed.', 'success', 1800);
  });
  $('#btn-world')?.addEventListener('click', () => openDialog('world'));
  $('#btn-theme')?.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('autolith.theme', state.theme);
    applyTheme();
  });

  $('#btn-inbox')?.addEventListener('click', () => { openChannel({ inboxP: true }).catch(() => {}); });
  $('#btn-new')?.addEventListener('click', () => openDialog('new-channel'));
  $('#btn-open')?.addEventListener('click', () => openDialog('open-channel'));
  $('#welcome-inbox')?.addEventListener('click', () => { openChannel({ inboxP: true }).catch(() => {}); });
  $('#welcome-open')?.addEventListener('click', () => openDialog('open-channel'));
  $('#welcome-new')?.addEventListener('click', () => openDialog('new-channel'));

  $('#sidebar-filter')?.addEventListener('input', (event) => {
    state.sidebarFilter = event.target.value || '';
    renderSidebar();
  });
    $('#channel-list')?.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        const channelToggle = target.closest('[data-channel-toggle]');
        if (channelToggle) {
          const channelId = channelToggle.dataset.channelToggle;
          if (!channelId) return;
          if (state.collapsedChannels.has(channelId)) state.collapsedChannels.delete(channelId);
          else state.collapsedChannels.add(channelId);
          try { localStorage.setItem('autolith.collapsedChannels', JSON.stringify([...state.collapsedChannels])); } catch { /* ignore */ }
          renderSidebar();
          return;
        }
        const groupButton = target.closest('[data-group-key]');
      if (groupButton) {
        const key = groupButton.dataset.groupKey;
        if (!key) return;
        if (state.collapsedGroups.has(key)) state.collapsedGroups.delete(key);
        else state.collapsedGroups.add(key);
        try { localStorage.setItem('autolith.collapsedGroups', JSON.stringify([...state.collapsedGroups])); } catch { /* ignore */ }
        renderSidebar();
        return;
      }
      const channelButton = target.closest('[data-channel-id]');
      if (!channelButton) return;
      const channelId = channelButton.dataset.channelId;
      if (channelId === state.activeChannelId) { closeMobileSidebar(); return; }
      closeMobileSidebar();
      openChannel({ channel: channelId }).catch(() => {});
    });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (!target.closest('#modal-root')) {
      const channelMenuToggle = target.closest('[data-channel-menu-toggle]');
      if (channelMenuToggle) {
        const view = $('#channel-view');
        const open = view?.classList.toggle('channel-menu-open');
        channelMenuToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        return;
      }
        const composerWrap = $('.composer-wrap');
        if (composerWrap && !composerWrap.classList.contains('options-collapsed') && !target.closest('#composer-options') && !target.closest('#btn-composer-options')) {
          composerWrap.classList.add('options-collapsed');
          $('#btn-composer-options')?.setAttribute('aria-expanded', 'false');
        }
        const dialogButton = target.closest('[data-dialog]');
        if (dialogButton) {
          if (!state.channel && ['settings', 'facts', 'jobs', 'commands', 'auth', 'onboarding', 'resources', 'channel-actions'].includes(dialogButton.dataset.dialog)) {
            toast('Open a channel first.', 'warning', 2400);
            return;
          }
          $('#channel-view')?.classList.remove('channel-menu-open');
          $('.composer-wrap')?.classList.add('options-collapsed');
          $('#btn-composer-options')?.setAttribute('aria-expanded', 'false');
        openDialog(dialogButton.dataset.dialog);
        return;
      }
    }
    const copyButton = target.closest('[data-copy-text]');
    if (copyButton) {
      const text = copyButton.dataset.copyText || '';
      navigator.clipboard?.writeText(text).then(() => toast('Copied.', 'success', 1500)).catch(() => toast('Could not copy.', 'error', 2000));
      return;
    }
    const insertButton = target.closest('[data-insert-text]');
    if (insertButton) {
      const input = $('#composer-input');
      if (input) {
        input.value += insertButton.dataset.insertText || '';
        autoGrowComposer();
        updateComposerHint();
        input.focus();
      }
      return;
    }
    const cancelButton = target.closest('[data-cancel-input]');
    if (cancelButton) {
      cancelQueuedInput(cancelButton.dataset.cancelInput);
      return;
    }
  });

    const transcriptEl = $('#transcript');
    let scrollLoadQueued = false;
    transcriptEl?.addEventListener('scroll', () => {
      if (scrollLoadQueued) return;
      if (transcriptEl.scrollTop > 120) return;
      scrollLoadQueued = true;
      requestAnimationFrame(() => {
        scrollLoadQueued = false;
        maybeLoadOlderOnScroll(transcriptEl);
      });
    }, { passive: true });

  $('#interaction-panel')?.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const detailButton = target.closest('[data-interaction-detail]');
    if (detailButton) {
      detailButton.disabled = true;
      await loadInteractionDetail(detailButton.dataset.interactionDetail, detailButton.dataset.revision);
      return;
    }
    const choiceButton = target.closest('[data-interaction-choice]');
    if (choiceButton) {
      const action = choiceButton.dataset.action || 'choose';
      const value = action === 'choose' ? (choiceButton.dataset.value ?? null) : null;
      await submitInteractionAnswer(choiceButton.dataset.interactionChoice, choiceButton.dataset.revision, action, value);
      return;
    }
    const actionButton = target.closest('[data-interaction-action]');
    if (actionButton) {
      const type = actionButton.dataset.schemaType || 'null';
      const row = actionButton.closest('.action-row');
      const input = row?.querySelector('[data-action-input]');
      let value = null;
      if (type === 'boolean') value = Boolean(input?.checked);
      else if (type === 'integer' || type === 'number') value = Number(input?.value ?? 0);
      else if (type === 'string') value = String(input?.value ?? '');
      await submitInteractionAnswer(actionButton.dataset.interactionAction, actionButton.dataset.revision, actionButton.dataset.action, value);
      return;
    }
  });

  const composer = $('#composer-input');
  composer?.addEventListener('input', () => {
    autoGrowComposer();
    updateComposerHint();
    scheduleCompletions();
  });
  composer?.addEventListener('keydown', (event) => {
    const popup = $('#completion-popup');
    const popupVisible = popup && !popup.classList.contains('hidden');
    if (popupVisible && state.completions.length) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        state.completionIndex = (state.completionIndex + 1) % state.completions.length;
        renderCompletionPopup();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        state.completionIndex = (state.completionIndex - 1 + state.completions.length) % state.completions.length;
        renderCompletionPopup();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        applyCompletion(state.completionIndex >= 0 ? state.completionIndex : 0);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideCompletions();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing) {
      if (event.ctrlKey || event.metaKey || !COARSE_POINTER) {
        event.preventDefault();
        submitComposer();
      }
    }
  });

    $('#btn-send')?.addEventListener('click', submitComposer);
    $('#btn-stop')?.addEventListener('click', stopActiveTurn);
    $('#btn-composer-options')?.addEventListener('click', (event) => {
      const wrap = event.currentTarget.closest('.composer-wrap');
      if (!wrap) return;
      const collapsed = wrap.classList.toggle('options-collapsed');
      event.currentTarget.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    });
    $('#btn-attach')?.addEventListener('click', () => $('#file-input')?.click());
  $('#file-input')?.addEventListener('change', async (event) => {
    const input = event.target;
    const files = Array.from(input.files || []);
    input.value = '';
    if (files.length) await uploadFiles(files);
  });
  $('#attachment-list')?.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-remove-upload]') : null;
    if (!target) return;
    const index = Number(target.dataset.removeUpload);
    if (!Number.isFinite(index)) return;
    const [removed] = state.pendingUploads.splice(index, 1);
    if (removed?.preview) { try { URL.revokeObjectURL(removed.preview); } catch { /* ignore */ } }
    renderAttachments();
  });
  $('#btn-history')?.addEventListener('click', () => openDialog('input-history'));
  $('#btn-complete')?.addEventListener('click', () => {
    $('#composer-input')?.focus();
    updateCompletions(true);
  });
  $('#completion-popup')?.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-completion-index]') : null;
    if (!target) return;
    applyCompletion(Number(target.dataset.completionIndex));
  });
  $('#steer-toggle')?.addEventListener('change', updateComposerHint);
  $('#queue-toggle')?.addEventListener('change', updateComposerHint);

  const modalRoot = $('#modal-root');
  modalRoot?.addEventListener('click', handleDialogClick);
  modalRoot?.addEventListener('submit', handleDialogSubmit);
  modalRoot?.addEventListener('input', handleDialogInput);

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (state.dialog) { closeDialog(); return; }
      const popup = $('#completion-popup');
      if (popup && !popup.classList.contains('hidden')) { hideCompletions(); return; }
      const composerWrap = $('.composer-wrap');
      if (composerWrap && !composerWrap.classList.contains('options-collapsed')) {
        composerWrap.classList.add('options-collapsed');
        $('#btn-composer-options')?.setAttribute('aria-expanded', 'false');
        return;
      }
      const channelView = $('#channel-view');
      if (channelView?.classList.contains('channel-menu-open')) {
        channelView.classList.remove('channel-menu-open');
        $('[data-channel-menu-toggle]')?.setAttribute('aria-expanded', 'false');
        return;
      }
      if (document.body.classList.contains('sidebar-open')) closeMobileSidebar();
    });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshInfoOnly();
      scheduleCatalogueRefresh();
    }
  });
}

async function init() {
  applyTheme();
  bindEvents();
  renderTopStatus();
  connectEvents();
  await refreshWorld({ quiet: true });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((error) => console.warn('Service worker registration failed', error));
  }
  const params = new URLSearchParams(window.location.search);
  try {
    if (params.get('open') === 'inbox') {
      await openChannel({ inboxP: true }, { silent: true });
    } else {
      const last = localStorage.getItem('autolith.lastChannel');
      if (last) await openChannel({ channel: last }, { silent: true });
    }
  } catch {
    // Leave the welcome screen visible when the remembered channel cannot open.
  }
  setInterval(refreshInfoOnly, 60000);
}

init().catch((error) => {
  console.error(error);
  setConnection('disconnected');
  const status = $('#welcome-status');
  if (status) status.textContent = 'Could not initialize the web client: ' + (error?.message || String(error));
});
