import { formatDateTime } from './_lib/analytics.mjs';
import { getSubjectName, parseSubjectId, requireAuth } from './_lib/auth.mjs';
import { executeQuery, queryAll, withTransaction } from './_lib/db.mjs';
import { GeminiServiceError, chatTutor } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts, searchParams } = getRouteParts(req, 'chat');
    const action = parts[0] || '';

    try {
        if (action === 'sessions' && req.method === 'GET') {
            const rows = await queryAll(
                `SELECT session_key,
                        MAX(subject_name) AS subject_name,
                        COUNT(*) AS message_count,
                        MAX(created_at) AS last_message_at,
                        SUBSTRING(MIN(CASE WHEN role = 'user' THEN message END), 1, 70) AS preview
                 FROM chat_history
                 WHERE user_id = ?
                 GROUP BY session_key
                 ORDER BY last_message_at DESC
                 LIMIT 25`,
                [uid]
            );
            const sessions = rows.map((r) => ({
                ...r,
                last_message_at: r.last_message_at ? formatDateTime(r.last_message_at) : '',
            }));
            return jsonResponse({ sessions });
        }

        if (action === 'history') {
            const sessionKey = String(searchParams.get('session_key') || 'default').trim().slice(0, 64);

            if (req.method === 'DELETE') {
                if (searchParams.get('all') === '1') {
                    await executeQuery('DELETE FROM chat_history WHERE user_id = ?', [uid]);
                } else {
                    await executeQuery(
                        'DELETE FROM chat_history WHERE user_id = ? AND session_key = ?',
                        [uid, sessionKey]
                    );
                }
                return jsonResponse({ message: 'Chat history cleared.' });
            }

            if (req.method === 'GET') {
                const rows = await queryAll(
                    `SELECT id, subject_name, role, message, created_at
                     FROM chat_history
                     WHERE user_id = ? AND session_key = ?
                     ORDER BY created_at ASC, id ASC`,
                    [uid, sessionKey]
                );
                const messages = rows.map((r) => ({
                    ...r,
                    created_at: r.created_at
                        ? new Date(r.created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
                        : '',
                }));
                return jsonResponse({ messages, session_key: sessionKey });
            }
        }

        if (action === 'send' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const message = String(data.message || '').trim();
            const sessionKey = String(data.session_key || 'default').trim().slice(0, 64);
            const subjectId = await parseSubjectId(data.subject_id, uid);
            const fallbackName = await getSubjectName(subjectId, uid, 'General');
            const subjectName = String(data.subject_name || fallbackName).trim().slice(0, 120);
            const mode = data.mode || 'explain';

            if (!message) return errorResponse('Please enter a question.', 400);

            const history = await queryAll(
                `SELECT role, message
                 FROM chat_history
                 WHERE user_id = ? AND session_key = ?
                 ORDER BY id DESC
                 LIMIT 12`,
                [uid, sessionKey]
            );
            history.reverse();

            let reply;
            try {
                reply = await chatTutor(history, message, subjectName, mode);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }

            await withTransaction(async (conn) => {
                await conn.execute(
                    `INSERT INTO chat_history (user_id, subject_id, session_key, subject_name, role, message)
                     VALUES (?, ?, ?, ?, 'user', ?)`,
                    [uid, subjectId, sessionKey, subjectName, message]
                );
                await conn.execute(
                    `INSERT INTO chat_history (user_id, subject_id, session_key, subject_name, role, message)
                     VALUES (?, ?, ?, ?, 'assistant', ?)`,
                    [uid, subjectId, sessionKey, subjectName, reply]
                );
            });

            return jsonResponse({
                reply,
                session_key: sessionKey,
                subject_name: subjectName,
                timestamp: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
            });
        }

        return errorResponse('Chat endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Chat error: ${err.message}`, 500);
    }
};
