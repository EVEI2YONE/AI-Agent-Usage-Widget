#!/usr/bin/env node
'use strict';

/*
 * usage-engine.js: token usage snapshot for Claude Code, Codex and Grok.
 * Node 18 or newer. Reads the provider folders only and writes only its index under .cache/
 * next to this file. Costs come from usage-pricing.js, which must sit beside this file.
 *
 *   node usage-engine.js --json        [--now <ISO>] [--week-start mon|sun] [--cache <path>]
 *   node usage-engine.js --diagnostics [--now <ISO>] [--week-start mon|sun] [--cache <path>]
 *
 * Rules and the snapshot contract: scope.md. README.md summarises them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { loadRateTable, priceUsage, resolveRate } = require('./usage-pricing.js');

const SCHEMA = 1;
const ANALYTICS_VERSION = 1;
const INDEX_VERSION = 3;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
// The exact relative interval of the mini view. The aligned 15m window keeps its epoch buckets.
const RECENT_INTERVAL_MS = 15 * MINUTE_MS;
const PRIMARY_WINDOW_MINUTES = 300;
const SECONDARY_WINDOW_MINUTES = 10080;
const LF = 0x0a;
const CR = 0x0d;
const PROVIDERS = ['claude', 'codex', 'grok'];
const LABELS = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' };
const DEFAULT_CACHE_LABEL = '.cache/usage-index.json';
const DEFAULT_RATES_FILE = 'pricing.json';
const PRICED_PROVIDER = 'claude';
const CURRENCY = 'USD';
const UNKNOWN_MODEL = 'unknown';
const SESSION_KEY_CHARS = 16;
const SUBAGENT_FOLDER = 'subagents';
const JSONL_EXT = '.jsonl';
const BYTE_ORDER_MARK = /^﻿/;
const COMPONENTS = Object.freeze(['fresh', 'cacheWrite', 'cacheRead', 'output']);
// Cache-write splits. BROKEN_SPLIT marks a breakdown that contradicts the canonical total.
const ZERO_SPLIT = Object.freeze({ a5: 0, a1: 0, al: 0, bx: 0 });
const BROKEN_SPLIT = Object.freeze({ a5: 0, a1: 0, al: 0, bx: 1 });

// Rule 1. calendarDay: each bucket is one local calendar day, starting at local midnight.
// bucketMs of the calendar-day window is nominal (DST days are 23 or 25 hours long).
const WINDOWS = [
  { id: '5m', label: '5 min', bucketMs: MINUTE_MS, count: 5 },
  { id: '15m', label: '15 min', bucketMs: MINUTE_MS, count: 15 },
  { id: '30m', label: '30 min', bucketMs: 5 * MINUTE_MS, count: 6 },
  { id: '1h', label: '1 hour', bucketMs: 5 * MINUTE_MS, count: 12 },
  { id: '4h', label: '4 hours', bucketMs: 15 * MINUTE_MS, count: 16 },
  { id: '8h', label: '8 hours', bucketMs: 30 * MINUTE_MS, count: 16 },
  { id: '1d', label: '1 day', bucketMs: HOUR_MS, count: 24 },
  { id: '1w', label: '1 week', bucketMs: DAY_MS, count: 7, calendarDay: true },
];

// Cumulative Codex counters: I input, C cached read, W cache write, O output, T total.
const ZERO_CUM = Object.freeze({ I: 0, C: 0, W: 0, O: 0, T: 0 });

// ---- helpers ---------------------------------------------------------------

// Token counts: finite, non-negative integers. Anything else counts as 0.
function count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

// The count a record states, or null when it states none or a value that is not a count.
function explicitCount(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

function nonEmpty(v) {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function zeroTokens() {
  return { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
}

function eventTotal(ev) {
  return ev.f + ev.w + ev.r + ev.o;
}

function tallyInto(tokens, ev) {
  tokens.fresh += ev.f;
  tokens.cacheWrite += ev.w;
  tokens.cacheRead += ev.r;
  tokens.output += ev.o;
}

function totalOf(tokens) {
  return tokens.fresh + tokens.cacheWrite + tokens.cacheRead + tokens.output;
}

function excludingOf(tokens) {
  return tokens.fresh + tokens.cacheWrite + tokens.output;
}

function summarize(events) {
  const tokens = zeroTokens();
  for (const ev of events) tallyInto(tokens, ev);
  return {
    tokens,
    total: totalOf(tokens),
    excludingCacheReads: excludingOf(tokens),
    events: events.length,
  };
}

function toMs(v) {
  if (v === undefined || v === null) return Date.now();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) throw new TypeError('invalid time');
  return ms;
}

// ---- attribution -----------------------------------------------------------

// Opaque session key: a hash of the provider and its raw session id. No id or path is stored.
function sessionKeyOf(provider, rawId) {
  const raw = nonEmpty(rawId);
  if (raw === null) return null;
  return crypto.createHash('sha256').update(`${provider}\n${raw}`).digest('hex').slice(0, SESSION_KEY_CHARS);
}

function modelOf(ev) {
  return ev.m || UNKNOWN_MODEL;
}

function sessionOf(ev) {
  return ev.s === undefined ? null : ev.s;
}

// Cache-write attribution of one event. a5 explicit 5m tokens, a1 explicit 1h tokens, al tokens
// with no duration (priced as 5m, assumed), bx 1 when the breakdown contradicts the canonical
// total. Zero fields are not stored, so cacheOf reads them back as zero.
function cacheOf(ev) {
  return { a5: ev.a5 || 0, a1: ev.a1 || 0, al: ev.al || 0, bx: ev.bx ? 1 : 0 };
}

function withCache(ev, c) {
  if (c.a5) ev.a5 = c.a5;
  if (c.a1) ev.a1 = c.a1;
  if (c.al) ev.al = c.al;
  if (c.bx) ev.bx = 1;
  return ev;
}

// Splits canonical cache-write tokens w by duration. Explicit 1h is kept. Explicit 5m wins;
// with only 1h given, the rest is 5m. Any remainder with no duration is 5m and assumed.
// Explicit 5m and 1h that do not add up to w, or that exceed w, are inconsistent: w stays
// canonical and the cache-write price is left unpriced.
function splitCacheWrite(w, detail) {
  if (w === 0) return ZERO_SPLIT;
  const e5 = explicitCount(detail.ephemeral_5m_input_tokens);
  const e1 = explicitCount(detail.ephemeral_1h_input_tokens);
  if (e5 !== null && e1 !== null && e5 + e1 !== w) return BROKEN_SPLIT;
  const a1 = e1 === null ? 0 : e1;
  let a5 = 0;
  if (e5 !== null) a5 = e5;
  else if (e1 !== null) a5 = w - a1;
  const al = w - a1 - a5;
  if (a1 > w || al < 0) return BROKEN_SPLIT;
  return { a5, a1, al, bx: 0 };
}

// A subagent file (<session>/subagents/agent-*.jsonl) belongs to the enclosing session folder.
function isSubagentFile(file) {
  return path.basename(path.dirname(file)) === SUBAGENT_FOLDER;
}

// The session a Claude file belongs to when its record names none: the file name, or for a
// subagent file the enclosing session folder.
function claudeFileSession(file) {
  const name = isSubagentFile(file) ? path.basename(path.dirname(path.dirname(file))) : path.basename(file, JSONL_EXT);
  return sessionKeyOf('claude', name);
}

// ---- windows and weeks -----------------------------------------------------

// Bucket starts and ends for one rolling window, ending with the current partial bucket.
function windowBounds(spec, nowMs) {
  const starts = [];
  const ends = [];
  if (spec.calendarDay) {
    const now = new Date(nowMs);
    for (let back = spec.count - 1; back >= 0; back--) {
      starts.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime());
      ends.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back + 1).getTime());
    }
  } else {
    const current = Math.floor(nowMs / spec.bucketMs) * spec.bucketMs;
    const oldest = current - (spec.count - 1) * spec.bucketMs;
    for (let i = 0; i < spec.count; i++) {
      starts.push(oldest + i * spec.bucketMs);
      ends.push(oldest + (i + 1) * spec.bucketMs);
    }
  }
  return { start: starts[0], end: nowMs, starts, ends };
}

function bucketIndex(spec, bounds, t) {
  if (t < bounds.start || t > bounds.end) return -1;
  if (!spec.calendarDay) {
    return Math.min(spec.count - 1, Math.floor((t - bounds.start) / spec.bucketMs));
  }
  for (let i = bounds.starts.length - 1; i >= 0; i--) {
    if (t >= bounds.starts[i]) return i;
  }
  return -1;
}

// Aggregates one rolling window and each of its buckets. Membership and bucket edges are the
// ones windowBounds and bucketIndex define. pricer is null when the provider has no rates in use.
function windowAgg(spec, events, nowMs, pricer) {
  const bounds = windowBounds(spec, nowMs);
  const total = newAgg(pricer !== null);
  const buckets = bounds.starts.map(() => newAgg(pricer !== null));
  for (const ev of events) {
    const i = bucketIndex(spec, bounds, ev.t);
    if (i < 0) continue;
    addToAgg(total, ev, pricer);
    addToAgg(buckets[i], ev, pricer);
  }
  return { bounds, total, buckets };
}

// events: sorted by time, all at or before nowMs. The legacy token shape.
function windowOut(spec, events, nowMs) {
  const { bounds, total, buckets } = windowAgg(spec, events, nowMs, null);
  return {
    id: spec.id,
    label: spec.label,
    bucketMs: spec.bucketMs,
    count: spec.count,
    start: iso(bounds.start),
    end: iso(nowMs),
    tokens: { ...total.tokens },
    total: totalOf(total.tokens),
    excludingCacheReads: excludingOf(total.tokens),
    events: total.events,
    buckets: buckets.map((b, i) => ({
      start: iso(bounds.starts[i]),
      total: totalOf(b.tokens),
      excludingCacheReads: excludingOf(b.tokens),
    })),
  };
}

// Claude and Grok: a chain of seven-day windows started by the first event at or after the
// previous window's end. The last window is the current one. members are its events when active.
function inferredPlan(events, nowMs) {
  const base = { source: 'inferred', anchorAt: null, resetAt: null, active: false, stale: false };
  if (events.length === 0) return { base, members: [] };
  let last = null;
  for (let i = 0; i < events.length; ) {
    const anchor = events[i].t;
    const end = anchor + WEEK_MS;
    let j = i;
    while (j < events.length && events[j].t < end) j++;
    last = { anchor, end, from: i, to: j };
    i = j;
  }
  base.anchorAt = iso(last.anchor);
  base.resetAt = iso(last.end);
  base.active = nowMs < last.end;
  return { base, members: base.active ? events.slice(last.from, last.to) : [] };
}

function inferredWeek(events, nowMs) {
  const plan = inferredPlan(events, nowMs);
  return { ...plan.base, ...summarize(plan.members) };
}

// Codex: the provider's weekly reset. Anchor = resets_at - 7 days. members ignore staleness.
function providerPlan(events, lim, nowMs) {
  const sec = lim && lim.s ? lim.s : null;
  const base = { source: 'provider', anchorAt: null, resetAt: null, active: false, stale: true };
  if (!sec) return { base, members: [] };
  const resetMs = sec.r * 1000;
  const anchor = resetMs - WEEK_MS;
  base.anchorAt = iso(anchor);
  base.resetAt = iso(resetMs);
  base.stale = !(resetMs > nowMs);
  base.active = !base.stale;
  return { base, members: events.filter((ev) => ev.t >= anchor && ev.t <= nowMs) };
}

function providerWeek(events, lim, nowMs) {
  const plan = providerPlan(events, lim, nowMs);
  return { ...plan.base, ...summarize(plan.members) };
}

function calendarStart(nowMs, weekStart) {
  const now = new Date(nowMs);
  const back = weekStart === 'sun' ? now.getDay() : (now.getDay() + 6) % 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
}

function calendarPlan(events, nowMs, weekStart) {
  const startMs = calendarStart(nowMs, weekStart);
  return {
    startAt: iso(startMs),
    endAt: iso(nowMs),
    members: events.filter((ev) => ev.t >= startMs && ev.t <= nowMs),
  };
}

function calendarOut(events, nowMs, weekStart) {
  const plan = calendarPlan(events, nowMs, weekStart);
  return { startAt: plan.startAt, endAt: plan.endAt, ...summarize(plan.members) };
}

// ---- pricing and aggregates ------------------------------------------------

// Prices one event per cost component through usage-pricing.js. Each component is its own
// priceUsage call, so the sums stay per event. A cache-write breakdown that contradicts the
// canonical total is left unpriced.
function priceEvent(table, ev) {
  const model = modelOf(ev);
  const c = cacheOf(ev);
  return {
    fresh: priceUsage(table, model, { input: ev.f }),
    cacheWrite:
      c.bx === 1
        ? { usd: null, priced: false, assumption: null, status: null }
        : priceUsage(table, model, { cacheWrite5m: c.a5, cacheWrite1h: c.a1, cacheWriteLegacy: c.al }),
    cacheRead: priceUsage(table, model, { cacheRead: ev.r }),
    output: priceUsage(table, model, { output: ev.o }),
  };
}

// One pricer per provider and run. Each event is priced once, however many windows and groups it
// falls in. statusOf names the rate status of a model, or null when no rate applies to it.
function createPricer(table) {
  const memo = new WeakMap();
  return {
    of(ev) {
      let p = memo.get(ev);
      if (p === undefined) {
        p = priceEvent(table, ev);
        memo.set(ev, p);
      }
      return p;
    },
    statusOf(model) {
      const resolved = resolveRate(table, model);
      return resolved === null ? null : resolved.status;
    },
  };
}

function newAgg(priced) {
  return {
    priced,
    events: 0,
    tokens: zeroTokens(),
    usd: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
    open: { fresh: false, cacheWrite: false, cacheRead: false, output: false },
    unpriced: 0,
    assumed: 0,
    unknownModel: 0,
    unknownSession: 0,
    inconsistent: 0,
  };
}

// Adds one event. A component with an unpriced price keeps its sum open (null) and its
// tokens are counted as unpriced. With no pricer, every component is open.
function addToAgg(agg, ev, pricer) {
  const c = cacheOf(ev);
  const prices = pricer === null ? null : pricer.of(ev);
  const tokensOf = { fresh: ev.f, cacheWrite: ev.w, cacheRead: ev.r, output: ev.o };
  agg.events++;
  tallyInto(agg.tokens, ev);
  if (c.bx === 1) agg.inconsistent++;
  if (modelOf(ev) === UNKNOWN_MODEL) agg.unknownModel += eventTotal(ev);
  if (sessionOf(ev) === null) agg.unknownSession += eventTotal(ev);
  for (const name of COMPONENTS) {
    const price = prices === null ? null : prices[name];
    if (price !== null && price.priced === true) {
      agg.usd[name] += price.usd;
      if (name === 'cacheWrite') agg.assumed += c.al;
    } else {
      agg.open[name] = true;
      agg.unpriced += tokensOf[name];
    }
  }
}

function aggregate(events, pricer) {
  const agg = newAgg(pricer !== null);
  for (const ev of events) addToAgg(agg, ev, pricer);
  return agg;
}

function sumOrNull(values) {
  return values.every((v) => v !== null) ? values.reduce((a, b) => a + b, 0) : null;
}

// Monetary view of an aggregate. Every component is null unless all of its events priced.
// Without rates, the whole cost is n/a and the coverage is incomplete, even for an empty sum.
function costOut(agg) {
  const assumedCacheWriteTokens = agg.assumed;
  if (!agg.priced) {
    return {
      currency: CURRENCY,
      fresh: null,
      cacheWrite: null,
      cacheRead: null,
      output: null,
      total: null,
      excludingCacheReads: null,
      coverage: { complete: false, unpricedTokens: totalOf(agg.tokens), assumedCacheWriteTokens },
    };
  }
  const v = {};
  for (const name of COMPONENTS) v[name] = agg.open[name] ? null : agg.usd[name];
  return {
    currency: CURRENCY,
    fresh: v.fresh,
    cacheWrite: v.cacheWrite,
    cacheRead: v.cacheRead,
    output: v.output,
    total: sumOrNull([v.fresh, v.cacheWrite, v.cacheRead, v.output]),
    excludingCacheReads: sumOrNull([v.fresh, v.cacheWrite, v.output]),
    coverage: { complete: agg.unpriced === 0, unpricedTokens: agg.unpriced, assumedCacheWriteTokens },
  };
}

function ratio(part, whole) {
  return whole > 0 ? part / whole : null;
}

// Token shares are the top-level fields; the cost shares sit under cost and need complete dollars.
function efficiencyOut(tokens, cost) {
  const inputSide = tokens.fresh + tokens.cacheWrite + tokens.cacheRead;
  const costInput =
    cost.fresh === null || cost.cacheWrite === null || cost.cacheRead === null
      ? null
      : cost.fresh + cost.cacheWrite + cost.cacheRead;
  return {
    cacheReadShare: ratio(tokens.cacheRead, inputSide),
    outputShare: ratio(tokens.output, totalOf(tokens)),
    cost: {
      cacheReadShare: costInput === null ? null : ratio(cost.cacheRead, costInput),
      outputShare: cost.total === null ? null : ratio(cost.output, cost.total),
    },
  };
}

// A metric: tokens, totals, event count, monetary view and efficiency.
function metricOut(agg) {
  const tokens = { ...agg.tokens };
  const cost = costOut(agg);
  return {
    tokens,
    total: totalOf(tokens),
    excludingCacheReads: excludingOf(tokens),
    events: agg.events,
    cost,
    efficiency: efficiencyOut(tokens, cost),
  };
}

function compareKeys(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

// Groups events by key. Each group keeps its aggregate, first and last times and its models.
// Groups are sorted by total tokens, largest first; a null key sorts last among equal totals.
function groupEvents(events, keyOf, pricer) {
  const groups = new Map();
  for (const ev of events) {
    const key = keyOf(ev);
    let g = groups.get(key);
    if (g === undefined) {
      g = { key, agg: newAgg(pricer !== null), first: ev.t, last: ev.t, models: new Set() };
      groups.set(key, g);
    }
    addToAgg(g.agg, ev, pricer);
    g.first = Math.min(g.first, ev.t);
    g.last = Math.max(g.last, ev.t);
    g.models.add(modelOf(ev));
  }
  return [...groups.values()].sort(
    (a, b) => totalOf(b.agg.tokens) - totalOf(a.agg.tokens) || compareKeys(a.key, b.key)
  );
}

// ---- Codex limits ----------------------------------------------------------

// Compact copy of one rate_limits record: u = used_percent, r = resets_at (unix seconds).
function compactLimit(rateLimits, t) {
  if (!Number.isFinite(t) || !rateLimits || typeof rateLimits !== 'object') return null;
  const pick = (w) =>
    w && typeof w === 'object' && Number.isFinite(w.used_percent) && Number.isFinite(w.resets_at)
      ? { u: w.used_percent, r: w.resets_at }
      : null;
  const p = pick(rateLimits.primary);
  const s = pick(rateLimits.secondary);
  if (!p && !s) return null;
  return { t, plan: nonEmpty(rateLimits.plan_type), p, s };
}

function pickLimit(list, nowMs) {
  let best = null;
  for (const lim of list) {
    if (lim.t <= nowMs && (!best || lim.t >= best.t)) best = lim;
  }
  return best;
}

function limitsOut(lim, nowMs) {
  if (!lim) return null;
  const out = (w, minutes) => (w ? { usedPercent: w.u, windowMinutes: minutes, resetsAt: iso(w.r * 1000) } : null);
  const primary = out(lim.p, PRIMARY_WINDOW_MINUTES);
  const secondary = out(lim.s, SECONDARY_WINDOW_MINUTES);
  const stale = [primary, secondary].some((w) => w && Date.parse(w.resetsAt) <= nowMs);
  return { observedAt: iso(lim.t), stale, planType: lim.plan, primary, secondary };
}

// ---- Codex cumulative deltas -----------------------------------------------

function cumulative(tu) {
  const I = count(tu.input_tokens);
  const C = count(tu.cached_input_tokens);
  const W = count(tu.cache_write_input_tokens);
  const O = count(tu.output_tokens);
  const T = Number.isFinite(tu.total_tokens) ? count(tu.total_tokens) : I + O;
  return { I, C, W, O, T };
}

// Advances the per-file state with one cumulative reading and returns the event deltas.
// A lower total means a new baseline: the new reading itself is the delta.
function advanceCodex(cx, cur) {
  const prev = cx.last;
  let base = ZERO_CUM;
  if (prev && cur.T < prev.T) {
    cx.resets++;
    cx.retiredT += prev.T;
  } else if (prev) {
    base = prev;
  }
  const dI = Math.max(0, cur.I - base.I);
  const dC = Math.max(0, cur.C - base.C);
  const dW = Math.max(0, cur.W - base.W);
  const dO = Math.max(0, cur.O - base.O);
  const f = Math.max(0, dI - dC - dW);
  cx.normT += f + dW + dC + dO;
  cx.last = cur;
  return { f, w: dW, r: dC, o: dO };
}

// A session_meta record names the session; a turn_context record names the model. Each applies
// to the token deltas that follow it. Neither changes the cumulative baseline.
function noteCodexSession(cx, payload) {
  const id = payload && typeof payload === 'object' ? sessionKeyOf('codex', payload.id) : null;
  if (id !== null) cx.session = id;
}

function noteCodexModel(cx, payload) {
  const model = payload && typeof payload === 'object' ? nonEmpty(payload.model) : null;
  if (model !== null) cx.model = model;
}

// ---- JSONL reading ---------------------------------------------------------

// Calls onLine(buffer) for each complete, non-blank line in bytes [from, to).
// Returns the offset just after the last complete line; a trailing partial line is left for later.
function scanRange(fd, from, to, onLine) {
  const len = to - from;
  if (len <= 0) return from;
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  if (got === 0) return from;
  const data = got === len ? buf : buf.subarray(0, got);
  const last = data.lastIndexOf(LF, got - 1);
  if (last < 0) return from;
  let pos = from === 0 && got >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0;
  while (pos <= last) {
    const nl = data.indexOf(LF, pos);
    let end = nl;
    if (end > pos && data[end - 1] === CR) end--;
    let s = pos;
    while (s < end && (data[s] === 0x20 || data[s] === 0x09)) s++;
    if (s < end) onLine(data.subarray(pos, end));
    pos = nl + 1;
  }
  return from + last + 1;
}

function newJsonlUnit(provider, file) {
  const unit = { size: 0, mtimeMs: 0, offset: 0, lines: 0, usage: 0, parseErrors: 0, noTime: 0, events: [] };
  if (provider === 'codex') unit.cx = { last: null, retiredT: 0, normT: 0, resets: 0, lim: null, model: null, session: null };
  if (provider === 'claude') {
    unit.sid = claudeFileSession(file);
    unit.joins = isSubagentFile(file);
  }
  return unit;
}

function parseLine(lineBuf, unit) {
  unit.lines++;
  try {
    return JSON.parse(lineBuf.toString('utf8'));
  } catch (err) {
    unit.parseErrors++;
    return undefined;
  }
}

// Claude: one event per usage record. Dedupe happens in dedupeClaude. A record without its own
// sessionId joins the session of its file (the parent session, for a subagent file).
function ingestClaude(lineBuf, unit) {
  const rec = parseLine(lineBuf, unit);
  if (rec === undefined) return;
  const msg = rec && typeof rec === 'object' ? rec.message : null;
  const usage = msg && typeof msg === 'object' ? msg.usage : null;
  if (!usage || typeof usage !== 'object') return;
  unit.usage++;
  const t = Date.parse(rec.timestamp);
  if (!Number.isFinite(t)) {
    unit.noTime++;
    return;
  }
  const w = count(usage.cache_creation_input_tokens);
  const detail = usage.cache_creation && typeof usage.cache_creation === 'object' ? usage.cache_creation : {};
  const ev = {
    t,
    f: count(usage.input_tokens),
    w,
    r: count(usage.cache_read_input_tokens),
    o: count(usage.output_tokens),
    m: nonEmpty(msg.model) || UNKNOWN_MODEL,
    s: unit.joins ? unit.sid : sessionKeyOf('claude', rec.sessionId) || unit.sid,
  };
  withCache(ev, splitCacheWrite(w, detail));
  const key = nonEmpty(msg.id) || nonEmpty(rec.requestId);
  if (key) ev.k = key;
  unit.events.push(ev);
}

// Codex: deltas of the cumulative total_token_usage, one event per token_count record. Each delta
// carries the model and session that were current when it was read.
function ingestCodex(lineBuf, unit) {
  const rec = parseLine(lineBuf, unit);
  if (rec === undefined || !rec || typeof rec !== 'object') return;
  if (rec.type === 'session_meta') {
    noteCodexSession(unit.cx, rec.payload);
    return;
  }
  if (rec.type === 'turn_context') {
    noteCodexModel(unit.cx, rec.payload);
    return;
  }
  const payload = rec.type === 'event_msg' ? rec.payload : null;
  if (!payload || typeof payload !== 'object' || payload.type !== 'token_count') return;
  const t = Date.parse(rec.timestamp);
  const hasTime = Number.isFinite(t);
  const limit = compactLimit(payload.rate_limits, hasTime ? t : NaN);
  if (limit && (!unit.cx.lim || t >= unit.cx.lim.t)) unit.cx.lim = limit;
  const info = payload.info;
  const tu = info && typeof info === 'object' ? info.total_token_usage : null;
  if (!tu || typeof tu !== 'object') return;
  unit.usage++;
  const delta = advanceCodex(unit.cx, cumulative(tu));
  if (delta.f + delta.w + delta.r + delta.o === 0) return;
  if (!hasTime) {
    unit.noTime++;
    return;
  }
  unit.events.push({
    t,
    f: delta.f,
    w: delta.w,
    r: delta.r,
    o: delta.o,
    m: unit.cx.model || UNKNOWN_MODEL,
    s: unit.cx.session,
  });
}

// Reads a JSONL file from its last complete line when it only grew; otherwise from the start.
function readJsonlUnit(provider, file, st, prev, ctx) {
  const grew = prev !== null && st.size > prev.size && prev.offset <= prev.size;
  const unit = grew ? prev : newJsonlUnit(provider, file);
  const from = grew ? prev.offset : 0;
  const ingest = provider === 'codex' ? ingestCodex : ingestClaude;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err) {
    noteUnreadable(ctx, err);
    return null;
  }
  try {
    unit.offset = scanRange(fd, from, st.size, (line) => ingest(line, unit));
  } catch (err) {
    noteUnreadable(ctx, err);
    return null;
  } finally {
    fs.closeSync(fd);
  }
  unit.size = st.size;
  unit.mtimeMs = st.mtimeMs;
  return unit;
}

// ---- Grok ------------------------------------------------------------------

function pushGrok(unit, t, cur, attr) {
  if (cur.I + cur.C + cur.W + cur.O === 0) return;
  if (!Number.isFinite(t)) {
    unit.noTime++;
    return;
  }
  unit.events.push({ t, f: Math.max(0, cur.I - cur.C - cur.W), w: cur.W, r: cur.C, o: cur.O, m: attr.m, s: attr.s });
}

// Grok: one usage.json per session. Each turn is one event at its endedAt.
// Session totals that the turns do not cover are placed at updatedAt (approx).
// events.jsonl is not read: its turn_ended records carry no turn number.
// Model: a turn's own model, else the session's explicit model, else UNKNOWN_MODEL. The
// remainder takes the session's model only when no turn names a different one.
function readGrokUnit(file, st, ctx) {
  const unit = { size: st.size, mtimeMs: st.mtimeMs, offset: 0, lines: 0, usage: 0, parseErrors: 0, noTime: 0, approx: 0, chk: 0, events: [] };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    noteUnreadable(ctx, err);
    return null;
  }
  let doc;
  try {
    doc = JSON.parse(text.replace(BYTE_ORDER_MARK, ''));
  } catch (err) {
    unit.parseErrors = 1;
    return unit;
  }
  if (!doc || typeof doc !== 'object') {
    unit.parseErrors = 1;
    return unit;
  }
  const session = doc.session && typeof doc.session === 'object' ? doc.session : {};
  const turns = Array.isArray(doc.turns) ? doc.turns : [];
  const updatedAt = Date.parse(doc.updatedAt);
  // The session folder names the session when usage.json carries no sessionId.
  const sessionKey = sessionKeyOf('grok', nonEmpty(doc.sessionId) || path.basename(path.dirname(file)));
  const sessionModel = nonEmpty(session.model);
  let remainderModel = sessionModel;
  const sum = { I: 0, C: 0, W: 0, O: 0 };
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    const cur = {
      I: count(turn.inputTokens),
      C: count(turn.cachedReadTokens),
      W: count(turn.cacheCreationTokens),
      O: count(turn.outputTokens),
    };
    unit.usage++;
    for (const k of Object.keys(sum)) sum[k] += cur[k];
    const turnModel = nonEmpty(turn.model);
    if (turnModel !== null && sessionModel !== null && turnModel !== sessionModel) remainderModel = null;
    let t = Date.parse(turn.endedAt);
    if (!Number.isFinite(t)) {
      unit.approx++;
      t = updatedAt;
    }
    pushGrok(unit, t, cur, { m: turnModel || sessionModel || UNKNOWN_MODEL, s: sessionKey });
  }
  const totals = { I: session.inputTokens, C: session.cachedReadTokens, W: session.cacheCreationTokens, O: session.outputTokens };
  const rem = { I: 0, C: 0, W: 0, O: 0 };
  let mismatch = false;
  for (const k of Object.keys(totals)) {
    if (typeof totals[k] !== 'number' || !Number.isFinite(totals[k])) continue;
    if (count(totals[k]) !== sum[k]) mismatch = true;
    rem[k] = Math.max(0, count(totals[k]) - sum[k]);
  }
  if (rem.I + rem.C + rem.W + rem.O > 0) {
    unit.approx++;
    pushGrok(unit, updatedAt, rem, { m: remainderModel || UNKNOWN_MODEL, s: sessionKey });
  }
  unit.checked = 1;
  unit.chk = mismatch ? 1 : 0;
  return unit;
}

// ---- Claude dedupe ---------------------------------------------------------

// One API response can appear on several lines, in several files, with the same message.id.
// Each id counts once. Tokens: the field-wise maximum, at the earliest time. Model and session:
// one known value is kept; conflicting known values become unknown and are counted. Cache
// duration: taken from the copies whose canonical cache-write total is the merged total.
function mergeTokens(copies) {
  const first = copies[0];
  const out = { t: first.t, f: first.f, w: first.w, r: first.r, o: first.o, differs: false };
  for (const ev of copies) {
    if (ev.f !== first.f || ev.w !== first.w || ev.r !== first.r || ev.o !== first.o) out.differs = true;
    out.t = Math.min(out.t, ev.t);
    out.f = Math.max(out.f, ev.f);
    out.w = Math.max(out.w, ev.w);
    out.r = Math.max(out.r, ev.r);
    out.o = Math.max(out.o, ev.o);
  }
  return out;
}

function mergeModel(copies) {
  const known = new Set(copies.map(modelOf).filter((m) => m !== UNKNOWN_MODEL));
  if (known.size === 1) return { m: [...known][0], conflict: 0 };
  return { m: UNKNOWN_MODEL, conflict: known.size > 1 ? 1 : 0 };
}

function mergeSession(copies) {
  const known = new Set(copies.map(sessionOf).filter((s) => s !== null));
  if (known.size === 1) return { s: [...known][0], conflict: 0 };
  return { s: null, conflict: known.size > 1 ? 1 : 0 };
}

function isAssumedOnly(split, w) {
  return split.a5 === 0 && split.a1 === 0 && split.al === w && split.bx === 0;
}

function splitSignature(split) {
  return `${split.a5}/${split.a1}/${split.al}/${split.bx}`;
}

// A copy with no breakdown yields to explicit ones. Two different explicit splits conflict, and
// the cache-write cost is then n/a.
function mergeCache(copies, w) {
  if (w === 0) return { split: ZERO_SPLIT, conflict: 0 };
  const atTotal = copies.filter((c) => c.w === w).map(cacheOf);
  const explicit = new Map();
  for (const split of atTotal) {
    if (!isAssumedOnly(split, w)) explicit.set(splitSignature(split), split);
  }
  if (explicit.size === 1) return { split: [...explicit.values()][0], conflict: 0 };
  if (explicit.size > 1) return { split: BROKEN_SPLIT, conflict: 1 };
  return { split: atTotal[0], conflict: 0 };
}

function mergeCopies(copies) {
  const tokens = mergeTokens(copies);
  const model = mergeModel(copies);
  const session = mergeSession(copies);
  const cache = mergeCache(copies, tokens.w);
  const event = withCache(
    { t: tokens.t, f: tokens.f, w: tokens.w, r: tokens.r, o: tokens.o, m: model.m, s: session.s },
    cache.split
  );
  return {
    event,
    differs: tokens.differs,
    conflicts: { models: model.conflict, sessions: session.conflict, cacheDurations: cache.conflict },
  };
}

function dedupeClaude(events) {
  const byKey = new Map();
  const groups = [];
  for (const ev of events) {
    if (ev.k === undefined) {
      groups.push([ev]);
      continue;
    }
    let g = byKey.get(ev.k);
    if (g === undefined) {
      g = [];
      byKey.set(ev.k, g);
      groups.push(g);
    }
    g.push(ev);
  }
  const conflicts = { models: 0, sessions: 0, cacheDurations: 0 };
  let differing = 0;
  const out = groups.map((copies) => {
    const merged = mergeCopies(copies);
    if (merged.differs) differing++;
    conflicts.models += merged.conflicts.models;
    conflicts.sessions += merged.conflicts.sessions;
    conflicts.cacheDurations += merged.conflicts.cacheDurations;
    return merged.event;
  });
  return { events: out, duplicates: events.length - out.length, differing, conflicts };
}

// ---- discovery and the index -----------------------------------------------

function noteUnreadable(ctx, err) {
  const code = err && err.code ? String(err.code) : 'ERROR';
  ctx.unreadable.set(code, (ctx.unreadable.get(code) || 0) + 1);
}

function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (err) {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (err) {
    return false;
  }
}

function listDir(dir, ctx) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') noteUnreadable(ctx, err);
    return [];
  }
}

function walkJsonl(dir, ctx, out) {
  for (const entry of listDir(dir, ctx)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, ctx, out);
    else if (entry.isFile() && entry.name.endsWith(JSONL_EXT)) out.push(full);
  }
  return out;
}

function discover(id, dir, ctx) {
  if (id === 'claude') {
    const root = path.join(dir, 'projects');
    return { present: dirExists(root), files: walkJsonl(root, ctx, []).sort() };
  }
  if (id === 'codex') {
    const sessions = walkJsonl(path.join(dir, 'sessions'), ctx, []);
    const archived = walkJsonl(path.join(dir, 'archived_sessions'), ctx, []);
    const names = new Set(sessions.map((f) => path.basename(f)));
    ctx.overlap = archived.filter((f) => names.has(path.basename(f))).length;
    const present = dirExists(path.join(dir, 'sessions')) || dirExists(path.join(dir, 'archived_sessions'));
    return { present, files: sessions.concat(archived).sort() };
  }
  // Grok: <sessions>/<cwd-encoded>/<session-uuid>/usage.json. No other file is opened.
  const root = path.join(dir, 'sessions');
  const files = [];
  for (const d1 of listDir(root, ctx)) {
    if (!d1.isDirectory()) continue;
    for (const d2 of listDir(path.join(root, d1.name), ctx)) {
      if (!d2.isDirectory()) continue;
      const usage = path.join(root, d1.name, d2.name, 'usage.json');
      if (isFile(usage)) files.push(usage);
      else ctx.noUsageFolders++;
    }
  }
  return { present: dirExists(root), files: files.sort() };
}

// The index stores a SHA-256 of each file's path, never the path itself.
function unitKey(id, file) {
  return crypto.createHash('sha256').update(`${id}\n${file}`).digest('hex').slice(0, 32);
}

function refreshUnits(id, files, prevUnits, ctx) {
  const units = {};
  let dirty = false;
  for (const file of files) {
    const key = unitKey(id, file);
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      noteUnreadable(ctx, err);
      dirty = true;
      continue;
    }
    let prev = prevUnits[key] || null;
    if (prev && (!Array.isArray(prev.events) || (id === 'codex' && !prev.cx))) prev = null;
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      units[key] = prev;
      continue;
    }
    dirty = true;
    const unit = id === 'grok' ? readGrokUnit(file, st, ctx) : readJsonlUnit(id, file, st, prev, ctx);
    if (unit) units[key] = unit;
  }
  if (Object.keys(prevUnits).length !== Object.keys(units).length) dirty = true;
  return { units, dirty };
}

function emptyDoc() {
  const providers = {};
  for (const id of PROVIDERS) providers[id] = { units: {} };
  return { version: INDEX_VERSION, providers };
}

// An index of another version (for example 2) is rebuilt from the data, not treated as an error.
function loadIndex(cachePath) {
  if (cachePath === null) return { doc: emptyDoc(), status: 'off' };
  let text;
  try {
    text = fs.readFileSync(cachePath, 'utf8');
  } catch (err) {
    return { doc: emptyDoc(), status: err.code === 'ENOENT' ? 'new' : 'rebuilt' };
  }
  try {
    const doc = JSON.parse(text.replace(BYTE_ORDER_MARK, ''));
    const valid =
      doc &&
      doc.version === INDEX_VERSION &&
      doc.providers &&
      PROVIDERS.every((id) => doc.providers[id] && doc.providers[id].units && typeof doc.providers[id].units === 'object');
    if (!valid) throw new Error('index shape');
    return { doc, status: 'hit' };
  } catch (err) {
    return { doc: emptyDoc(), status: 'rebuilt' };
  }
}

function saveIndex(cachePath, doc, notes) {
  const tmp = `${cachePath}.${process.pid}.new`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(doc));
    fs.renameSync(tmp, cachePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (ignored) {
      // nothing to clean up
    }
    notes.push(`index not saved (${err.code || 'error'}); the next run reads the data again`);
  }
}

// ---- roots -----------------------------------------------------------------

function resolveRoots(custom) {
  if (custom) {
    return {
      dirs: { claude: custom.claude, codex: custom.codex, grok: custom.grok },
      names: {
        claude: 'custom root/projects',
        codex: 'custom root/sessions, custom root/archived_sessions',
        grok: 'custom root/sessions/*/*/usage.json',
      },
    };
  }
  const home = os.homedir();
  const claudeEnv = process.env.CLAUDE_CONFIG_DIR;
  const codexEnv = process.env.CODEX_HOME;
  return {
    dirs: {
      claude: claudeEnv || path.join(home, '.claude'),
      codex: codexEnv || path.join(home, '.codex'),
      grok: path.join(home, '.grok'),
    },
    names: {
      claude: `${claudeEnv ? '$CLAUDE_CONFIG_DIR' : '~/.claude'}/projects`,
      codex: `${codexEnv ? '$CODEX_HOME' : '~/.codex'}/sessions, ${codexEnv ? '$CODEX_HOME' : '~/.codex'}/archived_sessions`,
      grok: '~/.grok/sessions/*/*/usage.json',
    },
  };
}

