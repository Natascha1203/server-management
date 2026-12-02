#!/usr/bin/env python3
"""打包 skill 目录成 server_management_skill.zip（页面「下载 skill」用的那个包）。

app.ini 的 ``skill_zip_path`` 指向仓库根目录的 ``server_management_skill.zip``。
改了 SKILL.md / references/ / scripts/ 之后跑一次本脚本，下载包才会同步——
``/api/skill/docs`` 是直接读仓库文件，不受这个包影响，两者容易不一致，所以别忘。

    python scripts/build_skill_zip.py            # 覆盖根目录的 zip
    python scripts/build_skill_zip.py --check    # 只校验内容是否落后，落后则以非 0 退出
"""
from __future__ import annotations

import argparse
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKILL_DIR = ROOT / "server_management_skill"
ZIP_PATH = ROOT / "server_management_skill.zip"
SKIP_DIRS = {"__pycache__", ".pytest_cache"}
SKIP_SUFFIXES = {".pyc", ".pyo"}


def iter_skill_files():
    for path in sorted(SKILL_DIR.rglob("*")):
        if not path.is_file():
            continue
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        if path.suffix in SKIP_SUFFIXES:
            continue
        yield path


def build():
    arc_prefix = SKILL_DIR.name
    with zipfile.ZipFile(ZIP_PATH, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in iter_skill_files():
            arcname = "%s/%s" % (arc_prefix, path.relative_to(SKILL_DIR).as_posix())
            archive.write(path, arcname)
    return ZIP_PATH


def check():
    """对比包内文件与磁盘内容，返回落后/多余的文件清单。"""
    if not ZIP_PATH.is_file():
        return ["缺少 %s" % ZIP_PATH.name], []
    expected = {}
    for path in iter_skill_files():
        arcname = "%s/%s" % (SKILL_DIR.name, path.relative_to(SKILL_DIR).as_posix())
        expected[arcname] = path.read_bytes()
    stale, extra = [], []
    with zipfile.ZipFile(ZIP_PATH) as archive:
        packed = {info.filename: archive.read(info) for info in archive.infolist() if not info.is_dir()}
    for arcname, content in expected.items():
        if arcname not in packed:
            stale.append("%s（包内缺失）" % arcname)
        elif packed[arcname] != content:
            stale.append("%s（内容已变）" % arcname)
    for arcname in packed:
        if arcname not in expected:
            extra.append(arcname)
    return stale, extra


def main(argv=None):
    parser = argparse.ArgumentParser(description="打包 / 校验 server_management_skill.zip")
    parser.add_argument("--check", action="store_true", help="只校验，不写文件")
    args = parser.parse_args(argv)

    if args.check:
        stale, extra = check()
        if stale or extra:
            for item in stale:
                print("落后：%s" % item)
            for item in extra:
                print("多余：%s" % item)
            print("运行 python scripts/build_skill_zip.py 重新打包。")
            return 1
        print("zip 与 skill 目录一致。")
        return 0

    path = build()
    names = []
    with zipfile.ZipFile(path) as archive:
        names = [info.filename for info in archive.infolist()]
    print("已生成 %s（%d 个文件，%.1f KB）" % (path.name, len(names), path.stat().st_size / 1024.0))
    for name in names:
        print("  " + name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
