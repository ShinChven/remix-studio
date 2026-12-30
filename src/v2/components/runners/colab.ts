export const COLAB_URL = 'https://colab.research.google.com/#create=true';
export const RUNNER_REPOSITORY = 'https://github.com/ShinChven/remix-runner';

/** The names the notebook reads from Colab's Secrets. They are also the runner's environment variables. */
export const COLAB_SECRETS = {
  server: 'REMIX_RUNNER_SERVER',
  clientId: 'REMIX_RUNNER_CLIENT_ID',
  secret: 'REMIX_RUNNER_CLIENT_SECRET',
} as const;

const INSTALL = `!pip install -q uv \\
  && rm -rf /content/remix-runner \\
  && git clone -q --depth 1 ${RUNNER_REPOSITORY}.git /content/remix-runner \\
  && cd /content/remix-runner \\
  && uv sync --extra cuda --no-dev \\
  && uv run --no-sync remix-runner start`;
const MODEL = '--deploy minimax-h3-image@int8-cuda --source huggingface';

/**
 * One notebook cell that installs the runner and starts it. The model downloads
 * while the runner shows a link and waits to be authorized. Keep both cells the
 * same as the ones in the Remix Runner README.
 */
export const colabCell = (server: string) => `${INSTALL} --server ${server} \\
    ${MODEL}`;

/** The same with a client ID and secret from Colab's Secrets. It holds no credential, so a shared notebook gives nothing away. */
export const COLAB_SECRETS_CELL = `import os
from google.colab import userdata

for name in (${Object.values(COLAB_SECRETS).map((name) => `"${name}"`).join(', ')}):
    os.environ[name] = userdata.get(name)

${INSTALL} \\
    ${MODEL}`;
