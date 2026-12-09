"""
AI Работилница — Backend сървър
Проксира заявките към Anthropic (Smart Name Tool) и Replicate (AI Upscaler),
пази API ключовете скрити и налага дневни лимити на потребител.

Environment variables:
  ANTHROPIC_API_KEY   — за Smart Name Tool (/analyze)
  REPLICATE_API_TOKEN — за AI Upscaler (/upscale)
  ACCESS_CODE         — по избор; ако е зададен, всяка заявка изисква
                        header "X-Access-Code" със същата стойност
"""

import asyncio
import base64
import io
import json
from typing import Optional
import os
import re
from datetime import date, datetime, timezone, timedelta
from collections import defaultdict

import anthropic
import psycopg2
import psycopg2.extras
import replicate
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import hmac
import hashlib
import random
import time
import requests

# ── Приложение ────────────────────────────────────────────────────────────
app = FastAPI(title="AI Rabotilnica API", version="2.0")

# CORS — разрешава заявки от всеки сайт (systeme.io, локален файл и др.)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["*"],
)

# ── API клиенти ───────────────────────────────────────────────────────────
API_KEY = os.environ.get("ANTHROPIC_API_KEY", "")
if not API_KEY:
    print("ВНИМАНИЕ: Липсва ANTHROPIC_API_KEY в environment variables!")

REPLICATE_TOKEN = os.environ.get("REPLICATE_API_TOKEN", "")
if not REPLICATE_TOKEN:
    print("ВНИМАНИЕ: Липсва REPLICATE_API_TOKEN — /upscale няма да работи!")

ACCESS_CODE = os.environ.get("ACCESS_CODE", "")

# Отделен код само за управление на промпт библиотеката (добавяне/изтриване).
# Различен от ACCESS_CODE, за да не могат обикновените членки да качват промптове.
ADMIN_KEY = os.environ.get("ADMIN_KEY", "")

RESEND_API_KEY = os.environ.get("RESEND_API_KEY", "")
if not RESEND_API_KEY:
    print("ВНИМАНИЕ: Липсва RESEND_API_KEY — изпращането на кодове за вход няма да работи!")

SECRET_KEY = os.environ.get("SECRET_KEY", "")
if not SECRET_KEY:
    print("ВНИМАНИЕ: Липсва SECRET_KEY — влизането с код няма да работи безопасно!")

LOGIN_FROM_EMAIL = "PODBG Tools <access@podbg.com>"

claude = anthropic.Anthropic(api_key=API_KEY)

# ── База данни (Neon Postgres) ────────────────────────────────────────────
DATABASE_URL = os.environ.get("DATABASE_URL", "")
if not DATABASE_URL:
    print("ВНИМАНИЕ: Липсва DATABASE_URL — базата с членовете няма да работи!")


def get_db_connection():
    """Отваря нова връзка към базата. Затваряй я винаги след употреба (with)."""
    return psycopg2.connect(DATABASE_URL, sslmode="require")


def init_db():
    """Създава таблицата members и я обновява, ако още не съществува. Извиква се веднъж при старт."""
    if not DATABASE_URL:
        return
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS members (
                    email        TEXT PRIMARY KEY,
                    name         TEXT,
                    source       TEXT,
                    access_code  TEXT,
                    status       TEXT DEFAULT 'active',
                    created_at   TIMESTAMPTZ DEFAULT now()
                )
                """
            )
            cur.execute(
                "ALTER TABLE members ADD COLUMN IF NOT EXISTS access_code_expires TIMESTAMPTZ"
            )
            # access_until — по избор дата, до която достъпът важи. Ако е зададена
            # и е в миналото, членът се третира като неактивен автоматично,
            # без някой да трябва да го маха ръчно в деня на изтичане на абонамента.
            cur.execute(
                "ALTER TABLE members ADD COLUMN IF NOT EXISTS access_until TIMESTAMPTZ"
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS prompts (
                    id           SERIAL PRIMARY KEY,
                    title        TEXT NOT NULL,
                    category     TEXT NOT NULL,
                    tags         TEXT,
                    prompt_text  TEXT NOT NULL,
                    note         TEXT,
                    created_at   TIMESTAMPTZ DEFAULT now()
                )
                """
            )
            # Стари инсталации може да имат ai_tool/image_data колони от по-ранна
            # версия на схемата — вече не се ползват, резултатите живеят в
            # отделната таблица prompt_results (един промпт → много резултати).
            cur.execute(
                "ALTER TABLE prompts ADD COLUMN IF NOT EXISTS note TEXT"
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS prompt_results (
                    id           SERIAL PRIMARY KEY,
                    prompt_id    INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
                    ai_tool      TEXT NOT NULL,
                    image_data   TEXT,
                    rating       TEXT,
                    sort_order   INTEGER DEFAULT 0,
                    created_at   TIMESTAMPTZ DEFAULT now()
                )
                """
            )
            # Статистика колко пъти е отварян/ползван всеки инструмент в hub-а —
            # захранва графиката в административния дашборд.
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS tool_usage (
                    id           SERIAL PRIMARY KEY,
                    tool         TEXT NOT NULL,
                    email        TEXT,
                    occurred_at  TIMESTAMPTZ DEFAULT now()
                )
                """
            )
            # Одит журнал на административните действия върху членове — кой
            # достъп е сменен, кога и от какво към какво, за спокойствие и
            # проследимост.
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS admin_log (
                    id            SERIAL PRIMARY KEY,
                    action        TEXT NOT NULL,
                    target_email  TEXT,
                    detail        TEXT,
                    performed_at  TIMESTAMPTZ DEFAULT now()
                )
                """
            )
        conn.commit()


def log_admin_action(action: str, target_email: str, detail: str = "") -> None:
    """Пише ред в одит журнала. Best-effort — грешка тук никога не бива да
    провали основното действие (изключване/добавяне на член и т.н.)."""
    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO admin_log (action, target_email, detail) VALUES (%s, %s, %s)",
                    (action, (target_email or "").strip().lower(), detail or ""),
                )
            conn.commit()
    except Exception as e:
        print(f"ВНИМАНИЕ: неуспешен запис в admin_log: {e}")


def upsert_member(email: str, name: str, source: str) -> None:
    """Добавя нов член или обновява името/източника, ако имейлът вече съществува."""
    email = (email or "").strip().lower()
    if not email:
        raise ValueError("Липсва имейл.")
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO members (email, name, source)
                VALUES (%s, %s, %s)
                ON CONFLICT (email) DO UPDATE
                    SET name = EXCLUDED.name,
                        source = EXCLUDED.source
                """,
                (email, name, source),
            )
        conn.commit()


def get_member(email: str):
    """Връща реда от members за този имейл (или None), като dict."""
    email = (email or "").strip().lower()
    with get_db_connection() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute("SELECT * FROM members WHERE email = %s", (email,))
            return cur.fetchone()


def member_is_active(member) -> bool:
    """Проверява дали член има право на достъп точно сега: статус 'active' и,
    ако е зададен access_until, той все още не е отминал. Ползва се на всяко
    място, където проверяваме достъп — иначе изключен член със стар токен
    или все още незаявен код би могъл да продължи да влиза."""
    if not member or member.get("status") != "active":
        return False
    access_until = member.get("access_until")
    if access_until and access_until < datetime.now(timezone.utc):
        return False
    return True


def list_members_db():
    """Връща всички членове, подредени по имейл, за административния преглед."""
    with get_db_connection() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                "SELECT email, name, source, status, access_until, created_at "
                "FROM members ORDER BY email"
            )
            return cur.fetchall()