// Rates come from the injected table when a caller gives one (tests), otherwise from the
// project's pricing.json. A missing or invalid file gives an empty table and a diagnostic.
function resolveRates(options) {
  if (options.rateTable !== undefined) return { table: options.rateTable, diagnostic: null };
  const file = options.ratesPath === undefined ? path.join(__dirname, DEFAULT_RATES_FILE) : options.ratesPath;
  return loadRateTable(file);
}

// ---- per-provider pipeline -------------------------------------------------

function collect(id, units) {
  const acc = {
    files: 0, bytes: 0, lines: 0, usage: 0, parseErrors: 0, noTime: 0,
    approx: 0, resets: 0, chkCount: 0, chkBad: 0, events: [], limits: [],
  };
  for (const unit of Object.values(units)) {
    acc.files++;
    acc.bytes += unit.size;
    acc.lines += unit.lines;
    acc.usage += unit.usage;
    acc.parseErrors += unit.parseErrors;
    acc.noTime += unit.noTime;
    acc.approx += unit.approx || 0;
    if (id === 'codex') {
      acc.resets += unit.cx.resets;
      acc.chkCount++;
      if (unit.cx.normT !== unit.cx.retiredT + (unit.cx.last ? unit.cx.last.T : 0)) acc.chkBad++;
      if (unit.cx.lim) acc.limits.push(unit.cx.lim);
    } else if (id === 'grok') {
      acc.chkCount += unit.checked || 0;
      acc.chkBad += unit.chk || 0;
    }
    for (const ev of unit.events) acc.events.push(ev);
  }
  return acc;
}

