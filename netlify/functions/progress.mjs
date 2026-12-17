import { getDailyStudySeries, getDashboardMetrics } from './_lib/analytics.mjs';
import { parseSubjectId, requireAuth } from './_lib/auth.mjs';
import { executeQuery, queryAll } from './_lib/db.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

const TOPIC_STATUSES = new Set(['not_started', 'in_progress', 'completed']);

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts } = getRouteParts(req, 'progress');

    try {
        if (parts[0] === 'analytics' && req.method === 'GET') {
            const daily14 = await getDailyStudySeries(uid, 14);

            const weeklyRows = await queryAll(
                `SELECT YEARWEEK(session_date, 1) AS yw,
                        MIN(session_date) AS week_start,
                        ROUND(SUM(duration_minutes) / 60.0, 2) AS hours
                 FROM study_sessions
                 WHERE user_id = ? AND session_date >= DATE_SUB(CURDATE(), INTERVAL 8 WEEK)
                 GROUP BY yw
                 ORDER BY yw ASC`,
                [uid]
            );
            const weeklyProgress = weeklyRows.map((r) => {
                const d = r.week_start instanceof Date ? r.week_start : new Date(r.week_start);
                const lbl = d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
                return { label: `Wk ${lbl}`, hours: Number(r.hours || 0) };
            });

            const monthlyRows = await queryAll(
                `SELECT DATE_FORMAT(session_date, '%Y-%m') AS ym,
                        DATE_FORMAT(session_date, '%b %Y') AS label,
                        ROUND(SUM(duration_minutes) / 60.0, 2) AS hours
                 FROM study_sessions
                 WHERE user_id = ? AND session_date >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
                 GROUP BY ym, label
                 ORDER BY ym ASC`,
                [uid]
            );
            const monthlyProgress = monthlyRows.map((r) => ({
                label: r.label,
                hours: Number(r.hours || 0),
            }));

            const subjectPerf = await queryAll(
                `SELECT s.name, s.color,
                        ROUND(COALESCE((SELECT SUM(ss.duration_minutes) FROM study_sessions ss WHERE ss.subject_id = s.id AND ss.user_id = ?), 0) / 60.0, 2) AS study_hours,
                        ROUND(COALESCE((SELECT AVG(qr.percentage) FROM quiz_results qr JOIN quizzes q ON q.id = qr.quiz_id WHERE q.subject_id = s.id AND qr.user_id = ?), 0), 1) AS avg_quiz_score
                 FROM subjects s
                 WHERE s.user_id = ?
                 ORDER BY study_hours DESC`,
                [uid, uid, uid]
            );
            const formattedSubjectPerf = subjectPerf.map((sp) => ({
                ...sp,
                study_hours: Number(sp.study_hours || 0),
                avg_quiz_score: Number(sp.avg_quiz_score || 0),
            }));

            const quizTrend = await queryAll(
                `SELECT q.topic, qr.percentage, qr.completed_at
                 FROM quiz_results qr
                 JOIN quizzes q ON q.id = qr.quiz_id
                 WHERE qr.user_id = ?
                 ORDER BY qr.completed_at ASC
                 LIMIT 15`,
                [uid]
            );
            const quizHistory = quizTrend.map((r) => {
                const d = r.completed_at instanceof Date ? r.completed_at : new Date(r.completed_at);
                const mmdd = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
                return {
                    label: `${String(r.topic || '').slice(0, 18)} (${mmdd})`,
                    percentage: Number(r.percentage || 0),
                };
            });

            const summary = (await getDashboardMetrics(uid)).kpis;
            summary.weekly_hours = Number(
                daily14.slice(-7).reduce((acc, d) => acc + Number(d.hours || 0), 0).toFixed(1)
            );
            summary.monthly_hours = monthlyProgress.length
                ? Number(Number(monthlyProgress[monthlyProgress.length - 1].hours || 0).toFixed(1))
                : 0.0;

            return jsonResponse({
                summary,
                daily_hours: daily14,
                weekly_progress: weeklyProgress,
                monthly_progress: monthlyProgress,
                subject_performance: formattedSubjectPerf,
                quiz_history: quizHistory,
            });
        }

        if (parts[0] === 'topics' && parts.length === 1) {
            if (req.method === 'GET') {
                const rows = await queryAll(
                    `SELECT lp.id, lp.subject_id, COALESCE(s.name, 'General') AS subject_name,
                            lp.topic_name, lp.status, lp.study_hours, lp.mastery_score, lp.last_studied_date
                     FROM learning_progress lp
                     LEFT JOIN subjects s ON s.id = lp.subject_id
                     WHERE lp.user_id = ?
                     ORDER BY lp.updated_at DESC`,
                    [uid]
                );
                const topics = rows.map((r) => ({
                    ...r,
                    study_hours: Number(r.study_hours || 0),
                    mastery_score: Number(r.mastery_score || 0),
                    last_studied_date: r.last_studied_date
                        ? r.last_studied_date instanceof Date
                            ? r.last_studied_date.toISOString().slice(0, 10)
                            : String(r.last_studied_date).slice(0, 10)
                        : null,
                }));
                return jsonResponse({ topics });
            }

            if (req.method === 'POST') {
                const data = await parseJsonBody(req);
                const topicName = String(data.topic_name || '').trim().slice(0, 200);
                const subjectId = await parseSubjectId(data.subject_id, uid);
                const status = TOPIC_STATUSES.has(data.status) ? data.status : 'in_progress';
                const rawHours = Number(data.study_hours ?? 0);
                const rawMastery = Number(data.mastery_score ?? (status === 'completed' ? 100 : 30));

                if (!topicName) return errorResponse('Topic name is required.', 400);
                if (Number.isNaN(rawHours) || Number.isNaN(rawMastery)) {
                    return errorResponse('Hours and mastery must be numbers.', 400);
                }

                const studyHours = Math.max(0, rawHours);
                const masteryScore = Math.min(100, Math.max(0, rawMastery));
                const today = new Date().toISOString().slice(0, 10);
                const completedAt = status === 'completed' ? new Date() : null;

                const id = await executeQuery(
                    `INSERT INTO learning_progress
                     (user_id, subject_id, topic_name, status, study_hours, mastery_score, last_studied_date, completed_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                         status = VALUES(status),
                         study_hours = VALUES(study_hours),
                         mastery_score = VALUES(mastery_score),
                         last_studied_date = VALUES(last_studied_date),
                         completed_at = COALESCE(completed_at, VALUES(completed_at))`,
                    [uid, subjectId, topicName, status, studyHours, masteryScore, today, completedAt]
                );
                return jsonResponse({ id, message: 'Topic progress saved.' }, 201);
            }
        }

        if (parts[0] === 'topics' && parts.length === 2) {
            const topicId = Number(parts[1]);
            if (!Number.isInteger(topicId) || topicId <= 0) return errorResponse('Invalid topic ID.', 400);

            if (req.method === 'DELETE') {
                await executeQuery('DELETE FROM learning_progress WHERE id = ? AND user_id = ?', [topicId, uid]);
                return jsonResponse({ message: 'Topic removed.' });
            }

            if (req.method === 'PUT') {
                const data = await parseJsonBody(req);
                const status = TOPIC_STATUSES.has(data.status) ? data.status : 'in_progress';
                const rawMastery = Number(data.mastery_score ?? 50);
                if (Number.isNaN(rawMastery)) return errorResponse('Mastery score must be numeric.', 400);

                const masteryScore = Math.min(100, Math.max(0, rawMastery));
                const today = new Date().toISOString().slice(0, 10);
                const completedAt = status === 'completed' ? new Date() : null;

                await executeQuery(
                    `UPDATE learning_progress
                     SET status = ?, mastery_score = ?, last_studied_date = ?,
                         completed_at = CASE WHEN ? = 'completed' THEN COALESCE(completed_at, ?) ELSE NULL END
                     WHERE id = ? AND user_id = ?`,
                    [status, masteryScore, today, status, completedAt, topicId, uid]
                );
                return jsonResponse({ message: 'Topic progress updated.' });
            }
        }

        return errorResponse('Progress endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Progress error: ${err.message}`, 500);
    }
};
