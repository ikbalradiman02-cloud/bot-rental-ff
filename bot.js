const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const pino = require('pino');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', express.static(UPLOAD_DIR));

// Konfigurasi Upload Media (Foto & Video)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, Date.now() + '-' + Math.round(Math.random() * 1e5) + ext);
  }
});
const upload = multer({ storage });

// Helper Baca & Tulis data.json secara real-time tanpa restart
function getData() {
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}
function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

// Helper Format Rupiah & Waktu
function formatRp(num) {
  return Number(num).toLocaleString('id-ID');
}
function formatTime(ts) {
  return new Date(ts).toLocaleString('id-ID', {
    timeZone: 'Asia/Makassar',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  }) + ' WITA';
}

// Helper Generator QRIS Dinamis (CRC16-CCITT)
function crc16(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function makeDynamicQris(staticQris, amount) {
  let s = staticQris.trim().slice(0, -8);
  s = s.replace('010211', '010212');
  const idx = s.indexOf('5802ID');
  const amtStr = String(amount);
  const tag54 = '54' + String(amtStr.length).padStart(2, '0') + amtStr;
  const payload = s.slice(0, idx) + tag54 + s.slice(idx) + '6304';
  return payload + crc16(payload);
}

// State Sesi Chat Pelanggan & Status WhatsApp
const userSessions = {};
let sock = null;
let waStatus = {
  connected: false,
  qrDataUrl: null,
  phone: null,
  message: 'Menunggu inisialisasi...'
};

// ==========================================
// INISIALISASI BOT WHATSAPP (BAILEYS)
// ==========================================
async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth_info'));
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: ['RENTAL FF IKBAL', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      waStatus.connected = false;
      waStatus.qrDataUrl = await QRCode.toDataURL(qr);
      waStatus.message = 'Silakan scan QR Code di bawah menggunakan WhatsApp!';
    }

    if (connection === 'open') {
      waStatus.connected = true;
      waStatus.qrDataUrl = null;
      waStatus.phone = sock.user?.id?.split(':')[0] || 'Terhubung';
      waStatus.message = 'Bot WhatsApp Aktif & Terhubung!';
      console.log('✅ WhatsApp Terhubung:', waStatus.phone);
    }

    if (connection === 'close') {
      waStatus.connected = false;
      waStatus.qrDataUrl = null;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      waStatus.message = shouldReconnect
        ? 'Koneksi terputus, menyambung ulang...'
        : 'Perangkat keluar (Logged Out). Klik Reset Sesi untuk scan QR baru.';
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 3000);
      }
    }
  });

  // ==========================================
  // LOGIKA BALASAN CHAT OTOMATIS
  // ==========================================
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const jid = msg.key.remoteJid;
    if (jid.endsWith('@g.us')) return; // Abaikan chat grup

    const phone = jid.split('@')[0];
    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.buttonsResponseMessage?.selectedButtonId ||
      msg.message.listResponseMessage?.singleSelectReply?.selectedRowId ||
      ''
    ).trim();

    if (!text) return;
    const upper = text.toUpperCase();
    const db = getData();

    // 1. Cek Perintah Bantuan Login
    if (upper === 'CARA LOGIN' || upper === 'GAK BISA LOGIN' || upper === 'GA BISA LOGIN') {
      await sendLoginGuide(jid, db);
      return;
    }

    // 2. Cek apakah pelanggan punya order LUNAS yang belum pilih akun
    const paidOrder = db.orders.find(o => o.phone === phone && o.status === 'LUNAS' && !o.accountCode);
    if (paidOrder) {
      const acc = db.accounts.find(a => a.code.toUpperCase() === upper);
      if (!acc) {
        await sock.sendMessage(jid, { text: 'Kode akun tidak valid. Silakan ketik kode akun yang tersedia (contoh: *P1*):' });
        return;
      }
      if (acc.status !== 'KOSONG') {
        await sock.sendMessage(jid, { text: `Maaf, akun *${acc.code}* baru saja disewa orang lain. Silakan pilih kode akun lain yang masih kosong!` });
        return;
      }

      // Kunci akun & hitung waktu habis
      const expiredAt = Date.now() + paidOrder.hours * 3600 * 1000;
      acc.status = 'DISEWA';
      acc.rentedBy = phone;
      acc.rentedUntil = expiredAt;

      paidOrder.accountCode = acc.code;
      paidOrder.expiredAt = expiredAt;
      saveData(db);

      const reply = db.messages.accountSent
        .replace('{CODE}', acc.code)
        .replace('{USER}', acc.username)
        .replace('{PASS}', acc.password)
        .replace('{EXPIRED}', formatTime(expiredAt));

      await sock.sendMessage(jid, { text: reply });
      await sendLoginGuide(jid, db);
      return;
    }

    // 3. Cek Sesi Pemilihan Paket / Metode Bayar
    const session = userSessions[phone] || { step: 'MENU' };

    if (upper === 'HALO' || upper === 'MENU' || upper === 'P' || upper === 'ASSALAMUALAIKUM' || session.step === 'MENU') {
      // Cek ketersediaan stok sebelum buka menu
      const availableAccounts = db.accounts.filter(a => a.status === 'KOSONG');
      if (availableAccounts.length === 0) {
        await sock.sendMessage(jid, { text: db.messages.outOfStock });
        return;
      }

      // Jika user langsung ketik angka paket saat di MENU
      const selectedPkg = db.packages.find(p => p.id === text);
      if (session.step === 'WAIT_PACKAGE' && selectedPkg) {
        userSessions[phone] = { step: 'WAIT_PAYMENT', pkg: selectedPkg };
        const reply = db.messages.choosePayment
          .replace('{PAKET}', selectedPkg.name)
          .replace('{HARGA}', formatRp(selectedPkg.price));
        await sock.sendMessage(jid, { text: reply });
        return;
      }

      const paketList = db.packages
        .map(p => `*${p.id}.* ${p.name} — *Rp${formatRp(p.price)}*`)
        .join('\n');

      const welcomeMsg = db.messages.welcome
        .replace('{STORE}', db.storeName)
        .replace('{PAKET_LIST}', paketList);

      userSessions[phone] = { step: 'WAIT_PACKAGE' };
      await sock.sendMessage(jid, { text: welcomeMsg });
      return;
    }

    // 4. Pelanggan Memilih Paket (1-4)
    if (session.step === 'WAIT_PACKAGE') {
      const selectedPkg = db.packages.find(p => p.id === text);
      if (!selectedPkg) {
        await sock.sendMessage(jid, { text: 'Pilihan tidak valid. Ketik angka paket (contoh: *1* atau *2*) atau ketik *HALO* untuk ulang.' });
        return;
      }
      userSessions[phone] = { step: 'WAIT_PAYMENT', pkg: selectedPkg };
      const reply = db.messages.choosePayment
        .replace('{PAKET}', selectedPkg.name)
        .replace('{HARGA}', formatRp(selectedPkg.price));
      await sock.sendMessage(jid, { text: reply });
      return;
    }

    // 5. Pelanggan Memilih Metode Pembayaran (1 DANA / 2 QRIS)
    if (session.step === 'WAIT_PAYMENT') {
      if (text !== '1' && text !== '2' && upper !== 'DANA' && upper !== 'QRIS') {
        await sock.sendMessage(jid, { text: 'Ketik *1* untuk bayar via DANA atau *2* untuk bayar via QRIS.' });
        return;
      }

      // Cek ulang stok akun
      const availableAccounts = db.accounts.filter(a => a.status === 'KOSONG');
      if (availableAccounts.length === 0) {
        delete userSessions[phone];
        await sock.sendMessage(jid, { text: db.messages.outOfStock });
        return;
      }

      // Buat Nominal Unik (contoh: 7000 -> 7013) agar tidak bentrok dengan order PENDING lain
      const usedNominals = db.orders
        .filter(o => o.status === 'MENUNGGU')
        .map(o => o.nominal);

      let uniqueNominal = session.pkg.price + Math.floor(Math.random() * 89) + 11;
      while (usedNominals.includes(uniqueNominal)) {
        uniqueNominal = session.pkg.price + Math.floor(Math.random() * 89) + 11;
      }

      const method = (text === '1' || upper === 'DANA') ? 'DANA' : 'QRIS';
      const newOrder = {
        id: 'ORD-' + Date.now().toString().slice(-6),
        phone,
        jid,
        packageName: session.pkg.name,
        hours: session.pkg.hours,
        basePrice: session.pkg.price,
        nominal: uniqueNominal,
        method,
        status: 'MENUNGGU',
        accountCode: '',
        createdAt: Date.now(),
        expiredAt: 0
      };

      // Hapus order lama yang masih menggantung dari nomor yang sama
      db.orders = db.orders.filter(o => !(o.phone === phone && o.status === 'MENUNGGU'));
      db.orders.unshift(newOrder);
      saveData(db);
      delete userSessions[phone];

      if (method === 'DANA') {
        const payMsg = db.messages.payDana
          .replace('{DANA_NO}', db.payment.danaNumber)
          .replace('{DANA_NAME}', db.payment.danaName)
          .replace('{NOMINAL}', formatRp(uniqueNominal));
        await sock.sendMessage(jid, { text: payMsg });
      } else {
        const payMsg = db.messages.payQris
          .replace('{QRIS_NAME}', db.payment.qrisName)
          .replace('{NOMINAL}', formatRp(uniqueNominal));

        // Jika admin upload gambar QRIS manual pakai itu, jika tidak otomatis generate QRIS Dinamis sesuai nominal unik!
        if (db.payment.qrisImage && fs.existsSync(path.join(__dirname, db.payment.qrisImage))) {
          await sock.sendMessage(jid, {
            image: fs.readFileSync(path.join(__dirname, db.payment.qrisImage)),
            caption: payMsg
          });
        } else {
          const dynamicPayload = makeDynamicQris(db.payment.qrisString, uniqueNominal);
          const qrBuffer = await QRCode.toBuffer(dynamicPayload, { width: 500, margin: 2 });
          await sock.sendMessage(jid, {
            image: qrBuffer,
            caption: payMsg
          });
        }
      }
    }
  });
}

