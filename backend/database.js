let sqlite3;
try {
    sqlite3 = require('sqlite3').verbose();
} catch (e) {
    console.log('[DB] sqlite3 module not found or failed to load. This is fine if using Postgres.');
}
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');

const asyncLocalStorage = new AsyncLocalStorage();

// Load Config
let config = { dbType: 'sqlite' };
try {
    const baseDir = process.pkg ? process.cwd() : path.join(__dirname, '..');
    const configData = fs.readFileSync(path.join(baseDir, 'config/config.json'));
    config = JSON.parse(configData);
} catch (e) { 
    console.log('Config file not found or invalid, checking environment variables...');
}

// ---- Environment Variable Overrides (Neon / Render / Docker) ----
// DATABASE_URL takes top priority (Neon standard connection string)
if (process.env.DATABASE_URL) {
    config.dbType = 'postgres';
    config.postgres = { connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } };
    console.log('[DB] Using DATABASE_URL (Neon/Render Postgres mode).');
} else if (process.env.DB_TYPE) {
    config.dbType = process.env.DB_TYPE;
    if (config.dbType === 'postgres' && config.postgres) {
        config.postgres.host = process.env.PGHOST || config.postgres.host;
        config.postgres.user = process.env.PGUSER || config.postgres.user;
        config.postgres.password = process.env.PGPASSWORD || config.postgres.password;
        config.postgres.database = process.env.PGDATABASE || config.postgres.database;
        config.postgres.port = process.env.PGPORT || config.postgres.port;
    }
}

let db;
const CURRENT_VERSION = 160;

