# Authorizing a Runner

::: info Requires 2.11.0 or later
If **Connected apps → Runners** is absent, check the [installed version](/operations/upgrading#_2-11-0). New to Runner? Start with the [overview](/integrations/runner). Already connected? [Choose a model and run a job](/integrations/runner-jobs).
:::

[Choose a platform and install a model](/integrations/runner#what-you-need) first. The **Your computer** example in Studio uses the Mac model. Linux users should follow the [CUDA instructions](/integrations/runner#linux-with-nvidia). Colab users can [start with the notebook cell](#on-google-colab).

## Choose the server address

Use the address **as seen from the Runner machine**. Check the server shown in the dialog before copying a command.

- `https://studio.example.com` works if the machine can reach that Studio site. Include a port if your site uses one.
- `http://localhost:3000` works when Studio is on the same machine. On another computer, localhost points to that computer. Plain HTTP is allowed only for local loopback addresses.
- `http://192.168.1.20:3000` will be rejected. Use the reachable HTTPS origin. Leave off paths like `/runners`, query strings and fragments. If the address redirects, use the destination origin.

## Choose how to connect

| | Through a link | With a client ID and secret |
| :--- | :--- | :--- |
| **How** | Open the link from the runner and choose **Authorize** | You create the credential in Remix Studio and give it to the runner |
| **Access ends** | After the time you choose, 30 days by default | When revoked or replaced |
| **Best for** | Your own computers, and Colab | Machines that must start without anyone there |

::: warning Before granting access
Only authorize a machine you just started and trust. Check the Studio account, name and hardware. That machine can receive prompts and reference files for matching jobs on your account and [cache references locally](/concepts/storage#files-on-a-runner). If you did not start it, choose **Cancel**. Keep authorization links, secrets and notebook output private.
:::

## Authorize through a link

On Linux, prefix each command with `uv run --no-sync` in the Runner repository. For example, use `uv run --no-sync remix-runner start`.

1. On the machine, substitute your Studio address in this command.

   ```bash
   remix-runner register --server https://studio.example.com
   ```

2. It shows a link. Open it in any browser, on this machine or another one, and sign in if asked.
3. Check that the name and hardware on the page are those of the machine you are connecting.
4. Under **Access ends after**, choose 7 days, 30 days, 90 days, 1 year or never.
5. Choose **Authorize**. The runner notices within a few seconds and saves its own credential.
6. Registration creates the credential. Start the worker and leave it running.

   ```bash
   remix-runner start
   ```

You can also skip `register`: `remix-runner start --server https://studio.example.com` shows the same link when the runner has no access yet, then goes online by itself once you authorize it.

A link works once and for 30 minutes. If it expires before you open it, the runner shows a new one and keeps waiting. **Cancel** on the page declines the request and ends the wait.

Under **Connected apps → Runners**, look for your machine and [verify its model](/integrations/runner-jobs#get-a-model-into-the-picker). If you chose **never**, there is no expiry date.

### On Google Colab

Open Studio at its public HTTPS address. In **Connected apps → Runners → Add runner → Google Colab**, choose **Open Colab**. In the notebook, use **Runtime → Change runtime type** to select an L4 or A100 and high RAM. [Check the runtime requirements](/integrations/runner#what-you-need). A T4 is too small for this model.

::: warning Before running the cell
Colab uses paid compute units, even while idle. The cell replaces `/content/remix-runner` with a fresh checkout. Save anything you need from that folder elsewhere first. A fresh session downloads the model again (about 47.5 GB). The link-based cell contains your server address. Keep its authorization output private.
:::

Choose **Copy the code**, paste it into one cell and run it. Open the link in the output, verify the machine and account, then choose **Authorize**. The download runs while you authorize. Studio can show **Idle** and **No model is ready** together. Wait for the model count, then [follow one image](/integrations/runner-jobs#follow-one-image).

Keep the cell running through the upload. Stop it to take the worker offline and end the runtime when finished to avoid idle compute charges. For link-based access, authorize each fresh session. It can take over an earlier offline Colab runner. Check the queue for unfinished work before submitting another job.

## Use a client ID and secret

1. Open **Connected apps → Runners → Add runner** and choose **Use a client ID and secret**.
2. Name the runner and choose **Create**.
3. Copy the secret. It is shown only once.
4. On the machine, run the command shown in the dialog and enter the secret when asked:

   ```bash
   remix-runner register --server https://studio.example.com --client-id runner_…
   ```

For a machine where nobody can type, set `REMIX_RUNNER_SERVER`, `REMIX_RUNNER_CLIENT_ID` and `REMIX_RUNNER_CLIENT_SECRET` in its environment instead.

Run `remix-runner start` and [check the model list](/integrations/runner-jobs#get-a-model-into-the-picker). For a persistent Colab credential, use [Colab Secrets](https://github.com/ShinChven/remix-runner/blob/main/docs/setup-colab.md#without-a-link) and the matching cell. Keep secrets out of notebook text.

Each credential is for one machine at a time. Add another runner for a second machine.

## When access ends

**Connected apps → Runners** shows **Access until** with the date. The runner itself warns during the last three days. After that, the list shows **Access expired** and the runner can no longer sign in.

To renew it, authorize it again on the same machine. Wait for any current job to finish first. Renewal replaces the previous secret immediately and returns a running job to the queue.

- Run `remix-runner start`, which shows a new link, or `remix-runner register`.
- If it runs as a background service on a Mac, run `remix-runner register`. The service goes online again within two minutes.

You can renew early. The machine keeps its existing entry in your list.

## Start and end frames

The video example is now in [Run a job → Start and end frames](/integrations/runner-jobs#start-and-end-frames). Use it to make a clip that opens or closes on a chosen picture.

## Take access away

For a planned retirement, choose **Pause** in the machine's menu under **Connected apps → Runners** and wait for current work to finish. Check that another machine can take any remaining drafts or jobs. Removing access leaves local credentials, model files and [cached references](/concepts/storage#files-on-a-runner) on the machine.

Open the same menu to choose an action.

- **Pause** stops new jobs and keeps the runner's access.
- **Get a new secret** ends the current credential and gives you a new one, which does not expire. Use it if the secret may have leaked.
- **Remove** ends the runner's access for good.

After **Get a new secret** or **Remove**, the machine is cut off at once and its current job goes back to the queue.

## What a runner can do

A runner can take jobs from your projects, with their prompts and reference files, and save the results to your albums. It cannot open your libraries, albums, settings or provider keys, and it never receives another user's jobs.

The link alone does not give access: the credential goes only to the program that asked for it. Remix Studio stores only a hash of the secret. On a Mac the runner keeps its secret in the Keychain; elsewhere it is in `~/.config/remix-runner/secret.json`, readable only by your account on that machine.

## Troubleshooting

| What you see | What to do |
| :--- | :--- |
| "This link no longer works" | It was already used, or is older than 30 minutes. Use the newest link the runner shows, or run `remix-runner register` again. |
| The runner says the server "cannot authorize runners from a link yet" | Update Remix Studio, or connect with a client ID and secret. |
| "This runner's access has expired" | Authorize it again; see [When access ends](#when-access-ends). |
| The page says you can have at most a number of runners | Remove one you no longer use, or ask your administrator to raise **Runners per user**. |
| "This runner was disabled by the administrator" | Ask your administrator. |
| Too many requests | Wait ten minutes. New links are limited per network address. Behind a reverse proxy, set [`TRUST_PROXY`](/guide/configuration) so that all users do not count as one. |
