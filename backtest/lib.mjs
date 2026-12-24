/** Point-in-time inputs and statistics for the backtest. Pure functions, no I/O. */

export const TAGS = {
    revenue: ['Revenues', 'SalesRevenueNet', 'RevenueFromContractWithCustomerExcludingAssessedTax'],
    netIncome: ['NetIncomeLossAvailableToCommonStockholdersBasic', 'NetIncomeLoss', 'ProfitLoss'],
    pretax: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesDomestic'],
    grossProfit: ['GrossProfit'],
    costOfRevenue: ['CostOfRevenue', 'CostOfGoodsAndServicesSold', 'CostOfGoodsSold'],
    operatingIncome: ['OperatingIncomeLoss'],
    tax: ['IncomeTaxExpenseBenefit'],
    interest: ['InterestExpense', 'InterestExpenseNonoperating', 'InterestAndDebtExpense', 'InterestPaidNet'],
    dAndA: ['DepreciationDepletionAndAmortization', 'DepreciationAmortizationAndAccretionNet', 'DepreciationAndAmortization', 'Depreciation'],
    sbc: ['ShareBasedCompensation'],
    ocf: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'],
    capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PaymentsToAcquireOtherPropertyPlantAndEquipment', 'PaymentsToAcquireOilAndGasPropertyAndEquipment', 'PaymentsToAcquireOilAndGasProperty', 'PaymentsToExploreAndDevelopOilAndGasProperties', 'PaymentsForCapitalImprovements'],
    shares: ['WeightedAverageNumberOfDilutedSharesOutstanding'],
    equity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
    cash: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'],
    shortInvestments: ['ShortTermInvestments', 'MarketableSecuritiesCurrent', 'AvailableForSaleSecuritiesCurrent', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent'],
    debtLong: ['LongTermDebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations'],
    debtCurrent: ['DebtCurrent', 'LongTermDebtCurrent', 'LongTermDebtAndCapitalLeaseObligationsCurrent'],
    debtShort: ['ShortTermBorrowings', 'CommercialPaper'],
    leaseTotal: ['OperatingLeaseLiability'],
    leaseLong: ['OperatingLeaseLiabilityNoncurrent'],
    leaseCurrent: ['OperatingLeaseLiabilityCurrent'],
    debtTotal: ['LongTermDebt', 'DebtAndCapitalLeaseObligations'],
};

const days = (a, b) => (new Date(b) - new Date(a)) / 864e5;
const isNum = v => typeof v === 'number' && Number.isFinite(v);

/** Values by period end, using only facts filed on or before asOf (latest such filing wins). */
export function knownValues(rows, asOf, annual) {
    const best = new Map();
    for (const [start, end, val, filed] of rows || []) {
        if (filed > asOf || !isNum(val)) continue;
        if (annual) { const d = start ? days(start, end) : 0; if (d < 350 || d > 380) continue; }
        const prev = best.get(end);
        if (!prev || filed > prev.filed) best.set(end, { val, filed });
    }
    return best;
}

function merged(facts, key, asOf, { annual = true, max = false } = {}) {
    const out = new Map();
    for (const tag of TAGS[key]) {
        for (const [end, v] of knownValues(facts[tag], asOf, annual)) {
            const prev = out.get(end);
            if (!prev || (max && v.val > prev.val)) out.set(end, v);
        }
    }
    return out;
}

const monthsBefore = (month, n) => { const [y, m] = month.split('-').map(Number); const t = y * 12 + m - 1 - n; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, '0')}`; };
export const addMonths = (month, n) => monthsBefore(month, -n);

export function betaAt(prices, market, month) {
    const p = new Map(prices.map(r => [r[0], r[2]])), m = new Map(market);
    const xs = [], ys = [];
    for (let i = 0; i < 60; i++) {
        const a = monthsBefore(month, i + 1), b = monthsBefore(month, i);
        if (p.get(a) && p.get(b) && m.get(a) && m.get(b)) { ys.push(p.get(b) / p.get(a) - 1); xs.push(m.get(b) / m.get(a) - 1); }
    }
    if (xs.length < 24) return null;
    const mx = mean(xs), my = mean(ys);
    return xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
}

/**
 * Valuation-engine inputs as they could have been known at the end of `month` (YYYY-MM).
 * Everything per share is on today's split basis, matching Yahoo's split-adjusted closes.
 * Returns { skip: reason } when the company cannot be valued at that date.
 */
export function inputsAt(co, month, market, riskFreeRate) {
    const asOf = `${month}-30`;
    const row = co.prices.find(p => p[0] === month);
    if (!row) return { skip: 'no price at date' };
    const f = co.facts;
    const revenue = merged(f, 'revenue', asOf, { max: true });
    const netIncome = merged(f, 'netIncome', asOf);
    const ends = [...revenue.keys()].filter(e => netIncome.has(e)).sort().reverse();
    const fy = ends[0];
    if (!fy) return { skip: 'no annual revenue and earnings filed' };
    if (days(fy, asOf) > 480) return { skip: 'latest annual filing is stale' };
    const years = ends.filter(e => days(e, fy) < 3.2 * 365).slice(0, 4);

    const at = (key, opt) => merged(f, key, asOf, opt).get(fy)?.val ?? null;
    const gross = at('grossProfit'), cost = at('costOfRevenue');
    const bal = key => at(key, { annual: false });
    const sharesFact = merged(f, 'shares', asOf).get(fy);
    if (!(sharesFact?.val > 0)) return { skip: 'no diluted share count' };
    const splitFactor = co.splits.filter(s => s[0] > sharesFact.filed).reduce((x, s) => x * s[1], 1);
    const sharesOut = sharesFact.val * splitFactor;
    const price = row[1];
    const marketCap = price * sharesOut;
    const rev = revenue.get(fy).val, ni = netIncome.get(fy).val;
    // Catches share counts filed in the wrong unit and multi-class counts (e.g. Berkshire)
    const ps = marketCap / rev;
    if (!(rev > 0) || ps < 0.02 || ps > 100) return { skip: 'share count or revenue fails sanity check' };

    const ocf = merged(f, 'ocf', asOf), capex = merged(f, 'capex', asOf, { max: true });
    const interest = at('interest'), dAndA = at('dAndA'), pretax = at('pretax'), op = at('operatingIncome'), tax = at('tax');
    const ebit = pretax != null && interest != null ? pretax + interest : op ?? pretax;
    const long = bal('debtLong'), cur = bal('debtCurrent'), short = bal('debtShort'), total = bal('debtTotal');
    const parts = (long ?? 0) + (cur ?? 0) + (f.DebtCurrent && knownValues(f.DebtCurrent, asOf).has(fy) ? 0 : short ?? 0);
    // Yahoo's total debt, which the app uses, includes operating leases (on balance sheets since 2019)
    const leases = Math.max(bal('leaseTotal') ?? 0, (bal('leaseLong') ?? 0) + (bal('leaseCurrent') ?? 0));
    const debt = Math.max(parts, total ?? 0) + leases;
    const cash = (bal('cash') ?? 0) + (bal('shortInvestments') ?? 0);
    const equity = bal('equity');
    const eps = ni / sharesOut;
    const dps = co.dividends.filter(d => d[0] <= asOf && d[0] > `${monthsBefore(month, 12)}-31`).reduce((s, d) => s + d[1], 0);

    return {
        symbol: co.ticker, quoteType: 'EQUITY', currency: 'USD', reportingCurrency: 'USD', fxRate: 1,
        sector: co.sector, industry: co.industry, price, marketCap, sharesOut, fiscalYearEnd: fy,
        beta: betaAt(co.prices, market, month),
        revenue: rev,
        revenueHistory: years.map(e => revenue.get(e).val),
        fcfHistory: years.map(e => (ocf.has(e) && capex.has(e) ? ocf.get(e).val - Math.abs(capex.get(e).val) : null)),
        grossMargin: gross != null ? gross / rev : cost != null ? 1 - cost / rev : null,
        ebitda: ebit != null && dAndA != null ? ebit + dAndA : null,
        netIncome: ni, interestExpense: interest,
        taxRate: tax != null && pretax > 0 ? tax / pretax : null,
        sbc: at('sbc'), dAndA, totalDebt: debt, totalCash: cash,
        epsTTM: eps, epsForward: null,
        bvps: equity != null ? equity / sharesOut : null,
        roe: equity > 0 ? ni / equity : null,
        dividendPerShare: dps || null,
        payoutRatio: eps > 0 ? dps / eps : null,
        consensusRevenueGrowth: null, consensusEpsGrowth: null, // no free point-in-time estimates exist
        riskFreeRate,
    };
}

const CAPS = { forwardPE: 80, priceToBook: 30, evEbitda: 50, evRevenue: 30 };
export function ownMultiples(i) {
    const ev = i.marketCap + i.totalDebt - i.totalCash;
    return { forwardPE: i.price / i.epsTTM, priceToBook: i.price / i.bvps, evEbitda: ev / i.ebitda, evRevenue: ev / i.revenue };
}

/** Peer multiples at the same date: same industry when it has 4+ other companies, else same sector. */
export function peerMultiplesAt(inp, all) {
    const others = all.filter(o => o !== inp);
    let peers = others.filter(o => o.industry && o.industry === inp.industry);
    if (peers.length < 4) peers = others.filter(o => o.sector && o.sector === inp.sector);
    const m = peers.map(ownMultiples), out = { source: 'peers', peers: peers.map(p => p.symbol) };
    for (const [key, cap] of Object.entries(CAPS)) {
        const v = m.map(x => x[key]).filter(x => isNum(x) && x > 0 && x < cap);
        if (v.length >= 3) out[key] = { median: quantile(v, 0.5), p25: quantile(v, 0.25), p75: quantile(v, 0.75), n: v.length };
    }
    const gm = peers.map(p => p.grossMargin).filter(x => isNum(x) && x > 0 && x <= 1);
    if (gm.length >= 3) out.grossMargin = { median: quantile(gm, 0.5), n: gm.length };
    return out;
}

/** Total return (dividends reinvested) from the end of `month` over n months. */
export function forwardReturn(co, month, n) {
    const a = co.prices.find(p => p[0] === month), b = co.prices.find(p => p[0] === addMonths(month, n));
    return a && b ? b[2] / a[2] - 1 : null;
}

export const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
export const stdev = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
export const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y), p = (s.length - 1) * q, lo = Math.floor(p); return s[lo] + (s[Math.ceil(p)] - s[lo]) * (p - lo); };
export function ranks(a) {
    const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = new Array(a.length);
    for (let i = 0; i < idx.length;) { let j = i; while (j < idx.length && idx[j][0] === idx[i][0]) j++; for (let k = i; k < j; k++) r[idx[k][1]] = (i + j - 1) / 2; i = j; }
    return r;
}
/** Spearman rank correlation. */
export function rankCorr(x, y) {
    const a = ranks(x), b = ranks(y), ma = mean(a), mb = mean(b);
    let n = 0, da = 0, db = 0;
    for (let i = 0; i < a.length; i++) { n += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
    return da && db ? n / Math.sqrt(da * db) : 0;
}
