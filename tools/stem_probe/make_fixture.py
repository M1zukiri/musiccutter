#!/usr/bin/env python3
"""生成确定性的“已知两轨”自测夹具。

夹具只用于验证评估器本身：参考 stem 是合成信号，变体是从参考信号按固定规则
派生出来的（完美、串音、互换、减半、静音），不是任何分离模型的输出。
"""

from __future__ import annotations

import argparse
import json
import math
import wave
from pathlib import Path
from typing import Dict, Tuple

import numpy as np

SCHEMA = "stem_probe.fixture/1"


def build_references(
    sample_rate: int = 22050, seconds: float = 2.0, seed: int = 20261130
) -> Tuple[Dict[str, np.ndarray], np.ndarray]:
    """返回 (stems, mixture)。stems 为 (frames, 2) 的 float64，峰值约 0.35。"""
    frames = int(round(sample_rate * seconds))
    t = np.arange(frames, dtype=np.float64) / sample_rate
    rng = np.random.default_rng(seed)

    # 用不互为整数倍的频率降低两轨相关性；左右声道也取不同频率。
    vocals_l = 0.22 * np.sin(2 * math.pi * 523.25 * t)
    vocals_l += 0.10 * np.sin(2 * math.pi * 783.99 * t + 0.3)
    vocals_l *= 0.80 + 0.20 * np.sin(2 * math.pi * 4.0 * t)
    vocals_r = 0.22 * np.sin(2 * math.pi * 659.25 * t)
    vocals_r += 0.10 * np.sin(2 * math.pi * 987.77 * t + 0.7)
    vocals_r *= 0.80 + 0.20 * np.sin(2 * math.pi * 4.0 * t + 0.5)

    noise = rng.standard_normal(frames)
    noise = np.convolve(noise, np.ones(16) / 16.0, mode="same")
    noise /= max(float(np.max(np.abs(noise))), 1e-12)
    accomp_l = 0.20 * np.sin(2 * math.pi * 146.83 * t)
    accomp_l += 0.10 * np.sin(2 * math.pi * 220.00 * t + 1.1)
    accomp_l += 0.05 * noise
    accomp_r = 0.20 * np.sin(2 * math.pi * 196.00 * t)
    accomp_r += 0.10 * np.sin(2 * math.pi * 293.66 * t + 0.4)
    accomp_r += 0.05 * np.roll(noise, 97)

    vocals = np.stack([vocals_l, vocals_r], axis=1)
    accompaniment = np.stack([accomp_l, accomp_r], axis=1)
    for name, arr in (("vocals", vocals), ("accompaniment", accompaniment)):
        peak = float(np.max(np.abs(arr)))
        if peak > 0.35:
            arr *= 0.35 / peak
    stems = {"vocals": vocals, "accompaniment": accompaniment}
    mixture = vocals + accompaniment
    return stems, mixture


def build_variants(stems: Dict[str, np.ndarray]) -> Dict[str, Dict[str, np.ndarray]]:
    vocals = stems["vocals"]
    accompaniment = stems["accompaniment"]
    return {
        "oracle": {
            "vocals": vocals.copy(),
            "accompaniment": accompaniment.copy(),
        },
        "leaked": {
            "vocals": vocals + 0.10 * accompaniment,
            "accompaniment": accompaniment + 0.10 * vocals,
        },
        "swapped": {
            "vocals": accompaniment.copy(),
            "accompaniment": vocals.copy(),
        },
        "gain_half": {
            "vocals": 0.5 * vocals,
            "accompaniment": 0.5 * accompaniment,
        },
        "silent_vocals": {
            "vocals": np.zeros_like(vocals),
            "accompaniment": accompaniment.copy(),
        },
    }


def write_pcm16(path: Path, samples: np.ndarray, sample_rate: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(samples, -1.0, 1.0)
    pcm = np.round(clipped * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(int(pcm.shape[1]))
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm.tobytes())


VARIANTS = {
    "oracle": "与参考逐样本相同（上界，不是模型输出）",
    "leaked": "两轨各串入对方 10% 能量",
    "swapped": "人声与伴奏互换",
    "gain_half": "两轨整体衰减 6 dB（检验 SI-SDR 的增益不变性）",
    "silent_vocals": "人声估计全零，伴奏正确",
}


def write_fixture(output: Path, sample_rate: int = 22050, seconds: float = 2.0,
                  seed: int = 20261130) -> dict:
    output = Path(output)
    stems, mixture = build_references(sample_rate, seconds, seed)
    reference_dir = output / "references"
    for name, samples in stems.items():
        write_pcm16(reference_dir / f"{name}.wav", samples, sample_rate)
    write_pcm16(output / "mixture.wav", mixture, sample_rate)

    variants = build_variants(stems)
    for variant, values in variants.items():
        target = output / "predictions" / variant
        for name, samples in values.items():
            write_pcm16(target / f"{name}.wav", samples, sample_rate)

    manifest = {
        "schema": SCHEMA,
        "kind": "evaluator_selftest_fixture",
        "not_model_output": True,
        "statement": "合成夹具，只用于验证评估器的数值行为；不构成任何分离质量结论。",
        "seed": seed,
        "sample_rate": sample_rate,
        "seconds": seconds,
        "frames": int(round(sample_rate * seconds)),
        "channels": 2,
        "references": sorted(stems),
        "variants": {
            name: {"description": VARIANTS[name], "prediction": f"predictions/{name}"}
            for name in variants
        },
    }
    (output / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate a deterministic two-stem fixture.")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--sample-rate", type=int, default=22050)
    parser.add_argument("--seconds", type=float, default=2.0)
    parser.add_argument("--seed", type=int, default=20261130)
    args = parser.parse_args(argv)
    manifest = write_fixture(args.output, args.sample_rate, args.seconds, args.seed)
    print(f"fixture written: {args.output}")
    print(f"references: {', '.join(manifest['references'])}")
    print(f"variants: {', '.join(manifest['variants'])}")
    print("kind: evaluator_selftest_fixture (not model output)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
