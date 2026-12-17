import { formatShortDate } from './_lib/analytics.mjs';
import { requireAuth } from './_lib/auth.mjs';
import { queryAll } from './_lib/db.mjs';
import { errorResponse, jsonResponse } from './_lib/http.mjs';

function safeJsonArray(raw) {
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export default async (req) => {
    if (req.method !== 'GET') return errorResponse('Method not allowed.', 405);
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;

    try {
        const url = new URL(req.url);
        const search = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const resourceType = url.searchParams.get('type') || 'all';
        const subjectId = url.searchParams.get('subject_id');

        let items = [];

        if (resourceType === 'all' || resourceType === 'notes' || resourceType === 'summaries') {
            const noteRows = await queryAll(
                `SELECT n.id, n.subject_id, COALESCE(s.name, 'General') AS subject_name,
                        n.title, n.topic, n.note_type, n.content, n.highlights_json, n.created_at
                 FROM notes n
                 LEFT JOIN subjects s ON s.id = n.subject_id
                 WHERE n.user_id = ?
                 ORDER BY n.updated_at DESC`,
                [uid]
            );
            for (const r of noteRows) {
                const isSummary = String(r.note_type || '').startsWith('summary_');
                const rType = isSummary ? 'summaries' : 'notes';
                if (resourceType !== 'all' && resourceType !== rType) continue;
                items.push({
                    id: r.id,
                    resource_type: rType,
                    subtype: String(r.note_type || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
                    title: r.title,
                    topic: r.topic,
                    subject_id: r.subject_id,
                    subject_name: r.subject_name,
                    preview: String(r.content || '').slice(0, 220),
                    content: r.content,
                    highlights: safeJsonArray(r.highlights_json),
                    created_at: formatShortDate(r.created_at),
                });
            }
        }

        if (resourceType === 'all' || resourceType === 'quizzes') {
            const quizRows = await queryAll(
                `SELECT q.id, q.subject_id, COALESCE(s.name, 'General') AS subject_name,
                        q.title, q.topic, q.difficulty, q.question_count, q.created_at
                 FROM quizzes q
                 LEFT JOIN subjects s ON s.id = q.subject_id
                 WHERE q.user_id = ?
                 ORDER BY q.created_at DESC`,
                [uid]
            );
            for (const q of quizRows) {
                const diff = String(q.difficulty || 'medium');
                items.push({
                    id: q.id,
                    resource_type: 'quizzes',
                    subtype: `${diff.charAt(0).toUpperCase() + diff.slice(1)} (${q.question_count} Qs)`,
                    title: q.title,
                    topic: q.topic,
                    subject_id: q.subject_id,
                    subject_name: q.subject_name,
                    preview: `Interactive MCQ quiz on ${q.topic}`,
                    created_at: formatShortDate(q.created_at),
                });
            }
        }

        if (resourceType === 'all' || resourceType === 'flashcards') {
            const deckRows = await queryAll(
                `SELECT MAX(f.id) AS id, MAX(f.subject_id) AS subject_id,
                        COALESCE(MAX(s.name), 'General') AS subject_name,
                        f.deck_name, MAX(f.topic) AS topic,
                        COUNT(*) AS card_count,
                        SUM(CASE WHEN f.is_learned = 1 THEN 1 ELSE 0 END) AS learned_count,
                        MAX(f.created_at) AS created_at
                 FROM flashcards f
                 LEFT JOIN subjects s ON s.id = f.subject_id
                 WHERE f.user_id = ?
                 GROUP BY f.deck_name
                 ORDER BY created_at DESC`,
                [uid]
            );
            for (const d of deckRows) {
                items.push({
                    id: d.id,
                    deck_name: d.deck_name,
                    resource_type: 'flashcards',
                    subtype: `${Number(d.learned_count || 0)}/${d.card_count} Learned`,
                    title: d.deck_name,
                    topic: d.topic,
                    subject_id: d.subject_id,
                    subject_name: d.subject_name,
                    preview: `Flashcard deck covering ${d.topic}`,
                    created_at: formatShortDate(d.created_at),
                });
            }
        }

        if (subjectId && subjectId !== 'all') {
            const sidInt = Number.parseInt(subjectId, 10);
            if (!Number.isNaN(sidInt)) {
                items = items.filter((i) => i.subject_id === sidInt);
            }
        }

        if (search) {
            items = items.filter(
                (i) =>
                    String(i.title || '').toLowerCase().includes(search) ||
                    String(i.topic || '').toLowerCase().includes(search) ||
                    String(i.subject_name || '').toLowerCase().includes(search) ||
                    String(i.preview || '').toLowerCase().includes(search)
            );
        }

        return jsonResponse({ items });
    } catch (err) {
        return errorResponse(`Library error: ${err.message}`, 500);
    }
};
