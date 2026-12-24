// Shared number formatting. Every helper returns 'N/A' for null, undefined, NaN or ±Infinity,
// so no section can render "NaN%", "$undefined" or a raw floating-point value.

export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const NA = 'N/A';

const symbolCache = {};
function currencySymbol(currency = 'USD') {
    if (!symbolCache[currency]) {
        try {
            symbolCache[currency] = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
                .formatToParts(0).find(p => p.type === 'currency')?.value || `${currency} `;
        } catch {
            symbolCache[currency] = `${currency} `;
        }
    }
    return symbolCache[currency];
}

/** Price-style money: $1,234.56. Values under 1 keep more precision ($0.0421). */
export function fmtMoney(v, currency = 'USD', dp) {
    if (!isNum(v)) return NA;
    const digits = dp ?? (Math.abs(v) > 0 && Math.abs(v) < 1 ? 4 : 2);
    const sign = v < 0 ? '-' : '';
    return `${sign}${currencySymbol(currency)}${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Large money in compact form: $4.98T, $136.1B, $250M, $12,340. */
export function fmtCompactMoney(v, currency = 'USD', digits = 2) {
    if (!isNum(v)) return NA;
    const a = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    const sym = currencySymbol(currency);
    if (a >= 1e12) return `${sign}${sym}${(a / 1e12).toFixed(digits)}T`;
    if (a >= 1e9) return `${sign}${sym}${(a / 1e9).toFixed(digits)}B`;
    if (a >= 1e6) return `${sign}${sym}${(a / 1e6).toFixed(1)}M`;
    return `${sign}${sym}${Math.round(a).toLocaleString('en-US')}`;
}

/** Plain compact number (shares, volume): 14.53B, 2.1M. */
export function fmtCompact(v) {
    if (!isNum(v)) return NA;
    const a = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    if (a >= 1e12) return `${sign}${(a / 1e12).toFixed(2)}T`;
    if (a >= 1e9) return `${sign}${(a / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${sign}${(a / 1e6).toFixed(2)}M`;
    if (a >= 1e3) return `${sign}${(a / 1e3).toFixed(1)}K`;
    return `${sign}${a.toFixed(0)}`;
}

/** Decimal ratio to percent: 0.1234 → "12.3%". With sign: true → "+12.3%". */
export function fmtPct(v, dp = 1, { sign = false } = {}) {
    if (!isNum(v)) return NA;
    const s = (v * 100).toFixed(dp);
    return `${sign && v > 0 ? '+' : ''}${s}%`;
}

/** A value that is already in percent units (e.g. Yahoo's changePercent): 1.23 → "1.23%". */
export function fmtPctPoints(v, dp = 2, { sign = false } = {}) {
    if (!isNum(v)) return NA;
    return `${sign && v > 0 ? '+' : ''}${v.toFixed(dp)}%`;
}

/** Valuation multiple: 18.8 → "18.8×". */
export function fmtMultiple(v, dp = 1) {
    if (!isNum(v)) return NA;
    return `${v.toFixed(dp)}×`;
}

export function fmtNum(v, dp = 2) {
    if (!isNum(v)) return NA;
    return v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/** Upside of a target vs. price as a signed percent, or N/A. */
export function fmtUpside(target, price, dp = 1) {
    if (!isNum(target) || !isNum(price) || price <= 0) return NA;
    return fmtPct(target / price - 1, dp, { sign: true });
}

export const toneOf = (v) => (!isNum(v) ? 'neutral' : v > 0 ? 'positive' : v < 0 ? 'negative' : 'neutral');
