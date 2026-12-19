import bcrypt from 'bcryptjs';

// In-memory store (test/demo mode — no external MySQL server required).
// Data resets whenever the server restarts.
const store = {
  users: [],
  nextUserId: 1,
  orders: new Map(),
  reservations: new Map(),
  table_tokens: new Map(),
  cafe_config: new Map(),
  sessions: new Map()
};

const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();

export const query = async (sql, params = []) => {
  const q = normalize(sql);

  if (q === 'SELECT tableNumber FROM table_tokens LIMIT 1') {
    const first = store.table_tokens.keys().next();
    return first.done ? [] : [{ tableNumber: first.value }];
  }

  if (q === 'SELECT tableNumber, token FROM table_tokens ORDER BY tableNumber ASC') {
    return Array.from(store.table_tokens.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([tableNumber, token]) => ({ tableNumber, token }));
  }

  if (q === 'SELECT id, username, role FROM users') {
    return store.users.map(({ id, username, role }) => ({ id, username, role }));
  }

  if (q === 'SELECT id, tableNumber, total, status, items, date FROM orders') {
    return Array.from(store.orders.values()).map(o => ({ ...o }));
  }

  if (q === 'SELECT * FROM reservations WHERE date >= ?') {
    const [minDate] = params;
    return Array.from(store.reservations.values())
      .filter(r => r.date >= minDate)
      .map(r => ({ ...r }));
  }

  throw new Error(`[InMemoryDB] Unsupported query: ${q}`);
};

export const get = async (sql, params = []) => {
  const q = normalize(sql);

  if (q === 'SELECT username, role, expiresAt FROM sessions WHERE token = ?') {
    const [token] = params;
    const session = store.sessions.get(token);
    return session ? { ...session } : null;
  }

  if (q === 'SELECT id, username, password, role FROM users WHERE username = ?') {
    const [username] = params;
    const target = String(username || '').toLowerCase();
    const user = store.users.find(u => u.username.toLowerCase() === target);
    return user ? { ...user } : null;
  }

  if (q === 'SELECT COUNT(*) as count FROM orders') {
    return { count: store.orders.size };
  }

  if (q === "SELECT COUNT(*) as count FROM orders WHERE status != 'completed'") {
    let count = 0;
    for (const o of store.orders.values()) {
      if (o.status !== 'completed') count++;
    }
    return { count };
  }

  if (q === 'SELECT SUM(total) as total FROM orders') {
    let total = 0;
    for (const o of store.orders.values()) {
      total += Number(o.total) || 0;
    }
    return { total: Math.round(total * 100) / 100 };
  }

  if (q === 'SELECT COUNT(*) as count FROM reservations') {
    return { count: store.reservations.size };
  }

  if (q === 'SELECT configValue FROM cafe_config WHERE configKey = ?') {
    const [key] = params;
    return store.cafe_config.has(key) ? { configValue: store.cafe_config.get(key) } : null;
  }

  if (q === 'SELECT tableNumber FROM table_tokens WHERE tableNumber = ?') {
    const [tableNumber] = params;
    const num = Number(tableNumber);
    return store.table_tokens.has(num) ? { tableNumber: num } : null;
  }

  if (q === 'SELECT MAX(tableNumber) as maxNum FROM table_tokens') {
    if (store.table_tokens.size === 0) return { maxNum: null };
    return { maxNum: Math.max(...store.table_tokens.keys()) };
  }

  if (q === 'SELECT token FROM table_tokens WHERE tableNumber = ?') {
    const [tableNumber] = params;
    const num = Number(tableNumber);
    return store.table_tokens.has(num) ? { token: store.table_tokens.get(num) } : null;
  }

  if (q === 'SELECT id, tableNumber, total, status, items, date FROM orders WHERE id = ?') {
    const [id] = params;
    const order = store.orders.get(id);
    return order ? { ...order } : null;
  }

  if (q === 'SELECT * FROM reservations WHERE id = ?') {
    const [id] = params;
    const resv = store.reservations.get(id);
    return resv ? { ...resv } : null;
  }

  throw new Error(`[InMemoryDB] Unsupported get: ${q}`);
};

