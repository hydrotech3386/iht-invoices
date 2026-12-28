// =====================================================================
//  Server-side AI and Google lookups for the Invoice Tracker
//    scanInvoice  invoice photo/PDF -> invoice fields, or only the notes
//    scanCostPdf  cost PDF -> [{ description, amount }]
//    routeLookup  Google Places search, AI city, AI route distance
//
//  Keys come only from functions/.env (ANTHROPIC_API_KEY, GOOGLE_MAPS_API_KEY).
//  They are never returned or logged. Upstream error texts, file contents and
//  customer names are not logged either: only status codes and error types.
// =====================================================================
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getDatabase } = require('firebase-admin/database');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const PLACES_URL = 'https://places.googleapis.com/v1/places:searchText';
const SONNET = 'claude-sonnet-4-6';
const HAIKU = 'claude-haiku-4-5-20251001';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const PDF = 'application/pdf';
const INVOICE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', PDF];
const MAX_TEXT = 200;
const MAX_STOPS = 20;

const SCAN_TIMEOUT_MS = 45000;
const AI_LOOKUP_TIMEOUT_MS = 20000;
const PLACES_TIMEOUT_MS = 10000;

// Per person, over a rolling minute and a rolling 24 hours
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const LIMITS = {
  claude: { perMinute: 10, perDay: 100 },
  places: { perMinute: 20, perDay: 200 },
};

// Same roles as canEdit() and canEditCost() in index.html. Every map and route
// lookup is opened from the cost window, so it has the same roles as costs.
const EDIT_ROLES = ['account'];
const COST_ROLES = ['admin', 'management'];

const INVOICE_PROMPT = `You are extracting data from a Malaysian business invoice or tax invoice image.

Return ONLY a valid JSON object with no explanation or markdown:
{"invoiceNo":"...","invoiceDate":"YYYY-MM-DD","customerName":"...","amount":0,"poNumber":"...","term":"...","notes":"..."}

Field rules — read carefully:

invoiceNo: The invoice number issued by the SELLER (labelled "Invoice No", "Tax Invoice No", "Inv No", etc.). Do NOT use the PO number here.

invoiceDate: The date printed on the physical invoice. Look for labels "Date", "Invoice Date", "Tax Invoice Date". Do NOT use the due date or delivery date. Malaysian invoices use DD/MM/YYYY — convert correctly to YYYY-MM-DD with leading zeros (e.g. 05/06/2025 → 2025-06-05). Read the year digit by digit carefully — do not guess or extrapolate the year.

customerName: The company or person being billed — usually under "Bill To", "To", "Attention" or in the address block.

amount: The final grand total payable as a plain number (include SST/GST if shown in the total). No currency symbols.

poNumber: The CUSTOMER'S own purchase order reference number. Look specifically for labels: "P/O No", "P.O. No", "Purchase Order No", "Your Ref", "Your Reference", "Cust Ref", "Customer Ref", "Buyer's Order No". This is the buyer's number, NOT the seller's invoice number and NOT a delivery order number. Return null if not clearly found.

term: Payment term such as "C.O.D", "30 days", "60 days", "Net 30", etc. Return null if not found.

notes: Brief description of goods or services listed. Return null if not found.

Use null for any field not found.`;

const NOTES_PROMPT = `You are reading a Malaysian business invoice or tax invoice image.
Extract ONLY the description of goods or services from this invoice.
Return ONLY a valid JSON object, no explanation or markdown:
{"notes":"description of goods or services listed on the invoice, or null if not found"}
Be concise but complete. Summarize what items, work or services are invoiced.`;

const COST_PROMPT = `Extract every cost line item from this document.
Return ONLY a JSON array and nothing else — no markdown, no commentary:
[{"description":"line text","amount":0}]
Rules:
- description is the line text. amount is a plain number with no currency symbol or commas.
- Skip blank lines and column headers.
- Skip summary lines: subtotal, total, grand total, amount due, balance due, and a tax figure that only summarises the document.
- Keep a tax or SST line when it is its own cost line with its own amount (for example "SST 8%"). Do not drop it just because it mentions tax or SST.
- If a line has a quantity and a unit price but no line amount, set amount to quantity times unit price.
- Do not invent lines that are not in the document.`;

