// Pull the guild's Warcraft Logs reports and write one stats file per raid night
// to src/raids/data/nights/<night>.json.
//
// Every API response is kept, gzipped, in data/wcl/ (committed to git), so the
// night files can be rebuilt any time - new stats, page changes - without asking
// Warcraft Logs again. Only brand-new logs cost API points.
//
//   npm run raids:fetch                      new nights from the last few weeks
//   npm run raids:fetch -- --since 2026-09-01
//   npm run raids:fetch -- --rebuild         rebuild every night on disk from data/wcl only (no API)
//   npm run raids:fetch -- --night 2026-10-04 --refresh  re-download that night's logs
//   npm run raids:fetch -- --list            just show nights + reports found
//   npm run raids:fetch -- --night <today> --refresh --reserve 20   during a raid: rebuild tonight from the growing logs
//   npm run raids:fetch -- --night <today> --refresh --done    right after the raid: full logs now, no 3 hour wait
//   npm run raids:fetch -- --since 2025-01-01 --newest-first   backfill, today backwards
//
// Several people log the same raid, so each night is stitched from the reports
// that cover it: the most complete log first, then any pulls only others caught.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { gql, rateLimit } from "./wcl.mjs";
import { writeSummary } from "./summary.mjs";
import { GUILD, SITE_URL, DEFAULT_LOOKBACK_DAYS, TRACKED_CASTS, CONSUME_BUFFS } from "./config.mjs";
import { nightOf, groupBy, stitch } from "./stitch.mjs";
import { hasEvents, deriveLog } from "./derive.mjs";
import { downloadEvents } from "./events.mjs";
import { MECHANICS, mechanicAbilities } from "../../src/raids/mechanics.js";
import { zoneForEncounter } from "../../src/raids/aggregate.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NIGHTS_DIR = path.join(ROOT, "src/raids/data/nights");
const RAW_DIR = path.join(ROOT, "data/wcl"); // raw API responses, committed

// a big night costs ~55, the odd huge one 100+; --reserve N lowers it for a live night
const RESERVE_POINTS = process.argv.includes("--reserve") ? +process.argv[process.argv.indexOf("--reserve") + 1] : 130;
const SCHEMA = 7; // bump when the night file shape changes; older files get rebuilt
// (4: per-pull damage taken by ability + healing done to enemies;
//  5: + raid damage/healing done per pull, boss Berserk/Vengeance buffs;
//  6: computed from the full combat log in data/events/;
//  7: one file per raid - <date>-<raid>.json - instead of per date)
const args = parseArgs(process.argv.slice(2));

main().catch((e) => {
  console.error(e.message);
  // Hit the hourly limit mid-way: that's "come back later", not a failure.
  if (/failed: 429/.test(e.message)) {
    console.log("API budget used up mid-run; resets in 15 min. Run again then.");
    process.exit(75);
  }
  process.exit(1);
});

// Rebuild every night already on disk from the raw archive only - no API calls.
// Nights whose raw files are missing are left alone.
async function rebuildOffline() {
  const list = JSON.parse(fs.readFileSync(path.join(RAW_DIR, "reports.json"), "utf8"));
  const byNight = groupBy(list, (r) => nightOf(r.startTime));
  // --night may name a night with no file yet: one built from a raw combat log (rawlog.mjs)
  const nights = args.night ? [args.night] : [...new Set(fs.readdirSync(NIGHTS_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, 10)))].sort();
  let done = 0;
  let skipped = 0;
  for (const night of nights) {
    const reports = byNight.get(night) || [];
    const details = [];
    for (const r of reports) {
      const d = readRaw(`reports/${r.code}.json.gz`);
      if (d) details.push({ ...d, zone: r.zone });
    }
    try {
      if (!details.length || details.length < reports.length) throw new Error("missing raw");
      offline = true;
      skippedArchive = false;
      const raids = await buildNight(night, details);
      for (const out of raids) {
        out.archived = true;
        // Built without some newer per-pull data: keep the old schema so the next
        // online run fetches what's missing.
        if (out.bosses.some((b) => b.pulls.some((p) => p.damageDone == null))) out.schema = Math.min(out.schema, SCHEMA - 2);
      }
      writeRaids(night, raids);
      done++;
    } catch (e) {
      skipped++;
      if (e.message !== "missing raw") console.log(`${night}  skipped: ${e.message}`);
    }
  }
  writeSummary();
  console.log(`Rebuilt ${done} nights offline, ${skipped} left as they were (raw archive incomplete).`);
}

async function main() {
  if (args.rebuild) return rebuildOffline();
  const guildId = await findGuildId();
  const since = args.night
    ? new Date(`${args.night}T00:00:00Z`).getTime() - 86400e3
    : args.since
      ? new Date(`${args.since}T00:00:00Z`).getTime()
      : Date.now() - DEFAULT_LOOKBACK_DAYS * 86400e3;

  const reports = await listReports(guildId, since);
  const byNight = groupBy(reports, (r) => nightOf(r.startTime));
  const nights = [...byNight.keys()].sort().filter((n) => !args.night || n === args.night);
  // Backfills go newest-first, so a partial run is still one unbroken stretch
  // of history back from today.
  if (args["newest-first"]) nights.reverse();

  if (args.list) {
    for (const n of nights) {
      console.log(n);
      for (const r of byNight.get(n)) console.log(`  ${r.code}  ${r.owner?.name ?? "?"}  ${r.title}`);
    }
    return;
  }

  fs.mkdirSync(NIGHTS_DIR, { recursive: true });
  for (const night of nights) {
    // Skip nights already built with the current schema; older ones get upgraded.
    const existing = raidFiles(night);
    if (existing.length && !args.force && !args.refresh) {
      const old = existing.map((f) => JSON.parse(fs.readFileSync(path.join(NIGHTS_DIR, f), "utf8")));
      if (old.every((o) => (o.schema || 1) >= SCHEMA && o.archived !== false)) continue;
    }
    // Stop before the hourly API budget runs out; the next run picks up here.
    const rl = await rateLimit();
    if (rl.pointsSpentThisHour > rl.limitPerHour - RESERVE_POINTS) {
      console.log(`API budget nearly spent (${Math.round(rl.pointsSpentThisHour)}/${rl.limitPerHour}); resets in ${Math.ceil(rl.pointsResetIn / 60)} min. Run again then.`);
      process.exitCode = 75; // "try again later"
      break;
    }
    const details = [];
    for (const r of byNight.get(night)) details.push({ ...(await reportDetails(r.code)), zone: r.zone });
    skippedArchive = false;
    const raids = await buildNight(night, details);
    for (const out of raids) out.archived = !skippedArchive;
    writeRaids(night, raids);
    for (const out of raids) {
      const t = out.totals;
      console.log(
        `${out.night}  ${out.zones.join(" + ") || "?"}: ${t.kills} kills, ${t.wipes} wipes, ` +
          `${t.deaths} deaths, ${out.raiders.length} raiders`
      );
    }
  }

  writeSummary();
  const rl = await rateLimit();
  console.log(`(API points used this hour: ${Math.round(rl.pointsSpentThisHour)}/${rl.limitPerHour})`);
}

