#!/usr/bin/env python3
"""导出机柜落位图 xlsx（server-management-v1）。

调用后端 ``POST /api/statistics/export``，把指定机柜导成一份工作簿：
``设备明细``（14 列）+ 每个机房一张 U 位落位图 sheet。

只需标准库，能在没有 pip 的机器上直接跑：

    export SM_BASE_URL=http://10.100.22.20:18888
    export SM_TOKEN=<本人的 API Token>
    python export_racks.py --room 王港机房 --cabinet 'D1*'
    python export_racks.py --all --out /tmp/全部机柜.xlsx
    python export_racks.py --room 王港机房 --list          # 只列命中的机柜，不导出

筛选口径
--------
- ``--room`` / ``--cabinet`` 可重复；同一项内多个值取「或」，两项之间取「与」。
- 每个值默认按**包含**匹配；带 ``*`` / ``?`` 时按通配符（``*`` 任意串、``?`` 单字）；
  加 ``--regex`` 则整串按正则解释（大小写不敏感）。
- 不给任何筛选条件时等同 ``--all``，但为防止误导出很大的表，需要显式写 ``--all``。

权限
----
需要 ``view_statistics`` 能力（管理人员、机房人员）。机房人员只能导出本机房的机柜，
越权机柜会被后端静默过滤掉，因此返回的份数可能少于请求数。
"""
from __future__ import annotations

import argparse
import datetime
import ipaddress
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BASE_URL = "http://127.0.0.1:18888"


class ExportError(Exception):
    """可直接展示给使用者的错误。"""


def build_parser():
    parser = argparse.ArgumentParser(
        description="导出机柜落位图 xlsx（设备明细 + 每机房一张 U 位图）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--base-url", default=os.environ.get("SM_BASE_URL") or DEFAULT_BASE_URL,
                        help="后端地址，默认取环境变量 SM_BASE_URL，否则 %s" % DEFAULT_BASE_URL)
    parser.add_argument("--token", default=os.environ.get("SM_TOKEN", ""),
                        help="API Token，默认取环境变量 SM_TOKEN（页面左下角钥匙图标可生成）")
    parser.add_argument("--room", action="append", default=[],
                        help="机房筛选，可重复；支持 * / ? 通配符")
    parser.add_argument("--cabinet", action="append", default=[],
                        help="机柜筛选，可重复；支持 * / ? 通配符")
    parser.add_argument("--all", action="store_true", help="导出当前身份可见的全部机柜")
    parser.add_argument("--regex", action="store_true",
                        help="筛选值按正则解释（大小写不敏感），而不是通配符/包含")
    parser.add_argument("--list", action="store_true", dest="list_only",
                        help="只打印命中的机柜清单，不生成文件")
    parser.add_argument("--out", default="", help="输出文件路径，默认 机柜落位图-<时间戳>.xlsx")
    parser.add_argument("--timeout", type=float, default=60.0, help="请求超时秒数，默认 60")
    parser.add_argument("--insecure", action="store_true", help="跳过 HTTPS 证书校验（自签证书时用）")
    parser.add_argument("--use-proxy", action="store_true", dest="use_proxy",
                        help="即使目标是内网/回环地址也走环境变量里的 HTTP_PROXY（默认内网直连）")
    return parser


def is_internal_host(host):
    """回环 / 内网地址判定：这类地址走系统代理会让请求被代理端拒掉（502 / 10061）。"""
    name = str(host or "").strip("[]").lower()
    if not name:
        return False
    if name in ("localhost", "localhost.localdomain"):
        return True
    try:
        address = ipaddress.ip_address(name)
    except ValueError:
        return False
    return bool(address.is_loopback or address.is_private)


def build_opener(url, insecure=False, use_proxy=False):
    handlers = []
    host = urllib.parse.urlparse(url).hostname or ""
    if not use_proxy and is_internal_host(host):
        # 空 ProxyHandler = 直连：内网后端不该经过环境里的 HTTP_PROXY
        handlers.append(urllib.request.ProxyHandler({}))
    if insecure and url.lower().startswith("https"):
        context = ssl.create_default_context()
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        handlers.append(urllib.request.HTTPSHandler(context=context))
    return urllib.request.build_opener(*handlers) if handlers else urllib.request.build_opener()


def http_request(base_url, path, token, payload=None, timeout=60.0, insecure=False, use_proxy=False):
    url = base_url.rstrip("/") + path
    data = None
    headers = {"Accept": "application/json, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url, data=data, headers=headers,
                                     method="POST" if payload is not None else "GET")
    opener = build_opener(url, insecure=insecure, use_proxy=use_proxy)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.read(), response.headers
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        detail = ""
        try:
            detail = str(json.loads(raw.decode("utf-8")).get("error") or "")
        except Exception:
            detail = raw.decode("utf-8", "replace").strip()[:300]
        if exc.code == 401:
            raise ExportError("token 无效或已失效（%s）。请在页面左下角「获取 Token」重新生成后重试。" % path) from None
        if exc.code == 403:
            raise ExportError("当前身份没有导出权限（%s）：%s。导出需要 view_statistics——管理人员或机房人员才有。"
                              % (path, detail or "权限不足")) from None
        raise ExportError("HTTP %s（%s）：%s" % (exc.code, path, detail or "无错误详情")) from None
    except urllib.error.URLError as exc:
        raise ExportError("后端不可达：%s（%s）。检查 --base-url / SM_BASE_URL 与服务状态。"
                          % (url, exc.reason)) from None
    except OSError as exc:
        raise ExportError("请求失败：%s（%s）" % (url, exc)) from None


