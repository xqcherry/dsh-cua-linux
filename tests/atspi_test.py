"""Offline helper tests: replace GI and never open a desktop connection."""
import runpy
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import MagicMock, patch

gi = MagicMock()
gi.repository.Atspi.Text.get_text.side_effect = lambda reader, start, end: reader.get_text(start, end)
with patch.dict("sys.modules", {"gi": gi, "gi.repository": gi.repository}):
    execute = runpy.run_path(str(Path(__file__).parents[1] / "lib/atspi.py"))["execute"]


class EvidenceTest(TestCase):
    def setUp(self):
        self.node = node = MagicMock(path="/one")
        node.get_process_id.return_value = 11
        attrs = {"name": "", "role": "box", "actions": ["click"],
                 "editable": True, "enabled": True, "showing": True}
        self.request = dict(window={}, limit=1, node=dict(attrs, path="/one", pid=11))
        mock = patch.dict(execute.__globals__, find_window=lambda _: node, describe=lambda *_: attrs)
        mock.start()
        self.addCleanup(mock.stop)

    def test_text(self):
        reader = self.node.get_text_iface.return_value
        reader.get_character_count.return_value = 2
        reader.get_text.side_effect = ["中文", "其他", None, RuntimeError()]
        for expected in [True, False, None, None]:
            result = execute(dict(self.request, operation="set_text", text="中文"))
            self.assertEqual(result, {"dispatched": True, "verified": expected})

    def test_insert_refuses_selection_and_does_not_replay(self):
        reader = self.node.get_text_iface.return_value
        reader.get_caret_offset.return_value = 1
        reader.get_character_count.return_value = 2
        reader.get_n_selections.return_value = 1
        writer = self.node.get_editable_text_iface.return_value
        request = dict(self.request, operation="insert_text", text="中🙂")
        with self.assertRaises(ValueError):
            execute(request)
        writer.insert_text.assert_not_called()
        reader.get_n_selections.return_value = 0
        writer.insert_text.side_effect = RuntimeError()
        self.assertEqual(execute(request), {"dispatched": None})
        writer.insert_text.assert_called_once_with(1, "中🙂", 7)
        writer.set_text_contents.assert_not_called()

    def test_state(self):
        states = self.node.get_state_set.return_value
        states.contains.side_effect = [False, True, False, False, True]
        for expected in [True, False, None]:
            result = execute(dict(self.request, operation="action", action="click", expectState="checked"))
            self.assertEqual(result, {"dispatched": True, "verified": expected})
        self.assertEqual(self.node.get_action_iface.return_value.do_action.call_count, 3)

    def test_invalid_state_never_dispatched(self):
        with self.assertRaises(ValueError):
            execute(dict(self.request, operation="action", action="click", expectState="unknown"))
        self.node.get_action_iface.return_value.do_action.assert_not_called()


class ObservationTest(TestCase):
    def setUp(self):
        self.observe = execute.__globals__["observe"]
        self.root = self.control("container", "frame")
        self.field = self.control("Editor", "text")
        self.secret = self.control("private", "password text")
        self.secret.get_role.return_value = gi.repository.Atspi.Role.PASSWORD_TEXT
        self.root.get_child_count.return_value = 2
        self.root.get_child_at_index.side_effect = [self.field, self.secret].__getitem__

    def control(self, name, role):
        node = MagicMock(path="/mock/" + role)
        node.get_name.return_value = name
        node.get_process_id.return_value = 1
        node.get_role_name.return_value = role
        node.get_role.return_value = 1
        node.get_action_iface.return_value = None
        node.get_editable_text_iface.return_value = role == "text"
        node.get_state_set.return_value.contains.return_value = True
        node.get_child_count.return_value = 0
        node.get_text_iface.return_value = None
        rect = node.get_component_iface.return_value.get_extents.return_value
        rect.x, rect.y, rect.width, rect.height = 10, 20, 40, 50
        return node

    def test_privacy_and_parent_links(self):
        view = self.observe(self.root, {"limit": 3, "textLimit": 2})
        self.assertFalse(view["truncated"])
        root, field, secret = view["nodes"]
        self.assertIsNone(root["parentId"])
        self.assertEqual(field["parentId"], 1)
        self.assertEqual(field["bounds"]["x"], 10)
        self.assertEqual(secret["name"], "")
        self.assertNotIn("text", secret)
        self.secret.get_text_iface.assert_not_called()
        self.secret.get_name.assert_not_called()
        self.secret.get_child_count.assert_not_called()

    def test_bounded_filter(self):
        reader = MagicMock()
        reader.get_character_count.return_value = 3
        reader.get_text.return_value = "中文"
        self.field.get_text_iface.return_value = reader
        view = self.observe(self.root, dict(limit=2, name="DIT", role="Text", interactive=True, textLimit=2))
        self.assertTrue(view["truncated"])
        self.assertEqual(view["scanned"], 2)
        field, = view["nodes"]
        self.assertEqual(field["text"], "中文")
        self.assertTrue(field["textTruncated"])
        self.assertIsNone(field["parentId"])
        reader.get_text.assert_called_once_with(0, 2)


class ServeTest(TestCase):
    def setUp(self):
        self.serve = execute.__globals__["serve"]

    def test_persistent_protocol_handles_multiple_requests_and_errors(self):
        def executor(request):
            if request.get("fail") == "refused":
                raise ValueError("bad request")
            if request.get("fail") == "generic":
                raise RuntimeError("boom")
            return {"echo": request["value"]}

        lines = [
            '{"id": 1, "request": {"value": "a"}}',
            "",
            '{"id": 2, "request": {"fail": "refused"}}',
            '{"id": 3, "request": {"fail": "generic"}}',
            "not json",
            '{"id": 4, "request": {"value": "b"}}',
        ]
        responses = []
        self.serve(lines, responses.append, executor)
        self.assertEqual(responses[0], {"id": 1, "response": {"echo": "a"}})
        self.assertEqual(responses[1], {"id": 2, "error": "bad request", "refused": True})
        self.assertEqual(responses[2], {"id": 3, "error": "AT-SPI could not inspect the target."})
        self.assertEqual(responses[3], {"error": "Invalid AT-SPI request envelope."})
        self.assertEqual(responses[4], {"id": 4, "response": {"echo": "b"}})


if __name__ == "__main__":
    main()
