import { useEffect, useRef } from 'react';

const isLocalhost = typeof window !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname);

const AdBanner = ({ dataAdSlot, dataAdFormat = 'auto', fullWidthResponsive = 'true' }) => {
    const insRef = useRef(null);

    useEffect(() => {
        const ins = insRef.current;
        // AdSense fills each <ins> once. React StrictMode (and remounts) would push twice,
        // which AdSense reports as an error, so only push for a slot that is still empty.
        if (!ins || isLocalhost || ins.getAttribute('data-adsbygoogle-status')) return;
        try {
            (window.adsbygoogle = window.adsbygoogle || []).push({});
        } catch (err) {
            console.warn('AdSense could not fill slot', dataAdSlot, err?.message);
        }
    }, [dataAdSlot]);

    if (isLocalhost) return null; // ads never serve on localhost

    return (
        <div className="ad-container my-4 text-center w-full overflow-hidden flex justify-center items-center min-h-[90px] bg-slate-800/20 rounded-xl border border-slate-700/50">
            <ins
                ref={insRef}
                className="adsbygoogle"
                style={{ display: 'block', minWidth: '250px', width: '100%' }}
                data-ad-client="ca-pub-9885992062134301"
                data-ad-slot={dataAdSlot}
                data-ad-format={dataAdFormat}
                data-full-width-responsive={fullWidthResponsive}
            />
        </div>
    );
};

export default AdBanner;
