/* Bonuri — aplicație 100% pe telefon.
 * - Logare Google (scope drive.file: acces DOAR la fișierele create de aplicație)
 * - Creează în Drive-ul utilizatorului: folderul „Bonuri”, subfolderul „Poze” și tabelul cu foile
 *   Bonuri / Produse / Setări / Raport
 * - Citește bonul cu Gemini, direct de pe telefon, cu cheia utilizatorului
 * - Cheia și ID-urile se păstrează și în Drive (appProperties), ca pe un telefon nou să fie
 *   suficientă logarea Google.
 */
'use strict';

const CFG = window.BONURI_CONFIG || {};
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const SS_TITLE = 'Bonuri – cheltuieli din poze';
const FOLDER_TITLE = 'Bonuri';
const APP_MARK = 'bonuriApp';

const RECEIPT_HEADERS = ['ID', 'Data', 'Magazin', 'CUI', 'Total', 'Nr. produse', 'Poză', 'Adăugat la', 'Observații'];
const ITEM_HEADERS = ['ID bon', 'Data', 'Magazin', 'Produs', 'Cantitate', 'Preț unitar', 'Preț total', 'Categorie'];
const DEFAULT_CATEGORIES = [
  ['Alimentare', 1500], ['Băuturi', 200], ['Casă & curățenie', 300], ['Igienă & cosmetice', 200],
  ['Sănătate & farmacie', 200], ['Transport & combustibil', 600], ['Restaurant & cafenea', 400],
  ['Îmbrăcăminte', 300], ['Electronice', 0], ['Copii', 0], ['Animale', 0],
  ['Servicii & abonamente', 200], ['Altele', 0]
];

/* ===================== STOCARE LOCALĂ ===================== */
const S = {
  get(k) { try { return localStorage.getItem('bonuri.' + k); } catch (e) { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem('bonuri.' + k) : localStorage.setItem('bonuri.' + k, v); } catch (e) {} },
  json(k, d) { try { return JSON.parse(S.get(k)) ?? d; } catch (e) { return d; } }
};

const $ = id => document.getElementById(id);
const fmt = n => (Number(n) || 0).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' lei';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let CATS = S.json('cats', DEFAULT_CATEGORIES.map(c => ({ name: c[0], budget: c[1] })));
let current = null;     // bonul în curs de verificare
let lastStats = null;   // ultimele date încărcate (pentru export)

/* ===================== AUTENTIFICARE GOOGLE ===================== */
let tokenClient = null;
let authWaiters = [];

async function waitForGis() {
  for (let i = 0; i < 100; i++) {
    if (window.google && google.accounts && google.accounts.oauth2) return;
    await sleep(100);
  }
  throw new Error('Nu pot încărca logarea Google. Verifică conexiunea la internet.');
}

async function initAuth() {
  if (tokenClient) return;
  await waitForGis();
  if (!CFG.GOOGLE_CLIENT_ID || CFG.GOOGLE_CLIENT_ID.startsWith('PUNE-AICI')) {
    throw new Error('Aplicația nu are încă Client ID Google (config.js).');
  }
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CFG.GOOGLE_CLIENT_ID,
    scope: SCOPE,
    callback: r => {
      const w = authWaiters; authWaiters = [];
      if (r.error) return w.forEach(x => x.reject(new Error(r.error_description || r.error)));
      S.set('tok', r.access_token);
      S.set('tokExp', String(Date.now() + (Number(r.expires_in || 3600) - 120) * 1000));
      S.set('consented', '1');
      w.forEach(x => x.resolve());
    },
    error_callback: e => {
      const w = authWaiters; authWaiters = [];
      const msg = e && e.type === 'popup_closed' ? 'Fereastra Google a fost închisă.' :
                  e && e.type === 'popup_failed_to_open' ? 'Browserul a blocat fereastra Google. Permite ferestrele pop-up și încearcă din nou.' :
                  'Logarea Google nu a reușit.';
      w.forEach(x => x.reject(new Error(msg)));
    }
  });
}

function hasToken(minMs = 60000) {
  return !!S.get('tok') && Number(S.get('tokExp') || 0) - Date.now() > minMs;
}

/** Trebuie apelată dintr-o atingere a utilizatorului (altfel browserul blochează fereastra Google). */
async function requestToken() {
  await initAuth();
  return new Promise((resolve, reject) => {
    authWaiters.push({ resolve, reject });
    tokenClient.requestAccessToken({ prompt: S.get('consented') ? '' : 'consent' });
  });
}

/** Rulează fn cu sesiune Google validă; cere logare doar dacă e nevoie. */
async function withAuth(fn) {
  try {
    if (!hasToken()) await requestToken();
    $('home-reconnect').classList.add('hidden');
    return await fn();
  } catch (e) {
    toast(e.message, 5000);
  }
}

class AuthError extends Error {}

async function gfetch(url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {}, { Authorization: 'Bearer ' + S.get('tok') });
  const res = await fetch(url, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    S.set('tok', null);
    $('home-reconnect') && $('home-reconnect').classList.remove('hidden');
    throw new AuthError('Sesiunea Google a expirat. Apasă din nou.');
  }
  if (!res.ok) {
    let msg = res.status + '';
    try { const j = await res.json(); msg = (j.error && (j.error.message || j.error.status)) || msg; } catch (e) {}
    throw new Error('Google: ' + msg);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res.text();
}

const jsonOpts = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/* ===================== DRIVE ===================== */
async function driveCreateFolder(name, parentId) {
  return gfetch(DRIVE + '?fields=id', jsonOpts('POST', {
    name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : undefined
  }));
}

async function driveFindApp() {
  const q = encodeURIComponent(`appProperties has { key='${APP_MARK}' and value='1' } and trashed=false and mimeType='application/vnd.google-apps.spreadsheet'`);
  const r = await gfetch(`${DRIVE}?q=${q}&orderBy=createdTime desc&pageSize=5&fields=files(id,name,appProperties)`);
  return (r.files || [])[0] || null;
}