export const run = async (sql, params = []) => {
  const q = normalize(sql);

  if (q === 'INSERT INTO table_tokens (tableNumber, token) VALUES (?, ?)') {
    const [tableNumber, token] = params;
    store.table_tokens.set(Number(tableNumber), token);
    return { id: Number(tableNumber), changes: 1 };
  }

  if (q === 'UPDATE table_tokens SET token = ? WHERE tableNumber = ?') {
    const [token, tableNumber] = params;
    const num = Number(tableNumber);
    if (!store.table_tokens.has(num)) return { id: 0, changes: 0 };
    store.table_tokens.set(num, token);
    return { id: num, changes: 1 };
  }

  if (q === 'DELETE FROM table_tokens WHERE tableNumber = ?') {
    const [tableNumber] = params;
    const deleted = store.table_tokens.delete(Number(tableNumber));
    return { id: 0, changes: deleted ? 1 : 0 };
  }

  if (q === 'DELETE FROM sessions WHERE expiresAt < ?') {
    const [now] = params;
    let changes = 0;
    for (const [token, session] of store.sessions.entries()) {
      if (Number(session.expiresAt) < Number(now)) {
        store.sessions.delete(token);
        changes++;
      }
    }
    return { id: 0, changes };
  }

  if (q === 'DELETE FROM sessions WHERE token = ?') {
    const [token] = params;
    const deleted = store.sessions.delete(token);
    return { id: 0, changes: deleted ? 1 : 0 };
  }

  if (q === 'DELETE FROM sessions WHERE username = ?') {
    const [username] = params;
    const target = String(username || '').toLowerCase();
    let changes = 0;
    for (const [token, session] of store.sessions.entries()) {
      if (session.username.toLowerCase() === target) {
        store.sessions.delete(token);
        changes++;
      }
    }
    return { id: 0, changes };
  }

  if (q === 'INSERT INTO sessions (token, username, role, expiresAt) VALUES (?, ?, ?, ?)') {
    const [token, username, role, expiresAt] = params;
    store.sessions.set(token, { username, role, expiresAt: Number(expiresAt) });
    return { id: 0, changes: 1 };
  }

  if (q === 'INSERT INTO users (username, password, role) VALUES (?, ?, ?)') {
    const [username, password, role] = params;
    const exists = store.users.some(u => u.username.toLowerCase() === String(username).toLowerCase());
    if (exists) {
      const err = new Error('UNIQUE constraint failed: users.username');
      err.code = 'ER_DUP_ENTRY';
      throw err;
    }
    const id = store.nextUserId++;
    store.users.push({ id, username, password, role });
    return { id, changes: 1 };
  }

  if (q === 'DELETE FROM users WHERE username = ?') {
    const [username] = params;
    const target = String(username || '').toLowerCase();
    const before = store.users.length;
    store.users = store.users.filter(u => u.username.toLowerCase() !== target);
    return { id: 0, changes: before - store.users.length };
  }

  if (q === 'INSERT INTO cafe_config (configKey, configValue) VALUES (?, ?) ON DUPLICATE KEY UPDATE configValue = VALUES(configValue)') {
    const [configKey, configValue] = params;
    store.cafe_config.set(configKey, configValue);
    return { id: 0, changes: 1 };
  }

  if (q === 'INSERT INTO orders (id, tableNumber, total, status, items, date) VALUES (?, ?, ?, ?, ?, ?)') {
    const [id, tableNumber, total, status, items, date] = params;
    store.orders.set(id, { id, tableNumber: Number(tableNumber), total: Number(total), status, items, date });
    return { id: 0, changes: 1 };
  }

  if (q === 'UPDATE orders SET status = ? WHERE id = ?') {
    const [status, id] = params;
    const order = store.orders.get(id);
    if (!order) return { id: 0, changes: 0 };
    order.status = status;
    return { id: 0, changes: 1 };
  }

  if (q === "UPDATE orders SET status = ? WHERE tableNumber = ? AND status != 'completed'") {
    const [status, tableNumber] = params;
    const num = Number(tableNumber);
    let changes = 0;
    for (const order of store.orders.values()) {
      if (order.tableNumber === num && order.status !== 'completed') {
        order.status = status;
        changes++;
      }
    }
    return { id: 0, changes };
  }

  if (q === 'INSERT INTO reservations (id, reservationNo, name, phone, email, date, time, guests, request, status, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)') {
    const [id, reservationNo, name, phone, email, date, time, guests, request, status, createdAt] = params;
    store.reservations.set(id, { id, reservationNo, name, phone, email, date, time, guests: Number(guests), request, status, createdAt });
    return { id: 0, changes: 1 };
  }

  if (q === 'UPDATE reservations SET status = ? WHERE id = ?') {
    const [status, id] = params;
    const resv = store.reservations.get(id);
    if (!resv) return { id: 0, changes: 0 };
    resv.status = status;
    return { id: 0, changes: 1 };
  }

  throw new Error(`[InMemoryDB] Unsupported run: ${q}`);
};

export async function initDatabase() {
  console.log('[DB] Using in-memory database (no MySQL required — data resets on restart)');

  if (store.users.length === 0) {
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword || adminPassword.length < 8) {
      console.warn('[DB] ADMIN_PASSWORD is not set (or shorter than 8 characters). Set ADMIN_PASSWORD in Render Environment Variables to enable admin login.');
    } else {
      const hashedPassword = await bcrypt.hash(adminPassword, 12);
      store.users.push({
        id: store.nextUserId++,
        username: 'admin',
        password: hashedPassword,
        role: 'admin'
      });
      console.log('[DB] Seeded admin account in memory (username: admin)');
    }
  }
}

export default { query, run, get, initDatabase };
