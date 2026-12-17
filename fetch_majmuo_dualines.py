#!/usr/bin/env python3
"""Fetch all majmuo.com duas into CSV + dna_gu.sqlite.

Uses duas.php (authoritative id list) then dua.php?id=N for content lines.
Writes: majmuo_duas.csv, majmuo_dualines.csv, tables majmuo_duas + majmuo_dualines.
"""
import csv
import json
import sqlite3
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

DB_PATH = "dna_gu.sqlite"
DUA_CSV = "majmuo_duas.csv"
LINE_CSV = "majmuo_dualines.csv"
API = "https://majmuo.com/webservices/"
HEADERS = [
    "accept: application/json",
    "accept-language: en-US,en;q=0.9",
    "referer: https://majmuo.com/",
    "user-agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
]
COOKIE = "mj_recent=809%2C285%2C434%2C733; mj_set=%7B%7D"
WORKERS = 4
RETRIES = 4

LINE_FIELDS = [
    "cont_id", "dua_id", "cont_lineno", "cont_action", "cont_ar",
    "cont_trans", "cont_translit", "cont_ref",
    "created_on", "modified_on", "cont_status",
]
DUA_FIELDS = [
    "dua_id", "cat_id", "sr_no", "dua_name", "dua_name_guj", "dua_name_ar",
    "dua_reference", "dua_video", "dua_pdf", "dua_tags", "dua_audio",
    "dua_days", "dua_dates", "dua_time", "dua_status", "thumb",
    "created_on", "modified_on",
]


def api_get(url: str, retries: int = RETRIES):
    """GET a webservices endpoint; return parsed JSON. Retries on network/5xx."""
    cmd = ["curl", "-s", "--max-time", "30", "-w", "\n%{http_code}",
           "--url", url, "-b", COOKIE]
    for h in HEADERS:
        cmd += ["-H", h]
    last_err = None
    for attempt in range(retries):
        out = subprocess.run(cmd, capture_output=True, text=True)
        if out.returncode == 0:
            body, _, code = out.stdout.rpartition("\n")
            if code.strip() == "200":
                try:
                    return json.loads(body)
                except json.JSONDecodeError:
                    last_err = f"non-JSON: {body[:120]!r}"
            else:
                last_err = f"HTTP {code.strip()}"
        else:
            last_err = out.stderr.strip() or f"curl exit {out.returncode}"
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"{url}: failed after {retries} tries: {last_err}")


def fetch_line_list(dua_id: int):
    """Return content rows for a dua id, or [] when none exist."""
    data = api_get(API + f"dua.php?id={dua_id}")
    if data.get("status") != "Success":
        return []
    rows = data.get("response", [])
    return rows if isinstance(rows, list) else []