async function driveSetProps(fileId, props) {
  return gfetch(`${DRIVE}/${fileId}?fields=id`, jsonOpts('PATCH', { appProperties: props }));
}

async function driveUploadJpeg(blob, name, parentId) {
  const boundary = 'b' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, parents: [parentId], mimeType: 'image/jpeg' });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
    `--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`, blob, `\r\n--${boundary}--`
  ]);
  return gfetch(`${UPLOAD}?uploadType=multipart&fields=id`, {
    method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body
  });
}

async function monthFolderId(month) {
  const cache = S.json('monthFolders', {});
  if (cache[month]) return cache[month];
  const photos = S.get('photosId');
  const q = encodeURIComponent(`'${photos}' in parents and name='${month}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const r = await gfetch(`${DRIVE}?q=${q}&fields=files(id)`);
  const id = (r.files && r.files[0] && r.files[0].id) || (await driveCreateFolder(month, photos)).id;
  cache[month] = id; S.set('monthFolders', JSON.stringify(cache));
  return id;
}

/* ===================== CREAREA TABELULUI ===================== */
async function createWorkspace(key, model) {
  progress('Creez folderul în Drive…');
  const folder = await driveCreateFolder(FOLDER_TITLE);
  const photos = await driveCreateFolder('Poze', folder.id);

  progress('Creez tabelul…');
  const ss = await gfetch(SHEETS, jsonOpts('POST', {
    properties: { title: SS_TITLE, locale: 'en_GB', timeZone: 'Europe/Bucharest' },
    sheets: ['Bonuri', 'Produse', 'Setări', 'Raport'].map((t, i) => ({ properties: { title: t, index: i, gridProperties: { frozenRowCount: i < 3 ? 1 : 0 } } }))
  }));
  const ids = {}; ss.sheets.forEach(s => ids[s.properties.title] = s.properties.sheetId);

  // mutăm tabelul în folderul Bonuri
  const meta = await gfetch(`${DRIVE}/${ss.spreadsheetId}?fields=parents`);
  await gfetch(`${DRIVE}/${ss.spreadsheetId}?addParents=${folder.id}&removeParents=${(meta.parents || []).join(',')}&fields=id`, jsonOpts('PATCH', {}));

  progress('Pregătesc foile…');
  await gfetch(`${SHEETS}/${ss.spreadsheetId}/values:batchUpdate`, jsonOpts('POST', {
    valueInputOption: 'USER_ENTERED',
    data: [
      { range: 'Bonuri!A1', values: [RECEIPT_HEADERS] },
      { range: 'Produse!A1', values: [ITEM_HEADERS] },
      { range: "'Setări'!A1", values: [['Categorie', 'Buget lunar (lei)'], ...DEFAULT_CATEGORIES] },
      { range: "'Setări'!D1", values: [['Cum se folosește'],
        ['• Adaugă, redenumește sau șterge categorii în coloana A.'],
        ['• Bugetul 0 înseamnă „fără buget” pentru acea categorie.'],
        ['• Păstrează categoria „Altele”.'],
        ['• Nu redenumi foile Bonuri / Produse / Setări.']] },
      ...reportValues()
    ]
  }));

  progress('Formatez și adaug graficele…');
  await gfetch(`${SHEETS}/${ss.spreadsheetId}:batchUpdate`, jsonOpts('POST', { requests: formatRequests(ids) }));
  try {
    await gfetch(`${SHEETS}/${ss.spreadsheetId}:batchUpdate`, jsonOpts('POST', { requests: chartRequests(ids.Raport) }));
  } catch (e) { /* graficele sunt opționale */ }

  const props = { [APP_MARK]: '1', gk: key, model, folderId: folder.id, photosId: photos.id };
  await driveSetProps(ss.spreadsheetId, props);
  return { ssId: ss.spreadsheetId, ids, props };
}

function reportValues() {
  const start = 'DATE(YEAR($C$2),MONTH($C$2),1)';
  const where = ` where B >= date '"&TEXT(${start},"yyyy-mm-dd")&"' and B < date '"&TEXT(EDATE(${start},1),"yyyy-mm-dd")&"'`;
  const q = (sel, nn, grp, extra) =>
    `=IFERROR(QUERY(Produse!A2:H,"select ${sel}${where} and ${nn} is not null group by ${grp} order by sum(G) desc${extra} label sum(G) ''",0),{"—",0})`;
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const r = 16 - i;
    months.push([`=EDATE(DATE(YEAR(TODAY()),MONTH(TODAY()),1),-${i})`, `=SUMIFS(Produse!G:G,Produse!B:B,">="&I${r},Produse!B:B,"<"&EDATE(I${r},1))`]);
  }
  return [
    { range: 'Raport!A1', values: [['Raport lunar']] },
    { range: 'Raport!A2', values: [['Luna (scrie orice dată din luna dorită):', '', '=EOMONTH(TODAY(),-1)+1', '', 'Total lună:', '=SUM(B5:B30)']] },
    { range: 'Raport!A4', values: [['Categorie', 'Cheltuit', 'Buget', 'Rămas', '', 'Magazin', 'Cheltuit', '', 'Luna', 'Total']] },
    // fiecare formulă în celula ei, ca rezultatele QUERY să se poată extinde în coloana vecină
    { range: 'Raport!A5', values: [[q('H, sum(G)', 'H', 'H', '')]] },
    { range: 'Raport!C5', values: [[`=ARRAYFORMULA(IF(A5:A30="",,IFERROR(VLOOKUP(A5:A30,'Setări'!A:B,2,FALSE),0)))`]] },
    { range: 'Raport!D5', values: [[`=ARRAYFORMULA(IF((A5:A30="")+(C5:C30=0),,C5:C30-B5:B30))`]] },
    { range: 'Raport!F5', values: [[q('C, sum(G)', 'C', 'C', ' limit 15')]] },
    { range: 'Raport!I5', values: months }
  ];
}

function formatRequests(ids) {
  const header = (sheetId, n) => ({
    repeatCell: {
      range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: n },
      cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: .9, green: .95, blue: .94 } } },
      fields: 'userEnteredFormat(textFormat,backgroundColor)'
    }
  });
  const numFmt = (sheetId, r0, r1, c0, c1, type, pattern) => ({
    repeatCell: {
      range: { sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 },
      cell: { userEnteredFormat: { numberFormat: { type, pattern } } }, fields: 'userEnteredFormat.numberFormat'
    }
  });
  const width = (sheetId, c0, c1, px) => ({
    updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: c0, endIndex: c1 }, properties: { pixelSize: px }, fields: 'pixelSize' }
  });
  const R = ids.Raport;
  return [
    header(ids.Bonuri, RECEIPT_HEADERS.length), header(ids.Produse, ITEM_HEADERS.length), header(ids['Setări'], 2),
    numFmt(ids.Bonuri, 1, 100000, 1, 2, 'DATE', 'dd.mm.yyyy'), numFmt(ids.Bonuri, 1, 100000, 4, 5, 'NUMBER', '#,##0.00'),
    numFmt(ids.Bonuri, 1, 100000, 7, 8, 'DATE_TIME', 'dd.mm.yyyy hh:mm'),
    numFmt(ids.Produse, 1, 100000, 1, 2, 'DATE', 'dd.mm.yyyy'), numFmt(ids.Produse, 1, 100000, 5, 7, 'NUMBER', '#,##0.00'),
    width(ids['Setări'], 0, 1, 220), width(ids['Setări'], 1, 2, 140), width(ids.Produse, 3, 4, 260),
    {
      repeatCell: {
        range: { sheetId: R, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 },
        cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 16 } } }, fields: 'userEnteredFormat.textFormat'
      }
    },
    {
      repeatCell: {
        range: { sheetId: R, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 2, endColumnIndex: 3 },
        cell: { userEnteredFormat: { backgroundColor: { red: 1, green: .97, blue: .84 }, textFormat: { bold: true }, numberFormat: { type: 'DATE', pattern: 'mmmm yyyy' } } },
        fields: 'userEnteredFormat(backgroundColor,textFormat,numberFormat)'
      }
    },
    numFmt(R, 1, 2, 5, 6, 'NUMBER', '#,##0.00 "lei"'),
    {
      repeatCell: {
        range: { sheetId: R, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 10 },
        cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: .9, green: .95, blue: .94 } } },
        fields: 'userEnteredFormat(textFormat,backgroundColor)'
      }
    },
    numFmt(R, 4, 30, 1, 4, 'NUMBER', '#,##0.00'), numFmt(R, 4, 30, 6, 7, 'NUMBER', '#,##0.00'),
    numFmt(R, 4, 16, 8, 9, 'DATE', 'mmm yyyy'), numFmt(R, 4, 16, 9, 10, 'NUMBER', '#,##0'),
    width(R, 0, 1, 190), width(R, 5, 6, 160),
    {
      addConditionalFormatRule: {
        index: 0, rule: {
          ranges: [{ sheetId: R, startRowIndex: 4, endRowIndex: 30, startColumnIndex: 3, endColumnIndex: 4 }],
          booleanRule: { condition: { type: 'NUMBER_LESS', values: [{ userEnteredValue: '0' }] },
            format: { textFormat: { foregroundColor: { red: .73, green: .11, blue: .11 } }, backgroundColor: { red: .99, green: .89, blue: .89 } } }
        }
      }
    }
  ];
}

function chartRequests(R) {
  const rng = (r0, r1, c0, c1) => ({ sources: [{ sheetId: R, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 }] });
  return [
    { addChart: { chart: {
      spec: { title: 'Pe categorii', pieChart: { legendPosition: 'RIGHT_LEGEND', pieHole: 0.45,
        domain: { sourceRange: rng(4, 18, 0, 1) }, series: { sourceRange: rng(4, 18, 1, 2) } } },
      position: { overlayPosition: { anchorCell: { sheetId: R, rowIndex: 31, columnIndex: 0 }, widthPixels: 520, heightPixels: 300 } } } } },
    { addChart: { chart: {
      spec: { title: 'Ultimele 12 luni', basicChart: { chartType: 'COLUMN', legendPosition: 'NO_LEGEND', headerCount: 0,
        domains: [{ domain: { sourceRange: rng(4, 16, 8, 9) } }],
        series: [{ series: { sourceRange: rng(4, 16, 9, 10) }, targetAxis: 'LEFT_AXIS', color: { red: .06, green: .46, blue: .43 } }] } },
      position: { overlayPosition: { anchorCell: { sheetId: R, rowIndex: 31, columnIndex: 5 }, widthPixels: 560, heightPixels: 300 } } } } }
  ];
}

async function loadSheetIds() {
  let ids = S.json('sheetIds', null);
  if (ids && ids.Bonuri != null) return ids;
  const r = await gfetch(`${SHEETS}/${S.get('ssId')}?fields=sheets.properties(sheetId,title)`);
  ids = {}; r.sheets.forEach(s => ids[s.properties.title] = s.properties.sheetId);
  S.set('sheetIds', JSON.stringify(ids));
  return ids;
}

/* ===================== CONFIGURARE (ecranul de start) ===================== */
function setStep(id, state) {
  const el = $(id);
  el.classList.toggle('done', state === 'done');
  el.classList.toggle('off', state === 'off');
}
function progress(msg) { const m = $('m2'); if (m) m.innerHTML = `<div class="alert ok">${esc(msg)}</div>`; }

async function onGoogleClick() {
  const b = $('btn-google'); b.disabled = true; $('m1').innerHTML = '';
  try {
    await requestToken();
    // există deja o configurare (telefon nou / reinstalare)?
    const found = await driveFindApp();
    if (found) {
      const p = found.appProperties || {};
      S.set('ssId', found.id); S.set('folderId', p.folderId); S.set('photosId', p.photosId);
      S.set('model', p.model || CFG.DEFAULT_MODEL);
      S.set('sheetIds', null); S.set('monthFolders', null);
      if (p.gk) {
        S.set('key', p.gk);
        await loadCategories();
        show('scan');
        toast('Bine ai revenit! Am găsit tabelul tău.', 4000);
        return;
      }
    }
    setStep('st1', 'done'); setStep('st2', '');
    $('m1').innerHTML = '<div class="alert ok">Conectat ✓</div>';
    $('key').focus();
  } catch (e) {
    $('m1').innerHTML = `<div class="alert err">${esc(e.message)}</div>`;
  } finally { b.disabled = false; }
}

/** Chei Google: formatul clasic „AIza…” sau formatul nou „AQ.…”. */
function looksLikeKey(k) { return /^[A-Za-z0-9._-]{30,}$/.test(k); }

async function testKey(key, model) {
  const r = await fetch(GEMINI + encodeURIComponent(model) + ':generateContent', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'Răspunde doar cu: OK' }] }] })
  });
  if (r.status === 400 || r.status === 403) throw new Error('Cheia nu e validă. Verifică dacă ai copiat-o complet.');
  if (r.status === 404) throw new Error('Modelul AI nu e disponibil pentru această cheie.');
  if (!r.ok && r.status !== 429) throw new Error('Nu pot verifica cheia (' + r.status + ').');
}

async function onKeySave() {
  const key = $('key').value.trim();
  const b = $('btn-key'); $('m2').innerHTML = '';
  if (!looksLikeKey(key)) { $('m2').innerHTML = '<div class="alert err">Cheia nu pare completă. Copiaz-o din nou (fără spații).</div>'; return; }
  b.disabled = true;
  try {
    const model = S.get('model') || CFG.DEFAULT_MODEL;
    progress('Verific cheia…');
    await testKey(key, model);
    if (!hasToken(5 * 60000)) await requestToken();
    if (S.get('ssId')) {
      const p = { [APP_MARK]: '1', gk: key, model, folderId: S.get('folderId'), photosId: S.get('photosId') };
      await driveSetProps(S.get('ssId'), p);
    } else {
      const r = await createWorkspace(key, model);
      S.set('ssId', r.ssId); S.set('sheetIds', JSON.stringify(r.ids));
      S.set('folderId', r.props.folderId); S.set('photosId', r.props.photosId);
    }
    S.set('key', key); S.set('model', model);
    await loadCategories();
    show('scan');
    toast('Gata! Fotografiază primul bon.', 4000);
  } catch (e) {
    $('m2').innerHTML = `<div class="alert err">${esc(e.message)}</div>`;
  } finally { b.disabled = false; }
}

async function changeKey() {
  const key = $('key2').value.trim();
  if (!looksLikeKey(key)) return toast('Cheia nu pare completă. Copiaz-o din nou.');
  const model = S.get('model') || CFG.DEFAULT_MODEL;
  await testKey(key, model);
  await driveSetProps(S.get('ssId'), { [APP_MARK]: '1', gk: key, model, folderId: S.get('folderId'), photosId: S.get('photosId') });
  S.set('key', key); $('key2').value = '';
  renderSettings();
  toast('Cheia a fost schimbată ✓');
}

function logout() {
  if (!confirm('Deconectezi acest telefon? Datele rămân în Google Drive.')) return;
  const tok = S.get('tok');
  try { if (tok && window.google) google.accounts.oauth2.revoke(tok, () => {}); } catch (e) {}
  ['tok', 'tokExp', 'key', 'model', 'ssId', 'folderId', 'photosId', 'sheetIds', 'monthFolders', 'cats', 'consented'].forEach(k => S.set(k, null));
  location.reload();
}

/* ===================== NAVIGARE ===================== */
function show(v) {
  ['setup', 'scan', 'stats', 'settings'].forEach(x => $('v-' + x).classList.toggle('hidden', x !== v));
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  $('nav').classList.toggle('hidden', v === 'setup');
  $('title').textContent = { setup: 'Bonuri', scan: 'Bonuri', stats: 'Statistici', settings: 'Setări' }[v];
  if (v === 'scan') loadHome();
  if (v === 'stats') withAuth(() => loadStats());
  if (v === 'settings') renderSettings();
}

function renderSettings() {
  const id = S.get('ssId'), ids = S.json('sheetIds', {});
  const base = `https://docs.google.com/spreadsheets/d/${id}/edit`;
  $('lnk-sheet').href = base;
  $('lnk-settings').href = base + (ids['Setări'] != null ? '#gid=' + ids['Setări'] : '');
  $('lnk-report').href = base + (ids.Raport != null ? '#gid=' + ids.Raport : '');
  $('lnk-folder').href = 'https://drive.google.com/drive/folders/' + S.get('folderId');
  const k = S.get('key') || '';
  $('key-status').textContent = k ? 'Cheie salvată: ' + k.slice(0, 6) + '…' + k.slice(-4) : 'Nicio cheie salvată.';
}

/* ===================== SCANARE ===================== */
async function pick(camera) {
  // Logarea Google trebuie făcută dintr-o atingere; după ea, utilizatorul apasă din nou.
  if (!hasToken(10 * 60000)) {
    try { await requestToken(); toast('Conectat ✓ Apasă din nou pentru poză.'); } catch (e) { toast(e.message, 5000); }
    return;
  }
  if (camera && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try { await openCamera(); return; }
    catch (e) { /* fără acces la cameră în pagină → folosim aplicația Cameră */ }
  }
  $(camera ? 'file-cam' : 'file-gal').click();
}

/* ---------- Camera direct în aplicație (nu mai deschide aplicația Cameră a telefonului,
   care pe unele telefoane Samsung face ecranul principal să se reîncarce) ---------- */
let camStream = null;

async function openCamera() {
  camStream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } }
  });
  const v = $('cam-video');
  v.srcObject = camStream;
  $('cam').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  await v.play().catch(() => {});
  // lanterna, dacă telefonul o suportă
  const track = camStream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  $('cam-torch').classList.toggle('hidden', !caps.torch);
}

