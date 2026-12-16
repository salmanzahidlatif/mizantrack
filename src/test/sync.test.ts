/**
 * Regression tests for src/lib/db/sync.ts and src/store/sync-store.ts
 * Covers: getFirestoreUsage returns null when Firestore throws (permission-denied)
 *         syncAll strips undefined fields before Firestore WriteBatch.set()
 *         triggerSync surfaces resource-exhausted as a user-friendly message
 */
import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushAnalyticsRecompute } from "@/lib/analytics/scheduleRecompute";
import { db, withoutSyncDirtyTracking } from "@/lib/db/local";
import {
	CORE_SYNC_TABLES,
	FIRESTORE_DAILY_QUOTA_EXCEEDED_MESSAGE,
	FIRESTORE_PAGE_SYNC_TIMEOUT_MS,
	FIRESTORE_SYNC_TIMEOUT_MS,
	getFirestoreUsage,
	getSyncBackupCounts,
	reconcileTableWithFirestore,
	repairSyncFromFirestore,
	syncAll,
} from "@/lib/db/sync";
import { useSyncStore } from "@/store/sync-store";
// Mock the firebase module so tests don't need a real Firebase project
vi.mock("@/lib/db/firebase", () => ({
	getFirestoreForUser: vi.fn(),
}));

// Mock firebase/firestore so we can control what getCountFromServer returns
vi.mock("firebase/firestore", () => ({
	collection: vi.fn((_db: unknown, path: string) => ({ path })),
	getCountFromServer: vi.fn(),
	writeBatch: vi.fn(),
	doc: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join("/") })),
	getDocs: vi.fn(),
	getDoc: vi.fn(),
	limit: vi.fn((count: number) => ({ type: "limit", count })),
	runTransaction: vi.fn(),
	setDoc: vi.fn(),
	startAfter: vi.fn((docSnap: unknown) => ({ type: "startAfter", docSnap })),
	query: vi.fn(),
	where: vi.fn(),
	documentId: vi.fn(() => "__name__"),
	Timestamp: {
		fromMillis: (millis: number) => ({ toMillis: () => millis }),
	},
	orderBy: vi.fn(),
	serverTimestamp: vi.fn(() => ({ __type: "serverTimestamp" })),
}));

function createEmptyFirestoreMocks() {
	const mockCommit = vi.fn().mockResolvedValue(undefined);
	const mockSet = vi.fn();

	return {
		mockCommit,
		mockSet,
		batch: { set: mockSet, commit: mockCommit },
	};
}

function coreSyncMetaKeys() {
	return [
		"lastSync",
		...CORE_SYNC_TABLES.map((table) => `lastSync:${table}`),
		...CORE_SYNC_TABLES.map((table) => `syncedAtMigration:${table}:v1`),
	];
}

function firestoreTimestamp(millis: number) {
	return { toMillis: () => millis };
}

async function markAllTableMigrationsDone() {
	await db.syncMeta.bulkPut(
		CORE_SYNC_TABLES.map((table) => ({
			id: `syncedAtMigration:${table}:v1`,
			timestamp: 1,
		}))
	);
}

async function configureEmptySyncMocks() {
	const { getFirestoreForUser } = await import("@/lib/db/firebase");
	const firestore = await import("firebase/firestore");
	const { batch, mockCommit, mockSet } = createEmptyFirestoreMocks();

	vi.mocked(getFirestoreForUser).mockResolvedValue(
		{} as Awaited<ReturnType<typeof getFirestoreForUser>>
	);
	vi.mocked(firestore.writeBatch).mockReturnValue(
		batch as unknown as ReturnType<typeof firestore.writeBatch>
	);
	vi.mocked(firestore.getDocs).mockResolvedValue({ docs: [] } as unknown as Awaited<
		ReturnType<typeof firestore.getDocs>
	>);
	vi.mocked(firestore.getDoc).mockResolvedValue({
		exists: () => false,
	} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>);
	vi.mocked(firestore.getCountFromServer).mockRejectedValue(new Error("count unavailable"));
	vi.mocked(firestore.runTransaction).mockImplementation(async (_db, updateFunction) => {
		const transaction = {
			get: vi.fn().mockResolvedValue({
				exists: () => false,
			}),
			set: vi.fn(),
		} as unknown as Parameters<typeof updateFunction>[0];
		return updateFunction(transaction) as unknown as ReturnType<typeof firestore.runTransaction>;
	});
	vi.mocked(firestore.query).mockImplementation(((ref: unknown) => ref) as typeof firestore.query);
	vi.mocked(firestore.where).mockReturnValue({} as unknown as ReturnType<typeof firestore.where>);
	vi.mocked(firestore.collection).mockImplementation(((_db: unknown, path: string) => ({
		path,
	})) as typeof firestore.collection);

	return { firestore, mockCommit, mockSet };
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("getFirestoreUsage", () => {
	it("getFirestoreUsage_NoConfig_ReturnsNull", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		vi.mocked(getFirestoreForUser).mockResolvedValueOnce(null);

		const result = await getFirestoreUsage("user-1");
		expect(result).toBeNull();
	});

	it("getFirestoreUsage_PermissionDenied_ReturnsNullInsteadOfThrowing", async () => {
		// Regression: before fix, this threw an unhandled promise rejection
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const { getCountFromServer } = await import("firebase/firestore");

		vi.mocked(getFirestoreForUser).mockResolvedValueOnce(
			// Return a non-null dummy object to bypass the early return
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);

		const permissionError = Object.assign(new Error("Missing or insufficient permissions."), {
			code: "permission-denied",
			name: "FirebaseError",
		});
		vi.mocked(getCountFromServer).mockRejectedValue(permissionError);

		const result = await getFirestoreUsage("user-1");
		expect(result).toBeNull();
	});

	it("getFirestoreUsage_AnyFirestoreError_ReturnsNull", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const { getCountFromServer } = await import("firebase/firestore");

		vi.mocked(getFirestoreForUser).mockResolvedValueOnce(
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);
		vi.mocked(getCountFromServer).mockRejectedValue(new Error("Network error"));

		const result = await getFirestoreUsage("user-1");
		expect(result).toBeNull();
	});
});