def load_cabinets(base_url, token, timeout, insecure, use_proxy=False):
    """从 /api/statistics 取机柜清单，返回 [(机房, 机柜), ...]（已按身份过滤）。"""
    raw, _ = http_request(base_url, "/api/statistics", token, timeout=timeout,
                          insecure=insecure, use_proxy=use_proxy)
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError:
        raise ExportError("统计接口返回的不是 JSON，确认 --base-url 指向 server-management 后端。") from None

    pairs = []
    seen = set()

    def add(room, name):
        room = str(room or "").strip() or "未指定机房"
        name = str(name or "").strip()
        if not name or (room, name) in seen:
            return
        seen.add((room, name))
        pairs.append((room, name))

    rooms = data.get("rooms") or []
    for room in rooms:
        for cabinet in room.get("cabinets") or []:
            add(room.get("name"), cabinet.get("name"))
    if not rooms:
        for cabinet in data.get("cabinets") or []:
            add(cabinet.get("room"), cabinet.get("name"))
    return pairs, data.get("summary") or {}


def make_matcher(value, use_regex):
    """把一个筛选值编译成匹配函数：正则 / 通配符 / 包含。"""
    text = str(value or "").strip()
    if not text:
        return lambda candidate: True
    if use_regex:
        try:
            pattern = re.compile(text, re.I)
        except re.error as exc:
            raise ExportError("正则表达式无效：%s（%s）" % (text, exc)) from None
        return lambda candidate: bool(pattern.search(str(candidate or "")))

    def glob_to_regex(glob_text):
        out = []
        for ch in glob_text:
            if ch == "*":
                out.append(".*")
            elif ch == "?":
                out.append(".")
            else:
                out.append(re.escape(ch))
        return re.compile("".join(out), re.I)

    if "*" in text or "?" in text:
        pattern = glob_to_regex(text)
        return lambda candidate: bool(pattern.search(str(candidate or "")))

    lowered = text.lower()
    return lambda candidate: lowered in str(candidate or "").lower()


def select_cabinets(pairs, rooms, cabinets, use_regex, export_all):
    if not export_all and not rooms and not cabinets:
        raise ExportError("请给出筛选条件（--room / --cabinet），或用 --all 导出全部可见机柜。")
    room_tests = [make_matcher(item, use_regex) for item in rooms]
    cabinet_tests = [make_matcher(item, use_regex) for item in cabinets]
    picked = []
    for room, name in pairs:
        if room_tests and not any(test(room) for test in room_tests):
            continue
        if cabinet_tests and not any(test(name) for test in cabinet_tests):
            continue
        picked.append((room, name))
    return picked


def format_listing(picked):
    lines = ["命中 %d 个机柜：" % len(picked)]
    current_room = None
    for room, name in picked:
        if room != current_room:
            lines.append("  [%s]" % room)
            current_room = room
        lines.append("    - %s" % name)
    return "\n".join(lines)


def default_output_name():
    return "机柜落位图-%s.xlsx" % datetime.datetime.now().strftime("%Y%m%d-%H%M%S")


def filename_from_headers(headers):
    disposition = headers.get("Content-Disposition") or ""
    match = re.search(r"filename\*=UTF-8''([^;]+)", disposition)
    if match:
        return urllib.parse.unquote(match.group(1))
    match = re.search(r'filename="?([^";]+)"?', disposition)
    return match.group(1) if match else ""


def main(argv=None):
    args = build_parser().parse_args(argv)
    if not args.token:
        raise ExportError("缺少 token：设置环境变量 SM_TOKEN，或使用 --token 传入（页面左下角钥匙图标可生成）。")

    pairs, summary = load_cabinets(args.base_url, args.token, args.timeout, args.insecure,
                                   use_proxy=args.use_proxy)
    picked = select_cabinets(pairs, args.room, args.cabinet, args.regex, args.all)
    if not picked:
        raise ExportError("没有机柜符合条件（当前身份可见 %d 个机柜）。用 --list 看看有哪些可导出。"
                          % len(pairs))

    if args.list_only:
        print(format_listing(picked))
        return 0

    payload = {"cabinets": [{"room": room, "name": name} for room, name in picked]}
    raw, headers = http_request(args.base_url, "/api/statistics/export", args.token,
                                payload=payload, timeout=args.timeout, insecure=args.insecure,
                                use_proxy=args.use_proxy)
    if not raw.startswith(b"PK"):
        raise ExportError("后端没有返回 xlsx（%d 字节）。确认 base-url 指向本系统并且账号有导出权限。"
                          % len(raw))

    out_path = args.out or default_output_name()
    if out_path.lower().endswith((".xlsx", ".xlsm")) is False:
        out_path += ".xlsx"
    directory = os.path.dirname(os.path.abspath(out_path))
    if directory and not os.path.isdir(directory):
        os.makedirs(directory)
    with open(out_path, "wb") as handle:
        handle.write(raw)

    server_name = filename_from_headers(headers)
    print(format_listing(picked))
    print("")
    print("已导出 %d 个机柜 → %s（%.1f KB）" % (len(picked), os.path.abspath(out_path), len(raw) / 1024.0))
    print("工作簿结构：设备明细 + 每个机房一张 U 位落位图 sheet")
    if summary:
        print("可见范围：机柜 %s 个 / 服务器 %s 台 / 客户 %s 个"
              % (summary.get("cabinet_count", "-"), summary.get("server_count", "-"),
                 summary.get("client_count", "-")))
    if server_name and server_name != os.path.basename(out_path):
        print("后端建议文件名：%s" % server_name)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ExportError as exc:
        sys.stderr.write("错误：%s\n" % exc)
        sys.exit(1)
