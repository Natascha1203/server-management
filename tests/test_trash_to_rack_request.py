"""回收站 → 上架请求的联动测试。

需求：回收站里的服务器可以重新发起上架申请（走审批流）；上架实施完成后，
回收站里同序列号的旧快照必须消失——否则会留下一条「已上架却还在回收站」的幽灵记录，
下次上架还会撞序列号。
"""
import json

from app import services, storage
from app.core import normalize_row


def add_official(entity, row):
    records = storage.read_records(entity)
    records.append(normalize_row(entity, row))
    storage.write_records(entity, records)


def login(client, username="admin", password="pw"):
    resp = client.post("/login", data={"username": username, "password": password})
    assert resp.status_code == 302


def make_request(serial, request_type="上架", room="机房A"):
    data = services.normalize_rack_request({
        "序列号": serial, "请求类型": request_type, "客户id": "1", "所在机房": room,
    })
    with storage.db() as conn:
        return services.insert_rack_request(conn, data, {"用户id": "admin", "身份": "管理人员"})


def to_implementation(request_id, server_data):
    with storage.db() as conn:
        conn.execute(
            "UPDATE rack_requests SET stage='implementation',stage_data=? WHERE id=?",
            (json.dumps(server_data, ensure_ascii=False), request_id),
        )


def setup_base(app_env):
    add_official("customers", {"客户id": "1", "名称": "客户一"})
    add_official("cabinets", {
        "机房": "机房A", "机柜": "C1", "机位": "1-10",
        "管理ip网段": "10.1.1.*", "交易ip网段": "10.1.2.*", "带外ip网段": "10.1.3.*",
    })
    add_official("servers", {
        "序列号": "SRV-OLD", "客户id": "1", "所在机房": "机房A", "所属机柜": "C1",
        "所属机位": "3-4", "管理ip": "10.1.1.5/24", "带外ip": "10.1.3.5/24",
        "品牌": "Dell", "备注": "老机器",
    })
    return app_env["app"].test_client()


def new_server_data(slot="3-4", admin_ip="10.1.1.9/24", oob_ip="10.1.3.9/24"):
    return {
        "客户id": "1", "所在机房": "机房A", "所属机柜": "C1", "所属机位": slot,
        "管理ip": admin_ip, "交易ip": "", "带外ip": oob_ip,
    }


def trash_serials():
    return {row["serial_number"] for row in services.trash_rows()}


def move_old_to_trash(serial="SRV-OLD"):
    """模拟「这台机器已经被下架」：正式表删行 + 整行进回收站。"""
    records = storage.read_records("servers")
    old = next(item for item in records if item["序列号"] == serial)
    storage.write_records("servers", [item for item in records if item["序列号"] != serial])
    with storage.db() as conn:
        services.move_server_to_trash(
            conn, old, request_id="", deleted_by="admin",
            reason=services.TRASH_REASON_RACK_DOWN,
        )
    return old


class TestRackUpClearsTrash:
    def test_up_completion_removes_same_serial_snapshot(self, app_env, admin):
        """从回收站重新上架：实施完成后正式表有它、回收站不再有它。"""
        client = setup_base(app_env)
        login(client)
        move_old_to_trash("SRV-OLD")
        assert "SRV-OLD" in trash_serials()

        request_id = make_request("SRV-OLD")
        data = new_server_data()
        to_implementation(request_id, data)
        resp = client.post(
            f"/api/rack-requests/{request_id}/review",
            json={"action": "approve", "server_data": data},
        )
        body = resp.get_json()
        assert resp.status_code == 200, body
        assert "SRV-OLD" in {row["序列号"] for row in storage.read_records("servers")}
        assert "SRV-OLD" not in trash_serials()
        assert "回收站里同序列号" in body["message"]

    def test_up_other_serial_keeps_trash_records(self, app_env, admin):
        """上架别的机器不能顺带动回收站里的记录。"""
        client = setup_base(app_env)
        login(client)
        move_old_to_trash("SRV-OLD")

        request_id = make_request("SRV-NEW")
        data = new_server_data(slot="5-6", admin_ip="10.1.1.20/24", oob_ip="10.1.3.20/24")
        to_implementation(request_id, data)
        resp = client.post(
            f"/api/rack-requests/{request_id}/review",
            json={"action": "approve", "server_data": data},
        )
        assert resp.status_code == 200, resp.get_json()
        assert "SRV-OLD" in trash_serials()
        assert "回收站里同序列号" not in resp.get_json()["message"]

    def test_down_request_still_creates_trash_snapshot(self, app_env, admin):
        """下架实施仍然写快照进回收站（新逻辑不能反过来把它清掉）。"""
        client = setup_base(app_env)
        login(client)
        request_id = make_request("SRV-OLD", "下架")
        to_implementation(request_id, {})
        resp = client.post(
            f"/api/rack-requests/{request_id}/review",
            json={"action": "approve", "server_data": {}},
        )
        assert resp.status_code == 200, resp.get_json()
        assert "SRV-OLD" not in {row["序列号"] for row in storage.read_records("servers")}
        assert "SRV-OLD" in trash_serials()
