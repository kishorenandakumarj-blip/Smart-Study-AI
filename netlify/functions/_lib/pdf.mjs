/**
 * PDF validation, text extraction (unpdf), and PDF note export (pdf-lib) for Netlify Functions.
 */

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';

export function isAllowedPdfFile(filename, bytes) {
    if (!filename || !String(filename).toLowerCase().endsWith('.pdf')) return false;
    if (!bytes || bytes.length < 5) return false;
    const header = Buffer.from(bytes.slice(0, 5)).toString('ascii');
    return header === '%PDF-';
}

export function sanitizeFilename(name) {
    return String(name || 'document.pdf').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || 'document.pdf';
}

export async function extractPdfTextFromBuffer(uint8Array) {
    const pdf = await getDocumentProxy(new Uint8Array(uint8Array));
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = (Array.isArray(text) ? text : [String(text || '')])
        .map((pageText, idx) => {
            const clean = String(pageText || '').trim();
            return clean ? `--- Page ${idx + 1} ---\n${clean}` : '';
        })
        .filter(Boolean);
    return {
        text: pages.join('\n\n').trim(),
        pageCount: Number(totalPages) || pages.length || 1,
    };
}

function winAnsiSafe(text) {
    const replacements = {
        '\u2018': "'",
        '\u2019': "'",
        '\u201c': '"',
        '\u201d': '"',
        '\u2013': '-',
        '\u2014': '--',
        '\u2022': '*',
        '\u2026': '...',
        '\u00a0': ' ',
        '\u2192': '->',
        '\u2264': '<=',
        '\u2265': '>=',
        '\u2260': '!=',
    };
    let out = String(text || '');
    for (const [k, v] of Object.entries(replacements)) {
        out = out.split(k).join(v);
    }
    return out.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

function wrapText(text, font, fontSize, maxWidth) {
    const words = winAnsiSafe(text).split(/\s+/).filter(Boolean);
    if (!words.length) return [''];
    const lines = [];
    let current = words[0];
    for (let i = 1; i < words.length; i++) {
        const candidate = `${current} ${words[i]}`;
        if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
            current = candidate;
        } else {
            lines.push(current);
            current = words[i];
        }
    }
    lines.push(current);
    return lines;
}

export async function exportNoteToPdfBytes({ title, topic, noteType, content, highlights = [], subjectName = 'General' }) {
    const pdfDoc = await PDFDocument.create();
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const pageW = 595.28; // A4 width
    const pageH = 841.89; // A4 height
    const marginX = 42;
    const maxW = pageW - marginX * 2;
    const bottomMargin = 48;

    let page = pdfDoc.addPage([pageW, pageH]);

    // Header banner
    page.drawRectangle({
        x: 0,
        y: pageH - 78,
        width: pageW,
        height: 78,
        color: rgb(79 / 255, 70 / 255, 229 / 255),
    });
    page.drawText(winAnsiSafe('Smart Study AI - Study Notes'), {
        x: marginX,
        y: pageH - 34,
        size: 16,
        font: fontBold,
        color: rgb(1, 1, 1),
    });
    const meta = `Subject: ${subjectName || 'General'}  |  Topic: ${topic || title}  |  Mode: ${String(noteType || 'detailed').replace(/_/g, ' ')}`;
    page.drawText(winAnsiSafe(meta).slice(0, 95), {
        x: marginX,
        y: pageH - 56,
        size: 9.5,
        font: fontRegular,
        color: rgb(0.92, 0.94, 1),
    });

    let y = pageH - 106;

    const ensureSpace = (needed = 20) => {
        if (y - needed < bottomMargin) {
            page = pdfDoc.addPage([pageW, pageH]);
            y = pageH - 48;
        }
    };

    const drawWrapped = (txt, font, size, color, lineGap = 4) => {
        for (const line of wrapText(txt, font, size, maxW)) {
            ensureSpace(size + lineGap);
            page.drawText(line, { x: marginX, y, size, font, color });
            y -= size + lineGap;
        }
    };

    drawWrapped(title || topic || 'Study Notes', fontBold, 15, rgb(0.12, 0.16, 0.23), 5);
    y -= 6;

    if (Array.isArray(highlights) && highlights.length > 0) {
        ensureSpace(28);
        page.drawText(winAnsiSafe('Key Highlights & Exam Takeaways'), {
            x: marginX,
            y,
            size: 11.5,
            font: fontBold,
            color: rgb(67 / 255, 56 / 255, 202 / 255),
        });
        y -= 18;
        for (const item of highlights) {
            drawWrapped(`* ${String(item).trim()}`, fontRegular, 10, rgb(0.15, 0.2, 0.28), 4);
        }
        y -= 8;
    }

    for (const rawLine of String(content || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            y -= 8;
            continue;
        }
        if (line.startsWith('### ')) {
            y -= 4;
            drawWrapped(line.slice(4), fontBold, 12, rgb(79 / 255, 70 / 255, 229 / 255), 5);
        } else if (line.startsWith('## ') || line.startsWith('# ')) {
            y -= 6;
            drawWrapped(line.replace(/^#+\s*/, ''), fontBold, 13, rgb(55 / 255, 48 / 255, 163 / 255), 5);
        } else {
            const clean = line.replace(/\*\*/g, '').replace(/`/g, '');
            drawWrapped(clean, fontRegular, 10.5, rgb(0.12, 0.16, 0.23), 4.5);
        }
    }

    return pdfDoc.save();
}
