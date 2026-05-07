require('dotenv').config();
const express = require('express');
const multer = require('multer');
const md5 = require('md5');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const app = express();
const PORT = process.env.PORT || 5000;

// --- 1. TiDB Connection Pool ---
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: {
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true
    }
});

// --- 2. Middleware & Storage ---
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

app.use(cors({ origin: process.env.FRONTEND_URL || "*" }));
app.use(express.json());
app.use('/uploads', express.static(uploadDir));

const upload = multer({ dest: 'uploads/' });

// --- 3. Routes ---

// Check for existing hash
app.post('/api/check-hash', async (req, res) => {
    const { hash, fileName, userId } = req.body;
    try {
        const [files] = await pool.execute('SELECT hash FROM files WHERE hash = ?', [hash]);
        if (files.length > 0) {
            await pool.execute(
                'INSERT INTO user_files (user_id, file_name, file_hash) VALUES (?, ?, ?)',
                [userId, fileName, hash]
            );
            return res.status(200).json({ duplicated: true, message: "Linked to existing file" });
        }
        res.status(200).json({ duplicated: false });
    } catch (err) {
        res.status(500).json({ error: "Database error during check" });
    }
});

// Physical Upload
app.post('/api/upload', upload.single('file'), async (req, res) => {
    const { userId, hash } = req.body;
    const file = req.file;
    if (!file) return res.status(400).json({ message: "No file uploaded" });

    try {
        await pool.execute('INSERT INTO files (hash, path, size) VALUES (?, ?, ?)', [hash, file.path, file.size]);
        await pool.execute('INSERT INTO user_files (user_id, file_name, file_hash) VALUES (?, ?, ?)', [userId, file.originalname, hash]);
        res.status(201).json({ message: "Upload successful", hash });
    } catch (err) {
        // If file already exists, cleanup and link
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        await pool.execute('INSERT INTO user_files (user_id, file_name, file_hash) VALUES (?, ?, ?)', [userId, file.originalname, hash]);
        res.status(200).json({ duplicated: true });
    }
});

// Download
app.get('/api/download/:hash', async (req, res) => {
    try {
        const [records] = await pool.execute(
            'SELECT f.path, u.file_name FROM files f JOIN user_files u ON f.hash = u.file_hash WHERE f.hash = ? LIMIT 1',
            [req.params.hash]
        );
        if (records.length === 0) return res.status(404).send("File not found");
        res.download(path.resolve(records[0].path), records[0].file_name);
    } catch (err) {
        res.status(500).send("Download error");
    }
});

// Removal with Reference Counting
app.post('/api/remove', async (req, res) => {
    const { hash, userId } = req.body;
    try {
        // 1. Remove user link
        await pool.execute('DELETE FROM user_files WHERE file_hash = ? AND user_id = ?', [hash, userId]);

        // 2. Check if others still use it
        const [others] = await pool.execute('SELECT id FROM user_files WHERE file_hash = ?', [hash]);

        if (others.length === 0) {
            const [fileMeta] = await pool.execute('SELECT path FROM files WHERE hash = ?', [hash]);
            if (fileMeta.length > 0 && fs.existsSync(fileMeta[0].path)) {
                fs.unlinkSync(fileMeta[0].path);
            }
            await pool.execute('DELETE FROM files WHERE hash = ?', [hash]);
            return res.json({ message: "File permanently deleted from cloud." });
        }
        res.json({ message: "Removed from your account." });
    } catch (err) {
        res.status(500).json({ error: "Removal failed" });
    }
});

app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`));