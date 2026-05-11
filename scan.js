/**
 * BMS Empty Screenings Scanner (Bangalore)
 * Runs entirely inside the Playwright browser to bypass Cloudflare.
 * Usage: node scan.js [YYYYMMDD]
 *        Leave date blank → BMS resolves "today"
 */

const { chromium } = require('playwright');
const crypto = require('crypto');
const fs = require('fs');

const AES_KEY = 'kYp3s6v9y$B&E)H+MbQeThWmZq4t7w!z';
const AES_IV = Buffer.alloc(16, 0);
const REGION = 'BANG';
const DATE = process.argv[2] || '';
const OUT_FILE = process.argv[3] || `${__dirname}/results.json`;

function decrypt(b64) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', AES_KEY, AES_IV);
  return Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]).toString();
}

function parseSeatLayout(raw) {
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

// Movies extracted from BMS Bangalore CDN data
const MOVIES_CACHE = '/tmp/bms-bang-movies.json';

function getMoviesFromCache() {
  const text = fs.readFileSync(MOVIES_CACHE, 'utf8');
  const matches = [...text.matchAll(/"url":"https:\/\/in\.bookmyshow\.com\/movies\/[^\/]+\/[^\/]+\/(ET[0-9]+)","name":"([^"]+)"/g)];
  return [...new Map(matches.map(m => [m[1], { id: m[1], title: m[2] }])).values()];
}

// JS to inject into the browser page — handles Cloudflare/CORS for us
function buildScanCode(movies, date, aesKey) {
  return `(async () => {
    const KEY = ${JSON.stringify(aesKey)};
    const DATE = ${JSON.stringify(date)};
    const MOVIES = ${JSON.stringify(movies)};
    const HEADERS = {
      'x-app-code': 'WEB', 'x-geohash': 'tdr', 'x-latitude': '12.971599',
      'x-region-slug': 'bengaluru', 'x-longitude': '77.594563',
      'x-platform-code': 'WEB', 'x-platform': 'WEB', 'x-region-code': 'BANG',
      'x-bms-id': '1.375284010.1778532421181', 'accept': 'application/json, text/plain, */*',
    };

    async function decrypt(b64) {
      const keyBuf = new TextEncoder().encode(KEY);
      const iv = new Uint8Array(16);
      const ck = await crypto.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt']);
      const enc = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const dec = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, ck, enc.buffer);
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
      ['strAppCode=WEB','lngTransactionIdentifier=0','strCommand=GETSEATLAYOUT',
       'strFormat=json','strParam2=WEB','strParam5=Y'].forEach(p => {
         const [k,v] = p.split('='); form.append(k, v);
       });
      form.append('strVenueCode', venueCode);
      form.append('strParam1', sessionId);
      const r = await fetch('https://services-in.bookmyshow.com/doTrans.aspx', {method:'POST',body:form});
      const j = await r.json();
      const b64 = j?.BookMyShow?.strData;
      if (!b64) return null;
      const raw = await decrypt(b64);
      return parseLayout(raw);
    }

    const results = [];
    for (const movie of MOVIES) {
      const url = 'https://in.bookmyshow.com/api/movies-data/v4/showtimes-by-event/primary-dynamic?eventCode='
        + movie.id + '&dateCode=' + DATE
        + '&isDesktop=true&regionCode=BANG&xLocationShared=false&memberId=&lsId=&subCode=&lat=12.971599&lon=77.594563';
      let data;
      try { data = await (await fetch(url, {credentials:'include',headers:HEADERS})).json(); }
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
                if (seats) {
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

(async () => {
  const movies = getMoviesFromCache();
  console.log(`Found ${movies.length} movies. Starting scan...`);

  const browser = await chromium.launch({ headless: false }); // visible so Cloudflare sees it
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.setExtraHTTPHeaders({
    'x-app-code': 'WEB', 'x-geohash': 'tdr',
    'x-latitude': '12.971599', 'x-region-slug': 'bengaluru',
    'x-longitude': '77.594563', 'x-platform-code': 'WEB',
    'x-platform': 'WEB', 'x-region-code': REGION,
  });

  console.log('Navigating to BMS to establish session...');
  await page.goto('https://in.bookmyshow.com/explore/movies-bangalore', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);

  console.log('Running scan inside browser context...');
  const code = buildScanCode(movies, DATE, AES_KEY);
  const resultJson = await page.evaluate(code);
  const results = JSON.parse(resultJson);

  await browser.close();

  // Sort by sold count ascending
  results.sort((a, b) => a.sold - b.sold);
  fs.writeFileSync(OUT_FILE, JSON.stringify(results, null, 2));

  const empty = results.filter(r => r.sold === 0).length;
  const nearEmpty = results.filter(r => r.sold > 0 && r.sold <= 10).length;
  console.log(`\n✅ Scan complete!`);
  console.log(`   ${results.length} total shows with ≤10 sold tickets`);
  console.log(`   ${empty} with 0 sold (private theater!)`);
  console.log(`   ${nearEmpty} with 1-10 sold`);
  console.log(`   Saved → ${OUT_FILE}`);
})();
