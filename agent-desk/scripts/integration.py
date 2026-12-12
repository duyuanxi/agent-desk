"""Manage only Agent Desk's marked blocks and skill documents."""
import base64
import json
import os
from pathlib import Path
import sys
import tempfile


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
    try:
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def read(path):
    return path.read_bytes() if path.exists() else None


def update(home, binary, template, remove=False):
    state = Path(os.environ["LOCALAPPDATA"]) / "AgentDesk" / "integration.json"
    saved = json.loads(state.read_bytes()) if state.exists() else {}
    changes = {}
    for agent, folder, rules in [
        ("Codex", ".agents", ".codex/AGENTS.md"),
        ("Claude Code", ".claude", ".claude/CLAUDE.md"),
    ]:
        skill = home / folder / "skills/agent-desk/SKILL.md"
        config = home / rules
        original = read(config)
        text = (original or b"").decode("utf-8")
        command = '& "' + binary.as_posix().replace('`', '``').replace('$', '`$') + '"'
        document = template.replace('python "<本技能目录>/scripts/desk.py"', command)
        document = document.replace("使用随附的 [desk.py](scripts/desk.py) 处理工作台记录。脚本需要本机 Python 3.10 或更新版本，",
                                    f"使用 PowerShell 执行 `{command}` 处理工作台记录。")
        blocks = {
            "auto": f"""## Agent Desk 自动同步

- 开展明确项目时读取 `{skill.as_posix()}`，按技能说明用 publish-project --if-changed 同步计划、阶段进展、阻塞及完成状态。agent 固定为 `{agent}`。
- 只更新已核实的信息，普通问答、暂停或禁止写入时跳过。不得写入凭证。""",
            "handoff": f"""## 跨 Agent 项目交接

- 在项目目录用 PowerShell 执行 `{command} read`，核实后采用交接摘要。
- 如需交接，在最终回复末尾单独写一行，以「跨 Agent 交接：」开头。仅记录已确认的决定、风险或下一步，禁止包含凭证。"""
        }
        if remove and agent not in saved:
            continue
        record = saved.setdefault(agent, {"missing": original is None})
        for name, body in blocks.items():
            start = f"<!-- agent-desk-{name}:start -->"
            end = f"<!-- agent-desk-{name}:end -->"
            if text.count(start) != text.count(end) or text.count(start) > 1:
                raise ValueError(f"请检查 {config} 中的 {start}")
            block = start + "\n" + body + "\n" + end
            if start in text:
                left = text.index(start)
                right = text.index(end, left) + len(end)
                if right <= left:
                    raise ValueError(str(config))
                record.setdefault(name, text[left:right])
                if not record[name] and text[:left].endswith("\n\n"):
                    left -= 2
                text = text[:left] + (record[name] if remove else ("" if record[name] else "\n\n") + block) + text[right:]
            elif not remove:
                record.setdefault(name, "")
                text += "\n\n" + block
        changes[config] = None if remove and record["missing"] and not text else text.encode()
        previous = read(skill)
        if "skill" not in record:
            record["skill"] = None if previous is None else base64.b64encode(previous).decode()
        if remove:
            if previous == record["installed"].encode():
                changes[skill] = None if record["skill"] is None else base64.b64decode(record["skill"])
        else:
            if "installed" in record and previous not in (None, record["installed"].encode(), document.encode()):
                raise ValueError(f"请先备份并移开已修改的 {skill}")
            record["installed"] = document
            changes[skill] = document.encode()

    backup = {path: read(path) for path in changes}
    try:
        for path, data in changes.items():
            if data is None:
                path.unlink(missing_ok=True)
            else:
                write(path, data)
        if remove:
            state.unlink(missing_ok=True)
        else:
            write(state, json.dumps(saved, ensure_ascii=False).encode())
    except Exception:
        for path, data in backup.items():
            if data is None:
                path.unlink(missing_ok=True)
            else:
                write(path, data)
        raise


def configure(remove):
    update(Path.home(), Path(sys.executable), (Path(__file__).parent / "SKILL.md").read_text(encoding="utf-8"), remove)
