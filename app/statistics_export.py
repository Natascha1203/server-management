"""机柜统计导出：生成与「机柜落位图」模板一致的 xlsx。

包含两张/多张工作表：
- 设备明细：一行一台设备，字段对齐现场落位图。
- 每个机房一张落位图：按 U 位从高到低排布，机柜横向并排，设备跨 U 位合并。
"""
from __future__ import annotations

import io
import re

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from .core import clean_value, positions

DETAIL_SHEET = "设备明细"
DETAIL_HEADERS = [
    "数据中心", "机柜", "U位", "设备名称", "客户名称", "管理IP", "SN",
    "品牌型号", "类别", "状态", "时间", "维护人", "在线状态", "备注",
]
DETAIL_WIDTHS = [7, 8, 8, 25, 18, 14, 22, 29, 8, 8, 12, 24, 9, 24]

HEADER_FILL = PatternFill("solid", fgColor="4472C4")
HEADER_FONT = Font(bold=True, color="FFFFFF", size=11)
CABINET_FILL = PatternFill("solid", fgColor="D9E2F3")
UNIT_FILL = PatternFill("solid", fgColor="F2F5F9")
MUTED_FONT = Font(color="5A6B77", size=10)
THIN = Side(style="thin", color="C9D5DE")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)
TOP_LEFT = Alignment(horizontal="left", vertical="top", wrap_text=True)

CABINETS_PER_ROW = 6
LAYOUT_UNIT_WIDTH = 6.71
LAYOUT_CONTENT_WIDTH = 42.71
LAYOUT_GAP_WIDTH = 6.71


def slot_label(value):
    """机位值转模板展示格式：3-4 -> 3-4U；38 -> 38U。"""
    text = clean_value(value)
    if not text:
        return ""
    return text if text.upper().endswith("U") else f"{text}U"


def maintainer_text(server):
    parts = [clean_value(server.get("归属单位")), clean_value(server.get("负责人"))]
    return "-".join(part for part in parts if part)


def brand_model_text(server):
    return " ".join(part for part in (clean_value(server.get("品牌")), clean_value(server.get("型号"))) if part)


def detail_row(server):
    return [
        clean_value(server.get("所在机房")),
        clean_value(server.get("所属机柜")),
        slot_label(server.get("所属机位")),
        "",
        clean_value(server.get("客户名称")),
        clean_value(server.get("管理ip")),
        clean_value(server.get("序列号")),
        brand_model_text(server),
        clean_value(server.get("用途分类")) or "服务器",
        "使用中",
        clean_value(server.get("上架时间")),
        maintainer_text(server),
        "",
        clean_value(server.get("备注")),
    ]


def server_slot_number(server):
    occupied = positions(server.get("所属机位"))
    return max(occupied) if occupied else -1


def sort_servers(servers):
    return sorted(
        servers,
        key=lambda item: (
            clean_value(item.get("所在机房")),
            clean_value(item.get("所属机柜")),
            -server_slot_number(item),
            clean_value(item.get("序列号")),
        ),
    )


def layout_device_text(server):
    first = "-".join(
        part for part in (
            clean_value(server.get("管理ip")),
            maintainer_text(server),
            clean_value(server.get("客户名称")),
        ) if part
    )
    second = " ".join(
        part for part in (brand_model_text(server), clean_value(server.get("序列号"))) if part
    )
    return "\n".join(part for part in (first, second) if part)


def rack_unit_count(cabinet, servers):
    occupied = positions(cabinet.get("机位"))
    if occupied:
        return max(occupied)
    numbers = [server_slot_number(server) for server in servers if server_slot_number(server) > 0]
    return max(numbers) if numbers else 42


def safe_sheet_title(name, used):
    title = re.sub(r"[\[\]:*?/\\]", "-", clean_value(name) or "未指定机房").strip() or "未指定机房"
    title = title[:31]
    candidate = title
    index = 2
    while candidate in used:
        suffix = f"-{index}"
        candidate = f"{title[: 31 - len(suffix)]}{suffix}"
        index += 1
    used.add(candidate)
    return candidate


def apply_border(ws, min_row, min_col, max_row, max_col):
    for row in range(min_row, max_row + 1):
        for col in range(min_col, max_col + 1):
            cell = ws.cell(row=row, column=col)
            cell.border = BORDER


