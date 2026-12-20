const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());

// Подключение к базе данных
// В облаке используется DATABASE_URL, локально — параметры по умолчанию
const poolConfig = process.env.DATABASE_URL
  ? {
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    }
  : {
      user: 'postgres',
      host: 'localhost',
      database: 'menuA',
      password: '100Osman_@',
      port: 5432,
    };

const pool = new Pool(poolConfig);

// Проверка подключения при старте
pool.query('SELECT 1')
  .then(() => console.log('✅ PostgreSQL подключён'))
  .catch(err => console.error('❌ PostgreSQL:', err.message));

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

// --- АВТООПРЕДЕЛЕНИЕ УСТРОЙСТВА ---
app.get('/', (req, res) => {
  const ua = req.headers['user-agent'] || '';
  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  
  if (isMobile) {
    res.sendFile(path.join(__dirname, 'mobile.html'));
  } else {
    res.sendFile(path.join(__dirname, 'index.html'));
  }
});

// Раздаём статику
app.use(express.static(__dirname));

// Запуск сервера (порт берётся из переменной окружения на хостинге)
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Сервер меню запущен на порту ${PORT}`));