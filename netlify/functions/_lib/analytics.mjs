/**
 * Shared analytics, streak calculation, and dashboard aggregation helpers.
 */

import { queryAll, queryOne } from './db.mjs';

function toIsoDate(val) {
    if (!val) return null;
    if (val instanceof Date) return val.toISOString().slice(0, 10);
    return String(val).slice(0, 10);
}

export function formatShortDate(val) {
    if (!val) return '';
    const d = val instanceof Date ? val : new Date(val);
    if (Number.isNaN(d.getTime())) return String(val);
    return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
}

export function formatDateTime(val) {
    if (!val) return '';
    const d = val instanceof Date ? val : new Date(val);
    if (Number.isNaN(d.getTime())) return String(val);
    return d.toLocaleString('en-US', {
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    });
}

export async function computeLearningStreak(userId) {
    const rows = await queryAll(
        `SELECT DISTINCT study_day FROM (
            SELECT session_date AS study_day FROM study_sessions WHERE user_id = ?
            UNION
            SELECT DATE(completed_at) AS study_day FROM quiz_results WHERE user_id = ?
            UNION
            SELECT last_studied_date AS study_day FROM learning_progress
            WHERE user_id = ? AND last_studied_date IS NOT NULL
        ) AS active_days
        WHERE study_day IS NOT NULL
        ORDER BY study_day DESC`,
        [userId, userId, userId]
    );
    if (!rows.length) return 0;

    const daySet = new Set(rows.map((r) => toIsoDate(r.study_day)).filter(Boolean));
    const today = new Date();
    const todayStr = today.toISOString().slice(0, 10);
    const yesterday = new Date(today.getTime() - 86400000);
    const yesterdayStr = yesterday.toISOString().slice(0, 10);

    let cursorMs = null;
    if (daySet.has(todayStr)) {
        cursorMs = new Date(`${todayStr}T00:00:00Z`).getTime();
    } else if (daySet.has(yesterdayStr)) {
        cursorMs = new Date(`${yesterdayStr}T00:00:00Z`).getTime();
    } else {
        return 0;
    }

    let streak = 0;
    while (daySet.has(new Date(cursorMs).toISOString().slice(0, 10))) {
        streak++;
        cursorMs -= 86400000;
    }
    return streak;
}

export async function getDailyStudySeries(userId, days = 7) {
    const today = new Date();
    const start = new Date(today.getTime() - (days - 1) * 86400000);
    const startStr = start.toISOString().slice(0, 10);

    const rows = await queryAll(
        `SELECT session_date, COALESCE(SUM(duration_minutes), 0) AS total_minutes
         FROM study_sessions
         WHERE user_id = ? AND session_date >= ?
         GROUP BY session_date`,
        [userId, startStr]
    );

    const minutesByDay = new Map();
    for (const r of rows) {
        minutesByDay.set(toIsoDate(r.session_date), Number(r.total_minutes || 0));
    }

    const series = [];
    for (let offset = 0; offset < days; offset++) {
        const d = new Date(start.getTime() + offset * 86400000);
        const iso = d.toISOString().slice(0, 10);
        const label = days <= 7
            ? d.toLocaleDateString('en-US', { weekday: 'short', day: '2-digit', timeZone: 'UTC' })
            : d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
        const hours = Number(((minutesByDay.get(iso) || 0) / 60).toFixed(2));
        series.push({ date: iso, label, hours });
    }
    return series;
}

