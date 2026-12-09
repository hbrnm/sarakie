'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize, markdown } = require('../../spike/live-coverage-report');

const NOW = new Date('2026-12-09T08:00:00.000Z');
const fixtures = [
  { id: 'ready', competition_code: 'LALIGA', kickoff_utc: '2026-12-10T12:00:00.000Z' },
  { id: 'unlinked', competition_code: 'EPL', kickoff_utc: '2026-12-10T14:00:00.000Z' },
  { id: 'empty', competition_code: 'SERIEA', kickoff_utc: '2026-12-10T18:00:00.000Z' },
  { id: 'far', competition_code: 'UCL', kickoff_utc: '2026-12-15T12:00:00.000Z' },
];
const links = [{ fixture_id: 'ready', provider_event_id: 'event-ready' }, { fixture_id: 'empty', provider_event_id: 'event-empty' }];
const bookmakers = [{ id: 1, provider_bookmaker_key: 'pinnacle' }, { id: 2, provider_bookmaker_key: 'betano' }];
const snapshots = [
  ...['HOME', 'DRAW', 'AWAY'].map((selection_code, i) => ({
    id: i + 1, fixture_id: null, provider_event_id: 'event-ready', bookmaker_id: 1,
    market_code: '1X2', selection_code, captured_at: '2026-12-09T07:30:00.000Z',
    decimal_odds: [2.0, 3.5, 4.0][i],
    source_timestamp: '2026-12-09T07:29:30.000Z',
  })),
  { id: 4, fixture_id: 'ready', provider_event_id: 'event-ready', bookmaker_id: 2,
    market_code: '1X2', selection_code: 'HOME', decimal_odds: 2.2, captured_at: '2026-12-09T07:30:00.000Z',
    source_timestamp: '2026-12-09T07:29:30.000Z' },
];

test('coverage report resolves event-linked snapshots and classifies missing data', () => {
  const report = summarize(fixtures, links, snapshots, bookmakers, NOW, 360);
  assert.deepEqual(
    report.fixtures.map((f) => [f.id, f.state]),
    [
      ['ready', 'READY'],
      ['unlinked', 'NO_PROVIDER_LINK'],
      ['empty', 'LINK_WITHOUT_SNAPSHOTS'],
      ['far', 'OUTSIDE_COLLECTION_TRIGGER'],
    ],
  );
  assert.equal(report.windows['48h'].fixtures, 3);
  assert.equal(report.windows['48h'].ready, 1);
  assert.equal(report.windows['48h'].states.NO_PROVIDER_LINK, 1);
  assert.equal(report.windows['48h'].states.LINK_WITHOUT_SNAPSHOTS, 1);
  assert.equal(report.windows['168h'].fixtures, 4);
  assert.equal(report.windows['168h'].withCompleteFreshPinnacle, 1);
  assert.equal(report.windows['168h'].states.OUTSIDE_COLLECTION_TRIGGER, 1);
  assert.equal(report.timestampLagMinutes.n, 4);
  const laligaHome = report.eligibilityByCompetition.find((x) =>
    x.competition === 'LALIGA' && x.selectionCode === 'HOME' && x.scope === 'all_feed');
  assert.ok(laligaHome);
  assert.equal(laligaHome.WATCHLIST, 1);
  assert.equal(laligaHome.reasonCounts.THIN_MARKET, 1);
  const laligaHomeProxy = report.eligibilityByCompetition.find((x) =>
    x.competition === 'LALIGA' && x.selectionCode === 'HOME' && x.scope === 'unibet_family_proxy');
  assert.ok(laligaHomeProxy);
  assert.equal(laligaHomeProxy.evaluated, 1);
  assert.equal(laligaHomeProxy.INSUFFICIENT_DATA, 1);
  assert.equal(laligaHomeProxy.reasonCounts.NO_PLAYABLE_PRICE, 1);
  assert.equal(report.eligibilityByCompetition.filter((x) => x.competition === 'LALIGA' && x.selectionCode === 'HOME').length, 2);
  assert.equal(report.timestampLagMinutes.median, 0.5);
});

test('markdown report is self-describing and warns that READY is not a bet recommendation', () => {
  const report = summarize(fixtures, links, snapshots, bookmakers, NOW, 360);
  const md = markdown(report);
  assert.match(md, /Read-only report/);
  assert.match(md, /No complete fresh Pinnacle 1X2/);
  assert.match(md, /Outside collection trigger/);
  assert.match(md, /Bookmaker coverage \(feed, not Romanian availability\)/);
  assert.match(md, /not proof that a bookmaker or country-specific variant accepts customers in Romania/);
  assert.match(md, /\b(?:not|neither)\b.*\bbet recommendation\b/);
});

test('live eligibility applies production gates and distinguishes Unibet-family proxy scope', () => {
  const { liveEligibility } = require('../../spike/live-coverage-report');
  const books = [
    { id: 1, provider_bookmaker_key: 'pinnacle' },
    { id: 2, provider_bookmaker_key: 'betano' },
    { id: 3, provider_bookmaker_key: 'gsbet' },
    { id: 4, provider_bookmaker_key: 'superbet' },
    { id: 5, provider_bookmaker_key: 'mrbit' },
    { id: 6, provider_bookmaker_key: 'unibet_se' },
  ];
  const bookKey = new Map(books.map((b) => [b.id, b.provider_bookmaker_key]));
  const captured = '2026-12-09T07:30:00.000Z';
  const pin = [2.0, 3.5, 4.0];
  const other = [2.2, 3.8, 4.5];
  const selections = ['HOME', 'DRAW', 'AWAY'];
  const snapshots = [
    ...selections.map((selection_code, i) => ({ id: i + 1, bookmaker_id: 1, selection_code, decimal_odds: pin[i], market_code: '1X2', captured_at: captured })),
    ...books.slice(1).flatMap((b, j) => selections.map((selection_code, i) => ({
      id: 10 + j * 3 + i, bookmaker_id: b.id, selection_code, decimal_odds: j === 4 ? other[i] + 0.15 : other[i] - (j * 0.02),
      market_code: '1X2', captured_at: captured,
    }))),
  ];
  const result = liveEligibility(snapshots, bookKey, '2026-12-09T12:00:00.000Z', NOW, 360);
  assert.equal(result.allFeed, 3);
  assert.equal(result.unibetFamilyProxy, 3);
});
