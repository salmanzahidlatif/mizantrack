import Dexie from "dexie";
import {
	collection,
	doc,
	documentId,
	getDocs,
	getDoc,
	getCountFromServer,
	limit as firestoreLimit,
	orderBy,
	query,
	runTransaction,
	serverTimestamp,
	setDoc,
	startAfter,
	Timestamp,
	type DocumentData,
	type Firestore,
	type Query,
	type QueryConstraint,
	type QueryDocumentSnapshot,
	writeBatch,
	where,
} from "firebase/firestore";

import { invalidateAnalyticsCache } from "@/lib/analytics/cache";
import { sanitizeDashboardStats } from "@/lib/analytics/computeDashboardStats";
import { scheduleAnalyticsRecompute } from "@/lib/analytics/scheduleRecompute";

import { getFirestoreForUser } from "./firebase";
import { LEGACY_ZAKAT_CURRENCY, db as localDb, withoutSyncDirtyTracking } from "./local";

import type { SyncDirtyFields } from "./local";
import type {
	Account,
	Budget,
	Category,
	DbConfig,
	GoldItem,
	ReportAccountTag,
	ReportManualEntry,
	ReportMonthlySalaryRow,
	ReportProject,
	ReportTransactionTag,
	Transaction,
	ZakatCalculation,
	ZakatGoldYear,
	ZakatGoldYearItem,
	ZakatPayment,
	ZakatYearOverride,
} from "@/types";
import type { Table } from "dexie";

export type SyncableTable =
	| "accounts"
	| "categories"
	| "transactions"
	| "budgets"
	| "goldItems"
	| "zakatCalculations"
	| "zakatPayments"
	| "reportAccountTags"
	| "reportProjects"
	| "reportTransactionTags"
	| "reportManualEntries"
	| "reportMonthlySalaryRows"
	| "zakatYears"
	| "zakatGoldYears"
	| "zakatGoldYearItems";
type SyncableRecord = (
	| Account
	| Category
	| Transaction
	| Budget
	| GoldItem
	| ZakatCalculation
	| ZakatPayment
	| ReportAccountTag
	| ReportProject
	| ReportTransactionTag
	| ReportManualEntry
	| ReportMonthlySalaryRow
	| ZakatYearOverride
	| ZakatGoldYear
	| ZakatGoldYearItem
) &
	SyncDirtyFields;
/** A record carrying the last-write-wins clock every synced and backed-up table shares. */
export interface LastWriteWinsRecord {
	updatedAt: number;
}

/**
 * The single conflict rule for every merge of an incoming record into the local
 * database — Firestore pulls and full-backup restores both resolve through this.
 * An incoming record wins only when it is strictly newer, so an equal clock is a
 * no-op and re-applying the same payload never rewrites anything.
 */
export function incomingRecordWins(
	local: LastWriteWinsRecord | undefined,
	incoming: LastWriteWinsRecord
): boolean {
	if (!local) return true;
	return incoming.updatedAt > local.updatedAt;
}
export type SyncScope = SyncableTable | "firebase" | "settings" | "dashboard";
type OptionalSyncFieldsByTable = {
	accounts: readonly (keyof Account)[];
	categories: readonly (keyof Category)[];
	transactions: readonly (keyof Transaction)[];
	budgets: readonly (keyof Budget)[];
	goldItems: readonly (keyof GoldItem)[];
	zakatCalculations: readonly (keyof ZakatCalculation)[];
	zakatPayments: readonly (keyof ZakatPayment)[];
	reportAccountTags: readonly (keyof ReportAccountTag)[];
	reportProjects: readonly (keyof ReportProject)[];
	reportTransactionTags: readonly (keyof ReportTransactionTag)[];
	reportManualEntries: readonly (keyof ReportManualEntry)[];
	reportMonthlySalaryRows: readonly (keyof ReportMonthlySalaryRow)[];
	zakatYears: readonly (keyof ZakatYearOverride)[];
	zakatGoldYears: readonly (keyof ZakatGoldYear)[];
	zakatGoldYearItems: readonly (keyof ZakatGoldYearItem)[];
};
type NonClearingOptionalSyncFieldsByTable = {
	accounts: readonly (keyof Account)[];
	categories: readonly (keyof Category)[];
	transactions: readonly (keyof Transaction)[];
	budgets: readonly (keyof Budget)[];
	goldItems: readonly (keyof GoldItem)[];
	zakatCalculations: readonly (keyof ZakatCalculation)[];
	zakatPayments: readonly (keyof ZakatPayment)[];
	reportAccountTags: readonly (keyof ReportAccountTag)[];
	reportProjects: readonly (keyof ReportProject)[];
	reportTransactionTags: readonly (keyof ReportTransactionTag)[];
	reportManualEntries: readonly (keyof ReportManualEntry)[];
	reportMonthlySalaryRows: readonly (keyof ReportMonthlySalaryRow)[];
	zakatYears: readonly (keyof ZakatYearOverride)[];
	zakatGoldYears: readonly (keyof ZakatGoldYear)[];
	zakatGoldYearItems: readonly (keyof ZakatGoldYearItem)[];
};

export const FIRESTORE_FREE_TIER_DAILY_WRITE_LIMIT = 20_000;
export const FIRESTORE_FREE_TIER_DAILY_READ_LIMIT = 50_000;
/**
 * Guards against a sync hanging forever when Firebase is unreachable.
 */
export const FIRESTORE_SYNC_TIMEOUT_MS = 15_000;
/**
 * One page of up to FIRESTORE_PULL_PAGE_SIZE documents, read or written in a single
 * round trip. It is hundreds of records, not one, so it cannot share the single-request
 * budget: on a phone's connection a 500-document page routinely needs longer than 15s,
 * and timing it out failed the whole table rather than the page. It still gets less than
 * a whole-collection scan, so a genuinely dead connection is reported in a minute rather
 * than after several pages have each waited two.
 */
export const FIRESTORE_PAGE_SYNC_TIMEOUT_MS = 60_000;
export const FIRESTORE_BULK_SYNC_TIMEOUT_MS = 120_000;
// 500 keeps each mobile pull bounded while matching Firestore's write-batch ceiling.
// Existing push chunks are 499 writes, so serverTimestamp ties from one push batch
// stay in one pull page instead of being split across durable cursor updates.
const FIRESTORE_PULL_PAGE_SIZE = 500;
export const CORE_SYNC_TABLES = [
	"accounts",
	"categories",
	"transactions",
	"budgets",
	"goldItems",
	"zakatCalculations",
	"zakatPayments",
	// Report tables sync AFTER transactions/accounts so the records they reference
	// already exist locally when a tag arrives from another device.
	"reportAccountTags",
	"reportProjects",
	"reportTransactionTags",
	"reportManualEntries",
	"reportMonthlySalaryRows",
	// The zakat calendar is a standalone anchor table; it references nothing else.
	"zakatYears",
	// Per-year gold prices stand alone: they reference nothing else.
	"zakatGoldYears",
	// The gold a year was actually held on. It points at no other table — a piece's
	// lineage is its own identity across years, not a reference to `goldItems`.
	"zakatGoldYearItems",
] as const;

function formatFirestoreLimit(limit: number): string {
	return new Intl.NumberFormat("en-US").format(limit);
}

export const FIRESTORE_DAILY_QUOTA_EXCEEDED_MESSAGE = `Sync failed: Firestore daily quota exceeded. Free tier allows ${formatFirestoreLimit(FIRESTORE_FREE_TIER_DAILY_WRITE_LIMIT)} writes and ${formatFirestoreLimit(FIRESTORE_FREE_TIER_DAILY_READ_LIMIT)} reads per day. Sync will resume tomorrow.`;

function getFirebaseErrorCode(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function isQuotaError(error: unknown): boolean {
	return getFirebaseErrorCode(error) === "resource-exhausted";
}

function withFirestoreTimeout<T>(
	operation: Promise<T>,
	description: string,
	timeoutMs = FIRESTORE_SYNC_TIMEOUT_MS
): Promise<T> {
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timeoutId = setTimeout(() => {
			reject(
				new Error(`Sync timed out while ${description}. Check your connection and try again.`)
			);
		}, timeoutMs);
	});

	return Promise.race([operation, timeout]).finally(() => {
		if (timeoutId) clearTimeout(timeoutId);
	});
}

function getPerTableSyncKey(table: SyncableTable): string {
	return `lastSync:${table}`;
}

function getPerTableMigrationKey(table: SyncableTable): string {
	return `syncedAtMigration:${table}:v1`;
}

function getSyncManifestRef(firestore: Firestore, userId: string) {
	return doc(firestore, `users/${userId}/meta`, "manifest");
}

async function getTableSyncCursor(table: SyncableTable): Promise<number> {
	const perTableMeta = await localDb.syncMeta.get(getPerTableSyncKey(table));
	return perTableMeta?.timestamp ?? 0;
}

async function setTableSyncCursor(table: SyncableTable, timestamp: number): Promise<void> {
	await localDb.syncMeta.put({ id: getPerTableSyncKey(table), timestamp });
}

export interface SyncTableResult {
	pushed: number;
	pulled: number;
	migrated: boolean;
	cursor: number;
}

