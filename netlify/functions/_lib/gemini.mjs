/**
 * Google Gemini AI integration for Netlify Functions using @google/genai.
 */

import { GoogleGenAI } from '@google/genai';
import { getEnv } from './env.mjs';

export class GeminiServiceError extends Error {
    constructor(message) {
        super(message);
        this.name = 'GeminiServiceError';
    }
}

const modelCooldownUntil = new Map();
let cachedClient = null;
let cachedApiKey = null;

export function isGeminiConfigured() {
    const key = getEnv('GEMINI_API_KEY');
    return Boolean(key && key !== 'your_gemini_api_key_here');
}

function getClient() {
    const key = getEnv('GEMINI_API_KEY');
    if (!key || key === 'your_gemini_api_key_here') {
        throw new GeminiServiceError(
            'GEMINI_API_KEY is not configured. Add your Google Gemini API key in Netlify environment variables.'
        );
    }
    if (!cachedClient || cachedApiKey !== key) {
        cachedClient = new GoogleGenAI({ apiKey: key });
        cachedApiKey = key;
    }
    return cachedClient;
}

function isTransientCapacityError(err) {
    const msg = String(err?.message || err || '');
    return ['429', '503', 'rate limit', 'Rate limit', 'service_unavailable', 'high demand', 'timed out', 'Timeout', 'abort']
        .some((code) => msg.includes(code));
}

async function withTimeout(promise, ms) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function callGeminiModel(modelName, prompt, systemInstruction, jsonMode, timeoutMs) {
    const ai = getClient();
    const thinkingLevel = modelName.includes('lite') && jsonMode ? 'minimal' : 'low';
    const maxOutputTokens = jsonMode ? 2048 : 1536;
    const temperature = jsonMode ? 0.4 : 0.65;

    // Prefer Interactions API when available; fall back to generateContent if unsupported for a model/payload
    if (ai.interactions && typeof ai.interactions.create === 'function') {
        const params = {
            model: modelName,
            input: prompt,
            generation_config: {
                temperature,
                thinking_level: thinkingLevel,
                max_output_tokens: maxOutputTokens,
            },
        };
        if (systemInstruction) params.system_instruction = systemInstruction;

        const interaction = await withTimeout(ai.interactions.create(params), timeoutMs);
        if (interaction?.status === 'failed' || (Array.isArray(interaction?.errors) && interaction.errors.length)) {
            const details = (interaction.errors || []).map((e) => e?.message || String(e)).join('; ') || 'Interaction failed.';
            throw new GeminiServiceError(`Gemini Interactions API error: ${details}`);
        }
        const text = String(interaction?.output_text || '').trim();
        if (!text) throw new GeminiServiceError('Gemini returned an empty response. Please try again.');
        return text;
    }

    const res = await withTimeout(
        ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
                temperature,
                maxOutputTokens,
                ...(systemInstruction ? { systemInstruction } : {}),
            },
        }),
        timeoutMs
    );
    const text = String(res?.text || '').trim();
    if (!text) throw new GeminiServiceError('Gemini returned an empty response. Please try again.');
    return text;
}

async function generateText(prompt, systemInstruction = '', jsonMode = false) {
    let finalSystem = String(systemInstruction || '').trim();
    if (jsonMode) {
        const jsonRule =
            'Respond ONLY with valid raw JSON matching the requested schema. Do not include markdown fences or extra commentary.';
        finalSystem = `${finalSystem} ${jsonRule}`.trim();
    }

    const primary = getEnv('GEMINI_MODEL', 'gemini-3.8-flash');
    const fallback = getEnv('GEMINI_FALLBACK_MODEL', 'gemini-3.1-flash-lite');
    const allCandidates = [...new Set([primary, fallback, 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'].filter(Boolean))];

    const now = Date.now();
    let candidates = allCandidates.filter((m) => (modelCooldownUntil.get(m) || 0) <= now);
    if (!candidates.length) candidates = allCandidates;

    let lastErr = null;
    for (let idx = 0; idx < candidates.length; idx++) {
        const modelName = candidates[idx];
        const hasFallback = idx < candidates.length - 1;
        const timeoutMs = hasFallback && modelName === primary ? 10000 : 25000;
        try {
            return await callGeminiModel(modelName, prompt, finalSystem, jsonMode, timeoutMs);
        } catch (err) {
            if (err instanceof GeminiServiceError) throw err;
            lastErr = err;
            if (isTransientCapacityError(err)) {
                const msg = String(err?.message || err || '');
                const cooldownMs = msg.includes('429') || msg.toLowerCase().includes('timed out') ? 300000 : 90000;
                modelCooldownUntil.set(modelName, Date.now() + cooldownMs);
                if (hasFallback) continue;
            }
            throw new GeminiServiceError(`Gemini API request failed: ${err?.message || err}`);
        }
    }

    throw new GeminiServiceError(`Gemini API request failed: ${lastErr?.message || lastErr}`);
}

function parseJsonResponse(rawText) {
    let cleaned = String(rawText || '').trim();
    if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```(?:json)?\s*\r?\n?/, '').replace(/\r?\n?```\s*$/, '').trim();
    }
    try {
        return JSON.parse(cleaned);
    } catch {
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start !== -1 && end > start) {
            try {
                return JSON.parse(cleaned.slice(start, end + 1));
            } catch {
                // fall through
            }
        }
        throw new GeminiServiceError('Gemini returned malformed JSON. Please try again.');
    }
}

