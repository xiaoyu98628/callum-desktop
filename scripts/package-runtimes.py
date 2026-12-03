"""用通过 Windows 原生验证的 Node 构建产物生成独立运行时包，不覆盖现有资源。"""

import argparse
import copy
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import tempfile
import zipfile


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_json(path, limit=1024 * 1024):
    path = Path(path)
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError(f"JSON 文件不可用或超限：{path.name}")
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON 根节点必须是对象：{path.name}")
    return value


def plain_name(value):
    if not isinstance(value, str) or not value or value in (".", "..") or any(c in value for c in "/\\:\0"):
        raise ValueError("归档名称无效")
    return value


def checked_file(root, name, expected):
    path = Path(root) / plain_name(name)
    if path.is_symlink() or not path.is_file() or sha256(path) != expected:
        raise ValueError(f"文件校验失败：{name}")
    return path


def node_digest(archive, prefix):
    """验证 Windows ZIP 的路径与类型，并读取实际 node.exe 摘要。"""
    names = set()
    node_hash = None
    size = 0
    with zipfile.ZipFile(archive) as bundle:
        for item in bundle.infolist():
            size += item.file_size
            if size > 2 * 1024 * 1024 * 1024:
                raise ValueError("Node 归档超过运行时内容预算")
            path = PurePosixPath(item.filename)
            if (not item.filename or path.is_absolute() or ".." in path.parts
                    or "\\" in item.filename or ":" in item.filename or "\0" in item.filename
                    or not path.parts or path.parts[0] != prefix or item.filename in names
                    or stat.S_ISLNK(item.external_attr >> 16) or item.flag_bits & 1):
                raise ValueError("Node 归档包含无效路径、重复项、链接或加密内容")
            names.add(item.filename)
            if item.filename == f"{prefix}/node.exe":
                digest = hashlib.sha256()
                with bundle.open(item) as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        digest.update(chunk)
                node_hash = digest.hexdigest()
    if node_hash is None:
        raise ValueError("Node 归档没有登记的 node.exe")
    return node_hash


def validate_build(build_path, recipe, patch):
    build_path = Path(build_path)
    build = read_json(build_path)
    expected = {
        "format_version": 1,
        "build_id": recipe["build_id"],
        "target": "win32-x64",
        "node_version": recipe["node_version"],
        "source_sha256": recipe["source"]["sha256"],
        "baseline_archive_sha256": recipe["baseline_archive"]["sha256"],
        "patch_sha256": recipe["patch"]["sha256"],
        "upstream_commit": recipe["patch"]["upstream_commit"],
        "archive_file": recipe["output_archive"],
    }
    if sha256(patch) != recipe["patch"]["sha256"]:
        raise ValueError("本地补丁与固定构建说明不一致")
    for key, value in expected.items():
        if build.get(key) != value:
            raise ValueError(f"构建记录不匹配：{key}")
    archive = checked_file(build_path.parent, build["archive_file"], build["archive_sha256"])
    report_path = checked_file(build_path.parent, build["validation_file"], build["validation_sha256"])
    report = read_json(report_path)
    for key in ("node_sha256", "backend_sha256", "runtime_manifest_sha256"):
        if not isinstance(report.get(key), str) or re.fullmatch(r"[0-9a-f]{64}", report[key]) is None:
            raise ValueError(f"原生验证摘要无效：{key}")
    if (report.get("format_version") != 1 or report.get("platform") != "win32"
            or report.get("arch") != "x64" or report.get("node_sha256") != build.get("node_sha256")
            or report.get("node_version") != "v" + recipe["node_version"]
            or not report.get("verified_at") or not report.get("backend_sha256")):
        raise ValueError("缺少与当前 Node 匹配的 Windows x64 原生验证")
    tests = report.get("tests")
    if (not isinstance(tests, list) or len(tests) != 3 or any(not isinstance(item, dict) for item in tests)
            or {item.get("name") for item in tests} != {"exec_file_sync", "spawn", "fork"}
            or any(item.get("status") != "passed" or item.get("sandboxed") is not True for item in tests)):
        raise ValueError("Node 输出捕获、异步双流或 IPC 未通过系统沙箱验证")
    if node_digest(archive, recipe["baseline_archive"]["prefix"]) != build["node_sha256"]:
        raise ValueError("Node 归档与已验证二进制不匹配")
    return build, archive, report_path


