import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import mongoose from "mongoose";
import { copyMadeAt, copyName, getBackupProblem, getKeepDays, keysToRemove } from "../lib/db-backup-rules.js";
import { withEnv } from "./helpers/app.mjs";
import { startMongo } from "./helpers/mongo.mjs";
import { clients, deleted, objects } from "./stubs/s3.mjs";

const BUCKET = {
	BACKUP_S3_BUCKET: "mailcheap-backups-test",
	BACKUP_S3_ENDPOINT: "https://account.r2.example.com",
	BACKUP_S3_ACCESS_KEY_ID: "backup-key-id",
	BACKUP_S3_SECRET_ACCESS_KEY: "backup-secret",
};
const NIGHT_1 = new Date("2026-12-02T06:50:03.120Z");
const DAY = 24 * 60 * 60 * 1000;

let mongo;
let backupDatabase;

before(async () => {
	mongo = await startMongo();
	({ backupDatabase } = await import("../lib/db-backup.js"));
});

after(async () => {
	await mongoose.disconnect();
	await mongo?.stop();
});

const inBucket = () => objects.filter((object) => object.Bucket === BUCKET.BACKUP_S3_BUCKET);
const keysInBucket = () => inBucket().map((object) => object.Key);
const newest = (key) => inBucket().findLast((object) => object.Key === key);

test("the copy is off without a bucket, and says what is missing once one is named", () => {
	assert.equal(getBackupProblem({}), "off");
	assert.equal(getBackupProblem(BUCKET), null);
	assert.equal(getBackupProblem({ BACKUP_S3_BUCKET: "b", BACKUP_S3_ACCESS_KEY_ID: "id", BACKUP_S3_SECRET_ACCESS_KEY: "secret" }), null);
	assert.match(getBackupProblem({ BACKUP_S3_BUCKET: "b" }), /BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY have to be set too/);
	assert.match(getBackupProblem({ ...BUCKET, BACKUP_S3_ENDPOINT: "account.r2.example.com" }), /must be an https:\/\/ URL/);
	assert.equal(getKeepDays({}), 7);
	assert.equal(getKeepDays({ BACKUP_KEEP_DAYS: "30" }), 30);
	assert.equal(getKeepDays({ BACKUP_KEEP_DAYS: "0" }), 7);
});

test("a copy is named after the moment it was started", () => {
	assert.equal(copyName(NIGHT_1), "2026-12-02T06-50-03Z");
	assert.equal(copyMadeAt("2026-12-02T06-50-03Z").toISOString(), "2026-12-02T06:50:03.000Z");
	assert.equal(copyMadeAt("latest.json"), null);
	assert.equal(copyMadeAt("2026-13-45T06-50-03Z"), null);
});

test("copies past their days go, the newest whole one never does, and nothing else is touched", () => {
	const copy = (name, whole = true) => [`${name}/contacts.ndjson.gz`, `${name}/indexes.json`, ...(whole ? [`${name}/manifest.json`] : [])];
	const now = new Date("2026-12-12T07:00:00Z");
	const keys = [
		...copy("2026-12-02T06-50-03Z"),
		...copy("2026-12-06T06-50-01Z"),
		...copy("2026-12-11T06-50-02Z"),
		// Cut short: no manifest. One from the day before yesterday goes, one from this morning may still be running.
		...copy("2026-12-10T06-50-00Z", false),
		...copy("2026-12-12T06-50-04Z", false),
		"latest.json",
		"notes/by-hand.txt",
	];
	assert.deepEqual(keysToRemove(keys, now), [...copy("2026-12-02T06-50-03Z"), ...copy("2026-12-10T06-50-00Z", false)].sort());

	// The job has failed for a month: the last whole copy is all there is, and it stays.
	const stale = copy("2026-11-01T06-50-00Z");
	assert.deepEqual(keysToRemove([...stale, "latest.json"], now), []);
	assert.deepEqual(keysToRemove([...stale, ...copy("2026-12-12T06-50-04Z")], now), stale.sort());
});

