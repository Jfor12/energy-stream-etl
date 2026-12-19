// Grid carbon dashboard: reads the dashboard_* views from Supabase (read-only
// public key) and draws them. Refreshes every ten minutes; the charts keep
// their previous render (dimmed) while new data loads.

import {
    FUELS, RANGES, createClient, isConfigured, dayString, toSeries, summarise,
    intensityForecast, pipelineStatus, skillRows, skillSummary, mixAverages, freshness, num, greenestWindow, goodTimeNow, forecastStatus, dataAge,
} from './data.js';
import { lineChart, stackedArea, legend, tableView, formatTime } from './charts.js';

const $ = selector => document.querySelector(selector);
const config = window.DASHBOARD_CONFIG || {};
const REFRESH_MS = 10 * 60 * 1000;

const state = { range: '7d', hourly: [], daily: [], forecast: [], skill: [], pipeline: [], lastRuns: [] };
let charts = [];

// --- Loading -----------------------------------------------------------------------

async function load() {
    const client = createClient(config);
    const now = new Date();
    for (const chart of document.querySelectorAll('.chart')) chart.classList.add('is-loading');
    try {
        const [hourly, daily, forecast, skill, pipeline, lastEtl, lastForecast] = await Promise.all([
            client.hourlySince(new Date(now.getTime() - 31 * 86400000)),
            client.dailySince(dayString(now, 366)),
            client.forecast(),
            client.skill(),
            client.pipeline(),
            client.lastRun('etl'),
            client.lastRun('forecast'),
        ]);
        // The newest run of each job, even if the recent list is all one job.
        Object.assign(state, { hourly, daily, forecast, skill, pipeline, lastRuns: [...lastEtl, ...lastForecast], loadedAt: now });
        render();
        saveCache({ hourly, daily, forecast, skill, pipeline, lastRuns: state.lastRuns });
    } catch (error) {
        setStatus(`${error.message} Showing the last data loaded.`, 'failed');
    } finally {
        for (const chart of document.querySelectorAll('.chart')) chart.classList.remove('is-loading');
    }
}

// 18 Dec 2026: the last data loaded is kept in this browser, so a return visit shows the figures at once (dimmed
// while the fresh data loads) instead of dashes for a second or two. Kept for six hours at most; if storage is full
// or blocked, the dashboard simply waits for the network as before.
const CACHE_KEY = 'grid:cache';
const CACHE_MAX_MS = 6 * 3600 * 1000;

function saveCache(data) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data })); } catch {
        try { localStorage.removeItem(CACHE_KEY); } catch {}
    }
}

function showCached() {
    try {
        const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
        if (!cached?.data?.hourly?.length || !(Date.now() - cached.savedAt < CACHE_MAX_MS)) return;
        Object.assign(state, cached.data);
        render();
        setStatus(''); // the live load decides whether data is delayed
    } catch { /* a damaged copy is ignored; the live load replaces it */ }
}

function setStatus(message, kind = '') {
    $('#status').textContent = message;
    $('#status').className = `status${kind && message ? ` status--${kind}` : ''}`;
}

const latestReading = () => {
    const times = state.hourly.map(row => new Date(row.timestamp).getTime());
    return times.length ? new Date(Math.max(...times)) : null;
};
const lastEtlRun = () => [...state.lastRuns, ...state.pipeline].filter(run => run.job === 'etl')
    .sort((a, b) => new Date(b.run_timestamp) - new Date(a.run_timestamp))[0] || null;

// --- Rendering -----------------------------------------------------------------------

const intFmt = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
const pct = value => (value === null ? '–' : `${value.toFixed(value < 10 ? 1 : 0)}%`);
const ago = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });
function timeAgo(date, now = new Date()) {
    const minutes = Math.round((date - now) / 60000);
    if (Math.abs(minutes) < 60) return ago.format(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 48) return ago.format(hours, 'hour');
    return ago.format(Math.round(hours / 24), 'day');
}