function closeCamera() {
  if (camStream) camStream.getTracks().forEach(t => t.stop()); // eliberează imediat camera și memoria
  camStream = null;
  $('cam-video').srcObject = null;
  $('cam').classList.add('hidden');
  document.body.style.overflow = '';
}

let torchOn = false;
async function toggleTorch() {
  if (!camStream) return;
  torchOn = !torchOn;
  try { await camStream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: torchOn }] }); } catch (e) {}
  $('cam-torch').classList.toggle('on', torchOn);
}

function snap() {
  const v = $('cam-video');
  if (!v.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  closeCamera();
  c.toBlob(blob => processImage(blob), 'image/jpeg', 0.92);
}

function camGallery() { closeCamera(); $('file-gal').click(); }

async function onFile(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (file) processImage(file);
}

async function processImage(file) {
  if (!file) return;
  $('scan-start').classList.add('hidden');
  $('scan-loading').classList.remove('hidden');
  $('loading-msg').textContent = 'Citesc bonul…';
  try {
    const { blob, base64, dataUrl } = await compress(file, 1800, 0.82);
    $('prev-img').src = dataUrl;
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const [upload, receipt, learned] = await Promise.all([
      driveUploadJpeg(blob, 'bon_' + stamp + '.jpg', S.get('photosId')),
      geminiExtract(base64),
      learnedCategories().catch(() => ({}))
    ]);
    const names = CATS.map(c => c.name);
    (receipt.items || []).forEach(it => {
      const k = normalize(it.name);
      if (learned[k] && names.includes(learned[k])) it.category = learned[k];
      if (!names.includes(it.category)) it.category = 'Altele';
    });
    current = { fileId: upload.id, receipt };
    renderReview();
  } catch (e) {
    toast(e.message, 6000);
    resetScan();
  }
}

function compress(file, maxSide, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let w = img.width, h = img.height;
      const k = Math.min(1, maxSide / Math.max(w, h));
      w = Math.round(w * k); h = Math.round(h * k);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(img.src);
      const dataUrl = c.toDataURL('image/jpeg', quality);
      c.toBlob(blob => resolve({ blob, dataUrl, base64: dataUrl.split(',')[1] }), 'image/jpeg', quality);
    };
    img.onerror = () => reject(new Error('Nu pot citi imaginea.'));
    img.src = URL.createObjectURL(file);
  });
}