// Helper Kirim Video Cara Login
async function sendLoginGuide(jid, db) {
  if (db.media.loginVideo) {
    const videoPath = path.join(__dirname, db.media.loginVideo);
    if (fs.existsSync(videoPath)) {
      await sock.sendMessage(jid, {
        video: fs.readFileSync(videoPath),
        caption: '🎥 *VIDEO PANDUAN CARA LOGIN AKUN*\nIkuti langkah di video ini ya kak.'
      });
      return;
    }
  }
  await sock.sendMessage(jid, {
    text: '📌 *CARA LOGIN AKUN FREE FIRE:*\n1. Buka game Free Fire, pastikan akun lama sudah di-Logout.\n2. Pilih login sesuai jenis akun (Google / VK / FB).\n3. Masukkan Email & Password yang diberikan bot.\n4. Selamat bermain!'
  });
}

// Helper Kirim Pilihan Akun Setelah Pembayaran Lunas
async function processOrderPaid(order, db) {
  order.status = 'LUNAS';
  order.paidAt = Date.now();
  saveData(db);

  if (!sock || !waStatus.connected) return;

  const available = db.accounts.filter(a => a.status === 'KOSONG');
  if (available.length === 0) {
    await sock.sendMessage(order.jid, {
      text: `✅ Pembayaran Rp${formatRp(order.nominal)} diterima, namun stok akun baru saja habis. Hubungi CS untuk refund/kompensasi: wa.me/62882020435168`
    });
    return;
  }

  await sock.sendMessage(order.jid, { text: db.messages.paymentSuccess });

  // Kirim foto + deskripsi setiap akun yang kosong
  for (const acc of available) {
    const caption = `🎮 *AKUN ${acc.code}*\n📋 ${acc.desc}\n\n👉 Ketik *${acc.code}* untuk memilih akun ini`;
    const imgPath = acc.image ? path.join(__dirname, acc.image) : '';
    if (imgPath && fs.existsSync(imgPath)) {
      await sock.sendMessage(order.jid, {
        image: fs.readFileSync(imgPath),
        caption
      });
    } else {
      await sock.sendMessage(order.jid, { text: caption });
    }
  }
}