// ---- Who may call ----
async function requireStaff(request, db, roles) {
  const auth = request.auth;
  if (!auth || !auth.uid) throw new HttpsError('unauthenticated', 'Please sign in first.');
  if (auth.token?.firebase?.sign_in_provider === 'anonymous') {
    throw new HttpsError('permission-denied', 'Sign in with your staff account.');
  }
  const staff = (await db.ref(`staff/${auth.uid}`).once('value')).val();
  const role = String((staff && staff.role) || '').toLowerCase();
  const status = String((staff && staff.status) || '').toLowerCase();
  if (!role || role === 'pending' || role === 'suspended' || status === 'suspended') {
    throw new HttpsError('permission-denied', 'Your account is not active. Contact admin.');
  }
  if (!roles.includes(role)) throw new HttpsError('permission-denied', 'Your role cannot use this feature.');
  return auth.uid;
}

// Takes one slot in /aiRateLimit/{uid}/{bucket}, or throws when a limit is reached.
async function takeSlot(db, uid, bucket, now) {
  const { perMinute, perDay } = LIMITS[bucket];
  let refused = null;
  // Always returns a value, for the same reason as takeResetSlot in index.js. The last run of
  // this callback is the one the server accepted.
  const { committed } = await db.ref(`aiRateLimit/${uid}/${bucket}`).transaction(current => {
    const recent = Object.values(current || {}).filter(t => t > now - DAY_MS);
    refused = recent.length >= perDay ? 'day'
      : recent.filter(t => t > now - MINUTE_MS).length >= perMinute ? 'minute' : null;
    return refused ? recent : [...recent, now];
  });
  if (refused === 'day') throw new HttpsError('resource-exhausted', `Daily limit reached (${perDay} in 24 hours). Try again tomorrow.`);
  if (refused || !committed) throw new HttpsError('resource-exhausted', 'Too many requests. Wait a minute and try again.');
}

// ---- Input checks ----
const invalid = message => new HttpsError('invalid-argument', message);

function checkFile(data, types) {
  const { mediaType, dataBase64 } = data;
  if (!types.includes(mediaType)) {
    throw invalid(types.length === 1 ? 'Only PDF files can be read.' : 'Use a JPG, PNG, WebP or GIF photo, or a PDF.');
  }
  if (typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length % 4 !== 0) throw invalid('The file did not arrive correctly. Try again.');
  const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0;
  // Size first, so an oversize file is refused without reading through it.
  if (dataBase64.length / 4 * 3 - padding > MAX_FILE_BYTES) throw invalid('This file is too large (over 10 MB).');
  const body = padding ? dataBase64.slice(0, -padding) : dataBase64;
  if (/[^A-Za-z0-9+/]/.test(body)) throw invalid('The file did not arrive correctly. Try again.');
  return { mediaType, dataBase64 };
}

// One line of text, 1 to 200 characters. These end up inside a prompt or a search.
function checkText(value, what) {
  const s = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!s) throw invalid(`${what} is missing.`);
  if (s.length > MAX_TEXT) throw invalid(`${what} is too long (over ${MAX_TEXT} characters).`);
  return s;
}

function checkOffice(office) {
  if (office == null) return 'Ipoh, Perak';
  const { lat, lng, label } = office;
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    throw invalid('The office location is not valid.');
  }
  return `${checkText(label, 'The office name')} (${lat}, ${lng})`;
}

// ---- Upstream calls ----
function requireKey(env, name) {
  const key = env[name];
  if (!key) {
    console.error(`${name} is missing in functions/.env`);
    throw new HttpsError('failed-precondition', 'This feature is not set up on the server yet. Contact admin.');
  }
  return key;
}

