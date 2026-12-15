"""Authentication, validation, and user-session helpers."""

import re
from functools import wraps
from flask import session, redirect, url_for, jsonify
from services.db import query_one, execute_query

EMAIL_REGEX = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")


def is_valid_email(email: str) -> bool:
    """Validate email address format."""
    return bool(email and len(email) <= 190 and EMAIL_REGEX.match(email.strip()))


def validate_password_strength(password: str):
    """Check password requirements and return (is_valid, error_message)."""
    if not password or len(password) < 8:
        return False, "Password must be at least 8 characters long."
    if not re.search(r"[A-Za-z]", password) or not re.search(r"[0-9]", password):
        return False, "Password must contain at least one letter and one number."
    return True, ""


def get_current_user():
    """Fetch the authenticated user and profile from MySQL, or None."""
    user_id = session.get("user_id")
    if not user_id:
        return None
    return query_one(
        """
        SELECT u.id, u.full_name, u.email, u.role, u.created_at,
               p.avatar_color, p.grade_level, p.institution, p.major,
               p.daily_goal_hours, p.preferred_theme, p.bio
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.id = %s AND u.is_active = 1
        """,
        (user_id,),
    )


def login_required(view_func):
    """Protect HTML page routes; redirect unauthenticated users to login."""
    @wraps(view_func)
    def wrapped(*args, **kwargs):
        if not session.get("user_id"):
            return redirect(url_for("login_page"))
        return view_func(*args, **kwargs)
    return wrapped


def api_login_required(view_func):
    """Protect REST API routes; return 401 JSON when unauthenticated."""
    @wraps(view_func)
    def wrapped(*args, **kwargs):
        if not session.get("user_id"):
            return jsonify({"error": "Authentication required. Please log in."}), 401
        return view_func(*args, **kwargs)
    return wrapped


def create_notification(user_id: int, title: str, message: str, notif_type: str = "info"):
    """Persist an in-app notification for the student."""
    allowed = {"info", "success", "reminder", "ai_tip"}
    safe_type = notif_type if notif_type in allowed else "info"
    execute_query(
        """
        INSERT INTO notifications (user_id, title, message, notif_type)
        VALUES (%s, %s, %s, %s)
        """,
        (user_id, title[:180], message, safe_type),
    )
