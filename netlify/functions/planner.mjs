import { createNotification, parseSubjectId, requireAuth, upsertTopicProgress } from './_lib/auth.mjs';
import { executeQuery, queryAll, queryOne, withTransaction } from './_lib/db.mjs';
import { GeminiServiceError, generateStudyPlan } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

const PLAN_TYPES = new Set(['daily', 'weekly', 'revision']);
const PRIORITIES = new Set(['low', 'medium', 'high']);

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts, searchParams } = getRouteParts(req, 'planner');

    try {
        if (parts[0] === 'tasks' && parts.length === 1) {
            if (req.method === 'GET') {
                const planType = searchParams.get('plan_type');
                const clauses = ['sp.user_id = ?'];
                const params = [uid];
                if (PLAN_TYPES.has(planType)) {
                    clauses.push('sp.plan_type = ?');
                    params.push(planType);
                }

                const rows = await queryAll(
                    `SELECT sp.id, sp.subject_id, COALESCE(s.name, 'General') AS subject_name,
                            COALESCE(s.color, '#4f46e5') AS subject_color,
                            sp.title, sp.plan_type, sp.scheduled_date, sp.start_time, sp.end_time,
                            sp.duration_hours, sp.priority, sp.is_completed, sp.ai_generated, sp.description
                     FROM study_plans sp
                     LEFT JOIN subjects s ON s.id = sp.subject_id
                     WHERE ${clauses.join(' AND ')}
                     ORDER BY sp.is_completed ASC, sp.scheduled_date ASC, sp.start_time ASC`,
                    params
                );
                const tasks = rows.map((r) => ({
                    ...r,
                    scheduled_date: r.scheduled_date
                        ? r.scheduled_date instanceof Date
                            ? r.scheduled_date.toISOString().slice(0, 10)
                            : String(r.scheduled_date).slice(0, 10)
                        : null,
                    start_time: r.start_time ? String(r.start_time).slice(0, 5) : '',
                    end_time: r.end_time ? String(r.end_time).slice(0, 5) : '',
                    duration_hours: Number(r.duration_hours || 1),
                    is_completed: Boolean(r.is_completed),
                    ai_generated: Boolean(r.ai_generated),
                }));
                return jsonResponse({ tasks });
            }

            if (req.method === 'POST') {
                const data = await parseJsonBody(req);
                const title = String(data.title || '').trim().slice(0, 200);
                const subjectId = await parseSubjectId(data.subject_id, uid);
                const planType = PLAN_TYPES.has(data.plan_type) ? data.plan_type : 'daily';
                const scheduledDate = data.scheduled_date || new Date().toISOString().slice(0, 10);
                const startTime = data.start_time || null;
                const endTime = data.end_time || null;
                const priority = PRIORITIES.has(data.priority) ? data.priority : 'medium';
                const description = String(data.description || '').trim().slice(0, 1000);
                const parsedDur = Number(data.duration_hours ?? 1);

                if (!title) return errorResponse('Task title is required.', 400);
                if (Number.isNaN(parsedDur)) return errorResponse('Duration hours must be numeric.', 400);
                const durationHours = Math.min(24, Math.max(0.25, parsedDur));

                const id = await executeQuery(
                    `INSERT INTO study_plans
                     (user_id, subject_id, title, plan_type, scheduled_date, start_time, end_time, duration_hours, priority, ai_generated, description)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
                    [uid, subjectId, title, planType, scheduledDate, startTime, endTime, durationHours, priority, description]
                );
                return jsonResponse({ id, message: 'Study task added.' }, 201);
            }
        }

        if (parts[0] === 'generate' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const parsedHours = Number(data.daily_hours ?? 3);
            if (Number.isNaN(parsedHours)) {
                return errorResponse('Available study hours must be numeric.', 400);
            }
            const dailyHours = Math.min(16, Math.max(0.5, parsedHours));
            const planScope = PLAN_TYPES.has(data.plan_scope) ? data.plan_scope : 'weekly';
            const startDate = data.start_date || new Date().toISOString().slice(0, 10);
            const focusNotes = String(data.focus_notes || '').trim().slice(0, 500);

            const subjects = await queryAll(
                'SELECT id, name, exam_date, target_hours FROM subjects WHERE user_id = ?',
                [uid]
            );
            if (!subjects.length) {
                return errorResponse('Please add at least one subject before generating a study plan.', 400);
            }
            const subjectLookup = new Map(subjects.map((s) => [String(s.name).toLowerCase(), s.id]));

            let tasks;
            try {
                tasks = await generateStudyPlan(subjects, dailyHours, startDate, planScope, focusNotes);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }

            const created = await withTransaction(async (conn) => {
                let count = 0;
                for (const t of tasks) {
                    const title = String(t.title || '').trim().slice(0, 200);
                    if (!title) continue;
                    const subjId = subjectLookup.get(String(t.subject_name || '').trim().toLowerCase()) || null;
                    const pType = PLAN_TYPES.has(t.plan_type) ? t.plan_type : planScope;
                    const priority = PRIORITIES.has(t.priority) ? t.priority : 'medium';
                    const sDate = t.scheduled_date || startDate;
                    const sTime = t.start_time || null;
                    const eTime = t.end_time || null;
                    const rawDur = Number(t.duration_hours ?? 1);
                    const dur = Number.isNaN(rawDur) ? 1.0 : Math.min(12, Math.max(0.25, rawDur));
                    const desc = String(t.description || '').slice(0, 1000);
                    await conn.execute(
                        `INSERT INTO study_plans
                         (user_id, subject_id, title, plan_type, scheduled_date, start_time, end_time, duration_hours, priority, ai_generated, description)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
                        [uid, subjId, title, pType, sDate, sTime, eTime, dur, priority, desc]
                    );
                    count++;
                }
                return count;
            });

            await createNotification(
                uid,
                'AI Study Plan Ready',
                `Generated ${created} personalized ${planScope} study tasks.`,
                'ai_tip'
            );
            return jsonResponse({ created_count: created, message: `Generated ${created} study plan tasks.` }, 201);
        }

        if (parts[0] === 'tasks' && parts.length === 2) {
            const taskId = Number(parts[1]);
            if (!Number.isInteger(taskId) || taskId <= 0) return errorResponse('Invalid task ID.', 400);

            if (req.method === 'DELETE') {
                await executeQuery('DELETE FROM study_plans WHERE id = ? AND user_id = ?', [taskId, uid]);
                return jsonResponse({ message: 'Study task deleted.' });
            }

            if (req.method === 'PUT') {
                const existing = await queryOne('SELECT * FROM study_plans WHERE id = ? AND user_id = ?', [taskId, uid]);
                if (!existing) return errorResponse('Study task not found.', 404);

                const data = await parseJsonBody(req);
                const title = String(data.title || existing.title).trim().slice(0, 200);
                const subjectId = 'subject_id' in data ? await parseSubjectId(data.subject_id, uid) : existing.subject_id;
                const planType = PLAN_TYPES.has(data.plan_type) ? data.plan_type : existing.plan_type;
                const scheduledDate = data.scheduled_date || existing.scheduled_date;
                const startTime = 'start_time' in data ? data.start_time || null : existing.start_time;
                const endTime = 'end_time' in data ? data.end_time || null : existing.end_time;
                const priority = PRIORITIES.has(data.priority) ? data.priority : existing.priority;
                const description = String('description' in data ? data.description : existing.description || '').slice(0, 1000);
                const isCompleted = 'is_completed' in data ? (data.is_completed ? 1 : 0) : existing.is_completed;
                const rawDur = Number(data.duration_hours ?? existing.duration_hours ?? 1);
                if (Number.isNaN(rawDur)) return errorResponse('Invalid duration.', 400);
                const durationHours = Math.min(24, Math.max(0.25, rawDur));

                await executeQuery(
                    `UPDATE study_plans
                     SET title = ?, subject_id = ?, plan_type = ?, scheduled_date = ?,
                         start_time = ?, end_time = ?, duration_hours = ?, priority = ?,
                         is_completed = ?, description = ?
                     WHERE id = ? AND user_id = ?`,
                    [
                        title,
                        subjectId,
                        planType,
                        scheduledDate,
                        startTime,
                        endTime,
                        durationHours,
                        priority,
                        isCompleted,
                        description,
                        taskId,
                        uid,
                    ]
                );

                if (isCompleted && !existing.is_completed && (data.log_session === undefined || data.log_session)) {
                    const mins = Math.max(15, Math.round(durationHours * 60));
                    const today = new Date().toISOString().slice(0, 10);
                    await executeQuery(
                        `INSERT INTO study_sessions (user_id, subject_id, topic, duration_minutes, session_type, session_date)
                         VALUES (?, ?, ?, ?, ?, ?)`,
                        [uid, subjectId, title.slice(0, 180), mins, planType === 'revision' ? 'revision' : 'reading', today]
                    );
                    await upsertTopicProgress(uid, subjectId, title, {
                        addedHours: durationHours,
                        masteryDelta: 10,
                        markCompleted: true,
                    });
                }

                return jsonResponse({ message: 'Study task updated.', is_completed: Boolean(isCompleted) });
            }
        }

        return errorResponse('Planner endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Planner error: ${err.message}`, 500);
    }
};
