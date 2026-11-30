#!/usr/bin/env python3
"""两轨分离的最小数值评估工具。

只读取参考 stem 与预测 stem，输出 SI-SDR 矩阵、投影漏音、混合残差和电平。
不训练、不推理、不下载权重，也不对分离质量给 verdict。

用法:
    python tools/stem_probe/stem_eval.py --reference REF_DIR --estimate EST_DIR
"""

from __future__ import annotations

import argparse
import json
import math
import struct
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Sequence, Tuple

import numpy as np

SCHEMA = "stem_probe.eval/1"
FLOOR_DB = -100.0
CEIL_DB = 100.0
# 参考信号 RMS 低于 -100 dBFS 时视为静音，SI-SDR 无定义。
MIN_REF_RMS = 1e-5
MIN_REF_POWER = MIN_REF_RMS * MIN_REF_RMS
SILENT_EST_RMS_DBFS = -80.0

METRIC_LIMITS = [
    "SI-SDR 对整体增益不敏感：估计乘任意正系数得分不变；电平必须另看 rms_dbfs。",
    "rms_dbfs / peak_dbfs 不裁掉正 dBFS：float WAV 可超过满刻度，正值表示过载程度。",
    "SI-SDR 对极性不敏感：估计取反仍得满分；这不能说明波形方向正确。",
    "参考 RMS 低于 -100 dBFS 时 SI-SDR 记为 null，不用伪造数字代替。",
    "投影漏音假设参考 stem 之间不高度相关；相关参考下该比值只作诊断，不是 BSS Eval SIR。",
    "全部指标按通道计算后取有限值均值；单通道静音不会被当成 0 dB 参与平均。",
    "本工具不提供 PESQ / STOI 等感知指标，也不判断分离方案是否可用。",
]


class EvaluationError(Exception):
    """输入结构不满足评估前提。"""


@dataclass(frozen=True)
class WavData:
    sample_rate: int
    samples: np.ndarray  # shape: (frames, channels), float64
    bits: int
    encoding: str  # "pcm" | "float"


def _parse_fmt(body: bytes, path: Path) -> Tuple[int, int, int, int]:
    if len(body) < 16:
        raise EvaluationError(f"fmt chunk too short: {path}")
    audio_format, channels, sample_rate, _byte_rate, _align, bits = struct.unpack_from(
        "<HHIIHH", body, 0
    )
    if audio_format == 0xFFFE:  # WAVE_FORMAT_EXTENSIBLE
        if len(body) < 40:
            raise EvaluationError(f"extensible fmt chunk too short: {path}")
        audio_format = struct.unpack_from("<H", body, 24)[0]
    if channels <= 0:
        raise EvaluationError(f"invalid channel count {channels}: {path}")
    if sample_rate <= 0:
        raise EvaluationError(f"invalid sample rate {sample_rate}: {path}")
    return audio_format, channels, sample_rate, bits


