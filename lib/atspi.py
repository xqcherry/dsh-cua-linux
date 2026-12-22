"""One bounded AT-SPI request over stdin/stdout."""
import json
import sys

try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
except (ImportError, ValueError):
    print(json.dumps({"error": "AT-SPI requires python3-gi and gir1.2-atspi-2.0"}))
    sys.exit()


def children(node):
    for index in range(min(node.get_child_count(), 512)):
        child = node.get_child_at_index(index)
        if child is not None:
            yield child


def is_descendant(pid, ancestor):
    for _ in range(16):
        if pid <= 1:
            return False
        if pid == ancestor:
            return True
        try:
            with open(f"/proc/{pid}/stat", encoding="utf-8") as stat:
                pid = int(stat.read().rsplit(")", 1)[1].split()[1])
        except (OSError, IndexError, ValueError):
            return False
    return False


def find_window(target):
    direct, descendants = [], []
    for app in children(Atspi.get_desktop(0)):
        pid = app.get_process_id()
        if pid == target["pid"]:
            candidates = direct
        elif target.get("allowDescendants") and is_descendant(pid, target["pid"]):
            candidates = descendants
        else:
            continue
        for node in children(app):
            if node.get_name() == target["title"]:
                candidates.append(node)
    candidates = direct or descendants
    if len(candidates) != 1:
        raise ValueError("No unique AT-SPI window for this X11 PID and title. Use a screenshot.")
    return candidates[0]


def state(node, flag):
    return node.get_state_set().contains(flag)


def visit(root, limit, report=None):
    pending = [(root, 0)]
    for _ in range(limit):
        if not pending:
            break
        node, depth = pending.pop()
        yield node, depth
        if node.get_role() == Atspi.Role.PASSWORD_TEXT:
            continue
        if depth < 20:
            pending.extend((child, depth + 1) for child in reversed(list(children(node))))
        elif report is not None and node.get_child_count():
            report["truncated"] = True
    if report is not None and pending:
        report["truncated"] = True


def describe(node, depth):
    actions = node.get_action_iface()
    secret = node.get_role() == Atspi.Role.PASSWORD_TEXT
    return {
        "path": node.path, "pid": node.get_process_id(), "depth": depth, "name": "" if secret else (node.get_name() or "")[:200],
        "role": node.get_role_name(), "enabled": state(node, Atspi.StateType.ENABLED),
        "showing": state(node, Atspi.StateType.SHOWING),
        "checked": state(node, Atspi.StateType.CHECKED),
        "selected": state(node, Atspi.StateType.SELECTED),
        "focused": state(node, Atspi.StateType.FOCUSED),
        "editable": not secret and bool(node.get_editable_text_iface()),
        "actions": [actions.get_action_name(i) for i in range(min(actions.get_n_actions(), 16))]
        if actions else [],
    }


def bounds(node):
    try:
        rect = node.get_component_iface().get_extents(Atspi.CoordType.SCREEN)
        if rect.width > 0 and rect.height > 0 and min(rect.x, rect.y) > -2147483648:
            return dict(x=rect.x, y=rect.y, width=rect.width, height=rect.height)
    except Exception:
        pass
    return None


def observe(root, request):
    name = request.get("name", "").casefold()
    role = request.get("role", "").casefold()
    text_limit = max(0, min(request.get("textLimit", 0), 512))
    nodes, parents = [], []
    report = {"nodes": nodes, "truncated": False, "scanned": 0}
    remaining = 900000  # Leave room in the helper's 1 MiB stdout buffer.
    for node, depth in visit(root, request["limit"], report):
        report["scanned"] += 1
        del parents[depth:]
        parent = parents[-1] if parents else None
        parents.append(None)
        item = describe(node, depth)
        if name not in item["name"].casefold() or (role and role != item["role"].casefold()):
            continue
        if request.get("interactive") and not (item["editable"] or item["actions"]):
            continue
        item.update(parentId=parent, bounds=bounds(node))
        if text_limit and node.get_role() != Atspi.Role.PASSWORD_TEXT:
            try:
                reader = node.get_text_iface()
                if reader:
                    count = reader.get_character_count()
                    if count >= 0:
                        value = Atspi.Text.get_text(reader, 0, min(count, text_limit))
                        if value is not None:
                            item.update(text=value[:text_limit], textTruncated=count > text_limit)
            except Exception:
                pass
        remaining -= len(json.dumps(item)) + 2
        if remaining < 0:
            report["truncated"] = True
            break
        nodes.append(item)
        parents[-1] = len(nodes)
    return report


