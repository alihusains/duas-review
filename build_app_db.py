#!/usr/bin/env python3
"""Build the app-ready SQLite database from the live Turso review DB.

Produces exactly the tables the app needs (schema v5 shape):
  v2     — one row per category that has item rows, ancestor path in
           level1/level2/level3 (+ Title), content in the guj* columns.
  events — from events_aamal_list (status=1) joined to majmuo_events,
           one row per event; plus old-app-DB events for dates Turso
           does not cover (calendar coverage preserved).
  q_meta / q_ayah / q_tafsir + quran_final view — copied verbatim from an
           existing app DB (--quran-db), since Turso does not host them.

v2 content rules:
  - Approved items (any item_translations row with is_line_by_line=1):
    content is built from the live line rows (sequence>=1, any field set),
    combined into <div class='arabic'/'guj'/'gujb'> blocks prefixed by the
    same <style> header the detail page's HtmlWidget customStylesBuilder
    expects. Instruction-only rows (english) become gujb blocks.
  - Otherwise the sequence=0 blob row is used as-is (live row, falling back
    to item_translations_archive), matching production content.
  - notify_hijri_date is carried over from categories (extra column on v2;
    backward compatible — the app reads SELECT * FROM v2).

Path / level mapping (by ancestor path length):
  root->leaf            level1=root,  level2=leaf,   level3='',    Title=''
  root->d1->leaf        level1=root,  level2=d1,     level3=leaf,  Title=''
  root->d1->d2->leaf    level1=root,  level2=d1,     level3=d2,    Title=leaf
  (deeper paths behave like the 4-tier case)

Events rules:
  - One row per (ev_id, event_day, event_month); date = 'D-M'.
  - event = ev_title + ' : ' + ev_desc with HTML stripped.
  - color = '1' when any of the event's rows has a mapped local_category_id.
  - deeplink_id = the v2 id of the first mapped category (lowest lineno);
    deeplink_id_text = that category's english/lang name.
  - Old-app-DB events whose date Turso does not cover are appended as-is
    (--no-old-events disables this).
  - Old-app-DB v2 rows whose level path Turso does not cover (and which
    carry content or a Title) are appended after the Turso rows
    (--no-old-v2 disables this).

Usage:
  python3 build_app_db.py --out app.sqlite --quran-db /path/to/app.sqlite
"""
import argparse
import html as htmllib
import os
import re
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from turso_db import get_db

STYLE = ("<style> div{padding-top:1em; padding-bottom:5px; line-height:1.6;}"
         "div.guj>b { font-weight: 900; } "
         ".arabic { direction: rtl;  text-align: center; text-align-last: center; "
         "text-decoration: underline solid;  text-decoration-thickness: 1%;"
         "text-underline-offset: 10px; line-height:1.6;} "
         ".gujb { direction: ltr; font-weight: 900; text-align: center; "
         "text-align-last: center; }</style>")

GUJ_DIGITS = str.maketrans("0123456789", "૦૧૨૩૪૫૬૭૮૯")
DAY_SUFFIX = {1: "લી", 2: "જી", 3: "જી", 4: "થી", 5: "મી", 6: "ઠ્ઠી"}
MONTH_NAMES = {
    1: "મોહર્રમ", 2: "સફર", 3: "રબ્બીઉલ અવ્વલ", 4: "રબ્બીઉલ આખર",
    5: "જમાદીલ અવ્વલ", 6: "જમાદીઉલ આખર", 7: "રજબ", 8: "શાબાન",
    9: "રમઝાન", 10: "શવ્વાલ", 11: "ઝિલકાદ", 12: "ઝીલહજ",
}

V2_DDL = """
CREATE TABLE v2 (
    id INTEGER PRIMARY KEY,
    l1position TEXT,
    l2position TEXT,
    l3position TEXT,
    level1 TEXT,
    level2 TEXT,
    level3 TEXT,
    Title TEXT,
    gujTransliteration TEXT,
    gujTranslation TEXT,
    gujArabic TEXT,
    audioUrl TEXT,
    css TEXT,
    videoUrl TEXT,
    duas_url TEXT,
    search_term TEXT,
    en_level1 TEXT,
    en_level2 TEXT,
    en_level3 TEXT,
    notify_hijri_date TEXT
)
"""

EVENTS_DDL = """
CREATE TABLE events (
    date TEXT,
    date_long TEXT,
    event TEXT,
    color TEXT,
    deeplink_id_text TEXT,
    link_type TEXT,
    deeplink_id TEXT,
    event_type TEXT
)
"""


