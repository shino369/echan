"""KittenTTS 2 backend for English. One request per line over private pipes."""
import base64
import contextlib
import json
import os
from pathlib import Path
import sys
import tempfile

MODEL = "KittenML/kitten-tts-2"
REFERENCE = Path(__file__).parent / "voices" / "echan-en-ref34.wav"
TRANSCRIPT = (
    "Oh, you fixed it already. Let me see. Nice work. All the tests passed, even the one that kept "
    "failing yesterday. So, what do you think? Can I steal you away for ten minutes? "
    "I'll grab my jacket. You get to pick the pastries."
)


def send(kind, **payload):
    print(json.dumps(dict(type=kind, **payload)), file=sys.__stdout__, flush=True)


def prepare(cache):
    # Match kittenml 0.9.9's packed file selection without loading weights
    # into a second process when the daemon already has a warm worker.
    from huggingface_hub import hf_hub_download, snapshot_download
    from kittenml.get_model import _kitten2_files
    from kittenml.repo import resolve_repo
    from kittenml.kittentts2.vocoder import CHATTERBOX_REPO, S3GEN_WEIGHTS

    _, _, config = resolve_repo(MODEL, cache)
    snapshot_download(
        repo_id=MODEL, cache_dir=cache, allow_patterns=_kitten2_files(config, weights="packed")
    )
    hf_hub_download(repo_id=CHATTERBOX_REPO, filename=S3GEN_WEIGHTS, cache_dir=cache)


class DecodeWorkspace:
    """One serial worker owns one CUDA stream and one graph memory pool."""

    def __init__(self):
        self.stream = None
        self.pool_owner = None


def graph_decoder(torch, forward, workspace):
    """Capture only repeated single-token passes, never the prompt or sampler."""
    graph = None
    steps = 0
    fixed = output = None

    def run(*args, **kw):
        nonlocal graph, steps, fixed, output
        steps += 1
        # Warm up on the actual utterance. A second text chunk owns a new
        # cache and must never replay a graph with the previous addresses.
        if (steps <= 3 or kw["inputs_embeds"].shape[1] != 1 or
                (fixed and kw["cache"] is not fixed["cache"])):
            return forward(*args, **kw)
        mask = kw["attention_mask"]["full_attention"]
        if graph is None:
            fixed = dict(kw, inputs_embeds=kw["inputs_embeds"].clone(),
                         position_ids=kw["position_ids"].clone(),
                         attention_mask={"full_attention": mask.clone()})
            graph = torch.cuda.CUDAGraph()
            # Keep the last graph alive until capture_end. A pool ID alone
            # does not keep PyTorch's allocator pool alive between captures.
            owner = workspace.pool_owner
            graph.capture_begin(pool=owner.pool() if owner is not None else None)
            try:
                output = forward(**fixed)
            finally:
                graph.capture_end()
            workspace.pool_owner = graph
        else:
            fixed["inputs_embeds"].copy_(kw["inputs_embeds"])
            fixed["position_ids"].copy_(kw["position_ids"])
            fixed["attention_mask"]["full_attention"].copy_(mask)
        graph.replay()
        return output

    return run


@contextlib.contextmanager
def fast_decode(torch, lm, workspace):
    # The cache and all its addresses live for a single generate() call.
    # Keep the Kitten speaker hook, prefill, sampling and vocoder intact.
    decoder = lm.model
    config = lm.generation_config
    cache, compile_off = config.cache_implementation, config.disable_compile
    previous = torch.cuda.current_stream()
    # Cached allocations are stream-specific. Reuse the stream, but
    # capture a fresh graph for each generation's distinct cache addresses.
    if workspace.stream is None:
        workspace.stream = torch.cuda.Stream()
    stream = workspace.stream
    stream.wait_stream(previous)
    decoder.forward = graph_decoder(torch, decoder.forward, workspace)
    try:
        with torch.cuda.stream(stream):
            config.cache_implementation = "static"
            config.disable_compile = True
            yield
    finally:
        del decoder.forward
        config.cache_implementation, config.disable_compile = cache, compile_off
        previous.wait_stream(stream)


