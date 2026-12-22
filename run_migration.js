const { Pool } = require('pg');
const { getDbConfig } = require('./db_config.cjs');
const pool = new Pool(getDbConfig());

async function run() {
  try {
    await pool.query('ALTER TABLE parties ADD COLUMN IF NOT EXISTS party_number INT');
    await pool.query('ALTER TABLE parties ADD COLUMN IF NOT EXISTS party_code VARCHAR(50)');
    await pool.query('ALTER TABLE items ADD COLUMN IF NOT EXISTS item_number INT');
    await pool.query('ALTER TABLE items ADD COLUMN IF NOT EXISTS item_code VARCHAR(50)');
    console.log('✓ Columns confirmed in PostgreSQL.');

    const pRes = await pool.query('SELECT id, name FROM parties WHERE party_number IS NULL OR party_number = 0 ORDER BY created_at ASC');
    console.log('Found', pRes.rows.length, 'parties missing party_number.');
    let maxP = await pool.query('SELECT COALESCE(MAX(party_number), 1000) AS max_num FROM parties');
    let pNum = parseInt(maxP.rows[0].max_num, 10);
    if (pNum < 1000) pNum = 1000;
    for (const r of pRes.rows) {
      pNum++;
      await pool.query('UPDATE parties SET party_number = $1, party_code = $2 WHERE id = $3', [pNum, 'PRT-' + pNum, r.id]);
      console.log('Assigned Party:', r.name, '-> PRT-' + pNum);
    }

    const iRes = await pool.query('SELECT id, name FROM items WHERE item_number IS NULL OR item_number = 0 ORDER BY created_at ASC');
    console.log('Found', iRes.rows.length, 'items missing item_number.');
    let maxI = await pool.query('SELECT COALESCE(MAX(item_number), 1000) AS max_num FROM items');
    let iNum = parseInt(maxI.rows[0].max_num, 10);
    if (iNum < 1000) iNum = 1000;
    for (const r of iRes.rows) {
      iNum++;
      await pool.query('UPDATE items SET item_number = $1, item_code = $2 WHERE id = $3', [iNum, 'ITM-' + iNum, r.id]);
      console.log('Assigned Item:', r.name, '-> ITM-' + iNum);
    }

    // Verify
    const verifyP = await pool.query('SELECT id, name, party_number, party_code FROM parties LIMIT 5');
    console.log('Sample Parties in DB:', verifyP.rows);
    const verifyI = await pool.query('SELECT id, name, item_number, item_code FROM items LIMIT 5');
    console.log('Sample Items in DB:', verifyI.rows);

  } catch(e) {
    console.error('DB Script Error:', e);
  } finally {
    await pool.end();
  }
}
run();
