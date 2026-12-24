/**
 * Fair value engine — several independent valuation lenses, blended by company type.
 *
 * Pure ES module with no Node or browser dependencies: the server runs it to build the
 * default view, and the browser imports the same file to re-run it live when a user
 * edits an assumption. Every number it returns is either a finite number or null.
 *
 * Lenses
 *   dcf        Three-stage unlevered DCF (FCFF): consensus growth in year 1, a blended mid-term
 *              rate in years 2–5, a linear fade to terminal growth in years 6–10. CAPM cost of
 *              equity, market-weight WACC, mid-year discounting, Gordon terminal value with an
 *              implied exit-multiple sanity check
 *   reverseDcf Stage-1 growth the current price implies (shown, never blended)
 *   pe         Forward P/E vs. peer median (25th–75th percentile range)
 *   evEbitda   EV/EBITDA vs. peers, bridged to equity with net debt
 *   evRevenue  EV/Sales vs. peers, scaled by relative gross margin (pre-profit companies only)
 *   pb         P/B vs. peers (banks and insurers)
 *   ri         Residual income (banks and insurers): book value + PV of excess returns
 *   ddm        Two-stage dividend discount model (steady dividend payers)
 *   pffo       Price/FFO (REITs), FFO ≈ net income + D&A
 *   analyst    Street price targets — cross-check only, never blended
 */

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, dp = 2) => (fin(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);

export const SCENARIOS = ['bear', 'base', 'bull'];

export const METHOD_LABELS = {
    dcf: 'Discounted Cash Flow',
    pe: 'Forward P/E (peers)',
    evEbitda: 'EV/EBITDA (peers)',
    evRevenue: 'EV/Sales (peers)',
    pb: 'Price/Book (peers)',
    ri: 'Residual Income',
    ddm: 'Dividend Discount',
    pffo: 'Price/FFO',
};

// Long-run sector medians, used only when live peer multiples cannot be fetched.
export const SECTOR_BENCHMARKS = {
    'Technology': { forwardPE: 25, evEbitda: 18, evRevenue: 5, priceToBook: 6 },
    'Communication Services': { forwardPE: 18, evEbitda: 10, evRevenue: 3, priceToBook: 3 },
    'Consumer Cyclical': { forwardPE: 20, evEbitda: 13, evRevenue: 1.8, priceToBook: 4 },
    'Consumer Defensive': { forwardPE: 20, evEbitda: 14, evRevenue: 1.8, priceToBook: 5 },
    'Healthcare': { forwardPE: 18, evEbitda: 14, evRevenue: 3.5, priceToBook: 4 },
    'Financial Services': { forwardPE: 13, evEbitda: 11, evRevenue: 3, priceToBook: 1.4 },
    'Energy': { forwardPE: 11, evEbitda: 6, evRevenue: 1.3, priceToBook: 1.8 },
    'Industrials': { forwardPE: 19, evEbitda: 13, evRevenue: 2, priceToBook: 4 },
    'Basic Materials': { forwardPE: 16, evEbitda: 10, evRevenue: 2, priceToBook: 2.5 },
    'Real Estate': { forwardPE: 30, evEbitda: 18, evRevenue: 9, priceToBook: 2, pFfo: 16 },
    'Utilities': { forwardPE: 17, evEbitda: 11, evRevenue: 3, priceToBook: 1.8 },
    default: { forwardPE: 18, evEbitda: 12, evRevenue: 2.5, priceToBook: 3, pFfo: 16 },
};

const BASE_WEIGHTS = {
    // Sales multiples stand in for earnings that do not exist yet, so profitable companies do not use them
    general: { dcf: 0.5, pe: 0.25, evEbitda: 0.25 },
    earnings: { pe: 0.5, evEbitda: 0.5 },
    dividend: { dcf: 0.4, pe: 0.2, evEbitda: 0.2, ddm: 0.2 },
    unprofitable: { dcf: 0.4, evRevenue: 0.6 },
    bank: { ri: 0.4, pb: 0.3, pe: 0.2, ddm: 0.1 },
    reit: { pffo: 0.4, evEbitda: 0.3, ddm: 0.3 },
};

export const PROFILE_LABELS = {
    general: 'Operating company',
    earnings: 'Profitable, low free cash flow',
    dividend: 'Dividend payer',
    unprofitable: 'Pre-profit',
    bank: 'Bank, insurer or lender',
    reit: 'REIT',
};

// ─── Classification ────────────────────────────────────────────
export function classifyCompany(inp) {
    const industry = inp.industry || '';
    if (/REIT/i.test(industry)) return 'reit';
    if (inp.sector === 'Financial Services' && /Bank|Insurance|Capital Markets|Mortgage/i.test(industry)) return 'bank';
    const fcfMargin = baseFcfMargin(inp);
    const unprofitable = !(fin(inp.epsForward) && inp.epsForward > 0) && !(fin(inp.epsTTM) && inp.epsTTM > 0);
    if (!(fcfMargin > 0.02)) {
        // Loan growth runs through a lender's cash flow, so weak cash flow says nothing about its health
        if (inp.sector === 'Financial Services' && fin(inp.bvps) && inp.bvps > 0 && !unprofitable) return 'bank';
        // Earning money but investing it all: value the earnings, not a depressed cash flow or bare sales
        if (!unprofitable && inp.ebitda > 0) return 'earnings';
        return 'unprofitable';
    }
    if (unprofitable) return 'unprofitable';
    const yieldPct = fin(inp.dividendPerShare) && inp.price > 0 ? inp.dividendPerShare / inp.price : 0;
    if (yieldPct >= 0.02 && fin(inp.payoutRatio) && inp.payoutRatio > 0.2 && inp.payoutRatio <= 1) return 'dividend';
    return 'general';
}

// Why sales say too little about a pre-profit company to put a number on it, or null when they do
function salesNotMeaningful(inp, fcfMargin) {
    if (!(inp.revenue > 0)) return 'It has no sales yet, so its value rests on future plans that these methods cannot measure.';
    if ((fcfMargin != null && fcfMargin < -1) || (inp.revenue > 0 && inp.ebitda < -inp.revenue)) return 'It spends more than it earns in sales, so its value rests on future plans that these methods cannot measure.';
    if (inp.grossMargin < 0) return 'It sells below cost, so a sales multiple would be misleading.';
    const netDebt = (inp.totalDebt || 0) - (inp.totalCash || 0);
    if (inp.marketCap > 0 && netDebt > inp.marketCap) return 'It has no profits and net debt above its market value, so what the shares are worth depends on refinancing.';
    return null;
}

// A dollar of sales is worth more when more of it is gross profit, so scale the peer multiple accordingly
function marginScale(inp) {
    const peer = inp.peerMultiples?.grossMargin?.median;
    if (!(peer > 0) || !fin(inp.grossMargin) || inp.grossMargin === 0) return 1; // Yahoo reports 0 when it has no figure
    return clamp(inp.grossMargin / peer, 0, 1.5);
}

// FCF margin averaged over up to four years (smooths one-off cash items), then adjusted to
// an unlevered (FCFF) basis: add back after-tax interest, optionally treat stock comp as a cost.
export function baseFcfMargin(inp, { subtractSbc = true, taxRate = 0.21 } = {}) {
    const fcf = (inp.fcfHistory || []).slice(0, 4);
    const rev = (inp.revenueHistory || []).slice(0, 4);
    const margins = fcf.map((f, i) => (fin(f) && fin(rev[i]) && rev[i] > 0 ? f / rev[i] : null)).filter(fin);
    if (!margins.length) return null;
    let m = margins.reduce((a, b) => a + b, 0) / margins.length;
    const latestRev = rev.find(fin);
    if (latestRev > 0) {
        if (subtractSbc && fin(inp.sbc)) m -= inp.sbc / latestRev;
        if (fin(inp.interestExpense)) m += (Math.abs(inp.interestExpense) * (1 - taxRate)) / latestRev;
    }
    return m;
}

function historicalCagr(series, years = 3) {
    const s = (series || []).filter(fin);
    if (s.length < 2) return null;
    const n = Math.min(years, s.length - 1);
    if (!(s[0] > 0 && s[n] > 0)) return null;
    return (s[0] / s[n]) ** (1 / n) - 1;
}

// ─── Default assumptions ───────────────────────────────────────
export function defaultAssumptions(inp) {
    const warnings = [];
    const profile = classifyCompany(inp);

    const riskFreeRate = fin(inp.riskFreeRate) ? inp.riskFreeRate : 0.0425;
    if (!fin(inp.riskFreeRate)) warnings.push('10-year Treasury yield unavailable; risk-free rate set to 4.25%.');
    const equityRiskPremium = 0.045; // close to current implied ERP estimates (≈4–5%)

    const rawBeta = fin(inp.beta) ? inp.beta : 1;
    if (!fin(inp.beta)) warnings.push('Beta unavailable; market beta of 1.0 assumed.');
    const beta = round(clamp(0.67 * rawBeta + 0.33, 0.6, 2.0), 3); // Blume-adjusted

    const taxRate = fin(inp.taxRate) && inp.taxRate > 0.05 ? clamp(inp.taxRate, 0.1, 0.3) : 0.21;

    let costOfDebtPreTax = riskFreeRate + 0.01;
    if (fin(inp.interestExpense) && fin(inp.totalDebt) && inp.totalDebt > 0 && profile !== 'bank') {
        costOfDebtPreTax = clamp(Math.abs(inp.interestExpense) / inp.totalDebt, riskFreeRate, riskFreeRate + 0.06);
    } else if (profile !== 'bank') {
        warnings.push('Interest expense not reported; pre-tax cost of debt set to risk-free + 1%.');
    }

    const debt = fin(inp.totalDebt) ? inp.totalDebt : 0;
    const equity = fin(inp.marketCap) ? inp.marketCap : 0;
    const debtWeight = debt + equity > 0 ? round(debt / (debt + equity), 4) : 0;

    // Mid-term (years 2–5) growth blends history with next-year revenue and EPS consensus
    const growthInputs = [historicalCagr(inp.revenueHistory), inp.consensusRevenueGrowth, inp.consensusEpsGrowth].filter(fin);
    const stage1Growth = round(growthInputs.length ? clamp(growthInputs.reduce((a, b) => a + b, 0) / growthInputs.length, -0.05, 0.25) : 0.04, 4);
    if (!growthInputs.length) warnings.push('No consensus or historical growth data; mid-term growth set to 4%.');
    const nearTermGrowth = round(fin(inp.consensusRevenueGrowth) ? clamp(inp.consensusRevenueGrowth, -0.2, 0.5) : stage1Growth, 4);

    const terminalGrowth = round(Math.min(0.03, riskFreeRate), 4);
    const fcfMargin = round(baseFcfMargin(inp, { subtractSbc: true, taxRate }), 4);

    const costOfEquity = riskFreeRate + beta * equityRiskPremium;
    const roe0 = fin(inp.roe) ? clamp(inp.roe, -0.1, 0.35) : null;
    const longRunRoe = roe0 != null ? round(costOfEquity + 0.5 * (roe0 - costOfEquity), 4) : null;

    const payout = fin(inp.payoutRatio) ? clamp(inp.payoutRatio, 0, 1) : null;
    let dividendGrowth;
    if (profile === 'reit') dividendGrowth = fin(inp.consensusRevenueGrowth) ? clamp(inp.consensusRevenueGrowth, 0, 0.06) : 0.03;
    else if (roe0 != null && payout != null) dividendGrowth = clamp(roe0 * (1 - payout), 0, 0.08);
    else dividendGrowth = 0.03;

    const pm = inp.peerMultiples || {};
    const bench = SECTOR_BENCHMARKS[inp.sector] || SECTOR_BENCHMARKS.default;
    const pick = (key, benchKey = key) => (fin(pm[key]?.median) && pm[key].median > 0 ? pm[key].median : bench[benchKey] ?? SECTOR_BENCHMARKS.default[benchKey]);
    if (pm.source !== 'peers') warnings.push('Live peer multiples unavailable; sector benchmark multiples used.');

    const multiples = {
        forwardPE: round(pick('forwardPE'), 2),
        evEbitda: round(pick('evEbitda'), 2),
        evRevenue: round(pick('evRevenue') * marginScale(inp), 3),
        priceToBook: round(pick('priceToBook'), 2),
        pFfo: round(bench.pFfo ?? SECTOR_BENCHMARKS.default.pFfo, 2),
    };
    if (inp.currency && inp.currency !== 'USD') {
        warnings.push(`Discount rate uses the US Treasury yield and multiples come from US peers. For a ${inp.currency} listing, set a local risk-free rate and local multiples before relying on this value.`);
    }
    if (profile === 'unprofitable' && marginScale(inp) !== 1) {
        warnings.push(`Peer EV/Sales multiple of ${pick('evRevenue').toFixed(1)}× scaled to ${multiples.evRevenue.toFixed(1)}× for gross margin (${(inp.grossMargin * 100).toFixed(0)}% against ${(inp.peerMultiples.grossMargin.median * 100).toFixed(0)}% for peers).`);
    }
    if (profile === 'reit') warnings.push('FFO approximated as net income + D&A (gains on property sales not removed).');
    if (inp.reportingCurrency && inp.currency && inp.reportingCurrency !== inp.currency && fin(inp.fxRate)) {
        warnings.push(`Financial statements converted from ${inp.reportingCurrency} to ${inp.currency} at ${inp.fxRate.toPrecision(4)}; per-share values are per traded share (ADR).`);
    }

    return {
        profile,
        riskFreeRate: round(riskFreeRate, 4),
        equityRiskPremium,
        beta,
        rawBeta: round(rawBeta, 3),
        costOfDebtPreTax: round(costOfDebtPreTax, 4),
        taxRate: round(taxRate, 4),
        debtWeight,
        nearTermGrowth,
        stage1Growth,
        terminalGrowth,
        fcfMargin,
        subtractSbc: true,
        projectionYears: 10,
        longRunRoe,
        dividendGrowth: round(dividendGrowth, 4),
        multiples,
        weights: { ...BASE_WEIGHTS[profile] },
        enabled: Object.fromEntries(Object.keys(METHOD_LABELS).map(k => [k, true])),
        scenarioProbabilities: { bear: 0.25, base: 0.5, bull: 0.25 },
        warnings,
    };
}

export function derivedRates(a) {
    const costOfEquity = a.riskFreeRate + a.beta * a.equityRiskPremium;
    const costOfDebtAfterTax = a.costOfDebtPreTax * (1 - a.taxRate);
    const wacc = Math.max(0.05, (1 - a.debtWeight) * costOfEquity + a.debtWeight * costOfDebtAfterTax);
    return { costOfEquity, costOfDebtAfterTax, wacc };
}

// ─── Individual lenses ─────────────────────────────────────────
function equityBridge(inp, ev) {
    const debt = fin(inp.totalDebt) ? inp.totalDebt : 0;
    const cash = fin(inp.totalCash) ? inp.totalCash : 0;
    return (ev - debt + cash) / inp.sharesOut;
}

// Growth path: year 1 = nearGrowth, years 2–5 = growth, years 6–N fade linearly to terminal.
export function growthPath(nearGrowth, growth, terminalGrowth, years = 10) {
    const near = fin(nearGrowth) ? nearGrowth : growth;
    const fadeStart = Math.min(5, years - 1);
    return Array.from({ length: years }, (_, i) => {
        const t = i + 1;
        if (t === 1) return near;
        if (t <= fadeStart) return growth;
        return growth + ((terminalGrowth - growth) * (t - fadeStart)) / (years - fadeStart);
    });
}

export function runDcf(inp, { nearGrowth, growth, margin, wacc, terminalGrowth, years = 10 }) {
    if (!(fin(inp.revenue) && inp.revenue > 0 && fin(margin) && margin > 0 && inp.sharesOut > 0)) return null;
    if (!(wacc > terminalGrowth + 0.01)) return null;
    let rev = inp.revenue;
    let pv = 0;
    let lastFcff = 0;
    const projections = [];
    const path = growthPath(nearGrowth, growth, terminalGrowth, years);
    for (let t = 1; t <= years; t++) {
        const g = path[t - 1];
        rev *= 1 + g;
        const fcff = rev * margin;
        const df = 1 / (1 + wacc) ** (t - 0.5); // mid-year convention
        pv += fcff * df;
        lastFcff = fcff;
        projections.push({ year: t, growth: round(g, 4), revenue: round(rev, 0), fcff: round(fcff, 0), presentValue: round(fcff * df, 0) });
    }
    const terminalValue = (lastFcff * (1 + terminalGrowth)) / (wacc - terminalGrowth);
    const pvTerminal = terminalValue / (1 + wacc) ** years;
    const ev = pv + pvTerminal;
    const ebitdaMargin = fin(inp.ebitda) && inp.ebitda > 0 ? inp.ebitda / inp.revenue : null;
    const terminalEbitda = ebitdaMargin ? rev * (1 + terminalGrowth) * ebitdaMargin : null;
    return {
        value: equityBridge(inp, ev),
        enterpriseValue: ev,
        pvExplicit: pv,
        pvTerminal,
        terminalShare: pvTerminal / ev,
        impliedExitMultiple: terminalEbitda ? terminalValue / terminalEbitda : null,
        projections,
    };
}

export function reverseDcf(inp, a, wacc) {
    const margin = a.fcfMargin;
    // Solves for the years 2–5 growth rate (year 1 stays at consensus)
    const f = (g) => runDcf(inp, { nearGrowth: a.nearTermGrowth, growth: g, margin, wacc, terminalGrowth: a.terminalGrowth, years: a.projectionYears })?.value;
    let lo = -0.3, hi = 0.8;
    const vLo = f(lo), vHi = f(hi);
    if (!fin(vLo) || !fin(vHi) || !(inp.price > 0)) return null;
    if (inp.price < vLo) return { impliedGrowth: lo, bound: 'below' };
    if (inp.price > vHi) return { impliedGrowth: hi, bound: 'above' };
    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        if (f(mid) < inp.price) lo = mid; else hi = mid;
    }
    return { impliedGrowth: (lo + hi) / 2, bound: null };
}

