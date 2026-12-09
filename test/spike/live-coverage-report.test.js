'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize, markdown } = require('../../spike/live-coverage-report');

const NOW = new Date('2026-12-09T08:00:00.000Z');
const fixtures = [
  { id: 'ready', competition_code: 'LALIGA', kickoff_utc: '2026-12-10T12:00:00.000Z' },
  { id: 'unlinked', competition_code: 'EPL', kickoff_utc: '2026-12-10T14:00:00.000Z' },
  { id: 'empty', competition_code: 'SERIEA', kickoff_utc: '2026-12-11T12:00:00.000Z' },
  { id: 'far', competition_code: 'UCL', kickoff_utc: '2026-12-15T12:00:00.000Z' },
];
const links = [{ fixture_id: 'ready', provider_event_id: 'event-ready' }, { fixture_id: 'empty', provider_event_id: 'event-empty' }];
const bookmakers = [{ id: 1, provider_bookmaker_key: 'pinnacle' }, { id: 2, provider_bookmaker_key: 'betano' }];
const snapshots = [
  ...['HOME', 'DRAW', 'AWAY'].map((selection_code, i) => ({
    id: i + 1, fixture_id: null, provider_event_id: 'event-ready', bookmaker_id: 1,
    market_code: '1X2', selection_code, captured_at: '2026-12-09T07:30:00.000Z',
    source_timestamp: '2026-12-09T07:29:30.000Z',
  })),
  { id: 4, fixture_id: 'ready', provider_event_id: 'event-ready', bookmaker_id: 2,
    market_code: '1X2', selection_code: 'HOME', captured_at: '2026-12-09T07:30:00.000Z',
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
      ['far', 'NO_PROVIDER_LINK'],
    ],
  );
  assert.equal(report.windows['48h'].fixtures, 3);
  assert.equal(report.windows['48h'].ready, 1);
  assert.equal(report.windows['48h'].states.NO_PROVIDER_LINK, 1);
  assert.equal(report.windows['48h'].states.LINK_WITHOUT_SNAPSHOTS, 1);
  assert.equal(report.windows['168h'].fixtures, 4);
  assert.equal(report.windows['168h'].withCompleteFreshPinnacle, 1);
  assert.equal(report.timestampLagMinutes.n, 4);
  assert.equal(report.timestampLagMinutes.median, 0.5);
});

test('markdown report is self-describing and warns that READY is not a bet recommendation', () => {
  const report = summarize(fixtures, links, snapshots, bookmakers, NOW, 360);
  const md = markdown(report);
  assert.match(md, /Read-only report/);
  assert.match(md, /NO_COMPLETE_FRESH_PINNACLE_1X2/);
  assert.match(md, /not a bet recommendation/);
});
