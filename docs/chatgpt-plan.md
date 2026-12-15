# Use a ChatGPT plan for CRM replies

This fork supports [Sign in with ChatGPT for local open-source apps](https://developers.openai.com/siwc/token-sharing-open-source). Use a private installation with one trusted organization. Its CRM reply classification and message drafts consume the signed-in account's plan, including background jobs and requests by other members. CRM prompts can include contact data, conversations and knowledge documents. Confirm you can share them before enabling this.

The overlay disables these two actions for other organizations. There is no automatic OpenRouter fallback. Settings → AI provider still controls OpenRouter for call transcripts, referral extraction and other AI features. A single reply can also trigger separate referral extraction. Existing sending, subscription and unsubscribe rules still apply. The plan integration uses the public Responses API with streaming and storage disabled. AgentSDR can still retain CRM results and request metadata locally.

## Local Docker setup

Use Compose 2.24.4 or later. From the fork root, keep the same Compose project name throughout. Set up the normal AgentSDR .env first, including stable random secrets and a local APP_URL matching PORT. Keep the app bound to loopback. Use an isolated database without active outreach jobs when testing.

```sh
sdr_compose() {
  docker compose -p agentsdr-chatgpt -f docker-compose.yml -f docker-compose.build.yml -f docker-compose.chatgpt.yml "$@"
}
sdr_compose config -q
sdr_compose up -d --build app
```

Open APP_URL (default http://localhost:3000), complete initial setup, then identify the intended organization.

```sh
sdr_compose exec -T db psql -U agentsdr -d agentsdr -c 'SELECT id, name FROM organizations ORDER BY name'
```

Set CHATGPT_ORG_ID in .env to that exact UUID. The overlay sets CRM_AI_PROVIDER=chatgpt. Until login and model selection are complete, CRM plan requests will fail closed.

```sh
sdr_compose run --rm --no-deps -p 127.0.0.1:1455:1455 chatgpt login
sdr_compose run --rm --no-deps chatgpt models
```

Open the printed loopback link on the Docker host within five minutes. Select your account and workspace and authorize plan use. If you signed in without enabling plan use, repeat the login command with `consent` in place of `login` before listing models. Set CHATGPT_MODEL in .env to the first column of the desired model line. Apply both settings with:

```sh
sdr_compose up -d --no-deps --force-recreate app
```

The chatgpt-state volume holds the installation ID, registration and owner-only OAuth file. Protect it like a credential. Do not copy it between hosts, commit it or paste its contents into logs. No API key or Codex session is needed. The app rotates tokens on demand. If authorization expires, repeat login. If the plan limit is reached, wait for it to reset. The CLI uses the existing registration on subsequent sign-ins.

## Disconnect

```sh
sdr_compose run --rm --no-deps chatgpt logout
```

Logout attempts revocation and removes local tokens. If revocation fails, revoke access in ChatGPT settings. The volume retains the host ID and client binding. To restore OpenRouter for CRM, first configure its BYOK connection and default model, then recreate the app without the ChatGPT overlay. The base Compose file publishes on all interfaces by default, so retain a local port override if needed. Avoid `down -v`, which also deletes the database.