export function runResidualIncome(inp, { costOfEquity, longRunRoe, years = 10 }) {
    if (!(fin(inp.bvps) && inp.bvps > 0 && fin(inp.roe) && fin(longRunRoe))) return null;
    const roe0 = clamp(inp.roe, -0.1, 0.35);
    const retention = 1 - (fin(inp.payoutRatio) ? clamp(inp.payoutRatio, 0, 1) : 0.4);
    let bv = inp.bvps;
    let value = inp.bvps;
    for (let t = 1; t <= years; t++) {
        const roe = roe0 + ((longRunRoe - roe0) * t) / years;
        value += ((roe - costOfEquity) * bv) / (1 + costOfEquity) ** t;
        bv *= 1 + roe * retention;
    }
    // Excess return at the long-run ROE persists as a flat perpetuity (no growth).
    value += ((longRunRoe - costOfEquity) * bv) / costOfEquity / (1 + costOfEquity) ** years;
    return { value, impliedPB: value / inp.bvps };
}

export function runDdm(inp, { costOfEquity, dividendGrowth, terminalGrowth, years = 5 }) {
    if (!(fin(inp.dividendPerShare) && inp.dividendPerShare > 0)) return null;
    if (!(costOfEquity > terminalGrowth + 0.01)) return null;
    let d = inp.dividendPerShare;
    let pv = 0;
    for (let t = 1; t <= years; t++) {
        d *= 1 + dividendGrowth;
        pv += d / (1 + costOfEquity) ** t;
    }
    const tv = (d * (1 + terminalGrowth)) / (costOfEquity - terminalGrowth);
    return { value: pv + tv / (1 + costOfEquity) ** years };
}

