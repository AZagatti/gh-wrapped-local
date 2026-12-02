#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

const QUERY = `
query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    login
    avatarUrl(size: 440)
    contributionsCollection(from: $from, to: $to) {
      restrictedContributionsCount
      commitContributionsByRepository(maxRepositories: 100) {
        contributions { totalCount }
        repository {
          nameWithOwner
          isPrivate
          languages(first: 6, orderBy: {field: SIZE, direction: DESC}) {
            totalSize
            edges { size node { name } }
          }
        }
      }
      contributionCalendar {
        weeks { contributionDays { contributionCount date weekday } }
      }
    }
    repositories(first: 100, orderBy: {field: STARGAZERS, direction: DESC}) {
      nodes { isPrivate stargazerCount primaryLanguage { name } }
    }
  }
}`;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const LANG_COLORS = ["#d4ff3f", "#ff4fb4", "#c9b6ff", "#ff6b1a", "#2f3cff"];
const GREENS = ["#14261a", "#1d4a29", "#22803a", "#2fb54e", "#3ee063"];
const MIN_YEAR_COMMITS = 3;

const USAGE = "Usage: node wrapped.mjs [--user <login>] [--year <yyyy>] [--public-only] [--by-lines] [--out <dir>]";

/** The default year is the local one, so a card made on Dec 31 evening is not for the next UTC year. */
function parseArgs(argv) {
  const thisYear = new Date().getFullYear();
  const opts = { year: thisYear, publicOnly: false, byLines: false, out: "out" };
  const value = (i, flag) => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value. ${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--user") opts.user = value(++i, a);
    else if (a === "--year") opts.year = Number(value(++i, a));
    else if (a === "--public-only") opts.publicOnly = true;
    else if (a === "--by-lines") opts.byLines = true;
    else if (a === "--out") opts.out = value(++i, a);
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown option: ${a}. ${USAGE}`);
  }
  if (!Number.isInteger(opts.year) || opts.year < 2008 || opts.year > thisYear)
    throw new Error(`--year must be between 2008 and ${thisYear}.`);
  return opts;
}

/** Token order: GITHUB_TOKEN, then the GitHub CLI login, so `gh auth login` is the only setup. */
function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("No token. Run `gh auth login`, or set GITHUB_TOKEN to a classic token with read:user and repo (or public_repo).");
  }
}

async function graphql(token, query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json", "User-Agent": "gh-wrapped-local" },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`GitHub answered ${res.status}: ${text.slice(0, 200)}`); }
  if (!res.ok || body.errors) throw new Error(body.errors?.map((e) => e.message).join("; ") ?? body.message ?? text);
  return body.data;
}

const apiHeaders = (token) => ({ Authorization: `bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "gh-wrapped-local" });
const RATE_LIMIT_RETRIES = 3;
const SECONDARY_LIMIT_WAIT_MS = 60_000;

/** How long GitHub asks us to wait, in ms, or null when the answer is not a rate limit. */
function rateLimitWait(res, text) {
  if (res.status !== 403 && res.status !== 429) return null;
  if (res.headers.has("retry-after")) return Number(res.headers.get("retry-after")) * 1000;
  if (res.headers.get("x-ratelimit-remaining") === "0")
    return Math.max(0, Number(res.headers.get("x-ratelimit-reset")) * 1000 - Date.now()) + 1000;
  return res.status === 429 || /secondary rate limit/i.test(text) ? SECONDARY_LIMIT_WAIT_MS : null;
}

/**
 * One REST call. An empty repo (409) answers null. A repo the token is refused (403), or that is
 * gone (404), throws with `denied`, so the caller can name it. A rate limit waits and tries again.
 * Anything else, a 5xx included, stops the run: a card built on half the repos would be wrong.
 */
async function rest(token, path, attempt = 0) {
  const res = await fetch(`https://api.github.com/${path}`, { headers: apiHeaders(token) });
  if (res.ok) return res.json();
  if (res.status === 401) throw new Error("Bad credentials");
  if (res.status === 409) return null;
  const wait = rateLimitWait(res, await res.text());
  if (wait !== null) {
    if (attempt >= RATE_LIMIT_RETRIES) throw new Error("GitHub API rate limit reached. Wait for it to reset and run again.");
    console.error(`GitHub rate limit reached, waiting ${Math.ceil(wait / 1000)}s...`);
    await new Promise((done) => setTimeout(done, wait));
    return rest(token, path, attempt + 1);
  }
  const error = new Error(`GitHub answered ${res.status} for ${path}`);
  throw Object.assign(error, { denied: res.status === 403 || res.status === 404 });
}

