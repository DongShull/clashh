#!/usr/bin/env python3
"""Verify the local Desktop NAPI artifact against reviewed, content-addressed pins.

The trust anchor is the constants below (committed with code review), not the ignored
local sidecar. Normal mode and --record are read-only with respect to pins and can
never overwrite an existing sidecar. --record only materialises a missing sidecar
when the checked-out input contents and binary all match these pins.
"""
from argparse import ArgumentParser
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
SO_REL = "proxy_core/libs/arm64-v8a/libflclash.so"
MANIFEST_REL = "proxy_core/libs/arm64-v8a/libflclash.build.json"

# Go toolchain identity comes from kernel/README.md. `go version -m` exposes the
# go1.26.5 release, not the toolchain repository commit; the exact binary digest
# below is the reviewed bridge between the two declarations.
PINNED_GO_TOOLCHAIN_REPO = "https://github.com/star4277/ohos-go.git"
PINNED_GO_TOOLCHAIN_COMMIT = "19667c7abfc332f848b5bd1f293e4aeb0e9991a9"
PINNED_GO_TOOLCHAIN_VERSION = "go1.26.5"

# Native source contents and ELF are independently pinned by SHA-256.
# No private branch history is required for a clean squash merge.
# Advancing either requires a reviewed edit here (plus rebuilding/revalidating).
PINNED_INPUTS = {
    "kernel/source-snapshot.py": "7195847590b9214da02714f6da93c1b3ec6b9ed405b2d5f17085845c7d98f3d7",
    "kernel/patches/0001-request-notify.patch": "c9c506735c5fc75d58d9e4b2c5fab4bfc72fd34278b8c9ded170a4082c533b72",
    "kernel/patches/0002-provider-cache-isolation.patch": "c3bbb7ba1338c3343d28cbd3ccf2c696e2b41aac8f755f1016dc4851240f6fbb",
    "kernel/upstream.sh": "e475abd2db2aacb53e6738493d9427cb1125bb3af788e7e5f5d29b2f1a2a47de",
    "proxy_core/src/flclash/ai_probe.go": "4cd6f494cc8023bfca06765bba85c0b6382c4bd5e417faf80f76c4fa30bc5649",
    "proxy_core/src/flclash/bandwidth_probe.go": "321e71f9e10c66b98c61aebd09fbfa6e55c284a2c08b6a14bd9fbf42763ae3c6",
    "proxy_core/src/flclash/build.sh": "22b5098525f6e01b22fe8163ecc5ffe24983d88c523136eb8276fadcd5508cd6",
    "proxy_core/src/flclash/common.go": "4ed10059000fb4af4486b66710969c3ca642de39d57f7861c59a5ef92e1bb644",
    "proxy_core/src/flclash/constant.go": "5c0e47fa8f853b0e00e6eb4c962a2e8b788df181cd91d42d4223befa70d70581",
    "proxy_core/src/flclash/config_staging.go": "6c2fb32fb16c6497340e92db04b99962e1e9fe038f2c67a83e3be29f50ab8f41",
    "proxy_core/src/flclash/config_update.go": "2407f142cfa49d68438baf4f7d1525bd2a33ccdbe7858fddf632b16acf80a9b2",
    "proxy_core/src/flclash/dns_settings.go": "46d6af279e82e066260c03ce881d32e37816f9a93c2b5bd732e0f1fe4138578d",
    "proxy_core/src/flclash/fd_waiter.go": "6725c79fbdbe70ffa3e703dde8ce69a5cdb60c6ae5dbf7d9e2e8fc3b887d12da",
    "proxy_core/src/flclash/go.mod": "c586d1d379c09742c930153f604becc603abac2cd770379d5729f1b7a6f28e9b",
    "proxy_core/src/flclash/go.sum": "eb59c8c37a6c7bd10800951242f8fecf1a0226bd4bd35e2e9901276e8330fe41",
    "proxy_core/src/flclash/hub.go": "5d0a096d8273f164fa0a43dae5ffcd719b2b158b562da6f0543768a6477cbd78",
    "proxy_core/src/flclash/init_core.sh": "da21e9c6b61376ff295876b0da4562bb90ec2de28f41fc626cff22b859813377",
    "proxy_core/src/flclash/ipc.go": "7f597bd3daac65ae72c31c88c7f815e9b7748ca7d222f3e3c225e0376a587f7e",
    "proxy_core/src/flclash/lib_linux.go": "8d3fe57297219a2f93ecfcf9991a164dfa8655f3abd018e213202ca57f774545",
    "proxy_core/src/flclash/libflclash.go": "d43a487423ec56d75b698048329dcbbd9a4b574a2afee741aea6cd34b2420b27",
    "proxy_core/src/flclash/listeners.go": "b1110b897a63bf2c6b23e39632a5c424d70f74ca19c4e0db1321ac8b0688cb35",
    "proxy_core/src/flclash/log_ring.go": "ed645ee7000dbf9ee39263b54ab6e3da3f31548d9cf0e75808d0a2a302a43efd",
    "proxy_core/src/flclash/main_cgo.go": "7d8e193c322a72281ec771027f4eff95ca3450d395dbbf2bc91f799236fbd971",
    "proxy_core/src/flclash/prepare_ohos_tun_overlay.py": "9c0b2a3dfb54a0dd54b17fdaf9715c97f682a8c1a4be5ce6d0637a58ba3ec834",
    "proxy_core/src/flclash/probe_result.go": "4699441863eab1a405ff2befb7c87e217c4f57fdeb4e0b75dd4ef79ff47d24c9",
    "proxy_core/src/flclash/profile_runtime.go": "fb1d484df50a6c4333ff7f8e68c154b37ec0e978b724d0f54d24a15ecc9c1d8b",
    "proxy_core/src/flclash/provider_cache_cleanup.go": "ea2f42b8619016d657838910d8ee5664f00b90b73801560ee0c64914b5824ad5",
    "proxy_core/src/flclash/provider_runtime.go": "afed893dd5258d123e5c90d6683808b5173c6c39b7289d4736f8f8bf8cd20062",
    "proxy_core/src/flclash/proxy_change.go": "f8d26517aededcd2dac6c69dfb7a43e447f6e826d2dd72935a2783f6d92b917a",
    "proxy_core/src/flclash/pure_contracts.go": "1f2abc6c98bdfeae9390eb48e0674ed8fc8ebb8c6b8e116c84ee2a8729fb663f",
    "proxy_core/src/flclash/runtime_identity.go": "c5c6c4f91f2b9516c202532b92f8bfe81986414b85334436367e5fe8845d9d4b",
    "proxy_core/src/flclash/socket_protection.go": "a9281c878f90b89e708f49eda773318d2977d9463dfe2df6d37e800d662375bd",
    "proxy_core/src/flclash/socket_protection_ohos.go": "747cf60aba4576b35bfec74e678df0158c8e9ac0979cc70ebbba5e2be582e189",
    "proxy_core/src/flclash/startup_failure.go": "c72a836967fcada9caa7c1f0d59115279b31dc5180fbee76d6a0e610a397836d",
    "proxy_core/src/flclash/state/state.go": "fbb6f08cc7dac5a717830c1c68f929bd907a81611bfaa7ff359192f484f79039",
    "proxy_core/src/flclash/test_ohos_tun_overlay.py": "8b27076a3efaf1eb6481d6380598dec85cb4d2f40cec587832390d9f225a50e4",
    "proxy_core/src/flclash/tun/external_options.go": "f4ebfc073699d3ee851e0141b3e3ba064154ad4db9fe6c60d10524870e5844ea",
    "proxy_core/src/flclash/tun/tun.go": "31fb6bf0d77d798cf946a95eccf5881adfde120e476105dd5a361dd045f5acb7",
    "proxy_core/src/flclash/tun/tun_host.go": "5f24ecd9b84ef91015c7fd9364496368f95a75a02f19efb7cca574d9e1b871f8",
    "proxy_core/src/flclash/tunprobe/diag.go": "fe74a56b5b029e55a500bb2ac89fd1a330098c909c70162ba06e3adcbe84ff95",
    "proxy_core/src/flclash/tunprobe/dial_error.go": "d5d5408158a30a5d42a56d726837a7f315a44593240066a81d1af6e52dd6fad5",
    "proxy_core/src/flclash/tunprobe/dns.go": "ca687fcaa2217047712dafcd7e166f28437ea897e0bf4b9b3d2ed33fb385fd54",
    "proxy_core/src/flclash/validation.go": "1dda4e86a3b876f9b346c7a3f65133ae636f5535fd778258167b04ed43ae1786",
}
PINNED_BINARY_SHA256 = "248d71e332214d83a74d485972e0be352f8f1584078c587899446ae47e216af8"

