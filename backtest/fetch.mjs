/**
 * Downloads and caches the raw data for the backtest (backtest/.cache, not committed).
 *   node backtest/fetch.mjs
 *
 * Sources
 *   SEC EDGAR   as-filed financial facts, each with the date it was filed
 *   Yahoo       monthly prices, dividends, splits and today's sector/industry label
 *
 * Universe: for each year, the TOP_N largest filers by that year's revenue. Choosing by
 * revenue at the time avoids hand-picking companies that are known today to have done well.
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import YahooFinance from 'yahoo-finance2';
import { TAGS } from './lib.mjs';

const DIR = fileURLToPath(new URL('./.cache/', import.meta.url));
const TOP_N = 250;
const TAG_KEY = [...new Set(Object.values(TAGS).flat())].sort().join();  // refetch when the tag list changes
const FIRST_YEAR = 2011;
const LAST_YEAR = 2024;
mkdirSync(DIR, { recursive: true });
const yahoo = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

// SEC allows 10 requests a second; stay well under it
let nextSlot = 0;
async function sec(path) {
    for (let attempt = 0; ; attempt++) {
        const wait = Math.max(0, nextSlot - Date.now());
        nextSlot = Math.max(Date.now(), nextSlot) + 170;
        await new Promise(r => setTimeout(r, wait));
        const res = await fetch(`https://data.sec.gov${path}`, { headers: { 'User-Agent': 'valuation-backtest/1.0' }, signal: AbortSignal.timeout(60000) }).catch(e => ({ ok: false, status: e.name }));
        if (res.ok) return res.json();
        if (res.status === 404) return null;
        if (res.status === 403 || res.status === 429) throw new Error(`SEC refused the request (${res.status}); stopping`);
        if (attempt >= 2) throw new Error(`SEC ${path}: ${res.status}`);
        await new Promise(r => setTimeout(r, 1500));
    }
}

async function buildUniverse() {
    const file = `${DIR}universe.json`;
    if (existsSync(file)) return JSON.parse(readFileSync(file));
    const byYear = {};
    for (let y = FIRST_YEAR; y <= LAST_YEAR; y++) {
        const revenue = new Map();
        for (const tag of TAGS.revenue) {
            const frame = await sec(`/api/xbrl/frames/us-gaap/${tag}/USD/CY${y}.json`);
            for (const d of frame?.data || []) revenue.set(d.cik, Math.max(revenue.get(d.cik) || 0, d.val));
        }
        byYear[y] = [...revenue].sort((a, b) => b[1] - a[1]).slice(0, TOP_N).map(([cik]) => cik);
    }
    writeFileSync(file, JSON.stringify(byYear));
    return byYear;
}

async function fetchCompany(cik) {
    const file = `${DIR}${cik}.json`;
    const old = existsSync(file) ? JSON.parse(readFileSync(file)) : null;
    if (old && (!old.ticker || old.tagKey === TAG_KEY)) return;
    const id = String(cik).padStart(10, '0');
    const sub = old ? { name: old.name, tickers: [old.ticker] } : await sec(`/submissions/CIK${id}.json`);
    const out = { cik, name: sub?.name, ticker: sub?.tickers?.[0] || null, status: 'ok', tagKey: TAG_KEY };
    if (!out.ticker) out.status = 'no current ticker';
    else {
        const facts = (await sec(`/api/xbrl/companyfacts/CIK${id}.json`))?.facts?.['us-gaap'] || {};
        out.facts = {};
        for (const tag of new Set(Object.values(TAGS).flat())) {
            const units = facts[tag]?.units;
            const rows = units?.USD || units?.shares;
            if (rows) out.facts[tag] = rows.filter(r => /^10-(K|Q)/.test(r.form)).map(r => [r.start || null, r.end, r.val, r.filed]);
        }
        if (old?.prices) {
            for (const k of ['prices', 'splits', 'dividends', 'sector', 'industry', 'status']) out[k] = old[k];
        } else try {
            const [chart, prof] = await Promise.all([
                yahoo.chart(out.ticker, { period1: '2006-01-01', interval: '1mo', events: 'div|split' }),
                yahoo.quoteSummary(out.ticker, { modules: ['assetProfile'] }).catch(() => null),
            ]);
            const day = d => new Date(d).toISOString().slice(0, 10);
            out.prices = chart.quotes.filter(q => q.close > 0 && q.adjclose > 0).map(q => [day(q.date).slice(0, 7), q.close, q.adjclose]);
            out.splits = (chart.events?.splits || []).map(s => [day(s.date), s.numerator / s.denominator]);
            out.dividends = (chart.events?.dividends || []).map(d => [day(d.date), d.amount]);
            out.sector = prof?.assetProfile?.sector || '';
            out.industry = prof?.assetProfile?.industry || '';
        } catch (e) { out.status = `no price history: ${e.message.slice(0, 80)}`; }
    }
    writeFileSync(file, JSON.stringify(out));
}

const universe = await buildUniverse();
const ciks = [...new Set(Object.values(universe).flat())];
console.log(`${ciks.length} companies across ${Object.keys(universe).length} years`);

if (!existsSync(`${DIR}market.json`)) {
    const market = {};
    for (const s of ['^GSPC', '^TNX']) {
        const c = await yahoo.chart(s, { period1: '2006-01-01', interval: '1mo' });
        market[s] = c.quotes.filter(q => q.close > 0).map(q => [new Date(q.date).toISOString().slice(0, 7), q.close]);
    }
    writeFileSync(`${DIR}market.json`, JSON.stringify(market));
}

let next = 0, failed = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < ciks.length) {
        const cik = ciks[next++];
        try { await fetchCompany(cik); } catch (e) { failed++; console.error(cik, e.message); if (/refused/.test(e.message)) next = ciks.length; }
        if (next % 50 === 0) console.log(`${next}/${ciks.length}`);
    }
}));
console.log(`done, ${failed} failed (rerun to retry)`);
