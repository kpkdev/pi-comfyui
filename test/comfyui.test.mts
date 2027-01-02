/**
 * Test suite for comfyui.ts — runs the real extension against a mocked
 * ComfyUI HTTP API (global fetch is stubbed; no server needed).
 *
 * Run: npm install && npm test   (Node >= 22.6 for TypeScript type stripping)
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

process.env.COMFYUI_URL = "http://comfy.test:8188";
process.env.COMFYUI_API_KEY = "secret-key";
// keep URL persistence inside the test sandbox, never the real ~/.pi
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
process.env.COMFYUI_URL_FILE = pathJoin(mkdtempSync(pathJoin(tmpdir(), "comfy-urlfile-")), "url.txt");

const here = dirname(fileURLToPath(import.meta.url));
const exampleGraph = JSON.parse(readFileSync(join(here, "../examples/txt2img.api.json"), "utf8"));

// ---------------------------------------------------------------------------
// Mock ComfyUI server state
// ---------------------------------------------------------------------------

const objectInfo: Record<string, any> = {
	CheckpointLoaderSimple: {
		input: { required: { ckpt_name: ["COMBO", { options: ["v1-5-pruned.safetensors", "pony.safetensors"] }] } },
		output: ["MODEL", "CLIP", "VAE"],
		output_name: ["MODEL", "CLIP", "VAE"],
		category: "loaders",
	},
	CLIPTextEncode: {
		input: { required: { text: ["STRING", {}], clip: ["CLIP"] } },
		output: ["CONDITIONING"],
		category: "conditioning",
	},
	EmptyLatentImage: {
		input: { required: { width: ["INT", {}], height: ["INT", {}], batch_size: ["INT", {}] } },
		output: ["LATENT"],
		category: "latent",
	},
	KSampler: {
		input: {
			required: {
				seed: ["INT", {}],
				steps: ["INT", {}],
				cfg: ["FLOAT", {}],
				sampler_name: ["COMBO", { options: ["euler", "euler_ancestral"] }],
				scheduler: ["COMBO", { options: ["normal", "karras"] }],
				denoise: ["FLOAT", {}],
				model: ["MODEL"],
				positive: ["CONDITIONING"],
				negative: ["CONDITIONING"],
				latent_image: ["LATENT"],
			},
		},
		output: ["LATENT"],
		category: "sampling",
	},
	VAEDecode: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } }, output: ["IMAGE"], category: "latent" },
	SaveImage: {
		input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } },
		output: [],
		category: "image",
	},
	SaveAnimatedWEBP: {
		input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } },
		output: [],
		category: "image",
	},
	WildcardNode: {
		input: { required: { anything: ["*"] }, optional: { extra: ["INT", {}] } },
		output: ["IMAGE"],
		category: "custom",
	},
	// Newer ComfyUI serializes COMBO as [[...options], config?] (options inline)
	NewFormatComboNode: {
		input: { required: { choice: [["alpha", "beta"], { tooltip: "pick one" }], image: ["IMAGE"] } },
		output: [],
		category: "custom",
	},
};

const modelsApi: Record<string, unknown> = {
	checkpoints: ["v1-5-pruned.safetensors", { name: "pony.safetensors", path: "pony.safetensors" }],
	loras: ["detail.safetensors"],
	vae: [],
	upscale_models: ["4x-UltraSharp.pth"],
	// no "clip" folder (404) — falls through to text_encoders; same for unet -> diffusion_models
	text_encoders: ["clip_l.safetensors"],
	diffusion_models: ["z_image_turbo.safetensors"],
	embeddings: ["EasyNegative.safetensors"],
};

// Mutable run-control state
const state = {
	serverDown: false,
	modelsApiAvailable: true,
	history: {} as Record<string, any>,
	queue: { queue_running: [] as unknown[], queue_pending: [] as unknown[] },
	pollCounts: {} as Record<string, number>,
	interrupted: 0,
	lastAuthHeader: undefined as string | undefined,
	lastPromptBody: undefined as any,
	requestedUrls: [] as string[],
	uploads: [] as { filename: string; name: string; overwrite: boolean }[],
	uploadedNames: new Set<string>(),
};

function resetState() {
	state.serverDown = false;
	state.modelsApiAvailable = true;
	state.history = {};
	state.queue = { queue_running: [], queue_pending: [] };
	state.pollCounts = {};
	state.interrupted = 0;
	state.lastAuthHeader = undefined;
	state.lastPromptBody = undefined;
	state.requestedUrls = [];
	state.uploads = [];
	state.uploadedNames = new Set();
}

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

(globalThis as any).fetch = async (url: string | URL, init?: any): Promise<Response> => {
	const u = String(url);
	state.requestedUrls.push(u);
	state.lastAuthHeader = init?.headers?.Authorization ?? (init?.headers instanceof Headers ? init.headers.get("Authorization") : undefined);
	if (state.serverDown) throw new Error("fetch failed");
	const json = (obj: any, ok = true, status = 200): Response =>
		({ ok, status, statusText: "X", json: async () => obj, text: async () => JSON.stringify(obj) }) as Response;

	if (u.endsWith("/object_info")) return json(objectInfo);
	if (u.includes("/models/")) {
		if (!state.modelsApiAvailable) return json({}, false, 404);
		const folder = decodeURIComponent(u.split("/models/")[1]);
		if (!(folder in modelsApi)) return json({}, false, 404); // unknown folder -> try next candidate
		return json(modelsApi[folder]);
	}
	if (u.endsWith("/queue")) return json(state.queue);
	if (u.endsWith("/interrupt")) {
		state.interrupted++;
		return json({});
	}
	if (u.endsWith("/upload/image")) {
		// record the upload; emulate ComfyUI's name suffixing when overwrite=false
		const body = init?.body as FormData;
		const orig = (body?.get?.("image") as File | null)?.name ?? "upload.png";
		const overwrite = body?.get?.("overwrite") === "true";
		let name = orig;
		if (!overwrite) {
			let i = 1;
			const dot = orig.lastIndexOf(".");
			const stem = dot > 0 ? orig.slice(0, dot) : orig;
			const ext = dot > 0 ? orig.slice(dot) : "";
			while (state.uploadedNames.has(name)) name = `${stem} (${i++})${ext}`;
		}
		state.uploadedNames.add(name);
		state.uploads.push({ filename: orig, name, overwrite });
		return json({ name, subfolder: "", type: "input" });
	}
	if (u.includes("img.test/")) {
		// remote image fetch for comfy_upload_image
		return {
			ok: true, status: 200, statusText: "OK",
			arrayBuffer: async () => new TextEncoder().encode("remote-image-bytes").buffer,
			headers: new Headers({ "content-disposition": 'attachment; filename="remote.png"' }),
			json: async () => ({}), text: async () => "",
		} as unknown as Response;
	}
	if (u.endsWith("/prompt") && init?.method === "POST") {
		state.lastPromptBody = JSON.parse(init.body);
		const prefix = state.lastPromptBody.prompt["9"]?.inputs?.filename_prefix;
		if (prefix === "REJECT") return json({ prompt_id: "p-reject", node_errors: { "9": { errors: ["boom"] } } });
		const promptId = `p-${prefix ?? "ok"}`;
		state.queue.queue_pending.push([0, promptId, {}, {}, []]);
		return json({ prompt_id: promptId, number: 1, node_errors: {} });
	}
	if (u.includes("/history/")) {
		const id = decodeURIComponent(u.split("/history/")[1]);
		const entry = state.history[id];
		if (!entry) return json({});
		// entries with pollsNeeded only appear after that many polls (simulates
		// a running prompt); entries without it are returned immediately
		if (entry.pollsNeeded !== undefined) {
			state.pollCounts[id] = (state.pollCounts[id] ?? 0) + 1;
			if (state.pollCounts[id] < entry.pollsNeeded) return json({});
			delete entry.pollsNeeded;
		}
		return json({ [id]: entry });
	}
	return json({}, false, 404);
};

// ---------------------------------------------------------------------------
// Extension harness
// ---------------------------------------------------------------------------

let tools: Record<string, any>;
let commands: Record<string, any>;
let events: Record<string, Function>;
let statuses: Record<string, string>;
let notifications: { message: string; level: string }[];

const sentMessages: string[] = [];
const ctx: any = {
	ui: {
		setStatus: (k: string, v: string) => {
			statuses[k] = v;
		},
		notify: (m: string, level: string) => {
			notifications.push({ message: m, level });
		},
	},
	// note: Pi 1.12 has sendUserMessage on the ExtensionAPI (pi), not on ctx — the
	// extension falls back accordingly; the harness provides it on pi below
};

before(async () => {
	const mod = await import("../comfyui.ts");
	const pi: any = {
		registerTool: (t: any) => {
			tools[t.name] = t;
		},
		registerCommand: (name: string, c: any) => {
			commands[name] = c;
		},
		on: (ev: string, fn: Function) => {
			events[ev] = fn;
		},
		sendUserMessage: async (text: string) => {
			sentMessages.push(text);
		},
	};
	tools = {};
	commands = {};
	events = {};
	statuses = {};
	notifications = [];
	mod.default(pi);
});

async function call(name: string, params: any, signal?: any) {
	return tools[name].execute("tc-1", params, signal);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("session_start warms cache and sets status line", async () => {
	resetState();
	await events["session_start"]({}, ctx);
	assert.match(statuses["comfyui"], /^ComfyUI: \d+ nodes$/);
});

test("session_start with server down shows unreachable, tools report per-call error", async () => {
	resetState();
	state.serverDown = true;
	// clear the warmed cache so the next call actually hits the network
	await commands["comfy-refresh"].handler("", ctx);
	await events["session_start"]({}, ctx);
	assert.equal(statuses["comfyui"], "ComfyUI: unreachable");
	const r = await call("comfy_list_nodes", {});
	assert.equal(r.isError, true);
	assert.match(r.content[0].text, /ERROR: cannot reach ComfyUI at http:\/\/comfy\.test:8188/);
});

test("API key is sent as Authorization: Bearer on every request", async () => {
	resetState();
	// prompt_status always fetches (no cache), so this exercises a real request
	await call("comfy_prompt_status", { prompt_id: "p-auth" });
	assert.equal(state.lastAuthHeader, "Bearer secret-key");
});

test("comfy_list_nodes filters by substring and category, marks optional inputs", async () => {
	resetState();
	const r = await call("comfy_list_nodes", { filter: "sampler" });
	assert.match(r.content[0].text, /^KSampler \[sampling\] in:\(seed, steps, .*latent_image\) out:\(LATENT\)$/m);
	const r2 = await call("comfy_list_nodes", { category: "load" });
	assert.match(r2.content[0].text, /CheckpointLoaderSimple \[loaders\]/);
	assert.equal(r2.details.count, 1);
	const r3 = await call("comfy_list_nodes", { filter: "nosuchnode" });
	assert.match(r3.content[0].text, /No nodes match/);
});

test("comfy_list_nodes truncates at 150 with marker", async () => {
	resetState();
	const saved = objectInfo.LotsOfNodes;
	for (let i = 0; i < 200; i++) objectInfo[`Node${String(i).padStart(3, "0")}`] = { category: "bulk", output: [] };
	const r = await call("comfy_list_nodes", { category: "bulk" });
	assert.equal(r.details.truncated, true);
	assert.equal(r.details.count, 200);
	assert.match(r.content[0].text, /__TRUNCATED__/);
	for (let i = 0; i < 200; i++) delete objectInfo[`Node${String(i).padStart(3, "0")}`];
	if (saved !== undefined) objectInfo.LotsOfNodes = saved;
});

test("comfy_node_details renders COMBO lists and NOT INSTALLED", async () => {
	resetState();
	const r = await call("comfy_node_details", { node_names: ["CheckpointLoaderSimple", "GhostNode"] });
	assert.match(r.content[0].text, /ckpt_name: COMBO \[2 values: v1-5-pruned\.safetensors, pony\.safetensors\]/);
	assert.match(r.content[0].text, /GhostNode: NOT INSTALLED/);
	assert.deepEqual(r.details.missing, ["GhostNode"]);
});

test("comfy_list_models uses /models/{folder}, handles string and object entries", async () => {
	resetState();
	const r = await call("comfy_list_models", { type: "checkpoint" });
	assert.match(r.content[0].text, /v1-5-pruned\.safetensors/);
	assert.match(r.content[0].text, /pony\.safetensors/); // object entry -> .name
	const all = await call("comfy_list_models", {});
	assert.match(all.content[0].text, /upscale_model:\n  4x-UltraSharp\.pth/);
	assert.match(all.content[0].text, /vae:\n  \(none\)/);
});

test("comfy_list_models falls back to loader COMBO when /models is unavailable", async () => {
	resetState();
	state.modelsApiAvailable = false;
	const r = await call("comfy_list_models", { type: "checkpoint" });
	assert.match(r.content[0].text, /v1-5-pruned\.safetensors/);
	assert.match(r.content[0].text, /pony\.safetensors/);
});

test("comfy_list_models tries candidate folders (clip -> text_encoders, unet -> diffusion_models)", async () => {
	resetState();
	const r = await call("comfy_list_models", { type: "unet" });
	assert.match(r.content[0].text, /z_image_turbo\.safetensors/);
	const r2 = await call("comfy_list_models", { type: "clip" });
	assert.match(r2.content[0].text, /clip_l\.safetensors/);
});

test("node_details renders inline-format COMBO (new ComfyUI serialization)", async () => {
	resetState();
	const r = await call("comfy_node_details", { node_names: ["NewFormatComboNode"] });
	assert.match(r.content[0].text, /choice: COMBO \[2 values: alpha, beta\]/);
	assert.match(r.content[0].text, /image: IMAGE/);
});

test("validate: inline-format COMBO list is enforced", async () => {
	resetState();
	const g = {
		"1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "pony.safetensors" } },
		"2": { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["1", 2] } },
		"7": { class_type: "KSampler", inputs: { seed: 1, steps: 20, cfg: 8, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["1", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0] } },
		"4": { class_type: "CLIPTextEncode", inputs: { text: "x", clip: ["1", 1] } },
		"5": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["1", 1] } },
		"6": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
		"9": { class_type: "NewFormatComboNode", inputs: { choice: "gamma", image: ["2", 0] } },
	};
	const r = await call("comfy_validate_graph", { graph: g });
	assert.equal(r.details.valid, false);
	assert.match(r.content[0].text, /input "choice" value "gamma" is not in the allowed COMBO list \[alpha, beta\]/);
	// and a valid inline COMBO value passes
	g["9"].inputs.choice = "beta";
	const r2 = await call("comfy_validate_graph", { graph: g });
	assert.equal(r2.details.valid, true);
});

test("validate: example graph is VALID", async () => {
	resetState();
	const r = await call("comfy_validate_graph", { graph: exampleGraph });
	assert.equal(r.content[0].text, "VALID");
	assert.equal(r.details.valid, true);
});

test("validate: scalar on connection input is an ERROR", async () => {
	resetState();
	const g = { ...exampleGraph, "7": { ...exampleGraph["7"], inputs: { ...exampleGraph["7"].inputs, model: "3" } } };
	const r = await call("comfy_validate_graph", { graph: g });
	assert.equal(r.details.valid, false);
	assert.match(r.content[0].text, /input "model" expects a connection of type MODEL — got scalar "3"/);
});

test("validate: link on widget input is an ERROR", async () => {
	resetState();
	const g = { ...exampleGraph, "7": { ...exampleGraph["7"], inputs: { ...exampleGraph["7"].inputs, steps: ["6", 0] } } };
	const r = await call("comfy_validate_graph", { graph: g });
	assert.equal(r.details.valid, false);
	assert.match(r.content[0].text, /input "steps" is a widget input \(INT\) and cannot take a link/);
});

test("validate: malformed link array gets a clear ERROR", async () => {
	resetState();
	const g = { ...exampleGraph, "8": { class_type: "VAEDecode", inputs: { samples: ["7"], vae: ["3", 2] } } };
	const r = await call("comfy_validate_graph", { graph: g });
	assert.match(r.content[0].text, /link must be \["<sourceNodeId>", <outputSlot>\] — got \["7"\]/);
});

test("validate: wildcard input type produces no false type-mismatch warning", async () => {
	resetState();
	const g = {
		"1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "pony.safetensors" } },
		"2": { class_type: "WildcardNode", inputs: { anything: ["1", 0] } },
		"3": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "x" } },
	};
	const r = await call("comfy_validate_graph", { graph: g });
	assert.equal(r.details.valid, true);
	assert.doesNotMatch(r.content[0].text, /expects connection type/);
});

test("validate: COMBO violation, dangling link, slot out of range, unknown input, no sink", async () => {
	resetState();
	const g = {
		"1": { class_type: "Nope" },
		"6": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
		"7": {
			class_type: "KSampler",
			inputs: {
				seed: 1, steps: 20, cfg: 8, sampler_name: "eulr", scheduler: "normal", denoise: 1,
				model: ["3", 0], positive: ["99", 0], negative: ["4", 0], latent_image: ["6", 7], bogus: 1,
			},
		},
	};
	const r = await call("comfy_validate_graph", { graph: g });
	const t = r.content[0].text;
	assert.equal(r.details.valid, false);
	assert.match(t, /unknown class_type "Nope"/);
	assert.match(t, /sampler_name" value "eulr" is not in the allowed COMBO list \[euler, euler_ancestral\]/);
	assert.match(t, /links to unknown node "99"/);
	assert.match(t, /link slot 7 is out of range/);
	assert.match(t, /input "bogus" is not known to this node's spec/);
	assert.match(t, /WARNING: no output\/sink node present/);
});

test("run: success returns /view URLs for images and gifs", async () => {
	resetState();
	state.history["p-webp"] = {
		pollsNeeded: 1,
		status: { status_str: "success", completed: true, messages: [] },
		outputs: { "9": { images: [{ filename: "a.png", subfolder: "", type: "output" }], gifs: [{ filename: "b.webp", subfolder: "sub", type: "output" }] } },
	};
	const g = { ...exampleGraph, "9": { class_type: "SaveAnimatedWEBP", inputs: { images: ["8", 0], filename_prefix: "webp" } } };
	const r = await call("comfy_run_graph", { graph: g, timeout_seconds: 30 });
	assert.equal(r.isError, undefined);
	assert.match(r.content[0].text, /\/view\?filename=a\.png/);
	assert.match(r.content[0].text, /\/view\?filename=b\.webp&subfolder=sub&type=output/);
	assert.equal(r.details.prompt_id, "p-webp");
	assert.equal(r.details.outputs.length, 2);
});

test("run: invalid graph is refused and never queued", async () => {
	resetState();
	const bad = { ...exampleGraph, "9": { class_type: "SaveImage", inputs: { images: ["8", 9], filename_prefix: "x" } } };
	const r = await call("comfy_run_graph", { graph: bad });
	assert.equal(r.isError, true);
	assert.equal(r.details.queued, false);
	assert.match(r.content[0].text, /INVALID — graph refused, not queued/);
	assert.equal(state.lastPromptBody, undefined);
});

test("run: server node_errors are surfaced", async () => {
	resetState();
	const g = { ...exampleGraph, "9": { ...exampleGraph["9"], inputs: { ...exampleGraph["9"].inputs, filename_prefix: "REJECT" } } };
	const r = await call("comfy_run_graph", { graph: g });
	assert.equal(r.isError, true);
	assert.match(r.content[0].text, /server rejected the prompt \(node_errors\)/);
});

test("run: execution error from history is surfaced", async () => {
	resetState();
	state.history["p-err"] = {
		pollsNeeded: 1,
		status: { status_str: "error", messages: [["execution_error", { node_id: "7", node_type: "KSampler", exception_message: "CUDA out of memory" }]] },
		outputs: {},
	};
	const g = { ...exampleGraph, "9": { ...exampleGraph["9"], inputs: { ...exampleGraph["9"].inputs, filename_prefix: "err" } } };
	const r = await call("comfy_run_graph", { graph: g, timeout_seconds: 30 });
	assert.equal(r.isError, true);
	assert.match(r.content[0].text, /EXECUTION ERROR \(prompt_id p-err\)/);
	assert.match(r.content[0].text, /node 7 \(KSampler\): CUDA out of memory/);
});

test("run: timeout returns prompt_id and timed_out, prompt keeps running", async () => {
	resetState();
	state.history["p-slow"] = { pollsNeeded: 999, status: { status_str: "success", completed: true, messages: [] }, outputs: {} };
	const g = { ...exampleGraph, "9": { ...exampleGraph["9"], inputs: { ...exampleGraph["9"].inputs, filename_prefix: "slow" } } };
	const r = await call("comfy_run_graph", { graph: g, timeout_seconds: 1 });
	assert.match(r.content[0].text, /TIMEOUT after 1s/);
	assert.match(r.content[0].text, /comfy_prompt_status/);
	assert.equal(r.details.timed_out, true);
	assert.equal(r.details.prompt_id, "p-slow");
	assert.equal(state.interrupted, 0);
});

test("run: abort sends /interrupt and returns prompt_id", async () => {
	resetState();
	state.history["p-ab"] = { pollsNeeded: 999, status: { status_str: "success", completed: true, messages: [] }, outputs: {} };
	const g = { ...exampleGraph, "9": { ...exampleGraph["9"], inputs: { ...exampleGraph["9"].inputs, filename_prefix: "ab" } } };
	const r = await call("comfy_run_graph", { graph: g, timeout_seconds: 60 }, { aborted: true });
	assert.match(r.content[0].text, /ABORTED — sent \/interrupt/);
	assert.equal(r.details.aborted, true);
	assert.equal(state.interrupted, 1);
});

test("prompt_status: queued, running, success, error, unknown", async () => {
	resetState();
	state.queue.queue_pending.push([0, "p-q", {}, {}, []]);
	let r = await call("comfy_prompt_status", { prompt_id: "p-q" });
	assert.match(r.content[0].text, /QUEUED \(prompt_id p-q\)/);

	state.queue.queue_pending = [];
	state.queue.queue_running.push([0, "p-r", {}, {}, []]);
	r = await call("comfy_prompt_status", { prompt_id: "p-r" });
	assert.match(r.content[0].text, /RUNNING \(prompt_id p-r\)/);

	state.history["p-done"] = {
		status: { status_str: "success", completed: true, messages: [] },
		outputs: { "9": { images: [{ filename: "done.png", subfolder: "", type: "output" }] } },
	};
	r = await call("comfy_prompt_status", { prompt_id: "p-done" });
	assert.match(r.content[0].text, /\/view\?filename=done\.png/);
	assert.equal(r.details.status, "success");

	state.history["p-bad"] = {
		status: { status_str: "error", messages: [["execution_error", { node_id: "9", node_type: "SaveImage", exception_message: "disk full" }]] },
		outputs: {},
	};
	r = await call("comfy_prompt_status", { prompt_id: "p-bad" });
	assert.equal(r.isError, true);
	assert.match(r.content[0].text, /disk full/);

	r = await call("comfy_prompt_status", { prompt_id: "p-nope" });
	assert.match(r.content[0].text, /UNKNOWN \(prompt_id p-nope\)/);
});

test("/comfy-refresh picks up newly installed nodes", async () => {
	resetState();
	const before1 = await call("comfy_list_nodes", { filter: "BrandNew" });
	assert.match(before1.content[0].text, /No nodes match/);
	objectInfo.BrandNewNode = { category: "custom", output: ["IMAGE"] };
	await commands["comfy-refresh"].handler("", ctx);
	assert.match(notifications.at(-1)!.message, /refreshed, \d+ nodes/);
	const after = await call("comfy_list_nodes", { filter: "BrandNew" });
	assert.match(after.content[0].text, /BrandNewNode \[custom\]/);
	delete objectInfo.BrandNewNode;
});

test("/comfy-refresh with server down notifies error and sets unreachable", async () => {
	resetState();
	state.serverDown = true;
	await commands["comfy-refresh"].handler("", ctx);
	assert.equal(notifications.at(-1)!.level, "error");
	assert.equal(statuses["comfyui"], "ComfyUI: unreachable");
});

test("/comfy-init without args shows current URL and usage", async () => {
	resetState();
	await commands["comfy-init"].handler("", ctx);
	assert.match(notifications.at(-1)!.message, /currently http:\/\/comfy\.test:8188/);
	assert.match(notifications.at(-1)!.message, /\/comfy-init <url>/);
});

test("/comfy-init with a valid URL retargets the extension and re-warms the cache", async () => {
	resetState();
	await commands["comfy-init"].handler("http://other-server:9999/", ctx);
	assert.equal(notifications.at(-1)!.level, "info");
	assert.match(notifications.at(-1)!.message, /connected to http:\/\/other-server:9999, \d+ nodes/);
	assert.match(statuses["comfyui"], /^ComfyUI: \d+ nodes$/);
	// tools now hit the new host
	state.requestedUrls = [];
	await call("comfy_list_nodes", { filter: "sampler" });
	assert.ok(state.requestedUrls.every((u) => u.startsWith("http://other-server:9999/")));
	// restore for any later tests
	await commands["comfy-init"].handler("http://comfy.test:8188", ctx);
	assert.match(notifications.at(-1)!.message, /connected to http:\/\/comfy\.test:8188/);
});

test("/comfy-init accepts a leading 'url' keyword", async () => {
	resetState();
	await commands["comfy-init"].handler("url http://keyword-server:7777/", ctx);
	assert.equal(notifications.at(-1)!.level, "info");
	assert.match(notifications.at(-1)!.message, /connected to http:\/\/keyword-server:7777/);
	state.requestedUrls = [];
	await call("comfy_list_nodes", { filter: "sampler" });
	assert.ok(state.requestedUrls.every((u) => u.startsWith("http://keyword-server:7777/")));
	await commands["comfy-init"].handler("http://comfy.test:8188", ctx);
});

test("/comfy-init with an invalid URL is rejected and keeps the old URL", async () => {
	resetState();
	await commands["comfy-init"].handler("not-a-url", ctx);
	assert.equal(notifications.at(-1)!.level, "error");
	assert.match(notifications.at(-1)!.message, /not a valid URL/);
	await commands["comfy-init"].handler("ftp://example.com", ctx);
	assert.match(notifications.at(-1)!.message, /must use http or https/);
	// prove the URL was not switched: clear the cache, go down, and the error
	// message must still name the original server
	state.serverDown = true;
	await commands["comfy-refresh"].handler("", ctx); // clears cache, then fails
	const r = await call("comfy_list_nodes", {});
	assert.equal(r.isError, true);
	assert.match(r.content[0].text, /cannot reach ComfyUI at http:\/\/comfy\.test:8188/);
});

test("/comfy <prompt> injects the request as a user message routed to the skill", async () => {
	resetState();
	sentMessages.length = 0;
	await commands["comfy"].handler("a watercolor cat on a windowsill, 1024px", ctx);
	assert.equal(sentMessages.length, 1);
	assert.match(sentMessages[0], /\[comfyui skill\]/);
	assert.match(sentMessages[0], /a watercolor cat on a windowsill, 1024px/);
	assert.match(sentMessages[0], /comfy_run_graph/);
});

test("/comfy without args shows usage", async () => {
	resetState();
	sentMessages.length = 0;
	await commands["comfy"].handler("   ", ctx);
	assert.equal(sentMessages.length, 0);
	assert.match(notifications.at(-1)!.message, /Usage: \/comfy/);
});

test("comfy_upload_image uploads a local file and returns the stored name for LoadImage", async () => {
	resetState();
	const { writeFileSync, mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "comfy-up-"));
	const file = join(dir, "cat.png");
	writeFileSync(file, Buffer.from("fake-png-bytes"));
	const r = await call("comfy_upload_image", { paths: [file] });
	assert.equal(r.isError, undefined);
	assert.match(r.content[0].text, /OK: .* -> uploaded as "cat\.png"/);
	assert.match(r.content[0].text, /use "cat\.png" in the LoadImage 'image' widget/);
	assert.deepEqual(r.details.uploaded, [{ source: file, name: "cat.png" }]);
	// second upload of same name without overwrite -> suffixed name
	const r2 = await call("comfy_upload_image", { paths: [file] });
	assert.match(r2.content[0].text, /uploaded as "cat \(1\)\.png"/);
	// with overwrite -> same name again
	const r3 = await call("comfy_upload_image", { paths: [file], overwrite: true });
	assert.match(r3.content[0].text, /uploaded as "cat\.png"/);
	// remote URL upload
	const r4 = await call("comfy_upload_image", { paths: ["http://img.test/pic.png"] });
	assert.match(r4.content[0].text, /uploaded as "pic\.png"/);
	// missing file -> per-item ERROR, isError only if nothing uploaded
	const r5 = await call("comfy_upload_image", { paths: ["/nonexistent/x.png"] });
	assert.equal(r5.isError, true);
	assert.match(r5.content[0].text, /ERROR: \/nonexistent\/x\.png/);
});

test("before_agent_start persists attached images and injects their paths", async () => {
	resetState();
	const { existsSync } = await import("node:fs");
	const b64 = Buffer.from("fake-image").toString("base64");
	const ret = await events["before_agent_start"]({
		messageType: "user",
		images: [{ data: b64, mimeType: "image/png" }],
	});
	assert.ok(ret?.message?.content?.includes("image(s) attached"));
	const m = /saved to local files:\n- (.+)/.exec(ret.message.content);
	assert.ok(m, "content lists saved path");
	assert.ok(existsSync(m![1]), "file exists on disk");
	assert.match(m![1], /\.png$/);
	// non-user message -> no injection
	const ret2 = await events["before_agent_start"]({ messageType: "assistant", images: [{ data: b64 }] });
	assert.equal(ret2, undefined);
});

test("comfy_status reports URL, reachability, and node count", async () => {
	resetState();
	const up = await call("comfy_status", {});
	assert.match(up.content[0].text, /server URL: http:\/\/comfy\.test:8188/);
	assert.match(up.content[0].text, /reachable: true/);
	assert.match(up.content[0].text, /cached nodes: \d+/);
	assert.match(up.content[0].text, /extension's own connection/);
	assert.equal(up.details.url, "http://comfy.test:8188");
	assert.equal(up.details.reachable, true);
	state.serverDown = true;
	await commands["comfy-refresh"].handler("", ctx); // drop the warm cache
	const down = await call("comfy_status", {});
	assert.match(down.content[0].text, /reachable: false/);
	assert.match(down.content[0].text, /last error: /);
	assert.equal(down.details.reachable, false);
	state.serverDown = false;
});

test("/comfy-init persists the URL so new sessions start on the right server", async () => {
	resetState();
	const { readFileSync, rmSync } = await import("node:fs");
	await commands["comfy-init"].handler("http://persisted-server:5555", ctx);
	assert.equal(readFileSync(process.env.COMFYUI_URL_FILE!, "utf8").trim(), "http://persisted-server:5555");
	// failed init does NOT overwrite the persisted URL
	state.serverDown = true;
	await commands["comfy-init"].handler("http://down-server:1", ctx);
	assert.equal(readFileSync(process.env.COMFYUI_URL_FILE!, "utf8").trim(), "http://persisted-server:5555");
	state.serverDown = false;
	await commands["comfy-init"].handler("http://comfy.test:8188", ctx); // restore
	rmSync(process.env.COMFYUI_URL_FILE!, { force: true });
});

test("/comfy-init against an unreachable server reports error and sets unreachable", async () => {
	resetState();
	state.serverDown = true;
	await commands["comfy-init"].handler("http://down-server:1", ctx);
	assert.equal(notifications.at(-1)!.level, "error");
	assert.match(notifications.at(-1)!.message, /init failed/);
	assert.equal(statuses["comfyui"], "ComfyUI: unreachable");
	// retarget back so later tests are unaffected
	state.serverDown = false;
	await commands["comfy-init"].handler("http://comfy.test:8188", ctx);
});
