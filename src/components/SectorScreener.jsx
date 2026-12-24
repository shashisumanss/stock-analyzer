import { useState, useEffect } from 'react';
import AdBanner from './AdBanner';
import { fmtMoney, fmtCompactMoney, fmtPct, fmtPctPoints, fmtMultiple } from '../utils/format';

// Safe number check — returns true only for actual finite numbers
const n = (v) => typeof v === 'number' && Number.isFinite(v);

const SECTOR_ICONS = {
    'Indexes': '📈',
    'AI': '🧠',
    'Penny Stocks': '🪙',
    'Technology': '💻',
    'Financial Services': '🏦',
    'Healthcare': '🏥',
    'Consumer Cyclical': '🛍️',
    'Communication Services': '📡',
    'Consumer Defensive': '🛒',
    'Energy': '⚡',
    'Industrials': '🏭',
    'Basic Materials': '⛏️',
    'Real Estate': '🏢',
    'Utilities': '💡',
};

function RangeBar({ position }) {
    const pos = Math.max(0, Math.min(100, position || 0));
    return (
        <div className="range-bar-52w">
            <div className="range-bar-track">
                <div className="range-bar-fill" style={{ width: `${pos}%` }} />
                <div className="range-bar-dot" style={{ left: `${pos}%` }} />
            </div>
            <div className="range-bar-labels">
                <span>52W Low</span>
                <span>52W High</span>
            </div>
        </div>
    );
}

function StockRow({ stock, onClick }) {
    const isPos = (stock.change || 0) >= 0;
    return (
        <div className="screener-stock-row" role="button" tabIndex={0} onClick={() => onClick(stock.symbol)} onKeyDown={e => { if (e.key === "Enter") onClick(stock.symbol); }}>
            <div className="stock-row-main">
                <div className="stock-row-info">
                    <span className="stock-row-symbol">{stock.symbol}</span>
                    <span className="stock-row-name">{stock.name}</span>
                </div>
                <div className="stock-row-price-group">
                    <span className="stock-row-price">{fmtMoney(stock.price)}</span>
                    <span className={`stock-row-change ${isPos ? 'positive' : 'negative'}`}>
                        {fmtPctPoints(stock.change, 2, { sign: true })}
                    </span>
                </div>
            </div>
            <div className="stock-row-52w">
                <RangeBar position={stock.rangePosition} />
                <div className="stock-row-52w-prices">
                    <span>{fmtMoney(stock.fiftyTwoWeekLow)}</span>
                    <span className="stock-row-mcap">{fmtCompactMoney(stock.marketCap)}</span>
                    <span>{fmtMoney(stock.fiftyTwoWeekHigh)}</span>
                </div>
            </div>
            <div className="stock-row-metrics">
                {n(stock.pctFromHigh) && (
                    <span className={`metric-pill ${stock.pctFromHigh > -5 ? 'near-high' : stock.pctFromHigh < -30 ? 'near-low' : ''}`}>
                        {fmtPctPoints(stock.pctFromHigh, 1, { sign: true })} from 52W High
                    </span>
                )}
                {n(stock.revenueGrowth) && (
                    <span className={`metric-pill ${stock.revenueGrowth > 0 ? 'positive' : 'negative'}`}>
                        Rev: {fmtPct(stock.revenueGrowth)}
                    </span>
                )}
                {n(stock.trailingPE) && (
                    <span className="metric-pill">P/E: {fmtMultiple(stock.trailingPE)}</span>
                )}
            </div>
        </div>
    );
}

function TopPickCard({ stock, onClick }) {
    const upside = n(stock.targetMeanPrice) && stock.price > 0 ? stock.targetMeanPrice / stock.price - 1 : null;

    return (
        <div className="top-pick-card" role="button" tabIndex={0} onClick={() => onClick(stock.symbol)} onKeyDown={e => { if (e.key === "Enter") onClick(stock.symbol); }}>
            <div className="top-pick-header">
                <div>
                    <span className="top-pick-symbol">{stock.symbol}</span>
                    {stock.recommendationKey && (
                        <span className={`rec-badge rec-${stock.recommendationKey.replaceAll('_', '-')}`}>
                            {stock.recommendationKey.replaceAll('_', ' ')}
                        </span>
                    )}
                </div>
                <span className="top-pick-price">{fmtMoney(stock.price)}</span>
            </div>
            <p className="top-pick-name">{stock.name}</p>
            {stock.topPickReason && (
                <div className="tp-reason">
                    <span className="tp-reason-icon">⭐</span>
                    <span className="tp-reason-text">{stock.topPickReason}</span>
                </div>
            )}
            <div className="top-pick-metrics">
                {n(stock.revenueGrowth) && (
                    <div className="tp-metric">
                        <span className="tp-label">Revenue Growth</span>
                        <span className={`tp-value ${stock.revenueGrowth > 0 ? 'positive' : 'negative'}`}>
                            {fmtPct(stock.revenueGrowth)}
                        </span>
                    </div>
                )}
                {n(stock.profitMargins) && (
                    <div className="tp-metric">
                        <span className="tp-label">Profit Margin</span>
                        <span className="tp-value">{fmtPct(stock.profitMargins)}</span>
                    </div>
                )}
                {n(stock.returnOnEquity) && (
                    <div className="tp-metric">
                        <span className="tp-label">ROE</span>
                        <span className="tp-value">{fmtPct(stock.returnOnEquity)}</span>
                    </div>
                )}
                {n(upside) && (
                    <div className="tp-metric">
                        <span className="tp-label">Analyst Upside</span>
                        <span className={`tp-value ${upside >= 0 ? 'positive' : 'negative'}`}>
                            {fmtPct(upside, 1, { sign: true })}
                        </span>
                    </div>
                )}
            </div>
            <RangeBar position={stock.rangePosition} />
        </div>
    );
}

