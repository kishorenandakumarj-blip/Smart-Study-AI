/**
 * Generates static/js/env.js during Vercel build from environment variables.
 * Set BACKEND_API_URL in Vercel Project Settings -> Environment Variables.
 */

const fs = require('fs');
const path = require('path');

const rawUrl = process.env.BACKEND_API_URL || process.env.API_URL || '';
const cleanUrl = rawUrl.trim().replace(/\/+$/, '');

const targetPath = path.join(__dirname, '..', 'static', 'js', 'env.js');
const content = `window.__SMART_STUDY_ENV__ = ${JSON.stringify({ API_BASE_URL: cleanUrl })};\n`;

fs.writeFileSync(targetPath, content, 'utf8');
console.log(`Generated static/js/env.js (API_BASE_URL=${cleanUrl || '(auto)'})`);