def load_env_local():
    path = os.path.join(HERE, ".env.local")
    if not os.path.exists(path):
        return
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            k = k.strip()
            if k and k not in os.environ:
                os.environ[k] = v.strip().strip('"').strip("'")


def clean(v):
    v = (v or "").strip()
    return v or None


def div(cls, text):
    return "<div class='%s'>%s</div><br>" % (cls, text or "")


def strip_html(s):
    s = re.sub(r"<br\s*/?>", "\n", s or "")
    s = re.sub(r"</p>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = htmllib.unescape(s)
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in s.split("\n")]
    return "\n".join(ln for ln in lines if ln)


def has_data(r):
    return any(clean(r[f]) for f in ("arabic", "translation", "transliteration", "english"))


def build_line_content(rows, title):
    """rows: live item rows (sequence>=1, any field set). -> (ar, tr, tl) blobs."""
    ar_parts, tr_parts, tl_parts = [], [], []
    if title:
        ar_parts.append(div("gujb", title))
    for r in rows:
        ar = clean(r["arabic"])
        tr = clean(r["translation"])
        tl = clean(r["transliteration"])
        en = clean(r["english"])
        if ar:
            ar_parts.append(div("arabic", ar))
        if tr:
            tr_parts.append(div("guj", tr))
        if tl:
            tl_parts.append(div("gujb", tl))
        if en and not (ar or tr or tl):
            ar_parts.append(div("gujb", en))
    return (STYLE + "".join(ar_parts), STYLE + "".join(tr_parts),
            STYLE + "".join(tl_parts))


def old_date_to_hijri(row):
    """Legacy events may carry ISO dates; recover 'D-M' from date_long."""
    d = str(row[0] or "")
    if re.match(r"^\d{1,2}-\d{1,2}$", d):
        return d
    if not re.match(r"^\d{4}-\d{2}-\d{2}", d):
        return None
    dl = str(row[1] or "")
    m = re.match(r"^([૦-૯]+)\s*\S+\s*(?:માંહે|માહે)\s+(.+)$", dl)
    if not m:
        return None
    day = int(m.group(1).translate(
        str.maketrans("૦૧૨૩૪૫૬૭૮૯", "0123456789")))
    month = {v: k for k, v in MONTH_NAMES.items()}.get(m.group(2).strip())
    if not month:
        return None
    return "%d-%d" % (day, month)