// The raid files of one date: <date>.json (before raids were split) or <date>-<raid>.json.
function raidFiles(date) {
  return fs.readdirSync(NIGHTS_DIR).filter((f) => f === `${date}.json` || (f.startsWith(`${date}-`) && f.endsWith(".json")));
}
// Write a date's raids and drop any older file for that date that they replace.
function writeRaids(date, raids) {
  const keep = new Set(raids.map((r) => `${r.night}.json`));
  for (const f of raidFiles(date)) if (!keep.has(f)) fs.rmSync(path.join(NIGHTS_DIR, f));
  for (const r of raids) fs.writeFileSync(path.join(NIGHTS_DIR, `${r.night}.json`), JSON.stringify(r) + "\n");
}

// ---------- API ----------

async function findGuildId() {
  const d = await gql(
    `query($name: String!, $server: String!, $region: String!) {
      guildData { guild(name: $name, serverSlug: $server, serverRegion: $region) { id } }
    }`,
    { name: GUILD.name, server: GUILD.serverSlug, region: GUILD.serverRegion }
  );
  const id = d.guildData.guild?.id;
  if (!id) throw new Error(`Guild ${GUILD.name} (${GUILD.serverRegion}-${GUILD.serverSlug}) not found`);
  return id;
}

// The guild's report list, kept in data/wcl/reports.json. Only the newest few
// days are asked for again (to catch fresh uploads) unless --since reaches past
// what's stored.
async function listReports(guildID, since) {
  const file = path.join(RAW_DIR, "reports.json");
  const known = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  const oldest = Math.min(...known.map((r) => r.startTime));
  const newest = Math.max(...known.map((r) => r.startTime));
  const from = !known.length || since < oldest - 86400e3 ? since : newest - 3 * 86400e3;

  const fresh = [];
  for (let page = 1; ; page++) {
    const d = await gql(
      `query($guildID: Int!, $startTime: Float!, $page: Int!) {
        reportData { reports(guildID: $guildID, startTime: $startTime, limit: 100, page: $page) {
          has_more_pages
          data { code title startTime endTime owner { name } zone { id name } }
        } }
      }`,
      { guildID, startTime: from, page }
    );
    const { data, has_more_pages } = d.reportData.reports;
    fresh.push(...data);
    if (!has_more_pages) break;
  }
  const all = new Map(known.map((r) => [r.code, r]));
  for (const r of fresh) all.set(r.code, r);
  const list = [...all.values()].sort((a, b) => b.startTime - a.startTime);
  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 0).replace(/\},\{/g, "},\n{") + "\n");
  return list.filter((r) => r.startTime >= since);
}

// ---------- raw storage (data/wcl/*.json.gz) ----------

function readRaw(rel) {
  const file = path.join(RAW_DIR, rel);
  if (args.refresh || !fs.existsSync(file)) return null;
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
}

// Only finished logs are stored - one still being uploaded would go stale.
// A night built from a too-fresh log is marked `archived: false` and fetched
// again on a later run.
var skippedArchive = false; // var: main() runs before this line
var offline = false; // --rebuild: never call the API
function needApi(what) {
  if (offline) throw new Error(`raw ${what} missing`);
}
function writeRaw(rel, data, report) {
  if (!args.done && Date.now() - report.endTime < 3 * 3600e3) {
    skippedArchive = true;
    return;
  }
  const file = path.join(RAW_DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(data), { level: 9 }));
}

// The light part of a report, needed for every log of the night to work out
// which pulls to use: fights, every actor and ability (names + icons).
// Stored as data/wcl/reports/<code>.json.gz.
async function reportDetails(code) {
  const rel = `reports/${code}.json.gz`;
  const stored = readRaw(rel);
  if (stored) return stored;

  const d = await gql(
    `query($code: String!) { reportData { report(code: $code) {
      code title startTime endTime owner { name } zone { id name }
      fights { id encounterID name kill startTime endTime fightPercentage bossPercentage size difficulty friendlyPlayers enemyNPCs { id gameID } }
      masterData {
        actors { id gameID name type subType server petOwner }
        abilities { gameID name icon type }
      }
    } } }`,
    { code }
  );
  const report = d.reportData.report;
  report.masterData.players = report.masterData.actors.filter((a) => a.type === "Player");
  writeRaw(rel, report, report);
  return report;
}

// The heavy part of a report - deaths and player details (specs, roles, gear) -
// only fetched for logs we actually use (several people log the same
// raid). Stored as data/wcl/reports/<code>-detail.json.gz.
async function reportHeavy(report) {
  if (report.deaths) return {}; // older archive files have it inline
  const rel = `reports/${report.code}-detail.json.gz`;
  const stored = readRaw(rel);
  if (stored) return stored;
  needApi("detail");
  // One field per request: together they're heavy enough to make the API 500.
  const code = report.code;
  const span = { code, end: report.endTime - report.startTime };
  const one = async (field) => {
    const vars = field.includes("$end") ? "$code: String!, $end: Float!" : "$code: String!";
    return (await gql(`query(${vars}) { reportData { report(code: $code) { x: ${field} } } }`, field.includes("$end") ? span : { code })).reportData.report.x;
  };
  const heavy = {
    deaths: await one("table(dataType: Deaths, startTime: 0, endTime: $end)"),
    players: await one("playerDetails(startTime: 0, endTime: $end, includeCombatantInfo: true)"),
  };
  writeRaw(rel, heavy, report);
  return heavy;
}

