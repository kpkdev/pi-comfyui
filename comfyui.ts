/**
 * comfyui.ts — Pi coding-agent extension for ComfyUI.
 *
 * Lets the LLM build, validate and run ComfyUI image pipelines from natural
 * language via ComfyUI's HTTP API (API/prompt format, not the frontend
 * workflow format).
 *
 * Install: copy to ~/.pi/agent/extensions/comfyui.ts, then /reload in Pi.
 * Config:  COMFYUI_URL env var (default http://127.0.0.1:8188),
 *          COMFYUI_API_KEY env var for servers started with an API key.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFile, mkdir, writeFile, stat, readdir, unlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Configuration and module state
// ---------------------------------------------------------------------------

// The last successful /comfy-init URL is persisted here, so a NEW Pi session
// starts on the right server instead of falling back to localhost.
// Precedence: COMFYUI_URL env var > persisted URL > default.
const URL_PERSIST_FILE = process.env.COMFYUI_URL_FILE ?? join(homedir(), ".pi", "comfyui-url.txt");

function loadPersistedUrl(): string | null {
	try {
		const s = readFileSync(URL_PERSIST_FILE, "utf8").trim();
		return /^https?:\/\/.+/.test(s) ? s : null;
	} catch {
		return null;
	}
}

// Mutable so /comfy-init can retarget the extension at runtime.
let COMFYUI_URL = (process.env.COMFYUI_URL ?? loadPersistedUrl() ?? "http://127.0.0.1:8188").replace(/\/+$/, "");
const COMFYUI_API_KEY = process.env.COMFYUI_API_KEY;
const CLIENT_ID = "pi-agent";
const STATUS_KEY = "comfyui";

/** Shape of one entry in the /object_info response (only fields we use). */
interface NodeSpec {
	input?: {
		required?: Record<string, unknown>;
		optional?: Record<string, unknown>;
	};
	output?: string[];
	output_name?: string[];
	name?: string;
	category?: string;
	description?: string;
}
type ObjectInfo = Record<string, NodeSpec>;

/**
 * Module-scope cache of /object_info. Fetched lazily on the first tool call
 * (or warmed on session_start) — never at extension load time.
 */
let objectInfoCache: ObjectInfo | null = null;
let objectInfoInFlight: Promise<ObjectInfo> | null = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: unknown;
	isError?: boolean;
};

function ok(text: string, details: unknown): ToolResult {
	return { content: [{ type: "text", text }], details };
}

