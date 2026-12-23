#!/usr/bin/env python3
"""Validate the built app database: table set, v2/events shape, counts.

Usage: python3 app_db/verify_app_db.py [path/to/app.sqlite]
"""
import re
import sqlite3
import sys

path = sys.argv[1] if len(sys.argv) > 1 else "app_db/app.sqlite"
db = sqlite3.connect(path)
tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
views = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='view'")}
fail = []

expected = {"v2", "events", "q_meta", "q_ayah", "q_tafsir"}
if expected - tables:
    fail.append("missing tables: %s" % sorted(expected - tables))
if "quran_final" not in views:
    fail.append("missing quran_final view")

v2cols = [d[1] for d in db.execute("PRAGMA table_info(v2)")]
if len(v2cols) != 20 or v2cols[-1] != "notify_hijri_date":
    fail.append("v2 columns wrong (%d): %s" % (len(v2cols), v2cols))
evcols = [d[1] for d in db.execute("PRAGMA table_info(events)")]
if len(evcols) != 8:
    fail.append("events columns wrong (%d): %s" % (len(evcols), evcols))

v2n = db.execute("SELECT COUNT(*) FROM v2").fetchone()[0]
evn = db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
qn = db.execute("SELECT COUNT(*) FROM quran_final").fetchone()[0]
if v2n < 1000:
    fail.append("v2 too small: %d" % v2n)
if evn < 100:
    fail.append("events too small: %d" % evn)
if qn < 5000:
    fail.append("quran_final too small: %d" % qn)

bad_dl = db.execute(
    "SELECT COUNT(*) FROM events WHERE deeplink_id<>'' "
    "AND deeplink_id GLOB '[0-9]*' "
    "AND (CAST(deeplink_id AS INTEGER) < 1 OR CAST(deeplink_id AS INTEGER) > ?)",
    (v2n,)).fetchone()[0]
if bad_dl:
    fail.append("deeplinks outside v2 id range: %d" % bad_dl)

date_re = re.compile(r"^\d{1,2}-\d{1,2}$")
bad_dates = [r[0] for r in db.execute("SELECT date FROM events") if not date_re.match(str(r[0] or ""))]
if bad_dates:
    fail.append("bad event dates: %s" % bad_dates[:5])

db.close()
print("v2=%d events=%d quran_final=%d" % (v2n, evn, qn))
if fail:
    print("FAIL")
    for f in fail:
        print(" -", f)
    sys.exit(1)
print("PASS")
