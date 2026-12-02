# gh-wrapped-local

Generate your GitHub Wrapped card on your own machine, with your own token. Because the token is yours, the card counts your **private** repositories too, so the languages match what you actually wrote this year.

## Quick start

Requirements: Node.js 18+, the [GitHub CLI](https://cli.github.com) logged in (`gh auth login`), and Chrome, Chromium, Edge or Brave for the PNG.

```bash
git clone https://github.com/AZagatti/gh-wrapped-local
cd gh-wrapped-local
node wrapped.mjs
```

The card lands in `out/wrapped-<login>-<year>.png`, next to an `.html` and a `.json` with the numbers. No `npm install`: the script has zero dependencies.

### Using an AI agent

Open this folder in Claude Code, Codex, Cursor or any coding agent and say:

> Generate my GitHub Wrapped card.

[AGENTS.md](AGENTS.md) tells the agent every step, including what to do when something is missing.

## Options

| Flag | Default | What it does |
| --- | --- | --- |
| `--user <login>` | the logged-in `gh` user | Card for another user |
| `--year <yyyy>` | current year | Year to summarise, up to today |
| `--public-only` | off | Ignore private repos for languages and stars, to compare with the public site |
| `--out <dir>` | `out` | Output folder |

## Token

The script uses `GITHUB_TOKEN` when set, otherwise `gh auth token`. Without the GitHub CLI, create a [classic token](https://github.com/settings/tokens/new) with `read:user` and `repo` (`public_repo` alone hides private repos) and run:

```bash
GITHUB_TOKEN=ghp_xxx node wrapped.mjs
```

The script only reads, and sends the token nowhere but `api.github.com`.

## Why the numbers differ from git-wrapped.com

Languages are where the two differ. `--public-only` drops private repos and reproduces the site's languages exactly, so the site weighs only public repos. The commit total comes from GitHub's contribution calendar on both sides.

If the script warns that some contributions are in repositories the token cannot read, they are usually in an organization that enforces SSO or restricts OAuth apps. They still count in the total but add no languages; the warning says how to authorize the token.

## How each number is computed

- **Commits**: GitHub's contribution total for the year, as on the site, so it also counts PRs, issues and reviews.
- **Streak**: the longest run of consecutive days with at least one contribution.
- **Best month / best day**: the month and weekday with the most contributions.
- **Stars**: stars on the first 100 repositories GitHub returns for you, sorted by stars.
- **Languages**: every repo you committed to this year adds its languages by share of code, weighted by the square root of your commits there, so one busy repo does not hide the rest. Top 5, rounded to sum 100%.
- **Rank and power level**: thresholds on the commit total, the same ones the git-wrapped.com card uses.

| Commits | Rank | Power level |
| --- | --- | --- |
| 9000+ | Top 0.5% | God Mode |
| 5000+ | Top 0.5% | Super Saiyan |
| 4000+ | Top 1% | Super Saiyan |
| 2000+ | Top 1% | Sage Mode |
| 1000+ | Top 2% | Elite Class |
| 500+ | Top 5% | Ninja |
| 200+ | Top 20% | Adventurer |
| 100+ | Top 50% | Adventurer |
| 50+ | Top 50% | Rookie |
| below 50 | Top 80% | Rookie |

## Credits

The stats logic is ported from [gabriel-pineda/git-wrapped-api](https://github.com/gabriel-pineda/git-wrapped-api) (MIT). The card layout is inspired by [git-wrapped.com](https://git-wrapped.com). This project is not affiliated with either.
