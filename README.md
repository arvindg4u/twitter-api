> [!NOTE]
> https://github.com/d60/twitter_login (under development)

## MCP Server (use from any AI agent)

This repo serves a **production MCP server** with 30 tools, running on **Cloudflare Workers
(free tier)** — no Render, no container, no long-lived process. The Worker owns the whole
server: Streamable HTTP transport, OAuth + a static bearer, and the X engine itself (a
TypeScript port of `twikit`). See [`docs/CLOUDFLARE.md`](docs/CLOUDFLARE.md) for the design,
why it is TypeScript, and how to deploy it.

- **Read:** `search_tweets`, `search_users`, `get_user`, `get_user_tweets`,
  `get_tweet`, `get_tweet_replies`, `get_trends`, `get_followers`,
  `get_following`, `get_user_likes`, `get_home_timeline`, `get_mentions`,
  `get_notifications`, `get_bookmarks`
- **Write:** `post_tweet`, `reply_to_tweet`, `quote_tweet`,
  `create_poll_tweet`, `delete_tweet`, `like_tweet`, `unlike_tweet`,
  `retweet`, `unretweet`, `follow_user`, `unfollow_user`, `send_dm`,
  `bookmark_tweet`, `unbookmark_tweet`, `upload_media`,
  `post_tweet_with_media`

Just call them — auth lives server-side (the account's cookies are a Worker secret).

**OAuth connector** (Claude, ChatGPT, Inspector): add the connector URL; the client signs you in
through the `twitter-mcp-auth` Worker with a connector password.

**Static bearer** (`mcp.json`), for a script or a client that only sends a header:
```json
{
  "mcpServers": {
    "twitter-api": {
      "type": "http",
      "url": "https://twitter-mcp.<subdomain>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer <MCP_BEARER_TOKEN>" }
    }
  }
}
```

The tool surface is generated from the Python server (`mcp_surface.py` → `cloudflare/mcp/src/tools.json`)
with a `--check` drift gate, so the two cannot disagree.

**Trends response shape:** `GET /trends` and the `get_trends` MCP tool return
`[{rank, name, tweet_count}]` in X's own order (`rank` 1 = top). `tweet_count`
is `null`: X stopped reporting per-trend volume (the raw `tweet_volume` field
comes back null from the API), so `rank` is what you order by.

<img src="https://i.imgur.com/iJe6rsZ.png"  width="500">



![Number of GitHub stars](https://img.shields.io/github/stars/d60/twikit)
![GitHub commit activity](https://img.shields.io/github/commit-activity/m/d60/twikit)
![Version](https://img.shields.io/pypi/v/twikit?label=PyPI)
[![Tweet](https://img.shields.io/twitter/url/http/shields.io.svg?style=social)](https://twitter.com/intent/tweet?text=Create%20your%20own%20Twitter%20bot%20for%20free%20with%20%22Twikit%22!%20%23python%20%23twitter%20%23twikit%20%23programming%20%23github%20%23bot&url=https%3A%2F%2Fgithub.com%2Fd60%2Ftwikit)
[![Discord](https://img.shields.io/badge/Discord-%235865F2.svg?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/nCrByrr8cX)
[![BuyMeACoffee](https://img.shields.io/badge/-buy_me_a%C2%A0coffee-gray?logo=buy-me-a-coffee)](https://www.buymeacoffee.com/d60py)

[[日本語](https://github.com/d60/twikit/blob/main/README-ja.md)]
[[中文](https://github.com/d60/twikit/blob/main/README-zh.md)]


# Twikit <img height="35"  src="https://i.imgur.com/9HSdIl4.png"  valign="bottom">

A Simple Twitter API Scraper

You can use functions such as posting or searching for tweets without an API key using this library.

- [Documentation (English)](https://twikit.readthedocs.io/en/latest/twikit.html)


🔵 [Discord](https://discord.gg/nCrByrr8cX)

> [!NOTE]
> Released twikit_grok an extension for using Grok AI with Twikit.  
> For more details, visit: https://github.com/d60/twikit_grok.




## Features

### No API Key Required

This library uses scraping and does not require an API key.

### Free

This library is free to use.


## Functionality

By using Twikit, you can access functionalities such as the following:

-  Create tweets

-  Search tweets

-  Retrieve trending topics

- etc...



## Installing

```bash

pip install twikit

```



## Quick Example

**Define a client and log in to the account.**

```python
import asyncio
from twikit import Client

USERNAME = 'example_user'
EMAIL = 'email@example.com'
PASSWORD = 'password0000'

# Initialize client
client = Client('en-US')

async def main():
    await client.login(
        auth_info_1=USERNAME,
        auth_info_2=EMAIL,
        password=PASSWORD,
        cookies_file='cookies.json'
    )

asyncio.run(main())
```

**Create a tweet with media attached.**

```python
# Upload media files and obtain media_ids
media_ids = [
    await client.upload_media('media1.jpg'),
    await client.upload_media('media2.jpg')
]

# Create a tweet with the provided text and attached media
await client.create_tweet(
    text='Example Tweet',
    media_ids=media_ids
)

```

**Search the latest tweets based on a keyword**
```python
tweets = await client.search_tweet('python', 'Latest')

for tweet in tweets:
    print(
        tweet.user.name,
        tweet.text,
        tweet.created_at
    )
```

**Retrieve user tweets**
```python
tweets = await client.get_user_tweets('123456', 'Tweets')

for tweet in tweets:
    print(tweet.text)
```

**Send a dm**
```python
await client.send_dm('123456789', 'Hello')
```

**Get trends**
```python
await client.get_trends('trending')
```

More Examples: [examples](https://github.com/d60/twikit/tree/main/examples) <br>

## Contributing

If you encounter any bugs or issues, please report them on [issues](https://github.com/d60/twikit/issues).


If you find this library useful, consider starring this repository⭐️
