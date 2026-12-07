"""Incremental Cloudflare Pages sharded-pack migration & daily new-song watcher.

Avoids Cloudflare R2 and avoids storing multi-GB MP3 files inside Git.
Each pack holds up to `pack_capacity` tracks (default 80, ~320-350 MB) and is
deployed to an independent Cloudflare Pages project with `_headers` CORS enabled.
Once a pack hits capacity it is marked `sealed: true` and never re-uploaded.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import sync_changba as sc  # noqa: E402

PACK_HEADERS_CONTENT = (
    "/*\n"
    "  Access-Control-Allow-Origin: *\n"
    "  Access-Control-Allow-Methods: GET, HEAD, OPTIONS\n"
    "  Cache-Control: public, max-age=31536000, immutable\n"
)


def sanitize_slug(value: str) -> str:
    """Normalize a string into a valid Cloudflare Pages project slug."""
    slug = re.sub(r"[^a-z0-9-]+", "-", value.lower()).strip("-")
    return slug[:46] or "tracy-vocal-pack"


def load_json_safe(path: Path, default):
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return default


def merge_catalog(fresh_works: list[dict], existing_works: list[dict]) -> tuple[list[dict], set[str]]:
    """Merge freshly fetched Changba stats with persisted migration fields."""
    by_id = {w["enworkid"]: w for w in existing_works if w.get("enworkid")}
    new_ids: set[str] = set()
    preserve_keys = (
        "description",
        "featured_comments",
        "local_audio",
        "local_cover",
        "audio_url",
        "pack_cover_url",
        "pack_id",
        "audio_filename",
        "cover_filename",
        "file_size_bytes",
        "is_top_pick",
    )

    for w in fresh_works:
        eid = w["enworkid"]
        old = by_id.get(eid)
        if not old:
            new_ids.add(eid)
            continue

        for k in preserve_keys:
            if old.get(k) not in (None, "", []):
                if k == "description" and w.get("description"):
                    continue
                w[k] = old[k]

        if old.get("status") in ("playable", "forbidden", "unavailable", "video_only"):
            w["status"] = old["status"]
        if old.get("status_note"):
            w["status_note"] = old["status_note"]

    return fresh_works, new_ids


def select_batch(works: list[dict], new_ids: set[str], batch_size: int) -> list[dict]:
    """Select up to `batch_size` un-migrated tracks, prioritizing new releases."""
    def needs_migration(w: dict) -> bool:
        if w.get("audio_url"):
            return False
        if w.get("status") in ("forbidden", "unavailable", "video_only"):
            return False
        return True

    candidates = [w for w in works if needs_migration(w)]
    # Sort: brand-new works first, then works already locally cached, then catalog index
    candidates.sort(
        key=lambda w: (
            0 if w["enworkid"] in new_ids else (1 if w.get("local_audio") else 2),
            w.get("index", 99999),
        )
    )
    return candidates[:batch_size]


def ensure_pack(packs_state: dict, pack_prefix: str, capacity: int) -> dict:
    """Return an active unsealed pack or initialize the next pack entry."""
    packs = packs_state.setdefault("packs", [])
    for p in packs:
        if not p.get("sealed") and len(p.get("track_ids", [])) < capacity:
            return p

    next_id = len(packs) + 1
    project_name = f"{pack_prefix}-{next_id}"
    new_pack = {
        "pack_id": next_id,
        "project_name": project_name,
        "base_url": f"https://{project_name}.pages.dev",
        "sealed": False,
        "track_ids": [],
    }
    packs.append(new_pack)
    return new_pack


def run_wrangler(args: list[str], allow_fail: bool = False) -> subprocess.CompletedProcess:
    """Invoke npx wrangler cross-platform cleanly."""
    npx_bin = "npx.cmd" if os.name == "nt" else "npx"
    cmd = [npx_bin, "--yes", "wrangler", *args]
    print("  >", " ".join(cmd))
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.stdout:
        print(proc.stdout.strip())
    if proc.stderr:
        print(proc.stderr.strip())
    if proc.returncode != 0 and not allow_fail:
        raise RuntimeError(f"Wrangler command failed (exit {proc.returncode}): {' '.join(cmd)}")
    return proc


def hydrate_existing_pack_assets(
    pack: dict,
    works_by_id: dict[str, dict],
    site_dir: Path,
    pack_dir: Path,
) -> int:
    """Copy or fetch already-migrated tracks in an active pack before redeployment."""
    restored = 0
    for eid in pack.get("track_ids", []):
        w = works_by_id.get(eid)
        if not w:
            continue
        afname = w.get("audio_filename")
        if not afname and w.get("audio_url"):
            afname = w["audio_url"].rsplit("/", 1)[-1]
        if afname:
            dest_audio = pack_dir / "audio" / afname
            local_candidate = site_dir / "audio" / afname
            if local_candidate.exists() and local_candidate.stat().st_size > 1024:
                dest_audio.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(local_candidate, dest_audio)
                restored += 1
            elif w.get("audio_url"):
                sc.download_file(w["audio_url"], dest_audio)
                restored += 1

        cfname = w.get("cover_filename") or f"{eid}.jpg"
        dest_cover = pack_dir / "covers" / cfname
        local_cover = site_dir / "assets" / "covers" / cfname
        if local_cover.exists() and local_cover.stat().st_size > 512:
            dest_cover.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(local_cover, dest_cover)
        elif w.get("pack_cover_url"):
            try:
                sc.download_file(w["pack_cover_url"], dest_cover)
            except Exception:
                pass
    return restored


def deploy_pack(pack: dict, pack_dir: Path) -> None:
    """Create Pages project if needed and deploy pack folder to production."""
    proj = pack["project_name"]
    create_proc = run_wrangler(
        ["pages", "project", "create", proj, "--production-branch", "main"],
        allow_fail=True,
    )
    if create_proc.returncode != 0:
        combined = f"{create_proc.stdout}\n{create_proc.stderr}".lower()
        if "already exists" not in combined and "8000002" not in combined:
            # Verify whether the project exists under our account by continuing to deploy;
            # if globally taken by another account, deploy below will fail cleanly with an informative error.
            print(f"  Note from project create ({proj}): continuing to deploy check...")

    run_wrangler(
        [
            "pages",
            "deploy",
            str(pack_dir),
            "--project-name",
            proj,
            "--branch",
            "main",
            "--commit-dirty=true",
        ]
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Incrementally migrate Changba tracks to Cloudflare Pages packs.")
    parser.add_argument("--site-dir", default="public", help="Static site directory")
    parser.add_argument("--staging-dir", default="pack_staging", help="Temporary pack build directory")
    parser.add_argument(
        "--pack-prefix",
        default=os.environ.get("CF_PACK_PREFIX", "tracy-vocal-pack"),
        help="Cloudflare Pages project prefix for audio packs",
    )
    parser.add_argument("--pack-capacity", type=int, default=80, help="Max tracks per Pages pack project")
    parser.add_argument("--batch-size", type=int, default=25, help="Max tracks to migrate in this run")
    parser.add_argument("--delay", type=float, default=2.5, help="Delay seconds between Changba detail requests")
    parser.add_argument("--deploy", action="store_true", help="Deploy updated pack(s) to Cloudflare Pages via wrangler")
    parser.add_argument("--dry-run", action="store_true", help="Preview selected batch without downloading or deploying")
    args = parser.parse_args()

    pack_prefix = sanitize_slug(args.pack_prefix)
    site_dir = Path(args.site_dir).resolve()
    staging_root = Path(args.staging_dir).resolve()
    data_dir = site_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)

    works_path = data_dir / "works.json"
    packs_path = data_dir / "packs.json"
    charts_path = data_dir / "charts.json"
    artist_path = data_dir / "artist.json"

    existing_works = load_json_safe(works_path, [])
    packs_state = load_json_safe(
        packs_path,
        {"pack_capacity": args.pack_capacity, "pack_prefix": pack_prefix, "packs": []},
    )
    packs_state["pack_capacity"] = args.pack_capacity
    packs_state["pack_prefix"] = pack_prefix

    print("1. Fetching Changba public catalog...")
    profile_html = sc.fetch_text(sc.DEFAULT_USER_URL)
    artist, initial_works = sc.parse_profile_and_initial_works(profile_html)
    custom_avatar = site_dir / "assets" / "photos" / "tracy_avatar.jpg"
    if custom_avatar.exists() and custom_avatar.stat().st_size > 1024:
        artist["local_avatar"] = "assets/photos/tracy_avatar.jpg"
    fresh_works = sc.fetch_paginated_works(artist["enc_userid"], initial_works)
    works, new_ids = merge_catalog(fresh_works, existing_works)
    works_by_id = {w["enworkid"]: w for w in works}
    print(f"   Catalog total: {len(works)} | Brand-new works detected: {len(new_ids)}")

    batch = select_batch(works, new_ids, args.batch_size)
    migrated_already = sum(1 for w in works if w.get("audio_url"))
    print(f"   Already migrated to Packs: {migrated_already} | Selected for this batch: {len(batch)}")

    if args.dry_run:
        for i, w in enumerate(batch, 1):
            print(f"   [DRY-RUN {i:02d}] #{w['index']:03d} {w['songname']} ({w['enworkid']})")
        return

    staged_tracks: list[tuple[dict, str, str | None]] = []
    if batch:
        temp_new_dir = staging_root / "_new_batch"
        temp_new_dir.mkdir(parents=True, exist_ok=True)

        print(f"2. Fetching details & audio for {len(batch)} tracks...")
        for idx, w in enumerate(batch, 1):
            eid = w["enworkid"]
            print(f"   [{idx}/{len(batch)}] #{w['index']:03d} {w['songname']} ({eid})")

            safe_stem = sc.sanitize_filename(w["songname"], eid)
            afname = f"{w['index']:03d}_{safe_stem}_{eid[:6]}.mp3"
            cfname = f"{eid}.jpg"

            # Reuse locally cached audio + cover if present
            local_mp3 = site_dir / "audio" / afname
            staged_mp3 = temp_new_dir / "audio" / afname
            local_cov = site_dir / "assets" / "covers" / cfname
            staged_cov = temp_new_dir / "covers" / cfname

            if local_mp3.exists() and local_mp3.stat().st_size > 1024 and w.get("status") == "playable":
                staged_mp3.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(local_mp3, staged_mp3)
                cov_ok = None
                if local_cov.exists() and local_cov.stat().st_size > 512:
                    staged_cov.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(local_cov, staged_cov)
                    cov_ok = cfname
                staged_tracks.append((w, afname, cov_ok))
                print("     Reused local cache.")
                continue

            try:
                res = sc.fetch_work_detail_with_backoff(eid)
            except Exception as exc:
                print(f"     Detail request failed: {exc}")
                time.sleep(args.delay)
                continue

            if not res:
                time.sleep(args.delay)
                continue

            msg = res.get("message", "")
            if res.get("data_type") == "redirect":
                if "违禁词" in msg:
                    w["status"] = "forbidden"
                    w["status_note"] = "平台提示作品包含违禁词，暂无法播放"
                elif "频繁" in msg:
                    print("     Still rate-limited; stopping batch politely so next run resumes.")
                    break
                else:
                    w["status"] = "unavailable"
                    w["status_note"] = msg
                print(f"     Skipped ({msg})")
                time.sleep(args.delay)
                continue

            data = res.get("data", {})
            uw = data.get("userwork", {})
            if uw.get("user", {}).get("userlevel", {}).get("starLevel"):
                artist["star_level"] = uw["user"]["userlevel"]["starLevel"]
            if uw.get("title") and not w.get("description"):
                w["description"] = html.unescape(str(uw["title"]).strip())

            comments = data.get("comments", []) or []
            if comments and not w.get("featured_comments"):
                w["featured_comments"] = [
                    {
                        "nickname": c.get("user", {}).get("nickname", ""),
                        "content": c.get("content", ""),
                        "time": c.get("time", ""),
                    }
                    for c in comments[:3]
                ]

            cov_ok = None
            cover_url = (uw.get("cover") or {}).get("path") or w.get("cover_url")
            if cover_url:
                w["cover_url"] = cover_url
                try:
                    if sc.download_file(cover_url, staged_cov, referer=f"https://changba.com/s/{eid}"):
                        cov_ok = cfname
                except Exception as exc:
                    print(f"     Cover skipped: {exc}")

            audio_url = uw.get("workpath", "")
            if audio_url:
                try:
                    if sc.download_file(audio_url, staged_mp3, referer=f"https://changba.com/s/{eid}"):
                        w["file_size_bytes"] = staged_mp3.stat().st_size
                        staged_tracks.append((w, afname, cov_ok))
                        print(f"     Downloaded MP3 ({w['file_size_bytes'] / 1024 / 1024:.2f} MB)")
                except Exception as exc:
                    print(f"     MP3 download failed: {exc}")
            elif data.get("is_video"):
                w["ismv"] = True
                w["status"] = "video_only"

            time.sleep(args.delay)

    # 3. Assign staged tracks into active Pages pack(s) and deploy
    if staged_tracks:
        print(f"3. Staging {len(staged_tracks)} tracks into Cloudflare Pages pack(s)...")
        remaining = list(staged_tracks)
        temp_new_dir = staging_root / "_new_batch"

        while remaining:
            pack = ensure_pack(packs_state, pack_prefix, args.pack_capacity)
            slots = args.pack_capacity - len(pack.get("track_ids", []))
            chunk = remaining[:slots]
            remaining = remaining[slots:]

            proj = pack["project_name"]
            pack_dir = staging_root / proj
            if pack_dir.exists():
                shutil.rmtree(pack_dir)
            pack_dir.mkdir(parents=True, exist_ok=True)

            # Hydrate any existing tracks already in this unsealed pack
            restored = hydrate_existing_pack_assets(pack, works_by_id, site_dir, pack_dir)
            print(f"   Pack {proj}: restored {restored} existing tracks, adding {len(chunk)} new tracks")

            for w, afname, cov_ok in chunk:
                src_mp3 = temp_new_dir / "audio" / afname
                dst_mp3 = pack_dir / "audio" / afname
                dst_mp3.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_mp3, dst_mp3)

                if cov_ok:
                    src_cov = temp_new_dir / "covers" / cov_ok
                    dst_cov = pack_dir / "covers" / cov_ok
                    if src_cov.exists():
                        dst_cov.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(src_cov, dst_cov)

            (pack_dir / "_headers").write_text(PACK_HEADERS_CONTENT, encoding="utf-8")
            (pack_dir / "index.html").write_text(
                f"<!doctype html><meta charset='utf-8'><title>{proj}</title><p>Audio pack: {proj}</p>",
                encoding="utf-8",
            )

            if args.deploy:
                deploy_pack(pack, pack_dir)

            base_url = pack["base_url"].rstrip("/")
            for w, afname, cov_ok in chunk:
                w["audio_filename"] = afname
                w["pack_id"] = pack["pack_id"]
                if args.deploy:
                    w["audio_url"] = f"{base_url}/audio/{afname}"
                    if cov_ok:
                        w["cover_filename"] = cov_ok
                        w["pack_cover_url"] = f"{base_url}/covers/{cov_ok}"
                    w["status"] = "playable"
                if w["enworkid"] not in pack["track_ids"]:
                    pack["track_ids"].append(w["enworkid"])

            if args.deploy and len(pack["track_ids"]) >= args.pack_capacity:
                pack["sealed"] = True
                print(f"   Pack {proj} reached {args.pack_capacity} tracks and is now SEALED.")

    # 4. Refresh JSON files while preserving custom app_chart_records
    existing_charts = load_json_safe(charts_path, {})
    existing_app_records = existing_charts.get("app_chart_records", []) or []
    charts = sc.build_charts_payload(artist, works)
    if existing_app_records:
        charts["app_chart_records"] = existing_app_records

    artist_path.write_text(json.dumps(artist, ensure_ascii=False, indent=2), encoding="utf-8")
    works_path.write_text(json.dumps(works, ensure_ascii=False, indent=2), encoding="utf-8")
    charts_path.write_text(json.dumps(charts, ensure_ascii=False, indent=2), encoding="utf-8")
    packs_path.write_text(json.dumps(packs_state, ensure_ascii=False, indent=2), encoding="utf-8")

    # Clean up staging directory after successful deploy
    if args.deploy and staging_root.exists():
        shutil.rmtree(staging_root, ignore_errors=True)

    total_migrated = sum(1 for w in works if w.get("audio_url"))
    print(f"\nSync complete! Total catalog: {len(works)} | Migrated to Pages Packs: {total_migrated}")


if __name__ == "__main__":
    main()
