# Generating a GitHub Wrapped card for the user

The user wants their card as a PNG. Run the steps in order, and stop at the first one that needs the user.

1. Check Node: `node --version` must print 18 or higher. If it is missing or older, ask the user to install Node 18+ and stop.
2. Check the token: `gh auth status`. If `gh` is logged in, go on. If `gh` is installed but logged out, ask the user to run `gh auth login` themselves (it is interactive) and stop. If `gh` is not installed and `GITHUB_TOKEN` is unset, tell the user to either install the GitHub CLI or create a classic token at https://github.com/settings/tokens/new with scopes `read:user` and `repo`, then rerun with `GITHUB_TOKEN=<token>`. Never print, log or commit the token. If `gh auth status` shows neither `read:user` nor `user` in the token scopes, ask the user to run `gh auth refresh -h github.com -s read:user` themselves (it opens the browser): without that scope GitHub hides every private repo from the contributions list, so the languages come from public repos only.
3. Run `node wrapped.mjs` from this folder. It needs network access to `api.github.com`, `avatars.githubusercontent.com`, `fonts.googleapis.com` and `fonts.gstatic.com`, and it launches a headless browser: if your sandbox blocks either, ask the user to approve running it outside the sandbox. Add `--year <yyyy>` if the user named a year, `--user <login>` if they want someone else's card.
4. The script prints the stats JSON and then `Card: <path>`. Show the user the PNG at that path. If the output instead says no browser was found, give the user the `.html` path to open, or set `CHROME_PATH` to a Chromium-based browser and rerun.
5. Tell the user, in one line each: total commits, longest streak, top language, power level. If the output has a `Warning:` about contributions the token cannot read, pass its steps on to the user: those commits are in an organization the token is not authorized for, and their languages are missing.

If the user wants languages by what they wrote, not by the size of the repos they committed to, offer `--by-lines`. Say first that it clones every repo they committed to this year into a temporary folder, so it needs `git`, network access to `github.com`, disk space and a few minutes. It does not recover repos the `Warning:` is about. The card lands in a file ending in `-by-lines.png`.

If the user asks why their languages differ from git-wrapped.com, run again with `--public-only` and compare the two `languages` lists. `--public-only` reproduces the site's languages, so the difference is the user's private repositories, which this script reads with the user's own token.

## Errors

- `Bad credentials` or `401`: the token is expired or revoked. Ask for `gh auth refresh` or a new token.
- `Could not resolve to a User`: the `--user` login is misspelled.
- `The browser could not render`: give the user the `.html` path; the error lists the browser's last lines. On Linux as root, headless Chrome may need `--no-sandbox`, which the script does not pass.
- `Resource not accessible by integration` or missing private repos: the token lacks the `repo` scope. Run `gh auth refresh -s repo`.

## Changing the code

`wrapped.mjs` is the whole program and has no dependencies: keep it that way, so the quick start stays a single `node` command. The rank and power level thresholds in `wrapped.mjs::commitRank` mirror the git-wrapped.com card on purpose, so users can compare the two cards.