// Everything for the fights of a report we actually use (several people log
// the same raid; only their unique pulls are taken): full casts-by-ability,
// dispels, interrupts, parses for the kills, and a fight-tagged event stream - rezzes, every debuff
// landing on a raider, every dispel/interrupt, plus the mechanic hits and casts
// in src/raids/mechanics.js. Stored as data/wcl/fights/<code>-<hash>.json.gz.
async function reportExtras(report, fightIDs) {
  const hash = crypto.createHash("sha1").update(fightIDs.join(",")).digest("hex").slice(0, 10);
  const rel = `fights/${report.code}-${hash}.json.gz`;
  const stored = readRaw(rel);
  if (stored) return stored;
  needApi("fights");

  const end = report.endTime - report.startTime;
  const d = await gql(
    `query($code: String!, $end: Float!, $ids: [Int]!) { reportData { report(code: $code) {
      casts: table(dataType: Casts, viewBy: Ability, startTime: 0, endTime: $end, fightIDs: $ids)
      dispels: table(dataType: Dispels, startTime: 0, endTime: $end, fightIDs: $ids)
      interrupts: table(dataType: Interrupts, startTime: 0, endTime: $end, fightIDs: $ids)
    } } }`,
    { code: report.code, end, ids: fightIDs }
  );
  const x = { fightIDs, ...d.reportData.report, events: await mechanicEvents(report.code, end, fightIDs) };
  // Parses cost ~2 API points per kill, so only for the kills we actually use.
  const kills = report.fights.filter((f) => f.encounterID && f.kill && fightIDs.includes(f.id)).map((f) => f.id);
  if (kills.length) x.rankings = await rankings(report.code, kills);
  writeRaw(rel, x, report);
  return x;
}

// Parses for some kills. The API occasionally 500s on this one; then ask one
// kill at a time and skip any single kill that keeps failing.
// metric "hps": Warcraft Logs' default ranks healers on their damage, so healer
// parses need their own query ranked on healing.
async function rankings(code, kills, metric) {
  const q = `query($code: String!, $ids: [Int]!) { reportData { report(code: $code) { rankings(fightIDs: $ids${metric ? `, playerMetric: ${metric}` : ""}) } } }`;
  try {
    return (await gql(q, { code, ids: kills })).reportData.report.rankings;
  } catch (e) {
    // 5xx, or "no database points remaining", which Warcraft Logs answers for a
    // rankings query over many fights (a report with two raids in it) even with
    // plenty of hourly points left: ask one fight at a time instead.
    if (!/failed: 5\d\d|database points/.test(e.message)) throw e;
    const data = [];
    let incomplete = false;
    for (const id of kills) {
      try {
        data.push(...((await gql(q, { code, ids: [id] })).reportData.report.rankings?.data || []));
      } catch (e2) {
        if (!/failed: 5\d\d|database points/.test(e2.message)) throw e2;
        console.log(`  (no parses for ${code} fight ${id}: Warcraft Logs keeps erroring)`);
        incomplete = true;
      }
    }
    return { data, incomplete };
  }
}

// Per boss pull: damage the raid took by ability, healing done to enemies
// (Life Drain healing Sapphiron, Heal Brother, Great Heal...), and the raid's
// own damage and healing per player. ~1 API point per table.
// Stored as data/wcl/fights/<code>-pullv2-<fight>.json.gz.
async function pullTables(report, fightID) {
  const rel = `fights/${report.code}-pullv2-${fightID}.json.gz`;
  const stored = readRaw(rel);
  if (stored) return stored;
  needApi("pull tables");
  const d = await gql(
    `query($code: String!, $end: Float!, $ids: [Int]!) { reportData { report(code: $code) {
      taken: table(dataType: DamageTaken, viewBy: Ability, startTime: 0, endTime: $end, fightIDs: $ids)
      enemyHealing: table(dataType: Healing, hostilityType: Enemies, startTime: 0, endTime: $end, fightIDs: $ids)
      done: table(dataType: DamageDone, startTime: 0, endTime: $end, fightIDs: $ids)
      healing: table(dataType: Healing, startTime: 0, endTime: $end, fightIDs: $ids)
    } } }`,
    { code: report.code, end: report.endTime - report.startTime, ids: [fightID] }
  );
  const x = d.reportData.report;
  writeRaw(rel, x, report);
  return x;
}

// Boss casts worth checking interrupt coverage on, and boss buffs a raid must remove.
const BOSS_CASTS = ["Frostbolt", "Great Heal", "Dark Mending", "Arcane Explosion", "Shadow Bolt Volley", "Heal", "Holy Fire", "Mend", "Flash Heal"];
const BOSS_BUFFS = ["Frenzy", "Enrage", "Berserk", "Berserker Rage", "Vengeance", "Heal Brother"];

const quote = (list) => list.map((n) => `"${n.replace(/"/g, '\\"')}"`).join(", ");
function eventFilter() {
  const m = mechanicAbilities();
  const casts = [...new Set([...m.cast, "Rebirth", "Soulstone Resurrection"])];
  return [
    `type in ("dispel", "interrupt", "resurrect")`,
    `(type in ("applydebuff", "applydebuffstack") and target.type = "player")`,
    `(type = "cast" and ability.name in (${quote(casts)}))`,
    `(type = "damage" and target.type = "player" and ability.name in (${quote(m.hit)}))`,
    `(type in ("applybuff", "refreshbuff") and target.type = "npc" and ability.name in (${quote(BOSS_BUFFS)}))`,
    `(type = "begincast" and source.type = "npc" and ability.name in (${quote(BOSS_CASTS)}))`,
  ].join(" or ");
}

