const path = require('path');
const express = require('express');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        host: process.env.PGHOST || '192.168.0.4',
        port: Number(process.env.PGPORT || 5432),
        database: process.env.PGDATABASE || 'default_db',
        user: process.env.PGUSER || 'postgres',
        password: process.env.PGPASSWORD || '',
      }
);

app.set('trust proxy', true);
app.use(express.json({ limit: '32kb' }));

const ALLOWED_DAYS = new Set([
  'Понедельник',
  'Вторник',
  'Среда',
  'Четверг',
  'Пятница',
]);

function detectSource(req, body = {}) {
  const parsedUrl = new URL(req.originalUrl || '/', 'https://ashhane.ru');
  const utmSource = (body.utm_source || parsedUrl.searchParams.get('utm_source') || '').trim();
  const rawRef = String(body.referer ?? req.get('referer') ?? '').trim();
  const refLower = rawRef.toLowerCase();

  const isOwnDomain =
    refLower.includes('ashhane.ru') ||
    refLower.includes('xn--80a1acny.xn--p1ai') ||
    refLower.includes('localhost');

  if (utmSource) {
    return {
      kind: 'link',
      source: utmSource.slice(0, 100),
      referer: rawRef ? rawRef.slice(0, 1000) : null,
    };
  }

  if (rawRef && !isOwnDomain) {
    if (
      refLower.includes('yandex.') ||
      refLower.includes('ya.ru') ||
      refLower.includes('google.') ||
      refLower.includes('bing.com') ||
      refLower.includes('duckduckgo.com')
    ) {
      return {
        kind: 'organic',
        source: 'search',
        referer: rawRef ? rawRef.slice(0, 1000) : null,
      };
    }
    return {
      kind: 'link',
      source: 'referer',
      referer: rawRef ? rawRef.slice(0, 1000) : null,
    };
  }

  return {
    kind: 'direct',
    source: 'direct',
    referer: rawRef ? rawRef.slice(0, 1000) : null,
  };
}

function hasOwnerCookie(req) {
  const cookieHeader = req.get('cookie') || '';
  return /(?:^|;\s*)ashane_owner=1(?:;|$)/.test(cookieHeader);
}

async function logVisit(req, targetPath, body = {}) {
  const info = detectSource(req, body);
  const isOwner = Boolean(body.is_owner) || hasOwnerCookie(req);

  await pool.query(
    `INSERT INTO public.visit_events (is_owner, kind, source, referer)
     VALUES ($1, $2, $3, $4)`,
    [isOwner, info.kind, info.source, info.referer]
  );
}

async function sendTelegramOrder(orderId, day, customerName, address, items, total) {
  const token = process.env.TG_BOT_TOKEN;
  const chatId = process.env.TG_CHAT_ID;
  if (!token || !chatId) return false;

  const lines = [
    `Новый заказ #${orderId} (АШХАНЕ, ул. Кубанская, 16)`,
    `Имя: ${customerName}`,
    `Адрес: ${address}`,
    `День: ${day}`,
    ...items.map((it) => `• ${it.name} × ${it.qty} — ${it.sum} ₽`),
    `Итого: ${total} ₽`,
  ];

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: lines.join('\n'),
    }),
  });
  return res.ok;
}

app.get('/', async (req, res) => {
  if (req.query.owner === '1') {
    res.cookie('ashane_owner', '1', {
      maxAge: 365 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
      path: '/',
    });
  }
  if (req.query.owner === '0') {
    res.clearCookie('ashane_owner', { path: '/' });
  }
  try {
    await logVisit(req, req.originalUrl || '/');
  } catch (err) {
    console.error('Visit log error:', err);
  }
  const ua = (req.get('user-agent') || '').toLowerCase();
  const isMobile = /android|iphone|ipad|ipod|mobile/.test(ua) && req.query.desktop !== '1';
  res.sendFile(path.join(__dirname, isMobile ? 'mobile.html' : 'index.html'));
});

app.get('/mobile.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'mobile.html'));
});

app.get('/index.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/menu/:day', async (req, res) => {
  const day = decodeURIComponent(req.params.day || '').trim();
  if (!ALLOWED_DAYS.has(day)) {
    return res.status(400).json({ error: 'Invalid day' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, name, price, category, day_of_week, is_available
       FROM public.menu_items
       WHERE is_available = TRUE
         AND (day_of_week IS NULL OR day_of_week = $1)
       ORDER BY id ASC`,
      [day]
    );
    res.json(rows);
  } catch (err) {
    console.error('Menu load error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.post('/api/track', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    await logVisit(req, body.path || '/', body);
    res.status(204).end();
  } catch (err) {
    console.error('Track error:', err);
    res.status(204).end();
  }
});

app.post('/api/order', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const day = ALLOWED_DAYS.has(body.day) ? body.day : 'Понедельник';
    const customerName = String(body.customer_name || '').trim().slice(0, 120);
    const address = String(body.address || '').trim().slice(0, 400);
    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (!customerName || !address) {
      return res.status(400).json({ error: 'Name and address are required' });
    }

    const items = rawItems
      .map((it) => {
        const qty = Math.max(0, Math.min(99, Math.floor(Number(it.qty) || 0)));
        const price = Math.max(0, Number(it.price) || 0);
        const name = String(it.name || '').trim().slice(0, 160);
        return {
          id: it.id ?? null,
          name,
          qty,
          price,
          sum: Math.round(price * qty * 100) / 100,
        };
      })
      .filter((it) => it.name && it.qty > 0);

    if (items.length === 0) {
      return res.status(400).json({ error: 'Empty order' });
    }

    const total = Math.round(items.reduce((acc, it) => acc + it.sum, 0) * 100) / 100;

    const { rows } = await pool.query(
      `INSERT INTO public.orders (day_of_week, customer_name, address, items, total)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id`,
      [day, customerName, address, JSON.stringify(items), total]
    );
    const orderId = rows[0].id;

    let tgSent = false;
    try {
      tgSent = await sendTelegramOrder(orderId, day, customerName, address, items, total);
      if (tgSent) {
        await pool.query('UPDATE public.orders SET tg_sent = TRUE WHERE id = $1', [orderId]);
      }
    } catch (tgErr) {
      console.error('Telegram notify error:', tgErr);
    }

    res.status(201).json({ ok: true, orderId, tgSent });
  } catch (err) {
    console.error('Order error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.get('/api/orders/stats', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*)::int AS total_orders,
        COUNT(*) FILTER (WHERE created_at::date = CURRENT_DATE)::int AS today_orders,
        COUNT(DISTINCT LOWER(TRIM(customer_name)) || '|' || LOWER(TRIM(address)))::int AS unique_customers,
        COALESCE(SUM(total), 0)::numeric(12, 2) AS revenue
      FROM public.orders
    `);
    res.json(rows[0]);
  } catch (err) {
    console.error('Order stats error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.listen(PORT, () => {
  console.log(`Ashhane server listening on :${PORT}`);
});