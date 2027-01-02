# pi-comfyui — ComfyUI extension for the Pi coding agent

A single-file [Pi](https://github.com/badlogic/pi-mono) coding-agent extension that lets the LLM **build, validate, and run ComfyUI image pipelines from natural language** over ComfyUI's HTTP API.

You talk to Pi; Pi discovers the nodes installed on your ComfyUI server, writes API-format graphs, validates them against the server's own node specs, queues them, and hands back image URLs.

```
you:  "generate a 512x512 picture of a cat with euler, 20 steps, using my pony checkpoint"
pi:   comfy_list_nodes → comfy_node_details → comfy_validate_graph → comfy_run_graph
pi:   "Done: http://127.0.0.1:8188/view?filename=ComfyUI_00001_.png&subfolder=&type=output"
```

## Features

- **8 LLM tools**: `comfy_list_nodes`, `comfy_node_details`, `comfy_validate_graph`, `comfy_run_graph`, `comfy_prompt_status`, `comfy_list_models`, `comfy_upload_image`, `comfy_status`
- **Chat image attachments**: images pasted into the chat are saved to local files automatically and their paths are injected into the conversation, ready to upload with `comfy_upload_image` for img2img/ControlNet/inpaint/upscale sources
- **3 slash commands**: `/comfy <prompt>` — natural-language request entry point (the agent plans and runs it); `/comfy-init <url>` — point the extension at your ComfyUI server without restarting Pi; `/comfy-refresh` — re-fetch the node list (picks up newly installed custom nodes)
- **Bundled `comfyui` skill** (`skills/comfyui/`) — teaches the model to turn plain-language requests ("make a picture of a cat") into the right workflow: it picks the model, pipeline, sampler, and parameters itself, using the tools above plus curated node/pipeline references
- **Server-side validation** of every graph before queueing: unknown class types, missing required inputs, dangling links, out-of-range link slots, and bad COMBO values are all caught with precise `ERROR:` lines; type mismatches and missing sink nodes are `WARNING:`s
- **Lazy caching** of `/object_info` with a status line (`ComfyUI: 234 nodes` / `ComfyUI: unreachable`)
- **No dependencies** beyond Pi's built-ins and `typebox`; no build step (loaded via jiti)
- **No websockets, no frontend-format parsing, no TUI image display** — plain HTTP, plain text, URLs you open yourself

## Requirements

- [Pi coding agent](https://github.com/badlogic/pi-mono) (`~/.pi/agent/extensions/` support)
- A running ComfyUI server with the HTTP API enabled — point the extension at it with `/comfy-init http://192.168.100.26:8188` after Pi starts (default assumed: `http://127.0.0.1:8188`)
- Optional: `COMFYUI_URL` env var to set the server URL permanently, e.g. `COMFYUI_URL=http://192.168.1.10:8188 pi` (`/comfy-init` overrides it for the current session)
- Optional: `COMFYUI_API_KEY` env var if the server was started with an API key (`Authorization: Bearer <key>` is sent on every request)

## Install

```bash
mkdir -p ~/.pi/agent/extensions
cp comfyui.ts ~/.pi/agent/extensions/

# optional but recommended: the skill that plans workflows from plain language
mkdir -p ~/.pi/agent/skills
cp -r skills/comfyui ~/.pi/agent/skills/
```

Then start Pi (or `/reload` in a running session). If your server isn't on the default `http://127.0.0.1:8188`, run:

```
/comfy-init http://192.168.100.26:8188
```

On session start the extension warms its cache and shows a status line (the same line `/comfy-init` and `/comfy-refresh` update):

```
ComfyUI: 1175 nodes       # server reachable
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

Validation is **re-enforced** — an invalid graph is refused and never sent to the server. On success you get one `/view` URL per output file (images, but also `gifs`/`videos`/`audio` from `SaveAnimatedWEBP`, `VHS_VideoCombine`, `SaveAudio`):

```
http://127.0.0.1:8188/view?filename=ComfyUI_00001_.png&subfolder=&type=output
```

Open it in a browser or fetch it with any HTTP client. On execution failure you get the server's `execution_error` message. On timeout the prompt may still be running server-side — the `prompt_id` is returned and you can poll it with `comfy_prompt_status`. If the tool call is aborted, the extension sends `POST /interrupt` to stop the prompt on the server.

## Tool reference

| Tool | Params | Returns |
|---|---|---|
| `comfy_list_nodes` | `filter?`, `category?` | One line per node: `Name [category] in:(a, b?, ...) out:(MODEL, ...)`; `__TRUNCATED__` at 150 |
| `comfy_node_details` | `node_names` (1–20) | Required/optional inputs with types, `COMBO [N values: ...]` lists, output names; `NOT INSTALLED` for unknown |
| `comfy_validate_graph` | `graph` | `VALID` or `INVALID` + `ERROR:`/`WARNING:` lines; never queues |
| `comfy_run_graph` | `graph`, `timeout_seconds?` (default 600) | `/view` URLs per output file on success; refusal with errors if invalid; execution-error messages; `prompt_id` on timeout; sends `/interrupt` on abort |
| `comfy_prompt_status` | `prompt_id` | `QUEUED` / `RUNNING` / `SUCCESS` / `ERROR` / `UNKNOWN` plus execution-error messages and output URLs — use after a `TIMEOUT` or `ABORTED` |
| `comfy_list_models` | `type?` ∈ `checkpoint`, `lora`, `vae`, `upscale_model`, `clip`, `unet`, `embeddings` | Filenames grouped by type from `GET /models/{folder}` (tries version-dependent candidate folders, e.g. `unet` → `diffusion_models`; falls back to loader-node COMBO widgets on old servers) |
| `comfy_upload_image` | `paths` (1–10 local files or http(s) URLs), `overwrite?` | Uploads images to the server's `input/` dir via `POST /upload/image`; returns the stored filename per input — use that exact string in the `LoadImage` `image` widget. Without `overwrite`, a same-named file gets a suffixed name (`cat (1).png`) and that suffixed name is what you reference |
| `comfy_status` | none | The server URL this extension is connected to, live reachability, cached node count, last error — call before reasoning about connectivity discrepancies between tools and the user's shell |

### Attachments and image inputs

Paste or attach an image to your chat message and the extension saves it to a local temp file (content-hashed, pruned after 7 days) and injects the path into the conversation. To use it in a graph — img2img source, ControlNet reference, inpaint mask, upscale source — upload it first:

```
comfy_upload_image { "paths": ["/tmp/pi-comfyui-images/<hash>.png"] }
→ OK: ... -> uploaded as "cat.png" ... — use "cat.png" in the LoadImage 'image' widget
```

| Command | Effect |
|---|---|
| `/comfy <prompt>` | Injects the prompt as a user message routed to the `comfyui` skill — the agent picks model/pipeline/params, builds + validates the graph, runs it, and returns image URLs. This is the "just tell it what you want" entry point |
| `/comfy-init <url>` | Validates the URL, switches the server, clears the node cache, re-fetches `/object_info`, notifies and updates the status line, and **persists the URL to `~/.pi/comfyui-url.txt` so new Pi sessions start on the same server**. Without arguments, shows the current URL. Invalid URLs are rejected and keep the previous server |
| `/comfy-refresh` | Clears the node cache, re-fetches `/object_info`, notifies with the node count (or the error) and updates the status line |

## Validation rules

**Errors (graph is refused, never queued):**

- missing or non-string `class_type`
- `class_type` not present in the server's `/object_info`
- missing required input
- link `["srcId", slot]` where `srcId` is not a node in the graph
- malformed link (anything but a `["<nodeId>", <integer slot>]` pair)
- link slot ≥ the source node's output count
- a link on a widget input (INT/FLOAT/STRING/BOOLEAN/COMBO) — pass a scalar value instead
- a scalar value on a connection input — pass a `["<nodeId>", slot]` link instead
- widget value not in the allowed COMBO list (when the spec provides one)

**Warnings (do not block):**

- connection-type mismatch (e.g. feeding `MODEL` into a `LATENT` input); skipped for wildcard `*` inputs
- input name not known to the node spec
- no output/sink node (`SaveImage`, `PreviewImage`, `SaveAnimatedWEBP`, `SaveAudio`, `VHS_VideoCombine`)

## Configuration

| Setting | Where | Default |
|---|---|---|
| Server URL | `COMFYUI_URL` env var > persisted `/comfy-init` target (`~/.pi/comfyui-url.txt`) > runtime `/comfy-init <url>` | `http://127.0.0.1:8188` |
| API key | `COMFYUI_API_KEY` env var | none (no `Authorization` header) |
| Client ID | fixed in code | `pi-agent` |

## Troubleshooting

- **`ComfyUI: unreachable` / `ERROR: cannot reach ComfyUI at ...`** — is the server running? Point the extension at it with `/comfy-init http://<host>:8188` (or set `COMFYUI_URL`), and check that ComfyUI wasn't started with `--disable-api`-style flags. The extension never crashes Pi when the server is down; each tool reports the error per call.
- **A custom node you just installed doesn't show up** — run `/comfy-refresh`. The node list is cached per Pi session.
- **`node_errors` from the server on run** — the graph passed local validation but the server disagreed; the raw `node_errors` JSON is returned in the tool result.
- **`TIMEOUT after Ns`** — the prompt may still be running. Use `comfy_prompt_status { "prompt_id": "..." }` with the returned `prompt_id`, or just re-run with a larger `timeout_seconds`.

## How it works

- Single TypeScript file, default-exported factory `export default function (pi: ExtensionAPI)`, loaded by Pi via jiti — no build step, no npm dependencies beyond `typebox` and Pi's own types.
- `/object_info` is cached in module scope and fetched lazily on first tool call; `session_start` warms it for the status line. No timers, sockets, or watchers run outside tool execution and events.
- All tool results follow one contract: `content: [{ type: "text", text }]` plus a small `details` object (`{ valid }`, `{ prompt_id, outputs }`, `{ queued: false }`, …). Errors are text with a clear prefix, never thrown exceptions.

## The bundled skill

`skills/comfyui/SKILL.md` (+ `references/pipelines.md`, `references/node-catalog.md`) is a Pi skill that makes the extension easy to use: the user states what they want in plain language, and the session model decides the model file, pipeline, nodes, and parameters on its own — discovering exact node signatures via `comfy_list_nodes`/`comfy_node_details`, validating with `comfy_validate_graph`, running with `comfy_run_graph`, and reporting the `/view` URLs. Install it into `~/.pi/agent/skills/comfyui/` and it loads on demand (or via `/skill:comfyui <prompt>`).

The intended flow is: **user prompt → session model (with the skill) → validated graph → ComfyUI instance**. The `/comfy <prompt>` command makes the first hop explicit — it injects the prompt as a user message so the model plans the graph through the tools and the ComfyUI server is only ever contacted after validation.

## Non-goals (v1)

No frontend-workflow import/export UI, no websocket live preview, no image rendering inside Pi's TUI (URLs are enough), no prompt-building templates. Base workflow templates are a possible v2.

## Development

```bash
npm install   # dev-only: typebox, so the test suite can import comfyui.ts (Node >= 22.6)
npm test      # node --test test/ — runs the extension against a mocked ComfyUI HTTP API
```

The test suite (`test/comfyui.test.mts`) stubs `fetch` and covers: startup with the server up/down, the `Authorization` header, node listing/filtering/truncation, node details with COMBO lists and `NOT INSTALLED`, model listing via `/models/{folder}` and the COMBO fallback, all validation error/warning classes, run success (images + gifs)/invalid-refusal/node_errors/execution-error/timeout/abort-with-`/interrupt`, `comfy_prompt_status` in all states, and `/comfy-refresh` picking up a new node.

To type-check against the real Pi types:

```bash
tsc comfyui.ts --noEmit --strict --module esnext --moduleResolution bundler \
  --paths '{"@earendil-works/pi-coding-agent": [...], "typebox": [...]}'
```

## License

[MIT](LICENSE)
