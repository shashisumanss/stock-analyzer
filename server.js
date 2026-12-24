import express from 'express';
import compression from 'compression';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { valueCompany, defaultAssumptions } from './valuation.js';
import { rankCategory, PENNY_MAX_PRICE } from './screener.js';
import { registerAccounts, firestoreStore, memoryStore } from './accounts.js';
import YahooFinance from 'yahoo-finance2';
import NodeCache from 'node-cache';

dotenv.config();

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;
// Gemini disabled: const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'], queue: { concurrency: 8 } });

// General cache configuration
const cache = new NodeCache({ stdTTL: 60, checkperiod: 120 }); // 1 min default TTL

app.use(compression());
app.disable('x-powered-by');
app.set('trust proxy', 1); // Cloud Run puts one proxy in front; needed for per-client rate limits

// The app and API share an origin, so cross-origin access is off unless explicitly allowed
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins.length ? allowedOrigins : false }));

app.use('/api', rateLimit({
    windowMs: 60_000,
    limit: Number(process.env.RATE_LIMIT_PER_MINUTE) || 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a minute and try again.' },
}));

// Normalise and validate ticker symbols before any route runs (BRK.B → BRK-B for Yahoo)
app.param('ticker', (req, res, next, raw) => {
    let t = String(raw).trim().toUpperCase();
    if (/^[A-Z]{1,5}\.[AB]$/.test(t)) t = t.replace('.', '-');
    if (!/^[A-Z0-9^][A-Z0-9.\-=^]{0,14}$/.test(t)) return res.status(400).json({ error: 'Invalid ticker symbol' });
    req.params.ticker = t;
    next();
});

// Concurrent requests for the same expensive job share one run
const inflight = new Map();
function once(key, fn) {
    if (!inflight.has(key)) inflight.set(key, fn().finally(() => inflight.delete(key)));
    return inflight.get(key);
}

// Helper for generating consistent responses that mirror the old Python output
function handleAsync(fn) {
    return async (req, res, next) => {
        try {
            await fn(req, res, next);
        } catch (err) {
            const msg = err?.message || 'Unknown error';
            console.error(`${req.method} ${req.path}:`, msg.slice(0, 300));
            if (/not found|No quote found|No fundamentals|No data found/i.test(msg)) {
                return res.status(404).json({ error: `No data found for ${req.params.ticker || 'this request'}` });
            }
            res.status(502).json({ error: 'Market data is temporarily unavailable. Please try again shortly.' });
        }
    };
}

// ─── Financial statements ────────────────────────────────────
// Yahoo stopped filling quoteSummary's statement modules (incomeStatementHistory,
// cashflowStatementHistory, balanceSheetHistory) in Nov 2024. fundamentalsTimeSeries
// is the replacement. Rows come back oldest-first; we return newest-first.
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const firstNum = (...vals) => { for (const v of vals) { const n = num(v); if (n != null) return n; } return null; };

async function fetchTimeSeries(ticker, type, module, yearsBack) {
    const period1 = new Date();
    period1.setFullYear(period1.getFullYear() - yearsBack);
    try {
        const rows = await yahooFinance.fundamentalsTimeSeries(ticker, { period1, type, module }, { validateResult: false });
        return (rows || [])
            .filter(r => r && r.date)
            .sort((a, b) => new Date(b.date) - new Date(a.date));
    } catch (err) {
        console.error(`fundamentalsTimeSeries ${ticker} ${type}/${module}:`, err.message);
        return [];
    }
}

const toIso = (d) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

function mapIncome(r) {
    const totalRevenue = firstNum(r.totalRevenue, r.operatingRevenue);
    const costOfRevenue = num(r.costOfRevenue);
    return {
        endDate: toIso(r.date),
        totalRevenue,
        grossProfit: firstNum(r.grossProfit, totalRevenue != null && costOfRevenue != null ? totalRevenue - costOfRevenue : null),
        operatingIncome: num(r.operatingIncome),
        netIncome: firstNum(r.netIncome, r.netIncomeCommonStockholders, r.netIncomeContinuousOperations),
        ebitda: firstNum(r.EBITDA, r.normalizedEBITDA),
        totalExpenses: num(r.totalExpenses),
        costOfRevenue,
        sga: num(r.sellingGeneralAndAdministration),
        rnd: num(r.researchAndDevelopment),
        eps: null, // filled by addApproxEps
        dilutedNetIncome: num(r.dilutedNIAvailtoComStockholders),
        interestExpense: num(r.interestExpense),
        taxRate: num(r.taxRateForCalcs),
    };
}

function mapCashflow(r) {
    const operatingCashFlow = firstNum(r.operatingCashFlow, r.cashFlowFromContinuingOperatingActivities);
    const capex = num(r.capitalExpenditure);
    return {
        endDate: toIso(r.date),
        operatingCashFlow,
        // Prefer Yahoo's own FCF; only derive it when both parts exist (avoids NaN)
        freeCashFlow: firstNum(r.freeCashFlow, operatingCashFlow != null && capex != null ? operatingCashFlow + capex : null),
        capitalExpenditure: capex,
        endCashPosition: num(r.endCashPosition),
        issuanceOfDebt: num(r.issuanceOfDebt),
        shareRepurchase: num(r.repurchaseOfCapitalStock),
        dividendsPaid: firstNum(r.cashDividendsPaid, r.commonStockDividendPaid),
        sbc: num(r.stockBasedCompensation),
        dAndA: firstNum(r.depreciationAndAmortization, r.depreciationAmortizationDepletion, r.reconciledDepreciation),
    };
}

function mapBalance(r) {
    const cash = firstNum(r.cashAndCashEquivalents, r.cashFinancial);
    const totalDebt = num(r.totalDebt);
    return {
        endDate: toIso(r.date),
        totalAssets: num(r.totalAssets),
        totalLiabilities: num(r.totalLiabilitiesNetMinorityInterest),
        totalEquity: firstNum(r.stockholdersEquity, r.commonStockEquity, r.totalEquityGrossMinorityInterest),
        totalDebt,
        cashAndEquivalents: cash,
        cashAndShortTermInvestments: firstNum(r.cashCashEquivalentsAndShortTermInvestments, cash),
        netDebt: firstNum(r.netDebt, totalDebt != null && cash != null ? totalDebt - cash : null),
        currentAssets: num(r.currentAssets),
        currentLiabilities: num(r.currentLiabilities),
        longTermDebt: num(r.longTermDebt),
        commonEquity: num(r.commonStockEquity),
    };
}

// Yahoo no longer returns reported EPS, so approximate it: diluted net income / average shares.
// Skipped when share counts don't line up (stock splits, multi-class shares, ADRs).
function addApproxEps(incomeRows, annualRows, sharesOut) {
    const shares = new Map(annualRows.map(r => [toIso(r.date), num(r.ordinarySharesNumber)]));
    const ok = (a, b) => a > 0 && b > 0 && a / b < 1.5 && b / a < 1.5;
    let reference = sharesOut;
    for (let i = 0; i < incomeRows.length; i++) {
        const end = shares.get(incomeRows[i].endDate);
        if (!ok(end, reference)) break;
        const begin = incomeRows[i + 1] ? shares.get(incomeRows[i + 1].endDate) : null;
        const avg = ok(begin, end) ? (begin + end) / 2 : end;
        if (incomeRows[i].dilutedNetIncome != null) incomeRows[i].eps = incomeRows[i].dilutedNetIncome / avg;
        reference = end;
    }
}

// A row of module 'all' holds income, balance and cash-flow fields together.
const hasAny = (r, keys) => keys.some(k => num(r[k]) != null);

