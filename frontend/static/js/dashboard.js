/**
 * Smart Study AI - Student Dashboard Logic
 */

let weeklyStudyChart = null;

async function loadDashboard() {
    try {
        const data = await SmartStudy.api('/api/dashboard/summary');
        const { kpis, weekly_chart, subject_progress, recent_activities } = data;

        document.getElementById('kpiHours').textContent = `${kpis.total_study_hours} hrs`;
        document.getElementById('kpiTopics').textContent = `${kpis.completed_topics}/${kpis.total_topics}`;
        document.getElementById('kpiStreak').textContent = `${kpis.learning_streak} days`;
        document.getElementById('kpiQuiz').textContent = `${kpis.avg_quiz_score}%`;

        renderWeeklyChart(weekly_chart);
        renderSubjectProgress(subject_progress);
        renderRecentActivities(recent_activities);
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

function renderWeeklyChart(series) {
    const ctx = document.getElementById('weeklyStudyChart');
    if (!ctx) return;
    const labels = series.map((d) => d.label);
    const values = series.map((d) => d.hours);

    if (weeklyStudyChart) {
        weeklyStudyChart.destroy();
    }
    weeklyStudyChart = new Chart(ctx, {
        type: 'bar',
        data: {
            labels,
            datasets: [
                {
                    label: 'Study Hours',
                    data: values,
                    borderRadius: 10,
                    backgroundColor: 'rgba(79, 70, 229, 0.82)',
                    hoverBackgroundColor: '#7c3aed',
                },
            ],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
            },
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: { stepSize: 1 },
                    grid: { color: 'rgba(148, 163, 184, 0.16)' },
                },
                x: {
                    grid: { display: false },
                },
            },
        },
    });
}

function renderSubjectProgress(subjects) {
    const el = document.getElementById('subjectProgressList');
    if (!el) return;
    if (!subjects.length) {
        el.innerHTML = '<p style="color:var(--text-muted);font-size:0.9rem;">No subjects added yet. Add subjects in the Study Planner.</p>';
        return;
    }
    el.innerHTML = subjects
        .map(
            (s) => `
        <div style="margin-bottom:14px;">
            <div style="display:flex;justify-content:space-between;font-size:0.88rem;font-weight:600;margin-bottom:6px;">
                <span>${SmartStudy.escapeHtml(s.name)}</span>
                <span style="color:var(--text-muted);">${s.logged_hours}h / ${s.target_hours}h (${s.progress_pct}%)</span>
            </div>
            <div class="progress-track">
                <div class="progress-fill" style="width:${s.progress_pct}%;background:${SmartStudy.escapeHtml(s.color || '#4f46e5')};"></div>
            </div>
        </div>`
        )
        .join('');
}

function renderRecentActivities(activities) {
    const el = document.getElementById('recentActivitiesList');
    if (!el) return;
    if (!activities.length) {
        el.innerHTML = '<p style="color:var(--text-muted);font-size:0.9rem;">No recent activities yet. Log a study session, generate notes, or take a quiz!</p>';
        return;
    }
    const icons = {
        session: 'fa-clock',
        note: 'fa-note-sticky',
        quiz: 'fa-circle-question',
        pdf: 'fa-file-pdf',
        flashcard: 'fa-layer-group',
    };
    el.innerHTML = activities
        .map(
            (a) => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 0;border-bottom:1px solid var(--border-color);">
            <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                <div class="kpi-icon" style="width:38px;height:38px;border-radius:10px;background:var(--bg-muted);color:var(--brand-indigo);font-size:0.95rem;">
                    <i class="fa-solid ${icons[a.activity_type] || 'fa-bolt'}"></i>
                </div>
                <div style="min-width:0;">
                    <div style="font-weight:700;font-size:0.9rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${SmartStudy.escapeHtml(a.title)}</div>
                    <div style="font-size:0.8rem;color:var(--text-muted);text-transform:capitalize;">${SmartStudy.escapeHtml(a.detail)}</div>
                </div>
            </div>
            <span style="font-size:0.78rem;color:var(--text-muted);white-space:nowrap;">${SmartStudy.escapeHtml(a.occurred_at)}</span>
        </div>`
        )
        .join('');
}

async function generateRecommendations() {
    const btn = document.getElementById('refreshRecsBtn');
    const container = document.getElementById('aiRecommendationsList');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner spinner-dark"></span> Thinking...';
    try {
        const { recommendations } = await SmartStudy.api('/api/dashboard/recommendations', { method: 'POST' });
        container.innerHTML = recommendations
            .map(
                (r) => `
            <div style="padding:14px;border-radius:14px;background:var(--bg-muted);border:1px solid var(--border-color);margin-bottom:10px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
                    <strong style="font-size:0.92rem;color:var(--brand-indigo);">${SmartStudy.escapeHtml(r.title)}</strong>
                    <a href="${SmartStudy.escapeHtml(r.action_url)}" class="btn btn-primary btn-sm">${SmartStudy.escapeHtml(r.action_label)}</a>
                </div>
                <p style="font-size:0.86rem;color:var(--text-secondary);">${SmartStudy.escapeHtml(r.tip)}</p>
            </div>`
            )
            .join('');
    } catch (err) {
        container.innerHTML = `<p style="color:var(--text-muted);font-size:0.88rem;">${SmartStudy.escapeHtml(err.message)}</p>`;
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Get AI Recommendations';
    }
}

document.addEventListener('DOMContentLoaded', () => {
    loadDashboard();
    SmartStudy.loadSubjectsInto(document.getElementById('sessionSubject'));

    document.getElementById('refreshRecsBtn')?.addEventListener('click', generateRecommendations);

    const sessionModal = document.getElementById('logSessionModal');
    document.getElementById('openSessionModalBtn')?.addEventListener('click', () => {
        document.getElementById('sessionDate').value = new Date().toISOString().split('T')[0];
        sessionModal.classList.add('active');
    });
    document.getElementById('closeSessionModalBtn')?.addEventListener('click', () => sessionModal.classList.remove('active'));

    document.getElementById('logSessionForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const res = await SmartStudy.api('/api/sessions', {
                method: 'POST',
                body: {
                    subject_id: document.getElementById('sessionSubject').value || null,
                    topic: document.getElementById('sessionTopic').value,
                    duration_minutes: document.getElementById('sessionMinutes').value,
                    session_type: document.getElementById('sessionType').value,
                    session_date: document.getElementById('sessionDate').value,
                    notes: document.getElementById('sessionNotes').value,
                    mark_completed: document.getElementById('sessionMarkCompleted').checked,
                },
            });
            SmartStudy.toast(res.message, 'success');
            sessionModal.classList.remove('active');
            e.target.reset();
            loadDashboard();
        } catch (err) {
            SmartStudy.toast(err.message, 'error');
        }
    });
});