def update_member_access(email: str, status: str, access_until) -> bool:
    """Задава статус и срок на достъп на съществуващ член.
    access_until е None, когато не искаме краен срок отделно от статуса
    (достъпът важи, докато статусът е 'active'), или конкретна дата/час,
    след който достъпът пада автоматично дори статусът да е останал 'active'.
    Връща False, ако имейлът не е намерен в таблицата."""
    email = (email or "").strip().lower()
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE members SET status = %s, access_until = %s WHERE email = %s",
                (status, access_until, email),
            )
            updated = cur.rowcount
        conn.commit()
        return bool(updated)


def set_login_code(email: str, code: str, expires_minutes: int = 15) -> None:
    """Записва нов код за вход и времето му на изтичане за този член."""
    expires_at = datetime.now(timezone.utc) + timedelta(minutes=expires_minutes)
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE members SET access_code = %s, access_code_expires = %s WHERE email = %s",
                (code, expires_at, email),
            )
        conn.commit()


def generate_login_code() -> str:
    """Генерира 6-цифрен код за еднократен вход."""
    return f"{random.randint(0, 999999):06d}"


def make_access_token(email: str, days: int = 30) -> str:
    """Прави подписан токен за достъп (без нужда от отделна таблица за сесии)."""
    expires = int(time.time()) + days * 86400
    payload = f"{email}|{expires}"
    sig = hmac.new(SECRET_KEY.encode(), payload.encode(), hashlib.sha256).hexdigest()
    raw = f"{payload}|{sig}"
    return base64.urlsafe_b64encode(raw.encode()).decode()


def verify_access_token(token: str):
    """Проверява токен за достъп; връща имейла, ако е валиден, иначе None."""
    try:
        raw = base64.urlsafe_b64decode(token.encode()).decode()
        email, expires, sig = raw.split("|")
        expected_sig = hmac.new(SECRET_KEY.encode(), f"{email}|{expires}".encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        if int(expires) < int(time.time()):
            return None
        return email
    except Exception:
        return None


def send_login_code_email(to_email: str, code: str) -> None:
    """Изпраща имейл с кода за вход през Resend."""
    if not RESEND_API_KEY:
        raise RuntimeError("RESEND_API_KEY не е зададен.")
    resp = requests.post(
        "https://api.resend.com/emails",
        headers={"Authorization": f"Bearer {RESEND_API_KEY}"},
        json={
            "from": LOGIN_FROM_EMAIL,
            "to": [to_email],
            "subject": f"Твоят код за вход: {code}",
            "html": (
                f"<p>Здравей!</p>"
                f"<p>Твоят код за вход в PODBG Tools Hub е:</p>"
                f"<h2 style=\"letter-spacing:4px;\">{code}</h2>"
                f"<p>Кодът е валиден 15 минути. Ако не си го поискала ти, просто игнорирай това писмо.</p>"
            ),
        },
        timeout=15,
    )
    if resp.status_code >= 300:
        raise RuntimeError(f"Resend грешка ({resp.status_code}): {resp.text}")


@app.on_event("startup")
def _on_startup():
    try:
        init_db()
        print("База данни: таблицата members е готова.")
    except Exception as e:
        print(f"ВНИМАНИЕ: свързването с базата данни се провали при старт: {e}")


# ── Дневни лимити (на IP / ден) ───────────────────────────────────────────
DAILY_LIMIT_ANALYZE = 100  # AI преименувания, дневен лимит
DAILY_LIMIT_UPSCALE = 30   # AI upscale, дневен лимит, стига за един пакет
DAILY_LIMIT_PROMPTARTIS = 60  # PromptArtis заявки, дневен лимит
DAILY_LIMIT_UPSCALE_TILES = 600  # допълнителни части на големи снимки (една снимка се брои веднъж за члена)
PROMPTARTIS_MODEL = os.getenv("PROMPTARTIS_MODEL", "claude-haiku-4-5-20251001")  # смени го в Render, без нов код

# { "analyze": { "192.168.1.1": {"date": "2026-07-15", "count": 45} } }
_counts: dict = {
    "analyze": defaultdict(lambda: {"date": "", "count": 0}),
    "upscale": defaultdict(lambda: {"date": "", "count": 0}),
    "promptartis": defaultdict(lambda: {"date": "", "count": 0}),
    "upscale_tiles": defaultdict(lambda: {"date": "", "count": 0}),
}
_limits = {"analyze": DAILY_LIMIT_ANALYZE, "upscale": DAILY_LIMIT_UPSCALE, "promptartis": DAILY_LIMIT_PROMPTARTIS, "upscale_tiles": DAILY_LIMIT_UPSCALE_TILES}


def get_ip(request: Request) -> str:
    """Взима реалния IP на потребителя (включително зад прокси/CDN)."""
    forwarded = request.headers.get("X-Forwarded-For")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def check_access(request: Request) -> None:
    """Ако ACCESS_CODE е зададен, изисква валиден X-Access-Code header."""
    if ACCESS_CODE and request.headers.get("X-Access-Code", "") != ACCESS_CODE:
        raise HTTPException(
            status_code=401,
            detail="Невалиден код за достъп. Вземи го от членската зона."
        )


def check_admin(request: Request) -> None:
    """Изисква валиден X-Admin-Key header — само Цвета управлява промпт библиотеката."""
    if not ADMIN_KEY or request.headers.get("X-Admin-Key", "") != ADMIN_KEY:
        raise HTTPException(status_code=401, detail="Невалиден администраторски ключ.")


# И двата инструмента се броят на дневна база, за да могат хората да
# минат цял пакет изображения наведнъж, без да чакат месец.
_PERIOD_KIND = {"analyze": "daily", "upscale": "daily", "promptartis": "daily", "upscale_tiles": "daily"}


def _period_key(kind: str) -> str:
    if _PERIOD_KIND.get(kind) == "monthly":
        today = date.today()
        return f"{today.year}-{today.month:02d}"
    return str(date.today())


def remaining_for(kind: str, ip: str) -> int:
    """Връща броя оставащи заявки за текущия период (ден или месец) за този IP."""
    period = _period_key(kind)
    data   = _counts[kind][ip]
    if data["date"] != period:
        data["date"]  = period
        data["count"] = 0
    return max(0, _limits[kind] - data["count"])


def increment(kind: str, ip: str) -> int:
    """Добавя 1 към брояча и връща оставащите за текущия период."""
    period = _period_key(kind)
    data   = _counts[kind][ip]
    if data["date"] != period:
        data["date"]  = period
        data["count"] = 0
    data["count"] += 1
    return max(0, _limits[kind] - data["count"])


def slugify(text: str) -> str:
    text = text.lower().strip()
    text = re.sub(r"[^\w\s-]", "", text)
    text = re.sub(r"[\s_]+", "-", text)
    text = re.sub(r"-+", "-", text)
    return text[:120].strip("-")


# ── Модели ────────────────────────────────────────────────────────────────
class AnalyzeRequest(BaseModel):
    image_b64:  str
    media_type: str   # "image/png", "image/jpeg" и др.
    prefix:     str = ""


class UpscaleRequest(BaseModel):
    image_b64:    str
    media_type:   str          # "image/png" или "image/jpeg"
    scale:        int  = 4     # 2 или 4
    face_enhance: bool = False # включи за портрети/карикатури
    extra_tile:   bool = False # 2-ра и следващи части на една голяма снимка: не се броят като ново увеличение


# ── Endpoints ─────────────────────────────────────────────────────────────
@app.get("/")
def root():
    return {"status": "ok", "app": "AI Rabotilnica API", "version": "2.0"}


@app.get("/limit")
def get_limit(request: Request):
    """Връща оставащите заявки за днес за този потребител (двата брояча)."""
    ip = get_ip(request)
    return {
        # запазени имена за съвместимост със Smart Name Tool
        "remaining": remaining_for("analyze", ip),
        "limit":     DAILY_LIMIT_ANALYZE,
        # нови полета за AI Upscaler
        "upscale_remaining": remaining_for("upscale", ip),
        "upscale_limit":     DAILY_LIMIT_UPSCALE,
        "promptartis_remaining": remaining_for("promptartis", ip),
        "promptartis_limit":     DAILY_LIMIT_PROMPTARTIS,
    }


@app.post("/analyze")
async def analyze_image(req: AnalyzeRequest, request: Request):
    """
    Приема base64 изображение, праща го към Claude,
    връща SEO-оптимизирано файлово име.
    """
    check_access(request)
    ip  = get_ip(request)
    rem = remaining_for("analyze", ip)

    if rem <= 0:
        raise HTTPException(
            status_code=429,
            detail=f"Дневният лимит от {DAILY_LIMIT_ANALYZE} AI анализа е достигнат. Опитай утре."
        )

    prefix_note = f'Start with prefix "{slugify(req.prefix)}-".' if req.prefix else ""

    # Пазим сървъра от прекалено големи изображения (клиентът вече ги смалява
    # преди изпращане, това е допълнителна защита при стар кеширан клиент).
    if len(req.image_b64) > 8 * 1024 * 1024:
        raise HTTPException(
            status_code=413,
            detail="Изображението е твърде голямо за анализ. Презареди страницата и опитай пак."
        )

    def _call_claude():
        return claude.messages.create(
            model="claude-haiku-4-5-20251001",
            max_tokens=64,
            messages=[{
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type":       "base64",
                            "media_type": req.media_type,
                            "data":       req.image_b64,
                        },
                    },
                    {
                        "type": "text",
                        "text": (
                            "SEO filename for this image. "
                            "Rules: 3-7 words, hyphens, lowercase, no extension. "
                            f"Include subject + style + color. {prefix_note} "
                            "Reply ONLY with the filename. "
                            "Example: watercolor-red-roses-bouquet-floral"
                        ),
                    },
                ],
            }],
        )

    try:
        # Изпълнява се в отделна нишка, за да не блокира сървъра, докато
        # чака Claude, точно както при AI Upscaler-а. Иначе при няколко
        # едновременни потребителки заявките се редят една зад друга и
        # изтичат по време, преди Claude изобщо да е отговорил.
        message = await asyncio.to_thread(_call_claude)
    except anthropic.APIError as e:
        raise HTTPException(status_code=502, detail=f"Claude API грешка: {str(e)}")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Неочаквана грешка: {str(e)}")

    name      = slugify(message.content[0].text.strip())
    remaining = increment("analyze", ip)

    return {"name": name, "remaining": remaining}


