import React, { useState, useEffect, useRef, Suspense } from 'react';
import MetricCard from './MetricCard';
import FairValueGauge from './FairValueGauge';
import FairValuePanel from './FairValuePanel';
import Scorecard from './Scorecard';
import ProsCons from './ProsCons';
import NewsTab from './NewsTab';
import { StarButton } from './Account';
import { fmtMoney, fmtCompactMoney, fmtCompact, fmtPct, fmtPctPoints, fmtMultiple, fmtNum, isNum } from '../utils/format';

// Lazy load heavy components
const PriceChart = React.lazy(() => import('./PriceChart'));
const AnalystRatings = React.lazy(() => import('./AnalystRatings'));
const ForecastCharts = React.lazy(() => import('./ForecastCharts'));
const PeerComparison = React.lazy(() => import('./PeerComparison'));
const DeepResearch = React.lazy(() => import('./DeepResearch'));

const TABS = ['Overview', 'Fair Value', 'Financials', 'News', 'Peers', 'AI Analysis', 'Deep Research'];

// Fetch JSON and turn non-2xx or {error} bodies into a readable Error
async function fetchJson(url) {
    const r = await fetch(url);
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { throw new Error(r.ok ? 'Unexpected response from server' : `Server error (${r.status})`); }
    if (!r.ok || body?.error) throw new Error(body?.error || `Server error (${r.status})`);
    return body;
}

function FairValueStatus({ state, children }) {
    if (state === 'loading') return <div className="section-card fv-status"><div className="spinner" /><p>Building valuation: peer multiples, DCF and scenarios…</p></div>;
    if (state === 'error') return <div className="section-card fv-status"><p className="no-data">Fair value could not be calculated right now. Try again in a minute.</p></div>;
    return children;
}