// POST JSON and read the JSON answer. The time limit covers the answer's body as well.
async function postJson(fetchFn, url, headers, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const { hostname } = new URL(url);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text) || {}; } catch (e) { /* an error page, handled by status below */ }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    if (controller.signal.aborted) {
      console.error(`${hostname}: no answer within ${timeoutMs} ms`);
      throw new HttpsError('deadline-exceeded', 'This took too long. Try again, or use a smaller file.');
    }
    console.error(`${hostname}: request failed`, (e && e.name) || 'unknown');
    throw new HttpsError('unavailable', 'The service could not be reached. Try again.');
  } finally {
    clearTimeout(timer);
  }
}

function upstreamError(service, { status, data }, badRequestMessage) {
  const error = data.error || {};
  console.error(`${service}: HTTP ${status}`, error.type || error.status || 'unknown');
  if (status === 401 || status === 403 || /API key/i.test(error.message || '')) {
    return new HttpsError('failed-precondition', `${service} refused the server's key. Contact admin.`);
  }
  if (/credit balance/i.test(error.message || '')) {
    return new HttpsError('failed-precondition', `The ${service} account is out of credit. Contact admin.`);
  }
  if (status === 400 || status === 413) return invalid(badRequestMessage);
  return new HttpsError('unavailable', `${service} is busy or not available. Try again in a minute.`);
}

async function askClaude(ctx, { model, maxTokens, content, timeoutMs, badRequestMessage }) {
  const answer = await postJson(ctx.fetchFn, ANTHROPIC_URL,
    { 'x-api-key': ctx.key, 'anthropic-version': '2023-06-01' },
    { model, max_tokens: maxTokens, messages: [{ role: 'user', content }] },
    ctx.timeoutMs || timeoutMs);
  if (!answer.ok) throw upstreamError('Claude', answer, badRequestMessage || 'Claude could not process this request.');
  const blocks = Array.isArray(answer.data.content) ? answer.data.content : [];
  return {
    text: blocks.filter(b => b && b.type === 'text').map(b => b.text).join('').trim(),
    stopReason: answer.data.stop_reason,
  };
}

const fileBlock = ({ mediaType, dataBase64 }) => ({
  type: mediaType === PDF ? 'document' : 'image',
  source: { type: 'base64', media_type: mediaType, data: dataBase64 },
});
const UNREADABLE = 'Claude could not open this file. Try a smaller or clearer one. PDFs must not have a password.';

// ---- Clean up what Claude returned ----
function parseJsonPart(text, pattern, message) {
  const match = text.match(pattern);
  try {
    if (match) return JSON.parse(match[0]);
  } catch (e) { /* reported below */ }
  throw new HttpsError('internal', message);
}
function cleanText(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const s = String(value).trim();
  return !s || /^(null|n\/a)$/i.test(s) ? null : s.slice(0, max);
}
// Same rules as parseCostAmount in index.html
function parseAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  if (typeof value !== 'string') return null;
  const s = value.replace(/rm|myr|[$,\s]/gi, '');
  return /^-?\d+(\.\d+)?$/.test(s) ? Math.round(parseFloat(s) * 100) / 100 : null;
}
function positiveAmount(value) {
  const n = parseAmount(value);
  return n !== null && n > 0 ? n : null;
}
// Same rule as isCostTotalLabel in index.html
const isTotalLabel = s =>
  /^(grand\s*total|sub\s*-?\s*total|subtotal|total|jumlah(\s+besar|\s+keseluruhan)?|net(t)?\s*total|amount\s*due|balance\s*due|rounding(\s*off)?)\s*[:.-]?\s*$/i.test(s);

// Any date style seen on invoices -> YYYY-MM-DD, or null. Numeric dates are day first.
function parseInvoiceDate(raw) {
  const s = cleanText(raw, 40);
  if (!s) return null;
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const month = name => MONTHS[name.slice(0, 3).toLowerCase()];
  const iso = (y, m, d) => {
    const date = new Date(Date.UTC(+y, m - 1, +d));
    const ok = m && +y >= 2000 && +y <= 2100 && date.getUTCMonth() === m - 1 && date.getUTCDate() === +d;
    return ok ? date.toISOString().slice(0, 10) : null;
  };
  let p;
  if ((p = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/))) return iso(p[1], +p[2], p[3]);
  if ((p = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) return iso(p[3], +p[2], p[1]);
  if ((p = s.match(/(\d{1,2})[\s/-]+([A-Za-z]{3,9})[\s/,-]+(\d{4})/))) return iso(p[3], month(p[2]), p[1]);
  if ((p = s.match(/([A-Za-z]{3,9})[\s/-]+(\d{1,2})[\s,]+(\d{4})/))) return iso(p[3], month(p[1]), p[2]);
  return null;
}

