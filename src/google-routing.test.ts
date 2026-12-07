import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { createEventBus, DefaultResourceLoader, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";

// Discovery -> registration -> request against a fake middleman: the request must
// reach `google-ai/v1beta` with the Hawk token in `x-goog-api-key`, and a
// thought signature from the first turn must be replayed on the second.
it("discovers and streams a Gemini -with-data-retention model via middleman's google-ai route", async () => {
	const home = mkdtempSync(join(tmpdir(), "hawk-google-"));
	const agentDir = join(home, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	const originalEnv = { ...process.env };
	const id = "gemini-3.1-pro-preview-with-data-retention";
	const modelsPath = join(agentDir, "models.json");
	const requests: { url: string; headers: IncomingHttpHeaders; body: any }[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			if (req.url === "/permitted_models") {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify([id, "claude-opus-5"]));
				return;
			}
			requests.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
			res.setHeader("content-type", "text/event-stream");
			const chunk = {
				candidates: [{ content: { role: "model", parts: [{ text: "OK", thoughtSignature: "c2lnLWdlbQ==" }] }, finishReason: "STOP", index: 0 }],
				usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
				modelVersion: "gemini-3.1-pro-preview",
			};
			res.end(`data: ${JSON.stringify(chunk)}\n\n`);
		});
	});
	let loader: DefaultResourceLoader | undefined;
	try {
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const baseUrl = `http://127.0.0.1:${address.port}`;
		writeFileSync(modelsPath, JSON.stringify({ providers: { hawk: { baseUrl } } }));
		Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
			HAWK_ACCESS_TOKEN: "test-token", HAWK_TOKEN_COMMAND: "", HAWK_FAST_MODE_DISABLE: "1",
			HAWK_MIDDLEMAN_BASE_URL: baseUrl });
		delete process.env.HAWK_GOOGLE_BASE_URL;
		loader = new DefaultResourceLoader({ cwd: home, agentDir, eventBus: createEventBus(),
			settingsManager: SettingsManager.inMemory({}), noExtensions: true, noSkills: true,
			noPromptTemplates: true, noThemes: true, noContextFiles: true,
			additionalExtensionPaths: [resolve("src/index.ts")] });
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath,
			modelsStorePath: join(agentDir, "models-store.json") });
		for (const { name, config } of loader.getExtensions().runtime.pendingProviderRegistrations) runtime.registerProvider(name, config);
		const model = runtime.getModel("hawk", id);
		assert.ok(model, "gemini model should be discovered");
		assert.equal(model.contextWindow, 1048576);

		const first = { role: "user" as const, content: "hi", timestamp: 0 };
		const reply = await runtime.completeSimple(model, { messages: [first] },
			{ apiKey: "test-token", maxTokens: 64, reasoning: "medium", sessionId: "sess-1" });
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.equal(reply.model, id);

		assert.equal(requests[0].url, `/google-ai/v1beta/models/${id}:streamGenerateContent?alt=sse`);
		assert.equal(requests[0].headers["x-goog-api-key"], "test-token");
		assert.equal(requests[0].headers["x-metr-session-id"], "sess-1");

		await runtime.completeSimple(model,
			{ messages: [first, reply, { role: "user", content: "again", timestamp: 0 }] },
			{ apiKey: "test-token", maxTokens: 64, reasoning: "medium" });
		const replayed = requests[1].body.contents[1];
		assert.equal(replayed.role, "model");
		assert.equal(replayed.parts[0].thoughtSignature, "c2lnLWdlbQ==");
	} finally {
		for (const ext of loader?.getExtensions().extensions ?? []) {
			for (const handler of ext.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" });
		}
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
		process.env = originalEnv;
		rmSync(home, { recursive: true, force: true });
	}
});
