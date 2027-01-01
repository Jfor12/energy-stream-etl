// The dashboard as a visitor uses it, on a phone and on a computer: the answer at the top, the charts, their tables,
// the time range, the forecast scores and what it says when data is late, missing or unreachable. The database is a
// stand-in with made-up readings; the calculations have their own tests (data.test.mjs).
// Run from dashboard/: npm run test:browser (needs Playwright, see the README).
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { serve, journeys, noSidewaysScroll } from './browser-helpers.mjs';

const { browser, origin } = await serve(fileURLToPath(new URL('..', import.meta.url)));
const NOW = new Date('2027-01-15T10:20:00Z');
const HOUR = 3600000;
const at = hours => new Date(Math.floor(NOW / HOUR) * HOUR + hours * HOUR).toISOString();
const day = days => new Date(NOW - days * 24 * HOUR).toISOString().slice(0, 10);
const mix = { wind: 30, solar: 10, nuclear: 15, biomass: 7, other: 5, imports: 8, coal: 0, gas: 25 };

// A normal day: the latest reading is 1 hour 20 minutes old, and tonight is forecast to be much cleaner.
function database() {
  return {
    dashboard_hourly: Array.from({ length: 30 * 24 }, (_, i) => ({ timestamp: at(i - 30 * 24), intensity: i === 30 * 24 - 1 ? 180 : 200, intensity_index: i === 30 * 24 - 1 ? 'high' : 'moderate', is_actual: true, ...mix })),
    dashboard_daily: Array.from({ length: 360 }, (_, i) => ({ day: day(359 - i), intensity: 150, intensity_min: 90, intensity_max: 210, hours: 24, ...mix })),
    dashboard_forecast: Array.from({ length: 24 }, (_, i) => { const value = i >= 12 && i < 15 ? 60 : 170; return { metric: 'Overall_Intensity', timestamp: at(i), value, low: value - 20, high: value + 20 }; }),
    dashboard_forecast_skill: [
      { metric: 'Wind', forecasts: 1200, mean_abs_error: 2.1, naive_mean_abs_error: 3, skill: 0.3, interval_coverage: 0.8 },
      { metric: 'Overall_Intensity', forecasts: 1200, mean_abs_error: 9, naive_mean_abs_error: 12, skill: 0.25, interval_coverage: 0.75 },
    ],
    dashboard_pipeline: [
      { job: 'etl', status: 'success', run_timestamp: new Date(NOW - 10 * 60000).toISOString(), rows_inserted: 1, rows_updated: 23, execution_time_ms: 4200 },
      { job: 'forecast', status: 'success', run_timestamp: new Date(NOW - 100 * 60000).toISOString(), rows_inserted: 120, rows_updated: 0, execution_time_ms: 61000 },
    ],
  };
}

const stand = new WeakMap(); // page -> { data, calls, down }: change it to change what the database answers
async function prepare(page, context) {
  const db = { data: database(), calls: [], down: false };
  stand.set(page, db);
  await page.clock.install({ time: NOW });
  await context.route(`${origin}/config.js`, route => route.fulfill({ contentType: 'text/javascript', body: 'window.DASHBOARD_CONFIG = { supabaseUrl: "https://db.test", supabaseKey: "public-key" };' }));
  await context.route('https://db.test/**', async route => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const url = new URL(route.request().url());
    const view = url.pathname.split('/').pop();
    db.calls.push(view);
    if (db.down) return db.down === 'offline' ? route.abort() : route.fulfill({ status: db.down, headers, json: {} });
    const job = url.searchParams.get('job')?.replace('eq.', '');
    return route.fulfill({ headers, json: db.data[view].filter(row => !job || row.job === job) });
  });
}
const journey = journeys({ browser, origin, prepare });

const text = (page, selector) => page.locator(selector).innerText();
const waitText = (page, selector, pattern) => page.locator(selector).filter({ hasText: pattern }).waitFor();
const open = async (page, change = () => {}) => { change(stand.get(page)); await page.goto(origin); await page.locator('#intensity-chart svg').waitFor(); };

journey('a normal day: the answer, the figures and the greenest time', async ({ page }) => {
  await open(page);
  assert.equal(await text(page, '#status'), '');
  assert.match(await text(page, '#answer-headline'), /^Better to wait until 22:00/);
  assert.equal(await text(page, '#now-value'), '180');
  assert.match(await text(page, '#now-time'), /latest data from 09:00, about 1 hour old/);
  assert.match(await text(page, '#now-band'), /High/);
  assert.equal(await text(page, '#now-average'), '150');
  assert.match(await text(page, '#now-compare'), /20% above the 30-day average/);
  assert.match(await text(page, '#now-delta'), /▼ 20 g lower than this time yesterday/);
  assert.equal(await text(page, '#tile-lowcarbon'), '62%');
  assert.equal(await text(page, '#tile-windsolar'), '40%');
  assert.equal(await text(page, '#tile-gas'), '25%');
  assert.equal(await text(page, '#best-when'), '22:00–01:00');
  assert.match(await text(page, '#best-why'), /67% cleaner than the latest reading/);
});

