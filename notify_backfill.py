#!/usr/bin/env python3
"""Backfill categories.notify_hijri_date for approved line-by-line items.

Combines majmuo dua scheduling (dua_dates + dua_days) into comma-separated
tokens stored in the existing categories.notify_hijri_date column:

  - Hijri date tokens  D-M (e.g. 14-8). Wildcard formats are preserved:
    0-M (any day of month M), D-0 (day D of any month), 0-0 (any date).
  - Weekday tokens     WEEKDAY:MONDAY ... (uppercase, one token per weekday;
    all seven are preserved when the source lists all seven).
  - Date and weekday rules OR-match: a notification fires when ANY token
    matches today's Hijri date / weekday (Asia/Dubai).

Only approved items (any item_translations row with is_line_by_line=1) that
are mapped through majmuo_local_map get a value. The existing column is
reused (no new columns) and the backfill is idempotent: rows whose value
already matches are left untouched and reported as unchanged.

Usage:
  python3 notify_backfill.py             # apply + report
  python3 notify_backfill.py --dry-run   # report only, no DB writes
  python3 notify_backfill.py --check     # token-matching self test
"""
import argparse
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def load_env_local():
    """Load .env.local (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN) if not set."""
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


from turso_db import get_db

WEEKDAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]


def parse_days(s):
    """dua_days -> (tokens, bad). Uppercase WEEKDAY:X tokens, deduped."""
    toks, bad, seen = [], [], set()
    for part in (s or "").split(","):
        p = part.strip().upper()
        if not p:
            continue
        if p in WEEKDAYS:
            tok = "WEEKDAY:" + p
            if tok not in seen:
                seen.add(tok)
                toks.append(tok)
        else:
            bad.append(part.strip())
    return toks, bad


def parse_dates(s):
    """dua_dates -> (tokens, bad). D-M tokens, wildcards 0-M / D-0 / 0-0 kept."""
    toks, bad, seen = [], [], set()
    for part in (s or "").split(","):
        p = part.strip()
        if not p:
            continue
        m = re.match(r"^(\d+)\s*-\s*(\d+)$", p)
        if not m:
            bad.append(p)
            continue
        d, mo = int(m.group(1)), int(m.group(2))
        if d > 30 or mo > 12:
            bad.append(p)
            continue
        tok = "%d-%d" % (d, mo)
        if tok not in seen:
            seen.add(tok)
            toks.append(tok)
    return toks, bad


def build_tokens(days, dates):
    d_toks, d_bad = parse_days(days)
    t_toks, t_bad = parse_dates(dates)
    out, seen = [], set()
    for tok in d_toks + t_toks:
        if tok not in seen:
            seen.add(tok)
            out.append(tok)
    return out, d_bad + t_bad


def token_matches(tok, hday, hmonth, weekday):
    if tok.startswith("WEEKDAY:"):
        return tok.split(":", 1)[1] == (weekday or "").upper()
    m = re.match(r"^(\d+)-(\d+)$", tok)
    if not m:
        return False
    d, mo = int(m.group(1)), int(m.group(2))
    if d != 0 and d != hday:
        return False
    if mo != 0 and mo != hmonth:
        return False
    return True


def value_matches(value, hday, hmonth, weekday):
    return any(token_matches(t.strip(), hday, hmonth, weekday)
               for t in (value or "").split(",") if t.strip())


