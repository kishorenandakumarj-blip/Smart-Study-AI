"""Smart Study AI - Main Flask Application & REST API."""

import json
import os
import secrets
from datetime import date, datetime, timedelta

from flask import (
    Flask,
    jsonify,
    redirect,
    render_template,
    request,
    send_file,
    session,
    url_for,
)
from werkzeug.security import check_password_hash, generate_password_hash

from config import Config
from services import gemini_ai
from services.analytics import (
    compute_learning_streak,
    get_daily_study_series,
    get_dashboard_metrics,
)
from services.auth_utils import (
    api_login_required,
    create_notification,
    get_current_user,
    is_valid_email,
    login_required,
    validate_password_strength,
)
from services.db import (
    db_transaction,
    execute_query,
    query_all,
    query_one,
    test_db_connection,
)
from services.gemini_ai import GeminiServiceError, is_gemini_configured
from services.pdf_utils import (
    allowed_pdf_file,
    export_note_to_pdf_bytes,
    extract_pdf_text,
    save_user_pdf,
)

BACKEND_DIR = os.path.abspath(os.path.dirname(__file__))
FRONTEND_DIR = os.path.abspath(os.path.join(BACKEND_DIR, "..", "frontend"))

app = Flask(
    __name__,
    template_folder=FRONTEND_DIR,
    static_folder=os.path.join(FRONTEND_DIR, "static"),
    static_url_path="/static",
)
app.config.from_object(Config)
os.makedirs(app.config["UPLOAD_FOLDER"], exist_ok=True)


@app.before_request
def handle_cors_preflight():
    """Respond cleanly to browser CORS preflight OPTIONS requests."""
    if request.method == "OPTIONS":
        return app.make_default_options_response()


@app.after_request
def add_cors_headers(response):
    """Allow credentialed API requests from local dev and deployed Vercel/Netlify frontends."""
    origin = request.headers.get("Origin")
    if origin:
        allowed_exact = set(Config.CORS_ORIGINS)
        if Config.FRONTEND_URL:
            allowed_exact.add(Config.FRONTEND_URL)
        is_local = origin.startswith("http://localhost:") or origin.startswith("http://127.0.0.1:")
        is_hosted_frontend = origin.startswith("https://") and (
            origin.endswith(".vercel.app") or origin.endswith(".netlify.app")
        )
        if is_local or is_hosted_frontend or origin in allowed_exact:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
            response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
            response.headers["Vary"] = "Origin"
    return response


# ---------------------------------------------------------------------------
# Template Context & Global Error Handlers
# ---------------------------------------------------------------------------


@app.context_processor
def inject_globals():
    """Make current user and config flags available to all Jinja templates."""
    user = None
    if session.get("user_id"):
        try:
            user = get_current_user()
        except Exception:
            user = None
    return {
        "current_user": user,
        "gemini_configured": is_gemini_configured(),
    }


@app.errorhandler(413)
def file_too_large(_err):
    return jsonify({"error": "File is too large. Maximum allowed size is 15 MB."}), 413


@app.errorhandler(404)
def not_found(err):
    if request.path.startswith("/api/"):
        return jsonify({"error": "API endpoint not found."}), 404
    return redirect(url_for("index_page"))


# ---------------------------------------------------------------------------
# Utility Helpers
# ---------------------------------------------------------------------------


def _parse_subject_id(raw_value):
    """Validate optional subject_id belongs to current user."""
    if raw_value in (None, "", "null", 0, "0"):
        return None
    try:
        sid = int(raw_value)
    except (TypeError, ValueError):
        return None
    row = query_one(
        "SELECT id FROM subjects WHERE id = %s AND user_id = %s",
        (sid, session["user_id"]),
    )
    return row["id"] if row else None


def _get_subject_name(subject_id, fallback="General"):
    if not subject_id:
        return fallback
    row = query_one(
        "SELECT name FROM subjects WHERE id = %s AND user_id = %s",
        (subject_id, session["user_id"]),
    )
    return row["name"] if row else fallback


