# Generating a GitHub Wrapped card for the user

The user wants their card as a PNG. Run the steps in order, and stop at the first one that needs the user.

1. Check Node: `node --version` must print 18 or higher. If it is missing or older, ask the user to install Node 18+ and stop.
2. Check the token: `gh auth status`. If `gh` is logged in, go on. If `gh` is installed but logged out, ask the user to run `gh auth login` themselves (it is interactive) and stop. If `gh` is not installed and `GITHUB_TOKEN` is unset, tell the user to either install the GitHub CLI or create a classic token at https://github.com/settings/tokens/new with scopes `read:user` and `repo`, then rerun with `GITHUB_TOKEN=<token>`. Never print, log or commit the token.
3. Run `node wrapped.mjs` from this folder. It needs network access to `api.github.com`, `avatars.githubusercontent.com` and `fonts.googleapis.com`, and it launches a headless browser: if your sandbox blocks either, ask the user to approve running it outside the sandbox. Add `--year <yyyy>` if the user named a year, `--user <login>` if they want someone else's card.
4. The script prints the stats JSON and then `Card: <path>`. Show the user the PNG at that path. If the output instead says no browser was found, give the user the `.html` path to open, or set `CHROME_PATH` to a Chromium-based browser and rerun.
5. Tell the user, in one line each: total commits, longest streak, top language, power level.

If the user asks why their languages differ from git-wrapped.com, run again with `--public-only` and compare the two `languages` lists. The site cannot see private repositories; this script can, because it runs with the user's own token.

## Errors

- `Bad credentials` or `401`: the token is expired or revoked. Ask for `gh auth refresh` or a new token.
- `User not found`: the `--user` login is misspelled.
- Chrome exits non-zero but a PNG exists: the script keeps the PNG; this is normal on macOS.
- `Resource not accessible by integration` or missing private repos: the token lacks the `repo` scope. Run `gh auth refresh -s repo`.

## Changing the code

`wrapped.mjs` is the whole program and has no dependencies: keep it that way, so the quick start stays a single `node` command. The rank and power level thresholds in `commitRank` mirror the git-wrapped.com card on purpose, so users can compare the two cards.
