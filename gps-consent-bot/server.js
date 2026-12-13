import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';
import dns from 'node:dns';

// Railway outbound IPv6 is enabled; prefer Telegram's AAAA route when available.
dns.setDefaultResultOrder('ipv6first');

const { Pool } = pg;
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'geolocation=(self)' });
  next();
});
app.use(express.json({ limit: '10kb' }));
app.use(express.static(new URL('./public', import.meta.url).pathname, { index: false, dotfiles: 'deny' }));

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID;
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL;
const LINK_TTL_MINUTES = Math.min(Math.max(Number(process.env.LINK_TTL_MINUTES || 30), 5), 1440);

if (!BOT_TOKEN || !ADMIN_TELEGRAM_ID || !DATABASE_URL || !BASE_URL) {
  console.error('Missing required env vars: BOT_TOKEN, ADMIN_TELEGRAM_ID, DATABASE_URL, BASE_URL');
  process.exit(1);
}
if (!/^https:\/\//i.test(BASE_URL)) {
  console.error('BASE_URL must use HTTPS');
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL, ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false } });
const api = `https://api.telegram.org/bot${BOT_TOKEN}`;
const hashToken = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function telegram(method, payload = {}) {
  // Use Node's native HTTPS client for explicit socket, TLS, status and body diagnostics.
  const { request } = await import('node:https');
  const body = JSON.stringify(payload);
  const timeoutMs = method === 'getUpdates' ? 40000 : 20000;
  return await new Promise((resolve, reject) => {
    const useGet = Object.keys(payload).length === 0;
    const req = request(`${api}/${method}`, {
      method: useGet ? 'GET' : 'POST',
      family: 4,
      headers: { ...(useGet ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }), 'connection': 'close' },
      timeout: timeoutMs
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => {
        let data;
        try { data = JSON.parse(raw); }
        catch { reject(new Error(`Telegram ${method} returned HTTP ${response.statusCode} with non-JSON body`)); return; }
        if (response.statusCode < 200 || response.statusCode >= 300 || !data.ok) {
          reject(new Error(`Telegram ${method} HTTP ${response.statusCode}: ${data.description || data.error || 'Unknown Telegram API error'}; body=${raw.slice(0, 300)}; server=${response.headers.server || 'unknown'}`));
          return;
        }
        resolve(data.result);
      });
      response.on('error', error => reject(new Error(`Telegram ${method} response error: ${error.code || error.message}`)));
    });
    req.on('socket', socket => {
      socket.on('secureConnect', () => console.log(`Telegram ${method}: TLS connected via IPv${socket.remoteFamily === 'IPv6' ? '6' : '4'}`));
    });
    req.on('timeout', () => req.destroy(new Error('HTTPS request timed out')));
    req.on('error', error => reject(new Error(`Telegram ${method} HTTPS error: ${error.code || error.message}`)));
    req.end(useGet ? undefined : body);
  });
}

await pool.query(`CREATE TABLE IF NOT EXISTS location_requests (
  token_hash TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  accuracy_m DOUBLE PRECISION
)`);

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/api/request/:token', async (req, res) => {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(req.params.token)) return res.status(404).json({ error: 'Invalid link.' });
  res.set('Cache-Control', 'no-store');
  try {
    const result = await pool.query('SELECT expires_at, used_at FROM location_requests WHERE token_hash = $1', [hashToken(req.params.token)]);
    if (!result.rowCount) return res.status(404).json({ error: 'Invalid link.' });
    const row = result.rows[0];
    if (row.used_at) return res.status(410).json({ error: 'This link has already been used.' });
    if (new Date(row.expires_at) <= new Date()) return res.status(410).json({ error: 'This link has expired.' });
    return res.json({ valid: true, expiresAt: row.expires_at });
  } catch (error) { console.error(error.message); res.status(500).json({ error: 'Server error.' }); }
});

