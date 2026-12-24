import { useEffect, useRef, useState } from 'react';
import { useAccount } from '../account';

const GoogleLogo = () => (
    <svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
);
const AppleLogo = () => (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
        <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
    </svg>
);

/** Star that adds a stock to, or removes it from, the watchlist */
export function StarButton({ symbol, className = '' }) {
    const { symbols, toggle } = useAccount();
    if (!symbol) return null;
    const on = symbols.has(symbol);
    const stop = (e) => e.stopPropagation(); // stars sit inside clickable rows
    return (
        <button type="button" className={`star-btn ${on ? 'on' : ''} ${className}`} aria-pressed={on}
            aria-label={on ? `Remove ${symbol} from watchlist` : `Add ${symbol} to watchlist`} title={on ? 'Remove from watchlist' : 'Add to watchlist'}
            onKeyDown={stop} onClick={(e) => { stop(e); toggle(symbol); }}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 2.8l2.85 5.78 6.38.93-4.62 4.5 1.1 6.35L12 17.35l-5.7 3 1.09-6.35-4.62-4.5 6.38-.93z" />
            </svg>
        </button>
    );
}

export function AccountButton() {
    const { enabled, ready, user, openSignIn, signOut } = useAccount();
    if (!enabled || !ready) return null;
    if (!user) return <button className="account-btn" onClick={openSignIn}>Sign in</button>;
    return (
        <div className="account-user">
            <span className="account-name" title={user.email || undefined}>{user.name}</span>
            <button className="account-btn" onClick={signOut}>Sign out</button>
        </div>
    );
}

export function SignInDialog() {
    const { dialog, closeSignIn, signIn, providers, emailLink, sendEmailLink, finishEmailLink } = useAccount();
    const ref = useRef(null);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const [email, setEmail] = useState('');
    const [sentTo, setSentTo] = useState(null);
    useEffect(() => {
        setError(null);
        setSentTo(null);
        if (dialog && !ref.current.open) ref.current.showModal();
        if (!dialog && ref.current?.open) ref.current.close();
    }, [dialog]);
    const go = async (provider) => {
        setError(null);
        setBusy(true);
        try { await signIn(provider); } catch (e) { setError(e.message); }
        setBusy(false);
    };
    const submitEmail = async (e) => {
        e.preventDefault();
        const address = email.trim();
        setError(null);
        setBusy(true);
        try {
            if (emailLink) await finishEmailLink(address);
            else { await sendEmailLink(address); setSentTo(address); }
        } catch (err) { setError(err.message); }
        setBusy(false);
    };
    const emailForm = (label) => (
        <form className="email-form" onSubmit={submitEmail}>
            <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Email address" aria-label="Email address" autoComplete="email" maxLength={254} />
            <button type="submit" className="provider-btn email" disabled={busy || !email.trim()}>{busy ? 'Please wait…' : label}</button>
        </form>
    );
    return (
        <dialog ref={ref} className="signin-dialog" aria-labelledby="signin-title" onClose={closeSignIn} onClick={(e) => { if (e.target === ref.current) closeSignIn(); }}>
            <div className="signin-body">
                {emailLink ? (
                    <>
                        <h2 id="signin-title">Confirm your email</h2>
                        <p>Enter the address this sign-in link was sent to.</p>
                        {emailForm('Finish signing in')}
                    </>
                ) : sentTo ? (
                    <>
                        <h2 id="signin-title">Check your email</h2>
                        <p role="status">We sent a sign-in link to <strong>{sentTo}</strong>. Open it on this device to finish. If it hasn't arrived in a few minutes, look in your spam folder.</p>
                        <button className="signin-cancel" onClick={() => setSentTo(null)}>Use a different email</button>
                    </>
                ) : (
                    <>
                        <h2 id="signin-title">Sign in or sign up</h2>
                        <p>Optional: signing in keeps your watchlist with you on every device. New here? Your account is created the first time you sign in.</p>
                        {providers.includes('google') && <button className="provider-btn google" disabled={busy} onClick={() => go('google')}><GoogleLogo /> Continue with Google</button>}
                        {providers.includes('apple') && <button className="provider-btn apple" disabled={busy} onClick={() => go('apple')}><AppleLogo /> Continue with Apple</button>}
                        {providers.includes('email') && (
                            <>
                                {providers.length > 1 && <div className="signin-or">or</div>}
                                {emailForm('Email me a sign-in link')}
                            </>
                        )}
                    </>
                )}
                {error && <p className="signin-error" role="alert">{error}</p>}
                <button className="signin-cancel" onClick={closeSignIn}>{sentTo ? 'Close' : 'Not now'}</button>
            </div>
        </dialog>
    );
}

export function AccountMessage() {
    const { message } = useAccount();
    return message ? <div className="account-message" role="alert">{message}</div> : null;
}
