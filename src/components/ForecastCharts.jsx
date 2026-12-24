import { useState, useEffect } from 'react';
import { fmtMoney, fmtCompactMoney, isNum } from '../utils/format';

function formatValue(val, type, currency) {
    return type === 'revenue' ? fmtCompactMoney(val, currency, 1) : fmtMoney(val, currency);
}

function BarChart({ data, type, label, currency }) {
    if (!data || data.length === 0) return null;

    const values = data.map(d => d.value).filter(isNum);
    if (values.length === 0) return null;
    const maxVal = Math.max(...values.map(Math.abs));
    if (maxVal === 0) return null;

    return (
        <div className="forecast-chart">
            <h4>{label}</h4>
            <div className="bar-chart">
                {data.map((item, i) => {
                    const height = maxVal > 0 ? (Math.abs(item.value) / maxVal) * 100 : 0;
                    const isEstimate = item.type === 'estimate';
                    return (
                        <div key={i} className="bar-col">
                            <div className="bar-value">{formatValue(item.value, type, currency)}</div>
                            <div className="bar-track">
                                <div
                                    className={`bar-fill ${isEstimate ? 'estimate' : 'actual'} ${item.value < 0 ? 'negative' : ''}`}
                                    style={{ height: `${Math.max(height, 4)}%` }}
                                />
                            </div>
                            <div className={`bar-label ${isEstimate ? 'estimate-label' : ''}`}>
                                {isEstimate ? item.year.replace(/E$/, '') : item.year}
                                {isEstimate && <span className="est-badge">Est</span>}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export default function ForecastCharts({ ticker }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        setLoading(true);
        fetch(`/api/analyst/${ticker}`)
            .then(async r => { if (!r.ok) throw new Error(await r.text()); return r.json(); })
            .then(d => { setData(d); setLoading(false); })
            .catch(() => setLoading(false));
    }, [ticker]);

    if (loading) return <div className="forecast-loading"><div className="spinner" /></div>;
    if (!data) return null;

    const revenueData = (data.revenueHistory || []).filter(d => isNum(d.value));
    const epsData = (data.epsHistory || []).filter(d => isNum(d.value));

    if (revenueData.length === 0 && epsData.length === 0) return null;

    return (
        <div className="forecast-container">
            <h3>Fiscal-Year Actuals & Consensus</h3>
            <div className="forecast-grid">
                <BarChart data={revenueData} type="revenue" label={`Revenue${data.revenueCurrency && data.revenueCurrency !== data.epsCurrency ? ` (${data.revenueCurrency})` : ''}`} currency={data.revenueCurrency} />
                <BarChart data={epsData} type="eps" label="EPS" currency={data.epsCurrency} />
            </div>
            {epsData.some(d => d.type === 'actual') && <p className="fv-disclaimer">Past EPS is approximated as net income ÷ average shares.</p>}
        </div>
    );
}
