#!/usr/bin/env python3
"""Check HarmonyOS resource sources and compiled HAP resources.index for zero-length items.

Background:
  Some HarmonyOS sideloading/signing tools (e.g. auto-installer / 小白调试助手,
  likuai2010/auto-installer#116) parse `resources.index` with a Dart `ResourceItem.SetData()`
  implementation that unconditionally reads `_data[length - 1]` to strip a trailing NUL byte.
  Under HarmonyOS SDK 6.x / API 20+ (`RestoolV2`), strings are stored without a trailing NUL
  terminator, so an empty string resource (`""`) compiles to `dataLen == 0` and triggers:
    RangeError (length): Invalid value: Valid value range is empty: -1

Usage:
  python3 scripts/check-hap-resources.py --check-sources [--repo <dir>]
  python3 scripts/check-hap-resources.py --hap <path/to/app.hap>
  python3 scripts/check-hap-resources.py --index <path/to/resources.index>
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import zipfile
from pathlib import Path

RES_TYPE_NAMES = {
    0: "VALUES",
    1: "ANIMATOR",
    2: "DRAWABLE",
    3: "LAYOUT",
    4: "MENU",
    5: "MIPMAP",
    6: "RAW",
    7: "XML",
    8: "INTEGER",
    9: "STRING",
    10: "STRARRAY",
    11: "INTARRAY",
    12: "BOOLEAN",
    13: "DIMEN",
    14: "COLOR",
    15: "ID",
    16: "THEME",
    17: "PLURALS",
    18: "FLOAT",
    19: "MEDIA",
    20: "PROF",
    21: "SVG",
    22: "GRAPHIC",
    23: "PATTERN",
    24: "SYMBOL",
    25: "RES",
}


class IndexFormatError(ValueError):
    """Raised when resources.index is truncated or structurally invalid."""


def _require_range(data: bytes, offset: int, size: int, label: str) -> None:
    if offset < 0 or size < 0 or offset + size > len(data):
        raise IndexFormatError(
            f"{label}: range [{offset}, {offset + size}) out of bounds (file size {len(data)})"
        )


def _decode_key_params(data: bytes, offset: int, count: int) -> tuple[list[tuple[int, str | int]], int]:
    params: list[tuple[int, str | int]] = []
    for _ in range(count):
        _require_range(data, offset, 8, "KeyParam")
        key_type, key_val = struct.unpack_from("<II", data, offset)
        offset += 8
        if key_type in (0, 1):  # LANGUAGE / REGION
            raw = key_val.to_bytes(4, "big").lstrip(b"\x00")
            params.append((key_type, raw.decode("ascii", errors="replace")))
        else:
            params.append((key_type, key_val))
    return params, offset


def parse_resources_index(data: bytes) -> dict:
    """Parse RestoolV2 or Restool V1 resources.index and collect zero-length data items."""
    if len(data) < 136:
        raise IndexFormatError(f"resources.index too small: {len(data)} bytes")

    version = data[:128].split(b"\x00", 1)[0].decode("ascii", errors="replace")
    if version.startswith("RestoolV2"):
        return _parse_v2(data, version)
    return _parse_v1(data, version)


def _parse_v2(data: bytes, version: str) -> dict:
    _require_range(data, 128, 12, "IndexHeaderV2")
    file_size, key_count, data_block_offset = struct.unpack_from("<III", data, 128)
    if file_size != len(data):
        raise IndexFormatError(f"header fileSize {file_size} != actual size {len(data)}")

    offset = 140
    configs: dict[int, list[tuple[int, str | int]]] = {}
    for idx in range(key_count):
        _require_range(data, offset, 12, f"KeyConfig[{idx}]")
        if data[offset : offset + 4] != b"KEYS":
            raise IndexFormatError(f"expected KEYS at offset {offset}, got {data[offset:offset+4]!r}")
        config_id, param_count = struct.unpack_from("<II", data, offset + 4)
        offset += 12
        params, offset = _decode_key_params(data, offset, param_count)
        configs[config_id] = params

    _require_range(data, offset, 16, "IdSetHeader")
    if data[offset : offset + 4] != b"IDSS":
        raise IndexFormatError(f"expected IDSS at offset {offset}, got {data[offset:offset+4]!r}")
    idss_len, type_count, total_id_count = struct.unpack_from("<III", data, offset + 4)
    if offset + idss_len != data_block_offset:
        raise IndexFormatError(
            f"IDSS end {offset + idss_len} != dataBlockOffset {data_block_offset}"
        )
    offset += 16

    _require_range(data, data_block_offset, 12, "DataBlockHeader")
    if data[data_block_offset : data_block_offset + 4] != b"DATA":
        raise IndexFormatError(
            f"expected DATA at offset {data_block_offset}, got {data[data_block_offset:data_block_offset+4]!r}"
        )

    parsed_ids = 0
    total_values = 0
    zero_len_items: list[dict] = []

    for type_idx in range(type_count):
        _require_range(data, offset, 12, f"ResTypeHeader[{type_idx}]")
        res_type, type_len, count = struct.unpack_from("<III", data, offset)
        type_end = offset + type_len
        _require_range(data, offset, type_len, f"ResTypeBlock[{type_idx}]")
        offset += 12
        res_type_name = RES_TYPE_NAMES.get(res_type, str(res_type))

        for item_idx in range(count):
            _require_range(data, offset, 12, f"ResIndex[{type_idx}:{item_idx}]")
            res_id, info_offset, name_len = struct.unpack_from("<III", data, offset)
            _require_range(data, offset + 12, name_len, f"ResIndexName[{type_idx}:{item_idx}]")
            name = data[offset + 12 : offset + 12 + name_len].decode("utf-8", errors="replace")
            offset += 12 + name_len
            parsed_ids += 1

            _require_range(data, info_offset, 12, f"ResInfo[{res_id:#x}]")
            info_res_id, info_len, value_count = struct.unpack_from("<III", data, info_offset)
            if info_res_id != res_id:
                raise IndexFormatError(f"ResInfo resId {info_res_id:#x} != ResIndex resId {res_id:#x}")
            expected_info_len = 12 + value_count * 8
            if info_len != expected_info_len:
                raise IndexFormatError(
                    f"ResInfo length {info_len} != expected {expected_info_len} for {name} ({res_id:#x})"
                )
            _require_range(data, info_offset, info_len, f"ResInfoEntries[{res_id:#x}]")

            pos = info_offset + 12
            for _ in range(value_count):
                cfg_id, val_offset = struct.unpack_from("<II", data, pos)
                pos += 8
                _require_range(data, val_offset, 2, f"ValueLen[{res_id:#x}]")
                (data_len,) = struct.unpack_from("<H", data, val_offset)
                _require_range(data, val_offset + 2, data_len, f"ValueBytes[{res_id:#x}]")
                total_values += 1
                if data_len == 0:
                    zero_len_items.append(
                        {
                            "resId": f"{res_id:#x}",
                            "resType": res_type_name,
                            "name": name,
                            "configId": cfg_id,
                            "config": configs.get(cfg_id, []),
                            "offset": val_offset,
                            "dataLen": data_len,
                        }
                    )

        if offset != type_end:
            raise IndexFormatError(f"ResTypeBlock[{type_idx}] ended at {offset} != {type_end}")

    if parsed_ids != total_id_count:
        raise IndexFormatError(f"parsed {parsed_ids} IDs != header idCount {total_id_count}")

    return {
        "format": "v2",
        "version": version,
        "fileSize": file_size,
        "keyCount": key_count,
        "idCount": parsed_ids,
        "valueCount": total_values,
        "zeroLenItems": zero_len_items,
    }


def _parse_v1(data: bytes, version: str) -> dict:
    _require_range(data, 128, 8, "IndexHeaderV1")
    file_size, key_count = struct.unpack_from("<II", data, 128)
    if file_size != len(data):
        raise IndexFormatError(f"header fileSize {file_size} != actual size {len(data)}")

    offset = 136
    keys: list[tuple[int, list[tuple[int, str | int]]]] = []
    for idx in range(key_count):
        _require_range(data, offset, 12, f"KeyV1[{idx}]")
        if data[offset : offset + 4] != b"KEYS":
            raise IndexFormatError(f"expected KEYS at offset {offset}, got {data[offset:offset+4]!r}")
        idss_offset, param_count = struct.unpack_from("<II", data, offset + 4)
        offset += 12
        params, offset = _decode_key_params(data, offset, param_count)
        keys.append((idss_offset, params))

    seen_ids: set[int] = set()
    total_values = 0
    zero_len_items: list[dict] = []

    for cfg_idx, (idss_offset, params) in enumerate(keys):
        _require_range(data, idss_offset, 8, f"IDSSV1[{cfg_idx}]")
        if data[idss_offset : idss_offset + 4] != b"IDSS":
            raise IndexFormatError(
                f"expected IDSS at offset {idss_offset}, got {data[idss_offset:idss_offset+4]!r}"
            )
        (id_count,) = struct.unpack_from("<I", data, idss_offset + 4)
        pos = idss_offset + 8
        _require_range(data, pos, id_count * 8, f"IdPairsV1[{cfg_idx}]")

        for _ in range(id_count):
            res_id, rec_offset = struct.unpack_from("<II", data, pos)
            pos += 8
            seen_ids.add(res_id)

            _require_range(data, rec_offset, 14, f"RecordItem[{res_id:#x}]")
            rec_size, res_type, item_res_id, data_len = struct.unpack_from("<IIIH", data, rec_offset)
            if item_res_id != res_id:
                raise IndexFormatError(
                    f"RecordItem resId {item_res_id:#x} != IDSS resId {res_id:#x}"
                )
            _require_range(data, rec_offset, rec_size, f"RecordItemBody[{res_id:#x}]")
            _require_range(data, rec_offset + 14, data_len + 2, f"RecordItemData[{res_id:#x}]")
            (name_len,) = struct.unpack_from("<H", data, rec_offset + 14 + data_len)
            _require_range(data, rec_offset + 16 + data_len, name_len, f"RecordItemName[{res_id:#x}]")
            if 16 + data_len + name_len != rec_size:
                raise IndexFormatError(
                    f"RecordItem size {rec_size} != computed {16 + data_len + name_len} for {res_id:#x}"
                )
            name = (
                data[rec_offset + 16 + data_len : rec_offset + 16 + data_len + name_len]
                .rstrip(b"\x00")
                .decode("utf-8", errors="replace")
            )
            total_values += 1
            if data_len == 0:
                zero_len_items.append(
                    {
                        "resId": f"{res_id:#x}",
                        "resType": RES_TYPE_NAMES.get(res_type, str(res_type)),
                        "name": name,
                        "configId": cfg_idx,
                        "config": params,
                        "offset": rec_offset,
                        "dataLen": data_len,
                    }
                )

    return {
        "format": "v1",
        "version": version,
        "fileSize": file_size,
        "keyCount": key_count,
        "idCount": len(seen_ids),
        "valueCount": total_values,
        "zeroLenItems": zero_len_items,
    }


def check_source_resources(repo_root: Path) -> list[dict]:
    """Scan HarmonyOS element JSON files for empty resource values that yield dataLen == 0."""
    offenders: list[dict] = []
    search_roots = [
        repo_root / "AppScope" / "resources",
        repo_root / "entry" / "src" / "main" / "resources",
        repo_root / "proxy_core" / "src" / "main" / "resources",
    ]

    for root in search_roots:
        if not root.is_dir():
            continue
        for json_path in sorted(root.glob("*/element/*.json")):
            rel_path = json_path.relative_to(repo_root).as_posix()
            payload = json.loads(json_path.read_text(encoding="utf-8"))
            if not isinstance(payload, dict):
                continue
            for section, entries in payload.items():
                if not isinstance(entries, list):
                    continue
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    name = entry.get("name", "<unnamed>")
                    if "value" in entry:
                        val = entry["value"]
                        if isinstance(val, str) and len(val.encode("utf-8")) == 0:
                            offenders.append(
                                {
                                    "file": rel_path,
                                    "section": section,
                                    "name": name,
                                    "reason": "empty string value compiles to dataLen == 0 in RestoolV2",
                                }
                            )
                        elif isinstance(val, list) and len(val) == 0:
                            offenders.append(
                                {
                                    "file": rel_path,
                                    "section": section,
                                    "name": name,
                                    "reason": "empty array value compiles to dataLen == 0 in RestoolV2",
                                }
                            )
    return offenders


def read_index_from_hap(hap_path: Path) -> bytes:
    with zipfile.ZipFile(hap_path, "r") as zf:
        try:
            return zf.read("resources.index")
        except KeyError as exc:
            raise IndexFormatError(f"{hap_path} does not contain resources.index") from exc


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify HarmonyOS resources and compiled resources.index have no dataLen == 0 entries."
    )
    parser.add_argument(
        "--check-sources",
        action="store_true",
        help="Check element resource JSON files in the repository for empty values.",
    )
    parser.add_argument(
        "--repo",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (used with --check-sources).",
    )
    parser.add_argument("--hap", type=Path, help="Path to a .hap archive to inspect.")
    parser.add_argument("--index", type=Path, help="Path to a standalone resources.index file to inspect.")
    args = parser.parse_args(argv)

    if not (args.check_sources or args.hap or args.index):
        args.check_sources = True

    failed = False

    if args.check_sources:
        offenders = check_source_resources(args.repo)
        if offenders:
            failed = True
            print(f"[FAIL] Found {len(offenders)} empty source resource value(s):", file=sys.stderr)
            for item in offenders:
                print(
                    f"  - {item['file']} [{item['section']}] {item['name']}: {item['reason']}",
                    file=sys.stderr,
                )
        else:
            print(f"[OK] Source element resources under {args.repo} contain no empty values.")

    for label, loader in (
        (f"HAP {args.hap}", lambda: read_index_from_hap(args.hap)) if args.hap else (None, None),
        (f"index {args.index}", lambda: args.index.read_bytes()) if args.index else (None, None),
    ):
        if label is None or loader is None:
            continue
        try:
            raw = loader()
            summary = parse_resources_index(raw)
        except (OSError, zipfile.BadZipFile, IndexFormatError) as exc:
            print(f"[FAIL] {label}: {exc}", file=sys.stderr)
            return 2

        zero_items = summary["zeroLenItems"]
        if zero_items:
            failed = True
            print(
                f"[FAIL] {label} ({summary['version']}): found {len(zero_items)} zero-length resource item(s) "
                f"(dataLen == 0 triggers RangeError in auto-installer ResourceItem.SetData()):",
                file=sys.stderr,
            )
            for item in zero_items:
                print(
                    f"  - {item['resType']} {item['name']} ({item['resId']}) "
                    f"configId={item['configId']} config={item['config']} offset={item['offset']}",
                    file=sys.stderr,
                )
        else:
            print(
                f"[OK] {label} ({summary['version']}): "
                f"{summary['idCount']} IDs, {summary['valueCount']} values, 0 zero-length items."
            )

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
