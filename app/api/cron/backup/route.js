import { withCronSecret } from "@/lib/cron";
import { backupDatabase } from "@/lib/db-backup";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Every night: a whole copy of the database in the backup bucket (lib/db-backup.js). Off without BACKUP_S3_BUCKET.
// A copy that fails answers 500 and the old copies stay as they are.
export const GET = withCronSecret(async () => {
	const backup = await backupDatabase();
	console.info(`[backup] ${JSON.stringify({ backup })}`);
	return { backup };
});