async function mechanicEvents(code, end, fightIDs) {
  const out = [];
  let start = 0;
  for (let page = 0; page < 50 && start != null; page++) {
    const d = await gql(
      `query($code: String!, $start: Float!, $end: Float!, $ids: [Int]!, $filter: String!) {
        reportData { report(code: $code) {
          events(startTime: $start, endTime: $end, fightIDs: $ids, filterExpression: $filter, limit: 10000) { data nextPageTimestamp }
        } }
      }`,
      { code, start, end, ids: fightIDs, filter: eventFilter() }
    );
    const ev = d.reportData.report.events;
    out.push(...ev.data);
    start = ev.nextPageTimestamp ?? null;
  }
  return out;
}

function trackedCast(a) {
  return TRACKED_CASTS.find((t) => t.name === a.name && (!t.ids || t.ids.includes(a.guid)));
}

// Sum a Dispels/Interrupts table per player: { player: { total, what: { spell: n } } }.
// Tranquilizing Shot removing a boss Frenzy shows up as "dispelling" Enrage/Frenzy;
// that's a hunter job (counted as Tranq casts), not a dispel.
const NOT_DISPELS = new Set(["Enrage", "Frenzy"]);

function tallyRemovals(out, table, icon) {
  for (const spell of table?.data?.entries?.[0]?.entries || []) {
    if (NOT_DISPELS.has(spell.name)) continue;
    icon(spell.name, spell.abilityIcon);
    for (const p of spell.details || []) for (const a of p.abilities || []) icon(a.name, a.abilityIcon || a.icon);
    for (const p of spell.details || []) {
      const t = (out[p.name] ??= { total: 0, what: {} });
      t.total += p.total;
      t.what[spell.name] = (t.what[spell.name] || 0) + p.total;
    }
  }
}

const sortTally = (out) =>
  Object.entries(out)
    .map(([player, t]) => ({ player, ...t }))
    .sort((a, b) => b.total - a.total);

// ---------- Stitching a night together ----------

// One date's logs -> one record per raid (BWL and MC on the same evening are
// two raids). Logs, full combat logs and parses are handled per date; each
// raid is then built from its own fights.
async function buildNight(date, reports) {
  let fights;
  ({ reports, fights } = stitch(reports));

  const used = reports.filter((r) => fights.some((f) => f.report === r));
  // The full combat log of each used log is the source of truth (data/events/);
  // everything below is computed from it. Logs still being uploaded (< 3 h old)
  // fall back to Warcraft Logs' own tables and get redone on a later run.
  const evOf = new Map();
  for (const r of used) {
    const ids = fights.filter((f) => f.report === r).map((f) => f.id);
    const fresh = !args.done && !r.local && Date.now() - r.endTime < 3 * 3600e3; // a raw combat log (rawlog.mjs) is final // --done: tonight's raid is over, the logs are final
    if (!offline && !fresh && !(await downloadEvents(date, r, ids))) throw new BudgetError();
    if (!fresh && hasEvents(date, r.code)) evOf.set(r, deriveLog(date, r, keepForMechanics(r)));
    else {
      if (fresh) skippedArchive = true;
      Object.assign(r, await reportHeavy(r));
    }
  }
  // Parses per log, for all its fights that night (same cache key as before the split).
  const rankingsOf = new Map();
  for (const r of used.filter((r) => evOf.has(r))) {
    const own = fights.filter((f) => f.report === r);
    rankingsOf.set(r, await reportRankings(r, own.filter((f) => f.encounterID && f.kill).map((f) => f.id), own.map((f) => f.id)));
  }
  const out = [];
  for (const part of splitByRaid(fights)) out.push(await buildRaid(date, part, reports, evOf, rankingsOf));
  return out;
}

// Fights -> [{ zoneId, fights }], one per raid. A boss pull belongs to its
// boss's raid; trash to the raid of the next boss pull (or the last one before it).
const ZONE_SLUG = { 2000: "mc", 2001: "ony", 2002: "bwl", 2003: "zg", 2004: "aq20", 2005: "aq40", 2006: "naxx" };
const ZONE_NAME = { 2000: "Molten Core", 2001: "Onyxia", 2002: "Blackwing Lair", 2003: "Zul'Gurub", 2004: "Ruins of Ahn'Qiraj", 2005: "Temple of Ahn'Qiraj", 2006: "Naxxramas" };
function splitByRaid(fights) {
  const zone = fights.map((f) => (f.encounterID ? zoneForEncounter(f.encounterID) : null));
  for (let i = 0; i < fights.length; i++) {
    if (zone[i] != null) continue;
    let j = i + 1;
    while (j < fights.length && (fights[j].encounterID == null || zone[j] == null)) j++;
    let k = i - 1;
    while (k >= 0 && (fights[k].encounterID == null || zone[k] == null)) k--;
    zone[i] = j < fights.length ? zone[j] : k >= 0 ? zone[k] : fights[i].report.zone?.id ?? null;
  }
  // Two runs of the same raid in one night (an afternoon PUG, then the guild
  // run) are two raids: a new run starts after a long gap in that zone.
  const RUN_GAP = 75 * 60e3;
  const parts = new Map();
  const last = new Map(); // zone -> { key, end }
  fights.forEach((f, i) => {
    const prev = last.get(zone[i]);
    let key = prev?.key ?? `${zone[i]}#1`;
    if (prev && f.absStart - prev.end > RUN_GAP) key = `${zone[i]}#${+prev.key.split("#")[1] + 1}`;
    if (!parts.has(key)) parts.set(key, { zoneId: zone[i], run: +key.split("#")[1], fights: [] });
    parts.get(key).fights.push(f);
    last.set(zone[i], { key, end: Math.max(prev?.key === key ? prev.end : 0, f.absEnd) });
  });
  // A raid with no boss pulls (someone logged a trash clear) isn't a raid.
  const list = [...parts.values()];
  return list.some((p) => p.fights.some((f) => f.encounterID)) ? list.filter((p) => p.fights.some((f) => f.encounterID)) : list.slice(0, 1);
}