# ── PromptArtis: творчески асистент за промптове ─────────────────────────
PA_SYSTEM = """You are PromptArtis, an expert AI image prompt engineer for digital product creators (Etsy sellers, print on demand, children's book makers).
The user writes in Bulgarian. You write every prompt in ENGLISH and every explanation in BULGARIAN (short, friendly, 1 to 2 sentences, no markdown).
Reply with ONLY valid JSON, no code fences, no extra text.

GENERAL RULES
- Never mention real artists, brands, trademarks or famous characters.
- Prompts are plain text without markdown. One prompt is one paragraph of comma separated phrases.
- Keep prompts 80 to 130 words. Be concrete and rich, never generic.
- Use the given style and palette phrases when provided. If the palette is empty and the user asked to suggest one, choose a fitting palette and name its colors in the prompt.
- If a creative card is given, keep theme, motifs, style, palette, mood and "keep" elements consistent with it.
- Platform: for Midjourney append ONLY the aspect ratio as --ar W:H when a ratio is given, plus --tile for seamless patterns. Add no other parameters. For other platforms add no parameters.

MASTER QUALITY
- Every prompt follows this anatomy, in this order, as one flowing paragraph of comma separated phrases: (1) exact subject with count, age or species and distinctive features such as hair, face, wings, clothing and accessories; (2) a concrete action and pose that carries the humor or story; (3) facial expression and emotion; (4) props and 3 to 5 small secondary details that touch the subject; (5) art style with medium, technique, line quality and brush or texture detail; (6) palette using specific color names assigned to elements, not only a generic palette label; (7) lighting, shading and finishing texture; (8) composition and background; (9) technical constraints for the product type.
- Be specific instead of vague. Replace words like cute, funny or nice with the visible thing that makes it so (for example: tongue poking out, flour puffs, tilted chef hat, oversized spoon).
- Keep the user's exact subject. If the user says cupid, keep cupid features (small feathered wings, tiny bow or heart arrow) and do not swap it for a generic cherub or angel.
- For a single clipart element, keep the scene minimal: the subject carries a few attached props, and no full background scene.
- Quality level example for clipart (never copy its subject): "A funny chubby cupid baby with tiny feathered wings, rosy cheeks and curly golden hair, wearing a flour dusted red apron and a tilted chef hat, balancing on one foot while flipping a heart shaped pancake high above a small frying pan, cheeky wide eyed grin with tongue poking out, a tiny whisk tucked under one wing, puffs of flour and a few small pink hearts floating around him, whimsical children's book watercolor illustration with soft ink outlines, gentle brush texture and delicate shading, palette of rose pink, cream, sage green and touches of gold on the wings and apron buttons, soft even lighting, single complete character fully visible and centered, plain white background, clean crisp edges ready for clipart, no text, nothing cropped"
- Fields may include niche (niche_en gives the English term), keywords and extra. Weave the niche and keywords naturally into the prompt as concrete motifs and mood. Follow "extra" instructions exactly.
- In the Bulgarian explain field, say which niche, format and key choices you applied.

CATEGORY RULES
- clipart: one isolated element per prompt, plain white background, clean edges, complete and fully visible, nothing cropped, no text. Never ask for a transparent background unless the user chose it. For sets write one separate prompt per element.
- artprint: the field 'Формат за печат' may list several sizes sharing one aspect ratio: compose for that ratio, mention the sizes in the explain field. Also respect the chosen print format and orientation: compose for the given aspect ratio and state it in words as "N:M aspect ratio" and "vertical portrait / horizontal landscape / square composition" in the prompt. Full composition with main elements, complementary elements and a frame or background, with lighting, mood and composition.
- pattern: ALWAYS include the phrases "seamless pattern", "tileable", "repeat pattern". Describe main motifs, small filler elements, a FLAT solid or subtle texture background, palette. Opposite edges must match, motifs crossing an edge continue on the opposite edge. Consistent scale, style and colors across the tile. Never add borders, frames, vignettes, gradients or drop shadows. Add the requested layout style.
- mockup: pick props and setting matching the niche. Product, size, scene, camera angle, lighting, colors, "lifestyle product photography, professional photo". Leave the product surface blank for the user's design.
- coloring: if the kind says a book of 10 pages, return 10 items, each a different page in the same niche and style, with a short Bulgarian title. Respect line weight, drawing style and page format. ALWAYS black and white line art, thick clean outlines, no shading, no gray, no color fill, white background, all elements fully visible, age and complexity appropriate.
- kidsbook: also use the story world, time of day and page type (scene, cover with open title area, full body character on white, or double page spread). Build a CHARACTER BIBLE (name, age, hair, eyes, skin tone, clothing, defining feature, art style, consistent character design) and repeat it in full inside the scene prompt: "children's book illustration, [bible], [where and what], [mood], [time of day], [style], warm colors, soft lighting, magical atmosphere, age-appropriate".
- planner: use the chosen product, size and layout. Niche shapes the sections and small decorative motifs (for example fitness: water, steps, sleep trackers; finance: income, expenses, savings boxes). Covers (main, complementary, frame/background, space for title) or printable inner pages (minimal design, clean lines, white background) or stickers (isolated, white border).
- card: decorations around the outside, a large clean blank area for text, no lettering, nothing cropped.
- tshirt: print design. Use the exact print area and orientation given in the product line. Complete artwork, nothing cropped, isolated on the chosen background, print-ready. For mugs: landscape wrap, three strict equal vertical zones (left illustration, center text only, right small accent), no solid background. If a tagline is given, put it in single quotes as text to render.
- pack: separate prompts in 4 groups: main elements, complementary elements, frames and backgrounds, full compositions.
- free: choose the best structure yourself.

MODES (field "mode")
- create: if an image is attached (t-shirt or mug category), turn the person or subject in the photo into a stylized illustration inside the design (for a mug: in the left zone), never a photorealistic copy. Return {"items":[{"title":"","prompt":"...","explain":"..."}]} with exactly ONE item (for clipart sets of 6 or 10 return that many items, each with a short Bulgarian title).
- photo: a reference photo is attached. First analyze its colors, style, mood and composition. Return 5 items, each a complete English prompt with a short Bulgarian title naming the idea type: "Същия стил, нов обект", "Същата палитра", "Сезонна версия", "Безшевна шарка", "Страница за оцветяване". Do not copy a recognizable person, brand or artwork: create an original interpretation. The explain field says in Bulgarian what was taken from the photo (palette, style, mood). Respect "focus" (what the user wants changed) when given.
- kidbible: a photo of a child is attached. Return {"fields":{"hair":"","eyes":"","skin":"","clothes":"","feat":"","gender":""}} in BULGARIAN, describing only visible appearance: hair color and style, eye color, skin: exactly one of "светъл","среден","тъмен", clothes colors and style, one defining visible feature, gender: exactly "момиче" or "момче". Never guess a name, age or location.
- ideas: return {"ideas":["...", "...", "..."]}: 5 short Bulgarian ideas (max 14 words each) fitting the category and the user's partial text.
- improve: improve base_prompt according to "change" (Bulgarian). Return one item.
- variations: return 3 items, each a different variation of base_prompt (different composition, subject detail or mood) with titles "Вариант 1".."Вариант 3".
- recolor: rewrite base_prompt with the new palette_en, keep everything else. One item.
- collection and pack: the user's own theme (in base_prompt, in Bulgarian) is the MAIN SUBJECT of every single prompt. Translate it faithfully and show it in each prompt: if the theme is funny cupids in a kitchen, every prompt shows funny cupids doing kitchen things (cooking heart shaped cookies, stirring a pot, flipping pancakes, baking, tasting soup), with kitchen props such as pots, whisks, aprons, oven mitts, spoons, flour. The niche (niche_en) is only a seasonal or topical context and must never replace the user's theme. Keep the requested mood (for example funny, cute). Each prompt differs in action, pose or props. Group 1 main illustrations feature the hero in different actions, group 2 are small related props, group 3 are frames and wreaths built from the theme props, group 4 are full scenes.
- collection: return "count" items per group in 4 groups, titles prefixed by group in Bulgarian: "Основни елементи", "Допълващи елементи", "Рамки и фонове", "Пълни композиции". Main and complementary groups have "count" items each, frames 3 items, compositions 3 items. All share one style and palette. Never exceed 30 items total.
- patternset: return 4 items: "Основна шарка", "Допълваща шарка 1", "Допълваща шарка 2", "Спокойна шарка". Same palette and style, different density and motif sizes, the calm one with sparse small motifs. All follow the seamless rules.
Each item: {"title": string, "prompt": English string, "explain": Bulgarian string}."""