def _upsert_topic_progress(user_id: int, subject_id, topic_name: str, added_hours: float = 0.0, mastery_delta: float = 0.0, mark_completed: bool = False):
    """Create or update a topic in learning_progress."""
    clean_topic = (topic_name or "").strip()[:200]
    if not clean_topic:
        return
    existing = query_one(
        """
        SELECT id, status, study_hours, mastery_score
        FROM learning_progress
        WHERE user_id = %s AND topic_name = %s AND (subject_id <=> %s)
        """,
        (user_id, clean_topic, subject_id),
    )
    today = date.today()
    if existing:
        new_hours = round(float(existing["study_hours"] or 0) + added_hours, 2)
        new_mastery = min(100.0, max(0.0, round(float(existing["mastery_score"] or 0) + mastery_delta, 2)))
        new_status = "completed" if mark_completed else (
            "completed" if existing["status"] == "completed" else "in_progress"
        )
        completed_at = datetime.now() if (new_status == "completed" and existing["status"] != "completed") else None
        execute_query(
            """
            UPDATE learning_progress
            SET study_hours = %s,
                mastery_score = %s,
                status = %s,
                last_studied_date = %s,
                completed_at = COALESCE(completed_at, %s)
            WHERE id = %s
            """,
            (new_hours, new_mastery, new_status, today, completed_at, existing["id"]),
        )
    else:
        status = "completed" if mark_completed else "in_progress"
        completed_at = datetime.now() if mark_completed else None
        execute_query(
            """
            INSERT INTO learning_progress
            (user_id, subject_id, topic_name, status, study_hours, mastery_score, last_studied_date, completed_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                user_id,
                subject_id,
                clean_topic,
                status,
                round(added_hours, 2),
                min(100.0, max(0.0, round(mastery_delta, 2))),
                today,
                completed_at,
            ),
        )


# ---------------------------------------------------------------------------
# HTML Page Routes
# ---------------------------------------------------------------------------


@app.route("/")
def index_page():
    return render_template("index.html")


@app.route("/login")
def login_page():
    if session.get("user_id"):
        return redirect(url_for("dashboard_page"))
    return render_template("login.html")


@app.route("/register")
def register_page():
    if session.get("user_id"):
        return redirect(url_for("dashboard_page"))
    return render_template("register.html")


@app.route("/logout")
def logout_redirect():
    session.clear()
    return redirect(url_for("login_page"))


@app.route("/dashboard")
@login_required
def dashboard_page():
    return render_template("dashboard.html", active_page="dashboard")


@app.route("/chatbot")
@login_required
def chatbot_page():
    return render_template("chatbot.html", active_page="chatbot")


@app.route("/notes")
@login_required
def notes_page():
    return render_template("notes.html", active_page="notes", initial_tab="notes")


@app.route("/summarizer")
@login_required
def summarizer_page():
    return render_template("notes.html", active_page="summarizer", initial_tab="summarizer")


@app.route("/pdf-analyzer")
@login_required
def pdf_analyzer_page():
    return render_template("pdf_analyzer.html", active_page="pdf_analyzer")


@app.route("/quiz")
@login_required
def quiz_page():
    return render_template("quiz.html", active_page="quiz")


@app.route("/flashcards")
@login_required
def flashcards_page():
    return render_template("flashcards.html", active_page="flashcards")


@app.route("/study-planner")
@login_required
def study_planner_page():
    return render_template("study_planner.html", active_page="study_planner")


@app.route("/progress")
@login_required
def progress_page():
    return render_template("progress.html", active_page="progress")


@app.route("/library")
@login_required
def library_page():
    return render_template("library.html", active_page="library")


# ---------------------------------------------------------------------------
# Health Check API
# ---------------------------------------------------------------------------


@app.route("/api/health", methods=["GET"])
def api_health():
    db_ok, db_msg = test_db_connection()
    return jsonify(
        {
            "status": "ok" if db_ok else "degraded",
            "database": {"connected": db_ok, "message": db_msg},
            "gemini_configured": is_gemini_configured(),
        }
    ), (200 if db_ok else 503)


# ---------------------------------------------------------------------------
# Authentication & Profile APIs
# ---------------------------------------------------------------------------


@app.route("/api/auth/register", methods=["POST"])
def api_register():
    data = request.get_json(silent=True) or {}
    full_name = (data.get("full_name") or "").strip()
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""
    grade_level = (data.get("grade_level") or "Undergraduate").strip()[:80]
    institution = (data.get("institution") or "").strip()[:160]
    major = (data.get("major") or "").strip()[:120]

    if len(full_name) < 2 or len(full_name) > 120:
        return jsonify({"error": "Please enter your full name (2-120 characters)."}), 400
    if not is_valid_email(email):
        return jsonify({"error": "Please provide a valid email address."}), 400
    valid_pw, pw_msg = validate_password_strength(password)
    if not valid_pw:
        return jsonify({"error": pw_msg}), 400

    existing = query_one("SELECT id FROM users WHERE email = %s", (email,))
    if existing:
        return jsonify({"error": "An account with this email already exists."}), 409

    pw_hash = generate_password_hash(password)
    with db_transaction() as (_, cursor):
        cursor.execute(
            "INSERT INTO users (full_name, email, password_hash) VALUES (%s, %s, %s)",
            (full_name, email, pw_hash),
        )
        user_id = cursor.lastrowid
        cursor.execute(
            """
            INSERT INTO user_profiles (user_id, grade_level, institution, major)
            VALUES (%s, %s, %s, %s)
            """,
            (user_id, grade_level, institution, major),
        )
        # Seed helpful starter subjects & welcome notification
        starter_subjects = [
            ("Computer Science", "CS101", "#4f46e5", 20.0),
            ("Mathematics", "MATH101", "#7c3aed", 18.0),
            ("General Studies", "GEN101", "#0ea5e9", 10.0),
        ]
        for s_name, s_code, s_color, s_hours in starter_subjects:
            cursor.execute(
                """
                INSERT INTO subjects (user_id, name, code, color, target_hours)
                VALUES (%s, %s, %s, %s, %s)
                """,
                (user_id, s_name, s_code, s_color, s_hours),
            )
        cursor.execute(
            """
            INSERT INTO notifications (user_id, title, message, notif_type)
            VALUES (%s, %s, %s, 'ai_tip')
            """,
            (
                user_id,
                "Welcome to Smart Study AI!",
                "Start by asking the AI Tutor a question, uploading a PDF, or generating your weekly study plan.",
            ),
        )

    session.permanent = True
    session["user_id"] = user_id
    return jsonify({"message": "Registration successful.", "redirect": url_for("dashboard_page")}), 201


@app.route("/api/auth/login", methods=["POST"])
def api_login():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""
    remember = bool(data.get("remember", True))

    if not email or not password:
        return jsonify({"error": "Email and password are required."}), 400

    user = query_one(
        "SELECT id, full_name, email, password_hash, is_active FROM users WHERE email = %s",
        (email,),
    )
    if not user or not check_password_hash(user["password_hash"], password):
        return jsonify({"error": "Invalid email or password."}), 401
    if not user["is_active"]:
        return jsonify({"error": "This account is deactivated."}), 403

    execute_query("UPDATE users SET last_login_at = NOW() WHERE id = %s", (user["id"],))
    session.permanent = remember
    session["user_id"] = user["id"]
    return jsonify({"message": "Login successful.", "redirect": url_for("dashboard_page")})


@app.route("/api/auth/logout", methods=["POST"])
def api_logout():
    session.clear()
    return jsonify({"message": "Logged out successfully.", "redirect": url_for("login_page")})


@app.route("/api/auth/forgot-password", methods=["POST"])
def api_forgot_password():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    if not is_valid_email(email):
        return jsonify({"error": "Enter a valid registered email address."}), 400

    user = query_one("SELECT id, full_name FROM users WHERE email = %s", (email,))
    if not user:
        return jsonify({"error": "No account found with that email address."}), 404

    token = secrets.token_hex(4).upper()
    expires = datetime.now() + timedelta(minutes=30)
    execute_query(
        "UPDATE users SET reset_token = %s, reset_token_expires = %s WHERE id = %s",
        (token, expires, user["id"]),
    )
    return jsonify(
        {
            "message": "Password reset code generated (valid for 30 minutes).",
            "demo_reset_code": token,
        }
    )


@app.route("/api/auth/reset-password", methods=["POST"])
def api_reset_password():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    token = (data.get("reset_code") or "").strip().upper()
    new_password = data.get("new_password") or ""

    if not email or not token:
        return jsonify({"error": "Email and reset code are required."}), 400
    valid_pw, pw_msg = validate_password_strength(new_password)
    if not valid_pw:
        return jsonify({"error": pw_msg}), 400

    user = query_one(
        "SELECT id, reset_token, reset_token_expires FROM users WHERE email = %s",
        (email,),
    )
    if not user or not user["reset_token"] or user["reset_token"] != token:
        return jsonify({"error": "Invalid reset code."}), 400
    if user["reset_token_expires"] and user["reset_token_expires"] < datetime.now():
        return jsonify({"error": "Reset code has expired. Please request a new one."}), 400

    execute_query(
        """
        UPDATE users
        SET password_hash = %s, reset_token = NULL, reset_token_expires = NULL
        WHERE id = %s
        """,
        (generate_password_hash(new_password), user["id"]),
    )
    return jsonify({"message": "Password updated successfully. You can now log in."})


@app.route("/api/auth/profile", methods=["GET", "PUT"])
@api_login_required
def api_profile():
    if request.method == "GET":
        user = get_current_user()
        if not user:
            return jsonify({"error": "User not found."}), 404
        user["daily_goal_hours"] = float(user.get("daily_goal_hours") or 3.0)
        if user.get("created_at"):
            user["created_at"] = user["created_at"].isoformat()
        return jsonify({"user": user})

    data = request.get_json(silent=True) or {}
    full_name = (data.get("full_name") or "").strip()
    grade_level = (data.get("grade_level") or "Undergraduate").strip()[:80]
    institution = (data.get("institution") or "").strip()[:160]
    major = (data.get("major") or "").strip()[:120]
    bio = (data.get("bio") or "").strip()[:1000]
    preferred_theme = data.get("preferred_theme") if data.get("preferred_theme") in ("light", "dark") else "light"
    try:
        daily_goal = min(18.0, max(0.5, float(data.get("daily_goal_hours") or 3.0)))
    except (TypeError, ValueError):
        return jsonify({"error": "Daily goal hours must be a number between 0.5 and 18."}), 400

    if len(full_name) < 2:
        return jsonify({"error": "Full name must be at least 2 characters."}), 400

    uid = session["user_id"]
    with db_transaction() as (_, cursor):
        cursor.execute("UPDATE users SET full_name = %s WHERE id = %s", (full_name, uid))
        cursor.execute(
            """
            INSERT INTO user_profiles (user_id, grade_level, institution, major, daily_goal_hours, preferred_theme, bio)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            ON DUPLICATE KEY UPDATE
                grade_level = VALUES(grade_level),
                institution = VALUES(institution),
                major = VALUES(major),
                daily_goal_hours = VALUES(daily_goal_hours),
                preferred_theme = VALUES(preferred_theme),
                bio = VALUES(bio)
            """,
            (uid, grade_level, institution, major, daily_goal, preferred_theme, bio),
        )
    return jsonify({"message": "Profile updated successfully.", "user": get_current_user()})


@app.route("/api/auth/theme", methods=["POST"])
@api_login_required
def api_save_theme():
    data = request.get_json(silent=True) or {}
    theme = data.get("theme")
    if theme not in ("light", "dark"):
        return jsonify({"error": "Invalid theme."}), 400
    execute_query(
        "UPDATE user_profiles SET preferred_theme = %s WHERE user_id = %s",
        (theme, session["user_id"]),
    )
    return jsonify({"theme": theme})


@app.route("/api/auth/change-password", methods=["POST"])
@api_login_required
def api_change_password():
    data = request.get_json(silent=True) or {}
    current_pw = data.get("current_password") or ""
    new_pw = data.get("new_password") or ""
    uid = session["user_id"]

    user = query_one("SELECT password_hash FROM users WHERE id = %s", (uid,))
    if not user or not check_password_hash(user["password_hash"], current_pw):
        return jsonify({"error": "Current password is incorrect."}), 400

    valid_pw, pw_msg = validate_password_strength(new_pw)
    if not valid_pw:
        return jsonify({"error": pw_msg}), 400

    execute_query(
        "UPDATE users SET password_hash = %s WHERE id = %s",
        (generate_password_hash(new_pw), uid),
    )
    return jsonify({"message": "Password changed successfully."})


# ---------------------------------------------------------------------------
# Subjects API
# ---------------------------------------------------------------------------


@app.route("/api/subjects", methods=["GET", "POST"])
@api_login_required
def api_subjects():
    uid = session["user_id"]
    if request.method == "GET":
        rows = query_all(
            "SELECT id, name, code, color, target_hours, exam_date FROM subjects WHERE user_id = %s ORDER BY name ASC",
            (uid,),
        )
        for r in rows:
            r["target_hours"] = float(r.get("target_hours") or 0)
            r["exam_date"] = r["exam_date"].isoformat() if r.get("exam_date") else None
        return jsonify({"subjects": rows})

    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()[:120]
    code = (data.get("code") or "").strip()[:30]
    color = (data.get("color") or "#4f46e5").strip()[:20]
    exam_date = data.get("exam_date") or None
    try:
        target_hours = max(0.0, float(data.get("target_hours") or 20))
    except (TypeError, ValueError):
        return jsonify({"error": "Target hours must be numeric."}), 400

    if not name:
        return jsonify({"error": "Subject name is required."}), 400

    existing = query_one("SELECT id FROM subjects WHERE user_id = %s AND name = %s", (uid, name))
    if existing:
        return jsonify({"error": "Subject with this name already exists."}), 409

    sid = execute_query(
        """
        INSERT INTO subjects (user_id, name, code, color, target_hours, exam_date)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (uid, name, code, color, target_hours, exam_date),
    )
    return jsonify({"id": sid, "message": "Subject added."}), 201


