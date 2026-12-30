# ComfyUI pipeline recipes

Node chains for the common jobs. Always confirm exact inputs and COMBO values with
`comfy_node_details` on the live server before writing the graph — custom nodes and
server versions change signatures. Links are written as `["<srcNodeId>", slot]`.

Conventions used below: node ids in quotes; `CKPT` = checkpoint txt2img chain,
`UNET` = diffusion-model (Flux/Qwen/Z-Image style) chain.

## 1. txt2img from a checkpoint (SD1.5/SDXL)

```
"3" CheckpointLoaderSimple  ckpt_name=<from comfy_list_models checkpoint>
      outputs: [MODEL, CLIP, VAE]  (slots 0, 1, 2)
"4" CLIPTextEncode  text=<prompt>            clip=["3", 1]   → CONDITIONING
"5" CLIPTextEncode  text=<negative or "">    clip=["3", 1]   → CONDITIONING
"6" EmptyLatentImage  width height batch_size=1              → LATENT
"7" KSampler  model=["3",0] positive=["4",0] negative=["5",0]
      latent_image=["6",0] seed steps cfg sampler_name scheduler denoise=1 → LATENT
"8" VAEDecode  samples=["7",0] vae=["3",2]                    → IMAGE
"9" SaveImage  images=["8",0] filename_prefix="ComfyUI"
```

## 2. txt2img from a diffusion model (UNET — e.g. Flux, Qwen-Image, Z-Image)

Used when `comfy_list_models` shows `unet` files but no `checkpoint`s (or the user
names a Flux/Qwen/Z-Image model):

```
"1" UNETLoader  unet_name=<unet file>  weight_dtype=<fp8_e4m3fn|default|...>  → MODEL
"2" DualCLIPLoader  clip_name1 clip_name2 type=<family, e.g. flux|sd3|qwen_image...>  → CLIP
    (single-encoder models: CLIPLoader clip_name type=<family>)
"9" VAELoader  vae_name=<vae file>                                        → VAE
"4"/"5" CLIPTextEncode  text clip=["2",0]
"6" EmptyLatentImage (or EmptySD3LatentImage for SD3/Flux sizes)          → LATENT
"7" KSampler  model=["1",0] positive=["4",0] negative=["5",0] latent_image=["6",0]
      cfg low (1.0–3.5 for Flux-family) steps 8–30 sampler euler scheduler simple/karras
"8" VAEDecode  samples=["7",0] vae=["9",0]
"10" SaveImage  images=["8",0]
```

Flux-family tip: insert `FluxGuidance (conditioning=["4",0], guidance=3.5)` between
CLIPTextEncode and KSampler when the prompt needs stronger adherence. Check
`ModelSamplingFlux` only if the model card asks for shifted sigmas — prefer
`KSampler`'s built-in scheduler first.

## 3. img2img (edit/variation of an existing image)

```
"11" LoadImage  image=<file from ComfyUI input/>   → [IMAGE, MASK]
"12" VAEEncode  pixels=["11",0] vae=["9",0] (or ["3",2])  → LATENT
"7"  KSampler  latent_image=["12",0] denoise=0.35–0.65  (lower = closer to original)
… VAEDecode → SaveImage as above
```

## 4. Upscale

- Quick 2x–4x: `LoadImage → ImageScale (upscale_method=lanczos, width/height or ImageScaleBy scale_by) → SaveImage`.
- Model-based (sharper): `UpscaleModelLoader model_name → ImageUpscaleWithModel (image=["11",0], model) → SaveImage`, optionally then `ImageScale` to the exact target size.
- Latent 2x+: `VAEEncode → LatentUpscale → KSampler denoise≈0.2–0.4 → VAEDecode`.

## 5. LoRA / style

Stack `LoraLoader` between loader and sampler: `LoraLoader(model=["3",0], clip=["3",1], lora_name, strength_model≈1.0, strength_clip≈1.0)` → feeds KSampler model/positive/negative CLIP.

## 6. ControlNet

`ControlNetLoader → ControlNetApplyAdvanced(positive, negative, control_net, image=<LoadImage>, strength 0–1, start/end_percent) → KSampler`.

## 7. Inpaint

`LoadImage` + `LoadImageMask(channel=alpha/red...) → InpaintModelConditioning(positive, negative, vae, pixels, mask) → KSampler denoise=1 → VAEDecode`.

## 8. Animation / GIF

If VHS nodes are installed (`comfy_list_nodes filter:"VHS"`): `VHS_VideoCombine` sink.
Otherwise: render frames (batch or loop over seeds via `RepeatImageBatch`), then
`SaveAnimatedWEBP(images, filename_prefix, fps=8, lossless=false, quality=90, method=4)`.

## 9. Batch

`EmptyLatentImage batch_size=N` (txt2img) or `RepeatImageBatch(image, amount=N)` (images), one SaveImage at the end.

## Graph-writing rules

- Keys are arbitrary string ids; links are `["<srcId>", <slot>]` — slot indexes the **source's** `output` array (`["3", 0]` = first output).
- Every `required` input of every node must be present (validate_graph enforces this).
- At least one sink: `SaveImage`, `PreviewImage`, `SaveAnimatedWEBP`, `SaveAudio`, `VHS_VideoCombine`.
- Widget values must be in the node's COMBO list (validated against the live server).
- Always `comfy_validate_graph` → fix `ERROR:` lines → `comfy_run_graph`. Never queue an invalid graph.
