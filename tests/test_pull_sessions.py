import contextlib
import io
import tempfile
import unittest
from pathlib import Path

from pull_sessions import read_links, sid_from


class SidFromTests(unittest.TestCase):
    def test_extracts_session_id_from_direct_url(self):
        url = "https://claude.ai/code/session_AbC123xyz?share=true"

        self.assertEqual(sid_from(url), "session_AbC123xyz")


class ReadLinksTests(unittest.TestCase):
    def test_accepts_direct_urls_and_removes_duplicates(self):
        first = "https://claude.ai/code/session_first"
        second = "https://claude.ai/code/session_second"

        self.assertEqual(read_links([first, second, first]), [first, second])

    def test_reads_urls_from_file_and_ignores_blank_lines(self):
        first = "https://claude.ai/code/session_first"
        second = "https://claude.ai/code/session_second"
        with tempfile.TemporaryDirectory() as temp_dir:
            links_file = Path(temp_dir) / "links.txt"
            links_file.write_text(
                f"\n  {first}  \n\n{second}\n   \n",
                encoding="utf-8",
            )

            self.assertEqual(read_links([str(links_file)]), [first, second])

    def test_skips_invalid_inputs_and_reports_them(self):
        stderr = io.StringIO()

        with contextlib.redirect_stderr(stderr):
            links = read_links(["not-a-url", "ftp://example.com/session"])

        self.assertEqual(links, [])
        self.assertIn("skipping 'not-a-url'", stderr.getvalue())
        self.assertIn("skipping 'ftp://example.com/session'", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