function multipleRange(inp, key, base) {
    const pm = inp.peerMultiples?.[key];
    if (fin(pm?.p25) && fin(pm?.p75) && fin(pm?.median) && pm.median > 0) {
        return { bear: base * (pm.p25 / pm.median), base, bull: base * (pm.p75 / pm.median) };
    }
    return { bear: base * 0.85, base, bull: base * 1.15 };
}

function compsValue(inp, method, multiple) {
    switch (method) {
        case 'pe': {
            const eps = fin(inp.epsForward) && inp.epsForward > 0 ? inp.epsForward : fin(inp.epsTTM) && inp.epsTTM > 0 ? inp.epsTTM : null;
            return eps ? eps * multiple : null;
        }
        case 'evEbitda':
            return fin(inp.ebitda) && inp.ebitda > 0 ? equityBridge(inp, inp.ebitda * multiple) : null;
        case 'evRevenue':
            return fin(inp.revenue) && inp.revenue > 0 ? equityBridge(inp, inp.revenue * multiple) : null;
        case 'pb':
            return fin(inp.bvps) && inp.bvps > 0 ? inp.bvps * multiple : null;
        case 'pffo': {
            const ffo = fin(inp.netIncome) && fin(inp.dAndA) ? inp.netIncome + inp.dAndA : null;
            return ffo && ffo > 0 ? (ffo / inp.sharesOut) * multiple : null;
        }
        default:
            return null;
    }
}

