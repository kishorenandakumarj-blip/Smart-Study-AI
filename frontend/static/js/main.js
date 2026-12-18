/**
 * Smart Study AI - Shared Frontend Core (API Client, Theme, App Shell, Toasts, Markdown)
 */

(function () {
    const html = document.documentElement;
    const savedTheme = localStorage.getItem('smart_study_theme');
    if (savedTheme === 'dark' || savedTheme === 'light') {
        html.setAttribute('data-theme', savedTheme);
    }
})();

const configuredApiBase = (
    window.SMART_STUDY_API_BASE ||
    (window.__SMART_STUDY_ENV__ && window.__SMART_STUDY_ENV__.API_BASE_URL) ||
    ''
).replace(/\/+$/, '');

window.SmartStudy = {
    API_BASE: configuredApiBase,
    TOKEN_STORAGE_KEY: 'smart_study_session_token',
    _redirectingToLogin: false,

    getSessionToken() {
        try {
            return localStorage.getItem(this.TOKEN_STORAGE_KEY) || sessionStorage.getItem(this.TOKEN_STORAGE_KEY) || '';
        } catch {
            return '';
        }
    },

    setSessionToken(token, remember = true) {
        if (!token) return;
        try {
            if (remember) {
                localStorage.setItem(this.TOKEN_STORAGE_KEY, token);
                sessionStorage.removeItem(this.TOKEN_STORAGE_KEY);
            } else {
                sessionStorage.setItem(this.TOKEN_STORAGE_KEY, token);
                localStorage.removeItem(this.TOKEN_STORAGE_KEY);
            }
        } catch {
            // Storage may be unavailable in restricted contexts; HttpOnly cookie still applies.
        }
    },

    clearSessionToken() {
        try {
            localStorage.removeItem(this.TOKEN_STORAGE_KEY);
            sessionStorage.removeItem(this.TOKEN_STORAGE_KEY);
        } catch {
            // Ignore storage errors
        }
    },

    getAuthHeaders() {
        const token = this.getSessionToken();
        return token ? { Authorization: `Bearer ${token}` } : {};
    },

    apiUrl(path) {
        if (/^https?:\/\//i.test(path)) return path;
        const normalized = path.startsWith('/api/')
            ? `/.netlify/functions/${path.slice(5)}`
            : path;
        return `${this.API_BASE}${normalized}`;
    },

    async api(url, options = {}) {
        const config = {
            credentials: this.API_BASE ? 'include' : 'same-origin',
            ...options,
            headers: {
                ...this.getAuthHeaders(),
                ...(options.headers || {}),
            },
        };
        if (config.body && !(config.body instanceof FormData) && !config.headers['Content-Type']) {
            config.headers['Content-Type'] = 'application/json';
            if (typeof config.body !== 'string') {
                config.body = JSON.stringify(config.body);
            }
        }
        const res = await fetch(this.apiUrl(url), config);
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/pdf')) {
            if (!res.ok) throw new Error('Failed to export PDF.');
            return res.blob();
        }
        const data = contentType.includes('application/json') ? await res.json() : {};
        if (!res.ok) {
            const path = window.location.pathname || '/';
            const isPublicRoute =
                path === '/' ||
                path.endsWith('index.html') ||
                path.includes('login') ||
                path.includes('register');
            if (res.status === 401 && !isPublicRoute) {
                this.clearSessionToken();
                if (!this._redirectingToLogin) {
                    this._redirectingToLogin = true;
                    window.location.href = '/login';
                }
            }
            throw new Error(data.error || `Request failed (${res.status})`);
        }
        if (data && typeof data.token === 'string' && data.token) {
            this.setSessionToken(data.token, data.remember !== false);
        }
        return data;
    },

    toast(message, type = 'info') {
        let container = document.getElementById('toastContainer');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toastContainer';
            container.className = 'toast-container';
            document.body.appendChild(container);
        }
        const el = document.createElement('div');
        el.className = `toast toast-${type}`;
        const iconMap = {
            success: 'fa-circle-check',
            error: 'fa-circle-exclamation',
            info: 'fa-circle-info',
        };
        el.innerHTML = `<i class="fa-solid ${iconMap[type] || 'fa-circle-info'}"></i><span>${this.escapeHtml(message)}</span>`;
        container.appendChild(el);
        setTimeout(() => {
            el.style.opacity = '0';
            setTimeout(() => el.remove(), 260);
        }, 3800);
    },

    escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    },

    renderMarkdown(md) {
        if (!md) return '';
        let safe = this.escapeHtml(md);
        safe = safe.replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>');
        safe = safe.replace(/`([^`]+)`/g, '<code>$1</code>');
        safe = safe.replace(/^### (.*)$/gm, '<h3>$1</h3>');
        safe = safe.replace(/^## (.*)$/gm, '<h2>$1</h2>');
        safe = safe.replace(/^# (.*)$/gm, '<h1>$1</h1>');
        safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        safe = safe.replace(/\*([^*]+)\*/g, '<em>$1</em>');
        safe = safe.replace(/^[-*] (.*)$/gm, '<li>$1</li>');
        safe = safe.replace(/(<li>.*<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`);
        safe = safe
            .split(/\n{2,}/)
            .map((blk) => {
                const t = blk.trim();
                if (!t) return '';
                if (/^<(h[1-3]|ul|ol|pre)/.test(t)) return t;
                return `<p>${t.replace(/\n/g, '<br>')}</p>`;
            })
            .join('');
        return safe;
    },

    toggleTheme(syncServer = false) {
        const html = document.documentElement;
        const current = html.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
        const next = current === 'dark' ? 'light' : 'dark';
        html.setAttribute('data-theme', next);
        localStorage.setItem('smart_study_theme', next);
        this.updateThemeIcon();
        if (syncServer) {
            this.api('/api/auth/theme', { method: 'POST', body: { theme: next } }).catch(() => { });
        }
    },

    updateThemeIcon() {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        document.querySelectorAll('[data-theme-icon]').forEach((icon) => {
            icon.className = isDark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
        });
    },

    async loadSubjectsInto(selectEl, includeGeneral = true) {
        if (!selectEl) return [];
        try {
            const { subjects } = await this.api('/api/subjects');
            const options = includeGeneral ? ['<option value="">General / All Subjects</option>'] : [];
            subjects.forEach((s) => {
                options.push(`<option value="${s.id}">${this.escapeHtml(s.name)}</option>`);
            });
            selectEl.innerHTML = options.join('');
            return subjects;
        } catch {
            return [];
        }
    },

    downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    },

    async downloadNotePdf(noteId, fallbackTitle = 'study_notes') {
        try {
            const blob = await this.api(`/api/notes/${noteId}/export-pdf`);
            this.downloadBlob(blob, `${String(fallbackTitle).replace(/\s+/g, '_')}.pdf`);
            this.toast('PDF downloaded!', 'success');
        } catch (err) {
            this.toast(err.message, 'error');
        }
    },

    mountAppShell({ activePage, heading, subheading }) {
        const pageEl = document.getElementById('pageContent');
        if (!pageEl) return;

        const navLink = (key, href, icon, label) => `
            <a href="${href}" class="nav-item ${activePage === key ? 'active' : ''}">
                <i class="fa-solid ${icon}"></i><span>${label}</span>
            </a>`;

        const shellHtml = `
            <div class="ambient-bg"></div>
            <div id="sidebarOverlay" class="sidebar-overlay"></div>
            <div class="app-shell">
                <aside id="appSidebar" class="sidebar">
                    <div class="sidebar-brand">
                        <a href="/dashboard" class="brand-logo">
                            <img src="/static/images/logo.svg" alt="Smart Study AI">
                            <span>Smart Study <span class="gradient-text">AI</span></span>
                        </a>
                    </div>
                    <nav class="sidebar-nav">
                        <div class="sidebar-section-label">Overview</div>
                        ${navLink('dashboard', '/dashboard', 'fa-gauge-high', 'Dashboard')}
                        ${navLink('progress', '/progress', 'fa-chart-line', 'Progress Tracker')}
                        <div class="sidebar-section-label">AI Learning Tools</div>
                        ${navLink('chatbot', '/chatbot', 'fa-robot', 'AI Study Assistant')}
                        ${navLink('notes', '/notes', 'fa-note-sticky', 'AI Notes Generator')}
                        ${navLink('summarizer', '/summarizer', 'fa-align-left', 'AI Text Summarizer')}
                        ${navLink('pdf_analyzer', '/pdf-analyzer', 'fa-file-pdf', 'AI PDF Analyzer')}
                        ${navLink('quiz', '/quiz', 'fa-circle-question', 'AI Quiz Generator')}
                        ${navLink('flashcards', '/flashcards', 'fa-layer-group', 'AI Flashcards')}
                        ${navLink('study_planner', '/study-planner', 'fa-calendar-days', 'AI Study Planner')}
                        <div class="sidebar-section-label">Workspace</div>
                        ${navLink('library', '/library', 'fa-book-bookmark', 'Resource Library')}
                    </nav>
                    <div class="sidebar-footer">
                        <button type="button" data-logout-btn class="nav-item btn-danger" style="width:100%;justify-content:flex-start;border:none;cursor:pointer;">
                            <i class="fa-solid fa-right-from-bracket"></i><span>Logout</span>
                        </button>
                    </div>
                </aside>
                <div class="main-area">
                    <header class="topbar">
                        <div class="topbar-left">
                            <button id="mobileMenuBtn" class="mobile-menu-btn" type="button" aria-label="Open menu">
                                <i class="fa-solid fa-bars"></i>
                            </button>
                            <div class="topbar-title">
                                <h2 id="topbarHeading">${this.escapeHtml(heading)}</h2>
                                <p id="topbarSubheading">${this.escapeHtml(subheading)}</p>
                            </div>
                        </div>
                        <div class="topbar-actions">
                            <span id="geminiStatusBadge" class="badge badge-warning" style="display:none;" title="Set GEMINI_API_KEY in backend/.env">
                                <i class="fa-solid fa-triangle-exclamation"></i> Gemini Key Needed
                            </span>
                            <button class="theme-toggle-btn" type="button" data-theme-toggle data-sync-theme="true" aria-label="Toggle theme">
                                <i class="fa-solid fa-moon" data-theme-icon></i>
                            </button>
                            <div class="notif-wrapper">
                                <button id="notifToggleBtn" class="theme-toggle-btn" type="button" aria-label="Notifications">
                                    <i class="fa-solid fa-bell"></i>
                                    <span id="notifDot" class="notif-dot">0</span>
                                </button>
                                <div id="notifDropdown" class="notif-dropdown">
                                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
                                        <strong style="font-size:0.9rem;">Notifications</strong>
                                        <button id="markNotifsReadBtn" class="btn btn-ghost btn-sm" type="button">Mark all read</button>
                                    </div>
                                    <div id="notifList"></div>
                                </div>
                            </div>
                            <button id="openProfileModalBtn" type="button" class="user-chip">
                                <div id="topbarAvatar" class="user-avatar">S</div>
                                <span id="topbarUserName" class="user-name-label" style="font-weight:700;font-size:0.86rem;">Student</span>
                                <i class="fa-solid fa-chevron-down" style="font-size:0.72rem;color:var(--text-muted);"></i>
                            </button>
                        </div>
                    </header>
                    <main id="shellContentMount" class="page-content"></main>
                </div>
            </div>
            <div id="profileModal" class="modal-backdrop">
                <div class="modal-box" style="max-width:600px;">
                    <div class="modal-header">
                        <h3><i class="fa-solid fa-user-graduate"></i> Student Profile &amp; Settings</h3>
                        <button id="closeProfileModalBtn" class="btn btn-ghost btn-sm" type="button"><i class="fa-solid fa-xmark"></i></button>
                    </div>
                    <form id="profileForm">
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
                            <div class="form-group">
                                <label class="form-label" for="profFullName">Full Name</label>
                                <input id="profFullName" type="text" class="form-control" required>
                            </div>
                            <div class="form-group">
                                <label class="form-label" for="profGrade">Academic Level</label>
                                <select id="profGrade" class="form-control">
                                    <option value="High School">High School</option>
                                    <option value="Undergraduate">Undergraduate</option>
                                    <option value="Postgraduate">Postgraduate</option>
                                    <option value="Competitive Exam">Competitive Exam</option>
                                </select>
                            </div>
                        </div>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
                            <div class="form-group">
                                <label class="form-label" for="profInstitution">Institution</label>
                                <input id="profInstitution" type="text" class="form-control">
                            </div>
                            <div class="form-group">
                                <label class="form-label" for="profMajor">Major / Stream</label>
                                <input id="profMajor" type="text" class="form-control">
                            </div>
                        </div>
                        <div class="form-group">
                            <label class="form-label" for="profGoalHours">Daily Study Goal (Hours)</label>
                            <input id="profGoalHours" type="number" step="0.5" min="0.5" max="18" class="form-control" required>
                        </div>
                        <div class="form-group">
                            <label class="form-label" for="profBio">Study Bio / Goals</label>
                            <textarea id="profBio" class="form-control" style="min-height:74px;" placeholder="Share your semester goals..."></textarea>
                        </div>
                        <button type="submit" class="btn btn-primary" style="width:100%;">Save Profile</button>
                    </form>
                    <hr style="border:none;border-top:1px solid var(--border-color);margin:22px 0;">
                    <h4 style="margin-bottom:12px;"><i class="fa-solid fa-shield-halved"></i> Change Password</h4>
                    <form id="changePasswordForm">
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
                            <div class="form-group">
                                <label class="form-label" for="cpCurrent">Current Password</label>
                                <input id="cpCurrent" type="password" class="form-control" required>
                            </div>
                            <div class="form-group">
                                <label class="form-label" for="cpNew">New Password</label>
                                <input id="cpNew" type="password" class="form-control" required>
                            </div>
                        </div>
                        <button type="submit" class="btn btn-secondary btn-sm">Update Password</button>
                    </form>
                </div>
            </div>`;

        const wrapper = document.createElement('div');
        wrapper.innerHTML = shellHtml;
        pageEl.parentNode.insertBefore(wrapper, pageEl);
        document.getElementById('shellContentMount').appendChild(pageEl);
        pageEl.style.display = 'block';

        this.bindShellEvents(activePage);
        this.loadAuthenticatedUser(activePage);
    },

    async loadAuthenticatedUser(activePage) {
        try {
            const { user } = await this.api('/api/auth/profile');
            if (user) {
                const nameEl = document.getElementById('topbarUserName');
                const avatarEl = document.getElementById('topbarAvatar');
                if (nameEl) nameEl.textContent = user.full_name || 'Student';
                if (avatarEl) avatarEl.textContent = (user.full_name || 'S')[0].toUpperCase();
                if (activePage === 'dashboard') {
                    const firstName = (user.full_name || 'Student').split(' ')[0];
                    const h = document.getElementById('topbarHeading');
                    if (h) h.textContent = `Welcome back, ${firstName}!`;
                }
                if (!localStorage.getItem('smart_study_theme') && user.preferred_theme) {
                    document.documentElement.setAttribute('data-theme', user.preferred_theme);
                    this.updateThemeIcon();
                }
            }
            const health = await this.api('/api/health').catch(() => null);
            const badge = document.getElementById('geminiStatusBadge');
            if (badge && health && !health.gemini_configured) {
                badge.style.display = 'inline-flex';
            }
        } catch {
            // Redirect handled in SmartStudy.api on 401
        }
    },

    bindShellEvents() {
        this.updateThemeIcon();
        document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
            btn.addEventListener('click', () => this.toggleTheme(btn.dataset.syncTheme === 'true'));
        });

        const menuBtn = document.getElementById('mobileMenuBtn');
        const sidebar = document.getElementById('appSidebar');
        const overlay = document.getElementById('sidebarOverlay');
        if (menuBtn && sidebar && overlay) {
            menuBtn.addEventListener('click', () => {
                sidebar.classList.toggle('open');
                overlay.classList.toggle('active');
            });
            overlay.addEventListener('click', () => {
                sidebar.classList.remove('open');
                overlay.classList.remove('active');
            });
        }

        const notifBtn = document.getElementById('notifToggleBtn');
        const notifDropdown = document.getElementById('notifDropdown');
        if (notifBtn && notifDropdown) {
            const fetchNotifs = async () => {
                try {
                    const { notifications, unread_count } = await this.api('/api/notifications');
                    const dot = document.getElementById('notifDot');
                    if (dot) {
                        dot.textContent = unread_count > 9 ? '9+' : String(unread_count);
                        dot.style.display = unread_count > 0 ? 'flex' : 'none';
                    }
                    const list = document.getElementById('notifList');
                    if (list) {
                        list.innerHTML = !notifications.length
                            ? '<p style="color:var(--text-muted);font-size:0.86rem;">No notifications yet.</p>'
                            : notifications
                                .map(
                                    (n) => `
                            <div style="padding:10px;border-radius:10px;margin-bottom:8px;background:${n.is_read ? 'transparent' : 'var(--bg-muted)'};border:1px solid var(--border-color);">
                                <div style="display:flex;justify-content:space-between;font-size:0.82rem;font-weight:700;">
                                    <span>${this.escapeHtml(n.title)}</span>
                                    <span style="color:var(--text-muted);font-weight:500;">${this.escapeHtml(n.created_at)}</span>
                                </div>
                                <p style="font-size:0.82rem;color:var(--text-secondary);margin-top:4px;">${this.escapeHtml(n.message)}</p>
                            </div>`
                                )
                                .join('');
                    }
                } catch { }
            };
            fetchNotifs();
            notifBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                notifDropdown.classList.toggle('open');
            });
            document.addEventListener('click', (e) => {
                if (!notifDropdown.contains(e.target) && e.target !== notifBtn) {
                    notifDropdown.classList.remove('open');
                }
            });
            document.getElementById('markNotifsReadBtn')?.addEventListener('click', async () => {
                await this.api('/api/notifications/read-all', { method: 'POST' });
                fetchNotifs();
            });
        }

        const openProfileBtn = document.getElementById('openProfileModalBtn');
        const profileModal = document.getElementById('profileModal');
        const closeProfileBtn = document.getElementById('closeProfileModalBtn');
        if (openProfileBtn && profileModal) {
            openProfileBtn.addEventListener('click', async () => {
                profileModal.classList.add('active');
                try {
                    const { user } = await this.api('/api/auth/profile');
                    document.getElementById('profFullName').value = user.full_name || '';
                    document.getElementById('profInstitution').value = user.institution || '';
                    document.getElementById('profMajor').value = user.major || '';
                    document.getElementById('profGrade').value = user.grade_level || 'Undergraduate';
                    document.getElementById('profGoalHours').value = user.daily_goal_hours || 3;
                    document.getElementById('profBio').value = user.bio || '';
                } catch (err) {
                    this.toast(err.message, 'error');
                }
            });
            closeProfileBtn?.addEventListener('click', () => profileModal.classList.remove('active'));
            document.getElementById('profileForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                try {
                    const payload = {
                        full_name: document.getElementById('profFullName').value,
                        institution: document.getElementById('profInstitution').value,
                        major: document.getElementById('profMajor').value,
                        grade_level: document.getElementById('profGrade').value,
                        daily_goal_hours: document.getElementById('profGoalHours').value,
                        bio: document.getElementById('profBio').value,
                        preferred_theme: document.documentElement.getAttribute('data-theme') || 'light',
                    };
                    const res = await this.api('/api/auth/profile', { method: 'PUT', body: payload });
                    this.toast(res.message, 'success');
                    profileModal.classList.remove('active');
                    const nameLabel = document.getElementById('topbarUserName');
                    if (nameLabel) nameLabel.textContent = payload.full_name;
                } catch (err) {
                    this.toast(err.message, 'error');
                }
            });
            document.getElementById('changePasswordForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                try {
                    const res = await this.api('/api/auth/change-password', {
                        method: 'POST',
                        body: {
                            current_password: document.getElementById('cpCurrent').value,
                            new_password: document.getElementById('cpNew').value,
                        },
                    });
                    this.toast(res.message, 'success');
                    e.target.reset();
                } catch (err) {
                    this.toast(err.message, 'error');
                }
            });
        }

        document.querySelectorAll('[data-logout-btn]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                try {
                    await this.api('/api/auth/logout', { method: 'POST' });
                } finally {
                    this.clearSessionToken();
                    window.location.href = '/login';
                }
            });
        });
    },
};

document.addEventListener('DOMContentLoaded', () => {
    const shellRoot = document.getElementById('pageContent');
    if (shellRoot && shellRoot.dataset.activePage) {
        SmartStudy.mountAppShell({
            activePage: shellRoot.dataset.activePage,
            heading: shellRoot.dataset.heading || 'Smart Study AI',
            subheading: shellRoot.dataset.subheading || 'AI-powered academic workspace',
        });
    } else {
        SmartStudy.updateThemeIcon();
        document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
            btn.addEventListener('click', () => SmartStudy.toggleTheme(false));
        });
    }
});