async function buildRaid(date, part, reports, evOf, rankingsOf) {
  const { fights, zoneId } = part;
  const night = `${date}-${ZONE_SLUG[zoneId] || "raid"}${part.run > 1 ? `-${part.run}` : ""}`; // the raid's id, e.g. 2026-10-02-bwl (a second run that night: -2)
  const used = reports.filter((r) => fights.some((f) => f.report === r));
  const nightStart = fights[0]?.absStart ?? used[0]?.startTime ?? 0;
  const nightEnd = Math.max(...fights.map((f) => f.absEnd), nightStart);
  const sec = (ms) => Math.round(ms / 1000);

  // Players, by name, across every used log - with spec and role when the log
  // has player details ("Mage-Fire", "healer").
  const players = (r) => r.masterData.players || r.masterData.actors;
  const classOf = new Map();
  const specOf = new Map();
  const roleOf = new Map();
  const present = new Set();
  for (const r of used) {
    const names = new Map(players(r).map((a) => [a.id, a]));
    for (const a of players(r)) classOf.set(a.name, a.subType);
    // Warcraft Logs lists anyone it saw near the raid; with the full log, a raider
    // is someone with a pull snapshot on some boss tonight (swaps still count).
    const grouped = groupedOf(r, evOf, fights);
    for (const f of fights.filter((f) => f.report === r)) {
      for (const id of f.friendlyPlayers || []) if (names.has(id) && (!grouped || grouped.has(names.get(id).name))) present.add(names.get(id).name);
    }
    const pd = r.players?.data?.playerDetails || {};
    for (const [role, list] of [["tank", pd.tanks], ["healer", pd.healers], ["dps", pd.dps]]) {
      for (const p of list || []) {
        roleOf.set(p.name, role);
        const spec = p.specs?.sort((a, b) => (b.count || 0) - (a.count || 0))[0]?.spec;
        if (spec) specOf.set(p.name, `${p.type}-${spec}`);
      }
    }
  }

  // Spell name -> icon file (for the page).
  const icons = {};
  const icon = (name, file) => {
    if (name && file && !icons[name]) icons[name] = file;
  };

  // Deaths that happened inside accepted fights.
  const deaths = [];
  for (const [r, ev] of evOf) {
    for (const f of fights.filter((f) => f.report === r)) {
      for (const d of ev.fights[f.id]?.deaths || []) {
        deaths.push({
          player: d.player,
          class: classOf.get(d.player) || null,
          at: sec(f.absStart + d.t - nightStart),
          boss: f.encounterID ? f.name : null,
          pull: fights.indexOf(f),
          killingBlow: d.killingBlow,
          killer: d.topSource,
          overkill: d.overkill,
        });
      }
    }
  }
  for (const r of used.filter((r) => !evOf.has(r))) {
    const own = fights.filter((f) => f.report === r);
    for (const d of r.deaths?.data?.entries || []) {
      const abs = r.startTime + d.timestamp;
      const fight = own.find((f) => f.id === d.fight) || own.find((f) => abs >= f.absStart && abs <= f.absEnd);
      if (!fight) continue;
      deaths.push({
        player: d.name,
        class: d.type || classOf.get(d.name) || null,
        at: sec(abs - nightStart),
        boss: fight.encounterID ? fight.name : null,
        pull: fights.indexOf(fight),
        killingBlow: d.killingBlow?.name || null,
        killer: topSource(d.damage?.sources),
        overkill: d.overkill || 0,
      });
      icon(d.killingBlow?.name, d.killingBlow?.abilityIcon);
      if (d.icon && d.icon.includes("-") && !specOf.has(d.name)) specOf.set(d.name, d.icon);
    }
  }
  deaths.sort((a, b) => a.at - b.at);
  // Two logs that only partly overlap can both report the same death.
  for (let i = deaths.length - 1; i > 0; i--) {
    const dupe = deaths.slice(0, i).some((d) => d.player === deaths[i].player && deaths[i].at - d.at <= 3);
    if (dupe) deaths.splice(i, 1);
  }
  const seenPull = new Set();
  for (const d of deaths) {
    d.firstOfPull = !seenPull.has(d.pull);
    seenPull.add(d.pull);
  }

  // Roles from what people actually cast. Warcraft Logs has no talent data for
  // Classic Era, so its spec/role labels are guesses (holy paladins as Ret...).
  const castsBy = new Map(); // name -> { heal, tank, total }
  const extrasOf = new Map();
  for (const r of used) {
    const own = fights.filter((f) => f.report === r);
    const x = evOf.has(r) ? extrasFromEvents(r, evOf.get(r), own, rankingsOf.get(r)) : await reportExtras(r, own.map((f) => f.id));
    extrasOf.set(r, x);
    for (const a of x.casts?.data?.entries || []) {
      const by = a.subentries?.length ? a.subentries.map((e) => [e.actorName, e.total]) : (a.sources || []).map((e) => [e.name, e.total]);
      for (const [name, c] of by) {
        const t = castsBy.get(name) || { heal: 0, tank: 0, total: 0 };
        if (!NEUTRAL_CASTS.has(a.name)) t.total += c; // wands, Faerie Fire and dispels say nothing about the role
        if (HEAL_SPELLS.has(a.name)) t.heal += c;
        if (TANK_SPELLS.has(a.name)) t.tank += c;
        castsBy.set(name, t);
      }
    }
  }
  for (const name of present) {
    const c = castsBy.get(name);
    if (c?.total) roleOf.set(name, c.heal > c.total * 0.5 ? "healer" : c.tank >= 15 ? "tank" : "dps");
  }

  // Quiet work: dispels, interrupts, resurrections and tracked casts - plus the
  // per-boss mechanics, from each report's fight-tagged event stream.
  const dispels = {};
  const interrupts = {};
  const casts = {};
  const rezzes = [];
  const perBoss = new Map(); // encounterID -> { mech, dispels, kicks, present }
  for (const r of used) {
    const own = fights.filter((f) => f.report === r);
    const x = extrasOf.get(r);
    tallyRemovals(dispels, x.dispels, icon);
    tallyRemovals(interrupts, x.interrupts, icon);
    for (const a of x.casts?.data?.entries || []) {
      const t = trackedCast(a);
      if (!t) continue;
      icon(t.name, a.abilityIcon);
      const slot = (casts[t.name] ??= { category: t.category, ...(t.label && { label: t.label }), by: {} });
      const by = a.subentries?.length ? a.subentries.map((e) => [e.actorName, e.total]) : (a.sources || []).map((e) => [e.name, e.total]);
      for (const [name, total] of by) slot.by[name] = (slot.by[name] || 0) + total;
    }

    const actor = new Map(r.masterData.actors.map((a) => [a.id, a]));
    const isPlayer = (id) => actor.get(id)?.type === "Player";
    const ability = new Map((r.masterData.abilities || []).map((a) => [a.gameID, a]));
    const spell = (id) => ability.get(id)?.name || REZ_SPELLS[id] || `spell ${id}`;
    for (const a of r.masterData.abilities || []) icon(a.name, a.icon);

    for (const e of x.events || []) {
      const fight = own.find((f) => f.id === e.fight);
      if (!fight) continue;
      if (e.type === "resurrect") {
        rezzes.push({
          by: actor.get(e.sourceID)?.name || null,
          target: actor.get(e.targetID)?.name || null,
          ability: spell(e.abilityGameID),
          boss: fight.encounterID ? fight.name : null,
          at: sec(r.startTime + e.timestamp - nightStart),
        });
        continue;
      }
      if (!fight.encounterID) continue;
      const pb = bossSlot(perBoss, fight.encounterID);
      const src = actor.get(e.sourceID)?.name;
      const tgt = actor.get(e.targetID)?.name;
      if (e.type === "dispel" && isPlayer(e.sourceID) && !NOT_DISPELS.has(spell(e.extraAbilityGameID))) bump(pb.dispels, src, spell(e.extraAbilityGameID));
      if (e.type === "interrupt" && isPlayer(e.sourceID)) bump(pb.kicks, src, spell(e.extraAbilityGameID));
      for (const m of MECHANICS[fight.encounterID] || []) {
        const name = m.kind === "dispel" || m.kind === "kick" ? spell(e.extraAbilityGameID) : spell(e.abilityGameID);
        if (!m.abilities.includes(name)) continue;
        const who =
          m.kind === "hit" && e.type === "damage" && isPlayer(e.targetID) ? tgt
          : m.kind === "debuff" && e.type.startsWith("applydebuff") && isPlayer(e.targetID) ? tgt
          : m.kind === "cast" && e.type === "cast" && isPlayer(e.sourceID) ? src
          : m.kind === "dispel" && e.type === "dispel" && isPlayer(e.sourceID) ? src
          : m.kind === "kick" && e.type === "interrupt" && isPlayer(e.sourceID) ? src
          : null;
        if (who) bump((pb.mech[m.key] ??= {}), who);
      }
    }
    for (const f of own.filter((f) => f.encounterID)) {
      const pb = bossSlot(perBoss, f.encounterID);
      const snap = evOf.get(r)?.fights?.[f.id]?.grouped;
      for (const id of f.friendlyPlayers || []) if (isPlayer(id) && (!snap?.size || snap.has(actor.get(id).name))) pb.present.add(actor.get(id).name);
    }
    // Parses: Warcraft Logs' rank % per player on each kill. Dps and tanks from the
    // default rankings (damage); healers only from the healing-ranked query, since the
    // default ranks healers on damage too.
    const ranked = x.rankings || r.rankings;
    const sets = [[ranked?.data, (role) => role !== "healers"], [ranked?.healers, (role) => role === "healers"]];
    for (const [data, wanted] of sets) for (const rk of data || []) {
      if (!own.some((f) => f.id === rk.fightID)) continue;
      const pb = bossSlot(perBoss, rk.encounter?.id);
      for (const [role, group] of Object.entries(rk.roles || {})) {
        if (!wanted(role)) continue;
        for (const c of group.characters || []) {
          if (c.rankPercent == null || pb.parses.some((x) => x.player === c.name)) continue;
          const ranked = role === "healers" ? "healer" : role === "tanks" ? "tank" : "dps";
          // A healer ranked on damage (or the other way round) is a meaningless parse.
          const played = roleOf.get(c.name);
          if (played && (played === "healer") !== (ranked === "healer")) continue;
          pb.parses.push({
            player: c.name,
            role: ranked,
            spec: null,
            pct: Math.round(c.rankPercent),
            amount: Math.round(c.amount || 0),
          });
        }
      }
    }
  }
  rezzes.sort((a, b) => a.at - b.at);

  // Boss-by-boss pulls.
  const bosses = [];
  for (const f of fights.filter((f) => f.encounterID)) {
    let b = bosses.find((x) => x.encounterId === f.encounterID);
    if (!b) bosses.push((b = { name: f.name, encounterId: f.encounterID, killed: false, pulls: [] }));
    const pull = fights.indexOf(f);
    b.pulls.push({
      kill: !!f.kill,
      at: sec(f.absStart - nightStart),
      durationSec: sec(f.absEnd - f.absStart),
      bossPctLeft: f.kill ? 0 : f.fightPercentage != null ? Math.round(f.fightPercentage) : null,
      deaths: deaths.filter((d) => d.pull === pull).length,
      src: { code: f.report.code, fight: f.id }, // where to find this pull in data/wcl (replays)
      ...(evOf.has(f.report) ? pullSummaryFromEvents(evOf.get(f.report).fights[f.id]) : await pullSummary(f)),
    });
    if (f.kill) b.killed = true;
  }
  for (const b of bosses) {
    const kill = b.pulls.find((p) => p.kill);
    b.wipes = b.pulls.filter((p) => !p.kill).length;
    b.killTimeSec = kill ? kill.durationSec : null;
    const pb = perBoss.get(b.encounterId);
    if (pb) {
      b.present = [...pb.present].sort();
      b.mech = pb.mech; // { mechanicKey: { player: count } } - see src/raids/mechanics.js
      b.dispels = flatTally(pb.dispels);
      b.kicks = flatTally(pb.kicks);
      b.parses = pb.parses.sort((x, y) => y.pct - x.pct);
    }
  }

  // Consumable buffs (flasks, elixirs, food...) from each raider's buff snapshot
  // at the boss pulls: per buff, on how many pulls each raider had it.
  const buffGroup = new Map(Object.entries(CONSUME_BUFFS).flatMap(([g, names]) => names.map((n) => [n, g])));
  const consumeBuffs = { pulls: 0, buffs: {} };
  for (const f of fights.filter((f) => f.encounterID)) {
    const auras = evOf.get(f.report)?.fights[f.id]?.auras;
    if (!auras || !Object.keys(auras).length) continue; // some pulls log no snapshot
    consumeBuffs.pulls++;
    for (const [player, list] of Object.entries(auras)) {
      for (const [name, file] of list) {
        const group = buffGroup.get(name);
        if (!group) continue;
        icon(name, file);
        const b = (consumeBuffs.buffs[name] ??= { group, by: {} });
        b.by[player] = (b.by[player] || 0) + 1;
      }
    }
  }

  const kills = bosses.filter((b) => b.killed).length;
  return {
    // Not built from full logs yet: the next online run fetches them.
    schema: used.every((r) => evOf.has(r)) ? SCHEMA : SCHEMA - 1,
    night, // the raid's id: <date>-<raid>
    date,
    zones: zoneId ? [ZONE_NAME[zoneId]] : [...new Set(reports.map((r) => r.zone?.name).filter(Boolean))],
    zoneIds: zoneId ? [zoneId] : [...new Set(reports.map((r) => r.zone?.id).filter(Boolean))],
    start: new Date(nightStart).toISOString(),
    durationMin: Math.round((nightEnd - nightStart) / 60000),
    sources: used.map((r) => ({
      code: r.code,
      title: r.title,
      owner: r.owner?.name ?? null,
      url: r.local ? null : `${SITE_URL}/reports/${r.code}`,
      ...(r.local ? { local: true } : {}),
    })),
    // Built from a raw combat log while Warcraft Logs was down; parses are estimates.
    ...(used.some((r) => r.local) ? { localLog: true } : {}),
    // No spec: Warcraft Logs only guesses it for Classic Era (no talent data).
    raiders: [...present].sort().map((name) => ({ name, class: classOf.get(name) || null, spec: null, role: roleOf.get(name) || null })),
    totals: {
      pulls: bosses.reduce((n, b) => n + b.pulls.length, 0),
      kills,
      wipes: bosses.reduce((n, b) => n + b.wipes, 0),
      deaths: deaths.length,
      trashDeaths: deaths.filter((d) => !d.boss).length,
    },
    bosses,
    deaths,
    dispels: sortTally(dispels),
    interrupts: sortTally(interrupts),
    rezzes,
    casts,
    consumeBuffs: consumeBuffs.pulls ? consumeBuffs : null,
    icons,
  };
}

