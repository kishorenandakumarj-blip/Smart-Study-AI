/**
 * MySQL connection pool and parameterized query helpers using mysql2/promise.
 */

import mysql from 'mysql2/promise';
import { getEnv } from './env.mjs';

let pool = null;

export function getPool() {
    if (pool) return pool;

    const host = getEnv('MYSQL_HOST');
    const user = getEnv('MYSQL_USER');
    const database = getEnv('MYSQL_DATABASE', 'smart_study_ai');

    if (!host || !user || !database) {
        throw new Error(
            'MySQL environment variables (MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE) are not configured.'
        );
    }

    const port = Number(getEnv('MYSQL_PORT', '3306')) || 3306;
    const password = getEnv('MYSQL_PASSWORD', '');
    const sslMode = getEnv('MYSQL_SSL', '').toLowerCase();

    const poolConfig = {
        host,
        port,
        user,
        password,
        database,
        charset: 'utf8mb4',
        waitForConnections: true,
        connectionLimit: Number(getEnv('MYSQL_POOL_SIZE', '5')) || 5,
        queueLimit: 0,
        enableKeepAlive: true,
        connectTimeout: 10000,
    };

    if (sslMode === 'true' || sslMode === '1' || sslMode === 'required' || sslMode === 'require') {
        poolConfig.ssl = {
            rejectUnauthorized: getEnv('MYSQL_SSL_REJECT_UNAUTHORIZED', 'false').toLowerCase() === 'true',
        };
    }

    pool = mysql.createPool(poolConfig);
    return pool;
}

export async function queryAll(sql, params = []) {
    const [rows] = await getPool().execute(sql, params);
    return rows;
}

export async function queryOne(sql, params = []) {
    const rows = await queryAll(sql, params);
    return rows.length > 0 ? rows[0] : null;
}

export async function executeQuery(sql, params = []) {
    const [result] = await getPool().execute(sql, params);
    return result.insertId || 0;
}

export async function withTransaction(callback) {
    const conn = await getPool().getConnection();
    try {
        await conn.beginTransaction();
        const result = await callback(conn);
        await conn.commit();
        return result;
    } catch (err) {
        try {
            await conn.rollback();
        } catch {
            // ignore rollback error
        }
        throw err;
    } finally {
        conn.release();
    }
}

export async function testDbConnection() {
    try {
        const row = await queryOne('SELECT 1 AS ok');
        return {
            connected: Boolean(row && Number(row.ok) === 1),
            message: 'Connected to MySQL',
        };
    } catch (err) {
        return {
            connected: false,
            message: `Database connection failed: ${err.message}`,
        };
    }
}
