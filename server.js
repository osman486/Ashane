const express = require('express');
const pg = require('pg');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT || 3000);

const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
const SMS_API_KEY = (process.env.SMS_API_KEY || '').trim();
const SMS_PHONE = (process.env.SMS_PHONE || '79788623719').replace(/\D/g, '');

if (!DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
});

const DAY_ALIASES = {
  понедельник: ['понедельник', 'mon', 'monday', '1'],
  вторник: ['вторник', 'tue', 'tuesday', '2'],
  среда: ['среда', 'wed', 'wednesday', '3'],
  четверг: ['четверг', 'thu', 'thursday', '4'],
  пятница: ['пятница', 'fri', 'friday', '5'],
  суббота: ['суббота', 'sat', 'saturday', '6'],
  воскресенье: ['воскресенье', 'sun', 'sunday', '7'],
};

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.orders (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      day_label TEXT NOT NULL DEFAULT 'Сегодня',
      customer_name TEXT NOT NULL DEFAULT 'Без имени',
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      comment TEXT DEFAULT '',
      items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      total NUMERIC(10, 2) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new'
    );
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS day_label TEXT NOT NULL DEFAULT 'Сегодня';
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS customer_name TEXT NOT NULL DEFAULT 'Без имени';
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS phone TEXT DEFAULT '';
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS address TEXT DEFAULT '';
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS comment TEXT DEFAULT '';
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS items_json JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS total NUMERIC(10, 2) NOT NULL DEFAULT 0;
    ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'new';
    DO $$
    BEGIN
      DECLARE
        col_name TEXT;
      BEGIN
        FOR col_name IN
          SELECT column_name
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'orders'
            AND column_name NOT IN ('id')
            AND is_nullable = 'NO'
        LOOP
          EXECUTE format('ALTER TABLE public.orders ALTER COLUMN %I DROP NOT NULL', col_name);
        END LOOP;
      END;
    END $$;
  `);
}

function requireAdmin(req, res, next) {
  const key = String(req.headers['x-admin-key'] || req.query.key || '').trim();
  if (!ADMIN_KEY || key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));

app.get('/favicon.ico', (_req, res) => res.status(204).end());

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      ok: true,
      adminConfigured: Boolean(ADMIN_KEY),
      smsConfigured: Boolean(SMS_API_KEY),
    });
  } catch (err) {
    console.error('Health check failed:', err);
    res.status(500).json({ ok: false });
  }
});

// ---- Публичные маршруты меню ----
app.get('/api/menu', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, price, category, day_of_week, is_available
       FROM public.menu_items
       WHERE COALESCE(is_available, true) = true
       ORDER BY id ASC`
    );
    res.json({ items: result.rows });
  } catch (err) {
    console.error('Menu load error:', err);
    res.status(500).json({ error: 'Failed to load menu' });
  }
});

app.get('/api/menu/:day', async (req, res) => {
  const rawDay = decodeURIComponent(req.params.day || '').trim().toLowerCase();
  const matchedGroup = Object.entries(DAY_ALIASES).find(
    ([key, aliases]) => key === rawDay || aliases.includes(rawDay)
  );
  const candidates = matchedGroup ? [matchedGroup[0], ...matchedGroup[1]] : [rawDay];

  try {
    const result = await pool.query(
      `SELECT id, name, price, category, day_of_week, is_available
       FROM public.menu_items
       WHERE COALESCE(is_available, true) = true
         AND LOWER(COALESCE(day_of_week, '')) = ANY($1::text[])
       ORDER BY id ASC`,
      [candidates]
    );
    res.json({ day: rawDay, items: result.rows });
  } catch (err) {
    console.error('Menu by day load error:', err);
    res.status(500).json({ error: 'Failed to load menu for day' });
  }
});

