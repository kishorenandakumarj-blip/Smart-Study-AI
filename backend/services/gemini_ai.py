"""Google Gemini Interactions API integration service for Smart Study AI."""

import json
import logging
import re
import time
from google import genai
from google.genai import types
from config import Config

logger = logging.getLogger(__name__)
_MODEL_COOLDOWN_UNTIL = {}
_CACHED_CLIENT = None
_CACHED_API_KEY = None


class GeminiServiceError(Exception):
    """Raised when Gemini API is unconfigured or returns an error."""


def is_gemini_configured() -> bool:
    """Return True when a non-placeholder Gemini API key is present."""
    key = Config.GEMINI_API_KEY
    return bool(key and key != "your_gemini_api_key_here")


def _get_client():
    """Return a reusable Google GenAI client using the configured API key."""
    global _CACHED_CLIENT, _CACHED_API_KEY
    if not is_gemini_configured():
        raise GeminiServiceError(
            "GEMINI_API_KEY is not configured. Add your Google Gemini API key to the .env file."
        )
    if _CACHED_CLIENT is None or _CACHED_API_KEY != Config.GEMINI_API_KEY:
        _CACHED_CLIENT = genai.Client(
            api_key=Config.GEMINI_API_KEY,
            http_options=types.HttpOptions(
                retry_options=types.HttpRetryOptions(attempts=1)
            ),
        )
        _CACHED_API_KEY = Config.GEMINI_API_KEY
    return _CACHED_CLIENT


def _is_transient_capacity_error(exc: Exception) -> bool:
    """Return True when Gemini responds with 429 rate-limit, 503 capacity, or timeout error."""
    msg = str(exc)
    return any(
        code in msg
        for code in ("429", "503", "rate limit", "Rate limit", "service_unavailable", "high demand", "timed out", "Timeout")
    )


def _call_interaction(
    model_name: str,
    prompt: str,
    system_instruction: str,
    json_mode: bool,
    timeout_seconds: float = 25.0,
) -> str:
    """Execute a single Gemini Interactions API call and return output text."""
    client = _get_client()
    thinking = "minimal" if ("lite" in model_name and json_mode) else "low"
    create_kwargs = {
        "model": model_name,
        "input": prompt,
        "generation_config": {
            "temperature": 0.4 if json_mode else 0.65,
            "thinking_level": thinking,
            "max_output_tokens": 2048 if json_mode else 1536,
        },
        "timeout": timeout_seconds,
    }
    if system_instruction:
        create_kwargs["system_instruction"] = system_instruction

    interaction = client.interactions.create(**create_kwargs)
    if getattr(interaction, "status", None) == "failed" or getattr(interaction, "errors", None):
        err_details = "; ".join(str(e) for e in (interaction.errors or [])) or "Interaction failed."
        raise GeminiServiceError(f"Gemini Interactions API error: {err_details}")
    text = (getattr(interaction, "output_text", None) or "").strip()
    if not text:
        raise GeminiServiceError("Gemini returned an empty response. Please try again.")
    return text


def _generate_text(prompt: str, system_instruction: str = None, json_mode: bool = False) -> str:
    """Call Gemini Interactions API using configured model with fast fallback & cooldown."""
    final_system = (system_instruction or "").strip()
    if json_mode:
        json_rule = "Respond ONLY with valid raw JSON matching the requested schema. Do not include markdown fences or extra commentary."
        final_system = f"{final_system} {json_rule}".strip()

    all_candidates = [Config.GEMINI_MODEL]
    for fb in (getattr(Config, "GEMINI_FALLBACK_MODEL", "").strip(), "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"):
        if fb and fb not in all_candidates:
            all_candidates.append(fb)

    now = time.time()
    candidates = [m for m in all_candidates if _MODEL_COOLDOWN_UNTIL.get(m, 0) <= now]
    if not candidates:
        candidates = all_candidates

    last_exc = None
    for idx, model_name in enumerate(candidates):
        has_fallback = idx < len(candidates) - 1
        timeout_sec = 10.0 if (has_fallback and model_name == Config.GEMINI_MODEL) else 25.0
        try:
            return _call_interaction(
                model_name,
                prompt,
                final_system,
                json_mode,
                timeout_seconds=timeout_sec,
            )
        except GeminiServiceError:
            raise
        except Exception as exc:
            last_exc = exc
            if _is_transient_capacity_error(exc):
                cooldown = 300.0 if ("429" in str(exc) or "timed out" in str(exc).lower()) else 90.0
                _MODEL_COOLDOWN_UNTIL[model_name] = time.time() + cooldown
                if has_fallback:
                    logger.warning(
                        "Model %s unavailable (%s); cooling down %.0fs and trying next model.",
                        model_name,
                        type(exc).__name__,
                        cooldown,
                    )
                    continue
            raise GeminiServiceError(f"Gemini API request failed: {exc}") from exc

    raise GeminiServiceError(f"Gemini API request failed: {last_exc}") from last_exc


