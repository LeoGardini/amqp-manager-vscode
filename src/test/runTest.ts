import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
	const workspace = await mkdtemp(path.join(tmpdir(), "amqp-manager-test-"));
	try {
		const extensionDevelopmentPath = path.resolve(__dirname, "../../../");
		const extensionTestsPath = path.resolve(__dirname, "./suite/index");
		await runTests({
			extensionDevelopmentPath,
			extensionTestsPath,
			launchArgs: [workspace],
		});
	} catch (error) {
		console.error("Failed to run VS Code integration tests.", error);
		process.exitCode = 1;
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
}

void main();