@app.route("/api/subjects/<int:subject_id>", methods=["PUT", "DELETE"])
@api_login_required
def api_subject_detail(subject_id):
    uid = session["user_id"]
    if request.method == "DELETE":
        execute_query("DELETE FROM subjects WHERE id = %s AND user_id = %s", (subject_id, uid))
        return jsonify({"message": "Subject deleted."})

    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()[:120]
    code = (data.get("code") or "").strip()[:30]
    color = (data.get("color") or "#4f46e5").strip()[:20]
    exam_date = data.get("exam_date") or None
    try:
        target_hours = max(0.0, float(data.get("target_hours") or 20))
    except (TypeError, ValueError):
        return jsonify({"error": "Target hours must be numeric."}), 400
    if not name:
        return jsonify({"error": "Subject name is required."}), 400

    execute_query(
        """
        UPDATE subjects
        SET name = %s, code = %s, color = %s, target_hours = %s, exam_date = %s
        WHERE id = %s AND user_id = %s
        """,
        (name, code, color, target_hours, exam_date, subject_id, uid),
    )
    return jsonify({"message": "Subject updated."})


# ---------------------------------------------------------------------------
# Dashboard, Study Sessions & Notifications APIs
# ---------------------------------------------------------------------------


@app.route("/api/dashboard/summary", methods=["GET"])
@api_login_required
def api_dashboard_summary():
    uid = session["user_id"]
    metrics = get_dashboard_metrics(uid)
    return jsonify(metrics)


@app.route("/api/dashboard/recommendations", methods=["POST"])
@api_login_required
def api_dashboard_recommendations():
    uid = session["user_id"]
    metrics = get_dashboard_metrics(uid)
    upcoming_exams = query_all(
        "SELECT name, exam_date FROM subjects WHERE user_id = %s AND exam_date IS NOT NULL ORDER BY exam_date ASC LIMIT 4",
        (uid,),
    )
    context = {
        "kpis": metrics["kpis"],
        "subjects": [
            {
                "name": s["name"],
                "logged_hours": s["logged_hours"],
                "target_hours": s["target_hours"],
                "avg_quiz_score": s["avg_score"],
            }
            for s in metrics["subject_progress"][:6]
        ],
        "upcoming_exams": [
            {"name": e["name"], "exam_date": e["exam_date"].isoformat()} for e in upcoming_exams
        ],
    }
    try:
        recs = gemini_ai.generate_dashboard_recommendations(context)
        return jsonify({"recommendations": recs})
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503


@app.route("/api/sessions", methods=["GET", "POST"])
@api_login_required
def api_study_sessions():
    uid = session["user_id"]
    if request.method == "GET":
        rows = query_all(
            """
            SELECT ss.id, ss.topic, ss.duration_minutes, ss.session_type, ss.notes, ss.session_date,
                   COALESCE(s.name, 'General') AS subject_name
            FROM study_sessions ss
            LEFT JOIN subjects s ON s.id = ss.subject_id
            WHERE ss.user_id = %s
            ORDER BY ss.session_date DESC, ss.created_at DESC
            LIMIT 30
            """,
            (uid,),
        )
        for r in rows:
            r["session_date"] = r["session_date"].isoformat()
        return jsonify({"sessions": rows})

    data = request.get_json(silent=True) or {}
    subject_id = _parse_subject_id(data.get("subject_id"))
    topic = (data.get("topic") or "").strip()[:180]
    session_type = data.get("session_type") if data.get("session_type") in ("reading", "practice", "revision", "quiz", "video", "other") else "reading"
    session_date = data.get("session_date") or date.today().isoformat()
    notes_txt = (data.get("notes") or "").strip()[:1000]
    mark_completed = bool(data.get("mark_completed", False))

    try:
        duration_minutes = int(data.get("duration_minutes") or 0)
    except (TypeError, ValueError):
        return jsonify({"error": "Duration must be a whole number of minutes."}), 400

    if not topic:
        return jsonify({"error": "Please enter the topic you studied."}), 400
    if duration_minutes < 1 or duration_minutes > 1440:
        return jsonify({"error": "Duration must be between 1 and 1440 minutes."}), 400

    sid = execute_query(
        """
        INSERT INTO study_sessions (user_id, subject_id, topic, duration_minutes, session_type, notes, session_date)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        """,
        (uid, subject_id, topic, duration_minutes, session_type, notes_txt, session_date),
    )
    _upsert_topic_progress(
        uid,
        subject_id,
        topic,
        added_hours=duration_minutes / 60.0,
        mastery_delta=10.0 if mark_completed else 5.0,
        mark_completed=mark_completed,
    )
    create_notification(
        uid,
        "Study Session Logged",
        f"Logged {duration_minutes} mins on '{topic}'. Keep your streak going!",
        "success",
    )
    return jsonify({"id": sid, "message": "Study session logged successfully."}), 201


@app.route("/api/notifications", methods=["GET"])
@api_login_required
def api_notifications():
    uid = session["user_id"]
    rows = query_all(
        """
        SELECT id, title, message, notif_type, is_read, created_at
        FROM notifications
        WHERE user_id = %s
        ORDER BY created_at DESC
        LIMIT 15
        """,
        (uid,),
    )
    unread = sum(1 for r in rows if not r["is_read"])
    for r in rows:
        r["is_read"] = bool(r["is_read"])
        r["created_at"] = r["created_at"].strftime("%b %d, %I:%M %p")
    return jsonify({"notifications": rows, "unread_count": unread})


@app.route("/api/notifications/read-all", methods=["POST"])
@api_login_required
def api_notifications_read_all():
    execute_query("UPDATE notifications SET is_read = 1 WHERE user_id = %s", (session["user_id"],))
    return jsonify({"message": "All notifications marked as read."})


# ---------------------------------------------------------------------------
# AI Study Assistant (Chatbot) APIs
# ---------------------------------------------------------------------------


@app.route("/api/chat/sessions", methods=["GET"])
@api_login_required
def api_chat_sessions():
    uid = session["user_id"]
    rows = query_all(
        """
        SELECT session_key,
               MAX(subject_name) AS subject_name,
               COUNT(*) AS message_count,
               MAX(created_at) AS last_message_at,
               SUBSTRING(MIN(CASE WHEN role = 'user' THEN message END), 1, 70) AS preview
        FROM chat_history
        WHERE user_id = %s
        GROUP BY session_key
        ORDER BY last_message_at DESC
        LIMIT 25
        """,
        (uid,),
    )
    for r in rows:
        r["last_message_at"] = r["last_message_at"].strftime("%b %d, %I:%M %p") if r.get("last_message_at") else ""
    return jsonify({"sessions": rows})


@app.route("/api/chat/history", methods=["GET", "DELETE"])
@api_login_required
def api_chat_history():
    uid = session["user_id"]
    session_key = (request.args.get("session_key") or "default").strip()[:64]

    if request.method == "DELETE":
        if request.args.get("all") == "1":
            execute_query("DELETE FROM chat_history WHERE user_id = %s", (uid,))
        else:
            execute_query(
                "DELETE FROM chat_history WHERE user_id = %s AND session_key = %s",
                (uid, session_key),
            )
        return jsonify({"message": "Chat history cleared."})

    rows = query_all(
        """
        SELECT id, subject_name, role, message, created_at
        FROM chat_history
        WHERE user_id = %s AND session_key = %s
        ORDER BY created_at ASC, id ASC
        """,
        (uid, session_key),
    )
    for r in rows:
        r["created_at"] = r["created_at"].strftime("%I:%M %p")
    return jsonify({"messages": rows, "session_key": session_key})


@app.route("/api/chat/send", methods=["POST"])
@api_login_required
def api_chat_send():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    message = (data.get("message") or "").strip()
    session_key = (data.get("session_key") or "default").strip()[:64]
    subject_id = _parse_subject_id(data.get("subject_id"))
    subject_name = (data.get("subject_name") or _get_subject_name(subject_id, "General")).strip()[:120]
    mode = data.get("mode") or "explain"

    if not message:
        return jsonify({"error": "Please enter a question."}), 400

    history = query_all(
        """
        SELECT role, message
        FROM chat_history
        WHERE user_id = %s AND session_key = %s
        ORDER BY id DESC
        LIMIT 12
        """,
        (uid, session_key),
    )
    history.reverse()

    try:
        reply = gemini_ai.chat_tutor(history, message, subject=subject_name, mode=mode)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    with db_transaction() as (_, cursor):
        cursor.execute(
            """
            INSERT INTO chat_history (user_id, subject_id, session_key, subject_name, role, message)
            VALUES (%s, %s, %s, %s, 'user', %s)
            """,
            (uid, subject_id, session_key, subject_name, message),
        )
        cursor.execute(
            """
            INSERT INTO chat_history (user_id, subject_id, session_key, subject_name, role, message)
            VALUES (%s, %s, %s, %s, 'assistant', %s)
            """,
            (uid, subject_id, session_key, subject_name, reply),
        )

    return jsonify(
        {
            "reply": reply,
            "session_key": session_key,
            "subject_name": subject_name,
            "timestamp": datetime.now().strftime("%I:%M %p"),
        }
    )


# ---------------------------------------------------------------------------
# AI Notes Generator & AI Text Summarizer APIs
# ---------------------------------------------------------------------------


