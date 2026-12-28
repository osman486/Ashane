const express = require('express');
const pg = require('pg');
const path = require('path');
const nodemailer = require('nodemailer');

const app = express();
const PORT = Number(process.env.PORT || 3000);

const DATABASE_URL = process.env.DATABASE_URL;
const SMS_API_KEY = (process.env.SMS_API_KEY || '').trim();
const SMS_PHONE = (process.env.SMS_PHONE || '79788623749').replace(/\D/g, '');

const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
const ORDER_EMAIL_TO = (process.env.ORDER_EMAIL_TO || SMTP_USER).trim();

if (!DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
});

const mailTransporter = (SMTP_HOST && SMTP_USER && SMTP_PASS)
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: {
        user: SMTP_USER,
        pass: SMTP_PASS,
      },
    })
  : null;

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

function formatOrderText(payload) {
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

async function sendEmailOrder(payload) {
  if (!mailTransporter || !ORDER_EMAIL_TO) {
    console.warn('SMTP is not configured; email skipped');
    return { ok: false, reason: 'missing_smtp_config' };
  }

  const text = formatOrderText(payload);
  const subject = `Новый заказ АШХАНЕ — ${payload.dayLabel || 'Меню'} (${payload.total || 0} р)`;

  try {
    await mailTransporter.sendMail({
      from: `"АШХАНЕ Заказы" <${SMTP_USER}>`,
      to: ORDER_EMAIL_TO,
      subject,
      text,
    });
    return { ok: true };
  } catch (err) {
    console.error('Email send error:', err);
    return { ok: false, reason: err.message };
  }
}

async function sendSmsOrder(payload) {
  if (!SMS_API_KEY) {
    return { ok: false, reason: 'missing_api_key' };
  }

  const text = formatOrderText(payload);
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
    res.json({
      ok: true,
      smsConfigured: Boolean(SMS_API_KEY),
      emailConfigured: Boolean(mailTransporter && ORDER_EMAIL_TO),
    });
  } catch (err) {
    console.error('Health check failed:', err);
    res.status(500).json({ ok: false });
  }
});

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
    .filter((item) => item.name.