INPUT_ROOTS = ("proxy_core/src/flclash", "kernel")
# Explicit build-input rule: Go/embedded CGO sources and build recipes/manifests.
# Go test files are not linked into the library. Markdown and arbitrary files are
# not inputs. `test_ohos_tun_overlay.py` is a build-overlay helper, not a Go test.
INPUT_SUFFIXES = frozenset({".go", ".sh", ".py", ".mod", ".sum", ".patch"})
EXPECTED_EXPORT_MARKERS = ("InitializeModule", "drainLogs", "updateProvider", "startLog")
PINNED_MAIN_PATH = "clashh/core"
PINNED_MODULE_VERSION = "(devel)"
PINNED_BUILD_SETTINGS = {
    "-buildmode": "c-shared",
    "-compiler": "gc",
    "-tags": "ohos,with_gvisor",
    "CGO_ENABLED": "1",
    "GOOS": "openharmony",
    "GOARCH": "arm64",
    "GOARM64": "v8.0",
}


def digest_bytes(data):
    return hashlib.sha256(data).hexdigest()


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _git(root, *args):
    try:
        result = subprocess.run(
            ["git", "-C", str(root), *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
    except OSError as error:
        raise ValueError("git unavailable while verifying native provenance: " + str(error)) from error
    if result.returncode != 0:
        detail = result.stderr.decode("utf-8", "replace").strip() or result.stdout.decode("utf-8", "replace").strip()
        raise ValueError("git " + args[0] + " failed: " + detail)
    return result.stdout


def is_native_input(relative_path):
    path = Path(relative_path)
    if path.suffix == ".go" and path.name.endswith("_test.go"):
        return False
    return path.suffix in INPUT_SUFFIXES


def _check_pinned_constants():
    for label, value in (
        ("PINNED_GO_TOOLCHAIN_COMMIT", PINNED_GO_TOOLCHAIN_COMMIT),
    ):
        if not re.fullmatch(r"[0-9a-f]{40}", value):
            raise ValueError(label + " must be a full lowercase Git commit hash")
    if not PINNED_INPUTS or any(not re.fullmatch(r"[0-9a-f]{64}", value) for value in PINNED_INPUTS.values()):
        raise ValueError("reviewed native input pins must be nonempty SHA-256 mappings")
    if not re.fullmatch(r"go\d+\.\d+(?:\.\d+)?", PINNED_GO_TOOLCHAIN_VERSION):
        raise ValueError("PINNED_GO_TOOLCHAIN_VERSION is not a Go release version")
    if not re.fullmatch(r"[0-9a-f]{64}", PINNED_BINARY_SHA256):
        raise ValueError("PINNED_BINARY_SHA256 must be a lowercase SHA-256 digest")


def _verify_checkout_anchor(root):
    top = _git(root, "rev-parse", "--show-toplevel").decode("utf-8", "strict").strip()
    if Path(top).resolve() != root.resolve():
        raise ValueError("script root is not the Git checkout top level: " + str(root))


def inputs_from_worktree(root):
    """Enumerate tracked and ordinary untracked inputs, including new non-test Go files."""
    raw = _git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *INPUT_ROOTS)
    inputs = {}
    for raw_path in sorted(set(raw.split(b"\0"))):
        if not raw_path:
            continue
        path = os.fsdecode(raw_path)
        if not is_native_input(path):
            continue
        full = root / path
        if full.is_symlink() or (full.exists() and not full.is_file()):
            raise ValueError("native input is not a regular file: " + path)
        if not full.exists():
            # Let the comparison report a deleted tracked input as drift against the pinned tree.
            continue
        inputs[path] = digest(full)
    return inputs


def _compare_inputs(expected, observed):
    added = sorted(set(observed) - set(expected))
    missing = sorted(set(expected) - set(observed))
    changed = sorted(path for path in set(expected) & set(observed) if expected[path] != observed[path])
    problems = []
    if added:
        problems.append("unregistered native input(s): " + ", ".join(added))
    if missing:
        problems.append("missing pinned native input(s): " + ", ".join(missing))
    if changed:
        problems.append("tampered native input(s): " + ", ".join(changed))
    if problems:
        raise ValueError( "native source drift against reviewed source content; " + "; ".join(problems))


def _read_build_info(binary):
    executable = shutil.which("go")
    if executable is None:
        fallback = Path("/usr/local/go/bin/go")
        if fallback.is_file():
            executable = str(fallback)
    if executable is None:
        raise ValueError("Go tool is required to inspect embedded build metadata")
    try:
        result = subprocess.run(
            [executable, "version", "-m", str(binary)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
        )
    except OSError as error:
        raise ValueError("cannot run Go tool for build metadata: " + str(error)) from error
    if result.returncode != 0:
        raise ValueError("cannot read embedded Go build metadata: " + result.stderr.decode("utf-8", "replace").strip())
    lines = result.stdout.decode("utf-8", "replace").splitlines()
    if not lines or ": " not in lines[0]:
        raise ValueError("unexpected go version -m output for native library")
    go_version = lines[0].rsplit(": ", 1)[1].strip()
    main_path = None
    module_version = None
    settings = {}
    for line in lines[1:]:
        if not line.startswith("\t"):
            continue
        fields = line[1:].split("\t")
        if fields[0] == "path" and len(fields) >= 2:
            main_path = fields[1]
        elif fields[0] == "mod" and len(fields) >= 3:
            module_version = fields[2]
        elif fields[0] == "build" and len(fields) >= 2 and "=" in fields[1]:
            key, value = fields[1].split("=", 1)
            settings[key] = value
    return {"go_version": go_version, "path": main_path, "module_version": module_version, "settings": settings}


def _validate_build_info(info):
    if info["go_version"] != PINNED_GO_TOOLCHAIN_VERSION:
        raise ValueError(
            "native library toolchain " + str(info["go_version"]) + " != pinned " + PINNED_GO_TOOLCHAIN_VERSION
        )
    if info["path"] != PINNED_MAIN_PATH:
        raise ValueError("native library path " + str(info["path"]) + " != pinned " + PINNED_MAIN_PATH)
    if info["module_version"] != PINNED_MODULE_VERSION:
        raise ValueError("native library module is not a local devel build: " + str(info["module_version"]))
    for key, expected in PINNED_BUILD_SETTINGS.items():
        actual = info["settings"].get(key)
        if actual != expected:
            raise ValueError("native library build setting " + key + "=" + str(actual) + " != pinned " + expected)


def inspect_binary(root):
    binary = root / SO_REL
    if binary.is_symlink() or not binary.is_file():
        raise ValueError("libflclash.so missing: build the pinned source using proxy_core/src/flclash/build.sh")
    observed_sha = digest(binary)
    if observed_sha != PINNED_BINARY_SHA256:
        raise ValueError(
            "native binary SHA-256 " + observed_sha + " does not match reviewed pin " + PINNED_BINARY_SHA256
        )
    payload = binary.read_bytes()
    for marker in EXPECTED_EXPORT_MARKERS:
        if marker.encode("ascii") not in payload:
            raise ValueError("Native bridge missing expected registration marker: " + marker)
    _validate_build_info(_read_build_info(binary))
    return observed_sha


def _verified_snapshot(root):
    _check_pinned_constants()
    _verify_checkout_anchor(root)
    expected_inputs = PINNED_INPUTS
    observed_inputs = inputs_from_worktree(root)
    _compare_inputs(expected_inputs, observed_inputs)
    observed_sha = inspect_binary(root)
    return {
        "schema": 1,
        "go_source_revision": PINNED_GO_TOOLCHAIN_COMMIT,
        "sha256": observed_sha,
        "inputs": expected_inputs,
    }


def _reject_duplicates(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("native provenance manifest has duplicate key: " + key)
        value[key] = item
    return value


def _reject_constant(value):
    raise ValueError("native provenance manifest has invalid JSON constant: " + value)


def _read_manifest(root):
    path = root / MANIFEST_REL
    if path.is_symlink() or not path.is_file():
        raise ValueError("native artifact provenance missing: run --record only after a reviewed rebuild")
    try:
        return json.loads(
            path.read_text(encoding="utf-8"),
            object_pairs_hook=_reject_duplicates,
            parse_constant=_reject_constant,
        )
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("native artifact provenance is unreadable JSON: " + str(error)) from error


def verify(root=ROOT):
    expected = _verified_snapshot(root)
    recorded = _read_manifest(root)
    if recorded != expected:
        raise ValueError("native artifact provenance differs from reviewed source/binary pins; rebuild from pinned source (record cannot replace authority)")
    return expected


def record(root=ROOT):
    expected = _verified_snapshot(root)
    path = root / MANIFEST_REL
    if path.is_symlink() or path.exists():
        recorded = _read_manifest(root)
        if recorded != expected:
            raise ValueError("refusing --record: existing provenance differs from reviewed pins; update pins by reviewed change instead of overwriting authority")
        return expected, False
    payload = json.dumps(expected, indent=2, sort_keys=True) + "\n"
    try:
        descriptor = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError as error:
        raise ValueError("refusing --record: provenance appeared concurrently; re-run verification") from error
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(payload)
    except BaseException:
        try:
            path.unlink()
        except OSError:
            pass
        raise
    return expected, True


def main(argv=None):
    parser = ArgumentParser(description=__doc__)
    parser.add_argument(
        "--record", action="store_true",
        help="materialise a missing local receipt only when actual inputs and binary match reviewed pins; never overwrites",
    )
    args = parser.parse_args(argv)
    try:
        if args.record:
            current, created = record()
            if created:
                print("Desktop native artifact provenance recorded: " + current["sha256"])
            else:
                print("Desktop native artifact verified; existing provenance left unchanged: " + current["sha256"])
        else:
            current = verify()
            print("Desktop native input verified: " + current["sha256"])
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
