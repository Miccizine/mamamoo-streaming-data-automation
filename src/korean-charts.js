'use strict';

const fetch = require('node-fetch');
const cheerio = require('cheerio');
const {
  getSheetsClient,
  getSheetData,
  getRegistryData,
  getComebackTracks,
  findComebackTrack,
  getMemberConfig,
  getComebackMode
} = require('./helpers');

const DISCORD_WEBHOOK = process.env.DISCORD_CHARTS_WEBHOOK;
const SHEETS_ID       = process.env.GOOGLE_SHEETS_ID;
const TRACKER_SHEET   = 'Korean Charts Tracker';
const DELAY_MS        = 2000;
const CHART_COLOR     = 16744272;

const GUYSOME_SLUG = {
  melon: { realtime: 'melon/top100',   daily: 'melon/daily',  weekly: 'melon/weekly' },
  genie: { realtime: 'genie/realtime', daily: 'genie/daily',  weekly: null },
  flo:   { realtime: 'flo/24hour',     daily: null,           weekly: null },
  vibe:  { realtime: null,             daily: 'vibe/daily',   weekly: null },
  bugs:  { realtime: 'bugs/realtime',  daily: 'bugs/daily',   weekly: null },
};

const PLATFORM_LABEL = { melon:'MelOn', genie:'Genie', flo:'Flo', vibe:'Vibe', bugs:'Bugs' };

const SENTINEL_WEEKLY = '__SENTINEL__|weekly|weekly';
function sentinelDailyKey(dateStr)           { return `__SENTINEL__|daily|${dateStr}`; }
function sentinelRealtimeKey(dateStr, hour)  { return `__SENTINEL__|realtime|${dateStr}${String(hour).padStart(2,'0')}`; }

// ─── KST Helpers ─────────────────────────────────────────────────────────────

function getKSTDate() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000);
}

function getKSTTimestamp() {
  const d = getKSTDate();
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth()+1)}-${p(d.getUTCDate())} ` +
         `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} KST`;
}

function getKSTHour()   { return getKSTDate().getUTCHours(); }
function getKSTMinute() { return getKSTDate().getUTCMinutes(); }

function toDateStr(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}`;
}

function dateStrToISO(s) {
  return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`;
}

function getMostRecentMonday() {
  const kst = getKSTDate();
  const day = kst.getUTCDay();
  const back = day === 0 ? 6 : day - 1;
  const m = new Date(kst);
  m.setUTCDate(kst.getUTCDate() - back);
  return m;
}

// Previous Monday = the week that just ended (for weekly chart data)
function getPreviousMonday() {
  const monday = getMostRecentMonday();
  monday.setUTCDate(monday.getUTCDate() - 7);
  return monday;
}

function getISOWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

function getMelonWeeklyKey(monday) {
  const week = getISOWeek(monday);
  return `${monday.getUTCFullYear()}_${String(week).padStart(2, '0')}`;
}

function weekRangeLabel(monday) {
  const mo = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const sun = new Date(monday);
  sun.setUTCDate(monday.getUTCDate() + 6);
  const start = `${mo[monday.getUTCMonth()]} ${monday.getUTCDate()}`;
  const end   = sun.getUTCMonth() === monday.getUTCMonth()
    ? `${sun.getUTCDate()}`
    : `${mo[sun.getUTCMonth()]} ${sun.getUTCDate()}`;
  return `${start}–${end}`;
}

function shortDate(d) {
  const p = n => String(n).padStart(2, '0');
  return `${String(d.getUTCFullYear()).slice(-2)}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}`;
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── guyso.me Scraper ────────────────────────────────────────────────────────

async function scrapeGuysome(slug, dateStr, hour) {
  const h   = hour !== null ? `/${String(hour).padStart(2,'0')}` : '';
  const url = `https://guyso.me/chart/${slug}/${dateStr}${h}`;

  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MamamooCharts/1.0)' }
  });
  if (!res.ok) throw new Error(`guyso.me ${res.status} — ${url}`);

  const html  = await res.text();
  const found = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!found) throw new Error(`No __NEXT_DATA__ at ${url}`);

  const json    = JSON.parse(found[1]);
  const entries = json?.props?.pageProps?.data?.data;

  if (!Array.isArray(entries) || entries.length === 0) {
    console.log(`  ${slug} — no data yet`);
    return [];
  }

  return entries.map(e => {
    const rank     = e.ranking ?? null;
    const previous = e.previous ?? null;
    const title    = (e.song?.name ?? '').trim();
    const artist   = (e.song?.artists?.[0]?.name ?? '').trim();

    let htmlMovement = null;
    let isNew        = false;
    if (previous === null || previous === 0) {
      isNew = true;
    } else {
      htmlMovement = previous - rank;
    }

    return { rank, title, artist, htmlMovement, isNew, isReNew: false };
  }).filter(e => e.rank !== null && e.title);
}

// ─── Genie Weekly ─────────────────────────────────────────────────────────────

