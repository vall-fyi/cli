# @vall.fyi/env

`vall-env`: variables from [vAll Env](https://env.vall.fyi) into processes, CI jobs and `.env` files. It is `vall env`
from the [vall CLI](https://vall.fyi/docs/platform/cli) on its own: one JavaScript file, Node ≥ 18 or Bun, no dependencies.

```sh
export VALL_ENV_API_KEY=vk_live_…          # an API key from Env → Settings → API keys (read only is enough to run)
npx @vall.fyi/env run -p shop -e prod -- node server.js
npx @vall.fyi/env export -p shop -e prod > .env
npx @vall.fyi/env get DATABASE_URL -p shop -e prod
```

Commands: `run -- CMD`, `export`, `get KEY`, `ls`, `set KEY=VALUE`, `unset KEY`, `import FILE`, `projects`, `envs`,
`whoami`. Project and env: `-p`/`-e`, `VALL_ENV_PROJECT`/`VALL_ENV_ENV`, or `.vall-env.json` in the repo.

CI without a stored key (GitHub Actions, GitLab, Bitbucket): `--oidc --org <handle>` swaps the pipeline's OIDC identity token for a
short-lived token; add a rule on accounts.vall.fyi → your org → CI access ([setup](https://vall.fyi/docs/platform/ci-access/)).

```sh
npx @vall.fyi/env run --oidc --org acme -p shop -e prod -- ./deploy.sh   # GitHub: permissions: id-token: write
                                                                         # GitLab: id_tokens: { VALL_ID_TOKEN: { aud: https://accounts.vall.fyi } }
```

Credentials otherwise: `VALL_ENV_API_KEY`, then `VALL_API_KEY`. Without a key it uses the session `vall login` saved, if any.

Guide: https://vall.fyi/docs/env/guides/ci · Also as a static binary: `curl -fsSL https://vall.fyi/install.sh | sh -s -- --env-only`