@app.route("/api/notes/generate", methods=["POST"])
@api_login_required
def api_notes_generate():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    topic = (data.get("topic") or "").strip()[:200]
    subject_id = _parse_subject_id(data.get("subject_id"))
    subject_name = _get_subject_name(subject_id, (data.get("subject_name") or "General").strip())
    note_type = data.get("note_type") if data.get("note_type") in ("detailed", "short", "bullet", "exam") else "detailed"
    auto_save = bool(data.get("auto_save", True))

    if not topic:
        return jsonify({"error": "Please enter a topic to generate notes."}), 400

    try:
        result = gemini_ai.generate_notes(topic, subject=subject_name, note_type=note_type)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    note_id = None
    if auto_save:
        note_id = execute_query(
            """
            INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'topic')
            """,
            (
                uid,
                subject_id,
                result["title"][:220],
                topic,
                note_type,
                result["content"],
                json.dumps(result["highlights"]),
            ),
        )
        _upsert_topic_progress(uid, subject_id, topic, added_hours=0.25, mastery_delta=8.0)

    return jsonify(
        {
            "id": note_id,
            "title": result["title"],
            "topic": topic,
            "note_type": note_type,
            "subject_name": subject_name,
            "content": result["content"],
            "highlights": result["highlights"],
        }
    )


@app.route("/api/notes/summarize", methods=["POST"])
@api_login_required
def api_text_summarize():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    text = (data.get("text") or "").strip()
    mode = data.get("mode") if data.get("mode") in ("summary_short", "summary_detailed", "summary_key_points", "summary_exam") else "summary_short"
    subject_id = _parse_subject_id(data.get("subject_id"))
    auto_save = bool(data.get("auto_save", True))

    if len(text) < 40:
        return jsonify({"error": "Please enter at least 40 characters of text to summarize."}), 400

    try:
        result = gemini_ai.summarize_text(text, mode=mode)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    note_id = None
    if auto_save:
        note_id = execute_query(
            """
            INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'text')
            """,
            (
                uid,
                subject_id,
                result["title"][:220],
                result["title"][:200],
                mode,
                result["summary"],
                json.dumps(result["highlights"]),
            ),
        )

    return jsonify(
        {
            "id": note_id,
            "title": result["title"],
            "note_type": mode,
            "content": result["summary"],
            "highlights": result["highlights"],
        }
    )


@app.route("/api/notes", methods=["GET", "POST"])
@api_login_required
def api_notes():
    uid = session["user_id"]
    if request.method == "GET":
        kind = request.args.get("kind", "all")
        where_extra = ""
        if kind == "notes":
            where_extra = "AND n.note_type IN ('detailed', 'short', 'bullet', 'exam')"
        elif kind == "summaries":
            where_extra = "AND n.note_type LIKE 'summary_%'"

        rows = query_all(
            f"""
            SELECT n.id, n.subject_id, COALESCE(s.name, 'General') AS subject_name,
                   n.title, n.topic, n.note_type, n.content, n.highlights_json, n.source_type,
                   n.created_at, n.updated_at
            FROM notes n
            LEFT JOIN subjects s ON s.id = n.subject_id
            WHERE n.user_id = %s {where_extra}
            ORDER BY n.updated_at DESC
            """,
            (uid,),
        )
        for r in rows:
            try:
                r["highlights"] = json.loads(r.pop("highlights_json") or "[]")
            except Exception:
                r["highlights"] = []
            r["created_at"] = r["created_at"].strftime("%b %d, %Y")
            r["updated_at"] = r["updated_at"].strftime("%b %d, %Y")
        return jsonify({"notes": rows})

    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()[:220]
    topic = (data.get("topic") or title or "Study Note").strip()[:200]
    content = (data.get("content") or "").strip()
    note_type = data.get("note_type") or "detailed"
    allowed_types = {
        "detailed", "short", "bullet", "exam",
        "summary_short", "summary_detailed", "summary_key_points", "summary_exam",
    }
    if note_type not in allowed_types:
        note_type = "detailed"
    subject_id = _parse_subject_id(data.get("subject_id"))
    highlights = data.get("highlights") if isinstance(data.get("highlights"), list) else []

    if not title or not content:
        return jsonify({"error": "Title and content are required."}), 400

    nid = execute_query(
        """
        INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (uid, subject_id, title, topic, note_type, content, json.dumps(highlights), data.get("source_type") or "topic"),
    )
    return jsonify({"id": nid, "message": "Saved to MySQL."}), 201


@app.route("/api/notes/<int:note_id>", methods=["PUT", "DELETE"])
@api_login_required
def api_note_detail(note_id):
    uid = session["user_id"]
    if request.method == "DELETE":
        execute_query("DELETE FROM notes WHERE id = %s AND user_id = %s", (note_id, uid))
        return jsonify({"message": "Note deleted."})

    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()[:220]
    topic = (data.get("topic") or title).strip()[:200]
    content = (data.get("content") or "").strip()
    subject_id = _parse_subject_id(data.get("subject_id"))
    if not title or not content:
        return jsonify({"error": "Title and content cannot be empty."}), 400

    execute_query(
        """
        UPDATE notes
        SET title = %s, topic = %s, content = %s, subject_id = %s
        WHERE id = %s AND user_id = %s
        """,
        (title, topic, content, subject_id, note_id, uid),
    )
    return jsonify({"message": "Note updated."})


@app.route("/api/notes/<int:note_id>/export-pdf", methods=["GET"])
@api_login_required
def api_note_export_pdf_by_id(note_id):
    uid = session["user_id"]
    note = query_one(
        """
        SELECT n.*, COALESCE(s.name, 'General') AS subject_name
        FROM notes n
        LEFT JOIN subjects s ON s.id = n.subject_id
        WHERE n.id = %s AND n.user_id = %s
        """,
        (note_id, uid),
    )
    if not note:
        return jsonify({"error": "Note not found."}), 404
    try:
        highlights = json.loads(note.get("highlights_json") or "[]")
    except Exception:
        highlights = []
    pdf_buf = export_note_to_pdf_bytes(
        note["title"], note["topic"], note["note_type"], note["content"], highlights, note["subject_name"]
    )
    safe_name = "".join(c if c.isalnum() or c in "-_ " else "_" for c in note["title"])[:60].strip() or "study_notes"
    return send_file(pdf_buf, mimetype="application/pdf", as_attachment=True, download_name=f"{safe_name}.pdf")


@app.route("/api/notes/export-pdf", methods=["POST"])
@api_login_required
def api_note_export_pdf_inline():
    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "Smart Study Notes").strip()
    topic = (data.get("topic") or title).strip()
    note_type = (data.get("note_type") or "detailed").strip()
    content = (data.get("content") or "").strip()
    highlights = data.get("highlights") if isinstance(data.get("highlights"), list) else []
    subject_name = (data.get("subject_name") or "General").strip()

    if not content:
        return jsonify({"error": "No note content to export."}), 400

    pdf_buf = export_note_to_pdf_bytes(title, topic, note_type, content, highlights, subject_name)
    safe_name = "".join(c if c.isalnum() or c in "-_ " else "_" for c in title)[:60].strip() or "study_notes"
    return send_file(pdf_buf, mimetype="application/pdf", as_attachment=True, download_name=f"{safe_name}.pdf")


# ---------------------------------------------------------------------------
# AI PDF Analyzer APIs
# ---------------------------------------------------------------------------


@app.route("/api/pdf/documents", methods=["GET"])
@api_login_required
def api_pdf_list():
    uid = session["user_id"]
    rows = query_all(
        """
        SELECT d.id, d.original_filename, d.file_size_bytes, d.page_count,
               d.summary, d.important_topics_json, d.revision_questions_json,
               d.created_at, COALESCE(s.name, 'General') AS subject_name
        FROM uploaded_documents d
        LEFT JOIN subjects s ON s.id = d.subject_id
        WHERE d.user_id = %s
        ORDER BY d.created_at DESC
        """,
        (uid,),
    )
    for r in rows:
        r["created_at"] = r["created_at"].strftime("%b %d, %Y %I:%M %p")
        r["important_topics"] = json.loads(r.pop("important_topics_json") or "[]")
        r["revision_questions"] = json.loads(r.pop("revision_questions_json") or "[]")
    return jsonify({"documents": rows})


@app.route("/api/pdf/upload", methods=["POST"])
@api_login_required
def api_pdf_upload():
    uid = session["user_id"]
    if "file" not in request.files:
        return jsonify({"error": "No PDF file provided."}), 400
    file_obj = request.files["file"]
    if not file_obj or not file_obj.filename:
        return jsonify({"error": "Please select a PDF file."}), 400
    if not allowed_pdf_file(file_obj.filename, file_obj.stream):
        return jsonify({"error": "Invalid file format. Only valid PDF files are accepted."}), 400

    subject_id = _parse_subject_id(request.form.get("subject_id"))
    original_name, stored_name, full_path, file_size = save_user_pdf(
        file_obj, app.config["UPLOAD_FOLDER"], uid
    )

    try:
        extracted_text, page_count = extract_pdf_text(full_path)
    except Exception as exc:
        if os.path.exists(full_path):
            os.remove(full_path)
        return jsonify({"error": f"Failed to read PDF: {exc}"}), 400

    if not extracted_text:
        extracted_text = "[No selectable text could be extracted from this PDF. It may be a scanned image PDF.]"

    doc_id = execute_query(
        """
        INSERT INTO uploaded_documents
        (user_id, subject_id, original_filename, stored_filename, file_path, file_size_bytes, page_count, extracted_text)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (uid, subject_id, original_name, stored_name, full_path, file_size, page_count, extracted_text),
    )

    return jsonify(
        {
            "id": doc_id,
            "original_filename": original_name,
            "page_count": page_count,
            "file_size_bytes": file_size,
            "extracted_preview": extracted_text[:1200],
            "message": "PDF uploaded and text extracted successfully.",
        }
    ), 201