def read_wav(path: Path) -> WavData:
    """读取 PCM / IEEE float WAV，返回 (frames, channels) 的 float64。"""
    path = Path(path)
    raw = path.read_bytes()
    if len(raw) < 12 or raw[0:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise EvaluationError(f"not a RIFF/WAVE file: {path}")

    fmt: Tuple[int, int, int, int] | None = None
    payload: bytes | None = None
    pos = 12
    while pos + 8 <= len(raw):
        chunk_id = raw[pos : pos + 4]
        size = struct.unpack_from("<I", raw, pos + 4)[0]
        start = pos + 8
        end = start + size
        if end > len(raw):
            raise EvaluationError(f"truncated chunk {chunk_id!r}: {path}")
        if chunk_id == b"fmt ":
            fmt = _parse_fmt(raw[start:end], path)
        elif chunk_id == b"data":
            payload = raw[start:end]
        pos = end + (size & 1)

    if fmt is None:
        raise EvaluationError(f"missing fmt chunk: {path}")
    if payload is None:
        raise EvaluationError(f"missing data chunk: {path}")

    audio_format, channels, sample_rate, bits = fmt
    bytes_per_sample = (bits + 7) // 8
    frame_bytes = bytes_per_sample * channels
    if frame_bytes <= 0:
        raise EvaluationError(f"invalid frame size: {path}")
    if len(payload) % frame_bytes:
        raise EvaluationError(f"data chunk not frame aligned: {path}")
    frames = len(payload) // frame_bytes

    if audio_format == 1:  # PCM
        if bits == 8:
            data = np.frombuffer(payload, dtype=np.uint8).astype(np.float64)
            data = (data - 128.0) / 128.0
        elif bits == 16:
            data = np.frombuffer(payload, dtype="<i2").astype(np.float64) / 32768.0
        elif bits == 24:
            b = np.frombuffer(payload, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
            v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
            v = np.where(v >= 0x800000, v - 0x1000000, v)
            data = v.astype(np.float64) / 8388608.0
        elif bits == 32:
            data = np.frombuffer(payload, dtype="<i4").astype(np.float64) / 2147483648.0
        else:
            raise EvaluationError(f"unsupported PCM bit depth {bits}: {path}")
        encoding = "pcm"
    elif audio_format == 3:  # IEEE float
        if bits == 32:
            data = np.frombuffer(payload, dtype="<f4").astype(np.float64)
        elif bits == 64:
            data = np.frombuffer(payload, dtype="<f8").astype(np.float64)
        else:
            raise EvaluationError(f"unsupported float bit depth {bits}: {path}")
        encoding = "float"
    else:
        raise EvaluationError(f"unsupported WAV format {audio_format}: {path}")

    data = data.reshape(frames, channels)
    if not np.all(np.isfinite(data)):
        raise EvaluationError(f"non-finite samples: {path}")
    return WavData(sample_rate=sample_rate, samples=data, bits=bits, encoding=encoding)


def _mean_power(x: np.ndarray) -> float:
    return float(np.mean(np.square(x, dtype=np.float64)))


def rms_dbfs(x: np.ndarray) -> float:
    power = _mean_power(np.asarray(x, dtype=np.float64).ravel())
    if power <= 1e-24:
        return -240.0
    return float(max(-240.0, 10.0 * math.log10(power)))


def peak_dbfs(x: np.ndarray) -> float:
    peak = float(np.max(np.abs(np.asarray(x, dtype=np.float64).ravel()), initial=0.0))
    if peak <= 1e-12:
        return -240.0
    return float(max(-240.0, 20.0 * math.log10(peak)))


def si_sdr(estimate: np.ndarray, reference: np.ndarray) -> float | None:
    """尺度不变 SDR（dB）。参考过静或长度为空时返回 None。"""
    est = np.asarray(estimate, dtype=np.float64).ravel()
    ref = np.asarray(reference, dtype=np.float64).ravel()
    if est.shape != ref.shape:
        raise EvaluationError(f"length mismatch: {est.size} != {ref.size}")
    if est.size == 0:
        raise EvaluationError("empty signal")

    ref_power = _mean_power(ref)
    if ref_power < MIN_REF_POWER:
        return None

    ref_energy = float(np.dot(ref, ref))
    if ref_energy <= 0.0:
        return None
    alpha = float(np.dot(est, ref) / ref_energy)
    target = alpha * ref
    noise = est - target
    target_power = _mean_power(target)
    noise_power = _mean_power(noise)

    if target_power < 1e-12:
        return FLOOR_DB
    if noise_power <= 1e-12 * target_power:
        return CEIL_DB
    value = 10.0 * math.log10(target_power / noise_power)
    return float(np.clip(value, FLOOR_DB, CEIL_DB))


def _projected_power(signal: np.ndarray, basis: np.ndarray) -> float | None:
    basis_energy = float(np.dot(basis, basis))
    if basis_energy <= 0.0:
        return None
    return float(np.dot(signal, basis) ** 2 / basis_energy)


def projection_leakage_db(
    estimate: np.ndarray, reference_self: np.ndarray, reference_other: np.ndarray
) -> float | None:
    """估计中落到另一 stem 方向的能量 / 落到自身 stem 方向的能量（dB）。"""
    est = np.asarray(estimate, dtype=np.float64).ravel()
    ref_self = np.asarray(reference_self, dtype=np.float64).ravel()
    ref_other = np.asarray(reference_other, dtype=np.float64).ravel()
    if est.shape != ref_self.shape or est.shape != ref_other.shape:
        raise EvaluationError("length mismatch in leakage calculation")
    if _mean_power(ref_self) < MIN_REF_POWER or _mean_power(ref_other) < MIN_REF_POWER:
        return None
    self_energy = float(np.dot(ref_self, ref_self))
    other_energy = float(np.dot(ref_other, ref_other))
    if self_energy <= 0.0 or other_energy <= 0.0:
        return None
    correlation = abs(float(np.dot(ref_self, ref_other))) / math.sqrt(
        self_energy * other_energy
    )
    if correlation > 0.999:
        # 两轨几乎共线时投影无法区分来源，漏音比值没有意义。
        return None
    p_self = _projected_power(est, ref_self)
    p_other = _projected_power(est, ref_other)
    if p_self is None or p_other is None or p_self <= 0.0:
        return None
    if p_other <= 0.0:
        return FLOOR_DB
    value = 10.0 * math.log10(p_other / p_self)
    return float(np.clip(value, FLOOR_DB, CEIL_DB))


def _aggregate(values: Iterable[float | None]) -> float | None:
    finite = [v for v in values if v is not None and math.isfinite(v)]
    if not finite:
        return None
    return float(sum(finite) / len(finite))


def _r(value: float | None) -> float | None:
    if value is None:
        return None
    return round(float(value), 4)


def _wav_map(directory: Path) -> Dict[str, Path]:
    if not directory.is_dir():
        raise EvaluationError(f"not a directory: {directory}")
    result: Dict[str, Path] = {}
    for path in sorted(directory.iterdir()):
        if path.is_file() and path.suffix.lower() == ".wav":
            key = path.stem.lower()
            if key in result:
                raise EvaluationError(f"duplicate stem name: {path.stem}")
            result[key] = path
    return result


def evaluate_stems(
    references: Dict[str, np.ndarray],
    estimates: Dict[str, np.ndarray],
    sample_rate: int,
    stems: Sequence[str],
) -> dict:
    missing = [name for name in stems if name not in estimates]
    matrix: Dict[str, Dict[str, float | None]] = {}
    per_stem: Dict[str, dict] = {}

    for est_name in stems:
        if est_name not in estimates:
            continue
        matrix[est_name] = {}
        est = estimates[est_name]
        per_stem[est_name] = {
            "si_sdr_by_channel_db": [],
            "leakage_by_channel_db": {},
            "rms_dbfs": _r(rms_dbfs(est)),
            "peak_dbfs": _r(peak_dbfs(est)),
            "samples": int(est.shape[0]),
            "channels": int(est.shape[1]),
        }
        for ref_name in stems:
            ref = references[ref_name]
            values = [si_sdr(est[:, ch], ref[:, ch]) for ch in range(est.shape[1])]
            matrix[est_name][ref_name] = _r(_aggregate(values))
            if ref_name == est_name:
                per_stem[est_name]["si_sdr_by_channel_db"] = [
                    _r(v) for v in values
                ]
                per_stem[est_name]["si_sdr_db"] = _r(_aggregate(values))
            else:
                leak_values = [
                    projection_leakage_db(
                        est[:, ch], references[est_name][:, ch], ref[:, ch]
                    )
                    for ch in range(est.shape[1])
                ]
                per_stem[est_name]["leakage_by_channel_db"][ref_name] = [
                    _r(v) for v in leak_values
                ]

    # 每个 stem 只保留“漏到其他 stem”的聚合值，通道明细已在上面。
    for est_name, info in per_stem.items():
        info["leakage_db"] = {
            other: _r(_aggregate(values))
            for other, values in info.pop("leakage_by_channel_db").items()
        }

    estimates_sum = sum(estimates[name] for name in stems if name in estimates)
    references_sum = sum(references[name] for name in stems)
    if missing:
        mixture_residual_db = None
    else:
        residual_power = _mean_power(estimates_sum - references_sum)
        reference_power = _mean_power(references_sum)
        if reference_power < MIN_REF_POWER:
            mixture_residual_db = None
        elif residual_power <= 0.0:
            mixture_residual_db = FLOOR_DB
        else:
            mixture_residual_db = float(
                np.clip(10.0 * math.log10(residual_power / reference_power), FLOOR_DB, CEIL_DB)
            )

    diagnostics: List[dict] = []
    for name in stems:
        if name not in estimates:
            continue
        if per_stem[name]["rms_dbfs"] <= SILENT_EST_RMS_DBFS:
            diagnostics.append(
                {"kind": "silent_estimate", "stem": name, "rms_dbfs": per_stem[name]["rms_dbfs"]}
            )
        for other, leak in per_stem[name]["leakage_db"].items():
            if leak is not None and leak > -10.0:
                diagnostics.append(
                    {"kind": "high_leakage", "stem": name, "into": other, "leakage_db": leak}
                )

    if len(stems) == 2:
        first, second = stems
        if first in estimates and second in estimates:
            d0 = matrix[first].get(first)
            x0 = matrix[first].get(second)
            d1 = matrix[second].get(second)
            x1 = matrix[second].get(first)
            if None not in (d0, x0, d1, x1) and x0 > d0 and x1 > d1:
                diagnostics.append(
                    {
                        "kind": "channel_swap",
                        "stems": [first, second],
                        "detail": "每个估计与对方参考更相似",
                    }
                )

    return {
        "schema": SCHEMA,
        "kind": "stem_separation_metrics",
        "valid": not missing,
        "errors": [f"missing estimate: {name}" for name in missing],
        "warnings": [],
        "sample_rate": int(sample_rate),
        "channels": int(next(iter(estimates.values())).shape[1]) if estimates else 0,
        "samples": int(next(iter(estimates.values())).shape[0]) if estimates else 0,
        "stems": list(stems),
        "matrix_si_sdr": matrix,
        "per_stem": per_stem,
        "mixture_residual_db": _r(mixture_residual_db),
        "diagnostics": diagnostics,
        "metric_limits": METRIC_LIMITS,
    }


def evaluate_dirs(
    reference_dir: Path,
    estimate_dir: Path,
    stems: Sequence[str] | None = None,
    trim: bool = False,
    mono: bool = False,
) -> dict:
    ref_files = _wav_map(Path(reference_dir))
    est_files = _wav_map(Path(estimate_dir))
    if stems:
        selected = list(dict.fromkeys(s.lower() for s in stems))
    else:
        # 默认评估全部参考 stem；缺任一估计不能静默降级为交集。
        selected = sorted(ref_files)
    if not selected:
        raise EvaluationError("no reference stems found")

    errors: List[str] = []
    warnings: List[str] = []
    for name in selected:
        if name not in ref_files:
            errors.append(f"missing reference: {name}")
        if name not in est_files:
            errors.append(f"missing estimate: {name}")
    if errors:
        return _invalid_report(errors, selected, ref_files, est_files)

    loaded_ref: Dict[str, WavData] = {}
    loaded_est: Dict[str, WavData] = {}
    for name in selected:
        loaded_ref[name] = read_wav(ref_files[name])
        loaded_est[name] = read_wav(est_files[name])

    rates = {w.sample_rate for w in loaded_ref.values()} | {
        w.sample_rate for w in loaded_est.values()
    }
    if len(rates) != 1:
        errors.append(f"sample rate mismatch: {sorted(rates)}")
    channel_counts = {w.samples.shape[1] for w in loaded_ref.values()} | {
        w.samples.shape[1] for w in loaded_est.values()
    }
    if len(channel_counts) != 1:
        errors.append(f"channel count mismatch: {sorted(channel_counts)}")
    if not mono and len(channel_counts) == 1 and next(iter(channel_counts)) != 1:
        warnings.append("multi-channel metrics are averaged across channels")

    lengths = {w.samples.shape[0] for w in loaded_ref.values()} | {
        w.samples.shape[0] for w in loaded_est.values()
    }
    if len(lengths) != 1:
        if not trim:
            errors.append(f"length mismatch: {sorted(lengths)}")
    if errors:
        return _invalid_report(errors, selected, ref_files, est_files, warnings)

    if mono:
        references = {
            name: w.samples.mean(axis=1, keepdims=True) for name, w in loaded_ref.items()
        }
        estimates = {
            name: w.samples.mean(axis=1, keepdims=True) for name, w in loaded_est.items()
        }
    else:
        references = {name: w.samples for name, w in loaded_ref.items()}
        estimates = {name: w.samples for name, w in loaded_est.items()}

    if trim:
        shortest = min(min(w.shape[0] for w in references.values()),
                        min(w.shape[0] for w in estimates.values()))
        references = {name: w[:shortest] for name, w in references.items()}
        estimates = {name: w[:shortest] for name, w in estimates.items()}

    report = evaluate_stems(
        references=references,
        estimates=estimates,
        sample_rate=next(iter(loaded_ref.values())).sample_rate,
        stems=selected,
    )
    partial = set(selected) != set(ref_files)
    if partial:
        # 只评估显式子集时，混合残差不再对应完整混合，直接省略。
        report["mixture_residual_db"] = None
        warnings.append("partial evaluation: mixture residual omitted")
    report["partial"] = partial
    report["warnings"] = warnings
    report["reference_files"] = [ref_files[name].name for name in selected if name in ref_files]
    report["estimate_files"] = [est_files[name].name for name in selected if name in est_files]
    report["extra_estimates"] = sorted(set(est_files) - set(selected))
    return report


def _invalid_report(
    errors: List[str],
    selected: Sequence[str],
    ref_files: Dict[str, Path],
    est_files: Dict[str, Path],
    warnings: List[str] | None = None,
) -> dict:
    return {
        "schema": SCHEMA,
        "kind": "stem_separation_metrics",
        "valid": False,
        "errors": errors,
        "warnings": warnings or [],
        "stems": list(selected),
        "matrix_si_sdr": {},
        "per_stem": {},
        "mixture_residual_db": None,
        "diagnostics": [],
        "reference_files": [ref_files[n].name for n in selected if n in ref_files],
        "estimate_files": [est_files[n].name for n in selected if n in est_files],
        "extra_estimates": sorted(set(est_files) - set(selected)),
        "metric_limits": METRIC_LIMITS,
    }


def _fmt(value: float | None, digits: int = 2) -> str:
    return "null" if value is None else f"{value:.{digits}f}"


def format_text(report: dict) -> str:
    lines: List[str] = []
    lines.append(f"stem_probe eval ({SCHEMA})")
    lines.append(f"valid: {report['valid']}")
    if report["errors"]:
        lines.append("errors: " + "; ".join(report["errors"]))
    if report.get("warnings"):
        lines.append("warnings: " + "; ".join(report["warnings"]))
    if report["matrix_si_sdr"]:
        stems = report["stems"]
        lines.append("")
        lines.append("SI-SDR matrix (dB, rows=estimate, cols=reference):")
        header = "estimate".ljust(18) + "".join(name.ljust(18) for name in stems)
        lines.append(header)
        for est_name in stems:
            if est_name not in report["matrix_si_sdr"]:
                continue
            row = est_name.ljust(18)
            for ref_name in stems:
                row += _fmt(report["matrix_si_sdr"][est_name].get(ref_name)).ljust(18)
            lines.append(row)
        lines.append("")
        lines.append("per stem:")
        for name in stems:
            info = report["per_stem"].get(name)
            if not info:
                continue
            leak = ", ".join(
                f"{other}={_fmt(value)}" for other, value in info["leakage_db"].items()
            )
            lines.append(
                f"  {name}: si_sdr={_fmt(_diag(info))} dB"
                f" rms={_fmt(info['rms_dbfs'])} dBFS peak={_fmt(info['peak_dbfs'])} dBFS"
            )
            if leak:
                lines.append(f"    leakage: {leak} dB")
        lines.append("")
        lines.append(f"mixture residual: {_fmt(report['mixture_residual_db'])} dB")
        if report["diagnostics"]:
            lines.append("diagnostics: " + json.dumps(report["diagnostics"], ensure_ascii=False))
        lines.append("")
        lines.append("NOTE: metrics only; this tool emits no quality verdict.")
    return "\n".join(lines)


def _diag(info: dict) -> float | None:
    if info.get("si_sdr_db") is not None:
        return info["si_sdr_db"]
    values = [v for v in info.get("si_sdr_by_channel_db", []) if v is not None]
    return sum(values) / len(values) if values else None


def format_markdown(report: dict) -> str:
    stems = report["stems"]
    lines = [f"# stem_probe 评估结果", "", f"- schema: `{SCHEMA}`", f"- valid: `{report['valid']}`"]
    if report["errors"]:
        lines.append("- errors: " + "; ".join(report["errors"]))
    lines.append("")
    if report["matrix_si_sdr"]:
        lines.append("## SI-SDR 矩阵（dB，行=估计，列=参考）")
        lines.append("")
        lines.append("| 估计 \\ 参考 | " + " | ".join(stems) + " |")
        lines.append("| --- | " + " | ".join("---" for _ in stems) + " |")
        for est_name in stems:
            if est_name not in report["matrix_si_sdr"]:
                continue
            cells = [_fmt(report["matrix_si_sdr"][est_name].get(ref_name)) for ref_name in stems]
            lines.append(f"| {est_name} | " + " | ".join(cells) + " |")
        lines.append("")
        lines.append("## 每轨电平与漏音")
        lines.append("")
        lines.append("| stem | RMS dBFS | peak dBFS | 漏音 dB |")
        lines.append("| --- | --- | --- | --- |")
        for name in stems:
            info = report["per_stem"].get(name)
            if not info:
                continue
            leak = ", ".join(
                f"{other}={_fmt(value)}" for other, value in info["leakage_db"].items()
            )
            lines.append(
                f"| {name} | {_fmt(info['rms_dbfs'])} | {_fmt(info['peak_dbfs'])} | {leak} |"
            )
        lines.append("")
        lines.append(f"- 混合残差: {_fmt(report['mixture_residual_db'])} dB")
        if report["diagnostics"]:
            lines.append(
                "- 诊断: `" + json.dumps(report["diagnostics"], ensure_ascii=False) + "`"
            )
    lines.append("")
    lines.append("> 指标只描述数值关系，不构成质量 verdict。")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate two-stem separation outputs.")
    parser.add_argument("--reference", required=True, type=Path, help="reference stem directory")
    parser.add_argument("--estimate", required=True, type=Path, help="estimate stem directory")
    parser.add_argument(
        "--stems",
        help="comma separated explicit subset; default evaluates all reference stems",
    )
    parser.add_argument("--trim", action="store_true", help="trim to shortest input")
    parser.add_argument("--mono", action="store_true", help="average channels before scoring")
    parser.add_argument("--json", type=Path, help="write JSON report")
    parser.add_argument("--markdown", type=Path, help="write Markdown report")
    args = parser.parse_args(argv)

    stems = None
    if args.stems:
        stems = [part.strip() for part in args.stems.split(",") if part.strip()]

    try:
        report = evaluate_dirs(
            args.reference, args.estimate, stems=stems, trim=args.trim, mono=args.mono
        )
    except EvaluationError as exc:
        print(f"INVALID: {exc}", file=sys.stderr)
        return 3

    print(format_text(report))
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    if args.markdown:
        args.markdown.parent.mkdir(parents=True, exist_ok=True)
        args.markdown.write_text(format_markdown(report) + "\n", encoding="utf-8")
    return 0 if report["valid"] else 3


if __name__ == "__main__":
    raise SystemExit(main())
