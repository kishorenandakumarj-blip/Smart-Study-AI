/**
 * Environment variable helper compatible with Netlify Functions runtime and Node.js local tests.
 */

export function getEnv(key, fallback = '') {
    if (typeof Netlify !== 'undefined' && Netlify.env && typeof Netlify.env.get === 'function') {
        const val = Netlify.env.get(key);
        if (val !== undefined && val !== null) return String(val).trim();
    }
    const val = process.env[key];
    return val !== undefined && val !== null ? String(val).trim() : fallback;
}