def referenced_archives(sources):
    found = {}
    if sources.get("format_version") != 3 or not isinstance(sources.get("targets"), list):
        raise ValueError("资源来源清单格式无效")
    directories = [target["directory"] for target in sources["targets"]]
    if len(set(directories)) != len(directories) or set(directories) != {"darwin-arm64", "darwin-x64", "win32-x64", "win32-arm64"}:
        raise ValueError("资源包必须保留四个平台的完整来源")
    for target in sources["targets"]:
        items = [target[key] for key in ("python", "node", "git")]
        items += target.get("python_packages", [])
        items += (target.get("workspace") or {}).get("archives", [])
        for item in items:
            name = plain_name(item["archive"])
            digest = item["sha256"]
            if name in found and found[name] != digest:
                raise ValueError(f"同名归档存在不同校验值：{name}")
            found[name] = digest
    return found


def package(resources, build_path, backend, output, recipe_path=None):
    resources, build_path, backend, output = map(Path, (resources, build_path, backend, output))
    if not all(path.is_absolute() for path in (resources, build_path, backend, output)):
        raise ValueError("资源、构建记录、后端和输出必须使用绝对路径")
    if output.suffix != ".zip" or output.exists() or Path(str(output) + ".sha256").exists():
        raise ValueError("输出应为尚不存在的 ZIP 路径，不能覆盖已有版本")
    if not backend.is_file():
        raise ValueError("当前平台的 Callum 准备程序不可用")
    recipe_path = Path(recipe_path or Path(__file__).parent / "patches/node-appcontainer.json")
    recipe = read_json(recipe_path)
    patch = recipe_path.parent / recipe["patch"]["file"]
    build, node_archive, report_path = validate_build(build_path, recipe, patch)
    sources = read_json(resources / "sources.json")
    original = copy.deepcopy(sources)
    target = next(item for item in sources["targets"] if item["directory"] == "win32-x64")
    baseline = recipe["baseline_archive"]
    if (target.get("platform") != "windows" or target.get("arch") != "amd64"
            or target["node"].get("version") != recipe["node_version"]
            or target["node"].get("prefix") != baseline["prefix"]
            or target["node"].get("entry") != "node.exe"):
        raise ValueError("输入资源的 Windows x64 Node 版本、架构或入口不匹配")
    baseline_path = checked_file(resources / "archives", baseline["archive"], baseline["sha256"])
    if node_digest(baseline_path, baseline["prefix"]) == build["node_sha256"]:
        raise ValueError("构建仍是原始 Node，不能作为已修复资源包")
    if target["node"]["sha256"] not in (baseline["sha256"], build["archive_sha256"]):
        raise ValueError("输入资源中的 Windows Node 已发生未预期变化")
    target["node"].update(url="", archive=build["archive_file"], sha256=build["archive_sha256"])
    for before, after in zip(original["targets"], sources["targets"]):
        if before["directory"] != "win32-x64" and before != after:
            raise ValueError("生成过程改变了其他平台资源")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="callum-runtime-package-") as temporary:
        stage = Path(temporary)
        cache = stage / "archives"
        cache.mkdir()
        for name, digest in referenced_archives(sources).items():
            source = node_archive if name == build["archive_file"] else checked_file(resources / "archives", name, digest)
            shutil.copyfile(source, cache / name)
            if sha256(cache / name) != digest:
                raise ValueError(f"复制时归档内容发生变化：{name}")
        source_path = stage / "sources.json"
        source_path.write_text(json.dumps(sources, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        licenses = resources / "licenses"
        if not licenses.is_dir():
            raise ValueError("缺少许可证目录")
        for item in licenses.rglob("*"):
            if item.is_symlink() or (not item.is_file() and not item.is_dir()):
                raise ValueError("许可证目录不能包含链接或特殊文件")
        shutil.copytree(licenses, stage / "licenses")
        provenance = stage / "licenses/node-appcontainer"
        provenance.mkdir(exist_ok=True)
        for source, name in ((recipe_path, "recipe.json"), (patch, "libuv-appcontainer.patch"),
                             (build_path, "build.json"), (report_path, "native-validation.json")):
            shutil.copyfile(source, provenance / name)
        unpacked = stage / "unpacked"
        unpacked.mkdir()
        (unpacked / "README.md").write_text(
            "# Callum 运行时依赖包\n\n"
            f"本包为 `{output.name}`，整包 SHA-256 见随附 `.sha256` 文件。\n\n"
            "将 ZIP 解压到独立目录，根目录直接包含 archives、licenses、sources.json 和 unpacked。"
            "核对后关闭服务，备份并替换客户端 resources/runtimes，再执行 npm run prepare:runtimes。"
            "不要把不同版本直接合并到已解压的运行时。\n\n"
            "Windows x64 Node 包含已通过 Callum 沙箱输出捕获、异步双流和 IPC 验证的 libuv 补丁。"
            "构建来源和原生报告位于 licenses/node-appcontainer；其他平台与 Python/Git 归档保持原内容。"
            "该验证不代表完整 Windows 回归或 Git 兼容问题已解决。\n",
            encoding="utf-8")
        for item in sources["targets"]:
            # 所有平台都从空目录离线准备；Go 负责归档路径、链接和完整清单的验证。
            subprocess.run([str(backend), "prepare-runtimes", "--sources", str(source_path),
                            "--cache", str(cache), "--output", str(unpacked), "--target", item["directory"]],
                           check=True, timeout=900)
        manifest = read_json(unpacked / "win32-x64/manifest.json", limit=8 * 1024 * 1024)
        actual = next(item for item in manifest["files"] if item["path"] == manifest["node"]["path"])
        if actual["sha256"] != build["node_sha256"]:
            raise ValueError("离线准备后的 Node 与原生验证不一致")
        paths = [source_path, unpacked / "README.md"] + list(cache.iterdir())
        paths += [item for item in (stage / "licenses").rglob("*") if item.is_file()]
        handle, temporary_zip = tempfile.mkstemp(prefix=".callum-runtime-", suffix=".zip", dir=output.parent)
        os.close(handle)
        checksum_path = Path(str(output) + ".sha256")
        checksum_created = False
        try:
            with zipfile.ZipFile(temporary_zip, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as bundle:
                for item in sorted(paths):
                    bundle.write(item, item.relative_to(stage).as_posix())
            with zipfile.ZipFile(temporary_zip) as bundle:
                if bundle.testzip() is not None:
                    raise ValueError("资源包 CRC 校验失败")
            digest = sha256(temporary_zip)
            with checksum_path.open("x", encoding="utf-8") as checksum:
                checksum_created = True
                checksum.write(f"{digest}  {output.name}\n")
            # 硬链接以排他方式发布完整 ZIP，避免 rename 覆盖并发创建的同名文件。
            os.link(temporary_zip, output)
            checksum_created = False
        finally:
            Path(temporary_zip).unlink(missing_ok=True)
            if checksum_created:
                checksum_path.unlink(missing_ok=True)
    print(json.dumps({"file": str(output), "sha256": digest, "size": output.stat().st_size}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--resources", type=Path, required=True)
    parser.add_argument("--build", type=Path, required=True)
    parser.add_argument("--backend", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        package(args.resources, args.build, args.backend, args.output)
    except (OSError, ValueError, KeyError, TypeError, StopIteration, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        parser.exit(1, f"运行时打包失败：{error}\n")
