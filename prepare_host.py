#!/usr/bin/env python3
"""Prepare dna_gu.sqlite for Turso hosting.

Adds host/sync tables, the majmuo_cont_id column, and backfills cont_id
for the majmuo line rows. Run once before publishing to Turso.
"""
import csv
import os
import sqlite3
from turso_db import ensure_host_schema

DB = os.environ.get("DNA_DB", "dna_gu.sqlite")
REPORT = "majmuo_lines_added_report.csv"

def norm(s):
    return (s or "").strip()

def backfill_cont_ids(cur):
    mapping = {}
    with open(REPORT, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            mapping[int(r["category_id"])] = int(r["majmuo_dua_id"])

    assigned = 0
    for cat, dua_id in mapping.items():
        cur.execute(
            "SELECT id FROM item_translations WHERE category_id=? AND sequence>=2 ORDER BY sequence, id",
            (cat,),
        )
        row_ids = [r[0] for r in cur.fetchall()]
        cur.execute(
            "SELECT cont_id, cont_ar, cont_trans, cont_translit, cont_action "
            "FROM majmuo_dualines WHERE dua_id=? ORDER BY cont_lineno, cont_id",
            (dua_id,),
        )
        lines = cur.fetchall()

        # exact count: assign by order
        if len(row_ids) == len(lines):
            for rid, (cid, *_ ) in zip(row_ids, lines):
                cur.execute("UPDATE item_translations SET majmuo_cont_id=? WHERE id=?", (cid, rid))
                assigned += 1
            continue

        # greedy content match for differing counts
        used = set()
        for rid in row_ids:
            cur.execute(
                "SELECT arabic, translation, transliteration, english FROM item_translations WHERE id=?",
                (rid,),
            )
            ar, tr, tl, en = cur.fetchone()
            key = (norm(ar), norm(tr), norm(tl), norm(en))
            best = None
            for idx, (cid, car, ctr, ctl, cen) in enumerate(lines):
                if idx in used:
                    continue
                lkey = (norm(car), norm(ctr), norm(ctl), norm(cen) if not (car or ctr or ctl) else "")
                # normalize cont_action rule: content line -> english NULL
                if car or ctr or ctl:
                    lkey = (norm(car), norm(ctr), norm(ctl), "")
                if lkey == key:
                    best = idx
                    break
            if best is not None:
                cid = lines[best][0]
                cur.execute("UPDATE item_translations SET majmuo_cont_id=? WHERE id=?", (cid, row_ids[row_ids.index(rid)]))
                assigned += 1
                used.add(best)

    return assigned


def main():
    from turso_db import LocalDB
    db = LocalDB(DB)
    ensure_host_schema(db)
    db.conn.commit()

    cur = db.conn.cursor()
    cur.execute("SELECT COUNT(*) FROM item_translations WHERE sequence>=2 AND majmuo_cont_id IS NOT NULL")
    before = cur.fetchone()[0]
    cur.execute("SELECT COUNT(*) FROM item_translations WHERE sequence>=2")
    total = cur.fetchone()[0]
    print("line rows before:", total, "already assigned:", before)

    assigned = backfill_cont_ids(cur)
    db.conn.commit()
    cur.execute("SELECT COUNT(*) FROM item_translations WHERE sequence>=2 AND majmuo_cont_id IS NOT NULL")
    after = cur.fetchone()[0]
    print("assigned this run:", assigned, "total assigned:", after, "of", total)
    cur.execute("SELECT COUNT(*) FROM majmuo_pending_changes")
    print("pending rows:", cur.fetchone()[0])
    db.close()


if __name__ == "__main__":
    main()