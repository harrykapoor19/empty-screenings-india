const { chromium } = require('playwright');
const crypto = require('crypto');
const fs = require('fs');

const AES_KEY = 'kYp3s6v9y$B&E)H+MbQeThWmZq4t7w!z';
const AES_IV = Buffer.alloc(16, 0);
const REGION = 'BANG';
const LAT = '12.971599';
const LON = '77.594563';
// Use empty dateCode to let BMS resolve "today"
const DATE = process.argv[2] || '';

const BMS_HEADERS = {
  'x-app-code': 'WEB',
  'x-geohash': 'tdr',
  'x-latitude': LAT,
  'x-region-slug': 'bengaluru',
  'x-longitude': LON,
  'x-platform-code': 'WEB',
  'x-platform': 'WEB',
  'x-region-code': REGION,
  'x-bms-id': '1.375284010.1778532421181',
  'accept': 'application/json, text/plain, */*',
};

function decrypt(b64) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', AES_KEY, AES_IV);
  return Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]).toString('utf-8');
}

function parseSeatLayout(raw) {
  const [areaPart, rowPart] = raw.split('||');
  if (!rowPart) return null;

  let available = 0, sold = 0, bestseller = 0;
  const rows = rowPart.split('|').filter(r => r.trim());
  for (const row of rows) {
    const seats = row.split(':').slice(3); // skip rowIdx, rowLabel, areaPrefix
    for (const seat of seats) {
      const status = seat[1]; // e.g. A1011+19 → status='1'
      if (status === '1') available++;
      else if (status === '4') bestseller++;
      else if (status === '2') sold++;
    }
  }
  return { available: available + bestseller, sold, total: available + bestseller + sold };
}

async function getSeatCount(page, venueCode, sessionId) {
  try {
    const result = await page.evaluate(async ({ venueCode, sessionId }) => {
      const form = new FormData();
      form.append('strAppCode', 'WEB');
      form.append('lngTransactionIdentifier', '0');
      form.append('strCommand', 'GETSEATLAYOUT');
      form.append('strVenueCode', venueCode);
      form.append('strParam1', sessionId);
      form.append('strParam2', 'WEB');
      form.append('strParam5', 'Y');
      form.append('strFormat', 'json');
      const res = await fetch('https://services-in.bookmyshow.com/doTrans.aspx', {
        method: 'POST', body: form
      });
      const json = await res.json();
      return json?.BookMyShow?.strData || null;
    }, { venueCode, sessionId });

    if (!result) return null;
    const raw = decrypt(result);
    return parseSeatLayout(raw);
  } catch (e) {
    return null;
  }
}

async function getShowtimes(page, etCode) {
  try {
    const url = `https://in.bookmyshow.com/api/movies-data/v4/showtimes-by-event/primary-dynamic?eventCode=${etCode}&dateCode=${DATE}&isDesktop=true&regionCode=${REGION}&xLocationShared=false&memberId=&lsId=&subCode=&lat=${LAT}&lon=${LON}`;
    const data = await page.evaluate(async ({ url, headers }) => {
      const res = await fetch(url, { credentials: 'include', headers });
      return res.json();
    }, { url, headers: BMS_HEADERS });

    const shows = [];
    const widgets = data?.data?.showtimeWidgets || [];
    for (const widget of widgets) {
      for (const section of (widget.data || [])) {
        for (const item of (section.data || [])) {
          if (item.type !== 'venue-card') continue;
          const venueName = item.additionalData?.venueName || '';
          const venueCode = item.additionalData?.venueCode || '';
          for (const show of (item.showtimes || [])) {
            const sd = show.additionalData || {};
            if (!sd.sessionId || sd.availStatus !== '3') continue;
            shows.push({
              venueName,
              venueCode,
              time: show.title || '',
              sessionId: sd.sessionId,
              showDate: sd.showDateCode || DATE,
              format: sd.format || '',
            });
          }
        }
      }
    }
    return shows;
  } catch (e) {
    return [];
  }
}

