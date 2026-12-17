#!/usr/bin/env python3
"""Rebuild catalog.json from UW's three public course catalog indexes."""

import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urljoin, urlparse
from urllib.request import Request, urlopen

CAMPUSES = {
    "Seattle": "https://www.washington.edu/students/crscat/",
    "Bothell": "https://www.washington.edu/students/crscatb/",
    "Tacoma": "https://www.washington.edu/students/crscatt/",
}
COURSE_HEADING = re.compile(
    r"""<a\b[^>]*\bname=["'](?P<anchor>[^"']+)["'][^>]*>\s*<p\b[^>]*>\s*<b\b[^>]*>(?P<heading>.*?)</b>""",
    re.IGNORECASE | re.DOTALL,
)
COURSE_NUMBER = re.compile(r"\b\d{3}[A-Z]?\b", re.IGNORECASE)
CREDITS = re.compile(r"\s+\([\d\[\]*.,/ –-]+(?:\s*,\s*max\.?\s*[\d.,/ –-]+)?\)", re.IGNORECASE)
TAGS = re.compile(r"<[^>]+>")


class CatalogLinks(HTMLParser):
    def __init__(self, index_url):
        super().__init__()
        self.index_url = index_url
        self.index = urlparse(index_url)
        self.subjects = set()

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        href = dict(attrs).get("href") or ""
        url = urlparse(urljoin(self.index_url, href))
        if url.netloc != self.index.netloc or not url.path.startswith(self.index.path):
            return
        name = url.path.rsplit("/", 1)[-1]
        if name.endswith(".html") and name not in {"index.html", "glossary.html", "search.html"}:
            self.subjects.add(self.index_url + url.path.removeprefix(self.index.path))


def fetch(url):
    for attempt in range(3):
        try:
            request = Request(url, headers={"User-Agent": "Husky-Timecard-Catalog/1.0"})
            with urlopen(request, timeout=20) as response:
                return response.read().decode(response.headers.get_content_charset() or "utf-8")
        except (OSError, URLError):
            if attempt == 2:
                raise
            time.sleep(1 + attempt)
    raise RuntimeError("Unable to fetch " + url)


def subject_courses(url):
    html = fetch(url)
    courses = []
    for result in COURSE_HEADING.finditer(html):
        anchor = result["anchor"].casefold()
        heading = " ".join(unescape(TAGS.sub("", result["heading"])).split())
        numbers = COURSE_NUMBER.finditer(heading)
        number = next((match for match in numbers if heading[:match.end()].replace(" ", "").casefold() == anchor), None)
        if not number:
            raise ValueError(f"Course number does not match the anchor on {url}: {heading!r}")
        code = heading[:number.end()]
        details = heading[number.end():].strip()
        credits = list(CREDITS.finditer(details))
        if not credits:
            raise ValueError(f"Could not identify credits on {url}: {heading!r}")
        title = details[:credits[-1].start()].strip()
        if not title:
            raise ValueError(f"Empty course title on {url}: {heading!r}")
        courses.append((code, title))
    if not courses and "View course details in MyPlan:" in html:
        raise ValueError(f"No course headings found on {url}")
    return courses


def main():
    courses = []
    for campus_index, (campus, url) in enumerate(CAMPUSES.items()):
        links = CatalogLinks(url)
        links.feed(fetch(url))
        if not links.subjects:
            raise ValueError(f"No subject pages found on {url}")
        campus_courses = {}
        failures = []
        with ThreadPoolExecutor(max_workers=6) as workers:
            futures = {url: workers.submit(subject_courses, url) for url in sorted(links.subjects)}
            for subject_url, future in futures.items():
                try:
                    for code, title in future.result():
                        if campus_courses.setdefault(code, title) != title:
                            raise ValueError(f"Conflicting titles for {code} on {subject_url}")
                except (ValueError, OSError) as error:
                    failures.append(str(error))
        if failures:
            raise RuntimeError(f"{campus} catalog could not be rebuilt:\n" + "\n".join(failures))
        print(f"{campus}: {len(campus_courses)} courses across {len(links.subjects)} subject pages", flush=True)
        courses.extend((code, title, campus_index) for code, title in sorted(campus_courses.items()))
    payload = {
        "generatedAt": datetime.now(timezone.utc).date().isoformat(),
        "campuses": list(CAMPUSES),
        "sources": list(CAMPUSES.values()),
        "courses": courses,
    }
    target = Path(__file__).with_name("catalog.json")
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    temporary.replace(target)


if __name__ == "__main__":
    main()
