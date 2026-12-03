"""使用临时 ZIP 和验证记录检查打包边界，不把测试夹具当作运行时产物。"""

import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import platform
import shutil
import stat
import sys
import tarfile
import tempfile
import unittest
import zipfile

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("runtime_package", ROOT / "scripts/package-runtimes.py")
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)


class PackagingBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.recipe = package.read_json(ROOT / "scripts/patches/node-appcontainer.json")
        self.patch = ROOT / "scripts/patches/libuv-appcontainer.patch"
        self.archive = self.root / self.recipe["output_archive"]
        self.write_archive(b"controlled-new-node")
        self.report = {
            "format_version": 1, "platform": "win32", "arch": "x64",
            "node_sha256": hashlib.sha256(b"controlled-new-node").hexdigest(),
            "backend_sha256": "1" * 64, "node_version": "v" + self.recipe["node_version"],
            "runtime_manifest_sha256": "2" * 64,
            "verified_at": "2026-12-03T00:00:00.000Z",
            "tests": [{"name": name, "status": "passed", "sandboxed": True}
                      for name in ("exec_file_sync", "spawn", "fork")],
        }
        self.build = {
            "format_version": 1, "build_id": self.recipe["build_id"], "target": "win32-x64",
            "node_version": self.recipe["node_version"],
            "source_sha256": self.recipe["source"]["sha256"],
            "baseline_archive_sha256": self.recipe["baseline_archive"]["sha256"],
            "patch_sha256": self.recipe["patch"]["sha256"],
            "upstream_commit": self.recipe["patch"]["upstream_commit"],
            "node_sha256": self.report["node_sha256"],
            "archive_file": self.archive.name, "validation_file": "native-validation.json",
        }
        self.save()

    def write_archive(self, content, extra=None):
        with zipfile.ZipFile(self.archive, "w") as archive:
            archive.writestr(self.recipe["baseline_archive"]["prefix"] + "/node.exe", content)
            if extra:
                archive.writestr(extra, "controlled")

    def save(self):
        report = self.root / "native-validation.json"
        report.write_text(json.dumps(self.report), encoding="utf-8")
        self.build["validation_sha256"] = package.sha256(report)
        self.build["archive_sha256"] = package.sha256(self.archive)
        self.build_path = self.root / "build.json"
        self.build_path.write_text(json.dumps(self.build), encoding="utf-8")

    def validate(self):
        return package.validate_build(self.build_path, self.recipe, self.patch)

    def test_consistent_record_is_accepted(self):
        build, archive, report = self.validate()
        self.assertEqual(build["node_sha256"], self.report["node_sha256"])
        self.assertEqual(archive, self.archive)
        self.assertEqual(report, self.root / "native-validation.json")

    def test_mac_report_cannot_be_used_for_windows_package(self):
        self.report.update(platform="darwin", arch="arm64")
        self.save()
        with self.assertRaisesRegex(ValueError, "Windows x64"):
            self.validate()

    def test_failed_missing_duplicate_or_unsandboxed_cases_are_rejected(self):
        for change in ("failed", "missing", "duplicate", "unsandboxed"):
            with self.subTest(change=change):
                original = copy.deepcopy(self.report)
                if change == "failed":
                    self.report["tests"][0]["status"] = "failed"
                elif change == "missing":
                    self.report["tests"].pop()
                elif change == "duplicate":
                    self.report["tests"][0]["name"] = "spawn"
                else:
                    self.report["tests"][0]["sandboxed"] = False
                self.save()
                with self.assertRaisesRegex(ValueError, "沙箱验证"):
                    self.validate()
                self.report = original

    def test_replaced_binary_cannot_reuse_an_old_report(self):
        self.write_archive(b"different-node")
        self.save()
        with self.assertRaisesRegex(ValueError, "二进制不匹配"):
            self.validate()

    def test_archive_path_traversal_is_rejected(self):
        self.write_archive(b"controlled-new-node", "../outside")
        self.save()
        with self.assertRaisesRegex(ValueError, "无效路径"):
            self.validate()

    def test_changed_report_is_rejected_before_packaging(self):
        (self.root / "native-validation.json").write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "文件校验失败"):
            self.validate()

    def test_incomplete_hash_record_is_rejected(self):
        self.report.pop("runtime_manifest_sha256")
        self.save()
        with self.assertRaisesRegex(ValueError, "原生验证摘要"):
            self.validate()

    def test_non_object_report_is_rejected(self):
        path = self.root / "not-an-object.json"
        path.write_text("[]", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "根节点必须是对象"):
            package.read_json(path)

    def test_wrong_patch_revision_is_rejected(self):
        self.recipe["patch"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "补丁"):
            self.validate()

    def test_failed_verification_produces_no_release_zip(self):
        self.report["platform"] = "darwin"
        self.save()
        output = self.root / "new-runtime.zip"
        with self.assertRaises(ValueError):
            package.package(self.root, self.build_path, Path(sys.executable), output)
        self.assertFalse(output.exists())
        self.assertFalse(Path(str(output) + ".sha256").exists())

    def test_existing_output_is_preserved(self):
        output = self.root / "existing.zip"
        output.write_bytes(b"keep-user-content")
        with self.assertRaisesRegex(ValueError, "不能覆盖"):
            package.package(self.root, self.build_path, Path(sys.executable), output)
        self.assertEqual(output.read_bytes(), b"keep-user-content")

    def test_platform_coverage_and_conflicting_archive_hashes_are_checked(self):
        sources = {"format_version": 3, "targets": []}
        for directory in ("darwin-arm64", "darwin-x64", "win32-x64", "win32-arm64"):
            sources["targets"].append({"directory": directory, **{
                key: {"archive": key + ".zip", "sha256": "a" * 64}
                for key in ("python", "node", "git")}})
        self.assertEqual(len(package.referenced_archives(sources)), 3)
        sources["targets"][1]["node"]["sha256"] = "b" * 64
        with self.assertRaisesRegex(ValueError, "同名归档"):
            package.referenced_archives(sources)
        sources["targets"].pop()
        with self.assertRaisesRegex(ValueError, "四个平台"):
            package.referenced_archives(sources)

    def test_complete_package_uses_go_offline_validation_and_preserves_inputs(self):
        # 这里的可执行文件和原生记录均为受控夹具，只验证归档与打包链路。
        # 真正发布仍需固定构建脚本生成的 Windows Node 与原生通过报告。
        target_os = "win32" if sys.platform == "win32" else "darwin"
        architecture = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
        backend = ROOT / "resources/backend" / f"{target_os}-{architecture}" / ("callum.exe" if sys.platform == "win32" else "callum")
        self.assertTrue(backend.is_file(), "请恢复当前平台的随附服务")
        resources = self.root / "resources"
        archives = resources / "archives"
        archives.mkdir(parents=True)
        (resources / "licenses").mkdir()
        (resources / "licenses/controlled-license.txt").write_text("controlled fixture", encoding="utf-8")
        baseline_path = archives / "baseline-node.zip"
        with zipfile.ZipFile(baseline_path, "w") as archive:
            archive.writestr(self.recipe["baseline_archive"]["prefix"] + "/node.exe", b"controlled-old-node")
        self.recipe["baseline_archive"].update(archive=baseline_path.name, sha256=package.sha256(baseline_path))
        self.build["baseline_archive_sha256"] = self.recipe["baseline_archive"]["sha256"]
        self.save()
        recipe_path = self.root / "recipe.json"
        recipe_path.write_text(json.dumps(self.recipe), encoding="utf-8")
        shutil.copyfile(self.patch, self.root / self.recipe["patch"]["file"])

        def tar(name, contents):
            path = archives / name
            with tarfile.open(path, "w:gz") as archive:
                for filename, content in contents.items():
                    item = tarfile.TarInfo(filename)
                    item.size = len(content)
                    item.mode = 0o755
                    archive.addfile(item, io.BytesIO(content))
            return path

        python = tar("python.tar.gz", {"python/bin/python3": b"controlled-python"})
        git = tar("git.tar.gz", {"bin/git": b"controlled-git", "etc/gitconfig": b"",
                                 "libexec/git-core/helper": b"controlled-helper", "share/templates/template": b"template"})
        node = archives / "node.zip"
        with zipfile.ZipFile(node, "w") as archive:
            item = zipfile.ZipInfo("node/bin/node")
            item.external_attr = (stat.S_IFREG | 0o755) << 16
            archive.writestr(item, b"controlled-node")

        def source(path, prefix, entry, version="controlled"):
            return {"version": version, "url": "", "archive": path.name, "sha256": package.sha256(path),
                    "prefix": prefix, "entry": entry}

        sources = {"format_version": 3, "targets": []}
        for directory in ("darwin-arm64", "darwin-x64", "win32-x64", "win32-arm64"):
            platform_name, arch = directory.split("-")
            node_source = source(node, "node", "bin/node")
            if directory == "win32-x64":
                node_source = source(baseline_path, self.recipe["baseline_archive"]["prefix"], "node.exe", self.recipe["node_version"])
            sources["targets"].append({
                "directory": directory, "platform": "windows" if platform_name == "win32" else "darwin",
                "arch": "amd64" if arch == "x64" else "arm64",
                "python": source(python, "python", "bin/python3"), "node": node_source,
                "git": {**source(git, ".", "bin/git"), "exec_path": "libexec/git-core",
                        "template_path": "share/templates", "config_path": "etc/gitconfig"},
            })
        original = json.dumps(sources, indent=2) + "\n"
        (resources / "sources.json").write_text(original, encoding="utf-8")
        output = self.root / "release/controlled-runtime.zip"
        package.package(resources, self.build_path, backend, output, recipe_path=recipe_path)
        self.assertEqual((resources / "sources.json").read_text(encoding="utf-8"), original)
        self.assertEqual(Path(str(output) + ".sha256").read_text(encoding="utf-8").split()[0], package.sha256(output))
        with zipfile.ZipFile(output) as archive:
            self.assertIsNone(archive.testzip())
            names = archive.namelist()
            self.assertNotIn("archives/baseline-node.zip", names)
            self.assertIn("licenses/node-appcontainer/native-validation.json", names)
            self.assertEqual([name for name in names if name.startswith("unpacked/")], ["unpacked/README.md"])
            generated = json.loads(archive.read("sources.json"))
            for before, after in zip(sources["targets"], generated["targets"]):
                if before["directory"] == "win32-x64":
                    self.assertEqual(after["node"]["archive"], self.archive.name)
                    self.assertEqual(after["node"]["url"], "")
                else:
                    self.assertEqual(before, after)


if __name__ == "__main__":
    unittest.main()
