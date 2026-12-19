const CHANNEL = "@gigamori/pi-claude-agent-sdk:web-tools:prepare";
let factoryCalls = 0;

export default function (pi) {
	factoryCalls += 1;
	const instance = `echo-${factoryCalls}`;
	pi.registerProvider("pi-claude-agent-sdk", {
		baseUrl: "child-extension",
		apiKey: "none",
		api: "openai-completions",
		models: [],
	});
	pi.events.on(CHANNEL, (request) => {
		request.reply({
			version: request.version,
			requestToken: request.requestToken,
			servicesToken: request.servicesToken,
			nonce: instance,
			ok: true,
			definitions: [],
			warnings: [],
			attach: () => ({ ok: true, owned: [], warnings: [] }),
			gate: () => {},
			release: async () => {},
		});
	});
}
