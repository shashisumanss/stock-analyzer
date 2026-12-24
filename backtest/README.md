# Does the fair value model predict returns?

**No reliable evidence that it does.** Across 2,435 valuations of 307 large US companies from 2012 to 2025, the model's upside had almost no relationship with what the stocks did next. Ratings such as "Strong Buy" and "Strong Sell" should not be read as forecasts.

Reproduce with `npm run backtest`. Full numbers are in `results.json`.

## Results

Rank correlation runs from -1 to 1; 0 means no relationship. A t-statistic above about 2 is the usual bar for "probably not luck".

| Signal | 12 months | t | 36 months | t |
|---|---|---|---|---|
| **Fair value upside (current assumptions)** | 0.028 | 0.7 | 0.025 | 0.8 |
| Fair value upside (original assumptions) | 0.026 | 0.7 | 0.020 | 0.6 |
| Ranked within sector | 0.003 | 0.1 | | |
| Yardstick: free cash flow yield | 0.041 | 1.2 | 0.072 | 2.5 |
| Yardstick: earnings yield | 0.009 | 0.2 | -0.003 | -0.1 |

Average 12-month return by verdict, relative to the average stock valued that year:

| Verdict (app rating) | Count | Excess return | t |
|---|---|---|---|
| Significantly Undervalued (Strong Buy) | 1,309 | +0.7% | 0.6 |
| Undervalued (Buy) | 238 | -0.6% | -0.3 |
| Fairly Valued (Hold) | 341 | -0.4% | -0.2 |
| Overvalued (Sell) | 221 | -2.4% | -1.2 |
| Significantly Overvalued (Strong Sell) | 326 | +1.1% | 0.5 |

- "Strong Sell" stocks did slightly better than "Strong Buy" stocks. Neither differs reliably from average.
- "Model agreement: High" did not help. Those valuations had a correlation of -0.034 (t -0.7).
- No single method passes the bar at 12 months. DCF was the most promising at 0.040 (t 1.2); dividend discount was the weakest at -0.044 (t -0.6).
- One ratio, free cash flow yield, did better than the whole model, most clearly at 36 months. It is one of many comparisons made here, and 36-month windows overlap, which overstates t.
- The price 12 months later was inside the bear-to-bull range 51% of the time, no more often than on the day of the valuation.

## Method

- **Dates:** every April 30 from 2012 to 2025, with returns including dividends.
- **Companies:** the 250 largest SEC filers by revenue in each prior year, so today's winners were not hand-picked.
- **Data:** only figures already filed with the SEC by that date, with later restatements hidden. Prices, dividends and splits come from Yahoo.
- **Peers:** same-industry companies valued on the same date.
- **Statistics:** correlations are computed per year, then averaged, so there are 14 observations, not 2,435.

## Limits

- **Analyst forecasts are missing.** The app uses consensus growth and forward EPS; no free archive of past forecasts exists. This tests the engine on reported history only, with trailing instead of forward P/E.
- **Survivorship.** Companies with no ticker today are absent: 84 of 250 in 2012, falling to 11 in 2025. This flatters average returns and could hide failures the model did or did not catch.
- **Industry labels** are today's, not those of the time.
- **Few years.** Fourteen yearly observations, mostly a rising market, can miss a small real effect.
- **REITs** were too few to test. Trading costs are ignored.
- **Share counts** missing from the SEC data exclude some companies, including Alphabet and Berkshire.

The assumptions were not re-tuned to improve these results, and should not be: fitting them to this data would make the test meaningless.
