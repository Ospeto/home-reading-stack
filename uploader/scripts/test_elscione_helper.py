import io
import json
import sys
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest.mock import patch

import elscione_helper as helper


class ManifestTest(unittest.TestCase):
    def manifest(self, count):
        items = [{"href": f"Atlas Volume {i}.epub"} for i in range(1, count + 1)]
        out, err = io.StringIO(), io.StringIO()
        with (
            patch.object(helper, "create_session") as create,
            patch.object(helper, "ensure_authenticated_session"),
            patch.object(sys, "argv", ["helper", "manifest", "https://elsci.one/Atlas/"]),
            redirect_stdout(out), redirect_stderr(err),
            self.assertRaises(SystemExit) as exit_status,
        ):
            response = create.return_value.post.return_value
            response.status_code = 200
            response.text = ""
            response.json.return_value = {"items": items}
            helper.main()
        return exit_status.exception.code, json.loads(out.getvalue()), err.getvalue()

    def test_part_subtitle_does_not_change_volume_identity(self):
        for title, part in [("Volume 16 - The Half-Elf Demigod Part 2", None), ("Part 2 Volume 16", 2)]:
            with self.subTest(title=title):
                result = helper.parse_volume_info(f"Overlord {title}.epub")
                self.assertEqual(result, {"volume": 16, "part": part})

    def test_full_inventory(self):
        for count in (60, 500):
            with self.subTest(count=count):
                code, result, err = self.manifest(count)
                self.assertEqual(code, 0, err)
                self.assertEqual(result["totalCount"], count)
                self.assertEqual([v["volumeNumber"] for v in result["volumes"]], list(range(1, count + 1)))
                self.assertEqual(result["volumes"][-1]["filename"], f"Atlas Volume {count}.epub")

    def test_reject_501_without_partial_inventory(self):
        code, result, err = self.manifest(501)
        self.assertEqual(code, 1, err)
        self.assertFalse(result["success"])
        self.assertNotIn("volumes", result)
        self.assertIn("500", result["error"])
        self.assertIn(result["error"], err)


if __name__ == "__main__":
    unittest.main()