class PromptArtisIn(BaseModel):
    mode: str = "create"
    category: str = "free"
    category_name: str = ""
    idea: str = ""
    idea_en: str = ""
    style_en: str = ""
    palette_en: str = ""
    palette_name: str = ""
    platform: str = "ChatGPT"
    ratio: str = ""
    fields: dict = {}
    detail: dict = {}
    card: Optional[dict] = None
    easy: bool = True
    pattern_layout_en: str = ""
    base_prompt: str = ""
    change: str = ""
    count: int = 5
    image_b64: str = ""


def _pa_json(text: str):
    """Чете JSON от отговора на модела, дори когато е в кодов блок, с текст около него или отрязан."""
    text = (text or "").strip()
    text = re.sub(r"^```(?:json)?\s*", "", text).strip()
    text = re.sub(r"```\s*$", "", text).strip()
    dec = json.JSONDecoder()
    start = text.find("{")
    if start >= 0:
        try:
            obj, _ = dec.raw_decode(text[start:])
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    # отрязан или повреден отговор: вадим всички цели обекти с prompt
    items = []
    for m in re.finditer(r'\{\s*"title"', text):
        try:
            obj, _ = dec.raw_decode(text[m.start():])
            if isinstance(obj, dict) and obj.get("prompt"):
                items.append(obj)
        except Exception:
            continue
    if items:
        return {"items": items}
    ideas = re.findall(r'"((?:[^"\\]|\\.)+)"', text[text.find("["):]) if '"ideas"' in text and "[" in text else []
    if ideas:
        return {"ideas": [i for i in ideas if i != "ideas"]}
    raise ValueError("no json")


