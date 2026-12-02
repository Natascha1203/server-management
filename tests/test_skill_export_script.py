"""skill 附带工具 scripts/export_racks.py 的筛选逻辑测试。

脚本是「没装 MCP 时」的导出通道，用纯标准库实现，所以这里按文件路径加载模块，
只测不联网的部分（通配符 / 正则 / 同类 OR 异类 AND / 内网代理判定）。
真实导出链路由 tests/test_mcp_export_racks.py 与手工验证覆盖。
"""
import importlib.util
from pathlib import Path

import pytest

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "server_management_skill" / "scripts" / "export_racks.py"


def load_script():
    spec = importlib.util.spec_from_file_location("skill_export_racks_under_test", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def script():
    return load_script()


PAIRS = [
    ("王港机房", "D01"),
    ("王港机房", "D09"),
    ("王港机房", "D10"),
    ("王港机房", "D11"),
    ("机房A", "C1"),
]


def test_glob_star_matches_prefix(script):
    picked = script.select_cabinets(PAIRS, [], ["D1*"], False, False)
    assert picked == [("王港机房", "D10"), ("王港机房", "D11")]


def test_glob_question_mark_is_single_char(script):
    picked = script.select_cabinets(PAIRS, [], ["D0?"], False, False)
    assert picked == [("王港机房", "D01"), ("王港机房", "D09")]


def test_plain_text_is_contains(script):
    picked = script.select_cabinets(PAIRS, [], ["D0"], False, False)
    assert [name for _, name in picked] == ["D01", "D09"]


def test_rooms_or_cabinets_and(script):
    picked = script.select_cabinets(PAIRS, ["机房A", "王港机房"], ["D1*"], False, False)
    assert picked == [("王港机房", "D10"), ("王港机房", "D11")]
    picked = script.select_cabinets(PAIRS, ["机房A"], ["D1*"], False, False)
    assert picked == []


def test_regex_mode(script):
    picked = script.select_cabinets(PAIRS, [], [r"^D1\d$"], True, False)
    assert [name for _, name in picked] == ["D10", "D11"]


def test_regex_mode_is_case_insensitive(script):
    picked = script.select_cabinets(PAIRS, [], [r"^d1"], True, False)
    assert [name for _, name in picked] == ["D10", "D11"]


def test_invalid_regex_raises(script):
    with pytest.raises(script.ExportError) as info:
        script.select_cabinets(PAIRS, [], ["D["], True, False)
    assert "正则表达式无效" in str(info.value)


def test_requires_selector_without_all(script):
    with pytest.raises(script.ExportError) as info:
        script.select_cabinets(PAIRS, [], [], False, False)
    assert "--all" in str(info.value)


def test_all_flag_exports_everything(script):
    picked = script.select_cabinets(PAIRS, [], [], False, True)
    assert len(picked) == len(PAIRS)


def test_rooms_and_cabinets_combined(script):
    """机房 + 机柜同时给：先按机房收敛，再按机柜收敛。"""
    picked = script.select_cabinets(PAIRS, ["王港机房"], ["D09", "C1"], False, False)
    assert picked == [("王港机房", "D09")]


def test_internal_host_detection(script):
    assert script.is_internal_host("127.0.0.1")
    assert script.is_internal_host("localhost")
    assert script.is_internal_host("10.100.22.20")
    assert script.is_internal_host("192.168.1.5")
    assert not script.is_internal_host("8.8.8.8")
    assert not script.is_internal_host("example.com")
    assert not script.is_internal_host("")


def opener_proxies(opener):
    """汇总 opener 里各 handler 的代理配置；空 dict 表示直连。"""
    merged = {}
    for handler in getattr(opener, "handlers", []):
        proxies = getattr(handler, "proxies", None)
        if isinstance(proxies, dict):
            merged.update(proxies)
    return merged


def test_internal_host_opener_skips_proxy(script, monkeypatch):
    """内网地址必须直连：环境里配了 HTTP_PROXY 时不能把 localhost 请求转出去。"""
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:56620")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:56620")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:56620")
    monkeypatch.setenv("https_proxy", "http://127.0.0.1:56620")
    internal = script.build_opener("http://127.0.0.1:18888")
    external = script.build_opener("http://example.com")
    assert opener_proxies(internal) == {}
    assert opener_proxies(external).get("http") == "http://127.0.0.1:56620"


def test_use_proxy_flag_keeps_env_proxy(script, monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:56620")
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:56620")
    opener = script.build_opener("http://127.0.0.1:18888", use_proxy=True)
    assert opener_proxies(opener).get("http") == "http://127.0.0.1:56620"


def test_default_output_name(script):
    name = script.default_output_name()
    assert name.startswith("机柜落位图-") and name.endswith(".xlsx")
