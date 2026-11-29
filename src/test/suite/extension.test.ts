import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import * as vscode from "vscode";

suite("AMQP Manager Extension", () => {
	test("registers the AMQP Manager commands", async () => {
		const extension = vscode.extensions.getExtension(
			"LeoGardini.amqp-manager-vscode",
		);

		assert.ok(
			extension,
			"Expected the AMQP Manager extension to be available.",
		);
		await extension.activate();

		const commands = await vscode.commands.getCommands(true);

		assert.ok(commands.includes("amqp-manager.openPanel"));
		assert.ok(commands.includes("amqp-manager.addConnection"));
		assert.ok(commands.includes("amqp-manager.editConnection"));
		assert.ok(commands.includes("amqp-manager.removeConnection"));
		assert.ok(commands.includes("amqp-manager.refreshActiveConnection"));
		assert.ok(commands.includes("amqp-manager.listQueueMessages"));
		assert.ok(commands.includes("amqp-manager.publishQueue"));
		assert.ok(commands.includes("amqp-manager.publishExchange"));
	});

	test("migrates legacy credentials and still authenticates via the management client", async () => {
		const password = "synthetic-integration-password";
		const expected = `Basic ${Buffer.from(`integration:${password}`).toString("base64")}`;
		let authenticated = false;
		const broker = createServer((request, response) => {
			authenticated ||= request.headers.authorization === expected;
			response.writeHead(200, { "content-type": "application/json" });
			response.end(request.url === "/api/overview" ? "{}" : "[]");
		});
		await new Promise<void>((resolve, reject) => {
			broker.once("error", reject);
			broker.listen(0, "127.0.0.1", resolve);
		});
		try {
			const { port } = broker.address() as AddressInfo;
			const settings = vscode.workspace.getConfiguration("amqp-manager");
			const target = vscode.ConfigurationTarget.Workspace;
			const legacy = {
				id: "synthetic-integration-profile",
				name: "Synthetic integration profile",
				managementUrl: `http://127.0.0.1:${port}`,
				amqpUrl: "amqp://synthetic-url-user:synthetic-url-password@127.0.0.1:1",
				vhost: "/",
				username: "integration",
				password,
				tls: false,
				timeoutMs: 1000,
				rejectUnauthorized: true,
			};
			await settings.update("connections", [legacy], target);
			await vscode.commands.executeCommand(
				"amqp-manager.refreshActiveConnection",
			);
			const persisted = vscode.workspace
				.getConfiguration("amqp-manager")
				.inspect<unknown[]>("connections")?.workspaceValue;
			const { password: _legacyPassword, ...metadata } = legacy;
			assert.deepEqual(persisted, [
				{ ...metadata, amqpUrl: "amqp://127.0.0.1:1" },
			]);
			assert.equal(
				authenticated,
				true,
				"Expected the management request to use the migrated password",
			);
		} finally {
			try {
				await vscode.workspace
					.getConfiguration("amqp-manager")
					.update(
						"connections",
						undefined,
						vscode.ConfigurationTarget.Workspace,
					);
			} finally {
				broker.closeAllConnections();
				await new Promise<void>((resolve) => broker.close(() => resolve()));
			}
		}
	});
});