async function scrapeGenieWeekly() {
  const ymd = toDateStr(getPreviousMonday());
  const url = `https://genie.co.kr/chart/top200?ditc=W&rtm=N&ymd=${ymd}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MamamooCharts/1.0)' } });
  if (!res.ok) throw new Error(`Genie weekly ${res.status}`);
  const $ = cheerio.load(await res.text());
  const results = [];

  $('tr.list').each((_, row) => {
    const rank = parseInt($(row).find('td.number').text().replace(/[^0-9]/g,''), 10);
    if (!rank) return;
    const title  = $(row).find('a.title.ellipsis').text().trim();
    const artist = $(row).find('a.artist.ellipsis').text().trim();

    let htmlMovement = null;
    const $mv =$(row).find('[class*="rank-"]').first();
    const cls = $mv.attr('class') || '';
    if (cls.includes('rank-up'))        htmlMovement = parseInt($mv.text().replace(/[^0-9]/g,''), 10) || null;
    else if (cls.includes('rank-down')) htmlMovement = -(parseInt($mv.text().replace(/[^0-9]/g,''), 10) || 0);
    else if (cls.includes('rank-none')) htmlMovement = 0;

    results.push({ rank, title, artist, htmlMovement, isNew: false, isReNew: false });
  });

  return results;
}

// ─── Bugs Weekly ─────────────────────────────────────────────────────────────

async function scrapeBugsWeekly() {
  const url = 'https://music.bugs.co.kr/chart/track/week/total';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MamamooCharts/1.0)' } });
  if (!res.ok) throw new Error(`Bugs weekly ${res.status}`);
  const $ = cheerio.load(await res.text());
  const results = [];

  $('table.list.trackList tr[trackId]').each((_, row) => {
    const rank = parseInt($(row).find('div.ranking strong').text().trim(), 10);
    if (!rank || rank > 200) return;

    const title  = $(row).find('input[type="checkbox"][title]').attr('title') || '';
    const artist = $(row).find('p.artist a').first().text().trim();

    const $ch  =$(row).find('p.change');
    const cls  = $ch.attr('class') || '';
    const val  = parseInt($ch.find('em').text(), 10) || 0;

    let htmlMovement = null;
    if      (cls.includes('up'))                               htmlMovement = val;
    else if (cls.includes('down'))                             htmlMovement = -val;
    else if (cls.includes('none') || cls.includes('duration')) htmlMovement = 0;

    const isNew   = cls.includes('new') && !cls.includes('renew');
    const isReNew = cls.includes('renew');

    results.push({ rank, title, artist, htmlMovement, isNew, isReNew });
  });

  return results;
}

// ─── Tracker Sheet ────────────────────────────────────────────────────────────

async function ensureTrackerSheet(sheets) {
  const meta   = await sheets.spreadsheets.get({ spreadsheetId: SHEETS_ID });
  const exists = meta.data.sheets.some(s => s.properties.title === TRACKER_SHEET);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEETS_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: TRACKER_SHEET } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEETS_ID,
      range: `${TRACKER_SHEET}!A1:J1`,
      valueInputOption: 'RAW',
      requestBody: { values: [['Track Name','Platform','Chart Type','Current Position','Movement',
                               'Peak Position','Peak Date','Entry Date','Last Seen','Re-entry Date']] },
    });
    console.log(`Created sheet: ${TRACKER_SHEET}`);
  }
}

async function loadTracker(sheets) {
  const rows = await getSheetData(sheets, TRACKER_SHEET);
  const map  = new Map();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r[0]) continue;
    const key = `${r[0]}|${r[1]}|${r[2]}`;
    map.set(key, {
      rowIndex:    i + 1,
      trackName:   r[0] || '',
      platform:    r[1] || '',
      chartType:   r[2] || '',
      currentPos:  parseInt((r[3]||'').toString().replace(/,/g,''), 10) || null,
      movement:    r[4] || '',
      peakPos:     parseInt((r[5]||'').toString().replace(/,/g,''), 10) || null,
      peakDate:    r[6] || '',
      entryDate:   r[7] || '',
      lastSeen:    r[8] || '',
      reentryDate: r[9] || '',
    });
  }
  return map;
}

async function persistTracker(sheets, dirtyKeys, trackerMap) {
  if (dirtyKeys.size === 0) return;
  const newRows = [], updates = [];

  for (const key of dirtyKeys) {
    const r = trackerMap.get(key);
    if (!r) continue;
    const row = [r.trackName, r.platform, r.chartType,
                 r.currentPos, r.movement,
                 r.peakPos, r.peakDate,
                 r.entryDate, r.lastSeen, r.reentryDate];
    if (r.rowIndex === null) newRows.push(row);
    else updates.push({ range: `${TRACKER_SHEET}!A${r.rowIndex}:J${r.rowIndex}`, values: [row] });
  }

  if (updates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEETS_ID,
      requestBody: { valueInputOption: 'RAW', data: updates },
    });
  }
  if (newRows.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEETS_ID,
      range: `${TRACKER_SHEET}!A:J`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: newRows },
    });
  }
  console.log(`Tracker persisted: ${updates.length} updated, ${newRows.length} new`);
}

// ─── Sentinel ─────────────────────────────────────────────────────────────────

function sentinelAlreadyRan(trackerMap, key, dateStr, hour) {
  const