// ---------- helpers ----------

// Players with a pull snapshot (combatantinfo) on any of this log's boss fights,
// or null when the full log isn't there or has no snapshots.
function groupedOf(r, evOf, fights) {
  const d = evOf.get(r);
  if (!d) return null;
  const set = new Set();
  for (const f of fights.filter((f) => f.report === r && f.encounterID)) for (const n of d.fights?.[f.id]?.grouped || []) set.add(n);
  return set.size ? set : null;
}

// Role from casts. Names as Warcraft Logs shows them for Classic Era, which
// often uses a later expansion's name: bear Swipe is "Swipe (Bear)", Holy
// Shield rank 1 is "Sacred Shield" (Righteous Fury lasts 30 min, so a prot
// paladin casts it about once a night).
const HEAL_SPELLS = new Set(["Flash Heal", "Heal", "Greater Heal", "Lesser Heal", "Prayer of Healing", "Renew", "Holy Light", "Flash of Light", "Healing Touch", "Regrowth", "Rejuvenation", "Holy Shock", "Swiftmend", "Power Word: Shield", "Desperate Prayer", "Holy Nova", "Tranquility"]);
const TANK_SPELLS = new Set(["Taunt", "Shield Block", "Revenge", "Shield Slam", "Growl", "Maul", "Swipe (Bear)", "Righteous Fury", "Mocking Blow", "Challenging Roar", "Holy Shield", "Sacred Shield", "Frenzied Regeneration", "Demoralizing Roar"]);
// Casts any role makes that would drown out a healer's heal share.
const NEUTRAL_CASTS = new Set(["Shoot", "Faerie Fire", "Cleanse", "Purify", "Dispel Magic", "Remove Curse", "Remove Corruption", "Abolish Poison", "Abolish Disease", "Cure Poison", "Cure Disease"]);

