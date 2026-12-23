#!/usr/bin/env python3
"""Check majmuo.com for new or changed duas and store pending changes.

The script never changes item_translations content. It only updates the
majmuo_duas / majmuo_dualines mirror tables and writes rows into
majmuo_pending_changes. A reviewer (web app or local) then applies or rejects
each pending change, optionally line by line.

Usage:
  python3 sync_majmuo.py               # incremental
  python3 sync_majmuo.py --full       # scan all duas
  python3 sync_majmuo.py --dry-run    # report only, no DB writes
"""
import argparse
import csv
import json
import os
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fetch_majmuo_dualines as M
from turso_db import get_db, ensure_host_schema

DUA_META_FIELDS = [
    "dua_name", "dua_name_guj", "dua_name_ar", "dua_reference", "dua_video",
    "dua_pdf", "dua_tags", "dua_audio", "dua_days", "dua_dates", "dua_time",
    "dua_status", "thumb", "created_on", "modified_on",
]


def load_local_map(db):
    rows = db.query(
        "SELECT dua_id, local_category_id FROM majmuo_local_map WHERE local_category_id IS NOT NULL"
    )
    return {r["dua_id"]: r["local_category_id"] for r in rows}


def meta_row(db, dua_id):
    rows = db.query("SELECT * FROM majmuo_duas WHERE dua_id=?", (dua_id,))
    return rows[0] if rows else None


def line_rows(db, dua_id):
    return db.query(
        "SELECT cont_id, cont_lineno, cont_action, cont_ar, cont_trans, cont_translit, cont_status "
        "FROM majmuo_dualines WHERE dua_id=? ORDER BY cont_lineno, cont_id",
        (dua_id,),
    )


def norm(s):
    return (s or "").strip()


def meta_differs(old, fresh):
    if old is None:
        return True
    for f in DUA_META_FIELDS:
        if str(old.get(f) or "") != str(fresh.get(f) or ""):
            return True
    return False


def line_fields(line):
    ar = norm(line.get("cont_ar"))
    tr = norm(line.get("cont_trans"))
    tl = norm(line.get("cont_translit"))
    en = norm(line.get("cont_action"))
    if ar or tr or tl:
        en = None
    if en == "":
        en = None
    if ar == "":
        ar = None
    if tr == "":
        tr = None
    if tl == "":
        tl = None
    return (ar, tr, tl, en)


def row_fields(row):
    ar = norm(row.get("arabic"))
    tr = norm(row.get("translation"))
    tl = norm(row.get("transliteration"))
    en = norm(row.get("english"))
    if ar or tr or tl:
        en = None
    if en == "":
        en = None
    if ar == "":
        ar = None
    if tr == "":
        tr = None
    if tl == "":
        tl = None
    return (ar, tr, tl, en)


def recompute_pending(db, cat_id, dua_id, batch_id):
    # remove old pending rows for this category
    db.execute(
        "DELETE FROM majmuo_pending_changes WHERE category_id=? AND status='pending'",
        (cat_id,),
    )

    current_rows = db.query(
        "SELECT id, sequence, arabic, translation, transliteration, english, majmuo_cont_id "
        "FROM item_translations WHERE category_id=? AND sequence>=2 ORDER BY sequence, id",
        (cat_id,),
    )
    fresh_lines = line_rows(db, dua_id)
    # only active lines
    fresh_lines = [l for l in fresh_lines if int(l.get("cont_status") or 1) == 1]
    fresh_by_cont = {int(l["cont_id"]): line_fields(l) for l in fresh_lines}

    # match current rows to cont_ids (by stored cont_id, then by content)
    current_by_cont = {}
    unmatched = []
    for r in current_rows:
        cid = r.get("majmuo_cont_id")
        if cid is not None and int(cid) in fresh_by_cont and int(cid) not in current_by_cont:
            current_by_cont[int(cid)] = r
        else:
            unmatched.append(r)

    remaining = [cid for cid in fresh_by_cont if cid not in current_by_cont]
    for r in unmatched:
        key = row_fields(r)
        found = None
        for cid in remaining:
            if fresh_by_cont[cid] == key:
                found = cid
                break
        if found is not None:
            current_by_cont[found] = r
            remaining.remove(found)

    inserts = []
    # updates and adds
    for cid, nf in fresh_by_cont.items():
        cur = current_by_cont.get(cid)
        if cur is not None:
            if row_fields(cur) != nf:
                inserts.append((
                    "update", cur["id"], cid, None,
                    row_fields(cur)[0], row_fields(cur)[1], row_fields(cur)[2], row_fields(cur)[3],
                    nf[0], nf[1], nf[2], nf[3],
                ))
        else:
            inserts.append((
                "add", None, cid, None,
                None, None, None, None,
                nf[0], nf[1], nf[2], nf[3],
            ))
    # deletes: current rows mapped to cont_ids that are gone
    for cid, r in current_by_cont.items():
        if cid not in fresh_by_cont:
            rf = row_fields(r)
            inserts.append((
                "delete", r["id"], cid, None,
                rf[0], rf[1], rf[2], rf[3],
                None, None, None, None,
            ))

    for kind, row_id, cid, _seq, oa, ot, otl, oe, na, nt, ntl, ne in inserts:
        db.execute(
            "INSERT INTO majmuo_pending_changes "
            "(category_id, dua_id, cont_id, change_type, current_row_id, "
            " old_arabic, old_translation, old_transliteration, old_english, "
            " new_arabic, new_translation, new_transliteration, new_english, "
            " batch_id, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (cat_id, dua_id, cid, kind, row_id,
             oa, ot, otl, oe, na, nt, ntl, ne, batch_id, "pending"),
        )
    return len(inserts)