journey('the time range changes both charts and is remembered', async ({ page }) => {
  await open(page);
  const label = () => page.locator('#intensity-chart svg').getAttribute('aria-label');
  assert.match(await label(), /7 days, with the next 24 hours forecast/);
  for (const [name, chart, average] of [['24 hours', /24 hours, with/, 'Average, last 24 hours'], ['30 days', /last 30 days$/, 'Average, last 30 days'], ['12 months', /daily average.*12 months/, 'Average, last 12 months']]) {
    await page.getByRole('button', { name, exact: true }).click();
    assert.match(await label(), chart);
    assert.equal(await text(page, '#mix-summary-title'), average);
    for (const id of ['#intensity-chart', '#mix-chart']) {
      const shapes = await page.locator(`${id} svg path`).evaluateAll(paths => paths.map(path => path.getAttribute('d')));
      assert.ok(shapes.some(Boolean) && shapes.every(d => !/NaN|undefined/.test(d)), `${id} is drawn`);
    }
    await noSidewaysScroll(page);
  }
  assert.equal(await page.locator('#mix-legend li').count(), 8);
  await page.reload();
  await page.locator('#intensity-chart svg').waitFor();
  assert.equal(await page.getByRole('button', { name: '12 months' }).getAttribute('aria-pressed'), 'true');
});

journey('the charts give exact values by pointer and by keyboard', async ({ page, size }) => {
  await open(page);
  const chart = page.locator('#intensity-chart svg');
  const tip = page.locator('#intensity-chart .chart__tooltip');
  if (size === 'phone') {
    await chart.tap();
    await tip.waitFor();
    assert.match(await tip.innerText(), /200 g\s*Recorded/);
    await page.locator('#intensity-title').tap(); // a tap elsewhere closes it
  } else {
    await chart.hover();
    await tip.waitFor();
    assert.match(await tip.innerText(), /200 g\s*Recorded/);
    await page.locator('#intensity-title').hover();
  }
  assert.ok(await tip.isHidden());
  await chart.focus(); // the keyboard carries on from the hour last looked at
  await page.keyboard.press('End');
  const first = await tip.innerText();
  assert.match(first, /170 g\s*Forecast/);
  await page.keyboard.press('ArrowLeft');
  assert.notEqual(await tip.innerText(), first);
  await page.keyboard.press('Home');
  assert.match(await page.locator('#intensity-chart [aria-live]').innerText(), /Recorded 200 g/);
  await page.keyboard.press('End');
  assert.equal(await tip.innerText(), first);
  await page.keyboard.press('Escape');
  assert.ok(await tip.isHidden());
  const mixChart = page.locator('#mix-chart svg');
  await mixChart.focus();
  assert.match(await page.locator('#mix-chart .chart__tooltip').innerText(), /25\.0%\s*Gas[\s\S]*30\.0%\s*Wind/);
  await mixChart.blur();
});

journey('the charts are redrawn when the window changes size', async ({ page }) => {
  await open(page);
  const width = () => page.locator('#mix-chart svg').evaluate(svg => svg.getBoundingClientRect().width);
  const before = await width();
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForFunction(was => document.querySelector('#mix-chart svg').getBoundingClientRect().width < was, before);
  await noSidewaysScroll(page);
}, { allow: [/ResizeObserver loop/] }); // a harmless browser notice: the chart drew itself again while being measured

journey('every chart has a table with the same figures', async ({ page }) => {
  await open(page);
  await page.locator('#intensity-table summary').click();
  const rows = page.locator('#intensity-table tbody tr');
  assert.match(await rows.first().innerText(), /Forecast\s+170\s+150–190/); // newest first
  assert.equal(await rows.filter({ hasText: 'Forecast' }).count(), 24);
  await page.getByRole('button', { name: '12 months' }).click(); // an open table follows the range
  assert.match(await rows.first().innerText(), /15 Jan 2027\s+150\s+90\s+210/);
  await page.locator('#mix-table summary').click();
  assert.match(await page.locator('#mix-table tbody tr').first().innerText(), /25\.0%/);
  await page.locator('#runs-table summary').click();
  await page.locator('#runs-table tbody tr').first().waitFor(); // the table is filled when it opens
  assert.match(await text(page, '#runs-table'), /Collection\s+Success\s+24\s+4\.2[\s\S]*Forecast\s+Success\s+120\s+61\.0/);
  await noSidewaysScroll(page);
});

