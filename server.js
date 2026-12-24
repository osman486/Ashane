const express = require('express');
const pg = require('pg');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT || 3000);

const DATABASE_URL = process.env.DATABASE_URL;
const SMS_API_KEY = (process.env.SMS_API_KEY || '').trim();
const SMS_PHONE = (process.env.SMS_PHONE || '79788623749').replace(/\D/g, '');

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

app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));

function formatOrderSms(payload) {
  const {
    dayLabel = 'Меню',
    customerName = 'Не указано',
    phone = '',
    address = '',
    comment = '',
    items = [],
    total = 0,
  } = payload;

  const lines = [
    `АШХАНЕ (${dayLabel})`,
    `Имя: ${customerName}`,
    phone ? `Тел: ${phone}` : null,
    address ? `Адрес: ${address}` : null,
    'Состав:',
    ...items.map((item) => `- ${item.name} x${item.qty} (${item.price * item.qty} р)`),
    `Итого: ${total} р`,
    comment ? `Коммент: ${comment}` : null,
  ].filter(Boolean);

  return lines.join('\n').slice(0, 700);
}

async function sendSmsOrder(payload) {
  if (!SMS_API_KEY) {
    console.warn('SMS_API_KEY is missing; SMS skipped');
    return { ok: false, reason: 'missing_api_key' };
  }

  const text = formatOrderSms(payload);
  const body = new URLSearchParams({
    api_id: SMS_API_KEY,
    to: SMS_PHONE,
    msg: text,
    json: '1',
  });

  const response = await fetch('https://sms.ru/sms/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.status !== 'OK') {
    console.error('SMS.ru send failed:', { status: response.status, data });
    return { ok: false, reason: 'sms_api_error', data };
  }

  return { ok: true, data };
}

app.get('/favicon.ico', (_req, res) => res.status(204).end());

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, smsConfigured: Boolean(SMS_API_KEY) });
  } catch (err) {
    console.error('Health check failed:', err);
    res.status(500).json({ ok: false });
  }
});

app.get('/api/menu', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, day_key, category, name, description, price, weight, sort_order, is_available
       FROM public.menu_items
       WHERE COALESCE(is_available, true) = true
       ORDER BY sort_order ASC, id ASC`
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
      `SELECT id, day_key, category, name, description, price, weight, sort_order, is_available
       FROM public.menu_items
       WHERE COALESCE(is_available, true) = true
         AND LOWER(COALESCE(day_key, '')) = ANY($1::text[])
       ORDER BY sort_order ASC, id ASC`,
      [candidates]
    );
    res.json({ day: rawDay, items: result.rows });
  } catch (err) {
    console.error('Menu by day load error:', err);
    res.status(500).json({ error: 'Failed to load menu for day' });
  }
});

app.post('/api/order', async (req, res) => {
  const {
    dayKey = 'today',
    dayLabel = 'Сегодня',
    customerName = '',
    phone = '',
    address = '',
    comment = '',
    items = [],
  } = req.body || {};

  const cleanName = String(customerName).trim();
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
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Order DB error:', err);
    return res.status(500).json({ error: 'Failed to save order' });
  } finally {
    client.release();
  }

  let smsResult = { ok: false };
  try {
    smsResult = await sendSmsOrder({
      dayKey,
      dayLabel,
      customerName: cleanName || 'Без имени',
      phone: cleanPhone,
      address: cleanAddress,
      comment: cleanComment,
      items: normalizedItems,
      total,
    });
  } catch (err) {
    console.error('SMS notify error:', err);
  }

  return res.json({
    ok: true,
    total,
    smsSent: Boolean(smsResult.ok),
  });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Ashhane server listening on :${PORT}`);
});