def guj_date_long(day, month):
    suf = DAY_SUFFIX.get(day, "મી")
    return "%s %s માહે %s" % (str(day).translate(GUJ_DIGITS), suf,
                              MONTH_NAMES.get(month, ""))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="app.sqlite")
    ap.add_argument("--quran-db", default=None,
                    help="app DB to copy q_* objects and old events from")
    ap.add_argument("--no-old-events", action="store_true")
    ap.add_argument("--no-old-v2", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    load_env_local()
    db = get_db()

    cats = {int(r["id"]): r for r in db.query("SELECT * FROM categories")}
    items = db.query("SELECT * FROM item_translations ORDER BY category_id, sequence, id")
    archived = db.query("SELECT * FROM item_translations_archive ORDER BY category_id, sequence, id")
    by_cat = {}
    for r in items:
        by_cat.setdefault(int(r["category_id"]), []).append(r)
    arch_by_cat = {}
    for r in archived:
        arch_by_cat.setdefault(int(r["category_id"]), []).append(r)
    approved = {cid for cid in by_cat
                if any(int(r["is_line_by_line"] or 0) == 1 for r in by_cat[cid])}

    def path_of(cid):
        path, cur, seen = [], cid, set()
        while cur is not None and cur in cats and cur not in seen:
            seen.add(cur)
            path.append(cats[cur])
            pid = cats[cur]["parent_id"]
            cur = int(pid) if pid is not None else None
        path.reverse()
        return path

    v2_rows, cid_to_vid = [], {}
    built = blob = 0
    for cid in sorted(by_cat):
        rows = by_cat[cid]
        path = path_of(cid)
        if not path:
            print("  cat %d: not in categories tree — skipped" % cid)
            continue
        if len(path) >= 4:
            level1 = path[0]["lang_name"] or ""
            level2 = path[1]["lang_name"] or ""
            level3 = path[2]["lang_name"] or ""
            title = path[-1]["lang_name"] or ""
            en1 = path[0]["english_name"] or ""
            en2 = path[1]["english_name"] or ""
            en3 = path[2]["english_name"] or ""
        elif len(path) == 3:
            level1 = path[0]["lang_name"] or ""
            level2 = path[1]["lang_name"] or ""
            level3 = path[2]["lang_name"] or ""
            title = ""
            en1 = path[0]["english_name"] or ""
            en2 = path[1]["english_name"] or ""
            en3 = path[2]["english_name"] or ""
        else:
            level1 = path[0]["lang_name"] or ""
            level2 = path[-1]["lang_name"] or ""
            level3 = ""
            title = ""
            en1 = path[0]["english_name"] or ""
            en2 = ""
            en3 = ""

        vid = len(v2_rows) + 1
        cid_to_vid[cid] = vid

        if cid in approved:
            line_rows = [r for r in rows if int(r["sequence"] or 0) >= 1 and has_data(r)]
            g_ar, g_tr, g_tl = build_line_content(line_rows, title or (path[-1]["lang_name"] or ""))
            built += 1
        else:
            old = [r for r in rows if int(r["sequence"] or 0) == 0]
            if not old:
                old = [r for r in arch_by_cat.get(cid, []) if int(r["sequence"] or 0) == 0]
            if old:
                o = old[0]
                g_ar, g_tr, g_tl = o["arabic"] or "", o["translation"] or "", o["transliteration"] or ""
                blob += 1
            else:
                line_rows = [r for r in rows if int(r["sequence"] or 0) >= 1 and has_data(r)]
                g_ar, g_tr, g_tl = build_line_content(line_rows, title or (path[-1]["lang_name"] or ""))
                built += 1

        v2_rows.append((
            vid, "", "", "",
            level1, level2, level3, title,
            g_tl, g_tr, g_ar,
            cats[cid]["audio_url"] or "", "",
            cats[cid]["video_url"] or "", cats[cid]["duas_url"] or "", "",
            en1, en2, en3,
            cats[cid]["notify_hijri_date"] or "",
        ))

    # old-app-DB v2 rows for paths Turso does not cover
    old_v2_added = 0
    if args.quran_db and not args.no_old_v2:
        src = sqlite3.connect(args.quran_db)
        newpaths = {(str(r[4]), str(r[5]), str(r[6])) for r in v2_rows}
        for row in src.execute(
                "SELECT level1, level2, level3, Title, gujTransliteration, "
                "gujTranslation, gujArabic, audioUrl, css, videoUrl, duas_url, "
                "search_term, en_level1, en_level2, en_level3 FROM v2"):
            t = (str(row[0] or ""), str(row[1] or ""), str(row[2] or ""))
            has_content = any(row[i] for i in (4, 5, 6)) or str(row[3] or "").strip()
            if t not in newpaths and has_content:
                v2_rows.append((
                    len(v2_rows) + 1, "", "", "",
                    row[0] or "", row[1] or "", row[2] or "", row[3] or "",
                    row[4] or "", row[5] or "", row[6] or "",
                    row[7] or "", row[8] or "", row[9] or "", row[10] or "",
                    row[11] or "", row[12] or "", row[13] or "", row[14] or "",
                    "",
                ))
                old_v2_added += 1
                newpaths.add(t)
        src.close()

    # events — one row per (ev, day, month)
    ev_rows = db.query(
        "SELECT e.ev_id, e.event_day, e.event_month, e.local_category_id, e.lineno, "
        "m.ev_title, m.ev_desc FROM events_aamal_list e "
        "JOIN majmuo_events m ON m.ev_id = e.ev_id WHERE e.status = 1 "
        "ORDER BY e.ev_id, e.lineno"
    )
    ev_map = {}
    for r in ev_rows:
        key = (int(r["ev_id"]), int(r["event_day"]), int(r["event_month"]))
        ev_map.setdefault(key, []).append(r)

    events, covered_dates = [], set()
    for (ev_id, day, month), rows in sorted(ev_map.items()):
        mapped = [r for r in rows if r["local_category_id"] is not None
                  and int(r["local_category_id"]) in cid_to_vid]
        primary = min(mapped, key=lambda r: int(r["lineno"] or 0)) if mapped else None
        dl_id = str(cid_to_vid[int(primary["local_category_id"])]) if primary else ""
        dl_text = ""
        if primary:
            c = cats[int(primary["local_category_id"])]
            dl_text = (c["english_name"] or c["lang_name"] or "").strip()
        title = (rows[0]["ev_title"] or "").strip()
        desc = strip_html(rows[0]["ev_desc"])
        event = title + (" : " + desc if desc else "")
        events.append((
            "%d-%d" % (day, month), guj_date_long(day, month), event,
            "1" if mapped else "0", dl_text, "", dl_id, "",
        ))
        covered_dates.add("%d-%d" % (day, month))

    # old-app-DB events for dates Turso does not cover
    old_added = 0
    if args.quran_db and not args.no_old_events:
        src = sqlite3.connect(args.quran_db)
        try:
            old = src.execute(
                "SELECT date, date_long, event, color, deeplink_id_text, "
                "link_type, deeplink_id, event_type FROM events").fetchall()
        except sqlite3.OperationalError:
            old = []
        skipped = 0
        for row in old:
            nd = old_date_to_hijri(row)
            if nd is None:
                skipped += 1
                continue
            if nd in covered_dates:
                continue
            vals = list(row)
            vals[0] = nd
            events.append(tuple("" if v is None else str(v) for v in vals))
            old_added += 1
            covered_dates.add(nd)
        if skipped:
            print("  old events skipped (no recoverable hijri date): %d" % skipped)
        src.close()

    print("v2 rows: %d (approved/line-built=%d, blob=%d, old-merged=%d)"
          % (len(v2_rows), built, blob, old_v2_added))
    print("events rows: %d (turso=%d, old-only=%d)" % (len(events), len(ev_map), old_added))
    print("v2 rows with notify_hijri_date: %d" % sum(1 for r in v2_rows if r[-1]))

    if args.dry_run:
        for r in v2_rows[:3]:
            print("  sample v2:", r[0], r[4:8], "nhl=%r" % r[-1])
        for e in events[:3]:
            print("  sample event:", e[:5])
        db.close()
        return

    out = sqlite3.connect(args.out)
    out.execute("DROP TABLE IF EXISTS v2")
    out.execute("DROP TABLE IF EXISTS events")
    out.execute(V2_DDL)
    out.execute(EVENTS_DDL)
    out.executemany("INSERT INTO v2 VALUES (" + ",".join("?" * 20) + ")", v2_rows)
    out.executemany("INSERT INTO events VALUES (" + ",".join("?" * 8) + ")", events)

    if args.quran_db:
        src = sqlite3.connect(args.quran_db)
        for name in ("q_meta", "q_ayah", "q_tafsir"):
            ddl = src.execute("SELECT sql FROM sqlite_master WHERE name=?", (name,)).fetchone()
            if not ddl:
                print("  quran-db missing %s" % name)
                continue
            out.execute("DROP TABLE IF EXISTS " + name)
            out.execute(ddl[0])
            cols = [d[0] for d in src.execute("SELECT * FROM %s LIMIT 0" % name).description]
            rows = src.execute("SELECT * FROM %s" % name).fetchall()
            out.executemany("INSERT INTO %s VALUES (" % name + ",".join("?" * len(cols)) + ")", rows)
            print("  copied %s: %d rows" % (name, len(rows)))
        view = src.execute("SELECT sql FROM sqlite_master WHERE name='quran_final'").fetchone()
        if view:
            out.execute("DROP VIEW IF EXISTS quran_final")
            out.execute(view[0])
            print("  copied quran_final view")
        src.close()
    out.commit()

    # validation
    tables = {r[0] for r in out.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    views = {r[0] for r in out.execute("SELECT name FROM sqlite_master WHERE type='view'")}
    print("tables:", sorted(tables))
    print("views:", sorted(views))
    expected = {"v2", "events", "q_meta", "q_ayah", "q_tafsir"}
    missing = expected - tables
    if missing:
        print("MISSING TABLES:", sorted(missing))
    else:
        print("schema check: PASS")
    v2cols = [d[1] for d in out.execute("PRAGMA table_info(v2)")]
    print("v2 columns: %d %s" % (len(v2cols), "PASS" if v2cols[-1] == "notify_hijri_date" else "FAIL"))
    evcols = [d[1] for d in out.execute("PRAGMA table_info(events)")]
    print("events columns: %d %s" % (len(evcols), "PASS" if len(evcols) == 8 else "FAIL"))
    print("v2 count:", out.execute("SELECT COUNT(*) FROM v2").fetchone()[0])
    print("events count:", out.execute("SELECT COUNT(*) FROM events").fetchone()[0])
    if "quran_final" in views:
        print("quran_final count:", out.execute("SELECT COUNT(*) FROM quran_final").fetchone()[0])
    print("events with deeplink:", out.execute("SELECT COUNT(*) FROM events WHERE deeplink_id<>''").fetchone()[0])
    print("events green:", out.execute("SELECT COUNT(*) FROM events WHERE color='1'").fetchone()[0])
    out.close()
    db.close()
    print("wrote", args.out)


if __name__ == "__main__":
    main()