async function getStatements(ticker, { quarterly = true } = {}) {
    const cacheKey = `statements_${ticker}_${quarterly}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);

    const [annual, quarterlyRows, q] = await Promise.all([
        fetchTimeSeries(ticker, 'annual', 'all', 5),
        quarterly ? fetchTimeSeries(ticker, 'quarterly', 'financials', 2) : Promise.resolve([]),
        yahooFinance.quote(ticker).catch(() => null),
    ]);

    const result = {
        incomeStatement: annual.filter(r => hasAny(r, ['totalRevenue', 'operatingRevenue', 'netIncome'])).slice(0, 4).map(mapIncome),
        quarterlyIncome: quarterlyRows.filter(r => hasAny(r, ['totalRevenue', 'operatingRevenue', 'netIncome'])).slice(0, 5).map(mapIncome),
        cashflowStatement: annual.filter(r => hasAny(r, ['operatingCashFlow', 'freeCashFlow', 'cashFlowFromContinuingOperatingActivities'])).slice(0, 4).map(mapCashflow),
        balanceSheet: annual.filter(r => hasAny(r, ['totalAssets'])).slice(0, 4).map(mapBalance),
    };

    if (q?.marketCap && q?.regularMarketPrice) addApproxEps(result.incomeStatement, annual, q.marketCap / q.regularMarketPrice);

    if (annual.length) cache.set(cacheKey, result, 3600);
    return result;
}

const SECTOR_PEERS = {
    "Technology": ["AAPL", "MSFT", "GOOGL", "META", "NVDA", "AMZN", "CRM", "ADBE", "ORCL", "INTC"],
    "Financial Services": ["JPM", "BAC", "GS", "MS", "WFC", "C", "BLK", "SCHW", "AXP", "USB"],
    "Healthcare": ["JNJ", "UNH", "PFE", "ABBV", "MRK", "TMO", "ABT", "LLY", "BMY", "AMGN"],
    "Consumer Cyclical": ["AMZN", "TSLA", "HD", "NKE", "MCD", "SBUX", "TGT", "LOW", "TJX", "BKNG"],
    "Communication Services": ["GOOGL", "META", "DIS", "NFLX", "CMCSA", "T", "VZ", "TMUS", "CHTR", "SPOT"],
    "Consumer Defensive": ["PG", "KO", "PEP", "WMT", "COST", "CL", "MDLZ", "PM", "MO", "GIS"],
    "Energy": ["XOM", "CVX", "COP", "EOG", "SLB", "MPC", "PSX", "VLO", "OXY", "FANG"],
    "Industrials": ["UNP", "HON", "UPS", "BA", "CAT", "DE", "GE", "MMM", "LMT", "RTX"],
    "Basic Materials": ["LIN", "APD", "SHW", "ECL", "DD", "NEM", "FCX", "NUE", "VMC", "MLM"],
    "Real Estate": ["AMT", "PLD", "CCI", "EQIX", "SPG", "PSA", "O", "WELL", "DLR", "AVB"],
    "Utilities": ["NEE", "DUK", "SO", "D", "AEP", "SRE", "EXC", "XEL", "ED", "WEC"]
};

// Industry groups where sector peers would be misleading (e.g. a bank vs. BlackRock or Visa)
const INDUSTRY_PEERS = [
    { match: /^Banks/, peers: ["JPM", "BAC", "WFC", "C", "USB", "PNC", "TFC", "GS", "MS", "COF"] },
    { match: /^Insurance/, peers: ["CB", "TRV", "PGR", "ALL", "AIG", "MET", "PRU", "AFL", "HIG", "CINF"] },
    { match: /^REIT/, peers: ["PLD", "AMT", "EQIX", "SPG", "PSA", "O", "WELL", "DLR", "VICI", "EXR"] },
    { match: /^Semiconductors/, peers: ["NVDA", "AMD", "AVGO", "QCOM", "TXN", "INTC", "MU", "ADI", "AMAT", "LRCX"] },
    { match: /^Software/, peers: ["MSFT", "ORCL", "CRM", "ADBE", "NOW", "INTU", "PANW", "SNPS", "CDNS", "WDAY"] },
    { match: /^Credit Services/, peers: ["V", "MA", "AXP", "COF", "PYPL", "SYF"] },
    { match: /^Internet Content/, peers: ["GOOGL", "META", "NFLX", "AMZN", "MSFT", "PINS", "SNAP", "RDDT", "SPOT", "BIDU"] },
    { match: /^Consumer Electronics/, peers: ["MSFT", "GOOGL", "META", "AMZN", "NVDA", "SONY", "DELL", "HPQ", "LOGI"] },
    { match: /^Auto Manufacturers/, peers: ["TSLA", "TM", "GM", "F", "STLA", "HMC", "RIVN", "LCID", "LI", "NIO"] },
    { match: /^Beverages/, peers: ["KO", "PEP", "KDP", "MNST", "CELH", "STZ", "DEO", "BF-B"] },
    { match: /^Internet Retail/, peers: ["AMZN", "BABA", "PDD", "MELI", "EBAY", "ETSY", "CHWY", "JD", "CPNG"] },
    { match: /^Oil & Gas/, peers: ["XOM", "CVX", "COP", "EOG", "OXY", "FANG", "DVN", "MPC", "PSX"] },
];

function getPeerSymbols(ticker, sector, industry) {
    const group = INDUSTRY_PEERS.find(g => g.match.test(industry || ''));
    const pool = group ? group.peers : (SECTOR_PEERS[sector] || []);
    return pool.filter(s => s !== ticker);
}

const median = (arr) => { const s = [...arr].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quantile = (arr, q) => { const s = [...arr].sort((a, b) => a - b); const pos = (s.length - 1) * q; const lo = Math.floor(pos); const hi = Math.ceil(pos); return s[lo] + (s[hi] - s[lo]) * (pos - lo); };

// Run async work over a list with a fixed number of requests in flight
// One more try after a short pause, for brief upstream failures
async function withRetry(fn, isFinal = () => false) {
    try { return await fn(); } catch (err) { if (isFinal(err)) throw err; await new Promise(r => setTimeout(r, 800)); return fn(); }
}

// Yahoo rejects the whole request when it lacks one section for a company, so then ask section by section.
// `incomplete` marks a temporary failure, as opposed to data that does not exist.
async function getSummary(ticker, modules) {
    const absent = (err) => /No fundamentals|not found/i.test(err?.message || '');
    const fetchModules = (list) => withRetry(() => yahooFinance.quoteSummary(ticker, { modules: list }), absent);
    try { return await fetchModules(modules); } catch (err) {
        if (!absent(err)) { console.error(`quoteSummary ${ticker}:`, String(err?.message).slice(0, 200)); return { incomplete: true }; }
    }
    const parts = await Promise.allSettled(modules.map(m => fetchModules([m])));
    const found = Object.assign({}, ...parts.map(p => p.value || {}));
    return parts.some(p => p.status === 'rejected' && !absent(p.reason)) ? { ...found, incomplete: true } : found;
}

async function mapPool(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]).catch(() => null); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

// Many companies share the same peers, so keep each peer's statistics rather than fetching them per company
async function getPeerStats(symbol) {
    const key = `peer_stats_${symbol}`;
    if (cache.has(key)) return cache.get(key);
    return once(key, async () => {
        const stats = await yahooFinance.quoteSummary(symbol, { modules: ['defaultKeyStatistics', 'financialData'] });
        cache.set(key, stats, 6 * 3600);
        return stats;
    });
}

// Live peer multiples: median and interquartile range, with outliers removed
async function getPeerMultiples(ticker, sector, industry) {
    const symbols = getPeerSymbols(ticker, sector, industry).slice(0, 10);
    const cacheKey = `peer_multiples_${symbols.join(',')}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    if (!symbols.length) return { source: 'benchmark', peers: [] };

    const quotes = await yahooFinance.quote(symbols, { return: 'array' }).catch(() => []);
    const stats = await mapPool(symbols, 5, getPeerStats);
    const rows = symbols.map((sym, i) => {
        const q = quotes.find(x => x.symbol === sym) || {};
        const ks = stats[i]?.defaultKeyStatistics || {};
        // Yahoo divides USD prices by foreign-currency statements for ADRs, so their EV and book
        // multiples are wrong by the FX rate. Forward P/E is per ADR in USD and stays usable.
        const same = !q.financialCurrency || q.financialCurrency === q.currency;
        return { symbol: q.symbol, forwardPE: q.forwardPE, priceToBook: same ? q.priceToBook : null, evEbitda: same ? ks.enterpriseToEbitda : null, evRevenue: same ? ks.enterpriseToRevenue : null, grossMargin: stats[i]?.financialData?.grossMargins };
    }).filter(r => r.symbol);

    const CAPS = { forwardPE: 80, priceToBook: 30, evEbitda: 50, evRevenue: 30 };
    const result = { source: 'peers', peers: rows.map(r => r.symbol) };
    let usable = 0;
    for (const [key, cap] of Object.entries(CAPS)) {
        const vals = rows.map(r => r[key]).filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < cap);
        if (vals.length >= 3) {
            result[key] = { median: median(vals), p25: quantile(vals, 0.25), p75: quantile(vals, 0.75), n: vals.length };
            usable++;
        }
    }
    const margins = rows.map(r => r.grossMargin).filter(v => typeof v === 'number' && v > 0 && v <= 1);
    if (margins.length >= 3) result.grossMargin = { median: median(margins), n: margins.length };
    if (!usable) result.source = 'benchmark';
    else cache.set(cacheKey, result, 6 * 3600);
    return result;
}

// FX rate to convert financial-statement currency into the trading currency (e.g. TWD → USD for TSM)
async function getFxRate(from, to) {
    if (!from || !to || from === to) return 1;
    const key = `fx_${from}${to}`;
    if (cache.has(key)) return cache.get(key);
    try {
        const q = await yahooFinance.quote(`${from}${to}=X`);
        const rate = typeof q.regularMarketPrice === 'number' && q.regularMarketPrice > 0 ? q.regularMarketPrice : null;
        if (rate) cache.set(key, rate, 3600);
        return rate;
    } catch {
        return null;
    }
}

async function getRiskFreeRate() {
    if (cache.has('risk_free')) return cache.get('risk_free');
    try {
        const q = await yahooFinance.quote('^TNX');
        const rate = typeof q.regularMarketPrice === 'number' && q.regularMarketPrice > 0 ? q.regularMarketPrice / 100 : null;
        if (rate) cache.set('risk_free', rate, 3600);
        return rate;
    } catch {
        return null;
    }
}

// ─── Quote ───────────────────────────────────────────────────
app.get('/api/quote/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const cacheKey = `quote_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const [quoteRaw, extra] = await Promise.all([
        yahooFinance.quote(ticker),
        yahooFinance.quoteSummary(ticker, { modules: ['summaryDetail', 'assetProfile'] }).catch(() => ({})),
    ]);
    if (!quoteRaw || !quoteRaw.symbol) return res.status(404).json({ error: `No quote found for ${ticker}` });
    const sd = extra.summaryDetail || {};

    const quote = {
        symbol: quoteRaw.symbol,
        shortName: quoteRaw.shortName || '',
        longName: quoteRaw.longName || quoteRaw.shortName || '',
        price: quoteRaw.regularMarketPrice,
        previousClose: quoteRaw.regularMarketPreviousClose,
        change: quoteRaw.regularMarketChange,
        changePercent: quoteRaw.regularMarketChangePercent,
        open: quoteRaw.regularMarketOpen,
        dayHigh: quoteRaw.regularMarketDayHigh,
        dayLow: quoteRaw.regularMarketDayLow,
        volume: quoteRaw.regularMarketVolume,
        avgVolume: quoteRaw.averageDailyVolume3Month,
        marketCap: quoteRaw.marketCap,
        fiftyTwoWeekHigh: quoteRaw.fiftyTwoWeekHigh,
        fiftyTwoWeekLow: quoteRaw.fiftyTwoWeekLow,
        trailingPE: quoteRaw.trailingPE,
        forwardPE: quoteRaw.forwardPE,
        eps: quoteRaw.epsTrailingTwelveMonths,
        forwardEps: quoteRaw.epsForward,
        dividendYield: sd.dividendYield ?? null,
        dividendRate: quoteRaw.trailingAnnualDividendRate,
        exchange: quoteRaw.fullExchangeName || quoteRaw.exchange || '',
        currency: quoteRaw.currency || 'USD',
        quoteType: quoteRaw.quoteType,
        // Not meaningful for ADRs: Yahoo mixes the USD price with foreign-currency book value
        priceToBook: !quoteRaw.financialCurrency || (quoteRaw.financialCurrency === quoteRaw.currency && quoteRaw.priceToBook > 0.02) ? quoteRaw.priceToBook : null,
        bookValue: quoteRaw.bookValue,
        fiftyDayAverage: quoteRaw.fiftyDayAverage,
        twoHundredDayAverage: quoteRaw.twoHundredDayAverage,
        beta: sd.beta,
        sector: extra.assetProfile?.sector || '',
        industry: extra.assetProfile?.industry || ''
    };

    cache.set(cacheKey, quote, 60); // 1 minute
    res.json(quote);
}));