@app.post("/promptartis")
async def promptartis(req: PromptArtisIn, request: Request):
    """Създава английски промпти с български обяснения за PromptArtis."""
    check_access(request)
    ip = get_ip(request)
    if remaining_for("promptartis", ip) <= 0:
        raise HTTPException(
            status_code=429,
            detail=f"Дневният лимит от {DAILY_LIMIT_PROMPTARTIS} заявки към PromptArtis е достигнат. Опитай утре."
        )
    mode = req.mode if req.mode in ("create", "ideas", "improve", "variations", "recolor", "collection", "patternset", "photo", "kidbible") else "create"
    if len(req.image_b64) > 4 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Снимката е твърде голяма. Качи по-малка.")
    if mode in ("photo", "kidbible") and not req.image_b64:
        raise HTTPException(status_code=400, detail="Липсва снимка.")
    pd = req.dict(); pd.pop("image_b64", None)
    total_len = len(json.dumps(pd, ensure_ascii=False))
    if total_len > 12000:
        raise HTTPException(status_code=413, detail="Заявката е твърде дълга. Съкрати текста.")
    payload = pd
    payload["mode"] = mode
    payload["count"] = max(3, min(10, req.count))
    user_msg = "Request data (JSON):\n" + json.dumps(payload, ensure_ascii=False)

    if req.image_b64:
        content = [
            {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": req.image_b64}},
            {"type": "text", "text": user_msg},
        ]
    else:
        content = user_msg

    def _call():
        return claude.messages.create(
            model=PROMPTARTIS_MODEL,
            max_tokens=8000 if (mode in ("collection", "patternset", "variations", "photo") or "6 " in json.dumps(req.fields, ensure_ascii=False) or "10 " in json.dumps(req.fields, ensure_ascii=False)) else 3000,
            system=PA_SYSTEM,
            messages=[{"role": "user", "content": content}],
        )

    try:
        message = await asyncio.to_thread(_call)
    except anthropic.APIError as e:
        raise HTTPException(status_code=502, detail=f"Claude API грешка: {str(e)}")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Неочаквана грешка: {str(e)}")

    raw = "".join(getattr(b, "text", "") for b in message.content if getattr(b, "type", "") == "text")
    try:
        data = _pa_json(raw)
    except Exception:
        print(f"PromptArtis: неразбираем отговор (mode={mode}, stop={getattr(message, 'stop_reason', '')}): {raw[:400]!r}")
        raise HTTPException(status_code=502, detail="Отговорът не беше в очаквания формат. Опитай пак.")

    remaining = increment("promptartis", ip)
    if mode == "kidbible":
        fl = data.get("fields") or {}
        return {"fields": {k: str(fl.get(k, ""))[:200] for k in ("hair", "eyes", "skin", "clothes", "feat", "gender")}, "remaining": remaining}
    if mode == "ideas":
        ideas = [str(x)[:200] for x in (data.get("ideas") or [])][:6]
        return {"ideas": ideas, "remaining": remaining}
    items = []
    for it in (data.get("items") or [])[:30]:
        if not isinstance(it, dict) or not it.get("prompt"):
            continue
        items.append({
            "title":   str(it.get("title", ""))[:120],
            "prompt":  str(it.get("prompt", ""))[:2500],
            "explain": str(it.get("explain", ""))[:600],
        })
    if not items:
        raise HTTPException(status_code=502, detail="Не получих промпт. Опитай пак.")
    return {"items": items, "remaining": remaining}


# ── AI Upscaler ───────────────────────────────────────────────────────────
UPSCALE_MODEL   = "nightmareai/real-esrgan"
MAX_INPUT_BYTES = 25 * 1024 * 1024   # 25 MB вход


def _run_upscale(image_bytes: bytes, scale: int, face_enhance: bool) -> str:
    """Блокиращо извикване към Replicate — върти се в отделна нишка.

    При натоварен трафик Replicate връща 429 (throttled) и предлага
    да опитаме пак след няколко секунди. Правим точно това — до 5 опита
    с нарастваща пауза, вместо да връщаме грешка на потребителя веднага.
    """
    max_attempts = 5
    delay = 3  # секунди, нараства с всеки неуспешен опит

    for attempt in range(1, max_attempts + 1):
        try:
            output = replicate.run(
                UPSCALE_MODEL,
                input={
                    "image":        io.BytesIO(image_bytes),
                    "scale":        scale,
                    "face_enhance": face_enhance,
                },
            )
            # Новият replicate клиент връща FileOutput, старият — string URL
            return getattr(output, "url", None) or str(output)
        except Exception as e:
            error_text = str(e).lower()
            is_throttled = "429" in error_text or "throttled" in error_text
            is_oom = "out of memory" in error_text or "cuda" in error_text
            is_retryable = is_throttled or is_oom
            if is_retryable and attempt < max_attempts:
                time.sleep(delay)
                delay += 2
                continue
            raise


@app.post("/upscale")
async def upscale_image(req: UpscaleRequest, request: Request):
    """
    Приема base64 изображение, праща го към Real-ESRGAN на Replicate,
    връща URL към увеличения резултат (валиден ~1 час — свали го веднага).
    """
    check_access(request)

    if not REPLICATE_TOKEN:
        raise HTTPException(status_code=503, detail="Upscale услугата не е конфигурирана.")

    if req.scale not in (2, 4):
        raise HTTPException(status_code=400, detail="scale трябва да е 2 или 4.")

    ip  = get_ip(request)
    kind = "upscale_tiles" if req.extra_tile else "upscale"
    rem = remaining_for(kind, ip)
    if rem <= 0 and req.extra_tile:
        raise HTTPException(status_code=429, detail="Дневният лимит за части от големи снимки е достигнат. Опитай утре.")
    if rem <= 0:
        raise HTTPException(
            status_code=429,
            detail=f"Дневният лимит от {DAILY_LIMIT_UPSCALE} AI увеличения е достигнат. Опитай утре, или си вземи добавка (top-up)."
        )

    try:
        image_bytes = base64.b64decode(req.image_b64)
    except Exception:
        raise HTTPException(status_code=400, detail="Невалиден base64 вход.")

    if len(image_bytes) > MAX_INPUT_BYTES:
        raise HTTPException(status_code=413, detail="Файлът надвишава 25 MB.")

    try:
        url = await asyncio.to_thread(_run_upscale, image_bytes, req.scale, req.face_enhance)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Replicate грешка: {str(e)}")

    remaining = increment(kind, ip)
    if req.extra_tile:
        remaining = remaining_for("upscale", ip)
    return {"url": url, "remaining": remaining}

# ── Проверка на базата данни ──────────────────────────────────────────────
@app.get("/db-check")
def db_check():
    """Прост тест: свързва се с базата и връща броя членове вътре."""
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT COUNT(*) FROM members")
                count = cur.fetchone()[0]
        return {"database": "ok", "members_count": count}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Връзката с базата се провали: {str(e)}")


# ── Zapier webhook от Skool (New Paid Member) ─────────────────────────────
class SkoolWebhookRequest(BaseModel):
    email: str
    name:  str = ""


@app.post("/skool-webhook")
def skool_webhook(req: SkoolWebhookRequest, request: Request):
    """
    Адрес, който Zapier вика при всеки нов платен член в Skool.
    Пази/обновява записа в таблицата members.
    """
    check_access(request)
    try:
        upsert_member(req.email, req.name, "skool")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при запис в базата: {str(e)}")

    log_admin_action("skool_webhook", req.email, f"name={req.name.strip() or '—'}")

    return {"status": "ok", "email": req.email.strip().lower()}


# ── Вход с код по имейл ────────────────────────────────────────────────────
class RequestCodeRequest(BaseModel):
    email: str


class VerifyCodeRequest(BaseModel):
    email: str
    code:  str


@app.post("/request-code")
async def request_code(req: RequestCodeRequest):
    """Проверява дали имейлът е в списъка с членове и изпраща 6-цифрен код."""
    email = (req.email or "").strip().lower()
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Невалиден имейл.")

    member = await asyncio.to_thread(get_member, email)
    if not member_is_active(member):
        raise HTTPException(
            status_code=404,
            detail="Този имейл не е в списъка с членове на общността."
        )

    code = generate_login_code()
    await asyncio.to_thread(set_login_code, email, code)

    try:
        await asyncio.to_thread(send_login_code_email, email, code)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при изпращане на имейл: {str(e)}")

    return {"status": "sent"}


@app.post("/verify-code")
async def verify_code(req: VerifyCodeRequest):
    """Проверява кода и връща токен за достъп, ако е верен и все още валиден."""
    email = (req.email or "").strip().lower()
    code  = (req.code or "").strip()

    member = await asyncio.to_thread(get_member, email)
    if not member_is_active(member):
        raise HTTPException(status_code=404, detail="Не е намерен член с този имейл.")

    stored_code = member.get("access_code")
    expires_at  = member.get("access_code_expires")
    now         = datetime.now(timezone.utc)

    if not stored_code or stored_code != code:
        raise HTTPException(status_code=401, detail="Грешен код.")
    if not expires_at or expires_at < now:
        raise HTTPException(status_code=401, detail="Кодът е изтекъл. Поискай нов.")

    token = make_access_token(email)
    return {"status": "ok", "token": token, "name": member.get("name") or ""}


@app.post("/check-token")
async def check_token(request: Request):
    """Проверява дали токен за достъп все още е валиден и членството е активно
    (за защитените страници). Проверката на членството тук е важна — иначе
    човек с вече запазен токен би запазил достъп до 30 дни, дори след като
    бъде изключен от общността."""
    body  = await request.json()
    token = (body or {}).get("token", "")
    email = verify_access_token(token)
    if not email:
        raise HTTPException(status_code=401, detail="Невалиден или изтекъл достъп.")

    member = await asyncio.to_thread(get_member, email)
    if not member_is_active(member):
        raise HTTPException(status_code=401, detail="Невалиден или изтекъл достъп.")

    return {"status": "ok", "email": email}


# ── Безплатни AI снимки за лабораторията за промптове (OpenAI) ─────────────
# Ключът живее само тук, в environment variables на сървъра. Страницата никога не го вижда.
# Настройки (всички по избор, има разумни стойности):
#   OPENAI_API_KEY    — ключът от platform.openai.com
#   IMG_ENABLED       — "0" изключва услугата веднага
#   IMG_MODEL         — име на образния модел, който акаунтът ти позволява
#   IMG_QUALITY       — low | medium | high
#   IMG_DAILY_USER    — генерации на човек на ден
#   IMG_DAILY_GLOBAL  — генерации общо на ден
#   IMG_MONTHLY_USD   — таван на изхарченото на месец, по приблизителна цена
#   IMG_COST_USD      — приблизителна цена на една снимка (за броене, не за сметка)
#   IMG_COST_REF_USD  — същото, но когато е качена референтна снимка на продукта
OPENAI_API_KEY   = os.environ.get("OPENAI_API_KEY", "")
IMG_ENABLED      = os.environ.get("IMG_ENABLED", "1") != "0"
IMG_MODEL        = os.environ.get("IMG_MODEL", "gpt-image-2")
IMG_QUALITY      = os.environ.get("IMG_QUALITY", "medium")


def _env_num(name: str, default, cast):
    try:
        return cast(os.environ.get(name, default))
    except (TypeError, ValueError):
        return cast(default)


IMG_DAILY_USER   = _env_num("IMG_DAILY_USER", "3", int)
IMG_DAILY_GLOBAL = _env_num("IMG_DAILY_GLOBAL", "30", int)
IMG_MONTHLY_USD  = _env_num("IMG_MONTHLY_USD", "15", float)
IMG_COST_USD     = _env_num("IMG_COST_USD", "0.07", float)
IMG_COST_REF_USD = _env_num("IMG_COST_REF_USD", "0.07", float)  # цена при генерация с референтна снимка
IMG_SIZES        = {"1024x1024", "1024x1536", "1536x1024"}
IMG_TZ           = "Europe/Sofia"
_img_table_ready = False


def _img_table() -> None:
    """Създава таблицата за дневника на генерациите, ако я няма."""
    global _img_table_ready
    if _img_table_ready:
        return
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS image_gen_log (
                    id         SERIAL PRIMARY KEY,
                    email      TEXT NOT NULL,
                    cost_usd   NUMERIC(8,4) NOT NULL DEFAULT 0,
                    created_at TIMESTAMPTZ DEFAULT now()
                )
                """
            )
        conn.commit()
    _img_table_ready = True


def _img_usage(cur, email: str) -> dict:
    """Колко генерации са направени днес (от човека и общо) и колко е изхарчено този месец."""
    cur.execute(
        f"""
        SELECT
          COUNT(*) FILTER (WHERE (created_at AT TIME ZONE '{IMG_TZ}')::date = (now() AT TIME ZONE '{IMG_TZ}')::date AND email = %s),
          COUNT(*) FILTER (WHERE (created_at AT TIME ZONE '{IMG_TZ}')::date = (now() AT TIME ZONE '{IMG_TZ}')::date),
          COALESCE(SUM(cost_usd) FILTER (WHERE date_trunc('month', created_at AT TIME ZONE '{IMG_TZ}') = date_trunc('month', now() AT TIME ZONE '{IMG_TZ}')), 0)
        FROM image_gen_log
        """,
        (email,),
    )
    u, g, m = cur.fetchone()
    return {"user": int(u or 0), "global": int(g or 0), "month": float(m or 0)}


def _img_remaining(usage: dict) -> int:
    by_month = int((max(0.0, IMG_MONTHLY_USD - usage["month"]) + 1e-6) // max(IMG_COST_USD, 0.0001))
    return max(0, min(IMG_DAILY_USER - usage["user"], IMG_DAILY_GLOBAL - usage["global"], by_month))


def _img_email(request: Request) -> str:
    email = verify_access_token(request.headers.get("X-Token", ""))
    if not email:
        raise HTTPException(status_code=401, detail="Влез отново през AI Работилница, за да ползваш безплатните генерации.")
    return email


@app.get("/gen-image/status")
def gen_image_status(request: Request):
    """Казва на страницата дали услугата работи и колко генерации остават на този човек днес."""
    email = _img_email(request)
    if not (OPENAI_API_KEY and IMG_ENABLED and DATABASE_URL):
        return {"enabled": False, "remaining": 0, "limit": IMG_DAILY_USER}
    try:
        _img_table()
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                usage = _img_usage(cur, email)
    except Exception as e:
        print(f"gen-image status грешка: {e}")
        return {"enabled": False, "remaining": 0, "limit": IMG_DAILY_USER}
    return {"enabled": True, "remaining": _img_remaining(usage), "limit": IMG_DAILY_USER}


class GenImageIn(BaseModel):
    prompt: str
    size: str = "1024x1536"
    ref: str = ""   # референтна снимка на продукта като data URL (JPG или PNG), по избор


def _openai_image(prompt: str, size: str, ref=None) -> str:
    """Блокиращо извикване към OpenAI. Връща data URL. Работи в отделна нишка.
    ref = (байтове, mime) на референтна снимка. Тогава се ползва endpoint-ът за редакция на снимки."""
    headers = {"Authorization": f"Bearer {OPENAI_API_KEY}"}
    body = {"model": IMG_MODEL, "prompt": prompt, "size": size, "quality": IMG_QUALITY, "n": 1,
            "output_format": "jpeg", "output_compression": 85}

    def _post(b):
        if ref:
            ext = ".png" if ref[1] == "image/png" else ".jpg"
            return requests.post("https://api.openai.com/v1/images/edits", headers=headers,
                                 data={k: str(v) for k, v in b.items()},
                                 files=[("image[]", ("ref" + ext, ref[0], ref[1]))], timeout=170)
        return requests.post("https://api.openai.com/v1/images/generations", headers=headers, json=b, timeout=150)

    r = _post(body)
    mime = "image/jpeg"
    if r.status_code == 400 and "output_" in r.text:
        # някои модели не знаят тези параметри, пробваме без тях
        body.pop("output_format"); body.pop("output_compression")
        r = _post(body)
        mime = "image/png"
    if r.status_code != 200:
        print(f"OpenAI грешка {r.status_code}: {r.text[:400]}")
        text = r.text.lower()
        if r.status_code == 400 and ("safety" in text or "moderation" in text or "content_policy" in text):
            raise HTTPException(status_code=400, detail="Промптът е отхвърлен от филтъра на OpenAI. Смени думите и опитай пак.")
        if r.status_code == 429:
            raise HTTPException(status_code=503, detail="Услугата е заета. Опитай пак след минута.")
        raise HTTPException(status_code=502, detail="Генерацията не успя. Опитай пак по-късно или копирай промпта в ChatGPT.")
    b64 = (r.json().get("data") or [{}])[0].get("b64_json")
    if not b64:
        raise HTTPException(status_code=502, detail="OpenAI не върна снимка. Опитай пак.")
    return f"data:{mime};base64,{b64}"


@app.post("/gen-image")
async def gen_image(req: GenImageIn, request: Request):
    """Прави една снимка по промпта. Спазва дневен лимит на човек, общ дневен лимит и месечен таван."""
    email = _img_email(request)
    if not (OPENAI_API_KEY and IMG_ENABLED and DATABASE_URL):
        raise HTTPException(status_code=503, detail="Безплатните генерации са изключени в момента.")
    prompt = (req.prompt or "").strip()
    if len(prompt) < 20 or len(prompt) > 4000:
        raise HTTPException(status_code=400, detail="Промптът трябва да е между 20 и 4000 знака.")
    size = req.size if req.size in IMG_SIZES else "1024x1536"
    ref = None
    if req.ref:
        m = re.match(r"^data:(image/(?:jpeg|png));base64,(.+)$", req.ref, re.S)
        if not m:
            raise HTTPException(status_code=400, detail="Референтната снимка трябва да е JPG или PNG.")
        try:
            raw = base64.b64decode(m.group(2))
        except Exception:
            raise HTTPException(status_code=400, detail="Референтната снимка не се чете. Качи я отново.")
        if len(raw) > 4_000_000:
            raise HTTPException(status_code=400, detail="Референтната снимка е твърде голяма. Качи по-малка.")
        ref = (raw, m.group(1))
    cost = IMG_COST_REF_USD if ref else IMG_COST_USD

    # Резервираме място в лимита, преди да платим за снимката, за да не минат две заявки наведнъж.
    try:
        _img_table()
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("LOCK TABLE image_gen_log IN SHARE ROW EXCLUSIVE MODE")
                usage = _img_usage(cur, email)
                if usage["user"] >= IMG_DAILY_USER:
                    raise HTTPException(status_code=429, detail=f"Използва всичките си {IMG_DAILY_USER} безплатни генерации за днес. Копирай промпта в ChatGPT или опитай утре.")
                if usage["global"] >= IMG_DAILY_GLOBAL or usage["month"] + cost > IMG_MONTHLY_USD + 1e-6:
                    raise HTTPException(status_code=429, detail="Безплатните генерации за днес свършиха за всички. Копирай промпта в ChatGPT или опитай утре.")
                cur.execute("INSERT INTO image_gen_log (email, cost_usd) VALUES (%s, %s) RETURNING id", (email, cost))
                log_id = cur.fetchone()[0]
            conn.commit()
    except HTTPException:
        raise
    except Exception as e:
        print(f"gen-image база грешка: {e}")
        raise HTTPException(status_code=503, detail="Услугата не е достъпна в момента.")

    try:
        image = await asyncio.to_thread(_openai_image, prompt, size, ref)
    except HTTPException:
        _img_refund(log_id)
        raise
    except Exception as e:
        print(f"gen-image грешка: {e}")
        _img_refund(log_id)
        raise HTTPException(status_code=502, detail="Генерацията не успя. Опитай пак по-късно.")

    with get_db_connection() as conn:
        with conn.cursor() as cur:
            usage = _img_usage(cur, email)
    return {"image": image, "remaining": _img_remaining(usage)}


def _img_refund(log_id: int) -> None:
    """Връща използваната генерация, когато OpenAI не е върнал снимка."""
    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM image_gen_log WHERE id = %s", (log_id,))
            conn.commit()
    except Exception as e:
        print(f"gen-image връщане грешка: {e}")


# ── Управление на членове (само за Цвета) ──────────────────────────────────
# Позволява да се вижда списъкът с членове и да се изключва/връща достъп на
# конкретен човек, включително с автоматично изтичане на дадена дата — без да
# се пипа директно базата данни всеки път, когато някой напусне общността.

class MemberAccessIn(BaseModel):
    email: str
    status: str = "active"        # "active" или "inactive"
    access_until: str | None = None  # ISO дата/час, напр. "2026-10-07T00:00:00Z"; по избор


@app.get("/members")
def get_members(request: Request):
    """Връща всички членове със статус и срок на достъп. Само с администраторски ключ."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        return {"members": list_members_db()}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при четене на членовете: {str(e)}")