/** Every page of a REST list, until `keepGoing` says a page is past what we need. */
async function restAll(token, path, keepGoing = () => true) {
  const all = [];
  for (let page = 1; ; page++) {
    const items = await rest(token, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!items) break;
    all.push(...items);
    if (items.length < 100 || !keepGoing(items)) break;
  }
  return all;
}

async function pool(items, size, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

/** File extension to language, for the languages GitHub counts in its own bar: code and markup, not prose or data. */
const LANG_BY_EXT = Object.fromEntries(Object.entries({
  JavaScript: "js jsx mjs cjs", TypeScript: "ts tsx mts cts", Python: "py pyi", Kotlin: "kt kts", Java: "java",
  Rust: "rs", Go: "go", Ruby: "rb rake", PHP: "php", Swift: "swift", C: "c h", "C++": "cpp cc cxx hpp hh hxx",
  "C#": "cs", "Objective-C": "m mm", Scala: "scala sc", Shell: "sh bash zsh fish", PowerShell: "ps1 psm1",
  HTML: "html htm", CSS: "css", SCSS: "scss", Sass: "sass", Less: "less", Vue: "vue", Svelte: "svelte", Astro: "astro",
  GDScript: "gd", Ink: "ink", Lua: "lua", Dart: "dart", Elixir: "ex exs", Erlang: "erl", Haskell: "hs",
  Clojure: "clj cljs cljc", R: "r", Julia: "jl", Perl: "pl pm", Groovy: "groovy gradle", HCL: "tf hcl",
  GLSL: "glsl vert frag", ShaderLab: "shader", HLSL: "hlsl", Handlebars: "hbs handlebars", Zig: "zig", Nim: "nim",
  OCaml: "ml mli", "F#": "fs fsx", Elm: "elm", Solidity: "sol", TeX: "tex", Just: "just", Nix: "nix", MDX: "mdx",
  Assembly: "asm s", "Visual Basic": "vb", CMake: "cmake", Makefile: "mk", Jinja: "jinja j2", Twig: "twig",
}).flatMap(([lang, exts]) => exts.split(" ").map((ext) => [ext, lang])));
const LANG_BY_FILENAME = { dockerfile: "Dockerfile", makefile: "Makefile", justfile: "Just", "cmakelists.txt": "CMake", gemfile: "Ruby", rakefile: "Ruby" };
/** A commit that adds more code than this is an import of someone else's work, not a year of typing. */
const IMPORT_COMMIT_LINES = 20_000;
/** Paths nobody typed: dependencies, build output, generated and minified code. */
const NOT_HAND_WRITTEN = /(^|\/)(node_modules|vendor|third_party|deps|external|dist|build|out|target|Pods|\.next|__snapshots__|__generated__|generated)\/|\.min\.(js|css)$|\.pb\.go$|_pb2(_grpc)?\.pyi?$|\.g\.dart$|\.generated\.|\.d\.ts$/i;

function languageOf(path) {
  if (NOT_HAND_WRITTEN.test(path)) return null;
  const file = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (Object.hasOwn(LANG_BY_FILENAME, file)) return LANG_BY_FILENAME[file];
  const ext = file.slice(file.lastIndexOf(".") + 1);
  return file.includes(".") && Object.hasOwn(LANG_BY_EXT, ext) ? LANG_BY_EXT[ext] : null;
}

/** Repos the user may have committed to in the year: everything the token lists, plus what the contributions API names. */
async function candidateRepos(token, user, isViewer, from) {
  const path = isViewer
    ? "user/repos?affiliation=owner,collaborator,organization_member&sort=pushed"
    : `users/${user.login}/repos?type=all&sort=pushed`;
  const listed = await restAll(token, path, (page) => page.at(-1).pushed_at >= from.toISOString());
  const repos = new Map();
  for (const r of listed) if (r.pushed_at >= from.toISOString()) repos.set(r.full_name, r.private);
  for (const r of user.contributionsCollection.commitContributionsByRepository)
    repos.set(r.repository.nameWithOwner, r.repository.isPrivate);
  return repos;
}

const REST_CONCURRENCY = 4;
const CLONE_CONCURRENCY = 2;
const GIT_TIMEOUT_MS = 10 * 60_000;
const GIT_MAX_BUFFER = 64 * 2 ** 20;
const tempDirs = new Set();
const gitChildren = new Set();

/** Ctrl-C skips `finally`, so the clones of private repos are removed here too. */
function removeClonesOnExit() {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      for (const child of gitChildren) child.kill();
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
      process.exit(1);
    });
  }
}

