"""机柜统计导出：设备明细 + 每个机房的 U 位落位图。"""
import io

from openpyxl import load_workbook

from app import storage
from app.core import normalize_row
from app.statistics_export import DETAIL_HEADERS, build_workbook, slot_label


def add_official(entity, row):
    records = storage.read_records(entity)
    records.append(normalize_row(entity, row))
    storage.write_records(entity, records)


def make_server(serial, room, cabinet, slot, **extra):
    row = {
        "序列号": serial,
        "客户id": "1",
        "客户名称": "客户一",
        "归属单位": "上海分公司",
        "负责人": "张三",
        "所在机房": room,
        "所属机柜": cabinet,
        "所属机位": slot,
        "管理ip": "10.1.1.1",
        "品牌": "浪潮",
        "型号": "NF5280",
        "上架时间": "2026-09-09",
    }
    row.update(extra)
    return row


def test_slot_label():
    assert slot_label("2-3") == "2-3U"
    assert slot_label("38-38") == "38-38U"
    assert slot_label("") == ""


def test_build_workbook_detail_and_layout():
    servers = [
        make_server("SN-NEW", "机房A", "D2-06", "2-3"),
        make_server("SN-OLD", "机房A", "D2-05", "38-38", 品牌="TsnTec", 型号="8148MC", 客户名称="客户二"),
    ]
    cabinets = [
        {"机房": "机房A", "机柜": "D2-05", "机位": "1-42"},
        {"机房": "机房A", "机柜": "D2-06", "机位": "1-42"},
    ]
    output = build_workbook(servers, cabinets)
    wb = load_workbook(output)

    assert wb.sheetnames == ["设备明细", "机房A"]
    detail = wb["设备明细"]
    assert [cell.value for cell in detail[1]] == DETAIL_HEADERS
    rows = list(detail.iter_rows(min_row=2, values_only=True))
    assert len(rows) == 2
    # 按机房 / 机柜 / U 位排序：D2-05 在前
    assert rows[0][1] == "D2-05"
    assert rows[0][2] == "38-38U"
    assert rows[0][8] == "服务器"
    assert rows[0][9] == "使用中"
    assert rows[0][11] == "上海分公司-张三"
    assert rows[1][1] == "D2-06"
    assert rows[1][2] == "2-3U"

    layout = wb["机房A"]
    assert layout["B1"].value == "D2-05"
    assert layout["E1"].value == "D2-06"
    assert "B1:C2" in [str(r) for r in layout.merged_cells.ranges]
    assert "E1:F2" in [str(r) for r in layout.merged_cells.ranges]
    assert layout["B3"].value == "42U"
    assert layout["B44"].value == "1U"
    # 38U 设备：行 3 + (42 - 38) = 7
    assert "SN-OLD" in layout["C7"].value
    assert "10.1.1.1-上海分公司-张三-客户二" in layout["C7"].value
    # 2-3U 跨两行合并，内容落在最高 U 位对应行（D2-06 在第二组列 F）
    assert "F42:F43" in [str(r) for r in layout.merged_cells.ranges]
    assert "SN-NEW" in layout["F42"].value
    wb.close()


def test_build_workbook_multiple_rooms_and_empty_cabinet():
    servers = [make_server("SN-1", "机房B", "C9", "5-6")]
    cabinets = [
        {"机房": "机房A", "机柜": "C1", "机位": "1-10"},
        {"机房": "机房B", "机柜": "C9", "机位": "1-10"},
    ]
    output = build_workbook(servers, cabinets)
    wb = load_workbook(output)
    assert wb.sheetnames == ["设备明细", "机房A", "机房B"]
    # 空机柜也要有落位图
    assert wb["机房A"]["B1"].value == "C1"
    assert wb["机房A"]["B3"].value == "10U"
    assert wb["机房B"]["C7"].value and "SN-1" in wb["机房B"]["C7"].value
    wb.close()


def test_statistics_export_api(app_env):
    client = app_env["app"].test_client()
    assert client.post("/login", data={"username": "admin", "password": "pw"}).status_code == 302
    add_official("customers", {"客户id": "1", "名称": "客户一"})
    add_official("cabinets", {"机房": "机房A", "机柜": "C1", "机位": "1-10"})
    add_official("servers", make_server("SN-HTTP", "机房A", "C1", "3-4"))
    resp = client.post("/api/statistics/export", json={"cabinets": [{"room": "机房A", "name": "C1"}]})
    assert resp.status_code == 200
    assert resp.mimetype == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    wb = load_workbook(io.BytesIO(resp.data))
    assert wb.sheetnames == ["设备明细", "机房A"]
    rows = list(wb["设备明细"].iter_rows(min_row=2, values_only=True))
    assert rows[0][4] == "客户一"
    assert rows[0][2] == "3-4U"
    wb.close()


def test_statistics_export_requires_selection(app_env):
    client = app_env["app"].test_client()
    assert client.post("/login", data={"username": "admin", "password": "pw"}).status_code == 302
    resp = client.post("/api/statistics/export", json={"cabinets": []})
    assert resp.status_code == 400
    assert "选择" in resp.get_json()["error"]


def test_statistics_export_scoped_by_room(app_env, room_user):
    client = app_env["app"].test_client()
    assert client.post("/login", data={"username": room_user["用户id"], "password": "pw"}).status_code == 302
    add_official("cabinets", {"机房": "机房A", "机柜": "C1", "机位": "1-10"})
    add_official("cabinets", {"机房": "机房B", "机柜": "C2", "机位": "1-10"})
    resp = client.post("/api/statistics/export", json={"cabinets": [{"room": "机房B", "name": "C2"}]})
    assert resp.status_code == 400