// ─── Financials ──────────────────────────────────────────────
app.get('/api/financials/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const cacheKey = `financials_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const modules = ['financialData', 'defaultKeyStatistics', 'summaryDetail'];
    const [data, statements] = await Promise.all([
        yahooFinance.quoteSummary(ticker, { modules }),
        getStatements(ticker),
    ]);

    // Fallback logic mapping Yahoo Finance Node JS object structure back to Python expectation structure
    const financialData = data.financialData || {};
    const defaultKeyStatistics = data.defaultKeyStatistics || {};
    const summaryDetail = data.summaryDetail || {};

    const mapped = {
        financialData: {
            totalRevenue: financialData.totalRevenue,
            revenueGrowth: financialData.revenueGrowth,
            grossProfits: financialData.grossProfits,
            profitMargins: financialData.profitMargins,
            operatingMargins: financialData.operatingMargins,
            grossMargins: financialData.grossMargins,
            ebitda: financialData.ebitda,
            ebitdaMargins: financialData.ebitdaMargins,
            freeCashflow: financialData.freeCashflow,
            operatingCashflow: financialData.operatingCashflow,
            earningsGrowth: financialData.earningsGrowth,
            totalCash: financialData.totalCash,
            totalCashPerShare: financialData.totalCashPerShare,
            totalDebt: financialData.totalDebt,
            debtToEquity: financialData.debtToEquity,
            currentRatio: financialData.currentRatio,
            quickRatio: financialData.quickRatio,
            returnOnEquity: financialData.returnOnEquity,
            returnOnAssets: financialData.returnOnAssets,
            revenuePerShare: financialData.revenuePerShare,
            financialCurrency: financialData.financialCurrency || null
        },
        defaultKeyStatistics: {
            enterpriseValue: defaultKeyStatistics.enterpriseValue,
            enterpriseToRevenue: defaultKeyStatistics.enterpriseToRevenue,
            enterpriseToEbitda: defaultKeyStatistics.enterpriseToEbitda,
            pegRatio: defaultKeyStatistics.pegRatio,
            priceToSalesTrailing12Months: defaultKeyStatistics.priceToSalesTrailing12Months,
            sharesOutstanding: defaultKeyStatistics.sharesOutstanding
        },
        summaryDetail: {
            trailingPE: summaryDetail.trailingPE,
            forwardPE: summaryDetail.forwardPE,
            priceToBook: summaryDetail.priceToBook,
            dividendYield: summaryDetail.dividendYield,
            payoutRatio: summaryDetail.payoutRatio
        },
        ...statements
    };

    cache.set(cacheKey, mapped, 3600); // 1 hour
    res.json(mapped);
}));

// ─── Fair Value ──────────────────────────────────────────────
// Gathers everything the valuation engine needs. The client receives the inputs and the
// default assumptions too, so it can re-run the same engine when the user edits them.
async function buildValuationInputs(ticker) {
    const modules = ['financialData', 'defaultKeyStatistics', 'summaryDetail', 'assetProfile', 'earningsTrend'];
    const [q, data, statements, riskFreeRate] = await Promise.all([
        yahooFinance.quote(ticker),
        getSummary(ticker, modules),
        getStatements(ticker, { quarterly: false }),
        getRiskFreeRate(),
    ]);
    if (!q || !q.symbol) throw new Error(`No quote found for ${ticker}`);

    const fd = data.financialData || {};
    const ks = data.defaultKeyStatistics || {};
    const sd = data.summaryDetail || {};
    const sector = data.assetProfile?.sector || '';
    const industry = data.assetProfile?.industry || '';
    const price = num(q.regularMarketPrice);
    const marketCap = num(q.marketCap);

    // Market cap / price counts every share class (quote.sharesOutstanding can cover one class only)
    const sharesOut = marketCap && price ? marketCap / price : firstNum(ks.impliedSharesOutstanding, q.sharesOutstanding);

    // Pair revenue and FCF by fiscal year so margins use matching periods
    const income = statements.incomeStatement;
    const cashflow = statements.cashflowStatement;
    const cfByDate = new Map(cashflow.map(c => [c.endDate, c]));
    const paired = income.filter(i => cfByDate.has(i.endDate));

    const trendNextYear = (data.earningsTrend?.trend || []).find(t => t.period === '+1y');

    // Statements are in the reporting currency; price, EPS and dividends are in the trading currency
    const tradingCurrency = q.currency || 'USD';
    const reportingCurrency = fd.financialCurrency || q.financialCurrency || tradingCurrency;
    const fx = await getFxRate(reportingCurrency, tradingCurrency);
    if (fx == null) throw new Error(`No FX rate for ${reportingCurrency}/${tradingCurrency}`);
    const cv = (v) => (typeof v === 'number' && Number.isFinite(v) ? v * fx : null);
    const equity = statements.balanceSheet[0]?.totalEquity ?? null;
    // Quote bookValue is unreliable for ADRs, so derive book value per share from the balance sheet then,
    // or when it disagrees badly (BRK-B is quoted with the Class A book value).
    const derivedBvps = equity != null && sharesOut ? cv(equity) / sharesOut : null;
    const quoteBvps = reportingCurrency === tradingCurrency ? num(q.bookValue) : null;
    const quoteOk = quoteBvps != null && (derivedBvps == null || (derivedBvps > 0 && quoteBvps / derivedBvps > 0.5 && quoteBvps / derivedBvps < 2));
    const bvps = quoteOk ? quoteBvps : derivedBvps;
    const peerMultiples = q.quoteType === 'EQUITY' ? await getPeerMultiples(ticker, sector, industry) : { source: 'benchmark', peers: [] };

    return {
        incomplete: Boolean(data.incomplete),
        symbol: q.symbol,
        name: q.longName || q.shortName || q.symbol,
        quoteType: q.quoteType,
        currency: q.currency || 'USD',
        sector,
        industry,
        price,
        marketCap,
        sharesOut,
        beta: num(sd.beta),
        reportingCurrency,
        fxRate: fx,
        revenue: cv(firstNum(fd.totalRevenue, income[0]?.totalRevenue)),
        revenueHistory: paired.map(i => cv(i.totalRevenue)),
        fcfHistory: paired.map(i => cv(cfByDate.get(i.endDate).freeCashFlow)),
        grossMargin: firstNum(fd.grossMargins, income[0]?.grossProfit != null && income[0]?.totalRevenue > 0 ? income[0].grossProfit / income[0].totalRevenue : null),
        ebitda: cv(firstNum(fd.ebitda, income[0]?.ebitda)),
        netIncome: cv(income[0]?.netIncome),
        interestExpense: cv(income[0]?.interestExpense),
        taxRate: income[0]?.taxRate ?? null,
        sbc: cv(cashflow[0]?.sbc),
        dAndA: cv(cashflow[0]?.dAndA),
        // Yahoo sometimes leaves these out of the summary; without the balance sheet they would count as zero
        totalDebt: cv(firstNum(fd.totalDebt, statements.balanceSheet[0]?.totalDebt)),
        totalCash: cv(firstNum(fd.totalCash, statements.balanceSheet[0]?.cashAndShortTermInvestments, statements.balanceSheet[0]?.cashAndEquivalents)),
        epsTTM: num(q.epsTrailingTwelveMonths),
        epsForward: num(q.epsForward),
        bvps,
        roe: num(fd.returnOnEquity),
        dividendPerShare: firstNum(sd.dividendRate, q.trailingAnnualDividendRate),
        payoutRatio: num(sd.payoutRatio),
        consensusRevenueGrowth: num(trendNextYear?.revenueEstimate?.growth),
        consensusEpsGrowth: num(trendNextYear?.growth),
        riskFreeRate,
        peerMultiples,
        analystTargets: {
            low: num(fd.targetLowPrice),
            mean: num(fd.targetMeanPrice),
            median: num(fd.targetMedianPrice),
            high: num(fd.targetHighPrice),
            count: num(fd.numberOfAnalystOpinions),
        },
        fiftyTwoWeekLow: num(q.fiftyTwoWeekLow),
        fiftyTwoWeekHigh: num(q.fiftyTwoWeekHigh),
    };
}

async function getFairValue(ticker) {
    const cacheKey = `fairvalue_${ticker}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    return once(cacheKey, () => computeFairValue(ticker, cacheKey));
}

async function computeFairValue(ticker, cacheKey) {
    const inputs = await buildValuationInputs(ticker);
    const assumptions = inputs.quoteType === 'EQUITY' ? defaultAssumptions(inputs) : null;
    const result = valueCompany(inputs, assumptions);
    const payload = { inputs, assumptions, result };
    cache.set(cacheKey, payload, inputs.incomplete ? 60 : 3600); // try again soon if data was missing
    return payload;
}

app.get('/api/fair-value/:ticker', handleAsync(async (req, res) => {
    res.json(await getFairValue(req.params.ticker.toUpperCase()));
}));

// ─── Price History ───────────────────────────────────────────
app.get('/api/history/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const RANGE_MONTHS = { '1mo': 1, '3mo': 3, '6mo': 6, '1y': 12, '2y': 24, '5y': 60, max: 240 };
    const range = req.query.range === '5d' || RANGE_MONTHS[req.query.range] ? req.query.range : '1y';
    const intraday = range === '5d';
    const interval = intraday ? '15m' : ['1d', '1wk', '1mo'].includes(req.query.interval) ? req.query.interval : '1d';

    const cacheKey = `history_${ticker}_${range}_${interval}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const period1 = new Date();
    if (intraday) period1.setDate(period1.getDate() - 7);
    else period1.setMonth(period1.getMonth() - RANGE_MONTHS[range]);

    const chart = await yahooFinance.chart(ticker, { period1, interval });
    const r2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(v < 1 ? 4 : 2)) : null);
    const mapped = (chart.quotes || []).filter(row => typeof row.close === 'number').map(row => ({
        time: intraday ? row.date.toISOString() : row.date.toISOString().split('T')[0],
        open: r2(row.open),
        high: r2(row.high),
        low: r2(row.low),
        close: r2(row.close),
        volume: row.volume || 0
    }));

    cache.set(cacheKey, mapped, intraday ? 300 : 3600);
    res.json(mapped);
}));

