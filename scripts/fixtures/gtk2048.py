#!/usr/bin/env python3
"""Small deterministic 2048 window for the isolated AT-SPI integration check."""
import random
import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk  # noqa: E402

SIZE = 4


def set_accessible_name(widget, name):
    try:
        widget.get_accessible().set_name(name)
    except Exception:
        pass


class Game(Gtk.Window):
    def __init__(self):
        super().__init__(title="2048 测试")
        self.set_border_width(12)
        self.connect("destroy", Gtk.main_quit)
        self.board = [0] * SIZE * SIZE
        self.score = 0
        self.moves = 0
        self.started = False
        self.rng = random.Random(2048)

        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.add(box)
        box.pack_start(Gtk.Label(label="2048 桌面测试"), False, False, 0)

        player_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        box.pack_start(player_row, False, False, 0)
        player_row.pack_start(Gtk.Label(label="玩家:"), False, False, 0)
        self.entry = Gtk.Entry()
        self.entry.set_width_chars(16)
        set_accessible_name(self.entry, "玩家名")
        player_row.pack_start(self.entry, False, False, 0)

        self.autosave = Gtk.CheckButton(label="自动保存")
        set_accessible_name(self.autosave, "自动保存")
        box.pack_start(self.autosave, False, False, 0)

        self.start_button = Gtk.Button(label="开始游戏")
        set_accessible_name(self.start_button, "开始游戏")
        self.start_button.connect("clicked", self.on_start)
        box.pack_start(self.start_button, False, False, 0)

        self.reset_button = Gtk.Button(label="重置")
        set_accessible_name(self.reset_button, "重置")
        self.reset_button.connect("clicked", self.on_reset)
        box.pack_start(self.reset_button, False, False, 0)

        controls = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        box.pack_start(controls, False, False, 0)
        for direction, label in [("left", "向左"), ("right", "向右"), ("up", "向上"), ("down", "向下")]:
            button = Gtk.Button(label=label)
            set_accessible_name(button, label)
            button.connect("clicked", self.on_move, direction)
            controls.pack_start(button, False, False, 0)

        self.status = Gtk.Label()
        box.pack_start(self.status, False, False, 0)
        self.set_status("等待开始")

        self.board_label = Gtk.Label()
        set_accessible_name(self.board_label, "棋盘 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0")
        box.pack_start(self.board_label, False, False, 0)

        grid = Gtk.Grid()
        grid.set_row_spacing(4)
        grid.set_column_spacing(4)
        self.tiles = []
        for index in range(SIZE * SIZE):
            tile = Gtk.Label(label="")
            tile.set_size_request(48, 48)
            set_accessible_name(tile, f"格子{index + 1}")
            grid.attach(tile, index % SIZE, index // SIZE, 1, 1)
            self.tiles.append(tile)
        box.pack_start(grid, False, False, 0)
        self.show_all()

    def set_status(self, text):
        self.status.set_text(text)
        set_accessible_name(self.status, text)

    def render(self):
        for index, tile in enumerate(self.tiles):
            tile.set_text(str(self.board[index]) if self.board[index] else "")
        summary = ",".join(str(value) for value in self.board)
        self.board_label.set_text(summary)
        set_accessible_name(self.board_label, f"棋盘 {summary}")

    def spawn(self):
        empty = [index for index, value in enumerate(self.board) if value == 0]
        if not empty:
            return
        index = empty[self.rng.randrange(len(empty))]
        self.board[index] = 2 if self.rng.random() < 0.9 else 4

    def on_start(self, _button):
        self.rng = random.Random(2048)
        self.board = [0] * SIZE * SIZE
        self.score = 0
        self.moves = 0
        self.started = True
        self.spawn()
        self.spawn()
        self.render()
        self.set_status("游戏进行中")

    def on_reset(self, _button):
        self.rng = random.Random(2048)
        self.board = [0] * SIZE * SIZE
        self.score = 0
        self.moves = 0
        self.started = False
        self.entry.set_text("")
        self.autosave.set_active(False)
        self.render()
        self.set_status("等待开始")

    @staticmethod
    def slide(values):
        vals = [value for value in values if value]
        out = []
        gained = 0
        index = 0
        while index < len(vals):
            if index + 1 < len(vals) and vals[index] == vals[index + 1]:
                value = vals[index] * 2
                out.append(value)
                gained += value
                index += 2
            else:
                out.append(vals[index])
                index += 1
        while len(out) < SIZE:
            out.append(0)
        return out, gained

    def line_coords(self, direction, line):
        coords = []
        for i in range(SIZE):
            if direction == "left":
                row, col = line, i
            elif direction == "right":
                row, col = line, SIZE - 1 - i
            elif direction == "up":
                row, col = i, line
            else:
                row, col = SIZE - 1 - i, line
            coords.append(row * SIZE + col)
        return coords

    def on_move(self, _button, direction):
        if not self.started:
            self.set_status("请先开始")
            return
        next_board = list(self.board)
        changed = False
        gained = 0
        for line in range(SIZE):
            coords = self.line_coords(direction, line)
            values, line_gain = self.slide([self.board[index] for index in coords])
            gained += line_gain
            for i, index in enumerate(coords):
                if next_board[index] != values[i]:
                    changed = True
                next_board[index] = values[i]
        if not changed:
            self.set_status("无效移动")
            return
        self.board = next_board
        self.score += gained
        self.moves += 1
        self.spawn()
        self.render()
        self.set_status(f"移动次数 {self.moves}")


if __name__ == "__main__":
    window = Game()
    Gtk.main()
