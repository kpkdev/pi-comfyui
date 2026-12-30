# Core node catalog

Grounded in a live ComfyUI server (1175 nodes). Roles and wiring; always confirm
inputs/COMBO values with `comfy_node_details` on the actual server.

## Loaders (pick per `comfy_list_models` output)

| Node | Key inputs | Outputs (slots) | Gotchas |
|---|---|---|---|
| `CheckpointLoaderSimple` | `ckpt_name` | MODEL, CLIP, VAE (0,1,2) | SD1.5/SDXL all-in-one |
| `ImageOnlyCheckpointLoader` | `ckpt_name` | MODEL, CLIP_VISION, VAE | for img2img-only checkpoints |
| `UNETLoader` | `unet_name`, **`weight_dtype` (required!)** | MODEL | dtype COMBO: default, fp8_e4m3fn, fp8_e4m3fn_fast, fp8_e5m2 — fp8 saves VRAM |
| `CLIPLoader` | `clip_name`, `type` | CLIP | `type` is model-family specific (stable_diffusion, sd3, flux, qwen_image, wan, …) |
| `DualCLIPLoader` | `clip_name1`, `clip_name2`, `type` | CLIP | two-encoder models (flux, sd3, qwen, hunyuan, …) |
| `VAELoader` | `vae_name` | VAE | may include `pixel_space` option |
| `LoraLoader` | `model`, `clip`, `lora_name`, `strength_model`, `strength_clip` | MODEL, CLIP | chain multiple for stacks |
| `UpscaleModelLoader` | `model_name` | UPSCALE_MODEL | feeds `ImageUpscaleWithModel` |
| `ControlNetLoader` | `control_net_name` | CONTROL_NET | feeds `ControlNetApplyAdvanced` |

## Conditioning / latents

| Node | Key inputs | Outputs | Gotchas |
|---|---|---|---|
| `CLIPTextEncode` | `text`, `clip` | CONDITIONING | one for positive, one for negative |
| `CLIPSetLastLayer` | `clip`, `stop_at_clip_layer` | CLIP | SD1.5-style negative-layer tricks |
| `FluxGuidance` | `conditioning`, `guidance` | CONDITIONING | Flux-family, guidance ≈ 3–4 |
| `EmptyLatentImage` | `width`, `height`, `batch_size` | LATENT | SD1.5/SDXL; multiples of 8 |
| `EmptySD3LatentImage` | `width`, `height`, `batch_size` | LATENT | SD3/Flux-family aspect handling |
| `VAEEncode` | `pixels`, `vae` | LATENT | image → latent (img2img, upscale) |
| `VAEDecode` | `samples`, `vae` | IMAGE | latent → image |
| `LatentUpscale` | `samples`, `upscale_method`, `width`, `height`, `crop` | LATENT | latent-space 2x |
| `SetLatentNoiseMask` / `InpaintModelConditioning` | …, `mask` | LATENT / CONDITIONING | inpainting |

## Sampling

| Node | Key inputs | Outputs | Gotchas |
|---|---|---|---|
| `KSampler` | `model`, `seed`, `steps`, `cfg`, `sampler_name`, `scheduler`, `positive`, `negative`, `latent_image`, `denoise` | LATENT | the workhorse; cfg 7 SD / 1–3.5 Flux-family; denoise 1.0 txt2img, 0.35–0.65 img2img |
| `KSamplerAdvanced` | + `add_noise`, `noise_seed`, `start_at_step`, `end_at_step`, `return_with_leftover_noise` | LATENT | two-pass / hires-fix style |
| `SamplerCustom` | `model`, `add_noise`, `noise_seed`, `cfg`, `positive`, `negative`, `sampler`, `sigmas`, `latent_image` | LATENT, LATENT | with `KSamplerSelect`, `BasicScheduler`/`KarrasScheduler`, `RandomNoise`/`DisableNoise` for custom pipelines |

46 samplers on a typical server (`euler`, `euler_ancestral`, `dpmpp_2m`, `dpmpp_2m_sde`, `uni_pc`, …); schedulers: `normal`, `karras`, `simple`, `sgm_uniform`, `ddim_uniform`, `beta`, … — get the exact list from `comfy_node_details KSampler`.

## Image I/O and transforms

| Node | Key inputs | Outputs | Gotchas |
|---|---|---|---|
| `LoadImage` | `image` (COMBO of files in ComfyUI `input/`) | **IMAGE, MASK** (slots 0,1) | mask from alpha channel |
| `LoadImageMask` | `image`, `channel` | MASK | channel: alpha/red/green/blue |
| `SaveImage` | `images`, `filename_prefix` | — | the standard sink; files land in `output/` |
| `PreviewImage` | `images` | — | sink for preview-only runs |
| `SaveAnimatedWEBP` | `images`, `filename_prefix`, `fps`, `lossless`, `quality`, `method` | — | GIF/WEBP animation sink |
| `ImageScale` | `image`, `upscale_method`, `width`, `height`, `crop` | IMAGE | methods: nearest-exact, bilinear, area, bicubic, lanczos; crop: disabled/center |
| `ImageScaleBy` | `image`, `upscale_method`, `scale_by` | IMAGE | relative scaling |
| `ImageUpscaleWithModel` | `upscale_model`, `image` | IMAGE | needs `UpscaleModelLoader` |
| `ImageBatch` / `RepeatImageBatch` | `image1`,`image2` / `image`,`amount` | IMAGE | batching |
| `ImageCrop` | `image`, `width`, `height`, `x`, `y` | IMAGE | manual crop |

## Wiring rules

- Link slot = index into the **source** node's `output` array, e.g. `CheckpointLoaderSimple` → `["3",0]` MODEL, `["3",1]` CLIP, `["3",2]` VAE.
- `LoadImage` outputs `[IMAGE, MASK]`: `["11",0]` image, `["11",1]` mask.
- Type mismatches (MODEL into a LATENT input) are warnings, not errors — but they usually mean a wrong slot; double-check.
- Validate with `comfy_validate_graph` before every `comfy_run_graph`.