def main():
    # 1. Authoritative dua list
    print("fetching duas.php list ...")
    data = api_get(API + "duas.php")
    meta_rows = data["response"]
    if not isinstance(meta_rows, list):
        raise RuntimeError("duas.php returned unexpected shape")
    dua_ids = sorted({int(r["dua_id"]) for r in meta_rows})
    print(f"{len(meta_rows)} list rows, {len(dua_ids)} distinct dua ids "
          f"(min={dua_ids[0]}, max={dua_ids[-1]})")

    # 2. Content lines, parallel with modest concurrency
    all_rows = []
    empty_ids = []
    done = 0
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        futs = {ex.submit(fetch_line_list, i): i for i in dua_ids}
        for fut in as_completed(futs):
            did = futs[fut]
            try:
                rows = fut.result()
            except Exception as e:
                print(f"id {did}: FAILED ({e}) -- retrying once serially")
                time.sleep(3)
                rows = fetch_line_list(did)
            if rows:
                all_rows.extend(rows)
            else:
                empty_ids.append(did)
            done += 1
            if done % 200 == 0:
                print(f"  {done}/{len(dua_ids)} done "
                      f"({time.time() - t0:.0f}s, {len(all_rows)} lines)")

    all_rows.sort(key=lambda r: (int(r["dua_id"]), int(r.get("cont_lineno", 0) or 0)))
    print(f"fetched {len(dua_ids)} duas: {len(all_rows)} content lines, "
          f"{len(empty_ids)} with no content lines")
    if empty_ids:
        print(f"empty ids: {empty_ids}")

    # 3. CSVs
    with open(LINE_CSV, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=LINE_FIELDS, quoting=csv.QUOTE_ALL,
                           extrasaction="ignore")
        w.writeheader()
        for r in all_rows:
            w.writerow({k: (r.get(k) or "") for k in LINE_FIELDS})
    print(f"wrote {LINE_CSV}")

    with open(DUA_CSV, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=DUA_FIELDS, quoting=csv.QUOTE_ALL,
                           extrasaction="ignore")
        w.writeheader()
        for r in sorted(meta_rows, key=lambda r: int(r["dua_id"])):
            w.writerow({k: (r.get(k) or "") for k in DUA_FIELDS})
    print(f"wrote {DUA_CSV}")

    # 4. SQLite
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE IF NOT EXISTS majmuo_duas (
            dua_id       INTEGER PRIMARY KEY,
            cat_id       INTEGER,
            sr_no        INTEGER,
            dua_name     TEXT NOT NULL DEFAULT '',
            dua_name_guj TEXT NOT NULL DEFAULT '',
            dua_name_ar  TEXT NOT NULL DEFAULT '',
            dua_reference TEXT NOT NULL DEFAULT '',
            dua_video    TEXT NOT NULL DEFAULT '',
            dua_pdf      TEXT NOT NULL DEFAULT '',
            dua_tags     TEXT NOT NULL DEFAULT '',
            dua_audio    TEXT NOT NULL DEFAULT '',
            dua_days     TEXT NOT NULL DEFAULT '',
            dua_dates    TEXT NOT NULL DEFAULT '',
            dua_time     TEXT NOT NULL DEFAULT '',
            dua_status   INTEGER NOT NULL DEFAULT 1,
            thumb        TEXT NOT NULL DEFAULT '',
            created_on   TEXT,
            modified_on  TEXT
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS majmuo_dualines (
            cont_id       INTEGER PRIMARY KEY,
            dua_id        INTEGER NOT NULL,
            cont_lineno   INTEGER NOT NULL,
            cont_action   TEXT NOT NULL DEFAULT '',
            cont_ar       TEXT NOT NULL DEFAULT '',
            cont_trans    TEXT NOT NULL DEFAULT '',
            cont_translit TEXT NOT NULL DEFAULT '',
            cont_ref      TEXT NOT NULL DEFAULT '',
            created_on    TEXT,
            modified_on   TEXT,
            cont_status   INTEGER NOT NULL DEFAULT 1
        )
    """)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_dualines_dua "
                "ON majmuo_dualines (dua_id, cont_lineno)")

    cur.execute("DELETE FROM majmuo_duas")
    cur.executemany(
        "INSERT INTO majmuo_duas (dua_id, cat_id, sr_no, dua_name, dua_name_guj, "
        "dua_name_ar, dua_reference, dua_video, dua_pdf, dua_tags, dua_audio, "
        "dua_days, dua_dates, dua_time, dua_status, thumb, created_on, modified_on) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                int(r["dua_id"]),
                int(r.get("cat_id") or 0),
                int(r.get("sr_no") or 0),
                r.get("dua_name") or "", r.get("dua_name_guj") or "",
                r.get("dua_name_ar") or "", r.get("dua_reference") or "",
                r.get("dua_video") or "", r.get("dua_pdf") or "",
                r.get("dua_tags") or "", r.get("dua_audio") or "",
                r.get("dua_days") or "", r.get("dua_dates") or "",
                r.get("dua_time") or "",
                int(r.get("dua_status") or 1),
                r.get("thumb") or "", r.get("created_on"), r.get("modified_on"),
            )
            for r in meta_rows
        ],
    )

    cur.execute("DELETE FROM majmuo_dualines")
    cur.executemany(
        "INSERT INTO majmuo_dualines (cont_id, dua_id, cont_lineno, cont_action, "
        "cont_ar, cont_trans, cont_translit, cont_ref, created_on, modified_on, cont_status) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                int(r["cont_id"]),
                int(r["dua_id"]),
                int(r.get("cont_lineno", 0) or 0),
                r.get("cont_action") or "",
                r.get("cont_ar") or "",
                r.get("cont_trans") or "",
                r.get("cont_translit") or "",
                r.get("cont_ref") or "",
                r.get("created_on"), r.get("modified_on"),
                int(r.get("cont_status", 1) or 1),
            )
            for r in all_rows
        ],
    )
    conn.commit()
    n_duas = cur.execute("SELECT COUNT(*) FROM majmuo_duas").fetchone()[0]
    n_lines = cur.execute("SELECT COUNT(*) FROM majmuo_dualines").fetchone()[0]
    n_with = cur.execute(
        "SELECT COUNT(DISTINCT dua_id) FROM majmuo_dualines").fetchone()[0]
    print(f"majmuo_duas: {n_duas} rows | majmuo_dualines: {n_lines} rows "
          f"({n_with} duas with content)")
    conn.close()


if __name__ == "__main__":
    sys.exit(main())