@app.route("/api/pdf/<int:doc_id>", methods=["GET", "DELETE"])
@api_login_required
def api_pdf_detail(doc_id):
    uid = session["user_id"]
    doc = query_one(
        """
        SELECT d.*, COALESCE(s.name, 'General') AS subject_name
        FROM uploaded_documents d
        LEFT JOIN subjects s ON s.id = d.subject_id
        WHERE d.id = %s AND d.user_id = %s
        """,
        (doc_id, uid),
    )
    if not doc:
        return jsonify({"error": "Document not found."}), 404

    if request.method == "DELETE":
        if doc.get("file_path") and os.path.exists(doc["file_path"]):
            try:
                os.remove(doc["file_path"])
            except OSError:
                pass
        execute_query("DELETE FROM uploaded_documents WHERE id = %s AND user_id = %s", (doc_id, uid))
        return jsonify({"message": "Document deleted."})

    return jsonify(
        {
            "document": {
                "id": doc["id"],
                "original_filename": doc["original_filename"],
                "subject_id": doc["subject_id"],
                "subject_name": doc["subject_name"],
                "page_count": doc["page_count"],
                "file_size_bytes": doc["file_size_bytes"],
                "extracted_preview": (doc["extracted_text"] or "")[:2500],
                "summary": doc["summary"],
                "important_topics": json.loads(doc.get("important_topics_json") or "[]"),
                "revision_questions": json.loads(doc.get("revision_questions_json") or "[]"),
                "created_at": doc["created_at"].strftime("%b %d, %Y %I:%M %p"),
            }
        }
    )


@app.route("/api/pdf/<int:doc_id>/analyze", methods=["POST"])
@api_login_required
def api_pdf_analyze(doc_id):
    uid = session["user_id"]
    doc = query_one(
        "SELECT * FROM uploaded_documents WHERE id = %s AND user_id = %s",
        (doc_id, uid),
    )
    if not doc:
        return jsonify({"error": "Document not found."}), 404

    data = request.get_json(silent=True) or {}
    action = data.get("action")
    if action not in ("summarize", "topics", "notes", "revision_questions"):
        return jsonify({"error": "Invalid analysis action."}), 400

    try:
        result = gemini_ai.analyze_pdf_text(doc["extracted_text"] or "", action)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    if action == "summarize":
        execute_query(
            """
            UPDATE uploaded_documents
            SET summary = %s, important_topics_json = %s
            WHERE id = %s AND user_id = %s
            """,
            (result["summary"], json.dumps(result["important_topics"]), doc_id, uid),
        )
    elif action == "topics":
        execute_query(
            "UPDATE uploaded_documents SET important_topics_json = %s WHERE id = %s AND user_id = %s",
            (json.dumps(result["important_topics"]), doc_id, uid),
        )
    elif action == "revision_questions":
        execute_query(
            "UPDATE uploaded_documents SET revision_questions_json = %s WHERE id = %s AND user_id = %s",
            (json.dumps(result["revision_questions"]), doc_id, uid),
        )
    elif action == "notes":
        note_id = execute_query(
            """
            INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
            VALUES (%s, %s, %s, %s, 'detailed', %s, %s, 'pdf')
            """,
            (
                uid,
                doc["subject_id"],
                result["title"][:220],
                doc["original_filename"][:200],
                result["content"],
                json.dumps(result["highlights"]),
            ),
        )
        result["saved_note_id"] = note_id

    return jsonify(result)


@app.route("/api/pdf/<int:doc_id>/ask", methods=["POST"])
@api_login_required
def api_pdf_ask(doc_id):
    uid = session["user_id"]
    doc = query_one(
        "SELECT extracted_text, original_filename FROM uploaded_documents WHERE id = %s AND user_id = %s",
        (doc_id, uid),
    )
    if not doc:
        return jsonify({"error": "Document not found."}), 404

    data = request.get_json(silent=True) or {}
    question = (data.get("question") or "").strip()
    if not question:
        return jsonify({"error": "Please enter a question about the PDF."}), 400

    try:
        res = gemini_ai.analyze_pdf_text(doc["extracted_text"] or "", "qa", question=question)
        return jsonify(res)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503


# ---------------------------------------------------------------------------
# AI Quiz Generator APIs
# ---------------------------------------------------------------------------