/** One git command with the token as a header for github.com only, a time limit and a bounded output. */
async function git(token, args, input) {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const running = run("git", args, {
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    env: {
      ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    },
  });
  gitChildren.add(running.child);
  if (input !== undefined) running.child.stdin.end(input);
  try { return (await running).stdout; } finally { gitChildren.delete(running.child); }
}

/**
 * `git log --numstat -z` as [sha, [[path, added]]]. Each commit is `\x01<sha>\0`, then one
 * `added\tdeleted\tpath\0` per file. A rename leaves the path empty and puts `old\0new\0` after it.
 */
function parseNumstat(stdout) {
  return stdout.split("\x01").filter(Boolean).map((commit) => {
    const [sha, ...fields] = commit.split("\0");
    const files = [];
    for (let i = 0; i < fields.length; i++) {
      const [added, deleted, path] = fields[i].trimStart().split("\t");
      if (deleted === undefined) continue;
      files.push([path || fields[i += 2], added === "-" ? 0 : Number(added)]);
    }
    return [sha, files];
  });
}

/** The files of one commit from the API, for a commit the shallow clone cannot diff. */
async function commitFiles(token, repo, sha) {
  const files = [];
  for (let page = 1; ; page++) {
    const commit = await rest(token, `repos/${repo}/commits/${sha}?per_page=100&page=${page}`);
    const batch = commit?.files ?? [];
    files.push(...batch.map((f) => [f.filename, f.additions]));
    if (batch.length < 100) return files;
  }
}

/**
 * The user's commits in one repo as [sha, [[path, added]]], read from a shallow clone that starts at `from`.
 * The oldest commits of a shallow clone have no parent to diff against, so they would look like they
 * added the whole repo. Those few are read from the API instead. Null when the repo cannot be cloned.
 */
async function authoredChanges(token, repo, shas, from) {
  const dir = mkdtempSync(join(tmpdir(), "gh-wrapped-repo-"));
  tempDirs.add(dir);
  try {
    const url = `https://github.com/${repo}.git`;
    await git(token, ["clone", "--quiet", "--bare", "--single-branch", "--no-tags", `--shallow-since=${from.toISOString()}`, url, dir]);
    const shallowFile = join(dir, "shallow");
    const edge = new Set(existsSync(shallowFile) ? readFileSync(shallowFile, "utf8").split("\n") : []);
    const cloned = new Set((await git(token, ["--git-dir", dir, "rev-list", "HEAD"])).split("\n"));
    const inClone = [...shas].filter((sha) => cloned.has(sha) && !edge.has(sha));
    const onEdge = [...shas].filter((sha) => edge.has(sha));
    const log = ["--git-dir", dir, "log", "--no-walk=unsorted", "--stdin", "-M", "--numstat", "-z", "--format=%x01%H"];
    const changes = inClone.length ? parseNumstat(await git(token, log, inClone.join("\n"))) : [];
    for (const sha of onEdge) changes.push([sha, await commitFiles(token, repo, sha)]);
    return changes;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    tempDirs.delete(dir);
  }
}

/**
 * Languages by the lines the user added in the year. The default weighs a repo by all the code in it,
 * whoever wrote it. This asks each repo for the user's own commits on the default branch and reads
 * their diffs from a temporary clone.
 */
