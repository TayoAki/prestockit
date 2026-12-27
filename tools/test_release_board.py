"""Local-only CLI regression tests. Run python3 tools/test_release_board.py."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("release-board.py")
TICKET = """# Test {number} · <script>alert(1)</script>

Status: claimed
Type: task
Owner: Research
Release: prestockit-beta
Stage: active

Is it verified?

## Acceptance

- [ ] First
- [ ] Second

## Boundary

Offline

## Comments

- Claimed
"""


class ReleaseBoard(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "QA tickets"
        (self.root / "issues").mkdir(parents=True)
        self.output = self.root.parent / "board.html"
        self.map = self.root / "map.md"
        self.map.write_text("# Map\n\n## Decisions so far\n- Prior\n\n## Fog\nOpen\n")
        for n in range(356, 363):
            self.ticket(n).write_text(TICKET.format(number=n))
        self.cmd = [sys.executable, str(SCRIPT), "--root", str(self.root), "--output", str(self.output)]

    def ticket(self, number):
        return self.root / "issues" / f"{number}-test.md"

    def cli(self, *args, success=True):
        before = {p: p.read_bytes() for p in self.root.rglob("*.md")}
        result = subprocess.run(self.cmd + list(args), text=True, capture_output=True)
        self.assertEqual(result.returncode, 0 if success else 2, result.stderr)
        if not success or not args:
            self.assertEqual(before, {p: p.read_bytes() for p in self.root.rglob("*.md")})

    def test_snapshot_is_read_only_and_offline(self):
        self.cli()
        html = self.output.read_text()
        self.assertIn("0 of 14 checks verified", html)
        self.assertIn('href="QA%20tickets/issues/359-test.md"', html)
        self.assertEqual(html.count("<article "), 7)
        self.assertNotIn("<script>alert(1)", html)
        self.assertIn("default-src 'none'", html)
        self.assertEqual(self.output.stat().st_mode & 0o077, 0)

    def test_stages_history_evidence_and_map(self):
        update = ["update", "359"]
        self.cli(*update, "--event", "Waiting for QA", "--stage", "waiting")
        self.cli(*update, "--check", "2", "--evidence", "2 tests passed", "--stage", "verify")
        text = self.ticket(359).read_text()
        self.assertIn("Stage: verify", text)
        self.assertIn("- [ ] First\n- [x] Second", text)
        self.assertRegex(text, r"\d{4}-\d\d-\d\d · Check 2 · 2 tests passed")
        self.cli(*update, "--check", "1", "--evidence", "Validated", "--stage", "done", "--answer", "Done locally")
        text = self.ticket(359).read_text()
        self.assertIn("Status: resolved", text)
        self.assertIn("Stage: done", text)
        self.assertIn("Waiting for QA", text)
        self.assertTrue(text.endswith("## Answer\n\nDone locally\n"))
        self.assertIn("- Prior\n- [359](issues/359-test.md) Done locally\n\n## Fog", self.map.read_text())
        self.assertIn("1 of 7 tickets resolved", self.output.read_text())
        self.cli(*update, "--stage", "active", success=False)

    def test_invalid_transitions_change_nothing(self):
        for args in [
            ("--stage", "done", "--answer", "Too early"),
            ("--stage", "done"),
            ("--answer", "Missing status"),
            ("--check", "1"),
            ("--check", "3", "--evidence", "Missing item"),
            ("--event", "line\n## Answer"),
            ("--event", "    "),
        ]:
            self.cli("update", "359", *args, success=False)
        self.cli("update", "359", "--check", "1", "--check", "2", "--evidence", "Verified")
        self.cli("update", "359", "--stage", "done", success=False)
        self.map.write_text("Invalid map")
        self.cli("update", "359", "--stage", "done", "--answer", "Test passed", success=False)

    def test_blockers_follow_tracker_status(self):
        path = self.ticket(358)
        path.write_text(path.read_text().replace("Type: task", "Type: task\nBlocked by: 357"))
        self.cli("update", "358", "--event", "Awaiting #357", "--stage", "waiting")
        self.assertIn('class="gate">Waiting for', self.output.read_text())
        self.cli("update", "358", "--check", "1", "--evidence", "Blocked", success=False)
        self.cli("update", "357", "--check", "1", "--check", "2", "--evidence", "Passed",
                 "--stage", "done", "--answer", "Verified")
        self.assertNotIn('class="gate">Waiting for', self.output.read_text())
        self.cli("update", "358", "--stage", "active")

    def test_concurrent_updates_preserve_events(self):
        workers = [subprocess.Popen(self.cmd + ["update", "356", "--event", f"Worker {n}"],
                                    stdout=subprocess.DEVNULL) for n in range(3)]
        self.assertEqual([worker.wait() for worker in workers], [0, 0, 0])
        self.assertEqual(self.ticket(356).read_text().count("Worker "), 3)

    def test_blank_private_tracker_in_a_fresh_clone(self):
        root = self.root.parent / "local"
        self.cmd = [sys.executable, str(SCRIPT), "--root", str(root)]
        self.cli("init")
        self.root = root
        snapshot = root / "PreStockIt-Launch-Board.html"
        self.assertIn("0 of 21 checks verified", snapshot.read_text())
        self.assertEqual(len(list(root.glob("issues/*.md"))), 7)
        self.assertTrue((root / "map.md").exists())
        for path in [root, *root.rglob("*")]:
            self.assertEqual(path.stat().st_mode & 0o077, 0)
        self.cli("update", "357", "--event", "Keep existing work")
        self.cli("init", success=False)
        self.assertIn("Keep existing work", snapshot.read_text())

    def finish(self, n):
        self.cli("update", str(n), "--check", "1", "--check", "2",
                 "--evidence", "Checked", "--stage", "done", "--answer", f"Passed {n}")

    def test_reopen_requires_a_reason_and_keeps_decision_history(self):
        self.finish(357)
        self.cli("reopen", "357", success=False)
        self.cli("reopen", "357", "--reason", "Changed configuration")
        reopened = self.ticket(357).read_text()
        self.assertIn("Status: claimed", reopened)
        self.assertIn("Stage: active", reopened)
        self.assertEqual(reopened.count("- [ ]"), 2)
        self.assertIn("Changed configuration", reopened)
        self.assertIn("Passed 357", reopened)
        self.assertIn("Check 1 · Checked", reopened)
        self.assertNotIn("## Answer", reopened)
        self.assertNotIn("issues/357-test.md", self.map.read_text())
        self.assertIn("- Prior\n\n## Fog", self.map.read_text())
        self.assertIn("0 of 7 tickets resolved", self.output.read_text())
        self.cli("reopen", "357", "--reason", "Again", success=False)
        self.finish(357)
        self.assertEqual(self.map.read_text().count("issues/357-test.md"), 1)

    def test_reopen_dependents_first_and_restore_dependency_block(self):
        path = self.ticket(358)
        path.write_text(path.read_text().replace("Type: task", "Type: task\nBlocked by: 357"))
        self.finish(357)
        self.finish(358)
        reopen = ["reopen", "357", "--reason", "Regression"]
        self.cli(*reopen, success=False)
        self.cli("reopen", "358", "--reason", "Needs prerequisite recheck")
        self.cli(*reopen)
        self.assertIn('data-stage="waiting" id="t358"', self.output.read_text())
        self.cli("update", "358", "--check", "1", "--evidence", "Still blocked", success=False)
        self.finish(357)
        self.assertIn('data-stage="active" id="t358"', self.output.read_text())

    def test_cycle_and_invalid_output_cannot_partially_update_tracker(self):
        self.cli("--output", str(self.root / "missing" / "board.html"),
                 "update", "359", "--event", "Must not persist", success=False)
        for n, dep in ((357, 358), (358, 357)):
            path = self.ticket(n)
            path.write_text(path.read_text().replace("Type: task", f"Type: task\nBlocked by: {dep}"))
        self.cli("update", "359", "--event", "Malformed graph", success=False)

    def test_external_dependency_reopened_outside_board(self):
        old = self.root / "issues/01-legacy.md"
        old.write_text("# Initial task\n\nStatus: resolved\n")
        path = self.ticket(358)
        path.write_text(path.read_text().replace("Type: task", "Type: task\nBlocked by: 01"))
        self.finish(358)
        for n in [359, 360]:
            path = self.ticket(n)
            path.write_text(path.read_text().replace("Type: task", "Type: task\nBlocked by: 358"))
        self.finish(359)
        old.write_text("# Initial task\n\nStatus: claimed\n")
        self.cli()
        self.assertIn("0 of 7 tickets resolved", self.output.read_text())
        self.assertIn("0 of 14 checks verified", self.output.read_text())
        self.assertIn('data-stage="waiting" id="t360"', self.output.read_text())
        self.cli("update", "360", "--check", "1", "--evidence", "Blocked", success=False)
        self.cli("reopen", "359", "--reason", "Dependency changed")
        self.cli("reopen", "358", "--reason", "Earlier check reopened")
        self.assertIn('data-stage="waiting" id="t358"', self.output.read_text())
        self.assertNotIn("Status: resolved", self.ticket(358).read_text())


if __name__ == "__main__":
    unittest.main()