function fail(text: string, details: unknown): ToolResult {
	return { content: [{ type: "text", text }], details, isError: true };
}

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Connection-level failure: always reported as text, never thrown. */
function unreachable(e: unknown, details: unknown): ToolResult {
	return fail(
		`ERROR: cannot reach ComfyUI at ${COMFYUI_URL} — ${errorText(e)}. ` +
			`Is the server running? Use /comfy-init <url> to point at another server, or set the COMFYUI_URL env var.`,
		details,
	);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function comfyFetch(path: string, init?: RequestInit, timeoutMs = 15000): Promise<Response> {
	const res = await fetch(`${COMFYUI_URL}${path}`, {
		...init,
		headers: {
			...(COMFYUI_API_KEY ? { Authorization: `Bearer ${COMFYUI_API_KEY}` } : {}),
			...(init?.headers ?? {}),
		},
		signal: AbortSignal.timeout(timeoutMs),
	});
	return res;
}

/** Fetch (or return cached) /object_info. Throws on connection/HTTP errors. */
async function getObjectInfo(force = false): Promise<ObjectInfo> {
	if (!force && objectInfoCache) return objectInfoCache;
	if (!force && objectInfoInFlight) return objectInfoInFlight;
	// Forced refreshes bypass the in-flight slot so they can never clobber a
	// concurrent non-forced fetch's bookkeeping.
	const fetchPromise = (async () => {
		const res = await comfyFetch("/object_info", undefined, 10000);
		if (!res.ok) throw new Error(`GET /object_info failed: HTTP ${res.status} ${res.statusText}`);
		const data = (await res.json()) as ObjectInfo;
		objectInfoCache = data;
		return data;
	})();
	if (!force) objectInfoInFlight = fetchPromise;
	try {
		return await fetchPromise;
	} finally {
		if (objectInfoInFlight === fetchPromise) objectInfoInFlight = null;
	}
}

/** Best-effort interrupt of the prompt currently executing on the server. */
async function interruptPrompt(): Promise<void> {
	try {
		await comfyFetch("/interrupt", { method: "POST" }, 5000);
	} catch {
		// best-effort only
	}
}

/** Validate and normalize a user-supplied server URL. Throws on bad input. */
function normalizeComfyUrl(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	let u: URL;
	try {
		u = new URL(trimmed);
	} catch {
		throw new Error(`"${raw.trim()}" is not a valid URL (expected e.g. http://192.168.100.26:8188)`);
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		throw new Error(`URL must use http or https, got "${u.protocol}//"`);
	}
	return trimmed;
}

/**
 * Point the extension at a (possibly different) ComfyUI server: validates the
 * URL, switches COMFYUI_URL, drops the node cache and re-warms it.
 * Returns the node count. Throws on invalid URL or unreachable server.
 */
async function connectTo(rawUrl: string): Promise<number> {
	const url = normalizeComfyUrl(rawUrl); // throws before we touch any state
	COMFYUI_URL = url;
	objectInfoCache = null;
	const info = await getObjectInfo(true);
	try {
		await writeFile(URL_PERSIST_FILE, url + "\n", "utf8"); // best-effort persistence
	} catch {
		// read-only home dir etc. — runtime retarget still works for this session
	}
	return Object.keys(info).length;
}

interface StatusContext {
	ui: { setStatus(key: string, text: string | undefined): void };
}

function setStatus(ctx: StatusContext, text: string): void {
	try {
		ctx.ui.setStatus(STATUS_KEY, text);
	} catch {
		// Status line is best-effort; never let it break anything.
	}
}

// ---------------------------------------------------------------------------
// /object_info input-spec helpers
// ---------------------------------------------------------------------------

/**
 * Input specs are [type, config?] tuples; the type is element 0.
 * Newer ComfyUI versions serialize COMBO widgets as [[...options], config?]
 * (options inline as element 0) instead of ["COMBO", { options: [...] }].
 */
function inputType(spec: unknown): string {
	if (Array.isArray(spec)) {
		if (typeof spec[0] === "string") return spec[0];
		if (Array.isArray(spec[0])) return "COMBO";
	}
	return String(spec);
}

/** Allowed values for a COMBO input, in both the classic and the inline format. */
function comboOptions(spec: unknown): unknown[] | null {
	if (Array.isArray(spec)) {
		if (Array.isArray(spec[0])) return spec[0]; // inline format: [[...options], config?]
		const cfg = spec[1];
		if (cfg !== null && typeof cfg === "object") {
			const options = (cfg as Record<string, unknown>).options;
			if (Array.isArray(options)) return options; // classic format: ["COMBO", { options }]
		}
	}
	return null;
}

/** Widget types are scalar; everything else is a connection (link) type. */
const WIDGET_TYPES = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"]);

const SINK_NODES = new Set(["SaveImage", "PreviewImage", "SaveAnimatedWEBP", "SaveAudio", "VHS_VideoCombine"]);

// ---------------------------------------------------------------------------
// Graph validation (shared by comfy_validate_graph and comfy_run_graph)
// ---------------------------------------------------------------------------

interface Validation {
	errors: string[];
	warnings: string[];
}

function validateGraph(graph: unknown, info: ObjectInfo): Validation {
	const errors: string[] = [];
	const warnings: string[] = [];

	if (typeof graph !== "object" || graph === null || Array.isArray(graph)) {
		errors.push('graph must be an object mapping nodeId -> { class_type, inputs }');
		return { errors, warnings };
	}
	const g = graph as Record<string, unknown>;

	for (const id of Object.keys(g)) {
		const node = g[id];
		if (typeof node !== "object" || node === null || Array.isArray(node)) {
			errors.push(`node ${id}: value must be an object with "class_type" and "inputs"`);
			continue;
		}
		const n = node as Record<string, unknown>;
		const classType = n.class_type;
		if (typeof classType !== "string" || classType.length === 0) {
			errors.push(`node ${id}: missing or non-string class_type`);
			continue;
		}
		const spec = info[classType];
		if (!spec) {
			errors.push(`node ${id}: unknown class_type "${classType}" (not installed on the ComfyUI server)`);
			continue;
		}

		const inputs =
			typeof n.inputs === "object" && n.inputs !== null && !Array.isArray(n.inputs)
				? (n.inputs as Record<string, unknown>)
				: {};
		const required = spec.input?.required ?? {};
		const optional = spec.input?.optional ?? {};

		for (const reqName of Object.keys(required)) {
			if (!(reqName in inputs)) {
				errors.push(`node ${id} (${classType}): missing required input "${reqName}"`);
			}
		}

		for (const [name, value] of Object.entries(inputs)) {
			const specEntry = required[name] ?? optional[name];
			if (!specEntry) {
				warnings.push(`node ${id} (${classType}): input "${name}" is not known to this node's spec`);
			}
			const expected = specEntry ? inputType(specEntry) : null;
			const isWidgetInput = expected !== null && WIDGET_TYPES.has(expected);

			if (Array.isArray(value)) {
				// Link in API format: [sourceNodeId, outputSlot].
				if (isWidgetInput) {
					errors.push(
						`node ${id} (${classType}): input "${name}" is a widget input (${expected}) and cannot take a link — pass a scalar value`,
					);
					continue;
				}
				if (
					value.length !== 2 ||
					typeof value[0] !== "string" ||
					typeof value[1] !== "number" ||
					!Number.isInteger(value[1])
				) {
					errors.push(
						`node ${id} (${classType}): input "${name}" link must be ["<sourceNodeId>", <outputSlot>] — got ${JSON.stringify(value)}`,
					);
					continue;
				}
				const [srcId, slot] = value as [string, number];
				if (!(srcId in g)) {
					errors.push(`node ${id} (${classType}): input "${name}" links to unknown node "${srcId}"`);
					continue;
				}
				const srcNode = g[srcId] as Record<string, unknown> | undefined;
				const srcClass = srcNode && typeof srcNode.class_type === "string" ? srcNode.class_type : undefined;
				const srcSpec = srcClass ? info[srcClass] : undefined;
				const srcOutputs = srcSpec?.output ?? [];
				if (srcSpec !== undefined && (slot < 0 || slot >= srcOutputs.length)) {
					errors.push(
						`node ${id} (${classType}): input "${name}" link slot ${slot} is out of range ` +
							`(source node "${srcId}"${srcClass ? ` (${srcClass})` : ""} has ${srcOutputs.length} output(s))`,
					);
					continue;
				}
				if (specEntry && expected !== null && expected !== "*" && !srcOutputs.includes(expected)) {
					warnings.push(
						`node ${id} (${classType}): input "${name}" expects connection type ${expected} but source node ` +
							`"${srcId}" outputs [${srcOutputs.join(", ") || "none"}]`,
					);
				}
			} else if (specEntry) {
				if (!isWidgetInput) {
					errors.push(
						`node ${id} (${classType}): input "${name}" expects a connection of type ${expected} — got scalar ` +
							`${JSON.stringify(value)} (use ["<sourceNodeId>", <outputSlot>])`,
					);
					continue;
				}
				// Widget value: enforce the COMBO list when the spec provides one.
				const options = comboOptions(specEntry);
				if (options && !options.some((o) => o === value)) {
					const shown = options.slice(0, 50).map(String).join(", ");
					errors.push(
						`node ${id} (${classType}): input "${name}" value ${JSON.stringify(value)} is not in the allowed ` +
							`COMBO list [${shown}${options.length > 50 ? `, ... (${options.length} total)` : ""}]`,
					);
				}
			}
		}
	}

	const hasSink = Object.keys(g).some((id) => {
		const c = (g[id] as Record<string, unknown> | undefined)?.class_type;
		return typeof c === "string" && SINK_NODES.has(c);
	});
	if (!hasSink) {
		warnings.push(
			"no output/sink node present (SaveImage, PreviewImage, SaveAnimatedWEBP, SaveAudio, VHS_VideoCombine) — nothing will be saved",
		);
	}

	return { errors, warnings };
}

function formatValidation(v: Validation): string {
	const lines: string[] = [];
	if (v.errors.length === 0) {
		lines.push("VALID");
	} else {
		lines.push("INVALID");
		lines.push(...v.errors.map((e) => `ERROR: ${e}`));
	}
	lines.push(...v.warnings.map((w) => `WARNING: ${w}`));
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Image output URLs
// ---------------------------------------------------------------------------

interface OutputFile {
	filename: string;
	subfolder?: string;
	type?: string;
}

function viewUrl(img: OutputFile): string {
	const q = new URLSearchParams({
		filename: img.filename,
		subfolder: img.subfolder ?? "",
		type: img.type ?? "output",
	});
	return `${COMFYUI_URL}/view?${q.toString()}`;
}

/** History output keys that carry downloadable files (SaveImage, SaveAnimatedWEBP, VHS_VideoCombine, SaveAudio). */
const OUTPUT_FILE_KEYS = ["images", "gifs", "videos", "audio"] as const;

/** Collect /view URLs from a history `outputs` object. */
function outputUrls(outputs: Record<string, Partial<Record<(typeof OUTPUT_FILE_KEYS)[number], OutputFile[]>>>): string[] {
	const urls: string[] = [];
	for (const out of Object.values(outputs)) {
		for (const key of OUTPUT_FILE_KEYS) {
			for (const f of out[key] ?? []) urls.push(viewUrl(f));
		}
	}
	return urls;
}

/** Pull execution_error / execution_interrupted messages out of a history status. */
function executionMessages(messages: unknown): string[] {
	const out: string[] = [];
	if (!Array.isArray(messages)) return out;
	for (const entry of messages) {
		if (!Array.isArray(entry) || entry.length < 2) continue;
		const [kind, data] = entry as [string, Record<string, unknown>];
		if (kind !== "execution_error" && kind !== "execution_interrupted") continue;
		const node = data.node_id !== undefined ? `node ${String(data.node_id)}` : "node ?";
		const type = typeof data.node_type === "string" ? ` (${data.node_type})` : "";
		const exc = data.exception_message ?? data.exception_type ?? "unknown error";
		out.push(`${kind}: ${node}${type}: ${String(exc)}`);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Shared description guidance (R4): every tool spells out the workflow
// ---------------------------------------------------------------------------

const WORKFLOW =
	"Intended workflow: (0) if unsure which server the extension is connected to, call comfy_status first, " +
	"(1) comfy_list_nodes to discover node class names, " +
	"(2) comfy_node_details on the nodes you picked to see their inputs/outputs, " +
	'(3) write the graph in API format — { "<nodeId>": { class_type: "...", inputs: { widget: value, linkInput: ["<sourceNodeId>", outputSlot] } } } ' +
	"— NOT the frontend workflow JSON, links are [sourceNodeId, outputSlot] pairs, " +
	"(4) comfy_validate_graph and fix every ERROR line, (5) comfy_run_graph, " +
	"(6) on TIMEOUT or ABORTED use comfy_prompt_status with the returned prompt_id to check on it later.";

// ---------------------------------------------------------------------------
// Chat-attached images -> local files (so comfy_upload_image can use them)
// ---------------------------------------------------------------------------

const ATTACHMENT_DIR = join(tmpdir(), "pi-comfyui-images");
const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // prune older than 7 days

const MIME_EXT: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"image/bmp": ".bmp",
};

/**
 * Persist base64 chat attachments to a temp dir under content-hash filenames,
 * so the same image re-attached reuses the same file. Best-effort: prunes
 * files older than ATTACHMENT_MAX_AGE_MS. Returns the saved file paths.
 */
async function saveAttachedImages(images: { data: string; mimeType?: string }[]): Promise<string[]> {
	await mkdir(ATTACHMENT_DIR, { recursive: true });
	// Best-effort prune of stale attachments (never blocks or throws).
	void readdir(ATTACHMENT_DIR)
		.then(async (names) => {
			await Promise.all(
				names.map(async (name) => {
					try {
						const s = await stat(join(ATTACHMENT_DIR, name));
						if (Date.now() - s.mtimeMs > ATTACHMENT_MAX_AGE_MS) await unlink(join(ATTACHMENT_DIR, name));
					} catch {
						// ignore individual prune failures
					}
				}),
			);
		})
		.catch(() => {});
	const paths: string[] = [];
	for (const img of images) {
		if (!img || typeof img.data !== "string" || img.data.length === 0) continue;
		const mime = (img.mimeType ?? "").toLowerCase();
		const ext = MIME_EXT[mime] ?? `.${(mime.split("/")[1] ?? "img").replace(/[^a-z0-9]/gi, "") || "img"}`;
		const hash = createHash("sha256").update(img.data).digest("hex").slice(0, 16);
		const file = join(ATTACHMENT_DIR, `${hash}${ext}`);
		try {
			await stat(file); // same content already saved — reuse
		} catch {
			await writeFile(file, Buffer.from(img.data, "base64"));
		}
		paths.push(file);
	}
	return paths;
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

export default function comfyuiExtension(pi: ExtensionAPI): void {
	// -- Lifecycle: persist chat-attached images so comfy_upload_image can use them
	// Pi delivers images pasted/attached to a chat message as base64 ImageContent
	// on before_agent_start; the model can see them but cannot pass them to a
	// tool as file paths. We write them to disk and inject a message with the
	// paths so the agent can hand them to comfy_upload_image.
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;
		const images = event.images;
		if (!images || images.length === 0) return;
		let paths: string[];
		try {
			paths = await saveAttachedImages(images);
		} catch {
			return; // never break a run over attachment persistence
		}
		if (paths.length === 0) return;
		return {
			message: {
				customType: "comfyui-attachments",
				content:
					`[comfyui] ${paths.length} image(s) attached to the user's message were saved to local files:\n` +
					paths.map((p) => `- ${p}`).join("\n") +
					"\nIf the request needs any of them as a ComfyUI input (img2img source, reference/IPAdapter image, " +
					"inpaint mask, upscale source), upload it with comfy_upload_image and use the returned filename in " +
					"the LoadImage node's image widget.",
				display: true,
			},
		};
	});

	// -- Lifecycle: warm the cache on session start, never throw -------------
	pi.on("session_start", async (_event, ctx) => {
		try {
			const info = await getObjectInfo();
			setStatus(ctx, `ComfyUI: ${Object.keys(info).length} nodes`);
		} catch {
			setStatus(ctx, "ComfyUI: unreachable");
		}
	});

	// -- Tool 1: list nodes ---------------------------------------------------
	pi.registerTool({
		name: "comfy_list_nodes",
		label: "ComfyUI List Nodes",
		description:
			"List ComfyUI node classes known to the server (GET /object_info), one per line: " +
			"Name [category] in:(required, optional?, ...) out:(OUTPUT_TYPES). " +
			"Use optional filter (case-insensitive substring on node name or category) and category " +
			"(prefix match) to narrow the list; results truncate at 150 matches with a __TRUNCATED__ marker. " +
			WORKFLOW,
		parameters: Type.Object({
			filter: Type.Optional(Type.String({ description: "Case-insensitive substring matched against node name and category" })),
			category: Type.Optional(Type.String({ description: "Category prefix match, e.g. \"sampling\", \"loaders\"" })),
		}),
		async execute(_toolCallId, params) {
			let info: ObjectInfo;
			try {
				info = await getObjectInfo();
			} catch (e) {
				return unreachable(e, { count: 0, truncated: false });
			}
			const filter = params.filter?.toLowerCase();
			const category = params.category?.toLowerCase();
			const lines: string[] = [];
			for (const name of Object.keys(info).sort()) {
				const spec = info[name];
				const cat = spec.category ?? "";
				if (filter && !name.toLowerCase().includes(filter) && !cat.toLowerCase().includes(filter)) continue;
				if (category && !cat.toLowerCase().startsWith(category)) continue;
				const required = Object.keys(spec.input?.required ?? {});
				const optional = Object.keys(spec.input?.optional ?? {}).map((n) => `${n}?`);
				const outputs = spec.output ?? [];
				lines.push(`${name} [${cat}] in:(${[...required, ...optional].join(", ")}) out:(${outputs.join(", ")})`);
			}
			if (lines.length === 0) {
				return ok("No nodes match the given filter/category.", { count: 0, truncated: false });
			}
			const truncated = lines.length > 150;
			const shown = truncated
				? [...lines.slice(0, 150), "__TRUNCATED__ results cut at 150 matches — refine the filter or category to see fewer"]
				: lines;
			return ok(shown.join("\n"), { count: lines.length, truncated });
		},
	});

	// -- Tool 2: node details -------------------------------------------------
	pi.registerTool({
		name: "comfy_node_details",
		label: "ComfyUI Node Details",
		description:
			"Show the full input/output spec of one or more ComfyUI node classes (up to 20 names): required and " +
			"optional inputs with types, COMBO inputs rendered as COMBO [N values: first 15, ...], and output names. " +
			"Unknown names are reported as NOT INSTALLED. " +
			WORKFLOW,
		parameters: Type.Object({
			node_names: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }),
		}),
		async execute(_toolCallId, params) {
			let info: ObjectInfo;
			try {
				info = await getObjectInfo();
			} catch (e) {
				return unreachable(e, { found: [], missing: params.node_names });
			}
			const blocks: string[] = [];
			const found: string[] = [];
			const missing: string[] = [];
			for (const name of params.node_names) {
				const spec = info[name];
				if (!spec) {
					missing.push(name);
					blocks.push(`${name}: NOT INSTALLED`);
					continue;
				}
				found.push(name);
				const lines: string[] = [`${name} [${spec.category ?? ""}]`];
				const outNames = spec.output_name ?? spec.output ?? [];
				lines.push(`  output: [${(spec.output ?? []).join(", ")}] output_name: [${outNames.join(", ")}]`);
				const render = (entry: unknown): string => {
					const t = inputType(entry);
					const options = comboOptions(entry);
					if (t === "COMBO") {
						if (!options) return "COMBO";
						if (options.length === 0) return "COMBO [0 values]";
						const first = options.slice(0, 15).map(String).join(", ");
						return `COMBO [${options.length} values: ${first}${options.length > 15 ? ", ..." : ""}]`;
					}
					return t;
				};
				const required = spec.input?.required ?? {};
				const optional = spec.input?.optional ?? {};
				lines.push("  required:");
				for (const [n, entry] of Object.entries(required)) lines.push(`    ${n}: ${render(entry)}`);
				lines.push("  optional:");
				for (const [n, entry] of Object.entries(optional)) lines.push(`    ${n}: ${render(entry)}`);
				blocks.push(lines.join("\n"));
			}
			return ok(blocks.join("\n\n"), { found, missing });
		},
	});

	// -- Tool 3: validate graph ------------------------------------------------
	pi.registerTool({
		name: "comfy_validate_graph",
		label: "ComfyUI Validate Graph",
		description:
			"Validate an API-format ComfyUI graph against the server's /object_info WITHOUT queueing it. " +
			"Returns VALID, or INVALID plus ERROR: lines (unknown class_type, missing required input, dangling link, " +
			"link slot out of range, COMBO value not in the allowed list) and WARNING: lines (type mismatch, unknown " +
			"input name, no sink node). Pure validation, nothing is sent to /prompt. " +
			WORKFLOW,
		parameters: Type.Object({
			graph: Type.Record(Type.String(), Type.Any(), {
				description: 'API-format graph: { "<nodeId>": { class_type: "...", inputs: { name: value | ["<srcNodeId>", slot] } } }',
			}),
		}),
		async execute(_toolCallId, params) {
			let info: ObjectInfo;
			try {
				info = await getObjectInfo();
			} catch (e) {
				return unreachable(e, { valid: false });
			}
			const v = validateGraph(params.graph, info);
			return ok(formatValidation(v), { valid: v.errors.length === 0 });
		},
	});

	// -- Tool 4: run graph ------------------------------------------------------
	pi.registerTool({
		name: "comfy_run_graph",
		label: "ComfyUI Run Graph",
		description:
			"Validate, then queue and execute an API-format ComfyUI graph (POST /prompt) and poll /history until it " +
			"finishes, errors, or times out. Validation is re-enforced before queueing: an INVALID graph is refused " +
			"and never sent to the server. On success returns one /view? image URL per line. " +
			WORKFLOW,
		parameters: Type.Object({
			graph: Type.Record(Type.String(), Type.Any(), {
				description: 'API-format graph: { "<nodeId>": { class_type: "...", inputs: { name: value | ["<srcNodeId>", slot] } } }',
			}),
			timeout_seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 86400, description: "Max seconds to wait for completion (default 600)" })),
		}),
		async execute(_toolCallId, params, signal) {
			let info: ObjectInfo;
			try {
				info = await getObjectInfo();
			} catch (e) {
				return unreachable(e, { queued: false });
			}

			// Re-enforced validation: invalid graphs are refused, never queued.
			const v = validateGraph(params.graph, info);
			if (v.errors.length > 0) {
				return fail(
					["INVALID — graph refused, not queued:", ...v.errors.map((e) => `ERROR: ${e}`), ...v.warnings.map((w) => `WARNING: ${w}`)].join("\n"),
					{ queued: false, valid: false },
				);
			}

			const timeoutSeconds = params.timeout_seconds ?? 600;
			let promptId: string;
			try {
				const res = await comfyFetch(
					"/prompt",
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ prompt: params.graph, client_id: CLIENT_ID }),
					},
					30000,
				);
				if (!res.ok) {
					const body = await res.text().catch(() => "");
					return fail(`ERROR: POST /prompt rejected: HTTP ${res.status} ${body.slice(0, 500)}`, { queued: false });
				}
				const data = (await res.json()) as { prompt_id?: string; node_errors?: Record<string, unknown> };
				if (data.node_errors && Object.keys(data.node_errors).length > 0) {
					return fail(`ERROR: server rejected the prompt (node_errors): ${JSON.stringify(data.node_errors).slice(0, 2000)}`, {
						queued: false,
					});
				}
				if (!data.prompt_id) {
					return fail(`ERROR: POST /prompt returned no prompt_id: ${JSON.stringify(data).slice(0, 500)}`, { queued: false });
				}
				promptId = data.prompt_id;
			} catch (e) {
				return unreachable(e, { queued: false });
			}

			// Poll /history until done, error, abort, or timeout. The deadline and
			// abort signal are checked after every sleep so neither can be missed
			// for a full poll interval.
			const deadline = Date.now() + timeoutSeconds * 1000;
			let firstPoll = true;
			while (true) {
				await sleep(firstPoll ? 500 : 1500);
				firstPoll = false;
				if (signal?.aborted) {
					await interruptPrompt();
					return ok(
						`ABORTED — sent /interrupt to the server. prompt_id: ${promptId} ` +
							`(check ${COMFYUI_URL}/history/${encodeURIComponent(promptId)})`,
						{ prompt_id: promptId, outputs: [], aborted: true },
					);
				}
				if (Date.now() >= deadline) break;
				let entry: Record<string, unknown> | undefined;
				try {
					const res = await comfyFetch(`/history/${encodeURIComponent(promptId)}`, undefined, 15000);
					if (!res.ok) continue;
					const hist = (await res.json()) as Record<string, Record<string, unknown>>;
					entry = hist?.[promptId];
				} catch {
					continue; // transient network error: keep polling
				}
				if (!entry) continue; // still queued/running

				const status = (entry.status ?? {}) as { status_str?: string; completed?: boolean; messages?: unknown };
				if (status.status_str === "success" || status.completed === true) {
					const urls = outputUrls((entry.outputs ?? {}) as Parameters<typeof outputUrls>[0]);
					const text = urls.length > 0 ? urls.join("\n") : `SUCCESS (prompt_id ${promptId}) but no file outputs were found in the history.`;
					return ok(text, { prompt_id: promptId, outputs: urls });
				}
				if (status.status_str === "error") {
					const msgs = executionMessages(status.messages);
					const body = msgs.length > 0 ? msgs.join("\n") : `execution failed (prompt_id ${promptId}); see ${COMFYUI_URL}/history/${promptId}`;
					return fail(`EXECUTION ERROR (prompt_id ${promptId}):\n${body}`, { prompt_id: promptId, outputs: [], error: true });
				}
			}

			return ok(
				`TIMEOUT after ${timeoutSeconds}s — the prompt may still be running. prompt_id: ${promptId} ` +
					`(use comfy_prompt_status with this prompt_id to check on it later)`,
				{ prompt_id: promptId, outputs: [], timed_out: true },
			);
		},
	});

	// -- Tool 5: prompt status ----------------------------------------------------
	pi.registerTool({
		name: "comfy_prompt_status",
		label: "ComfyUI Prompt Status",
		description:
			"Check a previously queued prompt by prompt_id: queries GET /history/<prompt_id> (and GET /queue when it is " +
			"not finished yet) and returns QUEUED / RUNNING / SUCCESS / ERROR plus any execution_error messages and one " +
			"/view? URL per output file. Use this after comfy_run_graph returned TIMEOUT or ABORTED. " +
			WORKFLOW,
		parameters: Type.Object({
			prompt_id: Type.String({ description: "The prompt_id returned by comfy_run_graph" }),
		}),
		async execute(_toolCallId, params) {
			const promptId = params.prompt_id;
			let entry: Record<string, unknown> | undefined;
			try {
				const res = await comfyFetch(`/history/${encodeURIComponent(promptId)}`, undefined, 15000);
				if (res.ok) {
					const hist = (await res.json()) as Record<string, Record<string, unknown>>;
					entry = hist?.[promptId];
				}
			} catch (e) {
				return unreachable(e, { prompt_id: promptId });
			}
			if (!entry) {
				// Not in history yet — see whether it is queued or currently running.
				try {
					const res = await comfyFetch("/queue", undefined, 15000);
					if (res.ok) {
						const q = (await res.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
						const inQueue = (list: unknown[]) => list.some((p) => Array.isArray(p) && p[1] === promptId);
						if (inQueue(q.queue_running ?? [])) {
							return ok(`RUNNING (prompt_id ${promptId})`, { prompt_id: promptId, status: "running", outputs: [] });
						}
						if (inQueue(q.queue_pending ?? [])) {
							return ok(`QUEUED (prompt_id ${promptId})`, { prompt_id: promptId, status: "queued", outputs: [] });
						}
					}
				} catch {
					// fall through to UNKNOWN
				}
				return ok(`UNKNOWN (prompt_id ${promptId}) — not in history and not in the queue (the history may have been cleared)`, {
					prompt_id: promptId,
					status: "unknown",
					outputs: [],
				});
			}
			const status = (entry.status ?? {}) as { status_str?: string; completed?: boolean; messages?: unknown };
			if (status.status_str === "success" || status.completed === true) {
				const urls = outputUrls((entry.outputs ?? {}) as Parameters<typeof outputUrls>[0]);
				const text = urls.length > 0 ? urls.join("\n") : `SUCCESS (prompt_id ${promptId}) but no file outputs were found in the history.`;
				return ok(text, { prompt_id: promptId, status: "success", outputs: urls });
			}
			if (status.status_str === "error") {
				const msgs = executionMessages(status.messages);
				const body = msgs.length > 0 ? msgs.join("\n") : "execution failed";
				return fail(`EXECUTION ERROR (prompt_id ${promptId}):\n${body}`, { prompt_id: promptId, status: "error", outputs: [], error: true });
			}
			return ok(`RUNNING (prompt_id ${promptId})`, { prompt_id: promptId, status: "running", outputs: [] });
		},
	});

	// -- Tool: comfy_status -------------------------------------------------------
	pi.registerTool({
		name: "comfy_status",
		label: "ComfyUI Status",
		description:
			"Report which ComfyUI server THIS extension is currently connected to: the configured URL " +
			"(COMFYUI_URL env var, the persisted /comfy-init target, or the localhost default), whether it is " +
			"reachable right now, the cached node count, and the last connection error if any. Call this before " +
			"reasoning about connectivity: the extension's connection may differ from what the user's shell can reach " +
			"(e.g. extension -> LAN IP while a shell curl to 127.0.0.1 is refused). Use /comfy-init <url> to change it. " +
			WORKFLOW,
		parameters: Type.Object({}),
		async execute() {
			let reachable = false;
			let nodeCount = objectInfoCache ? Object.keys(objectInfoCache).length : 0;
			let lastError: string | undefined;
			try {
				const info = await getObjectInfo();
				nodeCount = Object.keys(info).length;
				reachable = true;
			} catch (e) {
				lastError = errorText(e);
			}
			const lines = [
				`server URL: ${COMFYUI_URL}`,
				`reachable: ${reachable}`,
				`cached nodes: ${nodeCount}`,
				...(lastError ? [`last error: ${lastError}`] : []),
				"note: this is the extension's own connection; the user's shell may reach a different address (e.g. localhost vs LAN).",
			];
			return ok(lines.join("\n"), { url: COMFYUI_URL, reachable, node_count: nodeCount, last_error: lastError });
		},
	});

	// -- Tool 6: list models ----------------------------------------------------
	// Model types map to ComfyUI's /models/{folder} endpoint. Servers too old for
	// that API fall back to the COMBO widget values of the classic loader nodes.
	const MODEL_TYPES = ["checkpoint", "lora", "vae", "upscale_model", "clip", "unet", "embeddings"] as const;
	type ModelType = (typeof MODEL_TYPES)[number];
	// Candidate /models folders per type, tried in order — folder names moved
	// between ComfyUI versions (e.g. unet -> diffusion_models, clip -> text_encoders).
	const MODEL_FOLDERS: Record<ModelType, string[]> = {
		checkpoint: ["checkpoints"],
		lora: ["loras"],
		vae: ["vae"],
		upscale_model: ["upscale_models"],
		clip: ["clip", "text_encoders"],
		unet: ["unet", "diffusion_models"],
		embeddings: ["embeddings"],
	};
	const MODEL_LOADER_FALLBACK: Partial<Record<ModelType, { node: string; widget: string }>> = {
		checkpoint: { node: "CheckpointLoaderSimple", widget: "ckpt_name" },
		lora: { node: "LoraLoader", widget: "lora_name" },
		vae: { node: "VAELoader", widget: "vae_name" },
		upscale_model: { node: "UpscaleModelLoader", widget: "model_name" },
		clip: { node: "CLIPLoader", widget: "clip_name" },
		unet: { node: "UNETLoader", widget: "unet_name" },
	};

	/** GET /models/{folder} — returns string[] (older servers) or {name|path}[] (newer). */
	async function listModelFolder(folder: string): Promise<string[]> {
		const res = await comfyFetch(`/models/${encodeURIComponent(folder)}`, undefined, 10000);
		if (!res.ok) throw new Error(`GET /models/${folder}: HTTP ${res.status}`);
		const data = (await res.json()) as unknown;
		if (!Array.isArray(data)) return [];
		return data.map((x) =>
			typeof x === "string" ? x : String((x as Record<string, unknown>).name ?? (x as Record<string, unknown>).path ?? x),
		);
	}

	/** Try each candidate folder for a model type; throws if none responds. */
	async function listModelFiles(folders: string[]): Promise<string[]> {
		let lastErr: unknown = new Error("no candidate folders");
		for (const folder of folders) {
			try {
				return await listModelFolder(folder);
			} catch (e) {
				lastErr = e;
			}
		}
		throw lastErr;
	}

	pi.registerTool({
		name: "comfy_list_models",
		label: "ComfyUI List Models",
		description:
			"List model files available to ComfyUI via GET /models/{folder} (falls back to the loader-node COMBO values " +
			"on old servers without the /models API). Returns one filename per line, grouped by type. " +
			WORKFLOW,
		parameters: Type.Object({
			type: Type.Optional(
				Type.Union(MODEL_TYPES.map((t) => Type.Literal(t)) as [Type.TLiteral<ModelType>, ...Type.TLiteral<ModelType>[]], {
					description: "Model type to list; omit to list all types",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			let info: ObjectInfo;
			try {
				info = await getObjectInfo();
			} catch (e) {
				return unreachable(e, { types: [] });
			}
			const types: ModelType[] = params.type ? [params.type] : [...MODEL_TYPES];
			const blocks: string[] = [];
			for (const t of types) {
				const lines: string[] = [`${t}:`];
				let names: string[] | null = null;
				try {
					names = await listModelFiles(MODEL_FOLDERS[t]);
				} catch {
					names = null; // no /models endpoint — fall back to the loader COMBO below
				}
				if (names !== null) {
					if (names.length === 0) lines.push("  (none)");
					else lines.push(...names.map((n) => `  ${n}`));
				} else {
					const loader = MODEL_LOADER_FALLBACK[t];
					if (!loader) {
						lines.push("  (no /models endpoint on this server and no known loader node for this type)");
					} else {
						const spec = info[loader.node];
						const entry = spec?.input?.required?.[loader.widget] ?? spec?.input?.optional?.[loader.widget];
						const options = entry ? comboOptions(entry) : null;
						if (!spec) lines.push(`  (loader node ${loader.node} not installed)`);
						else if (!options || options.length === 0) lines.push("  (no values reported)");
						else lines.push(...options.map((o) => `  ${String(o)}`));
					}
				}
				blocks.push(lines.join("\n"));
			}
			return ok(blocks.join("\n"), { types });
		},
	});

	// -- Tool 7: upload reference images -----------------------------------------
	// Uploads local files (or http(s) URLs) into ComfyUI's input dir via POST
	// /upload/image so LoadImage (and other image-input nodes) can reference them.

	/** Fetch a remote image's bytes; returns the buffer and a suggested filename. */
	async function fetchRemoteImage(url: string): Promise<{ data: Uint8Array; filename: string }> {
		const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
		if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status} ${res.statusText}`);
		const data = new Uint8Array(await res.arrayBuffer());
		let filename = "";
		try {
			filename = basename(new URL(url).pathname);
		} catch {
			// fall through to content-disposition / default
		}
		if (!filename || filename === "/" || filename === ".") {
			const cd = res.headers.get("content-disposition") ?? "";
			const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
			filename = m ? decodeURIComponent(m[1].replace(/".*$/, "")) : "upload.png";
		}
		return { data, filename };
	}

	/** POST one image to /upload/image; returns the name ComfyUI stored it under. */
	async function uploadImageBytes(data: Uint8Array, filename: string, overwrite: boolean): Promise<{ name: string; subfolder: string; type: string }> {
		const form = new FormData();
		form.append("image", new Blob([data]), filename);
		form.append("type", "input");
		form.append("overwrite", overwrite ? "true" : "false");
		// No Content-Type header: fetch sets the multipart boundary itself.
		const res = await comfyFetch("/upload/image", { method: "POST", body: form }, 120000);
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			throw new Error(`POST /upload/image failed: HTTP ${res.status} ${body.slice(0, 300)}`);
		}
		const json = (await res.json()) as { name?: string; subfolder?: string; type?: string };
		if (!json.name) throw new Error(`POST /upload/image returned no name: ${JSON.stringify(json).slice(0, 300)}`);
		return { name: json.name, subfolder: json.subfolder ?? "", type: json.type ?? "input" };
	}

	pi.registerTool({
		name: "comfy_upload_image",
		label: "ComfyUI Upload Image",
		description:
			"Upload one or more reference images to the ComfyUI server (POST /upload/image) so image-input nodes " +
			"(LoadImage, LoadImageMask, LoadImageOutput, IPAdapter, ControlNet, inpainting masks, ...) can use them. " +
			"Accepts local file paths (png/jpg/webp/bmp — anything ComfyUI accepts) and http(s) image URLs. " +
			"Returns the stored filename per input: use that exact string in the LoadImage 'image' widget. " +
			"With overwrite=true an existing file of the same name is replaced; otherwise ComfyUI saves it under a " +
			"suffixed name (e.g. 'cat (1).png') and that suffixed name is what you must reference. " +
			WORKFLOW,
		parameters: Type.Object({
			paths: Type.Array(Type.String(), {
				minItems: 1,
				maxItems: 10,
				description: "Local file paths or http(s) image URLs to upload",
			}),
			overwrite: Type.Optional(Type.Boolean({ description: "Replace a same-named file on the server (default false)" })),
		}),
		async execute(_toolCallId, params) {
			// Connectivity check up front so failures are reported once, clearly.
			try {
				await getObjectInfo();
			} catch (e) {
				return unreachable(e, { uploaded: [] });
			}
			const overwrite = params.overwrite ?? false;
			const lines: string[] = [];
			const uploaded: { source: string; name: string }[] = [];
			const failures: { source: string; error: string }[] = [];
			for (const p of params.paths) {
				const source = p.trim();
				try {
					let data: Uint8Array;
					let filename: string;
					if (/^https?:\/\//i.test(source)) {
						({ data, filename } = await fetchRemoteImage(source));
					} else {
						data = await readFile(source);
						filename = basename(source);
					}
					if (data.length === 0) throw new Error("file is empty");
					const stored = await uploadImageBytes(data, filename, overwrite);
					uploaded.push({ source, name: stored.name });
					lines.push(`OK: ${source} -> uploaded as "${stored.name}" (subfolder: "${stored.subfolder || "-"}") — use "${stored.name}" in the LoadImage 'image' widget`);
				} catch (e) {
					failures.push({ source, error: errorText(e) });
					lines.push(`ERROR: ${source} — ${errorText(e)}`);
				}
			}
			if (failures.length > 0 && uploaded.length === 0) {
				return fail(lines.join("\n"), { uploaded, failures });
			}
			return ok(lines.join("\n"), { uploaded, failures });
		},
	});

	// -- Command: /comfy-init <url> ----------------------------------------------
	pi.registerCommand("comfy-init", {
		description:
			"Initialize/retarget the ComfyUI connection: /comfy-init http://192.168.100.26:8188 — validates the URL, " +
			"clears the node cache, re-fetches /object_info and updates the status line. Without arguments, shows the " +
			"current server URL. For a permanent setting across Pi sessions, use the COMFYUI_URL env var instead.",
		handler: async (args, ctx) => {
			// tolerate a leading "url" keyword: "/comfy-init url http://…" and "/comfy-init http://…" both work
			const raw = args.trim().replace(/^url\s+/i, "");
			if (!raw) {
				ctx.ui.notify(
					`ComfyUI: currently ${COMFYUI_URL} — usage: /comfy-init <url> (e.g. /comfy-init http://192.168.100.26:8188)`,
					"info",
				);
				return;
			}
			let n: number;
			try {
				n = await connectTo(raw);
			} catch (e) {
				setStatus(ctx, "ComfyUI: unreachable");
				ctx.ui.notify(`ComfyUI init failed for ${raw.trim()}: ${errorText(e)}`, "error");
				return;
			}
			setStatus(ctx, `ComfyUI: ${n} nodes`);
			ctx.ui.notify(`ComfyUI: connected to ${COMFYUI_URL}, ${n} nodes`, "info");
		},
	});

	// -- Command: /comfy <prompt> --------------------------------------------------
	// Entry point for natural-language ComfyUI requests: injects the prompt as a
	// user message so the session model (with the comfyui skill routed in) plans
	// the graph via the comfy_* tools and only then touches the ComfyUI server.
	pi.registerCommand("comfy", {
		description:
			"Natural-language ComfyUI request: /comfy generate a 1024px watercolor cat — the agent (comfyui skill) " +
			"picks the model/pipeline/parameters, builds and validates the graph, runs it on ComfyUI and returns image URLs",
		handler: async (args, ctx) => {
			const prompt = args.trim();
			if (!prompt) {
				ctx.ui.notify("Usage: /comfy <what to generate> — e.g. /comfy a watercolor cat on a windowsill, 1024px", "warning");
				return;
			}
			// Pi >= 1.12 exposes sendUserMessage on the ExtensionAPI; newer builds also on the command ctx.
			const sendUserMessage =
				(pi as unknown as { sendUserMessage?: (t: string) => Promise<void> }).sendUserMessage?.bind(pi) ??
				(ctx as unknown as { sendUserMessage?: (t: string) => Promise<void> }).sendUserMessage?.bind(ctx);
			if (!sendUserMessage) {
				ctx.ui.notify(
					"This Pi version cannot inject messages from extensions — just type your request normally " +
						"(or use /skill:comfyui <prompt>)",
					"warning",
				);
				return;
			}
			await sendUserMessage(
				`[comfyui skill] Handle this ComfyUI request end-to-end — pick the model, pipeline, and parameters yourself; ` +
					`discover node signatures with comfy_list_nodes / comfy_node_details; validate with comfy_validate_graph; ` +
					`run with comfy_run_graph; return the /view URLs. Request: ${prompt}`,
			);
		},
	});

	// -- Command: /comfy-refresh ------------------------------------------------
	pi.registerCommand("comfy-refresh", {
		description: "Clear the cached ComfyUI node list and re-fetch /object_info (picks up newly installed custom nodes)",
		handler: async (_args, ctx) => {
			objectInfoCache = null;
			try {
				const info = await getObjectInfo(true);
				const n = Object.keys(info).length;
				setStatus(ctx, `ComfyUI: ${n} nodes`);
				ctx.ui.notify(`ComfyUI: refreshed, ${n} nodes from ${COMFYUI_URL}`, "info");
			} catch (e) {
				setStatus(ctx, "ComfyUI: unreachable");
				ctx.ui.notify(`ComfyUI refresh failed: cannot reach ${COMFYUI_URL} — ${errorText(e)}`, "error");
			}
		},
	});
}