export default function StockDashboard({ ticker, onBack }) {
    const [activeTab, setActiveTab] = useState('Overview');
    const tabNavRef = useRef(null);

    // On narrow screens the tab bar scrolls sideways: keep the selected tab in view
    useEffect(() => {
        const nav = tabNavRef.current;
        const btn = nav?.querySelector('.tab-btn.active');
        if (btn) nav.scrollTo({ left: btn.offsetLeft - nav.offsetLeft - (nav.clientWidth - btn.offsetWidth) / 2, behavior: 'smooth' });
    }, [activeTab]);
    const [quote, setQuote] = useState(null);
    const [financials, setFinancials] = useState(null);
    const [fairValue, setFairValue] = useState(null);
    const [fairValueState, setFairValueState] = useState('loading');
    const [aiAnalysis, setAiAnalysis] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    useEffect(() => {
        setLoading(true);
        setError(null);
        setActiveTab('Overview');

        let stale = false; // ignore responses for a ticker the user has left
        setAiAnalysis(null);
        setFairValue(null);
        setFairValueState('loading');

        Promise.all([
            fetchJson(`/api/quote/${ticker}`),
            fetchJson(`/api/financials/${ticker}`).catch(() => null), // funds and new listings may have none
        ])
            .then(([q, f]) => {
                if (stale) return;
                setQuote(q);
                setFinancials(f);
                setLoading(false);
            })
            .catch(err => {
                if (stale) return;
                setError(err.message);
                setLoading(false);
            });

        // Fair value needs peer data and takes longer: load it without blocking the dashboard
        fetchJson(`/api/fair-value/${ticker}`)
            .then(fv => { if (!stale) { setFairValue(fv); setFairValueState('ready'); } })
            .catch(() => { if (!stale) setFairValueState('error'); });

        // Load AI analysis in background
        fetch(`/api/ai-analysis/${ticker}`)
            .then(async r => { if (!r.ok) throw new Error(await r.text()); return r.json(); })
            .then(d => { if (!stale) setAiAnalysis(d); })
            .catch(() => { if (!stale) setAiAnalysis({ failed: true }); });
        return () => { stale = true; };
    }, [ticker]);

    if (loading) {
        return (
            <div className="dashboard-loading">
                <div className="loading-content">
                    <div className="spinner large" />
                    <p>Analyzing <strong>{ticker}</strong>...</p>
                    <span className="loading-sub">Fetching quote and financials</span>
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="dashboard-error">
                <div className="error-content">
                    <span className="error-icon">⚠️</span>
                    <h3>Unable to load data</h3>
                    <p>{error}</p>
                    <button className="back-btn" onClick={onBack}>← Try Another Stock</button>
                </div>
            </div>
        );
    }

    const isPositive = (quote?.change || 0) >= 0;

    return (
        <div className="dashboard">
            <button className="back-btn" onClick={onBack}>← New Search</button>

            {/* Stock header */}
            <div className="stock-header-card">
                <div className="stock-header-left">
                    <div className="stock-title-row">
                        <h1 className="stock-symbol">{quote?.symbol}</h1>
                        <StarButton symbol={quote?.symbol} className="large" />
                        <span className="exchange-badge">{quote?.exchange}</span>
                        {quote?.sector && <span className="sector-badge">{quote.sector}</span>}
                    </div>
                    <p className="stock-company-name">{quote?.longName || quote?.shortName}</p>
                </div>
                <div className="stock-header-right">
                    <span className="stock-price">{fmtMoney(quote?.price, quote?.currency)}</span>
                    {isNum(quote?.change) && (
                        <span className={`stock-change ${isPositive ? 'positive' : 'negative'}`}>
                            {isPositive ? '▲' : '▼'} {fmtMoney(Math.abs(quote.change), quote?.currency, quote.price < 1 ? 4 : 2)} ({fmtPctPoints(Math.abs(quote.changePercent ?? 0))})
                        </span>
                    )}
                    <span className="stock-currency">{quote?.currency}</span>
                </div>
            </div>

            {/* Tab navigation */}
            <div className="tab-nav" ref={tabNavRef}>
                {TABS.map(tab => (
                    <button
                        key={tab}
                        className={`tab-btn ${activeTab === tab ? 'active' : ''}`}
                        onClick={() => setActiveTab(tab)}
                    >
                        {tab}
                    </button>
                ))}
            </div>

            {/* Tab content */}
            <div className="tab-content">
                <Suspense fallback={<div className="dashboard-loading"><div className="loading-content"><div className="spinner large" /></div></div>}>
                    {activeTab === 'Overview' && (
                        <OverviewTab quote={quote} financials={financials} fairValue={fairValue} fairValueState={fairValueState} ticker={ticker} onOpenFairValue={() => setActiveTab('Fair Value')} />
                    )}
                    {activeTab === 'Fair Value' && (
                        <FairValueStatus state={fairValueState}><FairValueTab fairValue={fairValue} /></FairValueStatus>
                    )}
                    {activeTab === 'Financials' && (
                        <FinancialsTab financials={financials} />
                    )}
                    {activeTab === 'News' && (
                        <NewsTab ticker={ticker} />
                    )}
                    {activeTab === 'Peers' && (
                        <PeersTab ticker={ticker} quote={quote} financials={financials} />
                    )}
                    {activeTab === 'AI Analysis' && (
                        <AITab analysis={aiAnalysis} />
                    )}
                    {activeTab === 'Deep Research' && (
                        <DeepResearch ticker={ticker} currency={quote?.currency} />
                    )}
                </Suspense>
            </div>
        </div>
    );
}

