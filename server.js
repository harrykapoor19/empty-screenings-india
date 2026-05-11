/**
 * BMS Empty Screenings — Cloud Server
 * Express API + Playwright stealth scanning
 * Deploy on Railway / Render / any Node.js host
 */

const express = require('express');
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

chromium.use(StealthPlugin());

const PORT = process.env.PORT || 3000;
const SCAN_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const AES_KEY = 'kYp3s6v9y$B&E)H+MbQeThWmZq4t7w!z';
const REGION = 'BANG';
const LAT = '12.971599';
const LON = '77.594563';
const RESULTS_FILE = path.join(__dirname, 'results.json');

let cache = { results: [], scannedAt: null, scanning: false };

// ── Scan logic ─────────────────────────────────────────────────────────────

function buildPageScript(movies, date) {
  return `(async () => {
    const AES_KEY = ${JSON.stringify(AES_KEY)};
    const DATE = ${JSON.stringify(date)};
    const MOVIES = ${JSON.stringify(movies)};
    const HEADERS = {
      'x-app-code': 'WEB', 'x-geohash': 'tdr',
      'x-latitude': '12.971599', 'x-longitude': '77.594563',
      'x-region-slug': 'bengaluru', 'x-platform-code': 'WEB',
      'x-platform': 'WEB', 'x-region-code': 'BANG',
      'x-bms-id': '1.375284010.1778532421181',
      'accept': 'application/json, text/plain, */*',
    };

    async function decrypt(b64) {
      const keyBuf = new TextEncoder().encode(AES_KEY);
      const iv = new Uint8Array(16);
      const ck = await crypto.subtle.importKey('raw', keyBuf, {name:'AES-CBC'}, false, ['decrypt']);
      const enc = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const dec = await crypto.subtle.decrypt({name:'AES-CBC', iv}, ck, enc.buffer);
      return new TextDecoder().decode(dec);
    }

    function parseLayout(raw) {
      const [, rowPart] = raw.split('||');
      if (!rowPart) return null;
      let avail = 0, sold = 0;
      for (const row of rowPart.split('|').filter(r => r)) {
        for (const seat of row.split(':').slice(3)) {
          const st = seat[1];
          if (st === '1' || st === '4') avail++;
          else if (st === '2') sold++;
        }
      }
      return { avail, sold, total: avail + sold };
    }

    async function getSeats(venueCode, sessionId) {
      const form = new FormData();
      [['strAppCode','WEB'],['lngTransactionIdentifier','0'],
       ['strCommand','GETSEATLAYOUT'],['strFormat','json'],
       ['strParam2','WEB'],['strParam5','Y'],
       ['strVenueCode',venueCode],['strParam1',sessionId]
      ].forEach(([k,v]) => form.append(k, v));
      const r = await fetch('https://services-in.bookmyshow.com/doTrans.aspx', {method:'POST', body:form});
      if (!r.ok) return null;
      const j = await r.json();
      const b64 = j?.BookMyShow?.strData;
      if (!b64) return null;
      return parseLayout(await decrypt(b64));
    }

    const results = [];
    for (const movie of MOVIES) {
      const url = 'https://in.bookmyshow.com/api/movies-data/v4/showtimes-by-event/primary-dynamic?eventCode='
        + movie.id + '&dateCode=' + DATE
        + '&isDesktop=true&regionCode=BANG&xLocationShared=false&memberId=&lsId=&subCode=&lat=12.971599&lon=77.594563';
      let data;
      try { data = await (await fetch(url, {credentials:'include', headers:HEADERS})).json(); }
      catch(e) { continue; }
      for (const w of (data?.data?.showtimeWidgets || [])) {
        for (const s of (w.data || [])) {
          for (const item of (s.data || [])) {
            if (item.type !== 'venue-card') continue;
            const venueName = item.additionalData?.venueName || '';
            const venueCode = item.additionalData?.venueCode || '';
            for (const show of (item.showtimes || [])) {
              const sd = show.additionalData || {};
              if (!sd.sessionId || sd.availStatus !== '3') continue;
              try {
                const seats = await getSeats(venueCode, sd.sessionId);
                if (seats && seats.sold <= 10) {
                  results.push({
                    movie: movie.title, etCode: movie.id,
                    venue: venueName, venueCode,
                    time: show.title, date: sd.showDateCode || '',
                    sold: seats.sold, avail: seats.avail, total: seats.total,
                    sessionId: sd.sessionId,
                    bookUrl: 'https://in.bookmyshow.com/movies/bang/seat-layout/'
                      + movie.id + '/' + venueCode + '/' + sd.sessionId + '/' + (sd.showDateCode || ''),
                  });
                }
              } catch(e) {}
            }
          }
        }
      }
    }
    return JSON.stringify(results);
  })()`;
}