// ==========================================
// CRON JOB: CEK WAKTU SEWA HABIS TIAP 30 DETIK
// ==========================================
setInterval(async () => {
  try {
    const db = getData();
    const now = Date.now();
    let changed = false;

    for (const acc of db.accounts) {
      if (acc.status === 'DISEWA' && acc.rentedUntil > 0 && now >= acc.rentedUntil) {
        const renterPhone = acc.rentedBy;
        const renterJid = renterPhone + '@s.whatsapp.net';

        // Reset akun jadi KOSONG otomatis
        acc.status = 'KOSONG';
        acc.rentedBy = '';
        acc.rentedUntil = 0;
        changed = true;

        // Update status order jadi HABIS
        const ord = db.orders.find(o => o.phone === renterPhone && o.accountCode === acc.code && o.status === 'LUNAS');
        if (ord) ord.status = 'HABIS';

        // Kirim notif ke penyewa
        if (sock && waStatus.connected && renterPhone) {
          const msg = db.messages.timeExpired
            .replace('{CODE}', acc.code)
            .replace('{STORE}', db.storeName);
          await sock.sendMessage(renterJid, { text: msg });

          if (db.media.logoutVideo) {
            const vidPath = path.join(__dirname, db.media.logoutVideo);
            if (fs.existsSync(vidPath)) {
              await sock.sendMessage(renterJid, {
                video: fs.readFileSync(vidPath),
                caption: '🎥 *CARA LOGOUT AKUN*\nHarap segera logout sesuai panduan video ini.'
              });
            }
          }
        }
      }
    }

    if (changed) saveData(db);
  } catch (e) {
    console.error('Timer error:', e.message);
  }
}, 30000);

