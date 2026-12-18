/**
 * Authentication, Werkzeug-compatible password hashing, signed session cookies, and topic helpers.
 */

import crypto from 'node:crypto';
import { getEnv } from './env.mjs';
import { errorResponse } from './http.mjs';
import { executeQuery, queryOne, sanitizeDbError } from './db.mjs';

const EMAIL_REGEX = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const SESSION_COOKIE_NAME = 'smart_study_session';
const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function getSessionSecret() {
    return getEnv('SECRET_KEY', 'smart-study-ai-dev-secret-key-change-in-production');
}

export function isValidEmail(email) {
    return Boolean(email && email.length <= 190 && EMAIL_REGEX.test(String(email).trim()));
}

export function validatePasswordStrength(password) {
    if (!password || password.length < 8) {
        return [false, 'Password must be at least 8 characters long.'];
    }
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
        return [false, 'Password must contain at least one letter and one number.'];
    }
    return [true, ''];
}

function randomSalt(length = 16) {
    const bytes = crypto.randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i++) {
        out += ALPHANUM[bytes[i] % ALPHANUM.length];
    }
    return out;
}

/**
 * Hash password in Werkzeug-compatible scrypt:32768:8:1$salt$hex format.
 */
export function hashPassword(password) {
    const N = 32768;
    const r = 8;
    const p = 1;
    const salt = randomSalt(16);
    const dk = crypto.scryptSync(password, salt, 64, { N, r, p, maxmem: 128 * 1024 * 1024 });
    return `scrypt:${N}:${r}:${p}$${salt}$${dk.toString('hex')}`;
}

/**
 * Verify password against Werkzeug scrypt:... or pbkdf2:sha256:... hashes.
 */
export function verifyPassword(password, storedHash) {
    if (!password || !storedHash || !storedHash.includes('$')) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [method, salt, expectedHex] = parts;
    if (!salt || !expectedHex || !/^[0-9a-fA-F]+$/.test(expectedHex)) return false;

    try {
        const expectedBuf = Buffer.from(expectedHex, 'hex');

        if (method.startsWith('scrypt:')) {
            const [, nStr, rStr, pStr] = method.split(':');
            const N = Number(nStr) || 32768;
            const r = Number(rStr) || 8;
            const p = Number(pStr) || 1;
            const derived = crypto.scryptSync(password, salt, expectedBuf.length, {
                N,
                r,
                p,
                maxmem: 128 * 1024 * 1024,
            });
            return derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
        }

        if (method.startsWith('pbkdf2:')) {
            const [, digest = 'sha256', iterStr = '600000'] = method.split(':');
            const iterations = Number(iterStr) || 600000;
            const derived = crypto.pbkdf2Sync(password, salt, iterations, expectedBuf.length, digest);
            return derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
        }
    } catch {
        return false;
    }

    return false;
}

function signPayload(payloadObj) {
    const data = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function verifyToken(token) {
    if (!token || !token.includes('.')) return null;
    const [data, sig] = token.split('.');
    if (!data || !sig) return null;
    const expected = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (!parsed.uid || !parsed.exp || Date.now() > parsed.exp) return null;
        return parsed;
    } catch {
        return null;
    }
}

function parseCookies(req) {
    const header = req.headers.get('cookie') || '';
    const map = {};
    header.split(';').forEach((pair) => {
        const idx = pair.indexOf('=');
        if (idx > 0) {
            const key = pair.slice(0, idx).trim();
            const val = pair.slice(idx + 1).trim();
            if (!key) return;
            try {
                map[key] = decodeURIComponent(val);
            } catch {
                map[key] = val;
            }
        }
    });
    return map;
}

function extractBearerToken(req) {
    const authHeader = req.headers.get('authorization') || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

function isSecureRequest(req) {
    const url = new URL(req.url);
    const forwardedProto = (req.headers.get('x-forwarded-proto') || '').toLowerCase();
    return url.protocol === 'https:' || forwardedProto.includes('https');
}

export function createSessionToken(userId, remember = true) {
    const maxAgeSec = remember ? 7 * 24 * 60 * 60 : 24 * 60 * 60;
    const token = signPayload({ uid: userId, exp: Date.now() + maxAgeSec * 1000 });
    return { token, maxAgeSec };
}

export function buildSessionCookieHeader(req, userId, remember = true, existingToken = null) {
    const { token: generatedToken, maxAgeSec } = createSessionToken(userId, remember);
    const token = existingToken || generatedToken;
    const isHttps = isSecureRequest(req);
    const parts = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
    ];
    if (remember) parts.push(`Max-Age=${maxAgeSec}`);
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
}

