# Repository Guidelines

## Project Structure & Module Organization

- `twikit/` contains the Python package. Start with `twikit/client/` for authenticated API and GraphQL calls; `twikit/guest/` handles unauthenticated access.
- Domain models such as `tweet.py`, `user.py`, and `message.py` live at the package root. Shared helpers and request fields belong in `twikit/utils.py` and `twikit/constants.py`.
- `app.py` defines the FastAPI REST service, while `twitter_mcp.py` defines MCP tools. Keep service orchestration out of the `twikit` package.
- `examples/` contains runnable scripts; `docs/` contains Sphinx sources; dependency lists are in `requirements.txt`.

## Build, Test, and Development Commands

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app:app --reload                 # REST API
python twitter_mcp.py                    # Local MCP server (stdio)
make -C docs html                        # Build documentation
python -m compileall -q twikit app.py twitter_mcp.py
```

The package has no separate build step; `setup.py` defines its PyPI metadata. Production uses the Docker image and `uvicorn app:app`.

## Coding Style & Naming Conventions

Use Python 3.11-compatible syntax and PEP 8 with four-space indentation. Prefer `snake_case` for functions, variables, and parameters; use `PascalCase` for classes and modules containing model classes. Add type hints to new interfaces and use `async`/`await` consistently with neighboring code. Keep line lengths reasonable and match surrounding quote and spacing choices. No formatter or linter is currently configured.

## Testing Guidelines

There is no automated test framework or coverage requirement. Run the compile check above for every change, then exercise affected REST/MCP flows against a disposable account when credentials are available. Update `examples/` behavior when public client usage changes, and run the documentation build for `docs/` edits. Never include real accounts, cookies, or tokens in tests.

## Commit & Pull Request Guidelines

Use short, imperative subjects with the repository’s scope prefix where applicable: `user/tweets:`, `MCP:`, or `README:`. A PR should explain the user-visible change, call out affected endpoints/tools, list validation performed, and link an issue when one exists. Include reproducible steps or response examples for API behavior; use screenshots only when the UI or documentation visibly changes.

## Security & Configuration

Configure authentication through environment variables such as `API_KEY`, `COOKIES_JSON`, and `TWITTER_*`. Do not commit `cookies.json`, credentials, session headers, or generated secrets; keep write endpoints protected in deployment.
