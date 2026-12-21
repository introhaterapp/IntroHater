# Contributing to IntroHater

Thanks for helping. This guide covers code contributions; if you just want
to add or fix skip segments, use the
[Contribute page](https://introhater.com/contribute.html) instead — no
account or code needed.

## Setup

You need Node.js 20+, npm, and MongoDB (a local instance or an Atlas
cluster both work). FFmpeg is used for chapter detection: on Windows the
project uses the bundled `ffmpeg-static` binary; on Linux/macOS install
ffmpeg with your package manager.

```bash
git clone https://github.com/introhaterapp/IntroHater.git
cd IntroHater
npm install
cp .env.example .env   # then fill in at least MONGODB_URI and TOKEN_SECRET
npm start              # server on http://localhost:7005
```

`docker compose up` is an alternative: it starts MongoDB and the app
together and reads the same `.env`.

## Tests and lint

```bash
npm run test:unit         # Jest unit suite (the fast gate for changes)
npm test                  # API suite in tests/api.test.js (needs the app deps installed)
npm run test:integration  # Jest integration suite
npx eslint .              # lint
```

The unit suite must pass before a change is merged. Commits run a Husky
pre-commit hook (lint-staged + `eslint --fix`), so code must be
ESLint-clean — including small things like unused variables in `catch`
bindings; use an optional catch binding (`catch {`) when the error is
not used.

## Workflow

1. Branch from `main` for each change.
2. Keep changes focused; update docs in the same branch when behavior
   changes.
3. Run the unit suite (and the API suite if you touched routes).
4. Open a pull request against `main` describing what changed and how
   you verified it.

## Licensing

By contributing you agree that code contributions are licensed under the
MIT License and segment data contributions under ODbL v1.0, both as
described in `docs/LICENSE`.