def execute(request):
    Atspi.init()
    Atspi.set_timeout(600, 1200)
    root = find_window(request["window"])
    if request["operation"] == "observe":
        return observe(root, request)
    expected = request["node"]
    for node, depth in visit(root, request["limit"]):
        if node.path == expected["path"] and node.get_process_id() == expected["pid"]:
            break
    else:
        raise ValueError("The element is no longer available. Observe the window again.")
    current = describe(node, depth)
    if any(current[key] != expected[key] for key in ("name", "role", "actions")):
        raise ValueError("The element changed. Observe the window again.")
    if request["operation"] == "state":
        return {key: current[key] for key in ("enabled", "showing", "checked", "selected", "focused", "editable")}
    if not current["enabled"] or not current["showing"]:
        raise ValueError("The element is not enabled and showing.")
    if request["operation"] in ("set_text", "insert_text"):
        text = request["text"]
        if not current["editable"] or not node.get_text_iface():
            raise ValueError("The element has no readable editable text interface.")
        insert = request["operation"] == "insert_text"
        start, previous = 0, 0
        if insert:
            reader = node.get_text_iface()
            previous = reader.get_character_count()
            start = reader.get_caret_offset()
            if not 0 <= start <= previous or reader.get_n_selections() != 0:
                raise ValueError("Insertion requires a known caret and no active selection.")
        writer = node.get_editable_text_iface()
        try:
            if insert:
                accepted = writer.insert_text(start, text, len(text.encode("utf-8")))
            else:
                accepted = writer.set_text_contents(text)
        except Exception:
            return {"dispatched": None}
        if not accepted:
            return {"dispatched": True, "rejected": True}
        try:
            reader = node.get_text_iface()
            count = reader.get_character_count()
            if count < 0:
                verified = None
            elif count != previous + len(text):
                verified = False
            else:
                actual = Atspi.Text.get_text(reader, start, start + len(text))
                verified = None if actual is None else actual == text
        except Exception:
            verified = None
        return {"dispatched": True, "verified": verified}
    action = request["action"]
    if action not in current["actions"]:
        raise ValueError("Choose an action from the current observation.")
    expected_state = request.get("expectState")
    flags = {"checked": Atspi.StateType.CHECKED, "selected": Atspi.StateType.SELECTED,
             "focused": Atspi.StateType.FOCUSED}
    if expected_state is not None and expected_state not in flags:
        raise ValueError("Unsupported expected state.")
    try:
        accepted = node.get_action_iface().do_action(current["actions"].index(action))
    except Exception:
        return {"dispatched": None}
    if not accepted:
        return {"dispatched": True, "rejected": True}
    if expected_state is None:
        return {"dispatched": True}
    try:
        node.clear_cache()
        states = node.get_state_set()
        verified = None if states.contains(Atspi.StateType.DEFUNCT) else states.contains(flags[expected_state])
    except Exception:
        verified = None
    return {"dispatched": True, "verified": verified}


def serve(lines, write, executor):
    """Handle line-delimited requests in one long-lived helper process."""
    for line in lines:
        text = line.strip()
        if not text:
            continue
        try:
            envelope = json.loads(text)
            request = envelope["request"]
            request_id = envelope.get("id")
        except Exception:
            write({"error": "Invalid AT-SPI request envelope."})
            continue
        try:
            result = executor(request)
            response = {"id": request_id, "response": result}
        except ValueError as error:
            response = {"id": request_id, "error": str(error), "refused": True}
        except Exception:
            response = {"id": request_id, "error": "AT-SPI could not inspect the target."}
        write(response)


if __name__ == "__main__":
    if sys.argv[1:] == ["--probe"]:
        Atspi.set_timeout(600, 1200)
        if Atspi.init() == 0 and Atspi.get_desktop(0) is not None:
            print("available")
        else:
            print("unavailable")
        sys.exit()
    if sys.argv[1:] == ["--persistent"]:
        serve(sys.stdin, lambda payload: print(json.dumps(payload), flush=True), execute)
        sys.exit()
    try:
        print(json.dumps(execute(json.load(sys.stdin))))
    except ValueError as error:
        print(json.dumps({"error": str(error), "refused": True}))
    except Exception:
        print(json.dumps({"error": "AT-SPI could not inspect the target."}))
