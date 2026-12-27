"""Repository-owned source views for static Python checks; never served."""
from functools import lru_cache
import json
from pathlib import Path
import subprocess


@lru_cache(maxsize=1)
def pages():
    script = Path(__file__).resolve().with_name('source-pages.mjs')
    return json.loads(subprocess.check_output(['node', str(script), '--with-historic'], cwd=script.parent.parent))


def read_page(name):
    return pages()[name]