async function languagesByLines(token, user, isViewer, from, to, publicOnly) {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { throw new Error("--by-lines needs git on your PATH."); }
  removeClonesOnExit();
  // Another user's card only shows what anyone can see, whatever this token can read.
  const repos = [...await candidateRepos(token, user, isViewer, from)].filter(([, isPrivate]) => !isPrivate || (isViewer && !publicOnly));
  const range = `author=${user.login}&since=${from.toISOString()}&until=${to.toISOString()}`;
  const skipped = [];
  const authored = (await pool(repos, REST_CONCURRENCY, async ([repo]) => {
    const commits = await restAll(token, `repos/${repo}/commits?${range}`).catch((e) => {
      if (!e.denied) throw e;
      skipped.push(repo);
      return [];
    });
    return { repo, shas: new Set(commits.filter((c) => c.parents.length < 2).map((c) => c.sha)) };
  })).filter((r) => r.shas.size);

  console.error(`Counting your lines in ${authored.length} repos...`);
  const totals = {};
  const seen = new Set();
  let reposRead = 0, commitsCounted = 0;
  await pool(authored, CLONE_CONCURRENCY, async ({ repo, shas }) => {
    const changes = await authoredChanges(token, repo, shas, from);
    if (!changes) { skipped.push(repo); return; }
    reposRead++;
    for (const [sha, files] of changes) {
      // A fork and its upstream hold the same commits: the first repo read counts them.
      if (seen.has(sha)) continue;
      seen.add(sha);
      const added = {};
      for (const [path, lines] of files) {
        const lang = languageOf(path);
        if (lang) added[lang] = (added[lang] || 0) + lines;
      }
      if (Object.values(added).reduce((sum, n) => sum + n, 0) > IMPORT_COMMIT_LINES) continue;
      commitsCounted++;
      for (const [lang, n] of Object.entries(added)) totals[lang] = (totals[lang] || 0) + n;
    }
  });
  if (skipped.length) console.error(`Left out, could not read: ${skipped.join(", ")}`);
  return { totals, repos: reposRead, commits: commitsCounted, skipped };
}

/**
 * Top languages with their share. Same weighting as git-wrapped-api's getTopLanguages:
 * each repo adds its languages by share of code, weighted by sqrt(your commits there),
 * so one busy repo does not hide the rest. Falls back to your repos' main language.
 */
function topLanguages(user, publicOnly) {
  const repos = user.contributionsCollection.commitContributionsByRepository
    .filter((r) => !publicOnly || !r.repository.isPrivate);
  const yearCommits = repos.reduce((s, r) => s + r.contributions.totalCount, 0);
  const sizes = {};
  if (yearCommits >= MIN_YEAR_COMMITS) {
    for (const r of repos) {
      const total = r.repository.languages.totalSize;
      const weight = Math.sqrt(r.contributions.totalCount);
      if (!total || !weight) continue;
      for (const e of r.repository.languages.edges)
        sizes[e.node.name] = (sizes[e.node.name] || 0) + (e.size / total) * weight;
    }
  }
  if (Object.keys(sizes).length === 0) {
    for (const repo of ownRepos(user, publicOnly))
      if (repo.primaryLanguage) sizes[repo.primaryLanguage.name] = (sizes[repo.primaryLanguage.name] || 0) + 1;
  }
  return toPercents(Object.entries(sizes).map(([name, size]) => ({ name, size })));
}

/**
 * Top 5 as whole percents that sum to 100, as the git-wrapped.com card does:
 * drop any language after the first under 1%, then hand the rounding leftovers
 * to the largest remainders.
 */
function toPercents(langs) {
  const top = langs.filter((l) => l.size > 0).sort((a, b) => b.size - a.size).slice(0, 5);
  const topSum = top.reduce((s, l) => s + l.size, 0);
  if (!topSum) return [];
  const kept = top.filter((l, i) => i === 0 || l.size / topSum >= 0.01);
  const sum = kept.reduce((s, l) => s + l.size, 0);
  const exact = kept.map((l) => (l.size / sum) * 100);
  const percents = exact.map(Math.floor);
  let left = 100 - percents.reduce((s, p) => s + p, 0);
  for (const { i } of exact.map((e, i) => ({ i, rem: e - Math.floor(e) })).sort((a, b) => b.rem - a.rem)) {
    if (left-- <= 0) break;
    percents[i]++;
  }
  return kept.map((l, i) => ({ name: l.name, percent: percents[i] }));
}