export interface SyncManifestMismatch {
	table: SyncableTable;
	local: number;
	remote: number;
	revision: number;
}

export interface SyncRepairTableResult {
	table: SyncableTable;
	remoteScanned: number;
	pulled: number;
	stamped: number;
	markedPending: number;
}

export interface SyncRepairResult {
	tables: SyncRepairTableResult[];
	totalRemoteScanned: number;
	totalPulled: number;
	totalStamped: number;
	totalMarkedPending: number;
}

export interface SyncErrorDetail {
	/** Table/document area that failed. Core data tables use their table name. */
	scope: SyncScope;
	/** Sync phase that failed. UI can display this for precise diagnostics. */
	phase: "opening" | "migration" | "push" | "pull" | "settings" | "dashboard";
	/** Firebase SDK error code when present, e.g. "resource-exhausted". */
	code?: string;
	/** User-facing error text. Quota errors use FIRESTORE_DAILY_QUOTA_EXCEEDED_MESSAGE. */
	message: string;
	/** True when the failure is Firestore's daily quota/resource-exhausted condition. */
	quotaExceeded: boolean;
}

export interface SyncResult {
	/** True only when every sync scope completed successfully. */
	synced: boolean;
	/** "success" = all scopes completed; "partial" = at least one scope completed and one failed; "failed" = none completed; "no-config" = sync disabled/unconfigured. */
	status: "success" | "partial" | "failed" | "no-config";
	reason?: "no-config" | "partial-failure" | "sync-failed";
	tables?: Partial<Record<SyncableTable, SyncTableResult>>;
	errors: SyncErrorDetail[];
	totalPushed: number;
	totalPulled: number;
	manifestMismatches?: SyncManifestMismatch[];
}

export type SyncProgressCallback = (progress: {
	table: SyncableTable;
	pushed: number;
	pulled: number;
	totalPushed: number;
	totalPulled: number;
}) => void;

type SyncCollectionProgressCallback = (pushed: number, pulled: number) => void;

type RemoteApplyResult = {
	appliedLocally: boolean;
	pulled: boolean;
	markedPending: boolean;
	needsStamp: boolean;
};

type SyncManifestTableState = {
	count: number;
	revision: number;
};

type SyncManifestState = Partial<Record<SyncableTable, SyncManifestTableState>>;

const OPTIONAL_SYNC_FIELDS = {
	accounts: ["color", "icon", "accountType", "deletedAt"],
	categories: ["currency", "icon", "color", "parentId", "deletedAt"],
	transactions: [
		"description",
		"categoryId",
		"toAccountId",
		"tags",
		"place",
		"travelCurrency",
		"deletedAt",
	],
	budgets: ["currency", "deletedAt"],
	goldItems: ["purchaseDate", "purchasePrice", "notes", "deletedAt"],
	// The nisab fields are legacy: dropped from the screen, kept on the record so a
	// calculation saved before the change still round-trips through sync untouched.
	zakatCalculations: [
		"nisabStandard",
		"silverPricePerGram",
		"goldPricesByPurity",
		"basis",
		"ratePercent",
		"nisabThreshold",
		"isLiable",
		"monthlyBalances",
		"deletedAt",
	],
	zakatPayments: ["calculationId", "date", "recipient", "notes", "deletedAt"],
	// Report inputs only. No computed report output is ever persisted or synced.
	reportAccountTags: ["isRemittanceSource", "deletedAt"],
	reportProjects: ["note", "sortOrder", "deletedAt"],
	reportTransactionTags: ["projectId", "deletedAt"],
	reportManualEntries: ["date", "note", "fiscalYearKey", "deletedAt"],
	reportMonthlySalaryRows: [
		"company",
		"salaryPkr",
		"salaryUsd",
		"taxablePkr",
		"providentFundRefund",
		"deletedAt",
	],
	// Only inputs are stored: the anchor, the owner's typed carry-forward, and provenance.
	// Months and the automatic carry-forward are always recomputed.
	zakatYears: [
		"pastRemainingOverride",
		"pastRemainingSource",
		// The accounts chosen for the year and whether closed ones count towards it. An
		// emptied selection has to travel as an explicit null, or the other device reads
		// the absence as "unchanged" and keeps counting accounts the owner dropped.
		"selectedAccountIds",
		"showArchivedAccounts",
		"deletedAt",
	],
	// The prices are always written; the grams snapshot and price date are only present
	// when the owner pinned them, so clearing either must merge as null.
	zakatGoldYears: ["gramsByPurity", "priceDate", "deletedAt"],
	// A piece's note is the only field that can be emptied, and a sold piece has to
	// travel as an explicit tombstone — absence would read as "unchanged" and leave the
	// gold on the other device's books. A sale year clears the same way: "not sold after
	// all" has to reach the other device as a null, or it keeps the piece off its books.
	zakatGoldYearItems: ["notes", "soldInIslamicYear", "deletedAt"],
} as const satisfies OptionalSyncFieldsByTable;

// sourceId is optional for legacy/manual records, but it is not null-written:
// clearing it during a merge could erase the external identity needed for safe re-imports.
// recurrenceId travels the same way: it is the only thing tying a repeated transaction to
// its siblings, so a merge that dropped it would silently break the series apart.
const NON_CLEARING_OPTIONAL_SYNC_FIELDS = {
	accounts: ["sourceId"],
	categories: ["sourceId"],
	transactions: ["sourceId", "recurrenceId"],
	budgets: ["sourceId"],
	goldItems: [],
	zakatCalculations: [],
	zakatPayments: [],
	// Report tables carry no sourceId — they are created in-app, never imported.
	reportAccountTags: [],
	reportProjects: [],
	reportTransactionTags: [],
	reportManualEntries: [],
	reportMonthlySalaryRows: [],
	zakatYears: [],
	zakatGoldYears: [],
	// Like sourceId: the inventory row a piece was seeded from is provenance, and
	// clearing it during a merge would cut a piece loose from where it came from.
	zakatGoldYearItems: ["sourceGoldItemId"],
} as const satisfies NonClearingOptionalSyncFieldsByTable;

const LOCAL_ONLY_SYNC_FIELDS = new Set(["pendingSync", "syncedAt"]);
/**
 * Fields that only ever exist on this device: a dirty flag and the server stamp.
 * Neither belongs in a Firestore document nor in a portable backup file.
 */
export const LOCAL_ONLY_RECORD_FIELDS: readonly string[] = [...LOCAL_ONLY_SYNC_FIELDS];
// Legacy backfill only: pre-v10 zakat documents were written without a currency and
// must default to PKR on pull. Report tables never had that legacy shape, so they are
// deliberately excluded — reportManualEntries.currency is always user-supplied.
const ZAKAT_SYNC_TABLES = new Set<SyncableTable>([
	"goldItems",
	"zakatCalculations",
	"zakatPayments",
]);

function getLocalSyncTable(tableName: SyncableTable): Table<SyncableRecord> {
	return localDb[tableName] as unknown as Table<SyncableRecord>;
}

/**
 * The Dexie table behind a syncable name, typed loosely enough for bulk merges.
 * Shared so a restore writes through exactly the same mapping a pull does.
 */
export function getSyncableLocalTable(
	tableName: SyncableTable
): Table<LastWriteWinsRecord & SyncDirtyFields & { id: string }> {
	return localDb[tableName] as unknown as Table<
		LastWriteWinsRecord & SyncDirtyFields & { id: string }
	>;
}

function toFirestoreSyncRecord(
	tableName: SyncableTable,
	record: SyncableRecord,
	options: { includeSyncedAt?: boolean } = {}
): Record<string, unknown> {
	const clean = Object.fromEntries(
		Object.entries(record).filter(
			([key, value]) => value !== undefined && !LOCAL_ONLY_SYNC_FIELDS.has(key)
		)
	);

	for (const field of OPTIONAL_SYNC_FIELDS[tableName]) {
		if ((record as unknown as Record<string, unknown>)[field] === undefined) {
			clean[field] = null;
		}
	}

	if (options.includeSyncedAt ?? true) {
		clean.syncedAt = serverTimestamp();
	}

	return clean;
}

function fromFirestoreSyncRecord<T extends SyncableRecord>(
	tableName: SyncableTable,
	record: T,
	fallbackId?: string
): T {
	const clean = { ...record } as Record<string, unknown>;
	if (typeof clean.id !== "string" && fallbackId) {
		clean.id = fallbackId;
	}
	delete clean.pendingSync;
	delete clean.syncedAt;

	for (const field of OPTIONAL_SYNC_FIELDS[tableName]) {
		if (clean[field] === null || clean[field] === undefined) {
			delete clean[field];
		}
	}
	for (const field of NON_CLEARING_OPTIONAL_SYNC_FIELDS[tableName]) {
		if (clean[field] === null || clean[field] === undefined) {
			delete clean[field];
		}
	}
	if (ZAKAT_SYNC_TABLES.has(tableName) && !clean.currency) {
		clean.currency = LEGACY_ZAKAT_CURRENCY;
	}

	return clean as T;
}

