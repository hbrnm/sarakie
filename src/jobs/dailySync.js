'use strict';

const { COMPETITIONS } = require('../domain/competitions');
const { createTeamMatcher, linkEventsToFixtures } = require('../domain/teams/matching');

const PRIMARY = 'football_data_org';
const ODDS = 'the_odds_api';
const DAY = 86400000;

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

/**
 * Daily data sync (D-11):
 * 1. fixtures and recent results for every competition football-data.org covers
 *    (window: 3 days back for late scores, 7 days ahead for /fixtures);
 * 2. featured odds (1X2 + main O/U, ~2 credits per competition) only for competitions
 *    with a match in the next `oddsHorizonHours`, gated by the monthly credit budget;
 * 3. competitions without fixtures coverage (UEL) use the odds events list instead.
 * No model, no predictions (Phase 3+).
 *
 * @param {{ fd: object, odds: object, repo: object, now?: () => Date, oddsHorizonHours?: number }} deps
 */
async function dailySync({ fd, odds, repo, now = () => new Date(), oddsHorizonHours = 48 }) {
  const t0 = now();
  const horizonEnd = t0.getTime() + oddsHorizonHours * 3600000;
  const fdComps = await fd.listCompetitions();
  const oddsComps = await odds.listCompetitions();
  await repo.upsertProviderCompetitions([...fdComps, ...oddsComps]);
  const fdBy = new Map(fdComps.map((c) => [c.competitionCode, c]));
  const oddsBy = new Map(oddsComps.map((c) => [c.competitionCode, c]));
  const report = [];

  for (const comp of COMPETITIONS) {
    const entry = { code: comp.code };
    report.push(entry);
    try {
      let fixtures = [];
      let saved = new Map();
      let teamIds = new Map();
      if (fdBy.has(comp.code)) {
        const r = await fd.listFixtures({ competitionCode: comp.code, from: isoDate(new Date(t0.getTime() - 3 * DAY)), to: isoDate(new Date(t0.getTime() + 7 * DAY)) });
        fixtures = r.fixtures;
        const teamRefs = fixtures.flatMap((f) => [f.home, f.away]);
        teamIds = await repo.ensurePrimaryTeams(PRIMARY, teamRefs);
        await repo.updateTeamNames(teamRefs.map((t) => ({ id: teamIds.get(t.providerTeamId), name: t.name, shortName: t.shortName })));
        const up = await repo.upsertFixtures(fixtures, teamIds);
        saved = up.saved;
        entry.fixtures = { received: r.report.received, saved: saved.size, skipped: up.skipped, dropped: r.report.dropped };
      } else {
        entry.fixtures = 'NO_PROVIDER_COVERAGE';
      }

      if (!oddsBy.has(comp.code)) {
        entry.odds = 'NO_PROVIDER_COVERAGE';
        continue;
      }
      let soon;
      if (fdBy.has(comp.code)) {
        soon = fixtures.some((f) => f.status === 'SCHEDULED' && Date.parse(f.kickoffUtc) >= t0.getTime() && Date.parse(f.kickoffUtc) <= horizonEnd);
      } else {
        const ev = await odds.listEvents({ competitionCode: comp.code });
        await repo.upsertOddsEvents(ODDS, ev.events);
        entry.eventsListCredits = ev.credits.last;
        soon = ev.events.some((e) => Date.parse(e.kickoffUtc) >= t0.getTime() && Date.parse(e.kickoffUtc) <= horizonEnd);
      }
      if (!soon) {
        entry.odds = 'NO_MATCH_IN_HORIZON';
        continue;
      }

      let r;
      try {
        r = await odds.getFeaturedOdds({ competitionCode: comp.code, purpose: 'scanner' });
      } catch (err) {
        if (err.code === 'CREDIT_BUDGET') {
          entry.odds = `SKIPPED_${err.reason}`;
          continue;
        }
        throw err;
      }
      await repo.upsertOddsEvents(ODDS, r.events);
      const fixtureIdByEvent = new Map();
      if (fixtures.length) {
        const teams = [...new Map(fixtures.flatMap((f) => [f.home, f.away]).map((t) => [t.providerTeamId, t])).values()];
        const matcher = createTeamMatcher(teams.map((t) => ({ id: t.providerTeamId, names: [t.name, t.shortName] })));
        const { links, unlinked } = linkEventsToFixtures({ events: r.events, fixtures, matcher });
        for (const l of links) if (saved.has(l.providerFixtureId)) fixtureIdByEvent.set(l.providerEventId, saved.get(l.providerFixtureId));
        await repo.linkOddsEvents(ODDS, [...fixtureIdByEvent].map(([providerEventId, fixtureId]) => ({ providerEventId, fixtureId })));

        // Coverage diagnostics: distinguish provider event absence from event matching failures.
        const inOddsHorizon = fixtures.filter((f) =>
          f.status === 'SCHEDULED' &&
          Date.parse(f.kickoffUtc) >= t0.getTime() &&
          Date.parse(f.kickoffUtc) <= horizonEnd,
        );
        const linkedFixtureRefs = new Set(links.map((l) => l.providerFixtureId));
        const missing = inOddsHorizon.filter((f) => !linkedFixtureRefs.has(f.providerFixtureId));
        const nearbyUnlinked = unlinked.filter((u) =>
          inOddsHorizon.some((f) =>
            Math.abs(Date.parse(f.kickoffUtc) - Date.parse(u.event.kickoffUtc)) <= 180 * 60000,
          ),
        );
        if (missing.length || nearbyUnlinked.length) {
          entry.coverageDiagnostics = {
            missingFixtureOddsEvents: missing.map((f) => {
              const nearby = unlinked.find((u) =>
                Math.abs(Date.parse(f.kickoffUtc) - Date.parse(u.event.kickoffUtc)) <= 180 * 60000,
              );
              return {
                providerFixtureId: f.providerFixtureId,
                home: f.home.name,
                away: f.away.name,
                kickoffUtc: f.kickoffUtc,
                reason: nearby ? 'PROVIDER_EVENT_UNMATCHED' : 'PROVIDER_EVENT_MISSING',
                matchingReason: nearby ? nearby.reason : null,
              };
            }),
            unmatchedProviderEvents: nearbyUnlinked.map((u) => ({
              providerEventId: u.event.providerEventId,
              home: u.event.homeTeamName,
              away: u.event.awayTeamName,
              kickoffUtc: u.event.kickoffUtc,
              reason: u.reason,
            })),
          };
        }

        // If a fixture has no odds event, use the provider's events-only endpoint
        // to distinguish "event exists but has no odds" from "event not listed".
        if (missing.length) {
          try {
            const discovery = await odds.listEvents({ competitionCode: comp.code });
            await repo.upsertOddsEvents(ODDS, discovery.events);
            const discovered = linkEventsToFixtures({ events: discovery.events, fixtures: missing, matcher });
            const linksByFixture = new Map(discovered.links.map((link) => [link.providerFixtureId, link]));
            const discoveryLinks = discovered.links
              .filter((link) => saved.has(link.providerFixtureId))
              .map((link) => ({ providerEventId: link.providerEventId, fixtureId: saved.get(link.providerFixtureId) }));
            await repo.linkOddsEvents(ODDS, discoveryLinks);
            entry.coverageDiagnostics.eventListDiscovery = {
              eventsReturned: discovery.events.length,
              credits: discovery.credits?.last ?? null,
              missingFixtures: missing.map((f) => {
                const linked = linksByFixture.get(f.providerFixtureId);
                const nearby = discovered.unlinked.find((u) =>
                  Math.abs(Date.parse(f.kickoffUtc) - Date.parse(u.event.kickoffUtc)) <= 180 * 60000,
                );
                return {
                  providerFixtureId: f.providerFixtureId,
                  home: f.home.name,
                  away: f.away.name,
                  kickoffUtc: f.kickoffUtc,
                  reason: linked
                    ? 'PROVIDER_EVENT_LISTED_WITHOUT_ODDS'
                    : nearby
                      ? 'PROVIDER_EVENT_LISTED_UNMATCHED'
                      : 'PROVIDER_EVENT_NOT_LISTED',
                  providerEventId: linked?.providerEventId || nearby?.event.providerEventId || null,
                  matchingReason: nearby?.reason || null,
                };
              }),
            };
          } catch (err) {
            entry.coverageDiagnostics.eventListDiscoveryError = String(err.code || 'ERROR') + ': ' + err.message;
          }
        }
        const mapped = [];
        for (const name of new Set(r.events.flatMap((e) => [e.homeTeamName, e.awayTeamName]))) {
          const m = matcher.match(name);
          if (m.teamId && teamIds.get(m.teamId)) mapped.push({ providerName: name, teamId: teamIds.get(m.teamId), method: m.method });
        }
        await repo.upsertSecondaryTeamMap(ODDS, mapped);
      }
      const ins = await repo.insertOddsSnapshots(r.quotes, { fixtureIdByEvent });
      entry.odds = { events: r.events.length, linked: fixtureIdByEvent.size, quotes: ins.inserted, credits: r.credits.last, remaining: r.credits.remaining };
    } catch (err) {
      entry.error = `${err.code || 'ERROR'}: ${err.message}`;
    }
  }
  return report;
}

module.exports = { dailySync };