describe("getSyncBackupCounts — currency breakdown", () => {
	const USER_ID = "backup-currency-test-user";

	beforeEach(async () => {
		await db.accounts.where("userId").equals(USER_ID).delete();
		await db.categories.where("userId").equals(USER_ID).delete();
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.budgets.where("userId").equals(USER_ID).delete();
		await db.dbConfig.delete(USER_ID);
	});

	it("getSyncBackupCounts_CountsLocalTombstonesSoCategoryTotalsMatchFirebaseTotals", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const firestore = await import("firebase/firestore");

		vi.mocked(getFirestoreForUser).mockResolvedValue(
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);
		vi.mocked(firestore.getCountFromServer).mockImplementation(
			async (ref) =>
				({
					data: () => ({
						count: (ref as { path?: string }).path?.endsWith("/categories") ? 73 : 0,
					}),
				}) as unknown as Awaited<ReturnType<typeof firestore.getCountFromServer>>
		);

		await withoutSyncDirtyTracking(async () => {
			await db.categories.bulkPut([
				...Array.from({ length: 58 }, (_, index) => ({
					id: `cat-live-${index}`,
					userId: USER_ID,
					title: `Live Category ${index}`,
					type: "Expense" as const,
					currency: "PKR",
					updatedAt: 1_000 + index,
				})),
				...Array.from({ length: 15 }, (_, index) => ({
					id: `cat-deleted-${index}`,
					userId: USER_ID,
					title: `Merged Category ${index}`,
					type: "Expense" as const,
					currency: "PKR",
					deletedAt: 2_000 + index,
					updatedAt: 2_000 + index,
				})),
			]);
		});

		const result = await getSyncBackupCounts(USER_ID);
		const categories = result?.tables.find((table) => table.table === "categories");

		expect(categories).toMatchObject({
			local: 73,
			localActive: 58,
			localDeleted: 15,
			remote: 73,
			pending: 0,
		});
		expect(firestore.getCountFromServer).toHaveBeenCalledTimes(CORE_SYNC_TABLES.length);
		expect(firestore.getDocs).not.toHaveBeenCalled();
	});

	it("getSyncBackupCounts_GroupsLocalAndPendingRecordsByCurrencyWithoutExtraFirestoreReads", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const firestore = await import("firebase/firestore");

		vi.mocked(getFirestoreForUser).mockResolvedValue(
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);
		vi.mocked(firestore.getCountFromServer).mockResolvedValue({
			data: () => ({ count: 10 }),
		} as unknown as Awaited<ReturnType<typeof firestore.getCountFromServer>>);

		await db.dbConfig.put({
			id: USER_ID,
			firebaseConfig: "{}",
			enabled: true,
			currency: "PKR",
			fiscalYearStartMonth: 1,
			enabledCurrencies: [" pkr ", "AED"],
		});

		await withoutSyncDirtyTracking(async () => {
			await db.accounts.bulkPut([
				{
					id: "acc-aed",
					userId: USER_ID,
					title: "AED Cash",
					openingBalance: 0,
					currency: "AED",
					isArchived: false,
					updatedAt: 1_000,
				},
				{
					id: "acc-blank",
					userId: USER_ID,
					title: "Blank Currency",
					openingBalance: 0,
					currency: " ",
					isArchived: false,
					updatedAt: 1_000,
				},
			]);
			await db.categories.bulkPut([
				{
					id: "cat-aed",
					userId: USER_ID,
					title: "AED Groceries",
					type: "Expense",
					currency: "AED",
					updatedAt: 1_000,
				},
				{
					id: "cat-pkr",
					userId: USER_ID,
					title: "PKR Food",
					type: "Expense",
					currency: "PKR",
					updatedAt: 1_000,
				},
			]);
			await db.transactions.bulkPut([
				{
					id: "txn-aed",
					userId: USER_ID,
					type: "Expense",
					date: 1_000,
					amount: 10,
					accountId: "acc-aed",
					updatedAt: 1_000,
				},
				{
					id: "txn-unknown-account",
					userId: USER_ID,
					type: "Expense",
					date: 1_000,
					amount: 15,
					accountId: "acc-unknown",
					updatedAt: 1_000,
				},
			]);
			await db.budgets.bulkPut([
				{
					id: "budget-via-category",
					userId: USER_ID,
					categoryId: "cat-pkr",
					period: "2026-10",
					amount: 100,
					active: true,
					updatedAt: 1_000,
				},
				{
					id: "budget-explicit-aed",
					userId: USER_ID,
					categoryId: "cat-pkr",
					period: "2026-11",
					amount: 200,
					currency: "AED",
					active: true,
					updatedAt: 1_000,
				},
			]);
		});

		await db.accounts.bulkPut([
			{
				id: "acc-pkr",
				userId: USER_ID,
				title: "PKR Cash",
				openingBalance: 0,
				currency: " pkr ",
				isArchived: false,
				updatedAt: 2_000,
			},
			{
				id: "acc-usd",
				userId: USER_ID,
				title: "USD Cash",
				openingBalance: 0,
				currency: "usd",
				isArchived: false,
				updatedAt: 2_000,
			},
		]);
		await db.categories.put({
			id: "cat-untagged",
			userId: USER_ID,
			title: "Legacy Category",
			type: "Expense",
			updatedAt: 2_000,
		});
		await db.transactions.bulkPut([
			{
				id: "txn-pkr",
				userId: USER_ID,
				type: "Expense",
				date: 2_000,
				amount: 20,
				accountId: "acc-pkr",
				updatedAt: 2_000,
			},
			{
				id: "txn-usd",
				userId: USER_ID,
				type: "Expense",
				date: 2_000,
				amount: 22,
				accountId: "acc-usd",
				updatedAt: 2_000,
			},
			{
				id: "txn-missing-account",
				userId: USER_ID,
				type: "Expense",
				date: 2_000,
				amount: 25,
				accountId: "missing-account",
				updatedAt: 2_000,
			},
		]);
		await db.budgets.put({
			id: "budget-untagged-category",
			userId: USER_ID,
			categoryId: "cat-untagged",
			period: "2026-12",
			amount: 300,
			active: true,
			updatedAt: 2_000,
		});

		const result = await getSyncBackupCounts(USER_ID);
		expect(result).not.toBeNull();

		const pkr = result?.currencyBreakdown.find((bucket) => bucket.key === "PKR");
		const aed = result?.currencyBreakdown.find((bucket) => bucket.key === "AED");
		const untagged = result?.currencyBreakdown.find((bucket) => bucket.kind === "untagged");
		const unknown = result?.currencyBreakdown.find((bucket) => bucket.kind === "unknown");

		expect(pkr).toMatchObject({ label: "PKR", local: 4, pending: 2 });
		expect(pkr?.tables.find((table) => table.table === "transactions")).toMatchObject({
			local: 1,
			pending: 1,
		});
		expect(pkr?.tables.find((table) => table.table === "budgets")).toMatchObject({
			local: 1,
			pending: 0,
		});
		expect(aed).toMatchObject({ label: "AED", local: 4, pending: 0 });
		expect(aed?.tables.find((table) => table.table === "budgets")).toMatchObject({
			local: 1,
			pending: 0,
		});
		expect(untagged).toMatchObject({ label: "Untagged", local: 2, pending: 2 });
		expect(untagged?.tables.find((table) => table.table === "categories")).toMatchObject({
			local: 1,
			pending: 1,
		});
		expect(untagged?.tables.find((table) => table.table === "budgets")).toMatchObject({
			local: 1,
			pending: 1,
		});
		expect(unknown).toMatchObject({ label: "Other / Unknown", local: 5, pending: 3 });
		expect(unknown?.tables.find((table) => table.table === "accounts")).toMatchObject({
			local: 2,
			pending: 1,
		});
		expect(unknown?.tables.find((table) => table.table === "transactions")).toMatchObject({
			local: 3,
			pending: 2,
		});
		expect(firestore.getCountFromServer).toHaveBeenCalledTimes(CORE_SYNC_TABLES.length);
		expect(firestore.getDocs).not.toHaveBeenCalled();
	});

	it("getSyncBackupCounts_IncludesEnabledCurrenciesThatHaveNoPendingRecords", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const firestore = await import("firebase/firestore");

		vi.mocked(getFirestoreForUser).mockResolvedValue(
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);
		vi.mocked(firestore.getCountFromServer).mockResolvedValue({
			data: () => ({ count: 0 }),
		} as unknown as Awaited<ReturnType<typeof firestore.getCountFromServer>>);

		await db.dbConfig.put({
			id: USER_ID,
			firebaseConfig: "{}",
			enabled: true,
			currency: "PKR",
			fiscalYearStartMonth: 1,
			enabledCurrencies: ["PKR", "AED"],
		});
		await withoutSyncDirtyTracking(async () => {
			await db.accounts.put({
				id: "acc-pkr-clean",
				userId: USER_ID,
				title: "PKR Clean",
				openingBalance: 0,
				currency: "PKR",
				isArchived: false,
				updatedAt: 1_000,
			});
		});

		const result = await getSyncBackupCounts(USER_ID);

		expect(result?.currencyBreakdown).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: "PKR", local: 1, pending: 0 }),
				expect.objectContaining({ key: "AED", local: 0, pending: 0 }),
			])
		);
		expect(firestore.getCountFromServer).toHaveBeenCalledTimes(CORE_SYNC_TABLES.length);
		expect(firestore.getDocs).not.toHaveBeenCalled();
	});
});

// ─── syncAll: undefined field stripping ──────────────────────────────────────

