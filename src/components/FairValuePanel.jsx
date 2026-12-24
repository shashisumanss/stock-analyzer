import { useMemo, useState, useEffect } from 'react';
import { valueCompany, derivedRates, baseFcfMargin, METHOD_LABELS } from '../../valuation.js';
import { fmtMoney, fmtPct, fmtMultiple, fmtCompactMoney, fmtUpside, isNum, NA } from '../utils/format';

const TONE_CLASS = {
    'strong-positive': 'fv-tone-strong-pos',
    positive: 'fv-tone-pos',
    neutral: 'fv-tone-neutral',
    negative: 'fv-tone-neg',
    'strong-negative': 'fv-tone-strong-neg',
};

const METHOD_ORDER = ['dcf', 'ri', 'pe', 'evEbitda', 'evRevenue', 'pb', 'pffo', 'ddm'];

/* ─── Football field ─────────────────────────────────────────── */
// Round axis steps ($50, $200…) instead of arbitrary fractions of the range
function niceTicks(min, max, target = 5) {
    const raw = (max - min) / target;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(st => st >= raw);
    const out = [];
    for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-6; t += step) out.push(t);
    return { ticks: out, step };
}

// Plain HTML rather than a scaled SVG, so text keeps its size at every screen width
function FootballField({ rows, price, currency }) {
    const values = rows.flatMap(r => [r.low, r.high, r.mid]).concat(price).filter(isNum);
    if (values.length < 2) return null;
    let min = Math.min(...values);
    let max = Math.max(...values);
    const pad = (max - min) * 0.06 || max * 0.1;
    min = Math.max(0, min - pad);
    max += pad;
    const pos = (v) => `${((v - min) / (max - min)) * 100}%`;
    const { ticks, step } = niceTicks(min, max);
    const labelPos = isNum(price) ? `clamp(44px, ${pos(price)}, calc(100% - 44px))` : 0;

    return (
        <div>
            <div className="ff" role="img" aria-label="Valuation range by method compared with the current price">
                <div className="ff-overlay">
                    {ticks.map(t => <span key={t} className="ff-grid" style={{ left: pos(t) }} />)}
                    {ticks.map(t => <span key={`l${t}`} className="ff-tick" style={{ left: pos(t) }}>{fmtMoney(t, currency, step < 1 ? 2 : 0)}</span>)}
                </div>
                <div className="ff-rows">
                    {rows.map(r => {
                        const has = isNum(r.low) && isNum(r.high);
                        const [, name, note] = r.label.match(/^(.*?)(?: \((\d+%?)\))?$/);
                        return (
                            <div key={r.key} className={`ff-row ${r.kind}`} title={has ? `${name}: ${fmtMoney(r.low, currency)} – ${fmtMoney(r.high, currency)}` : undefined}>
                                <span className="ff-label">{name}{note && <small>{note}</small>}</span>
                                <span className="ff-track">
                                    {has && <span className={`ff-bar fv-bar-${r.kind}`} style={{ left: pos(r.low), width: `${((r.high - r.low) / (max - min)) * 100}%` }} />}
                                    {has && isNum(r.mid) && <span className="ff-mid" style={{ left: pos(r.mid) }} />}
                                </span>
                                <span className="ff-value">{isNum(r.mid) ? fmtMoney(r.mid, currency) : has ? '' : NA}</span>
                            </div>
                        );
                    })}
                </div>
                {isNum(price) && (
                    <div className="ff-overlay">
                        <span className="ff-price" style={{ left: pos(price) }} />
                        <span className="ff-price-label" style={{ left: labelPos }}>Price {fmtMoney(price, currency)}</span>
                    </div>
                )}
            </div>
            <div className="fv-legend">
                <span><i className="fv-swatch fv-bar-method" /> Valuation method range, bear to bull (white line = base)</span>
                <span><i className="fv-swatch fv-bar-blend" /> Blended fair value</span>
                <span><i className="fv-swatch fv-bar-ref" /> Reference only</span>
                <span><i className="fv-swatch fv-swatch-price" /> Current price</span>
            </div>
        </div>
    );
}

