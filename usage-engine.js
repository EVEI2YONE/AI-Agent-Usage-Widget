#!/usr/bin/env node
'use strict';

/*
 * usage-engine.js: token usage snapshot for Claude Code, Codex and Grok.
 * Node 18 or newer, no dependencies. Reads the provider folders only and
 * writes only its index under .cache/ next to this file.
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

const SCHEMA = 1;
const INDEX_VERSION = 2;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const PRIMARY_WINDOW_MINUTES = 300;
const SECONDARY_WINDOW_MINUTES = 10080;
const LF = 0x0a;
const CR = 0x0d;
const PROVIDERS = ['claude', 'codex', 'grok'];
const LABELS = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' };
const DEFAULT_CACHE_LABEL = '.cache/usage-index.json';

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

// events: sorted by time, all at or before nowMs.
function windowOut(spec, events, nowMs) {
  const bounds = windowBounds(spec, nowMs);
  const tokens = zeroTokens();
  const buckets = bounds.starts.map((s) => ({ start: iso(s), total: 0, excludingCacheReads: 0 }));
  let n = 0;
  for (const ev of events) {
    const i = bucketIndex(spec, bounds, ev.t);
    if (i < 0) continue;
    n++;
    tallyInto(tokens, ev);
    buckets[i].total += eventTotal(ev);
    buckets[i].excludingCacheReads += ev.f + ev.w + ev.o;
  }
  return {
    id: spec.id,
    label: spec.label,
    bucketMs: spec.bucketMs,
    count: spec.count,
    start: iso(bounds.start),
    end: iso(nowMs),
    tokens,
    total: totalOf(tokens),
    excludingCacheReads: excludingOf(tokens),
    events: n,
    buckets,
  };
}

// Claude and Grok: a chain of seven-day windows started by the first event
// at or after the previous window's end. The last window is the current one.
function inferredWeek(events, nowMs) {
  const out = { source: 'inferred', anchorAt: null, resetAt: null, active: false, stale: false, ...summarize([]) };
  if (events.length === 0) return out;
  let last = null;
  for (let i = 0; i < events.length; ) {
    const anchor = events[i].t;
    const end = anchor + WEEK_MS;
    let j = i;
    while (j < events.length && events[j].t < end) j++;
    last = { anchor, end, from: i, to: j };
    i = j;
  }
  out.anchorAt = iso(last.anchor);
  out.resetAt = iso(last.end);
  out.active = nowMs < last.end;
  if (out.active) Object.assign(out, summarize(events.slice(last.from, last.to)));
  return out;
}

// Codex: the provider's weekly reset. Anchor = resets_at - 7 days.
function providerWeek(events, lim, nowMs) {
  const sec = lim && lim.s ? lim.s : null;
  const out = { source: 'provider', anchorAt: null, resetAt: null, active: false, stale: true, ...summarize([]) };
  if (!sec) return out;
  const resetMs = sec.r * 1000;
  const anchor = resetMs - WEEK_MS;
  out.anchorAt = iso(anchor);
  out.resetAt = iso(resetMs);
  out.stale = !(resetMs > nowMs);
  out.active = !out.stale;
  Object.assign(out, summarize(events.filter((ev) => ev.t >= anchor && ev.t <= nowMs)));
  return out;
}

function calendarStart(nowMs, weekStart) {
  const now = new Date(nowMs);
  const back = weekStart === 'sun' ? now.getDay() : (now.getDay() + 6) % 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
}

function calendarOut(events, nowMs, weekStart) {
  const startMs = calendarStart(nowMs, weekStart);
  const inside = events.filter((ev) => ev.t >= startMs && ev.t <= nowMs);
  return { startAt: iso(startMs), endAt: iso(nowMs), ...summarize(inside) };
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

function newJsonlUnit(provider) {
  const unit = { size: 0, mtimeMs: 0, offset: 0, lines: 0, usage: 0, parseErrors: 0, noTime: 0, events: [] };
  if (provider === 'codex') unit.cx = { last: null, retiredT: 0, normT: 0, resets: 0, lim: null };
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

// Claude: one event per usage record. Dedupe happens in dedupeClaude.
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
  const ev = {
    t,
    f: count(usage.input_tokens),
    w: count(usage.cache_creation_input_tokens),
    r: count(usage.cache_read_input_tokens),
    o: count(usage.output_tokens),
  };
  const key = nonEmpty(msg.id) || nonEmpty(rec.requestId);
  if (key) ev.k = key;
  unit.events.push(ev);
}

// Codex: deltas of the cumulative total_token_usage, one event per token_count record.
function ingestCodex(lineBuf, unit) {
  const rec = parseLine(lineBuf, unit);
  if (rec === undefined) return;
  const payload = rec && typeof rec === 'object' && rec.type === 'event_msg' ? rec.payload : null;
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
  unit.events.push({ t, f: delta.f, w: delta.w, r: delta.r, o: delta.o });
}

// Reads a JSONL file from its last complete line when it only grew; otherwise from the start.
function readJsonlUnit(provider, file, st, prev, ctx) {
  const grew = prev !== null && st.size > prev.size && prev.offset <= prev.size;
  const unit = grew ? prev : newJsonlUnit(provider);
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

function pushGrok(unit, t, cur) {
  if (cur.I + cur.C + cur.W + cur.O === 0) return;
  if (!Number.isFinite(t)) {
    unit.noTime++;
    return;
  }
  unit.events.push({ t, f: Math.max(0, cur.I - cur.C - cur.W), w: cur.W, r: cur.C, o: cur.O });
}

// Grok: one usage.json per session. Each turn is one event at its endedAt.
// Session totals that the turns do not cover are placed at updatedAt (approx).
// events.jsonl is not read: its turn_ended records carry no turn number.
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
    doc = JSON.parse(text.replace(/^﻿/, ''));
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
    let t = Date.parse(turn.endedAt);
    if (!Number.isFinite(t)) {
      unit.approx++;
      t = updatedAt;
    }
    pushGrok(unit, t, cur);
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
    pushGrok(unit, updatedAt, rem);
  }
  unit.checked = 1;
  unit.chk = mismatch ? 1 : 0;
  return unit;
}

// ---- Claude dedupe ---------------------------------------------------------

// One API response can appear on several lines with the same message.id. Each id counts once.
// Where the copies disagree (streamed output_tokens), the field-wise maximum is used and the
// time is the earliest copy.
function dedupeClaude(events) {
  const byKey = new Map();
  const out = [];
  let differing = 0;
  for (const ev of events) {
    if (ev.k === undefined) {
      out.push({ t: ev.t, f: ev.f, w: ev.w, r: ev.r, o: ev.o });
      continue;
    }
    const g = byKey.get(ev.k);
    if (!g) {
      byKey.set(ev.k, { t: ev.t, f: ev.f, w: ev.w, r: ev.r, o: ev.o, differs: false });
      continue;
    }
    if (ev.f !== g.f || ev.w !== g.w || ev.r !== g.r || ev.o !== g.o) g.differs = true;
    g.t = Math.min(g.t, ev.t);
    g.f = Math.max(g.f, ev.f);
    g.w = Math.max(g.w, ev.w);
    g.r = Math.max(g.r, ev.r);
    g.o = Math.max(g.o, ev.o);
  }
  for (const g of byKey.values()) {
    if (g.differs) differing++;
    out.push({ t: g.t, f: g.f, w: g.w, r: g.r, o: g.o });
  }
  return { events: out, duplicates: events.length - out.length, differing };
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
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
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

function loadIndex(cachePath) {
  if (cachePath === null) return { doc: emptyDoc(), status: 'off' };
  let text;
  try {
    text = fs.readFileSync(cachePath, 'utf8');
  } catch (err) {
    return { doc: emptyDoc(), status: err.code === 'ENOENT' ? 'new' : 'rebuilt' };
  }
  try {
    const doc = JSON.parse(text.replace(/^﻿/, ''));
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

function buildProvider(id, acc, ctx, found, roots, nowMs, weekStart, failed) {
  const notes = [];
  const checks = [];
  const available = acc.files > 0;
  let events = acc.events;
  let duplicates = 0;
  let differing = 0;

  if (id === 'claude') {
    const d = dedupeClaude(events);
    events = d.events;
    duplicates = d.duplicates;
    differing = d.differing;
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

  let rolling;
  let limits = null;
  if (id === 'codex') {
    const lim = pickLimit(acc.limits, nowMs);
    limits = limitsOut(lim, nowMs);
    rolling = providerWeek(visible, lim, nowMs);
    if (!lim) notes.push('no rate_limits record found; limits and the weekly reset are unknown');
    else if (!lim.s) notes.push('latest rate_limits record has no secondary (weekly) window; the weekly reset is unknown');
    if (limits && limits.stale) notes.push('Codex limits are stale: a reset time has passed');
  } else {
    rolling = inferredWeek(visible, nowMs);
    if (!rolling.active && rolling.anchorAt) notes.push('rolling week not active: the next usage starts a new window');
  }

  for (const check of checks) {
    if (!check.ok) notes.push(`CHECK FAILED: ${check.text}`);
  }
  for (const [code, n] of ctx.unreadable) notes.push(`${fmtInt(n)} file(s) could not be read (${code}); skipped`);
  if (acc.noTime > 0) notes.push(`${fmtInt(acc.noTime)} usage record(s) without a valid timestamp skipped`);
  if (failed) notes.push('read failed; see errors');
  else if (!found.present) notes.push(`data root ${roots.names[id]} not found`);
  else if (!available) notes.push(`no usage files under ${roots.names[id]}`);

  return {
    provider: {
      id,
      label: LABELS[id],
      available,
      newestEventAt: visible.length ? iso(visible[visible.length - 1].t) : null,
      windows: WINDOWS.map((spec) => windowOut(spec, visible, nowMs)),
      weekly: { rolling, calendar: calendarOut(visible, nowMs, weekStart) },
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
    },
    detail: {
      roots: roots.names[id],
      rangeOldest: events.length ? iso(events[0].t) : null,
      rangeNewest: events.length ? iso(events[events.length - 1].t) : null,
      checks,
    },
  };
}

function runProvider(id, roots, indexProviders, nowMs, weekStart) {
  const ctx = { unreadable: new Map(), noUsageFolders: 0, overlap: 0 };
  const found = discover(id, roots.dirs[id], ctx);
  const prevUnits = indexProviders[id].units;
  const { units, dirty } = refreshUnits(id, found.files, prevUnits, ctx);
  indexProviders[id] = { units };
  const built = buildProvider(id, collect(id, units), ctx, found, roots, nowMs, weekStart, false);
  return { ...built, dirty };
}

// ---- entry point -----------------------------------------------------------

// options: now (ms, Date or ISO string; default now), weekStart ('mon' | 'sun'),
// cachePath (default <folder>/.cache/usage-index.json; null disables the index),
// roots ({ claude, codex, grok } folders; tests use this).
function run(options = {}) {
  const nowMs = toMs(options.now);
  const weekStart = options.weekStart === 'sun' ? 'sun' : 'mon';
  const roots = resolveRoots(options.roots || null);
  const cachePath =
    options.cachePath === undefined ? path.join(__dirname, '.cache', 'usage-index.json') : options.cachePath;
  const index = loadIndex(cachePath);
  const providers = {};
  const detail = {};
  const errors = [];
  let dirty = index.status !== 'hit';
  for (const id of PROVIDERS) {
    try {
      const r = runProvider(id, roots, index.doc.providers, nowMs, weekStart);
      providers[id] = r.provider;
      detail[id] = r.detail;
      dirty = dirty || r.dirty;
    } catch (err) {
      const code = err && err.code ? err.code : 'error';
      errors.push({ provider: id, message: `${LABELS[id]} read failed (${code})` });
      const failed = buildProvider(id, collect(id, {}), { unreadable: new Map(), noUsageFolders: 0, overlap: 0 }, { present: true, files: [] }, roots, nowMs, weekStart, true);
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
  },
};
