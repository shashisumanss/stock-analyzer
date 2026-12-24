import { useEffect, useState } from 'react';
import { useAccount } from '../account';
import { StarButton } from './Account';
import { fmtMoney, fmtCompactMoney, fmtMultiple, fmtPct, fmtPctPoints, isNum, toneOf } from '../utils/format';

// Fair values already loaded, kept while a stock page is open so coming back is instant
const FAIR_TTL = 60 * 60 * 1000;
const fairCache = new Map(); // symbol -> { fairValue, reason, failed, at }
const CHUNK = 6;

const cached = (symbol) => {
    const hit = fairCache.get(symbol);
    return hit && Date.now() - hit.at < (hit.failed ? 60_000 : FAIR_TTL) ? hit : null;
};

function useFairValues(items) {
    const [, redraw] = useState(0);
    // Funds have no company fair value, so don't ask for one
    const wanted = (items || []).filter(i => i.type === 'EQUITY').map(i => i.symbol).join(',');
    useEffect(() => {
        let stopped = false;
        (async () => {
            const todo = wanted.split(',').filter(s => s && !cached(s));
            for (let i = 0; i < todo.length && !stopped; i += CHUNK) {
                const symbols = todo.slice(i, i + CHUNK);
                let rows = [];
                try {
                    const r = await fetch('/api/fair-values', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbols }) });
                    if (r.ok) rows = (await r.json()).items;
                } catch { /* marked as failed below */ }
                for (const symbol of symbols) fairCache.set(symbol, { ...(rows.find(x => x.symbol === symbol) || { failed: true }), at: Date.now() });
                if (!stopped) redraw(n => n + 1);
            }
        })();
        return () => { stopped = true; };
    }, [wanted]);
}

const COLUMNS = [
    { key: 'symbol', label: 'Stock', text: true },
    { key: 'price', label: 'Price' },
    { key: 'changePercent', label: 'Today' },
    { key: 'fairValue', label: 'Fair value' },
    { key: 'upside', label: 'Upside to fair value' },
    { key: 'rangePosition', label: '52-week range' },
    { key: 'marketCap', label: 'Market cap' },
    { key: 'trailingPE', label: 'P/E' },
    { key: 'dividendYield', label: 'Div. yield' },
];

function Row({ row, onSelect }) {
    const cur = row.currency;
    return (
        <tr onClick={() => onSelect(row.symbol)}>
            <td className="wl-stock">
                <button className="wl-open" onClick={(e) => { e.stopPropagation(); onSelect(row.symbol); }}>
                    <strong>{row.symbol}</strong><span>{row.name}</span>
                </button>
            </td>
            <td className="wl-price wl-strong" data-label="Price">{isNum(row.price) ? fmtMoney(row.price, cur) : '—'}</td>
            <td className={`wl-day ${toneOf(row.changePercent)}`} data-label="Today">{isNum(row.changePercent) ? fmtPctPoints(row.changePercent, 2, { sign: true }) : '—'}</td>
            <td className="wl-fair wl-strong" data-label="Fair value">
                {isNum(row.fairValue) ? <>{fmtMoney(row.fairValue, cur)}{row.lowConfidence && <small className="wl-low">Low confidence</small>}</>
                    : <span className="wl-muted" title={row.fairNote}>{row.fairStatus}</span>}
            </td>
            <td className={`wl-upside ${row.lowConfidence ? 'wl-muted' : toneOf(row.upside)}`} data-label="Upside to fair value">{isNum(row.upside) ? fmtPct(row.upside, 1, { sign: true }) : '—'}</td>
            <td className="wl-range" data-label="52-week range">
                {isNum(row.rangePosition) ? (
                    <>
                        <div className="wl-track" role="img" aria-label={`${Math.round(row.rangePosition)}% of the way from the 52-week low to the high`}><i style={{ left: `${row.rangePosition}%` }} /></div>
                        <div className="wl-ends"><span>{fmtMoney(row.fiftyTwoWeekLow, cur)}</span><span>{fmtMoney(row.fiftyTwoWeekHigh, cur)}</span></div>
                    </>
                ) : '—'}
            </td>
            <td className="wl-stat" data-label="Market cap">{isNum(row.marketCap) ? fmtCompactMoney(row.marketCap, cur) : '—'}</td>
            <td className="wl-stat" data-label="P/E">{isNum(row.trailingPE) ? fmtMultiple(row.trailingPE) : '—'}</td>
            <td className="wl-stat" data-label="Div. yield">{row.dividendYield > 0 ? fmtPct(row.dividendYield) : '—'}</td>
            <td className="wl-star"><StarButton symbol={row.symbol} /></td>
        </tr>
    );
}