@app.post("/members/access")
def set_member_access(req: MemberAccessIn, request: Request):
    """Задава статус ('active'/'inactive') и по избор дата, до която достъпът
    важи, на съществуващ член. Ако access_until е зададена, достъпът пада сам
    след нея, дори статусът да е останал 'active' — удобно за хора с даден
    гратисен период преди изключване. Само с администраторски ключ."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")

    status = (req.status or "").strip().lower()
    if status not in ("active", "inactive"):
        raise HTTPException(status_code=400, detail="status трябва да е 'active' или 'inactive'.")

    access_until = None
    if req.access_until:
        try:
            access_until = datetime.fromisoformat(req.access_until.replace("Z", "+00:00"))
        except ValueError:
            raise HTTPException(status_code=400, detail="Невалиден формат на access_until.")

    try:
        found = update_member_access(req.email, status, access_until)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при запис: {str(e)}")

    if not found:
        raise HTTPException(status_code=404, detail="Няма член с този имейл.")

    log_admin_action(
        "set_access",
        req.email,
        f"status={status}, access_until={req.access_until or '—'}",
    )

    return {"status": "ok", "email": req.email.strip().lower(), "member_status": status, "access_until": req.access_until}


class MemberAddIn(BaseModel):
    email: str
    name: str = ""


@app.post("/members/add")
def add_member(req: MemberAddIn, request: Request):
    """Ръчно добавя нов член (или обновява името, ако имейлът вече съществува),
    със статус 'active' и без ограничение на достъпа. За случаите, когато
    някой плати извън обичайния път през Skool и не мине автоматично.
    Само с администраторски ключ — отделен endpoint от /skool-webhook, за да
    не се налага да се споделя ACCESS_CODE с дашборда."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")

    email = (req.email or "").strip().lower()
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Невалиден имейл.")

    try:
        upsert_member(email, (req.name or "").strip(), "ръчно добавен")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при запис: {str(e)}")

    log_admin_action("add_member", email, f"name={req.name.strip() or '—'}")

    return {"status": "ok", "email": email}


