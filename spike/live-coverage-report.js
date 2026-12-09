'use strict';

/**
 * Read-only live coverage report for FVIS.
 * Reads upcoming fixtures, Odds API event links and pre-match snapshots.
 * It never writes to Supabase or calls a paid odds-provider endpoint.
 *
 * Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 * Optional env: COVERAGE_HOURS (default 168), COVERAGE_FRESH_MINUTES (default 360)
 */
const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('@supabase/supabase-js');

const PAGE = 1000;
const IN_CHUNK = 100;
const HOURS = Number(process.env.COVERAGE_HOURS || 168);
const FRESH_MINUTES = Number(process.env.COVERAGE_FRESH_MINUTES || 360);
const NOW = new Date();
const FROM = NOW.toISOString();
const TO = new Date(NOW.getTime() + HOURS * 3600000).toISOString();

function chunks(items, size = IN_CHUNK) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function allPages(makeQuery, label) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await makeQuery().range(from, from + PAGE - 1);
    if (error) throw new Error(`${label}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

async function rowsForIds(db, table, column, ids, select, filters = []) {
  const out = [];
  for (const part of chunks([...new Set(ids)])) {
    if (!part.length) continue;
    const rows = await allPages(() => {
      let q = db.from(table).select(select).in(column, part);
      for (const [method, key, value] of filters) q = q[method](key, value);
      return q;
    }, `read ${table}`);
    out.push(...rows);
  }
  return out;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

function summarize(fixtures, links, snapshots, bookmakers, now = NOW, freshMinutes = FRESH_MINUTES) {
  const bookKey = new Map(bookmakers.map((b) => [b.id, String(b.provider_bookmaker_key || '').toLowerCase()]));
  const linksByFixture = new Map();
  for (const link of links) {
    if (!linksByFixture.has(link.fixture_id)) linksByFixture.set(link.fixture_id, []);
    linksByFixture.get(link.fixture_id).push(link.provider_event_id);
  }
  const snapshotsByFixture = new Map(fixtures.map((f) => [f.id, new Map()]));
  const fixtureByEvent = new Map();
  for (const [fixtureId, eventIds] of linksByFixture) {
    for (const eventId of eventIds) fixtureByEvent.set(eventId, fixtureId);
  }
  for (const s of snapshots) {
    const fixtureId = s.fixture_id || fixtureByEvent.get(s.provider_event_id);
    if (fixtureId && snapshotsByFixture.has(fixtureId)) snapshotsByFixture.get(fixtureId).set(s.id, s);
  }

  const details = fixtures.map((fixture) => {
    const rows = [...snapshotsByFixture.get(fixture.id).values()];
    const freshAfterMs = now.getTime() - freshMinutes * 60000;
    const fresh = rows.filter((s) => Number.isFinite(Date.parse(s.captured_at)) && Date.parse(s.captured_at) >= freshAfterMs);
    const oneXTwo = fresh.filter((s) => s.market_code === '1X2');
    const pin = oneXTwo.filter((s) => (bookKey.get(s.bookmaker_id) || '').startsWith('pinnacle'));
    const pinByCapture = new Map();
    for (const s of pin) {
      if (!pinByCapture.has(s.captured_at)) pinByCapture.set(s.captured_at, new Set());
      pinByCapture.get(s.captured_at).add(s.selection_code);
    }
    const pinComplete = [...pinByCapture.values()].some((selections) =>
      ['HOME', 'DRAW', 'AWAY'].every((selection) => selections.has(selection)),
    );
    const books = new Set(fresh.map((s) => s.bookmaker_id));
    let state = 'READY';
    if (!(linksByFixture.get(fixture.id) || []).length) state = 'NO_PROVIDER_LINK';
    else if (!rows.length) state = 'LINK_WITHOUT_SNAPSHOTS';
    else if (!fresh.length) state = 'NO_FRESH_QUOTES';
    else if (!pinComplete) state = 'NO_COMPLETE_FRESH_PINNACLE_1X2';
    return {
      id: fixture.id,
      competition: fixture.competition_code,
      kickoffUtc: fixture.kickoff_utc,
      leadHours: (Date.parse(fixture.kickoff_utc) - now.getTime()) / 3600000,
      state,
      linkedEvents: (linksByFixture.get(fixture.id) || []).length,
      snapshots: rows.length,
      freshQuotes: fresh.length,
      fresh1X2Quotes: oneXTwo.length,
      freshBookmakers: books.size,
      pinnacleComplete: pinComplete,
    };
  });

  const windows = {};
  for (const hours of [48, 168]) {
    const set = details.filter((x) => x.leadHours >= 0 && x.leadHours <= hours);
    const counts = Object.fromEntries([
      'READY', 'NO_PROVIDER_LINK', 'LINK_WITHOUT_SNAPSHOTS',
      'NO_FRESH_QUOTES', 'NO_COMPLETE_FRESH_PINNACLE_1X2',
    ].map((state) => [state, set.filter((x) => x.state === state).length]));
    windows[`${hours}h`] = {
      fixtures: set.length,
      linked: set.filter((x) => x.linkedEvents > 0).length,
      withFreshQuotes: set.filter((x) => x.freshQuotes > 0).length,
      withCompleteFreshPinnacle: set.filter((x) => x.pinnacleComplete).length,
      ready: counts.READY,
      states: counts,
      avgFreshBookmakers: set.length ? set.reduce((sum, x) => sum + x.freshBookmakers, 0) / set.length : null,
    };
  }
  const lags = snapshots.filter((s) => s.source_timestamp && s.captured_at).map((s) =>
    Math.abs(Date.parse(s.captured_at) - Date.parse(s.source_timestamp)) / 60000,
  ).filter(Number.isFinite);
  return {
    generatedAt: now.toISOString(),
    range: { from: FROM, to: TO, freshMinutes },
    totals: { fixtures: fixtures.length, links: links.length, snapshots: snapshots.length },
    windows,
    timestampLagMinutes: { n: lags.length, median: percentile(lags, 0.5), p95: percentile(lags, 0.95), max: lags.length ? Math.max(...lags) : null },
    fixtures: details,
  };
}

function markdown(report) {
  const lines = [
    '# FVIS live odds coverage',
    '',
    `Generated: ${report.generatedAt}. Read-only report; no production writes and no paid provider calls.`,
    '',
    `Freshness threshold: ${report.range.freshMinutes} minutes. Look-ahead: ${HOURS} hours.`,
    '',
    '| Window | Fixtures | Linked | Fresh quotes | Complete fresh Pinnacle 1X2 | Ready | Avg. fresh bookmakers |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [window, x] of Object.entries(report.windows)) {
    lines.push(`| ${window} | ${x.fixtures} | ${x.linked} | ${x.withFreshQuotes} | ${x.withCompleteFreshPinnacle} | ${x.ready} | ${x.avgFreshBookmakers === null ? 'n/a' : x.avgFreshBookmakers.toFixed(1)} |`);
  }
  lines.push('', '## Missing-data classification', '');
  lines.push('| Window | No provider link | Link without snapshots | No fresh quotes | No complete fresh Pinnacle 1X2 |', '|---|---:|---:|---:|---:|');
  for (const [window, x] of Object.entries(report.windows)) {
    lines.push(`| ${window} | ${x.states.NO_PROVIDER_LINK} | ${x.states.LINK_WITHOUT_SNAPSHOTS} | ${x.states.NO_FRESH_QUOTES} | ${x.states.NO_COMPLETE_FRESH_PINNACLE_1X2} |`);
  }
  const lag = report.timestampLagMinutes;
  lines.push('', '## Source timestamp lag', '');
  lines.push(`Snapshots with both timestamps: ${lag.n}; median absolute lag: ${lag.median === null ? 'n/a' : lag.median.toFixed(2) + ' min'}; p95: ${lag.p95 === null ? 'n/a' : lag.p95.toFixed(2) + ' min'}; max: ${lag.max === null ? 'n/a' : lag.max.toFixed(2) + ' min'}.`, '');
  lines.push('## Fixture detail', '', '| Competition | Kickoff UTC | State | Linked events | Fresh quotes | Fresh books | Pinnacle complete |', '|---|---|---|---:|---:|---:|---|');
  for (const f of report.fixtures) {
    lines.push(`| ${f.competition} | ${f.kickoffUtc} | ${f.state} | ${f.linkedEvents} | ${f.freshQuotes} | ${f.freshBookmakers} | ${f.pinnacleComplete ? 'yes' : 'no'} |`);
  }
  lines.push('', 'Interpretation: READY means benchmark data is present (linked event, fresh quotes, complete fresh Pinnacle 1X2). It does not assert the five-book minimum or Unibet availability required by the live line-shopping rules, and it is not a bet recommendation.');
  return lines.join('\n');
}

async function main() {
  for (const key of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    if (!process.env[key]) throw new Error(`${key} must be set`);
  }
  if (!Number.isFinite(HOURS) || HOURS < 48 || HOURS > 336) throw new Error('COVERAGE_HOURS must be between 48 and 336');
  if (!Number.isFinite(FRESH_MINUTES) || FRESH_MINUTES < 1 || FRESH_MINUTES > 1440) throw new Error('COVERAGE_FRESH_MINUTES must be between 1 and 1440');

  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const fixtures = await allPages(() => db.from('fixtures')
    .select('id, competition_code, kickoff_utc, status')
    .eq('status', 'SCHEDULED').gte('kickoff_utc', FROM).lt('kickoff_utc', TO)
    .order('kickoff_utc', { ascending: true }), 'read upcoming fixtures');

  const fixtureIds = fixtures.map((f) => f.id);
  const links = await rowsForIds(db, 'odds_event_links', 'fixture_id', fixtureIds,
    'fixture_id, provider_event_id', [['eq', 'source_provider', 'the_odds_api']]);
  const eventIds = links.map((x) => x.provider_event_id);
  const [byFixture, byEvent, bookmakers] = await Promise.all([
    rowsForIds(db, 'odds_snapshots', 'fixture_id', fixtureIds,
      'id, fixture_id, provider_event_id, bookmaker_id, market_code, selection_code, captured_at, source_timestamp',
      [['eq', 'source_provider', 'the_odds_api'], ['eq', 'kind', 'pre_match']]),
    rowsForIds(db, 'odds_snapshots', 'provider_event_id', eventIds,
      'id, fixture_id, provider_event_id, bookmaker_id, market_code, selection_code, captured_at, source_timestamp',
      [['eq', 'source_provider', 'the_odds_api'], ['eq', 'kind', 'pre_match']]),
    allPages(() => db.from('bookmakers').select('id, provider_bookmaker_key').eq('source_provider', 'the_odds_api'), 'read bookmakers'),
  ]);
  const snapshotMap = new Map([...byFixture, ...byEvent].map((s) => [s.id, s]));
  const report = summarize(fixtures, links, [...snapshotMap.values()], bookmakers);
  const md = markdown(report);
  const outDir = process.env.COVERAGE_OUT_DIR || 'spike-output';
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'live-coverage.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, 'live-coverage.md'), md);
  process.stdout.write(`${md}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`live coverage report failed: ${err && err.stack}\n`);
    process.exit(1);
  });
}

module.exports = { summarize, markdown };