function getSyncedAtMillis(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "object") {
		const maybeTimestamp = value as {
			toMillis?: () => number;
			seconds?: number;
			nanoseconds?: number;
		};
		if (typeof maybeTimestamp.toMillis === "function") {
			const millis = maybeTimestamp.toMillis();
			return Number.isFinite(millis) ? millis : null;
		}
		if (typeof maybeTimestamp.seconds === "number") {
			return (
				maybeTimestamp.seconds * 1000 + Math.floor((maybeTimestamp.nanoseconds ?? 0) / 1_000_000)
			);
		}
	}
	return null;
}

function normalizeSyncError(
	scope: SyncScope,
	phase: SyncErrorDetail["phase"],
	error: unknown
): SyncErrorDetail {
	const code = getFirebaseErrorCode(error);
	const quotaExceeded = isQuotaError(error);
	const message = quotaExceeded
		? FIRESTORE_DAILY_QUOTA_EXCEEDED_MESSAGE
		: code === "permission-denied"
			? "Sync failed: permission denied. Check your Firestore security rules."
			: error instanceof Error
				? error.message
				: `Sync failed while ${phase}.`;

	return {
		scope,
		phase,
		code,
		message,
		quotaExceeded,
	};
}

function recordsMatchForPendingClear(
	tableName: SyncableTable,
	current: SyncableRecord,
	pushed: SyncableRecord
): boolean {
	return (
		JSON.stringify(toFirestoreSyncRecord(tableName, current, { includeSyncedAt: false })) ===
		JSON.stringify(toFirestoreSyncRecord(tableName, pushed, { includeSyncedAt: false }))
	);
}

async function putLocalRecord(tableName: SyncableTable, record: SyncableRecord): Promise<void> {
	const localRecord = { ...record, pendingSync: false };
	await withoutSyncDirtyTracking(async () => {
		switch (tableName) {
			case "accounts":
				await localDb.accounts.put(localRecord as Account);
				break;
			case "categories":
				await localDb.categories.put(localRecord as Category);
				break;
			case "transactions":
				await localDb.transactions.put(localRecord as Transaction);
				break;
			case "budgets":
				await localDb.budgets.put(localRecord as Budget);
				break;
			case "goldItems":
				await localDb.goldItems.put(localRecord as GoldItem);
				break;
			case "zakatCalculations":
				await localDb.zakatCalculations.put(localRecord as ZakatCalculation);
				break;
			case "zakatPayments":
				await localDb.zakatPayments.put(localRecord as ZakatPayment);
				break;
			case "reportAccountTags":
				await localDb.reportAccountTags.put(localRecord as ReportAccountTag);
				break;
			case "reportProjects":
				await localDb.reportProjects.put(localRecord as ReportProject);
				break;
			case "reportTransactionTags":
				await localDb.reportTransactionTags.put(localRecord as ReportTransactionTag);
				break;
			case "reportManualEntries":
				await localDb.reportManualEntries.put(localRecord as ReportManualEntry);
				break;
			case "reportMonthlySalaryRows":
				await localDb.reportMonthlySalaryRows.put(localRecord as ReportMonthlySalaryRow);
				break;
			case "zakatYears":
				await localDb.zakatYears.put(localRecord as ZakatYearOverride);
				break;
			case "zakatGoldYears":
				await localDb.zakatGoldYears.put(localRecord as ZakatGoldYear);
				break;
			case "zakatGoldYearItems":
				await localDb.zakatGoldYearItems.put(localRecord as ZakatGoldYearItem);
				break;
		}
	});
}

async function clearPendingForPushedRecords(
	tableName: SyncableTable,
	records: SyncableRecord[]
): Promise<void> {
	if (records.length === 0) return;
	const pushedById = new Map(records.map((record) => [record.id, record]));

	await withoutSyncDirtyTracking(async () => {
		await getLocalSyncTable(tableName)
			.where("id")
			.anyOf(records.map((record) => record.id))
			.modify((current: SyncableRecord) => {
				const pushed = pushedById.get(current.id);
				if (!pushed) return;
				if (recordsMatchForPendingClear(tableName, current, pushed)) {
					current.pendingSync = false;
				}
			});
	});
}

async function markLocalRecordPending(tableName: SyncableTable, id: string): Promise<void> {
	await getLocalSyncTable(tableName).update(id, { pendingSync: true } as Partial<SyncableRecord>);
}

function readManifestNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseSyncManifest(data: unknown): SyncManifestState | null {
	if (typeof data !== "object" || data === null) return null;
	const tables = (data as { tables?: unknown }).tables;
	if (typeof tables !== "object" || tables === null) return null;

	const manifest: SyncManifestState = {};
	for (const table of CORE_SYNC_TABLES) {
		const rawTable = (tables as Record<string, unknown>)[table];
		if (typeof rawTable !== "object" || rawTable === null) continue;

		const count = readManifestNumber((rawTable as { count?: unknown }).count);
		if (count === null) continue;

		manifest[table] = {
			count,
			revision: readManifestNumber((rawTable as { revision?: unknown }).revision) ?? 0,
		};
	}

	return manifest;
}

async function readSyncManifest(
	userId: string,
	firestore: Firestore
): Promise<SyncManifestState | null> {
	try {
		const manifestSnap = await withFirestoreTimeout(
			getDoc(getSyncManifestRef(firestore, userId)),
			"reading sync manifest"
		);
		return manifestSnap.exists() ? parseSyncManifest(manifestSnap.data()) : null;
	} catch {
		return null;
	}
}

async function getRemoteTableCounts(
	userId: string,
	firestore: Firestore,
	tableNames: SyncableTable[]
): Promise<Partial<Record<SyncableTable, number>> | null> {
	try {
		const entries = await Promise.all(
			tableNames.map(async (table) => {
				const snap = await withFirestoreTimeout(
					getCountFromServer(collection(firestore, `users/${userId}/${table}`)),
					`counting ${table}`
				);
				return [table, snap.data().count] as const;
			})
		);

		return Object.fromEntries(entries);
	} catch {
		return null;
	}
}

async function refreshSyncManifestCounts(
	userId: string,
	firestore: Firestore,
	tableNames: SyncableTable[],
	options: { allowDecrease?: boolean; bumpRevision?: boolean } = {}
): Promise<SyncManifestState | null> {
	const uniqueTables = Array.from(new Set(tableNames));
	if (uniqueTables.length === 0) return readSyncManifest(userId, firestore);

	const remoteCounts = await getRemoteTableCounts(userId, firestore, uniqueTables);
	if (!remoteCounts) return readSyncManifest(userId, firestore);

	try {
		return await withFirestoreTimeout(
			runTransaction(firestore, async (transaction) => {
				const manifestRef = getSyncManifestRef(firestore, userId);
				const currentSnap = await transaction.get(manifestRef);
				const current = currentSnap.exists() ? (parseSyncManifest(currentSnap.data()) ?? {}) : {};
				const next: SyncManifestState = { ...current };
				const tablePatch: Record<string, unknown> = {};

				for (const table of uniqueTables) {
					const exactRemoteCount = remoteCounts[table];
					if (typeof exactRemoteCount !== "number") continue;

					const currentTable = current[table];
					const nextCount = options.allowDecrease
						? exactRemoteCount
						: Math.max(exactRemoteCount, currentTable?.count ?? exactRemoteCount);
					const countChanged = currentTable?.count !== nextCount;
					const nextRevision =
						(currentTable?.revision ?? 0) + (countChanged || options.bumpRevision ? 1 : 0);

					next[table] = { count: nextCount, revision: nextRevision };
					tablePatch[table] = {
						count: nextCount,
						revision: nextRevision,
						updatedAt: serverTimestamp(),
					};
				}

				transaction.set(
					manifestRef,
					{
						schemaVersion: 1,
						tables: tablePatch,
						updatedAt: serverTimestamp(),
					},
					{ merge: true }
				);

				return next;
			}),
			"updating sync manifest"
		);
	} catch {
		return readSyncManifest(userId, firestore);
	}
}

async function getSyncManifestMismatches(
	userId: string,
	manifest: SyncManifestState | null
): Promise<SyncManifestMismatch[]> {
	if (!manifest) return [];

	const mismatches: SyncManifestMismatch[] = [];
	for (const table of CORE_SYNC_TABLES) {
		const manifestTable = manifest[table];
		if (!manifestTable) continue;

		const local = await getLocalSyncTable(table).where("userId").equals(userId).count();
		if (local !== manifestTable.count) {
			mismatches.push({
				table,
				local,
				remote: manifestTable.count,
				revision: manifestTable.revision,
			});
		}
	}

	return mismatches;
}

function syncManifestMismatchError(mismatch: SyncManifestMismatch): SyncErrorDetail {
	return {
		scope: mismatch.table,
		phase: "pull",
		message: `Sync incomplete: Firebase manifest reports ${mismatch.remote} ${mismatch.table} records, but this device has ${mismatch.local} even after automatic reconciliation. Another device may still be uploading; the next sync will check again.`,
		quotaExceeded: false,
	};
}

