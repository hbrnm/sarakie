'use strict';

const { unwrap } = require('./supabase');

/**
 * Read-only queries used by the Telegram bot.
 * @param {import('@supabase/supabase-js').SupabaseClient} db
 */
function createQueries(db, { creditStore, now = () => new Date() } = {}) {
  /**
   * Upcoming matches from fixtures, plus odds-only events for competitions without fixtures
   * coverage (e.g. UEL). Sorted by kickoff.
   */
  async function upcoming({ from, to, competitionCodes }) {
    let fq = db
      .from('fixtures')
      .select('competition_code, kickoff_utc, status, home_team_id, away_team_id')
      .gte('kickoff_utc', from.toISOString())
      .lt('kickoff_utc', to.toISOString())
      .in('status', ['SCHEDULED', 'LIVE'])
      .in('competition_code', competitionCodes)
      .order('kickoff_utc', { ascending: true });
    const fixtures = unwrap(await fq, 'read upcoming fixtures');
    const teamIds = [...new Set(fixtures.flatMap((f) => [f.home_team_id, f.away_team_id]))];
    const teams = teamIds.length ? unwrap(await db.from('teams').select('id, name, short_name').in('id', teamIds), 'read teams') : [];
    const nameOf = new Map(teams.map((t) => [t.id, t.short_name || t.name]));
    const items = fixtures.map((f) => ({
      competitionCode: f.competition_code,
      kickoffUtc: f.kickoff_utc,
      home: nameOf.get(f.home_team_id) || '?',
      away: nameOf.get(f.away_team_id) || '?',
      source: 'fixtures',
    }));

    const withFixtures = new Set(items.map((i) => i.competitionCode));
    const oddsOnly = competitionCodes.filter((c) => !withFixtures.has(c));
    if (oddsOnly.length) {
      const events = unwrap(
        await db
          .from('odds_events')
          .select('competition_code, kickoff_utc, home_team_name, away_team_name')
          .gte('kickoff_utc', from.toISOString())
          .lt('kickoff_utc', to.toISOString())
          .in('competition_code', oddsOnly)
          .order('kickoff_utc', { ascending: true }),
        'read upcoming odds events',
      );
      for (const e of events) {
        items.push({ competitionCode: e.competition_code, kickoffUtc: e.kickoff_utc, home: e.home_team_name, away: e.away_team_name, source: 'odds_events' });
      }
    }
    return items.sort((a, b) => Date.parse(a.kickoffUtc) - Date.parse(b.kickoffUtc));
  }

  async function quota({ budget }) {
    const usage = await budget.usage();
    const dayStart = new Date(now());
    dayStart.setUTCHours(0, 0, 0, 0);
    const rows = unwrap(
      await db.from('provider_request_log').select('source_provider').gte('requested_at', dayStart.toISOString()),
      'read request log',
    );
    const today = {};
    for (const r of rows) today[r.source_provider] = (today[r.source_provider] || 0) + 1;
    return { odds: usage, requestsToday: today };
  }

  /** Cheap connectivity check for /health: counts the seeded competitions. */
  async function ping() {
    const rows = unwrap(await db.from('competitions').select('code'), 'ping database');
    return { competitions: rows.length };
  }

  /** The most recent stored scanner digest or its latest append-only revision. */
  async function latestDigest() {
    const baseRows = unwrap(
      await db.from('scan_digests').select('scan_date, text').order('scan_date', { ascending: false }).range(0, 0),
      'read latest digest',
    );
    const base = baseRows[0] || null;

    let revision = null;
    try {
      const revisionRows = unwrap(
        await db.from('scan_digest_revisions').select('scan_date, text, created_at')
          .order('scan_date', { ascending: false }).order('created_at', { ascending: false }).order('id', { ascending: false }).range(0, 0),
        'read latest digest revision',
      );
      revision = revisionRows[0] || null;
    } catch (err) {
      // Keep /scan operational if PostgREST has not yet refreshed its schema cache
      // after the append-only revisions table was created. Do not mask other DB errors.
      if (err.dbCode !== 'PGRST205') throw err;
    }

    if (!base) return revision ? { scanDate: revision.scan_date, text: revision.text } : null;
    if (revision && revision.scan_date >= base.scan_date) return { scanDate: revision.scan_date, text: revision.text };
    return { scanDate: base.scan_date, text: base.text };
  }

  /** The most recent finished scanner run (any status), or null. */
  async function lastScan() {
    const rows = unwrap(
      await db.from('analysis_runs').select('scan_date, status, finished_at').eq('trigger', 'scanner').neq('status', 'RUNNING').order('started_at', { ascending: false }).range(0, 0),
      'read last scan',
    );
    return rows.length ? { scanDate: rows[0].scan_date, status: rows[0].status, finishedAt: rows[0].finished_at } : null;
  }

  return { upcoming, quota, ping, latestDigest, lastScan, creditStore };
}

module.exports = { createQueries };
