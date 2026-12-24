import test from 'node:test';
import assert from 'node:assert/strict';
import { rankCategory, analystUpside } from '../screener.js';

const s = (symbol, pctFromHigh, pctFromLow, extra = {}) => ({ symbol, price: 100, pctFromHigh, pctFromLow, ...extra });
const ids = (l) => l.map(x => x.symbol);

test('near lists hold only stocks within 10%, closest first, never in both', () => {
    const r = rankCategory([s('FAR', -50, 60), s('H2', -8, 40), s('H1', -1, 90), s('L1', -45, 3), s('NARROW', -4, 6)]);
    assert.deepEqual(ids(r.nearHigh), ['H1', 'NARROW', 'H2']);
    assert.deepEqual(ids(r.nearLow), ['L1']);
    assert.equal(r.stockCount, 5);
});

test('picks need 4 of 7 points and ties rank by analyst upside', () => {
    const buy = { recommendationKey: 'buy', revenueGrowth: 0.2 };
    const r = rankCategory([s('LOWUP', -20, 20, { ...buy, targetMeanPrice: 105 }), s('HIGHUP', -20, 20, { ...buy, targetMeanPrice: 140 }), s('WEAK', -20, 20, { recommendationKey: 'buy' })]);
    assert.deepEqual(ids(r.topPicks), ['HIGHUP', 'LOWUP']);
});

test('missing and implausible targets give no upside', () => {
    assert.equal(analystUpside({ price: 1, targetMeanPrice: 11 }), null);
    assert.equal(analystUpside({ price: 1 }), null);
    assert.ok(Math.abs(analystUpside({ price: 100, targetMeanPrice: 120 }) - 0.2) < 1e-9);
});
