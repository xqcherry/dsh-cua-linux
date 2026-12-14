"""Offline helper tests: replace GI and never open a desktop connection."""
import runpy
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import MagicMock, patch

gi = MagicMock()
with patch.dict("sys.modules", {"gi": gi, "gi.repository": gi.repository}):
    execute = runpy.run_path(str(Path(__file__).parents[1] / "lib/atspi.py"))["execute"]


class EvidenceTest(TestCase):
    def setUp(self):
        self.node = node = MagicMock(path="/one")
        node.get_process_id.return_value = 11
        attrs = {"name": "", "role": "box", "actions": ["click"],
                 "editable": True, "enabled": True, "showing": True}
        self.request = dict(window={}, limit=1, node=dict(attrs, path="/one", pid=11))
        execute.__globals__.update(find_window=lambda _: node, describe=lambda *_: attrs)

    def test_text(self):
        reader = self.node.get_text_iface.return_value
        reader.get_character_count.return_value = 2
        reader.get_text.side_effect = ["中文", "其他", None, RuntimeError()]
        for expected in [True, False, None, None]:
            result = execute(dict(self.request, operation="set_text", text="中文"))
            self.assertEqual(result, {"dispatched": True, "verified": expected})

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


if __name__ == "__main__":
    main()