async function geminiExtract(base64) {
  const key = S.get('key'), model = S.get('model') || CFG.DEFAULT_MODEL;
  const cats = CATS.map(c => c.name);
  const prompt = [
    'Ești un extractor de date din bonuri fiscale românești. Citește imaginea și întoarce DOAR JSON conform schemei.',
    'Reguli:',
    '- store: numele comercial al magazinului (ex. "Lidl", "Kaufland", "Mega Image", "OMV"), nu numele firmei SRL dacă numele comercial e vizibil.',
    '- cui: codul fiscal (CIF/CUI) dacă apare, fără prefixul RO; altfel șir gol.',
    '- date: data bonului în format YYYY-MM-DD. Pe bonurile românești data apare de obicei ca ZZ.LL.AAAA (ziua prima).',
    '- items: fiecare produs ca rând separat. Dacă un rând are forma "2.000 BUC x 4.50", cantitatea este 2 și prețul unitar 4.50; numele produsului este pe rândul apropiat.',
    '- totalPrice pentru fiecare produs = suma plătită pe acea linie.',
    '- Reducerile/discounturile listate separat (ex. "DISCOUNT", "REDUCERE", "Lidl Plus") se pun ca produs separat cu totalPrice NEGATIV.',
    '- Ignoră rândurile de TVA, subtotal, rest, card, numerar, bon fiscal nr. etc.',
    '- total: suma TOTAL de plată de pe bon.',
    '- category: alege EXACT una dintre: ' + cats.join(', ') + '.',
    '- Numerele folosesc punct zecimal. Dacă nu poți citi o valoare, pune 0 sau șir gol, nu inventa.'
  ].join('\n');

  const body = {
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: base64 } }] }],
    generationConfig: {
      temperature: 0, responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          store: { type: 'STRING' }, cui: { type: 'STRING' }, date: { type: 'STRING' }, total: { type: 'NUMBER' },
          items: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
            name: { type: 'STRING' }, quantity: { type: 'NUMBER' }, unitPrice: { type: 'NUMBER' },
            totalPrice: { type: 'NUMBER' }, category: { type: 'STRING', enum: cats } },
            required: ['name', 'quantity', 'totalPrice', 'category'] } }
        },
        required: ['store', 'date', 'total', 'items']
      }
    }
  };
  const r = await fetch(GEMINI + encodeURIComponent(model) + ':generateContent', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body)
  });
  if (r.status === 429) throw new Error('Ai atins limita gratuită Gemini pentru moment. Încearcă peste un minut.');
  if (r.status === 400 || r.status === 403) throw new Error('Cheia Gemini nu mai funcționează. Schimb-o din Setări.');
  if (!r.ok) throw new Error('AI-ul nu a răspuns (' + r.status + '). Încearcă din nou.');
  const out = await r.json();
  const part = out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts && out.candidates[0].content.parts[0];
  if (!part || !part.text) throw new Error('Nu am putut citi bonul. Încearcă o poză mai clară.');
  return JSON.parse(part.text);
}