def check():
    # (value, hday, hmonth, weekday, expected)
    cases = [
        ("WEEKDAY:THURSDAY,14-8", 14, 8, "THURSDAY", True),  # 14 Rajab 1448 date rule
        ("WEEKDAY:THURSDAY,14-8", 14, 8, "FRIDAY", True),   # OR via weekday rule
        ("WEEKDAY:THURSDAY,14-8", 15, 8, "FRIDAY", False),
        ("WEEKDAY:THURSDAY,14-8", 14, 9, "MONDAY", False),
        ("0-9", 5, 9, "MONDAY", True),                      # any day of month 9
        ("0-9", 5, 8, "MONDAY", False),
        ("13-0", 13, 3, "MONDAY", True),                    # day 13 of any month
        ("13-0", 14, 3, "MONDAY", False),
        ("0-0", 1, 1, "SUNDAY", True),                      # any date
        ("13-9,14-9,15-9", 14, 9, "MONDAY", True),
        ("WEEKDAY:MONDAY,WEEKDAY:TUESDAY,WEEKDAY:WEDNESDAY,WEEKDAY:THURSDAY,WEEKDAY:FRIDAY,WEEKDAY:SATURDAY,WEEKDAY:SUNDAY", 3, 5, "SATURDAY", True),
        ("", 1, 1, "MONDAY", False),
    ]
    ok = True
    for value, hd, hm, wd, want in cases:
        got = value_matches(value, hd, hm, wd)
        mark = "ok " if got == want else "FAIL"
        if got != want:
            ok = False
        print("  %s %-55s (%s,%s,%s) -> %s" % (mark, value or "(empty)", hd, hm, wd, got))
    toks, bad = build_tokens("MONDAY,TUESDAY,WEDNESDAY,THURSDAY,FRIDAY,SATURDAY,SUNDAY", "")
    print("  all-seven -> %d tokens: %s" % (len(toks), ",".join(toks)))
    if len(toks) != 7 or bad:
        ok = False
    toks, bad = build_tokens("Thursday,Friday", "22-9,23-9,22-9")
    print("  mixed -> %s (bad=%s)" % (",".join(toks), bad or "none"))
    if toks != ["WEEKDAY:THURSDAY", "WEEKDAY:FRIDAY", "22-9", "23-9"] or bad:
        ok = False
    print("CHECK:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="report only, no DB writes")
    ap.add_argument("--check", action="store_true", help="token-matching self test")
    args = ap.parse_args()
    if args.check:
        sys.exit(check())

    load_env_local()
    db = get_db()
    approved = {int(r["cid"]) for r in db.query(
        "SELECT DISTINCT category_id AS cid FROM item_translations WHERE is_line_by_line=1"
    )}
    maps = db.query(
        "SELECT m.local_category_id AS cid, d.dua_days, d.dua_dates "
        "FROM majmuo_local_map m JOIN majmuo_duas d ON d.dua_id=m.dua_id "
        "WHERE m.local_category_id IS NOT NULL"
    )
    by_cat = {}
    for m in maps:
        by_cat.setdefault(int(m["cid"]), []).append(m)

    print("approved items: %d" % len(approved))
    updated = empty = unchanged = 0
    bad_report = []
    for cid in sorted(approved):
        currow = db.query("SELECT notify_hijri_date AS v FROM categories WHERE id=?", (cid,))
        cur = (currow[0]["v"] if currow else "") or ""
        toks, bad = [], []
        for m in by_cat.get(cid, []):
            t, b = build_tokens(m["dua_days"], m["dua_dates"])
            for x in t:
                if x not in toks:
                    toks.append(x)
            bad.extend(b)
        value = ",".join(toks)
        if bad:
            bad_report.append((cid, bad))
        if not value:
            empty += 1
            print("  cat %d: no scheduling data (dua_days/dua_dates empty) -> %s" % (cid, cur or "NULL"))
            continue
        if value == cur:
            unchanged += 1
            continue
        updated += 1
        print("  cat %d: %s -> %s%s" % (cid, cur or "NULL", value, "  (dry run)" if args.dry_run else ""))
        if not args.dry_run:
            db.execute("UPDATE categories SET notify_hijri_date=? WHERE id=?", (value, cid))

    print("\nSummary:")
    print("  updated: %d%s" % (updated, " (dry run)" if args.dry_run else ""))
    print("  unchanged: %d" % unchanged)
    print("  no scheduling data: %d" % empty)
    if bad_report:
        print("  invalid tokens preserved/reported:")
        for cid, bad in bad_report:
            print("    cat %d: %s" % (cid, ", ".join(bad)))

    # real-data validation incl. 14 Rajab 1448 style date
    if not args.dry_run:
        v16 = db.query("SELECT notify_hijri_date AS v FROM categories WHERE id=16")
        v16 = (v16[0]["v"] if v16 else "") or ""
        print("\n  cat 16 value: %r" % v16)
        print("  matches 14-8/Thursday: %s" % value_matches(v16, 14, 8, "THURSDAY"))
        print("  matches Friday only:   %s" % value_matches(v16, 15, 8, "FRIDAY"))
    db.close()


if __name__ == "__main__":
    main()