function render() {
    for (const chart of charts) chart.destroy();
    charts = [];
    // One rule for how fresh the data is: the banner and the Data updates card both come from it.
    const fresh = freshness(latestReading(), lastEtlRun(), new Date());
    // 19 Dec 2026: the notice names the reading's time and says in plain words that the figures may be out of date;
    // a late forecast is mentioned too, as the "good time" answer and the greenest time depend on it.
    const latest = latestReading();
    const forecastRun = [...state.lastRuns, ...state.pipeline].filter(run => run.job === 'forecast')
        .sort((a, b) => new Date(b.run_timestamp) - new Date(a.run_timestamp))[0] || null;
    const forecastLate = forecastRun && forecastStatus(forecastRun, new Date()).state !== 'good';
    const notices = [];
    if (fresh.state !== 'fresh') notices.push(`${latest ? `This data is from ${clockFmt.format(latest)}, not from now. ` : ''}${fresh.message}`);
    if (forecastLate) notices.push(`The forecast is running late too: it was last updated ${timeAgo(new Date(forecastRun.run_timestamp))}.`);
    setStatus(notices.join(' '), fresh.state !== 'fresh' ? fresh.state : forecastLate ? 'delayed' : '');
    renderNow();
    renderIntensity();
    renderMix();
    renderAccuracy();
    renderPipeline();
}

const clockFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
const ESTIMATE_NOTE = 'National Grid hasn’t published the measured value for this hour yet, so this is its own estimate. A later run replaces it with the measured value.';

function renderNow() {
    const now = new Date();
    const summary = summarise(state.hourly, state.daily, now);
    if (!summary) {
        $('#now-value').textContent = '–';
        return;
    }
    $('#now-value').textContent = summary.intensity === null ? '–' : intFmt.format(summary.intensity);
    // "Latest data from 06:00, about 4 hours old", with "(an estimate)" explained on tap or hover.
    const time = $('#now-time');
    const sameDay = summary.time.toDateString() === now.toDateString();
    const age = dataAge(summary.ageHours);
    time.replaceChildren(`latest data from ${sameDay ? clockFmt.format(summary.time) : formatTime(summary.time)}${age ? `, ${age}` : ''}`);
    if (!summary.isActual) {
        const tip = document.createElement('button');
        tip.type = 'button';
        tip.className = 'tip';
        tip.textContent = 'estimate';
        tip.title = ESTIMATE_NOTE;
        tip.setAttribute('aria-expanded', 'false');
        tip.setAttribute('aria-controls', 'estimate-note');
        const note = document.createElement('span');
        note.id = 'estimate-note';
        note.className = 'tip__note';
        note.hidden = true;
        note.textContent = ESTIMATE_NOTE;
        tip.addEventListener('click', () => {
            const open = tip.getAttribute('aria-expanded') !== 'true';
            tip.setAttribute('aria-expanded', String(open));
            note.hidden = !open;
        });
        time.append(' (an ', tip, ')', note);
    }

    // The verdict: the API's own rating, in words and colour.
    const verdict = $('#now-band');
    verdict.hidden = !summary.band;
    verdict.className = summary.band ? `verdict verdict--${summary.band.key.replace(' ', '-')}` : 'verdict';
    verdict.replaceChildren();
    if (summary.band) {
        const label = document.createElement('span');
        label.className = 'vh';
        label.textContent = 'Rating: ';
        verdict.append(label, summary.band.label);
        verdict.title = summary.band.fromApi ? 'The Carbon Intensity API’s rating for this hour' : 'Rated with the Carbon Intensity API’s 2026 bands';
    }

    // Lead with the 30-day average; yesterday comes second.
    $('#now-average').textContent = summary.monthAverage === null ? '–' : intFmt.format(summary.monthAverage);
    const compare = $('#now-compare');
    compare.replaceChildren();
    if (summary.vsAverage !== null) {
        const strong = document.createElement('strong');
        const pctOff = Math.round(Math.abs(summary.vsAverage));
        strong.textContent = pctOff < 3 ? 'About the same as' : `${pctOff}% ${summary.vsAverage > 0 ? 'above' : 'below'}`;
        compare.append(strong, ' the 30-day average');
    }
    const delta = $('#now-delta');
    delta.className = 'delta';
    delta.replaceChildren();
    if (summary.change !== null) {
        const strong = document.createElement('strong');
        const direction = summary.change > 0 ? 'higher' : summary.change < 0 ? 'lower' : 'the same';
        strong.textContent = summary.change === 0 ? 'Same' : `${summary.change > 0 ? '▲' : '▼'} ${intFmt.format(Math.abs(summary.change))} g ${direction}`;
        delta.classList.add(summary.change > 0 ? 'delta--worse' : summary.change < 0 ? 'delta--better' : 'delta--same');
        delta.append(strong, ' than this time yesterday');
    }

    renderAnswer(summary, now);
    renderBest(summary.intensity, now);

    // The mix now: wind and solar shown as part of low carbon.
    $('#mixnow-title').textContent = `Where the electricity came from at ${clockFmt.format(summary.time)}`;
    $('#tile-windsolar').textContent = pct(summary.windSolar);
    $('#tile-lowcarbon').textContent = pct(summary.lowCarbon);
    $('#tile-gas').textContent = pct(summary.gas);
    const width = value => `${Math.max(0, Math.min(100, value ?? 0))}%`;
    $('#bar-windsolar').style.width = width(summary.windSolar);
    $('#bar-lowcarbon').style.width = width((summary.lowCarbon ?? 0) - (summary.windSolar ?? 0));
    $('#bar-gas').style.width = width(summary.gas);
}