// ==========================================
// WEBHOOK MACRODROID (/api/notif?nominal=XXXX)
// ==========================================
app.get('/api/notif', async (req, res) => {
  const rawNominal = String(req.query.nominal || '');
  // Ambil angka saja (misal dari teks "Anda menerima Rp 7.013 dari..." -> 7013)
  const cleaned = rawNominal.replace(/,\d{2}$/, '').replace(/[^\d]/g, '');
  const nominal = parseInt(cleaned, 10);

  if (!nominal) {
    return res.status(400).json({ ok: false, message: 'Nominal tidak terbaca' });
  }

  const db = getData();
  const order = db.orders.find(o => o.status === 'MENUNGGU' && o.nominal === nominal);

  if (!order) {
    return res.json({ ok: false, message: `Tidak ada order menunggu dengan nominal ${nominal}` });
  }

  await processOrderPaid(order, db);
  return res.json({ ok: true, message: `Order ${order.id} lunas!`, phone: order.phone });
});

// ==========================================
// ENDPOINT API UNTUK PANEL ADMIN
// ==========================================
function authMiddleware(req, res, next) {
  const pass = req.headers['x-admin-password'];
  const db = getData();
  if (pass !== db.adminPassword) {
    return res.status(401).json({ error: 'Password Admin Salah!' });
  }
  next();
}

app.get('/panel.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'panel.html'));
});

app.get('/', (req, res) => {
  res.redirect('/panel.html');
});

app.post('/api/login', (req, res) => {
  const db = getData();
  if (req.body.password === db.adminPassword) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: 'Password salah!' });
});

app.get('/api/data', authMiddleware, (req, res) => {
  const db = getData();
  res.json({ data: db, waStatus });
});

app.post('/api/save', authMiddleware, (req, res) => {
  const newData = req.body;
  saveData(newData);
  res.json({ ok: true });
});

app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Tidak ada file' });
  res.json({ ok: true, url: 'uploads/' + req.file.filename });
});

// Tombol Darurat: Tandai Lunas & Kirim Akun
app.post('/api/manual-approve', authMiddleware, async (req, res) => {
  let phone = String(req.body.phone || '').replace(/[^\d]/g, '');
  if (phone.startsWith('08')) phone = '62' + phone.slice(1);

  const db = getData();
  const order = db.orders.find(o => o.phone === phone && o.status === 'MENUNGGU');

  if (!order) {
    return res.status(404).json({ error: 'Tidak ditemukan order MENUNGGU untuk nomor HP tersebut.' });
  }

  await processOrderPaid(order, db);
  res.json({ ok: true, message: `Order ${order.id} berhasil dilunaskan & menu akun dikirim ke ${phone}!` });
});

// Reset Sesi WhatsApp (untuk munculkan QR baru / ganti nomor WA)
app.post('/api/wa-reset', authMiddleware, async (req, res) => {
  try {
    if (sock) await sock.logout().catch(() => {});
    const authPath = path.join(__dirname, 'auth_info');
    if (fs.existsSync(authPath)) fs.rmSync(authPath, { recursive: true, force: true });
    waStatus = { connected: false, qrDataUrl: null, phone: null, message: 'Membuat QR Code baru...' };
    startWhatsApp();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Server RENTAL FF IKBAL berjalan di port ${PORT}`);
  startWhatsApp();
});
       
