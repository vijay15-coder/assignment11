
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const { stringify } = require('csv-stringify/sync');
const { body, validationResult } = require('express-validator');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 4000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'inventory.db');

app.use(cors());
app.use(express.json());

// ensure uploads dir
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);

// ensure uploads/images dir
const UPLOAD_IMAGES_DIR = path.join(UPLOAD_DIR, 'images');
if (!fs.existsSync(UPLOAD_IMAGES_DIR)) fs.mkdirSync(UPLOAD_IMAGES_DIR, { recursive: true });

// multer instances for uploads
const upload = multer({ dest: UPLOAD_DIR });
const uploadImage = multer({ dest: UPLOAD_IMAGES_DIR });

app.use('/uploads', express.static(UPLOAD_DIR));



// connect to sqlite
const db = new sqlite3.Database(DB_FILE, (err) => {
  if (err) {
    console.error('Failed to open DB', err);
    process.exit(1);
  }
});

// Initialize tables
const initSQL = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  unit TEXT,
  category TEXT,
  brand TEXT,
  stock INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  image TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS inventory_history (
  id TEXT PRIMARY KEY,
  product_id TEXT,
  old_quantity INTEGER,
  new_quantity INTEGER,
  change_date TEXT,
  user_info TEXT,
  FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE
);
`;
db.exec(initSQL, (err) => {
  if (err) console.error('Init error', err);
  else console.log('DB initialized');
});

// Helpers (promisified)
function runAsync(sql, params=[]) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function(err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}
function allAsync(sql, params=[]) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}
function getAsync(sql, params=[]) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

// Routes

// GET /api/products (supports optional ?category=&page=&limit=&sort=&order=)
// GET /api/products (supports ?category=&page=&limit=&sort=&order=)
app.get('/api/products', async (req, res) => {
  try {
    const { category, page, limit, sort, order } = req.query;
    let baseSql = 'FROM products';
    let where = '';
    const params = [];
    if (category) {
      where = ' WHERE LOWER(category) = LOWER(?)';
      params.push(category);
    }
    // Count total for pagination
    const totalRow = await getAsync(`SELECT COUNT(*) as total ${baseSql}${where}`, params);
    const total = totalRow ? totalRow.total : 0;
    // Sorting
    const sortable = ['name','stock','category','brand','created_at'];
    let orderBy = '';
    if (sort && sortable.includes(sort)) {
      orderBy = ` ORDER BY ${sort} ${order && order.toUpperCase() === 'DESC' ? 'DESC' : 'ASC'}`;
    } else {
      orderBy = ' ORDER BY name COLLATE NOCASE ASC';
    }
    // Pagination
    let limitOffset = '';
    let p = 1, l = 0;
    if (page && limit) {
      p = Math.max(1, parseInt(page));
      l = Math.max(1, parseInt(limit));
      const offset = (p-1)*l;
      limitOffset = ' LIMIT ? OFFSET ?';
      params.push(l, offset);
    }
    const sql = `SELECT * ${baseSql}${where}${orderBy}${limitOffset}`;
    const rows = await allAsync(sql, params);
    res.json({
      products: rows,
      total,
      page: p,
      pageSize: l || total
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch products' });
  }
});

// GET /api/products/search?name=
app.get('/api/products/search', async (req, res) => {
  try {
    const q = (req.query.name || '').trim();
    if (!q) {
      const rows = await allAsync('SELECT * FROM products ORDER BY name COLLATE NOCASE ASC');
      return res.json(rows);
    }
    const like = `%${q}%`;
    const rows = await allAsync('SELECT * FROM products WHERE LOWER(name) LIKE LOWER(?) ORDER BY name COLLATE NOCASE ASC', [like]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// POST /api/products (create)
app.post('/api/products', uploadImage.single('image'), [
  body('name').notEmpty(),
  body('stock').isInt({ min: 0 }).toInt(),
], async (req, res) => {
  const errors = validationResult(req);
  // debug: incoming multipart/form-data is handled by multer; removed verbose logs
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const { name, unit, category, brand, stock, status } = req.body;
  let imagePath = null;
  if (req.file) {
    const ext = path.extname(req.file.originalname) || '';
    const newName = req.file.filename + ext;
    const newPath = path.join(req.file.destination, newName);
    try { fs.renameSync(req.file.path, newPath); } catch(e){}
    imagePath = `/uploads/images/${newName}`;
  }
  try {
    const existing = await getAsync('SELECT id FROM products WHERE LOWER(name) = LOWER(?)', [name]);
    if (existing) return res.status(409).json({ error: 'Product name exists', existingId: existing.id });
    const id = uuidv4();
    const now = new Date().toISOString();
    const stat = status || (stock > 0 ? 'In Stock' : 'Out of Stock');
    await runAsync(`INSERT INTO products (id,name,unit,category,brand,stock,status,image,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id,name,unit,category,brand,stock,stat,imagePath,now,now]);
    const p = await getAsync('SELECT * FROM products WHERE id = ?', [id]);
    res.status(201).json(p);
  } catch(err){
    console.error(err);
    res.status(500).json({ error: 'Create failed' });
  }
});

