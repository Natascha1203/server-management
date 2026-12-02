"""工具定义与实现（P1：只读 + bootstrap）。

设计约束（与 plan/plan.md 第二节一致）：
- 不 1:1 映射后端接口，按领域合并，工具尽量少。
- 不做本地鉴权：身份完全由 SM_TOKEN 在后端解析，这里只把后端的 401/403 翻译成人话。
- 写操作会在返回里显式区分 ``applied`` / ``pending``；让 agent 不用猜 message 文案。
- 所有输出控制在合理长度：agent 的上下文很贵，默认只给摘要 + 前 N 条。
"""
from __future__ import annotations

import json
import os
import re
import time

from .client import SMError

# ---------------------------------------------------------------- 工具声明

ENTITY_HELP = "customers（客户）/ cabinets（机柜）/ servers（服务器）；以 sm_schema 的 entities 键为准"

TOOL_SPECS = [
    {
        "name": "sm_bootstrap",
        "description": (
            "【每次会话先调这个】一次性拿到当前 skill 正文、版本号、字段清单和你的身份。"
            "内容全部来自后端运行时，永远与当前实现一致——不要依赖本地 skill 文件里的字段列表，"
            "那些可能过期。返回的 version 可用于判断后端是否已升级。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "include_rules": {
                    "type": "boolean",
                    "description": "是否附带校验规则摘要（默认 true）",
                }
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_whoami",
        "description": (
            "查看当前 token 对应的身份（用户id / 身份 / 业务单位 / 所属机房）与 capabilities。"
            "写操作被拒（403）时先调它，不要在身份不符时反复重试。"
        ),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_schema",
        "description": (
            "获取字段结构：实体表头、主键、字段别名、哪些身份可读/可写、上下架请求表头与阶段。"
            "由后端 ENTITIES 实时生成，新增字段会立刻出现在这里。写记录前用它确认列名，"
            "不要凭记忆拼字段名。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {
                    "type": "string",
                    "description": "只取某个实体（%s）；留空返回全部，含权限矩阵与规则" % ENTITY_HELP,
                }
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_query",
        "description": (
            "查询实体记录。filters 为「字段名 → 包含匹配值」（忽略大小写与空格），"
            "多个条件为「与」关系。返回里会说明总条数与实际显示条数。"
            "行级数据权限由后端裁剪：机房人员只看本机房，业务人员只看本单位。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {"type": "string", "description": ENTITY_HELP},
                "filters": {
                    "type": "object",
                    "description": '例如 {"所在机房": "机房A", "品牌": "Dell"}；值为包含匹配',
                    "additionalProperties": {"type": "string"},
                },
                "record_state": {
                    "type": "string",
                    "enum": ["official", "pending"],
                    "description": "official=正式数据（默认）；pending=含待审批变更的视图",
                },
                "limit": {"type": "integer", "description": "最多返回多少条，默认 10，上限 200"},
            },
            "required": ["entity"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_stats",
        "description": "机位/服务器数量统计，按机房与机柜汇总。回答「还有多少空位」这类问题用它，不要用 sm_query 逐条数。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_rack_list",
        "description": (
            "列出上下架请求（只给摘要：id/状态/阶段/序列号/客户/提交人/时间）。"
            "上架请求的阶段是 allocation（机位IP分配）→ implementation（具体实施），"
            "下架 / 变更请求直接进 implementation，驳回后 stage=rejected。看完整请求内容用 sm_rack_get。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": ["pending", "approved", "rejected"],
                    "description": "默认 pending",
                },
                "stage": {
                    "type": "string",
                    "enum": ["allocation", "implementation", "rejected"],
                    "description": "只看某个阶段；留空=全部",
                },
                "scope": {
                    "type": "string",
                    "enum": ["review", "submitted"],
                    "description": "review=按你的审核权限可见（默认）；submitted=只看我自己提交的",
                },
                "limit": {"type": "integer", "description": "最多返回多少条，默认 20"},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_rack_get",
        "description": "按 request_id 取单个上下架请求的完整内容（请求字段 + 分配/实施阶段数据 + 驳回原因）。",
        "inputSchema": {
            "type": "object",
            "properties": {"request_id": {"type": "string"}},
            "required": ["request_id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    # ------------------------------------------------------------ P2 写工具
    {
        "name": "sm_upsert",
        "description": (
            "新增或修改一条记录。传 old_key 就是修改，不传就是新增。"
            "**看返回值里的 applied / pending 字段，不要看 message 文案**："
            "applied=true 表示已直接落库；pending=true 表示只是提交了待审批申请（带 change_id，"
            "需再调 sm_review 通过才生效）。"
            "修改时 row 只需给要改的字段，工具会自动取回原记录合并后再提交；字段名以 sm_schema 为准。"
            "servers 的「接入行情」「接入柜台」是多值字段（见 sm_schema 的 multi_value_fields）："
            "值可以传数组 [\"CTP行情\",\"Level-2\"]，也可以传 \"CTP行情, Level-2\"，服务端会去重归一。\n"
            "**占用机位（takeover）**：servers 的目标机位已被别的服务器占用时，默认会报错拦下。"
            "确实要占（把原服务器整台下架到回收站）必须显式传 takeover=true，一次都不许多传——"
            "这是会让别人机器下线的操作。原占用者按**整台**下架（哪怕只相交 1U），"
            "且提交成功不代表已生效：非管理人员仍要走 sm_review。"
            "例外：如果要新增的 `序列号` 正是目标机位上那台服务器，传 takeover=true 会**原地覆盖**"
            "那条记录（不新增、不进回收站），用于同一台机器换配置/换位置。\n"
            "服务端会在真正写入前自动备份一份当前数据，返回里的 auto_backup 就是它；"
            "回复使用者时可以把这份备份告诉他，需要撤回时到页面「设置 → 数据恢复」选它。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {"type": "string", "description": ENTITY_HELP},
                "row": {
                    "type": "object",
                    "description": "字段名 → 值。新增时必填项要齐全（servers 至少 序列号 + 客户id）",
                },
                "old_key": {
                    "type": ["string", "object"],
                    "description": (
                        "要修改的原记录主键。servers 可直接传序列号字符串，"
                        '也可传 {"序列号": "..."}；cabinets 是复合主键必须传 {"机房": "...", "机柜": "..."}。'
                        "不传 = 新增"
                    ),
                },
                "takeover": {
                    "type": "boolean",
                    "description": (
                        "仅 servers 有效：目标机位被占用时是否占走它（原服务器整台下架进回收站）。"
                        "默认 false = 按冲突报错。调用前先用 sm_query(cabinets) 或 sm_stats 确认机位上是谁，"
                        "并在回复里说明将被下架的序列号。"
                    ),
                },
            },
            "required": ["entity", "row"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False},
    },
    {
        "name": "sm_import_json",
        "description": (
            "批量导入：一次提交多条记录，语义与页面「导入」完全一致（校验 → 审批流 → 写库），"
            "无需 multipart 文件——适合「先解析 Excel/CSV 成 JSON 数组再提交」的场景。"
            "rows 的键用真实表头（先调 sm_schema 确认），未提供的列按 mode 处理："
            "full=置空、merge=保留旧值。单行就够时用 sm_upsert 即可。"
            "返回 imported/added/updated/change_ids 与 applied/pending："
            "管理人员直接生效，其他身份逐条进待审批。导入前服务端自动备份一份（返回 auto_backup）。\n"
            "注意：导入不做机位占用（takeover）；目标机位被占的行会校验失败，需单独用 sm_upsert(takeover=true) 处理。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {"type": "string", "description": ENTITY_HELP},
                "rows": {
                    "type": "array",
                    "description": '记录数组，每项为 {真实表头: 值}，最多 2000 条；例如 [{"序列号": "A01", "客户id": "00000001"}]',
                    "items": {"type": "object"},
                },
                "mode": {
                    "type": "string",
                    "enum": ["full", "merge"],
                    "description": "full=未提供列置空（默认）；merge=未提供列保留旧值",
                },
            },
            "required": ["entity", "rows"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False},
    },
    {
        "name": "sm_delete",
        "description": (
            "删除记录。**servers 删除会整行进回收站（可恢复）；cabinets / customers 删除不可撤销**。"
            "调用时必须同时传 keys 与 confirm_keys，两者内容必须完全相同，否则直接拒绝、一条都不删——"
            "这是强制的二次确认，防止手滑或误读上下文，不要尝试用不同参数绕过。"
            "管理员 token 下删除直接生效；其他身份只提交待审批申请。"
            "只是想让新服务器占这个机位，不要用删除——用 sm_upsert(..., takeover=true) "
            "或 sm_rack_review(..., takeover=true)，那才会正确留痕并进回收站。"
            "删除前服务端会自动备份当前数据（返回里的 auto_backup），但 cabinets / customers "
            "的删除仍然无法通过回收站撤销，只能靠那份备份整体恢复。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {"type": "string", "description": ENTITY_HELP},
                "keys": {
                    "type": "array",
                    "items": {"type": ["string", "object"]},
                    "description": "要删的主键列表，单次最多 20 条；复合主键用对象形式",
                },
                "confirm_keys": {
                    "type": "array",
                    "items": {"type": ["string", "object"]},
                    "description": "把 keys 原样再写一遍，内容必须完全一致（顺序可不同），否则拒绝执行",
                },
            },
            "required": ["entity", "keys", "confirm_keys"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True},
    },
    {
        "name": "sm_pending",
        "description": (
            "查看待审批的变更申请（id / 实体 / 操作 / 记录主键 / 是否占用机位 / 提交人 / 时间）。"
            "只有管理人员能拿到 change_id；其他身份调这个会降级成「待审批数据形态」的行视图。"
            "「占用机位=是」的申请通过后会把该机位原有服务器整台下架进回收站，批准前先确认。"
            "审核用 sm_review。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {
                    "type": "string",
                    "description": "只看某个实体的待审批申请；留空=全部",
                },
                "limit": {"type": "integer", "description": "最多返回多少条，默认 50"},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "sm_review",
        "description": (
            "审核操作变更申请（仅管理人员）。approve 后数据才真正落库，reject 必须给 reason。"
            "ids 只有一条时走单条审核（可带 new_data 覆盖提交内容），多条走批量。"
            "**注意这是审批操作的唯一入口之一，动作不可撤销**。"
            "先用 sm_pending 看清「占用机位」标记：带这个标记的申请通过后，目标机位上的原服务器会整台下架到回收站。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ids": {"type": "array", "items": {"type": "string"}, "description": "change_id 列表"},
                "action": {"type": "string", "enum": ["approve", "reject"]},
                "reason": {"type": "string", "description": "驳回原因，action=reject 时必填"},
                "new_data": {
                    "type": "object",
                    "description": (
                        "审批时替换的数据：单条时直接给字段对象；"
                        '多条时给 {"<change_id>": {字段对象}}。不给则用提交时的数据'
                    ),
                },
            },
            "required": ["ids", "action"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True},
    },
    {
        "name": "sm_rack_submit",
        "description": (
            "提交服务器上下架请求。row 里的「请求类型」决定流程："
            "上架 → allocation 机位IP分配 → implementation 具体实施（新增服务器记录）；"
            "下架 / 变更 → 直接进 implementation（下架完成后服务器整行移入回收站，变更完成后直接写正式表）。"
            "字段见 sm_schema 的 rack_headers（序列号、请求类型、客户id 等）；"
            "上架要求序列号不在服务器表里，下架/变更要求序列号已存在。同一序列号已有待审核请求会被拒绝。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "row": {"type": "object", "description": "上下架请求字段 → 值，表头见 sm_schema 的 rack_headers"},
            },
            "required": ["row"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False},
    },
    {
        "name": "sm_rack_review",
        "description": (
            "审核上下架请求（管理人员全量 / 机房人员限本机房）。"
            "**stage 必须与请求的真实阶段一致**：工具会先查该请求的真实 stage，不一致直接中止且不产生任何变更。"
            "分配阶段（allocation）通过时要给 server_data（机位/IP）；实施阶段（implementation）上架与变更请求也可带 server_data 调整（变更以现有记录为底合并）。"
            "目标机位已被别的服务器占用时，默认会被拦下；确实要占才传 takeover=true，"
            "原服务器会**整台**下架到回收站（哪怕是上架还是变更、在哪个阶段）。"
            "上架请求的序列号如果就是目标机位上那台服务器，takeover=true 表示**原地覆盖**该记录"
            "（不新增、不进回收站）。"
            "驳回必须给 reason。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "request_id": {"type": "string"},
                "stage": {
                    "type": "string",
                    "enum": ["allocation", "implementation"],
                    "description": "你以为的当前阶段；与真实阶段不符会被拒绝（不会替你猜）",
                },
                "action": {"type": "string", "enum": ["approve", "reject"]},
                "server_data": {"type": "object", "description": "机位/IP 等服务器字段，分配阶段通过时通常必填"},
                "takeover": {
                    "type": "boolean",
                    "description": (
                        "目标机位被占用时是否占走它（原服务器整台下架进回收站）。默认 false = 按冲突拦下。"
                        "只在 action=approve 时有意义；调用前先 sm_rack_get 看清 server_data 里的机位归谁。"
                    ),
                },
                "reason": {"type": "string", "description": "驳回原因，action=reject 时必填"},
            },
            "required": ["request_id", "stage", "action"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": True},
    },
    {
        "name": "sm_export_racks",
        "description": (
            "把机柜导出成 xlsx 落位图，文件写在 MCP 所在机器上并返回路径。"
            "工作簿含 `设备明细`（14 列：数据中心/机柜/U位/设备名称/客户名称/管理IP/SN/品牌型号/类别/状态/时间/维护人/在线状态/备注）"
            "和每个机房一张 U 位落位图（机柜横向、U 位从高到低、设备跨 U 合并）。"
            "挑机柜用 rooms / cabinets 关键词（同一项多个值取「或」，两项之间取「与」；支持 * ? 通配符，"
            "加 regex=true 则按正则），或 all=true 导当前身份可见的全部机柜。"
            "需要 view_statistics 能力（管理人员 / 机房人员）；机房人员只能导出本机房，越权机柜会被后端静默过滤。"
            "导出是只读动作，不产生数据变更、不做写前备份。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "rooms": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "机房关键词，多个取「或」，例如 [\"王港机房\"]",
                },
                "cabinets": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "机柜关键词，多个取「或」，例如 [\"D1*\"]；与 rooms 之间取「与」",
                },
                "all": {"type": "boolean", "description": "导出当前身份可见的全部机柜（不给关键词时必须显式传 true）"},
                "regex": {"type": "boolean", "description": "关键词按正则解释（默认通配符 / 包含匹配）"},
                "out_path": {
                    "type": "string",
                    "description": "输出文件路径，默认写到当前工作目录的 机柜落位图-<时间戳>.xlsx",
                },
                "list_only": {"type": "boolean", "description": "只列出命中的机柜，不生成文件（用于导出前确认范围）"},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
]

TOOL_NAMES = [spec["name"] for spec in TOOL_SPECS]

# 工具 → 该工具必须持有的 capability。不在表里的工具对所有身份可见，
# 实体级权限（能不能改 servers / 删 cabinets）一律交给后端判，这里不复制一份规则。
TOOL_CAPABILITIES = {
    "sm_pending": "review_operations",
    "sm_review": "review_operations",
    "sm_rack_review": "review_rack_requests",
    "sm_export_racks": "view_statistics",
}


def visible_tool_specs(capabilities):
    """按身份裁剪 tools/list。

    ``capabilities=None`` 表示身份未知（后端不可达、未配 token、/api/me 失败）——
    此时返回**全量**列表：宁可让 agent 看到工具、调用后被后端 403 挡掉，
    也不要让它以为工具不存在而改用别的（更危险的）办法。
    """
    if capabilities is None:
        return TOOL_SPECS
    allowed = set(capabilities)
    return [
        spec for spec in TOOL_SPECS
        if spec["name"] not in TOOL_CAPABILITIES or TOOL_CAPABILITIES[spec["name"]] in allowed
    ]



# ---------------------------------------------------------------- 小工具函数

def _dumps(payload):
    return json.dumps(payload, ensure_ascii=False, indent=1)


def _norm(text):
    return str(text or "").replace(" ", "").replace("\u3000", "").lower()


def _resolve_field(headers, name):
    """把用户写的字段名对到真实表头：先精确，再忽略空格/大小写。"""
    if name in headers:
        return name
    target = _norm(name)
    for header in headers:
        if _norm(header) == target:
            return header
    return None


def _match(value, needle):
    return _norm(needle) in _norm(value)


def _table(rows, headers, limit=None):
    """渲染成 markdown 表格；空值显示为空。"""
    shown = rows if limit is None else rows[:limit]
    lines = ["| " + " | ".join(headers) + " |", "|" + "---|" * len(headers)]
    for row in shown:
        lines.append("| " + " | ".join(str(row.get(h, "") or "").replace("|", "\\|") for h in headers) + " |")
    return "\n".join(lines)


# ---------------------------------------------------------------- 工具实现

def _version_lines(client):
    """客户端代码版本 vs 后端包版本。

    客户端版本由引导器（run_server.py）在启动时写进 SM_MCP_RUNNING_VERSION；
    直接 ``python -m sm_mcp`` 跑源码时没有这个变量，显示「未知」。
    两者不一致时明确告诉 agent「重启即可自动更新」——agent 会把它转述给使用者，
    比让使用者等到某个工具报错才发现是旧版要好。
    """
    local = (os.environ.get("SM_MCP_RUNNING_VERSION") or "").strip()
    remote = ""
    try:
        remote = str((client.json("/api/mcp/version") or {}).get("version") or "")
    except SMError:
        pass
    local_text = local or "未知（直接以源码目录运行）"
    if not remote:
        return "- 客户端代码 %s · 后端版本读取失败" % local_text
    if not local:
        return "- 客户端代码 %s · 后端 %s" % (local_text, remote)
    if local == remote:
        return "- 客户端代码 %s · 后端 %s（一致）" % (local, remote)
    return (
        "- 客户端代码 %s · 后端 %s —— **客户端偏旧**：让使用者重启客户端（新开会话）即会自动更新，"
        "当前会话仍在跑旧代码，缺少新版工具时不要反复重试。" % (local, remote)
    )


def _bootstrap(client, args):
    manifest = client.json("/api/skill/manifest")
    skill_md = client.text("/api/skill/docs", {"name": "skill"})
    schema = client.json("/api/skill/schema")

    lines = [
        "# server-management · skill v%s（后端生成于 %s）" % (
            manifest.get("version", "?"), manifest.get("updated_at") or "未知"),
        "",
        "以下正文与字段由后端实时下发，**以本文件为准**；本地 skill 文件只用于发现这个 MCP。",
        "",
        "---",
        "",
        skill_md.strip(),
        "",
        "---",
        "",
        "## 字段清单（实时）",
    ]
    for key, meta in schema.get("entities", {}).items():
        lines.append("- **%s**（%s）主键=%s：%s" % (
            key, meta.get("label", ""), "/".join(meta.get("key") or []),
            " | ".join(meta.get("headers") or []),
        ))
    lines.append("- **上下架请求**：%s" % " | ".join(schema.get("rack_headers") or []))
    lines.append("")
    lines.append("上下架阶段：%s → %s（下架请求直接进 implementation）" % tuple(
        (schema.get("rack_stages") or ["allocation", "implementation"])[:2]))

    if args.get("include_rules", True):
        rules = schema.get("rules") or []
        if rules:
            lines.append("")
            lines.append("## 校验规则（校验失败时先看这里）")
            for rule in rules:
                lines.append("- " + rule)

    lines.append("")
    lines.append("## 版本")
    lines.append(_version_lines(client))

    lines.append("")
    lines.append("## 身份")
    try:
        me = client.json("/api/me")
        lines.append("- 用户id=%s 身份=%s 业务单位=%s 所属机房=%s" % (
            me.get("用户id", ""), me.get("身份", ""),
            me.get("业务单位") or "-", me.get("所属机房") or "-"))
        lines.append("- capabilities=%s" % ", ".join(me.get("capabilities") or []))
        if me.get("身份") == "管理人员":
            lines.append("- 注意：你的写操作会**直接生效**（不走审批流）。")
        else:
            lines.append("- 注意：你的写操作会进入待审批，需管理人员 approve 后才落库。")
    except SMError as exc:
        lines.append("- 拿不到身份：%s" % exc)
        lines.append("  （读文档不需要 token，但任何业务查询/写入都需要先配好 SM_TOKEN。）")
    return "\n".join(lines)


def _whoami(client, args):
    me = client.json("/api/me")
    return _dumps(me)


def _schema(client, args):
    schema = client.json("/api/skill/schema")
    entity = (args.get("entity") or "").strip()
    if not entity:
        return _dumps(schema)
    entities = schema.get("entities") or {}
    if entity not in entities:
        raise SMError("未知实体 %s；可用：%s" % (entity, ", ".join(entities)))
    return _dumps({
        "entity": entity,
        "definition": entities[entity],
        "rack_headers": schema.get("rack_headers"),
        "rack_aliases": schema.get("rack_aliases"),
        "capabilities": schema.get("capabilities"),
        "rules": schema.get("rules"),
    })


def _query(client, args):
    entity = (args.get("entity") or "").strip()
    if not entity:
        raise SMError("缺少 entity；可用：%s" % ENTITY_HELP)
    state = args.get("record_state") or "official"
    if state not in ("official", "pending"):
        raise SMError("record_state 只能是 official 或 pending")
    try:
        limit = int(args.get("limit") or 10)
    except (TypeError, ValueError):
        limit = 10
    limit = max(1, min(limit, 200))

    data = client.json("/api/" + entity, {"record_state": state})
    records = data.get("records") or []
    headers = list((data.get("meta") or {}).get("headers") or [])

    filters = args.get("filters") or {}
    unknown = []
    for name in filters:
        if _resolve_field(headers, name) is None:
            unknown.append(name)
    if unknown:
        raise SMError(
            "这些字段不存在：%s。先调 sm_schema(entity=%s) 看可用字段，不要猜列名。"
            % (", ".join(unknown), entity)
        )

    for name, needle in filters.items():
        field = _resolve_field(headers, name)
        records = [row for row in records if _match(row.get(field, ""), needle)]

    total = len(records)
    shown = records[:limit]
    head = "共 %d 条匹配，显示前 %d 条（record_state=%s，字段 %d 个）" % (
        total, len(shown), state, len(headers))
    if total == 0:
        return head + "\n没有匹配的记录。"
    if total > len(shown):
        head += "\n如需更多：加大 limit（上限 200）或增加 filters 缩小范围。"
    return head + "\n\n" + _dumps(
        [{h: row.get(h, "") for h in headers} for row in shown]
    )


def _stats(client, args):
    return _dumps(client.json("/api/statistics"))


def _glob_pattern(needle):
    """关键词 → 正则：* 任意串、? 单字；普通字符按字面。返回 (pattern, is_glob)。"""
    text = str(needle or "").strip()
    if not text:
        return None, False
    if "*" not in text and "?" not in text:
        return None, False
    out = []
    for ch in text:
        if ch == "*":
            out.append(".*")
        elif ch == "?":
            out.append(".")
        else:
            out.append(re.escape(ch))
    return re.compile("".join(out), re.I), True


def _keyword_matcher(needles, use_regex):
    """把一组关键词编译成判定函数；空列表表示「不限制」。"""
    tests = []
    for needle in needles or []:
        text = str(needle or "").strip()
        if not text:
            continue
        if use_regex:
            try:
                tests.append(lambda value, rx=re.compile(text, re.I): bool(rx.search(str(value or ""))))
            except re.error as exc:
                raise SMError("正则表达式无效：%s（%s）" % (text, exc)) from None
            continue
        pattern, is_glob = _glob_pattern(text)
        if is_glob:
            tests.append(lambda value, rx=pattern: bool(rx.search(str(value or ""))))
        else:
            tests.append(lambda value, plain=_norm(text): plain in _norm(value))
    return tests


def _statistics_cabinets(stats):
    """从 /api/statistics 拉出 (机房, 机柜) 清单，兼容只有 cabinets 扁平列表的旧返回。"""
    pairs = []
    seen = set()

    def add(room, name):
        room_text = str(room or "").strip() or "未指定机房"
        name_text = str(name or "").strip()
        if not name_text or (room_text, name_text) in seen:
            return
        seen.add((room_text, name_text))
        pairs.append((room_text, name_text))

    rooms = stats.get("rooms") or []
    for room in rooms:
        for cabinet in room.get("cabinets") or []:
            add(room.get("name"), cabinet.get("name"))
    if not rooms:
        for cabinet in stats.get("cabinets") or []:
            add(cabinet.get("room"), cabinet.get("name"))
    return pairs


def _default_export_name():
    return "机柜落位图-%s.xlsx" % time.strftime("%Y%m%d-%H%M%S")


def _export_racks(client, args):
    rooms = [str(x) for x in (args.get("rooms") or []) if str(x or "").strip()]
    cabinets = [str(x) for x in (args.get("cabinets") or []) if str(x or "").strip()]
    export_all = bool(args.get("all"))
    if not export_all and not rooms and not cabinets:
        raise SMError("请给出 rooms / cabinets 关键词，或传 all=true 导出当前身份可见的全部机柜。")

    stats = client.json("/api/statistics")
    pairs = _statistics_cabinets(stats)
    room_tests = _keyword_matcher(rooms, bool(args.get("regex")))
    cabinet_tests = _keyword_matcher(cabinets, bool(args.get("regex")))

    picked = []
    for room, name in pairs:
        if room_tests and not any(test(room) for test in room_tests):
            continue
        if cabinet_tests and not any(test(name) for test in cabinet_tests):
            continue
        picked.append((room, name))
    if not picked:
        raise SMError("没有机柜符合条件（当前身份可见 %d 个机柜）。先放宽关键词或改用 all=true。" % len(pairs))

    lines = ["命中 %d 个机柜：" % len(picked)]
    current_room = None
    for room, name in picked:
        if room != current_room:
            lines.append("  [%s]" % room)
            current_room = room
        lines.append("    - %s" % name)
    listing = "\n".join(lines)

    if args.get("list_only"):
        return listing

    raw = client.binary("/api/statistics/export",
                        {"cabinets": [{"room": room, "name": name} for room, name in picked]})
    if not raw.startswith(b"PK"):
        raise SMError("后端没有返回 xlsx（%d 字节），确认账号有导出权限。" % len(raw))

    out_path = str(args.get("out_path") or "").strip() or _default_export_name()
    if not out_path.lower().endswith((".xlsx", ".xlsm")):
        out_path += ".xlsx"
    directory = os.path.dirname(os.path.abspath(out_path))
    if directory and not os.path.isdir(directory):
        os.makedirs(directory)
    with open(out_path, "wb") as handle:
        handle.write(raw)

    return (
        "%s\n\n已导出 %d 个机柜 → %s（%.1f KB）\n工作簿：设备明细 + 每个机房一张 U 位落位图"
        % (listing, len(picked), os.path.abspath(out_path), len(raw) / 1024.0)
    )


def _rack_list(client, args):
    status = args.get("status") or "pending"
    params = {"status": status}
    if args.get("stage"):
        params["stage"] = args["stage"]
    if args.get("scope"):
        params["scope"] = args["scope"]
    data = client.json("/api/rack-requests", params)
    rows = data.get("requests") or []
    try:
        limit = int(args.get("limit") or 20)
    except (TypeError, ValueError):
        limit = 20
    limit = max(1, min(limit, 100))

    brief = []
    for row in rows[:limit]:
        request_data = row.get("request_data")
        if isinstance(request_data, str):
            try:
                request_data = json.loads(request_data)
            except ValueError:
                request_data = {}
        request_data = request_data or {}
        brief.append({
            "id": row.get("id", ""),
            "类型": row.get("request_type", ""),
            "状态": row.get("status", ""),
            "阶段": row.get("stage", ""),
            "序列号": row.get("serial_number") or request_data.get("序列号", ""),
            "客户": request_data.get("客户名称") or request_data.get("客户id", ""),
            "机房": request_data.get("所在机房", ""),
            "提交人": row.get("submitter", ""),
            "提交时间": row.get("submitted_at", ""),
        })

    head = "%s 状态共 %d 条，显示 %d 条" % (status, len(rows), len(brief))
    if not brief:
        return head + "\n当前没有符合条件的上下架请求。"
    if len(rows) > len(brief):
        head += "（用 limit 调整）"
    return head + "\n\n" + _table(
        brief, ["id", "类型", "状态", "阶段", "序列号", "客户", "机房", "提交人", "提交时间"]
    ) + "\n\n查看完整请求内容：sm_rack_get(request_id)"


def _find_rack_request(client, request_id):
    """按 id 在三个状态里找请求。后端 status 是等值过滤、没有 all，只能逐个查。"""
    for status in ("pending", "approved", "rejected"):
        data = client.json("/api/rack-requests", {"status": status})
        for row in data.get("requests") or []:
            if str(row.get("id")) == str(request_id):
                return row
    return None


def _rack_get(client, args):
    request_id = (args.get("request_id") or "").strip()
    if not request_id:
        raise SMError("缺少 request_id")

    def flatten(row):
        """request_data / stage_data 在库里是 JSON 字符串，转成对象再给 agent，
        否则 agent 看到的是一坨 \\uXXXX 转义文本，既难读又费 token。"""
        row = dict(row)
        for field in ("request_data", "stage_data"):
            value = row.get(field)
            if isinstance(value, str) and value.strip().startswith("{"):
                try:
                    row[field] = json.loads(value)
                except ValueError:
                    pass
        return row

    # 后端的 status 是 SQL 等值过滤（默认 pending），没有 "all"，所以要按状态逐个查
    found = _find_rack_request(client, request_id)
    if found is not None:
        return _dumps(flatten(found))
    raise SMError("未找到 request_id=%s 的上下架请求（可能已被处理或不在你的可见范围内）" % request_id)


# ---------------------------------------------------------------- 写操作（P2）

WRITABLE_ENTITIES = ("servers", "cabinets", "customers")
MAX_DELETE_KEYS = 20
# 同一工具 + 同样参数在这个窗口内复用上次结果，挡住 agent 原样重试造成的重复提交
IDEMPOTENCY_WINDOW = 60
_IDEMPOTENCY = {}


def reset_idempotency():
    """测试用：清空短时幂等缓存，避免用例互相命中。"""
    _IDEMPOTENCY.clear()


def _require_entity(entity):
    name = str(entity or "").strip()
    if name not in WRITABLE_ENTITIES:
        raise SMError("未知实体 %s；可用：%s" % (name or "(空)", ", ".join(WRITABLE_ENTITIES)))
    return name


def _load_entity(client, entity):
    """取表头、主键字段与现有记录。

    写之前必须先拿到这三样：字段名校验（不猜列名）、主键展开（复合主键）、
    修改时合并原值（agent 只需给要改的字段）都依赖它。
    """
    data = client.json("/api/" + entity)
    meta = data.get("meta") or {}
    return (
        list(meta.get("headers") or []),
        list(meta.get("key") or []),
        list(data.get("records") or []),
    )


def _canonical_fields(headers, row):
    """把用户写的字段名映射成真实表头，遇到不存在的字段直接报错而不是静默丢弃。"""
    if not isinstance(row, dict) or not row:
        raise SMError("row 不能为空")
    resolved, unknown = {}, []
    for name, value in row.items():
        field = _resolve_field(headers, name)
        if field is None:
            unknown.append(name)
        else:
            resolved[field] = value
    if unknown:
        raise SMError(
            "这些字段不存在：%s。先调 sm_schema 看可用字段，不要猜列名。" % ", ".join(unknown)
        )
    return resolved


def _key_parts(key_fields, raw, entity):
    """主键归一：单主键实体允许直接给字符串，复合主键必须给对象。"""
    if isinstance(raw, dict):
        return {f: str(raw.get(f, "") or "").strip() for f in key_fields}
    if len(key_fields) == 1:
        return {key_fields[0]: str(raw if raw is not None else "").strip()}
    raise SMError(
        "实体 %s 是复合主键，主键要用对象形式：%s" % (entity, "、".join(key_fields))
    )


def _key_text(key_fields, row):
    return " / ".join(str(row.get(f, "") or "").strip() for f in key_fields)


def _same_key(left, right):
    return _norm(left) == _norm(right)


def _auto_backup_note(client):
    """写操作的返回里带上「这次改之前备份到哪一份」，方便撤回。"""
    name = getattr(client, "last_auto_backup", "") or ""
    if not name:
        return {}
    return {
        "auto_backup": name,
        "restore_hint": "服务端已在写入前自动备份当前数据（%s）。要撤回这次改动，"
                        "到页面「设置 → 数据恢复」选这一份恢复即可。" % name,
    }


def _write_result(operation, entity, record_key, result, client=None):
    """把后端的中文 message 翻译成结构化字段。

    后端没有返回布尔标记，只能靠文案判断是否直接生效（routes.py 里 admin 分支固定带
    「直接生效」，其他身份是「已提交…申请」）。这个判断集中在这一处，agent 就不用猜措辞。
    """
    result = result or {}
    message = str(result.get("message") or "")
    change_id = str(result.get("change_id") or "")
    change_ids = result.get("change_ids") or []
    applied = "直接生效" in message
    return _dumps({
        "operation": operation,
        "entity": entity,
        "record_key": record_key,
        "applied": applied,
        "pending": bool(change_id or change_ids) and not applied,
        "change_id": change_id,
        "change_ids": change_ids,
        "message": message,
        "next": (
            "已生效，可用 sm_query 复核。"
            if applied
            else '尚未生效：这是待审批申请，需管理人员调 sm_review(ids=["%s"], action="approve") 后才落库。'
            % (change_id or "<change_id>")
        ),
        **_auto_backup_note(client),
    })


def _idempotent(name, args, run):
    """同一工具 + 同样参数在 60 秒内复用上次结果。

    agent 遇到超时或看不懂返回时常原样重试，写操作重放会多出一条待审批记录。
    只包新增类操作（upsert / rack_submit）；删除和审核不做幂等——那两个本来就该由人确认。
    """
    now = time.time()
    for key in [k for k, (stamp, _) in _IDEMPOTENCY.items() if now - stamp > IDEMPOTENCY_WINDOW]:
        _IDEMPOTENCY.pop(key, None)
    cache_key = (name, json.dumps(args, ensure_ascii=False, sort_keys=True, default=str))
    hit = _IDEMPOTENCY.get(cache_key)
    if hit:
        stamp, value = hit
        if now - stamp <= IDEMPOTENCY_WINDOW:
            return value
    value = run()
    _IDEMPOTENCY[cache_key] = (now, value)
    return value


def _upsert(client, args):
    entity = _require_entity(args.get("entity"))
    headers, key_fields, records = _load_entity(client, entity)
    row = _canonical_fields(headers, args.get("row"))
    old_key = args.get("old_key")
    is_update = old_key not in (None, "", {}, [])
    # takeover 只对 servers 有意义；其他实体传了也忽略，别让它混进字段里
    takeover = bool(args.get("takeover")) and entity == "servers"

    def run():
        if not is_update:
            # 新增也支持占用机位：takeover 是请求级参数，不能进 row（row 只放真实表头字段）
            payload = dict(row)
            if takeover:
                payload["takeover"] = True
            result = client.json("/api/%s/add" % entity, method="POST", payload=payload)
            return _write_result("新增", entity, _key_text(key_fields, row), result, client)

        old = _key_parts(key_fields, old_key, entity)
        blank = [f for f in key_fields if not old.get(f)]
        if blank:
            raise SMError("old_key 缺少主键字段：%s" % "、".join(blank))
        current = next(
            (r for r in records if _same_key(_key_text(key_fields, r), _key_text(key_fields, old))),
            None,
        )
        if current is None:
            raise SMError(
                "找不到主键为 %s 的%s记录；先用 sm_query 确认（也可能记录已被删除）。"
                % (_key_text(key_fields, old), entity)
            )
        # 只给要改的字段即可：以服务端现有记录为底，避免 agent 回传 27 列还可能传错
        new = dict(current)
        new.update(row)
        payload = {"old": old, "new": new}
        if takeover:
            payload["takeover"] = True
        result = client.json("/api/%s/update" % entity, method="POST", payload=payload)
        return _write_result("修改", entity, _key_text(key_fields, new), result, client)

    return _idempotent("sm_upsert", args, run)


MAX_IMPORT_ROWS = 2000


def _import_json(client, args):
    """批量导入：解析后的 JSON 数组直接提交，后端复用页面导入的校验与审批流。"""
    entity = _require_entity(args.get("entity"))
    rows = args.get("rows")
    if not isinstance(rows, list):
        raise SMError("rows 必须是数组：[{字段名: 值}, ...]")
    if not rows:
        raise SMError("rows 不能为空")
    if len(rows) > MAX_IMPORT_ROWS:
        raise SMError("单次最多导入 %d 行，请分批提交" % MAX_IMPORT_ROWS)
    mode = str(args.get("mode") or "full").strip()
    if mode not in ("full", "merge"):
        raise SMError("mode 只能是 full 或 merge")

    # 用表头做一次字段名校验：命不中的字段直接报出来，避免后端整批 400 时看不出是哪列写错
    headers, _, _ = _load_entity(client, entity)
    for idx, row in enumerate(rows, 1):
        if not isinstance(row, dict) or not row:
            raise SMError("第 %d 行不是非空对象" % idx)
        unknown = [k for k in row if _resolve_field(headers, k) is None]
        if unknown:
            raise SMError(
                "第 %d 行有未知字段：%s。先调 sm_schema(entity=%s) 确认表头，不要猜列名。"
                % (idx, "、".join(str(k) for k in unknown), entity)
            )

    def run():
        result = client.json(
            "/api/%s/import-json" % entity,
            method="POST",
            payload={"rows": rows, "mode": mode},
        )
        imported = int(result.get("imported") or 0)
        added = int(result.get("added") or 0)
        updated = int(result.get("updated") or 0)
        ids = result.get("change_ids") or []
        message = str(result.get("message") or "")
        applied = imported > 0 and "直接生效" in message
        pending = bool(ids) and not applied
        return _dumps({
            "operation": "批量导入",
            "entity": entity,
            "imported": imported,
            "added": added,
            "updated": updated,
            "applied": applied,
            "pending": pending,
            "change_ids": ids,
            "message": message,
            "next": (
                "已生效，可用 sm_query 复核。"
                if applied
                else ("尚未生效：这是待审批申请，需管理人员调 sm_review 批准后落库。" if pending
                      else "本次没有可导入的数据，检查 rows 是否为空行。")
            ),
            **_auto_backup_note(client),
        })

    # 导入是新增类操作，同样纳入幂等窗口，防止 agent 看不懂返回时原样重试造成重复导入
    return _idempotent("sm_import_json", args, run)


def _delete(client, args):
    entity = _require_entity(args.get("entity"))
    keys = args.get("keys")
    confirm = args.get("confirm_keys")
    if not isinstance(keys, list) or not keys:
        raise SMError("keys 不能为空")
    if len(keys) > MAX_DELETE_KEYS:
        raise SMError("单次最多删除 %d 条（本次 %d 条），请分批调用" % (MAX_DELETE_KEYS, len(keys)))
    if not isinstance(confirm, list):
        raise SMError(
            "缺少 confirm_keys。删除必须把 keys 原样再写一遍作为二次确认，否则拒绝执行（本次未删除任何记录）。"
        )

    headers, key_fields, records = _load_entity(client, entity)
    parts = [_key_parts(key_fields, item, entity) for item in keys]
    confirm_parts = [_key_parts(key_fields, item, entity) for item in confirm]

    wanted = sorted(_norm(_key_text(key_fields, p)) for p in parts)
    confirmed = sorted(_norm(_key_text(key_fields, p)) for p in confirm_parts)
    if len(set(wanted)) != len(wanted):
        raise SMError("keys 里有重复主键，请去重后再调用")
    if wanted != confirmed:
        raise SMError(
            "confirm_keys 与 keys 不一致，已拒绝执行（一条都没删）。\n"
            "  keys         = %s\n  confirm_keys = %s\n"
            "删除不可撤销：请确认要删的正是这些记录，确认无误后把 confirm_keys 写成与 keys 完全相同再调。"
            % ("; ".join(wanted), "; ".join(confirmed))
        )

    existing = {_norm(_key_text(key_fields, r)) for r in records}
    missing = [p for p in parts if _norm(_key_text(key_fields, p)) not in existing]
    if missing:
        raise SMError(
            "这些记录不存在（可能已被删除，或主键写错）：%s。先用 sm_query 确认；本次未删除任何记录。"
            % "; ".join(_key_text(key_fields, p) for p in missing)
        )

    if len(parts) == 1:
        result = client.json("/api/%s/delete" % entity, method="POST", payload=parts[0])
        return _write_result("删除", entity, _key_text(key_fields, parts[0]), result, client)

    result = client.json("/api/%s/delete-batch" % entity, method="POST", payload={"records": parts})
    return _write_result("批量删除", entity, "%d 条" % len(parts), result, client)


def _pending(client, args):
    entity = str(args.get("entity") or "").strip()
    try:
        limit = int(args.get("limit") or 50)
    except (TypeError, ValueError):
        limit = 50
    limit = max(1, min(limit, 200))

    try:
        data = client.json("/api/changes", {"status": "pending"})
    except SMError as exc:
        if "无此能力" not in str(exc):
            raise
        # 非管理人员没有 review_operations，/api/changes 直接 403，也就没有 change_id。
        # 退化成 pending 数据视图：能看到「哪些记录有未生效的改动」，只是不能在这里批准。
        fallback_entity = entity if entity in WRITABLE_ENTITIES else "servers"
        text = _query(client, {"entity": fallback_entity, "record_state": "pending", "limit": limit})
        return (
            "你的身份没有「操作审核」权限，看不到 change_id（/api/changes 返回 403）。\n"
            "以下是 %s 的待审批数据形态（pending 视图）；审核需要管理人员账号。\n\n%s"
            % (fallback_entity, text)
        )

    rows = data.get("changes") or []
    if entity:
        rows = [row for row in rows if row.get("entity") == entity]
    brief = [{
        "change_id": row.get("id", ""),
        "实体": row.get("entity_label") or row.get("entity", ""),
        "操作": row.get("operation", ""),
        "记录主键": row.get("record_key", ""),
        # 带这个标记的申请一旦通过，目标机位上的原服务器会整台下架进回收站
        "占用机位": "是" if row.get("takeover") else "",
        "提交人": row.get("submitter", ""),
        "提交时间": row.get("submitted_at", ""),
    } for row in rows[:limit]]
    head = "待审批申请共 %d 条，显示 %d 条" % (len(rows), len(brief))
    if not brief:
        return head + "\n当前没有待审批申请。"
    return (
        head
        + "\n\n"
        + _table(brief, ["change_id", "实体", "操作", "记录主键", "占用机位", "提交人", "提交时间"])
        + '\n\n审核：sm_review(ids=["<change_id>"], action="approve")；驳回要给 reason。'
        + "\n「占用机位=是」表示通过后该机位原有服务器会被整台下架到回收站，批准前先确认这是想要的结果。"
    )


def _review(client, args):
    raw_ids = args.get("ids") or []
    if not isinstance(raw_ids, list) or not raw_ids:
        raise SMError("ids 不能为空（先用 sm_pending 查 change_id）")
    ids = [str(item).strip() for item in raw_ids if str(item).strip()]
    if not ids:
        raise SMError("ids 不能为空（先用 sm_pending 查 change_id）")
    action = str(args.get("action") or "").strip()
    if action not in ("approve", "reject"):
        raise SMError("action 只能是 approve 或 reject")
    reason = str(args.get("reason") or "").strip()
    if action == "reject" and not reason:
        raise SMError("驳回必须给 reason，说明为什么驳回")
    new_data = args.get("new_data") or {}
    if not isinstance(new_data, dict):
        raise SMError("new_data 必须是对象")

    if len(ids) == 1:
        payload = {"action": action, "reason": reason}
        if new_data:
            payload["new_data"] = new_data
        result = client.json("/api/changes/%s/review" % ids[0], method="POST", payload=payload)
        return _dumps({
            "action": action,
            "reviewed": [{"id": ids[0], "message": result.get("message", "")}],
            "message": result.get("message", ""),
            **_auto_backup_note(client),
        })

    payload = {"action": action, "ids": ids, "reason": reason}
    if new_data:
        payload["new_data"] = new_data
    result = client.json("/api/changes/review-batch", method="POST", payload=payload)
    return _dumps({
        "action": action,
        "reviewed": result.get("results") or [],
        "count": result.get("reviewed", 0),
        "message": result.get("message", ""),
        **_auto_backup_note(client),
    })


RACK_SUBMIT_NEXT = {
    "上架": "请求已提交，等待机位IP分配（allocation）审核；用 sm_rack_get 查看进度。",
    "下架": "请求已提交，直接进入具体实施（implementation）；完成后服务器整行移入回收站。",
    "变更": "请求已提交，直接进入具体实施（implementation）；完成后直接写入服务器正式表。",
}


def _rack_submit(client, args):
    row = args.get("row")
    if not isinstance(row, dict) or not row:
        raise SMError("row 不能为空（上下架请求字段，表头见 sm_schema 的 rack_headers）")
    request_type = str(row.get("请求类型") or "").strip() or "上架"

    def run():
        result = client.json("/api/rack-requests", method="POST", payload=row)
        return _dumps({
            "submitted": True,
            "request_id": result.get("request_id", ""),
            "message": result.get("message", ""),
            "next": RACK_SUBMIT_NEXT.get(request_type, RACK_SUBMIT_NEXT["上架"]),
            **_auto_backup_note(client),
        })

    return _idempotent("sm_rack_submit", args, run)


def _rack_review(client, args):
    request_id = str(args.get("request_id") or "").strip()
    if not request_id:
        raise SMError("缺少 request_id")
    stage = str(args.get("stage") or "").strip()
    if stage not in ("allocation", "implementation"):
        raise SMError("stage 必须显式给 allocation 或 implementation，不要留空让服务端猜")
    action = str(args.get("action") or "").strip()
    if action not in ("approve", "reject"):
        raise SMError("action 只能是 approve 或 reject")
    reason = str(args.get("reason") or "").strip()
    if action == "reject" and not reason:
        raise SMError("驳回必须给 reason")

    # 前置校验：真实阶段与入参不一致就中止，绝不交给后端去猜（那会走错分支、产生副作用）
    row = _find_rack_request(client, request_id)
    if row is None:
        raise SMError(
            "未找到 request_id=%s 的上下架请求（可能已处理或不在你的可见范围），未做任何变更。" % request_id
        )
    status = str(row.get("status") or "")
    if status != "pending":
        raise SMError("该请求当前状态是 %s、不是待审核，未做任何变更。" % status)
    real_stage = str(row.get("stage") or "")
    if real_stage != stage:
        raise SMError(
            "request_id=%s 的真实阶段是 %s，你传的是 %s，已中止（未产生任何变更）。请按真实阶段重新调用。"
            % (request_id, real_stage or "(空)", stage)
        )

    payload = {"action": action}
    if action == "reject":
        payload["reason"] = reason
    else:
        server_data = args.get("server_data")
        if isinstance(server_data, dict) and server_data:
            payload["server_data"] = server_data
        # 占用意图随审核一起落库：分配阶段不传就分不到已被占用的机位，
        # 实施阶段不传会按冲突拦下。驳回时不需要这个参数。
        if args.get("takeover"):
            payload["takeover"] = True
    result = client.json("/api/rack-requests/%s/review" % request_id, method="POST", payload=payload)
    return _dumps({
        "request_id": request_id,
        "stage": stage,
        "action": action,
        "takeover": bool(args.get("takeover")) and action == "approve",
        "message": result.get("message", ""),
        **_auto_backup_note(client),
    })


HANDLERS = {
    "sm_bootstrap": _bootstrap,
    "sm_whoami": _whoami,
    "sm_schema": _schema,
    "sm_query": _query,
    "sm_stats": _stats,
    "sm_export_racks": _export_racks,
    "sm_rack_list": _rack_list,
    "sm_rack_get": _rack_get,
    "sm_upsert": _upsert,
    "sm_import_json": _import_json,
    "sm_delete": _delete,
    "sm_pending": _pending,
    "sm_review": _review,
    "sm_rack_submit": _rack_submit,
    "sm_rack_review": _rack_review,
}


def call_tool(name, args, client):
    handler = HANDLERS.get(name)
    if handler is None:
        raise SMError("未知工具 %s；可用：%s" % (name, ", ".join(TOOL_NAMES)))
    return handler(client, args or {})
