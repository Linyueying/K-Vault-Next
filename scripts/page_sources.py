"""Read the real single-entry component descriptors for existing Python source checks.

Run Node once per checker, not once per page. A missing module/check input fails rather
than quietly skipping the page. The generated inspection view is never written or served.
"""
from functools import lru_cache
import json
from pathlib import Path
import subprocess


@lru_cache(maxsize=1)
def pages():
    script = Path(__file__).resolve().with_name('source-pages.mjs')
    return json.loads(subprocess.check_output(['node', str(script)], cwd=script.parent.parent))


def read_page(name):
    return pages()[name]
