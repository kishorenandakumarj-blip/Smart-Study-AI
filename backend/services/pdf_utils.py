"""PDF validation, text extraction, and PDF note export utilities."""

import os
import uuid
from io import BytesIO
from werkzeug.utils import secure_filename
from pypdf import PdfReader
from fpdf import FPDF


def allowed_pdf_file(filename: str, stream) -> bool:
    """Validate both .pdf extension and %PDF- magic header."""
    if not filename or "." not in filename:
        return False
    ext = filename.rsplit(".", 1)[1].lower()
    if ext != "pdf":
        return False
    pos = stream.tell()
    header = stream.read(5)
    stream.seek(pos)
    return header == b"%PDF-"


def save_user_pdf(file_storage, upload_root: str, user_id: int):
    """Save a validated PDF under uploads/<user_id>/ and return metadata."""
    original_name = secure_filename(file_storage.filename) or "document.pdf"
    stored_name = f"{uuid.uuid4().hex}_{original_name}"
    user_dir = os.path.join(upload_root, str(user_id))
    os.makedirs(user_dir, exist_ok=True)
    full_path = os.path.join(user_dir, stored_name)
    file_storage.save(full_path)
    file_size = os.path.getsize(full_path)
    return original_name, stored_name, full_path, file_size


def extract_pdf_text(file_path: str):
    """Extract text and page count from a PDF file using pypdf."""
    reader = PdfReader(file_path)
    pages = []
    for idx, page in enumerate(reader.pages, start=1):
        txt = page.extract_text() or ""
        if txt.strip():
            pages.append(f"--- Page {idx} ---\n{txt.strip()}")
    combined = "\n\n".join(pages).strip()
    return combined, len(reader.pages)


def _latin1_safe(text: str) -> str:
    """Normalize Unicode punctuation so built-in Helvetica PDF font renders cleanly."""
    if not text:
        return ""
    replacements = {
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2013": "-",
        "\u2014": "--",
        "\u2022": "*",
        "\u2026": "...",
        "\u00a0": " ",
        "\u2192": "->",
        "\u2264": "<=",
        "\u2265": ">=",
        "\u2260": "!=",
    }
    for src, dst in replacements.items():
        text = text.replace(src, dst)
    return text.encode("latin-1", errors="replace").decode("latin-1")


def export_note_to_pdf_bytes(
    title: str,
    topic: str,
    note_type: str,
    content: str,
    highlights: list,
    subject_name: str = "General",
) -> BytesIO:
    """Render structured study notes or summaries into a downloadable PDF."""
    pdf = FPDF()
    pdf.set_auto_page_break(auto=True, margin=18)
    pdf.add_page()

    # Header banner
    pdf.set_fill_color(79, 70, 229)
    pdf.rect(0, 0, 210, 28, "F")
    pdf.set_text_color(255, 255, 255)
    pdf.set_font("Helvetica", "B", 16)
    pdf.set_xy(14, 7)
    pdf.cell(0, 8, _latin1_safe("Smart Study AI - Study Notes"), ln=True)
    pdf.set_font("Helvetica", "", 10)
    pdf.set_x(14)
    meta = f"Subject: {subject_name or 'General'}  |  Topic: {topic}  |  Mode: {note_type.replace('_', ' ').title()}"
    pdf.cell(0, 6, _latin1_safe(meta), ln=True)

    pdf.set_y(35)
    pdf.set_text_color(30, 41, 59)
    pdf.set_font("Helvetica", "B", 15)
    pdf.multi_cell(0, 8, _latin1_safe(title or topic))
    pdf.ln(3)

    if highlights:
        pdf.set_fill_color(238, 242, 255)
        pdf.set_draw_color(99, 102, 241)
        pdf.set_font("Helvetica", "B", 11)
        pdf.set_text_color(67, 56, 202)
        pdf.cell(0, 8, _latin1_safe("Key Highlights & Exam Takeaways"), ln=True, fill=True)
        pdf.set_font("Helvetica", "", 10)
        pdf.set_text_color(30, 41, 59)
        for item in highlights:
            pdf.multi_cell(0, 6, _latin1_safe(f"  * {str(item).strip()}"))
        pdf.ln(4)

    pdf.set_font("Helvetica", "", 11)
    pdf.set_text_color(30, 41, 59)
    for raw_line in (content or "").splitlines():
        line = raw_line.strip()
        if not line:
            pdf.ln(3)
            continue
        if line.startswith("### "):
            pdf.ln(2)
            pdf.set_font("Helvetica", "B", 12)
            pdf.set_text_color(79, 70, 229)
            pdf.multi_cell(0, 7, _latin1_safe(line[4:]))
            pdf.set_font("Helvetica", "", 11)
            pdf.set_text_color(30, 41, 59)
        elif line.startswith("## ") or line.startswith("# "):
            pdf.ln(3)
            heading = line.lstrip("#").strip()
            pdf.set_font("Helvetica", "B", 13)
            pdf.set_text_color(55, 48, 163)
            pdf.multi_cell(0, 7, _latin1_safe(heading))
            pdf.set_font("Helvetica", "", 11)
            pdf.set_text_color(30, 41, 59)
        else:
            clean = line.replace("**", "").replace("`", "")
            pdf.multi_cell(0, 6, _latin1_safe(clean))

    buf = BytesIO()
    pdf_bytes = pdf.output()
    if isinstance(pdf_bytes, str):
        pdf_bytes = pdf_bytes.encode("latin-1")
    buf.write(bytes(pdf_bytes))
    buf.seek(0)
    return buf