// ---- Handlers ----
// deps is only passed by the tests: { db, fetchFn, env, now, timeoutMs }
function context(deps = {}) {
  return {
    db: deps.db || getDatabase(),
    fetchFn: deps.fetchFn || fetch,
    env: deps.env || process.env,
    now: deps.now || Date.now(),
    timeoutMs: deps.timeoutMs,
  };
}
const dataOf = request => (request.data && typeof request.data === 'object' ? request.data : {});

async function scanInvoice(request, deps) {
  const ctx = context(deps);
  const uid = await requireStaff(request, ctx.db, EDIT_ROLES);
  const data = dataOf(request);
  if (data.mode !== 'invoice' && data.mode !== 'notes') throw invalid('Unknown scan mode.');
  const file = checkFile(data, INVOICE_TYPES);
  ctx.key = requireKey(ctx.env, 'ANTHROPIC_API_KEY');
  await takeSlot(ctx.db, uid, 'claude', ctx.now);

  const full = data.mode === 'invoice';
  const { text } = await askClaude(ctx, {
    model: full ? SONNET : HAIKU,
    maxTokens: full ? 1024 : 512,
    content: [fileBlock(file), { type: 'text', text: full ? INVOICE_PROMPT : NOTES_PROMPT }],
    timeoutMs: SCAN_TIMEOUT_MS,
    badRequestMessage: UNREADABLE,
  });
  const found = parseJsonPart(text, /\{[\s\S]*\}/, 'AI returned an unexpected response. Try a clearer photo.');
  const notes = cleanText(found.notes, 2000);
  if (!full) return { notes };
  return {
    invoiceNo: cleanText(found.invoiceNo, 100),
    invoiceDate: parseInvoiceDate(found.invoiceDate),
    customerName: cleanText(found.customerName, 200),
    amount: positiveAmount(found.amount),
    poNumber: cleanText(found.poNumber, 100),
    term: cleanText(found.term, 50),
    notes,
  };
}

async function scanCostPdf(request, deps) {
  const ctx = context(deps);
  const uid = await requireStaff(request, ctx.db, COST_ROLES);
  const file = checkFile(dataOf(request), [PDF]);
  ctx.key = requireKey(ctx.env, 'ANTHROPIC_API_KEY');
  await takeSlot(ctx.db, uid, 'claude', ctx.now);

  const { text, stopReason } = await askClaude(ctx, {
    model: SONNET,
    maxTokens: 4096,
    content: [fileBlock(file), { type: 'text', text: COST_PROMPT }],
    timeoutMs: SCAN_TIMEOUT_MS,
    badRequestMessage: UNREADABLE,
  });
  if (stopReason === 'max_tokens') {
    throw new HttpsError('out-of-range', 'This PDF has too many lines to read in one pass. Split it and import again.');
  }
  const rows = parseJsonPart(text, /\[[\s\S]*\]/, 'Claude did not return a list of cost items.');
  const items = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const description = (cleanText(row.description, 500) || '').replace(/\s+/g, ' ');
    const amount = positiveAmount(row.amount);
    if (description && amount !== null && !isTotalLabel(description)) items.push({ description, amount });
  }
  return { items };
}

