// Backfill healer parses ranked on healing for nights fetched before fetch.mjs
// asked for them. Warcraft Logs' default rankings rank healers on their damage,
// so the stored healer parses were meaningless.
//
// For every stored damage-rankings file (fights/<code>-rankings-<hash>, or the
// older fights/<code>-<hash> with rankings inside) this asks the same kills
// ranked on healing and stores fights/<code>-hrankings-<hash>, which fetch.mjs
// reads. Newest reports first; exits 75 near the hourly API budget.
// Afterwards: npm run raids:fetch -- --rebuild (offline) and the usual post steps.
//
//   node --env-file=.env.local scripts/raids/healer-parses.mjs [--since 2026-01-01]

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { gql, rateLimit } from "./wcl.mjs";

const RAW = path.join(path.dirname(new URL(import.meta.url).pathname), "../../data/wcl");
const since = process.argv.includes("--since") ? new Date(process.argv[process.argv.indexOf("--since") + 1]).getTime() : 0;
const read = (rel) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(RAW, rel))).toString("utf8"));

const start = new Map(JSON.parse(fs.readFileSync(path.join(RAW, "reports.json"), "utf8")).map((r) => [r.code, r.startTime]));
const jobs = [];
for (const f of fs.readdirSync(path.join(RAW, "fights"))) {
  const m = f.match(/^([A-Za-z0-9]+)-(?:rankings-)?([0-9a-f]{10})\.json\.gz$/);
  if (!m) continue;
  const [, code, hash] = m;
  const out = `fights/${code}-hrankings-${hash}.json.gz`;
  if (fs.existsSync(path.join(RAW, out)) || (start.get(code) || 0) < since) continue;
  const x = read(`fights/${f}`);
  const rk = f.includes("-rankings-") ? x : x.rankings;
  const kills = [...new Set((rk?.data || []).map((d) => d.fightID))];
  if (kills.length) jobs.push({ code, out, kills, at: start.get(code) || 0 });
}
jobs.sort((a, b) => b.at - a.at);
console.log(`${jobs.length} logs need healer parses`);

const q = `query($code: String!, $ids: [Int]!) { reportData { report(code: $code) { rankings(fightIDs: $ids, playerMetric: hps) } } }`;
const transient = (e) => /failed: 5\d\d|database points/.test(e.message);
let done = 0;
for (const job of jobs) {
  const { limitPerHour, pointsSpentThisHour, pointsResetIn } = await rateLimit();
  if (pointsSpentThisHour > limitPerHour - 60) {
    console.log(`${done} done, ${jobs.length - done} left; budget used up, resets in ${Math.ceil(pointsResetIn / 60)} min`);
    process.exit(75);
  }
  let data;
  try {
    data = (await gql(q, { code: job.code, ids: job.kills })).reportData.report.rankings;
  } catch (e) {
    if (!transient(e)) throw e;
    // "No database points" is Warcraft Logs' separate rankings limit: asking kill by kill
    // only spends more of it, so stop and come back later.
    if (/database points/.test(e.message)) {
      console.log(`${done} done, ${jobs.length - done} left; rankings limit reached, try again later`);
      process.exit(75);
    }
    // 5xx: same fallback as fetch.mjs, one kill at a time; skip the log if any kill keeps failing.
    const parts = [];
    try {
      for (const id of job.kills) parts.push(...((await gql(q, { code: job.code, ids: [id] })).reportData.report.rankings?.data || []));
      data = { data: parts };
    } catch (e2) {
      if (!transient(e2)) throw e2;
      console.log(`  ${job.code}: Warcraft Logs keeps erroring, try again later`);
      if (/database points/.test(e2.message)) process.exit(75);
      continue;
    }
  }
  fs.writeFileSync(path.join(RAW, job.out), zlib.gzipSync(JSON.stringify(data), { level: 9 }));
  done++;
  if (done % 20 === 0) console.log(`  ${done}/${jobs.length}`);
}
console.log(`${done} logs done`);
