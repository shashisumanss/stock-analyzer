/**
 * Point-in-time backtest of the fair value engine (../valuation.js).
 *   node backtest/fetch.mjs   # once, downloads data
 *   node backtest/run.mjs     # writes backtest/results.json
 *
 * Every April 30 from 2012, value each company with only what had been filed by then, then
 * compare the model's upside with the total return over the next 12 and 36 months.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { valueCompany, defaultAssumptions, derivedRates } from '../valuation.js';
import { inputsAt, peerMultiplesAt, forwardReturn, mean, stdev, quantile, rankCorr } from './lib.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const read = f => JSON.parse(readFileSync(`${HERE}.cache/${f}`));
const universe = read('universe.json'), market = read('market.json');
const companies = new Map(readdirSync(`${HERE}.cache`).filter(f => /^\d+\.json$/.test(f)).map(f => { const c = read(f); return [c.cik, c]; }));
const tnx = new Map(market['^TNX']);
const YEARS = Array.from({ length: 14 }, (_, i) => 2012 + i);

// Assumption sets: what the app ships, and what it used before I loosened it
const VARIANTS = {
    current: a => a,
    original: (a, inp) => {
        const b = { ...a, equityRiskPremium: 0.05, terminalGrowth: Math.min(0.025, a.riskFreeRate) };
        const { costOfEquity } = derivedRates(b);
        if (inp.roe != null) b.longRunRoe = costOfEquity + 0.5 * (Math.min(0.35, Math.max(-0.1, inp.roe)) - costOfEquity);
        return b;
    },
};

const rows = [], skips = {}, coverage = {};
for (const year of YEARS) {
    const month = `${year}-04`;
    const members = universe[year - 1].map(cik => companies.get(cik)).filter(Boolean);
    const valued = [];
    coverage[year] = { universe: universe[year - 1].length, noTickerToday: members.filter(c => c.status === 'no current ticker').length, noPrices: members.filter(c => c.status.startsWith('no price')).length };
    for (const co of members) {
        if (co.status !== 'ok') continue;
        const inp = inputsAt(co, month, market['^GSPC'], tnx.get(month) / 100);
        if (inp.skip) { skips[inp.skip] = (skips[inp.skip] || 0) + 1; continue; }
        valued.push({ co, inp });
    }
    const all = valued.map(v => v.inp);
    coverage[year].valued = all.length;
    for (const { co, inp } of valued) {
        inp.peerMultiples = peerMultiplesAt(inp, all);
        const base = defaultAssumptions(inp);
        const row = { year, ticker: co.ticker, sector: co.sector, profile: base.profile, r12: forwardReturn(co, month, 12), r36: forwardReturn(co, month, 36), price: inp.price };
        const p12 = co.prices.find(p => p[0] === `${year + 1}-04`);
        row.price12 = p12 ? p12[1] : null;
        for (const [name, tweak] of Object.entries(VARIANTS)) {
            const r = valueCompany(inp, tweak(base, inp));
            row[name] = r.upside;
            if (name === 'current') {
                row.label = r.verdict?.label; row.agreement = r.confidence?.level; row.bear = r.blended.bear; row.bull = r.blended.bull;
                row.methods = Object.fromEntries(Object.values(r.methods).filter(m => m.applicable).map(m => [m.key, m.base / inp.price - 1]));
            }
        }
        // Simple yardsticks a model this complex ought to beat
        row.earningsYield = inp.epsTTM / inp.price;
        row.fcfYield = inp.fcfHistory[0] != null ? inp.fcfHistory[0] / inp.marketCap : null;
        rows.push(row);
    }
}

const ok = v => typeof v === 'number' && Number.isFinite(v);
/** Mean yearly rank correlation between a signal and later returns. t uses years as observations. */
function ic(signal, horizon = 'r12', filter = () => true) {
    const byYear = YEARS.map(y => {
        const s = rows.filter(r => r.year === y && filter(r) && ok(signal(r)) && ok(r[horizon]));
        return s.length >= 15 ? { year: y, ic: rankCorr(s.map(signal), s.map(r => r[horizon])), n: s.length } : null;
    }).filter(Boolean);
    if (byYear.length < 3) return null;
    const v = byYear.map(x => x.ic);
    return { mean: mean(v), t: mean(v) / (stdev(v) / Math.sqrt(v.length)), positiveYears: v.filter(x => x > 0).length, years: v.length, obs: byYear.reduce((s, x) => s + x.n, 0), byYear };
}

// Return in excess of the equal-weighted average of the same year's universe
for (const h of ['r12', 'r36']) for (const y of YEARS) {
    const s = rows.filter(r => r.year === y && ok(r[h]) && ok(r.current));
    const m = s.length ? mean(s.map(r => r[h])) : null;
    s.forEach(r => { r[`x${h}`] = r[h] - m; });
}
// Sector-neutral: rank a stock's upside against its own sector that year
for (const y of YEARS) for (const s of new Set(rows.map(r => r.sector))) {
    const g = rows.filter(r => r.year === y && r.sector === s && ok(r.current) && ok(r.r12));
    if (g.length < 5) continue;
    const u = quantile(g.map(r => r.current), 0.5), m = mean(g.map(r => r.r12));
    g.forEach(r => { r.sn = r.current - u; r.snr = r.r12 - m; });
}

