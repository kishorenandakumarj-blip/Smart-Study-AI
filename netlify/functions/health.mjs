import { testDbConnection } from './_lib/db.mjs';
import { isGeminiConfigured } from './_lib/gemini.mjs';
import { jsonResponse } from './_lib/http.mjs';

export default async (req) => {
    if (req.method !== 'GET') {
        return jsonResponse({ error: 'Method not allowed.' }, 405);
    }
    const db = await testDbConnection();
    return jsonResponse(
        {
            status: db.connected ? 'ok' : 'degraded',
            database: db,
            gemini_configured: isGeminiConfigured(),
        },
        db.connected ? 200 : 503
    );
};
