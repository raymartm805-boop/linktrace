# Telegram One-Time GPS Consent Bot

A separate consent-first Telegram bot and HTTPS web page for one-time location sharing. It does not track anyone in the background.

## Railway variables

- `BOT_TOKEN`: token from @BotFather (secret; do not commit it)
- `ADMIN_TELEGRAM_ID`: your numeric Telegram user ID
- `DATABASE_URL`: reference to the Railway Postgres connection string
- `BASE_URL`: public HTTPS Railway domain
- `LINK_TTL_MINUTES`: optional, default 30, allowed 5–1440
- `PORT`: supplied by Railway

## Bot commands

- `/start` or `/help`
- `/myid`
- `/newlink` (admin only)

## Privacy and security

- The recipient sees a disclosure and must press the consent button and grant browser GPS permission.
- Each random token is stored as a SHA-256 hash, expires, and is accepted once.
- Precise coordinates are automatically cleared 24 hours after sharing.
- Serve only over HTTPS. Keep all credentials private.
- Run only one app replica because Telegram long polling is used.

## Setup

Create a bot with @BotFather, set its token in Railway as a secret variable, message the bot with /start, retrieve your numeric ID with /myid, then set ADMIN_TELEGRAM_ID.