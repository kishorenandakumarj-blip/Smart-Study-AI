/**
 * Smart Study AI - AI Quiz Generator & Interactive Runner
 */

let activeQuiz = null;
let activeQuestions = [];
let userAnswers = {};
let currentQuestionIdx = 0;
let quizStartTime = 0;
let timerInterval = null;

async function loadQuizHistory() {
    const list = document.getElementById('quizHistoryList');
    if (!list) return;
    try {
        const { quizzes } = await SmartStudy.api('/api/quizzes');
        if (!quizzes.length) {
            list.innerHTML = '<p style="color:var(--text-muted);font-size:0.86rem;">No quizzes generated yet.</p>';
            return;
        }
        list.innerHTML = quizzes
            .map(
                (q) => `
            <div style="padding:12px;border-radius:12px;border:1px solid var(--border-color);margin-bottom:10px;background:var(--bg-secondary);">
                <div style="display:flex;justify-content:space-between;align-items:start;gap:8px;">
                    <div>
                        <div style="font-weight:700;font-size:0.9rem;">${SmartStudy.escapeHtml(q.title)}</div>
                        <div style="font-size:0.78rem;color:var(--text-muted);">${SmartStudy.escapeHtml(q.subject_name)} &bull; ${q.question_count} Qs &bull; ${q.created_at}</div>
                    </div>
                    ${
                        q.latest_score !== null
                            ? `<span class="badge ${q.latest_score >= 70 ? 'badge-success' : 'badge-warning'}">${q.latest_score}%</span>`
                            : `<span class="badge badge-primary">New</span>`
                    }
                </div>
                <div style="display:flex;gap:8px;margin-top:10px;">
                    <button type="button" class="btn btn-primary btn-sm" onclick="startExistingQuiz(${q.id})">Take Quiz</button>
                    <button type="button" class="btn btn-danger btn-sm" onclick="deleteQuiz(${q.id})"><i class="fa-solid fa-trash"></i></button>
                </div>
            </div>`
            )
            .join('');
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function startExistingQuiz(quizId) {
    try {
        const data = await SmartStudy.api(`/api/quizzes/${quizId}`);
        beginQuizSession(data.quiz, data.questions);
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function deleteQuiz(quizId) {
    try {
        await SmartStudy.api(`/api/quizzes/${quizId}`, { method: 'DELETE' });
        SmartStudy.toast('Quiz deleted.', 'info');
        loadQuizHistory();
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

function beginQuizSession(quiz, questions) {
    activeQuiz = quiz;
    activeQuestions = questions;
    userAnswers = {};
    currentQuestionIdx = 0;
    quizStartTime = Date.now();

    document.getElementById('quizEmptyState').style.display = 'none';
    document.getElementById('quizResultPanel').style.display = 'none';
    document.getElementById('quizPlayerPanel').style.display = 'block';
    document.getElementById('activeQuizTitle').textContent = quiz.title;
    document.getElementById('activeQuizMeta').textContent = `${quiz.subject_name || 'General'} • ${quiz.difficulty} • ${questions.length} Questions`;

    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(() => {
        const secs = Math.floor((Date.now() - quizStartTime) / 1000);
        const mins = String(Math.floor(secs / 60)).padStart(2, '0');
        const rem = String(secs % 60).padStart(2, '0');
        document.getElementById('quizTimer').textContent = `${mins}:${rem}`;
    }, 1000);

    renderQuizQuestion();
}

function renderQuizQuestion() {
    const q = activeQuestions[currentQuestionIdx];
    const total = activeQuestions.length;
    document.getElementById('quizProgressText').textContent = `Question ${currentQuestionIdx + 1} of ${total}`;
    document.getElementById('quizProgressBar').style.width = `${((currentQuestionIdx + 1) / total) * 100}%`;
    document.getElementById('questionText').textContent = `${currentQuestionIdx + 1}. ${q.question_text}`;

    const opts = [
        { key: 'A', text: q.option_a },
        { key: 'B', text: q.option_b },
        { key: 'C', text: q.option_c },
        { key: 'D', text: q.option_d },
    ];
    const selected = userAnswers[String(q.id)] || '';
    document.getElementById('questionOptions').innerHTML = opts
        .map(
            (o) => `
        <div class="quiz-option ${selected === o.key ? 'selected' : ''}" onclick="selectQuizOption(${q.id}, '${o.key}')">
            <span class="badge badge-primary">${o.key}</span>
            <span>${SmartStudy.escapeHtml(o.text)}</span>
        </div>`
        )
        .join('');

    document.getElementById('prevQuestionBtn').disabled = currentQuestionIdx === 0;
    document.getElementById('nextQuestionBtn').style.display = currentQuestionIdx < total - 1 ? 'inline-flex' : 'none';
    document.getElementById('submitQuizBtn').style.display = currentQuestionIdx === total - 1 ? 'inline-flex' : 'none';
}

function selectQuizOption(questionId, optionKey) {
    userAnswers[String(questionId)] = optionKey;
    renderQuizQuestion();
}

async function submitQuiz() {
    if (!activeQuiz) return;
    if (timerInterval) clearInterval(timerInterval);
    const elapsed = Math.floor((Date.now() - quizStartTime) / 1000);

    const btn = document.getElementById('submitQuizBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Grading...';

    try {
        const res = await SmartStudy.api(`/api/quizzes/${activeQuiz.id}/submit`, {
            method: 'POST',
            body: { answers: userAnswers, time_taken_seconds: elapsed },
        });
        document.getElementById('quizPlayerPanel').style.display = 'none';
        document.getElementById('quizResultPanel').style.display = 'block';
        document.getElementById('resultScoreBadge').textContent = `${res.score}/${res.total_questions} (${Math.round(res.percentage)}%)`;

        document.getElementById('quizReviewList').innerHTML = res.review
            .map(
                (r, idx) => `
            <div style="padding:16px;border-radius:14px;border:1px solid var(--border-color);margin-bottom:14px;background:var(--bg-secondary);">
                <div style="display:flex;justify-content:space-between;gap:10px;margin-bottom:8px;">
                    <strong>${idx + 1}. ${SmartStudy.escapeHtml(r.question_text)}</strong>
                    <span class="badge ${r.is_correct ? 'badge-success' : 'badge-danger'}">
                        ${r.is_correct ? 'Correct' : 'Incorrect'}
                    </span>
                </div>
                <p style="font-size:0.86rem;color:var(--text-secondary);">
                    Your Answer: <strong>${r.user_option || 'Unanswered'}</strong> &bull;
                    Correct Answer: <strong style="color:var(--success);">${r.correct_option}</strong>
                </p>
                <div style="margin-top:8px;padding:10px;border-radius:10px;background:var(--bg-muted);font-size:0.86rem;">
                    <strong>Explanation:</strong> ${SmartStudy.escapeHtml(r.explanation)}
                </div>
            </div>`
            )
            .join('');

        SmartStudy.toast(`Quiz submitted! Score: ${Math.round(res.percentage)}%`, 'success');
        loadQuizHistory();
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-check"></i> Submit Quiz';
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    await SmartStudy.loadSubjectsInto(document.getElementById('quizSubject'));
    loadQuizHistory();

    // Support direct ?quiz_id= link from Resource Library
    const params = new URLSearchParams(window.location.search);
    if (params.get('quiz_id')) {
        startExistingQuiz(params.get('quiz_id'));
    }

    document.getElementById('quizGenerateForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = document.getElementById('quizGenerateBtn');
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner"></span> Generating MCQs...';
        try {
            const subEl = document.getElementById('quizSubject');
            const res = await SmartStudy.api('/api/quizzes/generate', {
                method: 'POST',
                body: {
                    subject_id: subEl.value || null,
                    subject_name: subEl.options[subEl.selectedIndex]?.text || 'General',
                    topic: document.getElementById('quizTopic').value,
                    difficulty: document.getElementById('quizDifficulty').value,
                    question_count: document.getElementById('quizCount').value,
                },
            });
            SmartStudy.toast('Quiz generated!', 'success');
            loadQuizHistory();
            beginQuizSession(res.quiz, res.questions);
        } catch (err) {
            SmartStudy.toast(err.message, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Generate Quiz';
        }
    });

    document.getElementById('prevQuestionBtn')?.addEventListener('click', () => {
        if (currentQuestionIdx > 0) {
            currentQuestionIdx--;
            renderQuizQuestion();
        }
    });
    document.getElementById('nextQuestionBtn')?.addEventListener('click', () => {
        if (currentQuestionIdx < activeQuestions.length - 1) {
            currentQuestionIdx++;
            renderQuizQuestion();
        }
    });
    document.getElementById('submitQuizBtn')?.addEventListener('click', submitQuiz);
    document.getElementById('retakeQuizBtn')?.addEventListener('click', () => {
        if (activeQuiz) startExistingQuiz(activeQuiz.id);
    });
});
