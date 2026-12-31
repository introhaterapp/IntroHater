---
title: "Search finds every show"
date: "December 30, 2026"
order: 18
---
- Searching a TMDB or TVDB ID now finds shows that have no skip times yet, not just shows already in the catalog. The result links to the show's page, where it waits in the work queue for its first timing, instead of a search coming back empty for a show that exists.
- Search results rank the same way everywhere: for a franchise name, the main series comes ahead of its specials and spin-offs, in the catalog, the API search, and the contributor search alike.
- When a catalog search finds nothing, the message now links to the Contribute page instead of just naming it, and a search by IMDb ID carries that ID into the form.
- The API console drops its own Logout button; signing out lives in the account menu in the header, like everywhere else. The API reference pages carry the same account slot in their header, signed in or out.
