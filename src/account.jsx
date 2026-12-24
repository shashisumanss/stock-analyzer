import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

const AccountContext = createContext({ enabled: false });
export const useAccount = () => useContext(AccountContext);

const SIGN_IN_ERRORS = {
    'auth/popup-blocked': 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.',
    'auth/account-exists-with-different-credential': 'You already have an account with this email through the other sign-in option. Please use that one.',
    'auth/network-request-failed': 'Could not reach the sign-in service. Check your connection and try again.',
};
const LINK_ERRORS = {
    ...SIGN_IN_ERRORS,
    'auth/invalid-action-code': 'This sign-in link has expired or was already used. Please request a new one.',
    'auth/expired-action-code': 'This sign-in link has expired. Please request a new one.',
    'auth/invalid-email': 'That email address does not match this sign-in link. Please check it and try again.',
    'auth/quota-exceeded': 'Too many sign-in emails have been sent today. Please try again tomorrow or use Google.',
    'auth/too-many-requests': 'Too many attempts. Please wait a few minutes and try again.',
};
const EMAIL_KEY = 'signInEmail'; // so the link can finish signing in without asking for the address again
const savedEmail = {
    get: () => { try { return localStorage.getItem(EMAIL_KEY); } catch { return null; } },
    set: (v) => { try { if (v) localStorage.setItem(EMAIL_KEY, v); else localStorage.removeItem(EMAIL_KEY); } catch { /* asked for again instead */ } },
};
const CANCELLED = ['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/user-cancelled'];

const DEVICE_KEY = 'watchlist';
const MAX_ON_DEVICE = 100;
const readDevice = () => {
    try {
        const v = JSON.parse(localStorage.getItem(DEVICE_KEY));
        return Array.isArray(v) ? v.filter(s => typeof s === 'string') : [];
    } catch { return []; }
};
const writeDevice = (symbols) => {
    try { localStorage.setItem(DEVICE_KEY, JSON.stringify(symbols)); } catch { throw new Error('This browser is blocking storage, so the watchlist cannot be saved here.'); }
};

async function request(url, options) {
    const r = await fetch(url, options);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || 'Your watchlist is unavailable right now.');
    return body;
}