class BudgetError extends Error {
  constructor() {
    super("failed: 429 (hourly API budget nearly spent)");
  }
}

// Raw events the per-boss mechanics counting needs (see buildNight).
function keepForMechanics(report) {
  const m = mechanicAbilities();
  const casts = new Set([...m.cast, "Rebirth", "Soulstone Resurrection"]);
  const hits = new Set(m.hit);
  const isPlayer = new Set(report.masterData.actors.filter((a) => a.type === "Player").map((a) => a.id));
  return (e, name) =>
    e.type === "dispel" || e.type === "interrupt" || e.type === "resurrect" ||
    ((e.type === "applydebuff" || e.type === "applydebuffstack") && isPlayer.has(e.targetID)) ||
    (e.type === "cast" && casts.has(name)) ||
    (e.type === "damage" && isPlayer.has(e.targetID) && hits.has(name) && (e.amount || 0) + (e.absorbed || 0) > 0); // landed, not dodged/resisted
}

// The same shapes reportExtras gets from Warcraft Logs' tables, from the full log.
// Interrupts are real kicks only (WCL's table also counts stuns and CC that
// happened to stop a cast). Parses still come from the API.
function extrasFromEvents(report, ev, own, rankings) {
  const iconOf = new Map((report.masterData.abilities || []).map((a) => [a.name, a.icon]));
  const ability = new Map((report.masterData.abilities || []).map((a) => [a.gameID, a]));
  const casts = new Map(); // spell id -> player -> n
  const removals = { dispels: new Map(), interrupts: new Map() }; // what -> player -> n
  for (const f of own) {
    const d = ev.fights[f.id];
    if (!d) continue;
    for (const [player, by] of Object.entries(d.castIds)) {
      for (const [id, n] of Object.entries(by)) {
        const m = casts.get(+id) || new Map();
        m.set(player, (m.get(player) || 0) + n);
        casts.set(+id, m);
      }
    }
    for (const k of ["dispels", "interrupts"]) {
      for (const x of d[k]) {
        const m = removals[k].get(x.what) || new Map();
        m.set(x.by, (m.get(x.by) || 0) + 1);
        removals[k].set(x.what, m);
      }
    }
  }
  const table = (map) => ({
    data: { entries: [{ entries: [...map].map(([name, by]) => ({ name, abilityIcon: iconOf.get(name), details: [...by].map(([p, total]) => ({ name: p, total })) })) }] },
  });
  const ids = own.map((f) => f.id);
  return {
    fightIDs: ids,
    casts: { data: { entries: [...casts].map(([id, by]) => ({ name: ability.get(id)?.name || `spell ${id}`, guid: id, abilityIcon: ability.get(id)?.icon, subentries: [...by].map(([actorName, total]) => ({ actorName, total })) })) } },
    dispels: table(removals.dispels),
    interrupts: table(removals.interrupts),
    events: ev.events,
    rankings,
  };
}