function noConflicts() {
  return { models: 0, sessions: 0, cacheDurations: 0 };
}

function buildProvider(id, acc, ctx, found, roots, nowMs, weekStart, failed, rates) {
  const notes = [];
  const checks = [];
  const available = acc.files > 0;
  let events = acc.events;
  let duplicates = 0;
  let differing = 0;
  let conflicts = noConflicts();

  if (id === 'claude') {
    const d = dedupeClaude(events);
    events = d.events;
    duplicates = d.duplicates;
    differing = d.differing;
    conflicts = d.conflicts;
    const ok = acc.usage === events.length + duplicates + acc.noTime;
    checks.push({
      ok,
      text: `duplicates counted: ${fmtInt(acc.usage)} usage records = ${fmtInt(events.length)} unique message ids + ${fmtInt(duplicates)} duplicates + ${fmtInt(acc.noTime)} without time`,
    });
    if (differing > 0) notes.push(`${fmtInt(differing)} message.id group(s) had differing usage; the field-wise maximum is used`);
  } else if (id === 'codex') {
    const ok = acc.chkBad === 0;
    checks.push({
      ok,
      text: `per-file delta sums equal the last cumulative total: ${fmtInt(acc.chkCount - acc.chkBad)}/${fmtInt(acc.chkCount)} files`,
    });
    if (acc.resets > 0) notes.push(`${fmtInt(acc.resets)} cumulative decrease(s) treated as new baselines`);
    if (ctx.overlap > 0) notes.push(`${fmtInt(ctx.overlap)} file name(s) exist in both sessions and archived_sessions; both are counted`);
  } else if (id === 'grok') {
    checks.push({
      ok: acc.chkBad === 0,
      text: `turn sums equal session totals: ${fmtInt(acc.chkCount - acc.chkBad)}/${fmtInt(acc.chkCount)} sessions`,
    });
    if (acc.chkBad > 0) notes.push(`${fmtInt(acc.chkBad)} session(s) whose turn sums differ from session totals; the difference is placed at updatedAt`);
    if (ctx.noUsageFolders > 0) notes.push(`${fmtInt(ctx.noUsageFolders)} session folder(s) without usage.json ignored`);
  }
  if (acc.approx > 0) notes.push(`${fmtInt(acc.approx)} Grok time(s) missing; placed at updatedAt (timeSource approx)`);

  events = events.filter((ev) => eventTotal(ev) > 0).sort((a, b) => a.t - b.t);
  const eventsKept = events.length;
  const visible = events.filter((ev) => ev.t <= nowMs);
  if (visible.length < events.length) notes.push(`${fmtInt(events.length - visible.length)} event(s) after --now ignored`);

  let rollingPlan;
  let limits = null;
  if (id === 'codex') {
    const lim = pickLimit(acc.limits, nowMs);
    limits = limitsOut(lim, nowMs);
    rollingPlan = providerPlan(visible, lim, nowMs);
    if (!lim) notes.push('no rate_limits record found; limits and the weekly reset are unknown');
    else if (!lim.s) notes.push('latest rate_limits record has no secondary (weekly) window; the weekly reset is unknown');
    if (limits && limits.stale) notes.push('Codex limits are stale: a reset time has passed');
  } else {
    rollingPlan = inferredPlan(visible, nowMs);
    if (!rollingPlan.base.active && rollingPlan.base.anchorAt) notes.push('rolling week not active: the next usage starts a new window');
  }
  const rolling = { ...rollingPlan.base, ...summarize(rollingPlan.members) };
  const calendar = calendarPlan(visible, nowMs, weekStart);

  for (const check of checks) {
    if (!check.ok) notes.push(`CHECK FAILED: ${check.text}`);
  }
  for (const [code, n] of ctx.unreadable) notes.push(`${fmtInt(n)} file(s) could not be read (${code}); skipped`);
  if (acc.noTime > 0) notes.push(`${fmtInt(acc.noTime)} usage record(s) without a valid timestamp skipped`);
  if (failed) notes.push('read failed; see errors');
  else if (!found.present) notes.push(`data root ${roots.names[id]} not found`);
  else if (!available) notes.push(`no usage files under ${roots.names[id]}`);

  const pricing = pricingOut(id, rates);
  const pricer = pricing.status === 'loaded' && available ? createPricer(rates.table) : null;
  const analytics = analyticsOut({ id, available, visible, nowMs, pricer, pricing, rollingPlan, calendar, conflicts });

  return {
    provider: {
      id,
      label: LABELS[id],
      available,
      newestEventAt: visible.length ? iso(visible[visible.length - 1].t) : null,
      windows: WINDOWS.map((spec) => windowOut(spec, visible, nowMs)),
      weekly: { rolling, calendar: { startAt: calendar.startAt, endAt: calendar.endAt, ...summarize(calendar.members) } },
      limits,
      diagnostics: {
        files: acc.files,
        bytes: acc.bytes,
        linesRead: acc.lines,
        usageRecords: acc.usage,
        duplicatesSkipped: duplicates,
        parseErrors: acc.parseErrors,
        eventsKept,
        timeSource: acc.approx > 0 ? 'approx' : 'exact',
        notes,
      },
      analytics,
    },
    detail: {
      roots: roots.names[id],
      rangeOldest: events.length ? iso(events[0].t) : null,
      rangeNewest: events.length ? iso(events[events.length - 1].t) : null,
      checks,
    },
  };
}