/** Rank and power level thresholds from the git-wrapped.com card. */
function commitRank(total) {
  const percent = total >= 5000 ? 0.5 : total >= 2000 ? 1 : total >= 1000 ? 2 : total >= 500 ? 5 : total >= 200 ? 20 : total >= 50 ? 50 : 80;
  const power = total >= 9000 ? "God Mode" : total >= 4000 ? "Super Saiyan" : total >= 2000 ? "Sage Mode"
    : total >= 1000 ? "Elite Class" : total >= 500 ? "Ninja" : total >= 100 ? "Adventurer" : "Rookie";
  return { rank: `Top ${percent}%`, power };
}

function ownRepos(user, publicOnly) {
  return user.repositories.nodes.filter((r) => !publicOnly || !r.isPrivate);
}

/** Index of the largest value, or -1 when all are zero, so an empty year shows no "best" month or day. */
function argmax(values) {
  const max = Math.max(...values);
  return max > 0 ? values.indexOf(max) : -1;
}

function computeStats(user, year, to, publicOnly) {
  const fromDay = `${year}-01-01`;
  const toDay = to.toISOString().slice(0, 10);
  const days = user.contributionsCollection.contributionCalendar.weeks
    .flatMap((w) => w.contributionDays)
    .filter((d) => d.date >= fromDay && d.date <= toDay);

  const monthly = Array(12).fill(0);
  const weekly = Array(7).fill(0);
  let streak = 0, longestStreak = 0, totalCommits = 0;
  for (const d of days) {
    monthly[Number(d.date.slice(5, 7)) - 1] += d.contributionCount;
    weekly[d.weekday] += d.contributionCount;
    totalCommits += d.contributionCount;
    streak = d.contributionCount > 0 ? streak + 1 : 0;
    longestStreak = Math.max(longestStreak, streak);
  }
  const bestMonth = argmax(monthly);
  const bestDay = argmax(weekly);

  return {
    login: user.login,
    avatarUrl: user.avatarUrl,
    year,
    totalCommits,
    longestStreak,
    ...commitRank(totalCommits),
    bestMonth: MONTHS[bestMonth] ?? "None",
    bestDay: WEEKDAYS[bestDay] ?? "None",
    stars: ownRepos(user, publicOnly).reduce((s, r) => s + r.stargazerCount, 0),
    languages: topLanguages(user, publicOnly),
    restrictedContributions: user.contributionsCollection.restrictedContributionsCount,
    monthly,
    days,
  };
}

/** GitHub restricts logins and language names today; escaping keeps the card safe if that changes. */
function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function renderHtml(s) {
  const maxM = Math.max(...s.monthly, 1);
  const bars = s.monthly.map((m) => {
    const h = m ? Math.max(14, (m / maxM) * 84) : 6;
    const c = m === maxM ? "#111" : "#8fae1f";
    return `<i style="height:${h}px;background:${c}"></i>`;
  }).join("");

  const maxD = Math.max(...s.days.map((d) => d.contributionCount), 1);
  const level = (n) => (n === 0 ? 0 : Math.min(4, Math.ceil((n / maxD) * 6.4)));
  const weeks = [];
  let week = Array(s.days[0]?.weekday ?? 0).fill(null);
  for (const d of s.days) {
    week.push(d);
    if (d.weekday === 6) { weeks.push(week); week = []; }
  }
  if (week.length) weeks.push(week);
  while (weeks.length < 53) weeks.push([]);
  const cell = Math.min(11.6, (824 - 4 * (weeks.length - 1)) / weeks.length);
  const grid = weeks.map((w) => `<div class="col">${Array.from({ length: 7 }, (_, i) =>
    `<b style="background:${GREENS[w[i] ? level(w[i].contributionCount) : 0]}"></b>`).join("")}</div>`).join("");

  const langs = s.languages;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0}
