import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import { AccountProvider } from './account.jsx'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
        <AccountProvider>
            <App />
        </AccountProvider>
    </React.StrictMode>,
)

// A tab left open across a release may ask for a code file that no longer exists: reload once to update
window.addEventListener('vite:preloadError', () => {
    const last = Number(sessionStorage.getItem('reloadedAt')) || 0;
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem('reloadedAt', String(Date.now()));
    window.location.reload();
});