function runProvider(id, roots, indexProviders, nowMs, weekStart, rates) {
  const ctx = { unreadable: new Map(), noUsageFolders: 0, overlap: 0 };
  const found = discover(id, roots.dirs[id], ctx);
  const prevUnits = indexProviders[id].units;
  const { units, dirty } = refreshUnits(id, found.files, prevUnits, ctx);
  indexProviders[id] = { units };
  const built = buildProvider(id, collect(id, units), ctx, found, roots, nowMs, weekStart, false, rates);
  return { ...built, dirty };
}

// ---- analytics -------------------------------------------------------------

// Pricing status of a provider. Only Claude has rates in use.
function pricingOut(id, rates) {
  if (id !== PRICED_PROVIDER) return { status: 'not-applicable', diagnostic: null };
  if (rates.diagnostic === null) return { status: 'loaded', diagnostic: null };
  return { status: 'unavailable', diagnostic: rates.diagnostic };
}

function windowAnalytics(spec, events, nowMs, pricer) {
  const { bounds, total, buckets } = windowAgg(spec, events, nowMs, pricer);
  return {
    id: spec.id,
    label: spec.label,
    start: iso(bounds.start),
    end: iso(nowMs),
    ...metricOut(total),
    buckets: buckets.map((b, i) => ({
      start: iso(bounds.starts[i]),
      total: totalOf(b.tokens),
      excludingCacheReads: excludingOf(b.tokens),
      cost: costOut(b),
    })),
  };
}

