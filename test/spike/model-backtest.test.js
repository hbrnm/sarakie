'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootCI, bootClusterCI } = require('../../spike/model-backtest');

test('fixture-cluster bootstrap is deterministic and matches row bootstrap with one row per fixture', () => {
  const values = [0.1, -0.1, 0.2, 0, 0.05, -0.02];
  const rows = values.map((value, i) => ({ cluster: `fixture-${i}`, value }));
  assert.deepEqual(bootClusterCI(rows, 'value', 1000, 17), bootCI(values, 1000, 17));
  assert.deepEqual(bootClusterCI(rows, 'value', 1000, 17), bootClusterCI(rows, 'value', 1000, 17));
});

test('cluster bootstrap keeps selections from the same fixture together', () => {
  const values = [0.1, -0.1, 0.2];
  const onePerFixture = values.map((value, i) => ({ cluster: `f${i}`, value }));
  const twoPerFixture = values.flatMap((value, i) => [
    { cluster: `f${i}`, value },
    { cluster: `f${i}`, value },
  ]);
  const expected = bootClusterCI(onePerFixture, 'value', 2000, 23);
  const clustered = bootClusterCI(twoPerFixture, 'value', 2000, 23);
  assert.ok(Math.abs(clustered[0] - expected[0]) < 1e-12);
  assert.ok(Math.abs(clustered[1] - expected[1]) < 1e-12);
  const naive = bootCI(twoPerFixture.map((x) => x.value), 2000, 23);
  assert.ok(clustered[1] - clustered[0] > naive[1] - naive[0]);
});

test('cluster bootstrap ignores invalid values and returns no interval with fewer than two clusters', () => {
  assert.deepEqual(bootClusterCI([{ cluster: 'a', value: 1 }, { cluster: 'a', value: NaN }], 'value'), [NaN, NaN]);
  assert.deepEqual(bootClusterCI([
    { cluster: 'a', value: 1 },
    { cluster: 'b', value: null },
  ], 'value'), [NaN, NaN]);
});

test('line shopping assigns fixture clusters so cluster confidence intervals are calculable', () => {
  const { lineShopSim } = require('../../spike/model-backtest');
  const makeRecord = (ko, homeTeamId, awayTeamId) => ({
    m: {
      competitionCode: 'EPL',
      ko,
      homeTeamId,
      awayTeamId,
      homeGoals: 2,
      awayGoals: 1,
      odds: {
        pinPre: [2, 3.2, 4.5],
        avgPre: [2, 3.2, 4.5],
        maxPre: [2.2, 3.4, 4.8],
        maxClose: [2.1, 3.3, 4.7],
        ouMaxPre: [2, 2],
        ouMaxClose: [2, 2],
        ouPinPre: [2, 2],
        ouAvgPre: [2, 2],
      },
    },
    preds: { PIN_CLOSE: { h: 0.46, d: 0.29, a: 0.25, over: 0.5 } },
    ouOk: false,
  });
  const records = [
    makeRecord(1000, 'A', 'B'),
    makeRecord(2000, 'C', 'D'),
  ];
  const result = lineShopSim(records, 'pin', 0.02);
  assert.ok(result.bets > 0);
  assert.ok(Number.isFinite(result.roiCI[0]));
  assert.ok(Number.isFinite(result.roiCI[1]));
  assert.ok(Number.isFinite(result.closeEvCI[0]));
  assert.ok(Number.isFinite(result.closeEvCI[1]));
  assert.deepEqual(result, lineShopSim(records, 'pin', 0.02));
});

test('line shopping can isolate 1X2 and O/U markets without mixing selections', () => {
  const { lineShopSim } = require('../../spike/model-backtest');
  const makeRecord = (ko, homeTeamId, awayTeamId) => ({
    m: { competitionCode: 'EPL', ko, homeTeamId, awayTeamId, homeGoals: 2, awayGoals: 1,
      odds: { pinPre: [2, 3.2, 4.5], avgPre: [2, 3.2, 4.5], maxPre: [2.2, 3.4, 4.8], maxClose: [2.1, 3.3, 4.7],
        ouMaxPre: [2.2, 1.8], ouMaxClose: [2.1, 1.9], ouPinPre: [2, 2], ouAvgPre: [2, 2] } },
    preds: { PIN_CLOSE: { h: 0.46, d: 0.29, a: 0.25, over: 0.5 } }, ouOk: true,
  });
  const records = [makeRecord(1000, 'A', 'B'), makeRecord(2000, 'C', 'D')];
  const all = lineShopSim(records, 'pin', 0.02);
  const x = lineShopSim(records, 'pin', 0.02, '1x2');
  const ou = lineShopSim(records, 'pin', 0.02, 'ou');
  assert.equal(all.bets, x.bets + ou.bets);
  assert.ok(x.bets > 0);
  assert.ok(ou.bets > 0);
});
