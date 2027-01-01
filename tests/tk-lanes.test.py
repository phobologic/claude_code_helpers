#!/usr/bin/env python3
"""Tests for bin/tk-lanes, run against throwaway ticket directories.

Run: python3 tests/tk-lanes.test.py
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "tk-lanes"

CRITERIA = "## Acceptance Criteria\n- When a thing happens, the system shall answer\n"


def ticket(tid, body="", *, status="open", deps=(), tags=(), parent="", priority=2, kind="task"):
    front = [
        "---",
        f"id: {tid}",
        f"status: {status}",
        f"deps: [{', '.join(deps)}]",
        "links: []",
        f"type: {kind}",
        f"priority: {priority}",
    ]
    if parent:
        front.append(f"parent: {parent}")
    front.append(f"tags: [{', '.join(tags)}]")
    front.append("---")
    return "\n".join(front) + f"\n# Title of {tid}\n\n{body}\n"


def files(owns="", touches=""):
    lines = ["## Files"]
    if owns:
        lines.append(f"- **Owns**: {owns}")
    if touches:
        lines.append(f"- **Touches**: {touches}")
    return "\n".join(lines) + "\n\n" + CRITERIA


class LanesTest(unittest.TestCase):
    def run_lanes(self, tickets, *args):
        with tempfile.TemporaryDirectory() as folder:
            for tid, text in tickets.items():
                Path(folder, f"{tid}.md").write_text(text)
            env = {**os.environ, "TICKETS_DIR": folder}
            return subprocess.run(
                [sys.executable, str(SCRIPT), *args], env=env, capture_output=True, text=True
            )

    def lanes(self, tickets, *args):
        done = self.run_lanes(tickets, *args, "--json")
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def ids(self, entries):
        return [entry["id"] for entry in entries]

    def test_tickets_with_their_own_files_run_side_by_side(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/a.py, tests/test_a.py")),
            "t-b": ticket("t-b", files("src/b.py")),
        })
        self.assertEqual(self.ids(got["now"]), ["t-a", "t-b"])
        self.assertEqual(got["hold"], [])

    def test_two_owners_of_one_file_are_held_apart_higher_priority_first(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/shared.py"), priority=2),
            "t-b": ticket("t-b", files("src/shared.py, src/b.py"), priority=1),
        })
        self.assertEqual(self.ids(got["now"]), ["t-b"])
        self.assertEqual(got["hold"][0]["id"], "t-a")
        self.assertEqual(got["hold"][0]["behind"], "t-b")
        self.assertEqual(got["hold"][0]["files"], ["src/shared.py"])

    def test_an_owner_and_a_toucher_of_one_file_collide_either_way_round(self):
        for first, second in (("t-a", "t-b"), ("t-b", "t-a")):
            got = self.lanes({
                first: ticket(first, files("src/registry.py"), priority=1),
                second: ticket(second, files("src/x.py", touches="src/registry.py"), priority=2),
            })
            self.assertEqual(self.ids(got["now"]), [first])
            self.assertEqual(self.ids(got["hold"]), [second])

    def test_two_touchers_of_one_file_run_side_by_side(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/a.py", touches="index.html (one script line), CHANGELOG.md")),
            "t-b": ticket("t-b", files("src/b.py", touches="index.html, CHANGELOG.md")),
        })
        self.assertEqual(self.ids(got["now"]), ["t-a", "t-b"])
        self.assertEqual(got["now"][0]["touches"], ["CHANGELOG.md", "index.html"])

    def test_a_held_ticket_holds_nothing_back_itself(self):
        # t-b is held behind t-a; t-c shares a file only with t-b, so it still runs.
        got = self.lanes({
            "t-a": ticket("t-a", files("src/one.py"), priority=1),
            "t-b": ticket("t-b", files("src/one.py, src/two.py"), priority=2),
            "t-c": ticket("t-c", files("src/two.py"), priority=3),
        })
        self.assertEqual(self.ids(got["now"]), ["t-a", "t-c"])
        self.assertEqual(self.ids(got["hold"]), ["t-b"])

    def test_an_open_dep_waits_and_a_closed_or_missing_one_does_not(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/a.py")),
            "t-b": ticket("t-b", files("src/b.py"), deps=["t-a"]),
            "t-c": ticket("t-c", files("src/c.py"), deps=["t-done", "t-gone"]),
            "t-done": ticket("t-done", files("src/d.py"), status="closed"),
        })
        self.assertEqual(self.ids(got["now"]), ["t-a", "t-c"])
        self.assertEqual(got["waiting"][0]["id"], "t-b")
        self.assertEqual(got["waiting"][0]["on"], ["t-a"])
        self.assertEqual(got["now"][0]["waiters"], 1)

    def test_the_ticket_more_others_wait_on_goes_first_at_equal_priority(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/shared.py")),
            "t-b": ticket("t-b", files("src/shared.py")),
            "t-c": ticket("t-c", files("src/c.py"), deps=["t-b"]),
        })
        self.assertEqual(self.ids(got["now"]), ["t-b"])
        self.assertEqual(self.ids(got["hold"]), ["t-a"])

    def test_a_ticket_in_progress_keeps_its_files_over_a_higher_priority(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/shared.py"), priority=3, status="in_progress"),
            "t-b": ticket("t-b", files("src/shared.py"), priority=0),
        })
        self.assertEqual(self.ids(got["now"]), ["t-a"])
        self.assertEqual(self.ids(got["hold"]), ["t-b"])

    def test_gate_tags_go_to_needs_you_and_epics_are_left_out(self):
        got = self.lanes({
            "t-e": ticket("t-e", kind="epic"),
            "t-a": ticket("t-a", "Decide the wording.", tags=["decision"], parent="t-e"),
            "t-b": ticket("t-b", files("src/b.py"), tags=["needs-human"], parent="t-e"),
            "t-c": ticket("t-c", files("src/c.py"), deps=["t-a"], parent="t-e"),
        })
        self.assertEqual(self.ids(got["needs_you"]), ["t-a", "t-b"])
        self.assertEqual(got["needs_you"][0]["tags"], ["decision"])
        self.assertEqual(got["now"], [])
        self.assertEqual(self.ids(got["waiting"]), ["t-c"])
        # A decision ticket is a question, not work: its format is not checked.
        self.assertEqual(got["format"], [])

    def test_an_epic_argument_takes_tickets_below_it_at_any_depth_only(self):
        got = self.lanes({
            "t-e": ticket("t-e", kind="epic"),
            "t-s": ticket("t-s", kind="epic", parent="t-e"),
            "t-a": ticket("t-a", files("src/a.py"), parent="t-e"),
            "t-b": ticket("t-b", files("src/b.py"), parent="t-s"),
            "t-z": ticket("t-z", files("src/z.py")),
        }, "t-e")
        self.assertEqual(self.ids(got["now"]), ["t-a", "t-b"])

    def test_format_names_what_a_ticket_lacks(self):
        got = self.lanes({
            "t-a": ticket("t-a", "Do the thing.\n"),
            "t-b": ticket("t-b", "## Files\n- **Owns**: src/b.py\n"),
            "t-c": ticket("t-c", files("src/c.py")),
        })
        missing = {entry["id"]: entry["missing"] for entry in got["format"]}
        self.assertEqual(missing, {
            "t-a": ["no Owns or Touches line", "no acceptance criteria"],
            "t-b": ["no acceptance criteria"],
        })
        # A ticket with nothing declared still runs: it collides with nothing known.
        self.assertEqual(self.ids(got["now"]), ["t-a", "t-b", "t-c"])

    def test_prose_notes_and_line_numbers_are_not_paths(self):
        body = (
            "## Files\n"
            "- **Owns**: `src/a.py`:12-40 (the parser), tests/test_a.py.\n"
            "- **Touches**: none\n\n" + CRITERIA +
            "\n## Notes\n\n**2026-01-01**\n\n**Owns**: src/quoted.py\n"
        )
        got = self.lanes({"t-a": ticket("t-a", body)})
        self.assertEqual(got["now"][0]["owns"], ["src/a.py", "tests/test_a.py"])
        self.assertEqual(got["now"][0]["touches"], [])

    def test_an_older_files_line_counts_as_owned(self):
        old = "**Files**: src/a.py:10, src/b.py\n**Acceptance Criteria**:\n- WHEN x THEN y\n"
        got = self.lanes({
            "t-a": ticket("t-a", old, priority=1),
            "t-b": ticket("t-b", files("src/c.py", touches="src/b.py")),
        })
        self.assertEqual(got["now"][0]["owns"], ["src/a.py", "src/b.py"])
        self.assertEqual(self.ids(got["hold"]), ["t-b"])
        self.assertEqual(got["format"], [])

    def test_a_file_three_tickets_own_is_contended_whatever_their_state(self):
        got = self.lanes({
            "t-a": ticket("t-a", files("src/hot.py, src/pair.py")),
            "t-b": ticket("t-b", files("src/hot.py, src/pair.py"), deps=("t-x",)),
            "t-c": ticket("t-c", files("src/hot.py"), tags=("decision",)),
            "t-d": ticket("t-d", files("src/d.py", touches="src/hot.py")),
            "t-e": ticket("t-e", files("src/hot.py"), status="closed"),
            "t-x": ticket("t-x", files("src/x.py")),
        })
        self.assertEqual(
            got["contended"],
            [{"file": "src/hot.py", "owners": ["t-a", "t-b", "t-c"], "at_once": 3}],
        )

    def test_contended_leaves_out_owners_a_dep_already_orders(self):
        chain = {
            "t-a": ticket("t-a", files("src/hot.py")),
            "t-b": ticket("t-b", files("src/hot.py"), deps=("t-a",)),
            # Waits on t-b through t-mid, which does not own the file.
            "t-c": ticket("t-c", files("src/hot.py"), deps=("t-mid",)),
            "t-mid": ticket("t-mid", files("src/mid.py"), deps=("t-b",)),
            "t-d": ticket("t-d", files("src/hot.py")),
        }
        self.assertEqual(self.lanes(chain)["contended"], [])
        got = self.lanes({**chain, "t-e": ticket("t-e", files("src/hot.py"))})
        self.assertEqual(got["contended"][0]["at_once"], 3)
        self.assertEqual(len(got["contended"][0]["owners"]), 5)

    def test_contended_counts_owners_that_all_wait_on_one_first_owner(self):
        got = self.lanes({
            "t-first": ticket("t-first", files("src/hot.py")),
            "t-a": ticket("t-a", files("src/hot.py"), deps=("t-first",)),
            "t-b": ticket("t-b", files("src/hot.py"), deps=("t-first",)),
            "t-c": ticket("t-c", files("src/hot.py"), deps=("t-first",)),
            "t-d": ticket("t-d", files("src/hot.py"), deps=("t-c",)),
        })
        self.assertEqual(got["contended"][0]["at_once"], 3)

    def test_contended_counts_only_tickets_in_scope_and_shows_in_text(self):
        tickets = {
            "t-epic": ticket("t-epic", kind="epic"),
            "t-a": ticket("t-a", files("src/hot.py"), parent="t-epic"),
            "t-b": ticket("t-b", files("src/hot.py"), parent="t-epic"),
            "t-c": ticket("t-c", files("src/hot.py")),
        }
        self.assertEqual(self.lanes(tickets, "t-epic")["contended"], [])
        done = self.run_lanes(tickets)
        self.assertIn("Contended (1):", done.stdout)
        self.assertIn("src/hot.py  3 tickets, 3 could run at once: t-a, t-b, t-c", done.stdout)

    def test_text_output_and_errors(self):
        done = self.run_lanes({
            "t-a": ticket("t-a", files("src/shared.py"), priority=1),
            "t-b": ticket("t-b", files("src/shared.py")),
        })
        self.assertEqual(done.returncode, 0)
        self.assertIn("Side by side now (1):", done.stdout)
        self.assertIn("behind t-a: src/shared.py", done.stdout)
        unknown = self.run_lanes({"t-a": ticket("t-a", files("src/a.py"))}, "t-nope")
        self.assertEqual(unknown.returncode, 2)
        self.assertIn("no ticket t-nope", unknown.stderr)


if __name__ == "__main__":
    unittest.main()
