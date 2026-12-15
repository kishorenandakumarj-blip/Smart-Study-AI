# Smart Study AI — AI-Powered Learning Web Application

A complete educational SaaS web application built with **HTML5, CSS3, Vanilla JavaScript, Chart.js, Python Flask, MySQL, and Google Gemini API**, organized into separated `frontend/` and `backend/` folders.

## Project Structure

```text
SMART STUDY AI/
├── backend/
│   ├── app.py                  # Flask server, page routes & REST API
│   ├── config.py               # Environment-driven configuration
│   ├── database.sql            # Complete MySQL schema (14 tables)
│   ├── requirements.txt        # Python dependencies
│   ├── .env                    # Local environment variables (API key, DB credentials)
│   ├── .env.example            # Template for .env
│   ├── .gitignore
│   ├── services/
│   │   ├── db.py               # MySQL connection pool & query helpers
│   │   ├── auth_utils.py       # Session guards, password validation, notifications
│   │   ├── gemini_ai.py        # Google Gemini API integration
│   │   ├── pdf_utils.py        # PDF upload validation, pypdf extraction & PDF export
│   │   └── analytics.py        # Streak, dashboard KPI & Chart.js aggregations
│   └── uploads/                # User-scoped PDF storage
│
└── frontend/
    ├── package.json            # npm start script for frontend dev server
    ├── server.js               # Zero-dependency Node static server (port 3000)
    ├── static/
    │   ├── css/                # style.css, dashboard.css, responsive.css
    │   ├── js/                 # main.js, dashboard.js, chatbot.js, quiz.js, planner.js
    │   └── images/             # logo.svg
    └── *.html                  # All 12 standalone HTML5 pages (no Jinja2)
```

## Setup & Local Run Instructions

### 1. Create the MySQL Database
Open **MySQL Workbench** (or MySQL CLI) and run:
```sql
SOURCE backend/database.sql;
```
This creates the `smart_study_ai` database and all 14 tables with primary keys, foreign keys, indexes, and constraints.

### 2. Configure Environment Variables
Edit `backend/.env`:
```env
SECRET_KEY=change-this-to-a-strong-random-string
MYSQL_HOST=localhost
MYSQL_PORT=3306
MYSQL_USER=root
MYSQL_PASSWORD=your_mysql_password
MYSQL_DATABASE=smart_study_ai
GEMINI_API_KEY=your_google_gemini_api_key
GEMINI_MODEL=gemini-2.5-flash
```

### 3. Start the Backend Server (Terminal 1)
```powershell
cd backend
python -m venv venv
.\venv\Scripts\Activate.ps1
pip install -r requirements.txt
python app.py
```
Backend API runs at **http://localhost:5000**.

### 4. Start the Frontend Server (Terminal 2)
```powershell
cd frontend
npm start
```
Frontend runs at **http://localhost:3000**.