/* ─── Assumption inputs ──────────────────────────────────────── */
function PctInput({ label, value, onChange, step = 0.1, hint }) {
    const id = `fv-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
    const [text, setText] = useState(isNum(value) ? (value * 100).toFixed(2) : '');
    // Only resync from the value when it changed from outside (e.g. reset), never while typing
    useEffect(() => { setText(t => (isNum(value) && Math.abs(parseFloat(t) / 100 - value) < 1e-9 ? t : isNum(value) ? (value * 100).toFixed(2) : '')); }, [value]);
    return (
        <label className="fv-input">
            <span className="fv-input-label">{label}</span>
            <span className="fv-input-box">
                <input id={id} aria-label={label} type="number" step={step} value={text}
                    onChange={e => { setText(e.target.value); const n = parseFloat(e.target.value); if (Number.isFinite(n)) onChange(n / 100); }} />
                <em>%</em>
            </span>
            {hint && <span className="fv-input-hint">{hint}</span>}
        </label>
    );
}

function NumInput({ label, value, onChange, step = 0.1, suffix = '×', hint }) {
    const id = `fv-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
    const [text, setText] = useState(isNum(value) ? String(Math.round(value * 100) / 100) : '');
    useEffect(() => { setText(t => (isNum(value) && Math.abs(parseFloat(t) - value) < 1e-9 ? t : isNum(value) ? String(Math.round(value * 100) / 100) : '')); }, [value]);
    return (
        <label className="fv-input">
            <span className="fv-input-label">{label}</span>
            <span className="fv-input-box">
                <input id={id} aria-label={label} type="number" step={step} value={text}
                    onChange={e => { setText(e.target.value); const n = parseFloat(e.target.value); if (Number.isFinite(n)) onChange(n); }} />
                {suffix && <em>{suffix}</em>}
            </span>
            {hint && <span className="fv-input-hint">{hint}</span>}
        </label>
    );
}

