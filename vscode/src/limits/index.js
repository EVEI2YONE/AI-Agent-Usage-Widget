'use strict';

const claude = require('./claude');
const codex = require('./codex');
const antigravity = require('./antigravity');
const grok = require('./grok');
const grokBot = require('./grok-bot');
const copilot = require('./copilot');
const { normalizeOptions, conciseError, makeSnapshot } = require('./shared');

const PROVIDERS = [
  { provider: 'claude', label: 'Claude Code', mod: claude },
  { provider: 'codex', label: 'OpenAI Codex', mod: codex },
  { provider: 'antigravity', label: 'Antigravity', mod: antigravity },
  { provider: 'grok', label: 'Grok', mod: grok },
  { provider: 'grok-bot', label: 'Grok Bot', mod: grokBot },
  { provider: 'copilot', label: 'GitHub Copilot', mod: copilot },
];

async function getAllLimits(options) {
  const opts = normalizeOptions(options);
  const settled = await Promise.allSettled(
    PROVIDERS.map(({ mod }) => Promise.resolve().then(() => mod.getLimits(options)))
  );

  return settled.map((result, index) => {
    const meta = PROVIDERS[index];
    if (result.status === 'fulfilled' && result.value && typeof result.value === 'object') {
      return result.value;
    }
    return makeSnapshot({
      provider: meta.provider,
      label: meta.label,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error: conciseError(result.reason, `${meta.label} failed`),
    });
  });
}

module.exports = { getAllLimits };