async function applyRemoteRecord(
	tableName: SyncableTable,
	docSnap: QueryDocumentSnapshot<unknown, DocumentData>,
	options: { invalidateAnalytics?: () => Promise<void> } = {}
): Promise<RemoteApplyResult> {
	const table = getLocalSyncTable(tableName);
	const rawRemote = docSnap.data() as SyncableRecord & { syncedAt?: unknown };
	const remote = fromFirestoreSyncRecord(tableName, rawRemote, docSnap.id);
	const local = (await table.get(remote.id)) as SyncableRecord | undefined;

	if (incomingRecordWins(local, remote)) {
		await options.invalidateAnalytics?.();
		await putLocalRecord(tableName, remote);
		return {
			appliedLocally: true,
			pulled: true,
			markedPending: false,
			needsStamp: getSyncedAtMillis(rawRemote.syncedAt) === null,
		};
	}

	if (local && local.updatedAt > remote.updatedAt) {
		if (local.pendingSync !== true) {
			await markLocalRecordPending(tableName, local.id);
			return {
				appliedLocally: false,
				pulled: false,
				markedPending: true,
				needsStamp: getSyncedAtMillis(rawRemote.syncedAt) === null,
			};
		}
		return {
			appliedLocally: false,
			pulled: false,
			markedPending: false,
			needsStamp: getSyncedAtMillis(rawRemote.syncedAt) === null,
		};
	}

	return {
		appliedLocally: true,
		pulled: false,
		markedPending: false,
		needsStamp: getSyncedAtMillis(rawRemote.syncedAt) === null,
	};
}

export async function syncAll(
	userId: string,
	onProgress?: SyncProgressCallback
): Promise<SyncResult> {
	let firestore: Firestore | null;
	try {
		firestore = await withFirestoreTimeout(getFirestoreForUser(userId), "opening Firebase");
	} catch (error) {
		return {
			synced: false,
			status: "failed",
			reason: "sync-failed",
			errors: [normalizeSyncError("firebase", "opening", error)],
			totalPushed: 0,
			totalPulled: 0,
		};
	}
	if (!firestore) {
		return {
			synced: false,
			status: "no-config",
			reason: "no-config",
			errors: [],
			totalPushed: 0,
			totalPulled: 0,
		};
	}

	const tables: Partial<Record<SyncableTable, SyncTableResult>> = {};
	const errors: SyncErrorDetail[] = [];
	let totalPushed = 0;
	let totalPulled = 0;
	let pulledCoreChanges = false;
	let completedScopes = 0;
	let stoppedForQuota = false;
	const pushedTables = new Set<SyncableTable>();
	const initialManifest = await readSyncManifest(userId, firestore);

	for (const table of CORE_SYNC_TABLES) {
		let tablePushed = 0;
		let tablePulled = 0;
		const emitProgress = (pushed: number, pulled: number) => {
			totalPushed += pushed - tablePushed;
			totalPulled += pulled - tablePulled;
			tablePushed = pushed;
			tablePulled = pulled;
			onProgress?.({ table, pushed, pulled, totalPushed, totalPulled });
		};

		try {
			const result = await syncCollection(userId, table, firestore, emitProgress);
			tables[table] = result;
			completedScopes++;
			if (result.pushed > 0) pushedTables.add(table);
			if (result.pulled > 0) pulledCoreChanges = true;
			emitProgress(result.pushed, result.pulled);
		} catch (error) {
			const phase = error instanceof SyncPhaseError ? error.phase : "pull";
			errors.push(normalizeSyncError(table, phase, error));
			onProgress?.({ table, pushed: tablePushed, pulled: tablePulled, totalPushed, totalPulled });
			if (isQuotaError(error) || errors[errors.length - 1]?.quotaExceeded) {
				stoppedForQuota = true;
				break;
			}
		}
	}

	let manifest = initialManifest;
	let manifestMismatches: SyncManifestMismatch[] = [];
	if (!stoppedForQuota) {
		const tablesToRefresh = initialManifest ? Array.from(pushedTables) : [...CORE_SYNC_TABLES];
		const refreshedTables = new Set(tablesToRefresh);
		if (tablesToRefresh.length > 0) {
			manifest =
				(await refreshSyncManifestCounts(userId, firestore, tablesToRefresh, {
					allowDecrease: initialManifest === null,
					bumpRevision: pushedTables.size > 0,
				})) ?? manifest;
		}

		manifestMismatches = await getSyncManifestMismatches(userId, manifest);
		const staleCheckTables = manifestMismatches
			.map((mismatch) => mismatch.table)
			.filter((table) => !refreshedTables.has(table));
		if (staleCheckTables.length > 0) {
			manifest =
				(await refreshSyncManifestCounts(userId, firestore, staleCheckTables, {
					allowDecrease: true,
				})) ?? manifest;
			manifestMismatches = await getSyncManifestMismatches(userId, manifest);
		}
		// Heal count drift automatically instead of asking the owner to run a manual
		// full-collection repair: only the ID ranges whose counts differ are downloaded.
		if (manifestMismatches.length > 0) {
			const reconciledTables: SyncableTable[] = [];
			for (const mismatch of manifestMismatches) {
				try {
					const reconcile = await reconcileTableWithFirestore(userId, mismatch.table, {
						firestore,
					});
					reconciledTables.push(mismatch.table);
					totalPulled += reconcile.pulled;
					totalPushed += reconcile.pushed;
					if (reconcile.pulled > 0) pulledCoreChanges = true;
					const tableResult = tables[mismatch.table];
					if (tableResult) {
						tableResult.pulled += reconcile.pulled;
						tableResult.pushed += reconcile.pushed;
					}
				} catch (error) {
					const syncError = normalizeSyncError(mismatch.table, "pull", error);
					errors.push(syncError);
					if (syncError.quotaExceeded) {
						stoppedForQuota = true;
						break;
					}
				}
			}
			if (reconciledTables.length > 0) {
				manifest = (await readSyncManifest(userId, firestore)) ?? manifest;
				manifestMismatches = await getSyncManifestMismatches(userId, manifest);
			}
		}
		if (manifestMismatches.length > 0) {
			errors.push(...manifestMismatches.map(syncManifestMismatchError));
		}
	}

	// Fixed doc-level sync cost after the core table loops:
	// - settings/prefs: 1 read + up to 1 write
	// - analytics/dashboard: 1 read + up to 1 write
	// - meta/manifest: 1 small read per sync; writes only when bootstrapping,
	//   correcting stale counts, or refreshing tables changed by this sync.
	// No per-field reads/writes are introduced here.
	if (!stoppedForQuota) {
		try {
			await syncSettingsPrefs(userId, firestore);
			completedScopes++;
		} catch (error) {
			const syncError = normalizeSyncError("settings", "settings", error);
			errors.push(syncError);
			stoppedForQuota = syncError.quotaExceeded;
		}

		if (!stoppedForQuota) {
			try {
				await syncDashboardStats(userId, firestore);
				completedScopes++;
			} catch (error) {
				errors.push(normalizeSyncError("dashboard", "dashboard", error));
			}
		}
	}

	if (pulledCoreChanges) {
		try {
			scheduleAnalyticsRecompute(userId);
		} catch (error) {
			console.error("Failed to schedule dashboard analytics recompute after sync:", error);
		}
	}

	const status = errors.length === 0 ? "success" : completedScopes > 0 ? "partial" : "failed";

	return {
		synced: status === "success",
		status,
		reason:
			status === "success" ? undefined : status === "partial" ? "partial-failure" : "sync-failed",
		tables,
		errors,
		totalPushed,
		totalPulled,
		manifestMismatches: manifestMismatches.length > 0 ? manifestMismatches : undefined,
	};
}

class SyncPhaseError extends Error {
	phase: SyncErrorDetail["phase"];
	cause: unknown;

	constructor(phase: SyncErrorDetail["phase"], cause: unknown) {
		super(cause instanceof Error ? cause.message : `Sync failed during ${phase}.`);
		this.name = "SyncPhaseError";
		this.phase = phase;
		this.cause = cause;
		const code = getFirebaseErrorCode(cause);
		if (code) {
			(this as Error & { code?: string }).code = code;
		}
	}
}

async function syncCollection(
	userId: string,
	tableName: SyncableTable,
	firestore: Firestore,
	onProgress?: SyncCollectionProgressCallback
): Promise<SyncTableResult> {
	const table = getLocalSyncTable(tableName);
	let pushed = 0;
	let pulled = 0;
	let migrated = false;

	try {
		const migration = await migrateTableToServerCursor(userId, tableName, firestore);
		migrated = migration.migrated;
		pushed += migration.pushed;
		onProgress?.(pushed, pulled);
	} catch (error) {
		throw new SyncPhaseError("migration", error);
	}

	try {
		const localChanged = await table
			.where("userId")
			.equals(userId)
			.and((r: SyncableRecord) => r.pendingSync === true)
			.toArray();

		pushed += await pushLocalRecords(userId, tableName, firestore, localChanged);
		onProgress?.(pushed, pulled);
	} catch (error) {
		throw new SyncPhaseError("push", error);
	}

	let cursor: number;
	try {
		const result = await pullRemoteRecords(userId, tableName, firestore, (pagePulled) => {
			pulled += pagePulled;
			onProgress?.(pushed, pulled);
		});
		cursor = result.cursor;
	} catch (error) {
		throw new SyncPhaseError("pull", error);
	}

	return { pushed, pulled, migrated, cursor };
}