// ─── News ──────────────────────────────────────────────────────
app.get('/api/news/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker;
    const cacheKey = `news_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    // Yahoo's search payload no longer matches the library's strict schema, so skip validation
    const raw = await yahooFinance.search(ticker, { newsCount: 8 }, { validateResult: false });
    const news = (raw.news || []).filter(n => n.title && /^https?:\/\//.test(n.link || '')).map(n => ({
        title: n.title,
        publisher: n.publisher || '',
        link: n.link,
        publishedAt: n.providerPublishTime ? new Date(n.providerPublishTime).toISOString() : null,
        uuid: n.uuid || n.link,
    }));
    cache.set(cacheKey, news, 900); // 15 minutes
    res.json(news);
}));

// ─── Analyst Ratings & Forecasts ─────────────────────────────
app.get('/api/analyst/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const cacheKey = `analyst_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const modules = ['financialData', 'recommendationTrend', 'earningsHistory', 'earningsTrend'];
    // Funds have no analyst data: that is an empty result, not an error
    const data = await yahooFinance.quoteSummary(ticker, { modules }).catch(err => {
        if (/No fundamentals|No data found/i.test(err.message)) return {};
        throw err;
    });
    const fd = data.financialData || {};

    const result = {
        recommendationKey: fd.recommendationKey || '',
        recommendationMean: fd.recommendationMean,
        targetHighPrice: fd.targetHighPrice,
        targetLowPrice: fd.targetLowPrice,
        targetMeanPrice: fd.targetMeanPrice,
        targetMedianPrice: fd.targetMedianPrice,
        numberOfAnalystOpinions: fd.numberOfAnalystOpinions,
        recommendations: (data.recommendationTrend?.trend || []).map(r => ({
            period: r.period,
            strongBuy: r.strongBuy || 0,
            buy: r.buy || 0,
            hold: r.hold || 0,
            sell: r.sell || 0,
            strongSell: r.strongSell || 0
        })),
        epsHistory: [],
        revenueHistory: []
    };

    // Annual actuals from reported statements, then consensus for the current and next fiscal year.
    // (Quarterly EPS must not be mixed with annual estimates on one chart.)
    const [statements, q] = await Promise.all([
        getStatements(ticker, { quarterly: false }),
        yahooFinance.quote(ticker).catch(() => ({})),
    ]);
    const tradingCurrency = q.currency || 'USD';
    const reportingCurrency = fd.financialCurrency || tradingCurrency;
    result.revenueCurrency = reportingCurrency;
    result.epsCurrency = tradingCurrency;

    const actual = [...statements.incomeStatement].reverse(); // oldest first
    const lastFy = actual.length ? new Date(actual[actual.length - 1].endDate).getFullYear() : null;
    for (const row of actual) {
        const fy = `FY${new Date(row.endDate).getFullYear()}`;
        if (row.totalRevenue != null) result.revenueHistory.push({ year: fy, value: row.totalRevenue, type: 'actual' });
        // Per ordinary share in the reporting currency, so skip it for ADRs
        if (row.eps != null && reportingCurrency === tradingCurrency) result.epsHistory.push({ year: fy, value: row.eps, type: 'actual' });
    }
    for (const t of data.earningsTrend?.trend || []) {
        if (t.period !== '0y' && t.period !== '+1y') continue;
        const endYear = t.endDate ? new Date(t.endDate).getFullYear() : null;
        if (endYear != null && lastFy != null && endYear <= lastFy) continue; // already reported
        const label = endYear != null ? `FY${endYear}E` : (t.period === '0y' ? 'Current FY' : 'Next FY');
        if (t.revenueEstimate?.avg != null) result.revenueHistory.push({ year: label, value: t.revenueEstimate.avg, type: 'estimate' });
        if (t.earningsEstimate?.avg != null) result.epsHistory.push({ year: label, value: t.earningsEstimate.avg, type: 'estimate' });
    }

    cache.set(cacheKey, result, 86400); // 24 hours
    res.json(result);
}));

// ─── Peer Comparison ─────────────────────────────────────────
app.get('/api/peers/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const cacheKey = `peers_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const data = await yahooFinance.quoteSummary(ticker, { modules: ['assetProfile'] });
    const sector = data.assetProfile?.sector || '';
    const industry = data.assetProfile?.industry || '';


    const peerSymbols = getPeerSymbols(ticker, sector, industry).slice(0, 6);

    if (peerSymbols.length === 0) {
        return res.json({ sector, industry, peers: [] });
    }

    const rows = await mapPool(peerSymbols, 3, async (sym) => {
        const [pq, ps] = await Promise.all([
            yahooFinance.quote(sym),
            yahooFinance.quoteSummary(sym, { modules: ['financialData', 'summaryDetail'] }),
        ]);
        if (!pq?.symbol) return null;
        const pf = ps.financialData || {};
        const same = !pq.financialCurrency || pq.financialCurrency === pq.currency;
        return {
            symbol: pq.symbol,
            name: pq.shortName || sym,
            currency: pq.currency || 'USD',
            price: pq.regularMarketPrice,
            marketCap: pq.marketCap,
            trailingPE: pq.trailingPE,
            forwardPE: pq.forwardPE,
            priceToBook: same ? pq.priceToBook : null,
            dividendYield: ps.summaryDetail?.dividendYield ?? null,
            revenueGrowth: pf.revenueGrowth,
            profitMargins: pf.profitMargins,
            returnOnEquity: pf.returnOnEquity,
            beta: ps.summaryDetail?.beta ?? null,
        };
    });
    const peers = rows.filter(Boolean);

    const result = { sector, industry, peers };
    if (peers.length) cache.set(cacheKey, result, 6 * 3600); // 24 hours
    res.json(result);
}));

// ─── AI Analysis (Rule-Based) ─────────────
app.get('/api/ai-analysis/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const cacheKey = `ai_analysis_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const [quoteRaw, data, fv] = await Promise.all([
        yahooFinance.quote(ticker),
        yahooFinance.quoteSummary(ticker, { modules: ['financialData', 'summaryDetail'] }).catch(() => ({})),
        getFairValue(ticker).catch(() => null),
    ]);
    if (!quoteRaw?.symbol) throw new Error(`No quote found for ${ticker}`);

    const quote = {
        symbol: quoteRaw.symbol || ticker,
        shortName: quoteRaw.shortName || '',
        longName: quoteRaw.longName || quoteRaw.shortName || '',
        price: quoteRaw.regularMarketPrice,
        previousClose: quoteRaw.regularMarketPreviousClose,
        change: quoteRaw.regularMarketChange,
        changePercent: quoteRaw.regularMarketChangePercent,
        marketCap: quoteRaw.marketCap,
        trailingPE: quoteRaw.trailingPE,
        forwardPE: quoteRaw.forwardPE,
        dividendRate: data.summaryDetail?.dividendRate,
        beta: data.summaryDetail?.beta,
        currency: quoteRaw.currency || 'USD'
    };

    const fd = convertMoney(data.financialData || {}, fv?.inputs?.fxRate, FD_MONEY);

    // Always generate rule-based analysis
    const analysis = generateAnalysis(quote, fd, fv);

    // Gemini enhancement is disabled. Uncomment this block and GEMINI_MODEL above to restore it.
    // const apiKey = process.env.GEMINI_API_KEY;
    // if (apiKey && apiKey !== 'your_api_key_here') {
    //     try {
    //         const { GoogleGenerativeAI } = await import('@google/generative-ai');
    //         const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: GEMINI_MODEL });
    //         const prompt = `Stock: ${quote.symbol} ($${quote.price}), P/E: ${quote.trailingPE?.toFixed(1) || 'N/A'}, Margins: ${fd.profitMargins ? (fd.profitMargins * 100).toFixed(1) + '%' : 'N/A'}, Growth: ${fd.revenueGrowth ? (fd.revenueGrowth * 100).toFixed(1) + '%' : 'N/A'}. Summarise these fundamentals in 2 sentences. Use only these figures; no price target or recommendation. JSON only: {"summary":"..."}`;
    //         const result = await model.generateContent(prompt);
    //         const text = result.response.text();
    //         const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    //         if (parsed.summary) analysis.summary = parsed.summary;
    //     } catch (e) { console.warn('Gemini summary skipped:', e.message); }
    // }

    const result = { available: true, analysis };
    if (fv) cache.set(cacheKey, result, 3600); // 1 hour
    res.json(result);
}));

// ─── Deep Research (Rule-based) ────────────
function fmtB(n, sym = '$') {
    if (typeof n !== 'number' || !Number.isFinite(n)) return 'N/A';
    const a = Math.abs(n), sign = n < 0 ? '-' : '';
    if (a >= 1e12) return `${sign}${sym}${(a / 1e12).toFixed(2)}T`;
    if (a >= 1e9) return `${sign}${sym}${(a / 1e9).toFixed(1)}B`;
    if (a >= 1e6) return `${sign}${sym}${(a / 1e6).toFixed(0)}M`;
    return `${sign}${sym}${Math.round(a).toLocaleString('en-US')}`;
}
function fmtPct(n) { if (n == null || isNaN(n)) return 'N/A'; return `${(n * 100).toFixed(1)}%`; }
function fin(v) { return typeof v === 'number' && Number.isFinite(v); }

const fmtMoneyShort = fmtB;