def accelerator(model, torch):
    # This adapter depends on the tested Qwen3 static-cache and mask layout.
    # Other installs keep using Kitten's ordinary public generation API.
    if os.getenv("ECHAN_KITTEN_CUDA_GRAPH") == "0" or not str(model.device).startswith("cuda"):
        return None
    import transformers
    from importlib.metadata import version

    if (version("kittenml") == "0.9.9" and transformers.__version__ == "5.27.1"
            and torch.__version__.split("+")[0] == "2.11.0"
            and model.model.config.model_type == "qwen3"
            and "forward" not in vars(model.model.model)):
        workspace = DecodeWorkspace()
        return lambda: fast_decode(torch, model.model, workspace)
    return None


def synthesizer(model, accelerate):
    import numpy as np

    def synth(job):
        nonlocal accelerate

        def generate():
            audio = model.generate(
                job["text"],
                reference=str(REFERENCE),
                reference_text=TRANSCRIPT,
                preset="expressive" if job.get("expressive") else "stable",
                normalize=True,
                advanced={"seed": job["seed"]},
            )
            samples = np.asarray(audio, dtype=np.float32).reshape(-1)
            if not samples.size or not np.isfinite(samples).all():
                raise ValueError("invalid audio")
            return samples

        if accelerate and job.get("fast"):
            try:
                with accelerate():
                    return generate()
            except Exception:
                # An unsupported GPU or a failed capture must not lose the
                # line. The context restored the original model and settings.
                accelerate = None
        return generate()

    return synth


def trim_cuda_cache(torch, device):
    # Longer utterances and retries can leave a series of increasingly
    # large, unused blocks. Keep normal warm buffers and trim only excess.
    if str(device).startswith("cuda"):
        unused = torch.cuda.memory_reserved() - torch.cuda.memory_allocated()
        if unused > 1024**3:
            torch.cuda.empty_cache()


def ensure_temp(cache):
    """Restricted desktop sessions may not have a writable system temp directory."""
    try:
        tempfile.gettempdir()
    except FileNotFoundError:
        folder = Path(cache) / "tmp"
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        tempfile.tempdir = str(folder)


def main():
    cache = str(Path(sys.argv[1]))
    ensure_temp(cache)
    if "--prepare" in sys.argv[2:]:
        return prepare(cache)
    os.environ["HF_HUB_OFFLINE"] = "1"
    import numpy as np
    import torch
    from kittenml import KittenTTS

    model = KittenTTS(MODEL, weights="packed", cache_dir=cache)
    with torch.inference_mode():
        accelerate = accelerator(model, torch)
        if accelerate:
            # Compute only the bundled speaker conditioning during warmup.
            model._speaker(None, str(REFERENCE), TRANSCRIPT)
        synth = synthesizer(model, accelerate)
        del accelerate  # The synthesizer can release its workspace on fallback.
        send("ready", protocol=4, model={"sample_rate": model.sample_rate})
        for line in sys.stdin.buffer:
            job = json.loads(line)
            samples = synth(job)
            pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2")
            send("chunk", id=job["id"], pcm=base64.b64encode(pcm).decode("ascii"))
            send("end", id=job["id"], samples=pcm.size, stop="complete")
            trim_cuda_cache(torch, model.device)


if __name__ == "__main__":
    # The model can write diagnostics to stdout. Keep the protocol separate.
    with contextlib.redirect_stdout(sys.stderr):
        try:
            main()
        except Exception as exc:
            if "--prepare" in sys.argv[2:]:
                print(f"KittenTTS initialization failed: {type(exc).__name__}", file=sys.stderr)
            send("fatal", error={"code": type(exc).__name__})
            sys.exit(1)
