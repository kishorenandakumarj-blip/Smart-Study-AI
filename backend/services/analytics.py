"""Shared analytics, streak calculation, and dashboard aggregation helpers."""

from datetime import date, timedelta
from services.db import query_all, query_one


def compute_learning_streak(user_id: int) -> int:
    """Compute consecutive active study days ending today or yesterday."""
    rows = query_all(
        """
        SELECT DISTINCT study_day FROM (
            SELECT session_date AS study_day FROM study_sessions WHERE user_id = %s
            UNION
            SELECT DATE(completed_at) AS study_day FROM quiz_results WHERE user_id = %s
            UNION
            SELECT last_studied_date AS study_day FROM learning_progress
            WHERE user_id = %s AND last_studied_date IS NOT NULL
        ) AS active_days
        WHERE study_day IS NOT NULL
        ORDER BY study_day DESC
        """,
        (user_id, user_id, user_id),
    )
    if not rows:
        return 0

    day_set = set()
    for row in rows:
        val = row["study_day"]
        if hasattr(val, "date"):
            val = val.date()
        day_set.add(val)

    today = date.today()
    cursor = today if today in day_set else (today - timedelta(days=1) if (today - timedelta(days=1)) in day_set else None)
    if cursor is None:
        return 0

    streak = 0
    while cursor in day_set:
        streak += 1
        cursor -= timedelta(days=1)
    return streak


def get_daily_study_series(user_id: int, days: int = 7) -> list:
    """Return a continuous list of {date, label, hours} for the last `days` days."""
    today = date.today()
    start_day = today - timedelta(days=days - 1)
    rows = query_all(
        """
        SELECT session_date, COALESCE(SUM(duration_minutes), 0) AS total_minutes
        FROM study_sessions
        WHERE user_id = %s AND session_date >= %s
        GROUP BY session_date
        """,
        (user_id, start_day),
    )
    minutes_by_day = {}
    for r in rows:
        d = r["session_date"]
        if hasattr(d, "date"):
            d = d.date()
        minutes_by_day[d] = float(r["total_minutes"] or 0)

    series = []
    for offset in range(days):
        day = start_day + timedelta(days=offset)
        hours = round(minutes_by_day.get(day, 0.0) / 60.0, 2)
        series.append(
            {
                "date": day.isoformat(),
                "label": day.strftime("%a %d") if days <= 7 else day.strftime("%b %d"),
                "hours": hours,
            }
        )
    return series


def get_dashboard_metrics(user_id: int) -> dict:
    """Aggregate KPI cards, charts, subject progress, and recent activities."""
    hours_row = query_one(
        "SELECT COALESCE(SUM(duration_minutes), 0) AS mins FROM study_sessions WHERE user_id = %s",
        (user_id,),
    )
    total_hours = round(float((hours_row or {}).get("mins") or 0) / 60.0, 1)

    topics_row = query_one(
        """
        SELECT
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
            COUNT(*) AS total_count
        FROM learning_progress
        WHERE user_id = %s
        """,
        (user_id,),
    )
    completed_topics = int((topics_row or {}).get("completed_count") or 0)
    total_topics = int((topics_row or {}).get("total_count") or 0)

    quiz_row = query_one(
        """
        SELECT COALESCE(AVG(percentage), 0) AS avg_pct, COUNT(*) AS attempts
        FROM quiz_results
        WHERE user_id = %s
        """,
        (user_id,),
    )
    avg_quiz_score = round(float((quiz_row or {}).get("avg_pct") or 0), 1)
    quiz_attempts = int((quiz_row or {}).get("attempts") or 0)

    streak = compute_learning_streak(user_id)
    weekly_series = get_daily_study_series(user_id, days=7)

    subjects_progress = query_all(
        """
        SELECT s.id, s.name, s.color, s.target_hours, s.exam_date,
               COALESCE((SELECT SUM(ss.duration_minutes) FROM study_sessions ss WHERE ss.subject_id = s.id AND ss.user_id = %s), 0) AS logged_minutes,
               COALESCE((SELECT AVG(qr.percentage) FROM quiz_results qr JOIN quizzes q ON q.id = qr.quiz_id WHERE q.subject_id = s.id AND qr.user_id = %s), 0) AS avg_score
        FROM subjects s
        WHERE s.user_id = %s
        ORDER BY s.created_at DESC
        """,
        (user_id, user_id, user_id),
    )
    for sp in subjects_progress:
        logged_hours = round(float(sp["logged_minutes"] or 0) / 60.0, 1)
        target = float(sp["target_hours"] or 1)
        sp["logged_hours"] = logged_hours
        sp["target_hours"] = round(target, 1)
        sp["avg_score"] = round(float(sp["avg_score"] or 0), 1)
        sp["progress_pct"] = min(100, round((logged_hours / target) * 100)) if target > 0 else 0
        sp["exam_date"] = sp["exam_date"].isoformat() if sp.get("exam_date") else None

    recent_activities = query_all(
        """
        SELECT activity_type, title, detail, occurred_at FROM (
            SELECT 'session' AS activity_type, topic AS title,
                   CONCAT(duration_minutes, ' min (', session_type, ')') AS detail,
                   created_at AS occurred_at
            FROM study_sessions WHERE user_id = %s
            UNION ALL
            SELECT 'note' AS activity_type, title,
                   REPLACE(note_type, '_', ' ') AS detail,
                   created_at AS occurred_at
            FROM notes WHERE user_id = %s
            UNION ALL
            SELECT 'quiz' AS activity_type, q.title,
                   CONCAT('Score: ', ROUND(qr.percentage), '%') AS detail,
                   qr.completed_at AS occurred_at
            FROM quiz_results qr JOIN quizzes q ON q.id = qr.quiz_id
            WHERE qr.user_id = %s
            UNION ALL
            SELECT 'pdf' AS activity_type, original_filename AS title,
                   CONCAT(page_count, ' pages analyzed') AS detail,
                   created_at AS occurred_at
            FROM uploaded_documents WHERE user_id = %s
            UNION ALL
            SELECT 'flashcard' AS activity_type, deck_name AS title,
                   'Flashcard created' AS detail,
                   created_at AS occurred_at
            FROM flashcards WHERE user_id = %s
        ) AS merged
        ORDER BY occurred_at DESC
        LIMIT 8
        """,
        (user_id, user_id, user_id, user_id, user_id),
    )
    for item in recent_activities:
        if item.get("occurred_at"):
            item["occurred_at"] = item["occurred_at"].strftime("%b %d, %I:%M %p")

    return {
        "kpis": {
            "total_study_hours": total_hours,
            "completed_topics": completed_topics,
            "total_topics": total_topics,
            "learning_streak": streak,
            "avg_quiz_score": avg_quiz_score,
            "quiz_attempts": quiz_attempts,
        },
        "weekly_chart": weekly_series,
        "subject_progress": subjects_progress,
        "recent_activities": recent_activities,
    }