function generateDeepResearch(quote, fd, incomeAnnual, balanceSheet, cashflow, peersData, statements = {}, fv = null) {
    const fvr = fv?.result?.applicable ? fv.result : null;
    const fvi = fv?.inputs || {};
    const sym$ = currencySign(quote.currency);
    const fmtB = (n) => fmtMoneyShort(n, sym$);
    const money = (v) => (fin(v) ? `${sym$}${v.toFixed(2)}` : 'N/A');
    const name = quote.longName || quote.shortName || quote.symbol;
    const price = quote.price || 0;
    const mcap = quote.marketCap || 0;
    const sector = quote.sector || 'Unknown';
    const industry = quote.industry || 'Unknown';
    const peers = peersData?.peers || [];

    let totalScore = 0, scoreCount = 0;
    const addScore = (s) => { totalScore += s; scoreCount++; };

    // Profitability
    const gm = fin(fd.grossMargins) ? fd.grossMargins : null;
    const om = fin(fd.operatingMargins) ? fd.operatingMargins : null;
    const nm = fin(fd.profitMargins) ? fd.profitMargins : null;
    const revGrowth = fin(fd.revenueGrowth) ? fd.revenueGrowth : null;
    const roe = fin(fd.returnOnEquity) ? fd.returnOnEquity : null;

    // Multi-year direction from reported statements (±1 point counts as stable)
    const marginTrend = (field) => {
        const m = (statements.incomeStatement || []).map(r => (fin(r[field]) && r.totalRevenue > 0 ? r[field] / r.totalRevenue : null)).filter(fin);
        if (m.length < 2) return 'N/A';
        const d = m[0] - m[m.length - 1];
        return d > 0.01 ? 'Expanding' : d < -0.01 ? 'Contracting' : 'Stable';
    };

    function analyzeMargin(val, label, highT, midT, field) {
        if (val == null) return { current: 'N/A', fiveYearTrend: 'N/A', analysis: `${label} data not available.` };
        const pct = (val * 100).toFixed(1) + '%';
        const trend = marginTrend(field);
        let analysis;
        if (val > highT) { analysis = `${label} of ${pct} indicates strong pricing power and operational efficiency.`; addScore(8); }
        else if (val > midT) { analysis = `${label} of ${pct} is in line with industry standards.`; addScore(6); }
        else { analysis = `${label} of ${pct} suggests competitive pressures or high cost structure.`; addScore(4); }
        return { current: pct, fiveYearTrend: trend, analysis };
    }

    const profitability = {
        grossMargin: analyzeMargin(gm, 'Gross margin', 0.5, 0.3, 'grossProfit'),
        operatingMargin: analyzeMargin(om, 'Operating margin', 0.25, 0.12, 'operatingIncome'),
        netMargin: analyzeMargin(nm, 'Net margin', 0.2, 0.08, 'netIncome'),
    };

    // Balance Sheet
    const de = fin(fd.debtToEquity) ? fd.debtToEquity : null;
    const cr = fin(fd.currentRatio) ? fd.currentRatio : null;
    const totalDebt = fin(fd.totalDebt) ? fd.totalDebt : 0;
    const totalCash = fin(fd.totalCash) ? fd.totalCash : 0;
    const netDebt = totalDebt - totalCash;

    let bsGrade = 'B', bsA = [];
    if (de != null) {
        if (de < 30) { bsGrade = 'A+'; addScore(9); bsA.push(`Conservative leverage with D/E of ${de.toFixed(1)}%.`); }
        else if (de < 80) { bsGrade = 'A'; addScore(7); bsA.push(`Moderate leverage with D/E of ${de.toFixed(1)}%.`); }
        else if (de < 150) { bsGrade = 'B+'; addScore(5); bsA.push(`Elevated leverage with D/E of ${de.toFixed(1)}%, manageable but bears monitoring.`); }
        else { bsGrade = 'C'; addScore(3); bsA.push(`High leverage with D/E of ${de.toFixed(1)}% — significant balance sheet risk.`); }
    }
    if (cr != null) { bsA.push(cr > 2 ? `Strong liquidity with current ratio of ${cr.toFixed(2)}.` : cr > 1 ? `Adequate liquidity with current ratio of ${cr.toFixed(2)}.` : `Tight liquidity with current ratio of ${cr.toFixed(2)}.`); }
    if (netDebt < 0) bsA.push(`Net cash position of ${fmtB(Math.abs(netDebt))} provides financial flexibility.`);
    else if (netDebt > 0) bsA.push(`Net debt of ${fmtB(netDebt)} requires ongoing debt service.`);

    const balanceSheetHealth = { debtToEquity: de != null ? de.toFixed(1) + '%' : 'N/A', currentRatio: cr != null ? cr.toFixed(2) : 'N/A', cashPosition: fmtB(totalCash), totalDebt: fmtB(totalDebt), netDebtPosition: netDebt < 0 ? `Net Cash: ${fmtB(Math.abs(netDebt))}` : `Net Debt: ${fmtB(netDebt)}`, assessment: bsA.join(' ') || 'Insufficient data.', grade: bsGrade };

    // FCF
    const fcf = fin(fd.freeCashflow) ? fd.freeCashflow : null;
    const fcfYield = fcf && mcap ? fcf / mcap : null;
    let fcfGrowthDesc = 'N/A';
    if (fcf != null && cashflow.length >= 2 && cashflow[0].freeCashflow && cashflow[1].freeCashflow) {
        fcfGrowthDesc = fmtPct((cashflow[0].freeCashflow - cashflow[1].freeCashflow) / Math.abs(cashflow[1].freeCashflow));
    }
    if (fcfYield != null) { addScore(fcfYield > 0.05 ? 8 : fcfYield > 0.02 ? 6 : 4); }

    // Capital allocation from the latest reported cash flow statement
    const lastCf = (statements.cashflowStatement || [])[0] || {};
    const lastInc = (statements.incomeStatement || [])[0] || {};
    const capParts = [];
    if (fin(lastCf.shareRepurchase) && lastCf.shareRepurchase < 0) capParts.push(`repurchased ${fmtB(-lastCf.shareRepurchase)} of stock`);
    if (fin(lastCf.dividendsPaid) && lastCf.dividendsPaid < 0) capParts.push(`paid ${fmtB(-lastCf.dividendsPaid)} in dividends`);
    if (fin(lastCf.capitalExpenditure) && lastCf.capitalExpenditure < 0) capParts.push(`invested ${fmtB(-lastCf.capitalExpenditure)} in capital expenditure`);
    if (fin(lastInc.rnd) && lastInc.rnd > 0) capParts.push(`spent ${fmtB(lastInc.rnd)} on R&D`);
    const fyLabel = lastCf.endDate ? `In fiscal ${new Date(lastCf.endDate).getFullYear()}` : 'In the latest fiscal year';
    const capitalAllocation = capParts.length ? `${fyLabel} the company ${capParts.join(', ')}.` : 'Capital allocation data not reported.';

    const freeCashFlow = { fcf: fmtB(fcf), fcfYield: fcfYield != null ? fmtPct(fcfYield) : 'N/A', fcfGrowth: fcfGrowthDesc, capitalAllocation };

    // Competitive Advantages
    const ppScore = gm != null ? (gm > 0.6 ? 9 : gm > 0.4 ? 7 : gm > 0.25 ? 5 : 3) : 5;
    const brandScore = mcap > 500e9 ? 9 : mcap > 100e9 ? 7 : mcap > 10e9 ? 5 : 3;
    const highSw = ['Technology', 'Financial Services', 'Healthcare'];
    const switchScore = highSw.includes(sector) ? 7 : 4;
    const netSectors = ['Communication Services', 'Technology', 'Financial Services'];
    const netEffScore = netSectors.includes(sector) ? 6 : 3;
    const costScore = om != null ? (om > 0.3 ? 8 : om > 0.15 ? 6 : 4) : 5;

    const factors = [
        { name: 'Pricing Power', score: ppScore, explanation: gm != null ? `Gross margin of ${fmtPct(gm)} ${ppScore >= 7 ? 'indicates strong pricing power' : 'suggests limited pricing power'}.` : 'Insufficient data.' },
        { name: 'Brand Strength', score: brandScore, explanation: `${fmtB(mcap)} market cap ${brandScore >= 7 ? 'reflects strong brand recognition' : 'suggests developing brand presence'}.` },
        { name: 'Switching Costs', score: switchScore, explanation: `${sector} sector ${switchScore >= 6 ? 'typically benefits from high' : 'generally has moderate'} switching costs.` },
        { name: 'Network Effects', score: netEffScore, explanation: netSectors.includes(sector) ? 'Operates where network effects can drive value.' : 'Limited network effect advantages in this sector.' },
        { name: 'Cost Advantages', score: costScore, explanation: om != null ? `Operating margin of ${fmtPct(om)} ${costScore >= 6 ? 'demonstrates cost efficiency' : 'indicates room for improvement'}.` : 'Insufficient data.' },
    ];
    const moatScore = Math.round(factors.reduce((s, f) => s + f.score, 0) / factors.length);
    addScore(moatScore);

    // Management Quality
    let mgmtScore = 5, mgmtStr = [], mgmtCon = [];
    if (roe != null) { if (roe > 0.25) { mgmtScore += 2; mgmtStr.push(`Exceptional ROE of ${fmtPct(roe)}`); } else if (roe > 0.15) { mgmtScore += 1; mgmtStr.push(`Solid ROE of ${fmtPct(roe)}`); } else if (roe < 0.05) { mgmtScore -= 1; mgmtCon.push(`Low ROE of ${fmtPct(roe)}`); } }
    if (revGrowth != null && revGrowth > 0.1) { mgmtScore++; mgmtStr.push(`Revenue growth of ${fmtPct(revGrowth)}`); }
    if (de != null && de < 50) mgmtStr.push('Conservative balance sheet'); else if (de != null && de > 200) mgmtCon.push('Aggressive leverage');
    if (quote.dividendRate > 0) mgmtStr.push('Commitment to dividends');
    mgmtScore = Math.max(1, Math.min(10, mgmtScore));
    addScore(mgmtScore);

    const managementQuality = { capitalAllocationScore: String(mgmtScore), assessment: `Management ${mgmtScore >= 7 ? 'demonstrates strong' : mgmtScore >= 5 ? 'shows adequate' : 'needs to improve'} capital allocation. ${roe != null ? `ROE of ${fmtPct(roe)} ${roe > 0.15 ? 'exceeds' : 'falls below'} the 15% benchmark.` : ''} ${mcap > 100e9 ? 'Large-cap status suggests institutional-quality governance.' : 'Company size warrants governance monitoring.'}`, keyStrengths: mgmtStr.length > 0 ? mgmtStr.slice(0, 3) : ['Insufficient data'], concerns: mgmtCon.length > 0 ? mgmtCon.slice(0, 2) : ['No major concerns identified'] };

    // Valuation
    // Current multiples vs. live peer medians and interquartile ranges
    const pe = fin(quote.trailingPE) ? quote.trailingPE : null;
    const pm = fvi.peerMultiples || {};
    const ev = fin(fvi.marketCap) ? fvi.marketCap + (fvi.totalDebt || 0) - (fvi.totalCash || 0) : null;
    const ratio = (n, d) => (fin(n) && fin(d) && d > 0 ? n / d : null);
    const fx = (v) => (fin(v) ? `${v.toFixed(1)}×` : 'N/A');
    const valRows = [
        ['Forward P/E', 'forwardPE', ratio(price, fvi.epsForward)],
        ['EV/EBITDA', 'evEbitda', ratio(ev, fvi.ebitda)],
        ['EV/Sales', 'evRevenue', ratio(ev, fvi.revenue)],
        ['P/B', 'priceToBook', ratio(price, fvi.bvps)],
    ];
    const valMetrics = valRows.map(([label, key, cur]) => {
        const peer = pm[key];
        let v = 'N/A';
        if (fin(cur) && peer) v = cur < peer.p25 ? 'Cheap' : cur > peer.p75 ? 'Expensive' : 'Fair';
        return { name: label, current: fx(cur), peerMedian: fx(peer?.median), peerRange: peer ? `${fx(peer.p25)}–${fx(peer.p75)}` : 'N/A', verdict: v };
    }).filter(m => m.current !== 'N/A' || m.peerMedian !== 'N/A');
    const cheapCnt = valMetrics.filter(m => m.verdict === 'Cheap').length;
    const expCnt = valMetrics.filter(m => m.verdict === 'Expensive').length;
    const peerNote = pm.peers?.length ? ` Peer set: ${pm.peers.join(', ')}.` : '';
    let valA;
    if (cheapCnt >= 2) { valA = `${name} trades below the peer interquartile range on ${cheapCnt} of ${valMetrics.length} multiples.${peerNote}`; addScore(8); }
    else if (expCnt >= 2) { valA = `${name} trades above the peer interquartile range on ${expCnt} of ${valMetrics.length} multiples.${peerNote}`; addScore(4); }
    else { valA = `${name} trades within the peer range on most multiples.${peerNote}`; addScore(6); }

    // Business Model
    const overview = `${name} operates in the ${industry} space within the ${sector} sector, generating approximately ${fmtB(fd.totalRevenue)} in annual revenue${quote.fullTimeEmployees ? ` with ~${quote.fullTimeEmployees.toLocaleString()} employees` : ''}.\n\n${gm != null && gm > 0.5 ? 'The business model benefits from high gross margins, suggesting a differentiated product or service with significant value-add.' : gm != null ? 'The company operates a competitive business requiring ongoing investment to maintain position.' : ''} ${om != null && om > 0.2 ? 'Strong operating leverage converts a meaningful portion of revenue into operating profit.' : ''}\n\n${revGrowth != null ? (revGrowth > 0.1 ? `Revenue growing at ${fmtPct(revGrowth)} indicates the company is in a growth phase, benefiting from secular tailwinds.` : revGrowth > 0 ? `Revenue growth of ${fmtPct(revGrowth)} indicates a mature business with steady demand.` : `Revenue contraction of ${fmtPct(revGrowth)} signals potential headwinds.`) : ''}`;

    const keyInsight = mcap > 500e9 ? `${name}'s massive ${fmtB(mcap)} market cap creates scale advantages but sets a high bar for future growth.` : revGrowth != null && revGrowth > 0.15 ? `${fmtPct(revGrowth)} revenue growth with ${gm != null ? fmtPct(gm) + ' margins' : 'solid profitability'} signals a growth-with-profitability sweet spot.` : `${name} presents ${moatScore >= 7 ? 'a durable competitive position' : 'a business requiring continued execution'} with ${bsGrade <= 'B' ? 'solid' : 'manageable'} fundamentals.`;

    // Reported revenue by fiscal year (segment splits are not available from the data source)
    const incomeRows = (statements.incomeStatement || []).slice(0, 4);
    const revenueStreams = incomeRows.map((row, i) => {
        const prev = incomeRows[i + 1];
        const growth = fin(row.totalRevenue) && fin(prev?.totalRevenue) && prev.totalRevenue > 0 ? row.totalRevenue / prev.totalRevenue - 1 : null;
        const gmY = fin(row.grossProfit) && row.totalRevenue > 0 ? row.grossProfit / row.totalRevenue : null;
        const omY = fin(row.operatingIncome) && row.totalRevenue > 0 ? row.operatingIncome / row.totalRevenue : null;
        const parts = [gmY != null ? `Gross margin ${fmtPct(gmY)}` : null, omY != null ? `operating margin ${fmtPct(omY)}` : null, fin(row.netIncome) ? `net income ${fmtB(row.netIncome)}` : null].filter(Boolean);
        return { segment: row.endDate ? `FY${new Date(row.endDate).getFullYear()}` : `Year ${i + 1}`, contribution: fmtB(row.totalRevenue), growth: growth != null ? `${growth >= 0 ? '+' : ''}${fmtPct(growth)}` : 'N/A', outlook: parts.join(', ') || 'Margin data not reported.' };
    });

    // Rating & Target
    const avgScore = scoreCount > 0 ? totalScore / scoreCount : 5;
    const rated = ratingFromFairValue(fv);
    const rating = rated.rating;
    const conviction = rated.confidenceLevel === 'High' && avgScore >= 6.5 ? 'High' : !rated.confidenceLevel || rated.confidenceLevel === 'Low' ? 'Low' : 'Medium';
    let riskLevel;
    riskLevel = !fin(quote.beta) ? 'N/A' : quote.beta > 1.5 ? 'High' : quote.beta > 1 ? 'Moderate' : 'Low';
    if (de != null && de > 150) riskLevel = 'High';

    // Price target = blended fair value (base case) from the valuation engine. The quality
    // score above feeds conviction only; it no longer manufactures a target price.
    const targetPrice = rated.targetPrice;
    const upside = rated.upside != null ? rated.upside * 100 : null;

    const ratingBox = { rating, targetPrice, currentPrice: Math.round(price * 100) / 100, upside: upside != null ? `${upside >= 0 ? '+' : ''}${upside.toFixed(1)}%` : null, upsideValue: upside, conviction, riskLevel, timeHorizon: '12 months', basis: fvr ? `Blended fair value from ${fvr.confidence?.methodCount ?? 0} methods` : 'Fair value unavailable' };

    // Bull & Bear
    const bullCats = [], bearRisks = [];
    if (revGrowth != null && revGrowth > 0.05) bullCats.push(`Revenue growth of ${fmtPct(revGrowth)} demonstrates organic expansion`);
    if (gm != null && gm > 0.5) bullCats.push(`Industry-leading margins of ${fmtPct(gm)} provide pricing power`);
    if (fcf > 0) bullCats.push(`Strong FCF of ${fmtB(fcf)} enables sustained capital returns`);
    if (moatScore >= 7) bullCats.push(`Wide competitive moat (${moatScore}/10) protects market position`);
    if (bullCats.length < 3) bullCats.push('Potential for margin expansion through operational efficiency');

    if (pe != null && pe > 35) bearRisks.push(`Elevated P/E of ${pe.toFixed(1)}× limits margin of safety`);
    if (de != null && de > 100) bearRisks.push(`High D/E of ${de.toFixed(1)}% increases financial risk`);
    if (revGrowth != null && revGrowth < 0) bearRisks.push(`Revenue decline of ${fmtPct(revGrowth)} indicates deteriorating position`);
    if ((quote.beta || 1) > 1.3) bearRisks.push(`Elevated beta of ${(quote.beta || 1).toFixed(2)} amplifies downside`);
    if (bearRisks.length < 3) bearRisks.push('Macro headwinds or industry disruption could pressure fundamentals');

    const bullTarget = fvr && fin(fvr.blended?.bull) ? Math.round(fvr.blended.bull * 100) / 100 : null;
    const bearTarget = fvr && fin(fvr.blended?.bear) ? Math.round(fvr.blended.bear * 100) / 100 : null;

    const targetText = targetPrice != null ? `a fair value estimate of ${money(targetPrice)} (${ratingBox.upside} ${upside >= 0 ? 'upside' : 'downside'}; bear ${money(bearTarget)}, bull ${money(bullTarget)})` : 'no fair value estimate (insufficient data)';
    const verdict = `The model rates ${name} (${quote.symbol}) "${rating}" with ${conviction.toLowerCase()} conviction and ${targetText}. ${avgScore >= 6.5 ? `The company demonstrates ${avgScore >= 8 ? 'exceptional' : 'solid'} fundamentals across profitability, balance sheet health, and competitive positioning.` : 'A balanced risk-reward profile limits conviction.'} ${gm != null && gm > 0.4 ? `High margins of ${fmtPct(gm)} provide downside protection. ` : ''}${roe != null && roe > 0.15 ? `ROE of ${fmtPct(roe)} demonstrates effective capital stewardship. ` : ''}${fcf > 0 ? `Free cash flow of ${fmtB(fcf)} supports sustained capital returns. ` : ''}Risk profile: ${riskLevel.toLowerCase()}. This is a model-generated view from public data, not investment advice.`;

    return {
        ratingBox,
        businessModel: { overview, keyInsight },
        revenueStreams,
        profitability,
        balanceSheetHealth,
        freeCashFlow,
        competitiveAdvantages: { moatRating: String(moatScore), factors },
        managementQuality,
        valuation: { metrics: valMetrics, overallAssessment: valA },
        bullCase: { targetPrice: bullTarget, thesis: `In our bull scenario, ${name} accelerates growth while maintaining margin discipline. ${revGrowth != null && revGrowth > 0 ? `Revenue continues at ${fmtPct(revGrowth)}+` : 'Revenue stabilizes'}, driving operating leverage. Multiple expansion follows as the market recognizes execution quality.`, catalysts: bullCats.slice(0, 3) },
        bearCase: { targetPrice: bearTarget, thesis: `In our bear scenario, ${name} faces headwinds from ${de != null && de > 100 ? 'leverage concerns and ' : ''}competitive pressures in ${sector}. Margin compression leads to earnings downgrades and multiple contraction.`, risks: bearRisks.slice(0, 3) },
        verdict,
    };
}

