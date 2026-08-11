const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || "1234";

if (!process.env.DATABASE_URL) {
  console.warn("DATABASE_URL не задан. Для онлайн-режима нужна PostgreSQL база.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false }
    : false
});

app.use(express.json({ limit: "12mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    cb(null, /^image\\/(png|jpe?g|webp|gif)$/i.test(file.mimetype));
  }
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS assignments (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      map_data TEXT NOT NULL,
      time_limit INTEGER NOT NULL DEFAULT 5,
      labels JSONB NOT NULL DEFAULT '[]'::jsonb,
      share_token TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS results (
      id SERIAL PRIMARY KEY,
      assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      email TEXT NOT NULL,
      student_class TEXT NOT NULL,
      score INTEGER NOT NULL,
      total INTEGER NOT NULL,
      time_spent INTEGER NOT NULL DEFAULT 0,
      answers JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

function token() {
  return crypto.randomBytes(9).toString("base64url");
}

function cleanLabel(label) {
  return {
    id: String(label.id || crypto.randomUUID()),
    text: String(label.text || "").trim().slice(0, 120),
    x: Number(label.x),
    y: Number(label.y)
  };
}

app.post("/api/teacher/login", (req, res) => {
  if (String(req.body.password || "") !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: "Неверный пароль" });
  }
  res.json({ ok: true });
});

app.post("/api/assignments", upload.single("map"), async (req, res) => {
  try {
    if (String(req.body.teacherPassword || "") !== TEACHER_PASSWORD) {
      return res.status(401).json({ error: "Неверный пароль" });
    }
    const title = String(req.body.title || "Контурная карта").trim().slice(0, 200);
    const timeLimit = Math.max(1, Math.min(180, Number(req.body.timeLimit || 5)));
    const labels = JSON.parse(req.body.labels || "[]").map(cleanLabel).filter(x =>
      x.text && Number.isFinite(x.x) && Number.isFinite(x.y)
    );

    let mapData = req.body.mapData || "";
    if (req.file) {
      mapData = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;
    }
    if (!mapData.startsWith("data:image/")) {
      return res.status(400).json({ error: "Загрузите изображение карты" });
    }
    if (!labels.length) {
      return res.status(400).json({ error: "Добавьте хотя бы одну контрольную точку" });
    }

    const shareToken = token();
    const result = await pool.query(
      `INSERT INTO assignments(title,map_data,time_limit,labels,share_token)
       VALUES($1,$2,$3,$4,$5)
       RETURNING id,title,time_limit,share_token,created_at`,
      [title, mapData, timeLimit, JSON.stringify(labels), shareToken]
    );

    res.json({
      ...result.rows[0],
      shareUrl: `${req.protocol}://${req.get("host")}/task/${shareToken}`
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось сохранить задание" });
  }
});

app.get("/api/assignments/:token", async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT id,title,map_data,time_limit,labels,share_token FROM assignments WHERE share_token=$1`,
      [req.params.token]
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Задание не найдено" });
    const a = r.rows[0];
    res.json({
      id: a.id,
      title: a.title,
      mapData: a.map_data,
      timeLimit: a.time_limit,
      labels: a.labels
    });
  } catch (e) {
    res.status(500).json({ error: "Ошибка сервера" });
  }
});

app.post("/api/assignments/:token/results", async (req, res) => {
  try {
    const a = await pool.query(
      `SELECT id, labels FROM assignments WHERE share_token=$1`,
      [req.params.token]
    );
    if (!a.rows[0]) return res.status(404).json({ error: "Задание не найдено" });

    const firstName = String(req.body.firstName || "").trim().slice(0, 100);
    const lastName = String(req.body.lastName || "").trim().slice(0, 100);
    const email = String(req.body.email || "").trim().slice(0, 200);
    const studentClass = String(req.body.studentClass || "").trim().slice(0, 50);
    const answers = Array.isArray(req.body.answers) ? req.body.answers : [];
    const targets = a.rows[0].labels || [];
    if (!firstName || !lastName || !email || !studentClass) {
      return res.status(400).json({ error: "Заполните все поля" });
    }

    let score = 0;
    const tolerance = 7;
    const checked = answers.map(ans => {
      const target = targets.find(t => String(t.id) === String(ans.labelId));
      if (!target) return { ...ans, isCorrect: false };
      const x = Number(ans.x), y = Number(ans.y);
      const dist = Math.hypot(x - Number(target.x), y - Number(target.y));
      const ok = Number.isFinite(dist) && dist <= tolerance;
      if (ok) score++;
      return { ...ans, isCorrect: ok };
    });

    const total = targets.length;
    const timeSpent = Math.max(0, Math.floor(Number(req.body.timeSpent || 0)));

    const saved = await pool.query(
      `INSERT INTO results
       (assignment_id,first_name,last_name,email,student_class,score,total,time_spent,answers)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id,score,total,time_spent,answers,created_at`,
      [a.rows[0].id, firstName, lastName, email, studentClass, score, total, timeSpent, JSON.stringify(checked)]
    );

    res.json({
      score,
      total,
      timeSpent,
      answers: checked,
      resultId: saved.rows[0].id
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Не удалось сохранить результат" });
  }
});

app.get("/api/results", async (req, res) => {
  try {
    if (String(req.query.password || "") !== TEACHER_PASSWORD) {
      return res.status(401).json({ error: "Неверный пароль" });
    }
    const r = await pool.query(`
      SELECT r.id, a.title, r.first_name, r.last_name, r.email,
             r.student_class, r.score, r.total, r.time_spent, r.created_at
      FROM results r
      JOIN assignments a ON a.id=r.assignment_id
      ORDER BY r.score DESC, r.created_at DESC
    `);
    res.json(r.rows);
  } catch (e) {
    res.status(500).json({ error: "Не удалось загрузить результаты" });
  }
});

app.get("/task/:token", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`Server started on port ${PORT}`)))
  .catch(err => {
    console.error("DB initialization failed:", err);
    process.exit(1);
  });
