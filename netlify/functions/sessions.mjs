import { createNotification, parseSubjectId, requireAuth, upsertTopicProgress } from './_lib/auth.mjs';
import { executeQuery, queryAll } from './_lib/db.mjs';
import { errorResponse, jsonResponse, parseJsonBody } from './_lib/http.mjs';

const ALLOWED_TYPES = new Set(['reading', 'practice', 'revision', 'quiz', 'video', 'other']);

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;

    try {
        if (req.method === 'GET') {
            const rows = await queryAll(
                `SELECT ss.id, ss.topic, ss.duration_minutes, ss.session_type, ss.notes, ss.session_date,
                        COALESCE(s.name, 'General') AS subject_name
                 FROM study_sessions ss
                 LEFT JOIN subjects s ON s.id = ss.subject_id
                 WHERE ss.user_id = ?
                 ORDER BY ss.session_date DESC, ss.created_at DESC
                 LIMIT 30`,
                [uid]
            );
            const sessions = rows.map((r) => ({
                ...r,
                session_date:
                    r.session_date instanceof Date
                        ? r.session_date.toISOString().slice(0, 10)
                        : String(r.session_date).slice(0, 10),
            }));
            return jsonResponse({ sessions });
        }

        if (req.method === 'POST') {
            const data = await parseJsonBody(req);
            const subjectId = await parseSubjectId(data.subject_id, uid);
            const topic = String(data.topic || '').trim().slice(0, 180);
            const sessionType = ALLOWED_TYPES.has(data.session_type) ? data.session_type : 'reading';
            const sessionDate = data.session_date || new Date().toISOString().slice(0, 10);
            const notesTxt = String(data.notes || '').trim().slice(0, 1000);
            const markCompleted = Boolean(data.mark_completed);
            const durationMinutes = Number.parseInt(data.duration_minutes, 10);

            if (!topic) return errorResponse('Please enter the topic you studied.', 400);
            if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
                return errorResponse('Duration must be between 1 and 1440 minutes.', 400);
            }

            const id = await executeQuery(
                `INSERT INTO study_sessions (user_id, subject_id, topic, duration_minutes, session_type, notes, session_date)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [uid, subjectId, topic, durationMinutes, sessionType, notesTxt, sessionDate]
            );
            await upsertTopicProgress(uid, subjectId, topic, {
                addedHours: durationMinutes / 60,
                masteryDelta: markCompleted ? 10 : 5,
                markCompleted,
            });
            await createNotification(
                uid,
                'Study Session Logged',
                `Logged ${durationMinutes} mins on '${topic}'. Keep your streak going!`,
                'success'
            );
            return jsonResponse({ id, message: 'Study session logged successfully.' }, 201);
        }

        return errorResponse('Method not allowed.', 405);
    } catch (err) {
        return errorResponse(`Sessions error: ${err.message}`, 500);
    }
};