export function AccountProvider({ children }) {
    const [config, setConfig] = useState(null);
    const [user, setUser] = useState(null);
    const [ready, setReady] = useState(false);          // whether we know if someone is signed in
    const [items, setItems] = useState(null);           // null until the list has loaded
    const [message, setMessage] = useState(null);
    const [dialog, setDialog] = useState(false);        // whether the sign-in dialog is open
    const [emailLink, setEmailLink] = useState(null);   // a sign-in link that still needs its email address
    const fb = useRef(null);

    // Load the sign-in library up front: opening its pop-up later must happen directly in the click
    useEffect(() => {
        let off = () => {}, stopped = false;
        (async () => {
            const cfg = await fetch('/api/auth-config').then(r => r.json());
            if (!cfg.enabled || stopped) return;
            const [{ initializeApp, getApps }, auth] = await Promise.all([import('firebase/app'), import('firebase/auth')]);
            if (stopped) return;
            const app = getApps()[0] || initializeApp({ apiKey: cfg.apiKey, authDomain: cfg.authDomain, projectId: cfg.projectId });
            const instance = auth.getAuth(app);
            if (cfg.emulator && !instance.emulatorConfig) auth.connectAuthEmulator(instance, `http://${cfg.emulator}`, { disableWarnings: true });
            fb.current = { auth: instance, lib: auth };
            setConfig(cfg);
            if (auth.isSignInWithEmailLink(instance, window.location.href)) {
                const link = window.location.href;
                window.history.replaceState(null, '', window.location.pathname); // the code works once, so keep it out of reloads and history
                const email = savedEmail.get();
                if (email) {
                    await auth.signInWithEmailLink(instance, email, link).then(() => savedEmail.set(null), (err) => setMessage(LINK_ERRORS[err?.code] || 'Sign-in did not work. Please request a new link.'));
                } else {
                    setEmailLink(link); // opened on another device: ask which address it was sent to
                    setDialog(true);
                }
                if (stopped) return;
            }
            off = auth.onAuthStateChanged(instance, (u) => {
                setUser(u ? { uid: u.uid, name: u.displayName || u.email || 'Your account', email: u.email } : null);
                setReady(true);
            });
        })().catch(err => console.warn('Sign-in is unavailable:', err?.message));
        return () => { stopped = true; off(); };
    }, []);

    // Signed in: the list lives in the account. Otherwise it lives on this device.
    const uid = user?.uid;

    const api = useCallback(async (method, path = '') => {
        const token = await fb.current?.auth.currentUser?.getIdToken();
        if (!token) throw new Error('Please sign in again.');
        return request(`/api/watchlist${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
    }, []);

    const changes = useRef(0); // counts stars and removals, to spot a refresh that has gone out of date

    const add = useCallback(async (symbol) => {
        changes.current++;
        let item;
        if (uid) {
            ({ item } = await api('PUT', `/${encodeURIComponent(symbol)}`));
        } else {
            const ticker = symbol.replace(/^([A-Z]{1,5})\.([AB])$/, '$1-$2'); // BRK.B is BRK-B in the data source
            [item] = (await request(`/api/watchlist-quotes?symbols=${encodeURIComponent(ticker)}`)).items;
            if (!item) throw new Error(`No stock found for ${symbol}.`);
            const saved = readDevice();
            if (!saved.includes(item.symbol)) {
                if (saved.length >= MAX_ON_DEVICE) throw new Error(`A watchlist can hold up to ${MAX_ON_DEVICE} stocks.`);
                writeDevice([...saved, item.symbol]);
            }
        }
        changes.current++;
        setItems(list => (list?.some(i => i.symbol === item.symbol) ? list.map(i => (i.symbol === item.symbol ? item : i)) : [...(list || []), item]));
    }, [api, uid]);

    const remove = useCallback(async (symbol) => {
        changes.current++;
        if (uid) await api('DELETE', `/${encodeURIComponent(symbol)}`);
        else writeDevice(readDevice().filter(s => s !== symbol));
        changes.current++;
        setItems(list => (list || []).filter(i => i.symbol !== symbol));
    }, [api, uid]);

    const current = useRef(uid);
    current.current = uid;
    const refresh = useCallback(async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
            const seen = changes.current;
            let list;
            if (uid) {
                ({ items: list } = await api('GET'));
            } else {
                const saved = readDevice();
                const quotes = saved.length ? (await request(`/api/watchlist-quotes?symbols=${encodeURIComponent(saved.join(','))}`).catch(() => ({ items: [] }))).items : [];
                list = readDevice().map(symbol => quotes.find(q => q.symbol === symbol) || { symbol });
            }
            if (current.current !== uid) return; // a reply for someone who has since signed out
            if (seen === changes.current) return setItems(list);
        }
    }, [api, uid]);

    useEffect(() => {
        const onDevice = readDevice().map(symbol => ({ symbol }));
        setItems(uid && !onDevice.length ? null : onDevice); // keep showing them while they move into the account
        (async () => {
            // On sign-in, move the stocks starred on this device into the account
            if (uid) {
                for (const symbol of readDevice()) {
                    await api('PUT', `/${encodeURIComponent(symbol)}`);
                    writeDevice(readDevice().filter(s => s !== symbol));
                }
            }
        })().catch(e => setMessage(e.message)).then(refresh).catch(e => setMessage(e.message));
    }, [uid, api, refresh]);

    useEffect(() => {
        if (!message) return;
        const t = setTimeout(() => setMessage(null), 6000);
        return () => clearTimeout(t);
    }, [message]);

    const signIn = async (provider) => {
        const { auth, lib } = fb.current;
        const p = provider === 'apple' ? new lib.OAuthProvider('apple.com') : new lib.GoogleAuthProvider();
        if (provider === 'apple') { p.addScope('email'); p.addScope('name'); } else p.setCustomParameters({ prompt: 'select_account' });
        try {
            await lib.signInWithPopup(auth, p);
            setDialog(false);
        } catch (err) {
            if (!CANCELLED.includes(err?.code)) throw new Error(SIGN_IN_ERRORS[err?.code] || 'Sign-in did not work. Please try again.');
        }
    };

    const sendEmailLink = async (email) => {
        const { auth, lib } = fb.current;
        try {
            await lib.sendSignInLinkToEmail(auth, email, { url: `${window.location.origin}/`, handleCodeInApp: true });
            savedEmail.set(email);
        } catch (err) {
            throw new Error(err?.code === 'auth/invalid-email' ? 'Please enter a valid email address.' : LINK_ERRORS[err?.code] || 'The email could not be sent. Please try again.');
        }
    };
    const finishEmailLink = async (email) => {
        const { auth, lib } = fb.current;
        try {
            await lib.signInWithEmailLink(auth, email, emailLink);
            savedEmail.set(null);
            setEmailLink(null);
            setDialog(false);
        } catch (err) {
            if (/action-code/.test(err?.code)) setEmailLink(null); // a dead link: offer a new one
            throw new Error(LINK_ERRORS[err?.code] || 'Sign-in did not work. Please try again.');
        }
    };

    const symbols = useMemo(() => new Set((items || []).map(i => i.symbol)), [items]);

    const toggle = async (symbol) => {
        if (!items) return;
        const before = items;
        const removing = symbols.has(symbol);
        setItems(removing ? items.filter(i => i.symbol !== symbol) : [...items, { symbol }]);
        try {
            await (removing ? remove(symbol) : add(symbol));
        } catch (e) {
            // Undo just this change; others may have happened meanwhile
            const old = before.find(i => i.symbol === symbol);
            setItems(list => (removing ? [...(list || []), old] : (list || []).filter(i => i.symbol !== symbol)));
            setMessage(e.message);
        }
    };

    const value = {
        enabled: Boolean(config), providers: config?.providers || [], ready, user, items, symbols, message, dialog,
        openSignIn: () => setDialog(true), closeSignIn: () => { setDialog(false); setEmailLink(null); },
        emailLink: Boolean(emailLink), sendEmailLink, finishEmailLink,
        signIn, signOut: () => fb.current.lib.signOut(fb.current.auth), toggle, add, refresh,
    };
    return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}
