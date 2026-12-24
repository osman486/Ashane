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

function formatOrderText(day, customerName, address, items, total) {
  const lines = [
    `Новый заказ (АШХАНЕ, ул. Кубанская, 16)`,
    `Имя: ${customerName}`,
    `Адрес: ${address}`,
    `День: ${day}`,
    ...items.map((it) => `• ${it.name} × ${it.qty} — ${it.sum} ₽`),
    `Итого: ${total} ₽`,
  ];
  return lines.join('\n');
}

async function sendTelegramOrder(text) {
  const TG_BOT_TOKEN = (process.env.TG_BOT_TOKEN || '9206523581:AAEoyG-_phaDlzUtPUpRt14gWGJeddFW01E').trim();
  const TG_CHAT_ID = (process.env.TG_CHAT_ID || '2025562314').trim();
  if (!token || !chatId) return false;

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });
  return res.ok;
}


async function sendSmsOrder(text) {
  const apiId = process.env.SMSRU_API_ID;
  const to = String(process.env.ORDER_PHONE || '79788623719').replace(/[^\d]/g, '');
  if (!apiId || !to) return false;

  const params = new URLSearchParams({
    api_id: apiId,
    to,
    msg: text.slice(0, 800),
    json: '1',
  });

  const res = await fetch(`https://sms.ru/sms/send?${params.toString()}`, {
    method: 'GET',
  });
  if (!res.ok) return false;
  const data = await res.json().catch(() => null);
  return Boolean(data && data.status === 'OK');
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
    const text = formatOrderText(day, customerName, address, items, total);

    const [tgRes, smsRes] = await Promise.allSettled([
      sendTelegramOrder(text),
      sendSmsOrder(text),
    ]);

    const tgSent = tgRes.status === 'fulfilled' && Boolean(tgRes.value);
    const smsSent = smsRes.status === 'fulfilled' && Boolean(smsRes.value);

    if (tgRes.status === 'rejected') console.error('Telegram notify error:', tgRes.reason);
    if (smsRes.status === 'rejected') console.error('SMS notify error:', smsRes.reason);

    await pool.query(
      `INSERT INTO public.order_counters
         (order_date, orders_count, revenue_sum, tg_sent_count, sms_sent_count, last_tg_ok, last_sms_ok, updated_at)
       VALUES
         (CURRENT_DATE, 1, $1, $2, $3, $4, $5, NOW())
       ON CONFLICT (order_date) DO UPDATE SET
         orders_count = public.order_counters.orders_count + 1,
         revenue_sum = public.order_counters.revenue_sum + EXCLUDED.revenue_sum,
         tg_sent_count = public.order_counters.tg_sent_count + EXCLUDED.tg_sent_count,
         sms_sent_count = public.order_counters.sms_sent_count + EXCLUDED.sms_sent_count,
         last_tg_ok = EXCLUDED.last_tg_ok,
         last_sms_ok = EXCLUDED.last_sms_ok,
         updated_at = NOW()`,
      [total, tgSent ? 1 : 0, smsSent ? 1 : 0, tgSent, smsSent]
    );

    res.status(201).json({ ok: true, tgSent, smsSent });
  } catch (err) {
    console.error('Order error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

app.listen(PORT, () => {
  console.log(`Ashhane server listening on :${PORT}`);
});