export async function chatTutor(history, userMessage, subject = 'General', mode = 'explain') {
    const modeInstructions = {
        explain: 'Provide a clear, structured, and thorough academic explanation.',
        step_by_step: 'Solve the problem step-by-step, showing every intermediate reasoning step clearly.',
        examples: 'Explain the concept using concrete, intuitive real-world and academic examples.',
        simplify: 'Explain this difficult concept simply as if teaching a beginner, using analogies and key takeaways.',
    };
    const selectedStyle = modeInstructions[mode] || modeInstructions.explain;
    const systemInstruction = `You are Smart Study AI, an expert academic tutor specializing in ${subject}. ${selectedStyle} Use clean Markdown headings, bullet points, and clear formatting.`;

    const historyLines = (history || [])
        .slice(-10)
        .map((item) => `${item.role === 'user' ? 'Student' : 'Tutor'}: ${item.message}`);
    const historyBlock = historyLines.join('\n') || '(New conversation)';

    const prompt = `Subject: ${subject}\n\nRecent conversation:\n${historyBlock}\n\nStudent's new question:\n${userMessage}`;
    return generateText(prompt, systemInstruction, false);
}

export async function generateNotes(topic, subject = 'General', noteType = 'detailed') {
    const styleMap = {
        detailed: 'Comprehensive, well-organized study notes with definitions, explanations, examples, and formulas/diagrams in text.',
        short: 'Concise, high-density quick revision notes covering only the essential core concepts.',
        bullet: 'Crisp, hierarchical bullet-point notes optimized for rapid scanning and memorization.',
        exam: 'Exam-oriented notes emphasizing frequently tested concepts, definitions, common pitfalls, and high-yield points.',
    };
    const styleDesc = styleMap[noteType] || styleMap.detailed;

    const prompt = `Create study notes for a student.
Subject: ${subject}
Topic: ${topic}
Style: ${styleDesc}

Return ONLY valid JSON with this exact schema:
{
  "title": "Clear title for the notes",
  "content": "Well-formatted Markdown notes with ## headings and bullet points",
  "highlights": ["5 to 7 crucial exam-worthy key points or formulas as short strings"]
}`;

    const raw = await generateText(
        prompt,
        'You are an expert university educator creating structured study notes.',
        true
    );
    const data = parseJsonResponse(raw);
    let rawContent = data.content || data.notes || data.body || '';
    if (Array.isArray(rawContent)) {
        rawContent = rawContent.map((i) => `- ${i}`).join('\n');
    }
    const content = String(rawContent).trim();
    if (!content) throw new GeminiServiceError('Generated notes were empty. Please try again.');

    return {
        title: String(data.title || `${topic} (${noteType} Notes)`),
        content,
        highlights: (Array.isArray(data.highlights) ? data.highlights : []).slice(0, 10).map(String),
    };
}