async function pushLocalRecords(
	userId: string,
	tableName: SyncableTable,
	firestore: Firestore,
	records: SyncableRecord[]
): Promise<number> {
	let pushed = 0;
	for (let i = 0; i < records.length; i += 499) {
		const chunk = records.slice(i, i + 499);
		const batch = writeBatch(firestore);
		chunk.forEach((record: SyncableRecord) => {
			const ref = doc(firestore, `users/${userId}/${tableName}`, record.id);
			const clean = toFirestoreSyncRecord(tableName, record);
			batch.set(ref, clean, { merge: true });
		});
		await withFirestoreTimeout(
			batch.commit(),
			`pushing ${tableName}`,
			FIRESTORE_PAGE_SYNC_TIMEOUT_MS
		);
		await clearPendingForPushedRecords(tableName, chunk);
		pushed += chunk.length;
	}
	return pushed;
}

async function pullRemoteRecords(
	userId: string,
	tableName: SyncableTable,
	firestore: Firestore,
	onPagePulled?: (pulled: number) => void
): Promise<{ pulled: number; cursor: number }> {
	const cursor = await getTableSyncCursor(tableName);

	let pulled = 0;
	let persistedCursor = cursor;
	let durableCursor = cursor;
	let currentSyncedAt: number | null = null;
	let currentSyncedAtApplied = true;
	let cursorBlocked = false;
	let lastDocSnap: QueryDocumentSnapshot<unknown, DocumentData> | null = null;
	let invalidatedAnalytics = false;
	const ensureAnalyticsInvalidated = async () => {
		if (!invalidatedAnalytics) {
			await invalidateAnalyticsCache(userId);
			invalidatedAnalytics = true;
		}
	};
	const finalizeSyncedAtGroup = () => {
		if (currentSyncedAt === null) return;
		if (!cursorBlocked && currentSyncedAtApplied) {
			durableCursor = Math.max(durableCursor, currentSyncedAt);
			return;
		}
		cursorBlocked = true;
	};

	// `syncedAt` is stored as a server Timestamp, and Firestore range filters only match
	// values of the same type: comparing it to a plain number matched nothing, so every
	// incremental pull came back empty and other devices never received edits.
	const cursorTimestamp = Timestamp.fromMillis(cursor);

	while (true) {
		const baseCollection = collection(firestore, `users/${userId}/${tableName}`);
		const remoteQuery: Query<DocumentData, DocumentData> = lastDocSnap
			? query(
					baseCollection,
					where("syncedAt", ">=", cursorTimestamp),
					orderBy("syncedAt"),
					startAfter(lastDocSnap),
					firestoreLimit(FIRESTORE_PULL_PAGE_SIZE)
				)
			: query(
					baseCollection,
					where("syncedAt", ">=", cursorTimestamp),
					orderBy("syncedAt"),
					firestoreLimit(FIRESTORE_PULL_PAGE_SIZE)
				);
		const remoteSnap: Awaited<ReturnType<typeof getDocs>> = await withFirestoreTimeout(
			getDocs(remoteQuery),
			`pulling ${tableName} page`,
			FIRESTORE_PAGE_SYNC_TIMEOUT_MS
		);

		if (remoteSnap.docs.length === 0) {
			finalizeSyncedAtGroup();
			if (durableCursor > persistedCursor) {
				await setTableSyncCursor(tableName, durableCursor);
				persistedCursor = durableCursor;
			}
			break;
		}

		let pagePulled = 0;
		for (const docSnap of remoteSnap.docs) {
			const rawRemote = docSnap.data() as SyncableRecord & { syncedAt?: unknown };
			const remoteSyncedAt = getSyncedAtMillis(rawRemote.syncedAt);
			if (remoteSyncedAt !== null) {
				if (currentSyncedAt === null) {
					currentSyncedAt = remoteSyncedAt;
					currentSyncedAtApplied = true;
				} else if (remoteSyncedAt > currentSyncedAt) {
					finalizeSyncedAtGroup();
					currentSyncedAt = remoteSyncedAt;
					currentSyncedAtApplied = true;
				}
			}

			const result = await applyRemoteRecord(tableName, docSnap, {
				invalidateAnalytics: ensureAnalyticsInvalidated,
			});
			if (result.pulled) {
				pagePulled++;
			}
			if (remoteSyncedAt === null) {
				cursorBlocked = true;
			}
			if (remoteSyncedAt === null || !result.appliedLocally) {
				currentSyncedAtApplied = false;
			}
		}

		pulled += pagePulled;
		lastDocSnap = remoteSnap.docs[remoteSnap.docs.length - 1] ?? null;

		if (remoteSnap.docs.length < FIRESTORE_PULL_PAGE_SIZE) {
			finalizeSyncedAtGroup();
		}
		if (durableCursor > persistedCursor) {
			await setTableSyncCursor(tableName, durableCursor);
			persistedCursor = durableCursor;
		}
		onPagePulled?.(pagePulled);

		if (remoteSnap.docs.length < FIRESTORE_PULL_PAGE_SIZE) break;
	}

	return { pulled, cursor: persistedCursor };
}

async function migrateTableToServerCursor(
	userId: string,
	tableName: SyncableTable,
	firestore: Firestore
): Promise<{ migrated: boolean; pushed: number }> {
	const migrationKey = getPerTableMigrationKey(tableName);
	const migrationDone = await localDb.syncMeta.get(migrationKey);
	if (migrationDone) return { migrated: false, pushed: 0 };

	const table = getLocalSyncTable(tableName);
	const remoteSnap = await withFirestoreTimeout(
		getDocs(collection(firestore, `users/${userId}/${tableName}`)),
		`backfilling ${tableName}`,
		FIRESTORE_BULK_SYNC_TIMEOUT_MS
	);
	const remoteIds = new Set<string>();
	const fullPushes: SyncableRecord[] = [];
	const stampOnlyIds: string[] = [];

	for (const docSnap of remoteSnap.docs) {
		const rawRemote = docSnap.data() as SyncableRecord & { syncedAt?: unknown };
		const remote = fromFirestoreSyncRecord(tableName, rawRemote, docSnap.id);
		remoteIds.add(remote.id);

		const local = (await table.get(remote.id)) as SyncableRecord | undefined;
		if (!local) {
			await putLocalRecord(tableName, remote);
			if (getSyncedAtMillis(rawRemote.syncedAt) === null) {
				stampOnlyIds.push(remote.id);
			}
			continue;
		}

		if (remote.updatedAt > local.updatedAt) {
			await putLocalRecord(tableName, remote);
			if (getSyncedAtMillis(rawRemote.syncedAt) === null) {
				stampOnlyIds.push(remote.id);
			}
			continue;
		}

		if (local.updatedAt > remote.updatedAt) {
			fullPushes.push(local);
		} else if (getSyncedAtMillis(rawRemote.syncedAt) === null) {
			stampOnlyIds.push(remote.id);
		}
	}

	const localOnly = (await table
		.where("userId")
		.equals(userId)
		.and((record: SyncableRecord) => !remoteIds.has(record.id))
		.toArray()) as SyncableRecord[];
	fullPushes.push(...localOnly);

	const fullPushCount = await pushLocalRecords(userId, tableName, firestore, fullPushes);
	const stampOnlyCount = await stampRemoteRecords(userId, tableName, firestore, stampOnlyIds);

	await localDb.syncMeta.bulkPut([
		{ id: migrationKey, timestamp: 1 },
		{ id: getPerTableSyncKey(tableName), timestamp: 0 },
	]);

	return { migrated: true, pushed: fullPushCount + stampOnlyCount };
}

async function stampRemoteRecords(
	userId: string,
	tableName: SyncableTable,
	firestore: Firestore,
	ids: string[]
): Promise<number> {
	let stamped = 0;
	for (let i = 0; i < ids.length; i += 499) {
		const chunk = ids.slice(i, i + 499);
		const batch = writeBatch(firestore);
		chunk.forEach((id) => {
			const ref = doc(firestore, `users/${userId}/${tableName}`, id);
			batch.set(ref, { syncedAt: serverTimestamp() }, { merge: true });
		});
		await withFirestoreTimeout(batch.commit(), `stamping ${tableName}`);
		stamped += chunk.length;
	}
	return stamped;
}

export async function repairSyncFromFirestore(
	userId: string,
	tableNames: SyncableTable[] = [...CORE_SYNC_TABLES],
	onProgress?: (result: SyncRepairTableResult) => void
): Promise<SyncRepairResult> {
	const firestore = await withFirestoreTimeout(getFirestoreForUser(userId), "opening Firebase");
	if (!firestore) throw new Error("Firebase not configured.");

	const results: SyncRepairTableResult[] = [];
	let invalidatedAnalytics = false;
	const ensureAnalyticsInvalidated = async () => {
		if (!invalidatedAnalytics) {
			await invalidateAnalyticsCache(userId);
			invalidatedAnalytics = true;
		}
	};

	for (const tableName of tableNames) {
		const remoteSnap = await withFirestoreTimeout(
			getDocs(collection(firestore, `users/${userId}/${tableName}`)),
			`repair-scanning ${tableName}`,
			FIRESTORE_BULK_SYNC_TIMEOUT_MS
		);
		const stampOnlyIds: string[] = [];
		let pulled = 0;
		let markedPending = 0;

		for (const docSnap of remoteSnap.docs) {
			const result = await applyRemoteRecord(tableName, docSnap, {
				invalidateAnalytics: ensureAnalyticsInvalidated,
			});
			if (result.pulled) pulled++;
			if (result.markedPending) markedPending++;
			if (result.needsStamp) stampOnlyIds.push(docSnap.id);
		}

		const stamped = await stampRemoteRecords(userId, tableName, firestore, stampOnlyIds);
		const tableResult: SyncRepairTableResult = {
			table: tableName,
			remoteScanned: remoteSnap.docs.length,
			pulled,
			stamped,
			markedPending,
		};
		results.push(tableResult);
		onProgress?.(tableResult);
	}

	await refreshSyncManifestCounts(userId, firestore, tableNames, { allowDecrease: true });

	return {
		tables: results,
		totalRemoteScanned: results.reduce((sum, result) => sum + result.remoteScanned, 0),
		totalPulled: results.reduce((sum, result) => sum + result.pulled, 0),
		totalStamped: results.reduce((sum, result) => sum + result.stamped, 0),
		totalMarkedPending: results.reduce((sum, result) => sum + result.markedPending, 0),
	};
}