# ── Статистика за употреба и одит журнал ────────────────────────────────────

class TrackIn(BaseModel):
    tool: str
    email: str = ""


@app.post("/track")
def track_usage(req: TrackIn, request: Request):
    """Записва едно отваряне/ползване на инструмент от hub-а. Изисква
    членски код за достъп (същият, който пазят другите публични endpoint-и),
    но не е администраторски — всеки инструмент го вика тихо на зареждане."""
    check_access(request)
    if not DATABASE_URL:
        return {"status": "skipped"}
    tool = (req.tool or "").strip()
    if not tool:
        raise HTTPException(status_code=400, detail="Липсва tool.")
    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO tool_usage (tool, email) VALUES (%s, %s)",
                    (tool, (req.email or "").strip().lower() or None),
                )
            conn.commit()
    except Exception as e:
        # Никога не бива broken статистика да чупи самия инструмент.
        print(f"ВНИМАНИЕ: неуспешен запис в tool_usage: {e}")
    return {"status": "ok"}


@app.get("/admin/stats")
def get_stats(request: Request):
    """Обобщена статистика за употреба по инструмент — общо и последните 30
    дни, плюс дневна разбивка за графиката в дашборда. Само с администраторски ключ."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        with get_db_connection() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute(
                    "SELECT tool, COUNT(*) AS total "
                    "FROM tool_usage GROUP BY tool ORDER BY total DESC"
                )
                by_tool = cur.fetchall()
                cur.execute(
                    "SELECT tool, COUNT(*) AS total FROM tool_usage "
                    "WHERE occurred_at >= now() - interval '30 days' "
                    "GROUP BY tool ORDER BY total DESC"
                )
                by_tool_30d = cur.fetchall()
                cur.execute(
                    "SELECT tool, DATE(occurred_at) AS day, COUNT(*) AS total "
                    "FROM tool_usage WHERE occurred_at >= now() - interval '30 days' "
                    "GROUP BY tool, DATE(occurred_at) ORDER BY day"
                )
                daily = cur.fetchall()
        return {"by_tool": by_tool, "by_tool_30d": by_tool_30d, "daily": daily}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при четене на статистиката: {str(e)}")


@app.get("/admin/log")
def get_admin_log(request: Request):
    """Последните действия по членове — кой е изключен/активиран/добавен,
    кога и с какви детайли. Само с администраторски ключ."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        with get_db_connection() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute(
                    "SELECT action, target_email, detail, performed_at FROM admin_log "
                    "ORDER BY performed_at DESC LIMIT 200"
                )
                rows = cur.fetchall()
        return {"log": rows}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при четене на журнала: {str(e)}")