@app.route("/api/quizzes/generate", methods=["POST"])
@api_login_required
def api_quiz_generate():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    subject_id = _parse_subject_id(data.get("subject_id"))
    subject_name = _get_subject_name(subject_id, (data.get("subject_name") or "General").strip())
    topic = (data.get("topic") or "").strip()[:200]
    difficulty = data.get("difficulty") if data.get("difficulty") in ("easy", "medium", "hard") else "medium"
    try:
        num_questions = min(20, max(3, int(data.get("question_count") or 5)))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid question count."}), 400

    if not topic:
        return jsonify({"error": "Please enter a quiz topic."}), 400

    try:
        questions = gemini_ai.generate_quiz_questions(subject_name, topic, difficulty, num_questions)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    if not questions:
        return jsonify({"error": "Could not generate quiz questions. Please try again."}), 500

    title = f"{topic} ({difficulty.title()} Quiz)"
    with db_transaction() as (_, cursor):
        cursor.execute(
            """
            INSERT INTO quizzes (user_id, subject_id, title, topic, difficulty, question_count)
            VALUES (%s, %s, %s, %s, %s, %s)
            """,
            (uid, subject_id, title[:220], topic, difficulty, len(questions)),
        )
        quiz_id = cursor.lastrowid
        for idx, q in enumerate(questions, start=1):
            cursor.execute(
                """
                INSERT INTO quiz_questions
                (quiz_id, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, question_order)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    quiz_id,
                    q["question_text"],
                    q["option_a"],
                    q["option_b"],
                    q["option_c"],
                    q["option_d"],
                    q["correct_option"],
                    q["explanation"],
                    idx,
                ),
            )

    saved_questions = query_all(
        """
        SELECT id, question_text, option_a, option_b, option_c, option_d, question_order
        FROM quiz_questions
        WHERE quiz_id = %s
        ORDER BY question_order ASC
        """,
        (quiz_id,),
    )
    return jsonify(
        {
            "quiz": {
                "id": quiz_id,
                "title": title,
                "topic": topic,
                "subject_name": subject_name,
                "difficulty": difficulty,
                "question_count": len(saved_questions),
            },
            "questions": saved_questions,
        }
    ), 201


@app.route("/api/quizzes", methods=["GET"])
@api_login_required
def api_quizzes_list():
    uid = session["user_id"]
    rows = query_all(
        """
        SELECT q.id, q.title, q.topic, q.difficulty, q.question_count, q.created_at,
               COALESCE(s.name, 'General') AS subject_name,
               (SELECT qr.percentage FROM quiz_results qr WHERE qr.quiz_id = q.id AND qr.user_id = %s ORDER BY qr.completed_at DESC LIMIT 1) AS latest_score,
               (SELECT COUNT(*) FROM quiz_results qr WHERE qr.quiz_id = q.id AND qr.user_id = %s) AS attempts
        FROM quizzes q
        LEFT JOIN subjects s ON s.id = q.subject_id
        WHERE q.user_id = %s
        ORDER BY q.created_at DESC
        """,
        (uid, uid, uid),
    )
    for r in rows:
        r["created_at"] = r["created_at"].strftime("%b %d, %Y")
        r["latest_score"] = round(float(r["latest_score"]), 1) if r["latest_score"] is not None else None
    return jsonify({"quizzes": rows})


@app.route("/api/quizzes/<int:quiz_id>", methods=["GET", "DELETE"])
@api_login_required
def api_quiz_detail(quiz_id):
    uid = session["user_id"]
    quiz = query_one(
        """
        SELECT q.*, COALESCE(s.name, 'General') AS subject_name
        FROM quizzes q
        LEFT JOIN subjects s ON s.id = q.subject_id
        WHERE q.id = %s AND q.user_id = %s
        """,
        (quiz_id, uid),
    )
    if not quiz:
        return jsonify({"error": "Quiz not found."}), 404

    if request.method == "DELETE":
        execute_query("DELETE FROM quizzes WHERE id = %s AND user_id = %s", (quiz_id, uid))
        return jsonify({"message": "Quiz deleted."})

    questions = query_all(
        """
        SELECT id, question_text, option_a, option_b, option_c, option_d, question_order
        FROM quiz_questions
        WHERE quiz_id = %s
        ORDER BY question_order ASC
        """,
        (quiz_id,),
    )
    quiz["created_at"] = quiz["created_at"].strftime("%b %d, %Y")
    return jsonify({"quiz": quiz, "questions": questions})


@app.route("/api/quizzes/<int:quiz_id>/submit", methods=["POST"])
@api_login_required
def api_quiz_submit(quiz_id):
    uid = session["user_id"]
    quiz = query_one("SELECT * FROM quizzes WHERE id = %s AND user_id = %s", (quiz_id, uid))
    if not quiz:
        return jsonify({"error": "Quiz not found."}), 404

    data = request.get_json(silent=True) or {}
    submitted_answers = data.get("answers") or {}
    try:
        time_taken = max(0, int(data.get("time_taken_seconds") or 0))
    except (TypeError, ValueError):
        time_taken = 0

    questions = query_all(
        "SELECT * FROM quiz_questions WHERE quiz_id = %s ORDER BY question_order ASC",
        (quiz_id,),
    )
    if not questions:
        return jsonify({"error": "Quiz has no questions."}), 400

    score = 0
    review = []
    for q in questions:
        qid = str(q["id"])
        user_choice = str(submitted_answers.get(qid, "")).strip().upper()
        is_correct = user_choice == q["correct_option"]
        if is_correct:
            score += 1
        review.append(
            {
                "question_id": q["id"],
                "question_text": q["question_text"],
                "option_a": q["option_a"],
                "option_b": q["option_b"],
                "option_c": q["option_c"],
                "option_d": q["option_d"],
                "user_option": user_choice or None,
                "correct_option": q["correct_option"],
                "is_correct": is_correct,
                "explanation": q["explanation"],
            }
        )

    total = len(questions)
    percentage = round((score / total) * 100.0, 2)
    result_id = execute_query(
        """
        INSERT INTO quiz_results (user_id, quiz_id, score, total_questions, percentage, answers_json, time_taken_seconds)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        """,
        (uid, quiz_id, score, total, percentage, json.dumps(submitted_answers), time_taken),
    )
    _upsert_topic_progress(
        uid,
        quiz["subject_id"],
        quiz["topic"],
        added_hours=max(0.1, round(time_taken / 3600.0, 2)),
        mastery_delta=15.0 if percentage >= 70 else 5.0,
        mark_completed=percentage >= 80,
    )
    create_notification(
        uid,
        "Quiz Completed",
        f"You scored {score}/{total} ({round(percentage)}%) on '{quiz['topic']}'.",
        "success" if percentage >= 70 else "info",
    )

    return jsonify(
        {
            "result_id": result_id,
            "score": score,
            "total_questions": total,
            "percentage": percentage,
            "review": review,
        }
    )


# ---------------------------------------------------------------------------
# AI Flashcard Generator APIs
# ---------------------------------------------------------------------------


@app.route("/api/flashcards/generate", methods=["POST"])
@api_login_required
def api_flashcards_generate():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    topic = (data.get("topic") or "").strip()[:180]
    subject_id = _parse_subject_id(data.get("subject_id"))
    subject_name = _get_subject_name(subject_id, (data.get("subject_name") or "General").strip())
    deck_name = (data.get("deck_name") or topic or "Study Deck").strip()[:160]
    try:
        count = min(20, max(3, int(data.get("count") or 8)))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid flashcard count."}), 400

    if not topic:
        return jsonify({"error": "Please enter a topic for flashcards."}), 400

    try:
        cards = gemini_ai.generate_flashcards(subject_name, topic, count=count)
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    created_ids = []
    with db_transaction() as (_, cursor):
        for c in cards:
            cursor.execute(
                """
                INSERT INTO flashcards (user_id, subject_id, deck_name, topic, question, answer)
                VALUES (%s, %s, %s, %s, %s, %s)
                """,
                (uid, subject_id, deck_name, topic, c["question"], c["answer"]),
            )
            created_ids.append(cursor.lastrowid)

    return jsonify(
        {
            "deck_name": deck_name,
            "created_count": len(created_ids),
            "message": f"Generated {len(created_ids)} flashcards.",
        }
    ), 201


@app.route("/api/flashcards/decks", methods=["GET"])
@api_login_required
def api_flashcard_decks():
    uid = session["user_id"]
    rows = query_all(
        """
        SELECT deck_name,
               MAX(topic) AS topic,
               MAX(subject_id) AS subject_id,
               COUNT(*) AS total_cards,
               SUM(CASE WHEN is_learned = 1 THEN 1 ELSE 0 END) AS learned_cards,
               MAX(created_at) AS updated_at
        FROM flashcards
        WHERE user_id = %s
        GROUP BY deck_name
        ORDER BY updated_at DESC
        """,
        (uid,),
    )
    for r in rows:
        r["learned_cards"] = int(r["learned_cards"] or 0)
        r["updated_at"] = r["updated_at"].strftime("%b %d, %Y") if r.get("updated_at") else ""
    return jsonify({"decks": rows})


@app.route("/api/flashcards", methods=["GET", "POST"])
@api_login_required
def api_flashcards():
    uid = session["user_id"]
    if request.method == "GET":
        deck = request.args.get("deck_name")
        learned = request.args.get("learned")
        clauses = ["f.user_id = %s"]
        params = [uid]
        if deck:
            clauses.append("f.deck_name = %s")
            params.append(deck)
        if learned in ("0", "1"):
            clauses.append("f.is_learned = %s")
            params.append(int(learned))

        rows = query_all(
            f"""
            SELECT f.id, f.subject_id, COALESCE(s.name, 'General') AS subject_name,
                   f.deck_name, f.topic, f.question, f.answer, f.is_learned, f.review_count
            FROM flashcards f
            LEFT JOIN subjects s ON s.id = f.subject_id
            WHERE {' AND '.join(clauses)}
            ORDER BY f.id ASC
            """,
            tuple(params),
        )
        for r in rows:
            r["is_learned"] = bool(r["is_learned"])
        return jsonify({"flashcards": rows})

    data = request.get_json(silent=True) or {}
    deck_name = (data.get("deck_name") or "Custom Deck").strip()[:160]
    topic = (data.get("topic") or deck_name).strip()[:180]
    question = (data.get("question") or "").strip()
    answer = (data.get("answer") or "").strip()
    subject_id = _parse_subject_id(data.get("subject_id"))
    if not question or not answer:
        return jsonify({"error": "Both question and answer are required."}), 400

    fid = execute_query(
        """
        INSERT INTO flashcards (user_id, subject_id, deck_name, topic, question, answer)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (uid, subject_id, deck_name, topic, question, answer),
    )
    return jsonify({"id": fid, "message": "Flashcard created."}), 201


@app.route("/api/flashcards/<int:card_id>", methods=["PUT", "DELETE"])
@api_login_required
def api_flashcard_detail(card_id):
    uid = session["user_id"]
    if request.method == "DELETE":
        execute_query("DELETE FROM flashcards WHERE id = %s AND user_id = %s", (card_id, uid))
        return jsonify({"message": "Flashcard deleted."})

    data = request.get_json(silent=True) or {}
    existing = query_one("SELECT * FROM flashcards WHERE id = %s AND user_id = %s", (card_id, uid))
    if not existing:
        return jsonify({"error": "Flashcard not found."}), 404

    question = (data.get("question") or existing["question"]).strip()
    answer = (data.get("answer") or existing["answer"]).strip()
    is_learned = int(bool(data["is_learned"])) if "is_learned" in data else existing["is_learned"]
    increment_review = bool(data.get("reviewed", False)) or ("is_learned" in data)
    review_count = existing["review_count"] + (1 if increment_review else 0)

    execute_query(
        """
        UPDATE flashcards
        SET question = %s, answer = %s, is_learned = %s, review_count = %s,
            last_reviewed_at = CASE WHEN %s THEN NOW() ELSE last_reviewed_at END
        WHERE id = %s AND user_id = %s
        """,
        (question, answer, is_learned, review_count, increment_review, card_id, uid),
    )
    return jsonify({"message": "Flashcard updated.", "is_learned": bool(is_learned), "review_count": review_count})


@app.route("/api/flashcards/deck", methods=["DELETE"])
@api_login_required
def api_flashcard_delete_deck():
    deck_name = request.args.get("deck_name") or ""
    if not deck_name:
        return jsonify({"error": "deck_name is required."}), 400
    execute_query(
        "DELETE FROM flashcards WHERE user_id = %s AND deck_name = %s",
        (session["user_id"], deck_name),
    )
    return jsonify({"message": "Deck deleted."})


# ---------------------------------------------------------------------------
# AI Study Planner APIs
# ---------------------------------------------------------------------------


