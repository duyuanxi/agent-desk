import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from uuid import uuid4


MAX_INPUT_BYTES = 64 * 1024
PROJECT_FIELDS = {"agent", "project_id", "title", "status", "summary", "plan"}
PROJECT_STATUSES = {"planned", "in_progress", "done"}
TODO_STATUSES = {"pending", "completed", "failed", "cancelled"}
MAX_PLAN_ITEMS = 3


def read_input(path, expected_fields):
    with path.open("rb") as source:
        data = source.read(MAX_INPUT_BYTES + 1)
    if len(data) > MAX_INPUT_BYTES:
        raise ValueError("输入文件最多 64 KiB")
    payload = json.loads(data.decode("utf-8-sig"))
    if not isinstance(payload, dict) or set(payload) != expected_fields:
        fields = "、".join(sorted(expected_fields))
        raise ValueError(f"JSON 对象须包含这些字段：{fields}")
    return payload


def read_text(value, field, limit):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        raise ValueError(f"{field} 须为 1 至 {limit} 字的文本")
    return value.strip()


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def read_plan(value):
    if not isinstance(value, list) or len(value) > MAX_PLAN_ITEMS:
        raise ValueError(f"plan 须为数组，最多 {MAX_PLAN_ITEMS} 项")

    items = []
    for index, item in enumerate(value):
        field = f"plan[{index}]"
        if isinstance(item, str):
            items.append({"text": read_text(item, field, 500), "status": "pending"})
            continue
        if not isinstance(item, dict) or set(item) != {"text", "status"}:
            raise ValueError(f"{field} 须包含 text 和 status")
        status = read_text(item["status"], f"{field}.status", 24)
        if status not in TODO_STATUSES:
            raise ValueError(f"{field}.status 须为 pending、completed、failed 或 cancelled")
        items.append({"text": read_text(item["text"], f"{field}.text", 500), "status": status})
    return items


def save_record(path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    output = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, suffix=".tmp", delete=False
    )
    temporary = Path(output.name)
    try:
        with output:
            json.dump(record, output, ensure_ascii=False, indent=2)
            output.write("\n")
        for attempt in range(4):
            try:
                temporary.replace(path)
                break
            except PermissionError:
                if attempt == 3:
                    raise
                time.sleep(0.05)
    finally:
        temporary.unlink(missing_ok=True)


def publish_project(storage, input_path, *, if_changed=False):
    payload = read_input(input_path, PROJECT_FIELDS)
    status = read_text(payload["status"], "status", 24)
    if status == "blocked":
        status = "in_progress"
    if status not in PROJECT_STATUSES:
        raise ValueError("status 须为 planned、in_progress 或 done")

    agent = read_text(payload["agent"], "agent", 100)
    project_id = read_text(payload["project_id"], "project_id", 1000)
    identity = json.dumps([agent, project_id], ensure_ascii=False)
    record_id = hashlib.sha256(identity.encode("utf-8")).hexdigest()
    record = {
        "id": record_id,
        "agent": agent,
        "project_id": project_id,
        "title": read_text(payload["title"], "title", 200),
        "status": status,
        "summary": read_text(payload["summary"], "summary", 4000),
        "plan": read_plan(payload["plan"]),
    }
    destination = storage / "projects" / f"{record_id}.json"
    if if_changed:
        try:
            previous = json.loads(destination.read_text(encoding="utf-8"))
        except FileNotFoundError:
            pass
        else:
            if isinstance(previous, dict) and all(
                previous.get(field) == value for field, value in record.items()
            ) and isinstance(previous.get("updated_at"), str):
                return {"id": record_id, "updated_at": previous["updated_at"], "changed": False}

    record["updated_at"] = timestamp()
    save_record(destination, record)
    result = {"id": record_id, "updated_at": record["updated_at"]}
    if if_changed:
        result["changed"] = True
    return result


def add_idea(storage, input_path):
    payload = read_input(input_path, {"text"})
    record = {
        "id": uuid4().hex,
        "text": read_text(payload["text"], "text", 8000),
        "created_at": timestamp(),
    }
    save_record(storage / "ideas" / f"{record['id']}.json", record)
    return {"id": record["id"], "created_at": record["created_at"]}


def list_records(directory, time_field):
    records = [
        json.loads(entry.read_text(encoding="utf-8")) for entry in directory.glob("*.json")
    ]
    return sorted(records, key=lambda record: record[time_field], reverse=True)


def main():
    parser = argparse.ArgumentParser(description="Windows 本机 Agent 工作台")
    commands = parser.add_subparsers(dest="command", required=True)
    publish = commands.add_parser("publish-project")
    publish.add_argument("--input", type=Path, required=True)
    publish.add_argument("--if-changed", action="store_true")
    commands.add_parser("add-idea").add_argument("--input", type=Path, required=True)
    commands.add_parser("list-projects")
    commands.add_parser("list-ideas")
    commands.add_parser("read")
    if getattr(sys, "frozen", False):
        commands.add_parser("configure")
        commands.add_parser("unconfigure")
    args = parser.parse_args()

    try:
        storage = Path(os.environ["LOCALAPPDATA"]) / "AgentDesk" / "v1"
        match args.command:
            case "configure" | "unconfigure":
                from integration import configure
                configure(args.command == "unconfigure")
                return 0
            case "read":
                import re
                directory = str(Path.cwd().resolve())
                result = []
                for file in (storage / "handoffs").glob("*.json"):
                    if not re.fullmatch(r"[a-f0-9]{64}\.json", file.name):
                        continue
                    try:
                        row = json.loads(file.read_bytes())
                    except (OSError, ValueError):
                        continue
                    if isinstance(row, dict) and row.get("directory") == directory and (row.get("brief") or row.get("steps")):
                        result.append(row)
                result = sorted(result, key=lambda row: row["at"], reverse=True)[:12]
            case "publish-project":
                result = publish_project(storage, args.input, if_changed=args.if_changed)
            case "add-idea":
                result = add_idea(storage, args.input)
            case "list-projects":
                result = list_records(storage / "projects", "updated_at")
            case "list-ideas":
                result = list_records(storage / "ideas", "created_at")
    except (KeyError, OSError, ValueError) as error:
        print(f"工作台操作失败：{error}", file=sys.stderr)
        return 1
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
