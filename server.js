const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
if (!globalThis.WebSocket) globalThis.WebSocket = WebSocket;

const { createClient } = require('@supabase/supabase-js');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  BufferJSON,
  Browsers,
  proto
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://prlqlaailpguduvoogtq.supabase.co').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const AUTH_DIR = path.join(__dirname, 'auth_info');

const sbAdmin = SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { transport: WebSocket }
    })
  : null;

const otpStore = new Map();
let sock = null;
let isConnected = false;
let isStarting = false;
let botPhone = null;
let latestQrDataUrl = null;
let lastStatusText = 'Starting WhatsApp engine...';
let clearAuthFn = async () => {};
let reconnectTimer = null;

function normalizePKPhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '92' + digits.slice(1);
  if (digits.length === 10 && !digits.startsWith('92')) digits = '92' + digits;
  return digits;
}

async function useSupabaseAuthState() {
  const cache = new Map();

  // Fix 1: Load ALL rows in pages of 1000 (prevents truncated keys & Bad MAC)
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data: rows, error } = await sbAdmin
      .from('wa_auth_state')
      .select('key, value')
      .range(from, from + pageSize - 1);

    if (error) throw new Error('Supabase wa_auth_state error: ' + error.message);
    if (!rows || rows.length === 0) break;

    for (const row of rows) {
      try {
        cache.set(row.key, JSON.parse(row.value, BufferJSON.reviver));
      } catch (_) {}
    }
    if (rows.length < pageSize) break;
    from += pageSize;
  }

  const creds = cache.get('creds') || initAuthCreds();

  const writeKeys = async (entries) => {
    const upserts = [];
    const deletes = [];
    for (const [k, v] of entries) {
      if (v === null || v === undefined) {
        cache.delete(k);
        deletes.push(k);
      } else {
        cache.set(k, v);
        upserts.push({
          key: k,
          value: JSON.stringify(v, BufferJSON.replacer),
          updated_at: new Date().toISOString()
        });
      }
    }
    if (upserts.length) {
      const { error } = await sbAdmin.from('wa_auth_state').upsert(upserts, { onConflict: 'key' });
      if (error) console.error('Supabase upsert error:', error.message);
    }
    if (deletes.length) {
      const { error } = await sbAdmin.from('wa_auth_state').delete().in('key', deletes);
      if (error) console.error('Supabase delete error:', error.message);
    }
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            let val = cache.get(`${type}-${id}`);
            if (val !== undefined) {
              if (type === 'app-state-sync-key' && val) {
                val = proto.Message.AppStateSyncKeyData.fromObject(val);
              }
              out[id] = val;
            }
          }
          return out;
        },
        set: async (data) => {
          const batch = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              batch.push([`${category}-${id}`, data[category][id]]);
            }
          }
          if (batch.length) await writeKeys(batch);
        }
      }
    },
    saveCreds: async () => writeKeys([['creds', creds]]),
    clearAll: async () => {
      cache.clear();
      await sbAdmin.from('wa_auth_state').delete().neq('key', '');
    }
  };
}

async function loadAuthState() {
  if (sbAdmin) {
    try {
      const supaAuth = await useSupabaseAuthState();
      clearAuthFn = supaAuth.clearAll;
      return supaAuth;
    } catch (e) {
      console.error('Falling back to local auth:', e.message);
    }
  }
  const fileAuth = await useMultiFileAuthState(AUTH_DIR);
  clearAuthFn = async () => {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  };
  return fileAuth;
}

function cleanupSocket() {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners();
    sock.end(undefined);
  } catch (_) {}
  sock = null;
}

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;
  clearTimeout(reconnectTimer);
  cleanupSocket();

  try {
    const { state, saveCreds } = await loadAuthState();
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      // Fix 2: Ignore groups, status broadcasts & newsletters (stops Bad MAC spam)
      shouldIgnoreJid: (jid) =>
        !jid ||
        jid.endsWith('@g.us') ||
        jid === 'status@broadcast' ||
        jid.endsWith('@newsletter'),
      getMessage: async () => undefined
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        isConnected = false;
        lastStatusText = 'Waiting for Pairing Code or QR Scan';
        try {
          latestQrDataUrl = await QRCode.toDataURL(qr);
        } catch (_) {}
      }

      if (connection === 'open') {
        isConnected = true;
        latestQrDataUrl = null;
        botPhone = sock.user?.id ? sock.user.id.split(':')[0] : 'Connected';
        lastStatusText = `Connected (${botPhone})`;
        console.log('WhatsApp Connected:', botPhone);
      }

      if (connection === 'close') {
        isConnected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log('WhatsApp Closed. Code:', code);

        if (code === DisconnectReason.loggedOut) {
          lastStatusText = 'Logged out. Clearing old session...';
          await clearAuthFn();
          reconnectTimer = setTimeout(startWhatsApp, 2500);
        } else {
          lastStatusText = 'Reconnecting to WhatsApp...';
          reconnectTimer = setTimeout(startWhatsApp, 4000);
        }
      }
    });
  } catch (err) {
    console.error('WhatsApp Init Error:', err.message);
    lastStatusText = 'Init Error: ' + err.message;
    reconnectTimer = setTimeout(startWhatsApp, 5000);
  } finally {
    isStarting = false;
  }
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    connected: isConnected,
    botPhone,
    persistentSession: Boolean(sbAdmin),
    status: lastStatusText,
    uptime: Math.floor(process.uptime())
  });
});

