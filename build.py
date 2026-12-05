#!/usr/bin/env python3
"""
build.py — 将 Remix 工作站打包为单 HTML 文件（dist/tempokiri-workstation.html）。

将 index.html 中所有 <script src="..."> 替换为内嵌内容；并把 README.md 全文、
版本号注入 footer.js 占位符（__README_CONTENT__ / __VERSION__），strings.json
文案文档注入 i18n.js 占位符（__I18N__），零外部请求。

文案完整性校验：扫描合并后代码中的 T('key') 调用、data-i18n="key" 属性，
以及 labelKey / mapRow('key') 这类先声明后取用的动态 key，与 strings.json 叶子 key 做差集——代码引用但文档缺失 → 构建失败（防漏）；
文档存在但代码未引用 → 警告（防冗余）。
"""
import base64
import json
import re
from pathlib import Path

ROOT = Path(__file__).parent
SRC = ROOT / "index.html"
DIST = ROOT / "dist" / "tempokiri-workstation.html"
README = ROOT / "README.md"
VERSION_FILE = ROOT / "VERSION"
I18N_FILE = ROOT / "strings.json"

SCRIPT_RE = re.compile(r'<script src="([^"]+)"></script>')
T_CALL_RE = re.compile(r"""T\(\s*['"]([^'"]+)['"]""")
DATA_I18N_RE = re.compile(r'data-i18n(?:-title)?="([^"]+)"')
# 动态文案：key 以字面量声明、运行时再取用（`labelKey: 'mix.gain'`、`mapRow('mix.mixPos')`），
# 直接扫描 T('key') 抓不到，按声明形式一并计入引用。
KEY_LITERAL_RE = re.compile(r"""labelKey\s*:\s*['"]([^'"]+)['"]""")
MAP_ROW_RE = re.compile(r"""mapRow\(\s*['"]([^'"]+)['"]\s*\)""")
# 分析 Worker = 三个源文件拼一个脚本（与开发期 importScripts 的相对加载顺序一致）
WORKER_PARTS = ("musicTime.js", "analysis.js", "autoCut.js", "analysisWorker.js")
WORKER_PLACEHOLDER = "const ANALYSIS_WORKER_SOURCE = '__ANALYSIS_WORKER__';"
# 导出 Worker = 音频管线依赖（顺序同 audioWorker.js 的 importScripts）+ 内嵌 lamejs
AUDIO_WORKER_PARTS = ("musicTime.js", "analysis.js", "tracks.js", "clipDsp.js", "fadeCurve.js", "export.js", "loudness.js", "metadata.js", "zip.js")
AUDIO_LAME = ROOT / "lib" / "lame.min.js"
STRETCH = ROOT / "lib" / "signalsmithStretch.js"
STRETCH_LICENSE = ROOT / "lib" / "signalsmithStretch.LICENSE.txt"
AUDIO_WORKER_PLACEHOLDER = "const AUDIO_WORKER_SOURCE = '__AUDIO_WORKER__';"
# 品牌素材（页头 / favicon / apple touch）：构建时内嵌为 data URI，单文件离线可用
ASSET_RE = re.compile(r'(src|href)="(assets/logo/[^"]+)"')
ASSET_MIME = {
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}


def embed_assets(html: str) -> str:
    """把 assets/logo 下的图片引用替换为 data URI（内容不变，零外部请求）。"""
    def repl(match: re.Match) -> str:
        rel = match.group(2)
        path = ROOT / rel
        if not path.exists():
            raise SystemExit(f"缺失文件: {path}")
        mime = ASSET_MIME.get(path.suffix.lower(), "application/octet-stream")
        data = base64.b64encode(path.read_bytes()).decode("ascii")
        return f'{match.group(1)}="data:{mime};base64,{data}"'
    return ASSET_RE.sub(repl, html)


def version() -> str:
    """从根级 VERSION 文件读取版本号（单源）。"""
    return VERSION_FILE.read_text(encoding="utf-8").strip() or "0.0.0"


def i18n_doc() -> dict:
    """读取文案文档（strings.json）。"""
    return json.loads(I18N_FILE.read_text(encoding="utf-8"))


def worker_source() -> str:
    """拼接分析 Worker 源码（analysis.js + autoCut.js + analysisWorker.js）。"""
    parts = []
    for name in WORKER_PARTS:
        path = ROOT / "src" / name
        if not path.exists():
            raise SystemExit(f"缺失文件: {path}")
        parts.append(path.read_text(encoding="utf-8"))
    return "\n;\n".join(parts)


def audio_worker_source() -> str:
    """拼接导出 Worker 源码：依赖模块 + 内嵌 lamejs + audioWorker.js。"""
    parts = [STRETCH.read_text(encoding="utf-8")]
    for name in AUDIO_WORKER_PARTS:
        path = ROOT / "src" / name
        if not path.exists():
            raise SystemExit(f"缺失文件: {path}")
        parts.append(path.read_text(encoding="utf-8"))
    if not AUDIO_LAME.exists():
        raise SystemExit(f"缺失文件: {AUDIO_LAME}")
    # lame.min.js 只把 lamejs 挂到 window：仅在本脚本作用域里把 window 指向全局对象，
    # 不伪造整个 Worker 的 window（SPEC 阶段 3 约定）
    lame = AUDIO_LAME.read_text(encoding="utf-8")
    parts.append("(function (window) {\n" + lame + "\n})(self);")
    parts.append((ROOT / "src" / "audioWorker.js").read_text(encoding="utf-8"))
    return "\n;\n".join(parts)


