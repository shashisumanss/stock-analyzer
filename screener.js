// Pure ranking rules for the market screener

export const NEAR_PCT = 10;          // "near" a 52-week high or low means within this many percent of it
export const PENNY_MAX_PRICE = 5;    // the SEC's usual definition of a penny stock
const MIN_PICK_SCORE = 4;            // out of 7
const MAX_CREDIBLE_UPSIDE = 2;       // targets above 3x the price are nearly always stale (e.g. set before a reverse split)

const num = (v) => typeof v === 'number' && Number.isFinite(v);

export function analystUpside(stock) {
    if (!num(stock.targetMeanPrice) || stock.targetMeanPrice <= 0 || !(stock.price > 0)) return null;
    const upside = stock.targetMeanPrice / stock.price - 1;
    return upside <= MAX_CREDIBLE_UPSIDE ? upside : null;
}

export function scoreStock(stock) {
    let score = 0;
    const reasons = [];
    if (['buy', 'strong_buy'].includes(stock.recommendationKey)) { score += 3; reasons.push('Analysts rate it Buy'); }
    if (stock.revenueGrowth > 0.1) { score += 2; reasons.push('Revenue growth above 10%'); }
    if (stock.profitMargins > 0.15) { score += 1; reasons.push('Profit margin above 15%'); }
    if (stock.returnOnEquity > 0.15) { score += 1; reasons.push('ROE above 15%'); }
    return { score, reasons };
}

export function rankCategory(stocks) {
    const rows = stocks.map(s => {
        const { score, reasons } = scoreStock(s);
        return { ...s, pickScore: score, topPickReason: reasons.join(' • '), analystUpside: analystUpside(s) };
    });
    // A stock with a narrow range can be within 10% of both ends: list it only at the end it is closer to
    const closerToHigh = (s) => Math.abs(s.pctFromHigh) <= s.pctFromLow;
    return {
        nearHigh: rows.filter(s => s.pctFromHigh >= -NEAR_PCT && closerToHigh(s)).sort((a, b) => b.pctFromHigh - a.pctFromHigh),
        nearLow: rows.filter(s => s.pctFromLow <= NEAR_PCT && !closerToHigh(s)).sort((a, b) => a.pctFromLow - b.pctFromLow),
        topPicks: rows.filter(s => s.pickScore >= MIN_PICK_SCORE)
            .sort((a, b) => b.pickScore - a.pickScore || (b.analystUpside ?? -Infinity) - (a.analystUpside ?? -Infinity)).slice(0, 8),
        stockCount: rows.length,
    };
}
