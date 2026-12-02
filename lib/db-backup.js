import "server-only";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createGzip } from "node:zlib";
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import mongoose from "mongoose";
import { connectDb } from "@/lib/db";
import { copyName, getBackupProblem, getKeepDays, keysToRemove, MANIFEST } from "@/lib/db-backup-rules";

// A whole copy of the database, every night, in a bucket of its own (app/api/cron/backup). A free MongoDB Atlas
// cluster keeps no backups, and this is the one copy that does not depend on it.
//
// In the bucket a copy is a folder named after the moment it was started:
//   2026-12-02T06-50-03Z/<collection>.ndjson.gz   one document a line, as canonical Extended JSON (every type kept)
//   2026-12-02T06-50-03Z/indexes.json             each collection's indexes
//   2026-12-02T06-50-03Z/manifest.json            counts, sizes and SHA-256 of each file; written last
//   latest.json                                   the newest copy's name and manifest, for whatever watches the job
// The copies hold every contact's address: the bucket is private, and its keys can do nothing else.

const REQUEST_TIMEOUT_MS = 60_000;
// S3 deletes up to 1,000 keys a request.
const DELETE_BATCH = 1000;
// Writes that land while a collection is being read: a count this far off is still that collection.
const COUNT_SLACK = 0.01;
let s3;

// Only these keys: never the default AWS chain, and never the image bucket's or SES's. An endpoint makes it any
// S3-compatible store (Cloudflare R2: https://<account>.r2.cloudflarestorage.com, region "auto"), which is also why
// a checksum is only sent where S3 requires one.
function getS3() {
	s3 ??= new S3Client({
		region: process.env.BACKUP_S3_REGION || "auto",
		...(process.env.BACKUP_S3_ENDPOINT ? { endpoint: process.env.BACKUP_S3_ENDPOINT } : {}),
		credentials: {
			accessKeyId: process.env.BACKUP_S3_ACCESS_KEY_ID,
			secretAccessKey: process.env.BACKUP_S3_SECRET_ACCESS_KEY,
		},
		requestChecksumCalculation: "WHEN_REQUIRED",
		responseChecksumValidation: "WHEN_REQUIRED",
	});
	return s3;
}

function send(command) {
	return getS3().send(command, { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

async function put(key, body, contentType) {
	await send(new PutObjectCommand({ Bucket: process.env.BACKUP_S3_BUCKET, Key: key, Body: body, ContentType: contentType }));
}

// One collection as gzipped lines. Only the compressed bytes are held, so a large collection stays small here.
async function gzipDocuments(collection, EJSON) {
	const gzip = createGzip({ level: 9 });
	const chunks = [];
	gzip.on("data", (chunk) => chunks.push(chunk));
	const ended = once(gzip, "end");
	let documents = 0;
	for await (const document of collection.find({}, { sort: { _id: 1 } })) {
		if (!gzip.write(`${EJSON.stringify(document, { relaxed: false })}\n`)) await once(gzip, "drain");
		documents++;
	}
	gzip.end();
	await ended;
	return { body: Buffer.concat(chunks), documents };
}

async function listKeys() {
	const keys = [];
	let ContinuationToken;
	do {
		const page = await send(new ListObjectsV2Command({ Bucket: process.env.BACKUP_S3_BUCKET, ContinuationToken }));
		for (const object of page.Contents ?? []) keys.push(object.Key);
		ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (ContinuationToken);
	return keys;
}

async function removeOldCopies(now) {
	const keys = keysToRemove(await listKeys(), now, getKeepDays());
	for (let start = 0; start < keys.length; start += DELETE_BATCH) {
		const { Errors = [] } = await send(
			new DeleteObjectsCommand({
				Bucket: process.env.BACKUP_S3_BUCKET,
				Delete: { Objects: keys.slice(start, start + DELETE_BATCH).map((Key) => ({ Key })), Quiet: true },
			})
		);
		if (Errors.length > 0) throw new Error(`${Errors.length} old backup files could not be removed (${Errors[0].Code}: ${Errors[0].Key})`);
	}
	return new Set(keys.map((key) => key.slice(0, key.indexOf("/")))).size;
}

// Makes tonight's copy, then removes the copies past their days. Throws when anything is missing or goes wrong:
// the old copies are only removed after the new one is whole.
export async function backupDatabase(now = new Date()) {
	const problem = getBackupProblem();
	if (problem === "off") return { status: "off" };
	if (problem) throw new Error(problem);

	const { connection } = await connectDb();
	const db = connection.db;
	const { EJSON } = mongoose.mongo.BSON;
	const name = copyName(now);
	const collectionNames = (await db.listCollections({}, { nameOnly: true }).toArray())
		.map((collection) => collection.name)
		.filter((collectionName) => !collectionName.startsWith("system."))
		.sort();

	const manifest = { madeAt: now.toISOString(), database: db.databaseName, collections: {}, totalDocuments: 0 };
	const indexes = {};
	let bytes = 0;
	for (const collectionName of collectionNames) {
		const collection = db.collection(collectionName);
		indexes[collectionName] = await collection.indexes();
		const { body, documents } = await gzipDocuments(collection, EJSON);
		const counted = await collection.countDocuments({});
		if (Math.abs(counted - documents) > Math.max(5, counted * COUNT_SLACK)) {
			throw new Error(`${collectionName}: read ${documents} documents, the database counts ${counted}`);
		}
		await put(`${name}/${collectionName}.ndjson.gz`, body, "application/gzip");
		manifest.collections[collectionName] = { documents, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
		manifest.totalDocuments += documents;
		bytes += body.length;
	}
	await put(`${name}/indexes.json`, Buffer.from(EJSON.stringify(indexes, null, 1, { relaxed: false })), "application/json");
	await put(`${name}/${MANIFEST}`, Buffer.from(JSON.stringify(manifest, null, 1)), "application/json");
	await put("latest.json", Buffer.from(JSON.stringify({ copy: name, ...manifest }, null, 1)), "application/json");

	const removedCopies = await removeOldCopies(now);
	return { status: "made", copy: name, collections: collectionNames.length, documents: manifest.totalDocuments, bytes, removedCopies };
}