describe("syncAll — strip undefined fields", () => {
	const USER_ID = "sync-undefined-test-user";

	beforeEach(async () => {
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	it("syncAll_TransactionWithUndefinedCategoryId_DoesNotPassUndefinedToFirestore", async () => {
		// Regression: Firestore WriteBatch.set() throws
		// "Unsupported field value: undefined" when categoryId is undefined.
		// After fix, syncAll must strip undefined fields before calling batch.set().

		// Arrange — seed a transaction that has no categoryId (as imported from HK)
		await db.transactions.put({
			id: "txn-no-cat-001",
			userId: USER_ID,
			type: "Expense",
			date: Date.now(),
			amount: 100,
			accountId: "acc-001",
			updatedAt: Date.now(),
			// categoryId intentionally absent (as imported from HK)
		});

		const capturedDocs: Record<string, unknown>[] = [];
		const mockSet = vi.fn((_ref: unknown, data: unknown) => {
			capturedDocs.push(data as Record<string, unknown>);
		});
		const mockCommit = vi.fn().mockResolvedValue(undefined);
		const mockBatch = { set: mockSet, commit: mockCommit };

		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const firestore = await import("firebase/firestore");

		vi.mocked(getFirestoreForUser).mockResolvedValue(
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);
		vi.mocked(firestore.writeBatch).mockReturnValue(
			mockBatch as unknown as ReturnType<typeof firestore.writeBatch>
		);
		// Return empty snapshot for pull step
		vi.mocked(firestore.getDocs).mockResolvedValue({ docs: [] } as unknown as Awaited<
			ReturnType<typeof firestore.getDocs>
		>);
		vi.mocked(firestore.getDoc).mockResolvedValue({
			exists: () => false,
		} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>);
		vi.mocked(firestore.query).mockReturnValue({} as unknown as ReturnType<typeof firestore.query>);
		vi.mocked(firestore.where).mockReturnValue({} as unknown as ReturnType<typeof firestore.where>);
		vi.mocked(firestore.collection).mockReturnValue(
			{} as unknown as ReturnType<typeof firestore.collection>
		);

		// Act
		await syncAll(USER_ID);

		// Assert — batch.set must have been called
		expect(mockSet).toHaveBeenCalled();

		// Every document passed to batch.set must not contain undefined values
		for (const docData of capturedDocs) {
			const hasUndefined = Object.values(docData).some((v) => v === undefined);
			expect(hasUndefined).toBe(false);
		}
	});
});

describe("syncAll — optional field clearing", () => {
	const USER_ID = "sync-cleared-fields-test-user";

	beforeEach(async () => {
		await db.accounts.where("userId").equals(USER_ID).delete();
		await db.categories.where("userId").equals(USER_ID).delete();
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	it("syncAll_MissingOptionalFields_WritesNullsSoMergeClearsRemoteValues", async () => {
		await db.categories.put({
			id: "cat-shared",
			userId: USER_ID,
			title: "Groceries",
			type: "Expense",
			updatedAt: 2_000,
		});
		await db.transactions.put({
			id: "txn-expense",
			userId: USER_ID,
			type: "Expense",
			date: 2_000,
			amount: 100,
			accountId: "acc-1",
			updatedAt: 2_000,
		});

		const { mockSet } = await configureEmptySyncMocks();

		await syncAll(USER_ID);

		const categoryWrite = mockSet.mock.calls.find(
			([ref]) => (ref as { path?: string }).path === `users/${USER_ID}/categories/cat-shared`
		);
		const transactionWrite = mockSet.mock.calls.find(
			([ref]) => (ref as { path?: string }).path === `users/${USER_ID}/transactions/txn-expense`
		);

		expect(categoryWrite?.[1]).toMatchObject({
			currency: null,
			icon: null,
			color: null,
			parentId: null,
			deletedAt: null,
		});
		expect(transactionWrite?.[1]).toMatchObject({
			categoryId: null,
			toAccountId: null,
			description: null,
			tags: null,
			place: null,
			travelCurrency: null,
			deletedAt: null,
		});
	});

	it("syncAll_RemoteNullOptionalFields_PullsAsUndefinedLocally", async () => {
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/categories`) {
				return {
					docs: [
						{
							data: () => ({
								id: "cat-remote-shared",
								userId: USER_ID,
								title: "Groceries",
								type: "Expense",
								currency: null,
								updatedAt: 10_000,
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			if (path === `users/${USER_ID}/transactions`) {
				return {
					docs: [
						{
							data: () => ({
								id: "txn-remote-expense",
								userId: USER_ID,
								type: "Expense",
								date: 10_000,
								amount: 100,
								accountId: "acc-1",
								categoryId: null,
								toAccountId: null,
								updatedAt: 10_000,
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		await syncAll(USER_ID);

		const category = await db.categories.get("cat-remote-shared");
		const transaction = await db.transactions.get("txn-remote-expense");

		expect(category?.currency).toBeUndefined();
		expect(Object.prototype.hasOwnProperty.call(category ?? {}, "currency")).toBe(false);
		expect(transaction?.categoryId).toBeUndefined();
		expect(Object.prototype.hasOwnProperty.call(transaction ?? {}, "categoryId")).toBe(false);
		expect(transaction?.toAccountId).toBeUndefined();
		expect(Object.prototype.hasOwnProperty.call(transaction ?? {}, "toAccountId")).toBe(false);
	});
});

describe("syncAll — source IDs and budgets", () => {
	const USER_ID = "sync-source-budget-test-user";

	beforeEach(async () => {
		await db.accounts.where("userId").equals(USER_ID).delete();
		await db.categories.where("userId").equals(USER_ID).delete();
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.budgets.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	it("syncAll_SourceId_SurvivesPushPullRoundTrip", async () => {
		await db.accounts.put({
			id: "acc-source",
			userId: USER_ID,
			title: "HK Cash",
			openingBalance: 0,
			currency: "PKR",
			isArchived: false,
			sourceId: "hk:PKR:account:19",
			updatedAt: 10_000,
		});

		const { firestore, mockSet } = await configureEmptySyncMocks();
		let syncAttempt = 1;
		const pushedAccount: { current?: Record<string, unknown> } = {};

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (syncAttempt === 2 && path === `users/${USER_ID}/accounts` && pushedAccount.current) {
				return {
					docs: [
						{
							id: "acc-source",
							data: () => ({
								...pushedAccount.current,
								syncedAt: firestoreTimestamp(2_000),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		await syncAll(USER_ID);

		const accountWrite = mockSet.mock.calls.find(
			([ref]) => (ref as { path?: string }).path === `users/${USER_ID}/accounts/acc-source`
		);
		pushedAccount.current = accountWrite?.[1] as Record<string, unknown> | undefined;
		expect(pushedAccount.current).toMatchObject({ sourceId: "hk:PKR:account:19" });

		await db.accounts.delete("acc-source");
		syncAttempt = 2;
		mockSet.mockClear();

		await syncAll(USER_ID);

		expect(await db.accounts.get("acc-source")).toMatchObject({
			sourceId: "hk:PKR:account:19",
			pendingSync: false,
		});
	});

	it("syncAll_Budgets_PushesAndPullsThroughCoreSync", async () => {
		await markAllTableMigrationsDone();
		await db.budgets.put({
			id: "budget-local",
			userId: USER_ID,
			categoryId: "cat-food",
			period: "2026-10",
			amount: 15_000,
			currency: "PKR",
			active: true,
			sourceId: "hk:PKR:budget:17",
			updatedAt: 20_000,
		});

		const { firestore, mockSet } = await configureEmptySyncMocks();
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/budgets`) {
				return {
					docs: [
						{
							id: "budget-remote",
							data: () => ({
								id: "budget-remote",
								userId: USER_ID,
								categoryId: "cat-rent",
								period: "2026-11",
								amount: 40_000,
								active: false,
								sourceId: "hk:PKR:budget:18",
								updatedAt: 21_000,
								syncedAt: firestoreTimestamp(3_000),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		const result = await syncAll(USER_ID);

		expect(result.tables?.budgets).toMatchObject({ pushed: 1, pulled: 1 });
		expect(mockSet).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/budgets/budget-local` }),
			expect.objectContaining({
				sourceId: "hk:PKR:budget:17",
				currency: "PKR",
				period: "2026-10",
			}),
			{ merge: true }
		);
		expect(await db.budgets.get("budget-remote")).toMatchObject({
			amount: 40_000,
			sourceId: "hk:PKR:budget:18",
			pendingSync: false,
		});
	});

	it("syncAll_RecordWithoutSourceId_OmitsSourceIdAndPullsAsBefore", async () => {
		await markAllTableMigrationsDone();
		await db.accounts.put({
			id: "acc-no-source",
			userId: USER_ID,
			title: "Manual Cash",
			openingBalance: 25,
			currency: "AED",
			isArchived: false,
			updatedAt: 30_000,
		});

		const { firestore, mockSet } = await configureEmptySyncMocks();
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/categories`) {
				return {
					docs: [
						{
							id: "cat-no-source",
							data: () => ({
								id: "cat-no-source",
								userId: USER_ID,
								title: "Manual Food",
								type: "Expense",
								updatedAt: 31_000,
								syncedAt: firestoreTimestamp(4_000),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		await syncAll(USER_ID);

		const accountWrite = mockSet.mock.calls.find(
			([ref]) => (ref as { path?: string }).path === `users/${USER_ID}/accounts/acc-no-source`
		);
		expect(accountWrite?.[1]).not.toHaveProperty("sourceId");

		const category = await db.categories.get("cat-no-source");
		expect(category).toMatchObject({ title: "Manual Food" });
		expect(category).not.toHaveProperty("sourceId");
	});
});

describe("syncAll — zakat currency sync", () => {
	const USER_ID = "sync-zakat-currency-test-user";

	beforeEach(async () => {
		await db.goldItems.where("userId").equals(USER_ID).delete();
		await db.zakatCalculations.where("userId").equals(USER_ID).delete();
		await db.zakatPayments.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	it("syncAll_ZakatTables_SyncCurrencyAndDefaultLegacyRemoteRecordsToPKR", async () => {
		await markAllTableMigrationsDone();
		await db.goldItems.put({
			id: "gold-local",
			userId: USER_ID,
			currency: "AED",
			title: "AED Ring",
			weight: 5,
			purity: "24k",
			updatedAt: 40_000,
		});

		const { firestore, mockSet } = await configureEmptySyncMocks();
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/zakatCalculations`) {
				return {
					docs: [
						{
							id: "calc-remote-legacy",
							data: () => ({
								id: "calc-remote-legacy",
								userId: USER_ID,
								islamicYear: "1447",
								assessmentDate: 40_000,
								nisabStandard: "gold",
								goldPricePerGram: 250,
								referenceCurrency: "PKR",
								totalGoldWeightGrams: 10,
								totalGoldValue: 2_500,
								accountBalances: [],
								totalZakatable: 2_500,
								nisabThreshold: 20_000,
								zakatObligation: 0,
								isLiable: false,
								createdAt: 40_000,
								updatedAt: 40_000,
								syncedAt: firestoreTimestamp(5_000),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		const result = await syncAll(USER_ID);

		expect(result.tables?.goldItems).toMatchObject({ pushed: 1 });
		expect(mockSet).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/goldItems/gold-local` }),
			expect.objectContaining({ currency: "AED", title: "AED Ring" }),
			{ merge: true }
		);
		expect(await db.zakatCalculations.get("calc-remote-legacy")).toMatchObject({
			currency: "PKR",
			pendingSync: false,
		});
	});
});

describe("syncAll — per-table watermarks", () => {
	const USER_ID = "sync-watermark-test-user";

	beforeEach(async () => {
		await db.accounts.where("userId").equals(USER_ID).delete();
		await db.categories.where("userId").equals(USER_ID).delete();
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	it("syncAll_PartialFailure_DoesNotRepushSucceededTablesOnRetry", async () => {
		await db.accounts.put({
			id: "acc-1",
			userId: USER_ID,
			title: "Cash",
			openingBalance: 0,
			currency: "PKR",
			isArchived: false,
			updatedAt: 1_000,
		});
		await db.categories.put({
			id: "cat-1",
			userId: USER_ID,
			title: "Food",
			type: "Expense",
			updatedAt: 1_000,
		});
		await db.transactions.put({
			id: "txn-1",
			userId: USER_ID,
			type: "Expense",
			date: 1_000,
			amount: 100,
			accountId: "acc-1",
			categoryId: "cat-1",
			updatedAt: 1_000,
		});

		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		const firestore = await import("firebase/firestore");
		const firstAttemptWrites: Record<string, number> = {
			accounts: 0,
			categories: 0,
			transactions: 0,
		};
		const secondAttemptWrites: Record<string, number> = {
			accounts: 0,
			categories: 0,
			transactions: 0,
		};
		let attempt = 1;
		const batchState = new WeakMap<
			object,
			{ table: keyof typeof firstAttemptWrites; writes: number }
		>();

		vi.mocked(getFirestoreForUser).mockResolvedValue(
			{} as Awaited<ReturnType<typeof getFirestoreForUser>>
		);
		vi.mocked(firestore.collection).mockImplementation(((_db: unknown, path: string) => ({
			path,
		})) as typeof firestore.collection);
		vi.mocked(firestore.query).mockImplementation(
			((ref: unknown) => ref) as typeof firestore.query
		);
		vi.mocked(firestore.where).mockReturnValue({} as unknown as ReturnType<typeof firestore.where>);
		vi.mocked(firestore.getDocs).mockResolvedValue({ docs: [] } as unknown as Awaited<
			ReturnType<typeof firestore.getDocs>
		>);
		vi.mocked(firestore.getDoc).mockResolvedValue({
			exists: () => false,
		} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>);
		vi.mocked(firestore.doc).mockImplementation(((_db: unknown, ...segments: string[]) => ({
			path: segments.join("/"),
		})) as typeof firestore.doc);
		vi.mocked(firestore.writeBatch).mockImplementation((() => {
			const batch = {
				set: vi.fn((ref: { path: string }) => {
					const [, , tableSegment] = ref.path.split("/");
					if (!tableSegment) {
						throw new Error(`Unexpected Firestore path: ${ref.path}`);
					}
					const table = tableSegment as keyof typeof firstAttemptWrites;
					const current = batchState.get(batch);
					if (current) {
						current.writes += 1;
					} else {
						batchState.set(batch, { table, writes: 1 });
					}
				}),
				commit: vi.fn(async () => {
					const current = batchState.get(batch);
					if (!current) return;
					const writes = current.writes;
					if (attempt === 1) {
						firstAttemptWrites[current.table] = (firstAttemptWrites[current.table] ?? 0) + writes;
						if (current.table === "transactions") {
							throw Object.assign(new Error("Quota exceeded."), {
								code: "resource-exhausted",
								name: "FirebaseError",
							});
						}
					} else {
						secondAttemptWrites[current.table] = (secondAttemptWrites[current.table] ?? 0) + writes;
					}
				}),
			};
			return batch as unknown as ReturnType<typeof firestore.writeBatch>;
		}) as typeof firestore.writeBatch);

		const firstResult = await syncAll(USER_ID);
		expect(firstResult.status).toBe("partial");
		expect(firstResult.errors).toEqual([
			expect.objectContaining({
				scope: "transactions",
				phase: "migration",
				code: "resource-exhausted",
				quotaExceeded: true,
				message: FIRESTORE_DAILY_QUOTA_EXCEEDED_MESSAGE,
			}),
		]);
		expect(firstAttemptWrites).toEqual({ accounts: 1, categories: 1, transactions: 1 });
		expect(await db.syncMeta.get("lastSync:accounts")).toBeTruthy();
		expect(await db.syncMeta.get("lastSync:categories")).toBeTruthy();
		expect(await db.syncMeta.get("lastSync:transactions")).toBeUndefined();

		attempt = 2;
		await syncAll(USER_ID);

		expect(secondAttemptWrites).toEqual({ accounts: 0, categories: 0, transactions: 1 });
	});

	it("syncAll_LegacyGlobalLastSync_BackfillsLocalRecordsForServerCursorMigration", async () => {
		const legacyLastSync = 5_000;
		await db.syncMeta.put({ id: "lastSync", timestamp: legacyLastSync });
		await db.accounts.put({
			id: "acc-old",
			userId: USER_ID,
			title: "Old Cash",
			openingBalance: 0,
			currency: "PKR",
			isArchived: false,
			updatedAt: legacyLastSync - 100,
		});
		await db.categories.put({
			id: "cat-old",
			userId: USER_ID,
			title: "Old Food",
			type: "Expense",
			updatedAt: legacyLastSync - 100,
		});
		await db.transactions.put({
			id: "txn-old",
			userId: USER_ID,
			type: "Expense",
			date: legacyLastSync - 100,
			amount: 50,
			accountId: "acc-old",
			categoryId: "cat-old",
			updatedAt: legacyLastSync - 100,
		});

		const { mockSet } = await configureEmptySyncMocks();

		await syncAll(USER_ID);

		expect(mockSet).toHaveBeenCalledTimes(3);
		for (const table of CORE_SYNC_TABLES) {
			const meta = await db.syncMeta.get(`lastSync:${table}`);
			expect(meta?.timestamp).toBe(0);
			expect(await db.syncMeta.get(`syncedAtMigration:${table}:v1`)).toBeTruthy();
		}
	});
});

describe("reconcileTableWithFirestore — targeted count healing", () => {
	const USER_ID = "sync-reconcile-test-user";

	beforeEach(async () => {
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	afterEach(async () => {
		// Pulled rows schedule a recompute; finish it before the next test clears the table.
		await flushAnalyticsRecompute(USER_ID);
	});

	function remoteDoc(index: number) {
		const id = `txn-${String(index).padStart(5, "0")}`;
		return {
			id,
			data: () => ({
				id,
				userId: USER_ID,
				type: "Expense" as const,
				date: 10_000 + index,
				amount: index,
				accountId: "acc-1",
				updatedAt: 20_000 + index,
				syncedAt: firestoreTimestamp(30_000 + index),
			}),
		};
	}

	type Constraint = { type: string; field?: string; operator?: string; value?: unknown };

	/** A Firestore mock that honours document-ID range filters, ordering and paging. */
	async function configureIdRangeFirestore(remoteDocs: ReturnType<typeof remoteDoc>[]) {
		const { firestore, mockSet } = await configureEmptySyncMocks();
		const collectionPath = `users/${USER_ID}/transactions`;
		let documentReads = 0;
		let countQueries = 0;

		vi.mocked(firestore.where).mockImplementation(((
			field: string,
			operator: string,
			value: unknown
		) => ({ type: "where", field, operator, value })) as unknown as typeof firestore.where);
		vi.mocked(firestore.orderBy).mockImplementation(((field: string) => ({
			type: "orderBy",
			field,
		})) as unknown as typeof firestore.orderBy);
		vi.mocked(firestore.limit).mockImplementation(((count: number) => ({
			type: "limit",
			value: count,
		})) as unknown as typeof firestore.limit);
		vi.mocked(firestore.startAfter).mockImplementation(((docSnap: unknown) => ({
			type: "startAfter",
			value: docSnap,
		})) as unknown as typeof firestore.startAfter);
		vi.mocked(firestore.query).mockImplementation(((
			ref: { path?: string },
			...constraints: Constraint[]
		) => ({ path: ref.path, constraints })) as unknown as typeof firestore.query);

		const matching = (ref: unknown) => {
			const { path, constraints = [] } = ref as { path?: string; constraints?: Constraint[] };
			if (path !== collectionPath) return [];
			// Incremental pulls filter on syncedAt; this device is already caught up.
			if (constraints.some((c) => c.type === "where" && c.field === "syncedAt")) return [];
			let docs = [...remoteDocs].sort((a, b) => (a.id < b.id ? -1 : 1));
			for (const c of constraints) {
				if (c.type !== "where" || c.field !== "__name__") continue;
				const bound = c.value as string;
				docs = docs.filter((d) => (c.operator === ">=" ? d.id >= bound : d.id < bound));
			}
			const after = constraints.find((c) => c.type === "startAfter")?.value as
				| { id: string }
				| undefined;
			if (after) docs = docs.filter((d) => d.id > after.id);
			const limit = constraints.find((c) => c.type === "limit")?.value as number | undefined;
			return limit === undefined ? docs : docs.slice(0, limit);
		};

		vi.mocked(firestore.getCountFromServer).mockImplementation(async (ref) => {
			countQueries++;
			return { data: () => ({ count: matching(ref).length }) } as unknown as Awaited<
				ReturnType<typeof firestore.getCountFromServer>
			>;
		});
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const docs = matching(ref);
			documentReads += docs.length;
			return { docs } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		return {
			mockSet,
			getDocumentReads: () => documentReads,
			getCountQueries: () => countQueries,
		};
	}

	function localRow(index: number) {
		const { syncedAt: _syncedAt, ...row } = remoteDoc(index).data();
		return row;
	}

	async function seedLocal(indexes: number[]) {
		await withoutSyncDirtyTracking(async () => {
			await db.transactions.bulkPut(indexes.map(localRow));
		});
	}

	it("pulls only the missing rows without scanning the whole collection", async () => {
		const remoteDocs = Array.from({ length: 700 }, (_, index) => remoteDoc(index));
		await seedLocal(
			Array.from({ length: 700 }, (_, index) => index).filter(
				(index) => index !== 123 && index !== 156
			)
		);
		const { getDocumentReads } = await configureIdRangeFirestore(remoteDocs);

		const result = await reconcileTableWithFirestore(USER_ID, "transactions");

		expect(result).toMatchObject({ remoteTotal: 700, localTotal: 698, pulled: 2, pushed: 0 });
		expect(await db.transactions.get("txn-00123")).toMatchObject({ amount: 123 });
		expect(await db.transactions.get("txn-00156")).toMatchObject({ amount: 156 });
		// A full scan would read all 700; only the half that differs is fetched.
		expect(getDocumentReads()).toBeLessThan(400);
	});

	it("uploads a local row Firebase never received", async () => {
		const remoteDocs = Array.from({ length: 5 }, (_, index) => remoteDoc(index));
		await seedLocal([0, 1, 2, 3, 4]);
		await withoutSyncDirtyTracking(async () => {
			await db.transactions.put(localRow(5));
		});
		const { mockSet } = await configureIdRangeFirestore(remoteDocs);

		const result = await reconcileTableWithFirestore(USER_ID, "transactions");

		expect(result).toMatchObject({ pulled: 0, pushed: 1 });
		expect(mockSet).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/transactions/txn-00005` }),
			expect.objectContaining({ id: "txn-00005" }),
			{ merge: true }
		);
		expect(await db.transactions.get("txn-00005")).toMatchObject({ pendingSync: false });
	});

	it("syncAll heals a manifest count gap automatically instead of asking for a manual repair", async () => {
		await db.syncMeta.bulkPut(
			CORE_SYNC_TABLES.map((table) => ({ id: `syncedAtMigration:${table}:v1`, timestamp: 1 }))
		);
		const remoteDocs = Array.from({ length: 40 }, (_, index) => remoteDoc(index));
		await seedLocal(Array.from({ length: 38 }, (_, index) => index));
		await configureIdRangeFirestore(remoteDocs);

		const result = await syncAll(USER_ID);

		expect(result.status).toBe("success");
		expect(result.manifestMismatches).toBeUndefined();
		expect(await db.transactions.where("userId").equals(USER_ID).count()).toBe(40);
	});
});

describe("syncAll — server syncedAt cursors", () => {
	const USER_ID = "sync-server-cursor-test-user";

	beforeEach(async () => {
		await db.accounts.where("userId").equals(USER_ID).delete();
		await db.categories.where("userId").equals(USER_ID).delete();
		await db.transactions.where("userId").equals(USER_ID).delete();
		await db.syncMeta.bulkDelete(coreSyncMetaKeys());
	});

	async function markMigrationDone() {
		await db.syncMeta.bulkPut(
			CORE_SYNC_TABLES.map((table) => ({
				id: `syncedAtMigration:${table}:v1`,
				timestamp: 1,
			}))
		);
	}

	function remoteTransactionDoc(index: number, userId = USER_ID, prefix = "txn-remote") {
		return {
			id: `${prefix}-${index}`,
			data: () => ({
				id: `${prefix}-${index}`,
				userId,
				type: "Expense" as const,
				date: 10_000 + index,
				amount: index,
				accountId: "acc-1",
				updatedAt: 20_000 + index,
				syncedAt: firestoreTimestamp(index),
			}),
		};
	}

	async function configurePaginatedPull(
		tableName: (typeof CORE_SYNC_TABLES)[number],
		docs: ReturnType<typeof remoteTransactionDoc>[],
		options: { failOnPage?: number; userId?: string; delayPageMs?: number } = {}
	) {
		const { firestore, mockSet } = await configureEmptySyncMocks();
		const syncUserId = options.userId ?? USER_ID;
		let documentReads = 0;
		const pageCalls: string[][] = [];
		const tableCalls: Record<string, number> = {};

		vi.mocked(firestore.where).mockImplementation(((
			field: string,
			operator: string,
			value: unknown
		) => ({
			type: "where",
			field,
			operator,
			value,
		})) as typeof firestore.where);
		vi.mocked(firestore.orderBy).mockImplementation(((field: string) => ({
			type: "orderBy",
			field,
		})) as typeof firestore.orderBy);
		vi.mocked(firestore.limit).mockImplementation(((count: number) => ({
			type: "limit",
			count,
		})) as typeof firestore.limit);
		vi.mocked(firestore.startAfter).mockImplementation(((docSnap: unknown) => ({
			type: "startAfter",
			docSnap,
		})) as typeof firestore.startAfter);
		vi.mocked(firestore.query).mockImplementation(((
			ref: { path?: string },
			...constraints: unknown[]
		) => ({
			path: ref.path,
			constraints,
		})) as unknown as typeof firestore.query);
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const queryRef = ref as { path?: string; constraints?: unknown[] };
			const path = queryRef.path;
			if (path !== `users/${syncUserId}/${tableName}`) {
				return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			tableCalls[tableName] = (tableCalls[tableName] ?? 0) + 1;
			if (options.failOnPage === tableCalls[tableName]) {
				throw new Error(`Injected ${tableName} page failure`);
			}
			if (options.delayPageMs) {
				await new Promise((resolve) => setTimeout(resolve, options.delayPageMs));
			}

			const constraints = queryRef.constraints ?? [];
			const whereConstraint = constraints.find(
				(constraint): constraint is { operator: string; value: unknown } =>
					typeof constraint === "object" &&
					constraint !== null &&
					(constraint as { type?: unknown }).type === "where"
			);
			const limitConstraint = constraints.find(
				(constraint): constraint is { count: number } =>
					typeof constraint === "object" &&
					constraint !== null &&
					(constraint as { type?: unknown }).type === "limit"
			);
			const startAfterConstraint = constraints.find(
				(constraint): constraint is { docSnap: ReturnType<typeof remoteTransactionDoc> } =>
					typeof constraint === "object" &&
					constraint !== null &&
					(constraint as { type?: unknown }).type === "startAfter"
			);
			// Real Firestore range filters never match across value types, so a number
			// cursor against Timestamp `syncedAt` values must return nothing here too.
			const cursorValue = whereConstraint?.value as { toMillis?: () => number } | undefined;
			const cursor = typeof cursorValue?.toMillis === "function" ? cursorValue.toMillis() : null;
			const pageSize = limitConstraint?.count ?? docs.length;
			const startAfterDoc = startAfterConstraint?.docSnap;
			const startAfterIndex = startAfterDoc ? docs.indexOf(startAfterDoc) + 1 : 0;
			const pageDocs = docs
				.slice(startAfterIndex)
				.filter((docSnap) => {
					if (!whereConstraint) return true;
					if (cursor === null) return false;
					const syncedAt = (docSnap.data().syncedAt as { toMillis: () => number }).toMillis();
					return whereConstraint.operator === ">=" ? syncedAt >= cursor : syncedAt > cursor;
				})
				.slice(0, pageSize);

			documentReads += pageDocs.length;
			pageCalls.push(pageDocs.map((docSnap) => docSnap.id));
			return { docs: pageDocs } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		return {
			firestore,
			mockSet,
			getDocumentReads: () => documentReads,
			getPageCalls: () => pageCalls,
		};
	}

	it("syncAll_RemoteUpdatedAtBehindLocalCursor_PullsByServerSyncedAt", async () => {
		await markMigrationDone();
		await db.syncMeta.put({ id: "lastSync:accounts", timestamp: 1_000 });
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/accounts`) {
				return {
					docs: [
						{
							id: "acc-android",
							data: () => ({
								id: "acc-android",
								userId: USER_ID,
								title: "Android Cash",
								openingBalance: 500,
								currency: "PKR",
								isArchived: false,
								updatedAt: 940,
								syncedAt: firestoreTimestamp(1_200),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		const result = await syncAll(USER_ID);

		expect(result.status).toBe("success");
		expect(await db.accounts.get("acc-android")).toMatchObject({
			openingBalance: 500,
			updatedAt: 940,
			pendingSync: false,
		});
		expect((await db.syncMeta.get("lastSync:accounts"))?.timestamp).toBe(1_200);
	});

	it("syncAll_RemoteTransactionCreatedAfterLocalCursor_PullsOnNextSync", async () => {
		await markMigrationDone();
		await db.syncMeta.put({ id: "lastSync:transactions", timestamp: 2_000 });
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/transactions`) {
				return {
					docs: [
						{
							id: "txn-created-on-phone",
							data: () => ({
								id: "txn-created-on-phone",
								userId: USER_ID,
								type: "Expense",
								date: 10_000,
								amount: 125,
								accountId: "acc-phone",
								updatedAt: 1_900,
								syncedAt: firestoreTimestamp(2_001),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		const result = await syncAll(USER_ID);

		expect(result.status).toBe("success");
		expect(await db.transactions.get("txn-created-on-phone")).toMatchObject({
			amount: 125,
			pendingSync: false,
		});
		expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBe(2_001);
	});

	it("syncAll_PulledFutureClockRecord_DoesNotRepushOnNextSync", async () => {
		await markMigrationDone();
		const { firestore, mockSet } = await configureEmptySyncMocks();
		let syncAttempt = 1;

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (syncAttempt === 1 && path === `users/${USER_ID}/transactions`) {
				return {
					docs: [
						{
							id: "txn-future-clock",
							data: () => ({
								id: "txn-future-clock",
								userId: USER_ID,
								type: "Expense",
								date: 1_000,
								amount: 75,
								accountId: "acc-1",
								updatedAt: 999_999,
								syncedAt: firestoreTimestamp(2_000),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		await syncAll(USER_ID);
		syncAttempt = 2;
		mockSet.mockClear();
		await syncAll(USER_ID);

		expect(mockSet).not.toHaveBeenCalled();
		expect(await db.transactions.get("txn-future-clock")).toMatchObject({
			amount: 75,
			pendingSync: false,
		});
	});

	it("syncAll_LargeTransactionPull_PaginatesToCompletionWithoutExtraDocumentReads", async () => {
		await markMigrationDone();
		const largeUserId = `${USER_ID}-large`;
		const remoteDocs = Array.from({ length: 7_673 }, (_, index) =>
			remoteTransactionDoc(index + 1, largeUserId, "txn-large")
		);
		const progress: { table: string; totalPulled: number; pulled: number }[] = [];
		const { getDocumentReads, getPageCalls } = await configurePaginatedPull(
			"transactions",
			remoteDocs,
			{ userId: largeUserId }
		);

		try {
			const result = await syncAll(largeUserId, ({ table, totalPulled, pulled }) => {
				if (table === "transactions") progress.push({ table, totalPulled, pulled });
			});

			expect(result.status).toBe("success");
			expect(result.tables?.transactions).toMatchObject({ pulled: 7_673, cursor: 7_673 });
			expect(await db.transactions.where("userId").equals(largeUserId).count()).toBe(7_673);
			expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBe(7_673);
			expect(getPageCalls().filter((page) => page.length > 0).length).toBeGreaterThan(1);
			expect(getDocumentReads()).toBe(remoteDocs.length);
			expect(progress.some((entry) => entry.totalPulled > 0 && entry.totalPulled < 7_673)).toBe(
				true
			);
		} finally {
			await db.syncMeta.delete("lastSync:transactions");
		}
	}, 20_000);

	/**
	 * Drives a promise to completion under fake timers. Each sync scope schedules its own
	 * timeout only once the previous one settles, so a single advance would leave the
	 * later ones pending forever.
	 */
	async function settleWithFakeTimers<T>(pending: Promise<T>): Promise<T> {
		let settled = false;
		void pending.then(
			() => (settled = true),
			() => (settled = true)
		);
		for (let i = 0; i < 200 && !settled; i += 1) {
			await vi.advanceTimersByTimeAsync(5_000);
		}
		return pending;
	}

	it("syncAll_PageSlowerThanSingleRequestBudget_StillCompletes", async () => {
		await markMigrationDone();
		const slowUserId = `${USER_ID}-slow`;
		const remoteDocs = Array.from({ length: 10 }, (_, index) =>
			remoteTransactionDoc(index + 1, slowUserId, "txn-slow")
		);
		// Longer than the 15s single-request budget, well inside the page budget. A phone
		// on a slow connection reading a 500-document page lands exactly here, and used to
		// fail the whole table for it.
		await configurePaginatedPull("transactions", remoteDocs, {
			userId: slowUserId,
			delayPageMs: FIRESTORE_SYNC_TIMEOUT_MS + 5_000,
		});

		// Only setTimeout is faked: fake-indexeddb drives its own async work off other
		// timers, and faking those wedges the Dexie writes this test depends on.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const pending = syncAll(slowUserId);
			const result = await settleWithFakeTimers(pending);

			expect(result.status).toBe("success");
			expect(result.errors).toEqual([]);
			expect(await db.transactions.where("userId").equals(slowUserId).count()).toBe(10);
		} finally {
			vi.useRealTimers();
			await db.syncMeta.delete("lastSync:transactions");
		}
	}, 20_000);

	it("syncAll_PageExceedsPageBudget_ReportsTimeoutInsteadOfHanging", async () => {
		await markMigrationDone();
		const deadUserId = `${USER_ID}-dead`;
		const remoteDocs = Array.from({ length: 10 }, (_, index) =>
			remoteTransactionDoc(index + 1, deadUserId, "txn-dead")
		);
		await configurePaginatedPull("transactions", remoteDocs, {
			userId: deadUserId,
			delayPageMs: FIRESTORE_PAGE_SYNC_TIMEOUT_MS + 5_000,
		});

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const pending = syncAll(deadUserId);
			const result = await settleWithFakeTimers(pending);

			// A genuinely dead connection must still surface, not wait forever.
			expect(result.status).not.toBe("success");
			expect(
				result.errors.some((error) =>
					/timed out while pulling transactions page/i.test(error.message)
				)
			).toBe(true);
		} finally {
			vi.useRealTimers();
			await db.syncMeta.delete("lastSync:transactions");
		}
	}, 20_000);

	it("syncAll_MidPullFailure_PersistsPageProgressAndRetryResumes", async () => {
		await markMigrationDone();
		const midUserId = `${USER_ID}-mid`;
		const remoteDocs = Array.from({ length: 1_200 }, (_, index) =>
			remoteTransactionDoc(index + 1, midUserId, "txn-mid")
		);
		const firstAttempt = await configurePaginatedPull("transactions", remoteDocs, {
			failOnPage: 3,
			userId: midUserId,
		});

		const firstResult = await syncAll(midUserId);

		expect(firstResult.status).toBe("partial");
		expect(firstResult.errors).toEqual([
			expect.objectContaining({
				scope: "transactions",
				phase: "pull",
				message: "Injected transactions page failure",
			}),
		]);
		expect(await db.transactions.where("userId").equals(midUserId).count()).toBe(1_000);
		expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBe(999);
		expect(firstAttempt.getPageCalls()[0]?.[0]).toBe("txn-mid-1");

		const secondAttempt = await configurePaginatedPull("transactions", remoteDocs, {
			userId: midUserId,
		});
		const secondResult = await syncAll(midUserId);

		expect(secondResult.status).toBe("success");
		expect(await db.transactions.where("userId").equals(midUserId).count()).toBe(1_200);
		expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBe(1_200);
		expect(secondAttempt.getPageCalls()[0]?.[0]).toBe("txn-mid-999");
		expect(secondAttempt.getDocumentReads()).toBe(202);
		await db.syncMeta.delete("lastSync:transactions");
	});

	it("syncAll_IdenticalSyncedAtAcrossPageBoundary_PullsEveryTransaction", async () => {
		await markMigrationDone();
		const tieUserId = `${USER_ID}-tie`;
		const remoteDocs = Array.from({ length: 501 }, (_, index) => {
			const id = `txn-tie-${index + 1}`;
			return {
				id,
				data: () => ({
					id,
					userId: tieUserId,
					type: "Expense" as const,
					date: 30_000 + index,
					amount: index + 1,
					accountId: "acc-1",
					updatedAt: 40_000 + index,
					syncedAt: firestoreTimestamp(9_000),
				}),
			};
		});
		const { getPageCalls } = await configurePaginatedPull("transactions", remoteDocs, {
			userId: tieUserId,
		});

		const result = await syncAll(tieUserId);

		expect(result.status).toBe("success");
		expect(result.tables?.transactions).toMatchObject({ pulled: 501, cursor: 9_000 });
		expect(await db.transactions.where("userId").equals(tieUserId).count()).toBe(501);
		expect(
			getPageCalls()
				.filter((page) => page.length > 0)
				.map((page) => page.length)
		).toEqual([500, 1]);
	});

	it("syncAll_LocalNewerRemoteRecord_DoesNotAdvanceCursorPastUnappliedRecord", async () => {
		await markMigrationDone();
		await db.transactions.put({
			id: "txn-remote-2",
			userId: USER_ID,
			type: "Expense",
			date: 10_002,
			amount: 999,
			accountId: "acc-local",
			updatedAt: 50_000,
		});
		const remoteDocs = Array.from({ length: 3 }, (_, index) => remoteTransactionDoc(index + 1));
		await configurePaginatedPull("transactions", remoteDocs);

		const result = await syncAll(USER_ID);
		const localIds = (await db.transactions.where("userId").equals(USER_ID).toArray()).map(
			(txn) => txn.id
		);

		expect(result.status).toBe("success");
		expect(result.tables?.transactions?.pulled).toBe(2);
		expect(await db.transactions.get("txn-remote-2")).toMatchObject({
			amount: 999,
			pendingSync: true,
		});
		expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBe(1);
		expect(localIds).toEqual(
			expect.arrayContaining(["txn-remote-1", "txn-remote-2", "txn-remote-3"])
		);
	});

	it("repairSyncFromFirestore_NullOrMissingSyncedAt_PullsAndRestampsOrphans", async () => {
		await markMigrationDone();
		const { firestore, mockSet } = await configureEmptySyncMocks();

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/transactions`) {
				return {
					docs: [
						{
							id: "txn-null-synced-at",
							data: () => ({
								id: "txn-null-synced-at",
								userId: USER_ID,
								type: "Expense",
								date: 50_000,
								amount: 10,
								accountId: "acc-1",
								updatedAt: 50_000,
								syncedAt: null,
							}),
						},
						{
							id: "txn-missing-synced-at",
							data: () => ({
								id: "txn-missing-synced-at",
								userId: USER_ID,
								type: "Income",
								date: 50_001,
								amount: 25,
								accountId: "acc-1",
								updatedAt: 50_001,
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		const result = await repairSyncFromFirestore(USER_ID, ["transactions"]);

		expect(result).toMatchObject({
			totalRemoteScanned: 2,
			totalPulled: 2,
			totalStamped: 2,
		});
		expect(await db.transactions.get("txn-null-synced-at")).toMatchObject({ amount: 10 });
		expect(await db.transactions.get("txn-missing-synced-at")).toMatchObject({ amount: 25 });
		expect(mockSet).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/transactions/txn-null-synced-at` }),
			expect.objectContaining({ syncedAt: { __type: "serverTimestamp" } }),
			{ merge: true }
		);
		expect(mockSet).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/transactions/txn-missing-synced-at` }),
			expect.objectContaining({ syncedAt: { __type: "serverTimestamp" } }),
			{ merge: true }
		);
	});

	it("repairSyncFromFirestore_CountMismatchFullScan_HealsLocalTransactionsToRemoteTotal", async () => {
		await markMigrationDone();
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getCountFromServer).mockImplementation(
			async (ref) =>
				({
					data: () => ({
						count: (ref as { path?: string }).path?.endsWith("/transactions") ? 2 : 0,
					}),
				}) as unknown as Awaited<ReturnType<typeof firestore.getCountFromServer>>
		);
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/transactions`) {
				return {
					docs: [
						{
							id: "txn-repair-existing",
							data: () => ({
								id: "txn-repair-existing",
								userId: USER_ID,
								type: "Expense",
								date: 60_000,
								amount: 15,
								accountId: "acc-1",
								updatedAt: 60_000,
								syncedAt: firestoreTimestamp(60_000),
							}),
						},
						{
							id: "txn-repair-missing",
							data: () => ({
								id: "txn-repair-missing",
								userId: USER_ID,
								type: "Expense",
								date: 60_001,
								amount: 30,
								accountId: "acc-1",
								updatedAt: 60_001,
								syncedAt: firestoreTimestamp(60_001),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});
		await db.transactions.put({
			id: "txn-repair-existing",
			userId: USER_ID,
			type: "Expense",
			date: 60_000,
			amount: 15,
			accountId: "acc-1",
			updatedAt: 60_000,
		});

		const before = await getSyncBackupCounts(USER_ID);
		expect(before?.tables.find((table) => table.table === "transactions")).toMatchObject({
			local: 1,
			remote: 2,
		});

		const repair = await repairSyncFromFirestore(USER_ID, ["transactions"]);
		const after = await getSyncBackupCounts(USER_ID);

		expect(repair).toMatchObject({ totalRemoteScanned: 2, totalPulled: 1 });
		expect(after?.tables.find((table) => table.table === "transactions")).toMatchObject({
			local: 2,
			remote: 2,
		});
	});

	it("syncAll_MissingManifestBackfill_DetectsInvisibleTransactionGap", async () => {
		await markMigrationDone();
		await withoutSyncDirtyTracking(async () => {
			await db.transactions.put({
				id: "txn-local-only-visible",
				userId: USER_ID,
				type: "Expense",
				date: 70_000,
				amount: 45,
				accountId: "acc-1",
				updatedAt: 70_000,
			});
		});
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getCountFromServer).mockImplementation(
			async (ref) =>
				({
					data: () => ({
						count: (ref as { path?: string }).path?.endsWith("/transactions") ? 2 : 0,
					}),
				}) as unknown as Awaited<ReturnType<typeof firestore.getCountFromServer>>
		);

		const result = await syncAll(USER_ID);

		expect(result.synced).toBe(false);
		expect(result.status).toBe("partial");
		expect(result.manifestMismatches).toEqual([
			expect.objectContaining({
				table: "transactions",
				local: 1,
				remote: 2,
			}),
		]);
		expect(result.errors).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					scope: "transactions",
					message: expect.stringContaining("Firebase manifest reports 2 transactions records"),
				}),
			])
		);
	});

	it("syncAll_StaleManifestCount_RechecksExactCountBeforeReportingMismatch", async () => {
		await markMigrationDone();
		await withoutSyncDirtyTracking(async () => {
			await db.transactions.bulkPut([
				{
					id: "txn-local-a",
					userId: USER_ID,
					type: "Expense",
					date: 80_000,
					amount: 10,
					accountId: "acc-1",
					updatedAt: 80_000,
				},
				{
					id: "txn-local-b",
					userId: USER_ID,
					type: "Expense",
					date: 80_001,
					amount: 20,
					accountId: "acc-1",
					updatedAt: 80_001,
				},
			]);
		});
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getDoc).mockImplementation(async (ref: { path?: string }) => {
			if (ref.path === `users/${USER_ID}/meta/manifest`) {
				return {
					exists: () => true,
					data: () => ({
						tables: {
							transactions: { count: 1, revision: 7 },
						},
					}),
				} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>;
			}

			return {
				exists: () => false,
			} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>;
		});
		vi.mocked(firestore.getCountFromServer).mockImplementation(
			async (ref) =>
				({
					data: () => ({
						count: (ref as { path?: string }).path?.endsWith("/transactions") ? 2 : 0,
					}),
				}) as unknown as Awaited<ReturnType<typeof firestore.getCountFromServer>>
		);
		const manifestSet = vi.fn();
		vi.mocked(firestore.runTransaction).mockImplementation(async (_db, updateFunction) => {
			const transaction = {
				get: vi.fn().mockResolvedValue({
					exists: () => true,
					data: () => ({
						tables: {
							transactions: { count: 1, revision: 7 },
						},
					}),
				}),
				set: manifestSet,
			} as unknown as Parameters<typeof updateFunction>[0];
			return updateFunction(transaction) as unknown as ReturnType<typeof firestore.runTransaction>;
		});

		const result = await syncAll(USER_ID);

		expect(result.status).toBe("success");
		expect(result.manifestMismatches).toBeUndefined();
		expect(firestore.getCountFromServer).toHaveBeenCalledTimes(1);
		expect(manifestSet).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/meta/manifest` }),
			expect.objectContaining({
				tables: expect.objectContaining({
					transactions: expect.objectContaining({ count: 2, revision: 8 }),
				}),
			}),
			{ merge: true }
		);
	});

	it("syncAll_LocalWriteFailure_DoesNotAdvanceCursorPastUnwrittenDocument", async () => {
		await markMigrationDone();
		const remoteDocs = Array.from({ length: 3 }, (_, index) => remoteTransactionDoc(index + 1));
		await configurePaginatedPull("transactions", remoteDocs);
		const originalPut = db.transactions.put.bind(db.transactions);
		const putSpy = vi.spyOn(db.transactions, "put").mockImplementation(((record) => {
			if (record.id === "txn-remote-2") {
				throw new Error("IndexedDB write failed");
			}
			return originalPut(record);
		}) as typeof db.transactions.put);

		const result = await syncAll(USER_ID);
		putSpy.mockRestore();

		expect(result.status).toBe("partial");
		expect(result.errors).toEqual([
			expect.objectContaining({
				scope: "transactions",
				phase: "pull",
				message: "IndexedDB write failed",
			}),
		]);
		expect(await db.transactions.get("txn-remote-1")).toBeTruthy();
		expect(await db.transactions.get("txn-remote-2")).toBeUndefined();
		expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBeUndefined();
	});

	it("syncAll_CategoriesPullFailure_DoesNotBlockTransactionsOrAdvanceCategoryCursor", async () => {
		await markMigrationDone();
		await db.syncMeta.bulkPut([
			{ id: "lastSync:categories", timestamp: 10 },
			{ id: "lastSync:transactions", timestamp: 10 },
		]);
		const { firestore } = await configureEmptySyncMocks();

		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/categories`) {
				throw new Error("Sync timed out while pulling categories");
			}
			if (path === `users/${USER_ID}/transactions`) {
				return {
					docs: [
						{
							id: "txn-after-category-failure",
							data: () => ({
								id: "txn-after-category-failure",
								userId: USER_ID,
								type: "Income",
								date: 2_000,
								amount: 300,
								accountId: "acc-1",
								updatedAt: 2_000,
								syncedAt: firestoreTimestamp(20),
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		const result = await syncAll(USER_ID);

		expect(result.status).toBe("partial");
		expect(result.errors).toEqual([
			expect.objectContaining({
				scope: "categories",
				phase: "pull",
				message: "Sync timed out while pulling categories",
			}),
		]);
		expect(await db.transactions.get("txn-after-category-failure")).toMatchObject({
			amount: 300,
		});
		expect((await db.syncMeta.get("lastSync:categories"))?.timestamp).toBe(10);
		expect((await db.syncMeta.get("lastSync:transactions"))?.timestamp).toBe(20);
	});

	it("syncAll_ServerCursorMigration_IsIdempotentAndPreservesSoftDeletes", async () => {
		await db.accounts.put({
			id: "acc-remote-deleted",
			userId: USER_ID,
			title: "Old Local",
			openingBalance: 100,
			currency: "PKR",
			isArchived: false,
			updatedAt: 1_000,
		});
		await db.accounts.put({
			id: "acc-local-deleted",
			userId: USER_ID,
			title: "Local Tombstone",
			openingBalance: 0,
			currency: "PKR",
			isArchived: false,
			updatedAt: 3_000,
			deletedAt: 3_000,
		});

		const { firestore, mockSet } = await configureEmptySyncMocks();
		let accountMigrationCalls = 0;
		vi.mocked(firestore.getDocs).mockImplementation(async (ref: unknown) => {
			const path = (ref as { path?: string }).path;
			if (path === `users/${USER_ID}/accounts` && accountMigrationCalls === 0) {
				accountMigrationCalls++;
				return {
					docs: [
						{
							id: "acc-remote-deleted",
							data: () => ({
								id: "acc-remote-deleted",
								userId: USER_ID,
								title: "Remote Tombstone",
								openingBalance: 100,
								currency: "PKR",
								isArchived: false,
								updatedAt: 2_000,
								deletedAt: 2_000,
							}),
						},
					],
				} as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
			}

			return { docs: [] } as unknown as Awaited<ReturnType<typeof firestore.getDocs>>;
		});

		await syncAll(USER_ID);
		const firstWriteCount = mockSet.mock.calls.length;
		mockSet.mockClear();
		await syncAll(USER_ID);

		expect(firstWriteCount).toBe(2);
		expect(mockSet).not.toHaveBeenCalled();
		expect(await db.accounts.get("acc-remote-deleted")).toMatchObject({
			title: "Remote Tombstone",
			deletedAt: 2_000,
			pendingSync: false,
		});
		expect(await db.accounts.get("acc-local-deleted")).toMatchObject({
			deletedAt: 3_000,
			pendingSync: false,
		});
		expect(await db.syncMeta.get("syncedAtMigration:accounts:v1")).toBeTruthy();
	});
});

describe("syncAll — dashboard stats sync", () => {
	const USER_ID = "sync-dashboard-stats-test-user";

	beforeEach(async () => {
		await db.dashboardStats.delete(USER_ID);
	});

	it("syncAll_LocalDashboardStatsWithMissingRemote_PushesStatsToFirestore", async () => {
		const localStats = {
			id: USER_ID,
			updatedAt: 10_000,
			balances: { "acc-1": 123 },
			perCurrency: {
				PKR: {
					monthIncome: 100,
					monthExpense: 50,
					trend: [],
				},
			},
			recent: [],
		};
		await db.dashboardStats.put(localStats);

		const { firestore } = await configureEmptySyncMocks();
		const setDocSpy = vi.mocked(firestore.setDoc).mockResolvedValue(undefined);

		await syncAll(USER_ID);

		expect(setDocSpy).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/analytics/dashboard` }),
			localStats
		);
	});

	it("syncAll_RemoteDashboardStatsNewerThanLocal_KeepsLocalDerivedStats", async () => {
		const localStats = {
			id: USER_ID,
			updatedAt: 5_000,
			balances: { "acc-1": 10 },
			perCurrency: {
				PKR: {
					monthIncome: 10,
					monthExpense: 5,
					trend: [],
				},
			},
			recent: [],
		};
		await db.dashboardStats.put(localStats);

		const remoteStats = {
			id: USER_ID,
			updatedAt: 9_000,
			balances: { "acc-1": 999 },
			perCurrency: {
				PKR: {
					monthIncome: 200,
					monthExpense: 100,
					trend: [],
				},
			},
			recent: [],
		};

		const { firestore } = await configureEmptySyncMocks();
		vi.mocked(firestore.getDoc).mockImplementation(async (ref: { path?: string }) => {
			if (ref.path === `users/${USER_ID}/analytics/dashboard`) {
				return {
					exists: () => true,
					data: () => remoteStats,
				} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>;
			}

			return {
				exists: () => false,
			} as unknown as Awaited<ReturnType<typeof firestore.getDoc>>;
		});
		const setDocSpy = vi.mocked(firestore.setDoc).mockResolvedValue(undefined);

		await syncAll(USER_ID);

		expect(await db.dashboardStats.get(USER_ID)).toEqual(localStats);
		expect(setDocSpy).toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/analytics/dashboard` }),
			localStats
		);
	});

	it("syncAll_FailedDashboardStats_SchedulesRetryWithoutPushingStaleSnapshot", async () => {
		const failedStats = {
			id: USER_ID,
			updatedAt: 5_000,
			cacheStatus: "failed" as const,
			cacheError: "previous write failed",
			balances: { "acc-1": 999 },
			perCurrency: {
				PKR: {
					monthIncome: 200,
					monthExpense: 100,
					trend: [],
				},
			},
			recent: [],
		};
		await db.dashboardStats.put(failedStats);

		const { firestore } = await configureEmptySyncMocks();
		const setDocSpy = vi.mocked(firestore.setDoc).mockResolvedValue(undefined);

		await syncAll(USER_ID);
		await flushAnalyticsRecompute(USER_ID);

		expect(setDocSpy).not.toHaveBeenCalledWith(
			expect.objectContaining({ path: `users/${USER_ID}/analytics/dashboard` }),
			expect.objectContaining({ balances: { "acc-1": 999 } })
		);
	});
});

// ─── triggerSync: error code handling ────────────────────────────────────────

describe("triggerSync — error code messages", () => {
	it("triggerSync_ResourceExhausted_SurfacesFriendlyQuotaMessage", async () => {
		// Regression: before fix, resource-exhausted showed the raw Firebase SDK message.
		// After fix, the store surfaces a human-readable message about daily quota.
		const { getFirestoreForUser } = await import("@/lib/db/firebase");

		const quotaError = Object.assign(new Error("Quota exceeded."), {
			code: "resource-exhausted",
			name: "FirebaseError",
		});
		vi.mocked(getFirestoreForUser).mockRejectedValueOnce(quotaError);

		// Reset store state before test
		useSyncStore.setState({ syncing: false, error: null, lastSync: null });

		await useSyncStore.getState().triggerSync("user-quota-test");

		const { syncing, error } = useSyncStore.getState();
		expect(syncing).toBe(false);
		expect(error).toBe(FIRESTORE_DAILY_QUOTA_EXCEEDED_MESSAGE);
	});

	it("triggerSync_PermissionDenied_SurfacesFriendlyPermissionMessage", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");

		const permError = Object.assign(new Error("Missing or insufficient permissions."), {
			code: "permission-denied",
			name: "FirebaseError",
		});
		vi.mocked(getFirestoreForUser).mockRejectedValueOnce(permError);

		useSyncStore.setState({ syncing: false, error: null, lastSync: null });

		await useSyncStore.getState().triggerSync("user-perm-test");

		const { error } = useSyncStore.getState();
		expect(error).toContain("permission denied");
	});
});

// ─── syncAll: progress counts ────────────────────────────────────────────────

describe("syncAll — progress counts", () => {
	it("syncAll_NoConfig_ReturnsZeroCounts", async () => {
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		vi.mocked(getFirestoreForUser).mockResolvedValueOnce(null);

		const result = await syncAll("user-no-cfg");
		expect(result.synced).toBe(false);
		expect(result.totalPushed).toBe(0);
		expect(result.totalPulled).toBe(0);
	});

	it("triggerSync_Success_StoresLastSyncResultWithCounts", async () => {
		// After a successful sync, lastSyncResult in the store must reflect the
		// pushed/pulled counts returned by syncAll.
		const { getFirestoreForUser } = await import("@/lib/db/firebase");
		vi.mocked(getFirestoreForUser).mockReset();
		await configureEmptySyncMocks();

		useSyncStore.setState({ syncing: false, error: null, lastSync: null, lastSyncResult: null });

		await useSyncStore.getState().triggerSync("user-counts-test");

		const { lastSyncResult } = useSyncStore.getState();
		expect(lastSyncResult).not.toBeNull();
		expect(typeof lastSyncResult?.totalPushed).toBe("number");
		expect(typeof lastSyncResult?.totalPulled).toBe("number");
	});
});
