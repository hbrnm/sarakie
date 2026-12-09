'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { dailySync } = require('../../src/jobs/dailySync');
const { createRepositories } = require('../../src/persistence/repositories');
const { createFakeDb } = require('../persistence/fakeDb');

const NOW = new Date('2026-10-16T07:17:00Z');
const H = 3600000;
const at = (h) => new Date(NOW.getTime() + h * H).toISOString();
const team = (id, name, shortName) => ({ providerTeamId: id, name, shortName, tla: null });
const fx = (id, comp, home, away, kickoff, status = 'SCHEDULED', goals = [null, null]) => ({
  sourceProvider: 'football_data_org', providerFixtureId: id, competitionCode: comp, season: 2026, kickoffUtc: kickoff, status,
  home, away, homeGoals: goals[0], awayGoals: goals[1], matchday: 9, stage: null,
});
const ARS = team('57', 'Arsenal FC', 'Arsenal');
const MUN = team('66', 'Manchester United FC', 'Man United');
const INT = team('108', 'FC Internazionale Milano', 'Inter');
const MIL = team('98', 'AC Milan', 'Milan');

function setup({ budgetDenied = false } = {}) {
  const fdCalls = [];
  const oddsCalls = [];
  const fixturesByComp = {
    EPL: [fx('1001', 'EPL', ARS, MUN, at(30)), fx('990', 'EPL', MUN, ARS, at(-48), 'FINISHED', [1, 2])],
    SERIEA: [fx('2001', 'SERIEA', INT, MIL, at(100))], // within the seven-day odds horizon
  };
  const fd = {
    listCompetitions: async () => ['EPL', 'SERIEA', 'UCL'].map((c) => ({ competitionCode: c, sourceProvider: 'football_data_org', providerCompetitionId: c, providerName: c, currentSeason: 2026 })),
    listFixtures: async ({ competitionCode }) => {
      fdCalls.push(competitionCode);
      const fixtures = fixturesByComp[competitionCode] || [];
      return { fixtures, report: { received: fixtures.length, accepted: fixtures.length, dropped: {} } };
    },
  };
  const quote = (eventId, competitionCode, kickoffUtc, homeTeamName, awayTeamName, sel, odds) => ({
    sourceProvider: 'the_odds_api', providerEventId: eventId, competitionCode, kickoffUtc, homeTeamName, awayTeamName,
    bookmakerKey: 'pinnacle', bookmakerName: 'Pinnacle', marketCode: '1X2', selectionCode: sel, line: null, decimalOdds: odds, sourceTimestamp: null, capturedAt: NOW.toISOString(), kind: 'pre_match',
  });
  const odds = {
    listCompetitions: async () => ['EPL', 'SERIEA', 'UCL', 'UEL'].map((c) => ({ competitionCode: c, sourceProvider: 'the_odds_api', providerCompetitionId: `soccer_${c}`, providerName: c })),
    listEvents: async ({ competitionCode }) => {
      oddsCalls.push(`events:${competitionCode}`);
      const event = competitionCode === 'EPL'
        ? { providerEventId: 'catalog1', competitionCode, kickoffUtc: at(20), homeTeamName: 'Manchester United', awayTeamName: 'Arsenal' }
        : { providerEventId: 'uel1', competitionCode, kickoffUtc: at(200), homeTeamName: 'Roma', awayTeamName: 'Ajax' };
      return { events: [event], credits: { last: 0 } };
    },
    getFeaturedOdds: async ({ competitionCode, purpose }) => {
      oddsCalls.push(`featured:${competitionCode}:${purpose}`);
      if (budgetDenied) throw Object.assign(new Error('refused'), { code: 'CREDIT_BUDGET', reason: 'MONTHLY_BUDGET_RESERVE' });
      const event = competitionCode === 'SERIEA'
        ? { providerEventId: 'ev2', competitionCode, kickoffUtc: at(100), homeTeamName: 'Inter', awayTeamName: 'Milan' }
        : { providerEventId: 'ev1', competitionCode, kickoffUtc: at(30), homeTeamName: 'Arsenal', awayTeamName: 'Manchester United' };
      return {
        events: [event],
        quotes: ['HOME', 'DRAW', 'AWAY'].map((sel, i) => quote(event.providerEventId, competitionCode, event.kickoffUtc, event.homeTeamName, event.awayTeamName, sel, [2.1, 3.5, 3.3][i])),
        report: {},
        credits: { last: 2, remaining: 440 },
      };
    },
  };
  const db = createFakeDb();
  return { fd, odds, db, repo: createRepositories(db, { now: () => NOW }), fdCalls, oddsCalls };
}

