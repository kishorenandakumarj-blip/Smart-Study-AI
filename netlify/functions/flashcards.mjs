import { formatShortDate } from './_lib/analytics.mjs';
import { getSubjectName, parseSubjectId, requireAuth } from './_lib/auth.mjs';
import { executeQuery, queryAll, queryOne, withTransaction } from './_lib/db.mjs';
import { GeminiServiceError, generateFlashcards } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts, searchParams } = getRouteParts(req, 'flashcards');

    try {
        if (parts[0] === 'generate' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const topic = String(data.topic || '').trim().slice(0, 180);
            const subjectId = await parseSubjectId(data.subject_id, uid);
            const subjectName = await getSubjectName(subjectId, uid, String(data.subject_name || 'General').trim());
            const deckName = String(data.deck_name || topic || 'Study Deck').trim().slice(0, 160);
            const parsedCount = Number.parseInt(data.count ?? 8, 10);

            if (!Number.isInteger(parsedCount)) return errorResponse('Invalid flashcard count.', 400);
            const count = Math.min(20, Math.max(3, parsedCount));
            if (!topic) return errorResponse('Please enter a topic for flashcards.', 400);

            let cards;
            try {
                cards = await generateFlashcards(subjectName, topic, count);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }

            const createdIds = await withTransaction(async (conn) => {
                const ids = [];
                for (const c of cards) {
                    const [res] = await conn.execute(
                        `INSERT INTO flashcards (user_id, subject_id, deck_name, topic, question, answer)
                         VALUES (?, ?, ?, ?, ?, ?)`,
                        [uid, subjectId, deckName, topic, c.question, c.answer]
                    );
                    ids.push(res.insertId);
                }
                return ids;
            });

            return jsonResponse(
                {
                    deck_name: deckName,
                    created_count: createdIds.length,
                    message: `Generated ${createdIds.length} flashcards.`,
                },
                201
            );
        }

        if (parts[0] === 'decks' && req.method === 'GET') {
            const rows = await queryAll(
                `SELECT deck_name,
                        MAX(topic) AS topic,
                        MAX(subject_id) AS subject_id,
                        COUNT(*) AS total_cards,
                        SUM(CASE WHEN is_learned = 1 THEN 1 ELSE 0 END) AS learned_cards,
                        MAX(created_at) AS updated_at
                 FROM flashcards
                 WHERE user_id = ?
                 GROUP BY deck_name
                 ORDER BY updated_at DESC`,
                [uid]
            );
            const decks = rows.map((r) => ({
                ...r,
                learned_cards: Number(r.learned_cards || 0),
                updated_at: r.updated_at ? formatShortDate(r.updated_at) : '',
            }));
            return jsonResponse({ decks });
        }

        if (parts[0] === 'deck' && req.method === 'DELETE') {
            const deckName = searchParams.get('deck_name') || '';
            if (!deckName) return errorResponse('deck_name is required.', 400);
            await executeQuery('DELETE FROM flashcards WHERE user_id = ? AND deck_name = ?', [uid, deckName]);
            return jsonResponse({ message: 'Deck deleted.' });
        }

        if (parts.length === 0) {
            if (req.method === 'GET') {
                const deck = searchParams.get('deck_name');
                const learned = searchParams.get('learned');
                const clauses = ['f.user_id = ?'];
                const params = [uid];
                if (deck) {
                    clauses.push('f.deck_name = ?');
                    params.push(deck);
                }
                if (learned === '0' || learned === '1') {
                    clauses.push('f.is_learned = ?');
                    params.push(Number(learned));
                }

                const rows = await queryAll(
                    `SELECT f.id, f.subject_id, COALESCE(s.name, 'General') AS subject_name,
                            f.deck_name, f.topic, f.question, f.answer, f.is_learned, f.review_count
                     FROM flashcards f
                     LEFT JOIN subjects s ON s.id = f.subject_id
                     WHERE ${clauses.join(' AND ')}
                     ORDER BY f.id ASC`,
                    params
                );
                return jsonResponse({
                    flashcards: rows.map((r) => ({ ...r, is_learned: Boolean(r.is_learned) })),
                });
            }

            if (req.method === 'POST') {
                const data = await parseJsonBody(req);
                const deckName = String(data.deck_name || 'Custom Deck').trim().slice(0, 160);
                const topic = String(data.topic || deckName).trim().slice(0, 180);
                const question = String(data.question || '').trim();
                const answer = String(data.answer || '').trim();
                const subjectId = await parseSubjectId(data.subject_id, uid);
                if (!question || !answer) return errorResponse('Both question and answer are required.', 400);

                const id = await executeQuery(
                    `INSERT INTO flashcards (user_id, subject_id, deck_name, topic, question, answer)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [uid, subjectId, deckName, topic, question, answer]
                );
                return jsonResponse({ id, message: 'Flashcard created.' }, 201);
            }
        }

        if (parts.length === 1) {
            const cardId = Number(parts[0]);
            if (!Number.isInteger(cardId) || cardId <= 0) return errorResponse('Invalid flashcard ID.', 400);

            if (req.method === 'DELETE') {
                await executeQuery('DELETE FROM flashcards WHERE id = ? AND user_id = ?', [cardId, uid]);
                return jsonResponse({ message: 'Flashcard deleted.' });
            }

            if (req.method === 'PUT') {
                const existing = await queryOne('SELECT * FROM flashcards WHERE id = ? AND user_id = ?', [cardId, uid]);
                if (!existing) return errorResponse('Flashcard not found.', 404);

                const data = await parseJsonBody(req);
                const question = String(data.question || existing.question).trim();
                const answer = String(data.answer || existing.answer).trim();
                const isLearned = 'is_learned' in data ? (data.is_learned ? 1 : 0) : existing.is_learned;
                const incrementReview = Boolean(data.reviewed) || 'is_learned' in data;
                const reviewCount = Number(existing.review_count || 0) + (incrementReview ? 1 : 0);

                await executeQuery(
                    `UPDATE flashcards
                     SET question = ?, answer = ?, is_learned = ?, review_count = ?,
                         last_reviewed_at = CASE WHEN ? THEN NOW() ELSE last_reviewed_at END
                     WHERE id = ? AND user_id = ?`,
                    [question, answer, isLearned, reviewCount, incrementReview ? 1 : 0, cardId, uid]
                );
                return jsonResponse({
                    message: 'Flashcard updated.',
                    is_learned: Boolean(isLearned),
                    review_count: reviewCount,
                });
            }
        }

        return errorResponse('Flashcards endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Flashcards error: ${err.message}`, 500);
    }
};
