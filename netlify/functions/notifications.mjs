import { formatDateTime } from './_lib/analytics.mjs';
import { requireAuth } from './_lib/auth.mjs';
import { executeQuery, queryAll } from './_lib/db.mjs';
import { errorResponse, getRouteParts, jsonResponse } from './_lib/http.mjs';

export default async (req) => {
    const auth = await requireAuth(req);
    if (auth.error) return auth.error;
    const uid = auth.userId;
    const { parts } = getRouteParts(req, 'notifications');
    const action = parts[0] || '';

    try {
        if (!action && req.method === 'GET') {
            const rows = await queryAll(
                `SELECT id, title, message, notif_type, is_read, created_at
                 FROM notifications
                 WHERE user_id = ?
                 ORDER BY created_at DESC
                 LIMIT 15`,
                [uid]
            );
            const notifications = rows.map((r) => ({
                ...r,
                is_read: Boolean(r.is_read),
                created_at: formatDateTime(r.created_at),
            }));
            const unreadCount = notifications.filter((n) => !n.is_read).length;
            return jsonResponse({ notifications, unread_count: unreadCount });
        }

        if (action === 'read-all' && req.method === 'POST') {
            await executeQuery('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [uid]);
            return jsonResponse({ message: 'All notifications marked as read.' });
        }

        return errorResponse('Notifications endpoint not found.', 404);
    } catch (err) {
        return errorResponse(`Notifications error: ${err.message}`, 500);
    }
};
