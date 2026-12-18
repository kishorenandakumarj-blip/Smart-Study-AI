/**
 * HTTP request/response helpers for Netlify Functions.
 */

export function jsonResponse(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store, no-cache, must-revalidate',
            'Pragma': 'no-cache',
            'Vary': 'Cookie, Authorization',
            ...extraHeaders,
        },
    });
}

export function errorResponse(message, status = 400, extraHeaders = {}) {
    return jsonResponse({ error: message }, status, extraHeaders);
}

export async function parseJsonBody(req) {
    try {
        const text = await req.text();
        if (!text || !text.trim()) return {};
        return JSON.parse(text);
    } catch {
        return {};
    }
}

/**
 * Extract sub-path segments after /.netlify/functions/<fnName> or /api/<fnName>.
 */
export function getRouteParts(req, fnName) {
    const url = new URL(req.url);
    const prefixes = [`/.netlify/functions/${fnName}`, `/api/${fnName}`];
    let rest = url.pathname;
    for (const prefix of prefixes) {
        if (rest === prefix || rest.startsWith(`${prefix}/`)) {
            rest = rest.slice(prefix.length);
            break;
        }
    }
    const parts = rest.split('/').filter(Boolean);
    return { parts, searchParams: url.searchParams, url };
}