async function learnedCategories() {
  const r = await gfetch(`${SHEETS}/${S.get('ssId')}/values/Produse!D2:H?valueRenderOption=UNFORMATTED_VALUE`);
  const map = {};
  (r.values || []).slice(-3000).forEach(row => { if (row[0] && row[4]) map[normalize(row[0])] = row[4]; });
  return map;
}

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%]+/g, ' ').trim();
}

function catOptions(sel) { return CATS.map(c => `<option${c.name === sel ? ' selected' : ''}>${esc(c.name)}</option>`).join(''); }

function renderReview() {
  const r = current.receipt;
  $('r-store').value = r.store || '';
  $('r-date').value = /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? r.date : new Date().toISOString().slice(0, 10);
  $('r-cui').value = r.cui || '';
  $('r-total').value = r.total != null ? Number(r.total).toFixed(2) : '';
  $('r-allcat').innerHTML = '<option value="">— alege —</option>' + catOptions('');
  $('items').innerHTML = '';
  (r.items || []).forEach(it => addItem(it));
  if (!(r.items || []).length) addItem();
  $('scan-loading').classList.add('hidden');
  $('scan-review').classList.remove('hidden');
  checkSum();
  window.scrollTo(0, 0);
}

function addItem(it) {
  it = it && it.name !== undefined ? it : { name: '', quantity: 1, unitPrice: 0, totalPrice: 0, category: 'Altele' };
  const div = document.createElement('div');
  div.className = 'item';
  div.innerHTML = `
    <div class="top">
      <input class="i-name" placeholder="Produs" value="${esc(it.name)}">
      <button class="danger" title="Șterge" onclick="this.closest('.item').remove();checkSum()">✕</button>
    </div>
    <div class="lbl"><span>Cant.</span><span>Preț unitar</span><span>Total linie</span></div>
    <div class="grid">
      <input class="i-qty" type="number" step="0.001" inputmode="decimal" value="${Number(it.quantity) || 1}" oninput="recalc(this)">
      <input class="i-unit" type="number" step="0.01" inputmode="decimal" value="${it.unitPrice ? Number(it.unitPrice).toFixed(2) : ''}" oninput="recalc(this)">
      <input class="i-total" type="number" step="0.01" inputmode="decimal" value="${Number(it.totalPrice || 0).toFixed(2)}" oninput="checkSum()">
    </div>
    <select class="i-cat">${catOptions(it.category)}</select>`;
  $('items').appendChild(div);
  checkSum();
}

