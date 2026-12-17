import { executeQuery, queryAll, queryOne } from './_lib/db.mjs';
import { requireAuth } from './_lib/auth.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts } = getRouteParts(req, 'subjects');

    try {
        if (parts.length === 0) {
            if (req.method === 'GET') {
                const rows = await queryAll(
                    'SELECT id, name, code, color, target_hours, exam_date FROM subjects WHERE user_id = ? ORDER BY name ASC',
                    [uid]
                );
                const subjects = rows.map((r) => ({
                    ...r,
                    target_hours: Number(r.target_hours || 0),
                    exam_date: r.exam_date
                        ? r.exam_date instanceof Date
                            ? r.exam_date.toISOString().slice(0, 10)
                            : String(r.exam_date).slice(0, 10)
                        : null,
                }));
                return jsonResponse({ subjects });
            }

            if (req.method === 'POST') {
                const data = await parseJsonBody(req);
                const name = String(data.name || '').trim().slice(0, 120);
                const code = String(data.code || '').trim().slice(0, 30);
                const color = String(data.color || '#4f46e5').trim().slice(0, 20);
                const examDate = data.exam_date || null;
                const targetHours = Number(data.target_hours ?? 20);

                if (!name) return errorResponse('Subject name is required.', 400);
                if (Number.isNaN(targetHours) || targetHours < 0) {
                    return errorResponse('Target hours must be numeric.', 400);
                }

                const existing = await queryOne('SELECT id FROM subjects WHERE user_id = ? AND name = ?', [uid, name]);
                if (existing) {
                    return errorResponse('Subject with this name already exists.', 409);
                }

                const id = await executeQuery(
                    'INSERT INTO subjects (user_id, name, code, color, target_hours, exam_date) VALUES (?, ?, ?, ?, ?, ?)',
                    [uid, name, code, color, Math.max(0, targetHours), examDate]
                );
                return jsonResponse({ id, message: 'Subject added.' }, 201);
            }
        }

        const subjectId = Number(parts[0]);
        if (!Number.isInteger(subjectId) || subjectId <= 0) {
            return errorResponse('Invalid subject ID.', 400);
        }

        if (req.method === 'DELETE') {
            await executeQuery('DELETE FROM subjects WHERE id = ? AND user_id = ?', [subjectId, uid]);
            return jsonResponse({ message: 'Subject deleted.' });
        }

        if (req.method === 'PUT') {
            const data = await parseJsonBody(req);
            const name = String(data.name || '').trim().slice(0, 120);
            const code = String(data.code || '').trim().slice(0, 30);
            const color = String(data.color || '#4f46e5').trim().slice(0, 20);
            const examDate = data.exam_date || null;
            const targetHours = Number(data.target_hours ?? 20);

            if (!name) return errorResponse('Subject name is required.', 400);
            if (Number.isNaN(targetHours) || targetHours < 0) {
                return errorResponse('Target hours must be numeric.', 400);
            }

            await executeQuery(
                'UPDATE subjects SET name = ?, code = ?, color = ?, target_hours = ?, exam_date = ? WHERE id = ? AND user_id = ?',
                [name, code, color, Math.max(0, targetHours), examDate, subjectId, uid]
            );
            return jsonResponse({ message: 'Subject updated.' });
        }

        return errorResponse('Method not allowed.', 405);
    } catch (err) {
        return errorResponse(`Subjects error: ${err.message}`, 500);
    }
};
