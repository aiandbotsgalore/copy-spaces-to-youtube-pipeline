---
name: spacesdashboard-lookup
description: Finds the SpacesDashboard web page for a Twitter/X Space (from its Space ID and title) so the Space's metadata (host, speakers, participant count, start/end times, title) can be read and saved for an episode. Use when ingesting or enriching a SpacePipe episode and the real speaker roster, speaker count, or host of the Space is needed.
---

# SpacesDashboard Lookup

SpacesDashboard (spacesdashboard.com) tracks Twitter/X Spaces automatically. Each Space has one page that
holds the details SpacePipe wants: title, host, speaker handles, participant count, start/end times.

## Why this exists

Transcribers over-split long Spaces into many fake `Speaker N` labels. Example: *Trouble in the Middle East*
(Space ID `1NgVzVmolvjjWK`) showed 32 labels in the app, but X reports 22 people on stage (1 host + 21 speakers,
537 participants, Dec 12, 12:54 AM to 6:40 AM PT). The real roster and count let the transcriber cap speakers
and let the UI offer real X handles as names.

## Build the page URL

Pattern (Logan's confirmed example):

    https://spacesdashboard.com/space/<SPACE_ID>/<TITLE_SLUG>

Example: `https://spacesdashboard.com/space/1QnQXaoalqWJVm/amanitas-soapbox`
(`1QnQXaoalqWJVm` = Space ID, `amanitas-soapbox` = slugged title).

Inputs:
- **Space ID**: the `Source ID` in the episode body / `METADATA::SOURCE_ID::...` (e.g. `1NgVzVmolvjjWK`).
  The release tag is `<YYYYMMDD>_<SPACE_ID>`.
- **Title**: the Space's title on X.

Run `python .agents/skills/spacesdashboard-lookup/scripts/build_url.py <SPACE_ID> "<TITLE>"` to print the URL
and a few slug variants.

### Slug rules (best guess, NOT yet verified against the site)
Only the `amanitas-soapbox` example is confirmed. The script assumes: lowercase, apostrophes removed,
every other run of non-alphanumeric characters becomes one hyphen, hyphens trimmed. If the first URL fails,
try the printed variants.

### The title can change
X lets hosts rename a Space. *Trouble in the Middle East* was shared as "The Plague of Thebes". If the current
title does not resolve, try the title the Space had when it was shared.

## Access: Cloudflare blocks automated requests

On 2026-12-15 a plain Python `requests.get` to a SpacesDashboard page returned **HTTP 403 "Attention Required |
Cloudflare"**. Treat that as a hard stop:

- Do NOT try to get around it (no header spoofing, retry loops, challenge solving, or alternate/cached URLs).
- Report the block to Logan in plain language and offer these options:
  1. Logan opens the built URL in his own browser and pastes the page text (or saves the page as HTML into
     the repo) for the agent to read.
  2. If the built-in browser already loads the page normally for Logan with no challenge shown, it may be read
     there. If any "verify you are human" challenge appears, stop and let Logan handle it.
  3. Ask SpacesDashboard whether it offers an API or export, and use that if one exists.

## Reading the page

The page structure has not been inspected yet. Once any page content is available, record here which
elements hold each field (this section should be filled in on first successful read):

- Title, host handle, speaker handles, participant count, started/ended times: _unverified_

Never invent values. If a field is missing, leave it out and say so. X's speaker list can omit people who were
on stage only briefly, so treat the speaker count as a minimum.

## Saving the data

Suggested location (not yet wired into ingest): `public/transcripts/space_meta/<release_tag>.json`

```json
{
  "space_id": "1NgVzVmolvjjWK",
  "release_tag": "20261212_1NgVzVmolvjjWK",
  "source_url": "https://spacesdashboard.com/space/...",
  "title": "...",
  "host": "@...",
  "speakers": ["@..."],
  "speaker_count_min": 22,
  "participant_count": 537,
  "started_at": "...",
  "ended_at": "...",
  "fetched_at": "<ISO timestamp>"
}
```

Keep Logan's rules: plain-English explanations, no paid models or subagents without approval, and follow
`docs/CHARACTER_REFERENCE_SHEET.md` for speaker names.