function recalc(el) {
  const row = el.closest('.item');
  const q = parseFloat(row.querySelector('.i-qty').value) || 0;
  const u = parseFloat(row.querySelector('.i-unit').value) || 0;
  if (q && u) row.querySelector('.i-total').value = (q * u).toFixed(2);
  checkSum();
}

function setAllCat(c) { if (c) document.querySelectorAll('.i-cat').forEach(s => s.value = c); }

function collectItems() {
  return [...document.querySelectorAll('.item')].map(row => ({
    name: row.querySelector('.i-name').value.trim(),
    quantity: parseFloat(row.querySelector('.i-qty').value) || 1,
    unitPrice: parseFloat(row.querySelector('.i-unit').value) || 0,
    totalPrice: parseFloat(row.querySelector('.i-total').value) || 0,
    category: row.querySelector('.i-cat').value
  })).filter(i => i.name || i.totalPrice);
}

function checkSum() {
  const sum = collectItems().reduce((a, i) => a + i.totalPrice, 0);
  const total = parseFloat($('r-total').value);
  $('items-sum').textContent = fmt(sum);
  const diff = Math.round((sum - (total || 0)) * 100) / 100;
  $('sum-alert').innerHTML = !isNaN(total) && Math.abs(diff) >= 0.01
    ? `<div class="alert warn">Suma produselor diferă de totalul bonului cu ${fmt(diff)}. Verifică prețurile sau reducerile.</div>`
    : (!isNaN(total) ? '<div class="alert ok">Suma se potrivește cu totalul ✓</div>' : '');
}

async function saveReceipt() {
  const items = collectItems();
  if (!items.length) return toast('Adaugă cel puțin un produs.');
  const btn = $('btn-save'); btn.disabled = true; btn.textContent = 'Se salvează…';
  await withAuth(async () => {
    const store = $('r-store').value.trim();
    const date = $('r-date').value || new Date().toISOString().slice(0, 10);
    const total = parseFloat($('r-total').value) || items.reduce((a, i) => a + i.totalPrice, 0);
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const id = 'B' + String(now.getFullYear()).slice(2) + pad(now.getMonth() + 1) + pad(now.getDate()) + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + Math.floor(Math.random() * 90 + 10);
    const added = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    let photoUrl = '';

    if (current.fileId) {
      try {
        const mf = await monthFolderId(date.slice(0, 7));
        const name = `${date} ${store || 'bon'} ${total.toFixed(2)} lei.jpg`.replace(/[\\/]/g, '-');
        await gfetch(`${DRIVE}/${current.fileId}?addParents=${mf}&removeParents=${S.get('photosId')}&fields=id`, jsonOpts('PATCH', { name }));
        photoUrl = `https://drive.google.com/file/d/${current.fileId}/view`;
      } catch (e) { photoUrl = `https://drive.google.com/file/d/${current.fileId}/view`; }
    }

    const ss = S.get('ssId');
    const append = (range, values) => gfetch(`${SHEETS}/${ss}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=OVERWRITE`, jsonOpts('POST', { values }));
    // texte care încep cu = + - @ le prefixăm cu ' ca să nu devină formule
    const safe = v => typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v;
    const r1 = await append('Bonuri!A:I', [[id, date, safe(store), safe($('r-cui').value.trim()), total, items.length, photoUrl, added, '']]);
    const r2 = await append('Produse!A:H', items.map(i => [id, date, safe(store), safe(i.name), i.quantity, i.unitPrice, i.totalPrice, i.category]));
    // coloana Data trebuie să fie formatată ca dată (altfel apare ca număr, ex. 46361)
    try { await formatDates([r1, r2]); } catch (e) { /* doar cosmetic */ }
    toast('Bon salvat ✓');
    resetScan();
  });
  btn.disabled = false; btn.textContent = 'Salvează';
}

