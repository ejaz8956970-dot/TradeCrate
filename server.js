require('dotenv').config();
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const app = express();
app.use(cors());
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME || 'tradecrate_verify_bot';
const PORT = process.env.PORT || 4000;
const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

const otpByPhone = new Map();
const pendingStarts = new Map();
const phoneChatIds = new Map();

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '92' + digits.slice(1);
  if (!digits.startsWith('92')) digits = '92' + digits;
  return digits;
}

// =========================================================================
// 1. FREE WHATSAPP CLIENT (FOR USERS / CUSTOMERS)
// =========================================================================
let waReady = false;
let latestQr = null;

const winChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const puppeteerCfg = {
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run'
  ]
};
if (process.platform === 'win32' && fs.existsSync(winChrome)) {
  puppeteerCfg.executablePath = winChrome;
} else {
  try {
    const puppeteer = require('puppeteer');
    puppeteerCfg.executablePath = puppeteer.executablePath();
  } catch (e) {}
}

const waClient = new Client({
  authStrategy: new LocalAuth({ dataPath: './wa-session' }),
  puppeteer: puppeteerCfg
});

waClient.on('qr', (qr) => {
  latestQr = qr;
  console.log('\n📱 WhatsApp QR Code scan karein (Linked Devices se):');
  qrcode.generate(qr, { small: true });
});

waClient.on('ready', () => {
  latestQr = null;
  waReady = true;
  console.log('✅ WhatsApp OTP Bot Ready hai! Ab customers ko WhatsApp par OTP jayega.');
});

waClient.on('disconnected', (reason) => {
  waReady = false;
  console.log('⚠️ WhatsApp disconnect ho gaya:', reason);
});

waClient.initialize();

// =========================================================================
// 2. TELEGRAM HELPER (STRICTLY FOR ADMIN)
// =========================================================================
async function sendTelegramMessage(chatId, text) {
  const resp = await fetch(`${TG_API}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'Markdown'
    })
  });
  return resp.json();
}

// =========================================================================
// 3. HEALTH, QR SCAN & SEND OTP ROUTES
// =========================================================================
app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'TradeCrate OTP Server', waReady });
});

app.get('/qr', (_req, res) => {
  if (waReady) {
    return res.send('<html><body style="font-family:sans-serif;background:#0f172a;color:#34d399;display:flex;height:100vh;align-items:center;justify-content:center;"><h2>WhatsApp Bot Already Connected!</h2></body></html>');
  }
  if (!latestQr) {
    return res.send('<html><head><meta http-equiv="refresh" content="3"></head><body style="font-family:sans-serif;background:#0f172a;color:#fbbf24;display:flex;height:100vh;align-items:center;justify-content:center;"><h3>Generating WhatsApp QR... Page auto-refreshes every 3s.</h3></body></html>');
  }
  const qrImg = 'https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=' + encodeURIComponent(latestQr);
  res.send(`<html><head><meta http-equiv="refresh" content="15"></head><body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;flex-direction:column;height:100vh;align-items:center;justify-content:center;gap:14px;"><h2>Scan TradeCrate WhatsApp QR</h2><img src="${qrImg}" style="background:#fff;padding:12px;border-radius:16px;"/><p style="color:#94a3b8;">WhatsApp &rarr; Linked Devices &rarr; Link a Device</p></body></html>`);
});