/**
 * Below this many Firebase documents a mismatched ID range is downloaded outright:
 * one page of reads costs less than more rounds of count queries would.
 */
export const RECONCILE_LEAF_SIZE = FIRESTORE_PULL_PAGE_SIZE;

/** A half-open document-ID range `[lo, hi)`; `hi: null` means unbounded. */
type IdRange = { lo: string; hi: string | null };

export interface SyncReconcileResult {
	table: SyncableTable;
	/** Exact Firebase total before reconciling. */
	remoteTotal: number;
	/** Local total before reconciling. */
	localTotal: number;
	/** Count aggregation queries issued (each costs 1 read per 1,000 matched documents). */
	countQueries: number;
	/** Documents actually downloaded from the ranges that differed. */
	remoteScanned: number;
	pulled: number;
	stamped: number;
	/** Local rows Firebase lacked or held an older copy of, uploaded by this reconcile. */
	pushed: number;
}

function idRangeConstraints(range: IdRange): QueryConstraint[] {
	const constraints: QueryConstraint[] = [];
	if (range.lo !== "") constraints.push(where(documentId(), ">=", range.lo));
	if (range.hi !== null) constraints.push(where(documentId(), "<", range.hi));
	return constraints;
}

function localIdRange(userId: string, tableName: SyncableTable, range: IdRange) {
	return getLocalSyncTable(tableName)
		.where("[userId+id]")
		.between([userId, range.lo], [userId, range.hi ?? Dexie.maxKey], true, false);
}

/**
 * Brings one table's local copy level with Firebase without reading the whole
 * collection. Matching totals for an ID range are taken as "in sync"; a range that
 * differs is split at the local median ID and only the half whose counts disagree is
 * explored further, until a range is small enough to download. A handful of missing
 * rows in a ten-million-row table therefore costs roughly two count passes (~20k
 * reads) plus one small page, instead of ten million document reads.
 *
 * Changed-but-not-missing rows are not this function's job: the incremental
 * `syncedAt` pull already carries every edit. This only heals count drift.
 */
export async function reconcileTableWithFirestore(
	userId: string,
	tableName: SyncableTable,
	options: { firestore?: Firestore } = {}
): Promise<SyncReconcileResult> {
	const firestore =
		options.firestore ??
		(await withFirestoreTimeout(getFirestoreForUser(userId), "opening Firebase"));
	if (!firestore) throw new Error("Firebase not configured.");

	const baseCollection = collection(firestore, `users/${userId}/${tableName}`);
	const result: SyncReconcileResult = {
		table: tableName,
		remoteTotal: 0,
		localTotal: 0,
		countQueries: 0,
		remoteScanned: 0,
		pulled: 0,
		stamped: 0,
		pushed: 0,
	};
	let invalidatedAnalytics = false;
	const ensureAnalyticsInvalidated = async () => {
		if (!invalidatedAnalytics) {
			await invalidateAnalyticsCache(userId);
			invalidatedAnalytics = true;
		}
	};
	const stampOnlyIds: string[] = [];

	const countRemote = async (range: IdRange): Promise<number> => {
		result.countQueries++;
		const snap = await withFirestoreTimeout(
			getCountFromServer(query(baseCollection, ...idRangeConstraints(range))),
			`counting ${tableName}`,
			FIRESTORE_PAGE_SYNC_TIMEOUT_MS
		);
		return snap.data().count;
	};

	const downloadRange = async (range: IdRange): Promise<void> => {
		const remoteIds = new Set<string>();
		let lastDocSnap: QueryDocumentSnapshot<unknown, DocumentData> | null = null;

		while (true) {
			const constraints = [
				...idRangeConstraints(range),
				orderBy(documentId()),
				...(lastDocSnap ? [startAfter(lastDocSnap)] : []),
				firestoreLimit(FIRESTORE_PULL_PAGE_SIZE),
			];
			const snap: Awaited<ReturnType<typeof getDocs>> = await withFirestoreTimeout(
				getDocs(query(baseCollection, ...constraints)),
				`reconciling ${tableName}`,
				FIRESTORE_PAGE_SYNC_TIMEOUT_MS
			);
			result.remoteScanned += snap.docs.length;

			for (const docSnap of snap.docs) {
				remoteIds.add(docSnap.id);
				const applied = await applyRemoteRecord(tableName, docSnap, {
					invalidateAnalytics: ensureAnalyticsInvalidated,
				});
				if (applied.pulled) result.pulled++;
				if (applied.needsStamp) stampOnlyIds.push(docSnap.id);
			}

			lastDocSnap = snap.docs[snap.docs.length - 1] ?? null;
			if (snap.docs.length < FIRESTORE_PULL_PAGE_SIZE) break;
		}

		// Rows this device holds that Firebase never received go back up.
		const localOnlyIds = (await localIdRange(userId, tableName, range).primaryKeys()).filter(
			(id) => !remoteIds.has(String(id))
		);
		if (localOnlyIds.length > 0) {
			await getLocalSyncTable(tableName)
				.where("id")
				.anyOf(localOnlyIds)
				.modify({ pendingSync: true } as Partial<SyncableRecord>);
		}
	};

	const reconcileRange = async (range: IdRange, remoteCount: number): Promise<void> => {
		const localCount = await localIdRange(userId, tableName, range).count();
		if (localCount === remoteCount) return;

		if (remoteCount <= RECONCILE_LEAF_SIZE || localCount < 2) {
			await downloadRange(range);
			return;
		}

		// Splitting at the local median keeps both halves populated, so every step
		// strictly shrinks the range. Only the left half needs a count query; the
		// right half's Firebase total is whatever the parent had left over.
		const median = (await localIdRange(userId, tableName, range)
			.offset(Math.floor(localCount / 2))
			.first()) as SyncableRecord | undefined;
		if (!median || median.id <= range.lo) {
			await downloadRange(range);
			return;
		}

		const left: IdRange = { lo: range.lo, hi: median.id };
		const right: IdRange = { lo: median.id, hi: range.hi };
		const leftRemote = await countRemote(left);
		await reconcileRange(left, leftRemote);
		await reconcileRange(right, Math.max(0, remoteCount - leftRemote));
	};

	const fullRange: IdRange = { lo: "", hi: null };
	result.remoteTotal = await countRemote(fullRange);
	result.localTotal = await localIdRange(userId, tableName, fullRange).count();
	await reconcileRange(fullRange, result.remoteTotal);

	result.stamped = await stampRemoteRecords(userId, tableName, firestore, stampOnlyIds);

	const pending = await getLocalSyncTable(tableName)
		.where("userId")
		.equals(userId)
		.and((record: SyncableRecord) => record.pendingSync === true)
		.toArray();
	result.pushed = await pushLocalRecords(userId, tableName, firestore, pending);

	await refreshSyncManifestCounts(userId, firestore, [tableName], { allowDecrease: true });
	if (result.pulled > 0) {
		try {
			scheduleAnalyticsRecompute(userId);
		} catch (error) {
			console.error("Failed to schedule analytics recompute after reconcile:", error);
		}
	}

	return result;
}

/** Fields synced to Firestore settings/prefs document. biometricCredentialId is intentionally excluded. */
const SYNCED_PREFS_FIELDS = [
	"pinHash",
	"appLockEnabled",
	"biometricEnabled",
	"currency",
	"enabledCurrencies",
	"fiscalYearStartMonth",
] as const;

/**
 * Push/pull the settings/prefs Firestore document.
 * Path: /users/{userId}/settings/prefs
 * Conflict resolution: last-write-wins on prefs.updatedAt
 */