/** Aplică formatul de dată pe coloana B a rândurilor tocmai adăugate. */
async function formatDates(results) {
  const ids = await loadSheetIds();
  const requests = [];
  results.forEach(r => {
    const rng = r && r.updates && r.updates.updatedRange;           // ex. "Produse!A12:H14"
    const m = rng && rng.match(/^'?([^'!]+)'?!A(\d+):[A-Z]+(\d+)$/);
    if (!m || ids[m[1]] == null) return;
    const sheetId = ids[m[1]], r0 = +m[2] - 1, r1 = +m[3];
    requests.push({ repeatCell: { range: { sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: 1, endColumnIndex: 2 },
      cell: { userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'dd.mm.yyyy' } } }, fields: 'userEnteredFormat.numberFormat' } });
    if (m[1] === 'Bonuri') requests.push({ repeatCell: { range: { sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: 7, endColumnIndex: 8 },
      cell: { userEnteredFormat: { numberFormat: { type: 'DATE_TIME', pattern: 'dd.mm.yyyy hh:mm' } } }, fields: 'userEnteredFormat.numberFormat' } });
  });
  if (requests.length) await gfetch(`${SHEETS}/${S.get('ssId')}:batchUpdate`, jsonOpts('POST', { requests }));
}

function resetScan() {
  current = null;
  $('scan-review').classList.add('hidden');
  $('scan-loading').classList.add('hidden');
  $('scan-start').classList.remove('hidden');
  loadHome();
}

/* ===================== DATE + STATISTICI ===================== */
const serialToDate = n => new Date(Math.round((n - 25569) * 86400000)); // dată Sheets → JS (UTC)
const ymOf = d => d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
const dmy = d => String(d.getUTCDate()).padStart(2, '0') + '.' + String(d.getUTCMonth() + 1).padStart(2, '0') + '.' + d.getUTCFullYear();
const num = v => typeof v === 'number' ? v : (parseFloat(String(v || '').replace(',', '.')) || 0);

async function loadCategories(rows) {
  if (!rows) {
    const r = await gfetch(`${SHEETS}/${S.get('ssId')}/values/${encodeURIComponent("'Setări'!A2:B")}?valueRenderOption=UNFORMATTED_VALUE`);
    rows = r.values || [];
  }
  let cats = rows.filter(r => String(r[0] || '').trim()).map(r => ({ name: String(r[0]).trim(), budget: num(r[1]) }));
  if (!cats.length) cats = DEFAULT_CATEGORIES.map(c => ({ name: c[0], budget: c[1] }));
  if (!cats.some(c => c.name === 'Altele')) cats.push({ name: 'Altele', budget: 0 });
  CATS = cats; S.set('cats', JSON.stringify(cats));
  return cats;
}

