export interface SavedConnectionProfile {
	id: string;
	name: string;
	managementUrl: string;
	amqpUrl: string;
	vhost: string;
	username: string;
	tls: boolean;
	timeoutMs: number;
	rejectUnauthorized: boolean;
}

export interface ConnectionProfileDraft {
	name: string;
	managementUrl: string;
	amqpUrl: string;
	vhost: string;
	username: string;
	password: string;
	tls: boolean;
	timeoutMs: number;
	rejectUnauthorized: boolean;
}

export interface ConnectionSummary extends SavedConnectionProfile {
	hasSecret: boolean;
}

export interface ConnectionSecret {
	password: string;
	/** Percent-encoded user info from a previously supplied AMQP URL. */
	amqpUsername?: string;
	amqpPassword?: string;
}

export interface ResolvedConnectionProfile {
	profile: SavedConnectionProfile;
	secret: ConnectionSecret;
}

export interface ExtensionSettings {
	defaultConnection: string;
	autoRefreshSeconds: number;
	requestTimeoutMs: number;
	confirmDestructiveActions: boolean;
}

export interface ConnectionHealth {
	connectionId: string;
	management: HealthProbe;
	amqp: HealthProbe;
	timestamp: string;
}

export interface HealthProbe {
	ok: boolean;
	message: string;
	latencyMs?: number;
}