// Coverage diagnostics. Every note says why a sum is incomplete or an assumption applies.
function coverageOut(input) {
  const { id, available, pricing, total, conflicts } = input;
  const cost = costOut(total);
  const notes = [];
  if (pricing.status === 'unavailable') notes.push(`${pricing.diagnostic}; Claude costs are n/a`);
  if (pricing.status === 'not-applicable') notes.push(`${LABELS[id]} has no rates in use; costs are n/a`);
  if (!available) notes.push('no usage data; costs are n/a');
  if (pricing.status !== 'not-applicable' && total.unknownModel > 0) {
    notes.push(`${fmtInt(total.unknownModel)} token(s) on unknown models are unpriced`);
  }
  if (total.inconsistent > 0) {
    notes.push(`${fmtInt(total.inconsistent)} event(s) with an inconsistent cache-write breakdown: cache-write cost is n/a`);
  }
  if (total.assumed > 0) {
    notes.push(`${fmtInt(total.assumed)} cache-write token(s) without a 5m/1h breakdown priced at the 5m rate (assumed)`);
  }
  if (conflicts.models > 0) notes.push(`${fmtInt(conflicts.models)} message.id group(s) with conflicting models counted as unknown`);
  if (conflicts.sessions > 0) notes.push(`${fmtInt(conflicts.sessions)} message.id group(s) with conflicting sessions counted as unknown`);
  if (conflicts.cacheDurations > 0) {
    notes.push(`${fmtInt(conflicts.cacheDurations)} message.id group(s) with conflicting cache-duration breakdowns: cache-write cost is n/a`);
  }
  return {
    complete: cost.coverage.complete,
    unpricedTokens: cost.coverage.unpricedTokens,
    assumedCacheWriteTokens: total.assumed,
    unknownModelTokens: total.unknownModel,
    unknownSessionTokens: total.unknownSession,
    inconsistentCacheEvents: total.inconsistent,
    conflicts: { ...conflicts },
    notes,
  };
}

