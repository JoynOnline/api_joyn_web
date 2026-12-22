
    const { Pool } = require('pg');
    const { getDbConfig } = require('./db_config.cjs');
    const pool = new Pool({
        ...getDbConfig(),
        ssl: false
    });

    async function audit() {
        try {
            console.log('=== AUDITING POSTGRESQL 16 DATABASE SCHEMA ===\n');
            
            // 1. Get all tables in public schema
            const tablesRes = await pool.query(`
                SELECT table_name 
                FROM information_schema.tables 
                WHERE table_schema = 'public' 
                ORDER BY table_name;
            `);
            const tables = tablesRes.rows.map(r => r.table_name);
            console.log(`FOUND ${tables.length} TABLES IN PUBLIC SCHEMA:`);
            console.log(tables.join(', ') + '\n');

            // 2. For each table, get columns, constraints, row count
            for (const table of tables) {
                console.log(`-----------------------------------------------------------------`);
                console.log(`TABLE: ${table}`);
                
                // Row count
                const countRes = await pool.query(`SELECT COUNT(*) as count FROM "${table}";`);
                console.log(`Total Rows: ${countRes.rows[0].count}`);

                // Columns
                const colsRes = await pool.query(`
                    SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
                    FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = $1
                    ORDER BY ordinal_position;
                `, [table]);
                console.log('Columns:');
                for (const col of colsRes.rows) {
                    const nullable = col.is_nullable === 'YES' ? 'NULL' : 'NOT NULL';
                    const def = col.column_default ? ` DEFAULT ${col.column_default}` : '';
                    const type = col.character_maximum_length ? `${col.data_type}(${col.character_maximum_length})` : col.data_type;
                    console.log(`  - ${col.column_name}: ${type} ${nullable}${def}`);
                }

                // Indexes
                const idxRes = await pool.query(`
                    SELECT indexname, indexdef
                    FROM pg_indexes
                    WHERE schemaname = 'public' AND tablename = $1;
                `, [table]);
                if (idxRes.rows.length > 0) {
                    console.log('Indexes:');
                    for (const idx of idxRes.rows) {
                        console.log(`  * ${idx.indexname}`);
                    }
                }
            }

            // 3. Foreign Keys across all tables
            console.log(`=================================================================`);
            console.log('FOREIGN KEY CONSTRAINTS:');
            const fkRes = await pool.query(`
                SELECT
                    tc.table_name, 
                    kcu.column_name, 
                    ccu.table_name AS foreign_table_name,
                    ccu.column_name AS foreign_column_name 
                FROM 
                    information_schema.table_constraints AS tc 
                    JOIN information_schema.key_column_usage AS kcu
                      ON tc.constraint_name = kcu.constraint_name
                      AND tc.table_schema = kcu.table_schema
                    JOIN information_schema.constraint_column_usage AS ccu
                      ON ccu.constraint_name = tc.constraint_name
                      AND ccu.table_schema = tc.table_schema
                WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema='public'
                ORDER BY tc.table_name;
            `);
            for (const fk of fkRes.rows) {
                console.log(`  ${fk.table_name}.${fk.column_name} -> ${fk.foreign_table_name}.${fk.foreign_column_name}`);
            }

            process.exit(0);
        } catch (err) {
            console.error('Audit failed:', err);
            process.exit(1);
        }
    }
    audit();
    