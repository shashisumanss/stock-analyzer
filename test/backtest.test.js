import test from 'node:test';
import assert from 'node:assert/strict';
import { knownValues, inputsAt, forwardReturn, rankCorr, addMonths, peerMultiplesAt } from '../backtest/lib.mjs';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !≈ ${b}`);

test('only facts filed by the date are visible, and a later restatement stays hidden', () => {
    const rows = [['2014-01-01', '2014-12-31', 100, '2015-02-20'], ['2014-01-01', '2014-12-31', 90, '2016-02-20'], ['2014-10-01', '2014-12-31', 30, '2015-02-20']];
    assert.equal(knownValues(rows, '2015-02-19', true).size, 0);
    assert.equal(knownValues(rows, '2015-04-30', true).get('2014-12-31').val, 100);
    assert.equal(knownValues(rows, '2016-04-30', true).get('2014-12-31').val, 90);
});

test('a later stock split changes the share basis, not the market value', () => {
    const fact = v => [['2014-01-01', '2014-12-31', v, '2015-02-20']];
    const co = {
        ticker: 'T', sector: 'Technology', industry: 'Software', dividends: [], splits: [['2018-06-01', 4]],
        prices: [['2015-04', 25, 24], ['2016-04', 50, 48]], // already split-adjusted by the data source
        facts: { Revenues: fact(1000), NetIncomeLoss: fact(100), WeightedAverageNumberOfDilutedSharesOutstanding: fact(10) },
    };
    const i = inputsAt(co, '2015-04', [], 0.02);
    assert.equal(i.sharesOut, 40);
    assert.equal(i.marketCap, 1000); // 10 shares × $100 at the time
    near(i.epsTTM, 2.5);
    near(forwardReturn(co, '2015-04', 12), 1);
    assert.equal(forwardReturn(co, '2016-04', 12), null);
});

test('peer multiples never include the company itself', () => {
    const mk = (symbol, price) => ({ symbol, price, industry: 'X', sector: 'Y', marketCap: price * 10, totalDebt: 0, totalCash: 0, epsTTM: 1, bvps: 1, ebitda: 10, revenue: 10 });
    const all = [mk('A', 70), mk('B', 10), mk('C', 11), mk('D', 12), mk('E', 13)];
    const m = peerMultiplesAt(all[0], all);
    assert.deepEqual(m.peers, ['B', 'C', 'D', 'E']);
    near(m.forwardPE.median, 11.5);
});

test('rank correlation and month arithmetic', () => {
    near(rankCorr([1, 2, 3, 4], [10, 20, 30, 99]), 1);
    near(rankCorr([1, 2, 3, 4], [4, 3, 2, 1]), -1);
    assert.equal(rankCorr([1, 1, 1], [1, 2, 3]), 0);
    assert.equal(addMonths('2015-11', 3), '2016-02');
    assert.equal(addMonths('2015-01', -1), '2014-12');
});
