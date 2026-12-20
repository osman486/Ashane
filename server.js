const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');

process.loadEnvFile?.();

const app = express();
app.use(cors());

const DEFAULT_DB_URL = 'postgresql://gen_user:100Osman_%40@192.168.0.4:5432/default_db';
const connectionString = process.env.DATABASE_URL || DEFAULT_DB_URL;
const useSsl =
  process.env.DB_SSL === 'true' ||
  (Boolean(process.env.DATABASE_URL) && process.env.DB_SSL !== 'false');

const pool = new Pool({
  connectionString,
  ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
});

pool
  .query('SELECT 1')
  .then(() => console.log('PostgreSQL подключён (default_db)'))
  .catch((err) => console.error('PostgreSQL:', err.message));

const ALLOWED_DAYS = new Set([
  'Понедельник',
  'Вторник',
  'Среда',
  'Четверг',
  'Пятница',
]);

// Всё меню
app.get('/api/menu', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, price, category, day_of_week
       FROM menu_items
       WHERE is_available = TRUE
       ORDER BY
         CASE day_of_week
           WHEN 'Понедельник' THEN 1
           WHEN 'Вторник' THEN 2
           WHEN 'Среда' THEN 3
           WHEN 'Четверг' THEN 4
           WHEN 'Пятница' THEN 5
           ELSE 6
         END, category, name`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// Меню на конкретный день
app.get('/api/menu/:day', async (req, res) => {
  try {
    const { day } = req.params;
    if (!ALLOWED_DAYS.has(day)) {
      return res.status(400).json({ error: 'Некорректный день недели' });
    }

    const result = await pool.query(
      `SELECT id, name, price, category
       FROM menu_items
       WHERE is_available = TRUE
         AND (day_of_week = $1 OR day_of_week IS NULL)
       ORDER BY category, name`,
      [day]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// Автоопределение устройства
app.get('/', (req, res) => {
  const ua = req.headers['user-agent'] || '';
  const isMobile =
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);

  res.sendFile(path.join(__dirname, isMobile ? 'mobile.html' : 'index.html'));
});

// Раздаём только нужные публичные файлы
app.get('/robots.txt', (req, res) => {
  res.sendFile(path.join(__dirname, 'robots.txt'));
});

app.use(
  express.static(__dirname, {
    index: false,
    dotfiles: 'deny',
    setHeaders(res, filePath) {
      const ext = path.extname(filePath).toLowerCase();
      if (['.sql', '.js', '.json', '.exe', '.env'].includes(ext)) {
        res.status(403);
      }
    },
  })
);

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () =>
  console.log(`Сервер меню запущен на порту ${PORT}`)
);