// Parses for the kills a night uses (~2 API points per kill). Older archives
// have them inside the per-fight extras file.
async function reportRankings(report, kills, fightIDs) {
  if (!kills.length) return null;
  const hash = crypto.createHash("sha1").update(fightIDs.join(",")).digest("hex").slice(0, 10);
  const x = await damageRankings(report, kills, hash);
  return x && { ...x, healers: (await healerRankings(report, kills, hash))?.data || null };
}

async function damageRankings(report, kills, hash) {
  const old = readRaw(`fights/${report.code}-${hash}.json.gz`);
  if (old?.rankings) return old.rankings;
  return cachedRankings(report, kills, `fights/${report.code}-rankings-${hash}.json.gz`);
}

// Same kills ranked on healing (healer-parses.mjs backfills these for older nights).
async function healerRankings(report, kills, hash) {
  return cachedRankings(report, kills, `fights/${report.code}-hrankings-${hash}.json.gz`, "hps");
}

async function cachedRankings(report, kills, rel, metric) {
  const stored = readRaw(rel);
  if (stored) return stored;
  if (offline) return null;
  const x = await rankings(report.code, kills, metric);
  if (!x?.incomplete) writeRaw(rel, x, report); // a partial answer is used now but asked for again next run
  return x;
}

function pullSummaryFromEvents(d) {
  if (!d) return {};
  const top = (obj, n) =>
    Object.entries(obj)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([name, total]) => ({ name, total }));
  const done = top(d.done, 999);
  const heal = top(d.healing, 999);
  return {
    taken: top(Object.fromEntries(Object.entries(d.taken).map(([k, a]) => [k, a.total])), 12),
    takenTotal: d.takenTotal,
    enemyHealed: d.enemyHealed.slice(0, 5).map(({ who, name, total }) => ({ who, name, total })),
    damageDone: done.reduce((s, p) => s + p.total, 0),
    healingDone: heal.reduce((s, p) => s + p.total, 0),
    topDamage: done.slice(0, 5),
    topHealing: heal.slice(0, 5),
  };
}

// Top damage taken by ability, and what healed the enemy side, for one pull.
async function pullSummary(f) {
  let t;
  try {
    t = await pullTables(f.report, f.id);
  } catch (e) {
    if (offline) return {};
    throw e;
  }
  const top = (entries, n) =>
    (entries || [])
      .filter((a) => a.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, n)
      .map((a) => ({ name: a.name, total: a.total }));
  const healed = (t.enemyHealing?.data?.entries || []).flatMap((e) => (e.abilities || []).map((a) => ({ who: e.name, name: a.name, total: a.total })));
  const players = (entries) =>
    (entries || [])
      .filter((e) => e.type !== "Pet" && e.type !== "NPC" && e.total > 0)
      .sort((a, b) => b.total - a.total)
      .map((e) => ({ name: e.name, total: e.total }));
  const done = players(t.done?.data?.entries);
  const heal = players(t.healing?.data?.entries);
  return {
    taken: top(t.taken?.data?.entries, 12),
    takenTotal: (t.taken?.data?.entries || []).reduce((s, a) => s + (a.total || 0), 0),
    enemyHealed: healed.filter((h) => h.total > 0).sort((a, b) => b.total - a.total).slice(0, 5),
    damageDone: done.reduce((s, p) => s + p.total, 0),
    healingDone: heal.reduce((s, p) => s + p.total, 0),
    topDamage: done.slice(0, 5),
    topHealing: heal.slice(0, 5),
  };
}

function bossSlot(map, id) {
  if (!map.has(id)) map.set(id, { mech: {}, dispels: {}, kicks: {}, present: new Set(), parses: [] });
  return map.get(id);
}
// bump(tally, player)        -> { player: n }
// bump(tally, player, what)  -> { player: { total, what: { spell: n } } }
function bump(tally, who, what) {
  if (!who) return;
  if (what === undefined) {
    tally[who] = (tally[who] || 0) + 1;
    return;
  }
  const t = (tally[who] ??= { total: 0, what: {} });
  t.total++;
  t.what[what] = (t.what[what] || 0) + 1;
}
const flatTally = (t) => Object.entries(t).map(([player, v]) => ({ player, ...v })).sort((a, b) => b.total - a.total);

// Who did the most damage in a death window: { name, type } (type is a class
// name when a raid member did it - mind control, Bomb, a friendly Whirlwind...).
function topSource(sources) {
  const top = [...(sources || [])].sort((a, b) => b.total - a.total)[0];
  return top ? { name: top.name, type: top.type } : null;
}

const REZ_SPELLS = { 20748: "Rebirth", 20765: "Soulstone Resurrection", 20770: "Resurrection", 20773: "Redemption" };

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (["--force", "--refresh", "--list", "--newest-first", "--rebuild", "--done"].includes(a)) out[a.slice(2)] = true;
    else if (a === "--since" || a === "--night" || a === "--reserve") out[a.slice(2)] = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}
