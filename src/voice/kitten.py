"""KittenTTS 2 backend for English. One request per line over private pipes."""
import base64
import contextlib
import json
import os
from pathlib import Path
import sys

REFERENCE = Path(__file__).parent / "voices" / "echan-en-ref34.wav"
TRANSCRIPT = (
    "Oh, you fixed it already. Let me see. Nice work. All the tests passed, even the one that kept "
    "failing yesterday. So, what do you think? Can I steal you away for ten minutes? "
    "I'll grab my jacket. You get to pick the pastries."
)


def send(kind, **payload):
    print(json.dumps(dict(type=kind, **payload)), file=sys.__stdout__, flush=True)


def main():
    if "--prepare" not in sys.argv[2:]:
        os.environ["HF_HUB_OFFLINE"] = "1"
    import numpy as np
    from kittenml import KittenTTS

    model = KittenTTS("KittenML/kitten-tts-2", weights="packed", cache_dir=str(Path(sys.argv[1])))
    if "--prepare" in sys.argv[2:]:
        return
    send("ready", protocol=4, model={"sample_rate": model.sample_rate})
    for line in sys.stdin.buffer:
        job = json.loads(line)
        audio = model.generate(
            job["text"],
            reference=str(REFERENCE),
            reference_text=TRANSCRIPT,
            preset="stable",
            normalize=True,
            advanced={"seed": job["seed"]},
        )
        samples = np.asarray(audio, dtype=np.float32).reshape(-1)
        if not np.isfinite(samples).all() or not samples.size:
            raise ValueError("invalid audio")
        pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2")
        send("chunk", id=job["id"], pcm=base64.b64encode(pcm).decode("ascii"))
        send("end", id=job["id"], samples=pcm.size, stop="complete")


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