// When to use electricity: the cleanest three forecast hours ahead, compared with now. Hidden when the
// forecast is stale or missing.
function renderBest(nowValue, now) {
    const best = greenestWindow(intensityForecast(state.forecast), now, nowValue);
    const card = $('#best');
    card.hidden = !best;
    if (!best) return null;
    const day = date => {
        const same = date.toDateString() === now.toDateString();
        return same ? '' : ` ${new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' }).format(date)}`;
    };
    $('#best-when').textContent = `${clockFmt.format(best.start)}–${clockFmt.format(best.end)}${day(best.start)}`;
    const average = `about ${intFmt.format(Math.round(best.average))} g of CO₂ per kWh`;
    $('#best-why').textContent = best.vsNow !== null && best.vsNow >= 0.05
        ? `Forecast ${average}, ${Math.round(best.vsNow * 100)}% cleaner than the latest reading: a good time to charge a car or run the washing machine or dishwasher.`
        : `Forecast ${average}. It won’t get much cleaner in the next 24 hours, so now is as good a time as any.`;
}

// The plain answer at the top of the page (19 Dec 2026).
function renderAnswer(summary, now) {
    const answer = goodTimeNow({
        intensity: summary.intensity, index: summary.band?.fromApi ? summary.band.key : null, ageHours: summary.ageHours,
        forecast: intensityForecast(state.forecast), now, clock: date => clockFmt.format(date),
    });
    const card = $('#answer');
    card.hidden = false;
    card.className = `card answer answer--${answer.verdict}`;
    $('#answer-headline').textContent = answer.headline;
    $('#answer-detail').textContent = answer.detail;
}

function rangeData() {
    const range = RANGES[state.range];
    if (range.source === 'daily') return { daily: true, series: toSeries(state.daily, 'day') };
    const since = Date.now() - range.hours * 3600000;
    return { daily: false, series: toSeries(state.hourly.filter(row => new Date(row.timestamp) >= since), 'timestamp') };
}

