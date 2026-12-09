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
const { evaluateLineShopping } = require('../src/domain/lineShopping');
const { defaultLineConfig } = require('../src/domain/lineShopping/config');

const PAGE = 1000;
const IN_CHUNK = 100;
const HOURS = Number(process.env.COVERAGE_HOURS || 168);
const FRESH_MINUTES = Number(process.env.COVERAGE_FRESH_MINUTES || 360);
// Mirrors dailySync's default oddsHorizonHours: competitions are queried only
// when at least one scheduled fixture falls inside this trigger window.
const ODDS_COLLECTION_TRIGGER_HOURS = 48;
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


function liveEligibility(rows, bookKey, kickoffUtc, now, freshMinutes) {
  // Reuse the production evaluator so diagnostics cannot drift from live paper rules.
  const config = { ...defaultLineConfig(), maxOddsAgeMinutes: freshMinutes };
  const quotes = rows.map((s) => ({
    snapshotId: s.id,
    bookmakerKey: bookKey.get(s.bookmaker_id) || '',
    marketCode: s.market_code,
    selectionCode: s.selection_code,
    decimalOdds: Number(s.decimal_odds),
    capturedAt: s.captured_at,
    kind: 'pre_match',
  }));
  const { reference, selections } = evaluateLineShopping({ quotes, kickoffUtc, now, config });
  const detail = selections.map((s) => ({
    selectionCode: s.selectionCode, scope: s.scope === 'playable' ? 'unibet_family_proxy' : 'all_feed', status: s.status,
    reasonCodes: s.reasonCodes, edge: s.edge, bookmakerKey: s.bookmakerKey,
    price: s.price, medianPrice: s.medianPrice, nPrices: s.nPrices,
    pinCapturedAt: s.pinCapturedAt,
  }));
  return {
    allFeed: detail.filter((s) => s.scope === 'all_feed' && s.status === 'LINE_VALUE').length,
    unibetFamilyProxy: detail.filter((s) => s.scope === 'unibet_family_proxy' && s.status === 'LINE_VALUE').length,
    referenceAvailable: Boolean(reference), selections: detail,
  };
}