if (config.dbType === 'postgres') {
    const poolConfig = {
        ...(typeof config.postgres === 'object' ? config.postgres : {}),
        max: 8,  // Neon paid Starter = 25 total connections; 8 per Render instance leaves
                 // headroom for multiple instances, startup migrations, and admin queries.
        connectionTimeoutMillis: 10000, // 10s max wait for acquiring a pool client
        idleTimeoutMillis: 15000, // close idle connections after 15s so dead sockets are dropped
        statement_timeout: 20000, // 20s statement timeout to prevent hung queries from freezing connection
        query_timeout: 20000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
        allowExitOnIdle: false
    };
    if (typeof config.postgres === 'string') {
        poolConfig.connectionString = config.postgres;
    }
    const pool = new Pool(poolConfig);

    // Prevent Node process crash from unhandled error when Neon drops idle connections
    pool.on('error', (err) => {
        console.warn('[DB Pool] Connection drop detected (Neon asleep / restarting):', err.message);
    });

    function isTransientDbError(err) {
        if (!err) return false;
        const msg = (err.message || '').toLowerCase();
        const code = err.code || '';
        if (
            code === 'ECONNRESET' ||
            code === 'ETIMEDOUT' ||
            code === 'ECONNREFUSED' ||
            code === 'EHOSTUNREACH' ||
            code === 'ENOTFOUND' ||
            code === '57P01' || // admin_shutdown
            code === '57P02' || // crash_shutdown
            code === '57P03' || // cannot_connect_now
            code === '53300' || // too_many_connections
            code === '53400' || // configuration_limit_exceeded
            code === '08000' || // connection_exception
            code === '08001' || // sqlclient_unable_to_establish_sqlconnection
            code === '08003' || // connection_does_not_exist
            code === '08004' || // sqlserver_rejected_establishment_of_sqlconnection
            code === '08006' || // connection_failure
            code === '08P01'    // protocol_violation
        ) {
            return true;
        }
        if (
            msg.includes('connection terminated') ||
            msg.includes('timeout') ||
            msg.includes('neon') ||
            msg.includes('endpoint is disabled') ||
            msg.includes('wake up') ||
            msg.includes('refused') ||
            msg.includes('reset') ||
            msg.includes('econnreset') ||
            msg.includes('etimedout') ||
            msg.includes('econnrefused') ||
            msg.includes('client has already been released') ||
            msg.includes('too many clients') ||
            msg.includes('remaining connection slots are reserved') ||
            msg.includes('connection limit exceeded') ||
            msg.includes('terminating connection due to administrator command') ||
            msg.includes('sorry, too many clients already') ||
            msg.includes('closed the connection unexpectedly')
        ) {
            return true;
        }
        return false;
    }

    async function acquireClientWithRetry(maxRetries = 4) {
        let attempt = 0;
        while (true) {
            attempt++;
            try {
                const client = await pool.connect();
                return client;
            } catch (err) {
                if (attempt >= maxRetries || !isTransientDbError(err)) {
                    console.error(`[DB] Connection failed after ${attempt} attempt(s):`, err.message);
                    throw err;
                }
                const delay = Math.min(800 * Math.pow(1.5, attempt - 1), 3000);
                console.warn(`[DB] Neon database waking up (attempt ${attempt}/${maxRetries}): ${err.message}. Retrying in ${Math.round(delay)}ms...`);
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }

    async function executeWithRetry(operation, maxRetries = 3) {
        let attempt = 0;
        while (true) {
            attempt++;
            try {
                return await operation();
            } catch (err) {
                if (attempt >= maxRetries || !isTransientDbError(err)) {
                    throw err;
                }
                const delay = Math.min(600 * Math.pow(1.5, attempt - 1), 2500);
                console.warn(`[DB Query] Neon reconnecting (attempt ${attempt}/${maxRetries}): ${err.message}. Retrying in ${Math.round(delay)}ms...`);
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }

    // Compatibility Wrapper for Postgres to mimic sqlite3 API
    // IMPORTANT: search_path does NOT include 'public' as a fallback.
    // Each tenant schema is fully isolated — queries must only see their own schema's data.
    // The only exception is 'public' itself, which stores shared system tables (companies, tech_users).
    function searchPathFor(schema) {
        // For the shared public schema, use public only.
        // For tenant schemas (t_xxx), use ONLY that schema — no public fallback.
        return schema === 'public' ? '"public"' : `"${schema}"`;
    }

    db = {
        pool: pool,
        acquireClientWithRetry: acquireClientWithRetry,
        executeWithRetry: executeWithRetry,
        asyncLocalStorage: asyncLocalStorage,
        run: function(sql, params, callback) {
            if (typeof params === 'function') { callback = params; params = []; }
            const pgSql = translateSql(sql);
            const schema = asyncLocalStorage.getStore() || 'public';
            
            executeWithRetry(async () => {
                let client;
                let clientErr = null;
                try {
                    client = await acquireClientWithRetry();
                    await client.query(`SET search_path TO ${searchPathFor(schema)}`);
                    const res = await client.query(pgSql, params);
                    return { 
                        lastID: res.rows.length > 0 ? res.rows[0].id : null, 
                        changes: res.rowCount 
                    };
                } catch (err) {
                    clientErr = err;
                    throw err;
                } finally {
                    if (client) client.release(clientErr);
                }
            })
            .then(ctx => {
                if (callback) callback.call(ctx, null);
            })
            .catch(err => {
                if (callback) callback(err);
            });
        },
        get: function(sql, params, callback) {
            if (typeof params === 'function') { callback = params; params = []; }
            const pgSql = translateSql(sql);
            const schema = asyncLocalStorage.getStore() || 'public';
            
            executeWithRetry(async () => {
                let client;
                let clientErr = null;
                try {
                    client = await acquireClientWithRetry();
                    await client.query(`SET search_path TO ${searchPathFor(schema)}`);
                    const res = await client.query(pgSql, params);
                    return res.rows[0];
                } catch (err) {
                    clientErr = err;
                    throw err;
                } finally {
                    if (client) client.release(clientErr);
                }
            })
            .then(row => {
                if (callback) callback(null, row);
            })
            .catch(err => {
                if (callback) callback(err);
            });
        },
        all: function(sql, params, callback) {
            if (typeof params === 'function') { callback = params; params = []; }
            const pgSql = translateSql(sql);
            const schema = asyncLocalStorage.getStore() || 'public';
            
            executeWithRetry(async () => {
                let client;
                let clientErr = null;
                try {
                    client = await acquireClientWithRetry();
                    await client.query(`SET search_path TO ${searchPathFor(schema)}`);
                    const res = await client.query(pgSql, params);
                    return res.rows;
                } catch (err) {
                    clientErr = err;
                    throw err;
                } finally {
                    if (client) client.release(clientErr);
                }
            })
            .then(rows => {
                if (callback) callback(null, rows);
            })
            .catch(err => {
                if (callback) callback(err);
            });
        },
        serialize: function(fn) { fn(); }, // Postgres is pool-based, serialize is dummy
        prepare: function(sql) {
            const pgSql = translateSql(sql);
            return {
                run: (params) => {
                    const schema = asyncLocalStorage.getStore() || 'public';
                    return executeWithRetry(async () => {
                        let client;
                        let clientErr = null;
                        try {
                            client = await acquireClientWithRetry();
                            await client.query(`SET search_path TO ${searchPathFor(schema)}`);
                            return await client.query(pgSql, params);
                        } catch (err) {
                            clientErr = err;
                            throw err;
                        } finally {
                            if (client) client.release(clientErr);
                        }
                    });
                },
                finalize: () => {}
            };
        },
        // ── withTransaction: run a callback with all queries on ONE client ──────
        // Works for both Postgres (real transaction) and is shimmed for SQLite.
        // Usage: await db.withTransaction(async (q) => { await q('SQL', [params]); ... })
        // Returns { lastID, rows } of the LAST query executed inside.
        withTransaction: async function(fn, maxRetries = 3) {
            const schema = asyncLocalStorage.getStore() || 'public';
            let attempt = 0;
            while (true) {
                attempt++;
                let client;
                let clientErr = null;
                try {
                    client = await acquireClientWithRetry();
                    await client.query(`SET search_path TO ${searchPathFor(schema)}`);
                    await client.query('BEGIN');
                    // q() runs a query on the pinned client, returns { lastID, rows }
                    const q = async (sql, params = []) => {
                        const res = await client.query(translateSql(sql), params);
                        return {
                            lastID: res.rows.length > 0 ? res.rows[0].id : null,
                            rows: res.rows,
                            rowCount: res.rowCount
                        };
                    };
                    const result = await fn(q);
                    await client.query('COMMIT');
                    return result;
                } catch (err) {
                    clientErr = err;
                    if (client) {
                        try { await client.query('ROLLBACK'); } catch (_) {}
                    }
                    if (attempt < maxRetries && isTransientDbError(err)) {
                        const delay = Math.min(800 * Math.pow(1.5, attempt - 1), 3000);
                        console.warn(`[DB Transaction] Neon asleep / connection lost during transaction (attempt ${attempt}/${maxRetries}): ${err.message}. Retrying transaction in ${Math.round(delay)}ms...`);
                        await new Promise(r => setTimeout(r, delay));
                        continue;
                    }
                    throw err;
                } finally {
                    if (client) client.release(clientErr);
                }
            }
        }
    };
    
    // Add create schema helper
    db.createCompanySchema = async function(prefix) {
        if (!prefix || !/^[A-Za-z0-9]+$/.test(prefix)) throw new Error('Invalid prefix format');
        const schemaName = 't_' + prefix.toLowerCase();
        
        let client;
        let clientErr = null;
        try {
            client = await acquireClientWithRetry();
            await client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
            await client.query(`SET search_path TO "${schemaName}", public`);
            
            // Await schema creation sequentially to guarantee tables exist before returning
            for (const sql of schema) {
                await client.query(translateSql(sql));
            }

            // Guarantee atomic receipt_no sequence, resilient trigger function, and trigger
            await client.query(`CREATE SEQUENCE IF NOT EXISTS receipt_no_seq START WITH 1`).catch(() => {});
            await client.query(`
                CREATE OR REPLACE FUNCTION assign_receipt_no()
                RETURNS TRIGGER AS $$
                BEGIN
                    IF NEW.receipt_no IS NULL THEN
                        BEGIN
                            NEW.receipt_no := nextval('receipt_no_seq');
                        EXCEPTION WHEN OTHERS THEN
                            SELECT COALESCE(MAX(receipt_no), 0) + 1 INTO NEW.receipt_no FROM transactions;
                        END;
                    END IF;
                    RETURN NEW;
                END;
                $$ LANGUAGE plpgsql;
            `).catch(() => {});
            await client.query(`DROP TRIGGER IF EXISTS trg_assign_receipt_no ON transactions`).catch(() => {});
            await client.query(`
                CREATE TRIGGER trg_assign_receipt_no
                BEFORE INSERT ON transactions
                FOR EACH ROW
                EXECUTE FUNCTION assign_receipt_no()
            `).catch(() => {});

            // Run seed data / migrations in this new schema
            await new Promise((resolve) => {
                asyncLocalStorage.run(schemaName, () => {
                    initDb(); // the CREATE TABLEs will be no-ops
                    setTimeout(resolve, 1500); // Give migrations time to finish
                });
            });
        } catch (err) {
            clientErr = err;
            throw err;
        } finally {
            if (client) client.release(clientErr);
        }
        return schemaName;
    };

    // ── Startup migration: ensure all existing t_* schemas have every table ──
    // This fixes "relation does not exist" errors when new tables are added to
    // the schema array after companies were already provisioned.
    db.ensureAllTenantSchemas = async function() {
        let client;
        let clientErr = null;
        try {
            client = await acquireClientWithRetry();
            const result = await client.query(
                `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 't\\_%' ESCAPE '\\' ORDER BY schema_name`
            );
            const tenantSchemas = result.rows.map(r => r.schema_name);
            client.release();
            client = null;

            for (const schemaName of tenantSchemas) {
                let c2;
                let c2Err = null;
                try {
                    c2 = await acquireClientWithRetry();
                    await c2.query(`SET search_path TO "${schemaName}", public`);
                    for (const sql of schema) {
                        try {
                            await c2.query(translateSql(sql));
                        } catch (e) {
                            // ignore "already exists" type errors, log others
                            if (!e.message.includes('already exists') && !e.message.includes('duplicate')) {
                                console.warn(`[MIGRATE] ${schemaName} - ${e.message.split('\n')[0]}`);
                            }
                        }
                    }

                    // Guarantee receipt_no sequence and resilient trigger (do NOT overwrite running/recycled sequence)
                    await c2.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS receipt_no INTEGER`).catch(() => {});
                    await c2.query(`CREATE SEQUENCE IF NOT EXISTS receipt_no_seq START WITH 1`).catch(() => {});
                    await c2.query(`
                        CREATE OR REPLACE FUNCTION assign_receipt_no()
                        RETURNS TRIGGER AS $$
                        BEGIN
                            IF NEW.receipt_no IS NULL THEN
                                BEGIN
                                    NEW.receipt_no := nextval('receipt_no_seq');
                                EXCEPTION WHEN OTHERS THEN
                                    SELECT COALESCE(MAX(receipt_no), 0) + 1 INTO NEW.receipt_no FROM transactions;
                                END;
                            END IF;
                            RETURN NEW;
                        END;
                        $$ LANGUAGE plpgsql;
                    `).catch(() => {});
                    await c2.query(`DROP TRIGGER IF EXISTS trg_assign_receipt_no ON transactions`).catch(() => {});
                    await c2.query(`
                        CREATE TRIGGER trg_assign_receipt_no
                        BEFORE INSERT ON transactions
                        FOR EACH ROW
                        EXECUTE FUNCTION assign_receipt_no()
                    `).catch(() => {});

                    console.log(`[MIGRATE] Schema "${schemaName}" tables & receipt_no sequence verified OK.`);
                } catch (e) {
                    c2Err = e;
                    console.error(`[MIGRATE] Failed to migrate "${schemaName}":`, e.message);
                } finally {
                    if (c2) c2.release(c2Err);
                }
            }
        } catch (e) {
            clientErr = e;
            console.error('[MIGRATE] ensureAllTenantSchemas failed:', e.message);
        } finally {
            if (client) client.release(clientErr);
        }
    };

    console.log('Using PostgreSQL database at', config.postgres.host);
} else {
    // Guard: if sqlite3 failed to load (e.g. native compile error on Linux/Railway),
    // throw a clear error instead of crashing with a confusing TypeError.
    if (!sqlite3) {
        console.error('[DB] FATAL: sqlite3 native module is not available and no DATABASE_URL is set.');
        console.error('[DB] If you are deploying to a cloud host (Railway, Render, etc.), please set the DATABASE_URL environment variable to a PostgreSQL connection string (e.g. from Neon.tech).');
        process.exit(1);
    }
    const baseDir = process.pkg ? process.cwd() : path.join(__dirname, '..');
    const dataDir = path.join(baseDir, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    // ===== PER-COMPANY SQLite DATABASE FACTORY =====
    // Each company prefix gets its own isolated .db file.
    // e.g. prefix 'JOM' -> data/jomish_jom.db
    //      prefix 'public' -> data/jomish.db (legacy / default)
    const sqliteDbCache = new Map(); // prefix -> sqlite3.Database

    function openSqliteDb(prefix) {
        const safePrefix = (prefix || 'public').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (sqliteDbCache.has(safePrefix)) return sqliteDbCache.get(safePrefix);

        // Use legacy filename for 'public' so existing data is not lost
        const dbFileName = (safePrefix === 'public')
            ? (config.sqlite?.dbName || 'jomish.db')
            : `jomish_${safePrefix}.db`;
        const dbPath = path.join(dataDir, dbFileName);

        // Bulletproof restore: apply staged restore file if present
        const restorePath = dbPath + '.restore';
        if (fs.existsSync(restorePath)) {
            try {
                console.log(`[STARTUP] Applying database restore for '${safePrefix}'...`);
                fs.copyFileSync(restorePath, dbPath);
                if (fs.existsSync(dbPath + '-wal')) fs.unlinkSync(dbPath + '-wal');
                if (fs.existsSync(dbPath + '-shm')) fs.unlinkSync(dbPath + '-shm');
                fs.unlinkSync(restorePath);
                console.log(`[STARTUP] Restore for '${safePrefix}' successful.`);
            } catch (e) {
                console.error(`[STARTUP] Failed to apply restore for '${safePrefix}':`, e.message);
            }
        }

        const sqliteInstance = new sqlite3.Database(dbPath, (err) => {
            if (err) { console.error(`FATAL: Could not open SQLite db for '${safePrefix}':`, err.message); process.exit(1); }
            console.log(`[DB] Opened SQLite database for '${safePrefix}' at ${dbPath}`);
        });

        // Performance & reliability PRAGMAs
        sqliteInstance.serialize(() => {
            sqliteInstance.run('PRAGMA journal_mode = WAL');
            sqliteInstance.run('PRAGMA busy_timeout = 15000');
            sqliteInstance.run('PRAGMA synchronous = NORMAL');
            sqliteInstance.run('PRAGMA cache_size = -32000');
            sqliteInstance.run('PRAGMA foreign_keys = ON');
            sqliteInstance.run('PRAGMA wal_autocheckpoint = 500');
            sqliteInstance.run('PRAGMA temp_store = MEMORY');
            sqliteInstance.run('PRAGMA mmap_size = 268435456');
            sqliteInstance.run('PRAGMA wal_checkpoint(TRUNCATE)', (err) => {
                if (!err) console.log(`[DB] WAL checkpoint complete for '${safePrefix}'.`);
            });
        });

        // Periodic WAL checkpoint
        setInterval(() => { sqliteInstance.run('PRAGMA wal_checkpoint(PASSIVE)'); }, 5 * 60 * 1000);

        sqliteInstance.dbPath = dbPath;
        sqliteDbCache.set(safePrefix, sqliteInstance);
        return sqliteInstance;
    }

    // Open the public/default db immediately so initDb() runs at startup
    openSqliteDb('public');

    // ===== PROXY: routes all db calls to the correct per-prefix SQLite =====
    // The active prefix comes from asyncLocalStorage (set by the middleware in server.js)
    db = new Proxy({}, {
        get(_, method) {
            if (method === 'asyncLocalStorage') return asyncLocalStorage;
            if (method === 'dbPath') {
                const prefix = asyncLocalStorage.getStore() || 'public';
                return openSqliteDb(prefix).dbPath;
            }
            if (method === '_sqliteDbCache') return sqliteDbCache;
            if (method === '_openSqliteDb') return openSqliteDb;
            if (method === 'createCompanySchema') {
                // Return the SQLite company provisioner function
                return async function(prefix) {
                    if (!prefix || !/^[A-Za-z0-9]+$/.test(prefix)) throw new Error('Invalid prefix format');
                    const safePrefix = prefix.toLowerCase();
                    const schemaName = 't_' + safePrefix;

                    // Open (or create) the company .db file — this registers it in sqliteDbCache
                    openSqliteDb(schemaName);

                    // Run initDb() and checkMigrations() within the context of the new company db
                    await new Promise((resolve, reject) => {
                        asyncLocalStorage.run(schemaName, () => {
                            try {
                                initDb();
                                // Give SQLite a moment to finish the serialize queue before resolving
                                setTimeout(resolve, 800);
                            } catch (e) {
                                reject(e);
                            }
                        });
                    });

                    console.log('[DB] SQLite schema provisioned for company prefix ' + prefix + ' -> data/jomish_t' + safePrefix + '.db');
                    return schemaName;
                };
            }
            if (method === 'ensureAllTenantSchemas') {
                // In SQLite mode, each company .db already gets initDb() run when opened.
                // For companies loaded from existing .db files, initDb is called on openSqliteDb.
                // Return a no-op async function — nothing to do here.
                return async function() {
                    const dataDir = path.join(process.pkg ? process.cwd() : path.join(__dirname, '..'), 'data');
                    if (!fs.existsSync(dataDir)) return;
                    const files = fs.readdirSync(dataDir).filter(f => f.startsWith('jomish_t') && f.endsWith('.db'));
                    for (const file of files) {
                        const prefix = file.replace('jomish_', '').replace('.db', '');
                        openSqliteDb(prefix);
                        await new Promise(resolve => asyncLocalStorage.run(prefix, () => { initDb(); setTimeout(resolve, 500); }));
                        console.log(`[MIGRATE] SQLite schema for "${prefix}" verified.`);
                    }
                };
            }
            if (method === 'withTransaction') {
                // SQLite shim: wrap callback in serialize + BEGIN/COMMIT
                return async function(fn) {
                    const prefix = asyncLocalStorage.getStore() || 'public';
                    const activeDb = openSqliteDb(prefix);
                    return new Promise(async (resolve, reject) => {
                        activeDb.serialize(async () => {
                            activeDb.run('BEGIN');
                            try {
                                // q() executes query inside activeDb transaction. For SELECT it uses all() so rows are populated.
                                const q = (sql, params = []) => new Promise((res2, rej2) => {
                                    const isSelect = typeof sql === 'string' && sql.trim().toUpperCase().startsWith('SELECT');
                                    if (isSelect) {
                                        activeDb.all(sql, params, (err, rows) => {
                                            if (err) rej2(err);
                                            else res2({ lastID: null, rowCount: rows ? rows.length : 0, rows: rows || [] });
                                        });
                                    } else {
                                        activeDb.run(sql, params, function(err) {
                                            if (err) rej2(err);
                                            else res2({ lastID: this.lastID, rowCount: this.changes, rows: [] });
                                        });
                                    }
                                });
                                const result = await fn(q);
                                activeDb.run('COMMIT', (err) => {
                                    if (err) { activeDb.run('ROLLBACK'); reject(err); }
                                    else resolve(result);
                                });
                            } catch (err) {
                                activeDb.run('ROLLBACK');
                                reject(err);
                            }
                        });
                    });
                };
            }
            return (...args) => {
                const prefix = asyncLocalStorage.getStore() || 'public';
                const activeDb = openSqliteDb(prefix);
                if (typeof activeDb[method] !== 'function') return undefined;
                return activeDb[method](...args);
            };
        }
    });

    console.log(`[DB] SQLite multi-tenant mode active. Databases in: ${dataDir}/`);
}

// Convert '?' to '$1, $2' for Postgres
function translateSql(sql) {
    if (config.dbType !== 'postgres') return sql;
    let index = 1;
    let newSql = sql.replace(/\?/g, () => `$${index++}`);
    
    // Convert SQLite datetime functions to PostgreSQL equivalents
    // datetime('now') -> NOW()
    newSql = newSql.replace(/datetime\('now'\)/gi, 'NOW()');
    // datetime('now', '-N seconds/minutes/hours/days') -> NOW() - INTERVAL 'N seconds'
    newSql = newSql.replace(/datetime\('now',\s*'(-?\d+)\s+(\w+)'\)/gi, (_, n, unit) => `NOW() - INTERVAL '${Math.abs(parseInt(n))} ${unit}'`);
    // strftime('%Y-%m', col) -> TO_CHAR(col, 'YYYY-MM')
    newSql = newSql.replace(/strftime\('%Y-%m',\s*([^)]+)\)/gi, "TO_CHAR($1, 'YYYY-MM')");
    // strftime('%Y-%m-%d', col) -> TO_CHAR(col, 'YYYY-MM-DD')
    newSql = newSql.replace(/strftime\('%Y-%m-%d',\s*([^)]+)\)/gi, "TO_CHAR($1, 'YYYY-MM-DD')");
    // date('now') -> CURRENT_DATE
    newSql = newSql.replace(/date\('now'\)/gi, 'CURRENT_DATE');
    
    // Convert SQLite INSERT OR IGNORE -> Postgres INSERT ... ON CONFLICT DO NOTHING
    const hadInsertOrIgnore = /INSERT\s+OR\s+IGNORE\s+INTO/gi.test(sql);
    newSql = newSql.replace(/INSERT\s+OR\s+IGNORE\s+INTO/gi, 'INSERT INTO');
    if (hadInsertOrIgnore && !newSql.toUpperCase().includes('ON CONFLICT')) {
        newSql += ' ON CONFLICT DO NOTHING';
    }

    // Convert SQLite INSERT OR REPLACE -> Postgres INSERT ... ON CONFLICT (...) DO UPDATE SET
    newSql = newSql.replace(/INSERT\s+OR\s+REPLACE\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*(\([^)]+\))/gi, (_, table, cols, vals) => {
        const colList = cols.split(',').map(c => c.trim());
        const pkCol = colList.find(c => c === 'id' || c === 'key') || colList[0];
        const setCols = colList.filter(c => c !== pkCol).map(c => `${c} = EXCLUDED.${c}`).join(', ');
        return `INSERT INTO ${table} (${cols}) VALUES ${vals} ON CONFLICT (${pkCol}) DO UPDATE SET ${setCols}`;
    });
    
    // Only append RETURNING id for tables that actually have a SERIAL id column
    // Tables WITHOUT id: roles_config, devices, app_settings, system_info, system_meta
    const noIdTables = ['roles_config', 'devices', 'app_settings', 'system_info', 'system_meta'];
    const isInsert = newSql.trim().toUpperCase().startsWith('INSERT');
    const hasReturning = newSql.toUpperCase().includes('RETURNING');
    const hasOnConflictNothing = hadInsertOrIgnore; // INSERT OR IGNORE -> never needs RETURNING
    const hasOnConflictUpdate = newSql.toUpperCase().includes('ON CONFLICT') && newSql.toUpperCase().includes('DO UPDATE');
    const targetsNoIdTable = noIdTables.some(t => newSql.toLowerCase().includes(t));
    
    if (isInsert && !hasReturning && !targetsNoIdTable && !hasOnConflictNothing && !hasOnConflictUpdate) {
        newSql += ' RETURNING id';
    }
    return newSql;
}

// Unified Table Initialization
const schema = [
    `CREATE TABLE IF NOT EXISTS system_info (key TEXT PRIMARY KEY, value TEXT)`,
    `CREATE TABLE IF NOT EXISTS employees (
        id SERIAL PRIMARY KEY,
        first_name TEXT, last_name TEXT, email TEXT, password TEXT,
        role TEXT, department TEXT, salary REAL, qr_hash TEXT,
        is_active INTEGER DEFAULT 1, employee_code TEXT, username TEXT UNIQUE,
        photo_base64 TEXT, profile_color TEXT DEFAULT '#4F46E5',
        layout_type TEXT DEFAULT 'LANDSCAPE', next_pay_date TIMESTAMP, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        can_see_dashboard INTEGER DEFAULT 0, can_see_hr INTEGER DEFAULT 0, can_see_attendance INTEGER DEFAULT 0,
        can_see_sme INTEGER DEFAULT 0, can_see_pos INTEGER DEFAULT 0, can_see_secretary INTEGER DEFAULT 0,
        can_see_transport INTEGER DEFAULT 0, can_see_hardware INTEGER DEFAULT 0, can_see_system_users INTEGER DEFAULT 0,
        can_see_schedules INTEGER DEFAULT 0, nickname TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS attendance_logs (
        id SERIAL PRIMARY KEY, employee_id INTEGER, 
        scan_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP, scan_type TEXT,
        latitude REAL, longitude REAL, status TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS transactions (
        id SERIAL PRIMARY KEY, transaction_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        amount REAL, type TEXT, description TEXT, recorded_by INTEGER, receipt_no INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS recycled_transaction_ids (
        id INTEGER PRIMARY KEY
    )`,
    `CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY, name TEXT, category TEXT, 
        price REAL, stock INTEGER, barcode TEXT,
        barcode_end TEXT, photo_base64 TEXT, buying_price REAL DEFAULT 0,
        track_stock INTEGER DEFAULT 1,
        low_stock_threshold INTEGER DEFAULT 10
    )`,
    `CREATE TABLE IF NOT EXISTS pos_orders (
        id SERIAL PRIMARY KEY, cashier_id INTEGER, total_amount REAL,
        order_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP, transaction_id INTEGER,
        payment_method TEXT DEFAULT 'CASH', amount_paid REAL DEFAULT 0,
        buyer_name TEXT, buyer_phone TEXT, served_by TEXT, waiter_id INTEGER,
        invoice_number INTEGER, discount_amount REAL DEFAULT 0, client_uuid TEXT,
        split_cash_amount REAL DEFAULT 0, split_second_amount REAL DEFAULT 0, split_second_method TEXT DEFAULT '',
        split_first_method TEXT DEFAULT 'CASH'
    )`,
    `CREATE TABLE IF NOT EXISTS schedules (
        id SERIAL PRIMARY KEY, employee_id INTEGER, shift_date TEXT,
        start_time TEXT, end_time TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS roles_config (
        role_name TEXT PRIMARY KEY, can_see_dashboard INTEGER DEFAULT 0,
        can_see_hr INTEGER DEFAULT 0, can_see_attendance INTEGER DEFAULT 0,
        can_see_sme INTEGER DEFAULT 0, can_see_pos INTEGER DEFAULT 0,
        can_see_secretary INTEGER DEFAULT 0, can_see_transport INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS shifts (
        id SERIAL PRIMARY KEY, opened_by INTEGER, open_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        closed_by INTEGER, close_time TIMESTAMP, status TEXT DEFAULT 'OPEN'
    )`,
    `CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY, device_name TEXT, device_type TEXT,
        ip_address TEXT, last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP, status TEXT DEFAULT 'ONLINE',
        company_schema TEXT DEFAULT 'public'
    )`,
    `CREATE TABLE IF NOT EXISTS app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT)`,
    `CREATE TABLE IF NOT EXISTS employee_notes (
        id SERIAL PRIMARY KEY, employee_id INTEGER, note_text TEXT,
        note_type TEXT DEFAULT 'GENERAL', created_by INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS expense_categories (
        id SERIAL PRIMARY KEY, name TEXT UNIQUE, budget_limit REAL DEFAULT 0,
        color TEXT DEFAULT '#6366F1'
    )`,
    `CREATE TABLE IF NOT EXISTS notices (
        id SERIAL PRIMARY KEY, title TEXT, content TEXT, 
        author_role TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS calendar_events (
        id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT,
        event_date TEXT NOT NULL, start_time TEXT, end_time TEXT,
        event_type TEXT DEFAULT 'Meeting', color TEXT DEFAULT '#4F46E5',
        minutes TEXT,
        created_by INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS email_messages (
        id SERIAL PRIMARY KEY, message_uid TEXT UNIQUE,
        from_address TEXT, from_name TEXT, subject TEXT,
        body_preview TEXT, received_at TIMESTAMP,
        is_read INTEGER DEFAULT 0, fetched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS internal_messages (
        id SERIAL PRIMARY KEY, from_id INTEGER, to_id INTEGER,
        subject TEXT, content TEXT, is_read INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS sold_barcodes (
        barcode TEXT PRIMARY KEY, product_id INTEGER, 
        transaction_id INTEGER, sold_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS credit_records (
        id SERIAL PRIMARY KEY, buyer_name TEXT, buyer_phone TEXT, pos_order_id INTEGER,
        total_amount REAL, amount_paid REAL, balance REAL, promised_date TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS deliveries (
        id SERIAL PRIMARY KEY,
        order_id INTEGER,
        client_name TEXT,
        client_phone TEXT,
        client_location TEXT,
        status TEXT DEFAULT 'PENDING',
        payment_type TEXT DEFAULT 'CASH',
        total_amount REAL DEFAULT 0,
        pos_order_id INTEGER,
        driver_id INTEGER,
        driver_name TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS shift_assignments (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        shift_date   TEXT NOT NULL,
        slot         TEXT NOT NULL,
        start_time   TEXT NOT NULL,
        end_time     TEXT NOT NULL,
        assigned_by  INTEGER,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS payroll_records (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER,
        month_year TEXT,
        amount REAL,
        transaction_id INTEGER,
        paid_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS system_meta (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS petty_cash (
        id SERIAL PRIMARY KEY,
        shift_id INTEGER,
        purpose TEXT,
        amount REAL,
        recorded_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS product_barcodes (
        id SERIAL PRIMARY KEY,
        product_id INTEGER,
        barcode TEXT,
        source TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER,
        subscription TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS order_items (
        id SERIAL PRIMARY KEY,
        pos_order_id INTEGER NOT NULL,
        product_id INTEGER,
        product_name TEXT,
        qty INTEGER,
        price REAL,
        total REAL
    )`,
    `CREATE TABLE IF NOT EXISTS stock_movements (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL,
        product_name TEXT,
        movement_type TEXT NOT NULL,
        qty INTEGER NOT NULL,
        stock_before INTEGER,
        stock_after INTEGER,
        note TEXT,
        performed_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS cashier_shifts (
        id SERIAL PRIMARY KEY,
        cashier_id INTEGER,
        start_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        end_time TIMESTAMP,
        start_cash REAL DEFAULT 0,
        end_cash REAL DEFAULT 0,
        counted_cash REAL DEFAULT 0,
        difference REAL DEFAULT 0,
        cash_sales REAL DEFAULT 0,
        momo_sales REAL DEFAULT 0,
        total_sales REAL DEFAULT 0,
        expenses REAL DEFAULT 0,
        cash_in REAL DEFAULT 0,
        discount_amount REAL DEFAULT 0,
        invoice_collected REAL DEFAULT 0,
        status TEXT DEFAULT 'OPEN'
    )`,
    `CREATE TABLE IF NOT EXISTS product_categories (
        id SERIAL PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        icon TEXT DEFAULT 'fa-solid fa-tag',
        color TEXT DEFAULT '#3b82f6',
        display_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS order_returns (
        id SERIAL PRIMARY KEY,
        receipt_no INTEGER,
        pos_order_id INTEGER,
        product_id INTEGER,
        product_name TEXT,
        qty INTEGER,
        refund_amount REAL,
        refund_method TEXT DEFAULT 'CASH',
        reason TEXT,
        processed_by TEXT,
        return_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS creditors (
        id SERIAL PRIMARY KEY,
        supplier_name TEXT NOT NULL,
        contact_person TEXT,
        phone TEXT,
        invoice_no TEXT,
        total_amount REAL DEFAULT 0,
        amount_paid REAL DEFAULT 0,
        balance REAL DEFAULT 0,
        due_date TEXT,
        status TEXT DEFAULT 'PENDING',
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS kitchen_tokens (
        id SERIAL PRIMARY KEY,
        token_number INTEGER NOT NULL,
        token_code TEXT,
        pos_order_id INTEGER,
        table_label TEXT,
        server_name TEXT,
        items_summary TEXT,
        items_json TEXT,
        notes TEXT,
        status TEXT DEFAULT 'PENDING',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`
];

function initDb() {
    db.serialize(() => {
        schema.forEach(sql => {
            // Convert SERIAL to INTEGER PRIMARY KEY AUTOINCREMENT for SQLite
            let execSql = sql;
            if (config.dbType !== 'postgres') {
                execSql = execSql.replace(/SERIAL PRIMARY KEY/g, 'INTEGER PRIMARY KEY AUTOINCREMENT');
                execSql = execSql.replace(/TIMESTAMP/g, 'DATETIME');
            }
            db.run(execSql);
        });
        checkMigrations();
    });
}

function checkMigrations() {
    db.get(`SELECT value FROM system_info WHERE key = 'version'`, (err, row) => {
        const v = row ? parseInt(row.value) : 0;
        if (v < CURRENT_VERSION) {
            console.log(`Migrating database from ${v} to ${CURRENT_VERSION}...`);
            runMigrations(v);
        }
    });
}

function runMigrations(fromVersion) {
    if (fromVersion < 100) {
        const seedRoles = [
            ['CEO', 1, 1, 1, 1, 1], ['HR', 1, 1, 1, 1, 1],
            ['Supervisor', 0, 0, 1, 0, 0], ['Cashier', 1, 0, 0, 0, 1], ['Security', 0, 0, 1, 0, 0]
        ];
        seedRoles.forEach(r => db.run('INSERT INTO roles_config (role_name, can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos) VALUES (?,?,?,?,?,?) ON CONFLICT (role_name) DO NOTHING', r));
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "100"]);
    }
    if (fromVersion < 101) {
        db.run("ALTER TABLE employees ADD COLUMN is_sick INTEGER DEFAULT 0");
        db.run("ALTER TABLE employees ADD COLUMN is_present INTEGER DEFAULT 0");
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "101"], () => {
            console.log("Migration to v101 complete: Added sickness and presence tracking.");
        });
    }
    if (fromVersion < 102) {
        // Dashboard access: CEO, HR, Cashier only. Supervisor and Security cannot see it.
        db.run('UPDATE roles_config SET can_see_dashboard = 1 WHERE role_name IN ("CEO", "HR", "Cashier")');
        db.run('UPDATE roles_config SET can_see_dashboard = 0 WHERE role_name NOT IN ("CEO", "HR", "Cashier")');
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "102"], () => {
            console.log("Migration to v102 complete: Dashboard restricted to CEO, HR, Cashier.");
        });
    }
    if (fromVersion < 103) {
        db.run("ALTER TABLE products ADD COLUMN photo_base64 TEXT");
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "103"], () => {
            console.log("Migration to v103 complete: Added photo_base64 to products.");
        });
    }
    if (fromVersion < 104) {
        db.run("ALTER TABLE products ADD COLUMN barcode_end TEXT");
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "104"], () => {
            console.log("Migration to v104 complete: Added barcode_end to products.");
        });
    }
    if (fromVersion < 105) {
        // Seed auto-barcode counter — start above any existing barcodes
        db.get('SELECT MAX(CAST(barcode_end AS INTEGER)) as mx FROM products WHERE barcode_end IS NOT NULL', (err, row) => {
            let startAt = 1000;
            if (row && row.mx && !isNaN(row.mx)) startAt = Math.max(startAt, row.mx + 1);
            db.run(`INSERT OR IGNORE INTO app_settings (setting_key, setting_value) VALUES ('next_barcode', ?)`, [startAt.toString()]);
        });
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "105"], () => {
            console.log("Migration to v105 complete: Auto-barcode counter seeded.");
        });
    }
    if (fromVersion < 106) {
        // Remove UNIQUE constraint from products.barcode — rebuild table
        // Clean up any leftover temp table from a previously failed attempt
        db.run(`DROP TABLE IF EXISTS products_rebuild`, () => {
            db.run(`CREATE TABLE products_rebuild (
                id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, category TEXT,
                price REAL, stock INTEGER, barcode TEXT,
                barcode_end TEXT, photo_base64 TEXT
            )`, () => {
                db.run(`INSERT INTO products_rebuild SELECT id, name, category, price, stock, barcode, barcode_end, photo_base64 FROM products`, (err) => {
                    if (err) { console.error('Migration v106 copy error:', err.message); return; }
                    db.run(`DROP TABLE IF EXISTS products`, () => {
                        db.run(`ALTER TABLE products_rebuild RENAME TO products`, () => {
                            // Also clean up the old products_new if it exists from earlier attempts
                            db.run(`DROP TABLE IF EXISTS products_new`, () => {
                                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "106"], () => {
                                    console.log("Migration to v106 complete: Removed UNIQUE constraint from products.barcode.");
                                });
                            });
                        });
                    });
                });
            });
        });
    }
    if (fromVersion < 107) {
        db.run("ALTER TABLE roles_config ADD COLUMN can_see_secretary INTEGER DEFAULT 0", () => {});
        db.run(`INSERT INTO roles_config (role_name, can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos, can_see_secretary) VALUES ('Receptionist', 1, 0, 1, 0, 0, 1) ON CONFLICT (role_name) DO NOTHING`);
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "107"], () => {
            console.log("Migration to v107 complete: Added Secretary Hub (Calendar + Email).");
        });
    }
    if (fromVersion < 108) {
        // Secretary Hub is EXCLUSIVE to Receptionist — remove from CEO/HR
        db.run('UPDATE roles_config SET can_see_secretary = 0 WHERE role_name != "Receptionist"');
        db.run(`UPDATE roles_config SET can_see_secretary = 1 WHERE role_name = 'Receptionist'`);
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "108"], () => {
            console.log("Migration to v108 complete: Secretary Hub locked to Receptionist + Internal Messaging.");
        });
    }
    if (fromVersion < 109) {
        // === PERFORMANCE INDEXES for 50K+ users ===
        // Employee lookups
        db.run('CREATE INDEX IF NOT EXISTS idx_emp_email ON employees(email)');
        db.run('CREATE INDEX IF NOT EXISTS idx_emp_username ON employees(username)');
        db.run('CREATE INDEX IF NOT EXISTS idx_emp_role ON employees(role)');
        db.run('CREATE INDEX IF NOT EXISTS idx_emp_active ON employees(is_active)');
        db.run('CREATE INDEX IF NOT EXISTS idx_emp_code ON employees(employee_code)');
        // Attendance — most queried table at scale
        db.run('CREATE INDEX IF NOT EXISTS idx_att_empid ON attendance_logs(employee_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_att_time ON attendance_logs(scan_time)');
        db.run('CREATE INDEX IF NOT EXISTS idx_att_type ON attendance_logs(scan_type)');
        db.run('CREATE INDEX IF NOT EXISTS idx_att_emp_time ON attendance_logs(employee_id, scan_time)');
        // Transactions
        db.run('CREATE INDEX IF NOT EXISTS idx_txn_date ON transactions(transaction_date)');
        db.run('CREATE INDEX IF NOT EXISTS idx_txn_type ON transactions(type)');
        db.run('CREATE INDEX IF NOT EXISTS idx_txn_by ON transactions(recorded_by)');
        // Products
        db.run('CREATE INDEX IF NOT EXISTS idx_prod_barcode ON products(barcode)');
        db.run('CREATE INDEX IF NOT EXISTS idx_prod_category ON products(category)');
        db.run('CREATE INDEX IF NOT EXISTS idx_prod_name ON products(name)');
        // POS Orders
        db.run('CREATE INDEX IF NOT EXISTS idx_orders_date ON pos_orders(order_date)');
        db.run('CREATE INDEX IF NOT EXISTS idx_orders_cashier ON pos_orders(cashier_id)');
        // Schedules
        db.run('CREATE INDEX IF NOT EXISTS idx_sched_empid ON schedules(employee_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_sched_date ON schedules(shift_date)');
        // Messages
        db.run('CREATE INDEX IF NOT EXISTS idx_msg_from ON internal_messages(from_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_msg_to ON internal_messages(to_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_msg_read ON internal_messages(is_read)');
        db.run('CREATE INDEX IF NOT EXISTS idx_msg_created ON internal_messages(created_at)');
        // Calendar
        db.run('CREATE INDEX IF NOT EXISTS idx_cal_date ON calendar_events(event_date)');
        db.run('CREATE INDEX IF NOT EXISTS idx_cal_creator ON calendar_events(created_by)');
        // Emails
        db.run('CREATE INDEX IF NOT EXISTS idx_email_uid ON email_messages(message_uid)');
        db.run('CREATE INDEX IF NOT EXISTS idx_email_read ON email_messages(is_read)');
        db.run('CREATE INDEX IF NOT EXISTS idx_email_date ON email_messages(received_at)');
        // Notes
        db.run('CREATE INDEX IF NOT EXISTS idx_notes_emp ON employee_notes(employee_id)');

        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "109"], () => {
            console.log("Migration to v109 complete: Added 30+ performance indexes for 50K+ user scale.");
        });
    }
    if (fromVersion < 110) {
        db.run(`CREATE TABLE IF NOT EXISTS sold_barcodes (
            barcode TEXT PRIMARY KEY, product_id INTEGER, 
            transaction_id INTEGER, sold_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`, () => {
            db.run('CREATE INDEX IF NOT EXISTS idx_sold_product ON sold_barcodes(product_id)');
            db.run('CREATE INDEX IF NOT EXISTS idx_sold_txn ON sold_barcodes(transaction_id)');
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "110"], () => {
                console.log("Migration to v110 complete: Unique barcode tracking enabled.");
            });
        });
    }
    if (fromVersion < 111) {
        db.run("ALTER TABLE products ADD COLUMN buying_price REAL DEFAULT 0", (err) => {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "111"], () => {
                console.log("Migration to v111 complete: Added buying_price to products.");
            });
        });
    }
    if (fromVersion < 112) {
        db.run("ALTER TABLE pos_orders ADD COLUMN payment_method TEXT DEFAULT 'CASH'");
        db.run("ALTER TABLE pos_orders ADD COLUMN amount_paid REAL DEFAULT 0", () => {
            db.run('CREATE INDEX IF NOT EXISTS idx_credit_buyer ON credit_records(buyer_name)');
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "112"], () => {
                console.log("Migration to v112 complete: Added payment methods and credit_records.");
            });
        });
    }
    if (fromVersion < 113) {
        db.run("ALTER TABLE credit_records ADD COLUMN buyer_phone TEXT", (err) => {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "113"], () => {
                console.log("Migration to v113 complete: Added buyer_phone to credit_records.");
            });
        });
    }
    if (fromVersion < 114) {
        db.run("ALTER TABLE credit_records ADD COLUMN promised_date TEXT", (err) => {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "114"], () => {
                console.log("Migration to v114 complete: Added promised_date to credit_records.");
            });
        });
    }
    if (fromVersion < 115) {
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "115"], () => {
            console.log("Migration to v115 skipped (Transport module removed).");
        });
    }
    if (fromVersion < 116) {
        db.run("ALTER TABLE transactions ADD COLUMN payment_status TEXT DEFAULT 'PAID'", () => {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "116"], () => {
                console.log("Migration to v116 complete: payment_status added.");
            });
        });
    }
    if (fromVersion < 117) {
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "117"], () => {
            console.log("Migration to v117 skipped (Transport role removed).");
        });
    }
    if (fromVersion < 118) {
        db.run("ALTER TABLE calendar_events ADD COLUMN minutes TEXT", (err) => {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "118"], () => {
                console.log("Migration to v118 complete: Added meeting minutes to calendar.");
            });
        });
    }
    if (fromVersion < 119) {
        db.run(`CREATE TABLE IF NOT EXISTS shift_assignments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            employee_id INTEGER NOT NULL,
            shift_date   TEXT NOT NULL,
            slot         TEXT NOT NULL,
            start_time   TEXT NOT NULL,
            end_time     TEXT NOT NULL,
            assigned_by  INTEGER,
            created_at   DATETIME DEFAULT (datetime('now'))
        )`, (err) => {
            if (err && !err.message.includes('already exists')) {
                console.error('[Migration v119] shift_assignments error:', err.message); return;
            }
            db.run('CREATE INDEX IF NOT EXISTS idx_sa_date ON shift_assignments(shift_date)');
            db.run('CREATE INDEX IF NOT EXISTS idx_sa_emp ON shift_assignments(employee_id)');
            db.run('CREATE INDEX IF NOT EXISTS idx_sa_emp_date ON shift_assignments(employee_id, shift_date)');
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "119"], () => {
                console.log("Migration to v119 complete: shift_assignments table with fairness tracking.");
            });
        });
    }
    if (fromVersion < 120) {
        db.run(`CREATE TABLE IF NOT EXISTS payroll_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            employee_id INTEGER,
            month_year TEXT,
            amount REAL,
            transaction_id INTEGER,
            paid_at DATETIME DEFAULT (datetime('now'))
        )`, (err) => {
            if (err) console.error('[Migration v120] payroll_records error:', err.message);
            db.run('CREATE INDEX IF NOT EXISTS idx_payroll_emp_month ON payroll_records(employee_id, month_year)');
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "120"], () => {
                console.log("Migration to v120 complete: Added payroll_records table.");
            });
        });
    }
    if (fromVersion < 121) {
        db.run("ALTER TABLE roles_config ADD COLUMN can_see_transport INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE roles_config ADD COLUMN can_see_hardware INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE roles_config ADD COLUMN can_see_system_users INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE roles_config ADD COLUMN can_see_schedules INTEGER DEFAULT 0", () => {
            // Ensure core admin roles exist and have full access to prevent lockouts
            const adminRoles = ['CEO', 'Admin', 'HR'];
            adminRoles.forEach(role => {
                db.run(`INSERT INTO roles_config (role_name, can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos, can_see_secretary, can_see_transport, can_see_hardware, can_see_system_users, can_see_schedules) 
                        VALUES (?, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1) 
                        ON CONFLICT(role_name) DO UPDATE SET 
                        can_see_dashboard=1, can_see_hr=1, can_see_attendance=1, can_see_sme=1, can_see_pos=1, 
                        can_see_secretary=1, can_see_transport=1, can_see_hardware=1, can_see_system_users=1, can_see_schedules=1`, [role]);
            });
            
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "121"], () => {
                console.log("Migration to v121 complete: Added expanded role permissions and ensured admin access.");
            });
        });
    }
    if (fromVersion < 122) {
        db.run(`INSERT INTO roles_config (role_name)
                SELECT DISTINCT role FROM employees 
                WHERE role IS NOT NULL 
                AND role NOT IN (SELECT role_name FROM roles_config)`, (err) => {
            if (err) console.error('[Migration v122] Sync roles error:', err.message);
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "122"], () => {
                console.log("Migration to v122 complete: Synced all unique employee roles into roles_config.");
            });
        });
    }
    if (fromVersion < 123) {
        db.run("ALTER TABLE employees ADD COLUMN next_pay_date TIMESTAMP", (err) => {
            if (err) console.error('[Migration v123] next_pay_date error:', err.message);
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "123"], () => {
                console.log("Migration to v123 complete: Added next_pay_date to employees.");
            });
        });
    }

    if (fromVersion < 124) {
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "124"], () => {
            console.log("Migration to v124 complete.");
        });
    }
    if (fromVersion < 125) {
        if (config.dbType === 'postgres') {
            db.run('ALTER TABLE product_barcodes DROP CONSTRAINT product_barcodes_barcode_key', (err) => {
                if (err) console.error('[Migration v125] Error dropping constraint:', err.message);
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "125"], () => {
                    console.log("Migration to v125 complete: Removed UNIQUE constraint on product_barcodes in Postgres.");
                });
            });
        } else {
            // SQLite migration
            db.run('CREATE TABLE product_barcodes_new (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER, barcode TEXT, source TEXT)', (err) => {
                if (err) return console.error('[Migration v125] SQLite create error:', err.message);
                db.run('INSERT INTO product_barcodes_new SELECT id, product_id, barcode, source FROM product_barcodes', (err) => {
                    if (err) return console.error('[Migration v125] SQLite insert error:', err.message);
                    db.run('DROP TABLE product_barcodes', (err) => {
                        if (err) return console.error('[Migration v125] SQLite drop error:', err.message);
                        db.run('ALTER TABLE product_barcodes_new RENAME TO product_barcodes', (err) => {
                            if (err) return console.error('[Migration v125] SQLite rename error:', err.message);
                            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "125"], () => {
                                console.log("Migration to v125 complete: Removed UNIQUE constraint on product_barcodes in SQLite.");
                            });
                        });
                    });
                });
            });
        }
    }
    if (fromVersion < 126) {
        // Add company_schema column to devices table for multi-company device isolation
        db.run("ALTER TABLE devices ADD COLUMN company_schema TEXT DEFAULT 'public'", (err) => {
            if (err && !err.message.includes('duplicate column')) {
                console.error('[Migration v126] Error adding company_schema to devices:', err.message);
            }
        });
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ["version", "126"], () => {
            console.log("Migration to v126 complete: Added company_schema to devices table.");
        });
    }
    if (fromVersion < 127) {
        // Seed ALL standard roles into roles_config with correct permissions.
        // This fixes existing company schemas where System Technician had no entry,
        // causing new company logins to only see the Dashboard.
        const fullRoles = [
            ['CEO',                1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['Admin',              1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['HR',                 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['System Technician',  1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['Supervisor',         0, 0, 1, 0, 0, 0, 0, 0, 0, 1],
            ['Cashier',            1, 0, 0, 0, 1, 0, 0, 0, 0, 0],
            ['Security',           0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
            ['Receptionist',       1, 0, 1, 0, 0, 1, 0, 0, 0, 0]
        ];
        let pending = fullRoles.length;
        fullRoles.forEach(r => {
            db.run(
                `INSERT INTO roles_config
                    (role_name, can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos,
                     can_see_secretary, can_see_transport, can_see_hardware, can_see_system_users, can_see_schedules)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(role_name) DO UPDATE SET
                     can_see_dashboard       = CASE WHEN roles_config.can_see_dashboard = 1       THEN 1 ELSE excluded.can_see_dashboard END,
                     can_see_hr              = CASE WHEN roles_config.can_see_hr = 1              THEN 1 ELSE excluded.can_see_hr END,
                     can_see_attendance      = CASE WHEN roles_config.can_see_attendance = 1      THEN 1 ELSE excluded.can_see_attendance END,
                     can_see_sme             = CASE WHEN roles_config.can_see_sme = 1             THEN 1 ELSE excluded.can_see_sme END,
                     can_see_pos             = CASE WHEN roles_config.can_see_pos = 1             THEN 1 ELSE excluded.can_see_pos END,
                     can_see_secretary       = CASE WHEN roles_config.can_see_secretary = 1       THEN 1 ELSE excluded.can_see_secretary END,
                     can_see_transport       = CASE WHEN roles_config.can_see_transport = 1       THEN 1 ELSE excluded.can_see_transport END,
                     can_see_hardware        = CASE WHEN roles_config.can_see_hardware = 1        THEN 1 ELSE excluded.can_see_hardware END,
                     can_see_system_users    = CASE WHEN roles_config.can_see_system_users = 1    THEN 1 ELSE excluded.can_see_system_users END,
                     can_see_schedules       = CASE WHEN roles_config.can_see_schedules = 1       THEN 1 ELSE excluded.can_see_schedules END`,
                r,
                () => {
                    pending--;
                    if (pending === 0) {
                        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '127'], () => {
                            console.log('Migration to v127 complete: Seeded all standard roles with correct permissions.');
                        });
                    }
                }
            );
        });
    }
    if (fromVersion < 128) {
        // === COMPOSITE / COVERING INDEXES for common filter+sort patterns ===
        // Employees filtered by active status AND role (used in shift modal, login)
        db.run('CREATE INDEX IF NOT EXISTS idx_emp_active_role ON employees(is_active, role)');
        // Transactions filtered by date AND type (finance summary, SME tab)
        db.run('CREATE INDEX IF NOT EXISTS idx_txn_date_type ON transactions(transaction_date, type)');
        // POS orders by date and status (delivery queries, COD filter)
        db.run('CREATE INDEX IF NOT EXISTS idx_orders_date_status ON pos_orders(order_date, status)');
        // Attendance recent-first ordering (the UI shows last 50 scans ordered DESC)
        db.run('CREATE INDEX IF NOT EXISTS idx_att_scan_desc ON attendance_logs(scan_time DESC)');
        // Credit records sorted by buyer and date
        db.run('CREATE INDEX IF NOT EXISTS idx_credit_buyer_date ON credit_records(buyer_name, created_at)');
        // Shift assignments covering lookup (slot+date used together in timetable grid)
        db.run('CREATE INDEX IF NOT EXISTS idx_sa_slot_date ON shift_assignments(slot, shift_date)');
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '128'], () => {
            console.log('Migration to v128 complete: Added 6 composite/covering indexes for scale.');
        });
    }
    if (fromVersion < 129) {
        // Add is_suspended column so HR can pause an account without full termination
        db.run("ALTER TABLE employees ADD COLUMN is_suspended INTEGER DEFAULT 0", (err) => {
            if (err && !err.message.includes('duplicate column')) {
                console.error('[Migration v129]', err.message);
            }
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '129'], () => {
                console.log('Migration to v129 complete: Added is_suspended column to employees.');
            });
        });
    }
    if (fromVersion < 130) {
        // Add per-employee permission columns so each user can have granular access
        const permCols = [
            'can_see_dashboard', 'can_see_hr', 'can_see_attendance', 'can_see_sme',
            'can_see_pos', 'can_see_secretary', 'can_see_transport',
            'can_see_hardware', 'can_see_system_users', 'can_see_schedules', 'nickname'
        ];
        // For postgres, we must run these synchronously to avoid race conditions.
        let i = 0;
        function runNextMigration() {
            if (i >= permCols.length) {
                // Done adding columns, now run the back-fill
                db.run(`
                    UPDATE employees SET
                        can_see_dashboard    = COALESCE(can_see_dashboard,    (SELECT rc.can_see_dashboard    FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_hr           = COALESCE(can_see_hr,           (SELECT rc.can_see_hr           FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_attendance   = COALESCE(can_see_attendance,   (SELECT rc.can_see_attendance   FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_sme          = COALESCE(can_see_sme,          (SELECT rc.can_see_sme          FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_pos          = COALESCE(can_see_pos,          (SELECT rc.can_see_pos          FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_secretary    = COALESCE(can_see_secretary,    (SELECT rc.can_see_secretary    FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_transport    = COALESCE(can_see_transport,    (SELECT rc.can_see_transport    FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_hardware     = COALESCE(can_see_hardware,     (SELECT rc.can_see_hardware     FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_system_users = COALESCE(can_see_system_users, (SELECT rc.can_see_system_users FROM roles_config rc WHERE rc.role_name = employees.role)),
                        can_see_schedules    = COALESCE(can_see_schedules,    (SELECT rc.can_see_schedules    FROM roles_config rc WHERE rc.role_name = employees.role))
                `, (err) => {
                    if (err) console.error('[Migration v130] Error updating backfill:', err.message);
                    else console.log('[Migration v130] Backfill complete.');
                    // Always mark version complete even if backfill had issues; v131 will re-run it
                    db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '130'], () => {
                        console.log('Migration to v130 complete: Added per-employee permission matrix.');
                    });
                });
                return;
            }
            const col = permCols[i++];
            db.run(`ALTER TABLE employees ADD COLUMN ${col} INTEGER DEFAULT NULL`, (err) => {
                if (err && !err.message.includes('duplicate column') && !err.message.includes('already exists')) {
                    console.error(`[Migration v130] Error adding ${col}:`, err.message);
                }
                runNextMigration();
            });
        }
        runNextMigration();
    }

    if (fromVersion < 131) {
        // v131: Safe re-run of the backfill in case v130 had a race condition on Postgres.
        db.run(`
            UPDATE employees SET
                can_see_dashboard    = COALESCE(can_see_dashboard,    (SELECT rc.can_see_dashboard    FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_hr           = COALESCE(can_see_hr,           (SELECT rc.can_see_hr           FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_attendance   = COALESCE(can_see_attendance,   (SELECT rc.can_see_attendance   FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_sme          = COALESCE(can_see_sme,          (SELECT rc.can_see_sme          FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_pos          = COALESCE(can_see_pos,          (SELECT rc.can_see_pos          FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_secretary    = COALESCE(can_see_secretary,    (SELECT rc.can_see_secretary    FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_transport    = COALESCE(can_see_transport,    (SELECT rc.can_see_transport    FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_hardware     = COALESCE(can_see_hardware,     (SELECT rc.can_see_hardware     FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_system_users = COALESCE(can_see_system_users, (SELECT rc.can_see_system_users FROM roles_config rc WHERE rc.role_name = employees.role)),
                can_see_schedules    = COALESCE(can_see_schedules,    (SELECT rc.can_see_schedules    FROM roles_config rc WHERE rc.role_name = employees.role))
        `, (err) => {
            if (err) console.error('[Migration v131] Error updating backfill:', err.message);
            else {
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '131'], () => {
                    console.log('Migration to v131 complete: Re-ran backfill to fix missing employee permissions.');
                });
            }
        });
    }

    if (fromVersion < 132) {
        // v132: Add driver_id and driver_name to deliveries table (missing from original schema)
        const deliveryCols = [
            'driver_id INTEGER',
            'driver_name TEXT'
        ];
        deliveryCols.forEach(colDef => {
            const colName = colDef.split(' ')[0];
            db.run(`ALTER TABLE deliveries ADD COLUMN ${colDef}`, (err) => {
                if (err && !err.message.includes('duplicate column') && !err.message.includes('already exists')) {
                    console.error(`[Migration v132] Error adding deliveries.${colName}:`, err.message);
                }
            });
        });
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '132'], () => {
            console.log('Migration to v132 complete: Added driver_id and driver_name to deliveries.');
        });
    }

    if (fromVersion < 133) {
        // v133: Ensure email_messages table exists for Secretary Portal (missing in older databases)
        db.run(`CREATE TABLE IF NOT EXISTS email_messages (
            id SERIAL PRIMARY KEY, message_uid TEXT UNIQUE,
            from_address TEXT, from_name TEXT, subject TEXT,
            body_preview TEXT, received_at TIMESTAMP,
            is_read INTEGER DEFAULT 0, fetched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`, (err) => {
            if (err) {
                if (!err.message.includes('already exists')) {
                    console.error('[Migration v133] Error creating email_messages:', err.message);
                }
            } else {
                db.run('CREATE INDEX IF NOT EXISTS idx_email_uid ON email_messages(message_uid)');
                db.run('CREATE INDEX IF NOT EXISTS idx_email_read ON email_messages(is_read)');
                db.run('CREATE INDEX IF NOT EXISTS idx_email_date ON email_messages(received_at)');
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '133'], () => {
                    console.log('Migration to v133 complete: Ensured email_messages table exists.');
                });
            }
        });
    }

    if (fromVersion < 134) {
        const sql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS order_items (
                id SERIAL PRIMARY KEY,
                pos_order_id INTEGER NOT NULL,
                product_id INTEGER,
                product_name TEXT,
                qty INTEGER,
                price REAL,
                total REAL
            )`
            : `CREATE TABLE IF NOT EXISTS order_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pos_order_id INTEGER NOT NULL,
                product_id INTEGER,
                product_name TEXT,
                qty INTEGER,
                price REAL,
                total REAL
            )`;
        db.run(sql, (err) => {
            if (err) {
                if (!err.message.includes('already exists')) {
                    console.error('[Migration v134] Error creating order_items:', err.message);
                }
            } else {
                db.run('CREATE INDEX IF NOT EXISTS idx_order_items_pos_order ON order_items(pos_order_id)');
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '134'], () => {
                    console.log('Migration to v134 complete: Added order_items table for receipt drill-down.');
                });
            }
        });
    }

    if (fromVersion < 135) {
        // v135: Fix nickname column type in Postgres (was accidentally added as INTEGER in v130)
        if (config.dbType === 'postgres') {
            db.run('ALTER TABLE employees ALTER COLUMN nickname TYPE TEXT USING nickname::text', (err) => {
                if (err) console.error('[Migration v135] Error altering nickname to TEXT:', err.message);
                else {
                    db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '135'], () => {
                        console.log('Migration to v135 complete: Fixed nickname column type to TEXT.');
                    });
                }
            });
        } else {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '135'], () => {
                console.log('Migration to v135 complete: Skipped SQLite (TEXT in INTEGER column allowed).');
            });
        }
    }

    if (fromVersion < 136) {
        // v136: Drop UNIQUE constraint on employees.email
        // Email is just contact info — login uses username/employee_code only.
        // This prevents false "email already taken" errors when adding staff.
        if (config.dbType === 'postgres') {
            db.run('ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_email_key', (err) => {
                if (err) console.error('[Migration v136] Error dropping email unique constraint:', err.message);
                else console.log('[Migration v136] Dropped UNIQUE constraint on employees.email (Postgres).');
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '136'], () => {
                    console.log('Migration to v136 complete: email column is no longer unique.');
                });
            });
        } else {
            // SQLite: just bump version; SQLite rebuild is complex and email uniqueness rarely triggers
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '136'], () => {
                console.log('Migration to v136 complete (SQLite: email uniqueness skipped, handled in app layer).');
            });
        }
    }

    if (fromVersion < 137) {
        // v137: Enforce correct role permissions:
        //   Manager  = same as CEO (full access)
        //   Cashier  = POS Register + Finance Hub (can_see_pos + can_see_sme) only
        //   Supervisor = Finance Hub + Expenses (can_see_sme only) + Schedules
        // Column order: role_name, dashboard, hr, attendance, sme, pos, secretary, transport, hardware, system_users, schedules
        const v137Roles = [
            ['CEO',        1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['Manager',    1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['Admin',      1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            ['HR',         1, 1, 1, 0, 0, 0, 0, 0, 1, 1],
            ['Cashier',    0, 0, 0, 1, 1, 0, 0, 0, 0, 0],
            ['Supervisor', 0, 0, 0, 1, 0, 0, 0, 0, 0, 1],
        ];
        let pending137 = v137Roles.length;
        v137Roles.forEach(r => {
            db.run(
                `INSERT INTO roles_config
                     (role_name, can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos,
                      can_see_secretary, can_see_transport, can_see_hardware, can_see_system_users, can_see_schedules)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(role_name) DO UPDATE SET
                     can_see_dashboard    = excluded.can_see_dashboard,
                     can_see_hr           = excluded.can_see_hr,
                     can_see_attendance   = excluded.can_see_attendance,
                     can_see_sme          = excluded.can_see_sme,
                     can_see_pos          = excluded.can_see_pos,
                     can_see_secretary    = excluded.can_see_secretary,
                     can_see_transport    = excluded.can_see_transport,
                     can_see_hardware     = excluded.can_see_hardware,
                     can_see_system_users = excluded.can_see_system_users,
                     can_see_schedules    = excluded.can_see_schedules`,
                r,
                () => {
                    pending137--;
                    if (pending137 === 0) {
                        // Also update existing employees who have these roles
                        db.run(`UPDATE employees SET
                            can_see_dashboard    = (SELECT can_see_dashboard    FROM roles_config WHERE role_name = employees.role),
                            can_see_hr           = (SELECT can_see_hr           FROM roles_config WHERE role_name = employees.role),
                            can_see_attendance   = (SELECT can_see_attendance   FROM roles_config WHERE role_name = employees.role),
                            can_see_sme          = (SELECT can_see_sme          FROM roles_config WHERE role_name = employees.role),
                            can_see_pos          = (SELECT can_see_pos          FROM roles_config WHERE role_name = employees.role),
                            can_see_secretary    = (SELECT can_see_secretary    FROM roles_config WHERE role_name = employees.role),
                            can_see_transport    = (SELECT can_see_transport    FROM roles_config WHERE role_name = employees.role),
                            can_see_hardware     = (SELECT can_see_hardware     FROM roles_config WHERE role_name = employees.role),
                            can_see_system_users = (SELECT can_see_system_users FROM roles_config WHERE role_name = employees.role),
                            can_see_schedules    = (SELECT can_see_schedules    FROM roles_config WHERE role_name = employees.role)
                            WHERE role IN ('CEO','Manager','Admin','HR','Cashier','Supervisor')`);
                        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '137'], () => {
                            console.log('Migration to v137 complete: Role permissions reset for Manager/Cashier/Supervisor.');
                        });
                    }
                }
            );
        });
    }

    if (fromVersion < 138) {
        // v138: Fix missing RBAC columns in Postgres due to race conditions during initial setup
        const permCols = [
            'can_see_dashboard', 'can_see_hr', 'can_see_attendance', 'can_see_sme',
            'can_see_pos', 'can_see_secretary', 'can_see_transport',
            'can_see_hardware', 'can_see_system_users', 'can_see_schedules', 'nickname'
        ];
        let i = 0;
        function runNextV138() {
            if (i >= permCols.length) {
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '138'], () => {
                    console.log('Migration to v138 complete: Enforced RBAC columns exist on employees table.');
                });
                return;
            }
            const col = permCols[i++];
            const defType = col === 'nickname' ? 'TEXT DEFAULT NULL' : 'INTEGER DEFAULT 0';
            db.run(`ALTER TABLE employees ADD COLUMN ${col} ${defType}`, (err) => {
                if (err && !err.message.includes('duplicate column') && !err.message.includes('already exists') && !err.message.includes('Duplicate column')) {
                    console.error(`[Migration v138] Error adding ${col}:`, err.message);
                }
                runNextV138();
            });
        }
        runNextV138();
    }

    if (fromVersion < 139) {
        // v139: Add buyer_name and buyer_phone to pos_orders for COD/Invoices
        const posCols = [
            { name: 'buyer_name', type: 'TEXT' },
            { name: 'buyer_phone', type: 'TEXT' }
        ];
        let i = 0;
        function runNextV139() {
            if (i >= posCols.length) {
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '139'], () => {
                    console.log('Migration to v139 complete: Added buyer info to pos_orders.');
                });
                return;
            }
            const col = posCols[i++];
            db.run(`ALTER TABLE pos_orders ADD COLUMN ${col.name} ${col.type}`, (err) => {
                if (err && !err.message.includes('duplicate column') && !err.message.includes('already exists') && !err.message.includes('Duplicate column')) {
                    console.error(`[Migration v139] Error adding ${col.name}:`, err.message);
                }
                runNextV139();
            });
        }
        runNextV139();
    }

    if (fromVersion < 140) {
        // v140: Create recycled_transaction_ids table for receipt number recycling
        db.run(`CREATE TABLE IF NOT EXISTS recycled_transaction_ids (id INTEGER PRIMARY KEY)`, (err) => {
            if (err && !err.message.includes('already exists')) {
                console.error('[Migration v140] Error creating recycled_transaction_ids:', err.message);
            }
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '140'], () => {
                console.log('Migration to v140 complete: Created recycled_transaction_ids table.');
            });
        });
    }

    if (fromVersion < 141) {
        db.run(
            `INSERT INTO roles_config (role_name, can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos, can_see_secretary, can_see_transport)
             VALUES ('Waiter', 0, 0, 0, 0, 1, 0, 0) ON CONFLICT (role_name) DO NOTHING`,
            () => {
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '141'], () => {
                    console.log('Migration to v141 complete: Added Waiter role.');
                });
            }
        );
    }

    if (fromVersion < 142) {
        // Use IF NOT EXISTS for Postgres; SQLite ignores err if column already exists
        const alterSql = config.dbType === 'postgres'
            ? "ALTER TABLE products ADD COLUMN IF NOT EXISTS track_stock INTEGER DEFAULT 1"
            : "ALTER TABLE products ADD COLUMN track_stock INTEGER DEFAULT 1";
        db.run(alterSql, (err) => {
            // Ignore "column already exists" errors (SQLite: SQLITE_ERROR, Postgres: 42701)
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '142'], () => {
                console.log('Migration to v142 complete: Added track_stock to products.');
            });
        });
    }

    if (fromVersion < 143) {
        // v143: Add served_by and waiter_id to pos_orders for tracking waiter orders
        const alterServedBy = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS served_by TEXT"
            : "ALTER TABLE pos_orders ADD COLUMN served_by TEXT";
        const alterWaiterId = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS waiter_id INTEGER"
            : "ALTER TABLE pos_orders ADD COLUMN waiter_id INTEGER";

        db.run(alterServedBy, () => {
            db.run(alterWaiterId, () => {
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '143'], () => {
                    console.log('Migration to v143 complete: Added served_by and waiter_id to pos_orders.');
                });
            });
        });
    }

    if (fromVersion < 144) {
        // v144: Add low_stock_threshold to products so each product can have its own alert level
        const alterSql = config.dbType === 'postgres'
            ? "ALTER TABLE products ADD COLUMN IF NOT EXISTS low_stock_threshold INTEGER DEFAULT 10"
            : "ALTER TABLE products ADD COLUMN low_stock_threshold INTEGER DEFAULT 10";
        db.run(alterSql, (err) => {
            if (err && !err.message.includes('duplicate column') && !err.message.includes('already exists')) {
                console.error('[Migration v144]', err.message);
            }
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '144'], () => {
                console.log('Migration to v144 complete: Added low_stock_threshold to products.');
            });
        });
    }

    if (fromVersion < 145) {
        // v145: Create stock_movements table for full inventory audit trail
        const sql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS stock_movements (
                id SERIAL PRIMARY KEY,
                product_id INTEGER NOT NULL,
                product_name TEXT,
                movement_type TEXT NOT NULL,
                qty INTEGER NOT NULL,
                stock_before INTEGER,
                stock_after INTEGER,
                note TEXT,
                performed_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`
            : `CREATE TABLE IF NOT EXISTS stock_movements (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id INTEGER NOT NULL,
                product_name TEXT,
                movement_type TEXT NOT NULL,
                qty INTEGER NOT NULL,
                stock_before INTEGER,
                stock_after INTEGER,
                note TEXT,
                performed_by TEXT,
                created_at DATETIME DEFAULT (datetime('now'))
            )`;
        db.run(sql, (err) => {
            if (err && !err.message.includes('already exists')) {
                console.error('[Migration v145] Error creating stock_movements:', err.message);
                return;
            }
            db.run('CREATE INDEX IF NOT EXISTS idx_sm_product ON stock_movements(product_id)');
            db.run('CREATE INDEX IF NOT EXISTS idx_sm_created ON stock_movements(created_at)');
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '145'], () => {
                console.log('Migration to v145 complete: Created stock_movements table.');
            });
        });
    }

    if (fromVersion < 146) {
        // v146: Add sequential invoice_number to pos_orders for COD/Invoices
        const alterSql = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS invoice_number INTEGER"
            : "ALTER TABLE pos_orders ADD COLUMN invoice_number INTEGER";
        db.run(alterSql, (err) => {
            if (err && !err.message.includes('duplicate column') && !err.message.includes('already exists')) {
                console.error('[Migration v146]', err.message);
            }
            // Backfill sequential invoice numbers for existing orders
            db.all(
                "SELECT id FROM pos_orders WHERE payment_method IN ('COD', 'INVOICE') ORDER BY order_date ASC, id ASC",
                [],
                (bErr, rows) => {
                    if (!bErr && rows && rows.length > 0) {
                        rows.forEach((r, idx) => {
                            db.run(
                                "UPDATE pos_orders SET invoice_number = ? WHERE id = ? AND invoice_number IS NULL",
                                [idx + 1, r.id]
                            );
                        });
                    }
                    db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '146'], () => {
                        console.log('Migration to v146 complete: Added invoice_number and backfilled sequential invoices.');
                    });
                }
            );
        });
    }

    if (fromVersion < 147) {
        // v147: discount_amount on pos_orders & cashier_shifts, and equalize Supervisor privileges with Admin
        const alterOrder = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS discount_amount REAL DEFAULT 0"
            : "ALTER TABLE pos_orders ADD COLUMN discount_amount REAL DEFAULT 0";
        db.run(alterOrder, () => {
            const alterShift = config.dbType === 'postgres'
                ? "ALTER TABLE cashier_shifts ADD COLUMN IF NOT EXISTS discount_amount REAL DEFAULT 0"
                : "ALTER TABLE cashier_shifts ADD COLUMN discount_amount REAL DEFAULT 0";
            db.run(alterShift, () => {
                db.run(`
                    UPDATE roles_config SET
                        can_see_dashboard=1, can_see_hr=1, can_see_attendance=1, can_see_sme=1,
                        can_see_pos=1, can_see_secretary=1, can_see_transport=1, can_see_hardware=1,
                        can_see_system_users=1, can_see_schedules=1
                    WHERE LOWER(role_name) = 'supervisor'
                `, () => {
                    db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '147'], () => {
                        console.log('Migration to v147 complete: Added discount_amount and elevated Supervisor to full Admin privileges.');
                    });
                });
            });
        });
    }
    if (fromVersion < 148) {
        // v148: client_uuid on pos_orders + cashier_shifts full schema
        const alterOrderUuid = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS client_uuid TEXT"
            : "ALTER TABLE pos_orders ADD COLUMN client_uuid TEXT";
        db.run(alterOrderUuid, () => {
            const shiftTableSql = config.dbType === 'postgres'
                ? `CREATE TABLE IF NOT EXISTS cashier_shifts (
                    id SERIAL PRIMARY KEY, cashier_id INTEGER, start_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    end_time TIMESTAMP, start_cash REAL DEFAULT 0, end_cash REAL DEFAULT 0, counted_cash REAL DEFAULT 0,
                    difference REAL DEFAULT 0, cash_sales REAL DEFAULT 0, momo_sales REAL DEFAULT 0, total_sales REAL DEFAULT 0,
                    expenses REAL DEFAULT 0, cash_in REAL DEFAULT 0, discount_amount REAL DEFAULT 0, invoice_collected REAL DEFAULT 0,
                    status TEXT DEFAULT 'OPEN'
                )`
                : `CREATE TABLE IF NOT EXISTS cashier_shifts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, cashier_id INTEGER, start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
                    end_time DATETIME, start_cash REAL DEFAULT 0, end_cash REAL DEFAULT 0, counted_cash REAL DEFAULT 0,
                    difference REAL DEFAULT 0, cash_sales REAL DEFAULT 0, momo_sales REAL DEFAULT 0, total_sales REAL DEFAULT 0,
                    expenses REAL DEFAULT 0, cash_in REAL DEFAULT 0, discount_amount REAL DEFAULT 0, invoice_collected REAL DEFAULT 0,
                    status TEXT DEFAULT 'OPEN'
                )`;
            db.run(shiftTableSql, () => {
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '148'], () => {
                    console.log('Migration to v148 complete: Added client_uuid and cashier_shifts columns.');
                });
            });
        });
    }

    if (fromVersion < 149) {
        // v149: Split payment columns on pos_orders
        const alterSplitCash = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_cash_amount REAL DEFAULT 0"
            : "ALTER TABLE pos_orders ADD COLUMN split_cash_amount REAL DEFAULT 0";
        const alterSplitSec = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_second_amount REAL DEFAULT 0"
            : "ALTER TABLE pos_orders ADD COLUMN split_second_amount REAL DEFAULT 0";
        const alterSplitMethod = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_second_method TEXT DEFAULT ''"
            : "ALTER TABLE pos_orders ADD COLUMN split_second_method TEXT DEFAULT ''";
        const alterSplitFirstMethod = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_first_method TEXT DEFAULT 'CASH'"
            : "ALTER TABLE pos_orders ADD COLUMN split_first_method TEXT DEFAULT 'CASH'";

        db.run(alterSplitCash, () => {
            db.run(alterSplitSec, () => {
                db.run(alterSplitMethod, () => {
                    db.run(alterSplitFirstMethod, () => {
                        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '149'], () => {
                            console.log('Migration to v149 complete: Added split payment columns on pos_orders.');
                        });
                    });
                });
            });
        });
    }

    if (fromVersion < 150) {
        // v150: Purge old terminated/inactive employees so they are completely removed and do not linger
        db.run("DELETE FROM employees WHERE is_active = 0", (err) => {
            if (err) console.error('[Migration v150] Error purging terminated employees:', err.message);
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '150'], () => {
                console.log('Migration to v150 complete: Purged inactive/terminated employees.');
            });
        });
    }

    if (fromVersion < 151) {
        // v151: receipt_no column on transactions for guaranteed unique sequential receipts
        const alterReceiptNo = config.dbType === 'postgres'
            ? "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS receipt_no INTEGER"
            : "ALTER TABLE transactions ADD COLUMN receipt_no INTEGER";
        db.run(alterReceiptNo, () => {
            db.all("SELECT id FROM transactions ORDER BY id ASC", [], (err, rows) => {
                if (!err && rows && rows.length > 0) {
                    rows.forEach((r, idx) => {
                        db.run("UPDATE transactions SET receipt_no = ? WHERE id = ? AND receipt_no IS NULL", [idx + 1, r.id]);
                    });
                }
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '151'], () => {
                    console.log('Migration to v151 complete: Added receipt_no column to transactions.');
                });
            });
        });
    }

    if (fromVersion < 152 && config.dbType === 'postgres') {
        // v152: Replace racy MAX(receipt_no)+1 trigger with a true PostgreSQL SEQUENCE.
        // A SEQUENCE is atomic — concurrent inserts always get distinct values.
        (async () => {
            let client;
            try {
                client = await db.acquireClientWithRetry();
                // Backfill any NULL receipt_no rows first
                await client.query(`
                    WITH numbered AS (
                        SELECT id, ROW_NUMBER() OVER (ORDER BY id ASC) AS rn FROM transactions WHERE receipt_no IS NULL
                    ) UPDATE transactions SET receipt_no = numbered.rn FROM numbered WHERE transactions.id = numbered.id
                `);
                await client.query(`CREATE SEQUENCE IF NOT EXISTS receipt_no_seq START WITH 1`);
                await client.query(`
                    SELECT setval('receipt_no_seq', GREATEST(1, COALESCE((SELECT MAX(receipt_no) FROM transactions), 0) + 1), false)
                `);
                await client.query(`
                    CREATE OR REPLACE FUNCTION assign_receipt_no()
                    RETURNS TRIGGER AS $$
                    BEGIN
                        IF NEW.receipt_no IS NULL THEN
                            BEGIN
                                NEW.receipt_no := nextval('receipt_no_seq');
                            EXCEPTION WHEN OTHERS THEN
                                SELECT COALESCE(MAX(receipt_no), 0) + 1 INTO NEW.receipt_no FROM transactions;
                            END;
                        END IF;
                        RETURN NEW;
                    END;
                    $$ LANGUAGE plpgsql;
                `);
                await client.query(`DROP TRIGGER IF EXISTS trg_assign_receipt_no ON transactions`).catch(() => {});
                await client.query(`
                    CREATE TRIGGER trg_assign_receipt_no
                    BEFORE INSERT ON transactions
                    FOR EACH ROW EXECUTE FUNCTION assign_receipt_no()
                `);
                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '152'], () => {
                    console.log('Migration to v152 complete: receipt_no now uses atomic PostgreSQL SEQUENCE (resilient).');
                });
            } catch (e) {
                console.error('[Migration v152] Error:', e.message);
            } finally {
                if (client) client.release();
            }
        })();
    } else if (fromVersion < 152) {
        // SQLite: version bump only (SQLite is single-writer, MAX+1 is safe there)
        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '152'], () => {
            console.log('Migration to v152 complete (SQLite: sequence not needed).');
        });
    }

    if (fromVersion < 153) {
        // v153: Dynamic Role Permissions & Tab Visibility, Categories & Returns tables
        const roleCols = [
            'can_see_register INTEGER DEFAULT 1',
            'can_see_orders INTEGER DEFAULT 1',
            'can_see_pending INTEGER DEFAULT 0',
            'can_see_customer INTEGER DEFAULT 1',
            'can_see_inventory INTEGER DEFAULT 0',
            'can_see_shift INTEGER DEFAULT 1',
            'can_see_returns INTEGER DEFAULT 0',
            'can_see_settings INTEGER DEFAULT 0',
            'can_sell INTEGER DEFAULT 1',
            'can_add_inventory INTEGER DEFAULT 0',
            'can_view_inventory INTEGER DEFAULT 0',
            'can_manage_prices INTEGER DEFAULT 0',
            'can_give_discount INTEGER DEFAULT 0',
            'can_void_orders INTEGER DEFAULT 0',
            'can_process_returns INTEGER DEFAULT 0',
            'can_manage_shifts INTEGER DEFAULT 0',
            'can_manage_users INTEGER DEFAULT 0',
            'can_edit_settings INTEGER DEFAULT 0',
            'can_manage_categories INTEGER DEFAULT 0'
        ];

        roleCols.forEach(col => {
            const colName = col.split(' ')[0];
            const sql = config.dbType === 'postgres'
                ? `ALTER TABLE roles_config ADD COLUMN IF NOT EXISTS ${col}`
                : `ALTER TABLE roles_config ADD COLUMN ${col}`;
            db.run(sql, () => {});

            const empSql = config.dbType === 'postgres'
                ? `ALTER TABLE employees ADD COLUMN IF NOT EXISTS ${col}`
                : `ALTER TABLE employees ADD COLUMN ${col}`;
            db.run(empSql, () => {});
        });

        // Ensure product_categories and order_returns exist
        const catSql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS product_categories (
                id SERIAL PRIMARY KEY,
                name TEXT UNIQUE NOT NULL,
                icon TEXT DEFAULT 'fa-solid fa-tag',
                color TEXT DEFAULT '#3b82f6',
                display_order INTEGER DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`
            : `CREATE TABLE IF NOT EXISTS product_categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                icon TEXT DEFAULT 'fa-solid fa-tag',
                color TEXT DEFAULT '#3b82f6',
                display_order INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`;
        db.run(catSql, () => {});

        const retSql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS order_returns (
                id SERIAL PRIMARY KEY,
                receipt_no INTEGER,
                pos_order_id INTEGER,
                product_id INTEGER,
                product_name TEXT,
                qty INTEGER,
                refund_amount REAL,
                refund_method TEXT DEFAULT 'CASH',
                reason TEXT,
                processed_by TEXT,
                return_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`
            : `CREATE TABLE IF NOT EXISTS order_returns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                receipt_no INTEGER,
                pos_order_id INTEGER,
                product_id INTEGER,
                product_name TEXT,
                qty INTEGER,
                refund_amount REAL,
                refund_method TEXT DEFAULT 'CASH',
                reason TEXT,
                processed_by TEXT,
                return_date DATETIME DEFAULT CURRENT_TIMESTAMP
            )`;
        db.run(retSql, () => {});

        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '153'], () => {
            console.log('Migration to v153 complete: Dynamic roles & granular permissions ready.');
        });
    }

    if (fromVersion < 154) {
        // v154: Seed default product categories matching layout
        const defaultCats = [
            ['Breakfast', 'fa-solid fa-mug-hot', '#f59e0b', 1],
            ['Main Course', 'fa-solid fa-bowl-food', '#ef4444', 2],
            ['Salad, Sandwiches and Burgers', 'fa-solid fa-burger', '#10b981', 3],
            ['Dessert', 'fa-solid fa-cake-candles', '#ec4899', 4],
            ['Drinks & Coffee', 'fa-solid fa-martini-glass-citrus', '#06b6d4', 5],
            ['Room Service', 'fa-solid fa-bell-concierge', '#8b5cf6', 6],
            ['Groceries', 'fa-solid fa-basket-shopping', '#3b82f6', 7],
            ['Bakery', 'fa-solid fa-bread-slice', '#d97706', 8],
            ['Dairy & Eggs', 'fa-solid fa-egg', '#eab308', 9],
            ['Beverages', 'fa-solid fa-wine-bottle', '#6366f1', 10],
            ['Snacks', 'fa-solid fa-cookie', '#14b8a6', 11]
        ];

        defaultCats.forEach(([name, icon, color, order]) => {
            db.run(
                'INSERT INTO product_categories (name, icon, color, display_order) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
                [name, icon, color, order],
                () => {}
            );
        });

        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '154'], () => {
            console.log('Migration to v154 complete: Default categories populated.');
        });
    }

    if (fromVersion < 155) {
        // v155: For default/demo schema only, seed demo products if products empty.
        // In clean-slate tenant databases, new businesses start with NO products.
        const activeSchema = (asyncLocalStorage.getStore() || 'public').toLowerCase();
        if (activeSchema === 'public' || activeSchema === 't_jomish' || activeSchema === 't_demo') {
            db.get('SELECT COUNT(*) as count FROM products', [], (err, row) => {
                if (!err && (!row || parseInt(row.count) < 3)) {
                    const sampleDishes = [
                        ['Vegetable Curry', 'Main Course', 8000, 100, 'VC001', 'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=400&auto=format&fit=crop&q=80'],
                        ['Chicken Alfredo Pasta', 'Main Course', 8000, 100, 'CAP002', 'https://images.unsplash.com/photo-1645112411341-6c4fd023714a?w=400&auto=format&fit=crop&q=80'],
                        ['Buffalo Chicken Pizza', 'Main Course', 8000, 80, 'BCP003', 'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=400&auto=format&fit=crop&q=80']
                    ];

                    sampleDishes.forEach(([name, cat, price, stock, barcode, photo]) => {
                        db.run(
                            'INSERT INTO products (name, category, price, stock, barcode, photo_base64) VALUES (?, ?, ?, ?, ?, ?)',
                            [name, cat, price, stock, barcode, photo],
                            () => {}
                        );
                    });
                }

                db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '155'], () => {
                    console.log('Migration to v155 complete: Demo products seeded for demo schema.');
                });
            });
        } else {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '155'], () => {});
        }
    }

    if (fromVersion < 156) {
        // v156: Add granular capability columns and new tabs to roles_config and employees
        const newCols = [
            'can_see_invoice INTEGER DEFAULT 1',
            'can_see_kitchen INTEGER DEFAULT 1',
            'can_see_debtors INTEGER DEFAULT 1',
            'can_see_creditors INTEGER DEFAULT 1',
            'can_see_transactions INTEGER DEFAULT 1',
            'can_see_finance INTEGER DEFAULT 1',
            'can_add_order INTEGER DEFAULT 1',
            'can_reduce_inventory INTEGER DEFAULT 0',
            'can_manage_invoices INTEGER DEFAULT 0',
            'can_manage_kitchen INTEGER DEFAULT 1',
            'can_manage_debtors INTEGER DEFAULT 0',
            'can_manage_creditors INTEGER DEFAULT 0'
        ];

        newCols.forEach(col => {
            const sql = config.dbType === 'postgres'
                ? `ALTER TABLE roles_config ADD COLUMN IF NOT EXISTS ${col}`
                : `ALTER TABLE roles_config ADD COLUMN ${col}`;
            db.run(sql, () => {});

            const empSql = config.dbType === 'postgres'
                ? `ALTER TABLE employees ADD COLUMN IF NOT EXISTS ${col}`
                : `ALTER TABLE employees ADD COLUMN ${col}`;
            db.run(empSql, () => {});
        });

        // Ensure creditors table exists
        const credSql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS creditors (
                id SERIAL PRIMARY KEY,
                supplier_name TEXT NOT NULL,
                contact_person TEXT,
                phone TEXT,
                invoice_no TEXT,
                total_amount REAL DEFAULT 0,
                amount_paid REAL DEFAULT 0,
                balance REAL DEFAULT 0,
                due_date TEXT,
                status TEXT DEFAULT 'PENDING',
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`
            : `CREATE TABLE IF NOT EXISTS creditors (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                supplier_name TEXT NOT NULL,
                contact_person TEXT,
                phone TEXT,
                invoice_no TEXT,
                total_amount REAL DEFAULT 0,
                amount_paid REAL DEFAULT 0,
                balance REAL DEFAULT 0,
                due_date TEXT,
                status TEXT DEFAULT 'PENDING',
                notes TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`;
        db.run(credSql, () => {});

        // Ensure kitchen_tokens table exists
        const kitchSql = config.dbType === 'postgres'
            ? `CREATE TABLE IF NOT EXISTS kitchen_tokens (
                id SERIAL PRIMARY KEY,
                token_number INTEGER NOT NULL,
                token_code TEXT,
                pos_order_id INTEGER,
                table_label TEXT,
                server_name TEXT,
                items_summary TEXT,
                items_json TEXT,
                notes TEXT,
                status TEXT DEFAULT 'PENDING',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`
            : `CREATE TABLE IF NOT EXISTS kitchen_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                token_number INTEGER NOT NULL,
                token_code TEXT,
                pos_order_id INTEGER,
                table_label TEXT,
                server_name TEXT,
                items_summary TEXT,
                items_json TEXT,
                notes TEXT,
                status TEXT DEFAULT 'PENDING',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`;
        db.run(kitchSql, () => {});

        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '156'], () => {
            console.log('Migration to v156 complete: Creditors, Kitchen Tokens, Invoice, Debtors & Granular Role permissions ready.');
        });
    }

    if (fromVersion < 157) {
        // v157: Add can_see_transactions to roles_config and employees
        const tCol = 'can_see_transactions INTEGER DEFAULT 1';
        const sql = config.dbType === 'postgres'
            ? `ALTER TABLE roles_config ADD COLUMN IF NOT EXISTS ${tCol}`
            : `ALTER TABLE roles_config ADD COLUMN ${tCol}`;
        db.run(sql, () => {});

        const empSql = config.dbType === 'postgres'
            ? `ALTER TABLE employees ADD COLUMN IF NOT EXISTS ${tCol}`
            : `ALTER TABLE employees ADD COLUMN ${tCol}`;
        db.run(empSql, () => {});

        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '157'], () => {
            console.log('Migration to v157 complete: can_see_transactions column added.');
        });
    }

    if (fromVersion < 158) {
        // v158: Add can_see_finance to roles_config and employees
        const fCol = 'can_see_finance INTEGER DEFAULT 1';
        const sql = config.dbType === 'postgres'
            ? `ALTER TABLE roles_config ADD COLUMN IF NOT EXISTS ${fCol}`
            : `ALTER TABLE roles_config ADD COLUMN ${fCol}`;
        db.run(sql, () => {});

        const empSql = config.dbType === 'postgres'
            ? `ALTER TABLE employees ADD COLUMN IF NOT EXISTS ${fCol}`
            : `ALTER TABLE employees ADD COLUMN ${fCol}`;
        db.run(empSql, () => {});

        db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '158'], () => {
            console.log('Migration to v158 complete: can_see_finance column added.');
        });
    }

    if (fromVersion < 159) {
        // v159: Business-type-aware category cleanup.
        // Migration v154 blindly seeded restaurant categories into every tenant.
        // This migration removes restaurant-only defaults from non-restaurant tenants
        // (only if no products are assigned to those categories), then seeds
        // appropriate defaults for the actual business type.
        const activeSchema = (asyncLocalStorage.getStore() || 'public').toLowerCase();
        const prefix = activeSchema.startsWith('t_') ? activeSchema.slice(2) : null;

        const RESTAURANT_CATS = ['Breakfast', 'Main Course', 'Salad, Sandwiches and Burgers', 'Dessert', 'Drinks & Coffee', 'Room Service'];

        const supermarketCats = [
            ['Groceries',     'fa-solid fa-basket-shopping', '#10b981', 1],
            ['Beverages',     'fa-solid fa-wine-bottle',     '#6366f1', 2],
            ['Bakery',        'fa-solid fa-bread-slice',     '#d97706', 3],
            ['Dairy & Eggs',  'fa-solid fa-egg',             '#eab308', 4],
            ['Snacks',        'fa-solid fa-cookie',          '#14b8a6', 5],
            ['Household',     'fa-solid fa-house',           '#64748b', 6],
            ['Personal Care', 'fa-solid fa-pump-soap',       '#a855f7', 7],
            ['Electronics',   'fa-solid fa-plug',            '#3b82f6', 8],
            ['Clothing',      'fa-solid fa-shirt',           '#ec4899', 9],
            ['General',       'fa-solid fa-box',             '#6b7280', 10],
        ];
        const restaurantCats = [
            ['Breakfast',                    'fa-solid fa-mug-hot',              '#f59e0b', 1],
            ['Main Course',                  'fa-solid fa-bowl-food',            '#ef4444', 2],
            ['Salad, Sandwiches and Burgers','fa-solid fa-burger',               '#10b981', 3],
            ['Dessert',                      'fa-solid fa-cake-candles',         '#ec4899', 4],
            ['Drinks & Coffee',              'fa-solid fa-martini-glass-citrus', '#06b6d4', 5],
            ['Room Service',                 'fa-solid fa-bell-concierge',       '#8b5cf6', 6],
        ];
        const pharmacyCats = [
            ['Medicines',      'fa-solid fa-pills',       '#ef4444', 1],
            ['Personal Care',  'fa-solid fa-pump-soap',   '#a855f7', 2],
            ['Supplements',    'fa-solid fa-capsules',    '#10b981', 3],
            ['Baby Care',      'fa-solid fa-baby',        '#f59e0b', 4],
            ['Equipment',      'fa-solid fa-stethoscope', '#6366f1', 5],
            ['General',        'fa-solid fa-box',         '#6b7280', 6],
        ];

        const doCleanup = (bizType) => {
            const isRestaurant = ['restaurant', 'hotel', 'cafe', 'bar'].includes((bizType || '').toLowerCase());
            if (isRestaurant) {
                // Already has correct categories — just ensure they all exist
                restaurantCats.forEach(([name, icon, color, order]) => {
                    db.run('INSERT INTO product_categories (name, icon, color, display_order) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
                        [name, icon, color, order], () => {});
                });
            } else {
                // Remove restaurant-only categories that have NO products assigned
                RESTAURANT_CATS.forEach(catName => {
                    db.run(
                        `DELETE FROM product_categories WHERE name = ? AND NOT EXISTS (SELECT 1 FROM products WHERE category = ?)`,
                        [catName, catName], () => {}
                    );
                });

                // Seed business-type-appropriate defaults
                const seedCats = (bizType || '').toLowerCase() === 'pharmacy' ? pharmacyCats : supermarketCats;
                seedCats.forEach(([name, icon, color, order]) => {
                    db.run('INSERT INTO product_categories (name, icon, color, display_order) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
                        [name, icon, color, order], () => {});
                });
            }

            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '159'], () => {
                console.log(`Migration to v159 complete: Business-type-aware categories set for schema ${activeSchema}.`);
            });
        };

        if (!prefix) {
            // public schema — skip category seeding
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '159'], () => {});
        } else if (config.dbType === 'postgres') {
            // Look up business_type from public.companies using a direct query
            db.get(`SELECT business_type FROM public.companies WHERE prefix = ?`, [prefix], (err, row) => {
                const bizType = (!err && row) ? row.business_type : 'supermarket';
                doCleanup(bizType);
            });
        } else {
            // SQLite: query the public db for business_type
            db.get(`SELECT business_type FROM companies WHERE prefix = ?`, [prefix], (err, row) => {
                const bizType = (!err && row) ? row.business_type : 'supermarket';
                doCleanup(bizType);
            });
        }
    }

    if (fromVersion < 160) {
        const alterSplitFirst = config.dbType === 'postgres'
            ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_first_method TEXT DEFAULT 'CASH'"
            : "ALTER TABLE pos_orders ADD COLUMN split_first_method TEXT DEFAULT 'CASH'";
        db.run(alterSplitFirst, () => {
            db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', ['version', '160'], () => {});
        });
    }
}

initDb();

// On Postgres: automatically run migrations in every existing tenant schema (t_*) at startup.
// This ensures role seeding and schema updates propagate to all companies, not just new ones.
if (config.dbType === 'postgres') {
    setTimeout(async () => {
        let client;
        try {
            client = await db.acquireClientWithRetry();
            const result = await client.query(
                `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 't\\_%' ESCAPE '\\'`
            );
            client.release();
            client = null;

            const tenantSchemas = result.rows.map(r => r.schema_name);
            console.log(`[STARTUP] Found ${tenantSchemas.length} tenant schema(s) — running migrations...`);

            for (const schema of tenantSchemas) {
                await new Promise((resolve) => {
                    asyncLocalStorage.run(schema, () => {
                        initDb();
                        // Give migrations a moment to run before next schema
                        setTimeout(resolve, 500);
                    });
                });
                console.log(`[STARTUP] Migrations complete for schema: ${schema}`);
            }

            // ── SAFETY PATCH: ensure critical columns exist in ALL tenant schemas ──
            // Runs unconditionally regardless of version counter, using IF NOT EXISTS.
            // This fixes tenants where version was bumped but the ALTER didn't apply.
            setTimeout(async () => {
                let safetyClient;
                try {
                    safetyClient = await db.acquireClientWithRetry();
                    // Re-fetch tenant list + include public schema
                    const tResult = await safetyClient.query(
                        `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 't\\_%' ESCAPE '\\'`
                    );
                    safetyClient.release();
                    safetyClient = null;

                    const allSchemas = ['public', ...tResult.rows.map(r => r.schema_name)];
                    for (const sc of allSchemas) {
                        let sc_client;
                        try {
                            sc_client = await db.acquireClientWithRetry();
                            await sc_client.query(`SET search_path TO "${sc}"`);
                            // Ensure low_stock_threshold column exists
                            await sc_client.query(
                                `ALTER TABLE products ADD COLUMN IF NOT EXISTS low_stock_threshold INTEGER DEFAULT 10`
                            ).catch(() => {});
                            // Ensure stock_movements table exists
                            await sc_client.query(`
                                CREATE TABLE IF NOT EXISTS stock_movements (
                                    id SERIAL PRIMARY KEY,
                                    product_id INTEGER NOT NULL,
                                    product_name TEXT,
                                    movement_type TEXT NOT NULL,
                                    qty INTEGER NOT NULL,
                                    stock_before INTEGER,
                                    stock_after INTEGER,
                                    note TEXT,
                                    performed_by TEXT,
                                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                                )
                            `).catch(() => {});
                            // Ensure invoice_number column exists on pos_orders & backfill
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS invoice_number INTEGER`
                            ).catch(() => {});
                            await sc_client.query(`
                                WITH numbered AS (
                                    SELECT id, ROW_NUMBER() OVER (ORDER BY order_date ASC, id ASC) as rn
                                    FROM pos_orders
                                    WHERE payment_method IN ('COD', 'INVOICE')
                                )
                                UPDATE pos_orders
                                SET invoice_number = numbered.rn
                                FROM numbered
                                WHERE pos_orders.id = numbered.id AND pos_orders.invoice_number IS NULL
                            `).catch(() => {});
                            // Ensure client_uuid column exists on pos_orders
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS client_uuid TEXT`
                            ).catch(() => {});
                            // Ensure driver columns exist on deliveries
                            await sc_client.query(
                                `ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS driver_id INTEGER`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS driver_name TEXT`
                            ).catch(() => {});
                            // Ensure cashier_shifts end_time has no default and start_time defaults to CURRENT_TIMESTAMP
                            await sc_client.query(
                                `ALTER TABLE cashier_shifts ALTER COLUMN end_time DROP DEFAULT`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE cashier_shifts ALTER COLUMN start_time SET DEFAULT CURRENT_TIMESTAMP`
                            ).catch(() => {});
                            // Ensure discount_amount exists on pos_orders & cashier_shifts
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS discount_amount REAL DEFAULT 0`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE cashier_shifts ADD COLUMN IF NOT EXISTS discount_amount REAL DEFAULT 0`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_cash_amount REAL DEFAULT 0`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_second_amount REAL DEFAULT 0`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_second_method TEXT DEFAULT ''`
                            ).catch(() => {});
                            await sc_client.query(
                                `ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_first_method TEXT DEFAULT 'CASH'`
                            ).catch(() => {});
                            // Ensure Supervisor has full admin privileges in roles_config
                            await sc_client.query(`
                                UPDATE roles_config SET
                                    can_see_dashboard=1, can_see_hr=1, can_see_attendance=1, can_see_sme=1,
                                    can_see_pos=1, can_see_secretary=1, can_see_transport=1, can_see_hardware=1,
                                    can_see_system_users=1, can_see_schedules=1
                                WHERE LOWER(role_name) = 'supervisor'
                            `).catch(() => {});
                            // Ensure receipt_no column exists on transactions & backfill & attach trigger
                            await sc_client.query(
                                `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS receipt_no INTEGER`
                            ).catch(() => {});
                            await sc_client.query(`
                                WITH numbered AS (
                                    SELECT id, ROW_NUMBER() OVER (ORDER BY id ASC) as rn
                                    FROM transactions
                                )
                                UPDATE transactions
                                SET receipt_no = numbered.rn
                                FROM numbered
                                WHERE transactions.id = numbered.id AND transactions.receipt_no IS NULL
                            `).catch(() => {});
                            // Create a per-schema sequence for receipt_no — atomic & concurrent-safe (do NOT overwrite running/recycled sequence)
                            await sc_client.query(`CREATE SEQUENCE IF NOT EXISTS receipt_no_seq START WITH 1`).catch(() => {});
                            await sc_client.query(`
                                CREATE OR REPLACE FUNCTION assign_receipt_no()
                                RETURNS TRIGGER AS $$
                                BEGIN
                                    IF NEW.receipt_no IS NULL THEN
                                        BEGIN
                                            NEW.receipt_no := nextval('receipt_no_seq');
                                        EXCEPTION WHEN OTHERS THEN
                                            SELECT COALESCE(MAX(receipt_no), 0) + 1 INTO NEW.receipt_no FROM transactions;
                                        END;
                                    END IF;
                                    RETURN NEW;
                                END;
                                $$ LANGUAGE plpgsql;
                            `).catch(() => {});
                            await sc_client.query(`DROP TRIGGER IF EXISTS trg_assign_receipt_no ON transactions`).catch(() => {});
                            await sc_client.query(`
                                CREATE TRIGGER trg_assign_receipt_no
                                BEFORE INSERT ON transactions
                                FOR EACH ROW
                                EXECUTE FUNCTION assign_receipt_no()
                            `).catch(() => {});
                            await sc_client.query(
                                `CREATE INDEX IF NOT EXISTS idx_transactions_receipt_no ON transactions(receipt_no)`
                            ).catch(() => {});
                            console.log(`[SAFETY PATCH] Schema "${sc}" — low_stock_threshold, stock_movements, invoice_number, discount_amount, client_uuid, receipt_no & shifts schema OK.`);
                        } catch (patchErr) {
                            if (!patchErr.message.includes('already exists') && !patchErr.message.includes('duplicate column')) {
                                console.error(`[SAFETY PATCH] ${sc}:`, patchErr.message);
                            }
                        } finally {
                            if (sc_client) sc_client.release();
                        }
                    }
                } catch (safetyErr) {
                    console.error('[SAFETY PATCH] Failed:', safetyErr.message);
                } finally {
                    if (safetyClient) safetyClient.release();
                }
            }, 2000); // run 2s after tenant migrations finish

        } catch (e) {
            console.error('[STARTUP] Failed to run tenant migrations:', e.message);
            if (client) client.release();
        }
    }, 3000); // Delay 3s so public schema migrations finish first
}

// Startup safety: always ensure barcode UNIQUE constraint is gone
// This runs every startup regardless of migration state
setTimeout(() => {
    db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='products'", (err, row) => {
        if (err || !row) return;
        if (row.sql && row.sql.includes('UNIQUE')) {
            console.log('[STARTUP FIX] products table still has UNIQUE constraint — rebuilding...');
            db.run(`DROP TABLE IF EXISTS products_fix`, () => {
                db.run(`CREATE TABLE products_fix (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, category TEXT,
                    price REAL, stock INTEGER, barcode TEXT,
                    barcode_end TEXT, photo_base64 TEXT, buying_price REAL DEFAULT 0
                )`, () => {
                    db.run(`INSERT INTO products_fix SELECT id, name, category, price, stock, barcode, barcode_end, photo_base64, buying_price FROM products`, (err) => {
                        if (err) { console.error('[STARTUP FIX] Copy error:', err.message); return; }
                        db.run(`DROP TABLE products`, () => {
                            db.run(`ALTER TABLE products_fix RENAME TO products`, () => {
                                console.log('[STARTUP FIX] UNIQUE constraint removed successfully.');
                            });
                        });
                    });
                });
            });
        } else {
            console.log('[STARTUP CHECK] products.barcode constraint OK — no UNIQUE.');
        }
    });
}, 2000); // Delay to let migrations finish first

module.exports = db;
module.exports.asyncLocalStorage = asyncLocalStorage;
// Note: db.dbPath is set above (SQLite only) and accessible as require('./database').dbPath