function renderIntensity() {
    const { daily, series } = rangeData();
    const container = $('#intensity-chart');
    const measured = series.times.map((time, i) => ({ time, value: series.intensity[i] }));
    const g = v => `${intFmt.format(v)} g`;

    if (daily) {
        $('#intensity-sub').textContent = 'Daily average in grams of CO₂ for each unit (kWh) of electricity, with each day’s lowest and highest hour: lower is cleaner.';
        legend($('#intensity-legend'), [{ label: 'Daily average', color: '--line-measured' }], 'line');
        const band = { label: 'Daily range', color: '--band-range' };
        $('#intensity-legend').append(...legendItems([band], 'band'));
        charts.push(lineChart(container, {
            series: [{ label: 'Daily average', color: '--line-measured', points: measured }],
            bands: [{ color: '--band-range', points: series.times.map((time, i) => ({ time, low: series.intensityMin[i], high: series.intensityMax[i] })) }],
            daily: true, valueText: g, ariaLabel: 'Line chart of daily average carbon intensity over the last 12 months',
        }));
        tableView($('#intensity-table'), [
            { label: 'Day', value: r => formatTime(r.time, true) },
            { label: 'Average (g)', numeric: true, value: r => fmtNum(r.value) },
            { label: 'Lowest hour', numeric: true, value: r => fmtNum(r.low) },
            { label: 'Highest hour', numeric: true, value: r => fmtNum(r.high) },
        ], series.times.map((time, i) => ({ time, value: series.intensity[i], low: series.intensityMin[i], high: series.intensityMax[i] })).reverse());
        return;
    }

    // Hourly ranges: add the newest forecast for 24 hours and 7 days. The time axis runs to the current time at
    // least, so the gap since the latest reading shows, and both moments are marked.
    const withForecast = state.range === '24h' || state.range === '7d';
    const now = new Date();
    const latest = latestReading();
    const markers = [];
    if (latest) markers.push({ time: latest, label: `Latest reading ${clockFmt.format(latest)}`, side: 'left', kind: 'latest' });
    if (latest && now - latest > 45 * 60000) markers.push({ time: now, label: `Now ${clockFmt.format(now)}`, side: 'right', kind: 'now' });
    const forecast = withForecast ? intensityForecast(state.forecast) : [];
    $('#intensity-sub').textContent = withForecast && forecast.length
        ? 'Grams of CO₂ for each unit (kWh) of electricity, hour by hour: lower is cleaner. The blue line is the forecast for the next 24 hours, and the shaded area is where it will most likely fall.'
        : 'Grams of CO₂ for each unit (kWh) of electricity, hour by hour: lower is cleaner.';
    const lines = [{ label: 'Recorded', color: '--line-measured', points: measured }];
    const bands = [];
    const legendLines = [{ label: 'Recorded', color: '--line-measured' }];
    if (forecast.length) {
        lines.push({ label: 'Forecast', color: '--line-forecast', points: forecast.map(p => ({ time: p.time, value: p.value })) });
        bands.push({ color: '--band', points: forecast });
        legendLines.push({ label: 'Forecast', color: '--line-forecast' });
    }
    legend($('#intensity-legend'), legendLines, 'line');
    if (forecast.length) $('#intensity-legend').append(...legendItems([{ label: 'Likely range', color: '--band' }], 'band'));
    charts.push(lineChart(container, {
        series: lines, bands, markers, extendTo: now, valueText: g,
        ariaLabel: `Line chart of hourly carbon intensity over the last ${RANGES[state.range].label}${forecast.length ? ', with the next 24 hours forecast' : ''}`,
    }));
    const rows = measured.map(p => ({ time: p.time, value: p.value, kind: 'Recorded' }))
        .concat(forecast.map(p => ({ time: p.time, value: p.value, low: p.low, high: p.high, kind: 'Forecast' })))
        .sort((a, b) => b.time - a.time);
    tableView($('#intensity-table'), [
        { label: 'Time', value: r => formatTime(r.time) },
        { label: 'Type', value: r => r.kind },
        { label: 'Grams of CO₂ per kWh', numeric: true, value: r => fmtNum(r.value) },
        { label: 'Likely range', numeric: true, value: r => (r.low === undefined ? '' : `${fmtNum(r.low)}–${fmtNum(r.high)}`) },
    ], rows);
}

// The mix reads as days beyond a week: hundreds of hourly bands are noise.
function mixData() {
    const range = RANGES[state.range];
    if (range.source === 'hourly' && range.hours <= 24 * 7) return rangeData();
    const days = range.days ?? range.hours / 24;
    const cutoff = dayString(new Date(), days);
    return { daily: true, series: toSeries(state.daily.filter(row => row.day > cutoff), 'day') };
}

function renderMix() {
    const { daily, series } = mixData();
    const label = RANGES[state.range].label;
    const layers = FUELS.map(fuel => ({ ...fuel, color: `--fuel-${fuel.key}`, values: series.fuels[fuel.key] }));
    $('#mix-sub').textContent = daily
        ? 'Daily average share of Great Britain’s electricity supply by source.'
        : 'Hourly share of Great Britain’s electricity supply by source.';
    $('#mix-summary-title').textContent = `Average, last ${label}`;
    mixSummary($('#mix-legend'), mixAverages(series).reverse());  // top of the stack first, as drawn (and in the tooltip and table)
    charts.push(stackedArea($('#mix-chart'), {
        times: series.times, layers, daily,
        ariaLabel: `Stacked area chart of where the electricity came from over the last ${label}`,
    }));
    const columns = FUELS.slice().reverse();
    tableView($('#mix-table'), [
        { label: daily ? 'Day' : 'Time', value: r => formatTime(r.time, daily) },
        ...columns.map(fuel => ({ label: fuel.label, numeric: true, value: r => (r[fuel.key] === null ? '–' : `${r[fuel.key].toFixed(1)}%`) })),
    ], series.times.map((time, i) => ({ time, ...Object.fromEntries(FUELS.map(f => [f.key, series.fuels[f.key][i]])) })).reverse());
}