test('syncs fixtures and captures odds for competitions with a match in seven days', async () => {
  const s = setup();
  const report = await dailySync({ fd: s.fd, odds: s.odds, repo: s.repo, now: () => NOW });
  const by = Object.fromEntries(report.map((r) => [r.code, r]));

  assert.deepEqual(s.oddsCalls, ['featured:EPL:scanner', 'featured:SERIEA:scanner', 'events:UEL']); // UCL has no fixtures; UEL event is beyond seven days
  assert.equal(by.EPL.odds.linked, 1);
  assert.equal(by.EPL.odds.quotes, 3);
  assert.equal(by.SERIEA.odds.linked, 1);
  assert.equal(by.SERIEA.odds.quotes, 3);
  assert.equal(by.UEL.fixtures, 'NO_PROVIDER_COVERAGE');
  assert.equal(by.UEL.odds, 'NO_MATCH_IN_HORIZON');
  assert.equal(by.LALIGA.fixtures, 'NO_PROVIDER_COVERAGE');

  const fixtures = s.db.table('fixtures');
  assert.equal(fixtures.length, 3);
  assert.equal(fixtures.find((f) => f.provider_fixture_id === '990').home_goals, 1);
  const ev1Fixture = fixtures.find((f) => f.provider_fixture_id === '1001').id;
  const serieaFixture = fixtures.find((f) => f.provider_fixture_id === '2001').id;
  assert.deepEqual([...new Set(s.db.table('odds_snapshots').map((o) => o.fixture_id))].sort(), [ev1Fixture, serieaFixture].sort());
  assert.equal(s.db.table('odds_event_links').find((l) => l.provider_event_id === 'ev1').fixture_id, ev1Fixture);
  assert.equal(s.db.table('odds_event_links').find((l) => l.provider_event_id === 'ev2').fixture_id, serieaFixture);
  assert.deepEqual(s.db.table('odds_events').map((e) => e.provider_event_id).sort(), ['ev1', 'ev2', 'uel1']);
  assert.equal(s.db.table('teams').find((t) => t.name === 'Manchester United FC').short_name, 'Man United');
  const oddsMap = s.db.table('provider_team_map').filter((m) => m.source_provider === 'the_odds_api').map((m) => m.provider_name).sort();
  assert.deepEqual(oddsMap, ['Arsenal', 'Inter', 'Manchester United', 'Milan']);
});

test('credit-budget refusal skips odds for that competition without failing the run', async () => {
  const s = setup({ budgetDenied: true });
  const report = await dailySync({ fd: s.fd, odds: s.odds, repo: s.repo, now: () => NOW });
  const epl = report.find((r) => r.code === 'EPL');
  assert.equal(epl.odds, 'SKIPPED_MONTHLY_BUDGET_RESERVE');
  assert.equal(epl.error, undefined);
  assert.equal(s.db.table('odds_snapshots').length, 0);
});

test('re-running the same day appends a new odds snapshot batch and keeps fixtures unique', async () => {
  const s = setup();
  await dailySync({ fd: s.fd, odds: s.odds, repo: s.repo, now: () => NOW });
  await dailySync({ fd: s.fd, odds: s.odds, repo: s.repo, now: () => NOW });
  assert.equal(s.db.table('fixtures').length, 3);
  assert.equal(s.db.table('odds_snapshots').length, 12);
  assert.equal(new Set(s.db.table('odds_snapshots').map((o) => o.capture_batch_id)).size, 2);
});


test('reports an upcoming fixture when the odds provider returns no corresponding event', async () => {
  const x = setup();
  const original = x.fd.listFixtures;
  x.fd.listFixtures = async (args) => {
    const result = await original(args);
    if (args.competitionCode !== 'EPL') return result;
    return {
      ...result,
      fixtures: [...result.fixtures, fx('1002', 'EPL', MUN, ARS, at(20))],
    };
  };
  const report = await dailySync({ fd: x.fd, odds: x.odds, repo: x.repo, now: () => NOW });
  const epl = report.find((r) => r.code === 'EPL');
  assert.equal(epl.coverageDiagnostics.missingFixtureOddsEvents.length, 1);
  assert.deepEqual(epl.coverageDiagnostics.missingFixtureOddsEvents[0], {
    providerFixtureId: '1002',
    home: 'Manchester United FC',
    away: 'Arsenal FC',
    kickoffUtc: at(20),
    reason: 'PROVIDER_EVENT_MISSING',
    matchingReason: null,
  });
  assert.deepEqual(epl.coverageDiagnostics.eventsEndpointCheck, [
    { providerFixtureId: '1002', status: 'EVENT_LISTED_WITHOUT_ODDS' },
  ]);
  assert.equal(epl.coverageDiagnostics.unmatchedProviderEvents.length, 0);
  assert.ok(x.oddsCalls.includes('events:EPL'));
});