export default function Watchlist({ onSelect }) {
    const { enabled, user, items, add, refresh } = useAccount();
    const [ticker, setTicker] = useState('');
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const [sort, setSort] = useState({ key: '', dir: 1 });
    const loaded = Boolean(items);
    useEffect(() => { if (loaded) refresh().catch(() => {}); }, []); // fresh prices when returning to the home page
    useFairValues(items);

    const rows = (items || []).map(i => {
        const fund = i.type && i.type !== 'EQUITY';
        const fair = fund ? null : cached(i.symbol);
        const span = i.fiftyTwoWeekHigh - i.fiftyTwoWeekLow;
        return {
            ...i,
            fairValue: fair?.fairValue ?? null,
            fairStatus: fund || (fair && !fair.failed) ? 'N/A' : fair?.failed || !i.type ? '—' : 'Calculating…',
            fairNote: fund ? 'Funds have no company fair value.' : fair?.failed ? 'Could not be calculated right now.' : fair?.reason,
            lowConfidence: Boolean(fair?.lowConfidence),
            upside: isNum(fair?.fairValue) && i.price > 0 ? fair.fairValue / i.price - 1 : null,
            rangePosition: span > 0 && isNum(i.price) ? Math.max(0, Math.min(100, ((i.price - i.fiftyTwoWeekLow) / span) * 100)) : null,
        };
    });
    const waiting = rows.filter(r => r.fairStatus === 'Calculating…').length;
    if (sort.key) {
        rows.sort((a, b) => {
            const [x, y] = [a[sort.key], b[sort.key]];
            if (sort.key === 'symbol') return sort.dir * x.localeCompare(y);
            if (!isNum(x) || !isNum(y)) return isNum(y) - isNum(x); // blanks always last
            // Low-confidence estimates can be wildly off, so they never top the upside ranking
            if (sort.key === 'upside' && a.lowConfidence !== b.lowConfidence) return a.lowConfidence - b.lowConfidence;
            return sort.dir * (x - y);
        });
    }
    // First click: A to Z for names, highest first for numbers. Then reverse, then back to the order added.
    const sortBy = (key) => setSort(s => {
        const first = key === 'symbol' ? 1 : -1;
        if (s.key !== key) return { key, dir: first };
        return s.dir === first ? { key, dir: -first } : { key: '', dir: 1 };
    });

    const submit = async (e) => {
        e.preventDefault();
        const symbol = ticker.trim().toUpperCase();
        if (!symbol) return;
        setBusy(true);
        setError(null);
        try {
            await add(symbol);
            setTicker(t => (t === ticker ? '' : t)); // keep anything typed meanwhile
        } catch (err) { setError(err.message); }
        setBusy(false);
    };

    return (
        <section className="watchlist section-card" aria-labelledby="watchlist-title">
            <div className="watchlist-header">
                <h3 id="watchlist-title">Your watchlist{rows.length > 0 && <span className="watchlist-count">{rows.length} {rows.length === 1 ? 'stock' : 'stocks'}</span>}</h3>
                <div className="watchlist-tools">
                    <form className="watchlist-add" onSubmit={submit}>
                        <input value={ticker} onChange={e => setTicker(e.target.value)} placeholder="Ticker, e.g. AAPL" aria-label="Ticker to add" maxLength={15} autoCapitalize="characters" autoComplete="off" spellCheck="false" />
                        <button type="submit" disabled={busy || !ticker.trim()}>{busy ? 'Adding…' : 'Add'}</button>
                    </form>
                    {rows.length > 1 && (
                        <select className="watchlist-sort" aria-label="Sort watchlist" value={sort.key ? `${sort.key}:${sort.dir}` : ''}
                            onChange={e => { const [key, dir] = e.target.value.split(':'); setSort({ key, dir: Number(dir) || 1 }); }}>
                            <option value="">Sort: order added</option>
                            {COLUMNS.flatMap(c => (c.text
                                ? [<option key={c.key} value={`${c.key}:1`}>Name, A to Z</option>, <option key={`${c.key}-`} value={`${c.key}:-1`}>Name, Z to A</option>]
                                : [<option key={c.key} value={`${c.key}:-1`}>{c.label}, highest first</option>, <option key={`${c.key}-`} value={`${c.key}:1`}>{c.label}, lowest first</option>]))}
                        </select>
                    )}
                </div>
            </div>
            {error && <p className="signin-error" role="alert">{error}</p>}
            {!items && <div className="spinner" />}
            {items?.length === 0 && <p className="no-data">Nothing here yet. Tap the star on any stock, or add a ticker above.</p>}
            {rows.length > 0 && (
                <>
                    <table className="wl-table">
                        <thead>
                            <tr>
                                {COLUMNS.map(c => (
                                    <th key={c.key} aria-sort={sort.key === c.key ? (sort.dir > 0 ? 'ascending' : 'descending') : undefined}>
                                        <button onClick={() => sortBy(c.key)}>{c.label}{sort.key === c.key ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</button>
                                    </th>
                                ))}
                                <th aria-label="Remove" />
                            </tr>
                        </thead>
                        <tbody>{rows.map(r => <Row key={r.symbol} row={r} onSelect={onSelect} />)}</tbody>
                    </table>
                    <p className="watchlist-note">
                        {waiting > 0 ? `Calculating fair value for ${waiting} more ${waiting === 1 ? 'stock' : 'stocks'}. ` : ''}
                        Fair value is this app's model estimate, not a price forecast; funds don't have one. “Low confidence” means it rests on one kind of evidence, lacks real peers, or the methods disagree widely, so those stocks sort last by upside.
                        {!user && ` Saved on this device only.${enabled ? ' Sign in to see it on your other devices.' : ''}`}
                    </p>
                </>
            )}
        </section>
    );
}
