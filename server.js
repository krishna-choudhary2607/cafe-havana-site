import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import db from './db.js';
import bcrypt from 'bcryptjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// ─── Security Headers ────────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  // Enforce HTTPS only when served over TLS (avoids locking out local http://localhost dev)
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  // Content Security Policy tailored to the site's actual external origins
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: https://images.unsplash.com https://api.qrserver.com",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "upgrade-insecure-requests"
    ].join('; ')
  );
  next();
});

// ─── Restricted CORS ─────────────────────────────────────────────────────────
const allowedOrigins = new Set(
  [
    'https://cafe-havana-site.onrender.com',
    'http://localhost:5173',
    'http://localhost:5000',
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean) : [])
  ]
);

app.use(cors({
  origin: (origin, callback) => {
    // Allow same-origin / non-browser requests with no Origin header
    if (!origin || allowedOrigins.has(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '50kb' }));

// ─── Authoritative Server-Side Menu Catalog ──────────────────────────────────
// Prices and names are strictly enforced server-side; client values are ignored.
const MENU_CATALOG = new Map([
  [1, { id: 1, name: 'Garlic Bread Neapolitan', price: 475 }],
  [2, { id: 2, name: 'Farm Fresh Pizza', price: 695 }],
  [3, { id: 3, name: 'Tandoori Paneer Tikka Pizza', price: 695 }],
  [4, { id: 4, name: 'Creamy White Sauce Pasta', price: 487.5 }],
  [5, { id: 5, name: 'Chili Garlic Noodles', price: 357.5 }],
  [6, { id: 6, name: 'Hakka Noodles', price: 331.5 }],
  [7, { id: 7, name: 'Cheese Corn Dumplings', price: 320 }],
  [8, { id: 8, name: 'Mezze Platter', price: 595 }],
  [9, { id: 9, name: 'Crispy Corn', price: 375 }],
  [10, { id: 10, name: 'Dal Makhani', price: 487.5 }],
  [11, { id: 11, name: 'Bubble Cold Coffee', price: 275 }],
  [12, { id: 12, name: 'Chai', price: 150 }],
]);

// ─── Helpers ─────────────────────────────────────────────────────────────────
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const safeEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const sanitizeCsvCell = (value) => {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
};

const isValidStatus = (status, allowed) => typeof status === 'string' && allowed.includes(status);

// ─── Rate Limiters ───────────────────────────────────────────────────────────
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' }
});

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many orders submitted. Please wait a moment.' }
});

const reservationLimiter = rateLimit({
  windowMs: 30 * 60 * 1000,
  max: 2,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many reservation requests. Maximum 2 reservations allowed per 30 minutes.' }
});

app.use('/api', apiLimiter);

// ─── Email Helper (Brevo HTTP API) ───────────────────────────────────────────
async function sendEmail(to, subject, html) {
  const apiKey = process.env.BREVO_API_KEY;
  const fromEmail = process.env.BREVO_FROM_EMAIL;
  if (!apiKey || !fromEmail) {
    console.log('[Email] BREVO_API_KEY or BREVO_FROM_EMAIL not set. Email skipped.');
    return { success: false, reason: 'Email service not configured' };
  }
  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: { name: 'Cafe Havana Jaipur', email: fromEmail },
        to: [{ email: to }],
        subject,
        htmlContent: html,
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('[Email] Failed:', JSON.stringify(data));
      return { success: false, error: 'Email delivery failed' };
    }
    return { success: true, messageId: data.messageId };
  } catch (err) {
    console.error('[Email] Exception:', err.message);
    return { success: false, error: 'Email delivery failed' };
  }
}