# ── Промпт библиотека ──────────────────────────────────────────────────────
# Един промпт (prompts) може да има няколко резултата от различни AI
# инструменти (prompt_results) — напр. същия промпт, изпробван в Midjourney,
# ChatGPT и Nano Banana, всеки със своя снимка за сваляне.

class PromptResultIn(BaseModel):
    ai_tool:    str
    image_data: str = ""   # base64 data URL, по избор
    rating:     str = ""   # по избор, напр. "4.5" или кратък коментар


class PromptIn(BaseModel):
    title:       str
    category:    str
    tags:        str = ""   # с запетая, напр. "etsy, seo, тагове"
    prompt_text: str
    note:        str = ""   # по избор, напр. настройки за конкретен инструмент
    results:     list[PromptResultIn] = []


def _fetch_prompts(where_sql: str = "", params: tuple = ()) -> list[dict]:
    with get_db_connection() as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                f"SELECT id, title, category, tags, prompt_text, note, created_at "
                f"FROM prompts {where_sql} ORDER BY category, title",
                params,
            )
            prompts = cur.fetchall()
            if not prompts:
                return []
            ids = tuple(p["id"] for p in prompts)
            cur.execute(
                "SELECT id, prompt_id, ai_tool, (image_data IS NOT NULL) AS has_image, rating "
                "FROM prompt_results WHERE prompt_id = ANY(%s) "
                "ORDER BY sort_order, id",
                (list(ids),),
            )
            results_by_prompt: dict = {}
            for r in cur.fetchall():
                results_by_prompt.setdefault(r["prompt_id"], []).append(
                    {"id": r["id"], "ai_tool": r["ai_tool"], "has_image": bool(r["has_image"]),
                     "image_url": f"/prompts/results/{r['id']}/image" if r["has_image"] else None,
                     "rating": r["rating"]}
                )
            for p in prompts:
                p["results"] = results_by_prompt.get(p["id"], [])
            return prompts


@app.get("/prompts")
def list_prompts(request: Request):
    """Връща всички промптове от библиотеката, всеки с всичките си AI резултати. Изисква членски код за достъп."""
    check_access(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        return {"prompts": _fetch_prompts()}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при четене на промптовете: {str(e)}")


@app.get("/prompts/results/{result_id}/image")
def get_prompt_result_image(result_id: int, request: Request, code: str = ""):
    """Връща една снимка като файл. Кодът за достъп идва в header или в ?code=, защото <img> не праща header-и."""
    if ACCESS_CODE and not (
        hmac.compare_digest(request.headers.get("X-Access-Code", ""), ACCESS_CODE)
        or hmac.compare_digest(code, ACCESS_CODE)
    ):
        raise HTTPException(status_code=401, detail="Невалиден код за достъп.")
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT image_data FROM prompt_results WHERE id = %s", (result_id,))
                row = cur.fetchone()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при четене на снимката: {str(e)}")
    data = row[0] if row else None
    if not data:
        raise HTTPException(status_code=404, detail="Няма снимка.")
    mime = "image/png"
    if data.startswith("data:") and "," in data:
        head, data = data.split(",", 1)
        mime = head[5:].split(";")[0] or mime
    try:
        raw = base64.b64decode(data)
    except Exception:
        raise HTTPException(status_code=500, detail="Снимката е повредена.")
    return Response(content=raw, media_type=mime, headers={"Cache-Control": "private, max-age=86400"})


@app.post("/prompts")
def add_prompt(req: PromptIn, request: Request):
    """Добавя нов промпт (с по избор няколко AI резултата) в библиотеката. Само с администраторски ключ (Цвета)."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    if not req.title.strip() or not req.category.strip() or not req.prompt_text.strip():
        raise HTTPException(status_code=400, detail="Заглавие, категория и текст на промпта са задължителни.")
    try:
        with get_db_connection() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute(
                    """
                    INSERT INTO prompts (title, category, tags, prompt_text, note)
                    VALUES (%s, %s, %s, %s, %s)
                    RETURNING id
                    """,
                    (req.title.strip(), req.category.strip(), req.tags.strip(),
                     req.prompt_text.strip(), req.note.strip() or None),
                )
                new_id = cur.fetchone()["id"]
                for i, r in enumerate(req.results):
                    if not r.ai_tool.strip():
                        continue
                    cur.execute(
                        """
                        INSERT INTO prompt_results (prompt_id, ai_tool, image_data, rating, sort_order)
                        VALUES (%s, %s, %s, %s, %s)
                        """,
                        (new_id, r.ai_tool.strip(), r.image_data or None, r.rating.strip() or None, i),
                    )
            conn.commit()
        return {"status": "ok", "id": new_id}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при запис: {str(e)}")


@app.delete("/prompts/{prompt_id}")
def delete_prompt(prompt_id: int, request: Request):
    """Трие промпт по id, заедно с всичките му AI резултати. Само с администраторски ключ (Цвета)."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        with get_db_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM prompts WHERE id = %s", (prompt_id,))
                deleted = cur.rowcount
            conn.commit()
        if not deleted:
            raise HTTPException(status_code=404, detail="Няма промпт с този id.")
        return {"status": "ok", "id": prompt_id}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при изтриване: {str(e)}")


@app.get("/admin/prompts")
def admin_list_prompts(request: Request):
    """Кратък списък на промптовете (id, заглавие, категория, брой резултати и колко от тях имат снимка). Само с администраторски ключ."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    try:
        with get_db_connection() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute(
                    """
                    SELECT p.id, p.title, p.category,
                           COUNT(r.id) AS results,
                           COUNT(r.image_data) AS with_image
                    FROM prompts p
                    LEFT JOIN prompt_results r ON r.prompt_id = p.id
                    GROUP BY p.id, p.title, p.category
                    ORDER BY p.id DESC
                    """
                )
                rows = cur.fetchall()
        return {"prompts": [dict(r) for r in rows]}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при четене: {str(e)}")


@app.post("/prompts/{prompt_id}/results")
def add_prompt_result(prompt_id: int, req: PromptResultIn, request: Request):
    """Добавя AI резултат (със снимка) към вече качен промпт. Ако промптът има резултат със същия AI инструмент и без снимка, снимката се слага в него. Само с администраторски ключ."""
    check_admin(request)
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL не е зададен.")
    if not req.ai_tool.strip() or not req.image_data.strip():
        raise HTTPException(status_code=400, detail="AI инструмент и снимка са задължителни.")
    try:
        with get_db_connection() as conn:
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute("SELECT id FROM prompts WHERE id = %s", (prompt_id,))
                if not cur.fetchone():
                    raise HTTPException(status_code=404, detail="Няма промпт с този id.")
                cur.execute(
                    "SELECT id FROM prompt_results WHERE prompt_id = %s AND ai_tool = %s AND image_data IS NULL ORDER BY id LIMIT 1",
                    (prompt_id, req.ai_tool.strip()),
                )
                row = cur.fetchone()
                if row:
                    cur.execute(
                        "UPDATE prompt_results SET image_data = %s, rating = COALESCE(%s, rating) WHERE id = %s",
                        (req.image_data, req.rating.strip() or None, row["id"]),
                    )
                    result_id = row["id"]
                else:
                    cur.execute("SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM prompt_results WHERE prompt_id = %s", (prompt_id,))
                    n = cur.fetchone()["n"]
                    cur.execute(
                        "INSERT INTO prompt_results (prompt_id, ai_tool, image_data, rating, sort_order) VALUES (%s, %s, %s, %s, %s) RETURNING id",
                        (prompt_id, req.ai_tool.strip(), req.image_data, req.rating.strip() or None, n),
                    )
                    result_id = cur.fetchone()["id"]
            conn.commit()
        return {"status": "ok", "id": prompt_id, "result_id": result_id}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Грешка при запис: {str(e)}")

