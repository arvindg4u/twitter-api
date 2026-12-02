"""What a remote MCP client may do — a GENERATED surface, not a hand-kept list.

`twitter_mcp.py` is the ONE implementation: 30 tools over twikit (X scraping + writes
through a single connected account). The Cloudflare Worker in `cloudflare/mcp` is
deliberately the thinnest possible layer over it — an MCP *connector* a client adds by
URL. It carries no X logic: it serves this surface and forwards every `tools/call` to
the backend, so a tool's description, its argument names and its types cannot disagree
between the Python server and the Worker.

The compiled artifact (`cloudflare/mcp/src/tools.json`) is generated from the live
server here and committed; `--check` fails when it drifts, the same shape the sibling
`open-websearch` and `DigitalTwin` deployments use.

Run from the repo root, inside the project venv:

    python mcp_surface.py            # regenerate cloudflare/mcp/src/tools.json
    python mcp_surface.py --check    # exit non-zero if it is stale
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, Dict, List

#: The server identity the Worker advertises (matches twikit's own naming).
SERVER_NAME = "twitter-api"
SERVER_TITLE = "Twitter API"
SERVER_VERSION = "1.0.0"

#: Read once by the client when it opens the server (the SDK's `instructions`). Every
#: claim here is drawn from `docs/MCP_RELIABILITY.md`, which is itself verified live.
INSTRUCTIONS = (
    "X (Twitter) data and posting over a single connected account; auth lives "
    "server-side, so tools take no credentials. "
    "Reads (search_tweets, search_users, get_user, get_user_tweets, get_tweet, "
    "get_tweet_replies, get_trends, get_followers, get_following, get_user_likes, "
    "get_home_timeline, get_mentions, get_notifications, get_bookmarks) are safe to "
    "retry once on a transport/5xx/429 error. "
    "Writes are NOT idempotent except like_tweet, retweet, follow_user, bookmark_tweet "
    "and their inverses (those check state first and are safe to retry): a timeout on "
    "post_tweet, reply_to_tweet, quote_tweet, create_poll_tweet or send_dm may mean the "
    "write SUCCEEDED, so re-read before retrying. "
    "upload_media accepts an image URL (raster only; <=5 MB, GIF <=15 MB) and returns a "
    "media_id for post_tweet_with_media. "
    "`count` is enforced server-side. get_trends returns X's own ordering as `rank`; "
    "tweet_count is null upstream. get_notifications may include recommendation entries "
    "that carry no inlined profile — treat an empty or unexpected result as "
    "informational, not as a hard dependency."
)

ARTIFACT = Path(__file__).resolve().parent / "cloudflare" / "mcp" / "src" / "tools.json"


def _annotations(name: str) -> Dict[str, Any]:
    """MCP tool hints derived from the tool's own shape (never hand-maintained).

    `readOnlyHint` lets a client skip a confirmation prompt for a pure read; a read is
    exactly a `search_*`/`get_*` tool here. `destructiveHint` marks the one tool that
    permanently removes content the account owns.
    """
    read_only = name.startswith("get_") or name.startswith("search_")
    return {
        "readOnlyHint": read_only,
        "destructiveHint": name == "delete_tweet",
        "openWorldHint": True,
    }


def _surface() -> List[Dict[str, Any]]:
    """The live tool surface, taken from the server itself (not from the source text)."""
    import twitter_mcp  # imported here so `--help`/import of this module stays cheap

    tools = twitter_mcp.mcp._tool_manager._tools  # name -> Tool
    out: List[Dict[str, Any]] = []
    for name, tool in tools.items():
        dumped = tool.model_dump()
        schema = dict(dumped.get("parameters") or {})
        # The SDK stamps a title on the synthesized arguments object; MCP clients do not
        # need it, and keeping the shape to type/properties/required keeps the diff small.
        schema.pop("title", None)
        schema.setdefault("type", "object")
        schema.setdefault("properties", {})
        schema.setdefault("required", [])
        out.append({
            "name": name,
            "description": str(dumped.get("description") or ""),
            "inputSchema": schema,
            "annotations": _annotations(name),
        })
    return out


def tools() -> List[Dict[str, Any]]:
    surface = _surface()
    if not surface:
        raise ValueError("no tools were found on twitter_mcp.mcp")
    names = [tool["name"] for tool in surface]
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        raise ValueError(f"an MCP tool is declared twice: {duplicates}")
    return surface


def compile_json() -> Dict[str, Any]:
    surface = tools()
    return {
        "_generated": "from mcp_surface.py — do not hand-edit",
        "server": {"name": SERVER_NAME, "title": SERVER_TITLE, "version": SERVER_VERSION},
        "instructions": INSTRUCTIONS,
        "tool_count": len(surface),
        "tools": surface,
    }


def render() -> str:
    return json.dumps(compile_json(), indent=2, ensure_ascii=False, sort_keys=False) + "\n"


def write(path: Path = ARTIFACT) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(render())
    return path


def check(path: Path = ARTIFACT) -> str:
    """`""` when the committed artifact matches the live server, else the reason."""
    if not path.exists():
        return f"{path} is missing — run: python mcp_surface.py"
    if path.read_text() != render():
        return (f"{path} is STALE — it no longer matches twitter_mcp.py. "
                f"Regenerate it: python mcp_surface.py")
    return ""


if __name__ == "__main__":
    import sys

    if "--check" in sys.argv:
        problem = check()
        if problem:
            print(problem)
            raise SystemExit(1)
        print(f"{ARTIFACT} matches twitter_mcp.py ({len(tools())} tools)")
    else:
        print(f"wrote {write()} ({len(tools())} tools)")
