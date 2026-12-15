-- ============================================================================
-- SMART STUDY AI - MySQL Database Schema
-- Compatible with MySQL 8.0+ and MySQL Workbench
-- ============================================================================

CREATE DATABASE IF NOT EXISTS smart_study_ai
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE smart_study_ai;

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- ----------------------------------------------------------------------------
-- 1. users
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    full_name VARCHAR(120) NOT NULL,
    email VARCHAR(190) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role ENUM('student', 'admin') NOT NULL DEFAULT 'student',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    reset_token VARCHAR(128) NULL DEFAULT NULL,
    reset_token_expires DATETIME NULL DEFAULT NULL,
    last_login_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_users_email (email),
    KEY idx_users_reset_token (reset_token)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. user_profiles
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_profiles (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    avatar_color VARCHAR(20) NOT NULL DEFAULT '#6366f1',
    grade_level VARCHAR(80) NULL DEFAULT 'Undergraduate',
    institution VARCHAR(160) NULL DEFAULT '',
    major VARCHAR(120) NULL DEFAULT '',
    daily_goal_hours DECIMAL(4,2) NOT NULL DEFAULT 3.00,
    preferred_theme ENUM('light', 'dark') NOT NULL DEFAULT 'light',
    bio TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_user_profiles_user_id (user_id),
    CONSTRAINT fk_user_profiles_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT chk_daily_goal_hours CHECK (daily_goal_hours >= 0.50 AND daily_goal_hours <= 18.00)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. subjects
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subjects (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    name VARCHAR(120) NOT NULL,
    code VARCHAR(30) NULL DEFAULT '',
    color VARCHAR(20) NOT NULL DEFAULT '#4f46e5',
    target_hours DECIMAL(6,2) NOT NULL DEFAULT 20.00,
    exam_date DATE NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_subjects_user_name (user_id, name),
    KEY idx_subjects_user_exam (user_id, exam_date),
    CONSTRAINT fk_subjects_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT chk_subjects_target_hours CHECK (target_hours >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 4. study_sessions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_sessions (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    topic VARCHAR(180) NOT NULL,
    duration_minutes INT UNSIGNED NOT NULL,
    session_type ENUM('reading', 'practice', 'revision', 'quiz', 'video', 'other') NOT NULL DEFAULT 'reading',
    notes TEXT NULL,
    session_date DATE NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_study_sessions_user_date (user_id, session_date),
    KEY idx_study_sessions_subject (subject_id),
    CONSTRAINT fk_study_sessions_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_study_sessions_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_study_sessions_duration CHECK (duration_minutes >= 1 AND duration_minutes <= 1440)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 5. study_plans
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS study_plans (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    title VARCHAR(200) NOT NULL,
    plan_type ENUM('daily', 'weekly', 'revision') NOT NULL DEFAULT 'daily',
    scheduled_date DATE NOT NULL,
    start_time TIME NULL DEFAULT NULL,
    end_time TIME NULL DEFAULT NULL,
    duration_hours DECIMAL(4,2) NOT NULL DEFAULT 1.00,
    priority ENUM('low', 'medium', 'high') NOT NULL DEFAULT 'medium',
    is_completed TINYINT(1) NOT NULL DEFAULT 0,
    ai_generated TINYINT(1) NOT NULL DEFAULT 0,
    description TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_study_plans_user_date (user_id, scheduled_date),
    KEY idx_study_plans_subject (subject_id),
    CONSTRAINT fk_study_plans_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_study_plans_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_study_plans_duration CHECK (duration_hours > 0 AND duration_hours <= 24)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 6. notes
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notes (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    title VARCHAR(220) NOT NULL,
    topic VARCHAR(200) NOT NULL,
    note_type ENUM(
        'detailed',
        'short',
        'bullet',
        'exam',
        'summary_short',
        'summary_detailed',
        'summary_key_points',
        'summary_exam'
    ) NOT NULL DEFAULT 'detailed',
    content LONGTEXT NOT NULL,
    highlights_json LONGTEXT NULL,
    source_type ENUM('topic', 'text', 'pdf') NOT NULL DEFAULT 'topic',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_notes_user_created (user_id, created_at),
    KEY idx_notes_subject (subject_id),
    CONSTRAINT fk_notes_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_notes_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 7. uploaded_documents
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS uploaded_documents (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    original_filename VARCHAR(255) NOT NULL,
    stored_filename VARCHAR(255) NOT NULL,
    file_path VARCHAR(500) NOT NULL,
    file_size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
    page_count INT UNSIGNED NOT NULL DEFAULT 0,
    extracted_text LONGTEXT NULL,
    summary LONGTEXT NULL,
    important_topics_json LONGTEXT NULL,
    revision_questions_json LONGTEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_uploaded_docs_user (user_id, created_at),
    KEY idx_uploaded_docs_subject (subject_id),
    CONSTRAINT fk_uploaded_docs_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_uploaded_docs_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 8. quizzes
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS quizzes (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    title VARCHAR(220) NOT NULL,
    topic VARCHAR(200) NOT NULL,
    difficulty ENUM('easy', 'medium', 'hard') NOT NULL DEFAULT 'medium',
    question_count INT UNSIGNED NOT NULL DEFAULT 5,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_quizzes_user (user_id, created_at),
    KEY idx_quizzes_subject (subject_id),
    CONSTRAINT fk_quizzes_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_quizzes_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_quizzes_qcount CHECK (question_count >= 1 AND question_count <= 50)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 9. quiz_questions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS quiz_questions (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    quiz_id INT UNSIGNED NOT NULL,
    question_text TEXT NOT NULL,
    option_a TEXT NOT NULL,
    option_b TEXT NOT NULL,
    option_c TEXT NOT NULL,
    option_d TEXT NOT NULL,
    correct_option ENUM('A', 'B', 'C', 'D') NOT NULL,
    explanation TEXT NOT NULL,
    question_order INT UNSIGNED NOT NULL DEFAULT 1,
    PRIMARY KEY (id),
    KEY idx_quiz_questions_quiz (quiz_id, question_order),
    CONSTRAINT fk_quiz_questions_quiz
        FOREIGN KEY (quiz_id) REFERENCES quizzes(id)
        ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 10. quiz_results
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS quiz_results (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    quiz_id INT UNSIGNED NOT NULL,
    score INT UNSIGNED NOT NULL DEFAULT 0,
    total_questions INT UNSIGNED NOT NULL,
    percentage DECIMAL(5,2) NOT NULL DEFAULT 0.00,
    answers_json LONGTEXT NULL,
    time_taken_seconds INT UNSIGNED NOT NULL DEFAULT 0,
    completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_quiz_results_user (user_id, completed_at),
    KEY idx_quiz_results_quiz (quiz_id),
    CONSTRAINT fk_quiz_results_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_quiz_results_quiz
        FOREIGN KEY (quiz_id) REFERENCES quizzes(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT chk_quiz_results_pct CHECK (percentage >= 0.00 AND percentage <= 100.00)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 11. flashcards
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS flashcards (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    deck_name VARCHAR(160) NOT NULL,
    topic VARCHAR(180) NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    is_learned TINYINT(1) NOT NULL DEFAULT 0,
    review_count INT UNSIGNED NOT NULL DEFAULT 0,
    last_reviewed_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_flashcards_user_deck (user_id, deck_name),
    KEY idx_flashcards_subject (subject_id),
    CONSTRAINT fk_flashcards_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_flashcards_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 12. chat_history
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chat_history (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    session_key VARCHAR(64) NOT NULL DEFAULT 'default',
    subject_name VARCHAR(120) NOT NULL DEFAULT 'General',
    role ENUM('user', 'assistant') NOT NULL,
    message LONGTEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_chat_history_user_session (user_id, session_key, created_at),
    KEY idx_chat_history_subject (subject_id),
    CONSTRAINT fk_chat_history_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_chat_history_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 13. learning_progress
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS learning_progress (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    subject_id INT UNSIGNED NULL DEFAULT NULL,
    topic_name VARCHAR(200) NOT NULL,
    status ENUM('not_started', 'in_progress', 'completed') NOT NULL DEFAULT 'not_started',
    study_hours DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    mastery_score DECIMAL(5,2) NOT NULL DEFAULT 0.00,
    last_studied_date DATE NULL DEFAULT NULL,
    completed_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_learning_progress_topic (user_id, subject_id, topic_name),
    KEY idx_learning_progress_user_status (user_id, status),
    CONSTRAINT fk_learning_progress_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_learning_progress_subject
        FOREIGN KEY (subject_id) REFERENCES subjects(id)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_learning_progress_mastery CHECK (mastery_score >= 0.00 AND mastery_score <= 100.00)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 14. notifications
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notifications (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    title VARCHAR(180) NOT NULL,
    message TEXT NOT NULL,
    notif_type ENUM('info', 'success', 'reminder', 'ai_tip') NOT NULL DEFAULT 'info',
    is_read TINYINT(1) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_notifications_user_read (user_id, is_read, created_at),
    CONSTRAINT fk_notifications_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;