test("a night's copy holds every collection as it is, and the next ones clear out what is past its days", async () => {
	const connection = await mongoose.createConnection(mongo.uri).asPromise();
	const db = connection.db;
	const contactId = new mongoose.Types.ObjectId();
	const contacts = [
		{ _id: contactId, email: "ada@example.com", status: "subscribed", tags: ["new app signup"], createdAt: new Date("2026-11-30T10:00:00Z"), opens: 3 },
		{ _id: new mongoose.Types.ObjectId(), email: "grace@example.com", status: "unsubscribed", tags: [], createdAt: new Date("2026-12-01T08:30:00Z"), opens: 0 },
	];
	await db.collection("backupContacts").insertMany(contacts);
	await db.collection("backupContacts").createIndex({ email: 1 }, { unique: true, name: "email_unique" });
	await db.collection("backupNotes").insertOne({ _id: "only", contact: contactId });
	await connection.close();

	await withEnv({ ...BUCKET, MONGODB_URI: mongo.uri }, async () => {
		const first = await backupDatabase(NIGHT_1);
		assert.equal(first.status, "made");
		assert.equal(first.copy, "2026-12-02T06-50-03Z");
		assert.equal(first.removedCopies, 0);
		assert.ok(first.collections >= 2 && first.documents >= 3);

		const config = clients.at(-1).config;
		assert.equal(config.endpoint, BUCKET.BACKUP_S3_ENDPOINT);
		assert.equal(config.region, "auto");
		assert.deepEqual(config.credentials, { accessKeyId: "backup-key-id", secretAccessKey: "backup-secret" });

		// The manifest is written after every file it lists, and latest.json after the manifest.
		const keys = keysInBucket();
		assert.ok(keys.includes(`${first.copy}/backupContacts.ndjson.gz`) && keys.includes(`${first.copy}/indexes.json`));
		assert.deepEqual(keys.slice(-2), [`${first.copy}/manifest.json`, "latest.json"]);

		const { EJSON } = mongoose.mongo.BSON;
		const lines = gunzipSync(Buffer.from(newest(`${first.copy}/backupContacts.ndjson.gz`).Body)).toString("utf8").trim().split("\n");
		const restored = lines.map((line) => EJSON.parse(line, { relaxed: false }));
		assert.equal(restored.length, 2);
		const ada = restored.find((contact) => contact.email === "ada@example.com");
		assert.ok(ada._id.equals(contactId), "an ObjectId comes back as one");
		assert.equal(ada.createdAt.toISOString(), "2026-11-30T10:00:00.000Z");
		assert.deepEqual(ada.tags, ["new app signup"]);

		const manifest = JSON.parse(Buffer.from(newest(`${first.copy}/manifest.json`).Body).toString("utf8"));
		assert.equal(manifest.madeAt, NIGHT_1.toISOString());
		assert.equal(manifest.collections.backupContacts.documents, 2);
		assert.equal(manifest.collections.backupNotes.documents, 1);
		assert.equal(manifest.totalDocuments, first.documents);
		assert.match(manifest.collections.backupContacts.sha256, /^[0-9a-f]{64}$/);
		const indexes = JSON.parse(Buffer.from(newest(`${first.copy}/indexes.json`).Body).toString("utf8"));
		assert.ok(indexes.backupContacts.some((index) => index.name === "email_unique" && index.unique === true));
		assert.equal(JSON.parse(Buffer.from(newest("latest.json").Body).toString("utf8")).copy, first.copy);

		// Six nights later the first copy is still inside its seven days; two nights after that it is not.
		const sixth = await backupDatabase(new Date(NIGHT_1.getTime() + 6 * DAY));
		assert.equal(sixth.removedCopies, 0);
		const eighth = await backupDatabase(new Date(NIGHT_1.getTime() + 8 * DAY));
		assert.equal(eighth.removedCopies, 1);
		assert.ok(deleted.some((object) => object.Key === `${first.copy}/manifest.json`));
		assert.ok(!keysInBucket().some((key) => key.startsWith(`${first.copy}/`)));
		assert.ok(keysInBucket().includes(`${sixth.copy}/manifest.json`) && keysInBucket().includes(`${eighth.copy}/manifest.json`));
		assert.equal(JSON.parse(Buffer.from(newest("latest.json").Body).toString("utf8")).copy, eighth.copy);
	});
});

test("without a bucket nothing is read and nothing is written, and half a setup is an error", async () => {
	const before = objects.length;
	await withEnv({ BACKUP_S3_BUCKET: "", MONGODB_URI: mongo.uri }, async () => {
		assert.deepEqual(await backupDatabase(NIGHT_1), { status: "off" });
	});
	await withEnv({ BACKUP_S3_BUCKET: "b", BACKUP_S3_ACCESS_KEY_ID: "", BACKUP_S3_SECRET_ACCESS_KEY: "", MONGODB_URI: mongo.uri }, () =>
		assert.rejects(backupDatabase(NIGHT_1), /have to be set too/)
	);
	assert.equal(objects.length, before);
});