function summarize(fixtures, links, snapshots, bookmakers, now = NOW, freshMinutes = FRESH_MINUTES, collectionTriggerHours = ODDS_COLLECTION_TRIGGER_HOURS) {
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

  const triggeredCompetitions = new Set(fixtures.filter((fixture) => {
    const leadHours = (Date.parse(fixture.kickoff_utc) - now.getTime()) / 3600000;
    return leadHours >= 0 && leadHours <= collectionTriggerHours;
  }).map((fixture) => fixture.competition_code));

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
    const freshBookmakerQuoteCounts = {};
    for (const quote of fresh) {
      const key = bookKey.get(quote.bookmaker_id) || 'unknown';
      freshBookmakerQuoteCounts[key] = (freshBookmakerQuoteCounts[key] || 0) + 1;
    }
    const collectionTriggered = triggeredCompetitions.has(fixture.competition_code);
    let state = 'READY';
    if (!(linksByFixture.get(fixture.id) || []).length) {
      state = collectionTriggered ? 'NO_PROVIDER_LINK' : 'OUTSIDE_COLLECTION_TRIGGER';
    }
    else if (!rows.length) state = 'LINK_WITHOUT_SNAPSHOTS';
    else if (!fresh.length) state = 'NO_FRESH_QUOTES';
    else if (!pinComplete) state = 'NO_COMPLETE_FRESH_PINNACLE_1X2';
    return {
      id: fixture.id,
      competition: fixture.competition_code,
      kickoffUtc: fixture.kickoff_utc,
      leadHours: (Date.parse(fixture.kickoff_utc) - now.getTime()) / 3600000,
      collectionTriggered,
      state,
      linkedEvents: (linksByFixture.get(fixture.id) || []).length,
      snapshots: rows.length,
      freshQuotes: fresh.length,
      fresh1X2Quotes: oneXTwo.length,
      freshBookmakers: books.size,
      freshBookmakerQuoteCounts,
      pinnacleComplete: pinComplete,
      eligibility: liveEligibility(rows, bookKey, fixture.kickoff_utc, now, freshMinutes),
    };
  });

  const eligibilityGroups = new Map();
  for (const fixture of details) {
    for (const selection of fixture.eligibility.selections) {
      const key = [fixture.competition, selection.selectionCode, selection.scope].join('|');
      if (!eligibilityGroups.has(key)) eligibilityGroups.set(key, {
        competition: fixture.competition, selectionCode: selection.selectionCode, scope: selection.scope === 'playable' ? 'unibet_family_proxy' : 'all_feed',
        evaluated: 0, LINE_VALUE: 0, WATCHLIST: 0, NO_VALUE: 0, INSUFFICIENT_DATA: 0, reasonCounts: {},
      });
      const group = eligibilityGroups.get(key);
      group.evaluated += 1;
      group[selection.status] += 1;
      for (const reason of selection.reasonCodes) group.reasonCounts[reason] = (group.reasonCounts[reason] || 0) + 1;
    }
  }
  const eligibilityByCompetition = [...eligibilityGroups.values()].sort((a, b) =>
    a.competition.localeCompare(b.competition) || a.selectionCode.localeCompare(b.selectionCode) || a.scope.localeCompare(b.scope));

  const bookmakerStats = new Map();
  for (const fixture of details) {
    for (const [key, quoteCount] of Object.entries(fixture.freshBookmakerQuoteCounts)) {
      if (!bookmakerStats.has(key)) bookmakerStats.set(key, { bookmakerKey: key, freshFixtures: 0, freshQuotes: 0 });
      const stat = bookmakerStats.get(key);
      stat.freshFixtures += 1;
      stat.freshQuotes += quoteCount;
    }
  }
  const bookmakerCoverage = [...bookmakerStats.values()].sort((a, b) =>
    b.freshFixtures - a.freshFixtures || b.freshQuotes - a.freshQuotes || a.bookmakerKey.localeCompare(b.bookmakerKey));

  const windows = {};
  for (const hours of [48, 168]) {
    const set = details.filter((x) => x.leadHours >= 0 && x.leadHours <= hours);
    const counts = Object.fromEntries([
      'READY', 'NO_PROVIDER_LINK', 'OUTSIDE_COLLECTION_TRIGGER', 'LINK_WITHOUT_SNAPSHOTS',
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
      eligibleFeed: set.reduce((sum, x) => sum + x.eligibility.allFeed, 0),
      eligibleUnibetFamilyProxy: set.reduce((sum, x) => sum + x.eligibility.unibetFamilyProxy, 0),
    };
  }
  const lags = snapshots.filter((s) => s.source_timestamp && s.captured_at).map((s) =>
    Math.abs(Date.parse(s.captured_at) - Date.parse(s.source_timestamp)) / 60000,
  ).filter(Number.isFinite);
  return {
    generatedAt: now.toISOString(),
    range: { from: FROM, to: TO, freshMinutes, collectionTriggerHours },
    totals: { fixtures: fixtures.length, links: links.length, snapshots: snapshots.length },
    windows,
    bookmakerCoverage,
    eligibilityByCompetition,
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
    `Odds collection trigger: at least one scheduled fixture in a competition within ${report.range.collectionTriggerHours} hours.`,
    '',
    '| Window | Fixtures | Linked | Fresh quotes | Complete fresh Pinnacle 1X2 | Ready | Avg. fresh bookmakers | Eligible feed | Eligible Unibet-family proxy (not RO-verified) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [window, x] of Object.entries(report.windows)) {
    lines.push(`| ${window} | ${x.fixtures} | ${x.linked} | ${x.withFreshQuotes} | ${x.withCompleteFreshPinnacle} | ${x.ready} |  ${x.avgFreshBookmakers === null ? 'n/a' : x.avgFreshBookmakers.toFixed(1)} | ${x.eligibleFeed} | ${x.eligibleUnibetFamilyProxy} |`);
  }
  lines.push('', '## Missing-data classification', '');
  lines.push('| Window | No provider link after trigger | Outside collection trigger | Link without snapshots | No fresh quotes | No complete fresh Pinnacle 1X2 |', '|---|---:|---:|---:|---:|---:|');
  for (const [window, x] of Object.entries(report.windows)) {
    lines.push(`| ${window} | ${x.states.NO_PROVIDER_LINK} | ${x.states.OUTSIDE_COLLECTION_TRIGGER} | ${x.states.LINK_WITHOUT_SNAPSHOTS} | ${x.states.NO_FRESH_QUOTES} | ${x.states.NO_COMPLETE_FRESH_PINNACLE_1X2} |`);
  }
  const lag = report.timestampLagMinutes;
  lines.push('', '## Source timestamp lag', '');
  lines.push(`Snapshots with both timestamps: ${lag.n}; median absolute lag: ${lag.median === null ? 'n/a' : lag.median.toFixed(2) + ' min'}; p95: ${lag.p95 === null ? 'n/a' : lag.p95.toFixed(2) + ' min'}; max: ${lag.max === null ? 'n/a' : lag.max.toFixed(2) + ' min'}.`, '');
  lines.push('## Bookmaker coverage (feed, not Romanian availability)', '');
  lines.push('The current adapter requests the Odds API `eu` region. This is a feed region, not proof that a bookmaker or country-specific variant accepts customers in Romania. Country suffixes are shown exactly as supplied by the provider.', '');
  lines.push('| Bookmaker key | Fixtures with fresh quotes | Fresh quote rows |', '|---|---:|---:|');
  for (const x of report.bookmakerCoverage) lines.push(`| ${x.bookmakerKey} | ${x.freshFixtures} | ${x.freshQuotes} |`);
  lines.push('', '## Eligibility diagnostics by competition and selection', '');
  lines.push('Each row is one fixture-selection-scope evaluation. Reason counts are non-exclusive: one opportunity can fail more than one gate. Status counts are mutually exclusive.', '');
  lines.push('| Competition | Selection | Scope | Evaluated | LINE_VALUE | WATCHLIST | NO_VALUE | INSUFFICIENT_DATA | Rejection reasons |', '|---|---|---|---:|---:|---:|---:|---:|---|');
  for (const x of report.eligibilityByCompetition) {
    const reasons = Object.entries(x.reasonCounts).sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${reason}: ${count}`).join('; ') || '—';
    lines.push(`| ${x.competition} | ${x.selectionCode} | ${x.scope} | ${x.evaluated} | ${x.LINE_VALUE} | ${x.WATCHLIST} | ${x.NO_VALUE} | ${x.INSUFFICIENT_DATA} | ${reasons} |`);
  }
  lines.push('', '## Fixture / selection detail', '');
  lines.push('| Competition | Kickoff UTC | Selection | Scope | Status | Edge | Best bookmaker | Odds | Median | Prices | Rejection reasons |', '|---|---|---|---|---|---:|---|---:|---:|---:|---|');
  for (const f of report.fixtures) {
    for (const s of f.eligibility.selections) {
      lines.push(`| ${f.competition} | ${f.kickoffUtc} | ${s.selectionCode} | ${s.scope} | ${s.status} | ${s.edge === null ? '—' : (s.edge * 100).toFixed(2) + '%'} | ${s.bookmakerKey || '—'} | ${s.price ?? '—'} | ${s.medianPrice ?? '—'} | ${s.nPrices} | ${s.reasonCodes.join(', ') || '—'} |`);
    }
  }
  lines.push('## Fixture detail', '', '| Competition | Kickoff UTC | State | Linked events | Fresh quotes | Fresh books | Pinnacle complete |', '|---|---|---|---:|---:|---:|---|');
  for (const f of report.fixtures) {
    lines.push(`| ${f.competition} | ${f.kickoffUtc} | ${f.state} | ${f.linkedEvents} | ${f.freshQuotes} | ${f.freshBookmakers} | ${f.pinnacleComplete ? 'yes' : 'no'} |`);
  }
  lines.push('', 'Operational eligibility uses the current provisional line-shopping gates: 3% edge, 3% over the median of other books, odds 1.30–6.00, at least 5 non-excluded prices, at least 30 minutes to kickoff, and a complete fresh Pinnacle 1X2 reference. Feed eligibility uses all bookmaker quotes returned by the EU feed. The separate Unibet-family proxy reproduces the former playable filter for comparison only; it is not Romania-verified. The current feed has no confirmed Romania-specific Unibet quote, and the Betfair Exchange key is excluded from the line-shopping price set because exchange commission is not modelled. Therefore neither count establishes an executable price for a Romanian account. These are diagnostic counts, not recommendations.', '');
  lines.push('Collection interpretation: an unlinked fixture is a provider-coverage diagnostic only when its competition has crossed the 48-hour collection trigger. Otherwise it is marked OUTSIDE_COLLECTION_TRIGGER and must not be counted as a provider miss.', '');
  lines.push('', 'Interpretation: READY means benchmark data is present (linked event, fresh quotes, complete fresh Pinnacle 1X2). The separate eligibility columns above apply those provisional gates; and it is not a bet recommendation.');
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
      'id, fixture_id, provider_event_id, bookmaker_id, market_code, selection_code, decimal_odds, captured_at, source_timestamp',
      [['eq', 'source_provider', 'the_odds_api'], ['eq', 'kind', 'pre_match']]),
    rowsForIds(db, 'odds_snapshots', 'provider_event_id', eventIds,
      'id, fixture_id, provider_event_id, bookmaker_id, market_code, selection_code, decimal_odds, captured_at, source_timestamp',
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

module.exports = { summarize, markdown, liveEligibility };