async function searchPlaces(ctx, uid, data) {
  const textQuery = checkText(data.textQuery, 'The search text');
  const wanted = Number.isFinite(data.maxResultCount) ? Math.trunc(data.maxResultCount) : 6;
  const maxResultCount = Math.min(10, Math.max(1, wanted));
  const key = requireKey(ctx.env, 'GOOGLE_MAPS_API_KEY');
  await takeSlot(ctx.db, uid, 'places', ctx.now);

  const answer = await postJson(ctx.fetchFn, PLACES_URL,
    { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location' },
    { textQuery, regionCode: 'MY', maxResultCount },
    ctx.timeoutMs || PLACES_TIMEOUT_MS);
  if (!answer.ok) throw upstreamError('Google Places', answer, 'Google Places could not process this search.');
  const places = Array.isArray(answer.data.places) ? answer.data.places : [];
  return {
    results: places
      .filter(p => p && p.location && Number.isFinite(p.location.latitude) && Number.isFinite(p.location.longitude))
      .map(p => ({
        lat: p.location.latitude,
        lon: p.location.longitude,
        display_name: ((p.displayName && p.displayName.text) || '') + (p.formattedAddress ? ' · ' + p.formattedAddress : ''),
      })),
  };
}

// -> { city: 'Ipoh, Perak' }, or { city: null } when Claude does not know the company
async function aiCity(ctx, uid, data) {
  const companyName = checkText(data.companyName, 'The company name');
  ctx.key = requireKey(ctx.env, 'ANTHROPIC_API_KEY');
  await takeSlot(ctx.db, uid, 'claude', ctx.now);
  const { text } = await askClaude(ctx, {
    model: HAIKU,
    maxTokens: 20,
    content: `Malaysian company: "${companyName}". What city/town in Malaysia? Reply ONLY city and state e.g. "Ipoh, Perak". If unknown: UNKNOWN`,
    timeoutMs: AI_LOOKUP_TIMEOUT_MS,
  });
  const city = cleanText(text.replace(/^["']|["']$/g, ''), 100);
  return { city: !city || /unknown/i.test(city) ? null : city };
}

// -> { km: 123 } for office -> stops -> office, or { km: null } when there is no usable number
async function aiRoute(ctx, uid, data) {
  if (!Array.isArray(data.stops) || !data.stops.length) throw invalid('The trip has no stops.');
  if (data.stops.length > MAX_STOPS) throw invalid(`Too many stops (over ${MAX_STOPS}).`);
  const stops = data.stops.map(s => checkText(s, 'A stop name'));
  const office = checkOffice(data.office);
  ctx.key = requireKey(ctx.env, 'ANTHROPIC_API_KEY');
  await takeSlot(ctx.db, uid, 'claude', ctx.now);
  const { text } = await askClaude(ctx, {
    model: HAIKU,
    maxTokens: 80,
    content: `Estimate total driving distance in km for this road route in Malaysia: ${[office, ...stops, office].join(' → ')}. Reply with ONLY a number (the total km, no text).`,
    timeoutMs: AI_LOOKUP_TIMEOUT_MS,
  });
  const number = text.match(/\d[\d,]*(\.\d+)?/);
  const km = number ? parseFloat(number[0].replace(/,/g, '')) : NaN;
  return { km: km > 0 ? km : null };
}

const LOOKUPS = new Map([['places', searchPlaces], ['aiCity', aiCity], ['aiRoute', aiRoute]]);

async function routeLookup(request, deps) {
  const ctx = context(deps);
  const uid = await requireStaff(request, ctx.db, COST_ROLES);
  const data = dataOf(request);
  const lookup = LOOKUPS.get(data.mode);
  if (!lookup) throw invalid('Unknown lookup mode.');
  return lookup(ctx, uid, data);
}

const OPTIONS = { region: 'asia-southeast1', timeoutSeconds: 60, maxInstances: 5 };
// A 10 MB file is held several times over while it is passed on, so few at once per instance.
const FILE_OPTIONS = { ...OPTIONS, memory: '512MiB', concurrency: 4 };

exports.scanInvoice = onCall(FILE_OPTIONS, request => scanInvoice(request));
exports.scanCostPdf = onCall(FILE_OPTIONS, request => scanCostPdf(request));
exports.routeLookup = onCall({ ...OPTIONS, memory: '256MiB' }, request => routeLookup(request));

// For the tests only. Not enumerable, so index.js does not export it as a function to deploy.
Object.defineProperty(exports, '_handlers', { value: { scanInvoice, scanCostPdf, routeLookup } });
