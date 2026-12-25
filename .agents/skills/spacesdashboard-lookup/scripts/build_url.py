#!/usr/bin/env python3
"""Build SpacesDashboard page URLs from a Twitter/X Space ID and title.

Usage: python build_url.py <SPACE_ID> "<TITLE>"

Only the pattern https://spacesdashboard.com/space/<id>/<slug> and the example
amanitas-soapbox are confirmed. The slug rules here are a best guess, so a few
variants are printed to try.
"""

import re
import sys

BASE = "https://spacesdashboard.com/space"


def slugify(title: str, apostrophe_as_hyphen: bool = False) -> str:
    s = title.lower().strip()
    s = re.sub(r"[\u2019'`]", "-" if apostrophe_as_hyphen else "", s)
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-")


def candidate_urls(space_id: str, title: str) -> list:
    slugs = []
    for flag in (False, True):
        slug = slugify(title, flag)
        if slug and slug not in slugs:
            slugs.append(slug)
    return [f"{BASE}/{space_id}/{slug}" for slug in slugs]


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    space_id = sys.argv[1].strip()
    title = " ".join(sys.argv[2:])
    if not re.fullmatch(r"[A-Za-z0-9]{8,20}", space_id):
        print(f"Warning: '{space_id}' does not look like a Space ID.", file=sys.stderr)
    for url in candidate_urls(space_id, title):
        print(url)
    return 0


if __name__ == "__main__":
    sys.exit(main())
