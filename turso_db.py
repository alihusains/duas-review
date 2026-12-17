#!/usr/bin/env python3
"""Small database helper: local SQLite or Turso SQL over HTTP.

Environment:
  DNA_DB=/path/to/file.sqlite   use a local SQLite file
  TURSO_DATABASE_URL=...        Turso HTTP URL (https://<db>-<org>.turso.io)
  TURSO_AUTH_TOKEN=...          Turso database token

Turso HTTP API uses POST <url>/v2/pipeline with Bearer auth.
"""
import json
import os
import sqlite3
import urllib.error
import urllib.request


def _enc(v):
    if v is None:
        return {"type": "null"}
    if isinstance(v, bool):
        return {"type": "integer", "value": "1" if v else "0"}
    if isinstance(v, int):
        return {"type": "integer", "value": str(v)}
    if isinstance(v, float):
        return {"type": "float", "value": v}
    if isinstance(v, bytes):
        import base64
        return {"type": "blob", "value": base64.b64encode(v).decode("ascii")}
    return {"type": "text", "value": str(v)}


def _dec(cell):
    if cell is None:
        return None
    t = cell.get("type")
    v = cell.get("value")
    if t == "null":
        return None
    if t == "integer":
        try:
            return int(v)
        except (TypeError, ValueError):
            return v
    if t == "float":
        return float(v)
    if t == "blob":
        import base64
        return base64.b64decode(v)
    return v


def pipeline_url(url):
    u = (url or "").strip().rstrip("/")
    if u.startswith("libsql://"):
        u = "https://" + u[len("libsql://"):]
    if u.startswith("http://"):
        u = "https://" + u[len("http://"):]
    if not u.endswith("/v2/pipeline"):
        u += "/v2/pipeline"
    return u


class LocalDB:
    kind = "sqlite"

    def __init__(self, path):
        self.conn = sqlite3.connect(path, timeout=30)
        self.conn.row_factory = sqlite3.Row

    def query(self, sql, args=()):
        return [dict(r) for r in self.conn.execute(sql, tuple(args)).fetchall()]

    def execute(self, sql, args=()):
        cur = self.conn.execute(sql, tuple(args))
        self.conn.commit()
        return cur.lastrowid

    def execute_many(self, items):
        cur = self.conn.cursor()
        for sql, args in items:
            cur.execute(sql, tuple(args))
        self.conn.commit()

    def close(self):
        self.conn.close()


class TursoDB:
    kind = "turso"

    def __init__(self, url, token):
        self.url = pipeline_url(url)
        self.token = token

    def _post(self, requests):
        body = json.dumps({"requests": requests}).encode("utf-8")
        req = urllib.request.Request(
            self.url, data=body, method="POST",
            headers={
                "Authorization": "Bearer " + self.token,
                "Content-Type": "application/json",
            },
        )
        last = None
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    data = json.loads(r.read().decode("utf-8"))
                return data
            except urllib.error.HTTPError as e:
                last = e
                try:
                    msg = e.read().decode("utf-8", "replace")[:300]
                except Exception:
                    msg = str(e)
                if e.code < 500 and e.code != 429:
                    raise RuntimeError(f"Turso HTTP {e.code}: {msg}")
            except Exception as e:
                last = e
            import time
            time.sleep(1.5 * (attempt + 1))
        raise RuntimeError(f"Turso request failed: {last}")

    def execute(self, sql, args=()):
        data = self._post([
            {"type": "execute", "stmt": {"sql": sql, "args": [_enc(a) for a in args]}},
            {"type": "close"},
        ])
        res = data["results"][0]
        if res.get("type") != "ok":
            raise RuntimeError(f"Turso error: {res}")
        return res["response"]["result"].get("last_insert_rowid")

    def execute_many(self, items):
        """Run many statements in small pipelines (same order)."""
        items = list(items)
        if not items:
            return
        for i in range(0, len(items), 40):
            chunk = items[i:i + 40]
            reqs = [
                {"type": "execute", "stmt": {"sql": sql, "args": [_enc(a) for a in args]}}
                for sql, args in chunk
            ]
            reqs.append({"type": "close"})
            data = self._post(reqs)
            for res in data["results"]:
                if res.get("type") != "ok" and res.get("response", {}).get("type") != "close":
                    raise RuntimeError(f"Turso batch error: {res}")

    def query(self, sql, args=()):
        data = self._post([
            {"type": "execute", "stmt": {"sql": sql, "args": [_enc(a) for a in args]}},
            {"type": "close"},
        ])
        res = data["results"][0]
        if res.get("type") != "ok":
            raise RuntimeError(f"Turso error: {res}")
        result = res["response"]["result"]
        cols = [c.get("name") for c in result.get("cols", [])]
        rows = result.get("rows", [])
        return [{cols[i]: _dec(cell) for i, cell in enumerate(row)} for row in rows]

    def close(self):
        pass


def get_db():
    local = os.environ.get("DNA_DB")
    url = os.environ.get("TURSO_DATABASE_URL")
    token = os.environ.get("TURSO_AUTH_TOKEN")
    if not local and url and token:
        return TursoDB(url, token)
    return LocalDB(local or "dna_gu.sqlite")


# ---------- schema additions for hosting + sync ----------

ARCHIVE_SQL = """
CREATE TABLE IF NOT EXISTS item_translations_archive (
    id INTEGER PRIMARY KEY,
    category_id INTEGER NOT NULL,
    sequence INTEGER DEFAULT 0,
    language_title TEXT,
    arabic TEXT,
    translation TEXT,
    transliteration TEXT,
    is_visible INTEGER DEFAULT 1,
    english TEXT,
    is_line_by_line INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT DEFAULT CURRENT_TIMESTAMP
)
"""

PENDING_SQL = """
CREATE TABLE IF NOT EXISTS majmuo_pending_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER,
    dua_id INTEGER,
    cont_id INTEGER,
    change_type TEXT NOT NULL,          -- add | update | delete | new_dua
    current_row_id INTEGER,
    sequence INTEGER,
    old_arabic TEXT,
    old_translation TEXT,
    old_transliteration TEXT,
    old_english TEXT,
    new_arabic TEXT,
    new_translation TEXT,
    new_transliteration TEXT,
    new_english TEXT,
    meta TEXT,                          -- JSON, used for new_dua
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | applied | rejected
    batch_id TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
)
"""

STATE_SQL = """
CREATE TABLE IF NOT EXISTS majmuo_sync_state (
    key TEXT PRIMARY KEY,
    value TEXT
)
"""


def ensure_host_schema(db):
    """Create the extra tables/columns needed for hosting and sync."""
    for sql in (ARCHIVE_SQL, PENDING_SQL, STATE_SQL):
        db.execute(sql)
    if db.kind == "sqlite":
        cols = [r["name"] for r in db.query("PRAGMA table_info(item_translations)")]
    else:
        cols = [r["name"] for r in db.query("SELECT name FROM pragma_table_info('item_translations')")]
    if "majmuo_cont_id" not in cols:
        db.execute("ALTER TABLE item_translations ADD COLUMN majmuo_cont_id INTEGER")
    db.execute("CREATE INDEX IF NOT EXISTS idx_it_cat_seq ON item_translations(category_id, sequence)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_it_cont ON item_translations(majmuo_cont_id)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_pending_status ON majmuo_pending_changes(status, category_id)")