// ─── Authentication Middlewares (DB-backed, expiring, hashed tokens) ────────
const adminAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const tokenHash = hashToken(token);
    const session = await db.get('SELECT username, role, expiresAt FROM sessions WHERE token = ?', [tokenHash]);
    if (!session) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (Date.now() > Number(session.expiresAt)) {
      await db.run('DELETE FROM sessions WHERE token = ?', [tokenHash]);
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
    req.user = { username: session.username, role: session.role };
    req.sessionHash = tokenHash;
    next();
  } catch (err) {
    console.error('[Auth] Session check error:', err.message);
    res.status(500).json({ error: 'Authentication error' });
  }
};

const superAdminAuth = (req, res, next) => {
  adminAuth(req, res, () => {
    if (req.user && req.user.role === 'admin') {
      next();
    } else {
      res.status(403).json({ error: 'Forbidden: Requires Admin privileges' });
    }
  });
};

// ─── Persistent Table Token Helpers (MySQL) ──────────────────────────────────
async function ensureInitialTableTokens() {
  const existing = await db.query('SELECT tableNumber FROM table_tokens LIMIT 1');
  if (existing.length === 0) {
    for (let i = 1; i <= 30; i++) {
      const token = crypto.randomBytes(16).toString('hex');
      await db.run('INSERT INTO table_tokens (tableNumber, token) VALUES (?, ?)', [i, token]);
    }
    console.log('[DB] Initialized secure QR tokens for tables 1-30');
  }
}

async function getAllTableTokensMap() {
  const rows = await db.query('SELECT tableNumber, token FROM table_tokens ORDER BY tableNumber ASC');
  const map = {};
  for (const row of rows) {
    map[row.tableNumber] = row.token;
  }
  return map;
}

// ─── CSV Backup Setup ────────────────────────────────────────────────────────
const csvFilePath = path.join(__dirname, 'orders_history.csv');
if (!fs.existsSync(csvFilePath)) {
  fs.writeFileSync(csvFilePath, 'Order ID,Date,Time,Table,Items,Total,Status\n');
}

// ─── Test Email Endpoint (Super Admin Only) ──────────────────────────────────
app.get('/api/test-email', superAdminAuth, async (req, res) => {
  const to = String(req.query.email || '').trim();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res.status(400).json({ error: 'Provide a valid ?email=your@email.com' });
  }
  const result = await sendEmail(
    to,
    'Test Email from Cafe Havana',
    '<h2>It works!</h2><p>Email notifications from Cafe Havana are set up correctly.</p>'
  );
  res.json(result);
});

