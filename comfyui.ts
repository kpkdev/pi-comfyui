/**
 * comfyui.ts — Pi coding-agent extension for ComfyUI.
 *
 * Lets the LLM build, validate and run ComfyUI image pipelines from natural
 * language via ComfyUI's HTTP API (API/prompt format, not the frontend
 * workflow format).
 *
 * Install: copy to ~/.pi/agent/extensions/comfyui.ts, then /reload in Pi.
 * Config:  COMFYUI_URL env var (default http://127.0.0.1:8188).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// Configuration and module state
// ---------------------------------------------------------------------------

const COMFYUI_URL = (process.env.COMFYUI_URL ?? "http://127.0.0.1:8188").replace(/\/+$/, "");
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
			`Is the server running? Set COMFYUI_URL if it listens elsewhere.`,
		details,
	);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function comfyFetch(path: string, init?: RequestInit, timeoutMs = 15000): Promise<Response> {
	const res = await fetch(`${COMFYUI_URL}${path}`, {
		...init,
		signal: AbortSignal.timeout(timeoutMs),
	});
	return res;
}

/** Fetch (or return cached) /object_info. Throws on connection/HTTP errors. */
async function getObjectInfo(force = false): Promise<ObjectInfo> {
	if (!force && objectInfoCache) return objectInfoCache;
	if (!force && objectInfoInFlight) return objectInfoInFlight;
	objectInfoInFlight = (async () => {
		const res = await comfyFetch("/object_info", undefined, 10000);
		if (!res.ok) throw new Error(`GET /object_info failed: HTTP ${res.status} ${res.statusText}`);
		const data = (await res.json()) as ObjectInfo;
		objectInfoCache = data;
		return data;
	})();
	try {
		return await objectInfoInFlight;
	} finally {
		objectInfoInFlight = null;
	}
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

/** Input specs are [type, config?] tuples; the type is element 0. */
function inputType(spec: unknown): string {
	return Array.isArray(spec) && typeof spec[0] === "string" ? spec[0] : String(spec);
}

/** Allowed values for a COMBO input, when the spec provides a list. */
function comboOptions(spec: unknown): unknown[] | null {
	if (Array.isArray(spec) && spec[1] !== null && typeof spec[1] === "object") {
		const options = (spec[1] as Record<string, unknown>).options;
		if (Array.isArray(options)) return options;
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

			if (Array.isArray(value)) {
				// Link in API format: [sourceNodeId, outputSlot].
				const [srcId, slot] = value;
				if (typeof srcId !== "string" || !(srcId in g)) {
					errors.push(`node ${id} (${classType}): input "${name}" links to unknown node "${String(srcId)}"`);
					continue;
				}
				const srcNode = g[srcId] as Record<string, unknown> | undefined;
				const srcClass = srcNode && typeof srcNode.class_type === "string" ? srcNode.class_type : undefined;
				const srcSpec = srcClass ? info[srcClass] : undefined;
				const srcOutputs = srcSpec?.output ?? [];
				if (
					typeof slot !== "number" ||
					!Number.isInteger(slot) ||
					slot < 0 ||
					(srcSpec !== undefined && slot >= srcOutputs.length)
				) {
					errors.push(
						`node ${id} (${classType}): input "${name}" link slot ${String(slot)} is out of range ` +
							`(source node "${srcId}"${srcClass ? ` (${srcClass})` : ""} has ${srcOutputs.length} output(s))`,
					);
					continue;
				}
				if (specEntry) {
					const expected = inputType(specEntry);
					if (!WIDGET_TYPES.has(expected) && !srcOutputs.includes(expected)) {
						warnings.push(
							`node ${id} (${classType}): input "${name}" expects connection type ${expected} but source node ` +
								`"${srcId}" outputs [${srcOutputs.join(", ") || "none"}]`,
						);
					}
				}
			} else if (specEntry) {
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

function viewUrl(img: { filename: string; subfolder?: string; type?: string }): string {
	const q = new URLSearchParams({
		filename: img.filename,
		subfolder: img.subfolder ?? "",
		type: img.type ?? "output",
	});
	return `${COMFYUI_URL}/view?${q.toString()}`;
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
	"Intended workflow: (1) comfy_list_nodes to discover node class names, " +
	"(2) comfy_node_details on the nodes you picked to see their inputs/outputs, " +
	'(3) write the graph in API format — { "<nodeId>": { class_type: "...", inputs: { widget: value, linkInput: ["<sourceNodeId>", outputSlot] } } } ' +
	"— NOT the frontend workflow JSON, links are [sourceNodeId, outputSlot] pairs, " +
	"(4) comfy_validate_graph and fix every ERROR line, (5) comfy_run_graph.";

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

export default function comfyuiExtension(pi: ExtensionAPI): void {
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
					if (t === "COMBO" && options) {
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

			// Poll /history every 1.5s until done, error, or timeout.
			const deadline = Date.now() + timeoutSeconds * 1000;
			while (Date.now() < deadline) {
				await sleep(1500);
				if (signal?.aborted) {
					return ok(`ABORTED while waiting. prompt_id: ${promptId} — it may still be running; check ${COMFYUI_URL}/history/${promptId}`, {
						prompt_id: promptId,
						outputs: [],
					});
				}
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
					const urls: string[] = [];
					const outputs = (entry.outputs ?? {}) as Record<string, { images?: { filename: string; subfolder?: string; type?: string }[] }>;
					for (const out of Object.values(outputs)) {
						for (const img of out.images ?? []) urls.push(viewUrl(img));
					}
					const text = urls.length > 0 ? urls.join("\n") : `SUCCESS (prompt_id ${promptId}) but no image outputs were found in the history.`;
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
					`(check ${COMFYUI_URL}/history/${encodeURIComponent(promptId)})`,
				{ prompt_id: promptId, outputs: [], timed_out: true },
			);
		},
	});

	// -- Tool 5: list models ----------------------------------------------------
	const MODEL_LOADERS: Record<string, { node: string; widget: string }> = {
		checkpoint: { node: "CheckpointLoaderSimple", widget: "ckpt_name" },
		lora: { node: "LoraLoader", widget: "lora_name" },
		vae: { node: "VAELoader", widget: "vae_name" },
		upscale_model: { node: "UpscaleModelLoader", widget: "model_name" },
		clip: { node: "CLIPLoader", widget: "clip_name" },
	};
	const MODEL_TYPES = Object.keys(MODEL_LOADERS);

	pi.registerTool({
		name: "comfy_list_models",
		label: "ComfyUI List Models",
		description:
			"List model files available to ComfyUI, read from the COMBO widget values of the loader nodes in " +
			"/object_info (CheckpointLoaderSimple, LoraLoader, VAELoader, UpscaleModelLoader, CLIPLoader). " +
			"Returns one filename per line, grouped by type. " +
			WORKFLOW,
		parameters: Type.Object({
			type: Type.Optional(
				Type.Union(MODEL_TYPES.map((t) => Type.Literal(t as "checkpoint")), {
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
			const types = params.type ? [params.type] : MODEL_TYPES;
			const blocks: string[] = [];
			for (const t of types) {
				const loader = MODEL_LOADERS[t];
				const spec = info[loader.node];
				const entry = spec?.input?.required?.[loader.widget] ?? spec?.input?.optional?.[loader.widget];
				const options = entry ? comboOptions(entry) : null;
				const lines: string[] = [`${t}:`];
				if (!spec) lines.push(`  (loader node ${loader.node} not installed)`);
				else if (!options || options.length === 0) lines.push("  (no values reported)");
				else lines.push(...options.map((o) => `  ${String(o)}`));
				blocks.push(lines.join("\n"));
			}
			return ok(blocks.join("\n"), { types });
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
