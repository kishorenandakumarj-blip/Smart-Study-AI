import crypto from 'node:crypto';
import { formatDateTime } from './_lib/analytics.mjs';
import { parseSubjectId, requireAuth } from './_lib/auth.mjs';
import { executeQuery, queryAll, queryOne } from './_lib/db.mjs';
import { GeminiServiceError, analyzePdfText } from './_lib/gemini.mjs';
import { errorResponse, getRouteParts, jsonResponse, parseJsonBody } from './_lib/http.mjs';
import { extractPdfTextFromBuffer, isAllowedPdfFile, sanitizeFilename } from './_lib/pdf.mjs';

const MAX_NETLIFY_PDF_BYTES = Math.floor(4.5 * 1024 * 1024);

function safeJsonArray(raw) {
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts } = getRouteParts(req, 'pdf');

    try {
        if (parts[0] === 'documents' && req.method === 'GET') {
            const rows = await queryAll(
                `SELECT d.id, d.original_filename, d.file_size_bytes, d.page_count,
                        d.summary, d.important_topics_json, d.revision_questions_json,
                        d.created_at, COALESCE(s.name, 'General') AS subject_name
                 FROM uploaded_documents d
                 LEFT JOIN subjects s ON s.id = d.subject_id
                 WHERE d.user_id = ?
                 ORDER BY d.created_at DESC`,
                [uid]
            );
            const documents = rows.map((r) => ({
                id: r.id,
                original_filename: r.original_filename,
                file_size_bytes: r.file_size_bytes,
                page_count: r.page_count,
                summary: r.summary,
                subject_name: r.subject_name,
                created_at: formatDateTime(r.created_at),
                important_topics: safeJsonArray(r.important_topics_json),
                revision_questions: safeJsonArray(r.revision_questions_json),
            }));
            return jsonResponse({ documents });
        }

        if (parts[0] === 'upload' && req.method === 'POST') {
            let formData;
            try {
                formData = await req.formData();
            } catch {
                return errorResponse('Invalid multipart upload payload.', 400);
            }

            const fileObj = formData.get('file');
            if (!fileObj || typeof fileObj === 'string' || !fileObj.name) {
                return errorResponse('Please select a PDF file.', 400);
            }

            const bytes = new Uint8Array(await fileObj.arrayBuffer());
            if (bytes.byteLength > MAX_NETLIFY_PDF_BYTES) {
                return errorResponse(
                    'PDF exceeds Netlify serverless 4.5 MB upload limit. Please upload a smaller PDF.',
                    413
                );
            }
            if (!isAllowedPdfFile(fileObj.name, bytes)) {
                return errorResponse('Invalid file format. Only valid PDF files are accepted.', 400);
            }

            const subjectId = await parseSubjectId(formData.get('subject_id'), uid);
            const originalName = sanitizeFilename(fileObj.name);
            const storedName = `${crypto.randomBytes(16).toString('hex')}_${originalName}`;
            const fileSize = bytes.byteLength;

            let extractedText = '';
            let pageCount = 0;
            try {
                const extracted = await extractPdfTextFromBuffer(bytes);
                extractedText = extracted.text;
                pageCount = extracted.pageCount;
            } catch (err) {
                return errorResponse(`Failed to read PDF: ${err.message}`, 400);
            }

            if (!extractedText) {
                extractedText =
                    '[No selectable text could be extracted from this PDF. It may be a scanned image PDF.]';
            }

            const docId = await executeQuery(
                `INSERT INTO uploaded_documents
                 (user_id, subject_id, original_filename, stored_filename, file_path, file_size_bytes, page_count, extracted_text)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [uid, subjectId, originalName, storedName, `netlify-memory/${uid}/${storedName}`, fileSize, pageCount, extractedText]
            );

            return jsonResponse(
                {
                    id: docId,
                    original_filename: originalName,
                    page_count: pageCount,
                    file_size_bytes: fileSize,
                    extracted_preview: extractedText.slice(0, 1200),
                    message: 'PDF uploaded and text extracted successfully.',
                },
                201
            );
        }

        const docId = Number(parts[0]);
        if (!Number.isInteger(docId) || docId <= 0) {
            return errorResponse('PDF endpoint not found.', 404);
        }

        if (parts.length === 1) {
            const doc = await queryOne(
                `SELECT d.*, COALESCE(s.name, 'General') AS subject_name
                 FROM uploaded_documents d
                 LEFT JOIN subjects s ON s.id = d.subject_id
                 WHERE d.id = ? AND d.user_id = ?`,
                [docId, uid]
            );
            if (!doc) return errorResponse('Document not found.', 404);

            if (req.method === 'DELETE') {
                await executeQuery('DELETE FROM uploaded_documents WHERE id = ? AND user_id = ?', [docId, uid]);
                return jsonResponse({ message: 'Document deleted.' });
            }

            if (req.method === 'GET') {
                return jsonResponse({
                    document: {
                        id: doc.id,
                        original_filename: doc.original_filename,
                        subject_id: doc.subject_id,
                        subject_name: doc.subject_name,
                        page_count: doc.page_count,
                        file_size_bytes: doc.file_size_bytes,
                        extracted_preview: String(doc.extracted_text || '').slice(0, 2500),
                        summary: doc.summary,
                        important_topics: safeJsonArray(doc.important_topics_json),
                        revision_questions: safeJsonArray(doc.revision_questions_json),
                        created_at: formatDateTime(doc.created_at),
                    },
                });
            }
        }

        if (parts.length === 2 && parts[1] === 'analyze' && req.method === 'POST') {
            const doc = await queryOne('SELECT * FROM uploaded_documents WHERE id = ? AND user_id = ?', [docId, uid]);
            if (!doc) return errorResponse('Document not found.', 404);

            const data = await parseJsonBody(req);
            const action = data.action;
            if (!['summarize', 'topics', 'notes', 'revision_questions'].includes(action)) {
                return errorResponse('Invalid analysis action.', 400);
            }

            let result;
            try {
                result = await analyzePdfText(doc.extracted_text || '', action);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }

            if (action === 'summarize') {
                await executeQuery(
                    'UPDATE uploaded_documents SET summary = ?, important_topics_json = ? WHERE id = ? AND user_id = ?',
                    [result.summary, JSON.stringify(result.important_topics), docId, uid]
                );
            } else if (action === 'topics') {
                await executeQuery(
                    'UPDATE uploaded_documents SET important_topics_json = ? WHERE id = ? AND user_id = ?',
                    [JSON.stringify(result.important_topics), docId, uid]
                );
            } else if (action === 'revision_questions') {
                await executeQuery(
                    'UPDATE uploaded_documents SET revision_questions_json = ? WHERE id = ? AND user_id = ?',
                    [JSON.stringify(result.revision_questions), docId, uid]
                );
            } else if (action === 'notes') {
                const noteId = await executeQuery(
                    `INSERT INTO notes (user_id, subject_id, title, topic, note_type, content, highlights_json, source_type)
                     VALUES (?, ?, ?, ?, 'detailed', ?, ?, 'pdf')`,
                    [
                        uid,
                        doc.subject_id,
                        result.title.slice(0, 220),
                        String(doc.original_filename || 'PDF').slice(0, 200),
                        result.content,
                        JSON.stringify(result.highlights),
                    ]
                );
                result.saved_note_id = noteId;
            }

            return jsonResponse(result);
        }

        if (parts.length === 2 && parts[1] === 'ask' && req.method === 'POST') {
            const doc = await queryOne(
                'SELECT extracted_text, original_filename FROM uploaded_documents WHERE id = ? AND user_id = ?',
                [docId, uid]
            );
            if (!doc) return errorResponse('Document not found.', 404);

            const data = await parseJsonBody(req);
            const question = String(data.question || '').trim();
            if (!question) return errorResponse('Please enter a question about the PDF.', 400);

            try {
                const res = await analyzePdfText(doc.extracted_text || '', 'qa', question);
                return jsonResponse(res);
            } catch (err) {
                if (err instanceof GeminiServiceError) return errorResponse(err.message, 503);
                throw err;
            }
        }

        return errorResponse('PDF endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`PDF error: ${err.message}`, 500);
    }
};
