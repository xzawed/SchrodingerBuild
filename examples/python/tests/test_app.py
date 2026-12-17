from pathlib import Path

import pytest

# The app imports six, which only the build installs (into out/deps), so these tests use the standard library.
ROOT = Path(__file__).resolve().parent.parent


def test_canary_is_bundled():
    assert (ROOT / "app" / "canary.txt").read_text(encoding="utf-8").strip()


# The M12 e2e (T2) commits fail-canary.txt next to requirements.txt; its text becomes the failure message.
def test_fails_with_the_fail_canary():
    fail = ROOT / "fail-canary.txt"
    if fail.exists():
        pytest.fail(fail.read_text(encoding="utf-8").strip())