def upsert_dua(db, meta):
    db.execute(
        "INSERT OR REPLACE INTO majmuo_duas "
        "(dua_id, cat_id, sr_no, dua_name, dua_name_guj, dua_name_ar, dua_reference, "
        " dua_video, dua_pdf, dua_tags, dua_audio, dua_days, dua_dates, dua_time, "
        " dua_status, thumb, created_on, modified_on) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            int(meta["dua_id"]),
            int(meta.get("cat_id") or 0),
            int(meta.get("sr_no") or 0),
            meta.get("dua_name") or "",
            meta.get("dua_name_guj") or "",
            meta.get("dua_name_ar") or "",
            meta.get("dua_reference") or "",
            meta.get("dua_video") or "",
            meta.get("dua_pdf") or "",
            meta.get("dua_tags") or "",
            meta.get("dua_audio") or "",
            meta.get("dua_days") or "",
            meta.get("dua_dates") or "",
            meta.get("dua_time") or "",
            int(meta.get("dua_status") or 1),
            meta.get("thumb") or "",
            meta.get("created_on"),
            meta.get("modified_on"),
        ),
    )


def upsert_lines(db, dua_id, fresh_lines):
    # upsert all lines; delete removed cont_ids
    existing = {r["cont_id"]: r for r in line_rows(db, dua_id)}
    new_ids = set()
    for r in fresh_lines:
        cid = int(r["cont_id"])
        new_ids.add(cid)
        db.execute(
            "INSERT OR REPLACE INTO majmuo_dualines "
            "(cont_id, dua_id, cont_lineno, cont_action, cont_ar, cont_trans, cont_translit, "
            " cont_ref, created_on, modified_on, cont_status) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (
                cid,
                dua_id,
                int(r.get("cont_lineno") or 0),
                r.get("cont_action") or "",
                r.get("cont_ar") or "",
                r.get("cont_trans") or "",
                r.get("cont_translit") or "",
                r.get("cont_ref") or "",
                r.get("created_on"),
                r.get("modified_on"),
                int(r.get("cont_status") or 1),
            ),
        )
    for cid in existing:
        if cid not in new_ids:
            db.execute("DELETE FROM majmuo_dualines WHERE cont_id=?", (cid,))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--full", action="store_true", help="scan all duas, not only changed ones")
    ap.add_argument("--dry-run", action="store_true", help="report only, no DB writes")
    args = ap.parse_args()

    db = get_db()
    ensure_host_schema(db)

    print("fetching duas.php list ...")
    data = M.api_get(M.API + "duas.php")
    meta_rows = data["response"]
    if not isinstance(meta_rows, list):
        raise RuntimeError("duas.php returned unexpected shape")
    fresh_ids = sorted({int(r["dua_id"]) for r in meta_rows})
    fresh_meta_by_id = {int(r["dua_id"]): r for r in meta_rows}

    local_map = load_local_map(db)
    old_meta = {r["dua_id"]: r for r in db.query("SELECT * FROM majmuo_duas")}

    # determine touched ids
    if args.full:
        touched = list(fresh_ids)
    else:
        touched = []
        for did in fresh_ids:
            if meta_differs(old_meta.get(did), fresh_meta_by_id[did]):
                touched.append(did)
        # new ids already in touched via meta_differs (old is None)

    # removed duas (present locally, absent remotely): record as pending changes
    removed = [did for did in old_meta if did not in fresh_meta_by_id]
    batch_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    if removed:
        print(f"duas removed upstream: {len(removed)}")
        for did in removed:
            existing = db.query("SELECT 1 FROM majmuo_pending_changes WHERE dua_id=? AND change_type='remove_dua' AND status='pending'", (did,))
            if existing:
                continue
            if args.dry_run:
                print(f"  would record remove_dua for id {did}")
                continue
            om = old_meta.get(did) or {}
            cid = local_map.get(did)
            meta = json.dumps({"dua_name": om.get("dua_name"), "dua_name_guj": om.get("dua_name_guj"), "dua_id": did})
            db.execute(
                "INSERT INTO majmuo_pending_changes (category_id, dua_id, change_type, meta, status, batch_id) VALUES (?,?,?,?, 'pending', ?)",
                (cid, did, "remove_dua", meta, batch_id),
            )
    print(f"touched duas: {len(touched)} (of {len(fresh_ids)})")

    stats = {"new": 0, "changed": 0, "new_duas": 0, "pending": 0, "line_changes": 0}
    for i, did in enumerate(touched, 1):
        meta = fresh_meta_by_id[did]
        try:
            fresh_lines = M.fetch_line_list(did)
        except Exception as e:
            print(f"  id {did}: FAILED fetch ({e})")
            continue

        old = old_meta.get(did)
        is_new = old is None
        changed = is_new or meta_differs(old, meta)

        # compute line changes against stored (for reporting)
        old_lines = line_rows(db, did)
        old_ids = {int(r["cont_id"]) for r in old_lines}
        new_ids = {int(r["cont_id"]) for r in fresh_lines}
        added_lines = len(new_ids - old_ids)
        deleted_lines = len(old_ids - new_ids)
        changed_lines = 0
        old_by_id = {int(r["cont_id"]): r for r in old_lines}
        for r in fresh_lines:
            cid = int(r["cont_id"])
            if cid in old_by_id and line_fields(r) != line_fields(old_by_id[cid]):
                changed_lines += 1
        has_line_change = (added_lines + deleted_lines + changed_lines) > 0
        fresh_by_cont = {int(r["cont_id"]): line_fields(r) for r in fresh_lines}

        if args.dry_run:
            if changed or has_line_change:
                print(f"  id {did}: meta_changed={changed} lines +{added_lines} -{deleted_lines} ~{changed_lines}")
            continue

        if changed:
            upsert_dua(db, meta)
        if has_line_change or is_new:
            upsert_lines(db, did, fresh_lines)

        cat = local_map.get(did)
        if cat is not None and (changed or has_line_change):
            # only treat as an update for the item if this dua is its current source
            cur_rows = db.query(
                "SELECT majmuo_cont_id FROM item_translations WHERE category_id=? AND sequence>=2",
                (cat,),
            )
            cur_cont = {int(r["majmuo_cont_id"]) for r in cur_rows if r.get("majmuo_cont_id") is not None}
            overlap = len(cur_cont & set(fresh_by_cont))
            if cur_rows and overlap == 0:
                print(f"  id {did} -> cat {cat}: changed, but not the current source for this item (overlap 0); skipped pending")
            else:
                n = recompute_pending(db, cat, did, batch_id)
                stats["pending"] += n
                stats["line_changes"] += (added_lines + deleted_lines + changed_lines)
                if n:
                    print(f"  id {did} -> cat {cat}: {n} pending change(s)")
        if cat is None and is_new:
            # new dua not yet mapped: record as available
            db.execute(
                "INSERT INTO majmuo_pending_changes "
                "(category_id, dua_id, cont_id, change_type, meta, batch_id, status) "
                "VALUES (?,?,?,?,?,?,?)",
                (None, did, None, "new_dua",
                 json.dumps({
                     "dua_name": meta.get("dua_name") or "",
                     "dua_name_guj": meta.get("dua_name_guj") or "",
                     "lines": len(fresh_lines),
                 }, ensure_ascii=False),
                 batch_id, "pending"),
            )
            stats["new_duas"] += 1
            print(f"  new dua {did} ({meta.get('dua_name_guj') or meta.get('dua_name')}) not yet mapped")
        elif cat is not None and is_new:
            # new dua that happens to be mapped (partial) but item may already exist
            db.execute(
                "INSERT INTO majmuo_pending_changes "
                "(category_id, dua_id, cont_id, change_type, meta, batch_id, status) "
                "VALUES (?,?,?,?,?,?,?)",
                (cat, did, None, "new_dua",
                 json.dumps({
                     "dua_name": meta.get("dua_name") or "",
                     "dua_name_guj": meta.get("dua_name_guj") or "",
                     "lines": len(fresh_lines),
                     "suggested_category_id": cat,
                 }, ensure_ascii=False),
                 batch_id, "pending"),
            )
            stats["new_duas"] += 1
            print(f"  new dua {did} ({meta.get('dua_name_guj') or meta.get('dua_name')}) mapped to cat {cat}")

        if is_new:
            stats["new"] += 1
        elif changed or has_line_change:
            stats["changed"] += 1

        if i % 100 == 0:
            print(f"  progress {i}/{len(touched)}")

    if not args.dry_run:
        db.execute(
            "INSERT OR REPLACE INTO majmuo_sync_state (key, value) VALUES (?,?)",
            ("last_sync", batch_id),
        )
        db.execute(
            "INSERT OR REPLACE INTO majmuo_sync_state (key, value) VALUES (?,?)",
            ("last_touched_count", str(len(touched))),
        )

    print("\nSummary:")
    print(f"  new duas: {stats['new']}")
    print(f"  changed duas: {stats['changed']}")
    print(f"  new unmapped duas: {stats['new_duas']}")
    print(f"  pending changes written: {stats['pending']}")
    if args.dry_run:
        print("  (dry run: no DB writes)")
    db.close()


if __name__ == "__main__":
    main()