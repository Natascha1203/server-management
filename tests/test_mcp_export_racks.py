"""sm_export_racks：MCP 侧的机柜落位图导出工具。

不连网络：用假客户端提供 /api/statistics 与 /api/statistics/export 的响应，
验证筛选口径（同类 OR、异类 AND、通配符/正则）、文件落地，以及只读语义（不触发写前备份）。
"""
import json
import os

import pytest

from mcp_server.sm_mcp import tools as mcp_tools
from mcp_server.sm_mcp.client import SMError

STATS = {
    "summary": {"cabinet_count": 4, "server_count": 0, "client_count": 0},
    "rooms": [
        {
            "name": "王港机房",
            "cabinets": [
                {"name": "D01", "room": "王港机房"},
                {"name": "D10", "room": "王港机房"},
                {"name": "D11", "room": "王港机房"},
            ],
        },
        {"name": "机房A", "cabinets": [{"name": "C1", "room": "机房A"}]},
    ],
}


class FakeClient:
    """只实现导出工具用到的方法，并记录调用。"""

    def __init__(self, stats=None, blob=b"PK\x03\x04fake-xlsx"):
        self.stats = stats if stats is not None else STATS
        self.blob = blob
        self.calls = []

    def json(self, path, params=None, method="GET", payload=None):
        self.calls.append(("json", path, None))
        return self.stats

    def binary(self, path, payload=None):
        self.calls.append(("binary", path, payload))
        return self.blob


def export_args(**overrides):
    args = {"list_only": True}
    args.update(overrides)
    return args


def picked_names(text):
    return [line.strip()[2:] for line in text.splitlines() if line.strip().startswith("- ")]


def test_tool_is_registered_with_view_statistics_capability():
    assert "sm_export_racks" in mcp_tools.TOOL_NAMES
    assert mcp_tools.TOOL_CAPABILITIES.get("sm_export_racks") == "view_statistics"


def test_glob_keyword_matches_prefix():
    text = mcp_tools.call_tool("sm_export_racks", export_args(cabinets=["D1*"]), FakeClient())
    assert picked_names(text) == ["D10", "D11"]
    assert "王港机房" in text


def test_plain_keyword_is_contains_match():
    text = mcp_tools.call_tool("sm_export_racks", export_args(cabinets=["D0"]), FakeClient())
    assert picked_names(text) == ["D01"]


def test_rooms_or_cabinets_and_semantics():
    client = FakeClient()
    text = mcp_tools.call_tool(
        "sm_export_racks", export_args(rooms=["王港机房", "机房A"], cabinets=["C1"]), client
    )
    # 机房取「或」、机柜再「与」→ 只剩下机房A 的 C1
    assert picked_names(text) == ["C1"]


def test_regex_mode():
    text = mcp_tools.call_tool(
        "sm_export_racks", export_args(cabinets=[r"^D1\d$"], regex=True), FakeClient()
    )
    assert picked_names(text) == ["D10", "D11"]


def test_invalid_regex_raises_readable_error():
    with pytest.raises(SMError) as info:
        mcp_tools.call_tool("sm_export_racks", export_args(cabinets=["D["], regex=True), FakeClient())
    assert "正则表达式无效" in str(info.value)


def test_requires_selector_when_all_is_false():
    with pytest.raises(SMError) as info:
        mcp_tools.call_tool("sm_export_racks", export_args(), FakeClient())
    assert "all=true" in str(info.value)


def test_all_exports_every_visible_cabinet():
    text = mcp_tools.call_tool("sm_export_racks", export_args(all=True), FakeClient())
    assert picked_names(text) == ["D01", "D10", "D11", "C1"]


def test_list_only_does_not_request_export():
    client = FakeClient()
    mcp_tools.call_tool("sm_export_racks", export_args(all=True), client)
    assert [call[0] for call in client.calls] == ["json"]


def test_no_match_raises_with_visible_count():
    with pytest.raises(SMError) as info:
        mcp_tools.call_tool("sm_export_racks", export_args(cabinets=["ZZZ"]), FakeClient())
    assert "可见 4 个机柜" in str(info.value)


def test_export_writes_file_and_reports_path(tmp_path):
    client = FakeClient()
    out = tmp_path / "落位图.xlsx"
    text = mcp_tools.call_tool(
        "sm_export_racks", {"all": True, "out_path": str(out)}, client
    )
    assert out.is_file()
    assert out.read_bytes() == client.blob
    assert str(out) in text
    # 只打一次 export，且 payload 就是命中的机柜
    binary_calls = [call for call in client.calls if call[0] == "binary"]
    assert len(binary_calls) == 1
    payload = binary_calls[0][2]
    assert payload == {"cabinets": [
        {"room": "王港机房", "name": "D01"},
        {"room": "王港机房", "name": "D10"},
        {"room": "王港机房", "name": "D11"},
        {"room": "机房A", "name": "C1"},
    ]}


def test_out_path_gets_xlsx_suffix(tmp_path):
    out = tmp_path / "无后缀"
    mcp_tools.call_tool("sm_export_racks", {"all": True, "out_path": str(out)}, FakeClient())
    assert (tmp_path / "无后缀.xlsx").is_file()


def test_non_xlsx_response_is_rejected(tmp_path):
    client = FakeClient(blob=b'{"error": "oops"}')
    with pytest.raises(SMError) as info:
        mcp_tools.call_tool(
            "sm_export_racks", {"all": True, "out_path": str(tmp_path / "x.xlsx")}, client
        )
    assert "没有返回 xlsx" in str(info.value)


def test_flat_cabinets_payload_is_supported():
    """旧返回只有扁平 cabinets（没有 rooms）时也要能导出。"""
    stats = {"summary": {}, "cabinets": [{"room": "机房X", "name": "E01"}]}
    text = mcp_tools.call_tool("sm_export_racks", export_args(all=True), FakeClient(stats=stats))
    assert picked_names(text) == ["E01"]
    assert "机房X" in text
