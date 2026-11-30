#!/usr/bin/env python3
"""只读环境探针：检查本地是否具备两轨分离实验的前提。

不联网、不下载、不加载权重、不推理、不扫描用户目录。只读取包元数据与两个
已知缓存位置（torch hub checkpoints、HuggingFace 中名字含 demucs 的模型目录）。
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import os
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List

SCHEMA = "stem_probe.environment/1"
EXPECTED_STEMS = ("vocals", "accompaniment")
WEIGHT_SUFFIXES = {".th", ".pt", ".pth", ".bin", ".safetensors"}


def package_versions() -> Dict[str, str | None]:
    names = ("numpy", "demucs", "torch", "soundfile", "librosa", "onnxruntime")
    result: Dict[str, str | None] = {}
    for name in names:
        try:
            result[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            result[name] = None
    return result


def _torch_root() -> Path:
    env = os.environ.get("TORCH_HOME")
    if env:
        return Path(env)
    return Path.home() / ".cache" / "torch"


def _hf_root() -> Path:
    env = os.environ.get("HF_HOME")
    if env:
        return Path(env)
    return Path.home() / ".cache" / "huggingface"


def find_weight_candidates() -> List[dict]:
    """只查两个约定缓存位置，不递归扫描其他目录。"""
    candidates: List[dict] = []
    checkpoint_dir = _torch_root() / "hub" / "checkpoints"
    if checkpoint_dir.is_dir():
        for path in sorted(checkpoint_dir.iterdir()):
            if path.is_file() and path.suffix.lower() in WEIGHT_SUFFIXES:
                candidates.append(
                    {
                        "cache": "torch/hub/checkpoints",
                        "name": path.name,
                        "bytes": path.stat().st_size,
                        "confirmed": False,
                        "reason": (
                            "torch hub checkpoint; demucs ownership not confirmed offline"
                        ),
                    }
                )

    hf_hub = _hf_root() / "hub"
    if hf_hub.is_dir():
        for model_dir in sorted(hf_hub.iterdir()):
            if not model_dir.is_dir() or "demucs" not in model_dir.name.lower():
                continue
            for path in sorted(model_dir.rglob("*")):
                if path.is_file() and path.suffix.lower() in WEIGHT_SUFFIXES:
                    candidates.append(
                        {
                            "cache": "huggingface/hub",
                            "name": path.relative_to(hf_hub).as_posix(),
                            "bytes": path.stat().st_size,
                            "confirmed": True,
                            "reason": "huggingface model directory name contains 'demucs'",
                        }
                    )
    return candidates


def check_known_stems(data_dir: Path | None) -> dict:
    if data_dir is None:
        return {
            "checked": False,
            "ready": False,
            "path_given": False,
            "missing": list(EXPECTED_STEMS),
            "files": [],
        }
    if not data_dir.is_dir():
        return {
            "checked": True,
            "ready": False,
            "path_given": True,
            "error": "not a directory",
            "missing": list(EXPECTED_STEMS),
            "files": [],
        }
    files = {
        path.stem.lower(): path.name
        for path in sorted(data_dir.iterdir())
        if path.is_file() and path.suffix.lower() == ".wav"
    }
    missing = [name for name in EXPECTED_STEMS if name not in files]
    return {
        "checked": True,
        "ready": not missing,
        "path_given": True,
        "missing": missing,
        "files": sorted(files.values()),
    }


def ffmpeg_status() -> dict:
    executable = shutil.which("ffmpeg")
    if not executable:
        return {"on_path": False, "version": None}
    try:
        proc = subprocess.run(
            [executable, "-version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        first = (proc.stdout or "").splitlines()
        return {"on_path": True, "version": first[0] if first else None}
    except (OSError, subprocess.SubprocessError):
        return {"on_path": True, "version": None}


def build_report(data_dir: Path | None = None) -> dict:
    packages = package_versions()
    candidates = find_weight_candidates()
    confirmed_weights = [item for item in candidates if item["confirmed"]]
    known_stems = check_known_stems(data_dir)
    has_separator = packages.get("demucs") is not None
    model_available = bool(confirmed_weights)

    reasons: List[str] = []
    next_steps: List[str] = []
    if not has_separator:
        status = "UNTESTED_NO_SEPARATOR"
        reasons.append("未安装可用的分离器包（demucs 元数据不存在）")
        next_steps.append("在获批后安装分离器；本任务禁止安装")
    elif not model_available:
        if candidates:
            status = "UNTESTED_UNCONFIRMED_WEIGHTS"
            reasons.append(
                f"发现 {len(candidates)} 个候选权重，但无法离线确认属于 demucs；"
                "只报候选，不置 READY"
            )
            next_steps.append("确认候选权重来源后，将其放入明确命名的 demucs 缓存")
        else:
            status = "UNTESTED_NO_LOCAL_WEIGHTS"
            reasons.append("demucs 已安装，但两个约定权重缓存均为空；下载权重被本任务禁止")
            next_steps.append("在获批后把权重放入本地缓存，或指定本地权重目录")
    elif not known_stems["ready"]:
        status = "UNTESTED_NO_KNOWN_STEMS"
        reasons.append("本地有权重，但没有同时具备 vocals.wav 与 accompaniment.wav 的已知参考")
        next_steps.append("提供已知两轨参考素材后，再用 stem_eval.py 评估真实预测")
    else:
        status = "READY"
        reasons.append("本地检测到权重与已知两轨参考；仍需人工确认权重与素材授权")
        next_steps.append("运行分离得到真实预测，再执行 stem_eval.py")

    if known_stems["checked"] and not known_stems["ready"]:
        reasons.append(
            "已知参考缺少: " + ", ".join(known_stems["missing"])
        )

    return {
        "schema": SCHEMA,
        "checked_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "python": sys.version.split()[0],
        "packages": packages,
        "demucs_cli_on_path": shutil.which("demucs") is not None,
        "ffmpeg": ffmpeg_status(),
        "weights": {
            "candidates": candidates,
            "confirmed": confirmed_weights,
            "searched": [
                "torch hub checkpoints",
                "huggingface hub models containing 'demucs'",
            ],
            "verified": False,
        },
        "known_stems": known_stems,
        "separation_test": "READY" if status == "READY" else "UNTESTED",
        "status": status,
        "reasons": reasons,
        "next_steps": next_steps,
        "notes": [
            "探针不联网、不加载权重、不推理。",
            "confirmed 只按 HuggingFace 缓存路径判断，未加载权重；verified 固定为 false。",
            "torch hub 检查点一律只记为候选，不据此置 READY。",
        ],
    }


def format_text(report: dict) -> str:
    lines = [
        f"stem_probe environment ({SCHEMA})",
        f"status: {report['status']}",
        f"separation_test: {report['separation_test']}",
        f"python: {report['python']}",
    ]
    for name, version in report["packages"].items():
        lines.append(f"{name}: {version or 'not installed'}")
    lines.append(f"demucs cli on PATH: {report['demucs_cli_on_path']}")
    ff = report["ffmpeg"]
    lines.append(f"ffmpeg: {'yes' if ff['on_path'] else 'no'}" + (f" ({ff['version']})" if ff.get("version") else ""))
    weights = report["weights"]
    lines.append(
        f"weight candidates: {len(weights['candidates'])}"
        f" (confirmed: {len(weights['confirmed'])})"
    )
    for item in weights["candidates"]:
        mark = "confirmed" if item["confirmed"] else "candidate"
        lines.append(
            f"  - {item['cache']}/{item['name']} ({item['bytes']} bytes, {mark})"
        )
    known = report["known_stems"]
    if known["checked"]:
        lines.append(f"known stems ready: {known['ready']} (missing: {', '.join(known['missing']) or 'none'})")
    else:
        lines.append("known stems ready: not checked (no --data-dir)")
    lines.append("reasons:")
    for reason in report["reasons"]:
        lines.append(f"  - {reason}")
    lines.append("next steps:")
    for step in report["next_steps"]:
        lines.append(f"  - {step}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Probe local separation prerequisites offline.")
    parser.add_argument("--json", type=Path, help="write JSON report")
    parser.add_argument("--data-dir", type=Path, help="directory with vocals.wav / accompaniment.wav")
    parser.add_argument(
        "--require-ready",
        action="store_true",
        help="exit 3 unless status is READY",
    )
    args = parser.parse_args(argv)
    report = build_report(args.data_dir)
    print(format_text(report))
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    if args.require_ready and report["status"] != "READY":
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
