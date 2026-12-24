import { useState, useEffect } from 'react';
import { StarButton } from './Account';
import { fmtMoney, fmtCompactMoney, fmtPct, fmtMultiple, fmtNum, isNum } from '../utils/format';

const METRICS = [
    { key: 'marketCap', label: 'Market Cap', format: (v, cur) => fmtCompactMoney(v, cur) },
    { key: 'trailingPE', label: 'P/E Ratio', format: v => fmtMultiple(v) },
    { key: 'forwardPE', label: 'Forward P/E', format: v => fmtMultiple(v) },
    { key: 'priceToBook', label: 'P/B Ratio', format: v => fmtMultiple(v, 2) },
    { key: 'dividendYield', label: 'Div. Yield', format: v => fmtPct(v) },
    { key: 'revenueGrowth', label: 'Rev. Growth', format: v => fmtPct(v) },
    { key: 'profitMargins', label: 'Profit Margin', format: v => fmtPct(v) },
    { key: 'returnOnEquity', label: 'ROE', format: v => fmtPct(v) },
    { key: 'beta', label: 'Beta', format: v => fmtNum(v, 2) },
];

export default function PeerComparison({ ticker, quote, financials }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        setLoading(true);
        fetch(`/api/peers/${ticker}`)
            .then(async r => { if (!r.ok) throw new Error(await r.text()); return r.json(); })
            .then(d => { setData(d); setLoading(false); })
            .catch(() => setLoading(false));
    }, [ticker]);

    if (loading) return <div className="peers-loading"><div className="spinner" /></div>;
    if (!data || !data.peers || data.peers.length === 0) return <div className="section-card"><h3>Peer Comparison</h3><p className="no-data">No peer group available for this security.</p></div>;

    // Build the comparison array with the current stock first
    const currentStock = {
        symbol: ticker,
        name: quote?.shortName || quote?.longName || ticker,
        price: quote?.price,
        marketCap: quote?.marketCap,
        trailingPE: quote?.trailingPE,
        forwardPE: quote?.forwardPE,
        priceToBook: quote?.priceToBook,
        dividendYield: quote?.dividendYield,
        currency: quote?.currency,
        revenueGrowth: financials?.financialData?.revenueGrowth,
        profitMargins: financials?.financialData?.profitMargins,
        returnOnEquity: financials?.financialData?.returnOnEquity,
        beta: quote?.beta,
        isCurrent: true,
    };

    const allStocks = [currentStock, ...data.peers];

    return (
        <div className="peer-container">
            <div className="peer-header">
                <h3>Peer Comparison</h3>
                <span className="peer-sector">{data.sector} — {data.industry}</span>
            </div>
            <div className="peer-table-wrapper">
                <table className="peer-table">
                    <thead>
                        <tr>
                            <th className="sticky-col">Company</th>
                            <th>Price</th>
                            {METRICS.map(m => (
                                <th key={m.key}>{m.label}</th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {allStocks.map(stock => (
                            <tr key={stock.symbol} className={stock.isCurrent ? 'current-stock' : ''}>
                                <td className="sticky-col">
                                    <div className="peer-cell-with-star">
                                        <StarButton symbol={stock.symbol} />
                                        <div className="peer-name-cell">
                                            <span className="peer-symbol">{stock.symbol}</span>
                                            <span className="peer-company-name">{stock.name}</span>
                                        </div>
                                    </div>
                                </td>
                                <td>{fmtMoney(stock.price, stock.currency)}</td>
                                {METRICS.map(m => {
                                    const val = stock[m.key];
                                    return (
                                        <td key={m.key} className={getMetricClass(m.key, val, allStocks)}>
                                            {m.format(val, stock.currency)}
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function getMetricClass(key, val, allStocks) {
    if (!isNum(val) || key === 'marketCap') return ''; // size is not better or worse
    const vals = allStocks.map(s => s[key]).filter(isNum);
    if (vals.length < 2) return '';

    const sorted = [...vals].sort((a, b) => a - b);
    const isLowerBetter = ['trailingPE', 'forwardPE', 'priceToBook', 'beta'].includes(key);

    if (isLowerBetter) {
        if (val === sorted[0]) return 'best-value';
        if (val === sorted[sorted.length - 1]) return 'worst-value';
    } else {
        if (val === sorted[sorted.length - 1]) return 'best-value';
        if (val === sorted[0]) return 'worst-value';
    }
    return '';
}