export async function summarizeText(text, mode = 'summary_short') {
    const modeMap = {
        summary_short: 'A concise 1-2 paragraph executive summary capturing the core thesis and main ideas.',
        summary_detailed: 'A thorough section-by-section detailed summary preserving important arguments, facts, and nuances.',
        summary_key_points: 'A structured list of key points, definitions, and takeaways in clean bullet form.',
        summary_exam: 'An exam-oriented summary highlighting likely exam questions, key terms, formulas, and critical distinctions.',
    };
    const instruction = modeMap[mode] || modeMap.summary_short;
    const excerpt = String(text || '').slice(0, 28000);

    const prompt = `Summarize the following academic text.
Requested style: ${instruction}

Text:
"""${excerpt}"""

Return ONLY valid JSON with this exact schema:
{
  "title": "Short descriptive title for this summary",
  "summary": "Markdown-formatted summary matching the requested style",
  "highlights": ["4 to 6 essential key takeaways"]
}`;

    const raw = await generateText(prompt, 'You are an academic research and study assistant.', true);
    const data = parseJsonResponse(raw);
    return {
        title: String(data.title || 'Text Summary'),
        summary: String(data.summary || ''),
        highlights: (Array.isArray(data.highlights) ? data.highlights : []).slice(0, 8).map(String),
    };
}

export async function analyzePdfText(extractedText, action, question = '') {
    const clipped = String(extractedText || '').slice(0, 32000);

    if (action === 'qa') {
        const prompt = `Answer the student's question using the uploaded study document below.
If the document does not explicitly cover a part, say so clearly and explain helpfully.

Document content:
"""${clipped}"""

Question: ${question}`;
        const answer = await generateText(
            prompt,
            'You are a precise academic PDF tutor grounding answers in the provided document.',
            false
        );
        return { answer };
    }

    if (action === 'summarize') {
        const prompt = `Summarize this study PDF clearly for a student.
Document:
"""${clipped}"""

Return ONLY valid JSON:
{
  "summary": "Comprehensive Markdown summary with overview and section takeaways",
  "important_topics": ["6 to 10 key topics covered in the PDF"]
}`;
        const data = parseJsonResponse(await generateText(prompt, '', true));
        return {
            summary: String(data.summary || ''),
            important_topics: (Array.isArray(data.important_topics) ? data.important_topics : []).map(String),
        };
    }

    if (action === 'topics') {
        const prompt = `Extract the most important topics, key terms, and concepts from this PDF.
Document:
"""${clipped}"""

Return ONLY valid JSON:
{
  "important_topics": ["8 to 12 clearly phrased topics/concepts ordered by importance"]
}`;
        const data = parseJsonResponse(await generateText(prompt, '', true));
        return {
            important_topics: (Array.isArray(data.important_topics) ? data.important_topics : []).map(String),
        };
    }

    if (action === 'notes') {
        const prompt = `Convert this PDF into well-structured study notes with highlights.
Document:
"""${clipped}"""

Return ONLY valid JSON:
{
  "title": "Study notes title",
  "content": "Detailed Markdown study notes",
  "highlights": ["5 to 7 critical highlights"]
}`;
        const data = parseJsonResponse(await generateText(prompt, '', true));
        return {
            title: String(data.title || 'PDF Study Notes'),
            content: String(data.content || ''),
            highlights: (Array.isArray(data.highlights) ? data.highlights : []).map(String),
        };
    }

    if (action === 'revision_questions') {
        const prompt = `Generate high-yield exam revision questions and brief model answers based on this PDF.
Document:
"""${clipped}"""

Return ONLY valid JSON:
{
  "revision_questions": [
    {"question": "Question text", "answer": "Concise model answer"}
  ]
}`;
        const data = parseJsonResponse(await generateText(prompt, '', true));
        const items = Array.isArray(data.revision_questions) ? data.revision_questions : [];
        return {
            revision_questions: items
                .filter((i) => i && typeof i === 'object' && i.question)
                .map((i) => ({ question: String(i.question || ''), answer: String(i.answer || '') })),
        };
    }

    throw new GeminiServiceError(`Unsupported PDF analysis action: ${action}`);
}