def write_detail_sheet(ws, servers):
    ws.title = DETAIL_SHEET
    ws.append(DETAIL_HEADERS)
    for cell in ws[1]:
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER
    for server in servers:
        ws.append(detail_row(server))
    for row in ws.iter_rows(min_row=2, max_row=ws.max_row, max_col=len(DETAIL_HEADERS)):
        for cell in row:
            cell.border = BORDER
            cell.alignment = Alignment(vertical="center", wrap_text=True)
    for index, width in enumerate(DETAIL_WIDTHS, start=1):
        ws.column_dimensions[get_column_letter(index)].width = width
    ws.freeze_panes = "A2"
    if ws.max_row >= 2:
        ws.auto_filter.ref = f"A1:{get_column_letter(len(DETAIL_HEADERS))}{ws.max_row}"


def write_layout_blocks(ws, cabinets, servers):
    used_rows = 1
    by_cabinet = {}
    for server in servers:
        by_cabinet.setdefault(clean_value(server.get("所属机柜")), []).append(server)

    for chunk_start in range(0, len(cabinets), CABINETS_PER_ROW):
        chunk = cabinets[chunk_start:chunk_start + CABINETS_PER_ROW]
        block_top = used_rows
        block_units = max(rack_unit_count(cabinet, by_cabinet.get(clean_value(cabinet.get("机柜")), [])) for cabinet in chunk)
        for offset, cabinet in enumerate(chunk):
            cabinet_servers = by_cabinet.get(clean_value(cabinet.get("机柜")), [])
            cabinet_units = rack_unit_count(cabinet, cabinet_servers)
            unit_col = 2 + offset * 3
            content_col = unit_col + 1
            gap_col = unit_col + 2
            ws.column_dimensions[get_column_letter(unit_col)].width = LAYOUT_UNIT_WIDTH
            ws.column_dimensions[get_column_letter(content_col)].width = LAYOUT_CONTENT_WIDTH
            ws.column_dimensions[get_column_letter(gap_col)].width = LAYOUT_GAP_WIDTH

            ws.merge_cells(
                start_row=block_top, start_column=unit_col,
                end_row=block_top + 1, end_column=content_col,
            )
            title_cell = ws.cell(row=block_top, column=unit_col, value=clean_value(cabinet.get("机柜")))
            title_cell.fill = HEADER_FILL
            title_cell.font = HEADER_FONT
            title_cell.alignment = CENTER
            apply_border(ws, block_top, unit_col, block_top + 1, content_col)

            for unit in range(cabinet_units, 0, -1):
                row = block_top + 2 + (block_units - unit)
                label = ws.cell(row=row, column=unit_col, value=f"{unit}U")
                label.font = MUTED_FONT
                label.fill = UNIT_FILL
                label.alignment = Alignment(horizontal="right", vertical="center")
                apply_border(ws, row, unit_col, row, unit_col)

            for server in cabinet_servers:
                occupied = positions(server.get("所属机位"))
                if not occupied:
                    continue
                high = min(max(occupied), cabinet_units)
                low = max(min(occupied), 1)
                start_row = block_top + 2 + (block_units - high)
                end_row = block_top + 2 + (block_units - low)
                if end_row > start_row:
                    ws.merge_cells(
                        start_row=start_row, start_column=content_col,
                        end_row=end_row, end_column=content_col,
                    )
                cell = ws.cell(row=start_row, column=content_col, value=layout_device_text(server))
                cell.alignment = TOP_LEFT
                apply_border(ws, start_row, content_col, end_row, content_col)

        used_rows = block_top + 2 + block_units + 2


def build_workbook(servers, cabinets):
    """servers/cabinets 为已按权限过滤、并补好客户名称的记录列表。"""
    output = io.BytesIO()
    wb = Workbook()
    detail = wb.active
    write_detail_sheet(detail, sort_servers(servers))

    grouped = {}
    for cabinet in cabinets:
        grouped.setdefault(clean_value(cabinet.get("机房")) or "未指定机房", []).append(cabinet)

    used_titles = {DETAIL_SHEET}
    for room_name in sorted(grouped):
        room_cabinets = sorted(grouped[room_name], key=lambda item: clean_value(item.get("机柜")))
        room_servers = [server for server in servers if (clean_value(server.get("所在机房")) or "未指定机房") == room_name]
        ws = wb.create_sheet(safe_sheet_title(room_name, used_titles))
        write_layout_blocks(ws, room_cabinets, room_servers)
        ws.sheet_view.showGridLines = False

    wb.save(output)
    wb.close()
    output.seek(0)
    return output
