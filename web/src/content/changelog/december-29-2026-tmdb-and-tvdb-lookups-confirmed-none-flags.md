---
title: "TMDB and TVDB lookups, confirmed-none flags"
date: "December 29, 2026"
order: 5
---
- Episodes can now be looked up by TMDB or TVDB show ID anywhere the IMDb and anime ID forms work, in the API and the SponsorBlock format. Coverage today: TMDB IDs resolve for 7,653 of the 8,670 shows in the catalog, TVDB IDs for 6,107; an unmapped ID answers like an unknown IMDb ID.
- An episode can now be confirmed to have no intro, no recap, or no credits. Contributors assert it when they submit, a moderator approves it, and the API reports it, so "nobody has timed one" and "there is not one" are finally different answers.
- The homepage integrations list no longer carries the "In pilot" placeholder card. Integrations are listed by name once they are public.
- Leaderboard entries without a display name now show a friendly generated name instead of a cut-off account ID. The name is derived from the account itself, so the same account always shows the same one.
