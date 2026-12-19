import process from "node:process";

const mode = process.env.DUMMY_HOOK_MODE ?? "echo";
const SPLIT_OUTPUT = Buffer.from(JSON.stringify({ text: "あ" }), "utf-8");
const SPLIT_AT = SPLIT_OUTPUT.indexOf(0xe3) + 1;
const SPLIT_GAP_MS = 200;

const chunks = [];

process.stdin.on("data", (chunk) => {
	chunks.push(chunk);
});

process.stdin.on("end", () => {
	const input = Buffer.concat(chunks).toString("utf-8");

	if (mode === "sleep") {
		setInterval(() => {}, 1 << 30);
		return;
	}

	if (mode === "split") {
		process.stdout.write(SPLIT_OUTPUT.subarray(0, SPLIT_AT));
		setTimeout(() => {
			process.stdout.write(SPLIT_OUTPUT.subarray(SPLIT_AT));
		}, SPLIT_GAP_MS);
		return;
	}

	if (mode === "stderr") {
		process.stderr.write("dummy warning\n");
	}

	if (mode === "text") {
		process.stdout.write("not json");
		process.exit(0);
	}

	if (mode === "empty") {
		process.exit(0);
	}

	if (mode === "badexit") {
		process.stdout.write(JSON.stringify({ ok: true }));
		process.exit(7);
	}

	if (mode === "context") {
		process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "dummy context" } }));
		process.exit(0);
	}

	if (mode === "env") {
		process.stdout.write(JSON.stringify({ PYTHONDONTWRITEBYTECODE: process.env.PYTHONDONTWRITEBYTECODE ?? null }));
		process.exit(0);
	}

	process.stdout.write(JSON.stringify({ received: input }));
	process.exit(0);
});