export function buildClearSessionCookieHeader(req) {
    const isHttps = isSecureRequest(req);
    const parts = [
        `${SESSION_COOKIE_NAME}=`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        'Max-Age=0',
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
}

export async function getCurrentUser(req) {
    const cookies = parseCookies(req);
    const rawToken = cookies[SESSION_COOKIE_NAME] || extractBearerToken(req);
    const payload = verifyToken(rawToken);
    if (!payload) return null;
    return queryOne(
        `SELECT u.id, u.full_name, u.email, u.role, u.created_at,
                p.avatar_color, p.grade_level, p.institution, p.major,
                p.daily_goal_hours, p.preferred_theme, p.bio
         FROM users u
         LEFT JOIN user_profiles p ON p.user_id = u.id
         WHERE u.id = ? AND u.is_active = 1`,
        [payload.uid]
    );
}

export async function requireAuth(req) {
    try {
        const user = await getCurrentUser(req);
        if (!user) {
            return { error: errorResponse('Authentication required. Please log in.', 401) };
        }
        return { user, userId: user.id };
    } catch (err) {
        console.error('Authentication check failed:', err?.code || err?.name || 'AUTH_DB_ERROR');
        return { error: errorResponse(sanitizeDbError(err), 503) };
    }
}

export async function createNotification(userId, title, message, notifType = 'info') {
    const allowed = new Set(['info', 'success', 'reminder', 'ai_tip']);
    const safeType = allowed.has(notifType) ? notifType : 'info';
    await executeQuery(
        `INSERT INTO notifications (user_id, title, message, notif_type) VALUES (?, ?, ?, ?)`,
        [userId, String(title || '').slice(0, 180), message, safeType]
    );
}

export async function parseSubjectId(rawValue, userId) {
    if (rawValue === null || rawValue === undefined || rawValue === '' || rawValue === 'null' || rawValue === 0 || rawValue === '0') {
        return null;
    }
    const sid = Number(rawValue);
    if (!Number.isInteger(sid) || sid <= 0) return null;
    const row = await queryOne('SELECT id FROM subjects WHERE id = ? AND user_id = ?', [sid, userId]);
    return row ? row.id : null;
}

export async function getSubjectName(subjectId, userId, fallback = 'General') {
    if (!subjectId) return fallback;
    const row = await queryOne('SELECT name FROM subjects WHERE id = ? AND user_id = ?', [subjectId, userId]);
    return row ? row.name : fallback;
}

export async function upsertTopicProgress(
    userId,
    subjectId,
    topicName,
    { addedHours = 0, masteryDelta = 0, markCompleted = false } = {}
) {
    const cleanTopic = String(topicName || '').trim().slice(0, 200);
    if (!cleanTopic) return;

    const existing = await queryOne(
        `SELECT id, status, study_hours, mastery_score
         FROM learning_progress
         WHERE user_id = ? AND topic_name = ? AND (subject_id <=> ?)`,
        [userId, cleanTopic, subjectId]
    );

    const today = new Date().toISOString().slice(0, 10);
    if (existing) {
        const newHours = Number((Number(existing.study_hours || 0) + addedHours).toFixed(2));
        const newMastery = Math.min(100, Math.max(0, Number((Number(existing.mastery_score || 0) + masteryDelta).toFixed(2))));
        const newStatus = markCompleted
            ? 'completed'
            : existing.status === 'completed'
            ? 'completed'
            : 'in_progress';
        const completedAt = newStatus === 'completed' && existing.status !== 'completed' ? new Date() : null;
        await executeQuery(
            `UPDATE learning_progress
             SET study_hours = ?, mastery_score = ?, status = ?, last_studied_date = ?,
                 completed_at = COALESCE(completed_at, ?)
             WHERE id = ?`,
            [newHours, newMastery, newStatus, today, completedAt, existing.id]
        );
    } else {
        const status = markCompleted ? 'completed' : 'in_progress';
        const completedAt = markCompleted ? new Date() : null;
        const mastery = Math.min(100, Math.max(0, Number(masteryDelta.toFixed(2))));
        await executeQuery(
            `INSERT INTO learning_progress
             (user_id, subject_id, topic_name, status, study_hours, mastery_score, last_studied_date, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, subjectId, cleanTopic, status, Number(addedHours.toFixed(2)), mastery, today, completedAt]
        );
    }
}
