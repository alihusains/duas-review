#!/usr/bin/env python3
"""Generate web/data.js (the review UI's category-tree fallback).

Tree source is either the local sqlite (--turso off, DNA_DB) or the live
Turso review DB (--turso), which is authoritative for placed categories.
Turso URL/token defaults are embedded so the deployed UI can fetch live
content without a config prompt.
"""
import argparse
import json
import os
import sqlite3

DB = os.environ.get("DNA_DB", "dna_gu.sqlite")
OUT = "web/data.js"
DEFAULT_URL = os.environ.get("TURSO_DATABASE_URL", "")
DEFAULT_TOKEN = os.environ.get("TURSO_AUTH_TOKEN", "")

CAT_SQL = ("SELECT id, parent_id, sequence, lang_name, english_name, "
           "is_last_level FROM categories")


def cats_from_sqlite():
    conn = sqlite3.connect(DB)
    rows = conn.execute(CAT_SQL).fetchall()
    conn.close()
    return [{"id": r[0], "parent_id": r[1], "sequence": r[2],
             "lang_name": r[3], "english_name": r[4],
             "is_last_level": r[5]} for r in rows]


def cats_from_turso():
    from turso_db import get_db
    db = get_db()
    rows = db.query(CAT_SQL)
    db.close()
    return [{"id": int(r["id"]), "parent_id": r["parent_id"],
             "sequence": r["sequence"], "lang_name": r["lang_name"],
             "english_name": r["english_name"],
             "is_last_level": r["is_last_level"]} for r in rows]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--turso", action="store_true",
                    help="read categories from live Turso instead of sqlite")
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()

    rows = cats_from_turso() if args.turso else cats_from_sqlite()

    cats = {}
    for c in rows:
        cid = int(c["id"])
        pid = c["parent_id"]
        cats[cid] = {"id": cid,
                     "parent": pid if pid not in (None, 0) else None,
                     "seq": c["sequence"] if c["sequence"] is not None else 0,
                     "lang": c["lang_name"] or "", "eng": c["english_name"] or "",
                     "leaf": bool(c["is_last_level"]), "children": []}
    roots = []
    for c in cats.values():
        if c["parent"] is None or c["parent"] not in cats:
            roots.append(c)
        else:
            cats[c["parent"]]["children"].append(c)

    def sort_tree(c):
        c["children"].sort(key=lambda x: (x["seq"], x["id"]))
        for ch in c["children"]:
            sort_tree(ch)

    for r in roots:
        sort_tree(r)
    roots.sort(key=lambda x: (x["seq"], x["id"]))

    nodes = {}
    for c in cats.values():
        nodes[str(c["id"])] = {"id": c["id"], "parent": c["parent"],
                               "lang": c["lang"], "eng": c["eng"],
                               "leaf": c["leaf"],
                               "children": [ch["id"] for ch in c["children"]]}

    data = {"roots": [r["id"] for r in roots], "nodes": nodes}

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        f.write("window.DATA = " + json.dumps(data, ensure_ascii=False) + ";\n")
        f.write("window.DEFAULT_TURSO_URL = " + json.dumps(DEFAULT_URL) + ";\n")
        f.write("window.DEFAULT_TURSO_TOKEN = " + json.dumps(DEFAULT_TOKEN) + ";\n")
    print("wrote", args.out, "roots", len(roots), "nodes", len(nodes))


if __name__ == "__main__":
    main()
