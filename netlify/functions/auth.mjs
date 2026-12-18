import crypto from 'node:crypto';
import { executeQuery, queryOne, sanitizeDbError, withTransaction } from './_lib/db.mjs';
import {
    buildClearSessionCookieHeader,
    buildSessionCookieHeader,
    createSessionToken,
    getCurrentUser,
    hashPassword,
    isValidEmail,
    requireAuth,
    validatePasswordStrength,
    verifyPassword,
} from './_lib/auth.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

export default async (req) => {
    const { parts } = getRouteParts(req, 'auth');
    const action = parts[0] || '';

    try {
        if (action === 'register' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const fullName = String(data.full_name || '').trim();
            const email = String(data.email || '').trim().toLowerCase();
            const password = String(data.password || '');
            const gradeLevel = String(data.grade_level || 'Undergraduate').trim().slice(0, 80);
            const institution = String(data.institution || '').trim().slice(0, 160);
            const major = String(data.major || '').trim().slice(0, 120);

            if (fullName.length < 2 || fullName.length > 120) {
                return errorResponse('Please enter your full name (2-120 characters).', 400);
            }
            if (!isValidEmail(email)) {
                return errorResponse('Please provide a valid email address.', 400);
            }
            const [validPw, pwMsg] = validatePasswordStrength(password);
            if (!validPw) return errorResponse(pwMsg, 400);

            const existing = await queryOne('SELECT id FROM users WHERE email = ?', [email]);
            if (existing) {
                return errorResponse('An account with this email already exists.', 409);
            }

            const pwHash = hashPassword(password);
            const userId = await withTransaction(async (conn) => {
                const [uRes] = await conn.execute(
                    'INSERT INTO users (full_name, email, password_hash) VALUES (?, ?, ?)',
                    [fullName, email, pwHash]
                );
                const uid = uRes.insertId;
                await conn.execute(
                    'INSERT INTO user_profiles (user_id, grade_level, institution, major) VALUES (?, ?, ?, ?)',
                    [uid, gradeLevel, institution, major]
                );
                const starterSubjects = [
                    ['Computer Science', 'CS101', '#4f46e5', 20.0],
                    ['Mathematics', 'MATH101', '#7c3aed', 18.0],
                    ['General Studies', 'GEN101', '#0ea5e9', 10.0],
                ];
                for (const [sName, sCode, sColor, sHours] of starterSubjects) {
                    await conn.execute(
                        'INSERT INTO subjects (user_id, name, code, color, target_hours) VALUES (?, ?, ?, ?, ?)',
                        [uid, sName, sCode, sColor, sHours]
                    );
                }
                await conn.execute(
                    `INSERT INTO notifications (user_id, title, message, notif_type) VALUES (?, ?, ?, 'ai_tip')`,
                    [
                        uid,
                        'Welcome to Smart Study AI!',
                        'Start by asking the AI Tutor a question, uploading a PDF, or generating your weekly study plan.',
                    ]
                );
                return uid;
            });

            const { token } = createSessionToken(userId, true);
            return jsonResponse(
                {
                    message: 'Registration successful.',
                    redirect: '/dashboard',
                    token,
                    remember: true,
                    user: { id: userId, full_name: fullName, email, role: 'student' },
                },
                201,
                { 'Set-Cookie': buildSessionCookieHeader(req, userId, true, token) }
            );
        }

        if (action === 'login' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const email = String(data.email || '').trim().toLowerCase();
            const password = String(data.password || '');
            const remember = data.remember !== undefined ? Boolean(data.remember) : true;

            if (!email || !password) {
                return errorResponse('Email and password are required.', 400);
            }

            const user = await queryOne(
                'SELECT id, full_name, email, password_hash, is_active FROM users WHERE email = ?',
                [email]
            );
            if (!user || !verifyPassword(password, user.password_hash)) {
                return errorResponse('Invalid email or password.', 401);
            }
            if (!user.is_active) {
                return errorResponse('This account is deactivated.', 403);
            }

            await executeQuery('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
            const { token } = createSessionToken(user.id, remember);
            return jsonResponse(
                {
                    message: 'Login successful.',
                    redirect: '/dashboard',
                    token,
                    remember,
                    user: { id: user.id, full_name: user.full_name, email: user.email },
                },
                200,
                { 'Set-Cookie': buildSessionCookieHeader(req, user.id, remember, token) }
            );
        }

        if (action === 'logout' && req.method === 'POST') {
            return jsonResponse(
                { message: 'Logged out successfully.', redirect: '/login' },
                200,
                { 'Set-Cookie': buildClearSessionCookieHeader(req) }
            );
        }

        if (action === 'forgot-password' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const email = String(data.email || '').trim().toLowerCase();
            if (!isValidEmail(email)) {
                return errorResponse('Enter a valid registered email address.', 400);
            }

            const user = await queryOne('SELECT id, full_name FROM users WHERE email = ?', [email]);
            if (!user) {
                return errorResponse('No account found with that email address.', 404);
            }

            const token = crypto.randomBytes(4).toString('hex').toUpperCase();
            const expires = new Date(Date.now() + 30 * 60 * 1000);
            await executeQuery(
                'UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?',
                [token, expires, user.id]
            );
            return jsonResponse({
                message: 'Password reset code generated (valid for 30 minutes).',
                demo_reset_code: token,
            });
        }

        if (action === 'reset-password' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const email = String(data.email || '').trim().toLowerCase();
            const token = String(data.reset_code || '').trim().toUpperCase();
            const newPassword = String(data.new_password || '');

            if (!email || !token) {
                return errorResponse('Email and reset code are required.', 400);
            }
            const [validPw, pwMsg] = validatePasswordStrength(newPassword);
            if (!validPw) return errorResponse(pwMsg, 400);

            const user = await queryOne(
                'SELECT id, reset_token, reset_token_expires FROM users WHERE email = ?',
                [email]
            );
            if (!user || !user.reset_token || user.reset_token !== token) {
                return errorResponse('Invalid reset code.', 400);
            }
            if (user.reset_token_expires && new Date(user.reset_token_expires) < new Date()) {
                return errorResponse('Reset code has expired. Please request a new one.', 400);
            }

            await executeQuery(
                'UPDATE users SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?',
                [hashPassword(newPassword), user.id]
            );
            return jsonResponse({ message: 'Password updated successfully. You can now log in.' });
        }

        if (action === 'profile') {
            const auth = await requireAuth(req);
            if (auth.error) return auth.error;

            if (req.method === 'GET') {
                const user = auth.user;
                return jsonResponse({
                    user: {
                        ...user,
                        daily_goal_hours: Number(user.daily_goal_hours || 3),
                        created_at: user.created_at ? new Date(user.created_at).toISOString() : null,
                    },
                });
            }

            if (req.method === 'PUT') {
                const data = await parseJsonBody(req);
                const fullName = String(data.full_name || '').trim();
                const gradeLevel = String(data.grade_level || 'Undergraduate').trim().slice(0, 80);
                const institution = String(data.institution || '').trim().slice(0, 160);
                const major = String(data.major || '').trim().slice(0, 120);
                const bio = String(data.bio || '').trim().slice(0, 1000);
                const preferredTheme = data.preferred_theme === 'dark' ? 'dark' : 'light';
                const parsedGoal = Number(data.daily_goal_hours ?? 3);

                if (Number.isNaN(parsedGoal)) {
                    return errorResponse('Daily goal hours must be a number between 0.5 and 18.', 400);
                }
                if (fullName.length < 2) {
                    return errorResponse('Full name must be at least 2 characters.', 400);
                }
                const dailyGoal = Math.min(18, Math.max(0.5, parsedGoal));

                await withTransaction(async (conn) => {
                    await conn.execute('UPDATE users SET full_name = ? WHERE id = ?', [fullName, auth.userId]);
                    await conn.execute(
                        `INSERT INTO user_profiles (user_id, grade_level, institution, major, daily_goal_hours, preferred_theme, bio)
                         VALUES (?, ?, ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE
                             grade_level = VALUES(grade_level),
                             institution = VALUES(institution),
                             major = VALUES(major),
                             daily_goal_hours = VALUES(daily_goal_hours),
                             preferred_theme = VALUES(preferred_theme),
                             bio = VALUES(bio)`,
                        [auth.userId, gradeLevel, institution, major, dailyGoal, preferredTheme, bio]
                    );
                });

                const updated = await getCurrentUser(req);
                return jsonResponse({ message: 'Profile updated successfully.', user: updated });
            }
        }

        if (action === 'theme' && req.method === 'POST') {
            const auth = await requireAuth(req);
            if (auth.error) return auth.error;
            const data = await parseJsonBody(req);
            if (data.theme !== 'light' && data.theme !== 'dark') {
                return errorResponse('Invalid theme.', 400);
            }
            await executeQuery('UPDATE user_profiles SET preferred_theme = ? WHERE user_id = ?', [
                data.theme,
                auth.userId,
            ]);
            return jsonResponse({ theme: data.theme });
        }

        if (action === 'change-password' && req.method === 'POST') {
            const auth = await requireAuth(req);
            if (auth.error) return auth.error;
            const data = await parseJsonBody(req);
            const currentPw = String(data.current_password || '');
            const newPw = String(data.new_password || '');

            const userRow = await queryOne('SELECT password_hash FROM users WHERE id = ?', [auth.userId]);
            if (!userRow || !verifyPassword(currentPw, userRow.password_hash)) {
                return errorResponse('Current password is incorrect.', 400);
            }
            const [validPw, pwMsg] = validatePasswordStrength(newPw);
            if (!validPw) return errorResponse(pwMsg, 400);

            await executeQuery('UPDATE users SET password_hash = ? WHERE id = ?', [
                hashPassword(newPw),
                auth.userId,
            ]);
            return jsonResponse({ message: 'Password changed successfully.' });
        }

        return errorResponse('Auth endpoint not found.', 404);
    } catch (err) {
        console.error('Auth function error:', err?.code || err?.name || 'AUTH_ERROR');
        const msg = err?.code ? sanitizeDbError(err) : 'Authentication service error. Please try again.';
        return errorResponse(msg, 500);
    }
};