def collect_keys(obj: dict, prefix: str = "") -> set:
    """展开嵌套字典为叶子 key（'a.b.c'）；_doc 说明字段不参与校验。"""
    keys = set()
    for k, v in obj.items():
        if k == '_doc':
            continue
        p = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            keys |= collect_keys(v, p)
        else:
            keys.add(p)
    return keys




def verify_i18n(html: str, doc: dict) -> None:
    """校验文案完整性：代码引用的 key 必须存在于 strings.json。"""
    used = (
        set(T_CALL_RE.findall(html))
        | set(DATA_I18N_RE.findall(html))
        | set(KEY_LITERAL_RE.findall(html))
        | set(MAP_ROW_RE.findall(html))
    )
    known = collect_keys(doc)
    missing = used - known
    unused = known - used
    if missing:
        raise SystemExit(
            "strings.json 缺失以下文案 key（构建中止）：\n  "
            + "\n  ".join(sorted(missing))
            + "\n请在 strings.json 中补充对应文案。"
        )
    if unused:
        print("警告：strings.json 中存在未被引用的 key（可清理）：\n  " + "\n  ".join(sorted(unused)))
SCRIPT_RE = re.compile(r'<script src="([^"]+)"></script>')


def version() -> str:
    """从根级 VERSION 文件读取版本号（单源）。"""
    return VERSION_FILE.read_text(encoding="utf-8").strip() or "0.0.0"


def main() -> None:
    html = SRC.read_text(encoding="utf-8")

    def replace(match: re.Match) -> str:
        path = ROOT / match.group(1)
        if not path.exists():
            raise SystemExit(f"缺失文件: {path}")
        code = path.read_text(encoding="utf-8")
        # 防止 JS 字符串中的 </script> 提前终止内嵌脚本
        code = code.replace("</script>", "<\\/script>")
        return f"<script>\n{code}\n</script>"

    out = SCRIPT_RE.sub(replace, html)
    stretch_license = STRETCH_LICENSE.read_text(encoding="utf-8").replace("-->", "--&gt;")
    out = out.replace("</head>", f"<!--\n{stretch_license}\n-->\n</head>", 1)

    # 品牌素材内嵌（页头 logo / favicon / apple touch）：构建后不得留相对路径
    out = embed_assets(out)
    if "assets/logo/" in out:
        raise SystemExit("品牌素材内嵌失败：仍存在 assets/logo 引用")

    # 文案完整性校验（在注入前扫描，避免注入的 key 干扰差集）
    doc = i18n_doc()
    verify_i18n(out, doc)

    # 注入 strings.json 文案对象（json.dumps 是合法 JS 对象字面量）
    out = out.replace(
        "const I18N_SOURCE = '__I18N__';",
        "const I18N_SOURCE = " + json.dumps(doc, ensure_ascii=False) + ";",
    )

    # 注入分析 Worker 源码（单文件离线：taskService 用 Blob URL 起 Worker，零外部请求）
    worker_src = worker_source()
    js_worker = json.dumps(worker_src, ensure_ascii=False).replace("</", "<\\/")
    out = out.replace(
        WORKER_PLACEHOLDER,
        "const ANALYSIS_WORKER_SOURCE = " + js_worker + ";",
    )
    if "__ANALYSIS_WORKER__" in out:
        raise SystemExit("Worker 源码注入失败：taskService.js 占位符缺失或格式已变")
    print(f"内嵌分析 Worker 源码 {len(worker_src)} 字符（JSON 字面量 {len(js_worker)} 字节；{' + '.join(WORKER_PARTS)}）")

    # 注入导出 Worker 源码（混音/重采样/归一化/编码/ZIP + lamejs，file:// 下零外部请求）
    audio_worker_src = audio_worker_source()
    js_audio_worker = json.dumps(audio_worker_src, ensure_ascii=False).replace("</", "<\\/")
    out = out.replace(
        AUDIO_WORKER_PLACEHOLDER,
        "const AUDIO_WORKER_SOURCE = " + js_audio_worker + ";",
    )
    if "__AUDIO_WORKER__" in out:
        raise SystemExit("导出 Worker 源码注入失败：main.js 占位符缺失或格式已变")
    print(f"内嵌导出 Worker 源码 {len(audio_worker_src)} 字符（JSON 字面量 {len(js_audio_worker)} 字节；{' + '.join(AUDIO_WORKER_PARTS)} + lame.min.js + audioWorker.js）")

    # 注入 README 全文（JS 单引号字符串转义，与 footer.js 占位符一致）
    # 与版本号。json.dumps 产生双引号 JSON，不能直接嵌入单引号 JS 字符串
    # （\" 与 \\u 会保持字面量）；这里转成单引号安全的 JS 字符串字面量。
    readme_text = README.read_text(encoding="utf-8")
    js_readme = (
        "'"
        + readme_text.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "")
        + "'"
    )
    out = re.sub(
        r"const README_SOURCE = '__README_CONTENT__';",
        lambda m: "const README_SOURCE = " + js_readme + ";",  # 用函数避免 repl 转义反斜杠
        out,
    )
    out = out.replace("__VERSION__", version())

    DIST.parent.mkdir(parents=True, exist_ok=True)
    DIST.write_text(out, encoding="utf-8")
    size_kb = DIST.stat().st_size / 1024
    print(f"已打包 → {DIST} ({size_kb:.0f} KB) v{version()}")


if __name__ == "__main__":
    main()
