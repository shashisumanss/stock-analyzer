import test from 'node:test';
import assert from 'node:assert/strict';
import { valueCompany, defaultAssumptions, derivedRates, runDcf, runDdm, runResidualIncome, reverseDcf, classifyCompany, growthPath } from '../valuation.js';
import { fmtMoney, fmtPct, fmtCompactMoney, fmtMultiple, fmtUpside } from '../src/utils/format.js';

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} !≈ ${b}`);

const company = (over = {}) => ({
    symbol: 'TEST', quoteType: 'EQUITY', currency: 'USD', sector: 'Technology', industry: 'Software',
    price: 100, marketCap: 100e9, sharesOut: 1e9, beta: 1, revenue: 20e9,
    revenueHistory: [20e9, 18e9, 16e9, 15e9], fcfHistory: [5e9, 4.5e9, 4e9, 3.75e9],
    ebitda: 8e9, netIncome: 5e9, interestExpense: 0.2e9, taxRate: 0.21, sbc: 0.5e9, dAndA: 1e9,
    totalDebt: 5e9, totalCash: 8e9, epsTTM: 5, epsForward: 5.5, bvps: 20, roe: 0.25,
    dividendPerShare: null, payoutRatio: 0, consensusRevenueGrowth: 0.1, consensusEpsGrowth: 0.12, riskFreeRate: 0.04,
    peerMultiples: {
        source: 'peers', peers: ['A', 'B', 'C'],
        forwardPE: { median: 20, p25: 15, p75: 25, n: 3 }, evEbitda: { median: 12, p25: 10, p75: 15, n: 3 },
        evRevenue: { median: 4, p25: 3, p75: 6, n: 3 }, priceToBook: { median: 5, p25: 3, p75: 8, n: 3 },
    },
    ...over,
});

test('DCF with zero growth matches the closed-form perpetuity', () => {
    // Flat FCFF forever at 10%: explicit years use mid-year discounting, terminal value is F/r at year 10
    const inp = { revenue: 1000, sharesOut: 1, totalDebt: 0, totalCash: 0 };
    const F = 100, r = 0.1;
    const annuity = F * (1 - 1.1 ** -10) / r * 1.1 ** 0.5;
    near(runDcf(inp, { nearGrowth: 0, growth: 0, margin: 0.1, wacc: r, terminalGrowth: 0 }).value, annuity + (F / r) / 1.1 ** 10);
});

test('DCF bridges net debt to equity per share', () => {
    const p = { nearGrowth: 0.05, growth: 0.05, margin: 0.2, wacc: 0.09, terminalGrowth: 0.02 };
    const a = runDcf({ revenue: 1000, sharesOut: 10, totalDebt: 0, totalCash: 0 }, p).value;
    const b = runDcf({ revenue: 1000, sharesOut: 10, totalDebt: 300, totalCash: 100 }, p).value;
    near(a - b, 20);
});

test('DCF refuses a WACC at or near terminal growth', () => {
    assert.equal(runDcf({ revenue: 1, sharesOut: 1 }, { growth: 0, margin: 0.1, wacc: 0.03, terminalGrowth: 0.03 }), null);
});

test('growth path: consensus, mid-term, then fades to terminal', () => {
    const g = growthPath(0.2, 0.1, 0.03, 10);
    assert.equal(g.length, 10);
    assert.deepEqual(g.slice(0, 5), [0.2, 0.1, 0.1, 0.1, 0.1]);
    near(g[9], 0.03);
    for (let i = 5; i < 10; i++) assert.ok(g[i] < g[i - 1]);
});

test('reverse DCF recovers the growth rate that produced a price', () => {
    const inp = company();
    const a = defaultAssumptions(inp);
    const { wacc } = derivedRates(a);
    const price = runDcf(inp, { nearGrowth: a.nearTermGrowth, growth: 0.14, margin: a.fcfMargin, wacc, terminalGrowth: a.terminalGrowth }).value;
    near(reverseDcf({ ...inp, price }, a, wacc).impliedGrowth, 0.14, 1e-6);
});

test('dividend discount equals Gordon growth when growth is constant', () => {
    near(runDdm({ dividendPerShare: 2 }, { costOfEquity: 0.08, dividendGrowth: 0.03, terminalGrowth: 0.03 }).value, 2 * 1.03 / 0.05);
});

test('residual income equals book value when ROE equals cost of equity', () => {
    near(runResidualIncome({ bvps: 50, roe: 0.1, payoutRatio: 0.4 }, { costOfEquity: 0.1, longRunRoe: 0.1 }).value, 50);
});

test('company classification', () => {
    assert.equal(classifyCompany(company()), 'general');
    assert.equal(classifyCompany(company({ sector: 'Financial Services', industry: 'Banks - Diversified' })), 'bank');
    assert.equal(classifyCompany(company({ sector: 'Real Estate', industry: 'REIT - Retail' })), 'reit');
    assert.equal(classifyCompany(company({ epsTTM: -1, epsForward: -1 })), 'unprofitable');
    assert.equal(classifyCompany(company({ dividendPerShare: 3, payoutRatio: 0.6 })), 'dividend');
});

test('profitable companies with weak cash flow are valued on earnings, not sales', () => {
    const inp = company({ fcfHistory: [-1e9, -2e9, 0.1e9, 0.1e9] });
    const r = valueCompany(inp);
    assert.equal(r.profile, 'earnings');
    assert.deepEqual(Object.values(r.methods).filter(m => m.included).map(m => m.key).sort(), ['evEbitda', 'pe']);
    assert.equal(r.confidence.level, 'Low'); // both methods share the same earnings
    assert.equal(classifyCompany({ ...inp, ebitda: -1e9 }), 'unprofitable');
    assert.equal(classifyCompany({ ...inp, sector: 'Financial Services', industry: 'Credit Services' }), 'bank');
});

test('the sales multiple scales with gross margin relative to peers', () => {
    const loss = { epsTTM: -1, epsForward: -1, ebitda: -1e9, fcfHistory: [-1e9, -1e9, -1e9, -1e9] };
    const peers = { ...company().peerMultiples, grossMargin: { median: 0.6, n: 3 } };
    const multiple = (grossMargin) => defaultAssumptions(company({ ...loss, grossMargin, peerMultiples: peers })).multiples.evRevenue;
    near(multiple(0.6), 4); near(multiple(0.03), 0.2); near(multiple(0.99), 6); near(multiple(null), 4);
});

test('pre-profit companies that sales cannot describe get a reason instead of a number', () => {
    const loss = { epsTTM: -1, epsForward: -1, ebitda: -1e9, fcfHistory: [-1e9, -1e9, -1e9, -1e9] };
    const none = (over, why) => {
        const r = valueCompany(company({ ...loss, ...over }));
        assert.equal(r.blended.base, null); assert.equal(r.verdict, null); assert.match(r.reason, why);
    };
    assert.ok(valueCompany(company(loss)).blended.base > 0);
    none({ revenue: 0, revenueHistory: [], fcfHistory: [] }, /no sales yet/);
    none({ grossMargin: -0.2 }, /below cost/);
    none({ fcfHistory: [-30e9, -30e9, -30e9, -30e9] }, /more than it earns/);
    none({ fcfHistory: [], ebitda: -30e9 }, /more than it earns/);
    none({ marketCap: 4e9, price: 4, totalDebt: 15e9 }, /refinancing/);
});

test('blend: weights sum to 1, bear ≤ base ≤ bull, and it equals the weighted methods', () => {
    const r = valueCompany(company());
    const inc = Object.values(r.methods).filter(m => m.included);
    near(inc.reduce((s, m) => s + m.weight, 0), 1);
    near(inc.reduce((s, m) => s + m.weight * m.base, 0), r.blended.base);
    assert.ok(r.blended.bear <= r.blended.base && r.blended.base <= r.blended.bull);
    near(r.sensitivity.values[2][2], r.methods.dcf.base, 1e-4);
});

test('switching a method off reweights the rest', () => {
    const inp = company();
    const a = defaultAssumptions(inp);
    const r = valueCompany(inp, { ...a, enabled: { ...a.enabled, dcf: false } });
    assert.equal(r.methods.dcf.included, false);
    near(Object.values(r.methods).reduce((s, m) => s + m.weight, 0), 1);
});

test('negative equity: bear floors at zero, and a negative base is excluded with a reason', () => {
    const r = valueCompany(company({ totalDebt: 95e9, totalCash: 0 }));
    assert.equal(r.methods.evEbitda.bear, 0);
    const worse = valueCompany(company({ totalDebt: 200e9, totalCash: 0 }));
    assert.equal(worse.methods.evEbitda.applicable, false);
    assert.match(worse.methods.evEbitda.reason, /Net debt exceeds/);
});

test('funds and missing prices are declined, not valued', () => {
    assert.equal(valueCompany({ quoteType: 'ETF', price: 1, sharesOut: 1 }).applicable, false);
    assert.equal(valueCompany(company({ price: null })).applicable, false);
});

test('sparse inputs never produce NaN or Infinity', () => {
    const inputs = [
        company({ beta: null, riskFreeRate: null, interestExpense: null, sbc: null, peerMultiples: null }),
        company({ revenueHistory: [], fcfHistory: [], ebitda: null, consensusRevenueGrowth: null, consensusEpsGrowth: null }),
        { symbol: 'X', quoteType: 'EQUITY', price: 5, sharesOut: 1e6 },
        company({ sector: 'Financial Services', industry: 'Banks - Regional', roe: null, bvps: null }),
    ];
    const walk = (v, path) => {
        if (typeof v === 'number') assert.ok(Number.isFinite(v), `${path} is ${v}`);
        else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], `${path}.${k}`);
    };
    inputs.forEach((i, n) => walk(valueCompany(i), `case${n}`));
});

test('formatters never leak NaN, undefined or a bad sign', () => {
    for (const f of [fmtMoney, fmtPct, fmtCompactMoney, fmtMultiple]) for (const v of [null, undefined, NaN, Infinity, 'x']) assert.equal(f(v), 'N/A');
    assert.equal(fmtMoney(1234.5), '$1,234.50');
    assert.equal(fmtMoney(-3.2), '-$3.20');
    assert.equal(fmtMoney(0.0421), '$0.0421');
    assert.equal(fmtCompactMoney(-37.76e9), '-$37.76B');
    assert.equal(fmtPct(0.1234, 1, { sign: true }), '+12.3%');
    assert.equal(fmtUpside(80, 100), '-20.0%');
    assert.equal(fmtUpside(80, 0), 'N/A');
});