async function syncSettingsPrefs(userId: string, firestore: Firestore): Promise<void> {
	const localConfig = await localDb.dbConfig.get(userId);
	if (!localConfig) return;

	const prefsRef = doc(firestore, `users/${userId}/settings`, "prefs");

	// On a fresh device prefsUpdatedAt is undefined — default to 0 so Firebase always wins.
	const localUpdatedAt =
		((localConfig as unknown as Record<string, unknown>).prefsUpdatedAt as number | undefined) ?? 0;

	const remoteSnap = await withFirestoreTimeout(getDoc(prefsRef), "pulling settings");

	if (remoteSnap.exists()) {
		const remote = remoteSnap.data() as Record<string, unknown>;
		const remoteUpdatedAt = (remote.updatedAt as number | undefined) ?? 0;

		if (remoteUpdatedAt > localUpdatedAt) {
			// Pull remote → local
			const patch: Partial<typeof localConfig> = {};
			for (const field of SYNCED_PREFS_FIELDS) {
				if (remote[field] !== undefined) {
					(patch as Record<string, unknown>)[field] = remote[field];
				}
			}
			if (Object.keys(patch).length > 0) {
				await localDb.dbConfig.update(userId, patch);
			}
			return;
		}
	}

	// Push local → remote
	const prefs: Record<string, unknown> = { updatedAt: localUpdatedAt };
	for (const field of SYNCED_PREFS_FIELDS) {
		const val = (localConfig as unknown as Record<string, unknown>)[field];
		if (val !== undefined) prefs[field] = val;
	}
	await withFirestoreTimeout(setDoc(prefsRef, prefs, { merge: true }), "pushing settings");
}

async function syncDashboardStats(userId: string, firestore: Firestore): Promise<void> {
	const analyticsRef = doc(firestore, `users/${userId}/analytics`, "dashboard");
	const local = await localDb.dashboardStats.get(userId);

	// Dashboard analytics are DERIVED from accounts, categories and transactions, which
	// already sync as source data. Pulling the remote copy let one device's stale snapshot
	// overwrite another's freshly computed figures, and because a cleared cache reports
	// updatedAt = 0 the stale remote copy always won - so wrong balances kept coming back
	// on every device and could not be cleared locally. Recompute from local source data
	// instead, and only ever publish what this device computed.
	if (!local) {
		scheduleAnalyticsRecompute(userId);
		return;
	}

	// Never publish a snapshot that is known to be mid-recompute or failed; it
	// would hand other devices the same stale figures this guard exists to prevent.
	if (local.cacheStatus === "recomputing" || local.cacheStatus === "failed") {
		scheduleAnalyticsRecompute(userId);
		return;
	}

	await withFirestoreTimeout(
		setDoc(analyticsRef, sanitizeDashboardStats(local)),
		"pushing dashboard analytics"
	);
}

export interface SyncBackupTableCount {
	table: SyncableTable;
	local: number;
	localActive: number;
	localDeleted: number;
	remote: number;
	pending: number;
}

export type SyncBackupCurrencyTable = Extract<
	SyncableTable,
	"accounts" | "categories" | "transactions" | "budgets"
>;

export type SyncBackupCurrencyBucketKind = "currency" | "untagged" | "unknown";

export interface SyncBackupCurrencyTableCount {
	table: SyncBackupCurrencyTable;
	local: number;
	pending: number;
}

export interface SyncBackupCurrencyCount {
	key: string;
	label: string;
	currency?: string;
	kind: SyncBackupCurrencyBucketKind;
	local: number;
	pending: number;
	tables: SyncBackupCurrencyTableCount[];
}

export interface SyncBackupCounts {
	tables: SyncBackupTableCount[];
	currencyBreakdown: SyncBackupCurrencyCount[];
	totalLocal: number;
	totalRemote: number;
	totalPending: number;
}

const BACKUP_CURRENCY_TABLES = [
	"accounts",
	"categories",
	"transactions",
	"budgets",
] as const satisfies readonly SyncBackupCurrencyTable[];
const UNTAGGED_CURRENCY_BUCKET_KEY = "__untagged";
const UNKNOWN_CURRENCY_BUCKET_KEY = "__unknown";

type CurrencyBucketDescriptor = {
	key: string;
	label: string;
	currency?: string;
	kind: SyncBackupCurrencyBucketKind;
};

type MutableCurrencyBucket = CurrencyBucketDescriptor & {
	local: number;
	pending: number;
	tables: Record<SyncBackupCurrencyTable, { local: number; pending: number }>;
};

function createEmptyCurrencyTableCounts(): Record<
	SyncBackupCurrencyTable,
	{ local: number; pending: number }
> {
	return {
		accounts: { local: 0, pending: 0 },
		categories: { local: 0, pending: 0 },
		transactions: { local: 0, pending: 0 },
		budgets: { local: 0, pending: 0 },
	};
}

function normalizeBackupCurrencyCode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const normalized = value.trim().toUpperCase();
	return normalized ? normalized : null;
}

function hasPendingSync(record: unknown): boolean {
	return (record as SyncDirtyFields).pendingSync === true;
}

function getEnabledBackupCurrencies(config: DbConfig | undefined): string[] | null {
	const currencies = new Set<string>();
	const defaultCurrency = normalizeBackupCurrencyCode(config?.currency);
	if (defaultCurrency) currencies.add(defaultCurrency);
	for (const currency of config?.enabledCurrencies ?? []) {
		const normalized = normalizeBackupCurrencyCode(currency);
		if (normalized) currencies.add(normalized);
	}
	return currencies.size > 0 ? Array.from(currencies) : null;
}

function getBackupCurrencyBucket(
	value: unknown,
	enabledCurrencies: Set<string> | null,
	options: { allowUntagged?: boolean } = {}
): CurrencyBucketDescriptor {
	const normalized = normalizeBackupCurrencyCode(value);
	if (!normalized) {
		if (options.allowUntagged) {
			return {
				key: UNTAGGED_CURRENCY_BUCKET_KEY,
				label: "Untagged",
				kind: "untagged",
			};
		}
		return {
			key: UNKNOWN_CURRENCY_BUCKET_KEY,
			label: "Other / Unknown",
			kind: "unknown",
		};
	}

	if (enabledCurrencies && !enabledCurrencies.has(normalized)) {
		return {
			key: UNKNOWN_CURRENCY_BUCKET_KEY,
			label: "Other / Unknown",
			kind: "unknown",
		};
	}

	return {
		key: normalized,
		label: normalized,
		currency: normalized,
		kind: "currency",
	};
}

function getMutableCurrencyBucket(
	buckets: Map<string, MutableCurrencyBucket>,
	descriptor: CurrencyBucketDescriptor
): MutableCurrencyBucket {
	const existing = buckets.get(descriptor.key);
	if (existing) return existing;

	const bucket: MutableCurrencyBucket = {
		...descriptor,
		local: 0,
		pending: 0,
		tables: createEmptyCurrencyTableCounts(),
	};
	buckets.set(descriptor.key, bucket);
	return bucket;
}

function addCurrencyBackupCount(
	buckets: Map<string, MutableCurrencyBucket>,
	descriptor: CurrencyBucketDescriptor,
	table: SyncBackupCurrencyTable,
	counts: { local: number; pending: number }
): void {
	if (counts.local === 0 && counts.pending === 0) return;

	const bucket = getMutableCurrencyBucket(buckets, descriptor);
	bucket.local += counts.local;
	bucket.pending += counts.pending;
	bucket.tables[table].local += counts.local;
	bucket.tables[table].pending += counts.pending;
}

function finalizeCurrencyBackupCounts(
	buckets: Map<string, MutableCurrencyBucket>,
	enabledCurrencyOrder: Map<string, number>
): SyncBackupCurrencyCount[] {
	const kindOrder: Record<SyncBackupCurrencyBucketKind, number> = {
		currency: 0,
		untagged: 1,
		unknown: 2,
	};

	return Array.from(buckets.values())
		.sort((a, b) => {
			const kindDiff = kindOrder[a.kind] - kindOrder[b.kind];
			if (kindDiff !== 0) return kindDiff;
			const aOrder = a.currency
				? (enabledCurrencyOrder.get(a.currency) ?? Number.MAX_SAFE_INTEGER)
				: 0;
			const bOrder = b.currency
				? (enabledCurrencyOrder.get(b.currency) ?? Number.MAX_SAFE_INTEGER)
				: 0;
			if (aOrder !== bOrder) return aOrder - bOrder;
			return a.label.localeCompare(b.label);
		})
		.map((bucket) => ({
			key: bucket.key,
			label: bucket.label,
			currency: bucket.currency,
			kind: bucket.kind,
			local: bucket.local,
			pending: bucket.pending,
			tables: BACKUP_CURRENCY_TABLES.map((table) => ({
				table,
				local: bucket.tables[table].local,
				pending: bucket.tables[table].pending,
			})),
		}));
}