/* ─── Overview Tab ─── */
function OverviewTab({ quote, financials, fairValue, fairValueState, ticker, onOpenFairValue }) {
    const cur = quote?.currency || 'USD';
    const fd = financials?.financialData || {};

    return (
        <div className="overview-tab">
            {/* Price Chart */}
            <PriceChart ticker={ticker} currency={cur} />

            {/* Fair Value + Scorecard row */}
            <div className="overview-analysis-row">
                <div className="overview-fair-value">
                    <FairValueStatus state={fairValueState}><FairValueGauge fairValue={fairValue} onOpenDetails={onOpenFairValue} /></FairValueStatus>
                </div>
                <div className="overview-scorecard">
                    <Scorecard quote={quote} financials={financials} />
                </div>
            </div>

            {/* Pros / Cons */}
            <ProsCons quote={quote} financials={financials} />

            {/* Analyst Ratings + Forecasts */}
            <div className="overview-analyst-row">
                <AnalystRatings ticker={ticker} currency={quote?.currency} price={quote?.price} />
                <ForecastCharts ticker={ticker} />
            </div>

            {/* Key Metrics Grid */}
            <div className="section-card">
                <h3>Key Metrics</h3>
                <div className="metrics-grid">
                    <MetricCard label="Market Cap" value={fmtCompactMoney(quote?.marketCap, cur)} />
                    <MetricCard label="P/E Ratio" value={fmtMultiple(quote?.trailingPE, 2)} />
                    <MetricCard label="Forward P/E" value={fmtMultiple(quote?.forwardPE, 2)} />
                    <MetricCard label="EPS (TTM)" value={fmtMoney(quote?.eps, cur)} />
                    <MetricCard label="Forward EPS" value={fmtMoney(quote?.forwardEps, cur)} />
                    <MetricCard label="P/B Ratio" value={fmtMultiple(quote?.priceToBook, 2)} />
                    <MetricCard label="Beta" value={fmtNum(quote?.beta, 2)} />
                    <MetricCard label="Div. Yield" value={isNum(quote?.dividendYield) && quote.dividendYield > 0 ? fmtPct(quote.dividendYield, 2) : 'None'} />
                </div>
            </div>

            {/* Trading Data */}
            <div className="section-card">
                <h3>Trading Data</h3>
                <div className="metrics-grid">
                    <MetricCard label="Open" value={fmtMoney(quote?.open, cur)} />
                    <MetricCard label="Day High" value={fmtMoney(quote?.dayHigh, cur)} />
                    <MetricCard label="Day Low" value={fmtMoney(quote?.dayLow, cur)} />
                    <MetricCard label="52W High" value={fmtMoney(quote?.fiftyTwoWeekHigh, cur)} />
                    <MetricCard label="52W Low" value={fmtMoney(quote?.fiftyTwoWeekLow, cur)} />
                    <MetricCard label="Volume" value={fmtCompact(quote?.volume)} />
                    <MetricCard label="Avg Volume" value={fmtCompact(quote?.avgVolume)} />
                    <MetricCard label="50D Avg" value={fmtMoney(quote?.fiftyDayAverage, cur)} />
                </div>
            </div>
        </div>
    );
}

/* ─── Fair Value Tab ─── */
function FairValueTab({ fairValue }) {
    return (
        <div className="fair-value-tab">
            <FairValuePanel fairValue={fairValue} />
        </div>
    );
}