async function fetchMoviesFromCDN(page) {
  const url = 'https://in.bmscdn.com/movies-data-store/moviesData/bang/movies-bang-web.json';
  try {
    const text = await page.evaluate(async (u) => {
      const r = await fetch(u);
      return r.ok ? r.text() : null;
    }, url);
    if (!text) return [];
    const matches = [...text.matchAll(/"url":"https:\/\/in\.bookmyshow\.com\/movies\/[^\/]+\/[^\/]+\/(ET[0-9]+)","name":"([^"]+)"/g)];
    return [...new Map(matches.map(m => [m[1], { id: m[1], title: m[2] }])).values()];
  } catch(e) {
    return [];
  }
}

async function runScan() {
  if (cache.scanning) { console.log('[scan] already running, skipping'); return; }
  cache.scanning = true;
  console.log('[scan] starting...');

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
             '--disable-accelerated-2d-canvas', '--no-first-run', '--no-zygote',
             '--single-process', '--disable-gpu'],
    });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();

    // Establish BMS session (Cloudflare challenge solved by stealth plugin)
    console.log('[scan] establishing BMS session...');
    await page.goto('https://in.bookmyshow.com/explore/movies-bangalore', {
      waitUntil: 'domcontentloaded', timeout: 45000,
    });
    await page.waitForTimeout(4000);

    // Fetch movie list from CDN (via browser to stay in same session)
    const movies = await fetchMoviesFromCDN(page);
    console.log(`[scan] found ${movies.length} movies`);
    if (!movies.length) throw new Error('no movies found');

    // Run full scan inside browser context (bypasses CORS + Cloudflare)
    const script = buildPageScript(movies, '');
    const raw = await page.evaluate(script);
    const results = JSON.parse(raw);
    results.sort((a, b) => a.sold - b.sold);

    const empty = results.filter(r => r.sold === 0).length;
    console.log(`[scan] done — ${results.length} results (${empty} empty)`);

    cache = { results, scannedAt: new Date().toISOString(), scanning: false };
    fs.writeFileSync(RESULTS_FILE, JSON.stringify(cache, null, 2));
  } catch(e) {
    console.error('[scan] error:', e.message);
    cache.scanning = false;
  } finally {
    if (browser) await browser.close();
  }
}

// ── Express API ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

app.get('/api/results', (req, res) => {
  res.json({
    results: cache.results,
    scannedAt: cache.scannedAt,
    scanning: cache.scanning,
    total: cache.results.length,
    empty: cache.results.filter(r => r.sold === 0).length,
  });
});

app.post('/api/scan', async (req, res) => {
  res.json({ ok: true, message: 'scan triggered' });
  runScan(); // fire and forget
});

app.get('/health', (req, res) => res.json({ ok: true }));

// Serve static frontend
app.use(express.static(__dirname));

// ── Boot ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`[server] listening on :${PORT}`);

  // Load cached results if available
  if (fs.existsSync(RESULTS_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
      cache = { ...saved, scanning: false };
      console.log(`[server] loaded ${cache.results?.length} cached results from ${cache.scannedAt}`);
    } catch(e) {}
  }

  // Scan immediately on boot, then every hour
  runScan();
  setInterval(runScan, SCAN_INTERVAL_MS);
});