// The legend, doubling as the period's summary: each source's average share,
// as a number and a bar, in the order the chart stacks them.
function mixSummary(list, averages) {
    list.replaceChildren();
    const largest = Math.max(0, ...averages.map(a => a.share ?? 0));
    for (const { key, label, share } of averages) {
        const li = document.createElement('li');
        const swatch = document.createElement('span');
        swatch.className = 'legend__key legend__key--rect';
        swatch.style.background = `var(--fuel-${key})`;
        const name = document.createElement('span');
        name.className = 'mix-summary__label';
        name.textContent = label;
        const value = document.createElement('strong');
        value.className = 'mix-summary__value';
        value.textContent = share === null ? '–' : `${share < 10 ? share.toFixed(1) : Math.round(share)}%`;
        const track = document.createElement('span');
        track.className = 'mix-summary__track';
        const bar = document.createElement('span');
        bar.className = 'mix-summary__bar';
        bar.style.background = `var(--fuel-${key})`;
        bar.style.width = `${largest && share ? (share / largest) * 100 : 0}%`;
        track.append(bar);
        li.append(swatch, name, value, track);
        list.append(li);
    }
}

function renderAccuracy() {
    const container = $('#accuracy');
    container.replaceChildren();
    const rows = skillRows(state.skill);
    $('#skill-summary').textContent = skillSummary(rows);
    if (!rows.length) {
        const p = document.createElement('p');
        p.className = 'note';
        p.textContent = 'Not enough history yet. Scores appear once forecast hours have passed and there is a day of readings to compare against.';
        container.append(p);
        return;
    }
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    const labels = [['Forecast', false], ['Hours checked', true], ['Forecast’s error', true], ['Simple guess’s error', true], ['Difference', true], ['Inside likely range', true]];
    for (const [label, numeric] of labels) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = label;
        if (numeric) th.className = 'num';
        head.append(th);
    }
    const body = table.createTBody();
    for (const row of rows) {
        const tr = body.insertRow();
        const cells = [
            [row.label, false],
            [row.forecasts === null ? '–' : intFmt.format(row.forecasts), true],
            [row.error === null ? '–' : `${row.error.toFixed(1)}${row.unit}`, true],
            [row.naiveError === null ? '–' : `${row.naiveError.toFixed(1)}${row.unit}`, true],
            [null, true],
            [row.coverage === null ? '–' : `${Math.round(row.coverage * 100)}%`, true],
        ];
        cells.forEach(([text, numeric], i) => {
            const td = tr.insertCell();
            td.dataset.label = labels[i][0];  // on phones each row is a card, each value labelled
            if (numeric) td.className = 'num';
            if (i === 4) {
                if (row.skill === null) { td.textContent = '–'; return; }
                const span = document.createElement('span');
                const better = row.skill > 0;
                span.className = better ? 'skill-better' : 'skill-worse';
                span.textContent = `${better ? '▼' : '▲'} ${Math.abs(Math.round(row.skill * 100))}% ${better ? 'lower' : 'higher'}`;
                td.append(span);
            } else {
                td.textContent = text;
            }
        });
    }
    container.append(table);
    if (rows.length > 1) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'linkish accuracy__more';
        more.setAttribute('aria-expanded', 'false');
        more.textContent = `Show the other ${rows.length - 1} forecasts`;
        more.addEventListener('click', () => {
            const open = !container.classList.contains('is-all');
            container.classList.toggle('is-all', open);
            more.setAttribute('aria-expanded', String(open));
            more.textContent = open ? 'Show carbon intensity only' : `Show the other ${rows.length - 1} forecasts`;
        });
        container.append(more);
    }
    const note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'Error is the average gap between the forecast and what happened (grams for CO₂, percentage points for shares). The simple guess repeats the value from 24 hours earlier. “Difference” compares the two; lower is better. The likely range should contain about 80% of what happens.';
    container.append(note);
}

