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
