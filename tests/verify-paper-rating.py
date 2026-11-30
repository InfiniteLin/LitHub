"""Rating API and persistence checks, using an isolated library."""
import contextlib
import json
import os
from pathlib import Path
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "backend"))
(root / "tmp").mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(prefix="rating-api-", dir=root / "tmp") as directory, contextlib.ExitStack() as cleanup:
    base = Path(directory)
    data = base / "data"
    data.mkdir()
    (data / "library.json").write_text(json.dumps({
        "papers": {"legacy": {"id": "legacy", "title": "Legacy paper", "authors": "Example Author",
                              "added": "2026-01-01", "fav": False, "tags": []}},
        "tasks": {}, "settings": {},
    }), encoding="utf-8")
    os.environ.update(LITHUB_DATA_DIR=str(data), LITHUB_PROGRAM_DIR=str(base),
                      LITHUB_PDF_DEFAULT_DIR=str(base / "pdfs"))
    from fastapi.testclient import TestClient
    from main import app, store
    from store import Store
    import search_index

    cleanup.callback(search_index.close)
    client = TestClient(app)
    cleanup.callback(client.close)
    endpoint = "/api/papers/legacy"
    assert store.get_paper("legacy")["rating"] == 0
    assert client.get("/api/papers").json()[0]["rating"] == 0
    original = store.get_paper("legacy")
    for value in [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 0]:
        result = client.patch(endpoint, json={"rating": value})
        assert result.status_code == 200, result.text
        assert result.json()["rating"] == value
        assert Store().get_paper("legacy")["rating"] == value
    for value in [-0.5, 5.5, 2.2, "invalid"]:
        assert client.patch(endpoint, json={"rating": value}).status_code == 422
        assert store.get_paper("legacy")["rating"] == 0
    assert client.patch(endpoint, json={"rating": None}).status_code == 200
    assert client.patch("/api/papers/missing", json={"rating": 4}).status_code == 404
    assert store.get_paper("legacy") == original
    source = base / "new.pdf"
    source.write_bytes(b"isolated test PDF")
    added = store.add_paper(source, "new.pdf", 1, "New paper")
    assert added["rating"] == Store().get_paper(added["id"])["rating"] == 0
    print("PASS legacy defaults, half stars, clear rating, validation, restart persistence and unchanged metadata")
