# National Grid Telemetry Pipeline

A live dashboard of how clean Britain's electricity is right now, what it is made from, and the greenest hours in the next day to charge a car or run the washing machine.

Behind it, an hourly Python pipeline on GitHub Actions collects carbon intensity (gCO₂/kWh) and the generation mix from National Grid's Carbon Intensity API into PostgreSQL. Every three hours a Chronos-Bolt model forecasts the next 24 hours, and every forecast is scored against what actually happened and against a simple baseline.

**Live:** [jfor12.github.io/energy-stream-etl](https://jfor12.github.io/energy-stream-etl/)

## What it does

The dashboard shows:

- a plain answer to «Is now a good time to use power?» at the top (`goodTimeNow` in `dashboard/data.js`): yes when the electricity is rated low or very low, «better to wait until…» when the forecast shows three hours at least 20% cleaner, otherwise an average time. When the latest reading is more than 2½ hours old it answers from the forecast for the current hour and says so, or says it can't tell;
- a notice at the top whenever the readings or the forecast are late, naming the time the data is from;
- the latest carbon intensity (grams of CO₂ per kWh), with the API's rating (very low to very high), compared first with the 30-day average and then with the same hour yesterday;
- the greenest three hours in the next 24, from the latest forecast, and how much cleaner they are than now (a good time to charge a car or run the washing machine); hidden when the forecast is stale;
- the generation mix at that hour: low carbon, with wind and solar shown as part of it, and gas;
- intensity over 24 hours to 12 months, with the latest 24-hour forecast and its likely (80%) range, the latest reading and the current time marked;
- the electricity supply mix (generation plus imports, with coal on its own), with each source's average share for the period (hourly up to 7 days, daily beyond);
- forecast accuracy against a naive baseline, with a one-line summary;
- pipeline health.

A return visit shows the last figures at once, dimmed, while the live data loads. Every chart has a table view, tooltips that work with a mouse, a tap or the keyboard, and light and dark themes. On phones the charts are taller, the supply chart comes before its averages, and the forecast table shows carbon intensity with the other four metrics one tap away.

## How it works

```mermaid
flowchart LR
    API[Carbon Intensity API] -->|hourly, last 24 h| ETL[etl_job.py<br>GitHub Actions]
    ETL --> T[(grid_telemetry<br>Supabase Postgres)]
    T -->|every 3 h, last 14 days| F[forecast.py<br>Chronos-Bolt]
    F --> P[(grid_predictions)]
    T --> V[SQL views]
    P --> V
    V -->|read-only REST API| D[Dashboard<br>GitHub Pages]
```

**Collection** (`etl_job.py`, hourly). The [Carbon Intensity API](https://carbon-intensity.github.io/api-definitions/) publishes data every half hour. Each run:

- fetches the last 24 hours of intensity and generation mix;
- validates every half-hour reading: readings with a malformed time window, a value out of range, or a mix that doesn't add up to about 100% are rejected and counted;
- stores one row per hour, the average of that hour's two readings.

Every run re-reads the previous 24 hours, so a run GitHub delays or skips leaves no gap, and an hour stored from a forecast is updated when the measured value is published. When the latest stored hour is older than that, the run reloads as many days as the gap needs (up to seven), so a longer outage fills itself in too. Reruns are safe: rows are upserted on a unique hour, and a row is never replaced by one built from fewer readings.

Backfills (`--days`) save each day as soon as it is fetched, in a single database round trip. If the API keeps failing on one day, that day is skipped and listed in `etl_runs`, and the run shows red. Everything else is kept, and a rerun fills in the gap. When the API answers but has published nothing at all for the whole period (an outage at the source), the run shows a warning instead of red for up to three days after the latest stored hour, then red again.

**Forecasting** (`forecast.py`, every 3 hours). Since 19 December 2026 a Cloudflare cron trigger on the portfolio site's Worker starts both jobs on time (collection at ten past each hour, the forecast every 3 hours at :40), because GitHub's own timer, kept as the fallback, often starts scheduled runs hours late. The forecast job still runs the collection first rather than relying on the hourly run. Working from the latest complete hour, it:

- takes the last 14 days of carbon intensity and the wind, solar, gas and nuclear shares;
- forecasts the next 24 hours of each with [`amazon/chronos-bolt-small`](https://huggingface.co/amazon/chronos-bolt-small), a pretrained time-series model that runs on the Actions CPU;
- stores the median as `predicted_value`, and the 10th and 90th percentiles as `predicted_low` and `predicted_high` (an 80% prediction interval).

It refuses to forecast from stale or thin history rather than store a bad forecast. When the history is stale only because the Carbon Intensity API itself has published nothing newer, the run is skipped with a warning instead of failing, for up to three days; after that it fails again so a long outage is still noticed.

**Evaluation** (`sql/views.sql`). `forecast_accuracy` lines each forecast up with the actual value and with a naive baseline, the value 24 hours earlier, which is hard to beat for a daily-cycle series. `forecast_skill` summarises each metric: mean absolute error for the model and the baseline, skill (above 0 means the model beats the baseline), and how often the actual value fell inside the 80% interval.

**Monitoring.**

- Every run of either job writes a row to `etl_runs`: job, status, rows inserted, updated and rejected, duration, and the full traceback on failure.
- A failed run exits non-zero, so it shows red in GitHub Actions and GitHub notifies you. The ETL log is uploaded as an artifact when a run fails.
- GitHub switches off scheduled workflows in a public repository after 60 days without a commit. `.github/workflows/keepalive.yml` re-enables the ETL and forecast workflows on the 1st and 15th of each month, which restarts that count.

**Dashboard** (`dashboard/`). A static page (plain HTML, CSS and JavaScript, no build step) that reads live data in the browser from Supabase's REST API with the public anon key. That key can only read the `dashboard_*` views: `sql/public_api.sql` closes everything else to it, including the raw tables, `etl_runs` with its error messages, and the older views, and locks the raw tables with row-level security. The public views run with the reader's permissions, as Supabase's security advisor requires; each passes on a view of the same name in the `dashboard_private` schema, which does the work with its owner's permissions. Supabase's API doesn't serve that schema, so keep it off the list of exposed schemas.

- **Freshness** comes from one rule (`freshness` in `dashboard/data.js`), used by both the banner and the Data updates card (formerly «Pipeline»). A reading whose hour started up to 2½ hours ago is fresh (readings are labelled by the start of their hour, and GitHub usually starts the hourly job up to an hour late); older than that, the data is delayed; more than 12 hours old, or a failed last collection run, counts as failed. The API publishes each half hour within minutes, so a delay means the collection job ran late.
- **The forecasting job** is shown as late after 4½ hours without a run, and failed after a day or a failed run.
- **Stored in the browser:** `grid:theme` and `grid:range` for the settings, and `grid:cache`, the last data loaded, kept for up to six hours. If the database can't be reached, the cached figures stay with a message saying so. The apps on jfor12.github.io share one storage area, hence the `grid:` prefix.

## Data model

All schema changes live in `sql/schema.sql`. They are idempotent, applied at the start of each run, and only ever add columns, so existing queries and dashboards keep working.

| Table / view | What it holds |
|---|---|
| `grid_telemetry` | One row per hour: `overall_intensity` plus National Grid's own `intensity_forecast`, whether the value is measured (`intensity_is_actual`), the API's rating of the hour (`intensity_index`: very low to very high), and the share of each of gas, coal, nuclear, wind, solar, hydro, biomass, imports and other. |
| `grid_predictions` | Forecasts, with `model`, `forecast_origin` and the 80% interval. Rows with no `model` came from an earlier Edge Function (see Notes). |
| `etl_runs` | One row per run of either job. |
| `forecast_accuracy`, `forecast_skill` | Forecast evaluation, as above. |
| `dashboard_hourly`, `dashboard_daily`, `dashboard_forecast`, `dashboard_forecast_skill`, `dashboard_pipeline` | What the dashboard reads (`sql/public_api.sql`), and the only things Supabase's public key can read. |

## Files

| File | What it does |
|---|---|
| `etl_job.py` | Collection: fetch, validate, store, backfill |
| `forecast.py` | Chronos-Bolt forecasts |
| `sql/schema.sql` | Tables, applied at the start of each run |
| `sql/views.sql` | Forecast evaluation views |
| `sql/public_api.sql` | The `dashboard_*` views and what the public key may read |
| `dashboard/` | The dashboard: `index.html`, `styles.css`, `app.js` (page), `charts.js`, `data.js` (data and freshness rules), `config.js`, `og-image.png` (the picture shown when the link is shared) |
| `tests/`, `dashboard/tests/` | Python tests (pytest) and dashboard unit and browser tests (Node) |
| `.github/workflows/` | `etl.yml` (hourly), `forecast.yml` (every 3 hours), `keepalive.yml`, `pages.yml` (dashboard), `ci.yml` (tests) |

## Running it locally

```bash
pip install -r requirements.txt
export DATABASE_URL='postgresql://…'     # Supabase: use the connection pooler string

python etl_job.py --dry-run               # fetch and validate only
python etl_job.py                         # load the last 24 hours
python etl_job.py --days 30               # backfill 30 days

pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements-forecast.txt
python forecast.py --smoke                # check the model runs, no database needed
python forecast.py                        # forecast and store
```

Both jobs also run from the Actions tab with **Run workflow**. The ETL has a `days` input for backfilling and a dry-run switch.

## Tests

```bash
pip install -r requirements-dev.txt
python -m pytest                          # unit tests
TEST_DATABASE_URL='postgresql://postgres:postgres@localhost:5432/test?sslmode=disable' python -m pytest

cd dashboard && node --test tests/*.test.mjs   # dashboard unit tests
npm install --no-save playwright@1.63.0 && npx playwright install chromium webkit   # once, for the next one
npm run test:browser                           # the dashboard as a visitor uses it, on a phone and a computer size
TEST_BROWSER=webkit npm run test:browser       # the same in Safari's engine
```

With `TEST_DATABASE_URL` set, the database tests run against a real Postgres. They start from the tables as they were before the current schema, and cover the upgrade, the upserts, failure logging, backfilling, forecasting and the accuracy views.

CI (`.github/workflows/ci.yml`) runs on every push and pull request:

- all the tests, against a Postgres service;
- the dashboard in a browser, with made-up readings;
- a dry run against the live API, to catch format changes;
- a smoke test that downloads and runs the forecasting model.

## Deployment

The jobs run on GitHub Actions and need the `DATABASE_URL` secret. The dashboard is published to GitHub Pages by `.github/workflows/pages.yml`. To set it up:

1. **Enable Pages:** under Settings → Pages, set Source to **GitHub Actions**.
2. **Add two variables:** under Settings → Secrets and variables → Actions → **Variables**, add:
   - `SUPABASE_URL`: the project URL, `https://<project-ref>.supabase.co`;
   - `SUPABASE_ANON_KEY`: the anon / publishable key, from Project Settings → API in Supabase.
3. **Deploy:** run the **Dashboard** workflow, or push a change to `dashboard/`.

## Notes

- **The earlier forecasts weren't real.** Until September 2026, forecasts came from a Supabase Edge Function triggered on every insert. Its Hugging Face token variable was never defined, so every call failed and it fell back to an average, plus a sine wave, plus random noise. Those rows have no `model` value, and the accuracy views ignore them.
- **Older hours aren't comparable.** Hours stored by the earlier version only recorded gas, nuclear, wind and solar, and sometimes a single half-hour reading. Running a backfill (`--days`) rewrites any period with the full mix; the API serves history going back years.
- **Intensity is the national figure** for Great Britain; regional data isn't collected.
