# pi-comfyui — ComfyUI extension for the Pi coding agent

A single-file [Pi](https://github.com/badlogic/pi-mono) coding-agent extension that lets the LLM **build, validate, and run ComfyUI image pipelines from natural language** over ComfyUI's HTTP API.

You talk to Pi; Pi discovers the nodes installed on your ComfyUI server, writes API-format graphs, validates them against the server's own node specs, queues them, and hands back image URLs.

```
you:  "generate a 512x512 picture of a cat with euler, 20 steps, using my pony checkpoint"
pi:   comfy_list_nodes → comfy_node_details → comfy_validate_graph → comfy_run_graph
pi:   "Done: http://127.0.0.1:8188/view?filename=ComfyUI_00001_.png&subfolder=&type=output"
```

## Features

- **5 LLM tools**: `comfy_list_nodes`, `comfy_node_details`, `comfy_validate_graph`, `comfy_run_graph`, `comfy_list_models`
- **1 slash command**: `/comfy-refresh` — re-fetch the node list without restarting Pi (picks up newly installed custom nodes)
- **Server-side validation** of every graph before queueing: unknown class types, missing required inputs, dangling links, out-of-range link slots, and bad COMBO values are all caught with precise `ERROR:` lines; type mismatches and missing sink nodes are `WARNING:`s
- **Lazy caching** of `/object_info` with a status line (`ComfyUI: 234 nodes` / `ComfyUI: unreachable`)
- **No dependencies** beyond Pi's built-ins and `typebox`; no build step (loaded via jiti)
- **No websockets, no frontend-format parsing, no TUI image display** — plain HTTP, plain text, URLs you open yourself

## Requirements

- [Pi coding agent](https://github.com/badlogic/pi-mono) (`~/.pi/agent/extensions/` support)
- A running ComfyUI server with the HTTP API enabled (default `http://127.0.0.1:8188`)
- Optional: `COMFYUI_URL` env var if your server listens elsewhere, e.g. `COMFYUI_URL=http://192.168.1.10:8188 pi`

## Install

```bash
mkdir -p ~/.pi/agent/extensions
cp comfyui.ts ~/.pi/agent/extensions/
```

Then start Pi (or `/reload` in a running session). On session start the extension warms its cache and shows a status line:

```
ComfyUI: 234 nodes        # server reachable
ComfyUI: unreachable      # server down — tools will report a clear connection error per call
```

## Tutorial: your first txt2img pipeline

The intended workflow is baked into every tool description, so the model follows it on its own — but here is what happens step by step.

### 1. Discover nodes

```
comfy_list_nodes  { "filter": "sampler" }
```

```
KSampler [sampling] in:(seed, steps, cfg, sampler_name, scheduler, denoise, model, positive, negative, latent_image) out:(LATENT)
KSamplerSelect [sampling] in:(sampler_name) out:(SAMPLER)
...
```

`filter` is a case-insensitive substring matched against node name *and* category; `category` is a prefix match (e.g. `"loaders"`). Results truncate at 150 matches with a `__TRUNCATED__` marker — refine the filter when you see it. `?` suffixes mark optional inputs.

### 2. Inspect the nodes you picked

```
comfy_node_details  { "node_names": ["CheckpointLoaderSimple", "KSampler", "SaveImage"] }
```

```
CheckpointLoaderSimple [loaders]
  output: [MODEL, CLIP, VAE] output_name: [MODEL, CLIP, VAE]
  required:
    ckpt_name: COMBO [3 values: v1-5-pruned.safetensors, sd_xl_base.safetensors, ponyDiffusion.safetensors]
  optional:
```

COMBO inputs are rendered as `COMBO [N values: first 15, ...]`. Unknown names come back as `NOT INSTALLED`. Need to know which checkpoints exist? `comfy_list_models { "type": "checkpoint" }` lists them per type (`checkpoint`, `lora`, `vae`, `upscale_model`, `clip`).

### 3. Write the graph in **API format**

> ⚠️ This is **not** the frontend workflow JSON you get from "Save (API Format)" in the ComfyUI UI — well, actually it is exactly that, but the point is: keys are node IDs, and links are `["<sourceNodeId>", <outputSlot>]` pairs, not widget objects.

```json
{
  "3": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "ponyDiffusion.safetensors" } },
  "4": { "class_type": "CLIPTextEncode", "inputs": { "text": "a cat on a windowsill, soft light", "clip": ["3", 1] } },
  "5": { "class_type": "CLIPTextEncode", "inputs": { "text": "", "clip": ["3", 1] } },
  "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512, "batch_size": 1 } },
  "7": { "class_type": "KSampler", "inputs": { "seed": 42, "steps": 20, "cfg": 8, "sampler_name": "euler", "scheduler": "normal", "denoise": 1, "model": ["3", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0] } },
  "8": { "class_type": "VAEDecode", "inputs": { "samples": ["7", 0], "vae": ["3", 2] } },
  "9": { "class_type": "SaveImage", "inputs": { "images": ["8", 0], "filename_prefix": "ComfyUI" } }
}
```

A ready-to-edit copy lives in [examples/txt2img.api.json](examples/txt2img.api.json). Rule of thumb for links: the slot index refers to the source node's `output` array — `["3", 0]` is `MODEL`, `["3", 1]` is `CLIP`, `["3", 2]` is `VAE` for `CheckpointLoaderSimple`.

### 4. Validate (pure — nothing is queued)

```
comfy_validate_graph  { "graph": { ... } }
```

```
VALID
```

or, when something is wrong:

```
INVALID
ERROR: node 7 (KSampler): missing required input "steps"
ERROR: node 8 (VAEDecode): input "samples" links to unknown node "99"
ERROR: node 9 (SaveImage): input "images" link slot 5 is out of range (source node "8" (VAEDecode) has 1 output(s))
ERROR: node 7 (KSampler): input "sampler_name" value "eulr" is not in the allowed COMBO list [euler, euler_ancestral, dpmpp_2m, uni_pc]
WARNING: node 7 (KSampler): input "latent_image" expects connection type LATENT but source node "3" outputs [MODEL, CLIP, VAE]
WARNING: no output/sink node present (SaveImage, PreviewImage, SaveAnimatedWEBP, SaveAudio, VHS_VideoCombine) — nothing will be saved
```

### 5. Run

```
comfy_run_graph  { "graph": { ... }, "timeout_seconds": 600 }
```

Validation is **re-enforced** — an invalid graph is refused and never sent to the server. On success you get one image URL per line:

```
http://127.0.0.1:8188/view?filename=ComfyUI_00001_.png&subfolder=&type=output
```

Open it in a browser or fetch it with any HTTP client. On execution failure you get the server's `execution_error` message; on timeout the prompt may still be running and the `prompt_id` is returned so you can check `GET /history/<prompt_id>` later.

## Tool reference

| Tool | Params | Returns |
|---|---|---|
| `comfy_list_nodes` | `filter?`, `category?` | One line per node: `Name [category] in:(a, b?, ...) out:(MODEL, ...)`; `__TRUNCATED__` at 150 |
| `comfy_node_details` | `node_names` (1–20) | Required/optional inputs with types, `COMBO [N values: ...]` lists, output names; `NOT INSTALLED` for unknown |
| `comfy_validate_graph` | `graph` | `VALID` or `INVALID` + `ERROR:`/`WARNING:` lines; never queues |
| `comfy_run_graph` | `graph`, `timeout_seconds?` (default 600) | Image `/view` URLs on success; refusal with errors if invalid; execution-error messages; `prompt_id` on timeout |
| `comfy_list_models` | `type?` ∈ `checkpoint`, `lora`, `vae`, `upscale_model`, `clip` | Filenames grouped by type, read from loader-node COMBO widgets |

| Command | Effect |
|---|---|
| `/comfy-refresh` | Clears the node cache, re-fetches `/object_info`, notifies with the node count (or the error) and updates the status line |

## Validation rules

**Errors (graph is refused, never queued):**

- missing or non-string `class_type`
- `class_type` not present in the server's `/object_info`
- missing required input
- link `["srcId", slot]` where `srcId` is not a node in the graph
- link slot ≥ the source node's output count
- widget value not in the allowed COMBO list (when the spec provides one)

**Warnings (do not block):**

- connection-type mismatch (e.g. feeding `MODEL` into a `LATENT` input)
- input name not known to the node spec
- no output/sink node (`SaveImage`, `PreviewImage`, `SaveAnimatedWEBP`, `SaveAudio`, `VHS_VideoCombine`)

## Configuration

| Setting | Where | Default |
|---|---|---|
| Server URL | `COMFYUI_URL` env var | `http://127.0.0.1:8188` |
| Client ID | fixed in code | `pi-agent` |

## Troubleshooting

- **`ComfyUI: unreachable` / `ERROR: cannot reach ComfyUI at ...`** — is the server running? Check the URL (`COMFYUI_URL`), and that ComfyUI wasn't started with `--disable-api`-style flags. The extension never crashes Pi when the server is down; each tool reports the error per call.
- **A custom node you just installed doesn't show up** — run `/comfy-refresh`. The node list is cached per Pi session.
- **`node_errors` from the server on run** — the graph passed local validation but the server disagreed; the raw `node_errors` JSON is returned in the tool result.
- **`TIMEOUT after Ns`** — the prompt may still be running. Use the returned `prompt_id` with `GET /history/<prompt_id>`, or just re-run with a larger `timeout_seconds`.

## How it works

- Single TypeScript file, default-exported factory `export default function (pi: ExtensionAPI)`, loaded by Pi via jiti — no build step, no npm dependencies beyond `typebox` and Pi's own types.
- `/object_info` is cached in module scope and fetched lazily on first tool call; `session_start` warms it for the status line. No timers, sockets, or watchers run outside tool execution and events.
- All tool results follow one contract: `content: [{ type: "text", text }]` plus a small `details` object (`{ valid }`, `{ prompt_id, outputs }`, `{ queued: false }`, …). Errors are text with a clear prefix, never thrown exceptions.

## Non-goals (v1)

No frontend-workflow import/export UI, no websocket live preview, no image rendering inside Pi's TUI (URLs are enough), no prompt-building templates. Base workflow templates are a possible v2.

## Development

```bash
# type-check against the real Pi types
tsc comfyui.ts --noEmit --strict --module esnext --moduleResolution bundler \
  --paths '{"@earendil-works/pi-coding-agent": [...], "typebox": [...]}'
```

The extension was developed and tested against a mock ComfyUI server covering: startup with the server down, node listing/filtering/truncation, node details with COMBO lists, model listing, valid/invalid graph validation, run success/execution-error/timeout paths, and `/comfy-refresh` picking up a new node.

## License

[MIT](LICENSE)
