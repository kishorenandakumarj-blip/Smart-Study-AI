/**
 * Smart Study AI - Standalone Frontend Development Server
 * Serves pure HTML5, CSS3, and Vanilla JS on http://localhost:3000
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;

const ROUTE_MAP = {
    '/': 'index.html',
    '/login': 'login.html',
    '/register': 'register.html',
    '/dashboard': 'dashboard.html',
    '/chatbot': 'chatbot.html',
    '/notes': 'notes.html',
    '/summarizer': 'notes.html',
    '/pdf-analyzer': 'pdf_analyzer.html',
    '/quiz': 'quiz.html',
    '/flashcards': 'flashcards.html',
    '/study-planner': 'study_planner.html',
    '/progress': 'progress.html',
    '/library': 'library.html',
};

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
};

const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host}`);
    let pathname = decodeURIComponent(reqUrl.pathname);
    if (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
    }

    if (ROUTE_MAP[pathname]) {
        pathname = '/' + ROUTE_MAP[pathname];
    }

    const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(ROOT_DIR, safePath);

    if (!filePath.startsWith(ROOT_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`Smart Study AI Frontend running at http://localhost:${PORT}`);
    console.log('Make sure the Flask backend is running at http://localhost:5000');
});
