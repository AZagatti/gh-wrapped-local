#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

const USAGE = "Usage: node wrapped.mjs [--user <login>] [--year <yyyy>] [--public-only] [--out <dir>]";

/** The default year is the local one, so a card made on Dec 31 evening is not for the next UTC year. */
function parseArgs(argv) {
  const thisYear = new Date().getFullYear();
  const opts = { year: thisYear, publicOnly: false, out: "out" };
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
<div style="margin-top:46px;display:flex;justify-content:space-between;align-items:center"><span class="lbl">LANGUAGES</span><span class="big" style="font-size:40px;letter-spacing:0">${esc(langs[0]?.name ?? "")}</span></div>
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
GitHub CLI > Request access. For a classic token, click "Configure SSO" next to it at https://github.com/settings/tokens.`;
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

  const outDir = resolve(opts.out);
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, `wrapped-${login}-${opts.year}${opts.publicOnly ? "-public" : ""}`);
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
