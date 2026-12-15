"""Regenerate the generated test fixtures from the current code.

    python scripts/update_fixtures.py          # rewrite tests/fixtures/*.json
    python scripts/update_fixtures.py --check  # only report which fixtures are out of date

api-contract.json: OpenAPI paths/components and the SQLite schema (tests/test_contracts.py).
mv2-fields.json: GET /api/mv2/fields, which follows the 【字段】 declarations in mv2-*.txt (tests/test_mv2.py).
Review the resulting git diff: it should contain only the change you intended.
"""
import argparse
import json
from pathlib import Path
import sys
import tempfile

from fastapi.testclient import TestClient

from videoreplicator.config import Config, initialize
from videoreplicator.storage import Store
from videoreplicator.web import create_app

FIXTURES = Path(__file__).resolve().parent.parent / "tests" / "fixtures"


def contract(app, config_path):
    openapi = app.openapi()
    paths = {
        path: {method: {key: operation[key] for key in ("operationId", "parameters", "requestBody", "responses") if key in operation}
               for method, operation in methods.items()}
        for path, methods in openapi["paths"].items()
    }
    with Store(Config(config_path).data).connect() as con:
        database = [list(row) for row in con.execute(
            "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")]
    return {"paths": paths, "components": openapi["components"], "database": database}, 2


def fields(app):
    return TestClient(app).get("/api/mv2/fields").json(), 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="report stale fixtures without writing")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        config_path = initialize(Path(tmp) / "config.toml")
        app = create_app(config_path, start_worker=False)
        generated = {"api-contract.json": contract(app, config_path), "mv2-fields.json": fields(app)}
        stale = []
        for name, (data, indent) in generated.items():
            path = FIXTURES / name
            if json.loads(path.read_text(encoding="utf-8")) == data:
                continue
            stale.append(name)
            if not args.check:
                path.write_text(json.dumps(data, ensure_ascii=False, indent=indent) + "\n", encoding="utf-8", newline="\n")
        verb = "out of date" if args.check else "rewritten"
        print(f"{verb}: {', '.join(stale)}" if stale else "fixtures are up to date")
        return 1 if args.check and stale else 0


if __name__ == "__main__":
    sys.exit(main())