def _parse_json_response(raw_text: str):
    """Parse JSON safely without truncating inner markdown code fences."""
    cleaned = (raw_text or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*\r?\n?", "", cleaned)
        cleaned = re.sub(r"\r?\n?```\s*$", "", cleaned).strip()

    for candidate in (cleaned,):
        try:
            return json.loads(candidate, strict=False)
        except json.JSONDecodeError:
            pass

    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(cleaned[start : end + 1], strict=False)
        except json.JSONDecodeError:
            pass

    raise GeminiServiceError("Gemini returned malformed JSON. Please try again.")


def chat_tutor(history: list, user_message: str, subject: str = "General", mode: str = "explain") -> str:
    """Run an academic AI tutor turn with conversation history."""
    mode_instructions = {
        "explain": "Provide a clear, structured, and thorough academic explanation.",
        "step_by_step": "Solve the problem step-by-step, showing every intermediate reasoning step clearly.",
        "examples": "Explain the concept using concrete, intuitive real-world and academic examples.",
        "simplify": "Explain this difficult concept simply as if teaching a beginner, using analogies and key takeaways.",
    }
    selected_style = mode_instructions.get(mode, mode_instructions["explain"])
    system_instruction = (
        f"You are Smart Study AI, an expert academic tutor specializing in {subject}. "
        f"{selected_style} Use clean Markdown headings, bullet points, and clear formatting."
    )

    history_lines = []
    for item in history[-10:]:
        speaker = "Student" if item["role"] == "user" else "Tutor"
        history_lines.append(f"{speaker}: {item['message']}")
    history_block = "\n".join(history_lines)

    prompt = (
        f"Subject: {subject}\n\n"
        f"Recent conversation:\n{history_block or '(New conversation)'}\n\n"
        f"Student's new question:\n{user_message}"
    )
    return _generate_text(prompt, system_instruction=system_instruction)


def generate_notes(topic: str, subject: str = "General", note_type: str = "detailed") -> dict:
    """Generate structured academic notes and highlighted key points."""
    style_map = {
        "detailed": "Comprehensive, well-organized study notes with definitions, explanations, examples, and formulas/diagrams in text.",
        "short": "Concise, high-density quick revision notes covering only the essential core concepts.",
        "bullet": "Crisp, hierarchical bullet-point notes optimized for rapid scanning and memorization.",
        "exam": "Exam-oriented notes emphasizing frequently tested concepts, definitions, common pitfalls, and high-yield points.",
    }
    style_desc = style_map.get(note_type, style_map["detailed"])

    prompt = f"""Create study notes for a student.
Subject: {subject}
Topic: {topic}
Style: {style_desc}

Return ONLY valid JSON with this exact schema:
{{
  "title": "Clear title for the notes",
  "content": "Well-formatted Markdown notes with ## headings and bullet points",
  "highlights": ["5 to 7 crucial exam-worthy key points or formulas as short strings"]
}}"""

    raw = _generate_text(
        prompt,
        system_instruction="You are an expert university educator creating structured study notes.",
        json_mode=True,
    )
    data = _parse_json_response(raw)
    raw_content = data.get("content") or data.get("notes") or data.get("body") or ""
    if isinstance(raw_content, list):
        raw_content = "\n".join(f"- {item}" for item in raw_content)
    content = str(raw_content).strip()
    if not content:
        raise GeminiServiceError("Generated notes were empty. Please try again.")
    return {
        "title": str(data.get("title") or f"{topic} ({note_type.title()} Notes)"),
        "content": content,
        "highlights": [str(h) for h in (data.get("highlights") or [])][:10],
    }


def summarize_text(text: str, mode: str = "summary_short") -> dict:
    """Summarize long academic text in the requested format."""
    mode_map = {
        "summary_short": "A concise 1-2 paragraph executive summary capturing the core thesis and main ideas.",
        "summary_detailed": "A thorough section-by-section detailed summary preserving important arguments, facts, and nuances.",
        "summary_key_points": "A structured list of key points, definitions, and takeaways in clean bullet form.",
        "summary_exam": "An exam-oriented summary highlighting likely exam questions, key terms, formulas, and critical distinctions.",
    }
    instruction = mode_map.get(mode, mode_map["summary_short"])
    excerpt = text[:28000]

    prompt = f"""Summarize the following academic text.
Requested style: {instruction}

Text:
\"\"\"{excerpt}\"\"\"

Return ONLY valid JSON with this exact schema:
{{
  "title": "Short descriptive title for this summary",
  "summary": "Markdown-formatted summary matching the requested style",
  "highlights": ["4 to 6 essential key takeaways"]
}}"""

    raw = _generate_text(
        prompt,
        system_instruction="You are an academic research and study assistant.",
        json_mode=True,
    )
    data = _parse_json_response(raw)
    return {
        "title": str(data.get("title") or "Text Summary"),
        "summary": str(data.get("summary") or ""),
        "highlights": [str(h) for h in (data.get("highlights") or [])][:8],
    }


def analyze_pdf_text(extracted_text: str, action: str, question: str = "") -> dict:
    """Analyze extracted PDF text for summary, topics, notes, revision questions, or Q&A."""
    clipped = extracted_text[:32000]

    if action == "qa":
        prompt = f"""Answer the student's question using the uploaded study document below.
If the document does not explicitly cover a part, say so clearly and explain helpfully.

Document content:
\"\"\"{clipped}\"\"\"

Question: {question}"""
        answer = _generate_text(
            prompt,
            system_instruction="You are a precise academic PDF tutor grounding answers in the provided document.",
        )
        return {"answer": answer}

    if action == "summarize":
        prompt = f"""Summarize this study PDF clearly for a student.
Document:
\"\"\"{clipped}\"\"\"

Return ONLY valid JSON:
{{
  "summary": "Comprehensive Markdown summary with overview and section takeaways",
  "important_topics": ["6 to 10 key topics covered in the PDF"]
}}"""
        data = _parse_json_response(_generate_text(prompt, json_mode=True))
        return {
            "summary": str(data.get("summary") or ""),
            "important_topics": [str(t) for t in (data.get("important_topics") or [])],
        }

    if action == "topics":
        prompt = f"""Extract the most important topics, key terms, and concepts from this PDF.
Document:
\"\"\"{clipped}\"\"\"

Return ONLY valid JSON:
{{
  "important_topics": ["8 to 12 clearly phrased topics/concepts ordered by importance"]
}}"""
        data = _parse_json_response(_generate_text(prompt, json_mode=True))
        return {"important_topics": [str(t) for t in (data.get("important_topics") or [])]}

    if action == "notes":
        prompt = f"""Convert this PDF into well-structured study notes with highlights.
Document:
\"\"\"{clipped}\"\"\"

Return ONLY valid JSON:
{{
  "title": "Study notes title",
  "content": "Detailed Markdown study notes",
  "highlights": ["5 to 7 critical highlights"]
}}"""
        data = _parse_json_response(_generate_text(prompt, json_mode=True))
        return {
            "title": str(data.get("title") or "PDF Study Notes"),
            "content": str(data.get("content") or ""),
            "highlights": [str(h) for h in (data.get("highlights") or [])],
        }

    if action == "revision_questions":
        prompt = f"""Generate high-yield exam revision questions and brief model answers based on this PDF.
Document:
\"\"\"{clipped}\"\"\"

Return ONLY valid JSON:
{{
  "revision_questions": [
    {{"question": "Question text", "answer": "Concise model answer"}}
  ]
}}"""
        data = _parse_json_response(_generate_text(prompt, json_mode=True))
        items = data.get("revision_questions") or []
        cleaned = [
            {"question": str(i.get("question", "")), "answer": str(i.get("answer", ""))}
            for i in items
            if isinstance(i, dict) and i.get("question")
        ]
        return {"revision_questions": cleaned}

    raise GeminiServiceError(f"Unsupported PDF analysis action: {action}")


def generate_quiz_questions(subject: str, topic: str, difficulty: str, num_questions: int) -> list:
    """Generate MCQ questions with explanations via Gemini."""
    prompt = f"""Generate exactly {num_questions} multiple-choice questions for a student.
Subject: {subject}
Topic: {topic}
Difficulty: {difficulty}

Rules:
- Each question must have 4 distinct options (A, B, C, D).
- Exactly one option is correct ('A', 'B', 'C', or 'D').
- Include a concise, educational explanation for why the correct answer is right.

Return ONLY valid JSON:
{{
  "questions": [
    {{
      "question_text": "...",
      "option_a": "...",
      "option_b": "...",
      "option_c": "...",
      "option_d": "...",
      "correct_option": "A",
      "explanation": "..."
    }}
  ]
}}"""
    data = _parse_json_response(
        _generate_text(
            prompt,
            system_instruction="You are an academic assessment designer creating accurate MCQs.",
            json_mode=True,
        )
    )
    questions = []
    for q in (data.get("questions") or [])[:num_questions]:
        correct = str(q.get("correct_option", "A")).strip().upper()
        if correct not in {"A", "B", "C", "D"}:
            correct = "A"
        questions.append(
            {
                "question_text": str(q.get("question_text", "")),
                "option_a": str(q.get("option_a", "")),
                "option_b": str(q.get("option_b", "")),
                "option_c": str(q.get("option_c", "")),
                "option_d": str(q.get("option_d", "")),
                "correct_option": correct,
                "explanation": str(q.get("explanation", "")),
            }
        )
    return questions


def generate_flashcards(subject: str, topic: str, count: int = 8) -> list:
    """Generate Q&A flashcards for active recall."""
    prompt = f"""Generate {count} active-recall study flashcards.
Subject: {subject}
Topic: {topic}

Return ONLY valid JSON:
{{
  "flashcards": [
    {{"question": "Focused prompt or concept question", "answer": "Clear, concise, accurate answer"}}
  ]
}}"""
    data = _parse_json_response(
        _generate_text(
            prompt,
            system_instruction="You are an expert spaced-repetition tutor.",
            json_mode=True,
        )
    )
    cards = []
    for c in (data.get("flashcards") or [])[:count]:
        if c.get("question") and c.get("answer"):
            cards.append({"question": str(c["question"]), "answer": str(c["answer"])})
    return cards


def generate_study_plan(
    subjects: list,
    daily_hours: float,
    start_date: str,
    plan_scope: str = "weekly",
    focus_notes: str = "",
) -> list:
    """Generate a personalized daily/weekly/revision study schedule."""
    subj_summary = [
        {
            "name": s["name"],
            "exam_date": str(s["exam_date"]) if s.get("exam_date") else "Not set",
            "target_hours": float(s.get("target_hours") or 10),
        }
        for s in subjects
    ]
    days_count = 1 if plan_scope == "daily" else 7

    prompt = f"""Build a realistic, balanced {plan_scope} study schedule starting on {start_date} across {days_count} day(s).
Student's available study hours per day: {daily_hours}
Subjects and exam dates: {json.dumps(subj_summary)}
Extra student preferences: {focus_notes or 'Prioritize upcoming exams and include spaced revision.'}

Return ONLY valid JSON:
{{
  "tasks": [
    {{
      "title": "Specific study task title",
      "subject_name": "Exact matching subject name from list",
      "plan_type": "daily|weekly|revision",
      "scheduled_date": "YYYY-MM-DD",
      "start_time": "HH:MM",
      "end_time": "HH:MM",
      "duration_hours": 1.5,
      "priority": "low|medium|high",
      "description": "What to study and how to practice"
    }}
  ]
}}"""
    data = _parse_json_response(
        _generate_text(
            prompt,
            system_instruction="You are an academic coach creating realistic, prioritized study timetables.",
            json_mode=True,
        )
    )
    return data.get("tasks") or []


def generate_dashboard_recommendations(stats_summary: dict) -> list:
    """Generate personalized AI study recommendations from the student's database metrics."""
    prompt = f"""Based on this student's real learning metrics, give 3 actionable, motivating study recommendations.
Metrics: {json.dumps(stats_summary)}

Return ONLY valid JSON:
{{
  "recommendations": [
    {{
      "title": "Short recommendation title",
      "tip": "1-2 sentence actionable advice referencing their subjects or metrics",
      "action_label": "Short button label e.g. Start Quiz / Open Planner / Review Notes",
      "action_url": "/quiz or /study-planner or /notes or /flashcards or /chatbot"
    }}
  ]
}}"""
    data = _parse_json_response(
        _generate_text(
            prompt,
            system_instruction="You are Smart Study AI giving personalized, concise academic coaching.",
            json_mode=True,
        )
    )
    allowed_urls = {"/quiz", "/study-planner", "/notes", "/flashcards", "/chatbot", "/pdf-analyzer", "/progress"}
    recs = []
    for r in (data.get("recommendations") or [])[:4]:
        url = str(r.get("action_url", "/study-planner"))
        if url not in allowed_urls:
            url = "/study-planner"
        recs.append(
            {
                "title": str(r.get("title", "Keep Studying")),
                "tip": str(r.get("tip", "")),
                "action_label": str(r.get("action_label", "Explore")),
                "action_url": url,
            }
        )
    return recs