app.post('/send-otp', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const channel = req.body.channel || 'whatsapp';

    if (phone.length < 11) {
      return res.status(400).json({ ok: false, error: 'Valid mobile number daalein (e.g. 03001234567).' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    otpByPhone.set(phone, { code, expiresAt: Date.now() + 5 * 60 * 1000 });

    if (channel === 'whatsapp') {
      if (!waReady) {
        return res.status(503).json({
          ok: false,
          error: 'WhatsApp Bot abhi connect nahi hai. /qr page par QR code scan karein.'
        });
      }

      const chatId = `${phone}@c.us`;
      await waClient.sendMessage(
        chatId,
        `🔐 *TradeCrate Verification*\n\nAapka account OTP code hai: *${code}*\nYeh code 5 minute tak valid hai. Kisi ke saath share na karein.`
      );

      console.log(`📤 WhatsApp OTP bhej diya gaya: +${phone}`);
      return res.json({
        ok: true,
        directSent: true,
        message: 'Aapke WhatsApp par 6-digit OTP bhej diya gaya hai.'
      });
    }

    // Admin Flow: Telegram OTP
    const existingChatId = phoneChatIds.get(phone);
    if (existingChatId) {
      await sendTelegramMessage(
        existingChatId,
        `🛡️ *TradeCrate Admin OTP*\n\nAapka Admin OTP code hai: *${code}*\nYeh code 5 minute tak valid hai.`
      );
      return res.json({
        ok: true,
        directSent: true,
        message: 'Admin Telegram par OTP bhej diya gaya hai.'
      });
    }

    const startToken = `${phone}_${Date.now().toString(36)}`;
    pendingStarts.set(startToken, { phone, createdAt: Date.now() });
    const deepLink = `https://t.me/${BOT_USERNAME}?start=${startToken}`;

    res.json({
      ok: true,
      directSent: false,
      deepLink,
      message: 'Admin Telegram bot open kar ke Start dabayein.'
    });
  } catch (err) {
    console.log('❌ Send OTP Error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// 4. VERIFY OTP ROUTE
// =========================================================================
app.post('/verify-otp', (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const code = String(req.body.otp || '').trim();
  const record = otpByPhone.get(phone);

  if (!record) return res.status(400).json({ ok: false, error: 'OTP nahi mila. Dobara request karein.' });
  if (Date.now() > record.expiresAt) {
    otpByPhone.delete(phone);
    return res.status(400).json({ ok: false, error: 'OTP expire ho gaya hai.' });
  }
  if (record.code !== code) {
    return res.status(400).json({ ok: false, error: 'Ghalat OTP code.' });
  }

  otpByPhone.delete(phone);
  res.json({ ok: true, phone });
});

// =========================================================================
// 5. TELEGRAM POLLING (FOR ADMIN ONLY)
// =========================================================================
let offset = 0;
async function pollTelegram() {
  if (!BOT_TOKEN || BOT_TOKEN.includes('YOUR_TELEGRAM')) return;
  try {
    const resp = await fetch(`${TG_API}/getUpdates?offset=${offset + 1}&timeout=20`);
    const data = await resp.json();
    if (data.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        offset = update.update_id;
        const msg = update.message;
        if (!msg || !msg.text || !msg.chat) continue;

        const chatId = msg.chat.id;
        const text = msg.text.trim();

        if (text.startsWith('/start ')) {
          const token = text.replace('/start ', '').trim();
          const pending = pendingStarts.get(token);
          if (pending) {
            pendingStarts.delete(token);
            phoneChatIds.set(pending.phone, chatId);

            const entry = otpByPhone.get(pending.phone);
            const otpCode = entry ? entry.code : String(Math.floor(100000 + Math.random() * 900000));
            if (!entry) {
              otpByPhone.set(pending.phone, { code: otpCode, expiresAt: Date.now() + 5 * 60 * 1000 });
            }

            await sendTelegramMessage(
              chatId,
              `🛡️ *TradeCrate Admin Connected!*\n\nAapka Admin OTP code hai: *${otpCode}*`
            );
          }
        }
      }
    }
  } catch (e) {
    // Silent ignore when VPN is off so WhatsApp logs stay clean
  } finally {
    setTimeout(pollTelegram, 2000);
  }
}

app.listen(PORT, () => {
  console.log(`🚀 TradeCrate Dual OTP Server (WhatsApp + Telegram) chal raha hai: http://localhost:${PORT}`);
  pollTelegram();
});