async function getLocalBackupCurrencyBreakdown(
	userId: string,
	enabledCurrencyCodes: string[] | null
): Promise<SyncBackupCurrencyCount[]> {
	const enabledCurrencies = enabledCurrencyCodes ? new Set(enabledCurrencyCodes) : null;
	const enabledCurrencyOrder = new Map(
		(enabledCurrencyCodes ?? []).map((currency, index) => [currency, index])
	);
	const buckets = new Map<string, MutableCurrencyBucket>();

	for (const currency of enabledCurrencyCodes ?? []) {
		getMutableCurrencyBucket(buckets, getBackupCurrencyBucket(currency, enabledCurrencies));
	}

	const [accounts, categories, budgets] = await Promise.all([
		localDb.accounts
			.where("userId")
			.equals(userId)
			.and((account) => !account.deletedAt)
			.toArray(),
		localDb.categories
			.where("userId")
			.equals(userId)
			.and((category) => !category.deletedAt)
			.toArray(),
		localDb.budgets
			.where("userId")
			.equals(userId)
			.and((budget) => !budget.deletedAt)
			.toArray(),
	]);
	const categoriesById = new Map(categories.map((category) => [category.id, category]));

	for (const account of accounts) {
		addCurrencyBackupCount(
			buckets,
			getBackupCurrencyBucket(account.currency, enabledCurrencies),
			"accounts",
			{ local: 1, pending: hasPendingSync(account) ? 1 : 0 }
		);
	}

	for (const category of categories) {
		addCurrencyBackupCount(
			buckets,
			getBackupCurrencyBucket(category.currency, enabledCurrencies, { allowUntagged: true }),
			"categories",
			{ local: 1, pending: hasPendingSync(category) ? 1 : 0 }
		);
	}

	for (const budget of budgets) {
		const category = categoriesById.get(budget.categoryId);
		const currencySource = normalizeBackupCurrencyCode(budget.currency)
			? budget.currency
			: category?.currency;
		addCurrencyBackupCount(
			buckets,
			getBackupCurrencyBucket(currencySource, enabledCurrencies, {
				allowUntagged: Boolean(category),
			}),
			"budgets",
			{ local: 1, pending: hasPendingSync(budget) ? 1 : 0 }
		);
	}

	const [transactionLocalTotal, transactionPendingTotal] = await Promise.all([
		localDb.transactions
			.where("userId")
			.equals(userId)
			.and((transaction) => !transaction.deletedAt)
			.count(),
		localDb.transactions
			.where("userId")
			.equals(userId)
			.and((transaction) => !transaction.deletedAt && hasPendingSync(transaction))
			.count(),
	]);
	let countedTransactionLocal = 0;
	let countedTransactionPending = 0;

	await Promise.all(
		accounts.map(async (account) => {
			const [local, pending] = await Promise.all([
				localDb.transactions
					.where("accountId")
					.equals(account.id)
					.and((transaction) => transaction.userId === userId && !transaction.deletedAt)
					.count(),
				localDb.transactions
					.where("accountId")
					.equals(account.id)
					.and(
						(transaction) =>
							transaction.userId === userId && !transaction.deletedAt && hasPendingSync(transaction)
					)
					.count(),
			]);
			countedTransactionLocal += local;
			countedTransactionPending += pending;
			addCurrencyBackupCount(
				buckets,
				getBackupCurrencyBucket(account.currency, enabledCurrencies),
				"transactions",
				{ local, pending }
			);
		})
	);

	addCurrencyBackupCount(
		buckets,
		getBackupCurrencyBucket(null, enabledCurrencies),
		"transactions",
		{
			local: Math.max(0, transactionLocalTotal - countedTransactionLocal),
			pending: Math.max(0, transactionPendingTotal - countedTransactionPending),
		}
	);

	return finalizeCurrencyBackupCounts(buckets, enabledCurrencyOrder);
}

/**
 * Compares local total record counts, including soft-deleted tombstones, against
 * remote Firestore document totals. Remote count uses aggregate
 * getCountFromServer reads; deleted and pending splits are local-only because
 * Firestore aggregate counts cannot split by field without extra reads. Pending
 * comes from the dirty flag used by sync pushes, so it does not require reading
 * every remote document. Per-currency breakdowns are intentionally local/pending
 * only because remote aggregate counts cannot be split by currency without
 * reading every remote document.
 */
export async function getSyncBackupCounts(userId: string): Promise<SyncBackupCounts | null> {
	try {
		const [firestore, localConfig] = await Promise.all([
			withFirestoreTimeout(getFirestoreForUser(userId), "opening Firebase"),
			localDb.dbConfig.get(userId),
		]);
		if (!firestore) return null;
		const enabledCurrencyCodes = getEnabledBackupCurrencies(localConfig);

		const [tables, currencyBreakdown] = await Promise.all([
			Promise.all(
				CORE_SYNC_TABLES.map(async (table): Promise<SyncBackupTableCount> => {
					const [localCount, localDeletedCount, pendingCount, remoteSnap] = await Promise.all([
						getLocalSyncTable(table).where("userId").equals(userId).count(),
						getLocalSyncTable(table)
							.where("userId")
							.equals(userId)
							.and((r: SyncableRecord) => Boolean(r.deletedAt))
							.count(),
						getLocalSyncTable(table)
							.where("userId")
							.equals(userId)
							.and((r: SyncableRecord) => r.pendingSync === true)
							.count(),
						withFirestoreTimeout(
							getCountFromServer(collection(firestore, `users/${userId}/${table}`)),
							`counting ${table}`
						),
					]);
					const remoteCount = remoteSnap.data().count;
					return {
						table,
						local: localCount,
						localActive: Math.max(0, localCount - localDeletedCount),
						localDeleted: localDeletedCount,
						remote: remoteCount,
						pending: pendingCount,
					};
				})
			),
			getLocalBackupCurrencyBreakdown(userId, enabledCurrencyCodes),
		]);

		return {
			tables,
			currencyBreakdown,
			totalLocal: tables.reduce((sum, t) => sum + t.local, 0),
			totalRemote: tables.reduce((sum, t) => sum + t.remote, 0),
			totalPending: tables.reduce((sum, t) => sum + t.pending, 0),
		};
	} catch {
		return null;
	}
}

export async function getFirestoreUsage(userId: string) {
	try {
		const firestore = await withFirestoreTimeout(getFirestoreForUser(userId), "opening Firebase");
		if (!firestore) return null;

		const counts = await Promise.all(
			CORE_SYNC_TABLES.map(async (col) => {
				const snap = await withFirestoreTimeout(
					getCountFromServer(collection(firestore, `users/${userId}/${col}`)),
					`counting ${col}`
				);
				return { col, count: snap.data().count };
			})
		);

		// Rough estimate: avg doc ~600 bytes
		const totalDocs = counts.reduce((sum, c) => sum + c.count, 0);
		const estimatedMB = ((totalDocs * 600) / 1024 / 1024).toFixed(2);
		const freeLimitMB = 1024;

		return {
			counts,
			totalDocs,
			estimatedMB,
			freeLimitMB,
			percentUsed: ((+estimatedMB / freeLimitMB) * 100).toFixed(1),
		};
	} catch {
		return null;
	}
}

export interface ClearResult {
	deleted: number;
	collections: Record<string, number>;
}

/**
 * Batch-delete all documents under /users/{userId}/ in the user's Firestore.
 * Deletes: accounts, categories, transactions, settings/prefs, analytics/dashboard.
 * After deletion resets local syncMeta watermarks to 0 so next sync re-uploads everything.
 */
export async function clearFirestoreForUser(
	userId: string,
	onProgress?: (deleted: number) => void
): Promise<ClearResult> {
	const firestore = await withFirestoreTimeout(getFirestoreForUser(userId), "opening Firebase");
	if (!firestore) throw new Error("Firebase not configured.");

	let totalDeleted = 0;
	const collectionCounts: Record<string, number> = {};

	for (const col of CORE_SYNC_TABLES) {
		const snap = await withFirestoreTimeout(
			getDocs(collection(firestore, `users/${userId}/${col}`)),
			`listing ${col} for deletion`
		);
		let count = 0;
		for (let i = 0; i < snap.docs.length; i += 499) {
			const chunk = snap.docs.slice(i, i + 499);
			const batch = writeBatch(firestore);
			chunk.forEach((d) => batch.delete(d.ref));
			await withFirestoreTimeout(batch.commit(), `deleting ${col}`);
			count += chunk.length;
			totalDeleted += chunk.length;
			onProgress?.(totalDeleted);
		}
		collectionCounts[col] = count;
	}

	// Delete settings/prefs document
	try {
		const docsToDelete = [
			{ key: "settings", ref: doc(firestore, `users/${userId}/settings`, "prefs") },
			{ key: "analytics", ref: doc(firestore, `users/${userId}/analytics`, "dashboard") },
			{ key: "meta", ref: getSyncManifestRef(firestore, userId) },
		];

		for (const { key, ref } of docsToDelete) {
			const snap = await withFirestoreTimeout(getDoc(ref), `checking ${key} document`);
			if (!snap.exists()) continue;

			const batch = writeBatch(firestore);
			batch.delete(ref);
			await withFirestoreTimeout(batch.commit(), `deleting ${key} document`);
			totalDeleted++;
			collectionCounts[key] = 1;
		}
	} catch {
		// Non-critical — continue
	}

	// Reset cursors/migration state and mark local records dirty so next sync
	// re-uploads everything into the now-empty Firestore collections.
	await localDb.syncMeta.bulkDelete(
		CORE_SYNC_TABLES.map((table) => getPerTableMigrationKey(table))
	);
	await localDb.syncMeta.bulkPut([
		{ id: "lastSync", timestamp: 0 },
		...CORE_SYNC_TABLES.map((table) => ({ id: getPerTableSyncKey(table), timestamp: 0 })),
	]);
	await Promise.all(
		CORE_SYNC_TABLES.map((table) =>
			getLocalSyncTable(table)
				.where("userId")
				.equals(userId)
				.modify((record: SyncableRecord) => {
					record.pendingSync = true;
				})
		)
	);

	return { deleted: totalDeleted, collections: collectionCounts };
}
