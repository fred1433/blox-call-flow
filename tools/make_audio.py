"""Generate the placeholder recordings listed in flow.yaml with a local TTS (no API, no cost).

Voice: Kokoro-82M (Apache-2.0 weights, hexgrad/Kokoro-82M), run through kokoro-onnx (MIT), voice af_heart.
Usage:
  uv run --with kokoro-onnx --with soundfile --with pyyaml python tools/make_audio.py
Model files are read from KOKORO_DIR (default ~/.cache/kokoro-onnx): kokoro-v1.0.onnx and voices-v1.0.bin,
from the kokoro-onnx release page. Replace any file in site/audio/ with your own recording of the same name.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import soundfile as sf
import yaml
from kokoro_onnx import Kokoro

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "audio"
VOICE = os.environ.get("KOKORO_VOICE", "af_heart")
MODEL_DIR = Path(os.environ.get("KOKORO_DIR", Path.home() / ".cache" / "kokoro-onnx"))


def to_mp3(wav: Path, mp3: Path) -> None:
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(wav), "-ac", "1", "-ar", "22050",
                    "-b:a", "64k", str(mp3)], check=True)


def main() -> int:
    flow = yaml.safe_load((ROOT / "flow.yaml").read_text())
    only = set(sys.argv[1:])
    tts = Kokoro(str(MODEL_DIR / "kokoro-v1.0.onnx"), str(MODEL_DIR / "voices-v1.0.bin"))
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for key, msg in flow["messages"].items():
            if only and key not in only:
                continue
            samples, rate = tts.create(msg["text"], voice=VOICE, speed=0.95, lang="en-us")
            wav = Path(tmp) / f"{key}.wav"
            sf.write(wav, samples, rate)
            to_mp3(wav, OUT / msg["file"])
            print(f"{msg['file']}: {len(samples) / rate:.1f} s")
    # The tone before a message: 0.4 s at 1 kHz.
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=1000:duration=0.4",
                    "-af", "afade=t=in:d=0.02,afade=t=out:st=0.36:d=0.04,volume=0.4", "-ac", "1", "-ar", "22050",
                    "-b:a", "64k", str(OUT / "tone.mp3")], check=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