// The analytics block: every aggregate is built from the same visible events, so the models,
// sessions, windows and weekly metrics reconcile with the provider totals.
function analyticsOut(input) {
  const { id, available, visible, nowMs, pricer, pricing, rollingPlan, calendar, conflicts } = input;
  const total = aggregate(visible, pricer);
  const recentFrom = nowMs - RECENT_INTERVAL_MS;
  const recent = aggregate(visible.filter((ev) => ev.t >= recentFrom && ev.t <= nowMs), pricer);
  const modelGroups = groupEvents(visible, modelOf, pricer);
  const sessionGroups = groupEvents(visible, sessionOf, pricer);
  return {
    version: ANALYTICS_VERSION,
    pricing,
    total: metricOut(total),
    recent15m: { start: iso(recentFrom), end: iso(nowMs), ...metricOut(recent) },
    windows: WINDOWS.map((spec) => windowAnalytics(spec, visible, nowMs, pricer)),
    weekly: {
      rolling: { ...rollingPlan.base, ...metricOut(aggregate(rollingPlan.members, pricer)) },
      calendar: {
        startAt: calendar.startAt,
        endAt: calendar.endAt,
        ...metricOut(aggregate(calendar.members, pricer)),
      },
    },
    models: modelGroups.map((g) => ({
      model: g.key,
      pricingStatus: pricer === null ? null : pricer.statusOf(g.key),
      ...metricOut(g.agg),
    })),
    sessions: sessionGroups.map((g) => ({
      sessionKey: g.key,
      firstAt: iso(g.first),
      lastAt: iso(g.last),
      models: [...g.models].sort(),
      ...metricOut(g.agg),
    })),
    sessionCount: sessionGroups.filter((g) => g.key !== null).length,
    coverage: coverageOut({ id, available, pricing, total, conflicts }),
  };
}