/* ─── Main panel ─────────────────────────────────────────────── */
export default function FairValuePanel({ fairValue }) {
    const inputs = fairValue?.inputs;
    const defaults = fairValue?.assumptions;
    const [a, setA] = useState(defaults);
    const [showAssumptions, setShowAssumptions] = useState(false);
    useEffect(() => { setA(defaults); }, [defaults]);

    const result = useMemo(() => (inputs && a ? valueCompany(inputs, a) : fairValue?.result), [inputs, a, fairValue]);
    const modified = useMemo(() => JSON.stringify(a) !== JSON.stringify(defaults), [a, defaults]);

    if (!fairValue) return <div className="section-card"><p className="no-data">Fair value data not available.</p></div>;
    if (!result?.applicable) {
        return (
            <div className="section-card fv-empty">
                <h3>Fair Value</h3>
                <p className="no-data">{result?.reason || 'Fair value could not be estimated for this security.'}</p>
            </div>
        );
    }

    const cur = result.currency;
    const price = result.price;
    const set = (patch) => setA(prev => ({ ...prev, ...patch }));
    const setMultiple = (k, v) => setA(prev => ({ ...prev, multiples: { ...prev.multiples, [k]: v } }));
    const rates = derivedRates(a);
    const methods = METHOD_ORDER.map(k => result.methods[k]).filter(Boolean);
    const included = methods.filter(m => m.included);
    const reference = methods.filter(m => m.applicable && !m.included);
    const b = result.blended;
    const at = result.analystTargets || {};
    const dcf = result.methods.dcf;
    const peers = inputs.peerMultiples;

    const ffRows = [
        ...included.map(m => ({ key: m.key, label: `${m.label} (${fmtPct(m.weight, 0)})`, low: m.bear, high: m.bull, mid: m.base, kind: 'method' })),
        ...reference.map(m => ({ key: m.key, label: `${m.label} (ref.)`, low: m.bear, high: m.bull, mid: m.base, kind: 'ref', muted: true })),
        ...(isNum(b.base) ? [{ key: 'blend', label: 'Blended fair value', low: b.bear, high: b.bull, mid: b.base, kind: 'blend' }] : []),
        ...(isNum(at.low) && isNum(at.high) ? [{ key: 'analyst', label: `Analyst targets${isNum(at.count) ? ` (${at.count})` : ''}`, low: at.low, high: at.high, mid: at.median ?? at.mean, kind: 'ref', muted: true }] : []),
        ...(isNum(inputs.fiftyTwoWeekLow) && isNum(inputs.fiftyTwoWeekHigh) ? [{ key: '52w', label: '52-week range', low: inputs.fiftyTwoWeekLow, high: inputs.fiftyTwoWeekHigh, mid: null, kind: 'ref', muted: true }] : []),
    ];

    const rev = result.reverseDcf;
    const sens = result.sensitivity;

    return (
        <div className="fv-panel">
            {/* Summary */}
            <div className="section-card fv-summary">
                <div className="fv-summary-main">
                    <div>
                        <span className="fv-eyebrow">Blended fair value · base case</span>
                        <div className="fv-headline">{isNum(b.base) ? fmtMoney(b.base, cur) : 'No estimate'}</div>
                        <div className="fv-sub">
                            {isNum(b.base) ? (
                                <>
                                    vs. price {fmtMoney(price, cur)} ·{' '}
                                    <strong className={result.upside >= 0 ? 'positive' : 'negative'}>{fmtPct(result.upside, 1, { sign: true })} {result.upside >= 0 ? 'upside' : 'downside'}</strong>
                                </>
                            ) : result.reason}
                        </div>
                    </div>
                    {result.verdict && <span className={`fv-verdict ${TONE_CLASS[result.verdict.tone]}`}>{result.verdict.label}</span>}
                </div>
                <div className="fv-kpis">
                    <div><span>Bear case</span><strong>{fmtMoney(b.bear, cur)}</strong><em>{fmtUpside(b.bear, price)}</em></div>
                    <div><span>Bull case</span><strong>{fmtMoney(b.bull, cur)}</strong><em>{fmtUpside(b.bull, price)}</em></div>
                    <div><span>Probability-weighted</span><strong>{fmtMoney(b.probabilityWeighted, cur)}</strong><em>{fmtUpside(b.probabilityWeighted, price)}</em></div>
                    <div><span>Model agreement</span><strong>{result.confidence?.level || NA}</strong><em>{result.confidence ? `${result.confidence.methodCount} method${result.confidence.methodCount === 1 ? '' : 's'}, ${fmtPct(result.confidence.dispersion, 0)} spread` : ''}</em></div>
                    <div><span>Company profile</span><strong>{result.profileLabel}</strong><em>{inputs.industry || inputs.sector || ''}</em></div>
                </div>
                {modified && (
                    <div className="fv-modified">
                        You have changed the default assumptions.
                        <button className="fv-link-btn" onClick={() => setA(defaults)}>Reset to defaults</button>
                    </div>
                )}
            </div>

            {/* Football field */}
            <div className="section-card">
                <h3>Valuation Range by Method</h3>
                <FootballField rows={ffRows} price={price} currency={cur} />
            </div>

            {/* Methods table */}
            <div className="section-card">
                <h3>Valuation Lenses</h3>
                <div className="financial-table-wrapper">
                    <table className="financial-table fv-table">
                        <thead>
                            <tr><th>Method</th><th>Bear</th><th>Base</th><th>Bull</th><th>vs. price</th><th>Weight</th><th>Key input</th></tr>
                        </thead>
                        <tbody>
                            {methods.map(m => (
                                <tr key={m.key} className={m.applicable ? '' : 'fv-row-disabled'}>
                                    <td className="metric-label">
                                        <label className="fv-toggle">
                                            <input type="checkbox" disabled={!m.applicable || !(a.weights[m.key] > 0)}
                                                checked={m.included}
                                                onChange={e => set({ enabled: { ...a.enabled, [m.key]: e.target.checked } })} />
                                            {m.label}
                                        </label>
                                        {!m.applicable && <div className="fv-reason">{m.reason}</div>}
                                        {m.applicable && !(a.weights[m.key] > 0) && <div className="fv-reason">Reference only for this company profile.</div>}
                                    </td>
                                    <td>{m.applicable ? fmtMoney(m.bear, cur) : '—'}</td>
                                    <td><strong>{m.applicable ? fmtMoney(m.base, cur) : '—'}</strong></td>
                                    <td>{m.applicable ? fmtMoney(m.bull, cur) : '—'}</td>
                                    <td className={m.applicable ? (m.base >= price ? 'positive' : 'negative') : ''}>{m.applicable ? fmtUpside(m.base, price) : '—'}</td>
                                    <td>{m.included ? fmtPct(m.weight, 0) : '—'}</td>
                                    <td className="fv-driver">{methodDriver(m, cur)}</td>
                                </tr>
                            ))}
                            <tr className="fv-total-row">
                                <td className="metric-label">Blended</td>
                                <td>{fmtMoney(b.bear, cur)}</td>
                                <td><strong>{fmtMoney(b.base, cur)}</strong></td>
                                <td>{fmtMoney(b.bull, cur)}</td>
                                <td className={result.upside >= 0 ? 'positive' : 'negative'}>{fmtPct(result.upside, 1, { sign: true })}</td>
                                <td>100%</td>
                                <td className="fv-driver">Scenario odds {fmtPct(a.scenarioProbabilities.bear, 0)} / {fmtPct(a.scenarioProbabilities.base, 0)} / {fmtPct(a.scenarioProbabilities.bull, 0)}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                {isNum(at.mean) && (
                    <p className="fv-note">
                        Street cross-check: {at.count ?? 'Several'} analysts, mean target {fmtMoney(at.mean, cur)} ({fmtUpside(at.mean, price)}), range {fmtMoney(at.low, cur)}–{fmtMoney(at.high, cur)}.
                        {isNum(b.base) && ` Our base case is ${fmtPct(b.base / at.mean - 1, 0, { sign: true })} vs. the Street mean.`}
                    </p>
                )}
            </div>

            {/* Reverse DCF + DCF detail */}
            {dcf?.applicable && (
                <div className="fv-two-col">
                    <div className="section-card">
                        <h3>What the Price Implies</h3>
                        {rev ? (
                            <p className="fv-callout">
                                {rev.bound === 'above'
                                    ? <>At {fmtMoney(price, cur)}, the price implies revenue growth <strong>above {fmtPct(rev.impliedGrowth, 0)}</strong> a year in years 2–5, beyond the range this model solves for.</>
                                    : rev.bound === 'below'
                                        ? <>At {fmtMoney(price, cur)}, the price implies revenue growth <strong>below {fmtPct(rev.impliedGrowth, 0)}</strong> a year in years 2–5.</>
                                        : <>At {fmtMoney(price, cur)}, the market is pricing in about <strong>{fmtPct(rev.impliedGrowth, 1)}</strong> annual revenue growth in years 2–5, against <strong>{fmtPct(a.stage1Growth, 1)}</strong> in our base case.</>}
                            </p>
                        ) : <p className="no-data">Reverse DCF unavailable.</p>}
                        <p className="fv-note">Holds year-1 growth, margins, WACC and terminal growth at the base case and solves for the mid-term growth rate that equates DCF value with the share price.</p>
                    </div>
                    <div className="section-card">
                        <h3>DCF Bridge</h3>
                        <div className="fv-bridge">
                            <div><span>PV of years 1–{a.projectionYears} FCFF</span><strong>{fmtCompactMoney(dcf.details.pvExplicit, cur)}</strong></div>
                            <div><span>PV of terminal value</span><strong>{fmtCompactMoney(dcf.details.pvTerminal, cur)}</strong></div>
                            <div><span>Enterprise value</span><strong>{fmtCompactMoney(dcf.details.enterpriseValue, cur)}</strong></div>
                            <div><span>{(inputs.totalCash ?? 0) >= (inputs.totalDebt ?? 0) ? '+ Net cash' : '− Net debt'}</span><strong>{fmtCompactMoney(Math.abs((inputs.totalCash ?? 0) - (inputs.totalDebt ?? 0)), cur)}</strong></div>
                            <div><span>÷ Shares</span><strong>{isNum(inputs.sharesOut) ? `${(inputs.sharesOut / 1e9).toFixed(2)}B` : NA}</strong></div>
                            <div className="fv-bridge-total"><span>Value per share</span><strong>{fmtMoney(dcf.base, cur)}</strong></div>
                        </div>
                        <p className="fv-note">
                            Terminal value is {fmtPct(dcf.details.terminalShare, 0)} of EV; implied exit multiple {fmtMultiple(dcf.details.impliedExitMultiple)} EBITDA
                            {isNum(a.multiples?.evEbitda) && ` (peer median ${fmtMultiple(a.multiples.evEbitda)})`}.
                        </p>
                    </div>
                </div>
            )}

            {/* Sensitivity */}
            {sens && (
                <div className="section-card">
                    <h3>DCF Sensitivity: WACC × Terminal Growth</h3>
                    <div className="financial-table-wrapper">
                        <table className="financial-table fv-sens">
                            <thead>
                                <tr><th>WACC \ g</th>{sens.terminalGrowth.map((g, j) => <th key={j}>{fmtPct(g, 2)}</th>)}</tr>
                            </thead>
                            <tbody>
                                {sens.wacc.map((w, i) => (
                                    <tr key={i}>
                                        <td className="metric-label">{fmtPct(w, 1)}</td>
                                        {sens.values[i].map((v, j) => (
                                            <td key={j} className={`${i === 2 && j === 2 ? 'fv-sens-base' : ''} ${isNum(v) ? (v >= price ? 'positive' : 'negative') : ''}`}>{fmtMoney(v, cur, 0)}</td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <p className="fv-note">Green cells are above the current price. The highlighted cell is the base case.</p>
                </div>
            )}

            {/* DCF projections */}
            {dcf?.applicable && dcf.details.projections && (
                <details className="section-card fv-details">
                    <summary><h3>DCF Projections</h3></summary>
                    <div className="financial-table-wrapper">
                        <table className="financial-table">
                            <thead><tr><th>Year</th>{dcf.details.projections.map(p => <th key={p.year}>{p.year}</th>)}</tr></thead>
                            <tbody>
                                <tr><td className="metric-label">Revenue growth</td>{dcf.details.projections.map(p => <td key={p.year}>{fmtPct(p.growth, 1)}</td>)}</tr>
                                <tr><td className="metric-label">Revenue</td>{dcf.details.projections.map(p => <td key={p.year}>{fmtCompactMoney(p.revenue, cur)}</td>)}</tr>
                                <tr><td className="metric-label">FCFF</td>{dcf.details.projections.map(p => <td key={p.year}>{fmtCompactMoney(p.fcff, cur)}</td>)}</tr>
                                <tr><td className="metric-label">Present value</td>{dcf.details.projections.map(p => <td key={p.year}>{fmtCompactMoney(p.presentValue, cur)}</td>)}</tr>
                            </tbody>
                        </table>
                    </div>
                </details>
            )}

            {/* Assumptions */}
            <div className="section-card">
                <div className="section-header-row">
                    <h3>Assumptions</h3>
                    <button className="fv-link-btn" onClick={() => setShowAssumptions(s => !s)}>{showAssumptions ? 'Hide' : 'Edit assumptions'}</button>
                </div>
                <div className="fv-rate-strip">
                    <span>Cost of equity <strong>{fmtPct(rates.costOfEquity, 2)}</strong></span>
                    <span>After-tax cost of debt <strong>{fmtPct(rates.costOfDebtAfterTax, 2)}</strong></span>
                    <span>WACC <strong>{fmtPct(rates.wacc, 2)}</strong></span>
                    <span>Mid-term growth <strong>{fmtPct(a.stage1Growth, 1)}</strong></span>
                    <span>Terminal growth <strong>{fmtPct(a.terminalGrowth, 2)}</strong></span>
                </div>
                {showAssumptions && (
                    <div className="fv-assumptions">
                        <fieldset>
                            <legend>Discount rate (CAPM / WACC)</legend>
                            <PctInput label="Risk-free rate" value={a.riskFreeRate} onChange={v => set({ riskFreeRate: v })} hint="10-year US Treasury yield" />
                            <PctInput label="Equity risk premium" value={a.equityRiskPremium} onChange={v => set({ equityRiskPremium: v })} />
                            <NumInput label="Beta (adjusted)" value={a.beta} suffix="" step={0.05} onChange={v => set({ beta: v })} hint={`Raw beta ${isNum(a.rawBeta) ? a.rawBeta.toFixed(2) : NA}, Blume-adjusted`} />
                            <PctInput label="Pre-tax cost of debt" value={a.costOfDebtPreTax} onChange={v => set({ costOfDebtPreTax: v })} />
                            <PctInput label="Tax rate" value={a.taxRate} onChange={v => set({ taxRate: v })} />
                            <PctInput label="Debt / capital" value={a.debtWeight} onChange={v => set({ debtWeight: Math.min(0.95, Math.max(0, v)) })} hint="Market-value weights" />
                        </fieldset>
                        <fieldset>
                            <legend>Growth and margins</legend>
                            <PctInput label="Year-1 revenue growth" value={a.nearTermGrowth} onChange={v => set({ nearTermGrowth: v })} hint="Consensus next fiscal year" />
                            <PctInput label="Years 2–5 growth" value={a.stage1Growth} onChange={v => set({ stage1Growth: v })} hint="Blend of history and consensus; fades to terminal in years 6–10" />
                            <PctInput label="Terminal growth" value={a.terminalGrowth} onChange={v => set({ terminalGrowth: v })} hint="Capped at the risk-free rate" />
                            <PctInput label="FCFF margin" value={a.fcfMargin} onChange={v => set({ fcfMargin: v })} hint="Average of up to 4 years" />
                            <label className="fv-input fv-check">
                                <input type="checkbox" checked={a.subtractSbc}
                                    onChange={e => set({ subtractSbc: e.target.checked, fcfMargin: baseFcfMargin(inputs, { subtractSbc: e.target.checked, taxRate: a.taxRate }) })} />
                                <span>Treat stock-based compensation as a cash cost</span>
                            </label>
                        </fieldset>
                        <fieldset>
                            <legend>Peer multiples {peers?.source === 'peers' ? `(median of ${peers.peers.length} peers)` : '(sector benchmarks)'}</legend>
                            <NumInput label="Forward P/E" value={a.multiples.forwardPE} onChange={v => setMultiple('forwardPE', v)} />
                            <NumInput label="EV / EBITDA" value={a.multiples.evEbitda} onChange={v => setMultiple('evEbitda', v)} />
                            <NumInput label="EV / Sales" value={a.multiples.evRevenue} onChange={v => setMultiple('evRevenue', v)} />
                            <NumInput label="Price / Book" value={a.multiples.priceToBook} onChange={v => setMultiple('priceToBook', v)} />
                            {result.profile === 'reit' && <NumInput label="Price / FFO" value={a.multiples.pFfo} onChange={v => setMultiple('pFfo', v)} />}
                            {peers?.peers?.length > 0 && <p className="fv-input-hint fv-peers">Peers: {peers.peers.join(', ')}</p>}
                        </fieldset>
                        <fieldset>
                            <legend>Returns and dividends</legend>
                            {result.profile === 'bank' && <PctInput label="Long-run ROE" value={a.longRunRoe} onChange={v => set({ longRunRoe: v })} hint={`Current ROE ${fmtPct(inputs.roe, 1)}; residual-income fade target`} />}
                            <PctInput label="Dividend growth (years 1–5)" value={a.dividendGrowth} onChange={v => set({ dividendGrowth: v })} />
                            <PctInput label="Bear probability" value={a.scenarioProbabilities.bear} onChange={v => set({ scenarioProbabilities: normaliseProbs({ ...a.scenarioProbabilities, bear: v }, 'bear') })} />
                            <PctInput label="Bull probability" value={a.scenarioProbabilities.bull} onChange={v => set({ scenarioProbabilities: normaliseProbs({ ...a.scenarioProbabilities, bull: v }, 'bull') })} />
                        </fieldset>
                    </div>
                )}
            </div>

            {/* Notes */}
            <div className="section-card fv-notes">
                <h3>Methodology Notes</h3>
                <ul>
                    <li>Bear and bull cases move mid-term growth by ±{fmtPct(Math.max(0.03, Math.abs(a.stage1Growth) * 0.35), 1)}, FCFF margin by ±10%, discount rates by ±0.5 pts and terminal growth by ±0.5 pts. Multiples move to the peer 25th / 75th percentile.</li>
                    <li>Values are per share in {cur}, using {isNum(inputs.sharesOut) ? `${(inputs.sharesOut / 1e9).toFixed(2)}B` : 'reported'} shares (market cap ÷ price, so every share class is counted).</li>
                    {(result.warnings || []).map((w, i) => <li key={i} className="fv-warning">{w}</li>)}
                </ul>
                <p className="fv-disclaimer">Model output from public data, for research and education. It is not investment advice or a recommendation to buy or sell.</p>
            </div>
        </div>
    );
}

function normaliseProbs(p, changed) {
    const v = Math.min(0.9, Math.max(0, p[changed]));
    const other = changed === 'bear' ? 'bull' : 'bear';
    const o = Math.min(1 - v, Math.max(0, p[other]));
    return { ...p, [changed]: v, [other]: o, base: Math.max(0, 1 - v - o) };
}

function methodDriver(m, cur) {
    const d = m.details || {};
    if (!m.applicable) return '—';
    switch (m.key) {
        case 'dcf': return `TV ${fmtPct(d.terminalShare, 0)} of EV`;
        case 'pe': case 'evEbitda': case 'evRevenue': case 'pb': case 'pffo':
            return `${fmtMultiple(d.multiple)} (${fmtMultiple(d.multipleLow)}–${fmtMultiple(d.multipleHigh)})${d.source === 'peers' ? `, ${d.peerCount} peers` : ', benchmark'}`;
        case 'ri': return `BV ${fmtMoney(d.bookValuePerShare, cur)}, ROE ${fmtPct(d.roe, 1)} → ${fmtPct(d.longRunRoe, 1)}`;
        case 'ddm': return `DPS ${fmtMoney(d.dividendPerShare, cur)}, yield ${fmtPct(d.dividendYield, 1)}, g ${fmtPct(d.dividendGrowth, 1)}`;
        default: return METHOD_LABELS[m.key] || '';
    }
}