app.get('/qr-status', (_req, res) => {
  res.json({
    connected: isConnected,
    botPhone,
    persistentSession: Boolean(sbAdmin),
    status: lastStatusText,
    qr: latestQrDataUrl
  });
});

app.post('/pair', async (req, res) => {
  try {
    if (isConnected) {
      return res.json({ ok: false, error: 'WhatsApp pehle se connected hai.' });
    }
    if (!sock) {
      return res.status(503).json({ ok: false, error: 'Engine start ho raha hai, 3 second baad try karein.' });
    }
    const digits = normalizePKPhone(req.body?.phone);
    if (digits.length < 11) {
      return res.status(400).json({ ok: false, error: 'Valid WhatsApp number daalein (e.g. 03001234567).' });
    }
    const rawCode = await sock.requestPairingCode(digits);
    const formatted = rawCode.match(/.{1,4}/g)?.join('-') || rawCode;
    res.json({ ok: true, code: formatted, phone: digits });
  } catch (err) {
    console.error('Pair error:', err.message);
    res.status(500).json({ ok: false, error: err.message || 'Pairing code generate nahi hua. Reset kar ke try karein.' });
  }
});

app.post('/reset', async (_req, res) => {
  try {
    isConnected = false;
    latestQrDataUrl = null;
    clearTimeout(reconnectTimer);
    cleanupSocket();
    await clearAuthFn();
    startWhatsApp();
    res.json({ ok: true, message: 'Session reset ho gaya. 3 second mein naya code lein.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/send-otp', async (req, res) => {
  try {
    const phone = normalizePKPhone(req.body?.phone);
    if (phone.length < 11) {
      return res.status(400).json({ ok: false, error: 'Valid WhatsApp number daalein (e.g. 03001234567).' });
    }
    if (!isConnected || !sock) {
      return res.status(503).json({
        ok: false,
        error: 'WhatsApp Bot abhi connect nahi hai. /qr page par Pairing Code ya QR se link karein.'
      });
    }

    const jidCheck = await sock.onWhatsApp(`${phone}@s.whatsapp.net`).catch(() => []);
    const targetJid = jidCheck?.[0]?.jid || `${phone}@s.whatsapp.net`;
    if (jidCheck?.length && jidCheck[0].exists === false) {
      return res.status(400).json({ ok: false, error: 'Is number par WhatsApp account maujood nahi hai.' });
    }

    const otp = String(Math.floor(100000 + Math.random() * 900000));
    otpStore.set(phone, { otp, expiresAt: Date.now() + 5 * 60 * 1000 });

    const text = `*TradeCrate Verification*\n\nAapka 6-digit OTP code hai: *${otp}*\n\nYeh code 5 minute tak valid hai. Kisi ke saath share na karein.`;
    await sock.sendMessage(targetJid, { text });

    res.json({ ok: true, message: 'Aapke WhatsApp par 6-digit OTP bhej diya gaya hai.' });
  } catch (err) {
    console.error('Send OTP error:', err);
    res.status(500).json({ ok: false, error: 'OTP bhejne mein masla aaya: ' + (err.message || 'Retry') });
  }
});

app.post('/verify-otp', (req, res) => {
  const phone = normalizePKPhone(req.body?.phone);
  const otp = String(req.body?.otp || '').trim();
  const record = otpStore.get(phone);

  if (!record) {
    return res.status(400).json({ ok: false, error: 'OTP expire ho gaya hai ya bheja nahi gaya.' });
  }
  if (Date.now() > record.expiresAt) {
    otpStore.delete(phone);
    return res.status(400).json({ ok: false, error: 'OTP ka waqt khatam ho gaya. Dobara mangwayein.' });
  }
  if (record.otp !== otp) {
    return res.status(400).json({ ok: false, error: 'Ghalat OTP code. Dobara check karein.' });
  }

  otpStore.delete(phone);
  res.json({ ok: true, message: 'OTP verified.' });
});

const dashboardHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>TradeCrate WhatsApp Bot Link</title>
  <style>
    body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:#0b1120; color:#f8fafc; display:flex; justify-content:center; padding:20px; }
    .card { width:100%; max-width:420px; background:#11192c; border:1px solid rgba(255,255,255,0.1); border-radius:22px; padding:22px; box-shadow:0 20px 50px rgba(0,0,0,0.45); }
    h2 { margin:0 0 6px; font-size:20px; }
    .sub { color:#94a3b8; font-size:13px; margin:0 0 16px; }
    .pill { display:inline-block; padding:6px 12px; border-radius:999px; font-size:12px; font-weight:700; margin-bottom:14px; }
    .ok { background:rgba(16,185,129,0.18); color:#34d399; }
    .wait { background:rgba(249,115,22,0.18); color:#fb923c; }
    .box { background:#0d1526; border:1px solid rgba(255,255,255,0.08); border-radius:16px; padding:14px; margin-bottom:14px; }
    input { width:100%; box-sizing:border-box; height:42px; border-radius:12px; border:1px solid rgba(255,255,255,0.15); background:#172136; color:#fff; padding:0 12px; font-size:14px; margin:8px 0 10px; }
    button { width:100%; height:42px; border:0; border-radius:12px; font-weight:800; font-size:13px; cursor:pointer; background:linear-gradient(135deg,#ff5f00,#facc15); color:#0f172a; }
    .btn-red { background:rgba(244,63,94,0.18); color:#fb7185; margin-top:8px; }
    .code { font-size:28px; font-weight:900; letter-spacing:4px; text-align:center; color:#facc15; padding:12px; background:#172136; border-radius:12px; margin-top:10px; }
    img { width:220px; height:220px; border-radius:14px; background:#fff; padding:8px; display:block; margin:10px auto 0; }
  </style>
</head>
<body>
  <div class="card">
    <h2>TradeCrate WhatsApp OTP</h2>
    <p class="sub">Lightweight Baileys Server (Pairing Code + QR)</p>
    <div id="statusPill" class="pill wait">Checking status...</div>
    <div id="storageInfo" class="sub" style="font-size:11px;"></div>

    <div id="pairSection" class="box">
      <strong>Option 1: 8-Digit Pairing Code (Best)</strong>
      <p class="sub" style="margin:4px 0 6px;font-size:12px;">WhatsApp -> Linked Devices -> Link with phone number instead</p>
      <input id="botPhoneInput" type="tel" placeholder="Bot WhatsApp No. e.g. 03001234567" />
      <button onclick="getPairCode()">Get 8-Digit Pairing Code</button>
      <div id="pairResult"></div>
    </div>

    <div id="qrSection" class="box" style="text-align:center;">
      <strong>Option 2: Scan QR Code</strong>
      <div id="qrWrap"><p class="sub" style="margin-top:8px;">Waiting for QR...</p></div>
    </div>

    <button class="btn-red" onclick="resetBot()">Reset Session / Link New Number</button>
  </div>

  <script>
    async function poll() {
      try {
        const r = await fetch('/qr-status');
        const d = await r.json();
        const pill = document.getElementById('statusPill');
        pill.textContent = d.status;
        pill.className = 'pill ' + (d.connected ? 'ok' : 'wait');
        document.getElementById('storageInfo').textContent = d.persistentSession
          ? 'Supabase Session Active (Restart par logout nahi hoga)'
          : 'Warning: Render par SUPABASE_SERVICE_ROLE_KEY add karein';
        document.getElementById('pairSection').style.display = d.connected ? 'none' : 'block';
        document.getElementById('qrSection').style.display = d.connected ? 'none' : 'block';
        if (d.qr) {
          document.getElementById('qrWrap').innerHTML = '<img src="' + d.qr + '" alt="QR" />';
        }
      } catch (_) {}
    }
    async function getPairCode() {
      const phone = document.getElementById('botPhoneInput').value.trim();
      const box = document.getElementById('pairResult');
      box.innerHTML = '<p class="sub" style="margin-top:8px;">Generating code...</p>';
      const r = await fetch('/pair', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ phone }) });
      const d = await r.json();
      if (d.ok) {
        box.innerHTML = '<div class="code">' + d.code + '</div><p class="sub" style="text-align:center;margin:8px 0 0;">Yeh code phone ke WhatsApp mein daalein</p>';
      } else {
        box.innerHTML = '<p style="color:#fb7185;font-size:12px;margin-top:8px;">' + d.error + '</p>';
      }
    }
    async function resetBot() {
      if (!confirm('Purana session clear kar ke naya link banayein?')) return;
      await fetch('/reset', { method:'POST' });
      document.getElementById('pairResult').innerHTML = '';
      setTimeout(poll, 2000);
    }
    poll();
    setInterval(poll, 3500);
  </script>
</body>
</html>`;

app.get('/', (_req, res) => res.send(dashboardHtml));
app.get('/qr', (_req, res) => res.send(dashboardHtml));

app.listen(PORT, () => {
  console.log('TradeCrate OTP Server running on port', PORT);
  startWhatsApp();
});
