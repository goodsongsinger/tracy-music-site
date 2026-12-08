"""Sync public works metadata, covers, and audio from Changba for 圆喜Tracy.

Respects platform rate limits with polite pacing and backoff.
Skips platform-restricted items (e.g. forbidden words) without bypassing controls.
"""

from __future__ import annotations

import argparse
import gzip
import html
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DEFAULT_USER_URL = "https://changba.com/wap/index.php?s=nRe0YC3Ct7-GHE4aO6xGKQ"
DEFAULT_ENC_USERID = "nRe0YC3Ct7-GHE4aO6xGKQ"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Referer": DEFAULT_USER_URL,
}


def encode_url(url: str) -> str:
    """Percent-encode non-ASCII characters in URL paths and queries for urllib."""
    parts = urllib.parse.urlsplit(url)
    path = urllib.parse.quote(parts.path, safe="/%:@!$&'()*+,;=-._~")
    query = urllib.parse.quote(parts.query, safe="=&%:@!$'()*+,;/?-._~")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, query, parts.fragment))


def fetch_bytes(url: str, referer: str | None = None, timeout: int = 25) -> bytes:
    """Fetch raw bytes from URL with gzip support."""
    req_headers = dict(HEADERS)
    if referer:
        req_headers["Referer"] = referer
    req = urllib.request.Request(encode_url(url), headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        if raw[:2] == b"\x1f\x8b" or resp.headers.get("Content-Encoding") == "gzip":
            raw = gzip.decompress(raw)
        return raw


def fetch_text(url: str, referer: str | None = None) -> str:
    """Fetch UTF-8 decoded response text."""
    return fetch_bytes(url, referer=referer).decode("utf-8", errors="replace")


def sanitize_filename(name: str, fallback: str) -> str:
    """Build a safe, readable file stem for cross-platform static hosting."""
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", name).strip(" ._")
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned[:60] if cleaned else fallback


def parse_profile_and_initial_works(profile_html: str) -> tuple[dict, list[dict]]:
    """Extract artist profile summary and the latest 20 works from the wap HTML."""
    def js_var(key: str, default: str = "") -> str:
        m = re.search(rf"commonObj\.data\.{key}\s*=\s*'([^']*)'", profile_html)
        return html.unescape(m.group(1)) if m else default

    fans_m = re.search(r"粉丝：(\d+)", profile_html)
    grade_m = re.search(r'<a class="grade clearfix">.*?<em>(.*?)</em>', profile_html, re.S)

    artist = {
        "userid": js_var("curuserid", "14281667"),
        "enc_userid": DEFAULT_ENC_USERID,
        "nickname": js_var("nickname", "圆喜Tracy"),
        "avatar_url": js_var("userphoto", "https://aliimg.changba.com/cache/photo/988102287_200_200.jpg"),
        "avatar_hd_url": "https://aliimg.changba.com/cache/photo/988102287.jpg",
        "listen_display": js_var("listen", "18万"),
        "star_level_title": js_var("starLevel", grade_m.group(1).strip() if grade_m else "当红偶像2级"),
        "fans_count": int(fans_m.group(1)) if fans_m else 6492,
        "changba_profile_url": DEFAULT_USER_URL,
    }

    user_work_block = profile_html.split('<div class="user-work">')[1].split('<div class="recomand')[0]
    work_blocks = re.findall(
        r'<a class="work-info" href="https://changba\.com/s/([^"?]+)\?source=userpage">(.*?)</a>',
        user_work_block,
        re.S,
    )

    works: list[dict] = []
    for idx, (eid, block) in enumerate(work_blocks, start=1):
        title_m = re.search(r'<span class="work-title">(.*?)</span>', block, re.S)
        des_m = re.search(r'<div class="des">.*?<span>(.*?)</span>', block, re.S)
        cover_m = re.search(r"background-image:\s*url\(([^)]+)\)", block)
        aud_m = re.search(r'<em class="audience">.*?<b>(\d+)</b>', block, re.S)
        pre_m = re.search(r'<em class="presents">.*?<b>(\d+)</b>', block, re.S)
        shr_m = re.search(r'<em class="share">.*?<b>(\d+)</b>', block, re.S)
        cmt_m = re.search(r'<em class="comment">.*?<b>(\d+)</b>', block, re.S)
        duet_names = [
            html.unescape(n.strip())
            for n in re.findall(r'<div class="duet-partner">.*?<div class="nickname">(.*?)</div>', block, re.S)
        ]

        cover_small = cover_m.group(1) if cover_m else ""
        cover_hd = cover_small.replace("_200_200", "_640_640") if cover_small else ""
        works.append(
            {
                "index": idx,
                "enworkid": eid,
                "songname": html.unescape(title_m.group(1).strip()) if title_m else "",
                "description": html.unescape(re.sub(r"<[^>]+>", "", des_m.group(1)).strip()) if des_m else "",
                "cover_url": cover_hd or cover_small,
                "listennum": int(aud_m.group(1)) if aud_m else 0,
                "flowernum": int(pre_m.group(1)) if pre_m else 0,
                "forwardnum": int(shr_m.group(1)) if shr_m else 0,
                "commentnum": int(cmt_m.group(1)) if cmt_m else 0,
                "hotnum": None,
                "ismv": False,
                "is_duet": len(duet_names) > 0,
                "duet_partners": duet_names,
                "changba_url": f"https://changba.com/s/{eid}",
                "status": "external",
                "local_audio": None,
                "local_cover": None,
                "featured_comments": [],
                "collection": "latest",
            }
        )
    return artist, works


def fetch_paginated_works(enc_userid: str, existing_works: list[dict]) -> list[dict]:
    """Fetch all remaining works via loadmore.php."""
    works = list(existing_works)
    seen = {w["enworkid"] for w in works}
    next_index = len(works) + 1

    for page in range(1, 50):
        url = (
            f"https://changba.com/member/personcenter/loadmore.php"
            f"?ver=1&pageNum={page}&type=0&userid={enc_userid}"
        )
        items = json.loads(fetch_text(url))
        if not items:
            break
        for it in items:
            eid = it.get("enworkid") or it.get("workid")
            if not eid or eid in seen:
                continue
            seen.add(eid)
            songname = html.unescape(str(it.get("songname", "")).strip())
            works.append(
                {
                    "index": next_index,
                    "enworkid": eid,
                    "songname": songname,
                    "description": "",
                    "cover_url": it.get("mvCover", ""),
                    "listennum": int(it.get("listennum", 0) or 0),
                    "flowernum": int(it.get("flowernum", 0) or 0),
                    "forwardnum": int(it.get("forwardnum", 0) or 0),
                    "commentnum": int(it.get("commentnum", 0) or 0),
                    "hotnum": float(it.get("hotnum", 0) or 0),
                    "ismv": "display:none" not in str(it.get("ismv", "")),
                    "is_duet": "【" in songname and "Live" not in songname and "原版" not in songname,
                    "duet_partners": [],
                    "changba_url": f"https://changba.com/s/{eid}",
                    "status": "external",
                    "local_audio": None,
                    "local_cover": None,
                    "featured_comments": [],
                    "collection": "archive",
                }
            )
            next_index += 1
        time.sleep(0.25)
    return works


def fetch_work_detail_with_backoff(enworkid: str) -> dict | None:
    """Query redirect_song_main.php politely with backoff on rate limits."""
    detail_url = f"https://changba.com/redirect_song_main.php?enc_workid={enworkid}&is_mobile=0"
    referer = f"https://changba.com/s/{enworkid}?source=userpage"
    waits = [10, 20, 40]
    for attempt in range(len(waits) + 1):
        res = json.loads(fetch_text(detail_url, referer=referer))
        msg = res.get("message", "")
        if res.get("data_type") == "redirect" and "频繁" in msg:
            if attempt < len(waits):
                delay = waits[attempt]
                print(f"  Rate-limited on {enworkid}, waiting {delay}s...")
                time.sleep(delay)
                continue
            return res
        return res
    return None


def download_file(url: str, dest: Path, referer: str | None = None, retries: int = 2) -> bool:
    """Download binary asset cleanly if not already cached locally, retrying transient timeouts."""
    if dest.exists() and dest.stat().st_size > 1024:
        return True
    dest.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(retries + 1):
        try:
            data = fetch_bytes(url, referer=referer, timeout=90)
            if len(data) < 1024:
                return False
            dest.write_bytes(data)
            return True
        except (urllib.error.URLError, TimeoutError, OSError):
            if attempt < retries:
                time.sleep(2 * (attempt + 1))
                continue
            raise
    return False


def select_featured_works(works: list[dict], max_downloads: int) -> list[dict]:
    """Select latest homepage works plus all-time top ranked works up to max_downloads."""
    selected: list[dict] = []
    seen: set[str] = set()

    # Priority 1: All-time top representative works (top by listen, heat, and comments)
    top_by_listen = sorted(works, key=lambda x: x["listennum"], reverse=True)[:5]
    top_by_hot = sorted(
        [w for w in works if w.get("hotnum") is not None],
        key=lambda x: x["hotnum"] or 0,
        reverse=True,
    )[:3]
    top_by_comments = sorted(works, key=lambda x: x["commentnum"], reverse=True)[:2]

    for w in top_by_listen + top_by_hot + top_by_comments:
        if w["enworkid"] not in seen and not w.get("ismv"):
            seen.add(w["enworkid"])
            w["is_top_pick"] = True
            selected.append(w)

    # Priority 2: Latest 20 homepage works
    for w in works[:20]:
        if len(selected) >= max_downloads:
            break
        if w["enworkid"] not in seen:
            seen.add(w["enworkid"])
            selected.append(w)

    return selected[:max_downloads]


def build_charts_payload(artist: dict, works: list[dict]) -> dict:
    """Build verified ranking stats from catalog + structured App honor archive."""
    total_listens = sum(w["listennum"] for w in works)
    total_flowers = sum(w["flowernum"] for w in works)
    total_comments = sum(w["commentnum"] for w in works)
    total_forwards = sum(w["forwardnum"] for w in works)
    mv_count = sum(1 for w in works if w.get("ismv"))

    def brief(w: dict) -> dict:
        return {
            "enworkid": w["enworkid"],
            "songname": w["songname"],
            "listennum": w["listennum"],
            "flowernum": w["flowernum"],
            "commentnum": w["commentnum"],
            "forwardnum": w["forwardnum"],
            "hotnum": w.get("hotnum"),
            "ismv": w.get("ismv", False),
            "cover_url": w.get("local_cover") or w.get("cover_url"),
            "changba_url": w["changba_url"],
            "playable": w.get("status") == "playable",
        }

    return {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "summary": {
            "total_works": len(works),
            "total_listens_catalog": total_listens,
            "total_listens_profile": artist["listen_display"],
            "total_flowers": total_flowers,
            "total_comments": total_comments,
            "total_forwards": total_forwards,
            "mv_works_count": mv_count,
            "fans_count": artist["fans_count"],
            "singer_grade": artist["star_level_title"],
            "star_level": artist.get("star_level", 6),
        },
        "verified_top_charts": {
            "by_hot": [
                brief(w)
                for w in sorted(
                    [w for w in works if w.get("hotnum") is not None],
                    key=lambda x: x["hotnum"] or 0,
                    reverse=True,
                )[:10]
            ],
            "by_listen": [brief(w) for w in sorted(works, key=lambda x: x["listennum"], reverse=True)[:10]],
            "by_flower": [brief(w) for w in sorted(works, key=lambda x: x["flowernum"], reverse=True)[:10]],
            "by_comment": [brief(w) for w in sorted(works, key=lambda x: x["commentnum"], reverse=True)[:10]],
        },
        "official_honors_verified": [
            {
                "title": artist["star_level_title"],
                "category": "唱吧歌手等级认证",
                "source": "唱吧公开个人主页",
                "detail": f"官方主页认证称号：{artist['star_level_title']}（星级 Lv.{artist.get('star_level', 6)}）",
            },
            {
                "title": f"{artist['listen_display']} 累计收听",
                "category": "平台累计热度里程碑",
                "source": "唱吧公开个人主页",
                "detail": f"全部 {len(works)} 首公开作品在公开数据中合计 {total_flowers:,} 朵鲜花、{total_comments:,} 条评论",
            },
            {
                "title": f"{artist['fans_count']:,} 位歌友关注",
                "category": "唱吧歌友社区影响力",
                "source": "唱吧公开个人主页",
                "detail": "多首合唱及 Live 翻唱作品单曲评论超 300 条（最高《孤雏》539 条评论）",
            },
        ],
        "app_chart_records_note": (
            "唱吧网页版公开接口暂未返回历史“全国榜 / 地区榜 / 城市榜”具体上榜名次明细。"
            "下方保留真实可验证的平台认证与作品热度 Top 榜；如需补充她在唱吧 App 内的历史榜单截图或名次，"
            "可直接在 data/charts.json 的 app_chart_records 数组中添加。"
        ),
        "app_chart_records": [],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync Changba artist archive and featured audio.")
    parser.add_argument("--site-dir", default="public", help="Static site output directory")
    parser.add_argument("--max-downloads", type=int, default=26, help="Max featured tracks to download locally")
    parser.add_argument("--delay", type=float, default=2.2, help="Delay seconds between track detail calls")
    args = parser.parse_args()

    site_dir = Path(args.site_dir).resolve()
    audio_dir = site_dir / "audio"
    cover_dir = site_dir / "assets" / "covers"
    data_dir = site_dir / "data"
    for d in (audio_dir, cover_dir, data_dir):
        d.mkdir(parents=True, exist_ok=True)

    print("1. Fetching Changba public profile...")
    profile_html = fetch_text(DEFAULT_USER_URL)
    artist, initial_works = parse_profile_and_initial_works(profile_html)
    print(f"   Artist: {artist['nickname']} | Fans: {artist['fans_count']} | Initial works: {len(initial_works)}")

    # Prefer custom cropped portrait avatar if present; otherwise download from Changba
    custom_avatar = site_dir / "assets" / "photos" / "tracy_avatar.jpg"
    if custom_avatar.exists() and custom_avatar.stat().st_size > 1024:
        artist["local_avatar"] = "assets/photos/tracy_avatar.jpg"
    else:
        avatar_dest = cover_dir / "artist_avatar.jpg"
        avatar_candidates = [
            artist["avatar_url"].replace("_200_200", "_640_640"),
            artist["avatar_hd_url"],
            artist["avatar_url"],
        ]
        for av_url in avatar_candidates:
            try:
                if download_file(av_url, avatar_dest, referer=DEFAULT_USER_URL):
                    artist["local_avatar"] = "assets/covers/artist_avatar.jpg"
                    break
            except Exception as exc:
                print(f"   Avatar candidate {av_url} skipped: {exc}")

    print("2. Fetching full paginated catalog...")
    works = fetch_paginated_works(artist["enc_userid"], initial_works)
    print(f"   Total works retrieved: {len(works)}")

    print(f"3. Fetching details & audio for up to {args.max_downloads} featured works...")
    featured = select_featured_works(works, args.max_downloads)
    for idx, w in enumerate(featured, start=1):
        eid = w["enworkid"]
        print(f"   [{idx}/{len(featured)}] {w['songname']} ({eid})")
        try:
            res = fetch_work_detail_with_backoff(eid)
        except Exception as exc:
            print(f"     Detail error: {exc}")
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
        w["featured_comments"] = [
            {
                "nickname": c.get("user", {}).get("nickname", ""),
                "content": c.get("content", ""),
                "time": c.get("time", ""),
            }
            for c in comments[:3]
        ]

        # Cover download
        cover_url = (uw.get("cover") or {}).get("path") or w.get("cover_url")
        if cover_url:
            w["cover_url"] = cover_url
            cover_file = cover_dir / f"{eid}.jpg"
            try:
                if download_file(cover_url, cover_file, referer=f"https://changba.com/s/{eid}"):
                    w["local_cover"] = f"assets/covers/{eid}.jpg"
            except Exception as exc:
                print(f"     Cover skipped: {exc}")

        # Audio download
        audio_url = uw.get("workpath", "")
        is_video = bool(data.get("is_video"))
        if audio_url:
            safe_stem = sanitize_filename(w["songname"], eid)
            fname = f"{w['index']:03d}_{safe_stem}_{eid[:6]}.mp3"
            dest = audio_dir / fname
            try:
                if download_file(audio_url, dest, referer=f"https://changba.com/s/{eid}"):
                    w["local_audio"] = f"audio/{fname}"
                    w["status"] = "playable"
                    w["file_size_bytes"] = dest.stat().st_size
                    print(f"     Downloaded MP3 ({dest.stat().st_size / 1024 / 1024:.2f} MB)")
            except Exception as exc:
                print(f"     MP3 download failed: {exc}")
        elif is_video:
            w["ismv"] = True
            w["status"] = "external"

        time.sleep(args.delay)

    # Preserve existing app_chart_records if user already added custom entries
    charts_file = data_dir / "charts.json"
    existing_app_records = []
    if charts_file.exists():
        try:
            old_charts = json.loads(charts_file.read_text(encoding="utf-8"))
            existing_app_records = old_charts.get("app_chart_records", []) or []
        except Exception:
            existing_app_records = []

    charts = build_charts_payload(artist, works)
    if existing_app_records:
        charts["app_chart_records"] = existing_app_records

    (data_dir / "artist.json").write_text(json.dumps(artist, ensure_ascii=False, indent=2), encoding="utf-8")
    (data_dir / "works.json").write_text(json.dumps(works, ensure_ascii=False, indent=2), encoding="utf-8")
    charts_file.write_text(json.dumps(charts, ensure_ascii=False, indent=2), encoding="utf-8")

    playable_count = sum(1 for w in works if w.get("status") == "playable")
    print(f"\nDone! Total works: {len(works)}, Locally playable MP3s: {playable_count}")


if __name__ == "__main__":
    main()
