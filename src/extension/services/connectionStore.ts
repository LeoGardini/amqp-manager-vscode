import { createHash } from "node:crypto";
import type * as vscode from "vscode";

import {
	createSavedConnectionProfile,
	splitConnectionUrl,
	toConnectionSummary,
} from "../connectionProfile";
import { MissingConnectionError, ValidationError } from "../errors";
import type {
	ConnectionProfileDraft,
	ConnectionSecret,
	ConnectionSummary,
	ResolvedConnectionProfile,
	SavedConnectionProfile,
} from "../types/connection";

const ACTIVE_CONNECTION_KEY = "amqp-manager.activeConnectionId";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getOptionalString(
	value: Record<string, unknown>,
	key: string,
): string | undefined {
	const candidate = value[key];
	return typeof candidate === "string" && candidate.trim().length > 0
		? candidate.trim()
		: undefined;
}

function getOptionalBoolean(
	value: Record<string, unknown>,
	key: string,
): boolean | undefined {
	return typeof value[key] === "boolean" ? value[key] : undefined;
}

function getOptionalNumber(
	value: Record<string, unknown>,
	key: string,
): number | undefined {
	const candidate = value[key];
	return typeof candidate === "number" && Number.isFinite(candidate)
		? candidate
		: undefined;
}

function createLegacyConnectionId(profile: {
	name: string;
	managementUrl: string;
	amqpUrl: string;
	username: string;
	vhost: string;
}): string {
	return [
		"legacy",
		profile.name,
		profile.managementUrl,
		profile.amqpUrl,
		profile.username,
		profile.vhost,
	].join(":");
}

export interface ConnectionWorkspace {
	identity(): string | undefined;
	read(): unknown;
	write(profiles: SavedConnectionProfile[]): Thenable<void>;
	settings(): { defaultConnection: string; requestTimeoutMs: number };
}

function credentialBinding(profile: SavedConnectionProfile): string {
	return JSON.stringify([
		profile.managementUrl,
		profile.amqpUrl,
		profile.username,
		profile.vhost,
		profile.tls,
		profile.rejectUnauthorized,
	]);
}

interface WorkspaceProfile {
	profile: SavedConnectionProfile;
	legacySecret?: ConnectionSecret;
	needsMigration: boolean;
	previousId?: string;
}

