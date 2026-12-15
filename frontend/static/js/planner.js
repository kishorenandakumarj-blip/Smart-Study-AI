/**
 * Smart Study AI - AI Study Planner Logic
 */

let plannerFilter = 'all';
let cachedSubjects = [];
let plannerTasksCache = [];

async function loadPlannerSubjects() {
    try {
        const { subjects } = await SmartStudy.api('/api/subjects');
        cachedSubjects = subjects;
        const list = document.getElementById('subjectsList');
        const taskSubSel = document.getElementById('taskSubject');

        if (taskSubSel) {
            taskSubSel.innerHTML =
                '<option value="">General</option>' +
                subjects.map((s) => `<option value="${s.id}">${SmartStudy.escapeHtml(s.name)}</option>`).join('');
        }

        if (!subjects.length) {
            list.innerHTML = '<p style="color:var(--text-muted);font-size:0.86rem;">No subjects yet. Add one below!</p>';
            return;
        }
        list.innerHTML = subjects
            .map(
                (s) => `
            <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-radius:12px;border:1px solid var(--border-color);margin-bottom:8px;background:var(--bg-secondary);">
                <div style="display:flex;align-items:center;gap:10px;">
                    <span style="width:12px;height:12px;border-radius:50%;background:${SmartStudy.escapeHtml(s.color)};display:inline-block;"></span>
                    <div>
                        <div style="font-weight:700;font-size:0.9rem;">${SmartStudy.escapeHtml(s.name)}</div>
                        <div style="font-size:0.78rem;color:var(--text-muted);">
                            Target: ${s.target_hours}h ${s.exam_date ? `• Exam: ${s.exam_date}` : ''}
                        </div>
                    </div>
                </div>
                <button type="button" class="btn btn-danger btn-sm" onclick="deleteSubject(${s.id})"><i class="fa-solid fa-trash"></i></button>
            </div>`
            )
            .join('');
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function deleteSubject(id) {
    try {
        await SmartStudy.api(`/api/subjects/${id}`, { method: 'DELETE' });
        SmartStudy.toast('Subject removed.', 'info');
        loadPlannerSubjects();
        loadPlannerTasks();
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function loadPlannerTasks() {
    const container = document.getElementById('plannerTasksList');
    try {
        const url = plannerFilter === 'all' ? '/api/planner/tasks' : `/api/planner/tasks?plan_type=${plannerFilter}`;
        const { tasks } = await SmartStudy.api(url);
        plannerTasksCache = tasks;

        const completedCount = tasks.filter((t) => t.is_completed).length;
        document.getElementById('plannerStatsBadge').textContent = `${completedCount}/${tasks.length} Completed`;

        if (!tasks.length) {
            container.innerHTML = '<p style="color:var(--text-muted);">No study tasks scheduled yet. Generate an AI plan or add a custom session!</p>';
            return;
        }
        container.innerHTML = tasks
            .map(
                (t, idx) => `
            <div style="padding:14px 16px;border-radius:14px;border:1px solid var(--border-color);margin-bottom:12px;background:var(--bg-secondary);opacity:${t.is_completed ? '0.68' : '1'};">
                <div style="display:flex;justify-content:space-between;align-items:start;gap:12px;">
                    <label style="display:flex;align-items:start;gap:12px;cursor:pointer;flex:1;">
                        <input type="checkbox" ${t.is_completed ? 'checked' : ''} onchange="toggleTaskComplete(${t.id}, this.checked)" style="margin-top:4px;width:18px;height:18px;accent-color:var(--brand-indigo);">
                        <div>
                            <div style="font-weight:700;font-size:0.96rem;${t.is_completed ? 'text-decoration:line-through;' : ''}">
                                ${SmartStudy.escapeHtml(t.title)}
                            </div>
                            <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;font-size:0.78rem;color:var(--text-muted);">
                                <span class="badge badge-primary">${SmartStudy.escapeHtml(t.subject_name)}</span>
                                <span class="badge ${t.priority === 'high' ? 'badge-danger' : t.priority === 'medium' ? 'badge-warning' : 'badge-success'}">${t.priority}</span>
                                <span><i class="fa-regular fa-calendar"></i> ${t.scheduled_date}</span>
                                ${t.start_time ? `<span><i class="fa-regular fa-clock"></i> ${t.start_time}${t.end_time ? ' - ' + t.end_time : ''}</span>` : ''}
                                <span>${t.duration_hours}h (${t.plan_type})</span>
                            </div>
                            ${t.description ? `<p style="font-size:0.84rem;color:var(--text-secondary);margin-top:8px;">${SmartStudy.escapeHtml(t.description)}</p>` : ''}
                        </div>
                    </label>
                    <div style="display:flex;gap:6px;">
                        <button type="button" class="btn btn-secondary btn-sm" onclick="openEditTask(${idx})"><i class="fa-solid fa-pen"></i></button>
                        <button type="button" class="btn btn-danger btn-sm" onclick="deleteTask(${t.id})"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>
            </div>`
            )
            .join('');
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function toggleTaskComplete(id, checked) {
    try {
        await SmartStudy.api(`/api/planner/tasks/${id}`, {
            method: 'PUT',
            body: { is_completed: checked, log_session: checked },
        });
        SmartStudy.toast(checked ? 'Task completed & logged to your study hours!' : 'Task marked incomplete.', 'success');
        loadPlannerTasks();
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function deleteTask(id) {
    try {
        await SmartStudy.api(`/api/planner/tasks/${id}`, { method: 'DELETE' });
        SmartStudy.toast('Task deleted.', 'info');
        loadPlannerTasks();
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

function openEditTask(idx) {
    const task = plannerTasksCache[idx];
    if (!task) return;
    document.getElementById('taskModalTitle').textContent = 'Edit Study Task';
    document.getElementById('editTaskId').value = task.id;
    document.getElementById('taskTitle').value = task.title;
    document.getElementById('taskSubject').value = task.subject_id || '';
    document.getElementById('taskType').value = task.plan_type;
    document.getElementById('taskDate').value = task.scheduled_date || '';
    document.getElementById('taskStart').value = task.start_time || '';
    document.getElementById('taskEnd').value = task.end_time || '';
    document.getElementById('taskHours').value = task.duration_hours;
    document.getElementById('taskPriority').value = task.priority;
    document.getElementById('taskDescription').value = task.description || '';
    document.getElementById('taskModal').classList.add('active');
}

document.addEventListener('DOMContentLoaded', () => {
    const todayIso = new Date().toISOString().split('T')[0];
    document.getElementById('aiPlanStartDate').value = todayIso;
    loadPlannerSubjects();
    loadPlannerTasks();

    document.getElementById('addSubjectForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            await SmartStudy.api('/api/subjects', {
                method: 'POST',
                body: {
                    name: document.getElementById('subName').value,
                    code: document.getElementById('subCode').value,
                    color: document.getElementById('subColor').value,
                    target_hours: document.getElementById('subHours').value,
                    exam_date: document.getElementById('subExamDate').value || null,
                },
            });
            SmartStudy.toast('Subject added.', 'success');
            e.target.reset();
            loadPlannerSubjects();
        } catch (err) {
            SmartStudy.toast(err.message, 'error');
        }
    });

    document.getElementById('aiPlanForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = document.getElementById('aiPlanBtn');
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner"></span> Building Plan...';
        try {
            const res = await SmartStudy.api('/api/planner/generate', {
                method: 'POST',
                body: {
                    daily_hours: document.getElementById('aiDailyHours').value,
                    plan_scope: document.getElementById('aiPlanScope').value,
                    start_date: document.getElementById('aiPlanStartDate').value,
                    focus_notes: document.getElementById('aiFocusNotes').value,
                },
            });
            SmartStudy.toast(res.message, 'success');
            loadPlannerTasks();
        } catch (err) {
            SmartStudy.toast(err.message, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Generate AI Study Plan';
        }
    });

    document.querySelectorAll('[data-plan-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('[data-plan-filter]').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            plannerFilter = btn.dataset.planFilter;
            loadPlannerTasks();
        });
    });

    const taskModal = document.getElementById('taskModal');
    document.getElementById('openNewTaskBtn')?.addEventListener('click', () => {
        document.getElementById('taskModalTitle').textContent = 'Add Study Task';
        document.getElementById('editTaskId').value = '';
        document.getElementById('taskForm').reset();
        document.getElementById('taskDate').value = todayIso;
        taskModal.classList.add('active');
    });
    document.getElementById('closeTaskModalBtn')?.addEventListener('click', () => taskModal.classList.remove('active'));

    document.getElementById('taskForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const editId = document.getElementById('editTaskId').value;
        const payload = {
            title: document.getElementById('taskTitle').value,
            subject_id: document.getElementById('taskSubject').value || null,
            plan_type: document.getElementById('taskType').value,
            scheduled_date: document.getElementById('taskDate').value,
            start_time: document.getElementById('taskStart').value || null,
            end_time: document.getElementById('taskEnd').value || null,
            duration_hours: document.getElementById('taskHours').value,
            priority: document.getElementById('taskPriority').value,
            description: document.getElementById('taskDescription').value,
        };
        try {
            if (editId) {
                await SmartStudy.api(`/api/planner/tasks/${editId}`, { method: 'PUT', body: payload });
                SmartStudy.toast('Task updated.', 'success');
            } else {
                await SmartStudy.api('/api/planner/tasks', { method: 'POST', body: payload });
                SmartStudy.toast('Task added.', 'success');
            }
            taskModal.classList.remove('active');
            loadPlannerTasks();
        } catch (err) {
            SmartStudy.toast(err.message, 'error');
        }
    });
});
