"""MySQL connection pool and parameterized query helpers."""

from contextlib import contextmanager
import mysql.connector
from mysql.connector import pooling, Error as MySQLError
from config import Config


_pool = None


def get_pool():
    """Lazily initialize and return the MySQL connection pool."""
    global _pool
    if _pool is None:
        _pool = pooling.MySQLConnectionPool(
            pool_name="smart_study_pool",
            pool_size=Config.MYSQL_POOL_SIZE,
            pool_reset_session=True,
            host=Config.MYSQL_HOST,
            port=Config.MYSQL_PORT,
            user=Config.MYSQL_USER,
            password=Config.MYSQL_PASSWORD,
            database=Config.MYSQL_DATABASE,
            charset="utf8mb4",
            collation="utf8mb4_unicode_ci",
            autocommit=False,
        )
    return _pool


def get_connection():
    """Acquire a pooled MySQL connection."""
    return get_pool().get_connection()


@contextmanager
def db_transaction():
    """Context manager yielding (conn, cursor) with automatic commit/rollback."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        yield conn, cursor
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


def query_all(sql, params=None):
    """Execute a SELECT query and return all matching rows as dicts."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(sql, params or ())
        return cursor.fetchall()
    finally:
        cursor.close()
        conn.close()


def query_one(sql, params=None):
    """Execute a SELECT query and return a single row dict or None."""
    conn = get_connection()
    cursor = conn.cursor(dictionary=True)
    try:
        cursor.execute(sql, params or ())
        return cursor.fetchone()
    finally:
        cursor.close()
        conn.close()


def execute_query(sql, params=None):
    """Execute an INSERT/UPDATE/DELETE statement and return lastrowid."""
    with db_transaction() as (_, cursor):
        cursor.execute(sql, params or ())
        return cursor.lastrowid


def test_db_connection():
    """Return (ok: bool, message: str) indicating database health."""
    try:
        row = query_one("SELECT 1 AS ok")
        return bool(row and row.get("ok") == 1), "Connected to MySQL"
    except MySQLError as exc:
        return False, f"MySQL error: {exc}"
    except Exception as exc:
        return False, f"Database connection failed: {exc}"
