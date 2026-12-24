// Sign-in settings and per-user watchlists.
// The browser signs in with Firebase and sends its ID token; every watchlist request is tied to the
// user ID inside that verified token, never to anything else the client says.

export const MAX_WATCHLIST = 100;
const SYMBOL = /^[A-Z0-9^][A-Z0-9.\-=^]{0,14}$/;

export function memoryStore() {
    const lists = new Map();
    return {
        async get(uid) { return [...(lists.get(uid) || [])]; },
        async update(uid, fn) { const next = fn([...(lists.get(uid) || [])]); lists.set(uid, next); return next; },
    };
}

export function firestoreStore(db) {
    const ref = (uid) => db.collection('watchlists').doc(uid);
    const read = (snap) => (Array.isArray(snap.data()?.symbols) ? snap.data().symbols : []);
    return {
        async get(uid) { return read(await ref(uid).get()); },
        // A transaction, so two devices changing the list at once don't undo each other
        async update(uid, fn) {
            return db.runTransaction(async (tx) => {
                const next = fn(read(await tx.get(ref(uid))));
                tx.set(ref(uid), { symbols: next, updatedAt: new Date() });
                return next;
            });
        },
    };
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

/**
 * @param verify    async (idToken) => uid, throws if the token is not valid
 * @param getQuotes async (symbols) => rows with a `symbol` field; may omit unknown symbols
 */
export function registerAccounts(app, { config, verify, store, getQuotes }) {
    const enabled = Boolean(config && verify && store);

    app.get('/api/auth-config', (req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.json(enabled ? { enabled: true, ...config } : { enabled: false });
    });

    // Prices for a watchlist kept on the device by someone who has not signed in
    app.get('/api/watchlist-quotes', async (req, res) => {
        const symbols = [...new Set(String(req.query.symbols || '').toUpperCase().split(','))].filter(s => SYMBOL.test(s)).slice(0, MAX_WATCHLIST);
        if (!symbols.length) return res.status(400).json({ error: 'Enter a valid ticker symbol.' });
        try {
            res.json({ items: await getQuotes(symbols) });
        } catch {
            res.status(502).json({ error: 'Prices are unavailable right now. Please try again shortly.' });
        }
    });
    if (!enabled) return;

    const signedIn = (fn) => async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const token = /^Bearer (\S+)$/.exec(req.get('authorization') || '')?.[1];
            const uid = token && await verify(token).catch(() => null);
            if (!uid) throw new HttpError(401, 'Please sign in again.');
            res.json(await fn(uid, req));
        } catch (err) {
            if (!(err instanceof HttpError)) console.error(`${req.method} watchlist:`, String(err?.message).slice(0, 300));
            res.status(err.status >= 400 && err instanceof HttpError ? err.status : 503)
                .json({ error: err instanceof HttpError ? err.message : 'Your watchlist is unavailable right now. Please try again shortly.' });
        }
    };

    app.get('/api/watchlist', signedIn(async (uid) => {
        const symbols = await store.get(uid);
        // Prices are a bonus: the list still shows if the market data source is down
        const quotes = symbols.length ? await getQuotes(symbols).catch(() => []) : [];
        const bySymbol = new Map(quotes.map(q => [q.symbol, q]));
        return { items: symbols.map(symbol => bySymbol.get(symbol) || { symbol }) };
    }));

    app.put('/api/watchlist/:ticker', signedIn(async (uid, req) => {
        const quotes = await getQuotes([req.params.ticker]).catch(() => { throw new HttpError(502, 'Could not check that ticker right now. Please try again.'); });
        const item = quotes[0];
        if (!item) throw new HttpError(404, `No stock found for ${req.params.ticker}.`);
        await store.update(uid, (list) => {
            if (list.includes(item.symbol)) return list;
            if (list.length >= MAX_WATCHLIST) throw new HttpError(409, `A watchlist can hold up to ${MAX_WATCHLIST} stocks.`);
            return [...list, item.symbol];
        });
        return { item };
    }));

    app.delete('/api/watchlist/:ticker', signedIn(async (uid, req) => {
        await store.update(uid, (list) => list.filter(s => s !== req.params.ticker));
        return { removed: req.params.ticker };
    }));
}