journey('the forecast scores and the state of the data', async ({ page }) => {
  await open(page);
  assert.match(await text(page, '#skill-summary'), /beats a simple guess.*about 25%/);
  const wind = page.locator('#accuracy tbody tr').nth(1);
  const more = page.getByRole('button', { name: /Show the other 1 forecasts|Show carbon intensity only/ });
  if (await more.isVisible()) {
    await more.click();
    assert.equal(await more.getAttribute('aria-expanded'), 'true');
  }
  assert.match(await wind.innerText(), /Wind share[\s\S]*1,200[\s\S]*2\.1 pts[\s\S]*80%/);
  assert.match(await text(page, '#health'), /Readings: Up to date[\s\S]*24 hours added or updated[\s\S]*Forecast: Running normally[\s\S]*120 forecasts stored/);
});

journey('late data is announced, and the answer comes from the forecast', async ({ page }) => {
  await open(page, db => {
    db.data.dashboard_hourly = db.data.dashboard_hourly.slice(0, -4);
    db.data.dashboard_pipeline[1].run_timestamp = at(-6);
  });
  assert.match(await text(page, '#status'), /This data is from 05:00, not from now\. The latest reading is 5 hours old\. .*The forecast is running late too/);
  assert.match(await text(page, '#answer-detail'), /uses the forecast/);
  assert.match(await text(page, '#health'), /Readings: Running late[\s\S]*Forecast: Running late/);
});

journey('a failed update is announced', async ({ page }) => {
  await open(page, db => { db.data.dashboard_pipeline[0].status = 'failure'; });
  assert.match(await text(page, '#status'), /the last update failed/);
  assert.match(await text(page, '#health'), /Readings: Last run failed/);
});

journey('an estimated reading explains itself', async ({ page }) => {
  await open(page, db => { db.data.dashboard_hourly.at(-1).is_actual = false; });
  const note = page.locator('#estimate-note');
  assert.ok(await note.isHidden());
  await page.getByRole('button', { name: 'estimate' }).click();
  assert.match(await note.innerText(), /hasn’t published the measured value/);
  await page.getByRole('button', { name: 'estimate' }).click();
  assert.ok(await note.isHidden());
});

journey('a clean hour says yes', async ({ page }) => {
  await open(page, db => { Object.assign(db.data.dashboard_hourly.at(-1), { intensity: 45, intensity_index: 'low' }); });
  assert.equal(await text(page, '#answer-headline'), 'Yes, now is a good time');
  assert.match(await text(page, '#best-why'), /now is as good a time as any/);
});

journey('an empty database shows a page without figures, not a broken one', async ({ page }) => {
  for (const view of Object.keys(stand.get(page).data)) stand.get(page).data[view] = [];
  await page.goto(origin);
  await waitText(page, '#status', 'No readings have been collected yet');
  assert.equal(await text(page, '#now-value'), '–');
  assert.equal(await text(page, '#intensity-chart'), 'No data for this period yet.');
  assert.equal(await text(page, '#mix-chart'), 'No data for this period yet.');
  assert.match(await text(page, '#accuracy'), /Not enough history yet/);
  assert.ok(await page.locator('#best').isHidden());
  assert.doesNotMatch(await text(page, 'main'), /NaN|undefined|null/);
});

journey('when the database cannot be reached, the last figures stay', async ({ page }) => {
  await open(page);
  const db = stand.get(page);
  db.down = 503;
  await page.clock.runFor(10 * 60_000 + 1000); // the page refreshes itself every ten minutes
  await waitText(page, '#status', 'The database returned an error (503)');
  assert.equal(await text(page, '#now-value'), '180');
  db.down = 'offline';
  await page.reload(); // a return visit starts from the copy kept in the browser
  await waitText(page, '#status', 'Couldn’t reach the database');
  assert.equal(await text(page, '#now-value'), '180');
  db.down = false;
  await page.clock.runFor(10 * 60_000 + 1000);
  await waitText(page, '#now-time', 'latest data from 09:00');
  await page.waitForFunction(() => !document.querySelector('#status').textContent);
}, { allow: [/Failed to load resource/] });

journey('without its settings the dashboard says what is missing', async ({ page, context }) => {
  await context.route(`${origin}/config.js`, route => route.fulfill({ contentType: 'text/javascript', body: 'window.DASHBOARD_CONFIG = {};' }));
  await page.goto(origin);
  await waitText(page, '#status', 'isn’t connected to a database yet');
  assert.deepEqual(stand.get(page).calls, []);
}, { sizes: ['computer'] });

journey('dark mode is remembered', async ({ page }) => {
  await open(page);
  const toggle = page.getByRole('button', { name: 'Dark mode' });
  const light = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await toggle.click();
  await page.reload();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), light);
});