app.get('/api/deep-research/:ticker', handleAsync(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const cacheKey = `deep_research_${ticker}`;
    if (cache.has(cacheKey)) return res.json(cache.get(cacheKey));

    const modules = ['financialData', 'assetProfile'];
    const [quoteRaw, data, rawStatements, fv] = await Promise.all([
        yahooFinance.quote(ticker),
        getSummary(ticker, modules),
        getStatements(ticker, { quarterly: false }),
        getFairValue(ticker).catch(() => null),
    ]);
    if (!quoteRaw?.symbol) throw new Error(`No quote found for ${ticker}`);
    const fx = fv?.inputs?.fxRate;
    const statements = {
        incomeStatement: rawStatements.incomeStatement.map(r => convertMoney(r, fx, INCOME_MONEY)),
        cashflowStatement: rawStatements.cashflowStatement.map(r => convertMoney(r, fx, CF_MONEY)),
        balanceSheet: rawStatements.balanceSheet,
    };

    const quote = {
        symbol: quoteRaw.symbol || ticker,
        shortName: quoteRaw.shortName || '',
        longName: quoteRaw.longName || quoteRaw.shortName || '',
        price: quoteRaw.regularMarketPrice,
        marketCap: quoteRaw.marketCap,
        sector: data.assetProfile?.sector || '',
        industry: data.assetProfile?.industry || '',
        fullTimeEmployees: data.assetProfile?.fullTimeEmployees,
        currency: quoteRaw.currency || 'USD',
        dividendRate: fv?.inputs?.dividendPerShare,
        beta: fv?.inputs?.beta,
        trailingPE: quoteRaw.trailingPE,
        forwardPE: quoteRaw.forwardPE,
        priceToSalesTrailing12Months: quoteRaw.priceToSalesTrailing12Months
    };

    const fd = convertMoney(data.financialData || {}, fx, FD_MONEY);

    // Convert old YF objects to what our generator understands
    const incomeAnnual = statements.incomeStatement.map(i => ({ netIncome: i.netIncome }));
    const balanceSheet = statements.balanceSheet.map(b => ({ totalAssets: b.totalAssets }));
    const cashflow = statements.cashflowStatement.map(c => ({ freeCashflow: c.freeCashFlow }));

    // We don't have peer data natively without making 5 more sequential requests here, so we'll mock peers for the report
    const peersData = { peers: [] };

    let report = generateDeepResearch(quote, fd, incomeAnnual, balanceSheet, cashflow, peersData, statements, fv);

    // Gemini enhancement is disabled. Uncomment this block and GEMINI_MODEL above to restore it.
    // const apiKey = process.env.GEMINI_API_KEY;
    // if (apiKey && apiKey !== 'your_api_key_here') {
    //     try {
    //         const { GoogleGenerativeAI } = await import('@google/generative-ai');
    //         const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: GEMINI_MODEL });
    //         const prompt = `Enhance this stock research report for ${quote.longName || ticker} with richer analysis. Base report: ${JSON.stringify(report)}. Return same JSON structure with improved prose for businessModel.overview, businessModel.keyInsight, verdict, bullCase.thesis, bearCase.thesis. Use only numbers that already appear in the base report; do not introduce new figures, price targets or recommendations. Return only valid JSON.`;
    //         const result = await model.generateContent(prompt);
    //         const text = result.response.text();
    //         const enh = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
    //         if (enh.businessModel?.overview) report.businessModel.overview = enh.businessModel.overview;
    //         if (enh.businessModel?.keyInsight) report.businessModel.keyInsight = enh.businessModel.keyInsight;
    //         if (enh.verdict) report.verdict = enh.verdict;
    //         if (enh.bullCase?.thesis) report.bullCase.thesis = enh.bullCase.thesis;
    //         if (enh.bearCase?.thesis) report.bearCase.thesis = enh.bearCase.thesis;
    //     } catch (e) { console.log('Gemini enhancement skipped:', e.message); }
    // }

    const output = { available: true, report, generatedAt: new Date().toISOString() };
    cache.set(cacheKey, output, 3600); // 1 hour
    res.json(output);
}));