const LABELS = ['Significantly Undervalued', 'Undervalued', 'Fairly Valued', 'Overvalued', 'Significantly Overvalued'];
function bucket(h) {
    return LABELS.map(label => {
        const s = rows.filter(r => r.label === label && ok(r[`x${h}`]));
        // Average within each year first, so one crowded year cannot dominate
        const yearly = YEARS.map(y => s.filter(r => r.year === y).map(r => r[`x${h}`])).filter(a => a.length >= 5).map(mean);
        return { label, n: s.length, meanReturn: mean(s.map(r => r[h])), excess: mean(yearly), t: mean(yearly) / (stdev(yearly) / Math.sqrt(yearly.length)), years: yearly.length, beatAverage: s.filter(r => r[`x${h}`] > 0).length / s.length };
    });
}
function quintileSpread(signal, h) {
    const v = YEARS.map(y => {
        const s = rows.filter(r => r.year === y && ok(signal(r)) && ok(r[h])).sort((a, b) => signal(a) - signal(b));
        const k = Math.floor(s.length / 5);
        return k ? { year: y, spread: mean(s.slice(-k).map(r => r[h])) - mean(s.slice(0, k).map(r => r[h])) } : null;
    }).filter(Boolean);
    const x = v.map(a => a.spread);
    return { mean: mean(x), t: mean(x) / (stdev(x) / Math.sqrt(x.length)), positiveYears: x.filter(a => a > 0).length, years: x.length, byYear: v };
}

// Placebo: shuffle upsides inside each year. Should land near zero.
let seed = 7; const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const placebo = Array.from({ length: 200 }, () => {
    rows.forEach(r => { r.rnd = rand(); });
    return ic(r => (ok(r.current) ? r.rnd : null)).mean;
});

const valuedRows = rows.filter(r => ok(r.current));
const priced = valuedRows.filter(r => ok(r.price12));
const results = {
    generated: new Date().toISOString().slice(0, 10),
    design: { formation: 'April 30 each year', years: [YEARS[0], YEARS.at(-1)], observations: valuedRows.length, companies: new Set(valuedRows.map(r => r.ticker)).size },
    coverage, skips,
    ic12: ic(r => r.current), ic36: ic(r => r.current, 'r36'),
    ic12SectorNeutral: (() => { const v = YEARS.map(y => { const s = rows.filter(r => r.year === y && ok(r.sn)); return rankCorr(s.map(r => r.sn), s.map(r => r.snr)); }); return { mean: mean(v), t: mean(v) / (stdev(v) / Math.sqrt(v.length)), positiveYears: v.filter(x => x > 0).length, years: v.length }; })(),
    ic12Original: ic(r => r.original), ic36Original: ic(r => r.original, 'r36'),
    yardsticks: { earningsYield12: ic(r => r.earningsYield), earningsYield36: ic(r => r.earningsYield, 'r36'), fcfYield12: ic(r => r.fcfYield), fcfYield36: ic(r => r.fcfYield, 'r36') },
    byMethod12: Object.fromEntries(['dcf', 'pe', 'evEbitda', 'evRevenue', 'pb', 'ri', 'ddm', 'pffo'].map(k => [k, ic(r => r.methods?.[k])])),
    byProfile12: Object.fromEntries(['general', 'earnings', 'dividend', 'unprofitable', 'bank', 'reit'].map(k => [k, ic(r => r.current, 'r12', r => r.profile === k)])),
    byAgreement12: Object.fromEntries(['High', 'Medium', 'Low'].map(k => [k, ic(r => r.current, 'r12', r => r.agreement === k)])),
    buckets12: bucket('r12'), buckets36: bucket('r36'),
    quintileSpread12: quintileSpread(r => r.current, 'r12'), quintileSpread36: quintileSpread(r => r.current, 'r36'),
    level: { medianUpside: quantile(valuedRows.map(r => r.current), 0.5), medianUpsideOriginal: quantile(valuedRows.map(r => r.original).filter(ok), 0.5), byYear: Object.fromEntries(YEARS.map(y => [y, quantile(valuedRows.filter(r => r.year === y).map(r => r.current), 0.5)])) },
    priceWithinBearBullAfter12m: priced.filter(r => r.price12 >= r.bear && r.price12 <= r.bull).length / priced.length,
    priceWithinBearBullAtStart: priced.filter(r => r.price >= r.bear && r.price <= r.bull).length / priced.length,
    placeboIc: { mean: mean(placebo), sd: stdev(placebo) },
};
writeFileSync(`${HERE}results.json`, JSON.stringify(results, (k, v) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v), 1));

const f = x => x ? `IC ${x.mean.toFixed(3).padStart(6)}  t ${x.t.toFixed(1).padStart(5)}  positive ${x.positiveYears}/${x.years}${x.obs ? `  n ${x.obs}` : ''}` : 'too few';
const pc = v => `${(v * 100).toFixed(1)}%`;
console.log(results.design); console.table(coverage); console.log('skipped', skips);
for (const k of ['ic12', 'ic36', 'ic12SectorNeutral', 'ic12Original', 'ic36Original']) console.log(k.padEnd(20), f(results[k]));
for (const g of ['yardsticks', 'byMethod12', 'byProfile12', 'byAgreement12']) { console.log(`-- ${g}`); for (const [k, v] of Object.entries(results[g])) console.log(k.padEnd(20), f(v)); }
for (const b of ['buckets12', 'buckets36']) { console.log(`-- ${b}`); for (const x of results[b]) console.log(x.label.padEnd(26), `n ${String(x.n).padStart(4)}  return ${pc(x.meanReturn).padStart(6)}  excess ${pc(x.excess).padStart(6)}  t ${x.t.toFixed(1).padStart(4)}  beat avg ${pc(x.beatAverage)}`); }
for (const k of ['quintileSpread12', 'quintileSpread36']) console.log(k, pc(results[k].mean), 't', results[k].t.toFixed(1), `${results[k].positiveYears}/${results[k].years}`);
console.log('level', JSON.stringify(results.level)); console.log('within range start/12m', pc(results.priceWithinBearBullAtStart), pc(results.priceWithinBearBullAfter12m)); console.log('placebo', results.placeboIc);
