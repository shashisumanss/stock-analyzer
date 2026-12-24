import { useMemo } from 'react';
import { fmtPct, fmtMultiple, fmtCompactMoney, isNum } from '../utils/format';

export default function ProsCons({ quote, financials }) {
    const { pros, cons } = useMemo(() => {
        const fd = financials?.financialData || {};
        const pros = [];
        const cons = [];

        // Revenue Growth
        if (isNum(fd.revenueGrowth)) {
            if (fd.revenueGrowth > 0.1) pros.push(`Strong revenue growth of ${fmtPct(fd.revenueGrowth, 1)} year-over-year`);
            else if (fd.revenueGrowth > 0) pros.push(`Positive revenue growth of ${fmtPct(fd.revenueGrowth, 1)}`);
            else cons.push(`Revenue declining at ${fmtPct(fd.revenueGrowth, 1)} year-over-year`);
        }

        // Earnings Growth
        if (isNum(fd.earningsGrowth)) {
            if (fd.earningsGrowth > 0.1) pros.push(`Earnings growing at ${fmtPct(fd.earningsGrowth, 1)}`);
            else if (fd.earningsGrowth < -0.05) cons.push(`Earnings declining at ${fmtPct(fd.earningsGrowth, 1)}`);
        }

        // Profit Margins
        if (isNum(fd.profitMargins)) {
            if (fd.profitMargins > 0.2) pros.push(`High profit margins of ${fmtPct(fd.profitMargins, 1)}`);
            else if (fd.profitMargins < 0) cons.push(`Company is unprofitable with ${fmtPct(fd.profitMargins, 1)} margins`);
            else if (fd.profitMargins < 0.05) cons.push(`Low profit margins of ${fmtPct(fd.profitMargins, 1)}`);
        }

        // ROE
        if (isNum(fd.returnOnEquity)) {
            if (fd.returnOnEquity > 0.2) pros.push(`Excellent return on equity of ${fmtPct(fd.returnOnEquity, 1)}`);
            else if (fd.returnOnEquity < 0.05) cons.push(`Weak return on equity at ${fmtPct(fd.returnOnEquity, 1)}`);
        }

        // Free Cash Flow
        if (isNum(fd.freeCashflow)) {
            if (fd.freeCashflow > 1e9) pros.push(`Strong free cash flow of ${fmtCompactMoney(fd.freeCashflow, fd.financialCurrency || 'USD')}`);
            else if (fd.freeCashflow > 0) pros.push(`Positive free cash flow of ${fmtCompactMoney(fd.freeCashflow, fd.financialCurrency || 'USD')}`);
            else cons.push('Negative free cash flow — burning cash');
        }

        // Debt
        if (isNum(fd.debtToEquity)) {
            if (fd.debtToEquity < 30) pros.push(`Low debt-to-equity ratio of ${fd.debtToEquity.toFixed(1)}%`);
            else if (fd.debtToEquity > 150) cons.push(`High debt-to-equity ratio of ${fd.debtToEquity.toFixed(1)}%`);
            else if (fd.debtToEquity > 100) cons.push(`Elevated debt levels with D/E of ${fd.debtToEquity.toFixed(1)}%`);
        }

        // Current Ratio
        if (isNum(fd.currentRatio)) {
            if (fd.currentRatio > 2) pros.push(`Strong liquidity with current ratio of ${fd.currentRatio.toFixed(2)}`);
            else if (fd.currentRatio < 1) cons.push(`Liquidity risk — current ratio below 1.0 (${fd.currentRatio.toFixed(2)})`);
        }

        // Valuation (P/E)
        if (isNum(quote?.trailingPE)) {
            if (quote.trailingPE > 0 && quote.trailingPE < 15) pros.push(`Attractive valuation with P/E of ${fmtMultiple(quote.trailingPE)}`);
            else if (quote.trailingPE > 40) cons.push(`Premium valuation with P/E of ${fmtMultiple(quote.trailingPE)}`);
        }

        // Dividend
        if (quote?.dividendYield != null && quote.dividendYield > 0.02) {
            pros.push(`Pays dividend yield of ${fmtPct(quote.dividendYield, 2)}`);
        }

        // Beta / Volatility
        if (isNum(quote?.beta)) {
            if (quote.beta > 1.5) cons.push(`High volatility with beta of ${quote.beta.toFixed(2)}`);
            else if (quote.beta < 0.8) pros.push(`Low volatility with beta of ${quote.beta.toFixed(2)}`);
        }

        // 52-Week position
        if (quote?.price && quote?.fiftyTwoWeekHigh && quote?.fiftyTwoWeekLow) {
            const pctFromHigh = ((quote.fiftyTwoWeekHigh - quote.price) / quote.fiftyTwoWeekHigh) * 100;
            if (pctFromHigh > 20) cons.push(`Trading ${pctFromHigh.toFixed(0)}% below 52-week high`);
            else if (pctFromHigh < 5) pros.push('Trading near 52-week highs');
        }

        return { pros: pros.slice(0, 5), cons: cons.slice(0, 5) };
    }, [quote, financials]);

    if (pros.length === 0 && cons.length === 0) return null;

    return (
        <div className="pros-cons-container">
            <div className="pros-section">
                <h4 className="pros-title">
                    <span className="indicator-dot green" /> Growth Drivers
                </h4>
                <ul className="pros-list">
                    {pros.map((item, i) => (
                        <li key={i}><span className="bullet green">✓</span> {item}</li>
                    ))}
                    {pros.length === 0 && <li className="empty-item">No significant growth drivers identified</li>}
                </ul>
            </div>
            <div className="cons-section">
                <h4 className="cons-title">
                    <span className="indicator-dot red" /> Challenges
                </h4>
                <ul className="cons-list">
                    {cons.map((item, i) => (
                        <li key={i}><span className="bullet red">✗</span> {item}</li>
                    ))}
                    {cons.length === 0 && <li className="empty-item">No significant challenges identified</li>}
                </ul>
            </div>
        </div>
    );
}