// ---- entry point -----------------------------------------------------------

// options: now (ms, Date or ISO string; default now), weekStart ('mon' | 'sun'),
// cachePath (default <folder>/.cache/usage-index.json; null disables the index),
// roots ({ claude, codex, grok } folders; tests use this), rateTable (an injected table of
// the usage-pricing.js shape; tests use this) or ratesPath (a pricing file; default pricing.json
// beside this file).
function run(options = {}) {
  const nowMs = toMs(options.now);
  const weekStart = options.weekStart === 'sun' ? 'sun' : 'mon';
  const roots = resolveRoots(options.roots || null);
  const cachePath =
    options.cachePath === undefined ? path.join(__dirname, '.cache', 'usage-index.json') : options.cachePath;
  const rates = resolveRates(options);
  const index = loadIndex(cachePath);
  const providers = {};
  const detail = {};
  const errors = [];
  let dirty = index.status !== 'hit';
  for (const id of PROVIDERS) {
    try {
      const r = runProvider(id, roots, index.doc.providers, nowMs, weekStart, rates);
      providers[id] = r.provider;
      detail[id] = r.detail;
      dirty = dirty || r.dirty;
    } catch (err) {
      const code = err && err.code ? err.code : 'error';
      errors.push({ provider: id, message: `${LABELS[id]} read failed (${code})` });
      const failed = buildProvider(
        id,
        collect(id, {}),
        { unreadable: new Map(), noUsageFolders: 0, overlap: 0 },
        { present: true, files: [] },
        roots,
        nowMs,
        weekStart,
        true,
        rates
      );
      providers[id] = failed.provider;
      detail[id] = failed.detail;
    }
  }
  const notes = [];
  if (index.status === 'rebuilt') notes.push('index was corrupt or from another version; rebuilt from the data');
  if (cachePath !== null && dirty) saveIndex(cachePath, index.doc, notes);
  for (const id of PROVIDERS) providers[id].diagnostics.notes.push(...notes);
  const cacheLabel = cachePath === null ? 'off' : cachePath === path.join(__dirname, '.cache', 'usage-index.json') ? DEFAULT_CACHE_LABEL : path.basename(cachePath);
  const snapshot = {
    schema: SCHEMA,
    generatedAt: iso(nowMs),
    weekStart,
    providers,
    errors,
  };
  return { snapshot, detail, cache: { status: index.status, label: cacheLabel } };
}