export default function SectorScreener({ onSelectTicker }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [activeTab, setActiveTab] = useState('near52High');
    const [activeSector, setActiveSector] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        fetch('/api/screener')
            .then(async r => { if (!r.ok) throw new Error(await r.text()); return r.json(); })
            .then(d => {
                if (d.error) throw new Error(d.error);
                setData(d);
                const sectors = Object.keys(d.sectors || {});
                if (sectors.length > 0) setActiveSector(sectors[0]);
                setLoading(false);
            })
            .catch(e => { setError(e.message); setLoading(false); });
    }, []);

    if (loading) {
        return (
            <div className="screener-loading">
                <div className="spinner large" />
                <p>Loading market data across sectors...</p>
                <span className="loading-sub">Fetching about 190 stocks. The first load can take up to a minute.</span>
            </div>
        );
    }

    if (error || !data?.sectors) {
        return (
            <div className="screener-error">
                <p>Unable to load screener data{error ? `: ${error}` : ''}</p>
            </div>
        );
    }

    const sectors = Object.keys(data.sectors);
    const sectorData = activeSector ? data.sectors[activeSector] : null;

    const TABS = [
        { key: 'near52High', label: '📈 Near 52W High', desc: 'Stocks trading closest to their 52-week highs' },
        { key: 'near52Low', label: '📉 Near 52W Low', desc: 'Stocks trading closest to their 52-week lows' },
        { key: 'topPicks', label: '⭐ Top Picks', desc: 'Highest scores on analyst rating, revenue growth, margin and ROE. A screen, not a recommendation' },
    ];

    const activeTabData = TABS.find(t => t.key === activeTab);

    return (
        <div className="sector-screener">
            <div className="screener-header">
                <h2>Market Screener</h2>
                <p>Discover stocks across sectors — 52-week highs, lows and top-scoring names</p>
            </div>

            {/* View tabs */}
            <div className="screener-view-tabs">
                {TABS.map(tab => (
                    <button
                        key={tab.key}
                        className={`screener-view-tab ${activeTab === tab.key ? 'active' : ''}`}
                        onClick={() => setActiveTab(tab.key)}
                    >
                        {tab.label}
                    </button>
                ))}
            </div>

            {activeTabData && (
                <p className="screener-tab-desc">{activeTabData.desc}</p>
            )}

            <div className="my-4">
                <AdBanner dataAdSlot="5938472910" />
            </div>

            {/* Sector pills */}
            <div className="sector-pills">
                {sectors.map(s => (
                    <button
                        key={s}
                        className={`sector-pill ${activeSector === s ? 'active' : ''}`}
                        onClick={() => setActiveSector(s)}
                    >
                        <span className="sector-pill-icon">{SECTOR_ICONS[s] || '📊'}</span>
                        {s}
                        <span className="sector-pill-count">{data.sectors[s].stockCount}</span>
                    </button>
                ))}
            </div>

            {/* Content */}
            {sectorData && (
                <div className="screener-content">
                    <div className="screener-sector-header">
                        <h3>{SECTOR_ICONS[activeSector] || '📊'} {activeSector}</h3>
                        <span className="sector-stock-count">{sectorData.stockCount} stocks tracked</span>
                    </div>

                    {activeTab === 'near52High' && (
                        <div className="screener-list">
                            {sectorData.nearHigh.map(stock => (
                                <StockRow key={stock.symbol} stock={stock} onClick={onSelectTicker} />
                            ))}
                        </div>
                    )}

                    {activeTab === 'near52Low' && (
                        <div className="screener-list">
                            {sectorData.nearLow.map(stock => (
                                <StockRow key={stock.symbol} stock={stock} onClick={onSelectTicker} />
                            ))}
                        </div>
                    )}

                    {activeTab === 'topPicks' && (
                        <div className="top-picks-grid">
                            {sectorData.topPicks.length === 0 && <p className="no-data">Nothing in this group meets the screening criteria.</p>}
                            {sectorData.topPicks.map(stock => (
                                <TopPickCard key={stock.symbol} stock={stock} onClick={onSelectTicker} />
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