function renderPipeline() {
    const now = new Date();
    const status = pipelineStatus([...state.lastRuns, ...state.pipeline], now, latestReading());
    const icons = { good: '✓', warning: '!', critical: '×', unknown: '?' };
    const list = $('#health');
    list.replaceChildren();
    for (const [title, entry] of [['Readings', status.etl], ['Forecast', status.forecast]]) {
        const li = document.createElement('li');
        const icon = document.createElement('span');
        icon.className = `health__icon health__icon--${entry.state}`;
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = icons[entry.state];
        const heading = document.createElement('p');
        heading.className = 'health__title';
        heading.textContent = `${title}: ${entry.label}`;
        const detail = document.createElement('p');
        detail.className = 'health__detail';
        const parts = [];
        if (entry.freshness) {
            const latest = latestReading();
            const age = entry.freshness.age;
            const old = age === null ? '' : age < 1 ? `${Math.max(1, Math.round(age * 60))} minutes old` : `${Math.floor(age)} hour${Math.floor(age) === 1 ? '' : 's'} old`;
            parts.push(latest ? `Latest data from ${clockFmt.format(latest)}, ${old}` : 'No readings yet');
        }
        if (entry.run) {
            const changed = (num(entry.run.rows_inserted) || 0) + (num(entry.run.rows_updated) || 0);
            parts.push(`last updated ${timeAgo(new Date(entry.run.run_timestamp), now)}, ${intFmt.format(changed)} ${title === 'Forecast' ? 'forecasts stored' : 'hours added or updated'}`);
        }
        if (title === 'Forecast') parts.push('scheduled every 3 hours, though GitHub often starts it late');
        detail.textContent = parts.join(' · ').replace(/^l/, 'L');
        li.append(icon, heading, detail);
        list.append(li);
    }
    tableView($('#runs-table'), [
        { label: 'When', value: r => formatTime(new Date(r.run_timestamp)) },
        { label: 'Job', value: r => (r.job === 'forecast' ? 'Forecast' : 'Collection') },
        { label: 'Result', value: r => ({ success: 'Success', partial: 'Warnings', failure: 'Failed' }[r.status] || r.status) },
        { label: 'Rows', numeric: true, value: r => intFmt.format((num(r.rows_inserted) || 0) + (num(r.rows_updated) || 0)) },
        { label: 'Seconds', numeric: true, value: r => (num(r.execution_time_ms) === null ? '–' : (num(r.execution_time_ms) / 1000).toFixed(1)) },
    ], state.pipeline);
}

function legendItems(items, kind) {
    const holder = document.createElement('ul');
    legend(holder, items, kind);
    return [...holder.children];
}

const fmtNum = v => (v === null || v === undefined ? '–' : intFmt.format(v));

// --- Controls ------------------------------------------------------------------------

for (const button of document.querySelectorAll('[data-range]')) {
    button.addEventListener('click', () => setRange(button.dataset.range));
}

function setRange(range) {
    if (!RANGES[range]) return;
    state.range = range;
    for (const button of document.querySelectorAll('[data-range]')) {
        button.setAttribute('aria-pressed', String(button.dataset.range === range));
    }
    try { localStorage.setItem('grid:range', range); } catch {}
    if (state.loadedAt) {
        for (const chart of charts) chart.destroy();
        charts = [];
        renderIntensity();
        renderMix();
    }
}

const themeButton = $('#theme-toggle');
const isDark = () => document.documentElement.dataset.theme === 'dark'
    || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
// The button shows the theme on screen (sun or moon); pressed means dark mode is on.
const syncTheme = () => {
    const dark = isDark();
    themeButton.setAttribute('aria-pressed', String(dark));
    themeButton.title = dark ? 'Dark mode is on' : 'Dark mode is off';
};
themeButton.addEventListener('click', () => {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('grid:theme', next); } catch {}
    syncTheme();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', syncTheme);
syncTheme();

// --- Start ---------------------------------------------------------------------------

let saved = null;
// "grid:" keys, as every app on jfor12.github.io shares one storage area; the old key is read once as a fallback.
try { saved = localStorage.getItem('grid:range') ?? localStorage.getItem('range'); } catch {}
setRange(RANGES[saved] ? saved : '7d');

if (!isConfigured(config)) {
    setStatus('This dashboard isn’t connected to a database yet: set SUPABASE_URL and SUPABASE_ANON_KEY as repository variables and redeploy (see the README).');
} else {
    showCached();
    load();
    setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && state.loadedAt && Date.now() - state.loadedAt > REFRESH_MS) load();
    });
}
