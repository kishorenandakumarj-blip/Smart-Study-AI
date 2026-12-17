import { getDashboardMetrics } from './_lib/analytics.mjs';
import { requireAuth } from './_lib/auth.mjs';
import { queryAll } from './_lib/db.mjs';
import { GeminiServiceError, generateDashboardRecommendations } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse } from './_lib/http.mjs';

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts } = getRouteParts(req, 'dashboard');
    const action = parts[0] || 'summary';

    try {
        if (action === 'summary' && req.method === 'GET') {
            const metrics = await getDashboardMetrics(uid);
            return jsonResponse(metrics);
        }

        if (action === 'recommendations' && req.method === 'POST') {
            const metrics = await getDashboardMetrics(uid);
            const upcomingExams = await queryAll(
                'SELECT name, exam_date FROM subjects WHERE user_id = ? AND exam_date IS NOT NULL ORDER BY exam_date ASC LIMIT 4',
                [uid]
            );
            const context = {
                kpis: metrics.kpis,
                subjects: metrics.subject_progress.slice(0, 6).map((s) => ({
                    name: s.name,
                    logged_hours: s.logged_hours,
                    target_hours: s.target_hours,
                    avg_quiz_score: s.avg_score,
                })),
                upcoming_exams: upcomingExams.map((e) => ({
                    name: e.name,
                    exam_date:
                        e.exam_date instanceof Date
                            ? e.exam_date.toISOString().slice(0, 10)
                            : String(e.exam_date).slice(0, 10),
                })),
            };
            try {
                const recommendations = await generateDashboardRecommendations(context);
                return jsonResponse({ recommendations });
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }
        }

        return errorResponse('Dashboard endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Dashboard error: ${err.message}`, 500);
    }
};
