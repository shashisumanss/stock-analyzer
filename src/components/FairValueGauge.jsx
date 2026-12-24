import { fmtMoney, fmtPct, isNum } from '../utils/format';

const TONE_COLOR = {
    'strong-positive': 'var(--green)',
    positive: '#4ade80',
    neutral: 'var(--yellow)',
    negative: '#f87171',
    'strong-negative': 'var(--red)',
};

// Compact fair value summary for the Overview tab: bear–bull range, base marker, price pointer.
export default function FairValueGauge({ fairValue, onOpenDetails }) {
    const r = fairValue?.result;

    if (!r?.applicable || !isNum(r.blended?.base)) {
        return (
            <div className="gauge-container">
                <h3>Fair Value</h3>
                <p className="gauge-unavailable">{r?.reason || 'Insufficient data for a fair value estimate.'}</p>
            </div>
        );
    }

    const { bear, base, bull } = r.blended;
    const price = r.price;
    const cur = r.currency;
    const lo = Math.min(bear, price) * 0.9;
    const hi = Math.max(bull, price) * 1.1;
    const pos = (v) => `${Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100))}%`;

    return (
        <div className="gauge-container">
            <div className="gauge-header">
                <h3>Fair Value</h3>
                {r.verdict && <span className="gauge-verdict" style={{ color: TONE_COLOR[r.verdict.tone] }}>{r.verdict.label}</span>}
            </div>

            <div className="fvg-track">
                <div className="fvg-range" style={{ left: pos(bear), width: `calc(${pos(bull)} - ${pos(bear)})` }} />
                <div className="fvg-base" style={{ left: pos(base) }}><span>Base {fmtMoney(base, cur, 0)}</span></div>
                <div className="fvg-price" style={{ left: pos(price) }}><span>Price {fmtMoney(price, cur)}</span></div>
            </div>
            <div className="fvg-ends">
                <span>Bear {fmtMoney(bear, cur, 0)}</span>
                <span>Bull {fmtMoney(bull, cur, 0)}</span>
            </div>

            <div className="gauge-stats">
                <div className="gauge-stat">
                    <span className="stat-label">Upside / downside</span>
                    <span className={`stat-value ${r.upside >= 0 ? 'positive' : 'negative'}`}>{fmtPct(r.upside, 1, { sign: true })}</span>
                </div>
                <div className="gauge-stat">
                    <span className="stat-label">Methods blended</span>
                    <span className="stat-value neutral">{r.confidence?.methodCount ?? 0}</span>
                </div>
                <div className="gauge-stat">
                    <span className="stat-label">Model agreement</span>
                    <span className="stat-value neutral">{r.confidence?.level ?? 'N/A'}</span>
                </div>
            </div>
            {onOpenDetails && <button className="fv-link-btn" onClick={onOpenDetails}>See full valuation →</button>}
        </div>
    );
}
