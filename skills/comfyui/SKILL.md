---
name: comfyui
description: Load this skill whenever the user wants to generate, edit, upscale, or animate images/video with ComfyUI — e.g. "make a picture of a cat", "upscale this photo", "make it a watercolor". It turns a plain-language request into a working ComfyUI workflow using the pi-comfyui extension tools (comfy_list_nodes, comfy_node_details, comfy_list_models, comfy_validate_graph, comfy_run_graph, comfy_prompt_status) and commands (/comfy-init, /comfy-refresh). You pick the model, pipeline, and parameters; the user does not need to know any node names.
---

# ComfyUI workflow skill

This skill pairs with the **pi-comfyui extension**. Its tools are always available in this session:

| Tool | Use it for |
|---|---|
| `comfy_list_nodes` | Discover node class names (`filter`/`category`) |
| `comfy_node_details` | Exact inputs/outputs/COMBO values of chosen nodes — **always call before writing a graph** |
| `comfy_list_models` | Which model files exist, per type |
| `comfy_validate_graph` | Pure validation of an API-format graph (never queues) |
| `comfy_run_graph` | Validate + queue + poll; returns `/view` URLs |
| `comfy_prompt_status` | Re-check a `prompt_id` after TIMEOUT/ABORTED |
| `comfy_upload_image` | Upload local files or image URLs to the server's `input/` dir; returns the stored filename to use in `LoadImage`'s `image` widget |
| `comfy_status` | Which server the extension is connected to, reachability, cached node count — call this FIRST when unsure (e.g. tool errors mention 127.0.0.1 but a shell curl to localhost fails: the extension may be on a LAN IP) |

Commands: `/comfy-init <url>` (point at the server), `/comfy-refresh` (re-fetch nodes after installing custom nodes).

If these tools are missing, tell the user to install the extension (`comfyui.ts` into `~/.pi/agent/extensions/`) and `/reload`.

## Workflow — you make the decisions

1. **Connect.** The extension remembers the last successful `/comfy-init` URL across sessions (persisted), so it usually starts on the right server already. If the status line reads `ComfyUI: unreachable`, a tool errors with "cannot reach ComfyUI", or you are unsure which URL the tools are hitting (e.g. errors mention `127.0.0.1` but your shell's `curl 127.0.0.1:8188` is refused — the extension may be connected to a LAN host): call `comfy_status` to see the actual server URL and reachability, then run `/comfy-init <url>` with the correct host (e.g. `/comfy-init http://100.123.14.1:8188`). Ask for a URL only if none is known.

2. **Interpret the request.** Decide from the user's words: output kind (new image / edit or variation of an existing image / upscale / animation / batch), subject and style, aspect/size, count. Map it to a recipe in [references/pipelines.md](references/pipelines.md). Do **not** ask the user which nodes to use — pick the best pipeline yourself. If the user **attached/pasted an image**, the extension has already saved it locally and injected the path into the conversation — upload it with `comfy_upload_image` and use the returned filename in `LoadImage` (img2img, ControlNet, inpaint, upscale recipes). Otherwise, if an input file is needed, tell the user to drop it in ComfyUI's `input/` dir and `/comfy-refresh` isn't needed for files — just re-run.

3. **Pick the model yourself.** Call `comfy_list_models` (all types). Prefer a `checkpoint` if any exist (`CheckpointLoaderSimple`). Otherwise use `unet` + `clip` + `vae` (`UNETLoader` + `CLIPLoader`/`DualCLIPLoader` + `VAELoader` — Flux/Qwen/Z-Image style; see pipelines.md). Say in one line what you chose and why.

4. **Discover exact signatures.** `comfy_list_nodes { filter: "sampler" }` etc., then `comfy_node_details { node_names: [...] }` for every node you plan to use. Never guess an input name, type, or COMBO value — the server's own spec is the truth. Node roles and common gotchas: [references/node-catalog.md](references/node-catalog.md).

5. **Write the graph in API format.** Keys are your node ids (`"3"`, `"4"`, ...); a link is `["<sourceNodeId>", <outputSlot>]` where the slot indexes into the source node's `output` array (e.g. `["3", 0]` is the first output). Widgets are plain scalars. Rules: every required input present, at least one sink node (`SaveImage`, `PreviewImage`, `SaveAnimatedWEBP`), `batch_size: 1` unless asked.
- **Seed:** if the request mentions a seed (e.g. "… seed 42"), put that exact number in every sampler's `seed` / `noise_seed` input. Otherwise pick a random seed in 0..2^64-1 and **report it in your reply** — same seed + same graph = same image, and the user can reuse or tweak it ("same but seed 43").

6. **Validate → fix → run → deliver.**
   - `comfy_validate_graph { graph }` — fix every `ERROR:` line and re-validate until `VALID`. Warnings (type mismatch, no sink) are acceptable only if intentional.
   - `comfy_run_graph { graph, timeout_seconds }` — default 600; use more for upscales/animations. Invalid graphs are refused, never queued.
   - On `TIMEOUT`/`ABORTED`, call `comfy_prompt_status { prompt_id }` with the returned id.
   - On success, give the user the `/view` URLs and a one-line summary of the choices made (model, pipeline, sampler, steps, cfg, size). Offer one concrete variation (e.g. "want it in 1024px or with a LoRA?").

## Sensible defaults

| Family | Loader | Sampler/scheduler | steps | cfg | Notes |
|---|---|---|---|---|---|
| SD1.5 / SDXL checkpoint | `CheckpointLoaderSimple` | `euler` + `normal` | 20–30 | 7.0 | 512 or 1024 px square default |
| Flux / Z-Image / Qwen (unet) | `UNETLoader` (`weight_dtype` required, `fp8_e4m3fn` if unsure) + `DualCLIPLoader`/`CLIPLoader` + `VAELoader` | `euler` + `simple`/`karras` | 8–30 | 1.0–3.5 | check `type` COMBO in node details for your model family; add `FluxGuidance` if the recipe says so |
| img2img | same + `LoadImage` → `VAEEncode` | same | 15–25 | 5–7 | `denoise` 0.35–0.65 |
| upscale | `LoadImage` → `ImageScale`/`ImageScaleBy`, or `UpscaleModelLoader` + `ImageUpscaleWithModel` | — | — | — | latent upscale via `LatentUpscale` for 2x+ |

Always confirm COMBO values against `comfy_node_details` — sampler lists, dtypes, and loader `type` options differ per server and custom nodes.