// ---- Оформление заказа ----
app.post('/api/order', async (req, res) => {
  const {
    dayLabel = 'Сегодня',
    customerName = '',
    phone = '',
    address = '',
    comment = '',
    items = [],
  } = req.body || {};

  const cleanName = String(customerName).trim() || 'Без имени';
  const cleanPhone = String(phone).trim();
  const cleanAddress = String(address).trim();
  const cleanComment = String(comment).trim();

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Cart is empty' });
  }

  const normalizedItems = items
    .map((item) => ({
      name: String(item.name || '').trim(),
      qty: Math.max(1, Number(item.qty || 1)),
      price: Math.max(0, Number(item.price || 0)),
    }))
    .filter((item) => item.name.length > 0);

  if (normalizedItems.length === 0) {
    return res.status(400).json({ error: 'Invalid order items' });
  }

  const total = normalizedItems.reduce((sum, item) => sum + item.qty * item.price, 0);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO public.orders (day_label, day_of_week, customer_name, phone, address, comment, items_json, total)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [dayLabel, dayLabel, cleanName, cleanPhone, cleanAddress, cleanComment, JSON.stringify(normalizedItems), total]
    );

    await client.query(
      `INSERT INTO public.order_counters (order_date, orders_count, revenue_sum, tg_sent_count, last_tg_ok, updated_at)
       VALUES (CURRENT_DATE, 1, $1, 0, false, NOW())
       ON CONFLICT (order_date)
       DO UPDATE SET
         orders_count = public.order_counters.orders_count + 1,
         revenue_sum = public.order_counters.revenue_sum + EXCLUDED.revenue_sum,
         updated_at = NOW()`,
      [total]
    );

    await client.query('COMMIT');
    return res.json({ ok: true, total });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Order DB error:', err);
    return res.status(500).json({ error: 'Failed to save order' });
  } finally {
    client.release();
  }
});

// ---- АДМИН API: Заказы ----
app.delete('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    await pool.query('TRUNCATE TABLE public.orders RESTART IDENTITY');
    res.json({ ok: true });
  } catch (err) {
    console.error('Admin orders clear error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, created_at, day_label, customer_name, phone, address, comment, items_json, total, status
       FROM public.orders
       ORDER BY id DESC
       LIMIT 100`
    );
    return res.json({ orders: result.rows });
  } catch (err) {
    console.error('Admin orders load error:', err);
    return res.status(500).json({ error: 'Failed to load orders' });
  }
});

// ---- АДМИН API: Меню (CRUD в PostgreSQL) ----
app.get('/api/admin/menu', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, price, category, day_of_week, COALESCE(is_available, true) AS is_available
       FROM public.menu_items
       ORDER BY id DESC`
    );
    return res.json({ items: result.rows });
  } catch (err) {
    console.error('Admin menu load error:', err);
    return res.status(500).json({ error: 'Failed to load menu' });
  }
});

app.post('/api/admin/menu', requireAdmin, async (req, res) => {
  const { name, price, category = '', day_of_week = '', is_available = true } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanPrice = Number(price);

  if (!cleanName || Number.isNaN(cleanPrice) || cleanPrice < 0) {
    return res.status(400).json({ error: 'Invalid name or price' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO public.menu_items (name, price, category, day_of_week, is_available)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, price, category, day_of_week, is_available`,
      [cleanName, cleanPrice, String(category).trim(), String(day_of_week).trim().toLowerCase(), Boolean(is_available)]
    );
    return res.json({ ok: true, item: result.rows[0] });
  } catch (err) {
    console.error('Admin menu add error:', err);
    return res.status(500).json({ error: 'Failed to add menu item' });
  }
});

app.put('/api/admin/menu/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { name, price, category = '', day_of_week = '', is_available = true } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanPrice = Number(price);

  if (!id || !cleanName || Number.isNaN(cleanPrice) || cleanPrice < 0) {
    return res.status(400).json({ error: 'Invalid data' });
  }

  try {
    const result = await pool.query(
      `UPDATE public.menu_items
       SET name = $1, price = $2, category = $3, day_of_week = $4, is_available = $5
       WHERE id = $6
       RETURNING id, name, price, category, day_of_week, is_available`,
      [cleanName, cleanPrice, String(category).trim(), String(day_of_week).trim().toLowerCase(), Boolean(is_available), id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Item not found' });
    }
    return res.json({ ok: true, item: result.rows[0] });
  } catch (err) {
    console.error('Admin menu update error:', err);
    return res.status(500).json({ error: 'Failed to update menu item' });
  }
});

app.delete('/api/admin/menu/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!id) {
    return res.status(400).json({ error: 'Invalid id' });
  }

  try {
    const result = await pool.query('DELETE FROM public.menu_items WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Item not found' });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('Admin menu delete error:', err);
    return res.status(500).json({ error: 'Failed to delete menu item' });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Ashhane server listening on :${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to init DB:', err);
    process.exit(1);
  });





