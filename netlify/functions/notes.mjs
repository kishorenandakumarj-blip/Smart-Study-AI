import { formatShortDate } from './_lib/analytics.mjs';
import { getSubjectName, parseSubjectId, requireAuth, upsertTopicProgress } from './_lib/auth.mjs';
import { executeQuery, queryAll, queryOne } from './_lib/db.mjs';
import { GeminiServiceError, generateNotes, summarizeText } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';
import { exportNoteToPdfBytes } from './_lib/pdf.mjs';

const NOTE_FORMATS = new Set(['detailed', 'short', 'bullet', 'exam']);
const SUMMARY_FORMATS = new Set(['summary_short', 'summary_detailed', 'summary_key_points', 'summary_exam']);
const ALL_NOTE_TYPES = new Set([...NOTE_FORMATS, ...SUMMARY_FORMATS]);

function safeJsonArray(raw) {
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function pdfDownloadResponse(pdfBytes, title) {
    const safeName =
        String(title || 'study_notes')
            .replace(/[^A-Za-z0-9\-_ ]/g, '_')
            .slice(0, 60)
            .trim() || 'study_notes';
    return new Response(pdfBytes, {
        status: 200,
        headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="${safeName}.pdf"`,
            'Cache-Control': 'no-store',
        },
    });
}

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts, searchParams } = getRouteParts(req, 'notes');

    try {
        if (parts[0] === 'generate' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const topic = String(data.topic || '').trim().slice(0, 200);
            const subjectId = await parseSubjectId(data.subject_id, uid);
            const fallbackSubject = String(data.subject_name || 'General').trim();
            const subjectName = await getSubjectName(subjectId, uid, fallbackSubject);
            const noteType = NOTE_FORMATS.has(data.note_type) ? data.note_type : 'detailed';
            const autoSave = data.auto_save !== undefined ? Boolean(data.auto_save) : true;

            if (!topic) return errorResponse('Please enter a topic to generate notes.', 400);

            let result;
            try {
                result = await generateNotes(topic, subjectName, noteType);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }

            let noteId = null;
            if (autoSave) {
                noteId = await executeQuery(
                    `INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 'topic')`,
                    [
                        uid,
                        subjectId,
                        result.title.slice(0, 220),
                        topic,
                        noteType,
                        result.content,
                        JSON.stringify(result.highlights),
                    ]
                );
                await upsertTopicProgress(uid, subjectId, topic, { addedHours: 0.25, masteryDelta: 8 });
            }

            return jsonResponse({
                id: noteId,
                title: result.title,
                topic,
                note_type: noteType,
                subject_name: subjectName,
                content: result.content,
                highlights: result.highlights,
            });
        }

        if (parts[0] === 'summarize' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const text = String(data.text || '').trim();
            const mode = SUMMARY_FORMATS.has(data.mode) ? data.mode : 'summary_short';
            const subjectId = await parseSubjectId(data.subject_id, uid);
            const autoSave = data.auto_save !== undefined ? Boolean(data.auto_save) : true;

            if (text.length < 40) {
                return errorResponse('Please enter at least 40 characters of text to summarize.', 400);
            }

            let result;
            try {
                result = await summarizeText(text, mode);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }

            let noteId = null;
            if (autoSave) {
                noteId = await executeQuery(
                    `INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 'text')`,
                    [
                        uid,
                        subjectId,
                        result.title.slice(0, 220),
                        result.title.slice(0, 200),
                        mode,
                        result.summary,
                        JSON.stringify(result.highlights),
                    ]
                );
            }

            return jsonResponse({
                id: noteId,
                title: result.title,
                note_type: mode,
                content: result.summary,
                highlights: result.highlights,
            });
        }

        if (parts[0] === 'export-pdf' && req.method === 'POST') {
            const data = await parseJsonBody(req);
            const title = String(data.title || 'Smart Study Notes').trim();
            const topic = String(data.topic || title).trim();
            const noteType = String(data.note_type || 'detailed').trim();
            const content = String(data.content || '').trim();
            const highlights = Array.isArray(data.highlights) ? data.highlights : [];
            const subjectName = String(data.subject_name || 'General').trim();

            if (!content) return errorResponse('No note content to export.', 400);
            const pdfBytes = await exportNoteToPdfBytes({ title, topic, noteType, content, highlights, subjectName });
            return pdfDownloadResponse(pdfBytes, title);
        }

        if (parts.length === 2 && parts[1] === 'export-pdf' && req.method === 'GET') {
            const noteId = Number(parts[0]);
            if (!Number.isInteger(noteId) || noteId <= 0) return errorResponse('Invalid note ID.', 400);
            const note = await queryOne(
                `SELECT n.*, COALESCE(s.name, 'General') AS subject_name
                 FROM notes n
                 LEFT JOIN subjects s ON s.id = n.subject_id
                 WHERE n.id = ? AND n.user_id = ?`,
                [noteId, uid]
            );
            if (!note) return errorResponse('Note not found.', 404);
            const highlights = safeJsonArray(note.highlights_json);
            const pdfBytes = await exportNoteToPdfBytes({
                title: note.title,
                topic: note.topic,
                noteType: note.note_type,
                content: note.content,
                highlights,
                subjectName: note.subject_name,
            });
            return pdfDownloadResponse(pdfBytes, note.title);
        }

        if (parts.length === 0) {
            if (req.method === 'GET') {
                const kind = searchParams.get('kind') || 'all';
                let whereExtra = '';
                if (kind === 'notes') {
                    whereExtra = "AND n.note_type IN ('detailed', 'short', 'bullet', 'exam')";
                } else if (kind === 'summaries') {
                    whereExtra = "AND n.note_type LIKE 'summary_%'";
                }

                const rows = await queryAll(
                    `SELECT n.id, n.subject_id, COALESCE(s.name, 'General') AS subject_name,
                            n.title, n.topic, n.note_type, n.content, n.highlights_json, n.source_type,
                            n.created_at, n.updated_at
                     FROM notes n
                     LEFT JOIN subjects s ON s.id = n.subject_id
                     WHERE n.user_id = ? ${whereExtra}
                     ORDER BY n.updated_at DESC`,
                    [uid]
                );
                const notes = rows.map((r) => ({
                    id: r.id,
                    subject_id: r.subject_id,
                    subject_name: r.subject_name,
                    title: r.title,
                    topic: r.topic,
                    note_type: r.note_type,
                    content: r.content,
                    highlights: safeJsonArray(r.highlights_json),
                    source_type: r.source_type,
                    created_at: formatShortDate(r.created_at),
                    updated_at: formatShortDate(r.updated_at),
                }));
                return jsonResponse({ notes });
            }

            if (req.method === 'POST') {
                const data = await parseJsonBody(req);
                const title = String(data.title || '').trim().slice(0, 220);
                const topic = String(data.topic || title || 'Study Note').trim().slice(0, 200);
                const content = String(data.content || '').trim();
                const noteType = ALL_NOTE_TYPES.has(data.note_type) ? data.note_type : 'detailed';
                const subjectId = await parseSubjectId(data.subject_id, uid);
                const highlights = Array.isArray(data.highlights) ? data.highlights : [];
                const sourceType = ['topic', 'text', 'pdf'].includes(data.source_type) ? data.source_type : 'topic';

                if (!title || !content) return errorResponse('Title and content are required.', 400);

                const id = await executeQuery(
                    `INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [uid, subjectId, title, topic, noteType, content, JSON.stringify(highlights), sourceType]
                );
                return jsonResponse({ id, message: 'Saved to MySQL.' }, 201);
            }
        }

        if (parts.length === 1) {
            const noteId = Number(parts[0]);
            if (!Number.isInteger(noteId) || noteId <= 0) return errorResponse('Invalid note ID.', 400);

            if (req.method === 'DELETE') {
                await executeQuery('DELETE FROM notes WHERE id = ? AND user_id = ?', [noteId, uid]);
                return jsonResponse({ message: 'Note deleted.' });
            }

            if (req.method === 'PUT') {
                const data = await parseJsonBody(req);
                const title = String(data.title || '').trim().slice(0, 220);
                const topic = String(data.topic || title).trim().slice(0, 200);
                const content = String(data.content || '').trim();
                const subjectId = await parseSubjectId(data.subject_id, uid);

                if (!title || !content) return errorResponse('Title and content cannot be empty.', 400);

                await executeQuery(
                    'UPDATE notes SET title = ?, topic = ?, content = ?, subject_id = ? WHERE id = ? AND user_id = ?',
                    [title, topic, content, subjectId, noteId, uid]
                );
                return jsonResponse({ message: 'Note updated.' });
            }
        }

        return errorResponse('Notes endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Notes error: ${err.message}`, 500);
    }
};