function buildSnapshot(options) {
  return run(options).snapshot;
}

// ---- diagnostics text ------------------------------------------------------

function fmtInt(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtLocal(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtLocalIso(s) {
  return s ? fmtLocal(Date.parse(s)) : '-';
}

function formatDiagnostics(result, weekStart) {
  const { snapshot: s, detail, cache } = result;
  const out = [];
  out.push(`usage-engine diagnostics  generated ${s.generatedAt} (local ${fmtLocal(Date.parse(s.generatedAt))})`);
  out.push(`weekStart ${s.weekStart}  cache ${cache.label} (${cache.status})  schema ${s.schema}`);
  for (const id of PROVIDERS) {
    const p = s.providers[id];
    const d = detail[id];
    const x = p.diagnostics;
    out.push('');
    out.push(`== ${p.label} [${p.available ? 'available' : 'unavailable'}]`);
    out.push(`roots: ${d.roots}`);
    out.push(
      `files ${fmtInt(x.files)}  bytes ${fmtInt(x.bytes)}  lines ${fmtInt(x.linesRead)}  usage records ${fmtInt(x.usageRecords)}` +
        `  duplicates skipped ${fmtInt(x.duplicatesSkipped)}  parse errors ${fmtInt(x.parseErrors)}`
    );
    out.push(
      `events kept ${fmtInt(x.eventsKept)}  range ${fmtLocalIso(d.rangeOldest)} .. ${fmtLocalIso(d.rangeNewest)} (local)  timeSource ${x.timeSource}`
    );
    out.push('window  start             end               total        excl.cache   events');
    for (const w of p.windows) {
      out.push(
        `${w.id.padEnd(6)}  ${fmtLocalIso(w.start)}  ${fmtLocalIso(w.end)}  ${fmtInt(w.total).padStart(11)}` +
          `  ${fmtInt(w.excludingCacheReads).padStart(11)}  ${fmtInt(w.events).padStart(7)}`
      );
    }
    const r = p.weekly.rolling;
    out.push(
      `rolling week (${r.source}): anchor ${fmtLocalIso(r.anchorAt)}  reset ${fmtLocalIso(r.resetAt)}  active ${r.active ? 'yes' : 'no'}` +
        `  stale ${r.stale ? 'yes' : 'no'}  total ${fmtInt(r.total)}  excl.cache ${fmtInt(r.excludingCacheReads)}  events ${fmtInt(r.events)}`
    );
    const c = p.weekly.calendar;
    out.push(
      `calendar week (${weekStart}): start ${fmtLocalIso(c.startAt)}  total ${fmtInt(c.total)}  excl.cache ${fmtInt(c.excludingCacheReads)}  events ${fmtInt(c.events)}`
    );
    if (p.limits) {
      const l = p.limits;
      const pct = (w) => (w ? `${w.usedPercent}% (resets ${fmtLocalIso(w.resetsAt)})` : 'none');
      out.push(`limits observed ${fmtLocalIso(l.observedAt)}  plan ${l.planType || '-'}  stale ${l.stale ? 'yes' : 'no'}`);
      out.push(`  primary ${pct(l.primary)}`);
      out.push(`  secondary ${pct(l.secondary)}`);
    }
    for (const ck of d.checks) out.push(`check ${ck.ok ? 'ok  ' : 'FAIL'} ${ck.text}`);
    for (const n of x.notes) out.push(`note: ${n}`);
    for (const n of p.analytics.coverage.notes) out.push(`cost: ${n}`);
  }
  if (s.errors.length) {
    out.push('');
    for (const e of s.errors) out.push(`error ${e.provider}: ${e.message}`);
  }
  return out.join('\n');
}

// ---- command line ----------------------------------------------------------

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { mode: null, now: undefined, weekStart: 'mon', cachePath: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} needs a value`);
      i++;
      return argv[i];
    };
    if (arg === '--json') opts.mode = 'json';
    else if (arg === '--diagnostics') opts.mode = 'diagnostics';
    else if (arg === '--now') {
      const ms = Date.parse(value());
      if (!Number.isFinite(ms)) throw new UsageError('--now needs an ISO-8601 time');
      opts.now = ms;
    } else if (arg === '--week-start') {
      const v = value();
      if (v !== 'mon' && v !== 'sun') throw new UsageError('--week-start must be mon or sun');
      opts.weekStart = v;
    } else if (arg === '--cache') opts.cachePath = path.resolve(value());
    else throw new UsageError(`unknown option ${arg}`);
  }
  if (!opts.mode) throw new UsageError('give --json or --diagnostics');
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(
      `${err.message}\nusage: node usage-engine.js --json|--diagnostics [--now <ISO>] [--week-start mon|sun] [--cache <path>]\n`
    );
    return 2;
  }
  const result = run({ now: opts.now, weekStart: opts.weekStart, cachePath: opts.cachePath });
  if (opts.mode === 'json') process.stdout.write(`${JSON.stringify(result.snapshot, null, 2)}\n`);
  else process.stdout.write(`${formatDiagnostics(result, opts.weekStart)}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`usage-engine: internal error (${err && err.code ? err.code : 'error'})\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  run,
  buildSnapshot,
  formatDiagnostics,
  parseArgs,
  WINDOWS,
  SCHEMA,
  INDEX_VERSION,
  ANALYTICS_VERSION,
  RECENT_INTERVAL_MS,
  UNKNOWN_MODEL,
  _internal: {
    windowBounds,
    windowOut,
    inferredWeek,
    providerWeek,
    calendarOut,
    calendarStart,
    advanceCodex,
    cumulative,
    compactLimit,
    dedupeClaude,
    ingestClaude,
    ingestCodex,
    scanRange,
    readGrokUnit,
    limitsOut,
    unitKey,
    splitCacheWrite,
    sessionKeyOf,
    claudeFileSession,
    createPricer,
    aggregate,
    metricOut,
    inferredPlan,
    providerPlan,
    calendarPlan,
  },
};
