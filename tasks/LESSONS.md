# Lessons

## UI changes: screenshot before calling it done
- 2026-10-15: The rename input shipped collapsed to 1rem because `.item input` (meant for the checkbox) outranked `.rename`. DOM/behavior checks passed; a screenshot would have caught it.
- Rule: after any client UI change, take a screenshot of the new state (including transient states like an open editor) and look at it before committing.
- Rule: when adding an element inside an existing component, grep the CSS for descendant selectors (`.parent input`, `.parent button`) that will also match it.

## Trello writes: verify by reading the board back, not by the request log
- 2026-11-27: Reported the "Available on Streaming" card as created because the pod logged `POST /cards`. The HTTP client logs requests before sending and swallows non-JSON error responses; Trello had rejected the call (description too long for the query string) and no card existed.
- Rule: after any change that writes to Trello, confirm with a GET of the affected list/card (or the next run's model) before saying it worked.
- Rule: never put long text (descriptions) in query-string params; use a JSON body.

## Fixing a broken write path re-arms everything that depends on it

- Before shipping a fix that makes a previously failing write succeed (e.g. card creation), find every caller that was silently failing and check what each one will now do with live data. The `addCard` fix re-enabled the Audible import, which judged "already on the board" from a 200-card partial view and created ~1,000 duplicate cards in a day.
- After such a deploy, read the board back an hour later and compare card counts, not just the feature that was being fixed.
- Any "does this already exist?" check must run against the complete set, never a capped or paged view.