export async function generateQuizQuestions(subject, topic, difficulty, numQuestions) {
    const prompt = `Generate exactly ${numQuestions} multiple-choice questions for a student.
Subject: ${subject}
Topic: ${topic}
Difficulty: ${difficulty}

Rules:
- Each question must have 4 distinct options (A, B, C, D).
- Exactly one option is correct ('A', 'B', 'C', or 'D').
- Include a concise, educational explanation for why the correct answer is right.

Return ONLY valid JSON:
{
  "questions": [
    {
      "question_text": "...",
      "option_a": "...",
      "option_b": "...",
      "option_c": "...",
      "option_d": "...",
      "correct_option": "A",
      "explanation": "..."
    }
  ]
}`;
    const data = parseJsonResponse(
        await generateText(prompt, 'You are an academic assessment designer creating accurate MCQs.', true)
    );
    const allowed = new Set(['A', 'B', 'C', 'D']);
    return (Array.isArray(data.questions) ? data.questions : []).slice(0, numQuestions).map((q) => {
        const rawCorrect = String(q.correct_option || 'A').trim().toUpperCase();
        return {
            question_text: String(q.question_text || ''),
            option_a: String(q.option_a || ''),
            option_b: String(q.option_b || ''),
            option_c: String(q.option_c || ''),
            option_d: String(q.option_d || ''),
            correct_option: allowed.has(rawCorrect) ? rawCorrect : 'A',
            explanation: String(q.explanation || ''),
        };
    });
}

export async function generateFlashcards(subject, topic, count = 8) {
    const prompt = `Generate ${count} active-recall study flashcards.
Subject: ${subject}
Topic: ${topic}

Return ONLY valid JSON:
{
  "flashcards": [
    {"question": "Focused prompt or concept question", "answer": "Clear, concise, accurate answer"}
  ]
}`;
    const data = parseJsonResponse(
        await generateText(prompt, 'You are an expert spaced-repetition tutor.', true)
    );
    return (Array.isArray(data.flashcards) ? data.flashcards : [])
        .slice(0, count)
        .filter((c) => c && c.question && c.answer)
        .map((c) => ({ question: String(c.question), answer: String(c.answer) }));
}

export async function generateStudyPlan(subjects, dailyHours, startDate, planScope = 'weekly', focusNotes = '') {
    const subjSummary = subjects.map((s) => ({
        name: s.name,
        exam_date: s.exam_date ? String(s.exam_date).slice(0, 10) : 'Not set',
        target_hours: Number(s.target_hours || 10),
    }));
    const daysCount = planScope === 'daily' ? 1 : 7;

    const prompt = `Build a realistic, balanced ${planScope} study schedule starting on ${startDate} across ${daysCount} day(s).
Student's available study hours per day: ${dailyHours}
Subjects and exam dates: ${JSON.stringify(subjSummary)}
Extra student preferences: ${focusNotes || 'Prioritize upcoming exams and include spaced revision.'}

Return ONLY valid JSON:
{
  "tasks": [
    {
      "title": "Specific study task title",
      "subject_name": "Exact matching subject name from list",
      "plan_type": "daily|weekly|revision",
      "scheduled_date": "YYYY-MM-DD",
      "start_time": "HH:MM",
      "end_time": "HH:MM",
      "duration_hours": 1.5,
      "priority": "low|medium|high",
      "description": "What to study and how to practice"
    }
  ]
}`;
    const data = parseJsonResponse(
        await generateText(prompt, 'You are an academic coach creating realistic, prioritized study timetables.', true)
    );
    return Array.isArray(data.tasks) ? data.tasks : [];
}

export async function generateDashboardRecommendations(statsSummary) {
    const prompt = `Based on this student's real learning metrics, give 3 actionable, motivating study recommendations.
Metrics: ${JSON.stringify(statsSummary)}

Return ONLY valid JSON:
{
  "recommendations": [
    {
      "title": "Short recommendation title",
      "tip": "1-2 sentence actionable advice referencing their subjects or metrics",
      "action_label": "Short button label e.g. Start Quiz / Open Planner / Review Notes",
      "action_url": "/quiz or /study-planner or /notes or /flashcards or /chatbot"
    }
  ]
}`;
    const data = parseJsonResponse(
        await generateText(prompt, 'You are Smart Study AI giving personalized, concise academic coaching.', true)
    );
    const allowedUrls = new Set(['/quiz', '/study-planner', '/notes', '/flashcards', '/chatbot', '/pdf-analyzer', '/progress']);
    return (Array.isArray(data.recommendations) ? data.recommendations : []).slice(0, 4).map((r) => {
        const url = allowedUrls.has(String(r.action_url || '')) ? String(r.action_url) : '/study-planner';
        return {
            title: String(r.title || 'Keep Studying'),
            tip: String(r.tip || ''),
            action_label: String(r.action_label || 'Explore'),
            action_url: url,
        };
    });
}