app.post('/api/share/:token', async (req, res) => {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(req.params.token)) return res.status(404).json({ error: 'Invalid link.' });
  res.set('Cache-Control', 'no-store');
  const { latitude, longitude, accuracy } = req.body || {};
  if (![latitude, longitude, accuracy].every(Number.isFinite) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || accuracy < 0 || accuracy > 100000) {
    return res.status(400).json({ error: 'Invalid location data.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE location_requests SET used_at = NOW(), latitude = $2, longitude = $3, accuracy_m = $4
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW() RETURNING created_at`,
      [hashToken(req.params.token), latitude, longitude, accuracy]
    );
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'This link is invalid, expired, or already used.' });
    }
    await client.query('COMMIT');
    const mapUrl = `https://www.google.com/maps?q=${encodeURIComponent(`${latitude},${longitude}`)}`;
    const message = `A user voluntarily shared a one-time location.\nLatitude: ${latitude}\nLongitude: ${longitude}\nAccuracy: about ${Math.round(accuracy)} m\nReceived: ${new Date().toISOString()}\nMap: ${mapUrl}`;
    try { await telegram('sendMessage', { chat_id: ADMIN_TELEGRAM_ID, text: message, disable_web_page_preview: true }); }
    catch (notifyError) { console.error('Location saved, but Telegram notification failed:', notifyError.message); }
    return res.json({ ok: true });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error(error.message); return res.status(500).json({ error: 'Could not save location.' });
  } finally { client.release(); }
});

async function handleUpdate(update) {
  const msg = update.message;
  if (!msg?.text || !msg.chat?.id) return;
  const chatId = String(msg.chat.id);
  const text = msg.text.trim();
  if (text === '/start' || text === '/help') {
    await telegram('sendMessage', { chat_id: chatId, text: 'GPS Consent Bot\n\n/newlink — gumawa ng one-time consent link\n/myid — ipakita ang Telegram ID mo\n/help — tulong\n\nAng lokasyon ay makukuha lamang kapag kusang pumayag ang recipient at pinayagan niya ang GPS permission.' });
    return;
  }
  if (text === '/myid') {
    await telegram('sendMessage', { chat_id: chatId, text: `Your Telegram ID: ${chatId}\nIlagay ito bilang ADMIN_TELEGRAM_ID sa Railway variables.` });
    return;
  }
  if (text === '/newlink') {
    if (chatId !== String(ADMIN_TELEGRAM_ID)) {
      await telegram('sendMessage', { chat_id: chatId, text: 'Hindi ka authorized gumawa ng location links.' }); return;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO location_requests(token_hash, expires_at) VALUES($1, NOW() + ($2 * INTERVAL \'1 minute\'))', [hashToken(token), LINK_TTL_MINUTES]);
    await telegram('sendMessage', { chat_id: chatId, text: `One-time consent link (expires in ${LINK_TTL_MINUTES} minutes):\n${BASE_URL}/share/${token}\n\nIsang successful share lang ang puwede sa link na ito.`, disable_web_page_preview: true });
    return;
  }
  await telegram('sendMessage', { chat_id: chatId, text: 'Unknown command. Gamitin ang /help.' });
}

async function diagnoseTelegram() {
  try {
    const me = await telegram('getMe');
    console.log(`Telegram authentication OK; bot username: @${me.username || 'unknown'}`);
    const webhook = await telegram('getWebhookInfo');
    const configured = Boolean(webhook.url);
    console.log(`Telegram webhook configured: ${configured}${configured ? ' (polling may conflict)' : ''}`);
    if (configured) console.error('Action required: remove the existing webhook in BotFather or explicitly switch this app to webhook mode before polling.');
    return true;
  } catch (error) {
    console.error('Telegram startup diagnostic failed:', error.message);
    return false;
  }
}

let offset = 0;
async function pollTelegram() {
  let retryDelay = 3000;
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
      retryDelay = 3000;
      for (const update of updates) {
        offset = update.update_id + 1;
        try { await handleUpdate(update); } catch (error) { console.error('Update handler:', error.message); }
      }
    } catch (error) {
      console.error('Telegram polling:', error.message);
      await new Promise(resolve => setTimeout(resolve, retryDelay));
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  }
}

app.get('/share/:token', (_req, res) => res.sendFile(new URL('./public/share.html', import.meta.url).pathname));
// Delete precise coordinates 24 hours after sharing.
setInterval(() => pool.query("UPDATE location_requests SET latitude = NULL, longitude = NULL, accuracy_m = NULL WHERE used_at < NOW() - INTERVAL '24 hours'").catch(e => console.error('Retention cleanup:', e.message)), 60 * 60 * 1000).unref();
app.listen(PORT, '0.0.0.0', () => console.log(`GPS consent app listening on ${PORT}`));
await diagnoseTelegram();
pollTelegram();