export class ConnectionStore {
	private pending: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly context: {
			secrets: Pick<vscode.SecretStorage, "get" | "store" | "delete">;
			workspaceState: vscode.Memento;
		},
		private readonly workspace: ConnectionWorkspace,
	) {}

	async listProfiles(): Promise<SavedConnectionProfile[]> {
		return this.serialize(() => this.readProfiles());
	}

	async listSummaries(): Promise<ConnectionSummary[]> {
		return this.serialize(async () => {
			const profiles = await this.readProfiles();
			return Promise.all(
				profiles.map(async (profile) =>
					toConnectionSummary(profile, Boolean(await this.readSecret(profile))),
				),
			);
		});
	}

	async hasSecret(connectionId: string): Promise<boolean> {
		return this.serialize(async () => {
			const profile = (await this.readProfiles()).find(
				({ id }) => id === connectionId,
			);
			return Boolean(profile && (await this.readSecret(profile)));
		});
	}

	async saveConnection(
		draft: ConnectionProfileDraft,
		existingId?: string,
	): Promise<SavedConnectionProfile> {
		const profile = await this.serialize(async () => {
			const profiles = await this.readProfiles();
			const existing = profiles.find((item) => item.id === existingId);
			if (existingId && !existing) {
				throw new MissingConnectionError(
					"The selected RabbitMQ connection no longer exists.",
				);
			}
			const previous = existing
				? await this.readSecretValue(existing.id)
				: undefined;
			const oldSecret = existing
				? this.parseSecret(existing, previous)
				: undefined;
			const password = draft.password || oldSecret?.password || "";
			const profile = createSavedConnectionProfile(
				{ ...draft, password },
				existingId,
			);
			const amqp = splitConnectionUrl(draft.amqpUrl, "AMQP URL");
			if (
				!draft.password &&
				existing &&
				credentialBinding(existing) !== credentialBinding(profile)
			) {
				throw new ValidationError(
					"Enter the password again when changing endpoints, identity, or TLS settings.",
				);
			}
			const hasAmqpAuth =
				amqp.username !== undefined || amqp.password !== undefined;
			const keepAmqpAuth = !draft.password && !hasAmqpAuth;
			const secret: ConnectionSecret = {
				password,
				amqpUsername: hasAmqpAuth
					? (amqp.username ?? "")
					: keepAmqpAuth
						? oldSecret?.amqpUsername
						: undefined,
				amqpPassword: hasAmqpAuth
					? (amqp.password ?? "")
					: keepAmqpAuth
						? oldSecret?.amqpPassword
						: undefined,
			};
			const next = profiles.filter((item) => item.id !== profile.id);
			next.push(profile);
			next.sort((left, right) => left.name.localeCompare(right.name));

			await this.writeSecret(profile, secret);
			try {
				await this.writeProfiles(next);
			} catch (error) {
				if (previous !== undefined) {
					await this.writeSecretValue(profile.id, previous);
				} else {
					await this.deleteSecret(profile.id);
				}
				throw error;
			}
			return profile;
		});

		if (!(await this.getActiveConnectionId())) {
			await this.setActiveConnection(profile.id);
		}
		return profile;
	}

	async deleteConnection(connectionId: string): Promise<void> {
		await this.serialize(async () => {
			const profiles = await this.readProfiles();
			const next = profiles.filter((item) => item.id !== connectionId);
			await this.writeProfiles(next);
			if (
				this.context.workspaceState.get(ACTIVE_CONNECTION_KEY) === connectionId
			) {
				await this.context.workspaceState.update(
					ACTIVE_CONNECTION_KEY,
					next[0]?.id,
				);
			}
			await this.deleteSecret(connectionId);
		});
	}

	async getById(
		connectionId: string,
	): Promise<SavedConnectionProfile | undefined> {
		const profiles = await this.listProfiles();
		return profiles.find((profile) => profile.id === connectionId);
	}

	async setActiveConnection(connectionId: string): Promise<void> {
		await this.context.workspaceState.update(
			ACTIVE_CONNECTION_KEY,
			connectionId,
		);
	}

	/**
	 * Clears the active connection selection without touching the saved profiles.
	 */
	async clearActiveConnection(): Promise<void> {
		await this.context.workspaceState.update(ACTIVE_CONNECTION_KEY, undefined);
	}

	/**
	 * Returns a valid active connection id, falling back to the configured default
	 * and automatically dropping stale selections.
	 */
	async getActiveConnectionId(): Promise<string | undefined> {
		const profiles = await this.listProfiles();
		const storedActive = this.context.workspaceState.get<string | undefined>(
			ACTIVE_CONNECTION_KEY,
		);
		if (
			storedActive &&
			profiles.some((profile) => profile.id === storedActive)
		) {
			return storedActive;
		}
		if (storedActive) {
			await this.clearActiveConnection();
		}

		const settings = this.workspace.settings();
		if (!settings.defaultConnection) {
			return profiles[0]?.id;
		}

		return (
			profiles.find(
				(profile) =>
					profile.id === settings.defaultConnection ||
					profile.name === settings.defaultConnection,
			)?.id ?? profiles[0]?.id
		);
	}

	async resolveConnection(
		connectionId?: string,
	): Promise<ResolvedConnectionProfile> {
		const targetId = connectionId ?? (await this.getActiveConnectionId());
		if (!targetId) {
			throw new MissingConnectionError();
		}

		return this.serialize(async () => {
			const profile = (await this.readProfiles()).find(
				(item) => item.id === targetId,
			);
			if (!profile) {
				throw new MissingConnectionError(
					"The selected RabbitMQ connection no longer exists.",
				);
			}
			const secret = await this.readSecret(profile);
			if (!secret) {
				throw new MissingConnectionError(
					"No local credentials for this RabbitMQ connection. Edit the connection to set a password.",
				);
			}
			return { profile, secret };
		});
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const next = this.pending.then(operation);
		this.pending = next.catch(() => undefined);
		return next;
	}

	private secretKey(connectionId: string): string {
		const uri = this.workspace.identity();
		if (!uri) {
			throw new MissingConnectionError(
				"Open a workspace folder to save RabbitMQ connections.",
			);
		}
		const key = createHash("sha256")
			.update(JSON.stringify([uri, connectionId]))
			.digest("hex");
		return `amqp-manager.connection.${key}`;
	}

	private async readSecret(
		profile: SavedConnectionProfile,
	): Promise<ConnectionSecret | undefined> {
		return this.parseSecret(profile, await this.readSecretValue(profile.id));
	}

	private async readSecretValue(id: string): Promise<string | undefined> {
		const key = this.secretKey(id);
		try {
			return await this.context.secrets.get(key);
		} catch {
			throw new ValidationError(
				"Could not read RabbitMQ credentials from VS Code secure storage.",
			);
		}
	}

	private parseSecret(
		profile: SavedConnectionProfile,
		value: string | undefined,
	): ConnectionSecret | undefined {
		if (value === undefined) {
			return undefined;
		}
		try {
			const { binding, secret } = JSON.parse(value) as {
				binding: string;
				secret: ConnectionSecret;
			};
			// Do not send a local password to a broker substituted in shared settings.
			if (binding !== credentialBinding(profile)) {
				return undefined;
			}
			if (typeof secret?.password !== "string" || !secret.password) {
				throw new Error();
			}
			return secret;
		} catch {
			throw new ValidationError(
				"Could not read RabbitMQ credentials from VS Code secure storage.",
			);
		}
	}

	private async writeSecret(
		profile: SavedConnectionProfile,
		secret: ConnectionSecret,
	): Promise<void> {
		await this.writeSecretValue(
			profile.id,
			JSON.stringify({ binding: credentialBinding(profile), secret }),
		);
	}

	private async writeSecretValue(id: string, value: string): Promise<void> {
		const key = this.secretKey(id);
		try {
			await this.context.secrets.store(key, value);
		} catch {
			throw new ValidationError(
				"Could not save RabbitMQ credentials to VS Code secure storage.",
			);
		}
	}

	private async deleteSecret(connectionId: string): Promise<void> {
		const key = this.secretKey(connectionId);
		try {
			await this.context.secrets.delete(key);
		} catch {
			throw new ValidationError(
				"Could not remove RabbitMQ credentials from VS Code secure storage.",
			);
		}
	}

	private async readProfiles(): Promise<SavedConnectionProfile[]> {
		if (!this.workspace.identity()) {
			return [];
		}

		const raw = this.workspace.read() ?? [];
		if (!Array.isArray(raw)) {
			throw new ValidationError(
				"RabbitMQ workspace connections must be a list of profiles.",
			);
		}
		const entries = raw.map((value) => this.normalizeProfile(value));
		const profiles = entries.map(({ profile }) => profile);
		if (new Set(profiles.map(({ id }) => id)).size !== profiles.length) {
			throw new ValidationError(
				"RabbitMQ workspace connection IDs must be unique.",
			);
		}

		if (entries.some((entry) => entry.needsMigration)) {
			// Do not remove legacy credentials from settings until secure storage succeeds.
			// A retry after a settings write failure keeps any already-migrated secret.
			for (const { profile, legacySecret } of entries) {
				if (legacySecret && !(await this.readSecret(profile))) {
					await this.writeSecret(profile, legacySecret);
				}
			}

			await this.writeProfiles(profiles);
			const active = this.context.workspaceState.get<string>(
				ACTIVE_CONNECTION_KEY,
			);
			const renamed = entries.find(
				(entry) => entry.previousId && entry.previousId === active,
			);
			if (renamed) {
				await this.setActiveConnection(renamed.profile.id);
			}
		}
		return profiles;
	}

	private async writeProfiles(
		profiles: SavedConnectionProfile[],
	): Promise<void> {
		if (!this.workspace.identity()) {
			throw new MissingConnectionError(
				"Open a workspace folder to save RabbitMQ connections.",
			);
		}
		try {
			await this.workspace.write(profiles);
		} catch {
			throw new ValidationError(
				"Could not update the RabbitMQ workspace connection profiles.",
			);
		}
	}

	private normalizeProfile(value: unknown): WorkspaceProfile {
		if (!isRecord(value)) {
			throw new ValidationError(
				"A RabbitMQ workspace connection profile is invalid.",
			);
		}

		const name = getOptionalString(value, "name");
		const rawManagementUrl =
			getOptionalString(value, "managementUrl") ??
			getOptionalString(value, "managementApiUrl") ??
			getOptionalString(value, "url");
		const rawAmqpUrl =
			getOptionalString(value, "amqpUrl") ??
			getOptionalString(value, "amqpUri");
		const username = getOptionalString(value, "username");
		const vhost = getOptionalString(value, "vhost");
		if (!(name && rawManagementUrl && rawAmqpUrl && username && vhost)) {
			throw new ValidationError(
				"A RabbitMQ workspace connection profile is missing required metadata.",
			);
		}
		const management = splitConnectionUrl(rawManagementUrl, "Management URL");
		const amqp = splitConnectionUrl(rawAmqpUrl, "AMQP URL");
		const rawId = getOptionalString(value, "id");
		const legacyId = createLegacyConnectionId({
			name,
			managementUrl: rawManagementUrl,
			amqpUrl: rawAmqpUrl,
			username,
			vhost,
		});
		const hasUrlAuth = Boolean(
			management.username ||
				management.password ||
				amqp.username ||
				amqp.password,
		);
		const safeId =
			hasUrlAuth && (!rawId || rawId === legacyId)
				? createLegacyConnectionId({
						name,
						managementUrl: management.url,
						amqpUrl: amqp.url,
						username,
						vhost,
					})
				: (rawId ?? legacyId);
		const password =
			typeof value.password === "string" && value.password
				? value.password
				: management.password
					? decodeUrlPassword(management.password)
					: amqp.password
						? decodeUrlPassword(amqp.password)
						: undefined;

		return {
			profile: {
				id: safeId,
				name,
				managementUrl: management.url,
				amqpUrl: amqp.url,
				vhost,
				username,
				tls:
					getOptionalBoolean(value, "tls") ??
					management.url.startsWith("https"),
				timeoutMs:
					getOptionalNumber(value, "timeoutMs") ??
					this.workspace.settings().requestTimeoutMs,
				rejectUnauthorized:
					getOptionalBoolean(value, "rejectUnauthorized") ?? true,
			},
			legacySecret:
				password === undefined
					? undefined
					: {
							password,
							amqpUsername:
								amqp.username ?? (amqp.password !== undefined ? "" : undefined),
							amqpPassword:
								amqp.password ?? (amqp.username !== undefined ? "" : undefined),
						},
			needsMigration: "password" in value || hasUrlAuth,
			previousId:
				safeId !== legacyId && (!rawId || rawId === legacyId)
					? legacyId
					: undefined,
		};
	}
}

function decodeUrlPassword(password: string): string {
	try {
		return decodeURIComponent(password);
	} catch {
		throw new ValidationError(
			"A RabbitMQ URL contains invalid credential encoding.",
		);
	}
}
