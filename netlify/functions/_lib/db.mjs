/**
 * MySQL connection pool and parameterized query helpers using mysql2/promise.
 * Supports local MySQL and cloud Aiven MySQL with TLS/SSL certificate verification.
 */

import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { getEnv } from './env.mjs';

let pool = null;

function resolveCaCertificate() {
    const rawCa = getEnv('MYSQL_SSL_CA') || getEnv('MYSQL_CA_CERT');
    if (rawCa) {
        if (rawCa.includes('-----BEGIN CERTIFICATE-----')) {
            return rawCa.replace(/\\n/g, '\n').trim();
        }
        try {
            const compactBase64 = rawCa.replace(/\s+/g, '');
            const decoded = Buffer.from(compactBase64, 'base64').toString('utf8').trim();
            if (decoded.includes('-----BEGIN CERTIFICATE-----')) {
                return decoded;
            }
        } catch {
            // fall through if not valid base64
        }
        throw new Error('Configured MYSQL_SSL_CA is neither a valid PEM certificate nor a Base64-encoded PEM certificate.');
    }

    const caPath = getEnv('MYSQL_SSL_CA_PATH');
    if (caPath) {
        const resolved = path.isAbsolute(caPath) ? caPath : path.resolve(process.cwd(), caPath);
        if (fs.existsSync(resolved)) {
            return fs.readFileSync(resolved, 'utf8');
        }
        throw new Error('Configured MYSQL_SSL_CA_PATH certificate file was not found.');
    }

    return null;
}

function buildSslOptions() {
    const sslMode = getEnv('MYSQL_SSL', '').toLowerCase();
    const host = getEnv('MYSQL_HOST', '');
    const ca = resolveCaCertificate();

    const sslExplicitlyDisabled = sslMode === 'false' || sslMode === '0' || sslMode === 'off' || sslMode === 'disabled';
    if (sslExplicitlyDisabled) return undefined;

    const sslEnabled =
        sslMode === 'true' ||
        sslMode === '1' ||
        sslMode === 'required' ||
        sslMode === 'require' ||
        Boolean(ca) ||
        host.endsWith('.aivencloud.com');

    if (!sslEnabled) return undefined;

    const rejectEnv = getEnv('MYSQL_SSL_REJECT_UNAUTHORIZED', 'true').toLowerCase();
    const isProd = getEnv('CONTEXT') === 'production' || getEnv('NODE_ENV') === 'production';
    const rejectUnauthorized = isProd ? true : rejectEnv !== 'false';

    const sslConfig = {
        rejectUnauthorized,
        minVersion: 'TLSv1.2',
    };
    if (ca) {
        sslConfig.ca = ca;
    }
    return sslConfig;
}

export function sanitizeDbError(err) {
    const code = err?.code || '';
    if (!err) return 'Database connection failed.';
    if (code === 'HANDSHAKE_SSL_ERROR' || String(err.message || '').includes('certificate')) {
        return 'Database SSL certificate verification failed. Ensure MYSQL_SSL_CA contains the Aiven CA certificate.';
    }
    if (code === 'ER_ACCESS_DENIED_ERROR') {
        return 'Database authentication failed.';
    }
    if (code === 'ENOTFOUND' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
        return 'Database server is unreachable.';
    }
    if (code === 'ER_BAD_DB_ERROR') {
        return 'Configured database schema was not found.';
    }
    if (String(err.message || '').includes('environment variables')) {
        return err.message;
    }
    return 'Database operation failed.';
}

export function getPool() {
    if (pool) return pool;

    const host = getEnv('MYSQL_HOST');
    const user = getEnv('MYSQL_USER');
    const database = getEnv('MYSQL_DATABASE', 'defaultdb');

    if (!host || !user || !database) {
        throw new Error(
            'MySQL environment variables (MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE) are not configured.'
        );
    }

    const port = Number(getEnv('MYSQL_PORT', '3306')) || 3306;
    const password = getEnv('MYSQL_PASSWORD', '');
    const ssl = buildSslOptions();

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
        ...(ssl ? { ssl } : {}),
    };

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
        const ok = Boolean(row && Number(row.ok) === 1);
        return {
            connected: ok,
            message: ok ? 'Connected to MySQL' : 'Database health check returned unexpected result.',
        };
    } catch (err) {
        console.error('Database health check failed:', err?.code || err?.name || 'DB_ERROR');
        return {
            connected: false,
            message: sanitizeDbError(err),
        };
    }
}