body{width:900px;height:1600px;background:#0b0b0b;color:#f4f1ea;font-family:"JetBrains Mono",Menlo,monospace;padding:38px;position:relative;overflow:hidden}
.big{font-family:"Archivo Black","Helvetica Neue",Arial,sans-serif;letter-spacing:-2px}
.lbl{font-size:24px;letter-spacing:3px}
.head{display:flex;gap:34px;align-items:center}
.head img{width:220px;height:220px;border-radius:40px;object-fit:cover}
.head h1{font-size:92px}
.handle{display:flex;gap:22px;align-items:center;font-size:30px;margin-top:4px}
.pill{background:#f4f1ea;color:#111;border-radius:30px;padding:8px 22px;font-size:26px}
.card{border-radius:40px;padding:32px;color:#111;position:relative}
.row{display:flex;gap:22px;margin-top:22px}
.bars{display:flex;align-items:flex-end;gap:6px;height:90px;position:absolute;left:32px;right:32px;bottom:30px}
.bars i{flex:1;border-radius:4px}
.dots{display:flex;gap:6px;position:absolute;bottom:30px}
.dots i{width:28px;height:28px;border-radius:7px;background:#111}
.langbar{display:flex;height:36px;border-radius:12px;overflow:hidden;margin:22px 0}
.legend{display:flex;flex-wrap:wrap;gap:14px 30px;font-size:24px}
.legend span::before{content:"";display:inline-block;width:20px;height:20px;border-radius:5px;margin-right:10px;background:var(--c);vertical-align:-2px}
.power{border:2px solid #f4f1ea;border-radius:32px;display:flex;justify-content:space-between;align-items:center;padding:20px 32px;margin-top:40px}
.grid{display:flex;gap:4px;margin-top:22px}
.col{display:flex;flex-direction:column;gap:4px}
.col b{width:${cell}px;height:${cell}px;border-radius:3px}
.foot{position:absolute;left:38px;right:38px;bottom:42px;display:flex;justify-content:space-between;align-items:center}
</style></head><body>
<div class="head"><img src="${esc(s.avatarUrl)}">
<div><h1 class="big">My ${s.year}</h1><div class="handle">@${esc(s.login)} <span class="pill">${s.rank}</span></div></div></div>
<div class="row" style="height:372px">
 <div class="card" style="flex:1.37;background:#d4ff3f"><div class="lbl">COMMITS</div><div class="big" style="font-size:120px;margin-top:20px">${s.totalCommits.toLocaleString("en-US")}</div><div class="bars">${bars}</div></div>
 <div class="card" style="flex:1;background:#ff4fb4"><div class="lbl">STREAK</div><div class="big" style="font-size:130px;line-height:1;margin-top:40px">${s.longestStreak}</div><div class="big" style="font-size:32px;letter-spacing:0">days in a row</div><div class="dots">${"<i></i>".repeat(7)}</div></div>
</div>
<div class="row" style="height:252px">
 <div class="card" style="flex:1.15;background:#c9b6ff"><div class="lbl">BEST MONTH</div><div class="big" style="font-size:36px;letter-spacing:0;position:absolute;bottom:42px">${s.bestMonth}</div></div>
 <div class="card" style="flex:1;background:#ff6b1a"><div class="lbl">BEST DAY</div><div class="big" style="font-size:66px;position:absolute;bottom:34px">${s.bestDay === "None" ? "None" : s.bestDay.slice(0, 3)}</div></div>
 <div class="card" style="flex:1;background:#2f3cff;color:#f4f1ea"><div class="lbl">STARS</div><div style="position:absolute;right:30px;top:24px;font-size:70px">✦</div><div class="big" style="font-size:72px;position:absolute;bottom:30px">${s.stars.toLocaleString("en-US")}</div></div>
</div>
<div style="margin-top:46px;display:flex;justify-content:space-between;align-items:center"><span class="lbl">LANGUAGES</span><span class="big" style="font-size:40px;letter-spacing:0">${esc(langs[0]?.name ?? "None")}</span></div>
<div class="langbar">${langs.map((l, i) => `<i style="width:${l.percent}%;background:${LANG_COLORS[i]}"></i>`).join("")}</div>
<div class="legend">${langs.map((l, i) => `<span style="--c:${LANG_COLORS[i]}">${esc(l.name)} ${l.percent}%</span>`).join("")}</div>
<div class="power"><span class="lbl">POWER LEVEL</span><span class="big" style="font-size:44px;letter-spacing:0">${s.power}</span></div>
<div class="grid">${grid}</div>
<div class="foot"><span style="font-size:30px">github.com/${esc(s.login)}</span><span class="lbl">WRAPPED ${s.year}</span></div>
</body></html>`;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ...["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].flatMap((v) => process.env[v] ? [
      join(process.env[v], "Google", "Chrome", "Application", "chrome.exe"),
      join(process.env[v], "Microsoft", "Edge", "Application", "msedge.exe"),
      join(process.env[v], "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ] : []),
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (found) return found;
  const lookup = process.platform === "win32" ? "where" : "which";
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]) {
    try { return execFileSync(lookup, [bin], { encoding: "utf8" }).split(/\r?\n/)[0].trim(); } catch {}
  }
  return null;
}

/**
 * A throwaway profile keeps headless Chrome from attaching to (and hanging on) the user's open browser.
 * Chrome on macOS can exit non-zero after writing the PNG, so a fresh PNG counts as success.
 */
function screenshot(chrome, htmlPath, pngPath) {
  const profile = mkdtempSync(join(tmpdir(), "gh-wrapped-"));
  rmSync(pngPath, { force: true });
  try {
    execFileSync(chrome, [
      "--headless=new", "--disable-gpu", "--hide-scrollbars", `--user-data-dir=${profile}`,
      "--window-size=900,1600", "--virtual-time-budget=8000", `--screenshot=${pngPath}`, pathToFileURL(htmlPath).href,
    ], { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
  } catch (e) {
    if (!existsSync(pngPath)) {
      const stderr = e.stderr?.toString().trim().split("\n").slice(-5).join("\n");
      throw new Error(`The browser could not render ${htmlPath}. Open it by hand.\n${stderr ?? e.message}`);
    }
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

/**
 * Contributions to repos the token cannot open (an org that enforces SAML SSO, or that has not
 * approved the GitHub CLI app) count in the total but carry no repo, so they add no languages.
 */
function restrictedWarning(count) {
  return `\nWarning: ${count} contributions are in repositories this token cannot read, so their languages are missing.
If they are in an organization that uses SSO, open the organization on github.com to start an SSO session,
then run \`gh auth refresh\` so the GitHub CLI is authorized again with that session.
If the organization restricts OAuth apps, request approval: Settings > Applications > Authorized OAuth Apps >
GitHub CLI > Request access. For a classic token, click "Configure SSO" next to it at https://github.com/settings/tokens.
If your own private repositories are missing too, the token lacks the read:user scope:
run \`gh auth refresh -h github.com -s read:user\`.`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const token = getToken();
  const login = opts.user ?? (await graphql(token, "{ viewer { login } }")).viewer.login;
  const from = new Date(`${opts.year}-01-01T00:00:00Z`);
  const yearEnd = new Date(`${opts.year}-12-31T23:59:59Z`);
  const to = new Date() < yearEnd ? new Date() : yearEnd;

  const { user } = await graphql(token, QUERY, { login, from: from.toISOString(), to: to.toISOString() });
  const stats = computeStats(user, opts.year, to, opts.publicOnly);
  if (opts.byLines) {
    const isViewer = !opts.user || opts.user.toLowerCase() === (await graphql(token, "{ viewer { login } }")).viewer.login.toLowerCase();
    const counted = await languagesByLines(token, user, isViewer, from, to, opts.publicOnly);
    stats.languages = toPercents(Object.entries(counted.totals).map(([name, size]) => ({ name, size })));
    if (!stats.languages.length) console.error("No lines of code found in your commits this year.");
    stats.languagesBy = { lines: counted.totals, repos: counted.repos, commits: counted.commits, skipped: counted.skipped };
  }

  const outDir = resolve(opts.out);
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, `wrapped-${login}-${opts.year}${opts.publicOnly ? "-public" : ""}${opts.byLines ? "-by-lines" : ""}`);
  const { days, ...summary } = stats;
  writeFileSync(`${base}.json`, JSON.stringify(summary, null, 2));
  writeFileSync(`${base}.html`, renderHtml(stats));
  console.log(JSON.stringify(summary, null, 2));
  if (stats.restrictedContributions > 0) console.error(restrictedWarning(stats.restrictedContributions));

  const chrome = findChrome();
  if (!chrome) {
    console.log(`\nNo Chrome/Chromium/Edge found. Open ${base}.html in a browser, or set CHROME_PATH.`);
    return;
  }
  screenshot(chrome, `${base}.html`, `${base}.png`);
  console.log(`\nCard: ${base}.png`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