/* ─── Financials Tab ─── */
function FinancialsTab({ financials }) {
    const [view, setView] = useState('annual');
    const fd = financials?.financialData || {};
    const incomeAnnual = financials?.incomeStatement || [];
    const incomeQuarterly = financials?.quarterlyIncome || [];
    const cashflow = financials?.cashflowStatement || [];
    const balanceSheet = financials?.balanceSheet || [];
    const fc = fd.financialCurrency || 'USD';
    const formatLargeNumber = (v) => fmtCompactMoney(v, fc);
    const formatPercent = (v) => fmtPct(v, 2);

    const incomeData = view === 'annual' ? incomeAnnual : incomeQuarterly;

    return (
        <div className="financials-tab">
            {/* Financial Health Summary */}
            <div className="section-card">
                <h3>Financial Health</h3>
                <div className="metrics-grid">
                    <MetricCard label="Revenue" value={formatLargeNumber(fd.totalRevenue)} trend={isNum(fd.revenueGrowth) ? fd.revenueGrowth * 100 : null} />
                    <MetricCard label="Gross Margin" value={formatPercent(fd.grossMargins)} />
                    <MetricCard label="Profit Margin" value={formatPercent(fd.profitMargins)} />
                    <MetricCard label="Operating Margin" value={formatPercent(fd.operatingMargins)} />
                    <MetricCard label="EBITDA" value={formatLargeNumber(fd.ebitda)} />
                    <MetricCard label="Free Cash Flow" value={formatLargeNumber(fd.freeCashflow)} />
                    <MetricCard label="ROE" value={formatPercent(fd.returnOnEquity)} />
                    <MetricCard label="ROA" value={formatPercent(fd.returnOnAssets)} />
                    <MetricCard label="Total Debt" value={formatLargeNumber(fd.totalDebt)} />
                    <MetricCard label="Total Cash" value={formatLargeNumber(fd.totalCash)} />
                    <MetricCard label="Debt/Equity" value={isNum(fd.debtToEquity) ? fmtPct(fd.debtToEquity / 100, 1) : 'N/A'} />
                    <MetricCard label="Current Ratio" value={fmtNum(fd.currentRatio, 2)} />
                </div>
            </div>

            {/* Income Statement */}
            {incomeData.length > 0 && (
                <div className="section-card">
                    <div className="section-header-row">
                        <h3>Income Statement</h3>
                        <div className="view-toggle">
                            <button className={view === 'annual' ? 'active' : ''} onClick={() => setView('annual')}>Annual</button>
                            <button className={view === 'quarterly' ? 'active' : ''} onClick={() => setView('quarterly')}>Quarterly</button>
                        </div>
                    </div>
                    <div className="financial-table-wrapper">
                        <table className="financial-table">
                            <thead>
                                <tr>
                                    <th>Metric</th>
                                    {incomeData.map((s, i) => (
                                        <th key={i}>{s.endDate ? new Date(s.endDate).toLocaleDateString('en-US', { year: 'numeric', month: 'short' }) : `Period ${i + 1}`}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {[
                                    { key: 'totalRevenue', label: 'Revenue' },
                                    { key: 'grossProfit', label: 'Gross Profit' },
                                    { key: 'operatingIncome', label: 'Operating Income' },
                                    { key: 'netIncome', label: 'Net Income' },
                                    { key: 'ebitda', label: 'EBITDA' },
                                    { key: 'eps', label: 'EPS (net income ÷ avg. shares)' },
                                ].filter(row => incomeData.some(s => isNum(s[row.key]))).map(row => (
                                    <tr key={row.key}>
                                        <td className="metric-label">{row.label}</td>
                                        {incomeData.map((s, i) => (
                                            <td key={i}>
                                                {row.key === 'eps' ? fmtMoney(s[row.key], fc) : formatLargeNumber(s[row.key])}
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Cash Flow */}
            {cashflow.length > 0 && (
                <div className="section-card">
                    <h3>Cash Flow Statement</h3>
                    <div className="financial-table-wrapper">
                        <table className="financial-table">
                            <thead>
                                <tr>
                                    <th>Metric</th>
                                    {cashflow.map((s, i) => (
                                        <th key={i}>{s.endDate ? new Date(s.endDate).toLocaleDateString('en-US', { year: 'numeric', month: 'short' }) : `Period ${i + 1}`}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {[
                                    { key: 'operatingCashFlow', label: 'Operating Cash Flow' },
                                    { key: 'capitalExpenditure', label: 'Capital Expenditure' },
                                    { key: 'freeCashFlow', label: 'Free Cash Flow' },
                                    { key: 'shareRepurchase', label: 'Share Repurchases' },
                                    { key: 'dividendsPaid', label: 'Dividends Paid' },
                                ].map(row => (
                                    <tr key={row.key}>
                                        <td className="metric-label">{row.label}</td>
                                        {cashflow.map((s, i) => (
                                            <td key={i}>{formatLargeNumber(s[row.key])}</td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Balance Sheet */}
            {balanceSheet.length > 0 && (
                <div className="section-card">
                    <h3>Balance Sheet</h3>
                    <div className="financial-table-wrapper">
                        <table className="financial-table">
                            <thead>
                                <tr>
                                    <th>Metric</th>
                                    {balanceSheet.map((s, i) => (
                                        <th key={i}>{s.endDate ? new Date(s.endDate).toLocaleDateString('en-US', { year: 'numeric', month: 'short' }) : `Period ${i + 1}`}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {[
                                    { key: 'totalAssets', label: 'Total Assets' },
                                    { key: 'totalLiabilities', label: 'Total Liabilities' },
                                    { key: 'totalEquity', label: 'Total Equity' },
                                    { key: 'totalDebt', label: 'Total Debt' },
                                    { key: 'cashAndEquivalents', label: 'Cash & Equivalents' },
                                    { key: 'netDebt', label: 'Net Debt' },
                                ].map(row => (
                                    <tr key={row.key}>
                                        <td className="metric-label">{row.label}</td>
                                        {balanceSheet.map((s, i) => (
                                            <td key={i}>{formatLargeNumber(s[row.key])}</td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    );
}

/* ─── Peers Tab ─── */
function PeersTab({ ticker, quote, financials }) {
    return (
        <div className="peers-tab">
            <PeerComparison ticker={ticker} quote={quote} financials={financials} />
        </div>
    );
}

/* ─── AI Analysis Tab ─── */
function AITab({ analysis }) {
    if (!analysis) {
        return (
            <div className="ai-loading-section">
                <div className="spinner" />
                <p>Loading AI analysis...</p>
            </div>
        );
    }

    if (analysis.failed) {
        return <div className="section-card"><p className="no-data">Analysis is unavailable right now. Try again in a minute.</p></div>;
    }

    if (!analysis.available) {
        return (
            <div className="section-card ai-not-available">
                <div className="ai-setup">
                    <span className="ai-icon">🤖</span>
                    <h3>AI Analysis Not Available</h3>
                    <p>Analysis is not available for this ticker.</p>
                    {/* Gemini setup steps, hidden while Gemini is disabled in server.js
                    <p>To enable AI-powered investment analysis, configure your Gemini API key:</p>
                    <ol>
                        <li>Get a free API key from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a></li>
                        <li>Create a <code>.env</code> file in the project root</li>
                        <li>Add: <code>GEMINI_API_KEY=your_key_here</code></li>
                        <li>Restart the server</li>
                    </ol>
                    */}
                </div>
            </div>
        );
    }

    const a = analysis.analysis;

    return (
        <div className="ai-tab">
            {/* Rating badge */}
            <div className="ai-rating-header">
                <div className={`ai-rating-badge ${getRatingClass(a.rating)}`}>
                    {a.rating}
                </div>
                {a.confidenceLevel && <span className="ai-confidence">Model agreement: {a.confidenceLevel}</span>}
                {isNum(a.targetPrice) && <span className="ai-target">Fair value: {fmtMoney(a.targetPrice, a.currency)}</span>}
            </div>

            {/* Summary */}
            {a.summary && (
                <div className="section-card ai-summary">
                    <h3>Investment Thesis</h3>
                    <p>{a.summary}</p>
                </div>
            )}

            <div className="ai-grid">
                {a.bullCase?.length > 0 && (
                    <div className="section-card ai-bull">
                        <h3><i className="title-dot" style={{ background: 'var(--green)' }} />Bull Case</h3>
                        <ul>{a.bullCase.map((p, i) => <li key={i}>{p}</li>)}</ul>
                    </div>
                )}
                {(a.bearCase?.length > 0 || a.bullCase?.length > 0) && (
                    <div className="section-card ai-bear">
                        <h3><i className="title-dot" style={{ background: 'var(--red)' }} />Bear Case</h3>
                        {a.bearCase?.length > 0 ? <ul>{a.bearCase.map((p, i) => <li key={i}>{p}</li>)}</ul> : <p className="no-data">None of the rule-based checks flagged a major concern.</p>}
                    </div>
                )}
            </div>

            <div className="ai-grid">
                {a.catalysts?.length > 0 && (
                    <div className="section-card">
                        <h3><i className="title-dot" style={{ background: 'var(--text-accent)' }} />Catalysts</h3>
                        <ul>{a.catalysts.map((p, i) => <li key={i}>{p}</li>)}</ul>
                    </div>
                )}
                {a.risks?.length > 0 && (
                    <div className="section-card">
                        <h3><i className="title-dot" style={{ background: 'var(--yellow)' }} />Risks</h3>
                        <ul>{a.risks.map((p, i) => <li key={i}>{p}</li>)}</ul>
                    </div>
                )}
            </div>
        </div>
    );
}

function getRatingClass(rating) {
    if (!rating) return '';
    const r = rating.toLowerCase();
    if (r.includes('strong buy')) return 'strong-buy';
    if (r.includes('buy')) return 'buy';
    if (r.includes('strong sell')) return 'strong-sell';
    if (r.includes('sell')) return 'sell';
    return 'hold';
}