// One rating rule for every section, driven by the valuation engine
function ratingFromFairValue(fv) {
    const r = fv?.result;
    if (!r?.applicable || !fin(r.upside)) return { rating: 'Not Rated', confidenceLevel: null, targetPrice: null, upside: null };
    const u = r.upside;
    const rating = u >= 0.25 ? 'Strong Buy' : u >= 0.1 ? 'Buy' : u > -0.1 ? 'Hold' : u > -0.25 ? 'Sell' : 'Strong Sell';
    return { rating, confidenceLevel: r.confidence?.level ?? null, targetPrice: Math.round(r.blended.base * 100) / 100, upside: u };
}

function currencySign(code) {
    try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: code || 'USD', currencyDisplay: 'narrowSymbol' }).formatToParts(0).find(p => p.type === 'currency').value; } catch { return '$'; }
}

// Convert money fields from the reporting currency to the trading currency
function convertMoney(obj, fx, keys) {
    if (!obj || !fx || fx === 1) return obj;
    const out = { ...obj };
    for (const k of keys) if (typeof out[k] === 'number') out[k] *= fx;
    return out;
}
const FD_MONEY = ['totalRevenue', 'grossProfits', 'ebitda', 'freeCashflow', 'operatingCashflow', 'totalCash', 'totalDebt'];
const INCOME_MONEY = ['totalRevenue', 'grossProfit', 'operatingIncome', 'netIncome', 'ebitda', 'rnd', 'sga'];
const CF_MONEY = ['operatingCashFlow', 'freeCashFlow', 'capitalExpenditure', 'shareRepurchase', 'dividendsPaid'];

function generateAnalysis(quote, fd, fv = null) {
    const sym$ = currencySign(quote.currency);
    const bullCase = [];
    const bearCase = [];
    const risks = [];
    const catalysts = [];
    let scoreSum = 0;
    let scoreCount = 0;

    // Revenue growth
    if (fd.revenueGrowth != null) {
        if (fd.revenueGrowth > 0.15) { bullCase.push(`Strong revenue growth of ${(fd.revenueGrowth * 100).toFixed(1)}% year-over-year`); scoreSum += 9; }
        else if (fd.revenueGrowth > 0.05) { bullCase.push(`Solid revenue growth of ${(fd.revenueGrowth * 100).toFixed(1)}%`); scoreSum += 7; }
        else if (fd.revenueGrowth > 0) { scoreSum += 5; }
        else { bearCase.push(`Revenue declining at ${(fd.revenueGrowth * 100).toFixed(1)}%`); scoreSum += 3; }
        scoreCount++;
    }

    // Earnings growth
    if (fd.earningsGrowth != null) {
        if (fd.earningsGrowth > 0.15) { bullCase.push(`Earnings accelerating at ${(fd.earningsGrowth * 100).toFixed(1)}%`); scoreSum += 9; }
        else if (fd.earningsGrowth > 0) { scoreSum += 6; }
        else { bearCase.push(`Earnings declining at ${(fd.earningsGrowth * 100).toFixed(1)}%`); scoreSum += 3; }
        scoreCount++;
    }

    // Margins
    if (fd.profitMargins != null) {
        if (fd.profitMargins > 0.2) { bullCase.push(`High profit margins of ${(fd.profitMargins * 100).toFixed(1)}%, indicating pricing power`); scoreSum += 8; }
        else if (fd.profitMargins > 0.1) { scoreSum += 6; }
        else if (fd.profitMargins > 0) { scoreSum += 4; }
        else { bearCase.push(`Company operating at a loss with ${(fd.profitMargins * 100).toFixed(1)}% margins`); scoreSum += 2; }
        scoreCount++;
    }

    // ROE
    if (fd.returnOnEquity != null) {
        if (fd.returnOnEquity > 0.2) { bullCase.push(`Excellent return on equity of ${(fd.returnOnEquity * 100).toFixed(1)}%, demonstrating efficient capital allocation`); scoreSum += 9; }
        else if (fd.returnOnEquity > 0.1) { scoreSum += 6; }
        else { scoreSum += 3; }
        scoreCount++;
    }

    // Free cash flow
    if (fd.freeCashflow != null) {
        if (fd.freeCashflow > 5e9) { bullCase.push(`Massive free cash flow of ${fmtB(fd.freeCashflow, sym$)} provides flexibility for buybacks, dividends, or acquisitions`); catalysts.push('Strong cash generation supports shareholder returns'); scoreSum += 9; }
        else if (fd.freeCashflow > 0) { scoreSum += 6; }
        else { bearCase.push('Negative free cash flow — burning cash'); risks.push('Cash burn may require dilutive financing'); scoreSum += 2; }
        scoreCount++;
    }

    // Debt
    if (fd.debtToEquity != null) {
        if (fd.debtToEquity > 150) { bearCase.push(`High leverage with debt-to-equity of ${fd.debtToEquity.toFixed(0)}%`); risks.push('Elevated debt increases interest rate sensitivity and financial risk'); scoreSum += 3; }
        else if (fd.debtToEquity > 80) { risks.push('Moderate debt levels may limit financial flexibility'); scoreSum += 5; }
        else if (fd.debtToEquity < 30) { bullCase.push(`Conservative balance sheet with low debt (D/E: ${fd.debtToEquity.toFixed(0)}%)`); scoreSum += 8; }
        else { scoreSum += 6; }
        scoreCount++;
    }

    // Valuation
    if (quote.trailingPE != null) {
        if (quote.trailingPE > 40) { bearCase.push(`Premium valuation at ${quote.trailingPE.toFixed(1)}× P/E — priced for perfection`); risks.push('High valuation leaves little room for disappointment'); scoreSum += 3; }
        else if (quote.trailingPE > 25) { risks.push(`Above-average valuation at ${quote.trailingPE.toFixed(1)}× earnings`); scoreSum += 5; }
        else if (quote.trailingPE < 15) { bullCase.push(`Attractive valuation at just ${quote.trailingPE.toFixed(1)}× earnings`); catalysts.push('Potential for multiple expansion if growth accelerates'); scoreSum += 8; }
        else { scoreSum += 6; }
        scoreCount++;
    }

    // Dividend
    if (quote.dividendRate && quote.dividendRate > 0) {
        catalysts.push(`Dividend payment of ${sym$}${quote.dividendRate.toFixed(2)}/share provides income support`);
    }

    // Market cap context
    if (quote.marketCap > 500e9) catalysts.push('Large-cap stability with institutional backing');
    else if (quote.marketCap < 2e9) risks.push('Small-cap volatility and liquidity risk');

    // Beta
    if (quote.beta > 1.5) risks.push(`High beta of ${quote.beta.toFixed(2)} means amplified market swings`);

    // Forward growth
    if (quote.forwardPE && quote.trailingPE && quote.forwardPE < quote.trailingPE * 0.85) {
        catalysts.push('Forward P/E suggests accelerating earnings growth ahead');
    }

    // Rating and target come from the valuation engine, the same source as the Fair Value tab
    const { rating, confidenceLevel, targetPrice, upside } = ratingFromFairValue(fv);

    // Summary
    const name = quote.longName || quote.shortName || quote.symbol;
    const summaryParts = [];
    summaryParts.push(`${name} (${quote.symbol}) trades at ${fin(quote.price) ? sym$ + quote.price.toFixed(2) : 'an unavailable price'}${quote.marketCap ? ` with a market cap of ${fmtB(quote.marketCap, sym$)}` : ''}.`);
    const lower = (t) => t[0].toLowerCase() + t.slice(1);
    if (bullCase.length > 0) summaryParts.push(`Main strength: ${lower(bullCase[0])}.`);
    if (bearCase.length > 0) summaryParts.push(`Main concern: ${lower(bearCase[0])}.`);
    summaryParts.push(targetPrice != null
        ? `The valuation model's base case is ${sym$}${targetPrice.toFixed(2)} (${upside >= 0 ? '+' : ''}${(upside * 100).toFixed(1)}% vs. price), which maps to "${rating}".`
        : 'No model rating: fair value could not be estimated for this security.');

    return {
        summary: summaryParts.join(' '),
        bullCase: bullCase.slice(0, 4),
        bearCase: bearCase.slice(0, 4),
        risks: risks.slice(0, 4),
        catalysts: catalysts.slice(0, 4),
        rating,
        confidenceLevel,
        targetPrice,
        currency: quote.currency || 'USD',
    };
}



// ─── Screener (cached) ───────────────────────────────────────
app.get('/api/screener', handleAsync(async (req, res) => {
    if (cache.has('screener_data')) return res.json(cache.get('screener_data'));
    res.json(await once('screener_data', buildScreener));
}));

