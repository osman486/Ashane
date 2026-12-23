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
app.use(express.json({ limit: '16kb' }));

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
        referer: rawRef.slice(0, 1000),
      };
    }
    return {
      kind: 'link',
      source: 'referer',
      referer: rawRef.slice(0, 1000),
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

app.listen(PORT, () => {
  console.log(`Ashhane server listening on :${PORT}`);
});