import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerAccounts, memoryStore, MAX_WATCHLIST } from '../accounts.js';

const known = new Set(['AAPL', 'MSFT', ...Array.from({ length: MAX_WATCHLIST }, (_, i) => `T${i}`)]);
async function start(t, over = {}) {
    const app = express();
    app.param('ticker', (req, res, next, raw) => { req.params.ticker = raw.toUpperCase(); next(); });
    const store = memoryStore();
    registerAccounts(app, {
        config: { apiKey: 'k' }, store,
        verify: async (tok) => { if (!tok.startsWith('ok-')) throw new Error('bad'); return tok.slice(3); },
        getQuotes: async (syms) => syms.filter(s => known.has(s)).map(symbol => ({ symbol, price: 1 })), ...over,
    });
    const server = app.listen(0); await new Promise(r => server.once('listening', r));
    t.after(() => server.close());
    const call = async (method, path, token) => {
        const r = await fetch(`http://localhost:${server.address().port}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
        return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') };
    };
    return { call, store };
}
const symbols = (r) => r.body.items.map(i => i.symbol);

test('requests without a valid token are refused', async (t) => {
    const { call } = await start(t);
    for (const [m, p] of [['GET', '/api/watchlist'], ['PUT', '/api/watchlist/AAPL'], ['DELETE', '/api/watchlist/AAPL']]) {
        assert.equal((await call(m, p)).status, 401);
        assert.equal((await call(m, p, 'forged')).status, 401);
    }
});

test('starts empty; add, no duplicates, remove; users never see each other', async (t) => {
    const { call } = await start(t);
    assert.deepEqual(symbols(await call('GET', '/api/watchlist', 'ok-ann')), []);
    await call('PUT', '/api/watchlist/aapl', 'ok-ann');
    await call('PUT', '/api/watchlist/AAPL', 'ok-ann');
    await call('PUT', '/api/watchlist/MSFT', 'ok-ann');
    const mine = await call('GET', '/api/watchlist', 'ok-ann');
    assert.deepEqual(symbols(mine), ['AAPL', 'MSFT']);
    assert.match(mine.cache, /no-store/);
    assert.deepEqual(symbols(await call('GET', '/api/watchlist', 'ok-bob')), []);
    await call('DELETE', '/api/watchlist/AAPL', 'ok-bob');
    await call('DELETE', '/api/watchlist/MSFT', 'ok-ann');
    assert.deepEqual(symbols(await call('GET', '/api/watchlist', 'ok-ann')), ['AAPL']);
});

test('unknown tickers and a full list are rejected', async (t) => {
    const { call, store } = await start(t);
    assert.equal((await call('PUT', '/api/watchlist/NOPE', 'ok-a')).status, 404);
    await store.update('a', () => Array.from({ length: MAX_WATCHLIST }, (_, i) => `T${i}`));
    assert.equal((await call('PUT', '/api/watchlist/AAPL', 'ok-a')).status, 409);
});

test('the list still loads when prices are unavailable, and is off when not configured', async (t) => {
    const { call, store } = await start(t, { getQuotes: async () => { throw new Error('down'); } });
    await store.update('a', () => ['AAPL']);
    assert.deepEqual((await call('GET', '/api/watchlist', 'ok-a')).body.items, [{ symbol: 'AAPL' }]);
    const off = await start(t, { config: null });
    assert.deepEqual((await off.call('GET', '/api/auth-config')).body, { enabled: false });
    assert.equal((await off.call('GET', '/api/watchlist', 'ok-a')).status, 404);
    // Without an account, prices for a list kept on the device still work
    assert.deepEqual(symbols(await off.call('GET', '/api/watchlist-quotes?symbols=aapl,AAPL,NOPE,%3Cx%3E')), ['AAPL']);
    assert.equal((await off.call('GET', '/api/watchlist-quotes?symbols=')).status, 400);
});
