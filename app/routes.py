"""HTTP 路由层：全部接口，只做参数解析、权限判断和 service 调用。"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import shutil
import zipfile
from datetime import datetime
from functools import wraps
from pathlib import Path

from flask import Blueprint, Response, g, jsonify, redirect, render_template, request, send_file, session, url_for

from . import mcp_package, services, skill_docs, snapshots, storage
from .config import legacy_role_name, role_code
from .core import (
    ENTITIES,
    ROLE_ADMIN,
    ROLE_BUSINESS,
    ROLE_ROOM,
    can_mutate_entity,
    can_view_entity,
    capabilities_for,
    clean_value,
    filter_records_for_user,
    normalize_entity,
    positions,
)

logger = logging.getLogger(__name__)

bp = Blueprint("main", __name__)


def require_login(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not current_user():
            return jsonify({"error": "请先登录"}), 401
        return fn(*args, **kwargs)
    return wrapper


def require_admin(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        user = current_user()
        if not user or user["身份"] != ROLE_ADMIN:
            return jsonify({"error": "仅管理员可访问"}), 403
        return fn(*args, **kwargs)
    return wrapper


def _token_user():
    """从 Authorization: Bearer <token> 解析并校验 token 用户，未命中返回 None。"""
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return None
    token = auth[len("Bearer "):].strip()
    return storage.get_user_by_token(token) if token else None


def current_user():
    """当前请求身份，按优先级：session 用户 > Bearer token 用户。缓存到 g，避免重复校验。"""
    cached = getattr(g, "_current_user", None)
    if cached is not None:
        return cached

    user = None
    if session.get("username"):
        user_id = session.get("user_id") or session.get("username")
        configured = storage.get_users().get(user_id, {})
        user = {
            "用户id": user_id,
            "身份": session.get("role_name") or configured.get("身份") or legacy_role_name(session.get("role")),
            "业务单位": session.get("business_unit", configured.get("业务单位", "")),
            "所属机房": session.get("room", configured.get("所属机房", "")),
        }
    else:
        token_user = _token_user()
        if token_user:
            user = {
                "用户id": token_user["用户id"],
                "身份": token_user["身份"],
                "业务单位": token_user.get("业务单位", ""),
                "所属机房": token_user.get("所属机房", ""),
            }

    g._current_user = user
    return user


def forbidden(message="无权访问"):
    return jsonify(error=message), 403


def is_admin_user(user=None):
    return (user or current_user())["身份"] == ROLE_ADMIN


def apply_change(entity, operation, key, row=None, user=None, takeover=False):
    """按角色决定变更生效方式：管理员直接生效（免审批），其他角色提交待审批。返回 change_id。

    takeover：修改时是否占走目标机位（把原占用者下架进回收站）。意图随变更一起落库，
    真正执行在批准那一刻，避免审批期间意图丢失。
    """
    user = user or current_user()
    if user["身份"] == ROLE_ADMIN:
        return services.submit_and_approve_change(
            entity, operation, key, row, submitter=user["用户id"], reviewer=user["用户id"], takeover=takeover
        )
    return services.submit_change(entity, operation, key, row, submitter=user["用户id"], takeover=takeover)


def ensure_entity_view_response(entity):
    if normalize_entity(entity) not in ENTITIES:
        return jsonify(error="未知数据类型"), 404
    if not can_view_entity(entity, current_user()):
        return forbidden()
    return None


def ensure_entity_mutate_response(entity):
    if normalize_entity(entity) not in ENTITIES:
        return jsonify(error="未知数据类型"), 404
    if not can_mutate_entity(entity, current_user()):
        return forbidden()
    return None


def request_record_state(default="pending"):
    value = clean_value(request.args.get("record_state", default))
    if value not in {"official", "pending"}:
        raise ValueError("记录状态仅支持 official 或 pending")
    return value


def filling_instructions_path():
    return Path(storage.STATE["config"]["base_dir"]) / "docs" / "信息维护填写说明.md"


def static_asset_version():
    """前端资源版本号：取 style.css / app.js 的最新修改时间，避免改样式后浏览器仍用缓存。"""
    static_dir = Path(__file__).resolve().parent / "static"
    stamps = []
    for name in ("style.css", "app.js"):
        try:
            stamps.append(int((static_dir / name).stat().st_mtime))
        except OSError:
            continue
    return str(max(stamps)) if stamps else "1"


@bp.route("/")
def index():
    if not session.get("username"):
        return redirect(url_for(".login_page"))
    user = current_user()
    return render_template(
        "index.html",
        role=session["role"],
        role_name=user["身份"],
        username=session["username"],
        app_user=user,
        capabilities=capabilities_for(user),
        entities=ENTITIES,
        asset_version=static_asset_version(),
    )


@bp.get("/api/filling-instructions")
@require_login
def download_filling_instructions():
    return send_file(
        filling_instructions_path(),
        as_attachment=True,
        download_name="信息维护填写说明.md",
        mimetype="text/markdown; charset=utf-8",
    )


@bp.get("/api/skill/download")
@require_login
def download_skill():
    skill_zip_path = storage.STATE["config"].get("skill_zip_path")
    if not skill_zip_path or not Path(skill_zip_path).is_file():
        return jsonify({"error": "skill 压缩包未配置或文件不存在，请联系管理员设置 skill_zip_path"}), 404
    return send_file(
        Path(skill_zip_path),
        as_attachment=True,
        download_name="server_management_skill.zip",
        mimetype="application/zip",
    )


@bp.get("/api/mcp/version")
@require_login
def mcp_version():
    """只回报版本号，不打包。

    客户端的自更新引导器（run_server.py）每次启动先问这里：版本一致就跳过下载，
    不一致才去 /api/mcp/download 拉整包。单独一个轻端点是为了让「启动」这个高频动作
    只花一次 JSON 往返，而不是拖一个 70KB 的 zip。
    """
    root = mcp_package.mcp_dir(storage.STATE["config"])
    if not root.is_dir():
        return jsonify({"error": "MCP 服务目录不存在：%s（可用 app.ini 的 mcp_dir 指定）" % root}), 404
    try:
        version = mcp_package.package_version(root)
        files = sum(1 for _ in mcp_package.iter_files(root))
    except OSError as exc:
        logger.warning("计算 MCP 版本失败：%s", exc)
        return jsonify({"error": "计算 MCP 版本失败：%s" % exc}), 500
    return jsonify(version=version, files=files)


@bp.get("/api/mcp/download")
@require_login
def download_mcp_package():
    """实时打包 mcp_server/ 目录，永远等于当前线上代码（不做预生成，避免发旧包）。"""
    root = mcp_package.mcp_dir(storage.STATE["config"])
    if not root.is_dir():
        return jsonify({"error": "MCP 服务目录不存在：%s（可用 app.ini 的 mcp_dir 指定）" % root}), 404
    try:
        data, version = mcp_package.build_package(root)
    except (OSError, zipfile.BadZipFile) as exc:
        logger.warning("打包 MCP 失败：%s", exc)
        return jsonify({"error": "打包 MCP 失败：%s" % exc}), 500
    response = send_file(
        io.BytesIO(data),
        as_attachment=True,
        download_name="server_management_mcp.zip",
        mimetype="application/zip",
    )
    response.headers["X-MCP-Version"] = version
    return response


# ---------------------------------------------------------------- skill 文档分发
# 三个只读端点，默认**免鉴权**：只暴露文档正文与字段名，不含 token、用户列表、
# 任何业务数据。要收紧就在 app.ini 配 skill_docs_token，配了之后要求
# X-Skill-Token 头（已登录用户仍然放行，方便页面内调试）。
#
# 它们的意义是让「agent 拿到的字段永远等于当前实现」：schema 由 core 运行时组装，
# 没有任何缓存；给 ENTITIES 加一列，重启服务即可生效，MCP 与 skill 都不用改。

def skill_docs_allowed():
    expected = clean_value(storage.STATE["config"].get("skill_docs_token"))
    if not expected:
        return True
    if clean_value(request.headers.get("X-Skill-Token")) == expected:
        return True
    return bool(current_user())


@bp.get("/api/skill/manifest")
def skill_manifest():
    if not skill_docs_allowed():
        return jsonify({"error": "skill 文档需要 X-Skill-Token 或登录后访问"}), 401
    body = skill_docs.build_manifest()
    resp = jsonify(body)
    resp.headers["X-Skill-Version"] = body["version"]
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@bp.get("/api/skill/docs")
def skill_document():
    if not skill_docs_allowed():
        return jsonify({"error": "skill 文档需要 X-Skill-Token 或登录后访问"}), 401
    name = clean_value(request.args.get("name")) or skill_docs.DEFAULT_DOC
    if not skill_docs._is_safe_doc_name(name):
        return jsonify({"error": f"非法的文档名：{name}"}), 400
    content, path = skill_docs.read_doc(name)
    if content is None:
        return jsonify({
            "error": f"文档 {name} 不存在",
            "available": skill_docs.available_docs(),
        }), 404
    etag = hashlib.sha256(content).hexdigest()
    if request.if_none_match.contains(etag):
        unchanged = Response(status=304)
        unchanged.headers["ETag"] = f'"{etag}"'
        unchanged.headers["X-Skill-Version"] = skill_docs.compute_version()
        return unchanged
    resp = Response(content, mimetype="text/markdown")
    resp.headers["ETag"] = f'"{etag}"'
    resp.headers["X-Skill-Version"] = skill_docs.compute_version()
    resp.headers["X-Skill-Doc"] = path.name
    resp.headers["X-Skill-Path"] = path.relative_to(skill_docs.base_dir()).as_posix()
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@bp.get("/api/skill/schema")
def skill_schema():
    if not skill_docs_allowed():
        return jsonify({"error": "skill 文档需要 X-Skill-Token 或登录后访问"}), 401
    body = skill_docs.build_schema()
    resp = jsonify(body)
    resp.headers["X-Skill-Version"] = skill_docs.compute_version(body)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@bp.route("/login", methods=["GET", "POST"])
def login_page():
    if request.method == "GET":
        return render_template("login.html")
    users = storage.get_users()
    username = request.form.get("username", "")
    password = request.form.get("password", "")
    if username not in users or users[username]["密码"] != password:
        return render_template("login.html", error="用户名或密码错误"), 401
    session.clear()
    user = users[username]
    session.update(
        username=username,
        user_id=username,
        role=role_code(user["身份"]),
        role_name=user["身份"],
        business_unit=user.get("业务单位", ""),
        room=user.get("所属机房", ""),
    )
    return redirect(url_for(".index"))


@bp.post("/logout")
def logout():
    session.clear()
    return redirect(url_for(".login_page"))


@bp.get("/api/me")
@require_login
def me():
    user = current_user()
    return jsonify({
        "username": user["用户id"],
        "role": role_code(user["身份"]),
        "用户id": user["用户id"],
        "身份": user["身份"],
        "业务单位": user["业务单位"],
        "所属机房": user["所属机房"],
        "capabilities": capabilities_for(user),
    })


@bp.get("/api/my-token")
@require_login
def my_token():
    """返回当前登录用户自己的 API token；未配置时返回空串（前端据此提供一键生成）。"""
    user = current_user()
    configured = storage.get_users().get(user["用户id"], {}) or {}
    return jsonify({"api_token": clean_value(configured.get("api_token", ""))})


@bp.post("/api/my-token/regenerate")
@require_login
def regenerate_my_token():
    """生成 / 重置当前用户自己的 API token，旧 token 立即失效。

    只接受**页面登录态**（session）：token 本身不能用来换发新 token，
    否则一枚泄露的 token 可以把主人挤掉。
    """
    user = current_user()
    if not session.get("username"):
        return jsonify({"error": "请先登录页面再生成 token，token 不能用于自我换发"}), 403
    try:
        token = storage.generate_user_api_token(user["用户id"])
    except KeyError:
        return jsonify({"error": "当前账号不在用户配置中，请联系管理员"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"api_token": token, "message": "Token 已生成，此前的 token 已立即失效"})


@bp.get("/api/cabinet-options")
@require_login
def cabinet_options_api():
    data = services.cabinet_options(request.args.get("exclude_server"))
    user = current_user()
    if user and user["身份"] == ROLE_ROOM:
        data["rooms"] = [room for room in data["rooms"] if room["name"] == user["所属机房"]]
    return jsonify(data)


@bp.post("/api/rack-requests/auto-ip")
@require_login
def auto_ip_for_rack_request():
    user = current_user()
    if "review_rack_requests" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    room = clean_value(body.get("所在机房"))
    cabinet_name = clean_value(body.get("所属机柜"))
    request_id = clean_value(body.get("request_id"))
    if not room or not cabinet_name:
        return jsonify(error="所在机房和所属机柜不能为空"), 400
    if user["身份"] == ROLE_ROOM and room != user["所属机房"]:
        return forbidden()
    try:
        ips = services.auto_assign_ips(room, cabinet_name, request_id)
    except LookupError as exc:
        return jsonify(error=str(exc)), 409
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(ips=ips)


@bp.get("/api/<entity>")
@require_login
def list_entity(entity):
    denied = ensure_entity_view_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    try:
        record_state = request_record_state()
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(records=services.records_for_state(entity, record_state, current_user()), meta=ENTITIES[entity], record_state=record_state)


@bp.get("/api/customer-options")
@require_login
def customer_options():
    records = storage.read_records("customers")
    return jsonify(customers=[
        {"客户id": row.get("客户id", ""), "客户名称": row.get("名称", ""), "负责人": row.get("负责人", "")}
        for row in records
        if row.get("客户id")
    ])


# ==== 多值标签字段的候选池（接入行情 / 接入柜台）====
# 读：能看该实体的人都能读（维护页/审核页要渲染标签）；
# 写：只有管理人员能新建、改名、删除；其他人只能在已有标签里选。
@bp.get("/api/field-options")
@require_login
def field_options_api():
    entity = normalize_entity(request.args.get("entity") or "servers")
    denied = ensure_entity_view_response(entity)
    if denied:
        return denied
    return jsonify(services.field_options_payload(entity, include_usage=is_admin_user()))


@bp.post("/api/field-options")
@require_login
def create_field_option_api():
    if not is_admin_user():
        return forbidden("仅管理人员可以新增字段标签")
    body = request.get_json(silent=True) or {}
    try:
        value = services.create_field_option(
            body.get("entity") or "servers", clean_value(body.get("field")), body.get("value"),
            actor=current_user()["用户id"],
        )
    except (KeyError, ValueError) as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message=f"标签「{value}」已添加", value=value)


@bp.patch("/api/field-options")
@require_login
def rename_field_option_api():
    if not is_admin_user():
        return forbidden("仅管理人员可以修改字段标签")
    body = request.get_json(silent=True) or {}
    try:
        result = services.rename_field_option(
            body.get("entity") or "servers", clean_value(body.get("field")),
            body.get("value"), body.get("new_value"), actor=current_user()["用户id"],
        )
    except (KeyError, ValueError) as exc:
        return jsonify(error=str(exc)), 400
    parts = []
    if result["records"]:
        parts.append(f"{result['records']} 台服务器")
    if result["pending"]:
        parts.append(f"{result['pending']} 条待审批")
    suffix = f"已同步刷新 {'、'.join(parts)}" if parts else "没有记录引用该标签"
    return jsonify(message=f"标签已改名，{suffix}", **result)


@bp.delete("/api/field-options")
@require_login
def delete_field_option_api():
    if not is_admin_user():
        return forbidden("仅管理人员可以删除字段标签")
    body = request.get_json(silent=True) or {}
    entity = body.get("entity") or request.args.get("entity") or "servers"
    field = clean_value(body.get("field") or request.args.get("field"))
    value = body.get("value") if "value" in body else request.args.get("value")
    try:
        tag = services.delete_field_option(entity, field, value, actor=current_user()["用户id"])
    except services.FieldOptionInUse as exc:
        return jsonify(error=str(exc)), 409
    except (KeyError, ValueError) as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message=f"标签「{tag}」已删除", value=tag)


@bp.post("/api/<entity>/search")
@require_login
def search_entity(entity):
    denied = ensure_entity_view_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    try:
        record_state = request_record_state()
        body = request.get_json(silent=True) or {}
        records = services.query_records(entity, body, record_state, current_user())
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(records=records, meta=ENTITIES[entity], count=len(records), record_state=record_state)


@bp.post("/api/<entity>/export")
@require_login
def export_entity(entity):
    denied = ensure_entity_view_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    export_format = clean_value(request.args.get("format", "xlsx")).lower()
    if export_format not in ("xlsx", "csv"):
        return jsonify(error="导出格式仅支持 xlsx 或 csv"), 400
    try:
        record_state = request_record_state()
        body = request.get_json(silent=True) or {}
        records = services.query_records(entity, body, record_state, current_user())
    except ValueError as exc:
        return jsonify(error=str(exc)), 400

    meta = ENTITIES[entity]
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    if export_format == "csv":
        return send_file(
            storage.records_to_csv(meta, records, include_pending_status=True),
            as_attachment=True,
            download_name=f"{meta['label']}-检索结果-{timestamp}.csv",
            mimetype="text/csv; charset=utf-8",
        )
    return send_file(
        storage.records_to_xlsx(meta, records, include_pending_status=True),
        as_attachment=True,
        download_name=f"{meta['label']}-检索结果-{timestamp}.xlsx",
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@bp.get("/api/<entity>/template")
@require_login
def download_template(entity):
    denied = ensure_entity_view_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    meta = ENTITIES[entity]
    template_format = clean_value(request.args.get("format", "xlsx")).lower()
    if template_format not in ("xlsx", "csv"):
        return jsonify(error="模板格式仅支持 xlsx 或 csv"), 400
    if template_format == "csv":
        return send_file(
            storage.records_to_csv(meta, []),
            as_attachment=True,
            download_name=f"{meta['label']}模板.csv",
            mimetype="text/csv; charset=utf-8",
        )
    return send_file(
        storage.records_to_xlsx(meta, []),
        as_attachment=True,
        download_name=meta["filename"],
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@bp.post("/api/<entity>/add")
@require_login
def add_entity(entity):
    denied = ensure_entity_mutate_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    current = storage.read_records(entity)
    body = dict(request.get_json(silent=True) or {})
    # takeover：新增时也允许占走已被占用的机位（原占用者整台下架进回收站）。
    # 意图必须显式传，默认仍按机位冲突拦截——这是会让别人机器下线的操作。
    takeover = bool(body.pop("takeover", False)) and entity == "servers"
    if entity == "servers" and not takeover:
        # 序列号已在表里又没开占用：这条主键重复是最常见的误操作，单独给可执行的提示
        serial = clean_value(body.get("序列号"))
        duplicate = next((item for item in current if clean_value(item.get("序列号")) == serial), None) if serial else None
        if duplicate:
            location = " / ".join(
                clean_value(duplicate.get(field)) for field in ("所在机房", "所属机柜", "所属机位")
            )
            return jsonify(error=(
                f"序列号 {serial} 已存在于 {location}：要用同一序列号替换它，"
                "请开启占用模式并点选该机位；只想改信息请用「修改」"
            )), 400
    # 同序列号 + 占用 = 原地覆盖那条记录：校验时先把它从「已有记录」里剔除，否则主键重复先报错
    checked = services.records_for_takeover_validation(current, body, takeover)
    row, errors = services.validate_record(entity, body, checked, allow_occupied_slots=takeover)
    if errors:
        return jsonify(error="；".join(errors)), 400
    from .core import record_key

    user = current_user()
    replacement = services.takeover_replacement(current, row) if takeover else None
    displaced = services.takeover_victims(checked, row) if takeover else []
    change_id = apply_change(entity, "新增", record_key(ENTITIES[entity], row), row, user, takeover=takeover)
    message = "已保存并直接生效" if is_admin_user(user) else "已提交新增申请"
    if displaced:
        titles = "、".join(clean_value(item.get("序列号")) for item in displaced)
        message += (
            f"；机位原有服务器 {titles} 已下架到回收站" if is_admin_user(user)
            else f"；审批通过后机位原有服务器 {titles} 将被下架到回收站"
        )
    if replacement is not None:
        serial = clean_value(replacement.get("序列号"))
        message += (
            f"；同序列号 {serial} 已原地覆盖原记录（不进回收站）" if is_admin_user(user)
            else f"；审批通过后将原地覆盖同序列号 {serial} 的记录（不进回收站）"
        )
    return jsonify(message=message, change_id=change_id)


def _import_rows(entity, headers, values_rows, mode, source_label="导入数据"):
    """导入的核心：校验 → 合并 → 落库。被文件 /import 与 JSON /import-json 共用。

    headers: 表头列表；values_rows: 数据行（二维，每行与 headers 等长）。
    source_label 只用于错误提示。返回 (响应, 状态码) 供路由直接返回。
    """
    from .core import normalize_row, record_key

    meta = ENTITIES[entity]
    missing = [h for h in meta["headers"] if h not in headers]
    if missing:
        return jsonify(error="缺少列：" + "、".join(missing)), 400
    existing = storage.read_records(entity)
    existing_keys = {record_key(meta, x) for x in existing}
    existing_by_key = {record_key(meta, x): x for x in existing}
    accepted, row_errors = [], []
    file_seen = set()
    for line_no, values_row in enumerate(values_rows, 2):
        raw = {h: v for h, v in zip(headers, values_row)}
        if not any(clean_value(v) for v in raw.values()):
            continue
        provisional = normalize_row(entity, raw)
        provisional_key = record_key(meta, provisional)
        is_update = provisional_key in existing_keys
        row, errors = services.validate_record(entity, raw, None, provisional_key if is_update and entity == "servers" else None)
        if mode == "merge" and is_update:
            old = existing_by_key.get(provisional_key, {})
            # 仅当上传文件该字段提供了非空值时才覆盖，空值列保留旧值；
            # 「客户名称」由 validate_record 按客户id派生，始终保留派生结果，不覆盖为旧值
            for field in meta["headers"]:
                if not clean_value(raw.get(field)) and field != "客户名称":
                    row[field] = old.get(field, "")
        key = record_key(meta, row)
        if key in file_seen:
            errors.append(f"主键 {key} 文件内重复")
        elif key in existing_keys:
            pending = services.pending_mutation_for_record(entity, key)
            if pending:
                errors.append(f"记录 {key} 已有待审批{pending['operation']}申请，请切换到待审批状态处理")
        if errors:
            row_errors.append({"row": line_no, "errors": errors})
        else:
            accepted.append((key, "修改" if key in existing_keys else "新增", row))
            file_seen.add(key)
    if row_errors:
        return jsonify(error="导入校验失败", details=row_errors), 400
    user = current_user()
    ids = [apply_change(entity, operation, key, row, user) for key, operation, row in accepted]
    add_count = sum(1 for _, operation, _ in accepted if operation == "新增")
    update_count = sum(1 for _, operation, _ in accepted if operation == "修改")
    direct = is_admin_user(user)
    parts = []
    if add_count:
        parts.append(f"{add_count} 条新增" if direct else f"{add_count} 条新增申请")
    if update_count:
        parts.append(f"{update_count} 条修改" if direct else f"{update_count} 条修改申请")
    message = ("已导入并直接生效：" if direct else "已提交 ") + "，".join(parts)
    if not accepted:
        message = "没有可导入的数据（所有行均为空或已跳过）"
    return jsonify(message=message, change_ids=ids, imported=len(accepted), added=add_count, updated=update_count), 200


@bp.post("/api/<entity>/import")
@require_login
def import_entity(entity):
    denied = ensure_entity_mutate_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    meta = ENTITIES[entity]
    uploaded = request.files.get("file")
    # 覆盖模式：full=全量覆盖（默认，未提供列置空）；merge=增量覆盖（未提供列保留旧值）
    mode = clean_value(request.form.get("mode") or request.args.get("mode") or "full")
    if mode not in ("full", "merge"):
        return jsonify(error="覆盖模式仅支持 full 或 merge"), 400
    try:
        source_label, values = storage.uploaded_table_rows(uploaded, meta) if uploaded else (None, None)
    except UnicodeDecodeError:
        return jsonify(error="CSV 文件必须使用 UTF-8 编码"), 400
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    if values is None:
        return jsonify(error="请选择 .xlsx 或 .csv 文件"), 400
    if not values:
        return jsonify(error=f"{source_label} 没有数据"), 400
    headers = [clean_value(x) for x in values[0]]
    return _import_rows(entity, headers, values[1:], mode, source_label)


@bp.post("/api/<entity>/import-json")
@require_login
def import_entity_json(entity):
    """JSON 数组导入：给「解析文件→转 JSON→上传」的 MCP/agent 链路用，无需 multipart。

    body = {"rows": [{"字段名": 值}, ...], "mode": "full"|"merge"}。
    校验、覆盖模式、审批流与文件 /import 完全一致（共用 _import_rows）。
    rows 的键按实体表头精确匹配（忽略首尾空格），未提供的列留空。
    """
    denied = ensure_entity_mutate_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    meta = ENTITIES[entity]
    body = request.get_json(silent=True) or {}
    rows = body.get("rows")
    mode = clean_value(body.get("mode") or "full")
    if mode not in ("full", "merge"):
        return jsonify(error="覆盖模式仅支持 full 或 merge"), 400
    if not isinstance(rows, list):
        return jsonify(error="rows 必须是数组：[{字段名: 值}, ...]"), 400
    MAX_IMPORT_JSON_ROWS = 2000
    if len(rows) > MAX_IMPORT_JSON_ROWS:
        return jsonify(error=f"单次最多导入 {MAX_IMPORT_JSON_ROWS} 行，请分批"), 400
    headers = list(meta["headers"])
    canonical = {clean_value(h): h for h in headers}
    aligned = []
    for item in rows:
        if not isinstance(item, dict):
            return jsonify(error="rows 的每一项必须是对象：{字段名: 值}"), 400
        raw = {canonical.get(clean_value(k), clean_value(k)): v for k, v in item.items()}
        aligned.append([raw.get(h, "") for h in headers])
    return _import_rows(entity, headers, aligned, mode, "JSON 数据")


@bp.post("/api/<entity>/update")
@require_login
def update_entity(entity):
    denied = ensure_entity_mutate_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    from .core import normalize_row, record_key

    body = request.get_json(silent=True) or {}
    old = normalize_row(entity, body.get("old") or {})
    records = storage.read_records(entity)
    old_key = record_key(ENTITIES[entity], old)
    # takeover：显式要求占走目标机位（原占用者整台下架进回收站），默认仍按占用冲突拦截
    takeover = bool(body.get("takeover")) and entity == "servers"
    new, errors = services.validate_record(
        entity, body.get("new") or {}, None,
        old_key if entity == "servers" else None,
        allow_occupied_slots=takeover,
    )
    current = next((x for x in records if record_key(ENTITIES[entity], x) == old_key), None)
    if not current:
        return jsonify(error="原记录不存在或已变化，请刷新后重试"), 409
    new_key = record_key(ENTITIES[entity], new)
    if new_key != old_key and entity != "customers":
        errors.append("不允许修改主键字段")
    if entity == "customers" and services.duplicate_key_exists(ENTITIES[entity], records, new_key, old_key):
        errors.append(f"主键 {new_key} 已存在")
    if errors:
        return jsonify(error="；".join(errors)), 400
    pending = services.pending_mutation_for_record(entity, old_key)
    if pending:
        return jsonify(error=f"记录 {old_key} 已有待审批{pending['operation']}申请，请切换到待审批状态处理"), 409
    user = current_user()
    displaced = services.takeover_victims(records, new, exclude_key=old_key) if takeover else []
    change_id = apply_change(entity, "修改", old_key, new, user, takeover=takeover)
    message = "已保存并直接生效" if is_admin_user(user) else "已提交修改申请"
    if displaced:
        titles = "、".join(clean_value(item.get("序列号")) for item in displaced)
        message += (
            f"；机位原有服务器 {titles} 已下架到回收站" if is_admin_user(user)
            else f"；审批通过后机位原有服务器 {titles} 将被下架到回收站"
        )
    return jsonify(message=message, change_id=change_id)


@bp.post("/api/servers/swap-slot")
@require_login
def swap_server_slot():
    """机位交换：我方服务器迁往目标机位，目标机位上的占用者（含在途载体）迁往我方原机位。"""
    denied = ensure_entity_mutate_response("servers")
    if denied:
        return denied
    from .core import normalize_row, record_key

    body = request.get_json(silent=True) or {}
    meta = ENTITIES["servers"]
    old = normalize_row("servers", body.get("old") or {})
    old_key = record_key(meta, old)
    records = storage.read_records("servers")
    current = next((x for x in records if record_key(meta, x) == old_key), None)
    if not current:
        return jsonify(error="原记录不存在或已变化，请刷新后重试"), 409
    ref = body.get("target") or {}
    room = clean_value(ref.get("room"))
    cabinet_name = clean_value(ref.get("cabinet"))
    slot = clean_value(ref.get("slot"))
    errors = []
    if not room or not cabinet_name or not slot:
        errors.append("缺少交换目标机位")
    target = None
    if not errors:
        target = services.slot_swap_target(room, cabinet_name, slot, exclude_server=old_key)
        if not target:
            errors.append("目标机位当前未被占用，无法交换")
    new = None
    if not errors:
        # 机位范围以「对方占用者的完整机位范围」为准：对方可能占用多行，需整段对调
        candidate = dict(body.get("new") or {})
        candidate["所在机房"] = clean_value(target.get("room"))
        candidate["所属机柜"] = clean_value(target.get("cabinet"))
        candidate["所属机位"] = clean_value(target.get("slots") or target.get("slot"))
        if (candidate["所在机房"], candidate["所属机柜"], candidate["所属机位"]) == (
            current["所在机房"], current["所属机柜"], current["所属机位"],
        ):
            errors.append("交换目标与当前机位相同")
        else:
            new, errors = services.validate_record("servers", candidate, None, old_key, allow_occupied_slots=True)
    if errors:
        return jsonify(error="；".join(errors)), 400
    for key in sorted({old_key, target["key"]}):
        pending = services.pending_mutation_for_record("servers", key)
        if pending and clean_value(target.get("change_id")) != pending["id"]:
            return jsonify(error=f"服务器 {key} 已有待审批{pending['operation']}申请，请先处理"), 409
        if services.pending_swap_for_record("servers", key):
            return jsonify(error=f"服务器 {key} 已在其他机位交换申请中"), 409
    user = current_user()
    if is_admin_user(user):
        change_id = services.submit_and_approve_slot_swap(
            new, current, target, submitter=user["用户id"], reviewer=user["用户id"]
        )
        return jsonify(message="机位已交换并直接生效", change_id=change_id)
    change_id = services.submit_slot_swap(new, current, target, submitter=user["用户id"])
    return jsonify(message="已提交机位交换申请", change_id=change_id)


@bp.post("/api/<entity>/delete")
@require_login
def delete_entity(entity):
    denied = ensure_entity_mutate_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    from .core import normalize_row, record_key

    target = normalize_row(entity, request.get_json(silent=True) or {})
    key = record_key(ENTITIES[entity], target)
    current = next((x for x in storage.read_records(entity) if record_key(ENTITIES[entity], x) == key), None)
    if not current:
        return jsonify(error="记录不存在或已变化，请刷新后重试"), 409
    pending = services.pending_mutation_for_record(entity, key)
    if pending:
        return jsonify(error=f"记录 {key} 已有待审批{pending['operation']}申请，请切换到待审批状态处理"), 409
    user = current_user()
    change_id = apply_change(entity, "删除", key, None, user)
    message = "已删除并直接生效" if is_admin_user(user) else "已提交删除申请"
    return jsonify(message=message, change_id=change_id)


@bp.post("/api/<entity>/delete-batch")
@require_login
def delete_entity_batch(entity):
    denied = ensure_entity_mutate_response(entity)
    if denied:
        return denied
    entity = normalize_entity(entity)
    from .core import normalize_row, record_key

    body = request.get_json(silent=True) or {}
    targets = body.get("records") or []
    if not isinstance(targets, list) or not targets:
        return jsonify(error="请选择要删除的记录"), 400
    meta = ENTITIES[entity]
    records = storage.read_records(entity)
    by_key = {record_key(meta, item): item for item in records}
    seen = set()
    change_ids = []
    errors = []
    user = current_user()
    direct = is_admin_user(user)
    for index, target in enumerate(targets, 1):
        key = record_key(meta, normalize_row(entity, target or {}))
        if not key:
            errors.append({"index": index, "error": "记录主键不能为空"})
            continue
        if key in seen:
            errors.append({"index": index, "record_key": key, "error": "重复选择"})
            continue
        seen.add(key)
        if key not in by_key:
            errors.append({"index": index, "record_key": key, "error": "记录不存在或已变化，请刷新后重试"})
            continue
        pending = services.pending_mutation_for_record(entity, key)
        if pending:
            errors.append({"index": index, "record_key": key, "error": f"记录已有待审批{pending['operation']}申请，请切换到待审批状态处理"})
            continue
        change_ids.append(apply_change(entity, "删除", key, None, user))
    if errors:
        action = "部分记录无法直接删除" if direct else "部分记录无法提交删除申请"
        return jsonify(error=action, details=errors, change_ids=change_ids, submitted=len(change_ids)), 409
    message = f"已删除并直接生效：{len(change_ids)} 条" if direct else f"已提交 {len(change_ids)} 条删除申请"
    return jsonify(message=message, change_ids=change_ids, submitted=len(change_ids))


@bp.get("/api/changes")
@require_login
def changes():
    from .core import can_review_operation_change

    status = request.args.get("status", "pending")
    user = current_user()
    if "review_operations" not in capabilities_for(user):
        return jsonify(error="无权限访问操作审核"), 403
    with storage.db() as conn:
        rows = conn.execute("SELECT * FROM changes WHERE status=? ORDER BY submitted_at,id", (status,)).fetchall()
    result = []
    for row in rows:
        item = dict(row)
        item["new_data"] = json.loads(item["new_data"]) if item["new_data"] else None
        item["current_data"] = services.find_record(item["entity"], item["record_key"])
        item["entity_label"] = ENTITIES[item["entity"]]["label"] if item["entity"] in ENTITIES else ""
        item["meta"] = ENTITIES[item["entity"]]
        visible = can_review_operation_change(item, user)
        if user["身份"] == ROLE_BUSINESS:
            visible = item["submitter"] == user["用户id"]
        if visible:
            result.append(item)
    return jsonify(changes=result)


@bp.post("/api/changes/<change_id>/update-pending")
@require_login
def update_pending_change(change_id):
    body = request.get_json(silent=True) or {}
    with storage.LOCK, storage.db() as conn:
        change = conn.execute("SELECT * FROM changes WHERE id=?", (change_id,)).fetchone()
        if not change or change["status"] != "pending":
            return jsonify(error="申请不存在或已审核"), 404
        if not services.can_manage_pending_change(change, current_user()):
            return jsonify(error="只能修改自己提交的待审批申请"), 403
        try:
            key, new_data = services.validate_pending_change_update(change, body.get("new_data") or {})
        except ValueError as exc:
            return jsonify(error=str(exc)), 400
        conn.execute(
            "UPDATE changes SET record_key=?,new_data=? WHERE id=?",
            (key, json.dumps(new_data, ensure_ascii=False), change_id),
        )
        storage.sync_pending_excel(conn)
    return jsonify(message="已更新待审批申请", change_id=change_id, record_key=key, new_data=new_data)


@bp.post("/api/changes/<change_id>/withdraw")
@require_login
def withdraw_pending_change(change_id):
    with storage.LOCK, storage.db() as conn:
        change = conn.execute("SELECT * FROM changes WHERE id=?", (change_id,)).fetchone()
        if not change or change["status"] != "pending":
            return jsonify(error="申请不存在或已审核"), 404
        if not services.can_manage_pending_change(change, current_user()):
            return jsonify(error="只能撤回自己提交的待审批申请"), 403
        conn.execute("DELETE FROM changes WHERE id=?", (change_id,))
        storage.sync_pending_excel(conn)
    return jsonify(message="已撤回待审批申请", change_id=change_id)


@bp.post("/api/changes/<change_id>/review")
@require_login
def review_change(change_id):
    from .core import can_review_operation_change

    body = request.get_json(silent=True) or {}
    action = body.get("action")
    logger.info(
        "review request change_id=%s action=%s reviewer=%s has_new_data=%s",
        change_id,
        action,
        session.get("username"),
        "new_data" in body,
    )
    if action not in ("approve", "reject"):
        logger.warning("review rejected invalid action change_id=%s action=%s", change_id, action)
        return jsonify(error="审核动作无效"), 400
    with storage.LOCK, storage.db() as conn:
        change = conn.execute("SELECT * FROM changes WHERE id=?", (change_id,)).fetchone()
        if not change or change["status"] != "pending":
            logger.warning("review change not pending change_id=%s found=%s", change_id, bool(change))
            return jsonify(error="申请不存在或已审核"), 404
        if not can_review_operation_change(change, current_user()):
            return forbidden()
        logger.info(
            "review loaded change_id=%s entity=%s operation=%s record_key=%s submitter=%s submitted_at=%s",
            change["id"],
            change["entity"],
            change["operation"],
            change["record_key"],
            change["submitter"],
            change["submitted_at"],
        )
        try:
            message = services.apply_review_action(conn, change, body, reviewer=current_user()["用户id"])
            storage.prune_audit_records(conn)
            storage.sync_pending_excel(conn)
            logger.info("review completed change_id=%s action=%s message=%s", change_id, action, message)
        except ValueError as exc:
            message = str(exc)
            code = 400 if "不允许修改主键" in message or "缺少审批后数据" in message else 409
            logger.warning("review validation failed change_id=%s status_code=%s error=%s", change_id, code, message)
            return jsonify(error=message), code
        except Exception:
            logger.exception("review unexpected error change_id=%s action=%s", change_id, action)
            raise
    return jsonify(message=message)


@bp.post("/api/changes/review-batch")
@require_login
def review_changes_batch():
    import uuid as uuid_module

    from .core import can_review_operation_change

    body = request.get_json(silent=True) or {}
    action = body.get("action")
    ids = body.get("ids") or []
    if action not in ("approve", "reject"):
        return jsonify(error="审核动作无效"), 400
    if not isinstance(ids, list) or not ids:
        return jsonify(error="请选择要审核的申请"), 400
    if action == "reject" and not clean_value(body.get("reason")):
        return jsonify(error="请输入驳回原因"), 400
    new_data_map = body.get("new_data") or {}
    if not isinstance(new_data_map, dict):
        return jsonify(error="审批后数据格式无效"), 400
    reviewed = []
    with storage.LOCK, storage.db() as conn:
        try:
            changes = []
            for change_id in ids:
                change = conn.execute("SELECT rowid,* FROM changes WHERE id=?", (change_id,)).fetchone()
                if not change or change["status"] != "pending":
                    raise ValueError(f"申请 {change_id} 不存在或已审核")
                if not can_review_operation_change(change, current_user()):
                    return forbidden()
                changes.append(change)
            changes.sort(key=lambda item: (item["submitted_at"], item["rowid"]))
            batch_version_code = None
            reviewer = current_user()["用户id"]
            if action == "approve":
                batch_version_code = storage.create_version_record(
                    conn,
                    f"batch:{uuid_module.uuid4().hex[:12]}",
                    "batch",
                    "批量通过",
                    f"{len(changes)} 条申请",
                    reviewer,
                )
            for change in changes:
                item_body = {"action": action, "reason": body.get("reason", "")}
                if action == "approve" and change["id"] in new_data_map:
                    item_body["new_data"] = new_data_map[change["id"]]
                message = services.apply_review_action(conn, change, item_body, reviewer=reviewer, version_code=batch_version_code)
                reviewed.append({"id": change["id"], "message": message})
            storage.prune_audit_records(conn)
            storage.sync_pending_excel(conn)
        except ValueError as exc:
            conn.rollback()
            storage.sync_pending_excel(conn)
            message = str(exc)
            code = 400 if "不允许修改主键" in message or "缺少审批后数据" in message or "格式无效" in message else 409
            return jsonify(error=message, reviewed=reviewed), code
    action_label = "通过" if action == "approve" else "驳回"
    return jsonify(message=f"已{action_label} {len(reviewed)} 条申请", reviewed=len(reviewed), results=reviewed)


@bp.get("/api/versions")
@require_admin
def versions():
    with storage.db() as conn:
        rows = conn.execute("SELECT * FROM versions ORDER BY id DESC").fetchall()
    result = []
    for row in rows:
        item = dict(row)
        item["entity_label"] = ENTITIES[item["entity"]]["label"] if item["entity"] in ENTITIES else "批量审核"
        item.pop("snapshot_dir", None)
        result.append(item)
    return jsonify(versions=result)


@bp.get("/api/versions/<int:version_id>/<entity>/download")
@require_admin
def download_version(version_id, entity):
    entity = normalize_entity(entity)
    if entity not in ENTITIES:
        return jsonify(error="未知数据类型"), 404
    with storage.db() as conn:
        version = conn.execute("SELECT * FROM versions WHERE id=?", (version_id,)).fetchone()
    if not version:
        return jsonify(error="版本不存在"), 404
    filename = ENTITIES[entity]["filename"]
    path = Path(version["snapshot_dir"]) / filename
    if not path.exists():
        return jsonify(error="版本文件不存在"), 404
    return send_file(path, as_attachment=True, download_name=f"{version['version_code']}_{filename}")


@bp.route("/api/settings", methods=["GET", "PUT"])
@require_login
def settings_api():
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    if request.method == "GET":
        return jsonify(settings=storage.read_settings())
    body = request.get_json(silent=True) or {}
    try:
        notification_settings = storage.validate_notification_settings(body)
        snapshot_dir = clean_value(body.get("snapshot_dir", ""))
        if snapshot_dir:
            # 先建一次目录，填错路径（不存在又建不出来 / 是文件）当场返回 400，
            # 不要等到半夜 cron 或恢复时才发现
            storage.ensure_snapshot_root(storage.resolve_config_path(snapshot_dir))
        settings = storage.write_settings({
            "backup_keep_count": int(body.get("backup_keep_count", 0)),
            "backup_command": body.get("backup_command", ""),
            "audit_keep_count": int(body.get("audit_keep_count", 0)),
            # 快照根目录：留空 = data/backups；相对路径按 base_dir 解析
            "snapshot_dir": snapshot_dir,
            **({"auto_backup_keep": int(body["auto_backup_keep"])} if "auto_backup_keep" in body else {}),
            **notification_settings,
        })
    except (TypeError, ValueError) as exc:
        return jsonify(error=f"设置格式无效：{exc}"), 400
    return jsonify(message="设置已保存", settings=settings)


@bp.post("/api/backups/run")
@require_login
def run_backup_api():
    import subprocess

    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    try:
        target = storage.create_backup("manual")
    except subprocess.CalledProcessError as exc:
        return jsonify(error=f"备份命令执行失败：{exc}"), 500
    return jsonify(message="备份已完成", backup=target.name)


# ---------------------------------------------------------------- 写前自动备份
# 集成方（MCP 客户端等）在写请求上带 X-SM-Auto-Backup: 1，声明「改之前先留一份退路」。
# 服务端在分发前把三张正式表 + app.db 快照到 <snapshot_dir>/auto/B*，名字回写到响应头，
# 调用方就能告诉使用者「要撤回的话恢复到哪一份」。
# 内容与上次自动备份完全一致时跳过：校验失败的无效请求不该在 auto/ 里堆一模一样的包。

AUTO_BACKUP_HEADER = "X-SM-Auto-Backup"
AUTO_BACKUP_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
# 这些端点不需要（或不应该）触发自动备份
AUTO_BACKUP_SKIP_PREFIXES = (
    "/api/snapshots",       # 快照管理本身；恢复自己会生成 pre-restore 快照
    "/api/backups/run",     # 备份本身
    "/api/my-token",        # 只改 users.json 里的 token，不算台账数据
)


def _auto_backup_wanted():
    if request.method not in AUTO_BACKUP_METHODS:
        return False
    flag = clean_value(request.headers.get(AUTO_BACKUP_HEADER)).lower()
    if flag not in ("1", "true", "yes", "on"):
        return False
    path = request.path
    if not path.startswith("/api/"):
        return False
    return not any(path.startswith(prefix) for prefix in AUTO_BACKUP_SKIP_PREFIXES)


@bp.before_request
def auto_backup_before_write():
    """写前自动备份。备份失败就中止本次写入——没有退路的写入不做。"""
    if not _auto_backup_wanted():
        return None
    try:
        with storage.LOCK:
            target = storage.create_backup_if_changed("pre-write")
    except (OSError, ValueError, RuntimeError) as exc:
        logger.warning("auto backup before write failed path=%s error=%s", request.path, exc)
        return jsonify(
            error=f"写前自动备份失败，已中止本次操作（{exc}）。"
                  "请检查设置里的快照目录是否可写，或去掉请求头 X-SM-Auto-Backup 后重试。"
        ), 500
    if target is not None:
        g.auto_backup_name = target.name
        logger.info("auto backup before write name=%s path=%s", target.name, request.path)
    return None


@bp.after_request
def expose_auto_backup_name(response):
    name = g.get("auto_backup_name", "")
    if not name:
        return response
    if response.status_code >= 400:
        # 请求没成功、数据也一个字节没动（指纹与备份后一致）——这份备份不含任何信息，
        # 留着只会在 auto/ 里堆一串同样的包，直接删掉且不对外声明。
        try:
            unchanged = storage.official_fingerprint() == clean_value(
                storage.read_settings().get("auto_backup_hash")
            )
        except (OSError, ValueError):
            unchanged = False
        if unchanged:
            shutil.rmtree(storage.auto_backup_dir() / name, ignore_errors=True)
            logger.info("auto backup discarded (request failed, data unchanged) name=%s", name)
            return response
    response.headers[AUTO_BACKUP_HEADER] = name
    return response


# ---------------------------------------------------------------- 快照（备份）扫描、恢复与删除
# 快照根目录由设置 snapshot_dir 决定（默认 data/backups）；人工备份写在 manual/，
# 写前自动备份写在 auto/。恢复只覆盖三张正式表的 xlsx；app.db 可选按表覆盖；
# users.json 永不恢复（见 snapshots.py）。

@bp.get("/api/snapshots")
@require_login
def snapshots_api():
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    payload = snapshots.scan()
    settings = storage.read_settings()
    return jsonify(
        root=payload["root"],
        exists=payload["exists"],
        scan_error=payload["error"],
        items=payload["items"],
        manual_dir=str(storage.manual_backup_dir()),
        auto_dir=str(storage.auto_backup_dir()),
        last_backup_at=settings.get("last_backup_at", ""),
        last_restore_at=settings.get("last_restore_at", ""),
        auto_backup_keep=settings.get("auto_backup_keep", 0),
    )


@bp.post("/api/snapshots/preview")
@require_login
def snapshot_preview_api():
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    try:
        with storage.LOCK:
            return jsonify(snapshot=snapshots.preview(body.get("snapshot")))
    except snapshots.SnapshotError as exc:
        return jsonify(error=str(exc)), 400


@bp.post("/api/snapshots/restore")
@require_login
def snapshot_restore_api():
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    if clean_value(body.get("confirm")) != "RESTORE":
        return jsonify(error="请先确认：恢复会用快照内容覆盖当前正式表"), 400
    try:
        with storage.LOCK:
            result = snapshots.restore(
                body.get("snapshot"),
                actor=user["用户id"],
                include_db=body.get("include_db", True) is not False,
                drop_pending=body.get("drop_pending", True) is not False,
            )
    except snapshots.SnapshotError as exc:
        return jsonify(error=str(exc)), 400
    message = f"已恢复到快照 {result['snapshot']}；恢复前状态已备份为 {result['backup_before_restore']}"
    return jsonify(message=message, **result)


@bp.delete("/api/snapshots")
@require_login
def snapshot_delete_api():
    """删除备份包 / 备份目录。只接受 /api/snapshots 扫描出来的名字。"""
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    name = clean_value(body.get("snapshot") or request.args.get("snapshot"))
    try:
        with storage.LOCK:
            result = snapshots.delete_snapshot(name)
    except snapshots.SnapshotError as exc:
        return jsonify(error=str(exc)), 400
    logger.info("snapshot deleted name=%s actor=%s", result["snapshot"], user["用户id"])
    return jsonify(
        message=f"已删除 {result['snapshot']}，剩余 {result['remaining']} 份备份",
        **result,
    )


@bp.post("/api/flow-state/reset")
@require_login
def reset_flow_state_api():
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    summary = storage.reset_flow_state()
    return jsonify(message="流程状态已重置", summary=summary)


def _system_users_payload(users):
    """用户配置对外表示：不下发 api_token。

    token 属于凭据，只能由本人在「🔑 获取 Token」入口查看/生成，
    管理员编辑用户表既看不到也改不了别人的 token。
    """
    return [{key: value for key, value in dict(user).items() if key != "api_token"} for user in users]


@bp.route("/api/system-users", methods=["GET", "PUT"])
@require_login
def system_users_api():
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    if request.method == "GET":
        return jsonify(users=_system_users_payload(storage.system_users_list()))
    body = request.get_json(silent=True) or {}
    try:
        users = storage.save_system_users(body.get("users"))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message="用户配置已保存", users=_system_users_payload(users))


@bp.route("/api/rack-requests", methods=["GET", "POST"])
@require_login
def rack_requests_api():
    from .core import (
        can_manage_rack_request,
        can_review_rack_request,
        rack_request_visible,
        submitted_rack_request_visible,
    )

    user = current_user()
    if request.method == "GET":
        status = request.args.get("status", "pending")
        scope = request.args.get("scope", "review")
        stage = clean_value(request.args.get("stage"))
        with storage.db() as conn:
            if stage:
                rows = conn.execute("SELECT * FROM rack_requests WHERE status=? AND stage=? ORDER BY submitted_at,rowid", (status, stage)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM rack_requests WHERE status=? ORDER BY submitted_at,rowid", (status,)).fetchall()
        if scope == "submitted":
            visible = submitted_rack_request_visible
        else:
            visible = rack_request_visible
        visible_rows = [row for row in rows if visible(row, user)]
        # 变更/下架要带出现行服务器记录（机柜/机位/IP），一次读表复用给所有请求
        servers = storage.read_records("servers") if any(
            row["request_type"] in {"变更", "下架"} for row in visible_rows
        ) else []
        return jsonify(requests=[services.rack_request_to_json(row, servers=servers) for row in visible_rows])
    if "submit_rack_request" not in capabilities_for(user):
        return forbidden()
    data = services.normalize_rack_request(request.get_json(silent=True) or {})
    errors = services.validate_rack_request(data)
    if errors:
        return jsonify(error="；".join(errors)), 400
    with storage.LOCK, storage.db() as conn:
        duplicate = services.pending_rack_request_duplicate(conn, data["序列号"])
        if duplicate:
            return jsonify(error=f"序列号 {data['序列号']} 已有待审核上下架请求"), 409
        request_id = services.insert_rack_request(conn, data, user)
    return jsonify(message="上下架请求已提交", request_id=request_id)


@bp.post("/api/rack-requests/export")
@require_login
def export_rack_requests():
    """上下架请求导出：支持按选中条目（ids）导出，缺省导出当前筛选下可见的全部。"""
    from .core import (
        RACK_REQUEST_EXPORT_HEADERS,
        rack_request_visible,
        submitted_rack_request_visible,
    )

    user = current_user()
    if "review_rack_requests" not in capabilities_for(user) and "submit_rack_request" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    ids = body.get("ids")
    ids = [clean_value(item) for item in ids if clean_value(item)] if isinstance(ids, list) else []
    status = clean_value(body.get("status") or request.args.get("status") or "pending")
    scope = clean_value(body.get("scope") or request.args.get("scope") or "review")
    stage = clean_value(body.get("stage") or request.args.get("stage"))

    with storage.db() as conn:
        if status:
            rows = conn.execute("SELECT * FROM rack_requests WHERE status=? ORDER BY submitted_at,rowid", (status,)).fetchall()
        else:
            rows = conn.execute("SELECT * FROM rack_requests ORDER BY submitted_at,rowid").fetchall()
    visible = submitted_rack_request_visible if scope == "submitted" else rack_request_visible
    rows = [row for row in rows if visible(row, user)]
    if stage:
        rows = [row for row in rows if (row["stage"] if "stage" in row.keys() else "") == stage]
    if ids:
        wanted = set(ids)
        rows = [row for row in rows if row["id"] in wanted]
    if not rows:
        return jsonify(error="没有可导出的上下架请求"), 400

    meta = {"label": "上下架请求", "sheet": "上下架请求", "headers": RACK_REQUEST_EXPORT_HEADERS}
    servers = storage.read_records("servers") if any(
        row["request_type"] in {"变更", "下架"} for row in rows
    ) else []
    records = services.rack_request_export_records(rows, servers=servers)
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return send_file(
        storage.records_to_xlsx(meta, records),
        as_attachment=True,
        download_name=f"上下架请求-{timestamp}.xlsx",
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@bp.get("/api/rack-requests/template")
@require_login
def download_rack_request_template():
    from .core import RACK_REQUEST_META

    user = current_user()
    if "submit_rack_request" not in capabilities_for(user):
        return forbidden()
    template_format = clean_value(request.args.get("format", "xlsx")).lower()
    if template_format not in ("xlsx", "csv"):
        return jsonify(error="模板格式仅支持 xlsx 或 csv"), 400
    if template_format == "csv":
        return send_file(
            storage.records_to_csv(RACK_REQUEST_META, []),
            as_attachment=True,
            download_name="上下架请求导入模板.csv",
            mimetype="text/csv; charset=utf-8",
        )
    return send_file(
        storage.records_to_xlsx(RACK_REQUEST_META, []),
        as_attachment=True,
        download_name="上下架请求导入模板.xlsx",
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@bp.post("/api/rack-requests/import")
@require_login
def import_rack_requests():
    user = current_user()
    if "submit_rack_request" not in capabilities_for(user):
        return forbidden()
    try:
        source_label, data_rows = services.rack_request_rows_from_upload(request.files.get("file"))
    except (UnicodeDecodeError, ValueError) as exc:
        return jsonify(error=str(exc)), 400
    row_errors = []
    accepted = []
    seen_serials = set()
    with storage.LOCK, storage.db() as conn:
        for row_index, data in data_rows:
            errors = services.validate_rack_request(data)
            serial_number = data["序列号"]
            if serial_number:
                if serial_number in seen_serials:
                    errors.append(f"序列号 {serial_number} 在导入文件中重复")
            if errors:
                row_errors.append({"row": row_index, "error": "；".join(errors)})
            else:
                seen_serials.add(serial_number)
                accepted.append(data)
        if row_errors:
            return jsonify(error="导入校验失败", details=row_errors), 400
        from .core import now_text

        submitted_at = now_text()
        request_ids = []
        created = 0
        updated = 0
        for data in accepted:
            duplicate = services.importable_rack_request_duplicate(conn, data["序列号"])
            if duplicate:
                request_ids.append(services.overwrite_rack_request(conn, duplicate, data, user, submitted_at))
                updated += 1
            else:
                request_ids.append(services.insert_rack_request(conn, data, user, submitted_at))
                created += 1
    return jsonify(
        message=f"已从 {source_label} 导入 {len(request_ids)} 条上下架请求，新增 {created} 条，覆盖 {updated} 条",
        request_ids=request_ids,
        submitted=len(request_ids),
        created=created,
        updated=updated,
    )


@bp.post("/api/rack-requests/<request_id>/update")
@require_login
def update_rack_request(request_id):
    from .core import can_manage_rack_request, initial_rack_request_stage, now_text

    user = current_user()
    body = request.get_json(silent=True) or {}
    data = services.normalize_rack_request(body.get("request_data") or body)
    with storage.LOCK, storage.db() as conn:
        row = conn.execute("SELECT * FROM rack_requests WHERE id=?", (request_id,)).fetchone()
        if not row or row["status"] not in {"pending", "rejected"}:
            return jsonify(error="请求不存在或已完成"), 404
        if not can_manage_rack_request(row, user):
            return forbidden("只能修改自己提交的待审核上下架请求")
        errors = services.validate_rack_request(data)
        if errors:
            return jsonify(error="；".join(errors)), 400
        duplicate = services.pending_rack_request_duplicate(conn, data["序列号"], request_id)
        if duplicate:
            return jsonify(error=f"序列号 {data['序列号']} 已有待审核上下架请求"), 409
        request_type = data["请求类型"]
        stage = initial_rack_request_stage(request_type)
        was_rejected = row["status"] == "rejected"
        submitted_at = now_text() if was_rejected else row["submitted_at"]
        conn.execute(
            """UPDATE rack_requests
               SET serial_number=?,request_type=?,request_data=?,status='pending',stage=?,stage_data='{}',
                   submitted_at=?,reviewer_id='',reviewed_at='',reject_reason='',
                   allocation_reviewer_id='',allocation_at='',implementation_reviewer_id='',implementation_at=''
               WHERE id=?""",
            (data["序列号"], request_type, json.dumps(data, ensure_ascii=False), stage, submitted_at, request_id),
        )
        event_type = "resubmitted" if was_rejected else "updated"
        title = "服务器上下架请求已重新提交" if was_rejected else "服务器上下架请求已更新"
        services.notify_audit_event(conn, services.rack_request_event({
            "id": request_id,
            "serial_number": data["序列号"],
            "request_type": request_type,
            "request_data": json.dumps(data, ensure_ascii=False),
            "status": "pending",
            "stage": stage,
            "stage_data": "{}",
            "submitter_id": user["用户id"],
            "submitted_at": submitted_at,
            "reviewed_at": submitted_at,
            "reject_reason": "",
        }, event_type, title))
    message = "上下架请求已重新提交" if was_rejected else "上下架请求已更新"
    return jsonify(message=message, request_id=request_id, request=services.rack_request_to_json({
        "id": request_id,
        "serial_number": data["序列号"],
        "request_type": request_type,
        "request_data": json.dumps(data, ensure_ascii=False),
        "status": "pending",
        "stage": stage,
        "stage_data": "{}",
        "submitter_id": user["用户id"],
        "submitted_at": submitted_at,
        "reviewer_id": "",
        "reviewed_at": "",
        "reject_reason": "",
    }))


@bp.post("/api/rack-requests/<request_id>/withdraw")
@require_login
def withdraw_rack_request(request_id):
    from .core import can_manage_rack_request

    user = current_user()
    with storage.LOCK, storage.db() as conn:
        row = conn.execute("SELECT * FROM rack_requests WHERE id=?", (request_id,)).fetchone()
        if not row or row["status"] != "pending":
            return jsonify(error="请求不存在或已审核"), 404
        if not can_manage_rack_request(row, user):
            return forbidden("只能撤回自己提交的待审核上下架请求")
        conn.execute("DELETE FROM rack_requests WHERE id=?", (request_id,))
    return jsonify(message="上下架请求已撤回", request_id=request_id)


@bp.post("/api/rack-requests/<request_id>/review")
@require_login
def review_rack_request(request_id):
    from .core import can_review_rack_request, initial_rack_request_stage

    user = current_user()
    body = request.get_json(silent=True) or {}
    action = body.get("action")
    if action not in {"approve", "reject"}:
        return jsonify(error="审核动作无效"), 400
    with storage.LOCK, storage.db() as conn:
        row = conn.execute("SELECT * FROM rack_requests WHERE id=?", (request_id,)).fetchone()
        if not row or row["status"] != "pending":
            return jsonify(error="请求不存在或已审核"), 404
        if not can_review_rack_request(row, user):
            return forbidden()
        data = json.loads(row["request_data"])
        if action == "reject":
            from .core import now_text

            reviewed_at = now_text()
            reject_reason = body.get("reason", "")
            conn.execute(
                "UPDATE rack_requests SET status='rejected',stage='rejected',reviewer_id=?,reviewed_at=?,reject_reason=? WHERE id=?",
                (user["用户id"], reviewed_at, reject_reason, request_id),
            )
            event_row = dict(row)
            event_row["reviewed_at"] = reviewed_at
            event_row["reject_reason"] = reject_reason
            services.notify_audit_event(conn, services.rack_request_event(event_row, "rejected", "服务器上下架审核已驳回", user["用户id"]))
            storage.prune_audit_records(conn)
            return jsonify(message="上下架请求已驳回")
        stage = row["stage"] if "stage" in row.keys() and row["stage"] else initial_rack_request_stage(row["request_type"])
        # takeover：允许占走已被占用的机位（原服务器整台下架进回收站）。
        # 分配阶段只记录意图；实施阶段真正执行，因此这里先落到请求上。
        takeover = bool(body.get("takeover")) or bool(dict(row).get("takeover"))
        if stage == "allocation":
            if row["request_type"] != "上架":
                return jsonify(error="下架请求不需要机位IP分配"), 400
            server_data = services.rack_server_draft(row, body.get("server_data") or {})
            errors = services.validate_rack_allocation(server_data, request_id, allow_takeover=takeover)
            if errors:
                return jsonify(error="；".join(errors)), 400
            from .core import now_text

            reviewed_at = now_text()
            conn.execute("""UPDATE rack_requests
                SET serial_number=?,stage='implementation',stage_data=?,allocation_reviewer_id=?,allocation_at=?,reviewer_id=?,reviewed_at=?,reject_reason='',takeover=?
                WHERE id=?""", (
                server_data["序列号"], json.dumps(server_data, ensure_ascii=False), user["用户id"], reviewed_at,
                user["用户id"], reviewed_at, 1 if takeover else 0, request_id,
            ))
            event_row = dict(row)
            event_row["reviewed_at"] = reviewed_at
            event_row["stage_data"] = json.dumps(server_data, ensure_ascii=False)
            services.notify_rack_stage(conn, event_row, "approved", "服务器机位IP分配已完成", user["用户id"], server_data)
            storage.prune_audit_records(conn)
            return jsonify(message="服务器机位IP分配已完成，已进入具体实施", request_id=request_id)
        if stage != "implementation":
            return jsonify(error="请求当前阶段不可审核"), 400
        if row["request_type"] in {"上架", "变更"}:
            base = None
            if row["request_type"] == "变更":
                base = next((item for item in storage.read_records("servers") if item["序列号"] == row["serial_number"]), None)
                if not base:
                    return jsonify(error="服务器记录不存在"), 409
            server_data = services.rack_server_draft(row, body.get("server_data") or {}, base=base)
            # 具体实施阶段调整机位/IP 时，不得占用其他待实施请求已分配的资源
            conflict_errors = services.implementation_slot_conflict_errors(server_data, request_id) + services.same_kind_ip_conflict_errors(
                services.normalize_row("servers", server_data),
                include_official=False,
                include_implementation=True,
                exclude_request_id=request_id,
            )
            if conflict_errors:
                return jsonify(error="；".join(conflict_errors)), 400
        else:
            server_data = {}
        message, errors = services.complete_rack_request(conn, row, user, server_data, takeover=takeover)
        if errors:
            return jsonify(error="；".join(errors)), 400 if "不存在" not in "；".join(errors) else 409
        storage.prune_audit_records(conn)
    return jsonify(message=message, request_id=request_id)


# ---------------------------------------------------------------- 回收站
# 服务器整行进回收站有四个入口：下架实施完成、页面删除/批量删除、回收站手动登记、
# 上架/变更时占用已有机位（原占用者自动下架）。
# 管理人员：全部记录，可查看 / 手动登记 / 修改信息 / 重新上架 / 永久删除。
# 机房人员：只看本机房，可查看、修改信息与重新上架；手动登记与永久删除仍归管理人员。
# 业务人员：只读本单位（按快照的「归属单位」过滤），不能改信息、重新上架、手动登记或永久删除。
# 「修改信息」只更新回收站里的快照，不上架；「重新上架」才写回服务器表并整行校验。

@bp.get("/api/trash")
@require_login
def trash_api():
    user = current_user()
    caps = capabilities_for(user)
    if "view_trash" not in caps:
        return forbidden()
    room = user["所属机房"] if user["身份"] == ROLE_ROOM else ""
    business_unit = user["业务单位"] if user["身份"] == ROLE_BUSINESS else ""
    return jsonify(
        items=[services.trash_to_json(row) for row in services.trash_rows(room, business_unit)],
        # 快照存的是服务器整行，字段清单由后端下发，前端不再自己维护一份
        headers=ENTITIES["servers"]["headers"],
        can_manage="manage_settings" in caps,
        # 改信息 / 重新上架：管理人员与机房人员可以，业务人员只读
        can_edit="manage_trash" in caps,
    )


@bp.post("/api/trash")
@require_login
def add_trash_api():
    """手动登记一台服务器：序列号必填，其他字段可留空，重新上架时再补。"""
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    serial = clean_value(body.get("序列号") or body.get("serial_number"))
    extra = {
        key: value for key, value in body.items()
        if key in ENTITIES["servers"]["headers"] and key != "序列号"
    }
    try:
        with storage.LOCK:
            trash_id = services.add_manual_trash_server(serial, actor=user["用户id"], extra=extra)
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message=f"序列号 {serial} 已加入回收站，重新上架时再补齐信息", id=trash_id)


@bp.patch("/api/trash/<trash_id>")
@require_login
def update_trash_api(trash_id):
    """只修改回收站里的记录并保存，不上架；让服务器重新上架请走 /restore。

    保存阶段不做完整服务器校验（客户/机位/IP 冲突留到上架那一刻判），
    所以这里只挡序列号为空 / 与服务器表或回收站其它记录重复。
    """
    user = current_user()
    if "manage_trash" not in capabilities_for(user):
        return forbidden()
    room_scope = user["所属机房"] if user["身份"] == ROLE_ROOM else ""
    if room_scope and services.trash_entry(trash_id, room=room_scope) is None:
        return forbidden()
    body = request.get_json(silent=True) or {}
    try:
        with storage.LOCK:
            record = services.update_trash(
                trash_id, body.get("server_data") or {}, actor=user["用户id"], room_scope=room_scope,
            )
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message=f"序列号 {record['序列号']} 的信息已保存（仍在回收站）", record=record)


@bp.post("/api/trash/<trash_id>/restore")
@require_login
def restore_trash_api(trash_id):
    user = current_user()
    if "manage_trash" not in capabilities_for(user):
        return forbidden()
    if user["身份"] == ROLE_ROOM:
        # 机房人员只能恢复本机房的记录
        if services.trash_entry(trash_id, room=user["所属机房"]) is None:
            return forbidden()
    body = request.get_json(silent=True) or {}
    try:
        with storage.LOCK:
            record = services.restore_trash(
                trash_id, body.get("server_data") or {}, actor=user["用户id"],
                # 机房人员：恢复后仍须留在本机房，不能借改字段把机器挪走
                room_scope=user["所属机房"] if user["身份"] == ROLE_ROOM else "",
            )
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message=f"序列号 {record['序列号']} 已重新上架", record=record)


@bp.delete("/api/trash/<trash_id>")
@require_login
def purge_trash_api(trash_id):
    user = current_user()
    if "manage_settings" not in capabilities_for(user):
        return forbidden()
    try:
        with storage.LOCK:
            result = services.purge_trash(trash_id, actor=user["用户id"])
    except ValueError as exc:
        return jsonify(error=str(exc)), 404
    return jsonify(message=f"序列号 {result['serial_number']} 已永久删除，连带资料 {result['attachments']} 个", **result)


# ---------------------------------------------------------------- 服务器资料（附件）
# 资料按序列号归属，上下架请求 / 机位IP分配 / 具体实施 / 服务器表共用同一份档案。
# 资料只存 attachments 表 + data/archive 目录，不进入任何 Excel/CSV 导出。

@bp.get("/api/attachments")
@require_login
def attachments_api():
    """列出资料：?serial=SN 或 ?serials=SN1,SN2；缺省返回当前用户可见的全部。"""
    user = current_user()
    raw = clean_value(request.args.get("serials") or request.args.get("serial"))
    serials = [clean_value(item) for item in raw.split(",") if clean_value(item)] if raw else None
    return jsonify(items=services.list_attachments(serials, user))


@bp.get("/api/attachments/summary")
@require_login
def attachments_summary_api():
    """各序列号的资料数量（服务器表里显示「资料 (N)」用）。"""
    return jsonify(counts=services.attachment_counts(current_user()))


@bp.post("/api/attachments")
@require_login
def upload_attachments_api():
    user = current_user()
    serial = clean_value(request.form.get("serial") or request.args.get("serial"))
    if not serial:
        return jsonify(error="序列号不能为空"), 400
    if not services.can_upload_attachment(serial, user):
        return forbidden("无权为该服务器上传资料")
    files = request.files.getlist("files") or request.files.getlist("file")
    files = [item for item in files if clean_value(getattr(item, "filename", ""))]
    if not files:
        return jsonify(error="请选择要上传的文件"), 400
    try:
        items = services.create_attachments(
            serial,
            files,
            user,
            request_id=clean_value(request.form.get("request_id")),
            source=clean_value(request.form.get("source")),
        )
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message=f"已上传 {len(items)} 个资料", items=items)


@bp.get("/api/attachments/<attachment_id>/download")
@require_login
def download_attachment_api(attachment_id):
    user = current_user()
    row = services.get_attachment(attachment_id)
    if not row:
        return jsonify(error="资料不存在或已被删除"), 404
    if not services.can_access_serial(row["serial_number"], user):
        return forbidden()
    try:
        path = storage.archive_path(row["stored_name"])
    except ValueError:
        return jsonify(error="资料路径非法"), 400
    if not path.is_file():
        return jsonify(error="资料文件已丢失，请联系管理员从 data/archive 恢复"), 404
    return send_file(path, as_attachment=True, download_name=row["filename"])


@bp.post("/api/attachments/<attachment_id>/rename")
@require_login
def rename_attachment_api(attachment_id):
    body = request.get_json(silent=True) or {}
    try:
        item = services.rename_attachment(attachment_id, body.get("filename"), current_user())
    except LookupError as exc:
        return jsonify(error=str(exc)), 404
    except PermissionError as exc:
        return forbidden(str(exc))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(message="资料名称已更新", attachment=item)


@bp.route("/api/attachments/<attachment_id>/delete", methods=["POST", "DELETE"])
@require_login
def delete_attachment_api(attachment_id):
    try:
        services.delete_attachment(attachment_id, current_user())
    except LookupError as exc:
        return jsonify(error=str(exc)), 404
    except PermissionError as exc:
        return forbidden(str(exc))
    return jsonify(message="资料已删除", attachment_id=attachment_id)


@bp.get("/api/statistics")
@require_login
def statistics():
    user = current_user()
    if "view_statistics" not in capabilities_for(user):
        return forbidden()
    customers = storage.read_records("customers")
    cabinets = filter_records_for_user("cabinets", storage.read_records("cabinets"), user)
    servers = filter_records_for_user("servers", storage.read_records("servers"), user)
    user_map = {x["客户id"]: x["名称"] for x in customers}

    cabinet_map = {}
    for cabinet in cabinets:
        key = (cabinet["机房"], cabinet["机柜"])
        rack_positions = positions(cabinet["机位"])
        cabinet_map[key] = {
            "room": key[0], "name": key[1], "rack_range": cabinet["机位"],
            "power": cabinet.get("瓦数(kw)", ""), "annual_cost": cabinet["费用(年)"],
            "slots": [{"slot": str(pos), "status": "free", "servers": [], "occupied_by": ""} for pos in rack_positions],
        }
    for server in servers:
        key = (server["所在机房"], server["所属机柜"])
        cabinet = cabinet_map.setdefault(key, {"room": key[0], "name": key[1], "rack_range": "", "power": "", "annual_cost": "", "slots": []})
        item = dict(server)
        item["客户名称"] = user_map.get(server["客户id"], "未关联客户" if server["客户id"] else "公司自有")
        occupied = positions(server["所属机位"])
        if occupied:
            for pos in occupied:
                slot = next((x for x in cabinet["slots"] if x["slot"] == str(pos)), None)
                if not slot:
                    slot = {"slot": str(pos), "status": "free", "servers": [], "occupied_by": ""}
                    cabinet["slots"].append(slot)
                slot["occupied_by"] = server["序列号"]
                slot["status"] = "occupied"
            top = next(x for x in cabinet["slots"] if x["slot"] == str(max(occupied)))
            top["servers"].append(item)
        else:
            cabinet["slots"].append({"slot": server["所属机位"] or "未分配", "status": "occupied", "servers": [item], "occupied_by": server["序列号"]})
    # 在途机位状态：待具体实施上下架单 + 信息维护待审批变更（后者优先展示）
    for state_map in (services.implementation_slot_states(), services.pending_server_slot_states()):
        for key, slots in state_map.items():
            cabinet = cabinet_map.get(key)
            if not cabinet:
                continue
            for pos, pending in slots.items():
                slot = next((x for x in cabinet["slots"] if x["slot"] == str(pos)), None)
                if not slot:
                    slot = {"slot": str(pos), "status": "free", "servers": [], "occupied_by": ""}
                    cabinet["slots"].append(slot)
                slot["status"] = pending["status"]
                if pending["status"] in ("pending_occupied", "pending_implementation"):
                    slot["pending_server"] = pending["server"]
                if pending.get("change_id"):
                    slot["pending_change_id"] = pending["change_id"]
                if pending.get("request_id"):
                    slot["pending_request_id"] = pending["request_id"]

    def slot_num(value):
        try:
            return int(str(value).split("-")[0])
        except ValueError:
            return 9999
    result = list(cabinet_map.values())
    for cabinet in result:
        cabinet["slots"].sort(key=lambda x: slot_num(x["slot"]), reverse=True)
    result.sort(key=lambda x: (x["room"], x["name"]))
    rooms = []
    room_index = {}
    for cabinet in result:
        room_name = cabinet["room"] or "未指定机房"
        room = room_index.get(room_name)
        if room is None:
            room = {"name": room_name, "cabinet_count": 0, "slot_total": 0, "slot_occupied": 0, "cabinets": []}
            room_index[room_name] = room
            rooms.append(room)
        room["cabinets"].append(cabinet)
        room["cabinet_count"] += 1
        for slot in cabinet["slots"]:
            room["slot_total"] += 1
            if slot.get("status") and slot["status"] != "free":
                room["slot_occupied"] += 1
    rooms.sort(key=lambda x: x["name"])
    return jsonify(
        summary={"cabinet_count": len(result), "server_count": len(servers), "client_count": len(customers)},
        cabinets=result,
        rooms=rooms,
    )


@bp.post("/api/statistics/export")
@require_login
def export_statistics():
    """机柜统计导出：按选中机柜生成「设备明细」+ 每个机房一张 U 位落位图。"""
    from .statistics_export import build_workbook

    user = current_user()
    if "view_statistics" not in capabilities_for(user):
        return forbidden()
    body = request.get_json(silent=True) or {}
    selected = body.get("cabinets")
    if not isinstance(selected, list) or not selected:
        return jsonify(error="请先选择要导出的机柜"), 400
    wanted = set()
    for item in selected:
        if not isinstance(item, dict):
            continue
        room = clean_value(item.get("room"))
        name = clean_value(item.get("name"))
        if name:
            wanted.add((room, name))
    if not wanted:
        return jsonify(error="请先选择要导出的机柜"), 400

    cabinets = filter_records_for_user("cabinets", storage.read_records("cabinets"), user)
    cabinets = [item for item in cabinets if (clean_value(item.get("机房")), clean_value(item.get("机柜"))) in wanted]
    if not cabinets:
        return jsonify(error="没有找到可导出的机柜"), 400

    allowed = {(clean_value(item.get("机房")), clean_value(item.get("机柜"))) for item in cabinets}
    customers = storage.read_records("customers")
    user_map = {item["客户id"]: item["名称"] for item in customers}
    servers = [
        item for item in filter_records_for_user("servers", storage.read_records("servers"), user)
        if (clean_value(item.get("所在机房")), clean_value(item.get("所属机柜"))) in allowed
    ]
    for item in servers:
        item["客户名称"] = user_map.get(item["客户id"], "未关联客户" if item["客户id"] else "公司自有")

    output = build_workbook(servers, cabinets)
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return send_file(
        output,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        as_attachment=True,
        download_name=f"机柜落位图-{timestamp}.xlsx",
    )


@bp.get("/health")
def health():
    from .core import now_text

    return jsonify(status="ok", time=now_text())
