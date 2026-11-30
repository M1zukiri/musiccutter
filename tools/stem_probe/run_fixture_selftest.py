#!/usr/bin/env python3
"""端到端夹具自测：生成已知两轨、派生变体，再走一遍评估器。

输出是评估器的数值行为检查，不是任何分离模型的质量数据。退出码 3 表示自测
检查失败，0 表示通过。
"""

from __future__ import annotations

import argparse
import json
import shutil
import tempfile
from pathlib import Path

import make_fixture
import stem_eval

SCHEMA = "stem_probe.fixture_selftest/1"


def summarize(report: dict) -> dict:
    stems = report["stems"]
    return {
        "valid": report["valid"],
        "si_sdr_db": {
            name: report["per_stem"][name]["si_sdr_db"]
            for name in stems
            if name in report["per_stem"]
        },
        "leakage_db": {
            name: report["per_stem"][name]["leakage_db"]
            for name in stems
            if name in report["per_stem"]
        },
        "rms_dbfs": {
            name: report["per_stem"][name]["rms_dbfs"]
            for name in stems
            if name in report["per_stem"]
        },
        "mixture_residual_db": report["mixture_residual_db"],
        "diagnostics": report["diagnostics"],
    }


def run_selftest(workdir: Path | None = None) -> dict:
    temp = Path(tempfile.mkdtemp(prefix="stem_probe_selftest_")) if workdir is None else workdir
    try:
        manifest = make_fixture.write_fixture(temp)
        variants = {}
        for name in manifest["variants"]:
            report = stem_eval.evaluate_dirs(
                temp / "references", temp / "predictions" / name
            )
            variants[name] = summarize(report)

        oracle = variants["oracle"]
        leaked = variants["leaked"]
        swapped = variants["swapped"]
        silent = variants["silent_vocals"]
        half = variants["gain_half"]

        checks = {
            "oracle_valid": oracle["valid"] is True,
            "oracle_si_sdr_at_least_60": oracle["si_sdr_db"]["vocals"] >= 60.0,
            "leaked_si_sdr_below_oracle": leaked["si_sdr_db"]["vocals"] < oracle["si_sdr_db"]["vocals"],
            "leaked_leakage_between_-30_and_-10": -30.0
            <= leaked["leakage_db"]["vocals"]["accompaniment"]
            <= -10.0,
            "swapped_flagged": any(
                item["kind"] == "channel_swap" for item in swapped["diagnostics"]
            ),
            "silent_flagged": any(
                item["kind"] == "silent_estimate" for item in silent["diagnostics"]
            ),
            "silent_si_sdr_floor": silent["si_sdr_db"]["vocals"] == stem_eval.FLOOR_DB,
            "gain_half_si_sdr_at_least_50": half["si_sdr_db"]["vocals"] >= 50.0,
            "gain_half_rms_drop_about_6db": abs(
                (oracle["rms_dbfs"]["vocals"] - half["rms_dbfs"]["vocals"]) - 6.0206
            )
            <= 0.05,
        }

        payload = {
            "schema": SCHEMA,
            "kind": "evaluator_selftest_fixture",
            "model_quality_claim": False,
            "statement": (
                "变体由参考信号按固定规则派生，用于验证评估器区分度与反例行为；"
                "这些数字不是任何分离模型的输出或质量结论。"
            ),
            "fixture": manifest,
            "variants": variants,
            "checks": checks,
            "all_checks_pass": all(checks.values()),
        }
        return payload
    finally:
        if workdir is None:
            shutil.rmtree(temp, ignore_errors=True)


def format_text(payload: dict) -> str:
    lines = [
        f"stem_probe fixture selftest ({SCHEMA})",
        f"model_quality_claim: {payload['model_quality_claim']}",
        "variant".ljust(16) + "vocals SI-SDR".ljust(18) + "accomp SI-SDR".ljust(18)
        + "residual dB".ljust(14) + "diagnostics",
    ]
    for name, item in payload["variants"].items():
        lines.append(
            name.ljust(16)
            + str(item["si_sdr_db"].get("vocals")).ljust(18)
            + str(item["si_sdr_db"].get("accompaniment")).ljust(18)
            + str(item["mixture_residual_db"]).ljust(14)
            + ",".join(sorted({d["kind"] for d in item["diagnostics"]}))
        )
    lines.append("checks:")
    for name, passed in payload["checks"].items():
        lines.append(f"  [{'PASS' if passed else 'FAIL'}] {name}")
    lines.append(f"all_checks_pass: {payload['all_checks_pass']}")
    return "\n".join(line.rstrip() for line in lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the deterministic evaluator selftest.")
    parser.add_argument("--json", type=Path, help="write JSON evidence")
    parser.add_argument("--workdir", type=Path, help="keep generated fixture in this directory")
    args = parser.parse_args(argv)
    payload = run_selftest(args.workdir)
    print(format_text(payload))
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    return 0 if payload["all_checks_pass"] else 3


if __name__ == "__main__":
    raise SystemExit(main())