const COMPS_KEYS = { pe: 'forwardPE', evEbitda: 'evEbitda', evRevenue: 'evRevenue', pb: 'priceToBook', pffo: 'pFfo' };

// ─── Main entry point ──────────────────────────────────────────
export function valueCompany(inp, assumptions) {
    if (!inp || inp.quoteType && inp.quoteType !== 'EQUITY') {
        return { applicable: false, reason: 'Fair value models apply to individual companies, not ETFs, funds or indexes.' };
    }
    if (!(inp.price > 0 && inp.sharesOut > 0)) {
        return { applicable: false, reason: 'Price or share count unavailable.' };
    }

    const a = assumptions || defaultAssumptions(inp);
    const { costOfEquity, costOfDebtAfterTax, wacc } = derivedRates(a);
    const isBank = a.profile === 'bank';
    const isReit = a.profile === 'reit';

    // Scenario shifts: bear / base / bull
    const g = a.stage1Growth;
    const gShift = Math.max(0.03, Math.abs(g) * 0.35);
    const ng = fin(a.nearTermGrowth) ? a.nearTermGrowth : g;
    const shifts = {
        bear: { ng: ng - gShift / 2, g: g - gShift, margin: 0.9, rate: 0.005, tg: -0.005, roe: -0.015, divG: -0.02, mult: 'bear' },
        base: { ng, g, margin: 1, rate: 0, tg: 0, roe: 0, divG: 0, mult: 'base' },
        bull: { ng: ng + gShift / 2, g: g + gShift, margin: 1.1, rate: -0.005, tg: 0.005, roe: 0.015, divG: 0.02, mult: 'bull' },
    };

    const methods = {};
    const addMethod = (key, scenarioValues, details = {}, reason = null) => {
        // Equity cannot be worth less than zero, so a negative bear case is 0 (not dropped).
        // A negative base case makes the method unusable; say why instead of hiding it.
        const base = scenarioValues?.base;
        const usable = fin(base) && base > 0;
        const vals = Object.fromEntries(SCENARIOS.map(s => [s, usable && fin(scenarioValues[s]) ? Math.max(0, scenarioValues[s]) : null]));
        if (fin(base) && base <= 0) reason = 'Net debt exceeds the estimated enterprise value, so this method implies no equity value. Leaving it out makes the blend more optimistic.';
        methods[key] = {
            key,
            label: METHOD_LABELS[key],
            applicable: vals.base != null,
            reason: vals.base != null ? null : reason,
            ...vals,
            details,
        };
    };

    // DCF
    if (isBank) {
        addMethod('dcf', null, {}, 'Not used for banks and insurers: debt is operating capital, so free cash flow is not meaningful.');
    } else if (isReit) {
        addMethod('dcf', null, {}, 'Not used for REITs: property acquisitions sit outside capex, so reported free cash flow overstates distributable cash. FFO and dividends are used instead.');
    } else {
        const runs = {};
        for (const s of SCENARIOS) {
            const sh = shifts[s];
            runs[s] = runDcf(inp, {
                nearGrowth: sh.ng,
                growth: sh.g,
                margin: fin(a.fcfMargin) ? a.fcfMargin * sh.margin : null,
                wacc: wacc + sh.rate,
                terminalGrowth: a.terminalGrowth + sh.tg,
                years: a.projectionYears,
            });
        }
        const base = runs.base;
        addMethod('dcf', { bear: runs.bear?.value, base: base?.value, bull: runs.bull?.value }, base ? {
            enterpriseValue: base.enterpriseValue,
            pvExplicit: base.pvExplicit,
            pvTerminal: base.pvTerminal,
            terminalShare: base.terminalShare,
            impliedExitMultiple: base.impliedExitMultiple,
            projections: base.projections,
        } : {}, !(a.fcfMargin > 0) ? 'Free cash flow is negative or unavailable, so a DCF would not be meaningful.' : 'Insufficient revenue or share data for a DCF.');
    }

    // Trading comparables
    const compsFor = isBank ? ['pe', 'pb'] : isReit ? ['evEbitda', 'pffo'] : ['pe', 'evEbitda', 'evRevenue'];
    for (const key of ['pe', 'evEbitda', 'evRevenue', 'pb', 'pffo']) {
        if (!compsFor.includes(key)) continue;
        const mk = COMPS_KEYS[key];
        const baseMultiple = a.multiples?.[mk];
        const noSales = key === 'evRevenue' && a.profile === 'unprofitable' ? salesNotMeaningful(inp, a.fcfMargin) : null;
        if (noSales) { addMethod(key, null, {}, noSales); continue; }
        if (!fin(baseMultiple) || baseMultiple <= 0) { addMethod(key, null, {}, 'No multiple available.'); continue; }
        const range = multipleRange(inp, mk, baseMultiple);
        const peer = inp.peerMultiples?.[mk];
        addMethod(key, {
            bear: compsValue(inp, key, range.bear),
            base: compsValue(inp, key, range.base),
            bull: compsValue(inp, key, range.bull),
        }, {
            multiple: baseMultiple,
            multipleLow: range.bear,
            multipleHigh: range.bull,
            peerCount: peer?.n ?? null,
            source: fin(peer?.median) && key !== 'pffo' ? 'peers' : 'benchmark',
        }, key === 'pe' ? 'Earnings are negative or unavailable.' : key === 'evEbitda' ? 'EBITDA is negative or unavailable.' : key === 'pffo' ? 'FFO could not be estimated.' : 'Required data unavailable.');
    }

    // Residual income (banks)
    if (isBank) {
        const vals = {};
        for (const s of SCENARIOS) {
            vals[s] = runResidualIncome(inp, { costOfEquity: costOfEquity + shifts[s].rate, longRunRoe: fin(a.longRunRoe) ? a.longRunRoe + shifts[s].roe : null })?.value;
        }
        addMethod('ri', vals, { bookValuePerShare: inp.bvps, roe: inp.roe, longRunRoe: a.longRunRoe, costOfEquity }, 'Book value or ROE unavailable.');
    }

    // Dividend discount
    const yieldPct = fin(inp.dividendPerShare) && inp.price > 0 ? inp.dividendPerShare / inp.price : 0;
    // Banks return most capital via buybacks, so DDM only anchors value when payout is substantial
    const minPayout = isBank ? 0.35 : 0;
    const ddmUsable = yieldPct >= 0.01 && (isReit || (fin(inp.payoutRatio) && inp.payoutRatio <= 1.0 && inp.payoutRatio >= minPayout));
    if (a.weights.ddm != null) {
        if (!ddmUsable) {
            addMethod('ddm', null, {}, yieldPct < 0.01 ? 'Dividend yield below 1%, too small to anchor value.' : isBank && inp.payoutRatio < minPayout ? 'Payout ratio below 35%; capital is returned mainly through buybacks, which a DDM ignores.' : 'Payout ratio above 100% of earnings; dividend not covered.');
        } else {
            const vals = {};
            for (const s of SCENARIOS) {
                vals[s] = runDdm(inp, { costOfEquity: costOfEquity + shifts[s].rate, dividendGrowth: a.dividendGrowth + shifts[s].divG, terminalGrowth: a.terminalGrowth + shifts[s].tg })?.value;
            }
            addMethod('ddm', vals, { dividendPerShare: inp.dividendPerShare, dividendYield: yieldPct, dividendGrowth: a.dividendGrowth, costOfEquity }, 'Dividend data unavailable.');
        }
    }

    // Weights: renormalise across methods that are applicable and enabled
    const active = Object.values(methods).filter(m => m.applicable && a.enabled?.[m.key] !== false && (a.weights[m.key] || 0) > 0);
    const totalW = active.reduce((s, m) => s + a.weights[m.key], 0);
    for (const m of Object.values(methods)) {
        m.included = active.includes(m);
        m.weight = m.included && totalW > 0 ? a.weights[m.key] / totalW : 0;
    }

    const blended = {};
    for (const s of SCENARIOS) {
        blended[s] = totalW > 0 ? active.reduce((sum, m) => sum + (m[s] ?? m.base) * m.weight, 0) : null;
    }
    const p = a.scenarioProbabilities;
    blended.probabilityWeighted = blended.base != null ? blended.bear * p.bear + blended.base * p.base + blended.bull * p.bull : null;

    // Sensitivity: DCF value across WACC × terminal growth
    let sensitivity = null;
    if (methods.dcf?.applicable) {
        const waccSteps = [-0.01, -0.005, 0, 0.005, 0.01].map(d => wacc + d);
        const tgSteps = [-0.005, -0.0025, 0, 0.0025, 0.005].map(d => a.terminalGrowth + d);
        sensitivity = {
            wacc: waccSteps,
            terminalGrowth: tgSteps,
            values: waccSteps.map(w => tgSteps.map(t => {
                const v = runDcf(inp, { nearGrowth: a.nearTermGrowth, growth: a.stage1Growth, margin: a.fcfMargin, wacc: w, terminalGrowth: t, years: a.projectionYears })?.value;
                return fin(v) && v > 0 ? v : null;
            })),
        };
    }

    const rev = methods.dcf?.applicable ? reverseDcf(inp, a, wacc) : null;

    // Verdict and confidence
    const upside = blended.base != null ? blended.base / inp.price - 1 : null;
    let verdict = null;
    if (upside != null) {
        if (upside >= 0.25) verdict = { label: 'Significantly Undervalued', tone: 'strong-positive' };
        else if (upside >= 0.1) verdict = { label: 'Undervalued', tone: 'positive' };
        else if (upside > -0.1) verdict = { label: 'Fairly Valued', tone: 'neutral' };
        else if (upside > -0.25) verdict = { label: 'Overvalued', tone: 'negative' };
        else verdict = { label: 'Significantly Overvalued', tone: 'strong-negative' };
    }
    const baseVals = active.map(m => m.base);
    let confidence = null;
    if (baseVals.length) {
        const mean = baseVals.reduce((s, v) => s + v, 0) / baseVals.length;
        const sd = Math.sqrt(baseVals.reduce((s, v) => s + (v - mean) ** 2, 0) / baseVals.length);
        const dispersion = mean > 0 ? sd / mean : null;
        let level = 'Low';
        // Agreement only means something between independent lenses built on real peers: P/E and
        // EV/EBITDA alone share the same earnings, and sector benchmarks are only a rough stand-in
        const comparable = a.profile !== 'earnings' && inp.peerMultiples?.source === 'peers';
        if (!comparable) level = 'Low';
        else if (baseVals.length >= 3 && dispersion < 0.2) level = 'High';
        else if (baseVals.length >= 2 && dispersion < 0.4) level = 'Medium';
        confidence = { level, methodCount: baseVals.length, dispersion };
    }

    return {
        applicable: true,
        // Set only when no method could be used
        reason: active.length ? null : (a.profile === 'unprofitable' && methods.evRevenue?.reason) || 'Not enough data for a fair value.',
        symbol: inp.symbol,
        currency: inp.currency || 'USD',
        price: inp.price,
        profile: a.profile,
        profileLabel: PROFILE_LABELS[a.profile],
        rates: { costOfEquity, costOfDebtAfterTax, wacc },
        methods,
        blended,
        upside,
        verdict,
        confidence,
        sensitivity,
        reverseDcf: rev,
        analystTargets: inp.analystTargets || null,
        warnings: a.warnings || [],
    };
}