async function getMovies() {
  // Parse movies from local BMS explore data file (fetched during Playwright session)
  const MOVIES_CACHE = '/tmp/bms-bang-movies.json';
  if (require('fs').existsSync(MOVIES_CACHE)) {
    const text = require('fs').readFileSync(MOVIES_CACHE, 'utf8');
    const matches = [...text.matchAll(/"url":"https:\/\/in\.bookmyshow\.com\/movies\/[^\/]+\/[^\/]+\/(ET[0-9]+)","name":"([^"]+)"/g)];
    return [...new Map(matches.map(m => [m[1], { id: m[1], title: m[2] }])).values()];
  }
  // Fallback: fetch via BMS CDN
  const res = await fetch('https://in.bmscdn.com/movies-data-store/moviesData/bang/movies-bang-web.json');
  const text = await res.text();
  if (!text) throw new Error('Empty CDN response');
  const matches = [...text.matchAll(/"url":"https:\/\/in\.bookmyshow\.com\/movies\/[^\/]+\/[^\/]+\/(ET[0-9]+)","name":"([^"]+)"/g)];
  return [...new Map(matches.map(m => [m[1], { id: m[1], title: m[2] }])).values()];
}

(async () => {
  console.log(`🎬 Scanning BMS Bangalore for empty screenings on ${DATE}...\n`);

  let movies;
  try {
    movies = await getMovies();
    console.log(`Found ${movies.length} movies`);
  } catch (e) {
    console.error('Failed to get movies:', e.message);
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
    extraHTTPHeaders: {
      'x-app-code': 'WEB',
      'x-geohash': 'tdr',
      'x-latitude': LAT,
      'x-region-slug': 'bengaluru',
      'x-longitude': LON,
      'x-platform-code': 'WEB',
      'x-platform': 'WEB',
      'x-region-code': REGION,
    }
  });

  const page = await context.newPage();

  // Navigate to BMS once to establish session + get cf_clearance
  console.log('Establishing BMS session...');
  await page.goto('https://in.bookmyshow.com/explore/movies-bangalore', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2000);
  console.log('Session ready.\n');

  const results = [];
  let totalShows = 0, totalChecked = 0;

  for (const movie of movies.slice(0, 8)) { // limit to 8 movies for speed
    process.stdout.write(`\n📽 ${movie.title} (${movie.id})`);
    const shows = await getShowtimes(page, movie.id);
    if (!shows.length) { process.stdout.write(' — no shows'); continue; }

    process.stdout.write(` — ${shows.length} shows`);
    totalShows += shows.length;

    for (const show of shows) {
      totalChecked++;
      const seats = await getSeatCount(page, show.venueCode, show.sessionId);
      if (!seats) continue;

      const pctSold = seats.total > 0 ? (seats.sold / seats.total * 100).toFixed(0) : 100;
      process.stdout.write(` .`);

      if (seats.sold <= 10) { // empty or near-empty
        results.push({
          movie: movie.title,
          etCode: movie.id,
          venue: show.venueName,
          venueCode: show.venueCode,
          time: show.time,
          date: show.showDate,
          format: show.format,
          sold: seats.sold,
          available: seats.available,
          total: seats.total,
          pctSold: parseInt(pctSold),
          bookUrl: `https://in.bookmyshow.com/movies/bang/seat-layout/${movie.id}/${show.venueCode}/${show.sessionId}/${show.showDate}`,
        });
      }
    }
  }

  await browser.close();

  results.sort((a, b) => a.sold - b.sold);

  console.log(`\n\n✅ Scanned ${totalChecked}/${totalShows} shows across ${movies.length} movies`);
  console.log(`🎯 Found ${results.length} empty/near-empty screenings\n`);

  // Save JSON
  fs.writeFileSync('/Users/hk/Projects/empty-screenings-india/results.json', JSON.stringify(results, null, 2));

  // Print summary table
  console.log('SOLD | AVAIL | MOVIE                          | VENUE                          | TIME');
  console.log('─'.repeat(110));
  for (const r of results.slice(0, 30)) {
    const movie = r.movie.slice(0, 30).padEnd(30);
    const venue = r.venue.replace(/^(PVR|INOX|Cinepolis|AMB):\s*/i, '').slice(0, 30).padEnd(30);
    console.log(`  ${String(r.sold).padStart(3)} | ${String(r.available).padStart(5)} | ${movie} | ${venue} | ${r.time}`);
  }

  console.log('\n📁 Full results → ~/Projects/empty-screenings-india/results.json');
})();
