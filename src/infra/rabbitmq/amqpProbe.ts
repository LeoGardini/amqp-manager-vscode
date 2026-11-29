import { connect, credentials } from "amqplib";

import { AppError } from "../../extension/errors";
import type {
	ConnectionSecret,
	HealthProbe,
	SavedConnectionProfile,
} from "../../extension/types/connection";

export class AmqpProbeError extends AppError {
	constructor(message: string) {
		super(message, "amqp_probe_error");
		this.name = "AmqpProbeError";
	}
}

export async function probeAmqp(
	profile: SavedConnectionProfile,
	secret: ConnectionSecret,
): Promise<HealthProbe> {
	const startedAt = Date.now();

	try {
		const url = new URL(profile.amqpUrl);
		if (!url.pathname || url.pathname === "/") {
			url.pathname = `/${encodeURIComponent(profile.vhost)}`;
		}
		const username =
			secret.amqpUsername === undefined
				? profile.username
				: decodeURIComponent(secret.amqpUsername);
		const password =
			secret.amqpPassword === undefined
				? secret.password
				: decodeURIComponent(secret.amqpPassword);
		const connection = await connect(url.toString(), {
			credentials: credentials.plain(username, password),
			timeout: profile.timeoutMs,
			servername: url.hostname,
			rejectUnauthorized: profile.rejectUnauthorized,
		});
		await connection.close();
		return {
			ok: true,
			message: "AMQP connection succeeded.",
			latencyMs: Date.now() - startedAt,
		};
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: "Unable to establish an AMQP connection to the broker.";
		return {
			ok: false,
			message:
				message.includes("CERT") || message.includes("certificate")
					? "TLS validation failed for the AMQP endpoint."
					: message,
			latencyMs: Date.now() - startedAt,
		};
	}
}
