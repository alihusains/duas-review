#!/usr/bin/env python3
"""Build events_aamal_list — map aamals (duas) to each majmuo event.

Mirrors the "Todays Dua" logic of majmuo.com (assets/js/app.js todayDuas):
every dua carries date keys in dua_dates ("day-month", "0-month", "0-0")
and weekday names in dua_days. For each event (ev_day, ev_month):

  priority 1  scope 'day'    dua_dates contains "{ev_day}-{ev_month}"
  priority 2  scope 'month'  dua_dates contains "0-{ev_month}"
  priority 3  scope 'global' dua_dates contains "0-0"

When a dua matches more than one key for the same event the highest
priority (lowest number) wins. Each row also carries local_category_id
from majmuo_local_map when the dua is mapped to a local category, so
the review app can link the aamal.

Writes to local dna_gu.sqlite and, when TURSO_* env is set, to Turso.
The table is fully rebuilt on every run.

Usage:
  python3 build_events_aamal_list.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from turso_db import LocalDB, TursoDB

HIJRI_GU = ["મોહર્રમ", "સફર", "રબીઉલ અવ્વલ", "રબીઉલ આખર", "જમાદીઉલ અવ્વલ",
            "જમાદીઉલ આખર", "રજબ", "શાબાન", "રમઝાન", "શવ્વાલ", "ઝિલ્કાદ", "ઝિલ્હજ"]

CREATE_SQL = """
CREATE TABLE IF NOT EXISTS events_aamal_list (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ev_id INTEGER NOT NULL,
    event_day INTEGER NOT NULL,
    event_month INTEGER NOT NULL,
    date_key TEXT NOT NULL,
    scope TEXT NOT NULL,             -- day | month | global
    priority INTEGER NOT NULL,       -- 1 day-specific, 2 month-specific, 3 global
    dua_id INTEGER NOT NULL,
    local_category_id INTEGER,
    lineno INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(ev_id, dua_id)
)
"""
INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_eal_ev ON events_aamal_list(ev_id, priority, lineno)"
INSERT_SQL = (
    "INSERT INTO events_aamal_list "
    "(ev_id, event_day, event_month, date_key, scope, priority, dua_id, "
    " local_category_id, lineno, status) VALUES (?,?,?,?,?,?,?,?,?,1)"
)


def date_keys(s):
    return {k.strip() for k in (s or "").split(",") if k.strip()}


def build_rows(db):
    events = db.query(
        "SELECT ev_id, ev_day, ev_month FROM majmuo_events ORDER BY ev_month, ev_day, ev_id"
    )
    duas = db.query("SELECT dua_id, dua_dates FROM majmuo_duas")
    lmap = {
        r["dua_id"]: r["local_category_id"]
        for r in db.query(
            "SELECT dua_id, local_category_id FROM majmuo_local_map WHERE local_category_id IS NOT NULL"
        )
    }
    parsed = [(int(d["dua_id"]), date_keys(d["dua_dates"])) for d in duas]

    best = {}
    for ev in events:
        eid, day, month = int(ev["ev_id"]), int(ev["ev_day"]), int(ev["ev_month"])
        dk_day = str(day) + "-" + str(month)
        dk_month = "0-" + str(month)
        for did, keys in parsed:
            if dk_day in keys:
                scope, prio, dk = "day", 1, dk_day
            elif dk_month in keys:
                scope, prio, dk = "month", 2, dk_month
            elif "0-0" in keys:
                scope, prio, dk = "global", 3, "0-0"
            else:
                continue
            key = (eid, did)
            cur = best.get(key)
            if cur is None or prio < cur["priority"]:
                best[key] = {
                    "ev_id": eid, "event_day": day, "event_month": month,
                    "date_key": dk, "scope": scope, "priority": prio,
                    "dua_id": did, "local_category_id": lmap.get(did),
                }

    rows = sorted(best.values(), key=lambda r: (r["ev_id"], r["priority"], r["dua_id"]))
    seq = {}
    for r in rows:
        k = (r["ev_id"], r["scope"])
        seq[k] = seq.get(k, 0) + 1
        r["lineno"] = seq[k]
    return rows


def write_db(db, rows):
    db.execute(CREATE_SQL)
    db.execute(INDEX_SQL)
    db.execute("DELETE FROM events_aamal_list")
    items = [
        (INSERT_SQL, (
            r["ev_id"], r["event_day"], r["event_month"], r["date_key"],
            r["scope"], r["priority"], r["dua_id"], r["local_category_id"], r["lineno"],
        ))
        for r in rows
    ]
    db.execute_many(items)


def summarize(db, label):
    total = db.query("SELECT COUNT(*) AS c FROM events_aamal_list")[0]["c"]
    by_scope = db.query(
        "SELECT scope, COUNT(*) AS c FROM events_aamal_list GROUP BY scope"
    )
    covered = db.query(
        "SELECT COUNT(DISTINCT ev_id) AS c FROM events_aamal_list"
    )[0]["c"]
    events = db.query("SELECT COUNT(*) AS c FROM majmuo_events")[0]["c"]
    print(str(label) + ": " + str(total) + " rows, " + str(covered) + " of " + str(events) + " events have aamals")
    for s in by_scope:
        print("  " + str(s["scope"]) + ": " + str(s["c"]))


def show_example(db, day, month):
    print("")
    print(str(day) + "-" + str(month) + "  " + gu_num(day) + " મી માહે " + (HIJRI_GU[month - 1] if 1 <= month <= 12 else "?"))
    evs = db.query(
        "SELECT ev_id, ev_title FROM majmuo_events WHERE ev_day=? AND ev_month=? ORDER BY ev_id",
        (day, month),
    )
    for e in evs:
        print("  event " + str(e["ev_id"]) + ": " + (e["ev_title"] or ""))
        rows = db.query(
            "SELECT eal.priority, eal.scope, eal.lineno, eal.dua_id, eal.local_category_id, d.dua_name_guj "
            "FROM events_aamal_list eal JOIN majmuo_duas d ON d.dua_id = eal.dua_id "
            "WHERE eal.ev_id=? ORDER BY eal.priority, eal.lineno",
            (e["ev_id"],),
        )
        for r in rows:
            loc = r["local_category_id"]
            print("    [" + str(r["priority"]) + " " + r["scope"] + "] dua " + str(r["dua_id"]) +
                  (" -> local cat " + str(loc) if loc is not None else "") +
                  ": " + (r["dua_name_guj"] or ""))
        if not rows:
            print("    (no aamals)")


def gu_num(n):
    digits = "૦૧૨૩૪૫૬૭૮૯"
    return "".join(digits[int(ch)] for ch in str(n))


def main():
    local = LocalDB("dna_gu.sqlite")
    rows = build_rows(local)
    write_db(local, rows)
    summarize(local, "local dna_gu.sqlite")
    show_example(local, 15, 7)

    url = os.environ.get("TURSO_DATABASE_URL")
    token = os.environ.get("TURSO_AUTH_TOKEN")
    if url and token:
        remote = TursoDB(url, token)
        write_db(remote, rows)
        summarize(remote, "Turso")
        remote.close()
    else:
        print("Turso: skipped (set TURSO_DATABASE_URL / TURSO_AUTH_TOKEN)")
    local.close()


if __name__ == "__main__":
    main()
