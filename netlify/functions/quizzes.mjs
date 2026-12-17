import { formatShortDate } from './_lib/analytics.mjs';
import { createNotification, getSubjectName, parseSubjectId, requireAuth, upsertTopicProgress } from './_lib/auth.mjs';
import { executeQuery, queryAll, queryOne, withTransaction } from './_lib/db.mjs';
import { GeminiServiceError, generateQuizQuestions } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts } = getRouteParts(req, 'quizzes');

    try {
        if (parts[0] === 'generate' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const subjectId = await parseSubjectId(data.subject_id, uid);
            const subjectName = await getSubjectName(subjectId, uid, String(data.subject_name || 'General').trim());
            const topic = String(data.topic || '').trim().slice(0, 200);
            const difficulty = ['easy', 'medium', 'hard'].includes(data.difficulty) ? data.difficulty : 'medium';
            const parsedCount = Number.parseInt(data.question_count ?? 5, 10);

            if (!Number.isInteger(parsedCount)) return errorResponse('Invalid question count.', 400);
            const numQuestions = Math.min(20, Math.max(3, parsedCount));
            if (!topic) return errorResponse('Please enter a quiz topic.', 400);

            let questions;
            try {
                questions = await generateQuizQuestions(subjectName, topic, difficulty, numQuestions);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }
            if (!questions.length) {
                return errorResponse('Could not generate quiz questions. Please try again.', 500);
            }

            const title = `${topic} (${difficulty.charAt(0).toUpperCase() + difficulty.slice(1)} Quiz)`;
            const quizId = await withTransaction(async (conn) => {
                const [qRes] = await conn.execute(
                    'INSERT INTO quizzes (user_id, subject_id, title, topic, difficulty, question_count) VALUES (?, ?, ?, ?, ?, ?)',
                    [uid, subjectId, title.slice(0, 220), topic, difficulty, questions.length]
                );
                const qid = qRes.insertId;
                for (let idx = 0; idx < questions.length; idx++) {
                    const q = questions[idx];
                    await conn.execute(
                        `INSERT INTO quiz_questions
                         (quiz_id, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, question_order)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [
                            qid,
                            q.question_text,
                            q.option_a,
                            q.option_b,
                            q.option_c,
                            q.option_d,
                            q.correct_option,
                            q.explanation,
                            idx + 1,
                        ]
                    );
                }
                return qid;
            });

            const savedQuestions = await queryAll(
                `SELECT id, question_text, option_a, option_b, option_c, option_d, question_order
                 FROM quiz_questions
                 WHERE quiz_id = ?
                 ORDER BY question_order ASC`,
                [quizId]
            );

            return jsonResponse(
                {
                    quiz: {
                        id: quizId,
                        title,
                        topic,
                        subject_name: subjectName,
                        difficulty,
                        question_count: savedQuestions.length,
                    },
                    questions: savedQuestions,
                },
                201
            );
        }

        if (parts.length === 0 && req.method === 'GET') {
            const rows = await queryAll(
                `SELECT q.id, q.title, q.topic, q.difficulty, q.question_count, q.created_at,
                        COALESCE(s.name, 'General') AS subject_name,
                        (SELECT qr.percentage FROM quiz_results qr WHERE qr.quiz_id = q.id AND qr.user_id = ? ORDER BY qr.completed_at DESC LIMIT 1) AS latest_score,
                        (SELECT COUNT(*) FROM quiz_results qr WHERE qr.quiz_id = q.id AND qr.user_id = ?) AS attempts
                 FROM quizzes q
                 LEFT JOIN subjects s ON s.id = q.subject_id
                 WHERE q.user_id = ?
                 ORDER BY q.created_at DESC`,
                [uid, uid, uid]
            );
            const quizzes = rows.map((r) => ({
                ...r,
                created_at: formatShortDate(r.created_at),
                latest_score: r.latest_score !== null && r.latest_score !== undefined ? Number(Number(r.latest_score).toFixed(1)) : null,
            }));
            return jsonResponse({ quizzes });
        }

        const quizId = Number(parts[0]);
        if (!Number.isInteger(quizId) || quizId <= 0) {
            return errorResponse('Quiz endpoint not found.', 404);
        }

        if (parts.length === 1) {
            const quiz = await queryOne(
                `SELECT q.*, COALESCE(s.name, 'General') AS subject_name
                 FROM quizzes q
                 LEFT JOIN subjects s ON s.id = q.subject_id
                 WHERE q.id = ? AND q.user_id = ?`,
                [quizId, uid]
            );
            if (!quiz) return errorResponse('Quiz not found.', 404);

            if (req.method === 'DELETE') {
                await executeQuery('DELETE FROM quizzes WHERE id = ? AND user_id = ?', [quizId, uid]);
                return jsonResponse({ message: 'Quiz deleted.' });
            }

            if (req.method === 'GET') {
                const questions = await queryAll(
                    `SELECT id, question_text, option_a, option_b, option_c, option_d, question_order
                     FROM quiz_questions
                     WHERE quiz_id = ?
                     ORDER BY question_order ASC`,
                    [quizId]
                );
                return jsonResponse({
                    quiz: { ...quiz, created_at: formatShortDate(quiz.created_at) },
                    questions,
                });
            }
        }

        if (parts.length === 2 && parts[1] === 'submit' && req.method === 'POST') {
            const quiz = await queryOne('SELECT * FROM quizzes WHERE id = ? AND user_id = ?', [quizId, uid]);
            if (!quiz) return errorResponse('Quiz not found.', 404);

            const data = await parseJsonBody(req);
            const submittedAnswers = data.answers || {};
            const timeTaken = Math.max(0, Number.parseInt(data.time_taken_seconds || 0, 10) || 0);

            const questions = await queryAll(
                'SELECT * FROM quiz_questions WHERE quiz_id = ? ORDER BY question_order ASC',
                [quizId]
            );
            if (!questions.length) return errorResponse('Quiz has no questions.', 400);

            let score = 0;
            const review = questions.map((q) => {
                const userChoice = String(submittedAnswers[String(q.id)] || '').trim().toUpperCase();
                const isCorrect = userChoice === q.correct_option;
                if (isCorrect) score++;
                return {
                    question_id: q.id,
                    question_text: q.question_text,
                    option_a: q.option_a,
                    option_b: q.option_b,
                    option_c: q.option_c,
                    option_d: q.option_d,
                    user_option: userChoice || null,
                    correct_option: q.correct_option,
                    is_correct: isCorrect,
                    explanation: q.explanation,
                };
            });

            const total = questions.length;
            const percentage = Number(((score / total) * 100).toFixed(2));
            const resultId = await executeQuery(
                `INSERT INTO quiz_results (user_id, quiz_id, score, total_questions, percentage, answers_json, time_taken_seconds)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [uid, quizId, score, total, percentage, JSON.stringify(submittedAnswers), timeTaken]
            );
            await upsertTopicProgress(uid, quiz.subject_id, quiz.topic, {
                addedHours: Math.max(0.1, Number((timeTaken / 3600).toFixed(2))),
                masteryDelta: percentage >= 70 ? 15 : 5,
                markCompleted: percentage >= 80,
            });
            await createNotification(
                uid,
                'Quiz Completed',
                `You scored ${score}/${total} (${Math.round(percentage)}%) on '${quiz.topic}'.`,
                percentage >= 70 ? 'success' : 'info'
            );

            return jsonResponse({
                result_id: resultId,
                score,
                total_questions: total,
                percentage,
                review,
            });
        }

        return errorResponse('Quiz endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Quiz error: ${err.message}`, 500);
    }
};