async function buildScreener() {

    const SECTOR_STOCKS_UNIVERSE = {
        "Technology": ["AAPL", "MSFT", "GOOGL", "META", "NVDA", "AMZN", "CRM", "ADBE", "ORCL", "INTC", "CSCO", "IBM", "TXN", "QCOM", "AMD"],
        "Financial Services": ["JPM", "BAC", "GS", "MS", "WFC", "C", "BLK", "SCHW", "AXP", "USB", "PNC", "TFC", "COF", "CME", "ICE"],
        "Healthcare": ["JNJ", "UNH", "PFE", "ABBV", "MRK", "TMO", "ABT", "LLY", "BMY", "AMGN", "DHR", "ISRG", "SYK", "MDT", "CVS"],
        "Consumer Cyclical": ["TSLA", "HD", "NKE", "MCD", "SBUX", "TGT", "LOW", "TJX", "BKNG", "GM", "F", "YUM", "CMG", "MAR", "HLT"],
        "Communication Services": ["GOOGL", "META", "DIS", "NFLX", "CMCSA", "T", "VZ", "TMUS", "CHTR", "SPOT", "TTWO", "OMC"],
        "Consumer Defensive": ["PG", "KO", "PEP", "WMT", "COST", "CL", "MDLZ", "PM", "MO", "GIS", "SYY", "ADM", "TSN"],
        "Energy": ["XOM", "CVX", "COP", "EOG", "SLB", "MPC", "PSX", "VLO", "OXY", "HAL", "BKR", "KMI", "WMB", "OKE", "TRGP"],
        "Industrials": ["UNP", "HON", "UPS", "BA", "CAT", "DE", "GE", "LMT", "RTX", "WM", "CSX", "NSC", "FDX", "NOC", "GD"],
        "Basic Materials": ["LIN", "APD", "SHW", "ECL", "DD", "NEM", "FCX", "NUE", "VMC", "MLM", "DOW", "LYB", "CTVA", "FMC", "ALB"],
        "Real Estate": ["AMT", "PLD", "CCI", "EQIX", "SPG", "PSA", "O", "WELL", "DLR", "INVH", "AMH", "SUI", "ELS"],
        "Utilities": ["NEE", "DUK", "SO", "D", "AEP", "SRE", "EXC", "XEL", "ED", "WEC", "ES", "PEG", "EIX", "AWK", "WTRG"]
    };

    const NEW_SECTORS = {
        "Indexes": ["SPY", "DIA", "QQQ", "IWM", "VOO", "VTI", "IVV", "VUG", "VTV", "VNQ", "XLF", "XLV", "XLK"],
        "AI": ["NVDA", "MSFT", "GOOGL", "AMD", "TSM", "PLTR", "SMCI", "AVGO", "ARM", "CRWD", "HPE", "DELL", "IBM", "META", "AMZN"],
        "Penny Stocks": ["MVIS", "SENS", "CTRM", "SNDL", "GTE", "BNGO", "NCTY", "TNXP", "SOS", "IZEA", "OGEN"]
    };

    const CATEGORIES_TO_FETCH = { ...NEW_SECTORS, ...SECTOR_STOCKS_UNIVERSE };

    const allSymbols = new Set();
    Object.values(CATEGORIES_TO_FETCH).forEach(syms => syms.forEach(s => allSymbols.add(s)));

    const stockData = {};
    // Fetch with a small worker pool: firing ~150 symbols x 2 requests at once
    // gets the server rate-limited by Yahoo.
    const SCREENER_CONCURRENCY = 8;
    const symbolQueue = Array.from(allSymbols);
    const batches = [];
    for (let i = 0; i < symbolQueue.length; i += 50) batches.push(symbolQueue.slice(i, i + 50));
    const batched = await mapPool(batches, 2, (b) => withRetry(() => yahooFinance.quote(b, { return: 'array' })));
    const quoteBySymbol = new Map(batched.filter(Boolean).flat().map(q => [q.symbol, q]));
    let missing = 0;
    const fetchOne = async (sym) => {
        try {
            const q = quoteBySymbol.get(sym);
            const data = q?.quoteType === 'EQUITY' ? await withRetry(() => yahooFinance.quoteSummary(sym, { modules: ['financialData'] })).catch(() => { missing++; return {}; }) : {};

            if (!q || !q.regularMarketPrice || !q.fiftyTwoWeekHigh || !q.fiftyTwoWeekLow) return;

            const fd = data.financialData || {};
            const price = q.regularMarketPrice;
            const high52 = q.fiftyTwoWeekHigh;
            const low52 = q.fiftyTwoWeekLow;

            const pctFromHigh = ((price - high52) / high52) * 100;
            const pctFromLow = ((price - low52) / low52) * 100;
            const rangePos = high52 !== low52 ? ((price - low52) / (high52 - low52)) * 100 : 50;

            stockData[sym] = {
                symbol: q.symbol || sym,
                name: q.shortName || q.longName || sym,
                sector: q.sector || '',
                industry: q.industry || '',
                price: price,
                change: Number((q.regularMarketChangePercent || 0).toFixed(2)),
                marketCap: q.marketCap ?? null,
                fiftyTwoWeekHigh: high52,
                fiftyTwoWeekLow: low52,
                pctFromHigh: Number(pctFromHigh.toFixed(2)),
                pctFromLow: Number(pctFromLow.toFixed(2)),
                rangePosition: Number(rangePos.toFixed(1)),
                trailingPE: q.trailingPE,
                forwardPE: q.forwardPE,
                revenueGrowth: fd.revenueGrowth,
                profitMargins: fd.profitMargins,
                returnOnEquity: fd.returnOnEquity,
                dividendYield: q.trailingAnnualDividendYield || q.yield,
                beta: q.beta,
                recommendationKey: fd.recommendationKey || '',
                targetMeanPrice: fd.targetMeanPrice,
                earningsGrowth: fd.earningsGrowth,
                debtToEquity: fd.debtToEquity,
                freeCashflow: fd.freeCashflow
            };
        } catch (e) {
            // Ignore individual fetch errors
        }
    };
    const worker = async () => { while (symbolQueue.length) await fetchOne(symbolQueue.shift()); };
    await Promise.all(Array.from({ length: SCREENER_CONCURRENCY }, worker));

    const sectors = {};
    const order = ["Indexes", "AI", "Penny Stocks", ...Object.keys(SECTOR_STOCKS_UNIVERSE)];

    for (const categoryName of order) {
        const symbols = CATEGORIES_TO_FETCH[categoryName] || [];
        const stocks = symbols.map(s => stockData[s]).filter(Boolean)
            .filter(s => categoryName !== 'Penny Stocks' || s.price < PENNY_MAX_PRICE);

        if (stocks.length > 0) {
            sectors[categoryName] = rankCategory(stocks);
        }
    }

    if (!Object.keys(sectors).length) throw new Error('Screener returned no data');
    const output = { sectors, updatedAt: new Date().toISOString() };
    // Keep an incomplete result only briefly, so one bad moment at Yahoo doesn't last 15 minutes
    missing += allSymbols.size - Object.keys(stockData).length;
    cache.set('screener_data', output, missing > allSymbols.size * 0.05 ? 60 : 900);
    return output;
}

// ─── Search ──────────────────────────────────────────────────
app.get('/api/search/:query', handleAsync(async (req, res) => {
    const query = String(req.params.query).trim().slice(0, 60);
    if (!query) return res.json([]);
    try {
        const results = await yahooFinance.search(query, {}, { validateResult: false });
        const quotes = (results.quotes || [])
            .filter(q => q.quoteType === 'EQUITY' || q.quoteType === 'ETF')
            .slice(0, 8)
            .map(q => ({
                symbol: q.symbol || '',
                name: q.shortname || q.longname || q.symbol || '',
                exchange: q.exchDisp || q.exchange || ''
            }));
        res.json(quotes);
    } catch (err) {
        console.error('Search error:', err.message);
        res.json([]);
    }
}));

// ─── Sign-in and watchlists ──────────────────────────────────
// Off unless FIREBASE_PROJECT_ID and FIREBASE_API_KEY are set, so the app runs without them
async function accountOptions() {
    const { FIREBASE_PROJECT_ID: projectId, FIREBASE_API_KEY: apiKey, FIREBASE_AUTH_EMULATOR_HOST: emulator } = process.env;
    if (!projectId || !apiKey) return {};
    const [{ initializeApp }, { getAuth }] = await Promise.all([import('firebase-admin/app'), import('firebase-admin/auth')]);
    const auth = getAuth(initializeApp({ projectId }));
    // With the local sign-in emulator anyone can sign in, so keep those lists away from the real database
    const store = emulator ? memoryStore() : firestoreStore((await import('firebase-admin/firestore')).getFirestore());
    return {
        config: {
            apiKey, projectId, emulator: emulator || undefined,
            authDomain: process.env.FIREBASE_AUTH_DOMAIN || `${projectId}.firebaseapp.com`,
            providers: (process.env.AUTH_PROVIDERS || 'google').split(',').map(p => p.trim()).filter(p => ['google', 'apple', 'email'].includes(p)),
        },
        verify: async (token) => (await auth.verifyIdToken(token)).uid,
        store,
    };
}

async function watchlistQuotes(symbols) {
    const rows = await withRetry(() => yahooFinance.quote(symbols, { return: 'array' }));
    return rows.filter(q => q?.symbol && Number.isFinite(q.regularMarketPrice)).map(q => ({
        symbol: q.symbol,
        name: q.shortName || q.longName || q.symbol,
        price: q.regularMarketPrice,
        change: q.regularMarketChange ?? null,
        changePercent: q.regularMarketChangePercent ?? null,
        currency: q.currency || 'USD',
        type: q.quoteType,
        marketCap: q.marketCap ?? null,
        fiftyTwoWeekLow: q.fiftyTwoWeekLow ?? null,
        fiftyTwoWeekHigh: q.fiftyTwoWeekHigh ?? null,
        trailingPE: q.trailingPE ?? null,
        forwardPE: q.forwardPE ?? null,
        dividendYield: Number.isFinite(q.dividendYield) ? q.dividendYield / 100 : null, // Yahoo gives percent here
    }));
}

// Fair values for a watchlist, a few at a time: each one is a full valuation when not cached
app.post('/api/fair-values', express.json({ limit: '4kb' }), handleAsync(async (req, res) => {
    const asked = Array.isArray(req.body?.symbols) ? req.body.symbols : [];
    const symbols = [...new Set(asked.filter(s => typeof s === 'string' && /^[A-Z0-9^][A-Z0-9.\-=^]{0,14}$/.test(s)))].slice(0, 6);
    if (!symbols.length) return res.status(400).json({ error: 'No valid symbols' });
    const results = await mapPool(symbols, 6, getFairValue);
    res.json({
        items: symbols.map((symbol, i) => {
            const r = results[i]?.result;
            if (!r) return { symbol, failed: true };
            const base = r.applicable ? r.blended?.base : null;
            return Number.isFinite(base) ? { symbol, fairValue: base, lowConfidence: r.confidence?.level === 'Low' } : { symbol, fairValue: null, reason: r.reason || 'Not enough data for a fair value.' };
        }),
    });
}));

registerAccounts(app, { ...(await accountOptions()), getQuotes: watchlistQuotes });

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Serve React app in production
if (process.env.NODE_ENV === 'production') {
    const dist = join(__dirname, 'dist');
    // Google's builder gives every file the same 1980 timestamp, so Express's size+date ETag does not
    // change between releases and browsers would keep an index.html pointing at deleted files.
    const noValidators = { etag: false, lastModified: false };
    // Asset names contain a content hash, so they never change; a missing one is a 404, not the app page
    app.use('/assets', express.static(join(dist, 'assets'), { ...noValidators, immutable: true, maxAge: '1y' }), (req, res) => res.status(404).end());
    app.use(express.static(dist, { ...noValidators, index: false, maxAge: '1h' }));
    app.get('*', (req, res) => {
        res.sendFile(join(dist, 'index.html'), { ...noValidators, cacheControl: false, headers: { 'Cache-Control': 'no-cache' } });
    });
}

app.listen(PORT, () => console.log(`\n🚀 Stock Analyzer API running on http://localhost:${PORT}\n`));