@app.route("/api/planner/tasks", methods=["GET", "POST"])
@api_login_required
def api_planner_tasks():
    uid = session["user_id"]
    if request.method == "GET":
        plan_type = request.args.get("plan_type")
        clauses = ["sp.user_id = %s"]
        params = [uid]
        if plan_type in ("daily", "weekly", "revision"):
            clauses.append("sp.plan_type = %s")
            params.append(plan_type)

        rows = query_all(
            f"""
            SELECT sp.id, sp.subject_id, COALESCE(s.name, 'General') AS subject_name,
                   COALESCE(s.color, '#4f46e5') AS subject_color,
                   sp.title, sp.plan_type, sp.scheduled_date, sp.start_time, sp.end_time,
                   sp.duration_hours, sp.priority, sp.is_completed, sp.ai_generated, sp.description
            FROM study_plans sp
            LEFT JOIN subjects s ON s.id = sp.subject_id
            WHERE {' AND '.join(clauses)}
            ORDER BY sp.is_completed ASC, sp.scheduled_date ASC, sp.start_time ASC
            """,
            tuple(params),
        )
        for r in rows:
            r["scheduled_date"] = r["scheduled_date"].isoformat() if r.get("scheduled_date") else None
            r["start_time"] = str(r["start_time"])[:5] if r.get("start_time") else ""
            r["end_time"] = str(r["end_time"])[:5] if r.get("end_time") else ""
            r["duration_hours"] = float(r["duration_hours"] or 1)
            r["is_completed"] = bool(r["is_completed"])
            r["ai_generated"] = bool(r["ai_generated"])
        return jsonify({"tasks": rows})

    data = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()[:200]
    subject_id = _parse_subject_id(data.get("subject_id"))
    plan_type = data.get("plan_type") if data.get("plan_type") in ("daily", "weekly", "revision") else "daily"
    scheduled_date = data.get("scheduled_date") or date.today().isoformat()
    start_time = (data.get("start_time") or None) or None
    end_time = (data.get("end_time") or None) or None
    priority = data.get("priority") if data.get("priority") in ("low", "medium", "high") else "medium"
    description = (data.get("description") or "").strip()[:1000]
    try:
        duration_hours = min(24.0, max(0.25, float(data.get("duration_hours") or 1.0)))
    except (TypeError, ValueError):
        return jsonify({"error": "Duration hours must be numeric."}), 400

    if not title:
        return jsonify({"error": "Task title is required."}), 400

    tid = execute_query(
        """
        INSERT INTO study_plans
        (user_id, subject_id, title, plan_type, scheduled_date, start_time, end_time, duration_hours, priority, ai_generated, description)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 0, %s)
        """,
        (uid, subject_id, title, plan_type, scheduled_date, start_time, end_time, duration_hours, priority, description),
    )
    return jsonify({"id": tid, "message": "Study task added."}), 201


@app.route("/api/planner/generate", methods=["POST"])
@api_login_required
def api_planner_generate():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    try:
        daily_hours = min(16.0, max(0.5, float(data.get("daily_hours") or 3.0)))
    except (TypeError, ValueError):
        return jsonify({"error": "Available study hours must be numeric."}), 400

    plan_scope = data.get("plan_scope") if data.get("plan_scope") in ("daily", "weekly", "revision") else "weekly"
    start_date = data.get("start_date") or date.today().isoformat()
    focus_notes = (data.get("focus_notes") or "").strip()[:500]

    subjects = query_all(
        "SELECT id, name, exam_date, target_hours FROM subjects WHERE user_id = %s",
        (uid,),
    )
    if not subjects:
        return jsonify({"error": "Please add at least one subject before generating a study plan."}), 400

    subject_lookup = {s["name"].lower(): s["id"] for s in subjects}

    try:
        tasks = gemini_ai.generate_study_plan(
            subjects=subjects,
            daily_hours=daily_hours,
            start_date=start_date,
            plan_scope=plan_scope,
            focus_notes=focus_notes,
        )
    except GeminiServiceError as exc:
        return jsonify({"error": str(exc)}), 503

    created = 0
    with db_transaction() as (_, cursor):
        for t in tasks:
            title = str(t.get("title") or "").strip()[:200]
            if not title:
                continue
            subj_name = str(t.get("subject_name") or "").strip().lower()
            subj_id = subject_lookup.get(subj_name)
            p_type = t.get("plan_type") if t.get("plan_type") in ("daily", "weekly", "revision") else plan_scope
            priority = t.get("priority") if t.get("priority") in ("low", "medium", "high") else "medium"
            s_date = t.get("scheduled_date") or start_date
            s_time = t.get("start_time") or None
            e_time = t.get("end_time") or None
            try:
                dur = min(12.0, max(0.25, float(t.get("duration_hours") or 1.0)))
            except (TypeError, ValueError):
                dur = 1.0
            desc = str(t.get("description") or "")[:1000]
            cursor.execute(
                """
                INSERT INTO study_plans
                (user_id, subject_id, title, plan_type, scheduled_date, start_time, end_time, duration_hours, priority, ai_generated, description)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 1, %s)
                """,
                (uid, subj_id, title, p_type, s_date, s_time, e_time, dur, priority, desc),
            )
            created += 1

    create_notification(
        uid,
        "AI Study Plan Ready",
        f"Generated {created} personalized {plan_scope} study tasks.",
        "ai_tip",
    )
    return jsonify({"created_count": created, "message": f"Generated {created} study plan tasks."}), 201


@app.route("/api/planner/tasks/<int:task_id>", methods=["PUT", "DELETE"])
@api_login_required
def api_planner_task_detail(task_id):
    uid = session["user_id"]
    if request.method == "DELETE":
        execute_query("DELETE FROM study_plans WHERE id = %s AND user_id = %s", (task_id, uid))
        return jsonify({"message": "Study task deleted."})

    existing = query_one("SELECT * FROM study_plans WHERE id = %s AND user_id = %s", (task_id, uid))
    if not existing:
        return jsonify({"error": "Study task not found."}), 404

    data = request.get_json(silent=True) or {}
    title = (data.get("title") or existing["title"]).strip()[:200]
    subject_id = _parse_subject_id(data.get("subject_id")) if "subject_id" in data else existing["subject_id"]
    plan_type = data.get("plan_type") if data.get("plan_type") in ("daily", "weekly", "revision") else existing["plan_type"]
    scheduled_date = data.get("scheduled_date") or existing["scheduled_date"]
    start_time = data.get("start_time") if "start_time" in data else existing["start_time"]
    end_time = data.get("end_time") if "end_time" in data else existing["end_time"]
    priority = data.get("priority") if data.get("priority") in ("low", "medium", "high") else existing["priority"]
    description = (data.get("description") if "description" in data else (existing["description"] or ""))[:1000]
    is_completed = int(bool(data["is_completed"])) if "is_completed" in data else existing["is_completed"]

    try:
        duration_hours = min(24.0, max(0.25, float(data.get("duration_hours") or existing["duration_hours"])))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid duration."}), 400

    execute_query(
        """
        UPDATE study_plans
        SET title = %s, subject_id = %s, plan_type = %s, scheduled_date = %s,
            start_time = %s, end_time = %s, duration_hours = %s, priority = %s,
            is_completed = %s, description = %s
        WHERE id = %s AND user_id = %s
        """,
        (title, subject_id, plan_type, scheduled_date, start_time or None, end_time or None, duration_hours, priority, is_completed, description, task_id, uid),
    )

    # When newly completed, also record a matching study session if requested
    if is_completed and not existing["is_completed"] and data.get("log_session", True):
        mins = max(15, int(round(duration_hours * 60)))
        execute_query(
            """
            INSERT INTO study_sessions (user_id, subject_id, topic, duration_minutes, session_type, session_date)
            VALUES (%s, %s, %s, %s, %s, %s)
            """,
            (uid, subject_id, title[:180], mins, "revision" if plan_type == "revision" else "reading", date.today()),
        )
        _upsert_topic_progress(uid, subject_id, title, added_hours=duration_hours, mastery_delta=10.0, mark_completed=True)

    return jsonify({"message": "Study task updated.", "is_completed": bool(is_completed)})


# ---------------------------------------------------------------------------
# Progress Tracker APIs
# ---------------------------------------------------------------------------


@app.route("/api/progress/analytics", methods=["GET"])
@api_login_required
def api_progress_analytics():
    uid = session["user_id"]
    daily_14 = get_daily_study_series(uid, days=14)

    weekly_rows = query_all(
        """
        SELECT YEARWEEK(session_date, 1) AS yw,
               MIN(session_date) AS week_start,
               ROUND(SUM(duration_minutes) / 60.0, 2) AS hours
        FROM study_sessions
        WHERE user_id = %s AND session_date >= DATE_SUB(CURDATE(), INTERVAL 8 WEEK)
        GROUP BY yw
        ORDER BY yw ASC
        """,
        (uid,),
    )
    weekly_progress = [
        {"label": f"Wk {r['week_start'].strftime('%b %d')}", "hours": float(r["hours"] or 0)}
        for r in weekly_rows
    ]

    monthly_rows = query_all(
        """
        SELECT DATE_FORMAT(session_date, '%Y-%m') AS ym,
               DATE_FORMAT(session_date, '%b %Y') AS label,
               ROUND(SUM(duration_minutes) / 60.0, 2) AS hours
        FROM study_sessions
        WHERE user_id = %s AND session_date >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
        GROUP BY ym, label
        ORDER BY ym ASC
        """,
        (uid,),
    )
    monthly_progress = [
        {"label": r["label"], "hours": float(r["hours"] or 0)} for r in monthly_rows
    ]

    subject_perf = query_all(
        """
        SELECT s.name, s.color,
               ROUND(COALESCE((SELECT SUM(ss.duration_minutes) FROM study_sessions ss WHERE ss.subject_id = s.id AND ss.user_id = %s), 0) / 60.0, 2) AS study_hours,
               ROUND(COALESCE((SELECT AVG(qr.percentage) FROM quiz_results qr JOIN quizzes q ON q.id = qr.quiz_id WHERE q.subject_id = s.id AND qr.user_id = %s), 0), 1) AS avg_quiz_score
        FROM subjects s
        WHERE s.user_id = %s
        ORDER BY study_hours DESC
        """,
        (uid, uid, uid),
    )
    for sp in subject_perf:
        sp["study_hours"] = float(sp["study_hours"] or 0)
        sp["avg_quiz_score"] = float(sp["avg_quiz_score"] or 0)

    quiz_trend = query_all(
        """
        SELECT q.topic, qr.percentage, qr.completed_at
        FROM quiz_results qr
        JOIN quizzes q ON q.id = qr.quiz_id
        WHERE qr.user_id = %s
        ORDER BY qr.completed_at ASC
        LIMIT 15
        """,
        (uid,),
    )
    quiz_history = [
        {
            "label": f"{r['topic'][:18]} ({r['completed_at'].strftime('%m/%d')})",
            "percentage": float(r["percentage"] or 0),
        }
        for r in quiz_trend
    ]

    summary = get_dashboard_metrics(uid)["kpis"]
    summary["weekly_hours"] = round(sum(d["hours"] for d in daily_14[-7:]), 1)
    summary["monthly_hours"] = round(sum(m["hours"] for m in monthly_progress[-1:]), 1) if monthly_progress else 0.0

    return jsonify(
        {
            "summary": summary,
            "daily_hours": daily_14,
            "weekly_progress": weekly_progress,
            "monthly_progress": monthly_progress,
            "subject_performance": subject_perf,
            "quiz_history": quiz_history,
        }
    )


