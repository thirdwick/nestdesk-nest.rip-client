# Nest Desk

Nest Desk is an independent dashboard for the [nest.rip API](https://nest.rip/api/docs). It brings file browsing and uploads, folders, short links, email aliases, domain lookup, and an API explorer into one self-hosted web app.

## Deploy to Cloudflare Workers

You need Node.js/npm, a Cloudflare account, and (for OAuth) a nest.rip OAuth application.

1. Clone this repository and log in to Cloudflare:

   ```sh
   npx wrangler@latest login
   ```

2. Deploy once to create the Worker and get its HTTPS URL:

   ```sh
   npx wrangler@latest deploy
   ```

   The URL will be shown in the output, usually `https://nest-desk.<your-account>.workers.dev/`.

3. In `wrangler.jsonc`, set `NESTRIP_CLIENT_ID` to your OAuth application's client ID and set `OAUTH_REDIRECT_URI` to the exact deployed URL, including its trailing slash. If you use a custom domain, configure it for the Worker and use that HTTPS URL instead.
4. In the nest.rip OAuth application settings, register the same redirect URI. In the app, open **Connection settings → OAuth setup** and use the same client ID.
5. Add the client secret as an encrypted Worker secret. Wrangler prompts for the value; do not put it in source code or `wrangler.jsonc`:

   ```sh
   npx wrangler@latest secret put NESTRIP_CLIENT_SECRET
   ```

6. Deploy the updated configuration:

   ```sh
   npx wrangler@latest deploy
   ```

The app's redirect URI is derived from the current HTTPS site URL. The Worker accepts same-origin requests, so no domain-specific values need to be edited in `app.js` or `worker.js`.

Cloudflare guides: [Workers custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), [static assets](https://developers.cloudflare.com/workers/static-assets/), and [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## Run locally

With Python 3 installed, run:

```sh
python server.py
```

Open <http://127.0.0.1:8000>. Local mode sends real requests to your nest.rip account, so uploads and deletions affect real data. The local server does not implement OAuth code exchange; use an API key or an already-issued OAuth token. Domain listing requires an API key even when OAuth is used for other requests. Account permissions, file-type rules, and per-file upload limits are still enforced by nest.rip.

## Notes

- `nestrip-api.json` supplies the API explorer and local server configuration.
- API keys and OAuth access tokens are stored in the current browser tab's session storage. Never commit credentials.
- This project is independent and is not affiliated with nest.rip.

## License

[MIT](LICENSE)
