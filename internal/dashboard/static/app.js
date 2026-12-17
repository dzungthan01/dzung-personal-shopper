'use strict';

// Every wishlist read and write below goes through POST /api/tools/{name},
// which the server forwards to the MCP tools over an in-process client session.

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const safeURL = (value) => (/^https?:\/\//i.test(value || '') ? value : '#');

const TOOL_INFO = {
  list_items: { effect: 'read', views: ['Overview', 'Wishlist'] },
  get_price_history: { effect: 'read', views: ['Overview', 'Wishlist', 'Item history'] },
  list_alerts: { effect: 'read', views: ['Overview', 'Alerts'] },
  inspect_url: { effect: 'read', network: true, views: ['Add item'] },
  add_item: { effect: 'write', network: true, views: ['Add item'] },
  check_item: { effect: 'write', network: true, views: ['Wishlist → Check now'] },
  record_snapshot: { effect: 'write', views: ['Wishlist → Record price'] },
  archive_item: { effect: 'write', views: ['Wishlist → Archive'] },
  ack_alerts: { effect: 'write', views: ['Alerts → Mark read'] },
};

const ALERT_KINDS = {
  price_drop: { label: 'Price drop', icon: '↓', color: '#15803d' },
  sale_started: { label: 'Sale started', icon: '%', color: '#c2410c' },
  back_in_stock: { label: 'Back in stock', icon: '↺', color: '#1d4ed8' },
  variant_back: { label: 'Your size is back', icon: '✓', color: '#6d28d9' },
};

const state = {
  meta: null,
  tools: [],
  items: [],
  histories: new Map(),
  alerts: [],
  stats: null,
  log: [],
  loaded: false,
  wishlist: { query: '', filter: 'all', sort: 'recent', showArchived: false },
  alertsView: { unreadOnly: false, selected: new Set() },
};

class ToolError extends Error {
  constructor(tool, message) {
    super(message);
    this.tool = tool;
  }
}

// ---------- API ----------

let logSequence = 0;

async function callTool(name, args = {}, origin = 'Dashboard') {
  const started = performance.now();
  let body;
  let status = 0;
  try {
    const response = await fetch(`/api/tools/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    status = response.status;
    body = await response.json();
  } catch (error) {
    body = { ok: false, error: `request failed: ${error.message}` };
  }
  const entry = {
    id: ++logSequence, at: new Date(), tool: name, origin, args,
    ok: Boolean(body.ok), error: body.error || (body.ok ? '' : `HTTP ${status}`),
    result: body.result, ms: body.duration_ms ?? performance.now() - started,
  };
  state.log.unshift(entry);
  if (state.log.length > 500) state.log.length = 500;
  updateCounts();
  if ($('#tab-log').classList.contains('active')) renderLog();
  if (!entry.ok) throw new ToolError(name, entry.error);
  return body.result ?? {};
}

async function getJSON(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function loadAll() {
  const refresh = $('#refresh');
  refresh.disabled = true;
  try {
    const [itemsResult, alertsResult, stats] = await Promise.all([
      callTool('list_items', { include_archived: true }, 'Load wishlist'),
      callTool('list_alerts', {}, 'Load alerts'),
      getJSON('/api/stats').catch(() => null),
    ]);
    state.items = itemsResult.items || [];
    state.alerts = alertsResult.alerts || [];
    state.stats = stats;

    const histories = await Promise.all(state.items.map((item) =>
      callTool('get_price_history', { item_id: item.item_id }, 'Load price history').catch(() => null)));
    state.histories = new Map();
    state.items.forEach((item, index) => {
      if (histories[index]) state.histories.set(item.item_id, histories[index]);
    });
    state.loaded = true;
    renderAll();
  } catch (error) {
    $('#tab-overview').innerHTML = `<div class="error-box">Could not load the wishlist: ${escapeHTML(error.message)}</div>`;
    toast(error.message, 'error', error.tool);
  } finally {
    refresh.disabled = false;
  }
}

async function loadAlerts() {
  const result = await callTool('list_alerts', {}, 'Load alerts');
  state.alerts = result.alerts || [];
  state.alertsView.selected.clear();
  renderAll();
}

// ---------- Formatting ----------

function money(cents, currency) {
  if (cents == null) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency || ''}`.trim();
  }
}

function moneyTotals(totals) {
  const entries = Object.entries(totals).filter(([, cents]) => cents > 0);
  if (!entries.length) return '—';
  return entries.map(([currency, cents]) => money(cents, currency)).join(' + ');
}

// parseCents reads "98", "98.5" or "$1,234.50" into exact minor units, never through a float.
function parseCents(text) {
  const cleaned = String(text || '').replace(/[\s$€£,]/g, '');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
}

function relativeTime(value) {
  if (!value) return 'never';
  const seconds = (Date.now() - new Date(value).getTime()) / 1000;
  const future = seconds < 0;
  const magnitude = Math.abs(seconds);
  const units = [[60, 'second', 1], [3600, 'minute', 60], [86400, 'hour', 3600], [2592000, 'day', 86400], [Infinity, 'month', 2592000]];
  for (const [limit, unit, size] of units) {
    if (magnitude < limit) {
      const count = Math.max(1, Math.round(magnitude / size));
      const label = `${count} ${unit}${count === 1 ? '' : 's'}`;
      return future ? `in ${label}` : `${label} ago`;
    }
  }
  return '';
}

function shortDate(value) {
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function dateTime(value) {
  return new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

function hueOf(text) {
  let hash = 0;
  for (const character of text) hash = (hash * 31 + character.charCodeAt(0)) % 360;
  return hash;
}

function initialsOf(host) {
  const name = host.split('.').slice(-2, -1)[0] || host;
  return name.slice(0, 2).toUpperCase();
}

// ---------- Derived data ----------

function enrich(item) {
  const history = state.histories.get(item.item_id);
  const readings = history ? [...history.readings].reverse() : [];
  const hasPrice = item.price_cents > 0;
  const lowest = history?.lowest_seen_cents || 0;
  const highest = history?.highest_seen_cents || 0;
  const previous = readings.length > 1 ? readings[readings.length - 2].price_cents : null;
  const discount = item.on_sale && item.compare_cents > item.price_cents
    ? Math.round((item.compare_cents - item.price_cents) / item.compare_cents * 100) : 0;
  let stock = 'unknown';
  if (hasPrice) {
    if (item.variant_in_stock === true) stock = 'in';
    else if (item.variant_in_stock === false) stock = 'out';
    else stock = item.available ? 'any-in' : 'any-out';
  }
  return {
    ...item, readings, hasPrice, lowest, highest, discount, stock,
    host: hostOf(item.url),
    manual: item.source === 'manual',
    change: previous != null && hasPrice ? item.price_cents - previous : 0,
    atLowest: hasPrice && readings.length > 1 && highest > lowest && item.price_cents <= lowest,
  };
}

const activeItems = () => state.items.filter((item) => !item.archived).map(enrich);

// ---------- Charts ----------

function sparkline(readings, width = 260, height = 46) {
  if (readings.length < 2) {
    return `<svg class="spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"><text x="0" y="${height / 2 + 4}" fill="#a8a29e" font-size="11">${readings.length ? 'One reading so far' : 'No readings yet'}</text></svg>`;
  }
  const prices = readings.map((reading) => reading.price_cents);
  const times = readings.map((reading) => new Date(reading.fetched_at).getTime());
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const span = high - low || 1;
  const x = (time) => ((time - times[0]) / (times[times.length - 1] - times[0] || 1)) * (width - 4) + 2;
  const y = (price) => height - 6 - ((price - low) / span) * (height - 12);
  let path = `M${x(times[0]).toFixed(1)},${y(prices[0]).toFixed(1)}`;
  for (let index = 1; index < prices.length; index++) {
    path += ` H${x(times[index]).toFixed(1)} V${y(prices[index]).toFixed(1)}`;
  }
  const last = prices[prices.length - 1];
  const color = last < prices[0] ? '#15803d' : last > prices[0] ? '#b91c1c' : '#78716c';
  return `<svg class="spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
    <path d="${path} V${height} H2 Z" fill="${color}" opacity=".08"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="1.8" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

function priceChart(readings, currency, lowest) {
  if (!readings.length) return '<div class="empty small">No readings yet. Record a price to start the history.</div>';
  const width = 820;
  const height = 280;
  const pad = { left: 70, right: 18, top: 16, bottom: 34 };
  const points = readings.map((reading) => ({ time: new Date(reading.fetched_at).getTime(), price: reading.price_cents, reading }));
  let start = points[0].time;
  let end = points[points.length - 1].time;
  if (end === start) { start -= 86400000; end += 86400000; }
  let low = Math.min(...points.map((point) => point.price));
  let high = Math.max(...points.map((point) => point.price));
  const span = high - low || high * 0.1 || 100;
  low = Math.max(0, low - span * 0.2);
  high += span * 0.2;
  const x = (time) => pad.left + ((time - start) / (end - start)) * (width - pad.left - pad.right);
  const y = (price) => pad.top + (1 - (price - low) / (high - low)) * (height - pad.top - pad.bottom);
  const bottom = height - pad.bottom;

  let grid = '';
  for (let step = 0; step <= 4; step++) {
    const price = low + ((high - low) * step) / 4;
    grid += `<line class="grid" x1="${pad.left}" x2="${width - pad.right}" y1="${y(price)}" y2="${y(price)}"/>
      <text x="${pad.left - 8}" y="${y(price) + 4}" text-anchor="end">${escapeHTML(money(Math.round(price), currency))}</text>`;
  }
  for (let step = 0; step <= 4; step++) {
    const time = start + ((end - start) * step) / 4;
    grid += `<text x="${x(time)}" y="${height - 10}" text-anchor="middle">${escapeHTML(shortDate(time))}</text>`;
  }

  let unavailable = '';
  points.forEach((point, index) => {
    if (!point.reading.available) {
      const next = points[index + 1]?.time ?? end;
      unavailable += `<rect class="unavailable" x="${x(point.time)}" y="${pad.top}" width="${Math.max(2, x(next) - x(point.time))}" height="${bottom - pad.top}"><title>Sold out</title></rect>`;
    }
  });

  let path = `M${x(points[0].time)},${y(points[0].price)}`;
  points.slice(1).forEach((point) => { path += ` H${x(point.time)} V${y(point.price)}`; });
  const lowLine = lowest
    ? `<line class="low" x1="${pad.left}" x2="${width - pad.right}" y1="${y(lowest)}" y2="${y(lowest)}"/>
       <text x="${width - pad.right}" y="${y(lowest) - 6}" text-anchor="end" fill="#15803d">lowest ${escapeHTML(money(lowest, currency))}</text>` : '';
  const dots = points.map((point) => `<circle class="pt ${point.reading.on_sale ? 'sale' : ''}" cx="${x(point.time)}" cy="${y(point.price)}" r="3.5">
      <title>${escapeHTML(dateTime(point.time))}: ${escapeHTML(money(point.price, currency))}${point.reading.on_sale ? ' (on sale)' : ''}${point.reading.available ? '' : ' (sold out)'}</title></circle>`).join('');

  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price history">
    <defs><linearGradient id="areaFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#1f5f4a" stop-opacity=".18"/><stop offset="1" stop-color="#1f5f4a" stop-opacity="0"/></linearGradient></defs>
    ${grid}${unavailable}
    <path class="area" d="${path} V${bottom} H${x(points[0].time)} Z"/>
    <path class="line" d="${path}"/>
    ${lowLine}${dots}
  </svg>
  <div class="legend"><span><i style="background:#1f5f4a"></i>Price (steps at each change)</span><span><i style="background:#c2410c"></i>Reading on sale</span><span><i style="background:#fde8e8"></i>Sold out</span><span><i style="background:#15803d"></i>Lowest seen</span></div>`;
}

function donut(segments, label) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const arcs = total ? segments.filter((segment) => segment.value > 0).map((segment) => {
    const length = (segment.value / total) * circumference;
    const arc = `<circle r="${radius}" cx="60" cy="60" fill="none" stroke="${segment.color}" stroke-width="16"
      stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-offset}" transform="rotate(-90 60 60)"><title>${escapeHTML(segment.label)}: ${segment.value}</title></circle>`;
    offset += length;
    return arc;
  }).join('') : `<circle r="${radius}" cx="60" cy="60" fill="none" stroke="#f1eee9" stroke-width="16"/>`;
  return `<div class="donut-wrap">
    <svg width="120" height="120" viewBox="0 0 120 120">${arcs}
      <text x="60" y="58" text-anchor="middle" font-size="22" font-weight="700" fill="#1c1917">${total}</text>
      <text x="60" y="76" text-anchor="middle" font-size="11" fill="#78716c">${escapeHTML(label)}</text></svg>
    <div class="donut-legend">${segments.map((segment) => `<span><i style="background:${segment.color}"></i>${escapeHTML(segment.label)}<b>${segment.value}</b></span>`).join('')}</div>
  </div>`;
}

function hbars(rows) {
  const max = Math.max(1, ...rows.map((row) => row.value));
  return `<div class="hbars">${rows.map((row) => `<div class="hbar">
    <span>${escapeHTML(row.label)}</span>
    <div class="bar"><span style="width:${(row.value / max) * 100}%;background:${row.color || '#1f5f4a'}"></span></div>
    <span class="num">${escapeHTML(row.display ?? row.value)}</span></div>`).join('')}</div>`;
}

function columnChart(days) {
  const width = 820;
  const height = 150;
  const pad = { left: 30, right: 10, top: 10, bottom: 24 };
  const max = Math.max(1, ...days.map((day) => day.readings));
  const slot = (width - pad.left - pad.right) / days.length;
  const scale = (value) => (value / max) * (height - pad.top - pad.bottom);
  let bars = '';
  days.forEach((day, index) => {
    const barHeight = scale(day.readings);
    const x = pad.left + index * slot + 2;
    bars += `<rect class="col" x="${x}" y="${height - pad.bottom - barHeight}" width="${Math.max(2, slot - 4)}" height="${barHeight}" rx="2">
      <title>${escapeHTML(day.label)}: ${day.readings} price reading${day.readings === 1 ? '' : 's'}, ${day.alerts} alert${day.alerts === 1 ? '' : 's'}</title></rect>`;
    if (day.alerts) bars += `<circle class="alertdot" cx="${x + (slot - 4) / 2}" cy="${height - pad.bottom - barHeight - 7}" r="3.5"><title>${day.alerts} alert(s)</title></circle>`;
    if (index % 5 === 0 || index === days.length - 1) {
      bars += `<text x="${x + (slot - 4) / 2}" y="${height - 6}" text-anchor="middle">${escapeHTML(day.label)}</text>`;
    }
  });
  bars += `<text x="${pad.left - 6}" y="${pad.top + 8}" text-anchor="end">${max}</text><text x="${pad.left - 6}" y="${height - pad.bottom}" text-anchor="end">0</text>`;
  return `<svg class="chart" viewBox="0 0 ${width} ${height}">${bars}</svg>`;
}

// ---------- Rendering ----------

function renderAll() {
  updateCounts();
  renderOverview();
  renderWishlist();
  renderAlerts();
  renderAdd();
  renderTools();
  renderLog();
}

function updateCounts() {
  const active = state.items.filter((item) => !item.archived).length;
  const unread = state.alerts.filter((alert) => !alert.read).length;
  $('#count-items').textContent = state.loaded ? active : '';
  $('#count-alerts').textContent = unread || '';
  $('#count-log').textContent = state.log.length || '';
}

function toolChips(counts) {
  return Object.entries(counts).map(([name, count]) =>
    `<span class="chip tool">${escapeHTML(name)}${count > 1 ? ` ×${count}` : ''}</span>`).join('');
}

function renderOverview() {
  const items = activeItems();
  const archived = state.items.length - items.length;
  const priced = items.filter((item) => item.hasPrice);
  const totals = {};
  const savings = {};
  priced.forEach((item) => {
    totals[item.currency] = (totals[item.currency] || 0) + item.price_cents;
    if (item.discount) savings[item.currency] = (savings[item.currency] || 0) + (item.compare_cents - item.price_cents);
  });
  const onSale = priced.filter((item) => item.discount);
  const atLowest = priced.filter((item) => item.atLowest);
  const withHistory = priced.filter((item) => item.readings.length > 1);
  const tracked = priced.filter((item) => item.variant);
  const inStock = tracked.filter((item) => item.stock === 'in');
  const unread = state.alerts.filter((alert) => !alert.read);
  const unpushed = state.alerts.filter((alert) => !alert.pushed);
  const watcher = state.stats?.watcher;
  const manual = items.filter((item) => item.manual).length;

  const kpis = [
    { label: 'Tracking', value: items.length, hint: `${items.length - manual} auto · ${manual} manual · ${archived} archived` },
    { label: 'Wishlist total', value: moneyTotals(totals), hint: `${priced.length} priced item${priced.length === 1 ? '' : 's'} at today's prices` },
    { label: 'On sale', value: onSale.length, hint: onSale.length ? `saving ${moneyTotals(savings)} vs. list price` : 'nothing marked down', tone: onSale.length ? 'sale' : '' },
    { label: 'At lowest price', value: atLowest.length, hint: `of ${withHistory.length} with price history`, tone: atLowest.length ? 'good' : '' },
    { label: 'Your size in stock', value: `${inStock.length}<small> / ${tracked.length}</small>`, hint: 'items tracking a size or colour', raw: true },
    { label: 'Unread alerts', value: unread.length, hint: `${unpushed.length} not pushed to your phone yet`, tone: unread.length ? 'alert' : '' },
    {
      label: 'Watcher', value: watcher?.last_success ? relativeTime(watcher.last_success).replace(' ago', '') : 'never',
      hint: watcher ? `last success · ${watcher.runs_7d} runs in 7d, ${watcher.failures_7d} failed` : 'stats unavailable',
    },
  ];

  const ranged = priced.filter((item) => item.highest > 0)
    .map((item) => ({ item, ceiling: Math.max(item.highest, item.compare_cents || 0) }))
    .map(({ item, ceiling }) => ({ item, ceiling, belowPeak: Math.round((1 - item.price_cents / ceiling) * 100) }))
    .sort((a, b) => b.belowPeak - a.belowPeak);

  const rangeRows = ranged.length ? ranged.map(({ item, ceiling, belowPeak }) => `
    <div class="range-row" data-history="${item.item_id}" title="Open price history">
      <span class="range-title">${escapeHTML(item.title)}</span>
      <div class="range-track">
        <div class="range-fill ${item.discount ? 'sale' : ''}" style="width:${(item.price_cents / ceiling) * 100}%"></div>
        <div class="range-low" style="left:calc(${(item.lowest / ceiling) * 100}% - 1px)" title="Lowest seen ${escapeHTML(money(item.lowest, item.currency))}"></div>
      </div>
      <span class="range-value"><b>${escapeHTML(money(item.price_cents, item.currency))}</b><small>${belowPeak > 0 ? `${belowPeak}% below peak` : 'at its peak'}</small></span>
    </div>`).join('') : '<div class="empty small">No prices recorded yet.</div>';

  const recentAlerts = state.alerts.slice(0, 6);
  const alertRows = recentAlerts.length ? recentAlerts.map((alert) => {
    const kind = ALERT_KINDS[alert.kind] || { label: alert.kind, icon: '•' };
    return `<div class="alert-row compact ${alert.read ? '' : 'unread'}" data-history="${alert.item_id}">
      <div class="alert-icon ${escapeHTML(alert.kind)}">${kind.icon}</div>
      <div class="alert-text"><b>${escapeHTML(alert.summary)}</b><span>${escapeHTML(alert.detail)} · ${escapeHTML(relativeTime(alert.created_at))}</span></div>
    </div>`;
  }).join('') : '<div class="empty small">No alerts yet. The watcher raises them when a price drops or your size comes back.</div>';

  const sourceSegments = [
    { label: 'Automatic (Shopify)', value: items.length - manual, color: '#1f5f4a' },
    { label: 'Manual entry', value: manual, color: '#d6a35c' },
  ];
  const stockSegments = [
    { label: 'Your size in stock', value: items.filter((item) => item.stock === 'in').length, color: '#15803d' },
    { label: 'Your size sold out', value: items.filter((item) => item.stock === 'out').length, color: '#b91c1c' },
    { label: 'Any size, available', value: items.filter((item) => item.stock === 'any-in').length, color: '#8cc2ad' },
    { label: 'Any size, sold out', value: items.filter((item) => item.stock === 'any-out').length, color: '#f3a6a6' },
    { label: 'No price yet', value: items.filter((item) => item.stock === 'unknown').length, color: '#d6d3d1' },
  ];
  const kindRows = Object.entries(ALERT_KINDS).map(([kind, meta]) => ({
    label: meta.label, color: meta.color, value: state.alerts.filter((alert) => alert.kind === kind).length,
  }));

  const days = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let offset = 29; offset >= 0; offset--) {
    const day = new Date(today.getTime() - offset * 86400000);
    days.push({ start: day.getTime(), label: shortDate(day), readings: 0, alerts: 0 });
  }
  const bucket = (value) => {
    const time = new Date(value);
    time.setHours(0, 0, 0, 0);
    return days.find((day) => day.start === time.getTime());
  };
  state.histories.forEach((history) => history.readings.forEach((reading) => { const day = bucket(reading.fetched_at); if (day) day.readings++; }));
  state.alerts.forEach((alert) => { const day = bucket(alert.created_at); if (day) day.alerts++; });

  const fedBy = { list_items: 1, list_alerts: 1, get_price_history: state.items.length };

  $('#tab-overview').innerHTML = `
    <div class="section-head"><div><h2>Overview</h2><p>Your wishlist at a glance: prices, sales, stock and what the watcher found.</p></div></div>
    <div class="kpis">${kpis.map((kpi) => `<div class="kpi ${kpi.tone || ''}"><div class="label">${escapeHTML(kpi.label)}</div>
      <div class="value">${kpi.raw ? kpi.value : escapeHTML(kpi.value)}</div><div class="hint">${escapeHTML(kpi.hint)}</div></div>`).join('')}</div>
    <div class="grid-2">
      <div class="panel"><h3>Where each price sits</h3><p class="sub">Current price against the highest price recorded. The green tick marks the lowest price ever seen.</p>${rangeRows}</div>
      <div class="panel"><h3>Latest alerts</h3><p class="sub">Drops, sales and restocks found by the background watcher.</p><div class="alert-list">${alertRows}</div></div>
    </div>
    <div class="grid-3">
      <div class="panel"><h3>How prices are tracked</h3><p class="sub">Shopify stores update on their own; the rest are recorded by hand.</p>${donut(sourceSegments, 'items')}</div>
      <div class="panel"><h3>Stock</h3><p class="sub">Whether the size or colour you want can be bought.</p>${donut(stockSegments, 'items')}</div>
      <div class="panel"><h3>Alerts by kind</h3><p class="sub">${state.alerts.length} alert${state.alerts.length === 1 ? '' : 's'} in total.</p>${hbars(kindRows)}</div>
    </div>
    <div class="panel"><h3>Price checks, last 30 days</h3><p class="sub">Every bar is the readings recorded that day (append-only history). Orange dots mark days with alerts.${
      state.stats ? ` Database holds ${state.stats.observations} readings · watcher ran ${state.stats.watcher.runs_24h} time(s) in 24h.` : ''}</p>${columnChart(days)}</div>
    <div class="fed-by">This view was built from ${toolChips(fedBy)} <span class="chip">stats (not an MCP tool)</span></div>`;
}

function renderWishlist() {
  const view = state.wishlist;
  let items = state.items.map(enrich).filter((item) => view.showArchived || !item.archived);
  const query = view.query.trim().toLowerCase();
  if (query) items = items.filter((item) => `${item.title} ${item.host} ${item.variant}`.toLowerCase().includes(query));
  const filters = {
    all: () => true,
    sale: (item) => item.discount > 0,
    lowest: (item) => item.atLowest,
    instock: (item) => item.stock === 'in' || item.stock === 'any-in',
    soldout: (item) => item.stock === 'out' || item.stock === 'any-out',
    manual: (item) => item.manual,
  };
  items = items.filter(filters[view.filter] || filters.all);
  const sorts = {
    recent: () => 0,
    priceAsc: (a, b) => (a.price_cents || Infinity) - (b.price_cents || Infinity),
    priceDesc: (a, b) => (b.price_cents || 0) - (a.price_cents || 0),
    discount: (a, b) => b.discount - a.discount,
    checked: (a, b) => (b.last_checked_at || '').localeCompare(a.last_checked_at || ''),
  };
  items.sort(sorts[view.sort] || sorts.recent);

  const filterButtons = [['all', 'All'], ['sale', 'On sale'], ['lowest', 'At lowest'], ['instock', 'In stock'], ['soldout', 'Sold out'], ['manual', 'Manual']]
    .map(([key, label]) => `<button data-filter="${key}" class="${view.filter === key ? 'active' : ''}">${label}</button>`).join('');

  const cards = items.length ? items.map(itemCard).join('')
    : `<div class="empty">${state.items.length ? 'No items match these filters.' : 'Your wishlist is empty. Add an item to start tracking its price.'}</div>`;

  $('#tab-wishlist').innerHTML = `
    <div class="section-head"><div><h2>Wishlist</h2><p>Every item from <span class="chip tool">list_items</span> with its history from <span class="chip tool">get_price_history</span>.</p></div>
      <button class="primary" data-goto="add">+ Add item</button></div>
    <div class="toolbar">
      <input type="search" id="wishlist-search" placeholder="Search title, store or size" value="${escapeHTML(view.query)}">
      <div class="segmented" id="wishlist-filters">${filterButtons}</div>
      <select id="wishlist-sort" aria-label="Sort">
        ${[['recent', 'Recently added'], ['priceAsc', 'Price: low to high'], ['priceDesc', 'Price: high to low'], ['discount', 'Biggest discount'], ['checked', 'Recently checked']]
          .map(([key, label]) => `<option value="${key}" ${view.sort === key ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
      <label class="check"><input type="checkbox" id="wishlist-archived" ${view.showArchived ? 'checked' : ''}> Show archived</label>
    </div>
    <div class="items" id="wishlist-grid">${cards}</div>`;
}

function stockBadge(item) {
  switch (item.stock) {
    case 'in': return '<span class="badge good">Your size in stock</span>';
    case 'out': return '<span class="badge bad">Your size sold out</span>';
    case 'any-in': return '<span class="badge good">Available</span>';
    case 'any-out': return '<span class="badge bad">Sold out</span>';
    default: return '<span class="badge muted">No price yet</span>';
  }
}

function itemCard(item) {
  const tags = [
    item.discount ? `<span class="badge sale">Sale −${item.discount}%</span>` : '',
    item.atLowest ? '<span class="badge good">Lowest ever</span>' : '',
    item.archived ? '<span class="badge muted">Archived</span>' : '',
  ].join('');
  const change = item.change
    ? `<span class="delta ${item.change < 0 ? 'down' : 'up'}">${item.change < 0 ? '▼' : '▲'} ${escapeHTML(money(Math.abs(item.change), item.currency))} since last check</span>` : '';
  const price = item.hasPrice
    ? `<span class="price ${item.discount ? 'sale' : ''}">${escapeHTML(money(item.price_cents, item.currency))}</span>
       ${item.discount ? `<span class="was">${escapeHTML(money(item.compare_cents, item.currency))}</span>` : ''}${change}`
    : '<span class="muted">No price recorded yet</span>';
  const range = item.readings.length > 1
    ? ` · low ${escapeHTML(money(item.lowest, item.currency))} / high ${escapeHTML(money(item.highest, item.currency))}` : '';
  return `<article class="item ${item.archived ? 'archived' : ''}" data-id="${item.item_id}">
    <div class="thumb" style="--hue:${hueOf(item.host)}"><div class="tags">${tags}</div><span class="id">#${item.item_id}</span>${escapeHTML(initialsOf(item.host))}</div>
    <div class="body">
      <div class="host"><a href="${escapeHTML(safeURL(item.url))}" target="_blank" rel="noopener noreferrer">${escapeHTML(item.host)}</a>
        <span class="badge ${item.manual ? 'net' : 'read'}" title="${item.manual ? 'This store blocks automated reads: prices are recorded by hand' : 'Prices update automatically'}">${item.manual ? 'Manual' : 'Auto'}</span></div>
      <h3>${escapeHTML(item.title)}</h3>
      <div class="variant"><span class="chip">${escapeHTML(item.variant || 'Any variant')}</span>${stockBadge(item)}</div>
      <div class="price-row">${price}</div>
      ${sparkline(item.readings)}
      <div class="foot">Checked ${escapeHTML(relativeTime(item.last_checked_at))} · ${item.readings.length} reading${item.readings.length === 1 ? '' : 's'}${range}</div>
      <div class="actions">
        <button data-action="history">History</button>
        <button data-action="check" ${item.manual || item.archived ? 'disabled' : ''} title="${item.manual ? 'Manual stores cannot be read automatically: use Record price' : 'Fetch the live price now (check_item)'}">Check now</button>
        <button data-action="record" ${item.archived ? 'disabled' : ''} title="Log a price you read yourself (record_snapshot)">Record price</button>
        ${item.archived ? '' : '<button data-action="archive" class="danger" title="Remove from the wishlist, keeping its history (archive_item)">Archive</button>'}
      </div>
    </div>
  </article>`;
}

function renderAlerts() {
  const view = state.alertsView;
  const alerts = view.unreadOnly ? state.alerts.filter((alert) => !alert.read) : state.alerts;
  const unread = state.alerts.filter((alert) => !alert.read);
  const rows = alerts.length ? alerts.map((alert) => {
    const kind = ALERT_KINDS[alert.kind] || { label: alert.kind, icon: '•' };
    return `<div class="alert-row ${alert.read ? '' : 'unread'}">
      <input type="checkbox" data-select="${alert.alert_id}" ${alert.read ? 'disabled' : ''} ${view.selected.has(alert.alert_id) ? 'checked' : ''} aria-label="Select alert">
      <div class="alert-icon ${escapeHTML(alert.kind)}" title="${escapeHTML(kind.label)}">${kind.icon}</div>
      <div class="alert-text"><b>${escapeHTML(alert.summary)}</b><span>${escapeHTML(alert.detail)}</span></div>
      <div class="alert-meta">
        <span>${escapeHTML(relativeTime(alert.created_at))}</span>
        <span class="badge ${alert.pushed ? 'muted' : 'net'}">${alert.pushed ? 'Pushed' : 'Not pushed yet'}</span>
        <span class="badge ${alert.read ? 'muted' : 'sale'}">${alert.read ? 'Read' : 'Unread'}</span>
        <button data-history="${alert.item_id}">Item #${alert.item_id}</button>
        ${alert.read ? '' : `<button data-ack="${alert.alert_id}">Mark read</button>`}
      </div>
    </div>`;
  }).join('') : `<div class="empty">${view.unreadOnly ? 'No unread alerts. You are all caught up.' : 'No alerts yet. Run the watcher (dzung-personal-shopper watch --once) to look for changes.'}</div>`;

  $('#tab-alerts').innerHTML = `
    <div class="section-head"><div><h2>Alerts</h2><p>From <span class="chip tool">list_alerts</span>, in the same words the push notification used. Marking read calls <span class="chip tool">ack_alerts</span>.</p></div></div>
    <div class="toolbar">
      <label class="check"><input type="checkbox" id="alerts-unread" ${view.unreadOnly ? 'checked' : ''}> Unread only</label>
      <span class="spacer"></span>
      <button id="alerts-ack-selected" ${view.selected.size ? '' : 'disabled'}>Mark selected read (${view.selected.size})</button>
      <button id="alerts-ack-all" class="primary" ${unread.length ? '' : 'disabled'}>Mark all read (${unread.length})</button>
    </div>
    <div class="alert-list">${rows}</div>`;
}

function renderAdd() {
  if ($('#add-form')) return; // keep what the user typed across refreshes
  $('#tab-add').innerHTML = `
    <div class="section-head"><div><h2>Add an item</h2><p>Check a store with <span class="chip tool">inspect_url</span>, then track it with <span class="chip tool">add_item</span>.</p></div></div>
    <div class="grid-2">
      <form class="panel" id="add-form" autocomplete="off">
        <label class="field">Product URL<span class="help">Any product page. Shopify stores are read automatically.</span>
          <input type="url" name="url" required placeholder="https://www.cuyana.com/products/classic-easy-tote"></label>
        <div class="form-row">
          <label class="field">Size or colour<span class="help">As the store names it, e.g. M or Black / M. Empty tracks any.</span>
            <input type="text" name="variant" placeholder="M"></label>
          <label class="field">Title<span class="help">Only used when the store cannot be read.</span>
            <input type="text" name="title" placeholder="Classic Easy Tote"></label>
        </div>
        <label class="field">Notes<span class="help">A note to yourself.</span><input type="text" name="notes" placeholder="Wait for 20% off"></label>
        <div class="actions">
          <button type="button" id="add-inspect">Inspect URL</button>
          <button type="submit" class="primary" id="add-submit">Add to wishlist</button>
        </div>
        <p class="muted" style="font-size:12px;margin:12px 0 0">Both buttons contact the store over the network, exactly as Claude would.</p>
      </form>
      <div class="panel" id="add-result">
        <h3>Result</h3><p class="sub">The tool's structured output appears here.</p>
        <div class="note"><b>inspect_url</b> probes the store's <code>/meta.json</code> to tell whether prices will update on their own. <b>add_item</b> does the same detection, records today's price when it can, and checks that your size exists.</div>
      </div>
    </div>`;
}

function renderTools() {
  if (!state.tools.length) {
    $('#tab-tools').innerHTML = '<div class="loading">Loading tool list…</div>';
    return;
  }
  const counts = {};
  state.log.forEach((entry) => { counts[entry.tool] = (counts[entry.tool] || 0) + 1; });
  const cards = state.tools.map((tool) => {
    const info = TOOL_INFO[tool.name] || { effect: 'read', views: [] };
    const properties = tool.input_schema?.properties || {};
    const required = new Set(tool.input_schema?.required || []);
    const inputs = Object.entries(properties).map(([name, schema]) => `<div class="param">
        <code>${escapeHTML(name)}</code><span><span class="type">${escapeHTML(schemaType(schema))}</span> ${required.has(name) ? '<span class="req">required</span>' : ''}</span>
        ${schema.description ? `<span class="pdesc">${escapeHTML(schema.description)}</span>` : ''}</div>`).join('') || '<div class="muted">No arguments.</div>';
    const outputs = Object.keys(tool.output_schema?.properties || {});
    return `<div class="panel tool-card">
      <div class="tool-head"><h3>${escapeHTML(tool.name)}</h3>
        <div class="actions">${info.effect === 'write' ? '<span class="badge write">Writes</span>' : '<span class="badge read">Read-only</span>'}${info.network ? '<span class="badge net">Network</span>' : ''}</div></div>
      <p class="desc">${escapeHTML(tool.description)}</p>
      <div class="params"><h4>Inputs</h4>${inputs}
        ${outputs.length ? `<h4>Returns</h4><div>${outputs.map((name) => `<span class="chip">${escapeHTML(name)}</span>`).join(' ')}</div>` : ''}</div>
      <div class="foot"><span>Used in: ${escapeHTML(info.views.join(', ') || 'Playground only')} · called ${counts[tool.name] || 0}×</span>
        <button class="primary" data-try="${escapeHTML(tool.name)}">Try it</button></div>
    </div>`;
  }).join('');

  $('#tab-tools').innerHTML = `
    <div class="section-head"><div><h2>MCP tools</h2><p>The ${state.tools.length} tools this server registers, read live from <code>tools/list</code>. Claude sees exactly these names, descriptions and schemas.</p></div></div>
    <div class="panel" style="margin-bottom:16px"><h3>How a dashboard click reaches the database</h3><p class="sub">The same path a Claude tool call takes, with an in-memory transport instead of stdio.</p>
      <div class="flow">
        <div class="node"><b>This page</b><span>POST /api/tools/{name}</span></div><div class="arrow">→</div>
        <div class="node"><b>dashboard</b><span>MCP client session</span></div><div class="arrow">→</div>
        <div class="node mcp"><b>mcpserver</b><span>${state.tools.length} tool handlers</span></div><div class="arrow">→</div>
        <div class="node"><b>store · sources · detect</b><span>SQLite, Shopify, manual</span></div>
      </div></div>
    <div class="tool-grid">${cards}</div>`;
}

function schemaType(schema) {
  const type = Array.isArray(schema.type) ? schema.type.filter((entry) => entry !== 'null').join('|') : schema.type;
  if (type === 'array') return `${schemaType(schema.items || {})}[]`;
  return type || 'any';
}

function renderLog() {
  const counts = {};
  const durations = {};
  state.log.forEach((entry) => {
    counts[entry.tool] = (counts[entry.tool] || 0) + 1;
    durations[entry.tool] = (durations[entry.tool] || 0) + entry.ms;
  });
  const names = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const failures = state.log.filter((entry) => !entry.ok).length;
  const rows = state.log.map((entry) => `<tr class="clickable" data-log="${entry.id}">
      <td class="mono">${escapeHTML(entry.at.toLocaleTimeString())}</td>
      <td><span class="chip tool">${escapeHTML(entry.tool)}</span></td>
      <td>${escapeHTML(entry.origin)}</td>
      <td class="mono">${escapeHTML(JSON.stringify(entry.args)).slice(0, 80)}</td>
      <td>${entry.ok ? '<span class="badge good">ok</span>' : `<span class="badge bad" title="${escapeHTML(entry.error)}">error</span>`}</td>
      <td class="num">${entry.ms.toFixed(1)} ms</td></tr>`).join('');

  $('#tab-log').innerHTML = `
    <div class="section-head"><div><h2>Call log</h2><p>Every MCP tool call this page has made since it opened. Click a row for the full request and response.</p></div>
      <button id="log-clear" ${state.log.length ? '' : 'disabled'}>Clear log</button></div>
    <div class="grid-2">
      <div class="panel"><h3>Calls by tool</h3><p class="sub">${state.log.length} call${state.log.length === 1 ? '' : 's'}, ${failures} failed.</p>
        ${names.length ? hbars(names.map((name) => ({ label: name, value: counts[name] }))) : '<div class="empty small">No calls yet.</div>'}</div>
      <div class="panel"><h3>Average latency</h3><p class="sub">Time spent inside the tool, measured on the server.</p>
        ${names.length ? hbars(names.map((name) => ({ label: name, value: durations[name] / counts[name], display: `${(durations[name] / counts[name]).toFixed(1)} ms`, color: '#d6a35c' }))) : '<div class="empty small">No calls yet.</div>'}</div>
    </div>
    <div class="panel"><div class="table-wrap"><table class="data">
      <thead><tr><th>Time</th><th>Tool</th><th>Triggered by</th><th>Arguments</th><th>Status</th><th style="text-align:right">Duration</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6" class="muted">No calls yet.</td></tr>'}</tbody></table></div></div>`;
}

// ---------- JSON display ----------

function prettyJSON(value) {
  const json = escapeHTML(JSON.stringify(value ?? null, null, 2));
  return json.replace(/(&quot;(?:[^&]|&(?!quot;))*&quot;)(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (match, string, colon, literal) => {
      if (string) return colon ? `<span class="k">${string}</span>${colon}` : `<span class="s">${string}</span>`;
      if (literal) return `<span class="b">${literal}</span>`;
      return `<span class="n">${match}</span>`;
    });
}

// ---------- Modal and toasts ----------

function openModal(title, html) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#modal').hidden = false;
  const focusable = $('#modal-body input, #modal-body textarea, #modal-body button');
  if (focusable) focusable.focus();
}

function closeModal() {
  $('#modal').hidden = true;
  $('#modal-body').innerHTML = '';
}

function toast(message, kind = 'info', tool = '') {
  const element = document.createElement('div');
  element.className = `toast ${kind}`;
  element.innerHTML = `${tool ? `<span class="tool">${escapeHTML(tool)}</span>` : ''}${escapeHTML(message)}`;
  $('#toasts').appendChild(element);
  setTimeout(() => element.remove(), kind === 'error' ? 8000 : 4500);
}

async function withBusy(button, action) {
  button.disabled = true;
  button.classList.add('busy');
  try {
    return await action();
  } finally {
    button.disabled = false;
    button.classList.remove('busy');
  }
}

// ---------- Item actions ----------

async function openHistory(itemID) {
  const raw = state.items.find((item) => item.item_id === itemID);
  if (!raw) {
    toast(`Item ${itemID} is not on the wishlist any more.`, 'error');
    return;
  }
  openModal(raw.title, '<div class="loading">Loading history…</div>');
  try {
    const history = await callTool('get_price_history', { item_id: itemID }, 'Item history');
    state.histories.set(itemID, history);
  } catch (error) {
    $('#modal-body').innerHTML = `<div class="error-box">${escapeHTML(error.message)}</div>`;
    return;
  }
  const item = enrich(raw);
  const newestFirst = [...item.readings].reverse();
  $('#modal-body').innerHTML = `
    <div class="actions" style="margin-bottom:6px">
      <span class="badge ${item.manual ? 'net' : 'read'}">${item.manual ? 'Manual entry' : 'Automatic'}</span>
      <span class="chip">${escapeHTML(item.variant || 'Any variant')}</span>${stockBadge(item)}
      ${item.discount ? `<span class="badge sale">Sale −${item.discount}%</span>` : ''}${item.atLowest ? '<span class="badge good">Lowest ever</span>' : ''}
    </div>
    <div class="stat-row">
      <div class="stat"><div class="label">Current</div><div class="value">${escapeHTML(money(item.hasPrice ? item.price_cents : null, item.currency))}</div></div>
      <div class="stat"><div class="label">Was</div><div class="value">${escapeHTML(item.discount ? money(item.compare_cents, item.currency) : '—')}</div></div>
      <div class="stat"><div class="label">Lowest seen</div><div class="value">${escapeHTML(item.lowest ? money(item.lowest, item.currency) : '—')}</div></div>
      <div class="stat"><div class="label">Highest seen</div><div class="value">${escapeHTML(item.highest ? money(item.highest, item.currency) : '—')}</div></div>
      <div class="stat"><div class="label">Readings</div><div class="value">${item.readings.length}</div></div>
    </div>
    ${priceChart(item.readings, item.currency, item.readings.length > 1 ? item.lowest : 0)}
    <div class="actions" style="margin:16px 0">
      ${item.manual || item.archived ? '' : `<button class="primary" data-modal-action="check" data-id="${item.item_id}">Check now</button>`}
      ${item.archived ? '' : `<button data-modal-action="record" data-id="${item.item_id}">Record price</button>`}
      <a class="button" href="${escapeHTML(safeURL(item.url))}" target="_blank" rel="noopener noreferrer">Open store page ↗</a>
      ${item.archived ? '' : `<button class="danger" data-modal-action="archive" data-id="${item.item_id}">Archive</button>`}
    </div>
    <div class="table-wrap"><table class="data"><thead><tr><th>When</th><th style="text-align:right">Price</th><th>Sale</th><th>Available</th></tr></thead>
      <tbody>${newestFirst.map((reading) => `<tr><td>${escapeHTML(dateTime(reading.fetched_at))}</td>
        <td class="num">${escapeHTML(money(reading.price_cents, reading.currency))}</td>
        <td>${reading.on_sale ? '<span class="badge sale">on sale</span>' : ''}</td>
        <td>${reading.available ? '<span class="badge good">yes</span>' : '<span class="badge bad">sold out</span>'}</td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">No readings yet.</td></tr>'}</tbody></table></div>
    <p class="muted" style="font-size:12px">Item #${item.item_id} · <span class="chip tool">get_price_history</span></p>`;
}

async function checkItem(itemID, button) {
  await withBusy(button, async () => {
    try {
      const result = await callTool('check_item', { item_id: itemID }, 'Wishlist → Check now');
      toast(result.message, 'info', 'check_item');
      closeModal();
      await loadAll();
    } catch (error) {
      toast(error.message, 'error', 'check_item');
    }
  });
}

function openRecord(itemID) {
  const item = enrich(state.items.find((entry) => entry.item_id === itemID));
  openModal(`Record a price · ${item.title}`, `
    <form id="record-form" data-id="${item.item_id}">
      <p class="note" style="margin-top:0">Read the price off the store page, then log it here. This calls <span class="chip tool">record_snapshot</span>, the way stores behind bot protection are tracked.</p>
      <div class="form-row">
        <label class="field">Price<span class="help">As shown, e.g. 98.00</span><input type="text" name="price" required inputmode="decimal" value="${item.hasPrice ? (item.price_cents / 100).toFixed(2) : ''}"></label>
        <label class="field">Currency<span class="help">ISO code</span><input type="text" name="currency" required maxlength="3" value="${escapeHTML(item.currency || 'USD')}"></label>
      </div>
      <div class="form-row">
        <label class="field">Crossed-out price<span class="help">Optional, when the page shows a sale</span><input type="text" name="compare" inputmode="decimal" value="${item.discount ? (item.compare_cents / 100).toFixed(2) : ''}"></label>
        <label class="field">Sizes in stock<span class="help">Comma separated. Include yours if it is available.</span><input type="text" name="variants" value="${escapeHTML(item.variant || '')}"></label>
      </div>
      <label class="check" style="margin-bottom:14px"><input type="checkbox" name="available" checked> Purchasable at all</label>
      <div class="actions"><button type="submit" class="primary">Record price</button><button type="button" data-close>Cancel</button></div>
      <div id="record-error"></div>
    </form>`);
}

async function submitRecord(form) {
  const itemID = Number(form.dataset.id);
  const data = new FormData(form);
  const price = parseCents(data.get('price'));
  const compare = data.get('compare') ? parseCents(data.get('compare')) : 0;
  const errorBox = $('#record-error');
  if (!price) { errorBox.innerHTML = '<div class="error-box" style="margin-top:12px">Enter a price like 98 or 98.50.</div>'; return; }
  if (compare === null) { errorBox.innerHTML = '<div class="error-box" style="margin-top:12px">The crossed-out price must look like 145 or 145.00.</div>'; return; }
  const args = {
    item_id: itemID, price_cents: price, currency: String(data.get('currency')).trim().toUpperCase(),
    available: data.get('available') === 'on',
    available_variants: String(data.get('variants') || '').split(',').map((value) => value.trim()).filter(Boolean),
  };
  if (compare) args.compare_cents = compare;
  await withBusy(form.querySelector('[type=submit]'), async () => {
    try {
      const result = await callTool('record_snapshot', args, 'Wishlist → Record price');
      toast(result.message, 'info', 'record_snapshot');
      closeModal();
      await loadAll();
    } catch (error) {
      errorBox.innerHTML = `<div class="error-box" style="margin-top:12px">${escapeHTML(error.message)}</div>`;
    }
  });
}

async function archiveItem(itemID, button) {
  const item = state.items.find((entry) => entry.item_id === itemID);
  if (!window.confirm(`Archive "${item?.title}"? It leaves the wishlist, but its price history is kept.`)) return;
  await withBusy(button, async () => {
    try {
      const result = await callTool('archive_item', { item_id: itemID }, 'Wishlist → Archive');
      toast(result.message, 'info', 'archive_item');
      closeModal();
      await loadAll();
    } catch (error) {
      toast(error.message, 'error', 'archive_item');
    }
  });
}

async function ackAlerts(ids, button) {
  if (!ids.length) return;
  await withBusy(button, async () => {
    try {
      const result = await callTool('ack_alerts', { alert_ids: ids }, 'Alerts → Mark read');
      toast(result.message, 'info', 'ack_alerts');
      await loadAlerts();
    } catch (error) {
      toast(error.message, 'error', 'ack_alerts');
    }
  });
}

// ---------- Add item ----------

function addFormArgs(withExtras) {
  const data = new FormData($('#add-form'));
  const args = { url: String(data.get('url') || '').trim() };
  if (withExtras) {
    for (const key of ['variant', 'title', 'notes']) {
      const value = String(data.get(key) || '').trim();
      if (value) args[key] = value;
    }
  }
  return args;
}

function showAddResult(tool, html) {
  $('#add-result').innerHTML = `<h3>Result <span class="chip tool">${escapeHTML(tool)}</span></h3>${html}`;
}

async function inspectURL(button) {
  const args = addFormArgs(false);
  if (!$('#add-form').reportValidity()) return;
  await withBusy(button, async () => {
    try {
      const result = await callTool('inspect_url', args, 'Add item → Inspect');
      showAddResult('inspect_url', `
        <div class="stat-row">
          <div class="stat"><div class="label">Platform</div><div class="value">${escapeHTML(result.platform)}</div></div>
          <div class="stat"><div class="label">Automatic</div><div class="value">${result.supported ? 'Yes' : 'No'}</div></div>
          <div class="stat"><div class="label">Store</div><div class="value">${escapeHTML(result.shop_name || result.host)}</div></div>
          <div class="stat"><div class="label">Currency</div><div class="value">${escapeHTML(result.currency || '—')}</div></div>
        </div>
        <div class="note">${result.supported ? 'Prices for this store update on their own: Check now and the watcher will both work.' : 'This store cannot be read automatically. You can still add it and log prices with Record price.'}<br><span class="muted">${escapeHTML(result.reason)}</span></div>
        <div class="result-head">Raw output</div><pre class="json">${prettyJSON(result)}</pre>`);
    } catch (error) {
      showAddResult('inspect_url', `<div class="error-box">${escapeHTML(error.message)}</div>`);
    }
  });
}

async function addItem(button) {
  const args = addFormArgs(true);
  await withBusy(button, async () => {
    try {
      const result = await callTool('add_item', args, 'Add item');
      const variants = (result.available_variants || []).map((name) => `<span class="chip">${escapeHTML(name)}</span>`).join(' ');
      showAddResult('add_item', `
        <div class="note" style="margin-bottom:12px"><b>${escapeHTML(result.message)}</b></div>
        <div class="stat-row">
          <div class="stat"><div class="label">Item</div><div class="value">#${result.item_id}</div></div>
          <div class="stat"><div class="label">Price</div><div class="value">${escapeHTML(result.price_cents ? money(result.price_cents, result.currency) : '—')}</div></div>
          <div class="stat"><div class="label">Tracking</div><div class="value">${result.auto_tracked ? 'Automatic' : 'Manual'}</div></div>
          <div class="stat"><div class="label">Your size</div><div class="value">${result.variant_in_stock == null ? (result.variant ? 'Not known yet' : 'Any') : result.variant_in_stock ? 'In stock' : 'Sold out'}</div></div>
        </div>
        ${variants ? `<div class="result-head">Sizes in stock</div><div class="actions">${variants}</div>` : ''}
        <div class="actions" style="margin-top:14px"><button data-history="${result.item_id}">View history</button><button data-goto="wishlist">Go to wishlist</button></div>
        <div class="result-head">Raw output</div><pre class="json">${prettyJSON(result)}</pre>`);
      if (!result.already_tracked) $('#add-form').reset();
      await loadAll();
    } catch (error) {
      showAddResult('add_item', `<div class="error-box">${escapeHTML(error.message)}</div>`);
    }
  });
}

// ---------- Playground ----------

function openPlayground(name) {
  const tool = state.tools.find((entry) => entry.name === name);
  const properties = tool.input_schema?.properties || {};
  const required = new Set(tool.input_schema?.required || []);
  const firstItem = state.items.find((item) => !item.archived && item.price_cents > 0)
    || state.items.find((item) => !item.archived) || state.items[0];
  const defaults = {
    item_id: firstItem?.item_id, url: firstItem?.url, limit: 5,
    alert_ids: state.alerts.filter((alert) => !alert.read).slice(0, 1).map((alert) => alert.alert_id),
  };
  const fields = Object.entries(properties).map(([field, schema]) => {
    const type = schemaType(schema);
    const label = `${escapeHTML(field)} <span class="muted" style="font-weight:400">${escapeHTML(type)}${required.has(field) ? ' · required' : ''}</span>`;
    const help = schema.description ? `<span class="help">${escapeHTML(schema.description)}</span>` : '';
    if (type === 'boolean') {
      return `<label class="check" style="margin-bottom:12px"><input type="checkbox" data-field="${escapeHTML(field)}" data-type="boolean"> ${label}</label>`;
    }
    const initial = defaults[field] != null && (required.has(field) || field === 'limit')
      ? (Array.isArray(defaults[field]) ? defaults[field].join(', ') : defaults[field]) : '';
    return `<label class="field">${label}${help}<input type="text" data-field="${escapeHTML(field)}" data-type="${escapeHTML(type)}" value="${escapeHTML(initial)}"
      placeholder="${type.endsWith('[]') ? 'comma separated' : ''}"></label>`;
  }).join('');
  const info = TOOL_INFO[name] || {};
  openModal(`Try ${name}`, `
    <p class="note" style="margin-top:0">${escapeHTML(tool.description)}${info.effect === 'write' ? '<br><b>This tool changes your data.</b>' : ''}${info.network ? ' <b>It contacts the store over the network.</b>' : ''}</p>
    <div class="grid-2" style="margin:12px 0 0">
      <form id="playground-form" data-tool="${escapeHTML(name)}">${fields || '<p class="muted">This tool takes no arguments.</p>'}</form>
      <div><div class="result-head" style="margin-top:0">Arguments sent (editable JSON)</div><textarea id="playground-args" spellcheck="false"></textarea></div>
    </div>
    <div class="actions"><button class="primary" id="playground-run">Run ${escapeHTML(name)}</button></div>
    <div id="playground-result"></div>`);
  syncPlaygroundArgs();
}

function syncPlaygroundArgs() {
  const args = {};
  $$('#playground-form [data-field]').forEach((input) => {
    const { field, type } = input.dataset;
    if (type === 'boolean') { if (input.checked) args[field] = true; return; }
    const value = input.value.trim();
    if (!value) return;
    if (type.endsWith('[]')) {
      const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
      args[field] = type.startsWith('integer') || type.startsWith('number') ? parts.map(Number) : parts;
    } else if (type === 'integer' || type === 'number') {
      args[field] = Number(value);
    } else {
      args[field] = value;
    }
  });
  $('#playground-args').value = JSON.stringify(args, null, 2);
}

async function runPlayground(button) {
  const name = $('#playground-form').dataset.tool;
  let args;
  try {
    args = JSON.parse($('#playground-args').value || '{}');
  } catch (error) {
    $('#playground-result').innerHTML = `<div class="error-box" style="margin-top:12px">Arguments are not valid JSON: ${escapeHTML(error.message)}</div>`;
    return;
  }
  await withBusy(button, async () => {
    let html;
    try {
      const result = await callTool(name, args, 'Playground');
      html = `<div class="result-head"><span class="badge good">ok</span> ${state.log[0].ms.toFixed(1)} ms · structured content</div><pre class="json">${prettyJSON(result)}</pre>`;
      if (TOOL_INFO[name]?.effect === 'write') loadAll();
    } catch (error) {
      html = `<div class="result-head"><span class="badge bad">error</span> the tool refused the call</div><div class="error-box">${escapeHTML(error.message)}</div>`;
    }
    $('#playground-result').innerHTML = html;
  });
}

function openLogEntry(id) {
  const entry = state.log.find((candidate) => candidate.id === id);
  if (!entry) return;
  openModal(`${entry.tool} · ${entry.at.toLocaleTimeString()}`, `
    <div class="actions">${entry.ok ? '<span class="badge good">ok</span>' : '<span class="badge bad">error</span>'}<span class="chip">${escapeHTML(entry.origin)}</span><span class="chip">${entry.ms.toFixed(1)} ms</span></div>
    <div class="result-head">Arguments</div><pre class="json">${prettyJSON(entry.args)}</pre>
    ${entry.ok ? `<div class="result-head">Structured result</div><pre class="json">${prettyJSON(entry.result)}</pre>`
      : `<div class="result-head">Error</div><div class="error-box">${escapeHTML(entry.error)}</div>`}`);
}

// ---------- Events ----------

function switchTab(name) {
  const changed = !$(`#tab-${name}`).classList.contains('active');
  $$('#tabs button').forEach((button) => button.classList.toggle('active', button.dataset.tab === name));
  $$('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${name}`));
  if (name === 'log') renderLog();
  if (name === 'tools') renderTools();
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (changed) window.scrollTo(0, 0);
}

function bindEvents() {
  $('#tabs').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tab]');
    if (button) switchTab(button.dataset.tab);
  });
  $('#refresh').addEventListener('click', loadAll);
  window.addEventListener('hashchange', () => {
    const name = location.hash.slice(1);
    if (name && $(`#tab-${CSS.escape(name)}`)) switchTab(name);
  });
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (event) => { if (event.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('#modal').hidden) closeModal(); });

  document.addEventListener('click', (event) => {
    const target = event.target;
    const goto = target.closest('[data-goto]');
    if (goto) { closeModal(); switchTab(goto.dataset.goto); return; }
    const history = target.closest('[data-history]');
    if (history) { openHistory(Number(history.dataset.history)); return; }
    if (target.closest('[data-close]')) { closeModal(); return; }

    const action = target.closest('[data-action]');
    if (action) {
      const itemID = Number(action.closest('[data-id]').dataset.id);
      if (action.dataset.action === 'history') openHistory(itemID);
      if (action.dataset.action === 'check') checkItem(itemID, action);
      if (action.dataset.action === 'record') openRecord(itemID);
      if (action.dataset.action === 'archive') archiveItem(itemID, action);
      return;
    }
    const modalAction = target.closest('[data-modal-action]');
    if (modalAction) {
      const itemID = Number(modalAction.dataset.id);
      if (modalAction.dataset.modalAction === 'check') checkItem(itemID, modalAction);
      if (modalAction.dataset.modalAction === 'record') openRecord(itemID);
      if (modalAction.dataset.modalAction === 'archive') archiveItem(itemID, modalAction);
      return;
    }
    const filter = target.closest('#wishlist-filters [data-filter]');
    if (filter) { state.wishlist.filter = filter.dataset.filter; renderWishlist(); return; }
    const ack = target.closest('[data-ack]');
    if (ack) { ackAlerts([Number(ack.dataset.ack)], ack); return; }
    if (target.id === 'alerts-ack-selected') { ackAlerts([...state.alertsView.selected], target); return; }
    if (target.id === 'alerts-ack-all') { ackAlerts(state.alerts.filter((alert) => !alert.read).map((alert) => alert.alert_id), target); return; }
    if (target.id === 'add-inspect') { inspectURL(target); return; }
    const tryButton = target.closest('[data-try]');
    if (tryButton) { openPlayground(tryButton.dataset.try); return; }
    if (target.id === 'playground-run') { runPlayground(target); return; }
    const logRow = target.closest('[data-log]');
    if (logRow) { openLogEntry(Number(logRow.dataset.log)); return; }
    if (target.id === 'log-clear') { state.log = []; updateCounts(); renderLog(); }
  });

  document.addEventListener('input', (event) => {
    if (event.target.id === 'wishlist-search') {
      state.wishlist.query = event.target.value;
      const caret = event.target.selectionStart;
      renderWishlist();
      const search = $('#wishlist-search');
      search.focus();
      search.setSelectionRange(caret, caret);
    }
    if (event.target.closest('#playground-form')) syncPlaygroundArgs();
  });

  document.addEventListener('change', (event) => {
    const target = event.target;
    if (target.id === 'wishlist-sort') { state.wishlist.sort = target.value; renderWishlist(); }
    if (target.id === 'wishlist-archived') { state.wishlist.showArchived = target.checked; renderWishlist(); }
    if (target.id === 'alerts-unread') { state.alertsView.unreadOnly = target.checked; renderAlerts(); }
    if (target.dataset.select) {
      const id = Number(target.dataset.select);
      if (target.checked) state.alertsView.selected.add(id); else state.alertsView.selected.delete(id);
      renderAlerts();
    }
    if (target.closest('#playground-form')) syncPlaygroundArgs();
  });

  document.addEventListener('submit', (event) => {
    event.preventDefault();
    if (event.target.id === 'add-form') addItem($('#add-submit'));
    if (event.target.id === 'record-form') submitRecord(event.target);
  });
}

async function start() {
  bindEvents();
  const initial = location.hash.slice(1);
  if (initial && $(`#tab-${CSS.escape(initial)}`)) switchTab(initial);
  try {
    state.meta = await getJSON('/api/meta');
    $('#demo-badge').hidden = !state.meta.demo;
    $('#footer-db').textContent = `Database: ${state.meta.database}${state.meta.demo ? ' (temporary demo copy, deleted on exit)' : ''}`;
    $('#footer-version').textContent = `dzung-personal-shopper ${state.meta.version}`;
    state.tools = (await getJSON('/api/tools')).tools || [];
  } catch (error) {
    toast(`Could not reach the dashboard server: ${error.message}`, 'error');
  }
  renderAdd();
  renderTools();
  await loadAll();
}

start();