export async function getDashboardMetrics(userId) {
    const hoursRow = await queryOne(
        'SELECT COALESCE(SUM(duration_minutes), 0) AS mins FROM study_sessions WHERE user_id = ?',
        [userId]
    );
    const totalHours = Number((Number(hoursRow?.mins || 0) / 60).toFixed(1));

    const topicsRow = await queryOne(
        `SELECT SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
                COUNT(*) AS total_count
         FROM learning_progress
         WHERE user_id = ?`,
        [userId]
    );
    const completedTopics = Number(topicsRow?.completed_count || 0);
    const totalTopics = Number(topicsRow?.total_count || 0);

    const quizRow = await queryOne(
        'SELECT COALESCE(AVG(percentage), 0) AS avg_pct, COUNT(*) AS attempts FROM quiz_results WHERE user_id = ?',
        [userId]
    );
    const avgQuizScore = Number(Number(quizRow?.avg_pct || 0).toFixed(1));
    const quizAttempts = Number(quizRow?.attempts || 0);

    const streak = await computeLearningStreak(userId);
    const weeklySeries = await getDailyStudySeries(userId, 7);

    const subjectsProgress = await queryAll(
        `SELECT s.id, s.name, s.color, s.target_hours, s.exam_date,
                COALESCE((SELECT SUM(ss.duration_minutes) FROM study_sessions ss WHERE ss.subject_id = s.id AND ss.user_id = ?), 0) AS logged_minutes,
                COALESCE((SELECT AVG(qr.percentage) FROM quiz_results qr JOIN quizzes q ON q.id = qr.quiz_id WHERE q.subject_id = s.id AND qr.user_id = ?), 0) AS avg_score
         FROM subjects s
         WHERE s.user_id = ?
         ORDER BY s.created_at DESC`,
        [userId, userId, userId]
    );

    const formattedSubjects = subjectsProgress.map((sp) => {
        const loggedHours = Number((Number(sp.logged_minutes || 0) / 60).toFixed(1));
        const target = Number(sp.target_hours || 1);
        return {
            id: sp.id,
            name: sp.name,
            color: sp.color,
            logged_hours: loggedHours,
            target_hours: Number(target.toFixed(1)),
            avg_score: Number(Number(sp.avg_score || 0).toFixed(1)),
            progress_pct: target > 0 ? Math.min(100, Math.round((loggedHours / target) * 100)) : 0,
            exam_date: sp.exam_date ? toIsoDate(sp.exam_date) : null,
        };
    });

    const recentRows = await queryAll(
        `SELECT activity_type, title, detail, occurred_at FROM (
            SELECT 'session' AS activity_type, topic AS title,
                   CONCAT(duration_minutes, ' min (', session_type, ')') AS detail,
                   created_at AS occurred_at
            FROM study_sessions WHERE user_id = ?
            UNION ALL
            SELECT 'note' AS activity_type, title,
                   REPLACE(note_type, '_', ' ') AS detail,
                   created_at AS occurred_at
            FROM notes WHERE user_id = ?
            UNION ALL
            SELECT 'quiz' AS activity_type, q.title,
                   CONCAT('Score: ', ROUND(qr.percentage), '%') AS detail,
                   qr.completed_at AS occurred_at
            FROM quiz_results qr JOIN quizzes q ON q.id = qr.quiz_id
            WHERE qr.user_id = ?
            UNION ALL
            SELECT 'pdf' AS activity_type, original_filename AS title,
                   CONCAT(page_count, ' pages analyzed') AS detail,
                   created_at AS occurred_at
            FROM uploaded_documents WHERE user_id = ?
            UNION ALL
            SELECT 'flashcard' AS activity_type, deck_name AS title,
                   'Flashcard created' AS detail,
                   created_at AS occurred_at
            FROM flashcards WHERE user_id = ?
        ) AS merged
        ORDER BY occurred_at DESC
        LIMIT 8`,
        [userId, userId, userId, userId, userId]
    );

    const recentActivities = recentRows.map((item) => ({
        ...item,
        occurred_at: formatDateTime(item.occurred_at),
    }));

    return {
        kpis: {
            total_study_hours: totalHours,
            completed_topics: completedTopics,
            total_topics: totalTopics,
            learning_streak: streak,
            avg_quiz_score: avgQuizScore,
            quiz_attempts: quizAttempts,
        },
        weekly_chart: weeklySeries,
        subject_progress: formattedSubjects,
        recent_activities: recentActivities,
    };
}
