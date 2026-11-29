import { describe, expect, it } from "bun:test";
import type { Memento, SecretStorage } from "vscode";

import { ConnectionStore } from "../../src/extension/services/connectionStore";
import type {
	ConnectionProfileDraft,
	SavedConnectionProfile,
} from "../../src/extension/types/connection";

const draft: ConnectionProfileDraft = {
	name: "Synthetic broker",
	managementUrl: "http://broker.test:15672",
	amqpUrl: "amqp://broker.test:5672",
	vhost: "/",
	username: "operator",
	password: "synthetic test password ",
	tls: false,
	timeoutMs: 1000,
	rejectUnauthorized: true,
};

function harness() {
	const storage = new Map<string, string>();
	const state = new Map<string, unknown>();
	const data = {
		identity: "file:///project-a",
		profiles: [] as unknown[],
		failSettings: false,
		failSecret: false,
		secretWrites: 0,
	};
	const context = {
		secrets: {
			get: async (key) => storage.get(key),
			store: async (key, value) => {
				if (data.failSecret) throw new Error("Mock secret failure");
				data.secretWrites++;
				storage.set(key, value);
			},
			delete: async (key) => {
				storage.delete(key);
			},
		} satisfies Pick<SecretStorage, "get" | "store" | "delete">,
		workspaceState: {
			get: <T>(key: string, fallback?: T) => (state.get(key) as T) ?? fallback,
			keys: () => [...state.keys()],
			update: async (key, value: unknown) => {
				state.set(key, value);
			},
		} as Memento,
	};
	const store = new ConnectionStore(context, {
		identity: () => data.identity,
		read: () => data.profiles,
		write: async (profiles) => {
			if (data.failSettings) throw new Error("Mock settings failure");
			data.profiles = structuredClone(profiles);
		},
		settings: () => ({ defaultConnection: "", requestTimeoutMs: 1000 }),
	});
	return { store, data, storage };
}

describe("workspace connection credentials", () => {
	it("stores only metadata and preserves local auth across a label edit", async () => {
		const { store, data, storage } = harness();
		const profile = await store.saveConnection({
			...draft,
			managementUrl: "http://ignored:unused-http@broker.test:15672",
			amqpUrl: "amqp://transport:p%40ss@broker.test:5672/custom?heartbeat=20",
		});
		expect(data.profiles).toEqual([profile]);
		const serialized = JSON.stringify(data.profiles);
		expect(serialized).not.toContain("password");
		expect(serialized).not.toContain("p%40ss");
		expect(serialized).not.toContain("unused-http");
		expect(profile.amqpUrl).toBe("amqp://broker.test:5672/custom?heartbeat=20");
		expect((await store.resolveConnection(profile.id)).secret).toEqual({
			password: draft.password,
			amqpUsername: "transport",
			amqpPassword: "p%40ss",
		});

		await store.saveConnection(
			{ ...profile, name: "Renamed", password: "" },
			profile.id,
		);
		expect(
			(await store.resolveConnection(profile.id)).secret.amqpPassword,
		).toBe("p%40ss");
		await store.saveConnection(
			{ ...profile, name: "Renamed", password: "new password" },
			profile.id,
		);
		expect((await store.resolveConnection(profile.id)).secret).toEqual({
			password: "new password",
		});
		await store.deleteConnection(profile.id);
		expect(data.profiles).toEqual([]);
		expect(storage.size).toBe(0);
	});

	it("migrates legacy credentials and scrubs URLs and a generated legacy ID", async () => {
		const { store, data } = harness();
		const legacy = {
			...draft,
			managementUrl: "http://old:temporary@broker.test:15672",
			amqpUrl: "amqp://encoded:p%40ss@broker.test:5672",
		};
		const id = [
			"legacy",
			legacy.name,
			legacy.managementUrl,
			legacy.amqpUrl,
			legacy.username,
			legacy.vhost,
		].join(":");
		data.profiles = [{ ...legacy, id }];
		await store.setActiveConnection(id);

		const [summary] = await store.listSummaries();
		expect(summary.hasSecret).toBe(true);
		expect(await store.getActiveConnectionId()).toBe(summary.id);
		expect(JSON.stringify(data.profiles)).not.toMatch(
			/temporary|p%40ss|password/,
		);
		expect((await store.resolveConnection(summary.id)).secret).toEqual({
			password: draft.password,
			amqpUsername: "encoded",
			amqpPassword: "p%40ss",
		});
	});

	it("does not remove legacy settings until secure storage and settings writes succeed", async () => {
		const { store, data } = harness();
		const legacy = { ...draft, id: "legacy-test" };
		data.profiles = [legacy];
		data.failSecret = true;
		await expect(store.listProfiles()).rejects.toThrow("secure storage");
		expect(data.profiles).toEqual([legacy]);
		data.failSecret = false;
		data.failSettings = true;
		await expect(store.listProfiles()).rejects.toThrow(
			"workspace connection profiles",
		);
		expect(data.profiles).toEqual([legacy]);
		expect(data.secretWrites).toBe(1);
		data.failSettings = false;
		const [profile] = await store.listProfiles();
		expect("password" in profile).toBe(false);
		expect(data.secretWrites).toBe(1);
		expect((await store.resolveConnection(profile.id)).secret.password).toBe(
			draft.password,
		);
	});

	it("keeps a cloned profile selectable and accepts re-entered credentials without overwriting the original workspace", async () => {
		const { store, data } = harness();
		const profile = await store.saveConnection(draft);
		data.identity = "file:///project-b";
		expect(await store.listSummaries()).toEqual([
			{ ...profile, hasSecret: false },
		]);
		await expect(store.resolveConnection(profile.id)).rejects.toThrow(
			"No local credentials",
		);
		await store.saveConnection(
			{ ...profile, password: "second workspace" },
			profile.id,
		);
		expect((await store.resolveConnection(profile.id)).secret.password).toBe(
			"second workspace",
		);
		data.identity = "file:///project-a";
		expect((await store.resolveConnection(profile.id)).secret.password).toBe(
			draft.password,
		);
	});

	it("does not reuse a local password if the profile endpoints have changed", async () => {
		const { store, data } = harness();
		const profile = await store.saveConnection(draft);
		const modified: SavedConnectionProfile = {
			...profile,
			managementUrl: "http://other.test:15672",
		};
		await expect(
			store.saveConnection({ ...modified, password: "" }, profile.id),
		).rejects.toThrow("Enter the password again");
		data.profiles = [modified];
		expect(await store.hasSecret(profile.id)).toBe(false);
		await expect(store.resolveConnection(profile.id)).rejects.toThrow(
			"No local credentials",
		);
		data.profiles = [profile];
		expect((await store.resolveConnection(profile.id)).secret.password).toBe(
			draft.password,
		);
	});

	it("restores the existing password if an edit cannot write the profile", async () => {
		const { store, data } = harness();
		const profile = await store.saveConnection(draft);
		data.failSettings = true;
		await expect(
			store.saveConnection({ ...profile, password: "replacement" }, profile.id),
		).rejects.toThrow("workspace connection profiles");
		expect((await store.resolveConnection(profile.id)).secret.password).toBe(
			draft.password,
		);
	});
});