// PUT /api/products/:id
app.put('/api/products/:id',
  body('name').notEmpty(),
  body('stock').isInt({ min: 0 }).toInt(),
  async (req, res) => {
    const id = req.params.id;
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const { name, unit, category, brand, stock, status, image, changedBy } = req.body;
    try {
      const existing = await getAsync('SELECT id FROM products WHERE LOWER(name) = LOWER(?) AND id != ?', [name, id]);
      if (existing) return res.status(409).json({ error: 'Name already in use', existingId: existing.id });

      const current = await getAsync('SELECT * FROM products WHERE id = ?', [id]);
      if (!current) return res.status(404).json({ error: 'Not found' });

      await runAsync(`UPDATE products SET name=?, unit=?, category=?, brand=?, stock=?, status=?, image=?, updated_at=? WHERE id=?`,
        [name, unit, category, brand, stock, status, image || null, new Date().toISOString(), id]);

      if (Number(current.stock) !== Number(stock)) {
        await runAsync(`INSERT INTO inventory_history (id,product_id,old_quantity,new_quantity,change_date,user_info) VALUES (?,?,?,?,?,?)`,
          [uuidv4(), id, Number(current.stock), Number(stock), new Date().toISOString(), changedBy || 'admin']);
      }
      const updated = await getAsync('SELECT * FROM products WHERE id = ?', [id]);
      res.json(updated);
    } catch(err){
      console.error(err);
      res.status(500).json({ error: 'Update failed' });
    }
  });

// DELETE
app.delete('/api/products/:id', async (req,res)=>{
  const id = req.params.id;
  try {
    const cur = await getAsync('SELECT id FROM products WHERE id = ?', [id]);
    if (!cur) return res.status(404).json({ error: 'Not found' });
    await runAsync('DELETE FROM products WHERE id = ?', [id]);
    res.json({ success: true });
  } catch(err){
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// GET /api/products/:id/history
app.get('/api/products/:id/history', async (req,res)=>{
  const id = req.params.id;
  try {
    const rows = await allAsync('SELECT * FROM inventory_history WHERE product_id = ? ORDER BY change_date DESC', [id]);
    res.json(rows);
  } catch(err){
    console.error(err);
    res.status(500).json({ error: 'History fetch failed' });
  }
});

// Import CSV (and generic uploads)
app.post('/api/products/import', upload.single('file'), async (req,res)=>{
  if (!req.file) return res.status(400).json({ error: 'CSV file required in field "file"' });
  try {
    const csv = fs.readFileSync(req.file.path, 'utf8');
    const records = parse(csv, { columns: true, skip_empty_lines: true, trim: true });
    const added = [];
    const skipped = [];
    const duplicates = [];
    for (const row of records) {
      const name = (row.name||'').trim();
      const unit = (row.unit||'').trim();
      const category = (row.category||'').trim();
      const brand = (row.brand||'').trim();
      const stockRaw = row.stock || '0';
      const image = (row.image||'').trim() || null;
      const status = (row.status||'').trim() || (Number(stockRaw) > 0 ? 'In Stock' : 'Out of Stock');
      if (!name || !unit || !category || !brand) {
        skipped.push({ row, reason: 'missing required fields' });
        continue;
      }
      const stock = Number(stockRaw);
      if (Number.isNaN(stock) || stock < 0) { skipped.push({ row, reason: 'invalid stock' }); continue; }
      const existing = await getAsync('SELECT id FROM products WHERE LOWER(name) = LOWER(?)', [name]);
      if (existing) { duplicates.push({ name, existingId: existing.id }); continue; }
      const id = uuidv4();
      const now = new Date().toISOString();
      await runAsync(`INSERT INTO products (id,name,unit,category,brand,stock,status,image,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id,name,unit,category,brand,stock,status,image,now,now]);
      added.push({ id, name });
    }
    // cleanup
    fs.unlinkSync(req.file.path);
    res.json({ added: added.length, skipped: skipped.length, duplicates, details: { added, skipped } });
  } catch(err){
    console.error(err);
    res.status(500).json({ error: 'Import failed' });
  }
});

// Upload product image: POST /api/products/:id/image (field 'image')
app.post('/api/products/:id/image', uploadImage.single('image'), async (req, res) => {
  const id = req.params.id;
  try {
    if (!req.file) return res.status(400).json({ error: 'Image file required in field "image"' });
    const file = req.file;
    // preserve original extension for easier browser rendering
    const ext = path.extname(file.originalname) || '';
    const newName = file.filename + ext;
    const newPath = path.join(file.destination, newName);
    fs.renameSync(file.path, newPath);

    const publicPath = `/uploads/images/${newName}`;

    // ensure product exists
    const product = await getAsync('SELECT id FROM products WHERE id = ?', [id]);
    if (!product) {
      // cleanup file
      try { fs.unlinkSync(newPath); } catch(e){}
      return res.status(404).json({ error: 'Product not found' });
    }

    // update product image column
    await runAsync('UPDATE products SET image = ?, updated_at = ? WHERE id = ?', [publicPath, new Date().toISOString(), id]);

    res.json({ image: publicPath });
  } catch (err) {
    console.error('Image upload failed', err);
    res.status(500).json({ error: 'Image upload failed' });
  }
});

// Export CSV
app.get('/api/products/export', async (req,res)=>{
  try {
    const rows = await allAsync('SELECT name,unit,category,brand,stock,status,image FROM products ORDER BY name COLLATE NOCASE ASC');
    const csv = stringify(rows, { header: true, columns: ['name','unit','category','brand','stock','status','image'] });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="products_${Date.now()}.csv"`);
    res.send(csv);
  } catch(err){
    console.error(err);
    res.status(500).json({ error: 'Export failed' });
  }
});

app.listen(PORT, ()=>console.log('Server running on port',PORT));