async function fetchAll() {
  const ranges = ['Bonuri!A2:I', 'Produse!A2:H', "'Setări'!A2:B"].map(r => 'ranges=' + encodeURIComponent(r)).join('&');
  const r = await gfetch(`${SHEETS}/${S.get('ssId')}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  const [rec, items, set] = r.valueRanges.map(v => v.values || []);
  await loadCategories(set);
  return { rec, items };
}

function computeStats(data, month) {
  const budgets = {}; CATS.forEach(c => budgets[c.name] = c.budget);
  const byCat = {}, byStore = {}; let total = 0;
  data.items.forEach(row => {
    if (typeof row[1] !== 'number' || ymOf(serialToDate(row[1])) !== month) return;
    const v = num(row[6]), c = row[7] || 'Altele', s = row[2] || '—';
    byCat[c] = (byCat[c] || 0) + v; byStore[s] = (byStore[s] || 0) + v; total += v;
  });
  const months = new Set(), receipts = [];
  data.rec.forEach(row => {
    if (typeof row[1] !== 'number') return;
    const d = serialToDate(row[1]), m = ymOf(d);
    months.add(m);
    if (m === month) receipts.push({ id: row[0], sort: row[1], date: dmy(d), store: row[2], cui: row[3], total: num(row[4]), photo: row[6] });
  });
  receipts.sort((a, b) => b.sort - a.sort);
  CATS.forEach(c => { if (c.budget > 0 && !(c.name in byCat)) byCat[c.name] = 0; });
  const list = o => Object.keys(o).map(k => ({ name: k, value: Math.round(o[k] * 100) / 100 })).sort((a, b) => b.value - a.value);
  return {
    month, total: Math.round(total * 100) / 100, count: receipts.length, receipts,
    totalBudget: CATS.reduce((a, c) => a + (c.budget || 0), 0),
    byCategory: list(byCat).map(x => Object.assign(x, { budget: budgets[x.name] || 0 })),
    byStore: list(byStore),
    months: [...months].sort().reverse()
  };
}

const thisMonth = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };

async function loadHome() {
  if (!S.get('ssId')) return;
  if (!hasToken()) { $('home-reconnect').classList.remove('hidden'); return; }
  try {
    const st = computeStats(await fetchAll(), thisMonth());
    $('home-total').textContent = fmt(st.total);
    let txt = st.count + (st.count === 1 ? ' bon' : ' bonuri');
    if (st.totalBudget) {
      const pct = st.total / st.totalBudget * 100;
      txt += ` · ${Math.round(pct)}% din bugetul de ${fmt(st.totalBudget)}`;
      $('home-budget').innerHTML = `<div class="budget-track"><span style="width:${Math.min(100, pct)}%;${pct > 100 ? 'background:#dc2626' : pct > 85 ? 'background:#d97706' : ''}"></span></div>`;
    } else $('home-budget').innerHTML = '';
    $('home-count').textContent = txt;
    $('home-reconnect').classList.add('hidden');
  } catch (e) {
    if (!(e instanceof AuthError)) toast(e.message, 5000);
  }
}

async function loadStats(month) {
  month = month || thisMonth();
  const st = computeStats(await fetchAll(), month);
  lastStats = st;
  const months = st.months.length ? st.months.slice() : [month];
  if (!months.includes(month)) months.unshift(month);
  $('s-month').innerHTML = months.map(m => `<option value="${m}"${m === month ? ' selected' : ''}>${monthLabel(m)}</option>`).join('');
  $('s-total').textContent = fmt(st.total);
  $('s-count').textContent = st.count + (st.count === 1 ? ' bon' : ' bonuri') + (st.totalBudget ? ` · buget ${fmt(st.totalBudget)}` : '');
  $('s-cat').innerHTML = budgetBars(st.byCategory);
  $('s-store').innerHTML = bars(st.byStore.slice(0, 10));
  $('s-rec').innerHTML = st.receipts.length ? st.receipts.slice(0, 100).map(r => `
    <div class="rec">
      <div><div>${esc(r.store || '—')}</div><div class="muted">${esc(r.date)}${r.photo ? ` · <a href="${esc(r.photo)}" target="_blank" rel="noopener">poză</a>` : ''}</div></div>
      <div style="display:flex;align-items:center;gap:6px"><b>${fmt(r.total)}</b>
        <button class="danger" onclick="delReceipt('${esc(r.id)}')">✕</button></div>
    </div>`).join('') : '<p class="muted">Niciun bon în luna aceasta.</p>';
}

function bars(list) {
  if (!list.length) return '<p class="muted">Nimic încă.</p>';
  const max = Math.max(...list.map(x => Math.abs(x.value))) || 1;
  return list.map(x => `<div class="bar"><span class="name">${esc(x.name)}</span>
    <span class="track"><span class="fill" style="width:${Math.max(2, Math.abs(x.value) / max * 100)}%"></span></span>
    <span class="val">${fmt(x.value)}</span></div>`).join('');
}

function budgetBars(list) {
  if (!list.length) return '<p class="muted">Nimic încă.</p>';
  const max = Math.max(...list.map(x => Math.abs(x.value))) || 1;
  return list.map(x => {
    if (x.budget > 0) {
      const pct = x.value / x.budget * 100;
      const cls = pct > 100 ? 'over' : pct > 85 ? 'near' : '';
      return `<div class="bar"><span class="name">${esc(x.name)}</span>
        <span class="track"><span class="fill ${cls}" style="width:${Math.min(100, Math.max(2, pct))}%"></span></span>
        <span class="val">${fmt(x.value)}<small>din ${Math.round(x.budget)}</small></span></div>`;
    }
    return `<div class="bar"><span class="name">${esc(x.name)}</span>
      <span class="track"><span class="fill" style="width:${Math.max(2, Math.abs(x.value) / max * 100)}%"></span></span>
      <span class="val">${fmt(x.value)}</span></div>`;
  }).join('');
}

function monthLabel(m) {
  const [y, mo] = m.split('-').map(Number);
  const s = new Date(y, mo - 1, 1).toLocaleDateString('ro-RO', { month: 'long', year: 'numeric' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

async function delReceipt(id) {
  if (!confirm('Ștergi bonul din tabel? (poza rămâne în Drive)')) return;
  await withAuth(async () => {
    const ids = await loadSheetIds();
    const ss = S.get('ssId');
    const r = await gfetch(`${SHEETS}/${ss}/values:batchGet?ranges=Bonuri!A:A&ranges=Produse!A:A`);
    const requests = [];
    [['Produse', r.valueRanges[1]], ['Bonuri', r.valueRanges[0]]].forEach(([name, vr]) => {
      const rows = (vr.values || []).map((v, i) => v[0] === id ? i : -1).filter(i => i > 0).sort((a, b) => b - a);
      rows.forEach(i => requests.push({ deleteDimension: { range: { sheetId: ids[name], dimension: 'ROWS', startIndex: i, endIndex: i + 1 } } }));
    });
    if (requests.length) await gfetch(`${SHEETS}/${ss}:batchUpdate`, jsonOpts('POST', { requests }));
    toast('Bon șters');
    await loadStats($('s-month').value);
  });
}

/* ===================== EXPORT PENTRU CONTABIL ===================== */
async function exportMonth() {
  const month = $('s-month').value || thisMonth();
  const st = lastStats && lastStats.month === month ? lastStats : computeStats(await fetchAll(), month);
  if (!st.receipts.length) return toast('Nu există bonuri în luna aceasta.');
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = st.receipts.slice().sort((a, b) => a.sort - b.sort);
  const lines = [['Data', 'Magazin', 'CUI', 'Total (lei)', 'Link poză'].map(q).join(';')];
  rows.forEach(r => lines.push([r.date, r.store, r.cui, r.total.toFixed(2).replace('.', ','), r.photo].map(q).join(';')));
  lines.push(['', 'TOTAL', '', st.total.toFixed(2).replace('.', ','), ''].map(q).join(';'));
  const name = `Bonuri ${month}.csv`;
  const file = new File(['﻿' + lines.join('\r\n')], name, { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name, text: `Bonuri ${monthLabel(month)}: ${st.count} bonuri, total ${fmt(st.total)}` }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ===================== DIVERSE ===================== */
function toast(msg, ms = 2500) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// Pornire
initAuth().catch(e => { if (!S.get('ssId')) $('m1').innerHTML = `<div class="alert err">${esc(e.message)}</div>`; });
if (S.get('ssId') && S.get('key')) show('scan'); else show('setup');