@app.route("/api/progress/topics", methods=["GET", "POST"])
@api_login_required
def api_progress_topics():
    uid = session["user_id"]
    if request.method == "GET":
        rows = query_all(
            """
            SELECT lp.id, lp.subject_id, COALESCE(s.name, 'General') AS subject_name,
                   lp.topic_name, lp.status, lp.study_hours, lp.mastery_score, lp.last_studied_date
            FROM learning_progress lp
            LEFT JOIN subjects s ON s.id = lp.subject_id
            WHERE lp.user_id = %s
            ORDER BY lp.updated_at DESC
            """,
            (uid,),
        )
        for r in rows:
            r["study_hours"] = float(r["study_hours"] or 0)
            r["mastery_score"] = float(r["mastery_score"] or 0)
            r["last_studied_date"] = r["last_studied_date"].isoformat() if r.get("last_studied_date") else None
        return jsonify({"topics": rows})

    data = request.get_json(silent=True) or {}
    topic_name = (data.get("topic_name") or "").strip()[:200]
    subject_id = _parse_subject_id(data.get("subject_id"))
    status = data.get("status") if data.get("status") in ("not_started", "in_progress", "completed") else "in_progress"
    try:
        study_hours = max(0.0, float(data.get("study_hours") or 0))
        mastery_score = min(100.0, max(0.0, float(data.get("mastery_score") or (100 if status == "completed" else 30))))
    except (TypeError, ValueError):
        return jsonify({"error": "Hours and mastery must be numbers."}), 400
    if not topic_name:
        return jsonify({"error": "Topic name is required."}), 400

    completed_at = datetime.now() if status == "completed" else None
    tid = execute_query(
        """
        INSERT INTO learning_progress
        (user_id, subject_id, topic_name, status, study_hours, mastery_score, last_studied_date, completed_at)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            status = VALUES(status),
            study_hours = VALUES(study_hours),
            mastery_score = VALUES(mastery_score),
            last_studied_date = VALUES(last_studied_date),
            completed_at = COALESCE(completed_at, VALUES(completed_at))
        """,
        (uid, subject_id, topic_name, status, study_hours, mastery_score, date.today(), completed_at),
    )
    return jsonify({"id": tid, "message": "Topic progress saved."}), 201


@app.route("/api/progress/topics/<int:topic_id>", methods=["PUT", "DELETE"])
@api_login_required
def api_progress_topic_detail(topic_id):
    uid = session["user_id"]
    if request.method == "DELETE":
        execute_query("DELETE FROM learning_progress WHERE id = %s AND user_id = %s", (topic_id, uid))
        return jsonify({"message": "Topic removed."})

    data = request.get_json(silent=True) or {}
    status = data.get("status") if data.get("status") in ("not_started", "in_progress", "completed") else "in_progress"
    try:
        mastery_score = min(100.0, max(0.0, float(data.get("mastery_score") or 50)))
    except (TypeError, ValueError):
        return jsonify({"error": "Mastery score must be numeric."}), 400

    completed_at = datetime.now() if status == "completed" else None
    execute_query(
        """
        UPDATE learning_progress
        SET status = %s, mastery_score = %s, last_studied_date = %s,
            completed_at = CASE WHEN %s = 'completed' THEN COALESCE(completed_at, %s) ELSE NULL END
        WHERE id = %s AND user_id = %s
        """,
        (status, mastery_score, date.today(), status, completed_at, topic_id, uid),
    )
    return jsonify({"message": "Topic progress updated."})


# ---------------------------------------------------------------------------
# Resource Library API
# ---------------------------------------------------------------------------


@app.route("/api/library", methods=["GET"])
@api_login_required
def api_library():
    uid = session["user_id"]
    search = (request.args.get("q") or "").strip().lower()
    resource_type = request.args.get("type", "all")
    subject_id = request.args.get("subject_id")

    items = []

    if resource_type in ("all", "notes", "summaries"):
        note_rows = query_all(
            """
            SELECT n.id, n.subject_id, COALESCE(s.name, 'General') AS subject_name,
                   n.title, n.topic, n.note_type, n.content, n.highlights_json, n.created_at
            FROM notes n
            LEFT JOIN subjects s ON s.id = n.subject_id
            WHERE n.user_id = %s
            ORDER BY n.updated_at DESC
            """,
            (uid,),
        )
        for r in note_rows:
            is_summary = str(r["note_type"]).startswith("summary_")
            r_type = "summaries" if is_summary else "notes"
            if resource_type != "all" and resource_type != r_type:
                continue
            items.append(
                {
                    "id": r["id"],
                    "resource_type": r_type,
                    "subtype": r["note_type"].replace("_", " ").title(),
                    "title": r["title"],
                    "topic": r["topic"],
                    "subject_id": r["subject_id"],
                    "subject_name": r["subject_name"],
                    "preview": (r["content"] or "")[:220],
                    "content": r["content"],
                    "highlights": json.loads(r.get("highlights_json") or "[]"),
                    "created_at": r["created_at"].strftime("%b %d, %Y"),
                }
            )

    if resource_type in ("all", "quizzes"):
        quiz_rows = query_all(
            """
            SELECT q.id, q.subject_id, COALESCE(s.name, 'General') AS subject_name,
                   q.title, q.topic, q.difficulty, q.question_count, q.created_at
            FROM quizzes q
            LEFT JOIN subjects s ON s.id = q.subject_id
            WHERE q.user_id = %s
            ORDER BY q.created_at DESC
            """,
            (uid,),
        )
        for q in quiz_rows:
            items.append(
                {
                    "id": q["id"],
                    "resource_type": "quizzes",
                    "subtype": f"{q['difficulty'].title()} ({q['question_count']} Qs)",
                    "title": q["title"],
                    "topic": q["topic"],
                    "subject_id": q["subject_id"],
                    "subject_name": q["subject_name"],
                    "preview": f"Interactive MCQ quiz on {q['topic']}",
                    "created_at": q["created_at"].strftime("%b %d, %Y"),
                }
            )

    if resource_type in ("all", "flashcards"):
        deck_rows = query_all(
            """
            SELECT MAX(f.id) AS id, MAX(f.subject_id) AS subject_id,
                   COALESCE(MAX(s.name), 'General') AS subject_name,
                   f.deck_name, MAX(f.topic) AS topic,
                   COUNT(*) AS card_count,
                   SUM(CASE WHEN f.is_learned = 1 THEN 1 ELSE 0 END) AS learned_count,
                   MAX(f.created_at) AS created_at
            FROM flashcards f
            LEFT JOIN subjects s ON s.id = f.subject_id
            WHERE f.user_id = %s
            GROUP BY f.deck_name
            ORDER BY created_at DESC
            """,
            (uid,),
        )
        for d in deck_rows:
            items.append(
                {
                    "id": d["id"],
                    "deck_name": d["deck_name"],
                    "resource_type": "flashcards",
                    "subtype": f"{int(d['learned_count'] or 0)}/{d['card_count']} Learned",
                    "title": d["deck_name"],
                    "topic": d["topic"],
                    "subject_id": d["subject_id"],
                    "subject_name": d["subject_name"],
                    "preview": f"Flashcard deck covering {d['topic']}",
                    "created_at": d["created_at"].strftime("%b %d, %Y"),
                }
            )

    if subject_id and subject_id != "all":
        try:
            sid_int = int(subject_id)
            items = [i for i in items if i.get("subject_id") == sid_int]
        except ValueError:
            pass

    if search:
        items = [
            i for i in items
            if search in (i.get("title") or "").lower()
            or search in (i.get("topic") or "").lower()
            or search in (i.get("subject_name") or "").lower()
            or search in (i.get("preview") or "").lower()
        ]

    return jsonify({"items": items})


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=Config.DEBUG)
