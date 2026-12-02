// The rules of the nightly database copy (lib/db-backup.js), with nothing in them that needs a server.

const REQUIRED = ["BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY"];
const DAY_MS = 24 * 60 * 60 * 1000;
// A copy's folder in the bucket: the moment it was started, in UTC, with nothing a file system minds.
const COPY_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z$/;
export const MANIFEST = "manifest.json";
export const DEFAULT_KEEP_DAYS = 7;

// "off" without a bucket (the copy is optional), a sentence when the bucket is named and something else is missing,
// null when a copy can be made.
export function getBackupProblem(env = process.env) {
	if (!env.BACKUP_S3_BUCKET) return "off";
	const missing = REQUIRED.filter((name) => !env[name]);
	if (missing.length > 0) {
		return `BACKUP_S3_BUCKET is set, so ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} to be set too`;
	}
	if (env.BACKUP_S3_ENDPOINT && !/^https:\/\/[^/]+/.test(env.BACKUP_S3_ENDPOINT)) return "BACKUP_S3_ENDPOINT must be an https:// URL";
	return null;
}

export function getKeepDays(env = process.env) {
	const days = Number(env.BACKUP_KEEP_DAYS);
	return Number.isInteger(days) && days >= 1 ? days : DEFAULT_KEEP_DAYS;
}

export function copyName(date) {
	return date.toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(":", "-");
}

export function copyMadeAt(name) {
	const match = COPY_NAME.exec(name);
	if (!match) return null;
	const made = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
	return Number.isNaN(made.getTime()) ? null : made;
}

// Which objects of the bucket go, given every key in it. A copy is the keys under one folder, whole once its
// manifest is there (it is written last). Copies older than keepDays go, and so does one that was cut short more
// than a day ago. The newest whole copy always stays, however old: a job that has been failing never leaves the
// bucket empty. Keys that are no copy's (latest.json, anything put there by hand) are never touched.
export function keysToRemove(keys, now, keepDays = DEFAULT_KEEP_DAYS) {
	const copies = new Map();
	for (const key of keys) {
		const slash = key.indexOf("/");
		if (slash === -1) continue;
		const name = key.slice(0, slash);
		const madeAt = copyMadeAt(name);
		if (!madeAt) continue;
		const copy = copies.get(name) ?? { madeAt, keys: [], whole: false };
		copy.keys.push(key);
		if (key === `${name}/${MANIFEST}`) copy.whole = true;
		copies.set(name, copy);
	}
	const whole = [...copies.entries()].filter(([, copy]) => copy.whole).map(([name]) => name).sort();
	const newestWhole = whole.at(-1);
	const remove = [];
	for (const [name, copy] of copies) {
		if (name === newestWhole) continue;
		const age = now.getTime() - copy.madeAt.getTime();
		if (age > keepDays * DAY_MS || (!copy.whole && age > DAY_MS)) remove.push(...copy.keys);
	}
	return remove.sort();
}
