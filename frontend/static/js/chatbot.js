/**
 * Smart Study AI - AI Study Assistant (Chatbot)
 */

let currentSessionKey = `chat_${Date.now()}`;

async function loadChatSessions() {
    const list = document.getElementById('chatSessionsList');
    if (!list) return;
    try {
        const { sessions } = await SmartStudy.api('/api/chat/sessions');
        if (!sessions.length) {
            list.innerHTML = '<p style="color:var(--text-muted);font-size:0.84rem;">No saved chats yet. Ask a question to begin!</p>';
            return;
        }
        list.innerHTML = sessions
            .map(
                (s) => `
            <button type="button" class="btn ${s.session_key === currentSessionKey ? 'btn-primary' : 'btn-ghost'} btn-sm"
                    style="width:100%;justify-content:flex-start;text-align:left;margin-bottom:6px;white-space:normal;"
                    onclick="openChatSession('${SmartStudy.escapeHtml(s.session_key)}')">
                <div style="width:100%;">
                    <div style="font-weight:700;font-size:0.84rem;">${SmartStudy.escapeHtml(s.subject_name || 'General')}</div>
                    <div style="font-size:0.75rem;opacity:0.82;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                        ${SmartStudy.escapeHtml(s.preview || 'Conversation')}
                    </div>
                </div>
            </button>`
            )
            .join('');
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

async function openChatSession(sessionKey) {
    currentSessionKey = sessionKey;
    const container = document.getElementById('chatMessages');
    try {
        const { messages } = await SmartStudy.api(`/api/chat/history?session_key=${encodeURIComponent(sessionKey)}`);
        container.innerHTML = '';
        if (!messages.length) {
            renderWelcomeChat();
        } else {
            messages.forEach((m) => appendChatBubble(m.role, m.message, m.created_at));
        }
        loadChatSessions();
    } catch (err) {
        SmartStudy.toast(err.message, 'error');
    }
}

function renderWelcomeChat() {
    const container = document.getElementById('chatMessages');
    container.innerHTML = `
        <div class="chat-bubble assistant">
            <strong>Smart Study AI Tutor</strong>
            <p style="margin-top:6px;">Ask me any academic question! I can break down tough concepts, solve math/coding/science problems step-by-step, and give intuitive examples.</p>
        </div>`;
}

function appendChatBubble(role, text, timeLabel = '') {
    const container = document.getElementById('chatMessages');
    const div = document.createElement('div');
    div.className = `chat-bubble ${role}`;
    if (role === 'assistant') {
        div.innerHTML = `<div class="ai-markdown">${SmartStudy.renderMarkdown(text)}</div>${
            timeLabel ? `<div style="font-size:0.72rem;color:var(--text-muted);margin-top:6px;">${SmartStudy.escapeHtml(timeLabel)}</div>` : ''
        }`;
    } else {
        div.innerHTML = `<div>${SmartStudy.escapeHtml(text).replace(/\n/g, '<br>')}</div>${
            timeLabel ? `<div style="font-size:0.72rem;opacity:0.8;margin-top:4px;text-align:right;">${SmartStudy.escapeHtml(timeLabel)}</div>` : ''
        }`;
    }
    container.appendChild(div);
    container.scrollTop = container.scrollHeight;
}

document.addEventListener('DOMContentLoaded', async () => {
    await SmartStudy.loadSubjectsInto(document.getElementById('chatSubjectSelect'));
    renderWelcomeChat();
    loadChatSessions();

    document.getElementById('newChatBtn')?.addEventListener('click', () => {
        currentSessionKey = `chat_${Date.now()}`;
        renderWelcomeChat();
        loadChatSessions();
    });

    document.getElementById('clearChatBtn')?.addEventListener('click', async () => {
        await SmartStudy.api(`/api/chat/history?session_key=${encodeURIComponent(currentSessionKey)}`, { method: 'DELETE' });
        renderWelcomeChat();
        loadChatSessions();
        SmartStudy.toast('Chat thread cleared.', 'info');
    });

    document.querySelectorAll('[data-prompt-chip]').forEach((btn) => {
        btn.addEventListener('click', () => {
            document.getElementById('chatInput').value = btn.dataset.promptChip;
            document.getElementById('chatInput').focus();
        });
    });

    document.getElementById('chatForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('chatInput');
        const message = input.value.trim();
        if (!message) return;

        const subjectSel = document.getElementById('chatSubjectSelect');
        const subjectId = subjectSel.value || null;
        const subjectName = subjectSel.options[subjectSel.selectedIndex]?.text || 'General';
        const mode = document.getElementById('chatModeSelect').value;

        appendChatBubble('user', message, 'Just now');
        input.value = '';

        const sendBtn = document.getElementById('chatSendBtn');
        sendBtn.disabled = true;
        sendBtn.innerHTML = '<span class="spinner"></span>';

        const typingEl = document.createElement('div');
        typingEl.className = 'chat-bubble assistant';
        typingEl.innerHTML = '<span class="spinner spinner-dark"></span> Thinking...';
        const msgBox = document.getElementById('chatMessages');
        msgBox.appendChild(typingEl);
        msgBox.scrollTop = msgBox.scrollHeight;

        try {
            const res = await SmartStudy.api('/api/chat/send', {
                method: 'POST',
                body: {
                    message,
                    session_key: currentSessionKey,
                    subject_id: subjectId,
                    subject_name: subjectName,
                    mode,
                },
            });
            typingEl.remove();
            appendChatBubble('assistant', res.reply, res.timestamp);
            loadChatSessions();
        } catch (err) {
            typingEl.remove();
            SmartStudy.toast(err.message, 'error');
        } finally {
            sendBtn.disabled = false;
            sendBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send';
        }
    });
});