// ─── Admin Auth Endpoints ────────────────────────────────────────────────────
app.post('/api/admin/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof password !== 'string' || password.length === 0 || password.length > 200) {
    return res.status(400).json({ error: 'Invalid credentials' });
  }
  const targetUsername = (typeof username === 'string' && username.trim()) ? username.trim() : 'admin';

  try {
    const user = await db.get('SELECT id, username, password, role FROM users WHERE username = ?', [targetUsername]);
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Prune expired sessions occasionally
    await db.run('DELETE FROM sessions WHERE expiresAt < ?', [Date.now()]);

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const expiresAt = Date.now() + SESSION_TTL_MS;

    await db.run(
      'INSERT INTO sessions (token, username, role, expiresAt) VALUES (?, ?, ?, ?)',
      [tokenHash, user.username, user.role, expiresAt]
    );

    res.json({ success: true, token, role: user.role, username: user.username });
  } catch (err) {
    console.error('[Login] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/admin/logout', adminAuth, async (req, res) => {
  try {
    await db.run('DELETE FROM sessions WHERE token = ?', [req.sessionHash]);
    res.json({ success: true });
  } catch (err) {
    console.error('[Logout] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Staff Management APIs (Super Admin Only) ────────────────────────────────
app.get('/api/admin/users', superAdminAuth, async (req, res) => {
  try {
    const users = await db.query('SELECT id, username, role FROM users');
    res.json(users);
  } catch (err) {
    console.error('[Users GET] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/admin/users', superAdminAuth, async (req, res) => {
  const { username, password, role } = req.body || {};
  const cleanUsername = typeof username === 'string' ? username.trim() : '';
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
    return res.status(400).json({ error: 'Username must be 3-32 characters (letters, numbers, _, ., -)' });
  }
  if (cleanUsername.toLowerCase() === 'admin') {
    return res.status(400).json({ error: 'Cannot create another admin account with a reserved username' });
  }
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  const safeRole = role === 'admin' ? 'admin' : 'staff';

  try {
    const hashedPassword = await bcrypt.hash(password, 12);
    await db.run(
      'INSERT INTO users (username, password, role) VALUES (?, ?, ?)',
      [cleanUsername, hashedPassword, safeRole]
    );
    res.status(201).json({ success: true });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY' || (err.message && err.message.includes('UNIQUE'))) {
      res.status(400).json({ error: 'Username already exists' });
    } else {
      console.error('[Users POST] Error:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  }
});

app.delete('/api/admin/users/:username', superAdminAuth, async (req, res) => {
  const username = String(req.params.username || '').trim();
  if (username.toLowerCase() === 'admin') {
    return res.status(400).json({ error: 'Cannot delete master admin' });
  }
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Invalid username' });
  }
  try {
    await db.run('DELETE FROM users WHERE username = ?', [username]);
    await db.run('DELETE FROM sessions WHERE username = ?', [username]);
    res.json({ success: true });
  } catch (err) {
    console.error('[Users DELETE] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Dashboard Stats Endpoint (Admin & Staff) ────────────────────────────────
app.get('/api/admin/stats', adminAuth, async (req, res) => {
  try {
    const orderCountRow = await db.get('SELECT COUNT(*) as count FROM orders');
    const pendingCountRow = await db.get("SELECT COUNT(*) as count FROM orders WHERE status != 'completed'");
    const totalRevenueRow = await db.get('SELECT SUM(total) as total FROM orders');
    const reservationCountRow = await db.get('SELECT COUNT(*) as count FROM reservations');

    res.json({
      totalOrders: orderCountRow.count,
      pendingOrders: pendingCountRow.count,
      totalRevenue: totalRevenueRow.total || 0,
      totalReservations: reservationCountRow.count
    });
  } catch (err) {
    console.error('[Stats] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Config Endpoints (Protected & Persistent in MySQL) ──────────────────────
app.get('/api/config', adminAuth, async (req, res) => {
  try {
    const row = await db.get('SELECT configValue FROM cafe_config WHERE configKey = ?', ['upiId']);
    res.json({ upiId: row ? row.configValue : '' });
  } catch (err) {
    console.error('[Config GET] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/config', superAdminAuth, async (req, res) => {
  const { upiId } = req.body || {};
  if (typeof upiId !== 'string' || upiId.length > 100) {
    return res.status(400).json({ error: 'Invalid UPI ID' });
  }
  const cleanUpi = upiId.trim();
  if (cleanUpi && !/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,64}$/.test(cleanUpi)) {
    return res.status(400).json({ error: 'UPI ID must be in the format name@bank (no spaces or special symbols).' });
  }
  try {
    await db.run(
      'INSERT INTO cafe_config (configKey, configValue) VALUES (?, ?) ON DUPLICATE KEY UPDATE configValue = VALUES(configValue)',
      ['upiId', cleanUpi]
    );
    res.json({ upiId: cleanUpi });
  } catch (err) {
    console.error('[Config PUT] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Table QR Token Management (Super Admin Only, Persistent in MySQL) ───────
app.post('/api/table-tokens', superAdminAuth, async (req, res) => {
  try {
    const tokens = await getAllTableTokensMap();
    res.json({ success: true, tokens });
  } catch (err) {
    console.error('[TableTokens GET] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/table-tokens/regenerate', superAdminAuth, async (req, res) => {
  const tableNumber = Number(req.body?.tableNumber);
  if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 999) {
    return res.status(400).json({ error: 'Invalid table number' });
  }
  try {
    const existing = await db.get('SELECT tableNumber FROM table_tokens WHERE tableNumber = ?', [tableNumber]);
    if (!existing) {
      return res.status(404).json({ error: 'Table not found' });
    }
    const newToken = crypto.randomBytes(16).toString('hex');
    await db.run('UPDATE table_tokens SET token = ? WHERE tableNumber = ?', [newToken, tableNumber]);
    const tokens = await getAllTableTokensMap();
    res.json({ success: true, tokens });
  } catch (err) {
    console.error('[TableTokens Regenerate] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/table-tokens/add', superAdminAuth, async (req, res) => {
  let tableNumber = req.body?.tableNumber ? Number(req.body.tableNumber) : null;
  try {
    if (!tableNumber) {
      const maxRow = await db.get('SELECT MAX(tableNumber) as maxNum FROM table_tokens');
      tableNumber = maxRow && maxRow.maxNum ? Number(maxRow.maxNum) + 1 : 1;
    }
    if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 999) {
      return res.status(400).json({ error: 'Invalid table number' });
    }
    const existing = await db.get('SELECT tableNumber FROM table_tokens WHERE tableNumber = ?', [tableNumber]);
    if (existing) {
      return res.status(400).json({ error: 'Table already exists' });
    }
    const newToken = crypto.randomBytes(16).toString('hex');
    await db.run('INSERT INTO table_tokens (tableNumber, token) VALUES (?, ?)', [tableNumber, newToken]);
    const tokens = await getAllTableTokensMap();
    res.json({ success: true, tokens, newTableNumber: tableNumber });
  } catch (err) {
    console.error('[TableTokens Add] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/table-tokens/delete', superAdminAuth, async (req, res) => {
  const tableNumber = Number(req.body?.tableNumber);
  if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 999) {
    return res.status(400).json({ error: 'Invalid table number' });
  }
  try {
    const result = await db.run('DELETE FROM table_tokens WHERE tableNumber = ?', [tableNumber]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Table not found' });
    }
    const tokens = await getAllTableTokensMap();
    res.json({ success: true, tokens });
  } catch (err) {
    console.error('[TableTokens Delete] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Order Routes ────────────────────────────────────────────────────────────
app.get('/api/orders', adminAuth, async (req, res) => {
  try {
    const orders = await db.query('SELECT id, tableNumber, total, status, items, date FROM orders');
    const parsedOrders = orders.map(o => ({
      ...o,
      items: JSON.parse(o.items)
    }));
    res.json(parsedOrders);
  } catch (err) {
    console.error('[Orders GET] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/orders', orderLimiter, async (req, res) => {
  const rawTableNumber = Number(req.body?.tableNumber);
  const providedToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const rawItems = req.body?.items;

  if (!Number.isInteger(rawTableNumber) || rawTableNumber < 1 || rawTableNumber > 999 || !providedToken) {
    return res.status(403).json({
      error: 'Invalid or expired Table QR Token. You must scan the latest physical QR code on your table to place an order.'
    });
  }

  try {
    // Constant-time verification of table QR token
    const tokenRow = await db.get('SELECT token FROM table_tokens WHERE tableNumber = ?', [rawTableNumber]);
    if (!tokenRow || !safeEqual(providedToken, tokenRow.token)) {
      return res.status(403).json({
        error: 'Invalid or expired Table QR Token. You must scan the latest physical QR code on your table to place an order.'
      });
    }

    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
      return res.status(400).json({ error: 'Order must contain between 1 and 50 items.' });
    }

    // Merge duplicate item IDs and recompute strictly from the server-side MENU_CATALOG
    const quantityById = new Map();
    for (const item of rawItems) {
      const itemId = Number(item?.id);
      const quantity = Number(item?.quantity);
      if (!MENU_CATALOG.has(itemId)) {
        return res.status(400).json({ error: 'Invalid menu item in order.' });
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        return res.status(400).json({ error: 'Item quantity must be between 1 and 50.' });
      }
      const nextQty = (quantityById.get(itemId) || 0) + quantity;
      if (nextQty > 50) {
        return res.status(400).json({ error: 'Combined quantity for a single item cannot exceed 50.' });
      }
      quantityById.set(itemId, nextQty);
    }

    const verifiedItems = [];
    let computedTotal = 0;
    for (const [itemId, quantity] of quantityById.entries()) {
      const catalogItem = MENU_CATALOG.get(itemId);
      verifiedItems.push({
        id: catalogItem.id,
        name: catalogItem.name,
        price: catalogItem.price,
        quantity
      });
      computedTotal += catalogItem.price * quantity;
    }

    computedTotal = Math.round(computedTotal * 100) / 100;

    const orderId = `ORD-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const orderDate = new Date().toISOString();
    const orderStatus = 'pending';

    await db.run(
      'INSERT INTO orders (id, tableNumber, total, status, items, date) VALUES (?, ?, ?, ?, ?, ?)',
      [orderId, rawTableNumber, computedTotal, orderStatus, JSON.stringify(verifiedItems), orderDate]
    );

    // Backup to CSV with formula-injection protection
    const itemsString = verifiedItems.map(i => `${i.quantity}x ${i.name}`).join('; ');
    const dateObj = new Date(orderDate);
    const csvRow = [
      orderId,
      dateObj.toLocaleDateString(),
      dateObj.toLocaleTimeString(),
      rawTableNumber,
      itemsString,
      computedTotal,
      orderStatus
    ].map(sanitizeCsvCell).join(',') + '\n';
    fs.appendFileSync(csvFilePath, csvRow);

    res.status(201).json({
      success: true,
      order: {
        id: orderId,
        tableNumber: rawTableNumber,
        items: verifiedItems,
        total: computedTotal,
        status: orderStatus,
        date: orderDate
      }
    });
  } catch (err) {
    console.error('[Orders POST] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/orders/:id', adminAuth, async (req, res) => {
  const id = String(req.params.id || '').trim();
  const { status } = req.body || {};
  if (!id || id.length > 64) {
    return res.status(400).json({ error: 'Invalid order ID' });
  }
  if (!isValidStatus(status, ['pending', 'completed'])) {
    return res.status(400).json({ error: 'Invalid order status' });
  }

  try {
    const result = await db.run('UPDATE orders SET status = ? WHERE id = ?', [status, id]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Order not found' });
    }
    const updated = await db.get('SELECT id, tableNumber, total, status, items, date FROM orders WHERE id = ?', [id]);
    updated.items = JSON.parse(updated.items);
    res.json(updated);
  } catch (err) {
    console.error('[Orders PUT] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/orders/table/:tableNumber', adminAuth, async (req, res) => {
  const tableNumber = Number(req.params.tableNumber);
  const { status } = req.body || {};
  const nextStatus = status || 'completed';
  if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 999) {
    return res.status(400).json({ error: 'Invalid table number' });
  }
  if (!isValidStatus(nextStatus, ['pending', 'completed'])) {
    return res.status(400).json({ error: 'Invalid order status' });
  }

  try {
    const result = await db.run(
      "UPDATE orders SET status = ? WHERE tableNumber = ? AND status != 'completed'",
      [nextStatus, tableNumber]
    );
    if (result.changes > 0) {
      res.json({ success: true, message: `Updated ${result.changes} orders for table ${tableNumber}` });
    } else {
      res.status(404).json({ error: 'No active orders found for this table' });
    }
  } catch (err) {
    console.error('[Orders Table PUT] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Reservation Routes ──────────────────────────────────────────────────────
app.get('/api/reservations', adminAuth, async (req, res) => {
  try {
    const todayStr = new Date().toISOString().split('T')[0];
    const reservations = await db.query('SELECT * FROM reservations WHERE date >= ?', [todayStr]);
    res.json(reservations);
  } catch (err) {
    console.error('[Reservations GET] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/reservations', reservationLimiter, async (req, res) => {
  const { name, phone, email, date, time, guests, request } = req.body || {};

  const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  const cleanPhone = typeof phone === 'string' ? phone.trim().slice(0, 30) : '';
  const cleanEmail = typeof email === 'string' ? email.trim().slice(0, 120) : '';
  const cleanDate = typeof date === 'string' ? date.trim().slice(0, 20) : '';
  const cleanTime = typeof time === 'string' ? time.trim().slice(0, 20) : '';
  const cleanGuests = Number(guests);
  const cleanRequest = typeof request === 'string' ? request.trim().slice(0, 500) : '';

  if (!cleanName || !cleanPhone || !cleanDate || !cleanTime) {
    return res.status(400).json({ error: 'Name, phone, date, and time are required.' });
  }
  if (!Number.isInteger(cleanGuests) || cleanGuests < 1 || cleanGuests > 50) {
    return res.status(400).json({ error: 'Guests must be between 1 and 50.' });
  }
  if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Invalid email address.' });
  }

  const reservationNo = 'HAV-' + crypto.randomInt(100000, 999999);
  const newReservation = {
    id: crypto.randomBytes(8).toString('hex'),
    reservationNo,
    name: cleanName,
    phone: cleanPhone,
    email: cleanEmail,
    date: cleanDate,
    time: cleanTime,
    guests: cleanGuests,
    request: cleanRequest,
    status: 'pending',
    createdAt: new Date().toISOString()
  };

  try {
    await db.run(
      `INSERT INTO reservations
       (id, reservationNo, name, phone, email, date, time, guests, request, status, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newReservation.id,
        newReservation.reservationNo,
        newReservation.name,
        newReservation.phone,
        newReservation.email,
        newReservation.date,
        newReservation.time,
        newReservation.guests,
        newReservation.request,
        newReservation.status,
        newReservation.createdAt
      ]
    );
    res.status(201).json({ success: true, reservation: newReservation });
  } catch (err) {
    console.error('[Reservations POST] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/reservations/:id', adminAuth, async (req, res) => {
  const id = String(req.params.id || '').trim();
  const { status } = req.body || {};
  if (!id || id.length > 64) {
    return res.status(400).json({ error: 'Invalid reservation ID' });
  }
  if (!isValidStatus(status, ['pending', 'approved', 'rejected'])) {
    return res.status(400).json({ error: 'Invalid reservation status' });
  }

  try {
    const existing = await db.get('SELECT * FROM reservations WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ error: 'Reservation not found' });
    }
    await db.run('UPDATE reservations SET status = ? WHERE id = ?', [status, id]);
    const reservation = { ...existing, status };

    if (reservation) {
      const email = reservation.email;
      if (email && (status === 'approved' || status === 'rejected')) {
        const isApproved = status === 'approved';
        const subject = isApproved
          ? '✅ Your Reservation at Cafe Havana is Confirmed!'
          : '❌ Reservation Update from Cafe Havana';

        const safeName = escapeHtml(reservation.name);
        const safeNo = escapeHtml(reservation.reservationNo);
        const safeDate = escapeHtml(reservation.date);
        const safeTime = escapeHtml(reservation.time);
        const safeGuests = escapeHtml(reservation.guests);
        const safeRequest = escapeHtml(reservation.request);

        const html = isApproved ? `
          <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e0d5c5;border-radius:12px;overflow:hidden">
            <div style="background:#1A1510;padding:32px;text-align:center">
              <h1 style="color:#C9963F;font-family:Georgia,serif;margin:0">Cafe Havana</h1>
              <p style="color:rgba(255,255,255,0.5);font-size:12px;letter-spacing:3px;margin:4px 0 0">JAIPUR</p>
            </div>
            <div style="padding:40px 36px;background:#FAF7F2">
              <h2 style="color:#1A1510;font-family:Georgia,serif;margin:0 0 8px">Reservation Confirmed! 🎉</h2>
              <p style="color:#6B5E50;margin:0 0 28px">Hi <strong>${safeName}</strong>, your table is booked!</p>
              <div style="background:#fff;border:1px solid #e8ddd0;border-radius:8px;padding:24px;margin-bottom:28px">
                <table style="width:100%;border-collapse:collapse">
                  <tr><td style="padding:8px 0;color:#6B5E50;font-size:14px">Reservation No.</td><td style="padding:8px 0;color:#C9963F;font-weight:700;text-align:right;font-size:16px">${safeNo}</td></tr>
                  <tr style="border-top:1px solid #f0e8de"><td style="padding:8px 0;color:#6B5E50;font-size:14px">Date</td><td style="padding:8px 0;color:#1A1510;font-weight:600;text-align:right">${safeDate}</td></tr>
                  <tr style="border-top:1px solid #f0e8de"><td style="padding:8px 0;color:#6B5E50;font-size:14px">Time</td><td style="padding:8px 0;color:#1A1510;font-weight:600;text-align:right">${safeTime}</td></tr>
                  <tr style="border-top:1px solid #f0e8de"><td style="padding:8px 0;color:#6B5E50;font-size:14px">Guests</td><td style="padding:8px 0;color:#1A1510;font-weight:600;text-align:right">${safeGuests}</td></tr>
                  ${safeRequest ? `<tr style="border-top:1px solid #f0e8de"><td style="padding:8px 0;color:#6B5E50;font-size:14px">Special Request</td><td style="padding:8px 0;color:#1A1510;text-align:right">${safeRequest}</td></tr>` : ''}
                </table>
              </div>
              <p style="color:#6B5E50;font-size:14px;margin:0 0 8px">⏰ Please arrive on time. Your table is held for <strong>30 minutes</strong> from the booking time.</p>
              <p style="color:#6B5E50;font-size:14px;margin:0">📍 NC-701, 7th Floor, Capital Highstreet Mall, Jagatpura, Jaipur</p>
            </div>
            <div style="background:#1A1510;padding:20px;text-align:center">
              <p style="color:rgba(255,255,255,0.4);font-size:12px;margin:0">Questions? Call us at +91 92575 65666</p>
            </div>
          </div>
        ` : `
          <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e0d5c5;border-radius:12px;overflow:hidden">
            <div style="background:#1A1510;padding:32px;text-align:center">
              <h1 style="color:#C9963F;font-family:Georgia,serif;margin:0">Cafe Havana</h1>
              <p style="color:rgba(255,255,255,0.5);font-size:12px;letter-spacing:3px;margin:4px 0 0">JAIPUR</p>
            </div>
            <div style="padding:40px 36px;background:#FAF7F2">
              <h2 style="color:#1A1510;font-family:Georgia,serif;margin:0 0 8px">Reservation Update</h2>
              <p style="color:#6B5E50;margin:0 0 8px">Hi <strong>${safeName}</strong>, we're sorry to inform you that reservation <strong>${safeNo}</strong> for <strong>${safeDate}</strong> at <strong>${safeTime}</strong> could not be accommodated.</p>
              <p style="color:#6B5E50;margin:0 0 8px">Please call us to reschedule at a time that works for you.</p>
              <p style="color:#C9963F;font-weight:600;font-size:18px;margin:0">+91 92575 65666</p>
            </div>
            <div style="background:#1A1510;padding:20px;text-align:center">
              <p style="color:rgba(255,255,255,0.4);font-size:12px;margin:0">We look forward to hosting you soon — Cafe Havana Team</p>
            </div>
          </div>
        `;

        await sendEmail(email, subject, html);
      }
      res.json(reservation);
    } else {
      res.status(404).json({ error: 'Reservation not found' });
    }
  } catch (err) {
    console.error('[Reservations PUT] Error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Serve Frontend ──────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'dist')));

// Fallback for React Router (Single Page Application)
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// ─── Start Database & Listen ─────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;
db.initDatabase()
  .then(() => ensureInitialTableTokens())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch(err => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
